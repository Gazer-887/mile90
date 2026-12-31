import type * as React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message, Turn } from '../../src/shared/contracts';
import { FindBar, type FindTarget } from '../../src/renderer/src/components/chat/FindBar';
import { TimelineList, findTextOccurrenceRange } from '../../src/renderer/src/components/chat/TimelineList';
import { DetachedConversationWindow } from '../../src/renderer/src/components/chat/DetachedConversationWindow';
import { ModalDialog } from '../../src/renderer/src/components/ui/Dialog';
import { useWindowActions } from '../../src/renderer/src/hooks/useThemeAndWindowSync';
import { shouldYieldEscapeForLayer } from '../../src/renderer/src/services/overlay-escape';
import { SESSION_PANEL_SHORTCUT_EVENT } from '../../src/renderer/src/services/shortcut-engine';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(await vi.importActual<typeof React>('react'));
});

const focusMain = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../src/renderer/src/services/host-bridge', async importOriginal => ({
  ...await importOriginal<object>(), getBridgeOrNull: () => ({ workbenchLayoutFocusMain: focusMain }),
}));

const cleanups: (() => void)[] = [];
function mount<T>(render: () => T) {
  const hook = createHookRuntime();
  cleanups.push(hook.cleanupEffects);
  return (attach?: (result: T) => void) => {
    setActiveHookRuntime(hook.runtime);
    hook.beginRender();
    const result = render();
    attach?.(result);
    hook.flushEffects();
    return result;
  };
}

type ElementNode = React.ReactElement<Record<string, unknown>>;
function node(tree: unknown, predicate: (el: ElementNode) => boolean) {
  const element = findElementNode(tree, predicate);
  if (!element) throw new Error('缺少目标节点 ' + predicate);
  return element;
}
function component(tree: unknown, name: string) {
  const item = node(tree, el => {
    const type = el.type as { name?: string; type?: { name?: string } };
    return (type.type?.name ?? type.name) === name;
  });
  const type = item.type as unknown as { type?: React.FC } & React.FC;
  const render = mount(() => (type.type ?? type)(item.props));
  render();
  return render();
}

