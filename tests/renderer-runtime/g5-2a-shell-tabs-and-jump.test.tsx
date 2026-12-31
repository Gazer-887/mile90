import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Message, Session, Turn } from '@shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '@shared/desktop';
import { SETTINGS_SECTIONS } from '@shared/settings-sections';
import { getLocale, setActiveLocale, translate } from '../../src/shared/i18n/index.js';
import zh from '../../src/shared/i18n/locales/zh-CN/settings-foundation';
import en from '../../src/shared/i18n/locales/en-US/settings-foundation';
import sidePanelSource from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';
import timelineSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import { ChatHeader } from '../../src/renderer/src/components/chat/ChatHeader';
import {
  TimelineJumpButton, TimelineList, nextJumpDirection, nextWheelJumpDirection,
  findPreviousUserMessageOffset, scrollTimeline,
} from '../../src/renderer/src/components/chat/TimelineList';
import { GeneralSettingsPane } from '../../src/renderer/src/components/settings/sections/GeneralSettingsPane';
import { SelectMenu } from '../../src/renderer/src/components/ui/SelectMenu';
import { SettingsNavigation } from '../../src/renderer/src/components/settings/sections/SettingsNavigation';
import { sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import { SESSION_WORKSPACE_STORAGE_KEY } from '../../src/renderer/src/services/session-workspace-restore';
import overlay from '../../src/renderer/src/components/settings/SettingsOverlay.tsx?raw';
import app from '../../src/renderer/src/App.tsx?raw';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

type AnyEl = React.ReactElement<Record<string, unknown>>;

function collectNodes(node: unknown, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out);
    return out;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node);
    collectNodes(node.props.children, predicate, out);
    if (node.props.footer) collectNodes(node.props.footer, predicate, out);
  }
  return out;
}

function requireEl(node: unknown, predicate: (el: AnyEl) => boolean, label: string): AnyEl {
  const el = findElementNode(node, predicate) ?? collectNodes(node, predicate)[0] ?? null;
  if (!el) throw new Error(`缺少目标节点：${label}`);
  return el;
}

it('ChatHeader 顶行/子顶栏全组合不重复避让且 CSS 无第二行拖拽或 138px 内边距', async () => {
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
  expect(fs.readFileSync('src/main/window-chrome.ts', 'utf8')).toContain('TITLE_BAR_OVERLAY_HEIGHT = { main: 39, detached: 37 }');
  expect(fs.readFileSync('src/renderer/src/styles/tokens.css', 'utf8')).toContain('--window-controls-inset: 138px;');
  const subBlock = css.match(/\.chat-sub-header\s*\{[^}]*\}/)?.[0] ?? '';
  expect(subBlock).toContain('-webkit-app-region: no-drag');
  expect(subBlock).toContain('height: var(--topbar-h)');
  expect(subBlock).not.toMatch(/-webkit-app-region\s*:\s*drag\b/);
  expect(subBlock).not.toContain('window-controls-inset');
  expect(subBlock).not.toContain('padding-inline-end');
  expect(css).toContain('.window-topbar[data-window-controls]');
  const insetRule = css.match(/\.window-topbar\[data-window-controls\]\s*\{[^}]*\}/)?.[0] ?? '';
  expect(insetRule).toContain('padding-inline-end: var(--window-controls-inset)');
  expect(css).toContain('[data-workspace-content][data-primary-reserve=\'false\'] #session-pane-primary .window-topbar[data-window-controls]');
  const overrideBlock = css.match(/\[data-workspace-content\]\[data-primary-reserve='false'\][^{]*\{[^}]*\}/g) ?? [];
  expect(overrideBlock.length).toBeGreaterThanOrEqual(2);
  expect(overrideBlock[0]).toContain('padding-inline-end: 1rem');
  expect(overrideBlock.join('\n')).not.toMatch(/-webkit-app-region\s*:\s*drag\b/);
  expect(css.match(/-webkit-app-region\s*:\s*drag\b/g)).toHaveLength(1);

  for (const workbenchOpen of [false, true]) {
    for (const hasTabStrip of [false, true]) {
      for (const reserveWindowControls of [undefined, true, false]) {
        const reserve = reserveWindowControls ?? !workbenchOpen;
        const html = renderToStaticMarkup(
          <ChatHeader session={{ id: 'test', title: '测试', workspaceRoot: 'F:/test' } as Session}
            project={null} leftCollapsed={false} workbenchOpen={workbenchOpen}
            hasTabStrip={hasTabStrip} reserveWindowControls={reserveWindowControls}
            onExpandLeft={vi.fn()} onOpenWorkbench={vi.fn()} />,
        );
        const tag = html.split('>')[0]!;
        if (hasTabStrip) {
          expect(tag).toContain('chat-sub-header');
          expect(tag).not.toContain('window-topbar');
        } else {
          expect(tag).toContain('window-topbar');
        }
        expect(tag.includes('data-window-controls=""')).toBe(reserve);
      }
    }
  }

  expect(app).toContain('reserveWindowControls={reserveMainWindowControls}');
  expect(app).toContain('hasTabStrip={showSessionTabStrip}');
  expect(app).toContain("sessionOpenMode !== 'single' && sessionTabs.length > 1");
  expect(app).toContain("data-window-controls={!workbenchVisible ? '' : undefined}");
});

it('三处快跳入口统一使用 TimelineJumpButton 轻量圆形按钮且无 info 蓝底残留', () => {
  expect(app).toContain('<TimelineJumpButton');
  expect(sidePanelSource).toContain('<TimelineJumpButton');
  expect(timelineSource).toContain('<TimelineJumpButton {...jumpMeta} onJump={onJump} />');
  for (const source of [app, sidePanelSource, timelineSource]) {
    expect(source).not.toContain('variant="info"');
  }
  expect(timelineSource).toContain('onScroll={handleScroll}');
  expect(timelineSource).toContain('onWheel={handleWheel}');
});

const down = { direction: 'down' as const, accumDelta: 0, scrollTop: 600 };
const metrics = (scrollTop: number, scrollHeight = 1000) => ({ scrollTop, clientHeight: 400, scrollHeight });

