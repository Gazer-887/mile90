import { FakeBrowserEnv, browserFixture, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { WorkbenchTabState } from '../../src/shared/workbench-window';
import {
  DetachedPlaceholder,
  canDetachTab,
  isDetachableTabKind,
  parseWorkbenchTabDragPayload,
  serializeWorkbenchTabDragPayload,
} from '../../src/renderer/src/components/workbench/DetachedTabControls';
import {
  RightWorkbench,
  reorderTab,
  resolveActiveDockedTab,
} from '../../src/renderer/src/components/workbench/RightWorkbench';

// 拖出/回嵌的界面口径检查（SSR 字符串断言）：
// 占位卡必须说明类型与「已拖出」状态并给出回嵌入口；禁止拖出的判定必须给出可读原因。

const noop = () => undefined;
const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

function tab(overrides: Partial<WorkbenchTabState> = {}): WorkbenchTabState {
  return {
    id: 'tab_term_1',
    kind: 'terminal',
    title: '终端',
    pane: 'primary',
    selectedFilePath: null,
    selectedTurnId: null,
    sessionId: null,
    ptyId: null,
    dirty: false,
    detachedWindowId: null,
    ...overrides,
  };
}

describe('工作台拖出占位卡', () => {
  it('说明页签类型与已拖出状态，并提供回嵌入口', () => {
    const html = textOf(
      renderToString(
        <DetachedPlaceholder
          tab={tab({ detachedWindowId: 'win_abc12345' })}
          onReattach={noop}
          onFocusDetached={noop}
        />,
      ),
    );
    expect(html).toContain('终端');
    expect(html).toContain('已拖出为独立窗口');
    expect(html).toContain('收回工作台');
    expect(html).toContain('切到独立窗口');
    // 占位卡不是可操作的假面板：不渲染终端输入区
    expect(html).not.toContain('xterm');
  });

  it('编辑器占位卡带文件名与类型标签', () => {
    const html = textOf(
      renderToString(
        <DetachedPlaceholder
          tab={tab({ kind: 'editor', title: 'a.ts', detachedWindowId: 'win_abc12345' })}
          onReattach={noop}
          onFocusDetached={noop}
        />,
      ),
    );
    expect(html).toContain('a.ts');
    expect(html).toContain('编辑器');
  });
});

describe('拖出守卫', () => {
  it('正常页签允许拖出', () => {
    expect(canDetachTab(tab())).toEqual({ ok: true });
  });

  it('脏编辑器拒绝拖出并说明先保存', () => {
    const verdict = canDetachTab(tab({ kind: 'editor', dirty: true }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('保存');
  });

  it('启动菜单拒绝拖出', () => {
    const verdict = canDetachTab(tab({ kind: 'menu' }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('启动菜单');
  });

  it('已拖出的页签不允许再次拖出', () => {
    const verdict = canDetachTab(tab({ detachedWindowId: 'win_abc12345' }));
    expect(verdict.ok).toBe(false);
  });

  it('可独立拖出的页签种类覆盖 explorer / editor / changes / terminal', () => {
    expect(isDetachableTabKind('explorer')).toBe(true);
    expect(isDetachableTabKind('editor')).toBe(true);
    expect(isDetachableTabKind('changes')).toBe(true);
    expect(isDetachableTabKind('terminal')).toBe(true);
    expect(isDetachableTabKind('menu')).toBe(false);
    expect(isDetachableTabKind('external-cli')).toBe(false);
  });

  it('页签条不显示脱离图标，外援只提示拖动排序', () => {
    const renderTab = (kind: WorkbenchTabState['kind']) => textOf(
      renderToString(
        <RightWorkbench
          sessionId="s1"
          workspaceRoot="D:/ws"
          sessionFileChanges={[]}
          themeMode="light"
          tabs={[tab({ id: `t_${kind}`, kind, title: kind === 'external-cli' ? '外援' : '终端' })]}
          activePrimaryTabId={`t_${kind}`}
          activeSecondaryTabId={null}
          splitOpen={false}
          isFullscreen={false}
          layoutEnabled
          onAddTab={noop}
          onSelectTab={noop}
          onCloseTab={noop}
          onToggleSplit={noop}
          onToggleFullscreen={noop}
          onCloseWorkbench={noop}
          onDetachTab={noop}
        />,
      ),
    );
    const terminal = renderTab('terminal');
    const external = renderTab('external-cli');
    expect.soft(terminal).not.toContain('aria-label="拖出为独立窗口"');
    expect(terminal).toContain('拖出页签条可脱离为独立窗口');
    expect(external).not.toContain('aria-label="拖出为独立窗口"');
    expect(external).toContain('拖动可排序');
    expect(external).not.toContain('拖出页签条可脱离为独立窗口');
  });

  it('从外援页签拖过相邻页签再越过工作台边界，只提交排序', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const reorder = vi.fn();
    const detach = vi.fn();
    const mounted = mountReactTree(
      <RightWorkbench
        sessionId="s1" workspaceRoot="D:/ws" sessionFileChanges={[]} themeMode="light"
        tabs={[tab({ kind: 'external-cli', id: 'external' }), tab({ kind: 'menu', id: 'next' })]}
        activePrimaryTabId="external" activeSecondaryTabId={null} splitOpen={false} isFullscreen={false} layoutEnabled
        onAddTab={noop} onSelectTab={noop} onCloseTab={noop} onToggleSplit={noop} onToggleFullscreen={noop}
        onCloseWorkbench={noop} onReorderTab={reorder} onDetachTab={detach}
      />,
    );
    try {
      const bar = findElements(mounted.tree, el => el.props['data-testid'] === 'workbench-tabbar-primary')[0]!;
      const source = findElements(mounted.tree, el => el.props['data-workbench-tab-id'] === 'external')[0]!;
      const nextTab = { dataset: { workbenchTabId: 'next' }, getBoundingClientRect: () => ({ left: 120, width: 40 }) };
      const barNode = (bar.props.ref as React.RefObject<HTMLDivElement>).current;
      barNode.contains = (node) => Object.is(node, nextTab);
      document.elementFromPoint = (x) => x < 400 ? { closest: () => nextTab } as unknown as Element : null;
      const pointer = { pointerId: 1, clientX: 30, clientY: 25 };
      const press = { ...pointer, button: 0, isPrimary: true, target: { closest: () => null } };
      (source.props.onPointerDown as (event: typeof press) => void)(press);
      const dispatch = (type: string, clientX: number) => {
        window.dispatchEvent({ ...pointer, clientX, type } as PointerEvent);
      };
      dispatch('pointermove', 150);
      dispatch('pointermove', 420);
      dispatch('pointerup', 420);
      expect(reorder).toHaveBeenCalledExactlyOnceWith('external', 1);
      expect(detach).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      browserFixture.activeEnv = null;
    }
  });

  it('可脱离页签把小数屏幕坐标取整后再交给宿主', () => {
    browserFixture.activeEnv = new FakeBrowserEnv();
    const reorder = vi.fn();
    const detach = vi.fn();
    const mounted = mountReactTree(
      <RightWorkbench
        sessionId="s1" workspaceRoot="D:/ws" sessionFileChanges={[]} themeMode="light"
        tabs={[tab({ kind: 'plugin', id: 'plugin', title: '插件' }), tab({ kind: 'menu', id: 'next' })]}
        activePrimaryTabId="plugin" activeSecondaryTabId={null} splitOpen={false} isFullscreen={false} layoutEnabled
        onAddTab={noop} onSelectTab={noop} onCloseTab={noop} onToggleSplit={noop} onToggleFullscreen={noop}
        onCloseWorkbench={noop} onReorderTab={reorder} onDetachTab={detach}
      />,
    );
    try {
      const bar = findElements(mounted.tree, el => el.props['data-testid'] === 'workbench-tabbar-primary')[0]!;
      const source = findElements(mounted.tree, el => el.props['data-workbench-tab-id'] === 'plugin')[0]!;
      const nextTab = { dataset: { workbenchTabId: 'next' }, getBoundingClientRect: () => ({ left: 120, width: 40 }) };
      const barNode = (bar.props.ref as React.RefObject<HTMLDivElement>).current;
      barNode.contains = (node) => Object.is(node, nextTab);
      document.elementFromPoint = (x) => x < 400 ? { closest: () => nextTab } as unknown as Element : null;
      const pointer = { pointerId: 1, clientX: 30, clientY: 25, screenX: 100.6, screenY: 50.4 };
      const press = { ...pointer, button: 0, isPrimary: true, target: { closest: () => null } };
      (source.props.onPointerDown as (event: typeof press) => void)(press);
      const dispatch = (type: string, clientX: number) => {
        window.dispatchEvent({ ...pointer, clientX, type } as PointerEvent);
      };
      dispatch('pointermove', 150);
      dispatch('pointermove', 420);
      dispatch('pointerup', 420);
      expect(detach).toHaveBeenCalledExactlyOnceWith('plugin', { x: 101, y: 50, width: 900, height: 640 });
      expect(reorder).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      browserFixture.activeEnv = null;
    }
  });

  it('拖拽载荷序列化与反序列化保持页签与窗口身份', () => {
    const raw = serializeWorkbenchTabDragPayload({
      tabId: 'tab_term_1',
      pane: 'primary',
      detachedWindowId: 'win_detach01',
    });
    expect(parseWorkbenchTabDragPayload(raw)).toEqual({
      tabId: 'tab_term_1',
      pane: 'primary',
      detachedWindowId: 'win_detach01',
    });
    expect(parseWorkbenchTabDragPayload('not-json')).toBeNull();
  });
});

describe('主窗页签条：无幽灵页签、无占位卡、固定新建按钮与拖拽重排', () => {
  it('reorderTab 与 resolveActiveDockedTab 正确重排与回落相邻在位页签', () => {
    const list = [
      tab({ id: 't1', title: '一' }),
      tab({ id: 't2', title: '二', detachedWindowId: 'win_2' }),
      tab({ id: 't3', title: '三' }),
    ];
    expect(reorderTab(list, 't3', 0).map((item) => item.id)).toEqual(['t3', 't1', 't2']);
    expect(resolveActiveDockedTab(list, 'primary', 't2')?.id).toBe('t3');
  });

  it('已拖出的页签不在主窗页签条显示幽灵项，也不显示原位占位卡；+ 按钮固定在 tablist 外侧', () => {
    const tabs: WorkbenchTabState[] = [
      tab({ id: 't_det', kind: 'terminal', title: '已拖出终端', detachedWindowId: 'win_01' }),
      tab({ id: 't_1', kind: 'menu', title: '标签一' }),
      tab({ id: 't_2', kind: 'menu', title: '标签二' }),
      tab({ id: 't_3', kind: 'menu', title: '标签三' }),
      tab({ id: 't_4', kind: 'menu', title: '标签四' }),
    ];
    const html = textOf(
      renderToString(
        <RightWorkbench
          sessionId="s1"
          workspaceRoot="D:/ws"
          sessionFileChanges={[]}
          themeMode="light"
          tabs={tabs}
          activePrimaryTabId="t_det"
          activeSecondaryTabId={null}
          splitOpen={false}
          isFullscreen={false}
          layoutEnabled
          onAddTab={noop}
          onSelectTab={noop}
          onCloseTab={noop}
          onToggleSplit={noop}
          onToggleFullscreen={noop}
          onCloseWorkbench={noop}
          onDetachTab={noop}
        />,
      ),
    );
    expect(html).not.toContain('已拖出终端');
    expect(html).not.toContain('已拖出为独立窗口');
    expect(html).not.toContain('↗');
    expect(html).toContain('标签一');
    expect(html).toContain('新建工作台页签');
  });
});
