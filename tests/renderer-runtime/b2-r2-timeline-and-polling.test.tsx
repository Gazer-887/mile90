import type * as React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message, Turn } from '../../src/shared/contracts';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import { startBrowserLayoutPolling } from '../../src/renderer/src/components/workbench/BrowserPane';
import { useSessionTimers } from '../../src/renderer/src/hooks/useSessionTimers';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(await vi.importActual<typeof React>('react'));
});
const list = vi.hoisted(() => vi.fn<() => Promise<{ status: string; fireAt: string }[]>>());
vi.mock('../../src/renderer/src/services/host-bridge', async original => ({
  ...await original<object>(), getBridgeOrNull: () => ({ listSessionTimers: list }),
}));

const cleanup: (() => void)[] = [];
function mount<T>(render: () => T) {
  const hooks = createHookRuntime();
  cleanup.push(hooks.cleanupEffects);
  return (attach?: (tree: T) => void) => {
    setActiveHookRuntime(hooks.runtime);
    hooks.beginRender();
    const tree = render();
    attach?.(tree);
    hooks.flushEffects();
    return tree;
  };
}

function visibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  list.mockReset().mockResolvedValue([]);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', body: {}, querySelector: vi.fn() }));
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    document, location: { search: '' }, innerWidth: 820, matchMedia: () => new EventTarget(),
    setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
  }));
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  setActiveHookRuntime(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function timeline(size = 65) {
  const turns = Array.from({ length: size }, (_, i) => ({
    id: 'r' + i, status: 'completed', startedAt: new Date(i * 1000).toISOString(),
  })) as Turn[];
  const messages = turns.map((turn, seq) => ({
    id: 'm' + seq, turnId: turn.id, seq, sessionId: 's', role: 'user', content: '消息' + seq,
    createdAt: turn.startedAt, status: 'completed',
  })) as Message[];
  const container = Object.assign(new EventTarget(), {
    scrollTop: 0, scrollHeight: 1000, clientHeight: 300, getBoundingClientRect: () => ({ top: 0 }),
    scrollTo({ top }: { top: number }) { this.scrollTop = top; },
  });
  const props = {
    sessionId: 's', messages, turns, approvalAudits: [], fileChanges: [], onOpenFileDiff: vi.fn(),
    findActive: false, findTarget: null as React.ComponentProps<typeof TimelineList>['findTarget'],
  };
  const render = mount(() => TimelineList(props));
  const refresh = () => {
    const tree = render(root => {
      const scroll = findElementNode(root, el => String(el.props.className).includes('timeline-scroll'));
      (scroll!.props.ref as { current: unknown }).current = container;
    });
    const rows: React.ReactElement<Record<string, unknown>>[] = [];
    findElementNode(tree, el => {
      if (el.props.group && typeof el.props.index === 'number') rows.push(el);
      return false;
    });
    const bar = findElementNode(tree, el => el.props['data-timeline-segmented-bar'] === '');
    const buttons = bar?.props.children as React.ReactElement<{ onClick: () => void; children: string }>[] | undefined;
    return { rows, bar, buttons };
  };
  return { props, refresh, container };
}

it('末尾 40 轮保留真实序号，前插 25 轮补偿滚动且切会话重置', () => {
  const { refresh, container, props } = timeline();
  const initial = refresh();
  expect(initial.rows).toHaveLength(40);
  expect(initial.rows[0]?.props.index).toBe(25);
  expect(initial.rows.at(-1)?.props.index).toBe(64);
  expect(initial.buttons?.[0]?.props.children).toMatch(/25.*25/);
  container.scrollTop = 130;
  initial.buttons![0]!.props.onClick();
  container.scrollHeight += 625;
  const expanded = refresh();
  expect(expanded.rows).toHaveLength(65);
  expect(expanded.bar).toBeNull();
  expect(container.scrollTop).toBe(755);
  props.messages = [...props.messages];
  refresh();
  expect(container.scrollTop).toBe(755);
  props.sessionId = 'other';
  expect(refresh().rows).toHaveLength(40);
});

it('逐段展示、显示全部共用锚点', () => {
  const { refresh, container } = timeline(103);
  const first = refresh();
  container.scrollTop = 20;
  first.buttons![0]!.props.onClick();
  container.scrollHeight += 100;
  const second = refresh();
  expect(second.rows).toHaveLength(80);
  second.buttons![1]!.props.onClick();
  container.scrollHeight += 50;
  expect(refresh().rows).toHaveLength(103);
  expect(container.scrollTop).toBe(170);
});

it('查找第 1 轮时立即挂载目标消息，清空查找后仍保留该轮', () => {
  const { refresh, props, container } = timeline();
  expect(refresh().rows).toHaveLength(40);
  container.scrollTop = 120;
  props.findActive = true;
  refresh();
  container.scrollHeight += 400;
  props.findTarget = { messageId: 'm0', area: 'content', seq: 1, occurrence: 0 };
  const { rows } = refresh();
  expect(rows).toHaveLength(65);
  const first = rows[0]!;
  expect(first.props.turnFindTarget).toBe(props.findTarget);
  const component = first.type as unknown as { type: React.FC };
  const render = mount(() => component.type(first.props));
  const bubble = findElementNode(render(), el => el.props.id === 'm0' && el.props.reveal === true);
  expect(bubble).toBeTruthy();
  const body = mount(() => (bubble!.type as React.FC)(bubble!.props));
  expect(findElementNode(body(), el => el.props['data-message-id'] === 'm0')).toBeTruthy();
  props.findTarget = null;
  props.findActive = false;
  container.scrollTop = 0;
  expect(refresh().rows).toHaveLength(65);
  expect(container.scrollTop).toBe(520);
});

it('隐藏时暂停 IPC，可见时补读，空闲 10 秒、有任务 3 秒，本地时钟每秒走动', async () => {
  visibility('hidden');
  let session = 's';
  const render = mount(() => useSessionTimers(session));
  render();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(list).not.toHaveBeenCalled();
  visibility('visible');
  render();
  expect(list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(list).toHaveBeenCalledTimes(1);
  list.mockResolvedValue([{ status: 'pending', fireAt: new Date(Date.now() + 10_001).toISOString() }]);
  await vi.advanceTimersByTimeAsync(1);
  expect(list).toHaveBeenCalledTimes(2);
  render();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(render().remainingSeconds).toBe(9);
  expect(list).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(list).toHaveBeenCalledTimes(3);
  visibility('hidden');
  render();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(list).toHaveBeenCalledTimes(3);
  session = 'next';
  render();
  visibility('visible');
  render();
  expect(list).toHaveBeenCalledTimes(4);
  expect(list).toHaveBeenLastCalledWith('next');
  cleanup.pop()!();
  visibility('visible');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(list).toHaveBeenCalledTimes(4);
});

it('浏览器只在活动且可见时每秒同步，重新可见立即同步，卸载解绑', () => {
  const sync = vi.fn();
  const inactive = startBrowserLayoutPolling(false, sync);
  vi.advanceTimersByTime(2_000);
  expect(sync).not.toHaveBeenCalled();
  inactive();
  const stop = startBrowserLayoutPolling(true, sync);
  vi.advanceTimersByTime(999);
  expect(sync).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(sync).toHaveBeenCalledOnce();
  visibility('hidden');
  vi.advanceTimersByTime(5_000);
  expect(sync).toHaveBeenCalledOnce();
  visibility('visible');
  expect(sync).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1_000);
  expect(sync).toHaveBeenCalledTimes(3);
  stop();
  visibility('visible');
  vi.advanceTimersByTime(2_000);
  expect(sync).toHaveBeenCalledTimes(3);
});

it('K-01 回归：精简 document 桩（无 addEventListener/removeEventListener）下兜底轮询不抛错且可清理', () => {
  const sync = vi.fn();
  vi.stubGlobal('document', { body: {}, querySelectorAll: () => [] });
  let stop: (() => void) | undefined;
  expect(() => { stop = startBrowserLayoutPolling(true, sync); }).not.toThrow();
  vi.advanceTimersByTime(2_000);
  expect(sync).toHaveBeenCalledTimes(2);
  stop!();
  vi.advanceTimersByTime(3_000);
  expect(sync).toHaveBeenCalledTimes(2);

  vi.stubGlobal('document', { body: {}, visibilityState: 'hidden' });
  const hiddenStop = startBrowserLayoutPolling(true, sync);
  vi.advanceTimersByTime(5_000);
  expect(sync).toHaveBeenCalledTimes(2);
  hiddenStop();

  const inactiveStop = startBrowserLayoutPolling(false, sync);
  inactiveStop();
  expect(sync).toHaveBeenCalledTimes(2);
});

it('useSessionTimers：sessionId 为空期间仍同步可见性，hidden 中切会话零 IPC，回可见补读并在卸载后解绑', async () => {
  let session: string | null = null;
  const render = mount(() => useSessionTimers(session));
  render();
  visibility('hidden');
  render();
  session = 's-hidden';
  render();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).not.toHaveBeenCalled();

  visibility('visible');
  render();
  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenLastCalledWith('s-hidden');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(list).toHaveBeenCalledTimes(2);

  cleanup.pop()!();
  await vi.advanceTimersByTimeAsync(30_000);
  visibility('hidden');
  visibility('visible');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).toHaveBeenCalledTimes(2);
});

