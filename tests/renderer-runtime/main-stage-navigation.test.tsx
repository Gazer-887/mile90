import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { findElementNode } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const stage = (tree: unknown) => findElementNode(tree, element => element.type === 'main' && 'data-main-stage' in element.props);

it('主壳分隔条合并同一帧的移动，松手一次提交最后宽度', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp }) => {
    const app = mountHeadlessApp(await loadFreshAppModules(), {});
    await app.drain();
    const splitter = () => findElementNode(app.tree(), (el) => el.props['aria-label'] === '调整左侧栏宽度');
    const width = () => findElementNode(app.tree(), (el) => el.type === 'div' &&
      typeof (el.props.style as { width?: unknown } | undefined)?.width === 'number')?.props.style;
    const workspace = findElementNode(app.tree(), (el) => typeof el.props.className === 'string' &&
      el.props.className.startsWith('workspace-canvas '));
    const style = { setProperty: vi.fn(), removeProperty: vi.fn() };
    const element = { dataset: {}, style };
    (workspace!.props.ref as (el: unknown) => void)(element);
    await app.drain();
    expect(width()).toEqual({ width: 260 });

    const listeners = new EventTarget();
    const frames: FrameRequestCallback[] = [];
    const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => frames.push(callback));
    const cancelAnimationFrame = vi.fn();
    Object.assign(window, {
      addEventListener: listeners.addEventListener.bind(listeners),
      removeEventListener: listeners.removeEventListener.bind(listeners),
      requestAnimationFrame,
      cancelAnimationFrame,
    });
    (splitter()!.props.onMouseDown as () => void)();
    app.renderOnce();
    const move = (clientX: number) => listeners.dispatchEvent(Object.assign(new Event('mousemove'), { clientX }));
    move(306);
    move(346);
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    app.renderOnce();
    expect(width()).toEqual({ width: 260 });
    frames[0]!(0);
    expect(style.setProperty.mock.calls).toEqual([['--shell-drag-width', '340px']]);
    move(366);
    listeners.dispatchEvent(new Event('mouseup'));
    app.renderOnce();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(2);
    expect(width()).toEqual({ width: 360 });
    expect(element.dataset).toEqual({});
    expect(style.removeProperty).toHaveBeenCalledWith('--shell-drag-width');
    expect(splitter()!.props['data-dragging']).toBeUndefined();
  });
});

