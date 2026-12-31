import type * as ReactModule from 'react';
import type * as ReactDomModule from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHookRuntime,
  getActiveHookRuntime,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';
import {
  MessageSelectionPopover,
  isRangeInsideSelectableMessage,
} from '../../src/renderer/src/components/chat/MessageSelectionPopover';

const portalCalls: Array<{ element: unknown; container: unknown }> = [];

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof ReactDomModule>('react-dom');
  return {
    ...actual,
    createPortal: (element: unknown, container: unknown) => {
      portalCalls.push({ element, container });
      return element;
    },
  };
});

class FakeElement {
  selectable: boolean;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;

  constructor(selectable = false) {
    this.selectable = selectable;
  }

  append(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }

  closest(selector: string): FakeElement | null {
    if (selector !== '[data-message-selectable="true"]') return null;
    if (this.selectable) return this;
    let cur = this.parentElement;
    while (cur) {
      if (cur.selectable) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

interface ButtonNode {
  text: string;
  onClick: () => void;
}

function collectButtons(node: unknown, out: ButtonNode[] = []): ButtonNode[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out);
    return out;
  }
  const el = node as { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
  if (el.type === 'button' && typeof el.props?.onClick === 'function') {
    const extractText = (child: unknown): string => {
      if (typeof child === 'string') return child;
      if (Array.isArray(child)) return child.map(extractText).join('');
      if (child && typeof child === 'object') {
        return extractText((child as { props?: { children?: unknown } }).props?.children);
      }
      return '';
    };
    out.push({ text: extractText(el.props.children), onClick: el.props.onClick });
  }
  if (el.props?.children) collectButtons(el.props.children, out);
  return out;
}

function mountSelectionPopover(options: {
  onQuoteFollowUp: (text: string) => void;
  onAnnotate: (text: string) => void;
}) {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  const origElement = (globalThis as { Element?: unknown }).Element;

  const container = new FakeElement(false);
  const msgBubble = container.append(new FakeElement(true));
  const nonMsgChrome = container.append(new FakeElement(false));
  const outsideNode = new FakeElement(true);

  let selectedText = '';
  let collapsed = true;
  let rangeRect = { left: 200, right: 320, top: 240, bottom: 260, width: 120, height: 20 } as DOMRect;
  let activeRange: {
    startContainer: FakeElement;
    endContainer: FakeElement;
    getBoundingClientRect: () => DOMRect;
    getClientRects: () => DOMRect[];
  } | null = null;
  const removeAllRanges = vi.fn(() => {
    selectedText = '';
    collapsed = true;
    activeRange = null;
  });

  const containerListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const docListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const pendingTimers = new Map<number, () => void>();
  let nextTimerId = 1;

  const addTo = (map: Map<string, Set<(ev?: unknown) => void>>, type: string, fn: (ev?: unknown) => void) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type)!.add(fn);
  };
  const removeFrom = (map: Map<string, Set<(ev?: unknown) => void>>, type: string, fn: (ev?: unknown) => void) => {
    map.get(type)?.delete(fn);
  };

  Object.assign(container, {
    addEventListener: (type: string, fn: (ev?: unknown) => void) => addTo(containerListeners, type, fn),
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => removeFrom(containerListeners, type, fn),
  });

