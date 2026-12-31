import type * as ReactModule from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { CommandPalette } from '../../src/renderer/src/components/common/CommandPalette';
import { useDesktopCommands } from '../../src/renderer/src/hooks/useDesktopCommands';
import { getLocale, setActiveLocale } from '../../src/shared/i18n';
import { indexPaletteFiles, searchPalette, type PaletteEntry } from '../../src/renderer/src/services/command-palette-index';
import { getEffectiveShortcuts } from '../../src/shared/shortcuts';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

afterEach(() => { setActiveHookRuntime(null); vi.useRealTimers(); vi.unstubAllGlobals(); });

const make = (id: string, label: string, group: PaletteEntry['group'], detail = ''): PaletteEntry => ({ id, label, group, detail, run: vi.fn(), featured: group === 'navigation' });
const schedules = make('schedules', '定时任务', 'navigation');
const plugins = make('plugins', '插件市场', 'navigation');
const session = make('history', '工单复核', 'session', '项目甲 · 昨天');
const model = make('model', '本地模型', 'model');
const items = [schedules, plugins, session, model];

it('跨组中文模糊匹配、按项目和标题组合查找，分类只呈现相符项', () => {
  expect(searchPalette(items, '定任务', 'all', [])[0]?.entries).toEqual([schedules]);
  expect(searchPalette(items, '项目甲 复核', 'session', [])[0]?.entries).toEqual([session]);
  expect(searchPalette(items, '复核', 'model', [])).toEqual([]);
  expect(searchPalette(items, '', 'model', [])[0]?.entries).toEqual([model]);
  expect(searchPalette(items, '', 'all', [model.id, plugins.id, '失效项'])[0]?.entries).toEqual([model, plugins]);
  expect(searchPalette(items, '', 'all', [plugins.id])[1]?.entries).toEqual([schedules]);
});

function setup(props: Partial<ReactModule.ComponentProps<typeof CommandPalette>> = {}) {
  const store = new Map<string, string>();
  vi.stubGlobal('window', { setTimeout, clearTimeout, localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  } });
  const h = createHookRuntime();
  setActiveHookRuntime(h.runtime);
  const options = { open: true, entries: items, shortcuts: getEffectiveShortcuts({}), onClose: vi.fn(), ...props };
  const render = () => { h.beginRender(); const tree = CommandPalette(options); h.flushEffects(); return tree; };
  const pick = (name: string, value: string) => findElementNode(render(), el => el.props[name] === value);
  const key = (key: string, extra = {}) => {
    const event = { key, ...extra, nativeEvent: { key, ...extra }, preventDefault: vi.fn() };
    (pick('aria-label', '搜索命令')!.props.onKeyDown as (event: unknown) => void)(event);
    return event;
  };
  const search = (value: string) => (pick('aria-label', '搜索命令')!.props.onChange as (event: unknown) => void)({ target: { value } });
  const choose = async () => { (render().props.onAfterClose as () => void)(); await Promise.resolve(); };
  return { options, render, pick, key, search, choose, store };
}

it('上下选择、回车执行、Esc 关闭和 Tab 切类复用实际控件回调', async () => {
  const run = vi.fn();
  const { render, options, pick, key, search, choose, store } = setup({ entries: [schedules, { ...plugins, run }, session, model] });
  expect(pick('aria-label', '命令分类')).not.toBeNull();
  expect(key('ArrowDown').preventDefault).toHaveBeenCalled();
  expect(key('Enter', { isComposing: true }).preventDefault).not.toHaveBeenCalled();
  expect(options.onClose).not.toHaveBeenCalled();
  key('Enter');
  expect(options.onClose).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
  await choose();
  expect(run).toHaveBeenCalledTimes(1);
  expect([...store.values()]).toContain(JSON.stringify(['plugins']));
  expect(pick('aria-label', '最近使用')).not.toBeNull();
  expect(key('Tab').preventDefault).toHaveBeenCalled();
  expect(pick('aria-label', '历史会话')).not.toBeNull();
  search('工单');
  key('ArrowUp');
  key('Enter');
  await choose();
  expect(session.run).toHaveBeenCalledTimes(1);
  expect(key('Escape').preventDefault).not.toHaveBeenCalled();
  (render().props.onOpenChange as (open: boolean) => void)(false);
  expect(options.onClose).toHaveBeenCalledTimes(3);
});

