import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings, type HardwareSnapshot } from '@shared/desktop';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID, HARDWARE_DIAGNOSTICS_SLOT_ID, type PluginSummary } from '@shared/plugin';
import { createEmptyWorkbenchLayout } from '@shared/workbench-window';
import type { HardwareStatusChip } from '@renderer/components/chat/HardwareStatusChip';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const GIB = 1024 ** 3;
const sample: HardwareSnapshot = {
  cpuPercent: 12, memoryUsedBytes: 17.5 * GIB, memoryTotalBytes: 32 * GIB, gpu: null,
  sampleSeq: 1, pollingActive: true, sampledAt: '2026-12-04T00:00:00Z',
};
const gpuName = '独立显卡型号'.repeat(14);
const gpuSample: HardwareSnapshot = {
  ...sample, cpuPercent: 80, sampleSeq: 2,
  gpu: {
    name: gpuName, utilizationPercent: 0, vramUsedBytes: 2.7 * GIB, vramTotalBytes: 6 * GIB, source: 'dxgi-pdh',
  },
};

function diagnostics(enabled: boolean): PluginSummary {
  return {
    dir: '/plugins/official-hardware', enabled, scope: 'global', loadError: null, trustState: 'trusted',
    manifest: {
      id: HARDWARE_DIAGNOSTICS_PLUGIN_ID, kind: 'capability', name: '硬件深度体检', version: '1.0.0', description: '',
      uiSlots: [{ id: HARDWARE_DIAGNOSTICS_SLOT_ID, slot: 'workbench.tab', title: '硬件深度体检', uiKind: 'key-value-panel' }],
    },
  };
}

async function hardwareView() {
  const { HardwareStatusChip: Chip } = await import('@renderer/components/chat/HardwareStatusChip');
  const { UsageBar } = await import('@renderer/components/chat/UsageBar');
  const { TwinRailPopover } = await import('@renderer/components/chat/TwinRailPopover');
  let hooks = createHookRuntime();
  let wasMounted = false;
  const unmount = () => {
    hooks.cleanupEffects();
    hooks = createHookRuntime();
    wasMounted = false;
  };
  const render = (appTree: unknown) => {
    const usageBar = findElementNode(appTree, (node) => node.type === UsageBar);
    const element = findElementNode(usageBar?.props.hardwareSlot, (node) => node.type === Chip);
    if (!element) {
      if (wasMounted) unmount();
      return null;
    }
    wasMounted = true;
    setActiveHookRuntime(hooks.runtime);
    hooks.beginRender();
    const tree = Chip(element.props as unknown as ReactModule.ComponentProps<typeof HardwareStatusChip>);
    hooks.flushEffects();
    const view = findElementNode(tree, (node) => node.type === TwinRailPopover);
    expect(view?.props.side).toBe('top');
    expect(view?.props.align).toBe('end');
    return view!.props as unknown as ReactModule.ComponentProps<typeof TwinRailPopover>;
  };
  return { render, unmount };
}

type HardwareView = NonNullable<ReturnType<Awaited<ReturnType<typeof hardwareView>>['render']>>;
const action = (view: HardwareView) => findElementNode(view.children, (node) => 'data-hardware-diagnostics-action' in node.props);
const clickAction = (view: HardwareView) => {
  const click = action(view)?.props.onClick as (() => void) | undefined;
  expect(click).toBeTypeOf('function');
  click!();
};

