import React, { type ComponentProps, type ReactNode } from 'react';
import type * as ReactModule from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS } from '@shared/desktop';
import type { PluginListResult, PluginSummary } from '@shared/plugin';
import { Button } from '@renderer/components/ui/Button';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { PluginsPane } from '@renderer/components/settings/PluginsPane';
import { PluginsSettingsBridgeCard } from '@renderer/components/settings/PluginsSettingsBridgeCard';
import { SettingsOverlay, type SettingsOverlayProps } from '@renderer/components/settings/SettingsOverlay';
import { ToolModelSettingsPane } from '@renderer/components/settings/ToolModelSettingsPane';
import {
  createHookRuntime,
  findElementNode,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';

vi.mock('react', async (importActual) => {
  const actual = await importActual<typeof ReactModule>();
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

const WORKSPACE = 'F:/workspace';
const OPEN_MARKET = '在主工作区打开插件市场';
const INSTALL_VOICE = '前往插件市场安装「语音输入」';

function mount<Props>(component: React.FC<Props>) {
  const hooks = createHookRuntime();
  cleanups.push(hooks.cleanupEffects);
  return (props: Props) => {
    setActiveHookRuntime(hooks.runtime);
    try {
      hooks.beginRender();
      const tree = component(props);
      if (tree instanceof Promise) throw new Error('无头夹具只支持同步组件');
      hooks.flushEffects();
      return tree;
    } finally {
      setActiveHookRuntime(null);
    }
  };
}

function useHost(bridge: object) {
  const hostWindow = Object.assign(new EventTarget(), {
    jiushililu: bridge,
    matchMedia: () => new EventTarget(),
    setTimeout,
    clearTimeout,
  });
  vi.stubGlobal('window', hostWindow);
  return hostWindow;
}

function makePlugin(id: string, name: string, enabled: boolean, scope: PluginSummary['scope'] = 'global'): PluginSummary {
  return {
    manifest: { id, name, kind: 'bundle', version: '1.0.0', description: '测试插件' },
    dir: `${WORKSPACE}/plugins/${id}`,
    scope,
    enabled,
    loadError: null,
  };
}

const inventory = (...plugins: PluginSummary[]): PluginListResult => ({ plugins, pluginsDir: `${WORKSPACE}/plugins` });
const htmlOf = (tree: ReactNode) => renderToString(tree).replaceAll('<!-- -->', '');

function clickButton(tree: ReactNode, label: string) {
  const button = findElementNode(tree, (el) => el.type === Button && el.props.children === label);
  expect(button, `按钮「${label}」`).not.toBeNull();
  const onClick = button!.props.onClick as () => void;
  onClick();
}

function switchProps(tree: ReactNode, name: string) {
  const item = findElementNode(tree, (el) => el.type === PaneSwitch && el.props.label === `启用 ${name}`);
  expect(item, `插件「${name}」的开关`).not.toBeNull();
  const control = findElementNode(PaneSwitch(item!.props as ComponentProps<typeof PaneSwitch>), (el) => el.props.role === 'switch');
  expect(control).not.toBeNull();
  return control!.props;
}

function overlayProps(initialSection: SettingsOverlayProps['initialSection'], onOpenPluginMarket?: SettingsOverlayProps['onOpenPluginMarket']): SettingsOverlayProps {
  return {
    open: true,
    initialSection,
    settings: DEFAULT_HOST_APP_SETTINGS,
    providers: [],
    modelMetadata: [],
    appInfo: null,
    workspaceRoot: WORKSPACE,
    onUpdateSettings: async () => true,
    onRefreshProviders: async () => {},
    onRefreshModels: async () => {},
    onOpenPluginMarket,
    onClose: vi.fn(),
  };
}

describe('设置中的插件市场入口', () => {
  it('设置页嵌入 PluginsPane 承担已安装与导入签名管理，去插件市场时切回主工作区', () => {
    const onOpenPluginMarket = vi.fn();
    const props = overlayProps('agents-plugins', onOpenPluginMarket);
    const html = htmlOf(<SettingsOverlay {...props} />);
    expect(html).toContain('正在读取插件…');
    expect(html).toContain('已安装');
    expect(html).toContain('导入与签名');
    expect(html).not.toContain('发现市场');
    expect(html).toContain('去插件市场');
    expect(htmlOf(<SettingsOverlay {...props} onOpenPluginMarket={undefined} />)).not.toContain('去插件市场');

    useHost({ listPlugins: async () => inventory() });
    const overlay = mount(SettingsOverlay)(props);
    const pane = findElementNode(overlay, (el) => el.type === PluginsPane);
    expect(pane?.props.surface).toBe('embedded');
    expect(pane?.props.workspaceRoot).toBe(WORKSPACE);
    const tree = mount(PluginsPane)(pane!.props as ComponentProps<typeof PluginsPane>);
    clickButton(tree, '去插件市场');
    expect(onOpenPluginMarket).toHaveBeenCalledExactlyOnceWith('market');
    expect(props.onClose).not.toHaveBeenCalled();

    const stageHtml = htmlOf(<PluginsPane surface="stage" initialTab="market" workspaceRoot={WORKSPACE} />);
    expect(stageHtml).toContain('插件市场');
    expect(stageHtml).not.toContain('role="tablist"');
  });

  it('通过宿主回读计算已安装和已启用数量，并用当前项目实例切换开关', async () => {
    const notes = makePlugin('notes', '项目笔记', false, 'project');
    const stickers = makePlugin('stickers', '本地表情', true);
    const saved = Promise.withResolvers<PluginSummary>();
    const refreshed = Promise.withResolvers<PluginListResult>();
    const listPlugins = vi.fn().mockResolvedValueOnce(inventory(notes, stickers)).mockReturnValueOnce(refreshed.promise);
    const setPluginEnabled = vi.fn(() => saved.promise);
    useHost({ listPlugins, setPluginEnabled });
    const render = mount(PluginsSettingsBridgeCard);
    const props = { workspaceRoot: WORKSPACE };

    expect(htmlOf(render(props))).toContain('正在读取插件…');
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('已安装 2 个 · 已启用 1 个'));
    expect(listPlugins).toHaveBeenCalledExactlyOnceWith(WORKSPACE);
    expect(switchProps(render(props), '本地表情')['aria-checked']).toBe(true);
    const off = switchProps(render(props), '项目笔记');
    expect(off['aria-checked']).toBe(false);
    expect(off.disabled).toBe(false);
    const click = off.onClick as () => void;
    click();
    click();
    expect(setPluginEnabled).toHaveBeenCalledExactlyOnceWith({
      pluginId: 'notes',
      enabled: true,
      expectedScope: 'project',
      expectedDir: notes.dir,
      expectedWorkspaceRoot: WORKSPACE,
    });
    expect(switchProps(render(props), '项目笔记').disabled).toBe(true);

    const enabled = { ...notes, enabled: true };
    saved.resolve(enabled);
    await vi.waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(2));
    expect(switchProps(render(props), '项目笔记')['aria-checked']).toBe(false);
    refreshed.resolve(inventory(enabled, stickers));
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('已安装 2 个 · 已启用 2 个'));
    expect(switchProps(render(props), '项目笔记')).toMatchObject({ 'aria-checked': true, disabled: false });
  });

  it('读取失败时提供重试并区分真正的零安装', async () => {
    const listPlugins = vi.fn().mockRejectedValueOnce(new Error('IPC_TEST_INTERNAL')).mockResolvedValueOnce(inventory());
    useHost({ listPlugins });
    const render = mount(PluginsSettingsBridgeCard);
    const props = { workspaceRoot: WORKSPACE, onOpenPluginMarket: vi.fn() };
    render(props);
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('暂时无法读取插件列表，请重试。'));
    const failed = render(props);
    expect(htmlOf(failed)).not.toMatch(/IPC_TEST_INTERNAL|已安装 0 个/);
    expect(htmlOf(failed)).toContain(OPEN_MARKET);
    clickButton(failed, '重试');
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('已安装 0 个 · 已启用 0 个'));
    expect(listPlugins).toHaveBeenCalledTimes(2);
  });

  it('启停失败后核对宿主状态，允许重试并保留失败前的真实开关', async () => {
    const notes = makePlugin('notes', '笔记插件', true);
    const disabled = { ...notes, enabled: false };
    const listPlugins = vi.fn()
      .mockResolvedValueOnce(inventory(notes))
      .mockResolvedValueOnce(inventory(notes))
      .mockResolvedValueOnce(inventory(disabled));
    const setPluginEnabled = vi.fn().mockRejectedValueOnce(new Error('IPC_TEST_DENIED')).mockResolvedValueOnce(disabled);
    useHost({ listPlugins, setPluginEnabled });
    const render = mount(PluginsSettingsBridgeCard);
    const props = { workspaceRoot: WORKSPACE };
    render(props);
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('已启用 1 个'));
    (switchProps(render(props), '笔记插件').onClick as () => void)();
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('未能更改「笔记插件」的状态。'));
    const failed = switchProps(render(props), '笔记插件');
    expect(failed).toMatchObject({ 'aria-checked': true, disabled: false });
    expect(listPlugins).toHaveBeenCalledTimes(2);
    expect(htmlOf(render(props))).not.toContain('IPC_TEST_DENIED');
    (failed.onClick as () => void)();
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('已启用 0 个'));
    expect(switchProps(render(props), '笔记插件')['aria-checked']).toBe(false);
    expect(setPluginEnabled).toHaveBeenCalledTimes(2);
  });

  it('切换工作区时忽略迟到列表，接收插件变化通知后从当前工作区刷新', async () => {
    const stale = Promise.withResolvers<PluginListResult>();
    const current = makePlugin('current-plugin', '当前项目插件', true, 'project');
    const listPlugins = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValueOnce(inventory(current)).mockResolvedValueOnce(inventory());
    const hostWindow = useHost({ listPlugins });
    const render = mount(PluginsSettingsBridgeCard);
    render({ workspaceRoot: WORKSPACE });
    const props = { workspaceRoot: `${WORKSPACE}/second` };
    render(props);
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain(current.manifest.name));
    stale.resolve(inventory(makePlugin('stale-plugin', '旧工作区插件', false, 'project')));
    await stale.promise;
    await Promise.resolve();
    const latest = htmlOf(render(props));
    expect(latest).toContain(current.manifest.name);
    expect(latest).not.toContain('旧工作区插件');
    hostWindow.dispatchEvent(new Event('jsll:plugins-changed'));
    await vi.waitFor(() => expect(htmlOf(render(props))).toContain('已安装 0 个 · 已启用 0 个'));
    expect(listPlugins.mock.calls).toEqual([[WORKSPACE], [props.workspaceRoot], [props.workspaceRoot]]);
  });

  it('语音未安装时直达官方推荐，收到宿主刷新后随实际安装状态移除入口', async () => {
    const voice = makePlugin('voice-input', '语音输入', true);
    const listPlugins = vi.fn().mockResolvedValueOnce(inventory()).mockResolvedValueOnce(inventory(voice));
    const hostWindow = useHost({ listPlugins });
    const onOpenPluginMarket = vi.fn();
    const overlay = mount(SettingsOverlay)(overlayProps('tools', onOpenPluginMarket));
    const tools = findElementNode(overlay, (el) => el.type === ToolModelSettingsPane);
    expect(tools?.props.workspaceRoot).toBe(WORKSPACE);
    const toolsTree = mount(ToolModelSettingsPane)(tools!.props as unknown as ComponentProps<typeof ToolModelSettingsPane>);
    const speech = findElementNode(toolsTree, (el) => typeof el.type === 'function' && el.props.onOpenPluginMarket === onOpenPluginMarket);
    expect(speech).not.toBeNull();
    const render = mount(speech!.type as React.FC<Record<string, unknown>>);
    render(speech!.props);
    await vi.waitFor(() => expect(htmlOf(render(speech!.props))).toContain('未安装语音插件'));
    clickButton(render(speech!.props), INSTALL_VOICE);
    expect(onOpenPluginMarket).toHaveBeenCalledExactlyOnceWith('market', 'official');
    expect(listPlugins).toHaveBeenCalledExactlyOnceWith(WORKSPACE);
    hostWindow.dispatchEvent(new Event('jsll:plugins-changed'));
    await vi.waitFor(() => expect(htmlOf(render(speech!.props))).toContain('已启用'));
    expect(htmlOf(render(speech!.props))).not.toContain(INSTALL_VOICE);
  });

  it('主舞台聚焦发现市场无多余页签，内嵌形态展示已安装与导入签名两页签', () => {
    const html = htmlOf(<PluginsPane surface="stage" initialTab="market" initialFocusSection="official" />);
    expect(html).toContain('max-w-[1280px]');
    expect(html).toContain('mx-auto w-full max-w-[1280px]');
    expect(html).toMatch(/<h1\b[^>]*>插件市场<\/h1>/);
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain('data-focus-section="official"');

    const embedded = htmlOf(<PluginsPane surface="embedded" initialTab="market" />);
    expect(embedded).not.toContain('max-w-[1280px]');
    expect(embedded).toContain('role="tabpanel"');
    expect(embedded).toMatch(/role="tab" aria-selected="true"[^>]*>已安装<\/button>/);
    expect(embedded).toMatch(/role="tab" aria-selected="false"[^>]*>导入与签名<\/button>/);
    expect(embedded).not.toContain('发现市场');
    expect(html).not.toContain('role="dialog"');
  });
});