const doc = {
  body: { closest: () => null }, activeElement: {} as unknown,
  querySelector: vi.fn((_selector: string): unknown => null),
  querySelectorAll: vi.fn((_selector: string): unknown[] => []),
};
const host = Object.assign(new EventTarget(), {
  document: doc, location: { search: '' }, innerWidth: 820, matchMedia: () => new EventTarget(),
  setTimeout: vi.fn(), clearTimeout: vi.fn(), requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
});
beforeEach(() => {
  doc.activeElement = doc.body;
  doc.querySelector.mockReset().mockReturnValue(null);
  doc.querySelectorAll.mockReset().mockReturnValue([]);
  vi.stubGlobal('window', host);
  vi.stubGlobal('document', doc);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setActiveHookRuntime(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const messages = [
  { id: 'u', role: 'user', content: 'Hit hit' + 'x'.repeat(3000) },
  { id: 'a', role: 'assistant', content: 'hit\n```ts\nconst HIT = 1;\n```', reasoning: 'hit' },
  { id: 't', role: 'tool', content: 'hit', toolName: 'read_file' },
].map((m, seq) => ({ sessionId: 's', reasoningVisible: true, toolCallId: null, reasoning: null, toolName: null, ...m, seq, turnId: 'r', status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-01-01' })) as Message[];
const turns = [{ id: 'r', status: 'completed', startedAt: '2026-01-01' }] as Turn[];
function key(key: string, ctrlKey = false, altKey = false) {
  return Object.assign(new Event('keydown', { cancelable: true }), {
    key, ctrlKey, altKey, code: '', getModifierState: () => false,
  }) as unknown as KeyboardEvent;
}

it('按区域遍历全部命中，跳过内部与续跑输入，焦点离开后 Esc 关闭', () => {
  const match = vi.fn();
  const close = vi.fn();
  const legacy = vi.fn();
  const all = [...messages, { ...messages[0]!, visibility: 'internal' },
    { ...messages[0]!, content: '[goal-continuation] hit' }] as Message[];
  const render = mount(() => FindBar({ messages: all, fileChanges: [], onClose: close,
    onJumpToMessage: legacy, onJumpToMatch: match, onOpenFileDiff: vi.fn() }));
  const input = node(render(), el => el.type === 'input');
  (input.props.onChange as (e: unknown) => void)({ target: { value: 'hit' } });
  const next = () => {
    const buttons: ElementNode[] = [];
    findElementNode(render(), el => { if (el.type === 'button') buttons.push(el); return false; });
    (buttons[1]!.props.onClick as () => void)();
  };
  for (let i = 0; i < 7; i++) next();
  expect(match.mock.calls.map(([m]) => [m.messageId, m.area, m.occurrence, m.seq])).toEqual([
    ['u', 'content', 0, 1], ['u', 'content', 1, 2], ['a', 'reasoning', 0, 3],
    ['a', 'content', 0, 4], ['a', 'content', 1, 5], ['t', 'tool', 0, 6], ['u', 'content', 0, 7],
  ]);
  expect(legacy).toHaveBeenCalledTimes(7);
  host.dispatchEvent(key('Escape'));
  expect(close).toHaveBeenCalledOnce();
});

function textRoot() {
  const nodes = ['hit', 'hit', ' h', 'IT'].map((textContent, i) => ({ textContent, parentElement: {
    closest: (selector: string) => i === 1 && selector.includes('data-annotation-ignore') ? {} : null,
  } }));
  const range = { setStart: vi.fn(), setEnd: vi.fn(), getBoundingClientRect: () => ({ top: 86 }) };
  const root = {
    ownerDocument: {
      createTreeWalker: () => { const queue = [...nodes]; return { nextNode: () => queue.shift() }; },
      createRange: () => range,
    },
    querySelector: () => null, getAttribute: () => 't', closest: () => null,
    classList: { add: vi.fn(), remove: vi.fn() },
  };
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  return { root, nodes, range };
}

it('同时打开主窗与侧聊查找时，一次 Esc 只关闭焦点所在窗格', () => {
  const side = {};
  const active = { closest: (selector: string) => selector.includes('data-side-find') ? side : null };
  doc.querySelectorAll.mockImplementation(s => s.includes('data-find-bar') ? [{}, {}] : []);
  const open = (input: object) => {
    const onClose = vi.fn();
    mount(() => FindBar({ messages, fileChanges: [], onClose, onJumpToMessage: vi.fn(), onOpenFileDiff: vi.fn() }))(tree => {
      const ref = node(tree, el => el.type === 'input').props.ref as { current: unknown };
      ref.current = { ...input, focus: vi.fn() };
    });
    return onClose;
  };
  const mainClose = open({ closest: () => null });
  const sideClose = open(active);
  doc.activeElement = active;
  host.dispatchEvent(key('Escape'));
  expect(sideClose).toHaveBeenCalledOnce();
  expect(mainClose).not.toHaveBeenCalled();
});

it('跨语法 span 定位且忽略工具栏，越界回到首次命中', () => {
  const { root, nodes, range } = textRoot();
  findTextOccurrenceRange(root as unknown as HTMLElement, 'hit', 1);
  expect(range.setStart).toHaveBeenCalledWith(nodes[2], 1);
  expect(range.setEnd).toHaveBeenCalledWith(nodes[3], 2);
  findTextOccurrenceRange(root as unknown as HTMLElement, 'hit', 8);
  expect(range.setStart).toHaveBeenLastCalledWith(nodes[0], 0);
});

function timeline() {
  const container = Object.assign(new EventTarget(), {
    scrollTop: 0, scrollHeight: 1000, clientHeight: 300, getBoundingClientRect: () => ({ top: 12 }),
    scrollTo({ top }: { top: number }) { this.scrollTop = top; },
  });
  const state = { sessionId: 's', turns, findActive: false, findTarget: null as FindTarget | null,
    messages, fileChanges: [], approvalAudits: [], onOpenFileDiff: vi.fn(), findQuery: 'hit', onJumpedToMessage: vi.fn() };
  const render = mount(() => TimelineList(state));
  const refresh = () => render(tree => {
    const scroll = node(tree, el => String(el.props.className).includes('timeline-scroll'));
    (scroll.props.ref as { current: unknown }).current = container;
  });
  refresh();
  container.scrollTop = 130;
  state.findActive = true;
  refresh();
  return { state, container, refresh };
}

it.each(['session', 'turn'])('搜索期间变更 %s 后不恢复旧锚点', change => {
  const { state, container, refresh } = timeline();
  if (change === 'session') state.sessionId = 'new';
  else state.turns = [...turns, { ...turns[0]!, id: 'new' }];
  refresh();
  container.scrollTop = 400;
  state.findActive = false;
  refresh();
  expect(container.scrollTop).toBe(400);
});

it('展开长气泡、短时思考和工具分组，等懒挂载后定位，关闭清除并恢复原位', () => {
  const { root } = textRoot();
  const highlights = new Map();
  vi.stubGlobal('CSS', { highlights });
  vi.stubGlobal('Highlight', class {});
  const { state, container, refresh } = timeline();
  function reveal(messageId: string, area: FindTarget['area'], seq: number) {
    state.findTarget = { messageId, area, seq, occurrence: 0 };
    return component(refresh(), 'TimelineTurn');
  }
  const user = component(reveal('u', 'content', 1), 'UserMessageBody');
  expect(node(user, el => !!el.props['data-user-bubble']).props.className).not.toContain('max-h-[220px]');
  const reasoning = component(reveal('a', 'reasoning', 2), 'ReasoningFold');
  expect(node(reasoning, el => el.type === 'button').props['aria-expanded']).toBe(true);
  expect(node(reasoning, el => 'data-find-body' in el.props).props.className).not.toContain('fold-scroll');
  const turn = reveal('t', 'tool', 3);
  const summary = component(turn, 'TurnProcessSummary');
  expect(node(summary, el => !!el.props.lazyUnmount).props.open).toBe(true);
  const group = component(summary, 'ToolGroupSection');
  expect(node(group, el => el.type === 'button').props['aria-expanded']).toBe(true);
  const tool = component(group, 'ToolRow');
  expect(node(tool, el => el.type === 'button').props['aria-expanded']).toBe(true);
  expect(node(tool, el => 'data-find-body' in el.props).props.className).not.toContain('fold-tool-payload');
  const querySelectorAll = vi.fn().mockReturnValueOnce([]).mockReturnValue([root]);
  (node(turn, el => el.type === 'section').props.ref as (v: unknown) => void)({ querySelectorAll });
  state.findTarget = { ...state.findTarget!, seq: 4 };
  refresh();
  expect(state.onJumpedToMessage).not.toHaveBeenCalled();
  host.requestAnimationFrame.mock.calls.at(-1)![0]();
  expect(state.onJumpedToMessage).toHaveBeenCalledOnce();
  expect(container.scrollTop).toBe(180);
  expect(highlights.has('user-find-hit')).toBe(true);
  expect(root.classList.add).toHaveBeenCalledWith('find-hit-flash');
  state.findActive = false;
  state.findTarget = null;
  refresh();
  expect(container.scrollTop).toBe(130);
  expect(highlights.size).toBe(0);
  expect(root.classList.remove).toHaveBeenCalledWith('find-hit-flash');
});

it('输入法、录键、菜单和浮卡先处理，查找让位于模态，侧聊让位于内部查找', () => {
  const esc = key('Escape');
  for (const event of [key('Process'), Object.assign(key('Escape'), { keyCode: 229 }), Object.assign(key('Escape'), { isComposing: true })]) {
    expect(shouldYieldEscapeForLayer(event, 'find')).toBe(true);
  }
  for (const selector of ['data-shortcut-recording', 'data-long-text-tooltip', 'long-text-chip-popover', 'role="menu"']) {
    doc.querySelector.mockImplementation(s => s.includes(selector) ? {} : null);
    for (const layer of ['find', 'dialog', 'overlay'] as const) expect(shouldYieldEscapeForLayer(esc, layer)).toBe(true);
  }
  doc.querySelector.mockReturnValue(null);
  const side = { querySelector: (s: string) => s.includes('data-find-bar') ? {} : null } as Element;
  doc.querySelectorAll.mockImplementation(s => s.includes('role="dialog"') ? [side] : []);
  expect(shouldYieldEscapeForLayer(esc, 'find', side)).toBe(false);
  expect(shouldYieldEscapeForLayer(esc, 'overlay', side)).toBe(true);
  doc.querySelectorAll.mockImplementation(s => s.includes('alertdialog') ? [side, {}] : []);
  expect(shouldYieldEscapeForLayer(esc, 'find', side)).toBe(true);
  expect(shouldYieldEscapeForLayer(esc, 'dialog')).toBe(false);
});

class Control {
  isConnected = true;
  visible = true;
  closest() { return null; }
  getClientRects() { return this.visible ? [{}] : []; }
  focus() { doc.activeElement = this; }
}

it.each(['hidden', 'removed'])('820px 设置切页保留入口，入口 %s 后关闭聚焦可见后继', mode => {
  vi.stubGlobal('HTMLElement', Control);
  const trigger = new Control();
  const editor = new Control();
  const restoreFocusRef = { current: null };
  const settingsOpenRef = { current: false };
  const settings = {
    restoreFocusRef, settingsOpenRef, mainStage: 'workspace', workbenchOpen: true, setLeftOverlayOpen: vi.fn(), viewportWidth: host.innerWidth, closeSettingsFocusTimerRef: { current: null },
    savedSettingsRef: { current: {} }, setSettingsError: vi.fn(), setSettingsSection: vi.fn(),
    setSettingsOpen: (open: boolean) => { settingsOpenRef.current = open; },
  };
  const actions = mount(() => useWindowActions(settings as never, { activeSessionId: 's' } as never, {} as never))();
  doc.activeElement = trigger;
  actions.handleOpenSettings();
  doc.activeElement = new Control();
  actions.handleOpenSettings();
  expect(restoreFocusRef.current).toBe(trigger);
  if (mode === 'hidden') trigger.visible = false;
  else trigger.isConnected = false;
  doc.activeElement = doc.body;
  doc.querySelectorAll.mockImplementation(s => s.includes('data-composer-input') ? [trigger, editor] : []);
  actions.handleCloseSettings();
  host.setTimeout.mock.calls.at(-1)![0]();
  expect(doc.activeElement).toBe(editor);
});

it('嵌套 ModalDialog 关闭只还焦到仍打开的设置层', () => {
  const control = new Control();
  const settings = { querySelectorAll: () => [control] } as unknown as Element;
  const modal = { contains: () => false };
  doc.querySelectorAll.mockImplementation(s => s.includes('role="dialog"') ? [settings, modal] : []);
  expect(shouldYieldEscapeForLayer(key('Escape'), 'overlay', settings)).toBe(true);
  const tree = mount(() => ModalDialog({ open: true, title: '设置', onOpenChange: vi.fn(), children: null }))();
  const content = node(tree, el => !!el.props.onCloseAutoFocus);
  (content.props.onCloseAutoFocus as (e: unknown) => void)({ preventDefault: vi.fn(), currentTarget: modal });
  expect(doc.activeElement).toBe(control);
});

it('独立窗在外框执行真实动作，在面板内只派发一次，编辑器保留查找', () => {
  const panel = { openFind: vi.fn(), focusComposer: vi.fn(), openModelPicker: vi.fn(), toggleVoice: vi.fn() };
  const post = vi.fn();
  vi.stubGlobal('BroadcastChannel', class { postMessage = post; close() {} });
  const hook = createHookRuntime();
  cleanups.push(hook.cleanupEffects);
  const runtime = hook.runtime;
  setActiveHookRuntime({ ...runtime, useRef: <T,>(init: T) => runtime.useRef(init === null ? panel as T : init) });
  hook.beginRender();
  DetachedConversationWindow();
  hook.flushEffects();
  function dispatch() {
    for (const k of ['f', 'l', 'm', ',']) host.dispatchEvent(key(k, true));
    host.dispatchEvent(key('v', false, true));
  }
  dispatch();
  expect(post).toHaveBeenCalledExactlyOnceWith('settings');
  expect(focusMain).toHaveBeenCalledOnce();
  const section = new EventTarget();
  const events: string[] = [];
  section.addEventListener(SESSION_PANEL_SHORTCUT_EVENT, e => events.push((e as CustomEvent).detail));
  const closest = (s: string) => ['[data-secondary-session]', '[data-voice-composer-panel]'].includes(s) ? section : null;
  doc.activeElement = { closest };
  dispatch();
  doc.activeElement = { closest: (s: string) => s.includes('.inline-markdown-editor') ? {} : closest(s) };
  expect(host.dispatchEvent(key('f', true))).toBe(true);
  expect(events).toEqual(['session.find', 'session.focusComposer', 'session.openModelPicker', 'session.toggleVoice']);
  for (const action of Object.values(panel)) expect(action).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledTimes(2);
  doc.activeElement = { closest: (s: string) => s === '[data-side-find]' || s.startsWith('[role="dialog"]') ? section : null };
  host.dispatchEvent(key('f', true));
  expect(events.slice(4)).toEqual(['session.find']);
  expect(panel.openFind).toHaveBeenCalledOnce();
});