it('同向累计满 36px 才翻转，反向抖动清空累计', () => {
  const first = nextJumpDirection(down, metrics(580));
  expect(first.direction).toBe('down');
  const jitter = nextJumpDirection(first, metrics(582));
  const almost = nextJumpDirection(jitter, metrics(547));
  expect(almost.direction).toBe('down');
  const up = nextJumpDirection(almost, metrics(546));
  expect(up).toMatchObject({ direction: 'up', visible: true });
  expect(nextJumpDirection(up, metrics(581)).direction).toBe('up');
  expect(nextJumpDirection(up, metrics(582))).toMatchObject({ direction: 'down', visible: false });
  expect(nextJumpDirection(up, metrics(48))).toMatchObject({ direction: 'down', visible: true });
  expect(nextJumpDirection(down, metrics(0, 599)).visible).toBe(false);
  expect(nextJumpDirection(down, metrics(0, 600)).visible).toBe(true);
  expect(nextJumpDirection(down, metrics(48, 600)).visible).toBe(false);
});

it('方向边界补强：35/36px 滞回阈值、48/49px 贴顶边界、160px 严格大于与 1.5 倍精确边界', () => {
  const bottom = { direction: 'down' as const, accumDelta: 0, scrollTop: 4600 };
  const m = (scrollTop: number, scrollHeight = 5000) => ({ scrollTop, clientHeight: 400, scrollHeight });
  const at35 = nextJumpDirection(bottom, m(4565));
  expect(at35).toMatchObject({ direction: 'down', accumDelta: -35, visible: false });
  expect(nextJumpDirection(at35, m(4564))).toMatchObject({ direction: 'up', accumDelta: 0, visible: true });

  const upState = { direction: 'up' as const, accumDelta: 0, scrollTop: 200 };
  expect(nextJumpDirection(upState, m(48))).toMatchObject({ direction: 'down', accumDelta: 0 });
  expect(nextJumpDirection(upState, m(49)).direction).toBe('up');

  expect(nextJumpDirection(bottom, m(0, 599))).toMatchObject({ visible: false, direction: 'down' });
  expect(nextJumpDirection(bottom, m(0, 600))).toMatchObject({ visible: true, direction: 'down' });
  expect(nextJumpDirection(bottom, m(40, 600))).toMatchObject({ visible: false }); // bottomGap = 160，严格 > 160
  expect(nextJumpDirection(bottom, m(39, 600))).toMatchObject({ visible: true }); // bottomGap = 161

  expect(nextWheelJumpDirection(bottom, -36, m(4600))).toMatchObject({ direction: 'up', visible: true, accumDelta: 0 });
  expect(nextWheelJumpDirection(bottom, -35, m(4600))).toMatchObject({ direction: 'down', visible: false });
});

it('长回复先回最近提问，再逐条向上，容忍 12px 贴边误差', () => {
  const anchors = [{ top: 30 }, { top: 360 }, { top: 1600 }];
  expect(findPreviousUserMessageOffset(anchors, 2000)).toBe(1600);
  expect(findPreviousUserMessageOffset(anchors, 1500)).toBe(360);
  expect(findPreviousUserMessageOffset(anchors, 372)).toBe(30); // 360 < 372-12=360 不成立，跳过 360
  expect(findPreviousUserMessageOffset(anchors, 373)).toBe(360); // 360 < 373-12=361 成立
  expect(findPreviousUserMessageOffset(anchors, 42)).toBeNull(); // 30 < 42-12=30 不成立
  expect(findPreviousUserMessageOffset(anchors, 43)).toBe(30); // 30 < 43-12=31 成立
  expect(findPreviousUserMessageOffset(anchors, 30)).toBeNull();
  expect(findPreviousUserMessageOffset([], 200)).toBeNull();
  const scrollTo = vi.fn();
  scrollTimeline({ scrollTo }, 360, true);
  scrollTimeline({ scrollTo }, 30, false);
  expect(scrollTo.mock.calls).toEqual([[{ top: 360, behavior: 'auto' }], [{ top: 30, behavior: 'smooth' }]]);
});

it('双向按钮有可访问名称、提示、button 类型与轻量圆形表面', () => {
  for (const direction of ['up', 'down'] as const) {
    const label = direction === 'up' ? '跳到上一条消息' : '回到底部';
    const html = renderToStaticMarkup(<TimelineJumpButton direction={direction} label={label} onJump={vi.fn()} />);
    expect(html).toContain('type="button"');
    expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain(`title="${label}"`);
    expect(html).toContain(`arrow-${direction}`);
    expect(html).toContain('rounded-full');
    expect(html).toContain('h-8 w-8');
    expect(html).toContain('bg-[var(--bg-elevated)]');
    expect(html).not.toContain('--status-info');
    expect(html).not.toContain('control-info');
  }
});

it('数据分组中英文均与全部子项不重名，侧栏 252px 且英文长标签不截断、820px 网格无横向溢出', () => {
  expect(zh['a.nav.group.data']).toBe('数据与系统');
  expect(en['a.nav.group.data']).toBe('Data & system');
  for (const dict of [zh, en]) {
    const labels = (dict as Record<string, string>);
    const dataChildren = SETTINGS_SECTIONS.filter(item => item.group === 'data');
    expect(dataChildren.length).toBeGreaterThanOrEqual(5);
    for (const child of dataChildren) {
      expect(labels[`a.nav.group.data`]).not.toBe(labels[`a.nav.${child.id}`]);
    }
    expect(labels['a.nav.group.data']).not.toBe(labels['a.nav.data-stats']);
  }
  expect(overlay).toContain('sm:grid-cols-[252px_minmax(0,1fr)]');
  expect(overlay).toContain('overflow-hidden');
  expect(overlay.match(/<main[^>]*>/)?.[0]).toContain('min-w-0');
  expect(overlay.match(/<aside[^>]*>/)?.[0]).toContain('sm:overflow-hidden');

  const prevLocale = getLocale();
  try {
    setActiveLocale('en-US');
    const html = renderToStaticMarkup(
      <SettingsNavigation activeSection="models" searchInputRef={{ current: null }} searchQuery=""
        onSearchChange={() => {}} onSelectSection={() => {}} />,
    );
    expect(html).not.toContain('truncate');
    expect(html).toContain('sm:whitespace-normal');
    expect(html).toContain('sm:break-words');
    expect(html.match(/<nav[^>]*>/)?.[0]).toContain('overflow-x-auto');
    for (const section of SETTINGS_SECTIONS) {
      const label = (en as Record<string, string>)[`a.nav.${section.id}`]!.replace(/&/g, '&amp;');
      expect(html).toContain(label);
    }
  } finally {
    setActiveLocale(prevLocale);
  }
});