it('定时与市场共用主舞台，复点同一会话恢复原会话和浏览器显示', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('sess_stage_return');
    const getSession = vi.fn(async () => makeEmptyDetail(session));
    const app = mountHeadlessApp(modules, { listSessions: async () => [session], getSession });
    const setBounds = vi.fn(async () => undefined);
    const setVisible = vi.fn(async () => undefined);
    const dispatch = vi.fn(() => true);
    Object.assign(window, { dispatchEvent: dispatch, jiushililuBrowser: {
      listPages: async () => [{ pageId: 'browser-page' }], setBounds, setVisible,
    } });
    await app.drain();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    expect(app.findActiveTimeline()).not.toBeNull();
    await app.getActiveComposerHandle()?.addAttachmentPaths(['/ws/待发送.txt']);
    await app.drain();
    expect(app.getActiveAttachmentPaths()).toContain('/ws/待发送.txt');
    const loadsBeforeNav = getSession.mock.calls.length;
    expect(loadsBeforeNav).toBeGreaterThan(0);

    app.getLeftSidebarProps()?.onOpenSchedules?.();
    await app.drain();
    expect(stage(app.tree())?.props['data-main-stage']).toBe('schedules');
    expect(app.getLeftSidebarProps()?.activeSessionId).toBe(session.id);
    expect(findElementNode(stage(app.tree()), element => 'data-workspace-content' in element.props)?.props.hidden).toBe(true);
    expect(setVisible).toHaveBeenCalledWith('browser-page', false);
    expect(setBounds).toHaveBeenCalledWith('browser-page', { x: 0, y: 0, width: 0, height: 0 });

    app.getLeftSidebarProps()?.onOpenPluginMarket?.();
    await app.drain();
    const marketStage = stage(app.tree());
    expect(marketStage?.props['data-main-stage']).toBe('plugins');
    const market = findElementNode(marketStage, element => element.props.initialTab === 'market');
    expect(market?.props.initialFocusSection).toBe('official');
    const settings = findElementNode(app.tree(), element => 'initialSection' in element.props && 'onOpenPluginMarket' in element.props);
    expect(settings).toBeNull();

    dispatch.mockClear();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    expect(stage(app.tree())?.props['data-main-stage']).toBe('workspace');
    expect(app.findActiveTimeline()).not.toBeNull();
    expect(app.getActiveAttachmentPaths()).toContain('/ws/待发送.txt');
    expect(getSession).toHaveBeenCalledTimes(loadsBeforeNav);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'resize' }));

    vi.stubGlobal('HTMLElement', class {});
    try {
      app.getLeftSidebarProps()?.onOpenSettings();
      await app.drain();
      const openedSettings = findElementNode(app.tree(), element => 'initialSection' in element.props && 'onOpenPluginMarket' in element.props);
      expect(openedSettings?.props.open).toBe(true);
      (openedSettings?.props.onOpenPluginMarket as () => void)();
      await app.drain();
      expect(stage(app.tree())?.props['data-main-stage']).toBe('plugins');
      const stagePlugins = findElementNode(
        stage(app.tree()),
        element => element.props.surface === 'stage' && element.props.initialTab === 'market',
      );
      expect(stagePlugins).not.toBeNull();
      expect(findElementNode(app.tree(), element => 'initialSection' in element.props && 'onOpenPluginMarket' in element.props)?.props.open).toBe(false);

      (stagePlugins?.props.onOpenPluginSettings as () => void)();
      await app.drain();
      const reopenedSettings = findElementNode(app.tree(), element => 'initialSection' in element.props && 'onOpenPluginMarket' in element.props);
      expect(reopenedSettings?.props.open).toBe(true);
      expect(reopenedSettings?.props.initialSection).toBe('agents-plugins');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('560px 从抽屉进入设置时关闭抽屉，返回后不保留遮挡层', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const app = mountHeadlessApp(modules, {});
    Object.assign(window, { innerWidth: 560 });
    await app.drain();
    const welcome = findElementNode(app.tree(), element => element.type === modules.NewSessionView);
    (welcome?.props.onExpandLeft as () => void)();
    await app.drain();
    expect(app.getLeftSidebarProps()).toBeDefined();

    vi.stubGlobal('HTMLElement', class {});
    try {
      app.getLeftSidebarProps()?.onOpenSettings();
      await app.drain();
      const openedSettings = findElementNode(app.tree(), element => 'initialSection' in element.props && 'onOpenPluginMarket' in element.props);
      expect(openedSettings?.props.open).toBe(true);
      await vi.waitFor(() => {
        app.renderOnce();
        expect(app.getLeftSidebarProps()).toBeUndefined();
      });

      (openedSettings?.props.onClose as () => void)();
      await app.drain();
      const workbenchHost = findElementNode(app.tree(), element =>
        typeof element.props.className === 'string' && element.props.className.includes('workbench-enter'));
      expect(workbenchHost?.props.inert).toBeUndefined();
      expect(workbenchHost?.props['data-workbench-obscured']).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('560px 时两个非会话舞台都能展开侧栏，点顶导后收回抽屉', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const app = mountHeadlessApp(modules, {});
    Object.assign(window, { innerWidth: 560 });
    await app.drain();
    expect(app.getLeftSidebarProps()).toBeUndefined();
    const welcome = findElementNode(app.tree(), element => element.type === modules.NewSessionView);
    (welcome?.props.onExpandLeft as () => void)();
    await app.drain();
    expect(app.getLeftSidebarProps()).toBeDefined();
    app.getLeftSidebarProps()?.onOpenSchedules?.();
    await app.drain();
    expect(stage(app.tree())?.props['data-main-stage']).toBe('schedules');
    const drawerExited = () => vi.waitFor(() => {
      app.renderOnce();
      expect(app.getLeftSidebarProps()).toBeUndefined();
    });
    expect(findElementNode(app.tree(), element => element.props['data-panel-closing'] === true)).not.toBeNull();
    await drawerExited();

    const openDrawer = () => {
      const toggle = findElementNode(stage(app.tree()), element => element.props.label === '展开左侧栏');
      expect(toggle).not.toBeNull();
      (toggle?.props.onClick as () => void)();
    };
    openDrawer();
    await app.drain();
    app.getLeftSidebarProps()?.onOpenPluginMarket?.();
    await app.drain();
    expect(stage(app.tree())?.props['data-main-stage']).toBe('plugins');
    await drawerExited();
    openDrawer();
    await app.drain();
    app.triggerNewSessionFromSidebar();
    await app.drain();
    expect(stage(app.tree())?.props['data-main-stage']).toBe('workspace');
    await drawerExited();
  });
});
