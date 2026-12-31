import type * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, FileChange, Message, Session, Turn } from '../../src/shared/contracts';
import { createEmptyDetail } from '../../src/renderer/src/services/app-session-helpers';
import { encodeQuoteChip, extractUserMessageMeta, packMessageForSend } from '../../src/shared/composer-chips';
import { encodeLongTextChip } from '../../src/shared/long-text-chip';
import { SETTINGS_SECTIONS } from '../../src/shared/settings-sections';
import { isSettingsSectionId } from '../../src/renderer/src/components/settings/sections/SettingsNavigation';
import { getEffectiveShortcuts } from '../../src/shared/shortcuts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { FindBar, canShowToolPayload, getToolFindSource, getUserFindText, type FindBarProps, type FindTarget } from '../../src/renderer/src/components/chat/FindBar';
import { TimelineList, findTextOccurrenceRange } from '../../src/renderer/src/components/chat/TimelineList';
import { SideConversationPanel } from '../../src/renderer/src/components/chat/SideConversationPanel';
import { ModalDialog } from '../../src/renderer/src/components/ui/Dialog';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { ApprovalPager } from '../../src/renderer/src/components/chat/ApprovalBanner';
import { useWindowActions } from '../../src/renderer/src/hooks/useThemeAndWindowSync';
import { installShortcutEngine, SESSION_PANEL_SHORTCUT_EVENT } from '../../src/renderer/src/services/shortcut-engine';
import { parseSubagentToolResult } from '../../src/renderer/src/components/chat/subagent-store';
import appSource from '../../src/renderer/src/App.tsx?raw';
import detachedSource from '../../src/renderer/src/components/chat/DetachedConversationWindow.tsx?raw';
import commandsSource from '../../src/renderer/src/hooks/useDesktopCommands.ts?raw';
import { createHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});
type ElNode = React.ReactElement<Record<string, unknown>>;
type TLProps = Parameters<typeof TimelineList>[0];
const isEl = (v: unknown): v is ElNode => Boolean(v && typeof v === 'object' && 'props' in (v as object));
function findAll(tree: unknown, pred: (el: ElNode) => boolean, out: ElNode[] = []): ElNode[] {
  if (Array.isArray(tree)) { for (const t of tree) findAll(t, pred, out); return out; }
  if (!isEl(tree)) return out;
  if (pred(tree)) out.push(tree);
  findAll(tree.props.children, pred, out);
  return out;
}
const cName = (el: ElNode) => { const t = el.type as { name?: string; type?: { name?: string } } | undefined; return t?.type?.name ?? t?.name ?? ''; };
const jsxText = (n: unknown): string => Array.isArray(n) ? n.map(jsxText).join('') : isEl(n) ? jsxText(n.props.children) : typeof n === 'string' || typeof n === 'number' ? String(n) : '';
const setRef = (el: ElNode | undefined, val: unknown) => {
  if (!el) throw new Error('缺少 ref 目标元素');
  if (typeof el.props.ref === 'function') (el.props.ref as (v: unknown) => void)(val); else if (el.props.ref && typeof el.props.ref === 'object') (el.props.ref as { current: unknown }).current = val;
};
function condMatch(n: FakeEl, c: string): boolean {
  if (c.startsWith(':not(') && c.endsWith(')')) return !condMatch(n, c.slice(5, -1));
  if (c === ':disabled') return Boolean(n.attrs.disabled);
  if (c.startsWith('.')) return (n.attrs.class ?? '').split(/\s+/).includes(c.slice(1));
  if (c.startsWith('[')) {
    const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(c);
    return Boolean(m) && (m![2] === undefined ? m![1]! in n.attrs : n.attrs[m![1]!] === m![2]);
  }
  return n.tag === c.toUpperCase();
}
function compoundMatch(n: FakeEl, c: string): boolean {
  if (c.includes(':is(')) { const tag = /:is\(([^,)]+)/.exec(c)?.[1]; return Boolean(tag && condMatch(n, tag)); }
  return (c.match(/\[[^\]]+\]|:not\([^()]+\)|\.[\w-]+|^[a-zA-Z][\w-]*|:disabled/g) ?? []).every(p => condMatch(n, p));
}
function branchMatch(n: FakeEl, branch: string): boolean {
  const parts = branch.trim().split(/\s+/).filter(Boolean);
  if (!parts.length || !compoundMatch(n, parts.at(-1)!)) return false;
  let p = n.parent;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (p && !compoundMatch(p, parts[i]!)) p = p.parent;
    if (!p) return false;
    p = p.parent;
  }
  return true;
}
const selMatch = (n: FakeEl, sel: string) => sel.split(',').some(s => s.trim() && branchMatch(n, s.trim()));
function closestOf(n: FakeEl | null, sel: string): FakeEl | null { return !n ? null : selMatch(n, sel) ? n : closestOf(n.parent, sel); }
const addCls = (el: FakeEl, c: string) => { el.attrs.class = `${el.attrs.class ?? ''} ${c}`.trim(); };
const rmCls = (el: FakeEl, c: string) => { el.attrs.class = (el.attrs.class ?? '').split(/\s+/).filter(x => x !== c).join(' '); };
class FakeEl {
  tag: string; attrs: Record<string, string>; parent: FakeEl | null = null; kids: FakeEl[] = [];
  text: string; visible = true; alive = true; click = vi.fn(); scrollTop = 0; scrollHeight = 1000; clientHeight = 300;
  constructor(tag: string, attrs: Record<string, string> = {}, text = '') { this.tag = tag.toUpperCase(); this.attrs = { ...attrs }; this.text = text; }
  get tagName() { return this.tag; }
  get nodeName() { return this.tag; }
  get children() { return this.kids; }
  get isConnected() { return this.alive; }
  hasAttribute(k: string) { return k in this.attrs; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  getAttributeNames() { return Object.keys(this.attrs); }
  matches(s: string) { return selMatch(this, s); }
  closest(s: string) { return closestOf(this, s); }
  contains(o: unknown): boolean { return o instanceof FakeEl ? this === o || this.kids.some(k => k.contains(o)) : false; }
  querySelectorAll(s: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (x: FakeEl) => { for (const k of x.kids) { if (k.alive && selMatch(k, s)) out.push(k); walk(k); } };
    walk(this); return out;
  }
  querySelector(s: string): FakeEl | null { return this.querySelectorAll(s)[0] ?? null; }
  get ownerDocument() { return (globalThis as unknown as { document: Document }).document; }
  getClientRects() { return this.visible && this.alive ? [{}] : []; }
  getBoundingClientRect() { return { top: 50, height: 20 }; }
  scrollTo(o: { top: number } | number) { this.scrollTop = typeof o === 'number' ? o : o.top; }
  focus() { if (this.alive) (globalThis.document as unknown as { activeElement: FakeEl }).activeElement = this; }
  appendChild(c: FakeEl) { c.parent = this; this.kids.push(c); return c; }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter(k => k !== this); this.alive = false; this.parent = null; }
  addEventListener() {} removeEventListener() {}
  get offsetParent(): FakeEl | null { return this.visible && this.alive ? this.parent ?? this : null; }
  get classList() { return { add: (c: string) => addCls(this, c), remove: (c: string) => rmCls(this, c) }; }
}
const append = (p: FakeEl, c: FakeEl) => p.appendChild(c);
const walkEls = (n: FakeEl): FakeEl[] => [n, ...n.kids.flatMap(walkEls)];
const cleanups: (() => void)[] = [];
let doc: Record<string, unknown> & { body: FakeEl; activeElement: FakeEl };
let win: Record<string, unknown>;
let rafCbs: Map<number, () => void>, timers: Map<number, { fn: () => void; ms: number }>;
let keyListeners: Array<{ fn: (e: KeyboardEvent) => void; capture: boolean }>;
function emitKey(key: string, init: Record<string, unknown> = {}, target?: FakeEl): KeyboardEvent {
  const ev = new Event('keydown', { cancelable: true }) as unknown as KeyboardEvent;
  const origin = target ?? doc.activeElement ?? doc.body;
  Object.assign(ev, { key, keyCode: 0, isComposing: false, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, repeat: false, getModifierState: () => false, code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key, ...init });
  let stopped = false;
  Object.defineProperty(ev, 'target', { value: origin });
  Object.defineProperty(ev, 'composedPath', { value: () => [origin] });
  Object.defineProperty(ev, 'stopPropagation', { value: () => { stopped = true; } });
  Object.defineProperty(ev, 'stopImmediatePropagation', { value: () => { stopped = true; } });
  const snap = keyListeners.slice();
  for (const l of snap.filter(x => x.capture)) { if (stopped) break; l.fn(ev); }
  for (const l of snap.filter(x => !x.capture)) { if (stopped) break; l.fn(ev); }
  return ev;
}
beforeEach(() => {
  const body = new FakeEl('body');
  rafCbs = new Map(); timers = new Map(); keyListeners = [];
  let idSeq = 0;
  doc = {
    body, activeElement: body, documentElement: body,
    querySelector: (s: string) => selMatch(body, s) ? body : body.querySelector(s),
    querySelectorAll: (s: string) => [...(selMatch(body, s) ? [body] : []), ...body.querySelectorAll(s)],
    addEventListener: () => {}, removeEventListener: () => {},
    defaultView: { getComputedStyle: () => ({ visibility: 'visible' }) },
    createTreeWalker: (root: FakeEl) => {
      const nodes = walkEls(root).filter(x => x.text && x.alive);
      let i = 0;
      return { nextNode: () => { const x = nodes[i++]; return x ? { get textContent() { return x.text; }, parentElement: x } : null; } };
    },
    createRange: () => ({ startContainer: null as unknown, startOffset: 0, endContainer: null as unknown, endOffset: 0, top: 86,
      setStart(n: unknown, o: number) { this.startContainer = n; this.startOffset = o; },
      setEnd(n: unknown, o: number) { this.endContainer = n; this.endOffset = o; },
      getBoundingClientRect() { return { top: this.top }; } }),
  };
  win = {
    innerWidth: 820, innerHeight: 720, location: { search: '' }, document: doc,
    getComputedStyle: () => ({ visibility: 'visible' }), matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: (t: string, fn: (e: KeyboardEvent) => void, o?: boolean | { capture?: boolean }) => { if (t === 'keydown') keyListeners.push({ fn, capture: o === true || Boolean(o && o.capture) }); },
    removeEventListener: (t: string, fn: (e: KeyboardEvent) => void) => { keyListeners = keyListeners.filter(l => l.fn !== fn); },
    dispatchEvent: () => true,
    setTimeout: (fn: () => void, ms = 0) => { timers.set(++idSeq, { fn, ms }); return idSeq; },
    clearTimeout: (id: number) => { timers.delete(id); },
    setInterval: (fn: () => void, ms = 0) => { timers.set(++idSeq, { fn, ms }); return idSeq; },
    clearInterval: (id: number) => { timers.delete(id); },
    requestAnimationFrame: (fn: () => void) => { rafCbs.set(++idSeq, fn); return idSeq; },
    cancelAnimationFrame: (id: number) => { rafCbs.delete(id); },
    runRaf: () => { const first = rafCbs.entries().next().value as [number, () => void] | undefined; if (!first) return false; rafCbs.delete(first[0]); first[1](); return true; },
  };
  vi.stubGlobal('window', win); vi.stubGlobal('document', doc); vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('Element', FakeEl); vi.stubGlobal('HTMLElement', FakeEl);
  vi.stubGlobal('CSS', { highlights: new Map() }); vi.stubGlobal('Highlight', class { constructor(public r: unknown) {} });
});
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  setActiveHookRuntime(null); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function mountC<P>(fn: (p: P) => unknown, props: P, attach?: (tree: unknown) => void) {
  const hook = createHookRuntime();
  cleanups.push(hook.cleanupEffects);
  let cur = props;
  const render = (next?: P) => {
    if (next !== undefined) cur = next;
    setActiveHookRuntime(hook.runtime); hook.beginRender();
    const tree = fn(cur); attach?.(tree); hook.flushEffects(); return tree;
  };
  return { hook, render, settled: (next?: P) => { render(next); return render(); }, getProps: () => cur };
}
const msg = (p: Partial<Message> & Pick<Message, 'id' | 'role' | 'content'>) => ({
  sessionId: 's', turnId: 'r1', seq: 1, status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-01-01',
  reasoning: null, reasoningVisible: true, toolName: null, toolCallId: null, ...p,
} as Message);
const highlights = () => (globalThis as unknown as { CSS: { highlights: Map<string, unknown> } }).CSS.highlights;
const runRaf = () => (win.runRaf as () => boolean)();
function mountBar(parent: FakeEl, extra: Partial<FindBarProps> = {}) {
  const bar = append(parent, new FakeEl('div', { 'data-find-bar': 'true', role: 'search' }));
  const input = append(bar, new FakeEl('input'));
  const spies = { onClose: vi.fn(), onJumpToMatch: vi.fn(), onJumpToMessage: vi.fn(), onOpenFileDiff: vi.fn(), onQueryChange: vi.fn() };
  const h = mountC<FindBarProps>(p => FindBar(p), { messages: [], fileChanges: [], ...spies, ...extra }, tree => setRef(findAll(tree, el => el.type === 'input')[0], input));
  h.settled();
  const type = (v: string) => { (findAll(h.render(), el => el.type === 'input')[0]!.props.onChange as (e: unknown) => void)({ target: { value: v } }); h.settled(); };
  const click = (idx: number) => { const btns = findAll(h.render(), el => el.type === 'button'); expect(btns.length).toBeGreaterThanOrEqual(4); (btns[idx]!.props.onClick as () => void)(); h.settled(); };
  const count = () => jsxText(findAll(h.render(), el => el.props['aria-live'] === 'polite')[0]?.props.children);
  return { ...spies, h, input, bar, type, click, count };
}
function renderInner(tree: unknown, name: string, patch: Record<string, unknown> = {}) {
  const node = findAll(tree, el => cName(el) === name)[0];
  if (!node) throw new Error('缺少组件 ' + name);
  const raw = node.type as unknown as { type?: (p: unknown) => unknown };
  const h = mountC((typeof raw === 'function' ? raw : raw.type)!, { ...node.props, ...patch });
  return { ...h, tree: h.settled() };
}

