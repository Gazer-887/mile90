import React from 'react';
import type * as ReactModule from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type * as HostBridgeModule from '../../src/renderer/src/services/host-bridge';
import type { ContextXrayItem, ContextXraySettingsSection, ContextXraySnapshot } from '../../src/shared/contracts';
import { ContextXrayPanel, ContextXrayView } from '../../src/renderer/src/components/chat/ContextXrayPanel';
import { UsageBar } from '../../src/renderer/src/components/chat/UsageBar';
import { TwinRailPopover, type TwinRailPopoverProps } from '../../src/renderer/src/components/chat/TwinRailPopover';
import usageBarSource from '../../src/renderer/src/components/chat/UsageBar.tsx?raw';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index';

interface HookRuntime {
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useRef: <T>(initial: T) => { current: T };
  useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => T;
}

let activeRuntime: HookRuntime | null = null;
let mockBridge: {
  getContextXray?: (sessionId: string) => Promise<ContextXraySnapshot>;
  setContextBlock?: (input: { sessionId: string; key: string; blocked: boolean }) => Promise<ContextXraySnapshot>;
} | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const patched = {
    ...actual,
    useState: (initial: unknown) =>
      activeRuntime ? activeRuntime.useState(initial) : actual.useState(initial),
    useRef: (initial: unknown) =>
      activeRuntime ? activeRuntime.useRef(initial) : actual.useRef(initial),
    useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime ? activeRuntime.useEffect(run, deps) : actual.useEffect(run, deps),
    useCallback: (fn: (...args: never[]) => unknown, deps?: unknown[]) =>
      activeRuntime ? activeRuntime.useCallback(fn, deps ?? []) : actual.useCallback(fn, deps ?? []),
    useSyncExternalStore: (subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown, getServerSnapshot?: () => unknown) =>
      activeRuntime ? getSnapshot() : actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot),
  };
  return {
    ...patched,
    default: patched,
  };
});

vi.mock('../../src/renderer/src/services/host-bridge', async () => {
  const actual = await vi.importActual<typeof HostBridgeModule>(
    '../../src/renderer/src/services/host-bridge',
  );
  return {
    ...actual,
    getBridgeOrNull: () => mockBridge,
  };
});

function findElements(node: unknown, predicate: (el: React.ReactElement) => boolean): React.ReactElement[] {
  const out: React.ReactElement[] = [];
  const visit = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (React.isValidElement(cur)) {
      if (predicate(cur)) out.push(cur);
      const props = cur.props as { children?: unknown; trigger?: unknown };
      if (props.trigger) visit(props.trigger);
      if (props.children) visit(props.children);
    }
  };
  visit(node);
  return out;
}

/** 上下文透视镜浮层（M6-5 第 2 项）：纯展示部分按真实渲染输出断言。 */
function item(patch: Partial<ContextXrayItem>): ContextXrayItem {
  return {
    key: 'environment.summary', layer: 'environment', label: '运行环境摘要', detail: null, tokens: 120,
    blockable: false, blocked: false, injected: true, lockedReason: '系统必需：模型据此判断系统、终端与权限',
    settingsSection: null, duplicateOf: null, affectsPrefixCache: false, ...patch,
  };
}

function snapshot(items: ContextXrayItem[], patch: Partial<ContextXraySnapshot> = {}): ContextXraySnapshot {
  return {
    sessionId: 's', turnId: 't', recordedAt: '2026-11-24T03:30:00.000Z', estimated: true,
    totalTokens: items.reduce((sum, row) => sum + (row.injected ? row.tokens : 0), 0),
    items, emptyLayers: [], blockedKeys: [], ...patch,
  };
}