it('sanitizeSettings 保留合法会话模式并对缺失或非法值回退 tabs', () => {
  expect(sanitizeSettings({ sessionOpenMode: 'single' }).sessionOpenMode).toBe('single');
  expect(sanitizeSettings({ sessionOpenMode: 'tabs' }).sessionOpenMode).toBe('tabs');
  expect(sanitizeSettings({}).sessionOpenMode).toBe('tabs');
  expect(sanitizeSettings({ sessionOpenMode: 'grid' as AppSettings['sessionOpenMode'] }).sessionOpenMode).toBe('tabs');
  expect(sanitizeSettings({ sessionOpenMode: undefined }).sessionOpenMode).toBe('tabs');
});

it('通用设置会话打开方式 SelectMenu 只提交 tabs/single，非法值忽略且缺省显示 tabs', () => {
  const prevWindow = globalThis.window;
  (globalThis as { window?: unknown }).window = undefined;
  const hook = createHookRuntime();
  const settings = sanitizeSettings({ sessionOpenMode: 'tabs' });
  const updateSettingsLatest = vi.fn(async (updater: (current: AppSettings) => AppSettings) => {
    updater(settings);
    return true;
  });
  try {
    setActiveHookRuntime(hook.runtime);
    hook.beginRender();
    const tree = GeneralSettingsPane({ visible: true, open: false, settings, appInfo: null, updateSettingsLatest });
    hook.flushEffects();
    const select = requireEl(tree, el => el.type === SelectMenu && el.props.ariaLabel === '会话打开方式', '会话打开方式 SelectMenu');
    expect(select.props.value).toBe('tabs');
    expect((select.props.options as Array<{ value: string }>).map(o => o.value)).toEqual(['tabs', 'single']);
    const onValueChange = select.props.onValueChange as (value: string) => void;
    onValueChange('single');
    expect(updateSettingsLatest).toHaveBeenCalledTimes(1);
    const updater = updateSettingsLatest.mock.calls[0]![0] as (current: AppSettings) => AppSettings;
    expect(updater(settings).sessionOpenMode).toBe('single');
    onValueChange('stack');
    expect(updateSettingsLatest).toHaveBeenCalledTimes(1);

    setActiveHookRuntime(hook.runtime);
    hook.beginRender();
    const fallbackTree = GeneralSettingsPane({
      visible: true, open: false, settings: { ...settings, sessionOpenMode: undefined }, appInfo: null, updateSettingsLatest,
    });
    expect(requireEl(fallbackTree, el => el.type === SelectMenu && el.props.ariaLabel === '会话打开方式', '缺省 SelectMenu').props.value).toBe('tabs');
  } finally {
    hook.cleanupEffects();
    setActiveHookRuntime(null);
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

function mountTimelineHarness(turnCount: number, scrollHeight: number, initialReducedMotion: boolean) {
  const offsets: Record<string, number> = {};
  const turns: Turn[] = [];
  const messages: Message[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    const turnId = `t${i}`;
    const uid = `u${i}`;
    turns.push({ id: turnId, sessionId: 's', status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-01-01' } as unknown as Turn);
    messages.push({ id: uid, sessionId: 's', turnId, role: 'user', content: `问题 ${i + 1}`, seq: i * 2 + 1, status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-01-01' } as unknown as Message);
    messages.push({ id: `a${i}`, sessionId: 's', turnId, role: 'assistant', content: `回答 ${i + 1} 内容足够长`, seq: i * 2 + 2, status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-01-01' } as unknown as Message);
    offsets[uid] = 300 + i * 1200;
  }

  const scrollTo = vi.fn(function (this: { scrollTop: number }, arg: { top: number }) {
    this.scrollTop = arg.top;
  });
  const container = Object.assign(new EventTarget(), {
    scrollTop: 0,
    scrollHeight,
    clientHeight: 400,
    scrollTo,
    getBoundingClientRect: () => ({ top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400 }),
  });

  const docStub = {
    body: { closest: () => null, style: {} },
    activeElement: null,
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const winStub = Object.assign(new EventTarget(), {
    document: docStub,
    location: { search: '' },
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as { window?: unknown }).window = winStub;
  (globalThis as { document?: unknown }).document = docStub;

  const hook = createHookRuntime();
  const subCleanups: Array<() => void> = [];
  let reducedMotion = initialReducedMotion;
  let lastSlot: { visible: boolean; onJump: () => void; meta?: { direction: 'up' | 'down'; label: string } } = {
    visible: false, onJump: () => undefined,
  };
  let tree: unknown = null;

  const refresh = () => {
    setActiveHookRuntime(hook.runtime);
    hook.beginRender();
    tree = TimelineList({
      sessionId: 's', turns, messages, fileChanges: [], approvalAudits: [],
      onOpenFileDiff: () => undefined, reducedMotion,
      renderJumpButton: (visible, onJump, meta) => {
        lastSlot = { visible, onJump, meta };
        return visible && meta ? <TimelineJumpButton {...meta} onJump={onJump} /> : null;
      },
    });
    const scroller = requireEl(tree, el => String(el.props.className ?? '').includes('timeline-scroll'), 'timeline-scroll');
    (scroller.props.ref as { current: unknown }).current = container;

    const turnEls = collectNodes(tree, el => el.props.group !== undefined && typeof el.props.render === 'function' && typeof el.props.index === 'number');
    const mountedUserIds: string[] = [];
    for (const turnEl of turnEls) {
      const memoType = turnEl.type as { type?: (p: Record<string, unknown>) => React.ReactNode };
      const fn = typeof memoType === 'function' ? memoType : memoType.type!;
      const sub = createHookRuntime();
      setActiveHookRuntime(sub.runtime);
      sub.beginRender();
      const turnTree = fn(turnEl.props);
      sub.flushEffects();
      subCleanups.push(sub.cleanupEffects);
      setActiveHookRuntime(hook.runtime);
      const group = turnEl.props.group as { turn: { id: string }; userMessages: Array<{ id: string }> };
      expect(group.userMessages).toHaveLength(1);
      const uid = group.userMessages[0]!.id;
      const userDiv = requireEl(turnTree, el => typeof el.props.className === 'string' && el.props.className.includes('group/user'), `用户消息 ${uid}`);
      (userDiv.props.ref as (node: unknown) => void)({
        getBoundingClientRect: () => ({ top: 100 + offsets[uid]! - container.scrollTop }),
      });
      mountedUserIds.push(uid);
    }
    hook.flushEffects();
    setActiveHookRuntime(null);
    return { mountedUserIds, firstTurnId: (turnEls[0]?.props.group as { turn: { id: string } } | undefined)?.turn.id };
  };

  const scrollerNode = () => requireEl(tree, el => String(el.props.className ?? '').includes('timeline-scroll'), 'timeline-scroll');
  const defaultJumpElement = () => {
    const local = createHookRuntime();
    const savedTop = container.scrollTop;
    try {
      let noSlotTree: unknown = null;
      for (let pass = 0; pass < 2; pass += 1) {
        setActiveHookRuntime(local.runtime);
        local.beginRender();
        noSlotTree = TimelineList({
          sessionId: 's', turns, messages, fileChanges: [], approvalAudits: [],
          onOpenFileDiff: () => undefined, reducedMotion,
        });
        const scroller = requireEl(noSlotTree, el => String(el.props.className ?? '').includes('timeline-scroll'), '默认分支 timeline-scroll');
        (scroller.props.ref as { current: unknown }).current = container;
        local.flushEffects();
        setActiveHookRuntime(null);
        if (pass === 0) {
          // 默认布局副作用会贴底隐藏按钮；这里模拟滚到顶后仅触发 onScroll 再取默认分支树。
          container.scrollTop = 0;
          setActiveHookRuntime(local.runtime);
          (scroller.props.onScroll as () => void)();
          setActiveHookRuntime(null);
        }
      }
      return collectNodes(noSlotTree, el => el.type === TimelineJumpButton)[0] ?? null;
    } finally {
      local.cleanupEffects();
      setActiveHookRuntime(null);
      container.scrollTop = savedTop;
    }
  };

  return {
    container,
    scrollTo,
    lastSlot: () => lastSlot,
    refresh,
    defaultJumpElement,
    scrollToPosition(top: number) {
      container.scrollTop = top;
      (scrollerNode().props.onScroll as () => void)();
      refresh();
    },
    wheel(deltaY: number) {
      const onWheel = scrollerNode().props.onWheel as ((e: { deltaY: number; deltaMode: number }) => void) | undefined;
      expect(typeof onWheel).toBe('function');
      onWheel!({ deltaY, deltaMode: 0 });
      refresh();
    },
    setReducedMotion(value: boolean) {
      reducedMotion = value;
      refresh();
    },
    cleanup() {
      for (const clean of subCleanups.splice(0)) clean();
      hook.cleanupEffects();
      setActiveHookRuntime(null);
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    },
  };
}

it('TimelineList 真 hook 挂载：短会话隐藏、贴顶只↓、贴底上滑滞回露↑、onWheel 接线与轻量按钮渲染', () => {
  const h = mountTimelineHarness(4, 5000, true);
  try {
    const mounted = h.refresh();
    expect(mounted.mountedUserIds).toEqual(['u0', 'u1', 'u2', 'u3']);

    // 短会话 < 1.5× 即使滚动也隐藏；恰达 1.5× 且远离底部时出现 ↓。
    h.container.scrollHeight = 599;
    h.scrollToPosition(0);
    expect(h.lastSlot().visible).toBe(false);
    expect(h.defaultJumpElement()).toBeNull();
    h.container.scrollHeight = 600;
    h.scrollToPosition(0);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'down', label: '回到底部' } });
    const defaultBtn = h.defaultJumpElement();
    expect(defaultBtn).not.toBeNull();
    expect(defaultBtn!.props.direction).toBe('down');
    expect(renderToStaticMarkup(<TimelineJumpButton direction={defaultBtn!.props.direction as 'up' | 'down'} label={defaultBtn!.props.label as string} onJump={defaultBtn!.props.onJump as () => void} />)).toContain('rounded-full');

    // 长会话贴顶只许 ↓；贴底隐藏，上滑累计满 36px 才露出 ↑。
    h.container.scrollHeight = 5000;
    h.scrollToPosition(0);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'down' } });
    h.scrollToPosition(4600);
    expect(h.lastSlot().visible).toBe(false);
    h.scrollToPosition(4565); // 上滑 35px，滞回内不翻转且贴底隐藏
    expect(h.lastSlot().visible).toBe(false);
    h.scrollToPosition(4564); // 再上滑 1px 累计 36px，翻 ↑ 且露
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'up', label: '跳到上一条消息' } });

    // 纯滚轮（不触发 onScroll）在贴底处翻向：连续两次 -18 满 -36 翻 ↑，第一次不翻。
    h.scrollToPosition(4550);
    h.scrollToPosition(4600); // 向下滚 50px 回到底部，方向回 ↓ 且贴底隐藏
    expect(h.lastSlot()).toMatchObject({ visible: false, meta: { direction: 'down' } });
    h.wheel(-18);
    expect(h.lastSlot()).toMatchObject({ visible: false, meta: { direction: 'down' } });
    h.wheel(-18);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'up' } });

    // 反向滚轮抖动清空累计：-20、+15、-25 不应翻出 ↑。
    h.scrollToPosition(4550);
    h.scrollToPosition(4600);
    expect(h.lastSlot()).toMatchObject({ visible: false, meta: { direction: 'down' } });
    h.wheel(-20);
    h.wheel(15);
    h.wheel(-25);
    expect(h.lastSlot()).toMatchObject({ visible: false, meta: { direction: 'down' } });
  } finally {
    h.cleanup();
  }
});