describe('B2-K1 汐·审修回归：Esc 层级、多实例与审批保护', () => {
  it('主窗/悬浮侧聊/嵌入侧聊三个 FindBar 并存时 Esc 只关焦点所在或主窗一个，真模态让位且移除后恢复', () => {
    const mainHost = append(doc.body, new FakeEl('div', { 'data-main-stage': 'workspace' }));
    const sideDlg = append(doc.body, new FakeEl('section', { role: 'dialog', 'data-voice-composer-panel': '' }));
    const embed = append(mainHost, new FakeEl('section', { 'data-side-find': '', 'data-secondary-session': 's2' }));
    const bM = mountBar(mainHost), bF = mountBar(sideDlg), bE = mountBar(embed);
    bF.input.focus(); emitKey('Escape');
    expect([bF.onClose.mock.calls.length, bM.onClose.mock.calls.length, bE.onClose.mock.calls.length]).toEqual([1, 0, 0]);
    bM.input.focus(); emitKey('Escape');
    expect([bM.onClose.mock.calls.length, bF.onClose.mock.calls.length]).toEqual([1, 1]);
    bF.input.focus();
    append(mainHost, new FakeEl('button')).focus(); emitKey('Escape');
    expect([bM.onClose.mock.calls.length, bF.onClose.mock.calls.length]).toEqual([2, 1]);
    append(embed, new FakeEl('button')).focus(); emitKey('Escape');
    expect(bE.onClose).toHaveBeenCalledTimes(1);
    bM.input.focus();
    const modal = append(doc.body, new FakeEl('div', { role: 'dialog', 'aria-modal': 'true' }));
    emitKey('Escape'); expect(bM.onClose).toHaveBeenCalledTimes(2);
    modal.remove(); emitKey('Escape'); expect(bM.onClose).toHaveBeenCalledTimes(3);
    append(append(doc.body, new FakeEl('div', { 'data-approval-pager': '' })), new FakeEl('button')).focus();
    emitKey('Escape'); expect(bM.onClose).toHaveBeenCalledTimes(3);
  });

  it('真实 ApprovalPager：keyboard=true 外部 Esc 拒绝（前提校准），keyboard=false 零拒绝；App 接线含 !findOpen', () => {
    const run = (keyboard: boolean) => {
      const root = new FakeEl('div', { 'data-approval-pager': '' });
      const deny = append(root, new FakeEl('button', { 'data-approval-quick': 'denied' }));
      const stage = append(doc.body, new FakeEl('div')); append(doc.body, root);
      const h = mountC(p => ApprovalPager(p), { requests: [{ id: 'a1' } as unknown as ApprovalRequest], onRespond: vi.fn(async () => undefined), keyboard }, tree => setRef(findAll(tree, el => el.props['data-approval-pager'] !== undefined)[0], root));
      h.settled(); stage.focus();
      const ev = emitKey('Escape', {}, stage);
      const res = { clicks: deny.click.mock.calls.length, prevented: ev.defaultPrevented };
      h.hook.cleanupEffects();
      return res;
    };
    expect(run(true)).toEqual({ clicks: 1, prevented: true });
    expect(run(false)).toEqual({ clicks: 0, prevented: false });
    const lines = appSource.split('\n').filter(l => l.includes('<ApprovalPager'));
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toContain('!findOpen');
  });

  it('真实 SideConversationPanel：openFind 关审批 keyboard，内部 FindBar 存在时 Tab 仍闭环；外部输入 Esc 不抢关，内部关掉后 Esc 逐层关侧聊', async () => {
    const parent = { id: 'p', title: '主会话', workspaceRoot: 'F:/ws', kind: 'main', draftText: '', status: 'idle' } as Session;
    const branch: Session = { ...parent, id: 'b', kind: 'side', parentSessionId: 'p' };
    win.jiushililu = { getSession: async () => ({ ...createEmptyDetail(branch), btwPrefixTurnSeq: 0 }), listSideSessions: async () => [branch] };
    const onRequestClose = vi.fn();
    const panelDom = append(doc.body, new FakeEl('section', { role: 'dialog', 'data-voice-composer-panel': '' }));
    const pRef = { current: null as null | { openFind?: () => void } };
    const props = {
      parentSession: parent, embedded: false, mainConversation: false, providers: [], modelMetadata: [], modelReference: null,
      initialProviderId: null, initialModelId: null, initialReasoningEffort: null, reasoningSliderEffect: 'minimal',
      reducedMotion: true, viewportWidth: 1280, onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose,
    };
    const renderFn = SideConversationPanel as unknown as { render: (p: typeof props, r: unknown) => unknown };
    const h = mountC(p => renderFn.render(p, pRef), props, tree => setRef(findAll(tree, el => el.type === 'section' && el.props.role === 'dialog')[0], panelDom));
    h.render(); for (let i = 0; i < 25; i++) await Promise.resolve(); h.settled();
    expect(findAll(h.render(), el => cName(el) === 'ApprovalPager')[0]?.props.keyboard).toBe(true);
    pRef.current?.openFind?.();
    expect(findAll(h.settled(), el => cName(el) === 'ApprovalPager')[0]?.props.keyboard).toBe(false);
    const innerBar = append(panelDom, new FakeEl('div', { 'data-find-bar': 'true' }));
    const f1 = append(panelDom, new FakeEl('button')), fLast = append(panelDom, new FakeEl('button'));
    fLast.focus(); expect(emitKey('Tab').defaultPrevented).toBe(true); expect(doc.activeElement).toBe(f1);
    const outsideInput = append(append(doc.body, new FakeEl('div', { 'data-find-bar': 'true' })), new FakeEl('input'));
    outsideInput.focus(); emitKey('Escape', {}, outsideInput);
    f1.focus(); emitKey('Escape', {}, f1);
    expect(onRequestClose).not.toHaveBeenCalled();
    innerBar.remove(); emitKey('Escape', {}, f1);
    await vi.waitFor(() => expect(onRequestClose).toHaveBeenCalledTimes(1));
  });

  it('SettingsOverlay Tab 不被 inline-edit 阻断，Esc 对 inline-edit 让位并在移除后关闭', () => {
    const onClose = vi.fn();
    const root = append(doc.body, new FakeEl('div', { role: 'dialog', 'data-settings-overlay': '' }));
    const first = append(root, new FakeEl('button'));
    const edit = append(root, new FakeEl('input', { 'data-settings-inline-edit': 'true' }));
    const last = append(root, new FakeEl('button'));
    const h = mountC(p => SettingsOverlay(p), {
      open: true, settings: { ...DEFAULT_HOST_APP_SETTINGS, reducedMotion: true }, onUpdateSettings: async () => true,
      providers: [], modelMetadata: [], appInfo: null, onRefreshProviders: async () => {}, onRefreshModels: async () => {}, onClose,
    } as Parameters<typeof SettingsOverlay>[0], tree => setRef(findAll(tree, el => el.props['data-settings-overlay'] !== undefined)[0], root));
    h.settled();
    last.focus(); emitKey('Tab'); expect(doc.activeElement).toBe(first);
    last.focus(); emitKey('Escape'); expect(onClose).not.toHaveBeenCalled();
    edit.remove(); emitKey('Escape'); expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ModalDialog 在 IME/Process/Dead/菜单打开时让位，菜单关闭放行；嵌套关闭还焦设置层可见控件', () => {
    const h = mountC(p => ModalDialog(p), { open: true, title: '弹窗', onOpenChange: vi.fn(), children: null });
    const onEsc = findAll(h.settled(), el => typeof el.props.onEscapeKeyDown === 'function')[0]!.props.onEscapeKeyDown as (e: Event) => void;
    for (const init of [{ isComposing: true }, { keyCode: 229 }, { key: 'Process' }, { key: 'Dead' }]) {
      const ev = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', ...init });
      onEsc(ev); expect(ev.defaultPrevented).toBe(true);
    }
    const menu = append(doc.body, new FakeEl('div', { 'data-radix-popper-content-wrapper': '' }));
    append(menu, new FakeEl('div', { 'data-state': 'open', role: 'menu' }));
    const evMenu = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    onEsc(evMenu); expect(evMenu.defaultPrevented).toBe(true);
    menu.remove();
    const evClean = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    onEsc(evClean); expect(evClean.defaultPrevented).toBe(false);
    const settings = append(doc.body, new FakeEl('div', { role: 'dialog', 'data-settings-overlay': '' }));
    const btn = append(settings, new FakeEl('button'));
    doc.activeElement = doc.body;
    (findAll(h.render(), el => typeof el.props.onCloseAutoFocus === 'function')[0]!.props.onCloseAutoFocus as (e: unknown) => void)({ preventDefault: vi.fn(), currentTarget: new FakeEl('div', { role: 'dialog' }) });
    expect(doc.activeElement).toBe(btn);
  });
});