it('useSessionTimers：pending 3s 与空闲 10s 双向切换，隐藏暂停 tick 后回可见立即按真实时钟校准', async () => {
  visibility('hidden');
  list.mockResolvedValue([{ status: 'pending', fireAt: new Date(Date.now() + 20_000).toISOString() }]);
  let session: string | null = 's';
  const render = mount(() => useSessionTimers(session));
  render();
  visibility('visible');
  render();
  expect(list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  render();
  expect(render().remainingSeconds).toBe(20);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(list).toHaveBeenCalledTimes(2);

  list.mockResolvedValue([]);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(list).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(0);
  expect(render().pending).toBeNull();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(list).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(7_000);
  expect(list).toHaveBeenCalledTimes(4);

  list.mockResolvedValue([{ status: 'pending', fireAt: new Date(Date.now() + 50_000).toISOString() }]);
  session = 's2';
  render();
  await vi.advanceTimersByTimeAsync(0);
  render();
  render();
  expect(list).toHaveBeenCalledTimes(5);
  expect(render().remainingSeconds).toBe(50);
  visibility('hidden');
  render();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(list).toHaveBeenCalledTimes(5);
  visibility('visible');
  render();
  expect(list).toHaveBeenCalledTimes(6);
  expect(render().remainingSeconds).toBe(38);
});

function realisticTimeline(size = 65) {
  const buildSession = (prefix: string, n: number) => {
    const turns = Array.from({ length: n }, (_, i) => ({
      id: `${prefix}r${i}`, status: 'completed', startedAt: new Date(i * 1000).toISOString(),
    })) as Turn[];
    const messages = turns.map((turn, seq) => ({
      id: `${prefix}m${seq}`, turnId: turn.id, seq, sessionId: prefix, role: 'user', content: '消息' + seq,
      createdAt: turn.startedAt, status: 'completed',
    })) as Message[];
    return { turns, messages };
  };
  const s1 = buildSession('s', size);
  const s2 = buildSession('o', size);
  const ROW = 100, BAR_H = 40, CLIENT_H = 400;
  let rawScrollTop = 0;
  let scrollHeight = 0;
  const scrollCalls: number[] = [];
  const eventTarget = new EventTarget();
  const container = {
    clientHeight: CLIENT_H,
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
    get scrollHeight() { return scrollHeight; },
    get scrollTop() { return rawScrollTop; },
    set scrollTop(v: number) { rawScrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - CLIENT_H))); },
    getBoundingClientRect: () => ({ top: 0 }),
    scrollTo({ top }: { top: number }) { container.scrollTop = top; scrollCalls.push(container.scrollTop); },
  };
  const props = {
    sessionId: 's', messages: s1.messages as Message[], turns: s1.turns as Turn[],
    approvalAudits: [], fileChanges: [], onOpenFileDiff: vi.fn(),
    findActive: false, findTarget: null as React.ComponentProps<typeof TimelineList>['findTarget'],
    reducedMotion: true,
  };
  const render = mount(() => TimelineList(props));
  const attachRefs = (rows: React.ReactElement<Record<string, unknown>>[]) => {
    const visit = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const item of node) visit(item); return; }
      const el = node as React.ReactElement<Record<string, unknown>>;
      if (typeof el.props?.ref === 'function') {
        (el.props.ref as (v: unknown) => void)({
          getBoundingClientRect: () => ({ top: 40 }), querySelectorAll: () => [],
          classList: { add() {}, remove() {} }, closest: () => null,
        });
      }
      visit(el.props?.children);
    };
    for (const row of rows) {
      const renderRow = row.props.render as (g: unknown, i: number, f: unknown) => unknown;
      visit(renderRow(row.props.group, row.props.index as number, row.props.turnFindTarget));
    }
  };
  const refresh = (withRefs = false) => {
    const currentRows: React.ReactElement<Record<string, unknown>>[] = [];
    const tree = render(root => {
      findElementNode(root, el => {
        if (el.props.group && typeof el.props.index === 'number') currentRows.push(el);
        return false;
      });
      scrollHeight = currentRows.length * ROW + (findElementNode(root, el => el.props['data-timeline-segmented-bar'] === '') ? BAR_H : 0);
      const scroll = findElementNode(root, el => String(el.props.className).includes('scroll-edge-feather'));
      if (scroll) (scroll.props.ref as { current: unknown }).current = container;
      if (withRefs) attachRefs(currentRows);
    });
    const rows: React.ReactElement<Record<string, unknown>>[] = [];
    findElementNode(tree, el => { if (el.props.group && typeof el.props.index === 'number') rows.push(el); return false; });
    const bar = findElementNode(tree, el => el.props['data-timeline-segmented-bar'] === '');
    const buttons = (bar?.props.children as React.ReactElement<{ onClick: () => void; children: string; className: string }>[] | undefined) ?? [];
    const tickButtons: React.ReactElement<{ 'data-tick-index': number; onClick: (e: { stopPropagation: () => void }) => void }>[] = [];
    findElementNode(tree, el => {
      if (typeof el.props['data-tick-index'] === 'number') tickButtons[el.props['data-tick-index'] as number] = el as never;
      return false;
    });
    const scroll = findElementNode(tree, el => String(el.props.className).includes('scroll-edge-feather'));
    return {
      rows, bar, buttons, tickButtons,
      onScroll: () => (scroll!.props.onScroll as () => void)(),
    };
  };
  const settle = (withRefs = false) => { refresh(withRefs); return refresh(withRefs); };
  return { props, refresh, settle, container, scrollCalls, s1, s2 };
}