it('TimelineList ↑ 真接线逐条跳上一条用户消息、12px 容差、reducedMotion auto/smooth 与 ↓ 回底', () => {
  const h = mountTimelineHarness(4, 5000, true);
  try {
    h.refresh();
    // 偏移：u0=300, u1=1500, u2=2700, u3=3900（300 + i*1200）。
    h.scrollToPosition(4200);
    h.wheel(-40);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'up' } });

    h.scrollTo.mockClear();
    h.lastSlot().onJump(); // 4200 -> 3900
    h.refresh();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 3900, behavior: 'auto' });
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'up', label: '跳到上一条消息' } });

    h.lastSlot().onJump(); // 3900 -> 2700
    h.refresh();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 2700, behavior: 'auto' });
    expect(h.lastSlot().meta?.direction).toBe('up');

    // 12px 容差边界：停在被跳中消息下方恰 12px 处仍跳过它去上一条（2700 -> 1500）。
    h.container.scrollTop = 2712;
    h.refresh();
    expect(h.lastSlot().meta?.direction).toBe('up');
    h.lastSlot().onJump();
    h.refresh();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 1500, behavior: 'auto' });

    // 首个提问之前无可跳锚点且全部已挂载（scrollTop=300 时上方无更早锚点）：回顶并切回 ↓。
    h.lastSlot().onJump(); // 1500 -> 300
    h.refresh();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 300, behavior: 'auto' });
    h.lastSlot().onJump(); // 300 上方无更早用户消息 -> 回 0
    h.refresh();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'auto' });
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'down', label: '回到底部' } });

    // 曾处于 ↑ 方向时滚到 scrollTop<=48 贴顶区，状态机强制切回 ↓。
    h.scrollToPosition(200);
    h.wheel(-40);
    expect(h.lastSlot().meta?.direction).toBe('up');
    h.scrollToPosition(48);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'down' } });
    h.scrollToPosition(0);

    // ↓ 回底：reducedMotion 用 auto 且回底后隐藏；关闭 reducedMotion 用 smooth。
    h.lastSlot().onJump();
    h.refresh();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 5000, behavior: 'auto' });
    expect(h.lastSlot().visible).toBe(false);

    h.setReducedMotion(false);
    h.scrollToPosition(0);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'down' } });
    h.lastSlot().onJump();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 5000, behavior: 'smooth' });
    h.scrollToPosition(4200);
    h.wheel(-40);
    h.lastSlot().onJump();
    expect(h.scrollTo).toHaveBeenLastCalledWith({ top: 3900, behavior: 'smooth' });
  } finally {
    h.cleanup();
  }
});