describe('B2-K1 汐·审修回归：窄窗焦点、搜索源与折叠 Range', () => {
  it.each(['hidden-trigger', 'visible-trigger'])('820px 窄窗关设置（%s）落可见焦点且无 60ms 输入台抢焦 timer', mode => {
    const restoreFocusRef = { current: null as FakeEl | null }, settingsOpenRef = { current: false };
    const windowState: Record<string, unknown> = {
      settingsOpen: false, restoreFocusRef, settingsOpenRef, closeSettingsFocusTimerRef: { current: null },
      mainStage: 'workspace', workbenchOpen: false, setLeftOverlayOpen: vi.fn(), viewportWidth: 820,
      savedSettingsRef: { current: {} }, setSettingsError: vi.fn(), setSettingsSection: vi.fn(),
      setSettingsOpen: (open: boolean) => { windowState.settingsOpen = open; settingsOpenRef.current = open; },
    };
    const sessionState = { activeSessionId: 's1', activeSessionIdRef: { current: 's1' } };
    const editor = append(append(append(doc.body, new FakeEl('div', { 'data-main-stage': 'workspace' })), new FakeEl('div', { 'data-composer-input': '' })), new FakeEl('div', { contenteditable: 'true' }));
    const trigger = append(append(doc.body, new FakeEl('div')), new FakeEl('button'));
    const h = mountC(() => useWindowActions(windowState as never, sessionState as never, {} as never), undefined as unknown as void);
    const actions = h.settled() as unknown as ReturnType<typeof useWindowActions>;
    trigger.focus(); actions.handleOpenSettings(); expect(restoreFocusRef.current).toBe(trigger);
    h.settled(); // 真实经历 settingsOpen: true 渲染以清理进入会话时的旧输入台 timer
    timers.clear();
    if (mode === 'hidden-trigger') trigger.visible = false;
    actions.handleCloseSettings(); h.settled();
    const delays = [...timers.values()].map(t => t.ms);
    expect(delays).toContain(20); expect(delays).not.toContain(60);
    for (const [id, t] of [...timers.entries()]) if (t.ms === 20) { timers.delete(id); t.fn(); }
    expect(doc.activeElement).not.toBe(doc.body);
    expect(doc.activeElement).toBe(mode === 'hidden-trigger' ? editor : trigger);
  });

  it('敏感工具与 vault_ref_ 载荷零计入；普通工具 0/1 起步、首按跳 1/1', () => {
    const t = (id: string, toolName: string, content: string) => msg({ id, role: 'tool', toolName, content });
    const sensitive = [t('a', 'vault_list', 'secretNeedle a'), t('b', 'vault_request_credential', 'secretNeedle b'), t('c', 'browser_fill_secret', 'secretNeedle c'), t('d', 'read_file', 'secretNeedle vault_ref_x')];
    expect(sensitive.every(m => !canShowToolPayload(m))).toBe(true);
    const b = mountBar(doc.body, { messages: sensitive });
    b.type('secretNeedle'); b.click(1);
    expect(b.onJumpToMatch).not.toHaveBeenCalled();
    const normal = t('ok', 'read_file', 'secretNeedle normal');
    b.h.settled({ ...b.h.getProps(), messages: [...sensitive, normal] });
    expect(b.count()).toContain('0 / 1');
    b.click(1);
    expect(b.onJumpToMatch).toHaveBeenCalledTimes(1);
    expect(b.onJumpToMatch.mock.calls[0]![0]).toMatchObject({ messageId: 'ok', area: 'tool', occurrence: 0 });
    expect(b.count()).toContain('1 / 1');
  });

  it('subagent 卡片工具不混入工具组且 JSON 键名不假命中；空 content 工具 ToolRow 命中视图与源同文本', () => {
    const subContent = JSON.stringify({ runId: 'run-sub-1', agentName: '研究员', status: 'done', result: 'x' });
    expect(parseSubagentToolResult(subContent)).not.toBeNull();
    const subMsg = msg({ id: 'sub', role: 'tool', toolName: 'subagent', content: subContent });
    const emptyTool = msg({ id: 'et', role: 'tool', toolName: 'grep_empty', content: '' });
    const tl = mountC<TLProps>(p => TimelineList(p), {
      sessionId: 's', turns: [{ id: 'r1', status: 'completed', startedAt: '2026-01-01' }] as unknown as Turn[],
      messages: [subMsg, emptyTool], fileChanges: [], approvalAudits: [], onOpenFileDiff: vi.fn(), findTarget: { messageId: 'et', area: 'tool', occurrence: 0, seq: 1 },
    } as unknown as TLProps);
    const turnEl = findAll(tl.settled(), el => cName(el) === 'TimelineTurn')[0]!;
    const turnTree = (turnEl.props.render as (g: unknown, i: unknown, t: unknown) => unknown)(turnEl.props.group, turnEl.props.index, turnEl.props.turnFindTarget);
    expect(findAll(turnTree, el => cName(el) === 'SubagentToolResultCard')).toHaveLength(1);
    const b = mountBar(doc.body, { messages: [subMsg] });
    b.type('run-sub-1'); b.click(1);
    expect(b.onJumpToMatch).not.toHaveBeenCalled();
    const b2 = mountBar(doc.body, { messages: [emptyTool] });
    b2.type('grep_empty'); b2.click(1);
    const target = b2.onJumpToMatch.mock.calls[0]![0] as FindTarget;
    const summary = renderInner(turnTree, 'TurnProcessSummary', { findRevealTool: target, toolMessages: [emptyTool] });
    expect(findAll(summary.tree, el => el.props.lazyUnmount === true)[0]?.props.open).toBe(true);
    expect(findAll(summary.tree, el => cName(el) === 'ToolGroupSection')[0]?.props.open).toBe(true);
    const group = renderInner(summary.tree, 'ToolGroupSection', { open: true });
    const row = renderInner(group.tree, 'ToolRow', { message: emptyTool, findRevealTool: target });
    const body = findAll(row.tree, el => el.props['data-find-body'] !== undefined)[0]!;
    expect(jsxText(body.props.children)).toBe(getToolFindSource(emptyTool));
    expect(findAll(body, el => el.type === 'dl' || el.type === 'p')).toHaveLength(0);
    const normalRow = renderInner(group.tree, 'ToolRow', { defaultRowOpen: true, message: msg({ id: 'n', role: 'tool', content: 'plain' }), findRevealTool: null });
    expect(findAll(normalRow.tree, el => el.type === 'dl').length).toBeGreaterThan(0);
  });

  it('getUserFindText 剥离编码胶囊/批注/路径，occurrence 精确且切范围游标归零、query 同步', () => {
    const quote = encodeQuoteChip({ excerpt: 'needle q', sourceMessageId: 'm' }), lt = encodeLongTextChip({ fullText: 'needle long' });
    const packed = packMessageForSend({
      text: `第一段 needle ${quote} ${lt} 第二段 needle\nF:/work/needle-a.txt`,
      annotations: [{ id: 'a', index: 1, messageId: 'm', excerpt: 'needle e', comment: 'needle c' }], topLongTexts: [],
    });
    expect(extractUserMessageMeta(packed).body.toLowerCase().split('needle').length - 1).toBeGreaterThanOrEqual(5);
    expect(getUserFindText(packed).toLowerCase().split('needle').length - 1).toBe(2);
    const changes = [{ id: 'f1', path: 'src/needle.ts', patch: 'needle' }] as unknown as FileChange[];
    const b = mountBar(doc.body, { messages: [msg({ id: 'u1', role: 'user', content: packed })], fileChanges: changes });
    b.type('needle'); expect(b.count()).toContain('0 / 2');
    b.click(1); b.click(1);
    expect(b.onJumpToMatch.mock.calls.map(([t]) => [t.occurrence, t.seq])).toEqual([[0, 1], [1, 2]]);
    b.click(2); expect(b.count()).toContain('0 / 1'); expect(b.onQueryChange).toHaveBeenLastCalledWith('needle');
    b.click(2); expect(b.count()).toContain('0 / 2');
  });

  it('findTextOccurrenceRange 跳过 .sr-only/button/ignore 且跨 span 偏移精确、越界回退', () => {
    const root = new FakeEl('div');
    const sA = append(root, new FakeEl('span', {}, 'hi')), sB = append(root, new FakeEl('span', {}, 't'));
    append(root, new FakeEl('span', { class: 'sr-only' }, 'hit')); append(root, new FakeEl('button', {}, 'hit'));
    append(append(root, new FakeEl('div', { 'data-annotation-ignore': 'true' })), new FakeEl('span', {}, 'hit'));
    const sC = append(root, new FakeEl('span', {}, ' h')), sD = append(root, new FakeEl('span', {}, 'IT'));
    const parentOf = (r: Range, k: 'start' | 'end') => ((k === 'start' ? r.startContainer : r.endContainer) as unknown as { parentElement: FakeEl }).parentElement;
    const r0 = findTextOccurrenceRange(root as unknown as HTMLElement, 'HIT', 0);
    expect(r0).not.toBeNull();
    expect(parentOf(r0!, 'start')).toBe(sA); expect(r0!.startOffset).toBe(0);
    expect(parentOf(r0!, 'end')).toBe(sB); expect(r0!.endOffset).toBe(1);
    const r1 = findTextOccurrenceRange(root as unknown as HTMLElement, 'hit', 1);
    expect(r1).not.toBeNull();
    expect(parentOf(r1!, 'start')).toBe(sC); expect(r1!.startOffset).toBe(1);
    expect(parentOf(r1!, 'end')).toBe(sD); expect(r1!.endOffset).toBe(2);
    const rFar = findTextOccurrenceRange(root as unknown as HTMLElement, 'hit', 99);
    expect(rFar).not.toBeNull(); expect(parentOf(rFar!, 'start')).toBe(sA);
  });
});