it('通用开关默认关闭，切换的双向值经过净化和真实渲染保存链路', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp, flushMicrotasks }) => {
    const mods = await loadFreshAppModules();
    const { GeneralSettingsPane } = await import('@renderer/components/settings/sections/GeneralSettingsPane');
    const { sanitizeSettings } = await import('@renderer/services/host-bridge');
    const saved = vi.fn(async (patch: Partial<AppSettings>) => ({ ...DEFAULT_HOST_APP_SETTINGS, ...patch }));
    const app = mountHeadlessApp(mods, { getSettings: async () => ({}), updateSettings: saved });
    const settingsHook = createHookRuntime();
    const renderSettings = () => {
      const overlay = findElementNode(app.tree(), (node) => 'onUpdateSettings' in node.props && 'initialSection' in node.props);
      expect(overlay).not.toBeNull();
      const { settings, onUpdateSettings } = overlay!.props as {
        settings: AppSettings; onUpdateSettings: (next: AppSettings) => Promise<boolean>;
      };
      setActiveHookRuntime(settingsHook.runtime);
      settingsHook.beginRender();
      const tree = GeneralSettingsPane({
        visible: true, open: false, settings, appInfo: null,
        updateSettingsLatest: (updater) => onUpdateSettings(updater(settings)),
      });
      settingsHook.flushEffects();
      return tree;
    };
    vi.stubGlobal('HTMLElement', class {});
    try {
      await app.drain();
      app.getLeftSidebarProps()?.onOpenSettings();
      await app.drain();
      expect(sanitizeSettings({ showHardwareStatusBar: 'true' } as unknown as Partial<AppSettings>).showHardwareStatusBar).toBe(false);
      for (const checked of [false, true]) {
        const settings = renderSettings();
        expect(renderToStaticMarkup(settings)).toContain('在活跃会话底部状态栏显示本机硬件占用，点击可展开系统资源浮卡');
        const button = findElementNode(settings, (node) => node.props.label === '显示硬件状态栏');
        expect(button?.props.checked).toBe(checked);
        (button!.props.onToggle as () => void)();
        await flushMicrotasks();
        expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ showHardwareStatusBar: !checked }));
        await app.drain();
      }
      expect(saved).toHaveBeenCalledTimes(2);
      expect(findElementNode(renderSettings(), (node) => node.props.label === '显示硬件状态栏')?.props.checked).toBe(false);
    } finally {
      settingsHook.cleanupEffects();
      vi.unstubAllGlobals();
    }
  });
});

it('新建会话零订阅，活跃会话等高占位，事件胜过旧快照，离开会话取消订阅', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp, createDeferred, flushMicrotasks }) => {
    const mods = await loadFreshAppModules();
    const view = await hardwareView();
    const session = makeSession('hardware-status');
    const initial = createDeferred<HardwareSnapshot>();
    const unsubscribe = vi.fn();
    let listener: ((value: HardwareSnapshot) => void) | undefined;
    const subscribe = vi.fn((receive: NonNullable<typeof listener>) => { listener = receive; return unsubscribe; });
    const app = mountHeadlessApp(mods, {
      getSettings: async () => ({ showHardwareStatusBar: true }),
      listSessions: async () => [session], getSession: async () => makeEmptyDetail(session),
      getHardwareSnapshot: () => initial.promise, subscribeHardware: subscribe,
    });
    try {
      await app.drain();
      expect(view.render(app.tree())).toBeNull();
      expect(subscribe).not.toHaveBeenCalled();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      const empty = view.render(app.tree())!;
      const trigger = renderToStaticMarkup(empty.trigger);
      expect(trigger).toContain('data-hardware-status-chip');
      expect(trigger).toContain('min-h-[26px]');
      expect(trigger).toContain('CPU —%');
      expect(subscribe).toHaveBeenCalledTimes(1);
      empty.onOpenChange?.(true);
      expect(renderToStaticMarkup(view.render(app.tree())!.children)).toContain('正在读取本机硬件占用');
      listener!(gpuSample);
      initial.resolve(sample);
      await flushMicrotasks();
      const ready = view.render(app.tree())!;
      const gpuTrigger = renderToStaticMarkup(ready.trigger);
      expect(gpuTrigger).toContain('aria-label="系统资源 · GPU 0% · 2.7/6G"');
      expect(gpuTrigger).toContain('min-h-[26px]');
      const header = renderToStaticMarkup(ready.header);
      expect(header).toContain(`title="${gpuName}"`);
      expect(header).toContain('truncate');
      const markup = renderToStaticMarkup(ready.children);
      expect(markup).toContain('2.7 GB / 6.0 GB');
      expect(markup).toContain('aria-label="GPU 利用率"');
      expect(markup).toContain('background-color:var(--status-warning)');
      listener!({ ...sample, sampleSeq: 3, cpuPercent: 92 });
      const cpu = view.render(app.tree())!;
      expect(renderToStaticMarkup(cpu.trigger)).toContain('CPU 92% · 17.5/32G');
      const cpuMarkup = renderToStaticMarkup(cpu.children);
      expect(cpuMarkup).toContain('background-color:var(--status-danger)');
      expect(cpuMarkup).toMatch(/>GPU 利用率<\/span><span[^>]*>暂无数据<\/span>/);
      expect(cpuMarkup).not.toContain('aria-label="GPU 利用率"');
      expect(cpuMarkup).not.toContain('2.7 GB / 6.0 GB');
      app.triggerNewSessionFromSidebar();
      await app.drain();
      expect(view.render(app.tree())).toBeNull();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  });
});