it('TimelineList ↑ 在首个已挂载提问之前触发分段扩展并定位更早用户消息而非盲跳 0', () => {
  const h = mountTimelineHarness(60, 90000, true);
  try {
    const first = h.refresh();
    expect(first.mountedUserIds).toHaveLength(40);
    expect(first.firstTurnId).toBe('t20');
    expect(first.mountedUserIds).not.toContain('u19');

    h.scrollToPosition(120);
    h.wheel(-40);
    expect(h.lastSlot()).toMatchObject({ visible: true, meta: { direction: 'up' } });

    h.scrollTo.mockClear();
    h.lastSlot().onJump();
    h.refresh(); // 挂载新分段（含 u19）并执行 pendingTick layout effect
    // u19 内容偏移 = 300 + 19*1200 = 23100；scrollToTick 预留 20px 上边距 -> 23080。
    expect(h.scrollTo).toHaveBeenCalledWith({ top: 23080, behavior: 'auto' });
    expect(h.container.scrollTop).toBe(23080);
  } finally {
    h.cleanup();
  }
});

it('主窗切入单页保留分屏，连续换会话不累加，切回多页签恢复累加', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const sessions = ['one', 'two', 'three'].map(id => makeSession(id));
    const shell = mountHeadlessApp(mods, {
      listSessions: async () => sessions,
      getSession: async (id: string) => makeEmptyDetail(sessions.find(s => s.id === id)!),
      updateSettings: async (patch: Partial<AppSettings>) => ({ ...DEFAULT_HOST_APP_SETTINGS, ...patch }),
      saveDraft: async (input: unknown) => input,
    });
    const tabs = () => findElementNode(shell.tree(), node => String(node.props.className ?? '').split(' ').includes('session-tabstrip'));
    const side = () => findElementNode(shell.tree(), node => node.props.mainConversation === true);
    const switchMode = async (sessionOpenMode: 'single' | 'tabs') => {
      (shell.getLeftSidebarProps()!.onOpenSettings as () => void)();
      await shell.drain();
      const settings = findElementNode(shell.tree(), node => typeof node.props.onUpdateSettings === 'function')!.props;
      const update = settings.onUpdateSettings as (next: AppSettings) => Promise<boolean>;
      expect(await update({ ...settings.settings as AppSettings, sessionOpenMode })).toBe(true);
      (settings.onClose as () => void)();
      await shell.drain();
    };
    vi.stubGlobal('HTMLElement', class {});
    try {
      await shell.drain();
      const canvas = findElementNode(shell.tree(), node => node.props['data-session-drop-canvas'] !== undefined)!;
      (canvas.props.ref as { current: unknown }).current = { getBoundingClientRect: () => ({ width: 1020 }) };
      shell.renderOnce();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      const split = async () => {
        (shell.getLeftSidebarProps()!.onSessionCanvasDrop as (id: string, edge: string) => void)('two', 'right');
        await shell.drain();
        expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      };
      await split();
      expect(tabs()).toBeTruthy();
      await switchMode('single');
      expect(tabs()).toBeNull();
      expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      (side()!.props.onRequestClose as () => void)();
      await shell.drain();
      expect(side()).toBeNull();
      for (const id of ['two', 'three', 'one']) {
        shell.triggerSelectSessionFromSidebar(id);
        await shell.drain();
        expect(shell.getActiveComposerProps()?.sessionId).toBe(id);
        expect(tabs()).toBeNull();
      }
      await split();
      expect(tabs()).toBeNull();
      (side()!.props.onRequestClose as () => void)();
      await shell.drain();
      await switchMode('tabs');
      expect(tabs()).toBeNull();
      shell.triggerSelectSessionFromSidebar('three');
      await shell.drain();
      expect(tabs()).toBeTruthy();
    } finally {
      shell.unmount();
      vi.unstubAllGlobals();
    }
  });
});