  const fakeBody = { nodeName: 'BODY' };
  (globalThis as { Element: unknown }).Element = FakeElement;
  (globalThis as { document: unknown }).document = {
    body: fakeBody,
    addEventListener: (type: string, fn: (ev?: unknown) => void) => addTo(docListeners, type, fn),
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => removeFrom(docListeners, type, fn),
  };
  (globalThis as { window: unknown }).window = {
    innerWidth: 1280,
    innerHeight: 800,
    getSelection: () => ({
      rangeCount: activeRange ? 1 : 0,
      isCollapsed: collapsed,
      toString: () => selectedText,
      getRangeAt: () => activeRange,
      removeAllRanges,
    }),
    setTimeout: (fn: () => void) => {
      const id = nextTimerId++;
      pendingTimers.set(id, fn);
      return id;
    },
    clearTimeout: (id: number) => {
      pendingTimers.delete(id);
    },
    addEventListener: (type: string, fn: (ev?: unknown) => void) => addTo(winListeners, type, fn),
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => removeFrom(winListeners, type, fn),
  };

  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const callbacks: Array<{ fn: (...args: never[]) => unknown; deps: unknown[] }> = [];
  const activeEffects: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
  const containerRef = { current: container as unknown as HTMLElement };
  let lastRendered: unknown = null;

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined): boolean => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  };

  const render = () => {
    portalCalls.length = 0;
    let stateIdx = 0;
    let refIdx = 0;
    let cbIdx = 0;
    let effIdx = 0;
    const queuedEffects: Array<{ idx: number; run: () => (() => void) | undefined; deps?: unknown[] }> = [];

    setActiveHookRuntime({
      useState: (initial) => {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        }
        return [
          states[idx] as never,
          (next) => {
            const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(states[idx]) : next;
            if (!Object.is(resolved, states[idx])) {
              states[idx] = resolved;
              render();
            }
          },
        ];
      },
      useRef: (initial) => {
        const idx = refIdx++;
        if (!(idx in refs)) refs[idx] = { current: initial };
        return refs[idx] as never;
      },
      useCallback: (fn, deps) => {
        const idx = cbIdx++;
        if (!(idx in callbacks) || depsChanged(callbacks[idx]!.deps, deps)) {
          callbacks[idx] = { fn, deps };
        }
        return callbacks[idx]!.fn as never;
      },
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
      useEffect: (run, deps) => {
        const idx = effIdx++;
        const prev = activeEffects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          queuedEffects.push({ idx, run, deps });
        }
      },
    });

    lastRendered = MessageSelectionPopover({
      containerRef,
      onQuoteFollowUp: options.onQuoteFollowUp,
      onAnnotate: options.onAnnotate,
    });

    for (const item of queuedEffects) {
      activeEffects[item.idx]?.cleanup?.();
      activeEffects[item.idx] = { deps: item.deps, cleanup: item.run() };
    }
  };

  render();

  const flushTimers = () => {
    for (const [id, fn] of [...pendingTimers.entries()]) {
      pendingTimers.delete(id);
      fn();
    }
  };

  return {
    container,
    msgBubble,
    nonMsgChrome,
    outsideNode,
    fakeBody,
    removeAllRanges,
    select(target: FakeElement, text: string) {
      selectedText = text;
      collapsed = false;
      activeRange = {
        startContainer: target,
        endContainer: target,
        getBoundingClientRect: () => rangeRect,
        getClientRects: () => rangeRect.width ? [rangeRect] : [],
      };
      for (const fn of containerListeners.get('mouseup') ?? []) fn({});
      flushTimers();
    },
    setRangeRect(rect: typeof rangeRect) {
      rangeRect = rect;
    },
    pressEscape() {
      for (const fn of winListeners.get('keydown') ?? []) fn({ key: 'Escape' });
    },
    rendered: () => lastRendered,
    buttons: () => collectButtons(lastRendered),
    unmount() {
      for (const eff of activeEffects) eff?.cleanup?.();
      setActiveHookRuntime(null);
      (globalThis as { window?: unknown }).window = origWindow;
      (globalThis as { document?: unknown }).document = origDocument;
      (globalThis as { Element?: unknown }).Element = origElement;
    },
  };
}