it('安装中互斥，等插件列表回执后广播并打开真实工作台页签', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp, createDeferred, flushMicrotasks }) => {
    const mods = await loadFreshAppModules();
    const view = await hardwareView();
    const session = makeSession('hardware-install');
    const plugin = diagnostics(true);
    const installResponse = createDeferred<{ plugin: PluginSummary }>();
    const listResponse = createDeferred<{ plugins: PluginSummary[] }>();
    const install = vi.fn(() => installResponse.promise);
    let installed = false;
    const listPlugins = vi.fn(async () => installed ? listResponse.promise : { plugins: [] });
    const addTab = vi.fn(async () => createEmptyWorkbenchLayout());
    const events = new EventTarget();
    const broadcast = vi.fn((event: Event) => events.dispatchEvent(event));
    const app = mountHeadlessApp(mods, {
      getSettings: async () => ({ showHardwareStatusBar: true }),
      listSessions: async () => [session], getSession: async () => makeEmptyDetail(session),
      getHardwareSnapshot: async () => sample,
      listPlugins, pluginOfficialInstall: install, workbenchLayoutAddTab: addTab,
      workbenchLayoutGet: async () => createEmptyWorkbenchLayout(), onWorkbenchLayout: () => () => {},
    });
    Object.assign(window, {
      dispatchEvent: broadcast,
      addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    });
    try {
      await app.drain();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      view.render(app.tree())!.onOpenChange?.(true);
      const open = view.render(app.tree())!;
      expect(renderToStaticMarkup(open.children)).toContain('查看完整硬件配置与硬盘健康，并供 AI 只读诊断');
      expect(action(open)?.props.children).toBe('安装并打开硬件体检');
      clickAction(open);
      clickAction(open);
      expect(install).toHaveBeenCalledExactlyOnceWith({ pluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID });
      expect(renderToStaticMarkup(view.render(app.tree())!.children)).toContain('aria-busy="true"');
      expect(addTab).not.toHaveBeenCalled();
      const initialReads = listPlugins.mock.calls.length;
      expect(initialReads).toBeGreaterThan(0);
      installed = true;
      installResponse.resolve({ plugin });
      await flushMicrotasks();
      expect(listPlugins).toHaveBeenCalledTimes(initialReads + 1);
      expect(addTab).not.toHaveBeenCalled();
      expect(broadcast.mock.calls.some(([event]) => event.type === 'jsll:plugins-changed')).toBe(false);
      listResponse.resolve({ plugins: [plugin] });
      await app.drain();
      expect(addTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'plugin', title: '硬件深度体检', selectedPluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID,
        selectedSlotId: HARDWARE_DIAGNOSTICS_SLOT_ID,
      }));
      expect(broadcast.mock.calls.filter(([event]) => event.type === 'jsll:plugins-changed')).toHaveLength(1);
      expect(listPlugins).toHaveBeenCalledTimes(initialReads + 2);
      expect(view.render(app.tree())?.open).toBe(false);
    } finally {
      view.unmount();
    }
  });
});

it('启用回执失败时保留浮卡和重试入口，重试确认槽位已就绪再打开', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const view = await hardwareView();
    const session = makeSession('hardware-enable');
    let plugin = diagnostics(false);
    const enable = vi.fn().mockRejectedValueOnce(new Error('raw host error')).mockImplementation(async () => {
      plugin = diagnostics(true);
      return plugin;
    });
    const install = vi.fn();
    const addTab = vi.fn(async () => createEmptyWorkbenchLayout());
    const app = mountHeadlessApp(mods, {
      getSettings: async () => ({ showHardwareStatusBar: true }),
      listSessions: async () => [session], getSession: async () => makeEmptyDetail(session),
      listPlugins: async () => ({ plugins: [plugin] }), setPluginEnabled: enable,
      pluginOfficialInstall: install, workbenchLayoutAddTab: addTab,
      workbenchLayoutGet: async () => createEmptyWorkbenchLayout(), onWorkbenchLayout: () => () => {},
    });
    try {
      await app.drain();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      view.render(app.tree())!.onOpenChange?.(true);
      const open = view.render(app.tree())!;
      expect(action(open)?.props.children).toBe('启用并打开硬件体检');
      clickAction(open);
      clickAction(open);
      await app.drain();
      expect(enable).toHaveBeenCalledExactlyOnceWith({
        pluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID, enabled: true, expectedScope: 'global', expectedDir: plugin.dir,
      });
      expect(install).not.toHaveBeenCalled();
      expect(addTab).not.toHaveBeenCalled();
      const failed = view.render(app.tree())!;
      expect(failed.open).toBe(true);
      const error = renderToStaticMarkup(failed.children);
      expect(error).toContain('role="alert"');
      expect(error).toContain('未能启用硬件体检，请重试');
      expect(error).not.toContain('raw host error');
      clickAction(failed);
      await app.drain();
      expect(enable).toHaveBeenCalledTimes(2);
      expect(addTab).toHaveBeenCalledTimes(1);
      expect(view.render(app.tree())?.open).toBe(false);
    } finally {
      view.unmount();
    }
  });
});