describe('B2-K1 汐·审修回归：TimelineList 生命周期、锚点、RAF 与快捷键', () => {
  function mountTL(extra: Partial<TLProps> = {}) {
    const container = new FakeEl('div', { class: 'timeline-scroll' });
    container.scrollTop = 130;
    container.getBoundingClientRect = () => ({ top: 0, height: 300 });
    const h = mountC<TLProps>(p => TimelineList(p), {
      sessionId: 's', turns: [{ id: 'r1', status: 'completed', startedAt: '2026-01-01' }] as unknown as Turn[],
      messages: [msg({ id: 'u1', role: 'user', content: 'hello hit world' })],
      fileChanges: [], approvalAudits: [], onOpenFileDiff: vi.fn(), findQuery: 'hit', onJumpedToMessage: vi.fn(), ...extra,
    } as unknown as TLProps, tree => setRef(findAll(tree, el => String(el.props.className).includes('timeline-scroll'))[0], container));
    h.settled();
    const turnTree = () => { const tn = findAll(h.render(), el => cName(el) === 'TimelineTurn')[0]!; return (tn.props.render as (g: unknown, i: unknown, t: unknown) => unknown)(tn.props.group, tn.props.index, tn.props.turnFindTarget); };
    return { h, container, turnTree, bindSection: (dom: FakeEl) => setRef(findAll(turnTree(), el => el.type === 'section' && typeof el.props.ref === 'function')[0], dom) };
  }

  it('ReasoningFold 自动展开后允许手动再折叠（不被 forceRevealSeq 锁死）', () => {
    const am = { ...msg({ id: 'am1', role: 'assistant', content: '正文 needle', reasoning: '思考 needle' }), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:05Z' };
    const rf = renderInner(mountTL({ messages: [am], findTarget: { messageId: 'am1', area: 'reasoning', occurrence: 0, seq: 2 } }).turnTree(), 'ReasoningFold');
    expect(findAll(rf.tree, el => el.type === 'button')[0]!.props['aria-expanded']).toBe(true);
    (findAll(rf.tree, el => el.type === 'button')[0]!.props.onClick as () => void)();
    expect(findAll(rf.settled(), el => el.type === 'button')[0]!.props['aria-expanded']).toBe(false);
  });

  it('lazyUnmount 第 3 帧才挂载时前两帧绝不提前 onJumpedToMessage；永不挂载时最多 6 帧停止 RAF', () => {
    const mkDom = (need: number) => {
      const span = new FakeEl('span', {}, 'hit text');
      const bodyEl = append(new FakeEl('div', { 'data-find-body': '' }), span);
      const reg = new FakeEl('div', { 'data-tool-message-id': 't1' });
      reg.querySelector = (s: string) => s.includes('data-find-body') ? bodyEl : null;
      let polls = 0;
      const sec = new FakeEl('section');
      sec.querySelectorAll = (s: string) => s.includes('data-tool-message-id') && ++polls >= need ? [reg] : [];
      return sec;
    };
    const late = mountTL({ findTarget: null });
    const lateMsg = msg({ id: 't1', role: 'tool', toolName: 'read_file', content: 'hit text' });
    late.bindSection(mkDom(3));
    late.h.settled({ ...late.h.getProps(), messages: [lateMsg], findTarget: { messageId: 't1', area: 'tool', occurrence: 0, seq: 1 } });
    expect(late.h.getProps().onJumpedToMessage).not.toHaveBeenCalled();
    runRaf(); expect(late.h.getProps().onJumpedToMessage).not.toHaveBeenCalled();
    runRaf();
    expect(late.h.getProps().onJumpedToMessage).toHaveBeenCalledTimes(1);
    expect(highlights().has('user-find-hit')).toBe(true);
    expect(rafCbs.size).toBe(0);
    const never = mountTL({ findTarget: null });
    let rafCount = 0;
    win.requestAnimationFrame = (fn: () => void) => { rafCount += 1; rafCbs.set(rafCount, fn); return rafCount; };
    never.bindSection(mkDom(999));
    never.h.settled({ ...never.h.getProps(), messages: [lateMsg], findTarget: { messageId: 't1', area: 'tool', occurrence: 0, seq: 5 } });
    for (let i = 0; i < 20; i++) runRaf();
    expect(rafCount).toBe(6);
    expect(never.h.getProps().onJumpedToMessage).toHaveBeenCalledTimes(1);
  });

  it('阅读锚点贴底在内容增高后恢复到新底部；轮次减少先失效锚点则关闭不拽回旧位置', () => {
    const { h, container } = mountTL({ findActive: false });
    container.scrollTop = 700;
    h.settled({ ...h.getProps(), findActive: true });
    container.scrollHeight = 1600; container.scrollTop = 200;
    h.settled({ ...h.getProps(), findActive: false });
    expect(container.scrollTop).toBe(1600);
    container.scrollHeight = 1000; container.scrollTop = 200;
    h.settled({ ...h.getProps(), findActive: true });
    container.scrollTop = 450;
    (findAll(h.render(), el => String(el.props.className).includes('timeline-scroll'))[0]!.props.onScroll as () => void)();
    h.settled({ ...h.getProps(), turns: [], findActive: true });
    h.settled({ ...h.getProps(), turns: [], findActive: false });
    expect(container.scrollTop).toBe(450);
  });

  it('外部同消息跳转不被吞、消费后高亮保留且卸载清理；TimelineTurn memo 只放行命中轮', () => {
    const { h, bindSection } = mountTL({ findActive: true });
    const sec = new FakeEl('section'); sec.getBoundingClientRect = () => ({ top: 60, height: 100 });
    const reg = new FakeEl('div', { 'data-message-id': 'u1' });
    append(reg, new FakeEl('span', {}, 'hit here'));
    reg.querySelector = () => null;
    sec.querySelectorAll = (s: string) => s.includes('data-message-id') ? [reg] : [];
    append(sec, reg); bindSection(sec);
    const base = { ...h.getProps(), findTarget: null, jumpToSessionId: 's' };
    h.settled({ ...base, jumpToMessageId: 'u1' });
    expect(highlights().has('user-find-hit')).toBe(true);
    h.settled({ ...base, jumpToMessageId: null, jumpToSessionId: null });
    expect(highlights().has('user-find-hit')).toBe(true);
    h.settled({ ...base, jumpToMessageId: 'u1' });
    expect(h.getProps().onJumpedToMessage).toHaveBeenCalledTimes(2);
    const t2 = { id: 'r2', status: 'completed', startedAt: '2026-01-01' } as unknown as Turn;
    const m2 = msg({ id: 'm2', turnId: 'r2', role: 'user', content: 'hi' });
    const tm = mountTL({ turns: [...h.getProps().turns, t2], messages: [...h.getProps().messages, m2], findTarget: { messageId: 'm2', area: 'content', occurrence: 0, seq: 1 } });
    const tns = findAll(tm.h.render(), el => cName(el) === 'TimelineTurn');
    const n2 = tns.find(el => (el.props.group as { turn: Turn }).turn.id === 'r2')!;
    expect(tns.find(el => (el.props.group as { turn: Turn }).turn.id === 'r1')!.props.turnFindTarget).toBeNull();
    expect(n2.props.turnFindTarget).not.toBeNull();
    const cmp = (n2.type as unknown as { compare: (a: unknown, b: unknown) => boolean }).compare;
    expect(cmp(n2.props, { ...n2.props, turnFindTarget: { ...(n2.props.turnFindTarget as object), seq: 9 } })).toBe(false);
    h.hook.cleanupEffects();
    expect(highlights().size).toBe(0);
    expect([...timers.values()].some(t => t.ms === 1200)).toBe(false);
  });

  it('shortcut-engine：面板内外 session.find 不双触发、编辑区不劫持；App 广播校验与外部跳转互斥门禁', () => {
    const shortcuts = getEffectiveShortcuts({}, false), actions = { 'session.find': vi.fn() };
    const cleanup = installShortcutEngine(win as unknown as Window, () => ({ shortcuts, workspace: true, actions }));
    const panel = append(doc.body, new FakeEl('section', { 'data-secondary-session': 's1' }));
    const panelEvents: string[] = [];
    (panel as unknown as { dispatchEvent: (e: CustomEvent<string>) => boolean }).dispatchEvent = (e) => { if (e.type === SESSION_PANEL_SHORTCUT_EVENT) panelEvents.push(e.detail); return true; };
    const plain = append(panel, new FakeEl('div')); plain.focus();
    expect(emitKey('f', { ctrlKey: true }, plain).defaultPrevented).toBe(true);
    expect(panelEvents).toEqual(['session.find']); expect(actions['session.find']).not.toHaveBeenCalled();
    for (const el of [append(panel, new FakeEl('input')), append(panel, new FakeEl('textarea')), append(panel, new FakeEl('div', { class: 'inline-markdown-editor' })), append(panel, new FakeEl('div', { class: 'monaco-editor' })), append(panel, new FakeEl('div', { class: 'xterm' }))]) {
      el.focus(); expect(emitKey('f', { ctrlKey: true }, el).defaultPrevented).toBe(false);
    }
    expect(panelEvents).toHaveLength(1);
    const mainArea = append(doc.body, new FakeEl('div', { 'data-main-stage': 'workspace' })); mainArea.focus();
    expect(emitKey('f', { ctrlKey: true }, mainArea).defaultPrevented).toBe(true);
    expect(actions['session.find']).toHaveBeenCalledTimes(1); expect(panelEvents).toHaveLength(1);
    cleanup();
    expect(isSettingsSectionId('settings')).toBe(false);
    expect(SETTINGS_SECTIONS.every(s => isSettingsSectionId(s.id))).toBe(true);
    const start = appSource.indexOf('new BroadcastChannel(COMPOSER_SETTINGS_CHANNEL)');
    const chBlock = appSource.slice(start, start + 700);
    expect(chBlock).toContain("data === 'settings'"); expect(chBlock).toContain('isSettingsSectionId(data)');
    for (const id of ['session.find', 'session.focusComposer', 'session.openModelPicker', 'session.toggleVoice', 'app.openSettings']) expect(detachedSource).toContain(`'${id}'`);
    expect(appSource).toMatch(/setFindTarget\(null\);\s*setFindJumpSessionId/);
    expect(commandsSource).toMatch(/windowState\.setFindTarget\(null\);\s*windowState\.setFindJumpSessionId/);
  });
});