it('无会话显示文件空态，实际文件读取延迟 120ms、丢弃旧回执并限制十二条', async () => {
  vi.useFakeTimers();
  const openFile = vi.fn();
  const fileList = indexPaletteFiles(Array.from({ length: 14 }, (_, i) => ({ name: `记录-${i}.md`, path: `/fixture/${i}`, kind: 'file', children: [], childrenLoaded: true })), 'session-1', openFile);
  const old = vi.fn(() => Promise.resolve([make('old', '旧工作区', 'file')]));
  const load = vi.fn(() => Promise.resolve(fileList));
  const { options, render, pick, key, search, choose } = setup();
  key('Tab'); key('Tab');
  expect(pick('children', '先打开会话')).not.toBeNull();
  options.fileSource = { key: 'old', load: old };
  search('记录');
  render();
  await vi.advanceTimersByTimeAsync(119);
  expect(old).not.toHaveBeenCalled();
  options.fileSource = { key: 'current', load };
  render();
  await vi.advanceTimersByTimeAsync(120);
  const section = pick('aria-label', '工作区文件');
  expect(load).toHaveBeenCalledTimes(1);
  expect(old).not.toHaveBeenCalled();
  expect((section!.props.children as unknown[][])[1]).toHaveLength(12);
  key('Enter');
  await choose();
  expect(openFile).toHaveBeenCalledWith('/fixture/0');
});

it('桌面命令切换显示语言后仍接受两种语言，关闭时跳过隐藏的触发点', async () => {
  const previousLocale = getLocale();
  const makeTarget = (hidden = false) => ({
    isConnected: true,
    closest: () => hidden ? {} : null,
    getClientRects: () => [{}],
  });
  const hidden = makeTarget(true);
  const sidebar = makeTarget();
  const composer = makeTarget();
  const querySelectorAll = vi.fn((selector: string) => {
    if (selector === '[data-command-palette-trigger]') return [hidden];
    if (selector === '[data-main-stage] [data-sidebar-expand-trigger]') return [sidebar];
    if (selector.includes('[data-composer-input]')) return [composer];
    return [];
  });
  const searchMessages = vi.fn().mockResolvedValue({ messages: [{ messageId: 'm', sessionId: 's', snippet: '', sessionTitle: '' }] });
  vi.stubGlobal('document', { querySelectorAll });
  vi.stubGlobal('window', { jiushililu: { searchMessages } });
  const handleOpenSettings = vi.fn();
  type Input = Parameters<typeof useDesktopCommands>[0];
  type Fixture = Pick<Input, 'surface' | 'resolvedBaseTheme'> & {
    windowState: Pick<Input['windowState'], 'mainStage'> & {
      settings: Pick<Input['windowState']['settings'], 'shortcutOverrides' | 'reducedMotion'>;
    };
    windowActions: Pick<Input['windowActions'], 'handleOpenSettings'>;
    sessionState: Pick<Input['sessionState'], 'activeSessionId' | 'sessions' | 'projects'>;
  };
  const input: Fixture = {
    surface: 'palette',
    windowState: { mainStage: 'schedules', settings: { shortcutOverrides: {}, reducedMotion: false } },
    windowActions: { handleOpenSettings },
    sessionState: { activeSessionId: null, sessions: [], projects: [] },
    resolvedBaseTheme: 'light',
  };
  const h = createHookRuntime();
  setActiveHookRuntime(h.runtime);
  const render = () => {
    h.beginRender();
    // 此场景固定在定时任务页，只触发设置导航、消息搜索和焦点回退。
    return useDesktopCommands(input as Input);
  };
  const result = (entries: PaletteEntry[], query: string) =>
    searchPalette(entries, query, 'all', []).flatMap(section => section.entries).find(entry => entry.id === 'settings:appearance');
  try {
    setActiveLocale('zh-CN');
    const zh = render();
    expect(result(zh.entries, 'wallpaper')?.label).toBe('外观');
    expect((await zh.messageSource.load('词'))[0]?.label).toBe('（空消息）');
    setActiveLocale('en-US');
    const en = render();
    const matched = result(en.entries, '壁纸');
    expect(matched?.label).toBe('Appearance');
    await matched?.run();
    expect(handleOpenSettings).toHaveBeenCalledExactlyOnceWith('appearance');
    expect(en.messageSource.key).not.toBe(zh.messageSource.key);
    expect((await en.messageSource.load('词'))[0]?.label).toBe('(Empty message)');
    expect(searchMessages).toHaveBeenLastCalledWith({ query: '词', projectId: null, limit: 30 });
    expect(en.returnFocus()).toBe(sidebar);
    sidebar.isConnected = false;
    expect(en.returnFocus()).toBe(composer);
  } finally {
    setActiveLocale(previousLocale);
  }
});

it.each([schedules, plugins, session])('鼠标直达 $label 调用该项真实入口', async entry => {
  const run = vi.fn();
  const { search, pick, choose, options } = setup({ entries: [{ ...entry, run }] });
  search(entry.label);
  (pick('role', 'option')!.props.onClick as () => void)();
  expect(options.onClose).toHaveBeenCalledTimes(1);
  await choose();
  expect(run).toHaveBeenCalledExactlyOnceWith();
});