function makeLayoutBridgeStub() {
  let snapshot = {
    revision: 1,
    mainBounds: null,
    main: {
      sessionId: null as string | null, open: false, fullscreen: false, split: false,
      activePrimaryTabId: null as string | null, activeSecondaryTabId: null as string | null,
      tabs: [] as unknown[],
    },
    detached: [] as unknown[],
    detachedConversations: [] as unknown[],
    conversationWindows: {} as Record<string, string>,
    mainSessionId: null as string | null,
  };
  const listeners = new Set<(next: typeof snapshot) => void>();
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of [...listeners]) listener(snapshot);
  };
  const detachSpy = vi.fn(async ({ sessionId }: { sessionId: string }) => {
    publish({
      ...snapshot,
      revision: snapshot.revision + 1,
      conversationWindows: { ...snapshot.conversationWindows, [sessionId]: 'win-detached-1' },
    });
    return snapshot;
  });
  return {
    bridge: {
      workbenchLayoutGet: async () => snapshot,
      workbenchLayoutGetWindowInfo: async () => null,
      onWorkbenchLayout: (listener: (next: typeof snapshot) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      workbenchLayoutPatchMain: async (patch: Record<string, unknown>) => {
        publish({ ...snapshot, revision: snapshot.revision + 1, main: { ...snapshot.main, ...patch } });
        return snapshot;
      },
      workbenchDetachConversation: detachSpy,
    },
    detachSpy,
  };
}