describe('MessageSelectionPopover 选区与 Portal 回调回归', () => {
  let cleanup: (() => void) | null = null;
  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it('非消息气泡选区与容器外选区均被排除，不弹出工具条', () => {
    const onQuote = vi.fn();
    const onAnnotate = vi.fn();
    const env = mountSelectionPopover({ onQuoteFollowUp: onQuote, onAnnotate });
    cleanup = env.unmount;

    expect(
      isRangeInsideSelectableMessage(
        { startContainer: env.nonMsgChrome as unknown as Node, endContainer: env.nonMsgChrome as unknown as Node },
        env.container as unknown as HTMLElement,
      ),
    ).toBe(false);
    expect(
      isRangeInsideSelectableMessage(
        { startContainer: env.outsideNode as unknown as Node, endContainer: env.outsideNode as unknown as Node },
        env.container as unknown as HTMLElement,
      ),
    ).toBe(false);

    env.select(env.nonMsgChrome, 'toolbar text');
    expect(env.rendered()).toBeNull();
    expect(portalCalls.length).toBe(0);
  });

  it('选中消息气泡文字弹出 Portal 工具条、支持 Escape 收起，并可点击引用追问与批注', () => {
    const onQuote = vi.fn();
    const onAnnotate = vi.fn();
    const env = mountSelectionPopover({ onQuoteFollowUp: onQuote, onAnnotate });
    cleanup = env.unmount;

    env.select(env.msgBubble, '请重点检查这里的边界条件');
    expect(env.rendered()).not.toBeNull();
    expect(portalCalls.length).toBe(1);
    expect(portalCalls[0]!.container).toBe(env.fakeBody);

    // 按 Escape 自动收起
    env.pressEscape();
    expect(env.rendered()).toBeNull();

    // 重新选中后点击「引用追问」
    env.select(env.msgBubble, '核心断言原文');
    const quoteBtn = env.buttons().find((b) => b.text === '引用追问');
    expect(quoteBtn).toBeDefined();
    quoteBtn!.onClick();
    expect(onQuote).toHaveBeenCalledWith('核心断言原文');
    expect(env.removeAllRanges).toHaveBeenCalledTimes(1);
    expect(env.rendered()).toBeNull();

    // 重新选中后点击「批注」
    env.select(env.msgBubble, '需要补充边界测试');
    const annotateBtn = env.buttons().find((b) => b.text === '批注');
    expect(annotateBtn).toBeDefined();
    annotateBtn!.onClick();
    expect(onAnnotate).toHaveBeenCalledWith('需要补充边界测试', undefined, expect.objectContaining({
      contextElement: env.msgBubble,
      getBoundingClientRect: expect.any(Function),
    }));
    expect(onAnnotate.mock.calls[0]?.[2].getBoundingClientRect()).toMatchObject({ left: 200, top: 240, width: 120 });
    expect(env.removeAllRanges).toHaveBeenCalledTimes(2);
    expect(env.rendered()).toBeNull();
  });

  it('清除选择后批注锚点跟随原文字，原文消失时不会退回旧屏幕坐标', () => {
    const onAnnotate = vi.fn();
    const env = mountSelectionPopover({ onQuoteFollowUp: vi.fn(), onAnnotate });
    cleanup = env.unmount;
    env.select(env.msgBubble, '选中的原文字');
    env.buttons().find((button) => button.text === '批注')!.onClick();

    expect(env.removeAllRanges).toHaveBeenCalledTimes(1);
    const anchor = onAnnotate.mock.calls[0]?.[2];
    expect(anchor.getBoundingClientRect()).toMatchObject({ top: 240, height: 20 });
    env.setRangeRect({ left: 200, right: 320, top: 140, bottom: 160, width: 120, height: 20 } as DOMRect);
    expect(anchor.getBoundingClientRect()).toMatchObject({ top: 140, height: 20 });
    env.setRangeRect({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 } as DOMRect);
    expect(anchor.getBoundingClientRect()).toMatchObject({ width: 0, height: 0 });
  });

  it('MessageSelectionPopover 缩窗时取消排队中的 60ms 回调且同一未变选区不得重开，仅新选区可再弹出', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevElement = (globalThis as { Element?: unknown }).Element;
    const prevRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const windowListeners = new Map<string, Set<(e: unknown) => void>>();
    const documentListeners = new Map<string, Set<(e: unknown) => void>>();
    const containerListeners = new Map<string, Set<(e: unknown) => void>>();

    class MockElement {
      readonly nodeType = 1;
      closest(selector: string) {
        return selector.includes('data-message-selectable') ? this : null;
      }
      contains() {
        return true;
      }
      getAttribute() {
        return null;
      }
    }

    const selectableBubble = new MockElement();
    let currentSelectedText = 'initial selected wording';
    const textNode = {
      nodeType: 3,
      nodeValue: currentSelectedText,
      parentElement: selectableBubble,
    };
    let currentRange = {
      startContainer: textNode,
      startOffset: 0,
      endContainer: textNode,
      endOffset: currentSelectedText.length,
      getBoundingClientRect: () => ({ left: 240, right: 420, top: 180, bottom: 204, width: 180, height: 24 }),
      getClientRects: () => [],
    };
    const mockSelection = {
      rangeCount: 1,
      isCollapsed: false,
      toString: () => currentSelectedText,
      getRangeAt: () => currentRange,
    };

    const addTo = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    };
    const removeFrom = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
      map.get(type)?.delete(fn);
    };
    const bodyMock = new MockElement();

    vi.useFakeTimers();
    try {
      (globalThis as { Element?: unknown }).Element = MockElement;
      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 822,
        addEventListener: (type: string, fn: (e: unknown) => void) => addTo(windowListeners, type, fn),
        removeEventListener: (type: string, fn: (e: unknown) => void) => removeFrom(windowListeners, type, fn),
        getComputedStyle: () => ({
          getPropertyValue: (prop: string) => (prop === '--topbar-h' ? '40px' : ''),
        }),
        getSelection: () => mockSelection,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      };
      (globalThis as { document?: unknown }).document = {
        body: bodyMock,
        documentElement: bodyMock,
        querySelector: () => null,
        addEventListener: (type: string, fn: (e: unknown) => void) => addTo(documentListeners, type, fn),
        removeEventListener: (type: string, fn: (e: unknown) => void) => removeFrom(documentListeners, type, fn),
      };

      const containerEl = {
        contains: (node: unknown) => node === selectableBubble || node === textNode,
        addEventListener: (type: string, fn: (e: unknown) => void) => addTo(containerListeners, type, fn),
        removeEventListener: (type: string, fn: (e: unknown) => void) => removeFrom(containerListeners, type, fn),
      } as unknown as HTMLElement;
      const containerRef = { current: containerEl };
      const renderPopover = () => {
        harness.beginRender();
        const result = MessageSelectionPopover({
          containerRef,
          onQuoteFollowUp: vi.fn(),
          onAnnotate: vi.fn(),
        });
        harness.flushEffects();
        return result;
      };

      setActiveHookRuntime(harness.runtime);
      expect(renderPopover()).toBeNull();

      // 1. 首次抬手划词等待 60ms，浮条正常打开
      for (const fn of [...(containerListeners.get('mouseup') ?? [])]) fn({});
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(60);
      expect(renderPopover()).not.toBeNull();

      // 2. 先通过 selectionchange 排队一个待执行的 60ms 回调，再立即缩窗
      for (const fn of [...(documentListeners.get('selectionchange') ?? [])]) fn({});
      expect(vi.getTimerCount()).toBe(1);

      for (const fn of [...(windowListeners.get('resize') ?? [])]) fn({});
      expect(vi.getTimerCount()).toBe(0);
      expect(renderPopover()).toBeNull();

      // 3. 推进超过 60ms 并针对同一未变选区再次派发 selectionchange / Shift keyup / mouseup，浮条始终保持收起
      vi.advanceTimersByTime(120);
      expect(renderPopover()).toBeNull();
      for (const fn of [...(documentListeners.get('selectionchange') ?? [])]) fn({});
      for (const fn of [...(containerListeners.get('keyup') ?? [])]) fn({ key: 'Shift' });
      for (const fn of [...(containerListeners.get('mouseup') ?? [])]) fn({});
      vi.advanceTimersByTime(120);
      expect(vi.getTimerCount()).toBe(0);
      expect(renderPopover()).toBeNull();

      // 4. 用户重新建立新选区并抬手后，浮条恢复正常弹出
      currentSelectedText = 'new distinct selection';
      textNode.nodeValue = currentSelectedText;
      currentRange = {
        ...currentRange,
        endOffset: currentSelectedText.length,
      };
      for (const fn of [...(containerListeners.get('mouseup') ?? [])]) fn({});
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(60);
      expect(renderPopover()).not.toBeNull();

      // 5. 模拟 Chromium 缩窗重排瞬间 Selection.toString() 暂返回空串，恢复后同一选区仍不得重开
      for (const fn of [...(documentListeners.get('selectionchange') ?? [])]) fn({});
      expect(vi.getTimerCount()).toBe(1);
      const savedSelectedText = currentSelectedText;
      currentSelectedText = '';
      for (const fn of [...(windowListeners.get('resize') ?? [])]) fn({});
      expect(vi.getTimerCount()).toBe(0);
      expect(renderPopover()).toBeNull();
      currentSelectedText = savedSelectedText;
      for (const fn of [...(documentListeners.get('selectionchange') ?? [])]) fn({});
      vi.advanceTimersByTime(120);
      expect(vi.getTimerCount()).toBe(0);
      expect(renderPopover()).toBeNull();
    } finally {
      vi.useRealTimers();
      setActiveHookRuntime(prevRuntime);
      harness.cleanupEffects();
      (globalThis as { Element?: unknown }).Element = prevElement;
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });

  it('MessageSelectionPopover 焦点在时间线外层时触发 window Escape 关闭，同选区 selectionchange 与 keyup 不得重开', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevElement = (globalThis as { Element?: unknown }).Element;
    const prevRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const windowListeners = new Map<string, Set<(e: unknown) => void>>();
    const documentListeners = new Map<string, Set<(e: unknown) => void>>();
    const containerListeners = new Map<string, Set<(e: unknown) => void>>();

    class MockElement {
      readonly nodeType = 1;
      closest(selector: string) {
        return selector.includes('data-message-selectable') ? this : null;
      }
      contains() {
        return true;
      }
      getAttribute() {
        return null;
      }
    }

    const selectableBubble = new MockElement();
    let currentSelectedText = 'outer focus selected text';
    const textNode = {
      nodeType: 3,
      nodeValue: currentSelectedText,
      parentElement: selectableBubble,
    };
    let currentRange = {
      startContainer: textNode,
      startOffset: 0,
      endContainer: textNode,
      endOffset: currentSelectedText.length,
      getBoundingClientRect: () => ({ left: 240, right: 420, top: 180, bottom: 204, width: 180, height: 24 }),
      getClientRects: () => [],
    };
    const mockSelection = {
      rangeCount: 1,
      isCollapsed: false,
      toString: () => currentSelectedText,
      getRangeAt: () => currentRange,
    };

    const addTo = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    };
    const removeFrom = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
      map.get(type)?.delete(fn);
    };
    const bodyMock = new MockElement();

    vi.useFakeTimers();
    try {
      (globalThis as { Element?: unknown }).Element = MockElement;
      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 822,
        addEventListener: (type: string, fn: (e: unknown) => void) => addTo(windowListeners, type, fn),
        removeEventListener: (type: string, fn: (e: unknown) => void) => removeFrom(windowListeners, type, fn),
        getComputedStyle: () => ({
          getPropertyValue: (prop: string) => (prop === '--topbar-h' ? '40px' : ''),
        }),
        getSelection: () => mockSelection,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      };
      (globalThis as { document?: unknown }).document = {
        body: bodyMock,
        documentElement: bodyMock,
        querySelector: () => null,
        addEventListener: (type: string, fn: (e: unknown) => void) => addTo(documentListeners, type, fn),
        removeEventListener: (type: string, fn: (e: unknown) => void) => removeFrom(documentListeners, type, fn),
      };

      const containerEl = {
        contains: (node: unknown) => node === selectableBubble || node === textNode,
        addEventListener: (type: string, fn: (e: unknown) => void) => addTo(containerListeners, type, fn),
        removeEventListener: (type: string, fn: (e: unknown) => void) => removeFrom(containerListeners, type, fn),
      } as unknown as HTMLElement;
      const containerRef = { current: containerEl };
      const renderPopover = () => {
        harness.beginRender();
        const result = MessageSelectionPopover({
          containerRef,
          onQuoteFollowUp: vi.fn(),
          onAnnotate: vi.fn(),
        });
        harness.flushEffects();
        return result;
      };

      setActiveHookRuntime(harness.runtime);
      expect(renderPopover()).toBeNull();

      for (const fn of [...(containerListeners.get('mouseup') ?? [])]) fn({});
      vi.advanceTimersByTime(60);
      expect(renderPopover()).not.toBeNull();

      // 模拟焦点位于外层 timeline-scroll，仅 window keydown 收到 Escape，内层 container 未收到 keyup
      for (const fn of [...(windowListeners.get('keydown') ?? [])]) fn({ key: 'Escape' });
      expect(renderPopover()).toBeNull();

      // 同一未变选区再次收到 selectionchange / Shift keyup / mouseup 时不得重开
      for (const fn of [...(documentListeners.get('selectionchange') ?? [])]) fn({});
      for (const fn of [...(containerListeners.get('keyup') ?? [])]) fn({ key: 'Shift' });
      for (const fn of [...(containerListeners.get('mouseup') ?? [])]) fn({});
      vi.advanceTimersByTime(120);
      expect(vi.getTimerCount()).toBe(0);
      expect(renderPopover()).toBeNull();

      // 切换到新选区才恢复弹出
      currentSelectedText = 'new selection after window esc';
      textNode.nodeValue = currentSelectedText;
      currentRange = { ...currentRange, endOffset: currentSelectedText.length };
      for (const fn of [...(containerListeners.get('mouseup') ?? [])]) fn({});
      vi.advanceTimersByTime(60);
      expect(renderPopover()).not.toBeNull();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      setActiveHookRuntime(prevRuntime);
      harness.cleanupEffects();
      (globalThis as { Element?: unknown }).Element = prevElement;
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});