it('订阅只有初始空快照时结束等待，重新读取取消旧订阅并恢复实数', async () => {
  vi.useFakeTimers();
  try {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp, flushMicrotasks }) => {
      const mods = await loadFreshAppModules();
      const view = await hardwareView();
      const session = makeSession('hardware-sample-retry');
      const unsubscribe = vi.fn();
      const subscribe = vi.fn(() => unsubscribe);
      const getSnapshot = vi.fn()
        .mockResolvedValueOnce({ ...sample, cpuPercent: null, memoryUsedBytes: 0, memoryTotalBytes: 0, sampleSeq: 0 })
        .mockResolvedValueOnce(sample);
      const app = mountHeadlessApp(mods, {
        getSettings: async () => ({ showHardwareStatusBar: true }),
        listSessions: async () => [session], getSession: async () => makeEmptyDetail(session),
        getHardwareSnapshot: getSnapshot, subscribeHardware: subscribe,
      });
      try {
        await app.drain();
        app.triggerSelectSessionFromSidebar(session.id);
        await app.drain();
        view.render(app.tree())!.onOpenChange?.(true);
        await flushMicrotasks();
        expect(renderToStaticMarkup(view.render(app.tree())!.children)).toContain('正在读取本机硬件占用');
        expect(getSnapshot).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(6_000);
        const failed = view.render(app.tree())!;
        expect(renderToStaticMarkup(failed.children)).toContain('暂时无法读取本机硬件占用');
        const retry = findElementNode(failed.children, (node) => node.props.children === '重新读取');
        expect(retry?.props.onClick).toBeTypeOf('function');
        (retry!.props.onClick as () => void)();
        view.render(app.tree());
        await flushMicrotasks();
        const recovered = view.render(app.tree())!;
        expect(getSnapshot).toHaveBeenCalledTimes(2);
        expect(subscribe).toHaveBeenCalledTimes(2);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(renderToStaticMarkup(recovered.trigger)).toContain('CPU 12% · 17.5/32G');
        expect(renderToStaticMarkup(recovered.children)).not.toContain('重新读取');
      } finally {
        view.unmount();
      }
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])('已启用插件直接打开，官方来源冲突则引导管理（冲突=%s）', async (installConflict) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const view = await hardwareView();
    const session = makeSession('hardware-installed');
    const addTab = vi.fn(async () => createEmptyWorkbenchLayout());
    const install = vi.fn();
    const enable = vi.fn();
    const listPlugins = vi.fn(async () => ({ plugins: [diagnostics(true)] }));
    const catalog = vi.fn(async () => [{ id: HARDWARE_DIAGNOSTICS_PLUGIN_ID, installed: !installConflict, installConflict }]);
    const app = mountHeadlessApp(mods, {
      getSettings: async () => ({ showHardwareStatusBar: true }),
      listSessions: async () => [session], getSession: async () => makeEmptyDetail(session),
      listPlugins, pluginOfficialList: catalog, pluginOfficialInstall: install, setPluginEnabled: enable,
      workbenchLayoutAddTab: addTab, workbenchLayoutGet: async () => createEmptyWorkbenchLayout(), onWorkbenchLayout: () => () => {},
    });
    try {
      await app.drain();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      const initialReads = listPlugins.mock.calls.length;
      expect(initialReads).toBeGreaterThan(0);
      view.render(app.tree())!.onOpenChange?.(true);
      const open = view.render(app.tree())!;
      expect(action(open)?.props.children).toBe('打开硬件深度体检');
      clickAction(open);
      await app.drain();
      expect(catalog).toHaveBeenCalledTimes(1);
      expect(install).not.toHaveBeenCalled();
      expect(enable).not.toHaveBeenCalled();
      expect(listPlugins).toHaveBeenCalledTimes(initialReads);
      if (installConflict) {
        expect(addTab).not.toHaveBeenCalled();
        expect(renderToStaticMarkup(view.render(app.tree())!.children)).toContain('查看已安装插件');
      } else {
        expect(addTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedSlotId: HARDWARE_DIAGNOSTICS_SLOT_ID }));
        expect(view.render(app.tree())?.open).toBe(false);
      }
    } finally {
      view.unmount();
    }
  });
});