it('sessionOpenMode 全组合避让矩阵、草稿/运行/分屏保护与边缘拖挂/右键分屏/切回累加', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const sessions = ['one', 'two', 'three'].map(id => ({ ...makeSession(id), workspaceRoot: `/ws/${id}` }));
    let hostSettings = sanitizeSettings({ ...DEFAULT_HOST_APP_SETTINGS, sessionOpenMode: 'tabs' });
    const stopSpy = vi.fn(async () => undefined);
    const saveDraftSpy = vi.fn(async (input: unknown) => input);
    const layout = makeLayoutBridgeStub();
    const updateSettings = vi.fn(async (patch: Partial<AppSettings>) => {
      hostSettings = sanitizeSettings({ ...hostSettings, ...patch });
      return hostSettings;
    });
    const shell = mountHeadlessApp(mods, {
      ...layout.bridge,
      getSettings: async () => hostSettings,
      updateSettings,
      listSessions: async () => sessions,
      getSession: async (id: string) => makeEmptyDetail(sessions.find(s => s.id === id)!),
      stop: stopSpy,
      saveDraft: saveDraftSpy,
    });
    const tabs = () => findElementNode(shell.tree(), node => String(node.props.className ?? '').split(' ').includes('session-tabstrip'));
    const side = () => findElementNode(shell.tree(), node => node.props.mainConversation === true && Boolean(node.props.parentSession));
    const workspaceContent = () => findElementNode(shell.tree(), node => node.props['data-workspace-content'] !== undefined)!.props;
    const chatHeader = () => findElementNode(shell.tree(), node => typeof node.props.hasTabStrip === 'boolean' && Boolean(node.props.session))?.props as
      { hasTabStrip: boolean; reserveWindowControls?: boolean; workbenchOpen: boolean; onOpenWorkbench: () => void } | undefined;
    const switchMode = async (sessionOpenMode: 'single' | 'tabs') => {
      (shell.getLeftSidebarProps()!.onOpenSettings as () => void)();
      await shell.drain();
      const settings = findElementNode(shell.tree(), node => typeof node.props.onUpdateSettings === 'function')!.props;
      const update = settings.onUpdateSettings as (next: AppSettings) => Promise<boolean>;
      expect(await update({ ...settings.settings as AppSettings, sessionOpenMode })).toBe(true);
      expect(hostSettings.sessionOpenMode).toBe(sessionOpenMode); // 前提校准：模式确已落宿主
      (settings.onClose as () => void)();
      await shell.drain();
    };
    vi.stubGlobal('HTMLElement', class {});
    try {
      await shell.drain();
      const canvas = findElementNode(shell.tree(), node => node.props['data-session-drop-canvas'] !== undefined)!;
      (canvas.props.ref as { current: unknown }).current = { getBoundingClientRect: () => ({ width: 1020 }) };
      shell.renderOnce();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();

      // 初始单页 + 工作台关：主顶行避让 138px，无页签条。
      expect(tabs()).toBeNull();
      expect(chatHeader()).toMatchObject({ hasTabStrip: false, reserveWindowControls: true, workbenchOpen: false });
      expect(workspaceContent()['data-primary-reserve']).toBe('true');

      // 累加出第二页签：页签条接管 drag/避让，ChatHeader 转 chat-sub-header 不避让。
      shell.triggerSelectSessionFromSidebar('two');
      await shell.drain();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      expect(tabs()).toBeTruthy();
      expect(tabs()!.props['data-window-controls']).toBe('');
      expect(String(tabs()!.props.className)).toContain('window-topbar');
      expect(chatHeader()).toMatchObject({ hasTabStrip: true, reserveWindowControls: false });
      expect(workspaceContent()).toMatchObject({ 'data-primary-reserve': 'false', 'data-tab-strip': 'true' });

      // 打开工作台：顶行在右栏，主 pane 顶栏不避让；页签条也不占 138px。
      chatHeader()!.onOpenWorkbench();
      await shell.drain();
      expect(chatHeader()!.workbenchOpen).toBe(true);
      expect(chatHeader()!.reserveWindowControls).toBe(false);
      expect(tabs()!.props['data-window-controls']).toBeUndefined();
      expect(String(tabs()!.props.className).split(' ')).not.toContain('window-topbar');
      expect(workspaceContent()['data-primary-reserve']).toBe('false');

      const closeNode = findElementNode(shell.tree(), node => typeof node.props.onCloseWorkbench === 'function');
      expect(closeNode).not.toBeNull();
      (closeNode!.props.onCloseWorkbench as () => void)();
      await shell.drain();
      expect(chatHeader()!.workbenchOpen).toBe(false);

      // 右侧分屏后切单页：保留副栏、草稿不动、不触发保存/关闭事务、不停后台运行。
      (shell.getActiveComposerProps()!.onDraftChange as (text: string) => void)('单页切换保留草稿');
      await shell.drain();
      expect(String(shell.getActiveComposerProps()?.draft)).toContain('单页切换保留草稿');
      (shell.getLeftSidebarProps()!.onSessionCanvasDrop as (id: string, edge: string) => void)('two', 'right');
      await shell.drain();
      expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      expect(chatHeader()!.reserveWindowControls).toBe(false); // 页签条上方承担三键避让，副栏第二行也不避让
      expect(side()!.props.reserveWindowControls).toBe(false);

      saveDraftSpy.mockClear();
      await switchMode('single');
      expect(hostSettings.sessionOpenMode).toBe('single');
      expect(tabs()).toBeNull();
      expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      expect(chatHeader()!.reserveWindowControls).toBe(false); // 页签收起后右侧副栏顶栏接管三键避让
      expect(side()!.props.reserveWindowControls).toBe(true);
      expect(String(shell.getActiveComposerProps()?.draft)).toContain('单页切换保留草稿');
      expect(shell.getActiveComposerProps()?.sessionId).toBe('one');
      expect(stopSpy).not.toHaveBeenCalled();
      expect(saveDraftSpy).not.toHaveBeenCalled();
      expect(layout.detachSpy).not.toHaveBeenCalled();

      // 单页模式关闭副栏回单页 -> 主顶行重新避让三键。
      (side()!.props.onRequestClose as () => void)();
      await shell.drain();
      expect(side()).toBeNull();
      expect(chatHeader()!.reserveWindowControls).toBe(true);
      expect(workspaceContent()['data-primary-reserve']).toBe('true');

      // 左侧边缘分屏：主 pane 在右仍须避让三键；左侧副栏顶栏不避让、无 drag。
      (shell.getLeftSidebarProps()!.onSessionCanvasDrop as (id: string, edge: string) => void)('two', 'left');
      await shell.drain();
      expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      expect(chatHeader()!.reserveWindowControls).toBe(true);
      expect(side()!.props.reserveWindowControls).toBe(false);
      (side()!.props.onRequestClose as () => void)();
      await shell.drain();

      // 工作台打开时单页主顶栏不避让三键。
      chatHeader()!.onOpenWorkbench();
      await shell.drain();
      expect(chatHeader()!.workbenchOpen).toBe(true);
      expect(chatHeader()!.reserveWindowControls).toBe(false);
      (findElementNode(shell.tree(), node => typeof node.props.onCloseWorkbench === 'function')!.props.onCloseWorkbench as () => void)();
      await shell.drain();

      // 页签右键菜单分屏（openSessionTabInRightSplit onSelect）在多页签模式走真实分屏路径。
      await switchMode('tabs');
      shell.triggerSelectSessionFromSidebar('two');
      await shell.drain();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      expect(tabs()).toBeTruthy();
      const splitLabel = translate(getLocale(), 'workbench.sessionTabOpenRightSplit');
      const items = collectNodes(shell.tree(), node => node.props.title === splitLabel);
      expect(items).toHaveLength(2); // 前提校准：两个页签各渲染一项右键分屏菜单
      (items[0]!.props.onSelect as () => void)();
      await shell.drain();
      const sideSessionId = (side()?.props.parentSession as Session | undefined)?.id;
      const mainSessionId = shell.getActiveComposerProps()?.sessionId;
      expect(sideSessionId).toBeTruthy();
      expect(new Set([sideSessionId, mainSessionId])).toEqual(new Set(['one', 'two'])); // 主副分屏确为两个不同会话
      expect(tabs()).toBeTruthy();
      (side()!.props.onRequestClose as () => void)();
      await shell.drain();

      // 单页模式页签条隐藏，右键分屏来自左侧会话菜单 onOpenSplit（即 onSessionCanvasDrop(id,'right')）。
      shell.triggerSelectSessionFromSidebar('three');
      await shell.drain();
      expect(shell.getActiveComposerProps()?.sessionId).toBe('three');
      await switchMode('single');
      expect(tabs()).toBeNull();
      (shell.getLeftSidebarProps()!.onSessionCanvasDrop as (id: string, edge: string) => void)('two', 'right');
      await shell.drain();
      expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      expect(tabs()).toBeNull();
      expect(shell.getActiveComposerProps()?.sessionId).toBe('three');
      (side()!.props.onRequestClose as () => void)();
      await shell.drain();
      expect(side()).toBeNull();

      // 单页连续换会话不累加页签，草稿按会话保留；切回 tabs 恢复累加。
      for (const id of ['two', 'three', 'one']) {
        shell.triggerSelectSessionFromSidebar(id);
        await shell.drain();
        expect(shell.getActiveComposerProps()?.sessionId).toBe(id);
        expect(tabs()).toBeNull();
      }
      expect(String(shell.getActiveComposerProps()?.draft)).toContain('单页切换保留草稿');
      expect(stopSpy).not.toHaveBeenCalled();
      await switchMode('tabs');
      expect(tabs()).toBeNull();
      shell.triggerSelectSessionFromSidebar('three');
      await shell.drain();
      expect(tabs()).toBeTruthy();
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      shell.unmount();
      vi.unstubAllGlobals();
    }
  });
});

it('single 模式拖出独立窗正常工作且不破坏单页状态或复活页签', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const sessions = ['one', 'two', 'three'].map(id => ({ ...makeSession(id), workspaceRoot: `/ws/${id}` }));
    let hostSettings = sanitizeSettings({ ...DEFAULT_HOST_APP_SETTINGS, sessionOpenMode: 'single' });
    const layout = makeLayoutBridgeStub();
    const shell = mountHeadlessApp(mods, {
      ...layout.bridge,
      getSettings: async () => hostSettings,
      updateSettings: async (patch: Partial<AppSettings>) => {
        hostSettings = sanitizeSettings({ ...hostSettings, ...patch });
        return hostSettings;
      },
      listSessions: async () => sessions,
      getSession: async (id: string) => makeEmptyDetail(sessions.find(s => s.id === id)!),
      saveDraft: async (input: unknown) => input,
    });
    vi.stubGlobal('HTMLElement', class {});
    try {
      await shell.drain();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      const sidebar = shell.getLeftSidebarProps()!;
      (sidebar.onSessionCanvasDrop as (id: string, drop: string) => void)('three', 'window');
      await shell.drain();
      expect(layout.detachSpy).toHaveBeenCalledTimes(1);
      expect(layout.detachSpy.mock.calls[0]![0]).toMatchObject({ sessionId: 'three' });
      expect(hostSettings.sessionOpenMode).toBe('single');
      expect(shell.getActiveComposerProps()?.sessionId).toBe('one');
      expect(findElementNode(shell.tree(), node => node.props['data-session-tabs'] !== undefined)).toBeNull();
    } finally {
      shell.unmount();
      vi.unstubAllGlobals();
    }
  });
});