describe('上下文透视镜浮层', () => {
  it('发首条消息前显示「发送后可见」', () => {
    const html = renderToString(<ContextXrayView snapshot={snapshot([], { turnId: null, recordedAt: null })} />);
    expect(html).toContain('发送后可见');
    expect(html).not.toContain('估算 ');
  });

  it('可屏蔽层给开关、必需层给锁与原因，屏蔽状态、重复注入、空层与去设置都如实呈现', () => {
    const html = renderToString(
      <ContextXrayView
        snapshot={snapshot([
          item({}),
          item({ key: 'memory.static', layer: 'memory', label: '用户画像与长期记忆（常驻部分）', tokens: 300, blockable: true,
            lockedReason: null, settingsSection: 'agents-memory', affectsPrefixCache: true }),
          item({ key: 'memory.tail', layer: 'memory', label: '本轮相关记忆（按输入召回）', tokens: 0, blockable: true,
            blocked: true, injected: false, lockedReason: null }),
          item({ key: 'rule.always:x', layer: 'rules', label: '常驻规则：X', tokens: 80, duplicateOf: 'environment.summary',
            settingsSection: 'agents-skills', lockedReason: '常驻规则，要停用请到技能与规则设置' }),
        ], { emptyLayers: ['hooks', 'mcp'] })}
        onToggle={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(html.replaceAll('<!-- -->', '')).toContain('估算 <span');
    expect(html).toContain('500');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-label="本会话屏蔽：用户画像与长期记忆（常驻部分）"');
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="本会话屏蔽：本轮相关记忆（按输入召回）"/);
    expect(html).toContain('aria-label="系统必需：模型据此判断系统、终端与权限"');
    expect(html).toContain('上轮未带入');
    expect(html).toContain('与「运行环境摘要」内容重复');
    expect(html.replace(/<!-- -->/g, '')).toContain('未带入 钩子、外部工具');
    expect(html.match(/去设置/g)?.length).toBe(2);
    // 前提校准：不传设置跳转时不出现「去设置」
    const bare = renderToString(<ContextXrayView snapshot={snapshot([item({ settingsSection: 'agents-skills' })])} />);
    expect(bare).not.toContain('去设置');
  });

  it('挂在输入框下方上下文圆环的浮层里（Design.md），不在顶栏，且去设置时先关浮层', () => {
    const ringStart = usageBarSource.indexOf('data-metrics-seg="context"');
    expect(ringStart).toBeGreaterThan(-1);
    const ringEnd = usageBarSource.indexOf('</TwinRailPopover>', ringStart);
    expect(ringEnd).toBeGreaterThan(ringStart);
    const ringSlice = usageBarSource.slice(ringStart, ringEnd);
    expect(ringSlice).toContain('<TwinRailPopover');
    expect(ringSlice).toContain('trigger={');
    expect(ringSlice).toContain("ariaLabel={t('chat.usageContextWindow'");
    expect(ringSlice).toContain('<ContextXrayPanel');
    expect(ringSlice).toContain('refreshKey=');
    expect(ringSlice).toContain("open={controller.isOpen('context')}");
    expect(ringSlice).toContain('onOpenChange={setContextPopoverOpen}');
  });

  it('透视镜展示真实剪枝数，UsageBar 的剪枝与 Shadow 状态按中英双语渲染', () => {
    const previousLocale = getLocale();
    try {
      setActiveLocale('zh-CN');
      const xray = renderToString(<ContextXrayView snapshot={snapshot([item({})], { prunedToolCount: 3 })} />);
      expect(xray).toContain('data-context-pruned="3"');
      expect(xray).toContain('已剪枝 3 条工具输出');

      const pruned = renderToString(<UsageBar usage={null} compaction={{
        sessionId: 's', prunedToolCount: 2, prunedTokens: 20_000, shadowReady: false, shadowPending: false,
      }} />);
      expect(pruned).toContain('data-compaction-status="true"');
      expect(pruned).toContain('已剪枝 2 条工具输出');
      expect(pruned).not.toContain('压缩摘要已就绪');

      const pending = renderToString(<UsageBar usage={null} compaction={{
        sessionId: 's', prunedToolCount: 2, prunedTokens: 20_000, shadowReady: false, shadowPending: true,
      }} />);
      expect(pending).toContain('正在准备压缩摘要');
      expect(pending).not.toContain('已剪枝 2 条工具输出');

      const ready = renderToString(<UsageBar usage={null} compaction={{
        sessionId: 's', prunedToolCount: 2, prunedTokens: 20_000, shadowReady: true, shadowPending: false,
      }} />);
      expect(ready).toContain('压缩摘要已就绪');
      expect(ready).not.toContain('已剪枝 2 条工具输出');
      expect(renderToString(<UsageBar usage={null} compaction={{
        sessionId: 's', prunedToolCount: 0, prunedTokens: 0, shadowReady: false, shadowPending: false,
      }} />)).not.toContain('data-compaction-status');

      setActiveLocale('en-US');
      const english = renderToString(<UsageBar usage={null} compaction={{
        sessionId: 's', prunedToolCount: 4, prunedTokens: 20_000, shadowReady: false, shadowPending: false,
      }} />);
      expect(english).toContain('Pruned 4 tool outputs');
      expect(english).not.toContain('已剪枝');
    } finally {
      setActiveLocale(previousLocale);
    }
  });

  it('前缀缓存失效提示以警示色呈现', () => {
    const html = renderToString(
      <ContextXrayView
        snapshot={snapshot([item({})])}
        notice="下轮无法复用这部分缓存，回复可能稍慢。"
      />,
    );
    expect(html).toContain('下轮无法复用这部分缓存，回复可能稍慢。');
    expect(html).toContain('text-[var(--status-warning)]');
  });

  it('ContextXrayPanel 点击屏蔽 memory.static 后展示「下轮无法复用这部分缓存」提示', async () => {
    const memoryStatic = item({
      key: 'memory.static',
      layer: 'memory',
      label: '用户画像与长期记忆（常驻部分）',
      tokens: 300,
      blockable: true,
      blocked: false,
      injected: true,
      lockedReason: null,
      settingsSection: 'agents-memory',
      affectsPrefixCache: true,
    });
    const initialSnap = snapshot([memoryStatic]);
    const blockedSnap = snapshot([{ ...memoryStatic, blocked: true }]);

    mockBridge = {
      getContextXray: vi.fn(async () => initialSnap),
      setContextBlock: vi.fn(async () => blockedSnap),
    };

    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const cleanups: Array<() => void> = [];
    let lastTree: React.ReactElement | null = null;

    const renderOnce = () => {
      let sIdx = 0;
      let rIdx = 0;
      const pending: Array<() => (() => void) | undefined> = [];
      activeRuntime = {
        useState: (initial) => {
          const idx = sIdx++;
          if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          return [
            states[idx] as never,
            (next) => {
              states[idx] = typeof next === 'function' ? (next as (p: unknown) => unknown)(states[idx]) : next;
            },
          ];
        },
        useRef: (initial) => {
          const idx = rIdx++;
          if (!(idx in refs)) refs[idx] = { current: initial };
          return refs[idx] as never;
        },
        useEffect: (run) => {
          pending.push(run);
        },
        useCallback: (fn) => fn,
      };
      lastTree = ContextXrayPanel({ sessionId: 's1', refreshKey: 1 }) as React.ReactElement;
      if (cleanups.length === 0) {
        for (const run of pending) {
          const c = run();
          if (c) cleanups.push(c);
        }
      }
    };

    renderOnce();
    await Promise.resolve();
    await Promise.resolve();
    renderOnce();

    const viewProps = lastTree!.props as {
      snapshot: ContextXraySnapshot | null;
      notice: string | null;
      onToggle: (it: ContextXrayItem) => void;
    };
    expect(viewProps.snapshot?.items[0]?.key).toBe('memory.static');

    viewProps.onToggle(memoryStatic);
    await Promise.resolve();
    await Promise.resolve();
    renderOnce();

    const updatedProps = lastTree!.props as { notice: string | null; snapshot: ContextXraySnapshot | null };
    expect(mockBridge.setContextBlock).toHaveBeenCalledWith({
      sessionId: 's1',
      key: 'memory.static',
      blocked: true,
    });
    expect(updatedProps.notice).toContain('下轮无法复用这部分缓存');

    for (const c of cleanups) c();
    activeRuntime = null;
    mockBridge = null;
  });

  it('点击「去设置」触发 onOpenSettings(section)，且在 UsageBar 包装下点击后浮层会收起', () => {
    const onOpenSettings = vi.fn();
    activeRuntime = {
      useState: () => { throw new Error('ContextXrayView should only read its props'); },
      useRef: (initial) => ({ current: initial }),
      useEffect: () => {},
      useCallback: (fn) => fn,
    };
    const viewTree = ContextXrayView({
      snapshot: snapshot([
        item({
          key: 'memory.static',
          layer: 'memory',
          label: '常驻记忆',
          settingsSection: 'agents-memory',
        }),
      ]),
      onOpenSettings,
    });
    const buttons = findElements(
      viewTree,
      (el) => el.type === 'button' && typeof (el.props as { onClick?: unknown }).onClick === 'function',
    );
    expect(buttons.length).toBe(1);
    (buttons[0]!.props as { onClick: () => void }).onClick();
    expect(onOpenSettings).toHaveBeenCalledWith('agents-memory');

    // 验证 UsageBar 包装：打开浮层后，经由 ContextXrayPanel 触发 onOpenSettings 会先收起浮层并透传 section
    const states: unknown[] = [];
    const renderUsageBar = () => {
      let sIdx = 0;
      activeRuntime = {
        useState: (initial) => {
          const idx = sIdx++;
          if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          return [
            states[idx] as never,
            (next) => {
              states[idx] = typeof next === 'function' ? (next as (p: unknown) => unknown)(states[idx]) : next;
            },
          ];
        },
        useRef: (initial) => ({ current: initial }),
        useEffect: () => {},
        useCallback: (fn) => fn,
      };
      return UsageBar({
        usage: null,
        sessionId: 's1',
        onOpenSettings,
      }) as React.ReactElement;
    };

    const getContextPopover = () => {
      const segments = findElements(renderUsageBar(), (el) =>
        (el.props as Record<string, unknown>)['data-metrics-seg'] === 'context');
      expect(segments).toHaveLength(1);
      const popovers = findElements(segments[0], (el) => el.type === TwinRailPopover);
      expect(popovers).toHaveLength(1);
      return popovers[0]!.props as TwinRailPopoverProps;
    };
    try {
      const closed = getContextPopover();
      expect(closed.open).toBe(false);
      closed.onOpenChange(true);
      const opened = getContextPopover();
      expect(opened.open).toBe(true);
      const panels = findElements(opened.children, (el) => el.type === ContextXrayPanel);
      expect(panels).toHaveLength(1);
      const panelOnOpenSettings = (panels[0]!.props as { onOpenSettings?: (s: ContextXraySettingsSection) => void }).onOpenSettings;
      expect(panelOnOpenSettings).toBeTypeOf('function');
      onOpenSettings.mockImplementationOnce(() => { expect(getContextPopover().open).toBe(false); });
      panelOnOpenSettings!('agents-skills');
      expect(onOpenSettings).toHaveBeenCalledWith('agents-skills');
      expect(getContextPopover().open).toBe(false);
    } finally {
      activeRuntime = null;
    }
  });
});