it('分段条纯语义令牌无 hex/dark 类且 manual_ 轮次不计入隐藏数与序号', () => {
  const t = realisticTimeline(65);
  const manualTurns = Array.from({ length: 5 }, (_, i) => ({
    id: `manual_${i}`, status: 'completed', startedAt: new Date(0).toISOString(),
  })) as Turn[];
  const manualMessages = manualTurns.map((turn, i) => ({
    id: `mm${i}`, turnId: turn.id, seq: i, sessionId: 's', role: 'user', content: '手工编辑',
    createdAt: turn.startedAt, status: 'completed',
  })) as Message[];
  t.props.turns = [...manualTurns, ...t.s1.turns];
  t.props.messages = [...manualMessages, ...t.s1.messages];
  const first = t.settle();
  expect(first.rows).toHaveLength(40);
  expect(first.rows[0]?.props.index).toBe(25);
  expect(first.rows.at(-1)?.props.index).toBe(64);
  expect(first.rows.some(r => String((r.props.group as { turn: Turn }).turn.id).startsWith('manual_'))).toBe(false);
  expect(first.buttons[0]?.props.children).toBe('加载更早 25 轮（还有 25 轮）');
  const barCls = String(first.bar!.props.className);
  const btnCls = first.buttons.map(b => b.props.className).join(' ');
  expect(barCls).not.toContain('dark:');
  expect(barCls).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(btnCls).toContain('select-none');
  expect(btnCls).not.toContain('dark:');
  expect(btnCls).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
});