it('水合完成前按本地缓存收起页签条不闪动且不覆盖持久工作区，水合后以宿主设置为准', async () => {
  const workspaceRaw = JSON.stringify({ sessionTabs: ['one', 'two'], secondaryPane: { id: 'two', edge: 'right' }, splitRatio: 0.5 });
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp, createDeferred }) => {
    const mods = await loadFreshAppModules();
    const sessions = ['one', 'two', 'three'].map(id => ({ ...makeSession(id), workspaceRoot: `/ws/${id}` }));
    const deferred = createDeferred<AppSettings>();
    const shell = mountHeadlessApp(mods, {
      getSettings: () => deferred.promise,
      listSessions: async () => sessions,
      getSession: async (id: string) => makeEmptyDetail(sessions.find(s => s.id === id)!),
      saveDraft: async (input: unknown) => input,
    });
    const tabs = () => findElementNode(shell.tree(), node => String(node.props.className ?? '').split(' ').includes('session-tabstrip'));
    const side = () => findElementNode(shell.tree(), node => node.props.mainConversation === true && Boolean(node.props.parentSession));
    try {
      globalThis.window.localStorage.setItem(SESSION_WORKSPACE_STORAGE_KEY, workspaceRaw);
      globalThis.window.localStorage.setItem('jiushililu.ui-prefs/app-settings', JSON.stringify({ sessionOpenMode: 'single' }));

      shell.renderOnce(); // getSettings 仍挂起：首帧即应按缓存收起页签条
      expect(tabs()).toBeNull();
      shell.renderOnce();
      expect(tabs()).toBeNull();
      expect(JSON.parse(globalThis.window.localStorage.getItem(SESSION_WORKSPACE_STORAGE_KEY)!)).toEqual(JSON.parse(workspaceRaw));

      deferred.resolve(sanitizeSettings({ ...DEFAULT_HOST_APP_SETTINGS, sessionOpenMode: 'single' }));
      await shell.drain();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      expect(tabs()).toBeNull();
      expect(side()?.props.parentSession).toMatchObject({ id: 'two' });
      expect(JSON.parse(globalThis.window.localStorage.getItem(SESSION_WORKSPACE_STORAGE_KEY)!)).toMatchObject({
        secondaryPane: { id: 'two', edge: 'right' },
      });
    } finally {
      shell.unmount();
    }
  });
});

it('对照组：本地缓存 single 但宿主为 tabs，水合后以宿主设置生效且持久页签未被水合前逻辑吞掉', async () => {
  const workspaceRaw = JSON.stringify({ sessionTabs: ['one', 'two'], secondaryPane: { id: 'two', edge: 'right' }, splitRatio: 0.5 });
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp, createDeferred }) => {
    const mods = await loadFreshAppModules();
    const sessions = ['one', 'two', 'three'].map(id => ({ ...makeSession(id), workspaceRoot: `/ws/${id}` }));
    const deferred = createDeferred<AppSettings>();
    const shell = mountHeadlessApp(mods, {
      getSettings: () => deferred.promise,
      listSessions: async () => sessions,
      getSession: async (id: string) => makeEmptyDetail(sessions.find(s => s.id === id)!),
      saveDraft: async (input: unknown) => input,
    });
    const tabs = () => findElementNode(shell.tree(), node => String(node.props.className ?? '').split(' ').includes('session-tabstrip'));
    try {
      globalThis.window.localStorage.setItem(SESSION_WORKSPACE_STORAGE_KEY, workspaceRaw);
      globalThis.window.localStorage.setItem('jiushililu.ui-prefs/app-settings', JSON.stringify({ sessionOpenMode: 'single' }));
      shell.renderOnce();
      expect(tabs()).toBeNull(); // 水合前按缓存 single 收起
      deferred.resolve(sanitizeSettings({ ...DEFAULT_HOST_APP_SETTINGS, sessionOpenMode: 'tabs' }));
      await shell.drain();
      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      expect(tabs()).toBeTruthy(); // 宿主 tabs 生效且持久页签 [one, two] 保留
    } finally {
      shell.unmount();
    }
  });
});

it('宿主设置回退与初始 state 同引用时仍判定水合完成，页签正常累加', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const sessions = ['one', 'two'].map(id => makeSession(id));
    // getSettings 缺省且本地无缓存 -> loadInitialSettings 返回 DEFAULT_APP_SETTINGS 原引用，且 source='local' 使 bootHydrated=false。
    const shell = mountHeadlessApp(mods, {
      getSettings: undefined,
      listSessions: async () => sessions,
      getSession: async (id: string) => makeEmptyDetail(sessions.find(s => s.id === id)!),
      saveDraft: async (input: unknown) => input,
    });
    const tabs = () => findElementNode(shell.tree(), node => String(node.props.className ?? '').split(' ').includes('session-tabstrip'));
    try {
      shell.renderOnce();
      expect(tabs()).toBeNull();
      await shell.drain();
      expect(tabs()).toBeNull(); // 尚未选择会话

      shell.triggerSelectSessionFromSidebar('one');
      await shell.drain();
      expect(shell.getActiveComposerProps()?.sessionId).toBe('one'); // 成对断言：会话确实已切换
      expect(tabs()).toBeNull();

      shell.triggerSelectSessionFromSidebar('two');
      await shell.drain();
      expect(shell.getActiveComposerProps()?.sessionId).toBe('two');
      expect(tabs()).not.toBeNull(); // 同引用兜底返回也必须完成水合并累加页签
    } finally {
      shell.unmount();
    }
  });
});
