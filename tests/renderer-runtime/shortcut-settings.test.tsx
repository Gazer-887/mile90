import type * as ReactModule from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ShortcutsSettingsPane } from '../../src/renderer/src/components/settings/ShortcutsSettingsPane';
import { getLocale, setActiveLocale } from '@shared/i18n/index.js';
import { ShortcutCheatSheet } from '../../src/renderer/src/components/common/ShortcutCheatSheet';
import { getEffectiveShortcuts, type ShortcutOverrides } from '../../src/shared/shortcuts';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

afterEach(() => { setActiveHookRuntime(null); vi.unstubAllGlobals(); });

function keyEvent(key: string, fields: Partial<KeyboardEvent> = {}) {
  const nativeEvent = { key, code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    isComposing: false, keyCode: 0, repeat: false, getModifierState: () => false, ...fields };
  return { ...nativeEvent, nativeEvent, preventDefault: vi.fn(), stopPropagation: vi.fn() };
}

it('录键实际按键处理拦截保留键，并按冲突取消、替换和重置逐步提交', async () => {
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 1; });
  const h = createHookRuntime();
  setActiveHookRuntime(h.runtime);
  let overrides: ShortcutOverrides = {};
  const onSave = vi.fn(async next => { overrides = next; return true; });
  let tree: ReturnType<typeof ShortcutsSettingsPane>;
  const render = () => { h.beginRender(); tree = ShortcutsSettingsPane({ overrides, onSave }); h.flushEffects(); };
  render();
  const element = (text: string) => findElementNode(tree, el => el.props['aria-label'] === text || el.props.children === text);
  const click = (text: string) => { (element(text)!.props.onClick as () => void)(); render(); };
  const useKey = (key: string, fields?: Partial<KeyboardEvent>) => {
    const control = findElementNode(tree, el => el.props['data-shortcut-recording'] === 'true');
    const event = keyEvent(key, fields);
    (control!.props.onKeyDown as (event: unknown) => void)(event);
    render();
    return event;
  };
  const done = async () => { await Promise.resolve(); await Promise.resolve(); render(); };

  expect(element('全部还原默认')?.props.disabled).toBe(true);
  click('修改打开命令面板');
  expect(useKey('k', { ctrlKey: true, keyCode: 229 }).preventDefault).not.toHaveBeenCalled();
  expect(useKey('a', { ctrlKey: true }).preventDefault).toHaveBeenCalled();
  expect(element('此组合键用于系统编辑，请换一个。')).not.toBeNull();
  expect(onSave).not.toHaveBeenCalled();
  useKey('Escape');
  expect(findElementNode(tree!, el => el.props['data-shortcut-recording'] === 'true')).toBeNull();
  click('修改打开命令面板');
  useKey('l', { ctrlKey: true });
  expect(element('替换')).not.toBeNull();
  click('取消');
  expect(onSave).not.toHaveBeenCalled();
  click('修改打开命令面板');
  useKey('l', { ctrlKey: true });
  click('替换');
  await done();
  expect(onSave).toHaveBeenNthCalledWith(1, { 'app.commandPalette': 'Ctrl+L', 'session.focusComposer': null });
  click('恢复默认：打开命令面板');
  await done();
  expect(onSave).toHaveBeenNthCalledWith(2, { 'session.focusComposer': null });
  click('修改打开命令面板');
  useKey('Backspace');
  await done();
  expect(onSave).toHaveBeenNthCalledWith(3, { 'session.focusComposer': null, 'app.commandPalette': null });
  click('全部还原默认');
  await done();
  expect(onSave).toHaveBeenNthCalledWith(4, {});
  expect(element('全部还原默认')?.props.disabled).toBe(true);
});

it('保存失败保留候选，用户可重试', async () => {
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 1; });
  const h = createHookRuntime();
  setActiveHookRuntime(h.runtime);
  const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const render = () => {
    h.beginRender();
    const tree = ShortcutsSettingsPane({ overrides: {}, onSave });
    h.flushEffects();
    return tree;
  };
  const button = (text: string) => findElementNode(render(), el => el.props['aria-label'] === text || el.props.children === text);
  (button('修改打开命令面板')!.props.onClick as () => void)();
  (button('修改打开命令面板')!.props.onKeyDown as (event: unknown) => void)(keyEvent('L', { ctrlKey: true, shiftKey: true }));
  await Promise.resolve();
  expect(button('保存失败，请重试。')).not.toBeNull();
  (button('重试')!.props.onClick as () => void)();
  expect(onSave.mock.calls).toEqual([[{ 'app.commandPalette': 'Ctrl+Shift+L' }], [{ 'app.commandPalette': 'Ctrl+Shift+L' }]]);
});

it('速查用当前键位再关，支持从浮层直达改键', () => {
  const onClose = vi.fn();
  const onCustomize = vi.fn();
  setActiveHookRuntime(createHookRuntime().runtime);
  const tree = ShortcutCheatSheet({ open: true, shortcuts: getEffectiveShortcuts({ 'app.shortcutCheatSheet': 'Ctrl+Shift+L' }), onClose, onCustomize });
  (tree.props.onKeyDown as (event: unknown) => void)(keyEvent('/', { ctrlKey: true }));
  expect(onClose).not.toHaveBeenCalled();
  const newBinding = keyEvent('L', { ctrlKey: true, shiftKey: true });
  (tree.props.onKeyDown as (event: unknown) => void)(newBinding);
  expect(newBinding.preventDefault).toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
  (tree.props.onOpenChange as (open: boolean) => void)(false);
  expect(onClose).toHaveBeenCalledTimes(2);
  const customize = findElementNode(tree.props.footer, el => el.props.children === '自定义快捷键');
  (customize!.props.onClick as () => void)();
  expect(onCustomize).toHaveBeenCalledTimes(1);
});

it('速查切换语言后用目标语言显示分组，保留快捷键的稳定 ID', () => {
  const previousLocale = getLocale();
  setActiveHookRuntime(createHookRuntime().runtime);
  const props = { open: true, shortcuts: getEffectiveShortcuts({}), onClose: vi.fn(), onCustomize: vi.fn() };
  try {
    setActiveLocale('zh-CN');
    const chinese = ShortcutCheatSheet(props);
    expect(findElementNode(chinese, el => el.props['aria-label'] === '全局导航')).toBeDefined();

    setActiveLocale('en-US');
    const english = ShortcutCheatSheet(props);
    expect(findElementNode(english, el => el.props['aria-label'] === 'Global navigation')).toBeDefined();
    expect(findElementNode(english, el => el.props['data-shortcut-id'] === 'app.commandPalette')).toBeDefined();
  } finally {
    setActiveLocale(previousLocale);
  }
});