it('刻度轨点击未挂载早期刻度自动扩窗挂载目标并滚动定位，后续重渲不误拉回底部', () => {
  const t = realisticTimeline(65);
  const initial = t.settle(true);
  expect(initial.rows).toHaveLength(40);
  expect(initial.rows[0]?.props.index).toBe(25);
  const tick2 = initial.tickButtons[2]!;
  tick2.props.onClick({ stopPropagation() {} });
  const expanded = t.settle(true);
  expect(expanded.rows[0]?.props.index).toBe(2);
  expect(expanded.rows.some(r => (r.props.group as { userMessages: Message[] }).userMessages.some(m => m.id === 'sm2'))).toBe(true);
  expect(t.scrollCalls.length).toBeGreaterThan(0);
  expect(t.container.scrollTop).toBeLessThan(t.container.scrollHeight - t.container.clientHeight);
  const anchored = t.container.scrollTop;
  t.props.messages = [...t.props.messages];
  t.settle(true);
  expect(t.container.scrollTop).toBe(anchored);
});

it('K-04 回归：切会话首屏重置 40 轮；切回有非贴底记忆的会话先恢复其窗口再还原真实滚动坐标', () => {
  const t = realisticTimeline(65);
  const initial = t.settle();
  initial.buttons[1]!.props.onClick();
  const all = t.settle();
  expect(all.rows).toHaveLength(65);

  t.container.scrollTop = 5_500;
  expect(t.container.scrollHeight - t.container.scrollTop - t.container.clientHeight).toBeGreaterThan(24);
  all.onScroll();
  expect(t.container.scrollTop).toBe(5_500);

  t.props.sessionId = 'other';
  t.props.turns = t.s2.turns;
  t.props.messages = t.s2.messages;
  const other = t.settle();
  expect(other.rows).toHaveLength(40);

  t.props.sessionId = 's';
  t.props.turns = t.s1.turns;
  t.props.messages = t.s1.messages;
  const back = t.settle();
  expect(back.rows).toHaveLength(65);
  expect(back.rows[0]?.props.index).toBe(0);
  expect(t.container.scrollTop).toBe(5_500);
  expect(t.container.scrollTop).toBeLessThan(t.container.scrollHeight - t.container.clientHeight);
});

it('useSessionState：jsllFreshSession=1 清持久化会话并剥参，StrictMode 双初始化安全且后续普通刷新恢复常态', async () => {
  const store = new Map<string, string>([['jiushililu.active-session-id', 'old-session']]);
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  let currentUrl = new URL('file:///app/index.html?theme=dark&locale=zh-CN&jsllFreshSession=1');
  const replaceState = vi.fn((_state: unknown, _title: string, next?: string) => {
    if (next) currentUrl = new URL(next);
  });
  const win = window as unknown as Record<string, unknown>;
  win.sessionStorage = sessionStorage;
  win.history = { state: null, replaceState };
  win.location = {
    get search() { return currentUrl.search; },
    get href() { return currentUrl.href; },
  };

  vi.resetModules();
  const mod = await import('../../src/renderer/src/hooks/useSessionController');
  const mountFrom = (m: typeof mod) => mount(() => m.useSessionState({ appInfo: null } as never))();

  const first = mountFrom(mod);
  const secondInit = mountFrom(mod);
  expect(first.activeSessionId).toBeNull();
  expect(secondInit.activeSessionId).toBeNull();
  expect(sessionStorage.getItem('jiushililu.active-session-id')).toBeNull();
  expect(currentUrl.searchParams.get('jsllFreshSession')).toBeNull();
  expect(currentUrl.searchParams.get('theme')).toBe('dark');
  expect(currentUrl.searchParams.get('locale')).toBe('zh-CN');
  expect(replaceState).toHaveBeenCalledTimes(1);

  first.setActiveSessionId('user-picked');
  expect(sessionStorage.getItem('jiushililu.active-session-id')).toBe('user-picked');
  vi.resetModules();
  const reloaded = await import('../../src/renderer/src/hooks/useSessionController');
  expect(mountFrom(reloaded).activeSessionId).toBe('user-picked');
  expect(replaceState).toHaveBeenCalledTimes(1);

  // 前提校准（反事实对照）：无 jsllFreshSession 时同一份旧存储应当恢复旧会话
  store.set('jiushililu.active-session-id', 'old-session');
  currentUrl = new URL('file:///app/index.html?theme=dark&locale=zh-CN');
  vi.resetModules();
  const control = await import('../../src/renderer/src/hooks/useSessionController');
  expect(mountFrom(control).activeSessionId).toBe('old-session');
});
