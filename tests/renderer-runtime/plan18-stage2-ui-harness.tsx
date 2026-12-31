import type * as ReactModule from 'react';
import type * as ReactDomModule from 'react-dom';
import type * as RadixUiModule from 'radix-ui';
import type * as InlineEditorModule from '../../src/renderer/src/components/chat/inline-markdown-editor';
import React from 'react';
import { afterEach, vi } from 'vitest';
import type { Message, Turn } from '@shared/contracts';
import {
  clearPendingEditorReveal,
} from '../../src/renderer/src/components/workbench/editor-reveal-store';

interface HookRuntime {
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useReducer: <S, A>(reducer: (prev: S, action: A) => S, initialArg: S, init?: (arg: S) => S) => [S, (action: A) => void];
  useRef: <T>(initial: T) => { current: T };
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => T;
  useMemo: <T>(fn: () => T, deps: unknown[]) => T;
  useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useLayoutEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useId: () => string;
  useSyncExternalStore: <T,>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T, getServerSnapshot: () => T) => T;
  useInsertionEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useContext: <T>(ctx: ReactModule.Context<T>) => T;
  useImperativeHandle: (ref: unknown, init: () => unknown, deps?: unknown[]) => void;
}

let activeRuntime: HookRuntime | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const hooks = {
    useState: ((initial: unknown) =>
      activeRuntime ? activeRuntime.useState(initial) : actual.useState(initial)) as typeof actual.useState,
    useReducer: (<S, A>(reducer: (prev: S, action: A) => S, initialArg: S, init?: (arg: S) => S) =>
      activeRuntime
        ? init
          ? activeRuntime.useReducer(reducer, initialArg, init)
          : activeRuntime.useReducer(reducer, initialArg)
        : init
          ? actual.useReducer(reducer, initialArg, init)
          : actual.useReducer(reducer, initialArg)) as typeof actual.useReducer,
    useRef: ((initial: unknown) =>
      activeRuntime ? activeRuntime.useRef(initial) : actual.useRef(initial)) as typeof actual.useRef,
    useCallback: ((fn: (...args: never[]) => unknown, deps: unknown[]) =>
      activeRuntime ? activeRuntime.useCallback(fn, deps) : actual.useCallback(fn, deps)) as typeof actual.useCallback,
    useMemo: ((fn: () => unknown, deps: unknown[]) =>
      activeRuntime ? activeRuntime.useMemo(fn, deps) : actual.useMemo(fn, deps)) as typeof actual.useMemo,
    useEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime ? activeRuntime.useEffect(run, deps) : actual.useEffect(run, deps)) as typeof actual.useEffect,
    useLayoutEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime
        ? activeRuntime.useLayoutEffect(run, deps)
        : actual.useLayoutEffect(run, deps)) as typeof actual.useLayoutEffect,
    useId: (() =>
      activeRuntime ? activeRuntime.useId() : actual.useId()) as typeof actual.useId,
    useInsertionEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime ? activeRuntime.useInsertionEffect(run, deps) : actual.useInsertionEffect(run, deps)) as typeof actual.useInsertionEffect,
    useContext: ((ctx: ReactModule.Context<unknown>) =>
      activeRuntime ? activeRuntime.useContext(ctx) : actual.useContext(ctx)) as typeof actual.useContext,
    useImperativeHandle: ((ref: unknown, init: () => unknown, deps?: unknown[]) =>
      activeRuntime
        ? activeRuntime.useImperativeHandle(ref, init, deps)
        : actual.useImperativeHandle(ref as never, init, deps)) as typeof actual.useImperativeHandle,
  };
  const actualDefault =
    (actual as { default?: Record<string, unknown> }).default ?? (actual as Record<string, unknown>);
  return {
    ...actual,
    ...hooks,
    default: {
      ...actualDefault,
      ...hooks,
    },
  };
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof ReactDomModule>('react-dom');
  const createPortal = (el: ReactModule.ReactNode, container: Element | DocumentFragment) =>
    activeRuntime ? (el as ReactModule.ReactPortal) : actual.createPortal(el, container);
  return {
    ...actual,
    createPortal,
    default: {
      ...actual,
      createPortal,
    },
  };
});

const OpenChangeCtx = React.createContext<((open: boolean) => void) | undefined>(undefined);

const OpenStateCtx = React.createContext<boolean>(false);

function stripNonDomProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const skip = new Set([
    'asChild',
    'side',
    'align',
    'sideOffset',
    'collisionPadding',
    'onOpenAutoFocus',
    'onCloseAutoFocus',
    'onSelect',
    'onEscapeKeyDown',
    'onPointerDownOutside',
    'forceMount',
  ]);
  for (const [k, v] of Object.entries(props)) {
    if (!skip.has(k)) out[k] = v;
  }
  return out;
}

function makePassThroughRoot(defaultWhenUncontrolled: boolean) {
  const Root: React.FC<{
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }> = ({ open, onOpenChange, children }) => {
    const [internalOpen, setInternalOpen] = React.useState(defaultWhenUncontrolled);
    const isControlled = open !== undefined;
    const effectiveOpen = isControlled ? open : internalOpen;
    const handleChange = (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    };
    return (
      <OpenChangeCtx.Provider value={handleChange}>
        <OpenStateCtx.Provider value={Boolean(effectiveOpen)}>{children}</OpenStateCtx.Provider>
      </OpenChangeCtx.Provider>
    );
  };

  const Trigger: React.FC<{ asChild?: boolean; children?: React.ReactNode }> = ({ children }) => {
    const onOpenChange = React.useContext(OpenChangeCtx);
    const isOpen = React.useContext(OpenStateCtx);
    if (React.isValidElement<{ onClick?: (e: unknown) => void }>(children)) {
      const origClick = children.props.onClick;
      return React.cloneElement(children, {
        onClick: (e: unknown) => {
          origClick?.(e);
          onOpenChange?.(!isOpen);
        },
      });
    }
    return <>{children}</>;
  };

  const Portal: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
    const isOpen = React.useContext(OpenStateCtx);
    return isOpen ? <>{children}</> : null;
  };

  const Content: React.FC<Record<string, unknown>> = ({ children, ...rest }) => (
    <div {...stripNonDomProps(rest)}>{children as React.ReactNode}</div>
  );

  const Overlay: React.FC<Record<string, unknown>> = (props) => (
    <div data-radix-overlay="true" {...stripNonDomProps(props)} />
  );

  const Title: React.FC<Record<string, unknown>> = ({ children, ...rest }) => (
    <h2 {...stripNonDomProps(rest)}>{children as React.ReactNode}</h2>
  );

  const Description: React.FC<Record<string, unknown>> = ({ children, ...rest }) => (
    <p {...stripNonDomProps(rest)}>{children as React.ReactNode}</p>
  );

  const Close: React.FC<{ asChild?: boolean; children?: React.ReactNode }> = ({ children }) => {
    const onOpenChange = React.useContext(OpenChangeCtx);
    if (React.isValidElement<{ onClick?: (e: unknown) => void }>(children)) {
      const origClick = children.props.onClick;
      return React.cloneElement(children, {
        onClick: (e: unknown) => {
          origClick?.(e);
          onOpenChange?.(false);
        },
      });
    }
    return <>{children}</>;
  };

  /**
   * 条目选中后必须像真 radix 一样收起整个菜单：产品里「失败时把菜单重新撑开」
   * 这类逻辑依赖关闭语义，替身不关就等于把那几行变成测不到的死代码。
   */
  const Item: React.FC<{
    onSelect?: () => void;
    disabled?: boolean;
    children?: React.ReactNode;
    className?: string;
  }> = ({ onSelect, disabled, children, className }) => {
    const onOpenChange = React.useContext(OpenChangeCtx);
    return (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        className={className}
        onClick={() => {
          if (disabled) return;
          onSelect?.();
          onOpenChange?.(false);
        }}
      >
        {children}
      </button>
    );
  };

  const Label: React.FC<{ children?: React.ReactNode; className?: string }> = ({
    children,
    className,
  }) => <div className={className}>{children}</div>;

  const Separator: React.FC<{ className?: string }> = ({ className }) => (
    <div role="separator" className={className} />
  );

  return { Root, Trigger, Portal, Content, Overlay, Title, Description, Close, Item, Label, Separator };
}

/** 右键菜单：触发方式换成 onContextMenu，关闭语义与下拉一致。 */
function makeContextMenuRoot() {
  const base = makePassThroughRoot(false);
  const Trigger: React.FC<{ asChild?: boolean; children?: React.ReactNode }> = ({ children }) => {
    const onOpenChange = React.useContext(OpenChangeCtx);
    if (React.isValidElement<{ onContextMenu?: (e: unknown) => void }>(children)) {
      const origContextMenu = children.props.onContextMenu;
      return React.cloneElement(children, {
        onContextMenu: (e: unknown) => {
          origContextMenu?.(e);
          onOpenChange?.(true);
        },
      });
    }
    return <>{children}</>;
  };
  const Sub: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
    const [subOpen, setSubOpen] = React.useState(false);
    return (
      <OpenChangeCtx.Provider value={setSubOpen}>
        <OpenStateCtx.Provider value={subOpen}>{children}</OpenStateCtx.Provider>
      </OpenChangeCtx.Provider>
    );
  };
  const SubTrigger: React.FC<{
    disabled?: boolean;
    children?: React.ReactNode;
    className?: string;
  }> = ({ disabled, children, className }) => {
    const onOpenChange = React.useContext(OpenChangeCtx);
    return (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        className={className}
        onClick={() => {
          if (!disabled) onOpenChange?.(true);
        }}
      >
        {children}
      </button>
    );
  };
  const SubContent: React.FC<Record<string, unknown>> = ({ children, ...rest }) => {
    const isOpen = React.useContext(OpenStateCtx);
    return isOpen ? <div {...stripNonDomProps(rest)}>{children as React.ReactNode}</div> : null;
  };
  return { ...base, Trigger, Sub, SubTrigger, SubContent };
}

vi.mock('radix-ui', async () => {
  const actual = await vi.importActual<typeof RadixUiModule>('radix-ui');
  return {
    ...actual,
    Dialog: makePassThroughRoot(false),
    Popover: makePassThroughRoot(false),
    DropdownMenu: makePassThroughRoot(false),
    ContextMenu: makeContextMenuRoot(),
  };
});

interface MockInlineEditorRecord {
  markdown: string;
  clearedCount: number;
  resetHistoryCalls: number;
  focusCalls: number;
  destroyed: boolean;
  onChange: (md: string) => void;
  onPasteFiles?: InlineEditorModule.CreateInlineEditorOptions['onPasteFiles'];
  onOpenLongTextPreview?: InlineEditorModule.CreateInlineEditorOptions['onOpenLongTextPreview'];
  onSlashCommandChange?: InlineEditorModule.CreateInlineEditorOptions['onSlashCommandChange'];
  setMarkdown: (md: string, opts?: { resetHistory?: boolean }) => void;
  insertQuoteChip: (quote: { sourceMessageId?: string | null; excerpt: string }) => void;
}

export const inlineEditorRecords: MockInlineEditorRecord[] = [];

vi.mock('../../src/renderer/src/components/chat/inline-markdown-editor', async () => {
  const actual = await vi.importActual<typeof InlineEditorModule>(
    '../../src/renderer/src/components/chat/inline-markdown-editor',
  );
  return {
    ...actual,
    createInlineEditor: (opts: {
      initialMarkdown: string;
      onChange: (markdown: string) => void;
      onPasteFiles?: InlineEditorModule.CreateInlineEditorOptions['onPasteFiles'];
      onOpenLongTextPreview?: InlineEditorModule.CreateInlineEditorOptions['onOpenLongTextPreview'];
      onSlashCommandChange?: InlineEditorModule.CreateInlineEditorOptions['onSlashCommandChange'];
    }) => {
      const record: MockInlineEditorRecord = {
        markdown: opts.initialMarkdown,
        clearedCount: 0,
        resetHistoryCalls: 0,
        focusCalls: 0,
        destroyed: false,
        onChange: opts.onChange,
        onPasteFiles: opts.onPasteFiles,
        onOpenLongTextPreview: opts.onOpenLongTextPreview,
        onSlashCommandChange: opts.onSlashCommandChange,
        setMarkdown: (md: string, setOpts?: { resetHistory?: boolean }) => {
          record.markdown = md;
          if (md === '') record.clearedCount += 1;
          if (setOpts?.resetHistory) record.resetHistoryCalls += 1;
        },
        insertQuoteChip: (quote) => {
          record.markdown = record.markdown
            ? `${record.markdown} [quote:${quote.excerpt}]`
            : `[quote:${quote.excerpt}]`;
          opts.onChange(record.markdown);
        },
      };
      inlineEditorRecords.push(record);
      return {
        liveText: () => record.markdown,
        getMarkdown: () => record.markdown,
        setMarkdown: record.setMarkdown,
        setLabels: () => undefined,
        focus: () => {
          record.focusCalls += 1;
        },
        destroy: () => {
          record.destroyed = true;
        },
        getSelectionMarkdown: () => null,
        replaceSelection: (text: string) => {
          record.markdown = text;
          opts.onChange(text);
        },
        replaceRange: (_from: number, _to: number, text: string) => {
          record.markdown = text;
          opts.onChange(text);
        },
        insertQuoteChip: record.insertQuoteChip,
      };
    },
  };
});

interface MockMonacoDecoration {
  startLineNumber: number;
  endLineNumber: number;
  options: {
    isWholeLine?: boolean;
    className?: string | null;
    endColumn?: number;
  };
  cleared: boolean;
}

interface MockMonacoEditorInstance {
  getModel: () => MockMonacoModel | null;
  setModel: (model: MockMonacoModel | null) => void;
  updateOptions: ReturnType<typeof vi.fn>;
  revealLineInCenter: ReturnType<typeof vi.fn>;
  setPosition: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  layout: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  createDecorationsCollection: ReturnType<typeof vi.fn>;
  decorations: MockMonacoDecoration[];
  saveViewState: () => Record<string, unknown>;
  restoreViewState: ReturnType<typeof vi.fn>;
  getAction: () => { isSupported: () => boolean; run: () => Promise<void> };
  callOrder: string[];
}

interface MockMonacoModel {
  value: string;
  language: string;
  getValue: () => string;
  setValue: (next: string) => void;
  getLineCount: () => number;
  getLineMaxColumn: (lineNumber: number) => number;
  onDidChangeContent: (cb: () => void) => { dispose: () => void };
  dispose: ReturnType<typeof vi.fn>;
}

export const monacoTracker = {
  models: [] as MockMonacoModel[],
  editors: [] as MockMonacoEditorInstance[],
  reset() {
    this.models = [];
    this.editors = [];
  },
};

vi.mock('monaco-editor/esm/vs/editor/editor.worker?worker', () => ({ default: class {} }));

vi.mock('monaco-editor/esm/vs/language/json/json.worker?worker', () => ({ default: class {} }));

vi.mock('monaco-editor/esm/vs/language/css/css.worker?worker', () => ({ default: class {} }));

vi.mock('monaco-editor/esm/vs/language/html/html.worker?worker', () => ({ default: class {} }));

vi.mock('monaco-editor/esm/vs/language/typescript/ts.worker?worker', () => ({ default: class {} }));

vi.mock('monaco-editor', () => ({
  editor: {
    setTheme: vi.fn(),
    createModel: (value: string, language: string): MockMonacoModel => {
      const listeners = new Set<() => void>();
      const model: MockMonacoModel = {
        value,
        language,
        getValue: () => model.value,
        getLineCount: () => model.value.split('\n').length,
        getLineMaxColumn: (lineNumber: number) => (model.value.split('\n')[lineNumber - 1]?.length ?? 0) + 1,
        setValue: (next: string) => {
          model.value = next;
          for (const listener of listeners) listener();
        },
        onDidChangeContent: (listener) => {
          listeners.add(listener);
          return { dispose: () => { listeners.delete(listener); } };
        },
        dispose: vi.fn(),
      };
      monacoTracker.models.push(model);
      return model;
    },
    create: (): MockMonacoEditorInstance => {
      let attachedModel: MockMonacoModel | null = null;
      const callOrder: string[] = [];
      const decorations: MockMonacoDecoration[] = [];
      const inst: MockMonacoEditorInstance = {
        callOrder,
        decorations,
        getModel: () => attachedModel,
        setModel: (model) => {
          attachedModel = model;
          callOrder.push(model ? 'setModel:attach' : 'setModel:null');
        },
        updateOptions: vi.fn(),
        revealLineInCenter: vi.fn((line: number) => {
          callOrder.push(`revealLineInCenter:${line}`);
        }),
        setPosition: vi.fn((pos: { lineNumber: number; column: number }) => {
          callOrder.push(`setPosition:${pos.lineNumber}:${pos.column}`);
        }),
        focus: vi.fn(() => {
          callOrder.push('focus');
        }),
        layout: vi.fn(),
        dispose: vi.fn(),
        createDecorationsCollection: vi.fn(() => {
          let current: MockMonacoDecoration[] = [];
          return {
            set: vi.fn((next: MockMonacoDecoration[]) => {
              for (const old of current) old.cleared = true;
              current = next.map((decoration) => ({ ...decoration, cleared: false }));
              decorations.push(...current);
            }),
            clear: vi.fn(() => {
              for (const decoration of current) decoration.cleared = true;
              current = [];
            }),
            length: 0,
          };
        }),
        saveViewState: () => ({}),
        restoreViewState: vi.fn(),
        getAction: () => ({ isSupported: () => false, run: async () => undefined }),
      };
      monacoTracker.editors.push(inst);
      return inst;
    },
    createDiffEditor: () => ({
      setModel: vi.fn(),
      updateOptions: vi.fn(),
      getModel: () => null,
      onDidUpdateDiff: vi.fn(),
      getLineChanges: () => [],
      saveViewState: () => ({}),
      restoreViewState: vi.fn(),
      layout: vi.fn(),
      dispose: vi.fn(),
    }),
  },
}));

export const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const realSetTimeout = globalThis.setTimeout;

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

interface FakeHostEl {
  tagName: string;
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
  classList: { add: () => void; remove: () => void };
  dataset: Record<string, string>;
  style: { setProperty: () => void; removeProperty: () => void };
  addEventListener: () => void;
  removeEventListener: () => void;
  getBoundingClientRect: () => DOMRect;
  scrollTo: () => void;
  focus: () => void;
  select: () => void;
  contains: () => boolean;
  /** 无头环境没有真 DOM 树：返回空结果，让依赖它的可选调用安全跳过。 */
  querySelector: () => null;
  querySelectorAll: () => [];
}

function makeFakeHostEl(tagName: string): FakeHostEl {
  return {
    tagName: tagName.toUpperCase(),
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 200,
    scrollWidth: 200,
    clientHeight: 200,
    clientWidth: 200,
    classList: { add: () => undefined, remove: () => undefined },
    dataset: {},
    style: { setProperty: () => undefined, removeProperty: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getBoundingClientRect: () =>
      ({ top: 0, bottom: 200, left: 0, right: 400, width: 400, height: 200 }) as DOMRect,
    scrollTo: () => undefined,
    focus: () => undefined,
    select: () => undefined,
    contains: () => false,
    // 无头环境里没有真 DOM 树可查：返回 null 让依赖它的可选调用安全跳过
    // （调用方本来就写了 `?.`，缺方法时反而会抛 TypeError）。
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

interface ComponentRecord {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: (...args: never[]) => unknown; deps: unknown[] }>;
  memos: Array<{ value: unknown; deps: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  layoutEffects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  id: string;
  classInst?: React.Component<Record<string, unknown>, Record<string, unknown>>;
}

export class FakeBrowserEnv {
  private origWindow = (globalThis as { window?: unknown }).window;
  private origDocument = (globalThis as { document?: unknown }).document;
  private origResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  private origCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
  private origAtob = (globalThis as { atob?: unknown }).atob;
  private origFileReader = (globalThis as { FileReader?: unknown }).FileReader;

  winListeners = new Map<string, Set<(ev: Event) => void>>();
  docListeners = new Map<string, Set<(ev: Event) => void>>();
  dispatchedEvents: Array<{ type: string; detail: unknown }> = [];
  timers = new Map<number, { fn: () => void; delay: number; interval: boolean }>();
  rafCallbacks = new Map<number, () => void>();
  private nextTimerId = 1;
  private nextRafId = 1;
  locationSearch = '';
  /** 允许用例注入嵌套对话框查询结果，覆盖「Esc 让位给嵌套模态」的真实分支。 */
  documentQuerySelectorAll: (selector: string) => unknown[] = () => [];

  constructor(bridge?: Record<string, unknown>, locationSearch = '') {
    this.locationSearch = locationSearch;
    const getSearch = () => this.locationSearch;

    const addTo = (map: Map<string, Set<(ev: Event) => void>>, type: string, fn: (ev: Event) => void) => {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type)!.add(fn);
    };
    const removeFrom = (map: Map<string, Set<(ev: Event) => void>>, type: string, fn: (ev: Event) => void) => {
      map.get(type)?.delete(fn);
    };

    class FakeCustomEvent<T = unknown> {
      type: string;
      detail: T;
      cancelable: boolean;
      defaultPrevented = false;
      constructor(type: string, init?: { detail?: T; cancelable?: boolean }) {
        this.type = type;
        this.detail = init?.detail as T;
        this.cancelable = Boolean(init?.cancelable);
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
    }

    const fakeDocEl = {
      dataset: {} as Record<string, string>,
      style: { setProperty: () => undefined, removeProperty: () => undefined },
    };

    (globalThis as { CustomEvent?: unknown }).CustomEvent = FakeCustomEvent;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    (globalThis as { atob?: unknown }).atob = (b64: string) => {
      const nodeBuf = (
        globalThis as {
          Buffer?: { from(input: string, enc: string): { toString(enc: string): string } };
        }
      ).Buffer;
      return nodeBuf ? nodeBuf.from(b64, 'base64').toString('binary') : b64;
    };
    (globalThis as { FileReader?: unknown }).FileReader = class {
      result: string | null = null;
      error: Error | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        this.result = `data:${blob.type || 'image/png'};base64,AA==`;
        realSetTimeout(() => this.onload?.(), 0);
      }
    };

    (globalThis as { document?: unknown }).document = {
      body: makeFakeHostEl('body'),
      documentElement: fakeDocEl,
      activeElement: null,
      addEventListener: (t: string, fn: (ev: Event) => void) => addTo(this.docListeners, t, fn),
      removeEventListener: (t: string, fn: (ev: Event) => void) => removeFrom(this.docListeners, t, fn),
      querySelectorAll: (selector: string) => this.documentQuerySelectorAll(selector),
      createElement: (tag: string) => makeFakeHostEl(tag),
    };

    (globalThis as { window?: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 800,
      location: {
        get search() {
          return getSearch();
        },
      },
      jiushililu: bridge,
      atob: (b64: string) => {
        const nodeBuf = (
          globalThis as {
            Buffer?: { from(input: string, enc: string): { toString(enc: string): string } };
          }
        ).Buffer;
        return nodeBuf ? nodeBuf.from(b64, 'base64').toString('binary') : b64;
      },
      matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
      getSelection: () => null,
      setTimeout: (fn: () => void, delay = 0) => {
        const id = this.nextTimerId++;
        this.timers.set(id, { fn, delay, interval: false });
        return id;
      },
      clearTimeout: (id: number) => {
        this.timers.delete(id);
      },
      setInterval: (fn: () => void, delay = 0) => {
        const id = this.nextTimerId++;
        this.timers.set(id, { fn, delay, interval: true });
        return id;
      },
      clearInterval: (id: number) => {
        this.timers.delete(id);
      },
      requestAnimationFrame: (fn: () => void) => {
        const id = this.nextRafId++;
        this.rafCallbacks.set(id, fn);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        this.rafCallbacks.delete(id);
      },
      addEventListener: (t: string, fn: (ev: Event) => void) => addTo(this.winListeners, t, fn),
      removeEventListener: (t: string, fn: (ev: Event) => void) => removeFrom(this.winListeners, t, fn),
      dispatchEvent: (ev: { type: string; detail?: unknown }) => {
        this.dispatchedEvents.push({ type: ev.type, detail: ev.detail });
        for (const fn of [...(this.winListeners.get(ev.type) ?? [])]) {
          fn(ev as Event);
        }
        return true;
      },
    };
  }

  flushTimers(maxDelay = 10_000) {
    for (const [id, rec] of [...this.timers.entries()]) {
      if (!rec.interval && rec.delay <= maxDelay) {
        this.timers.delete(id);
        rec.fn();
      }
    }
  }

  flushRaf() {
    for (const [id, fn] of [...this.rafCallbacks.entries()]) {
      this.rafCallbacks.delete(id);
      fn();
    }
  }

  restore() {
    this.timers.clear();
    this.rafCallbacks.clear();
    (globalThis as { window?: unknown }).window = this.origWindow;
    (globalThis as { document?: unknown }).document = this.origDocument;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = this.origResizeObserver;
    (globalThis as { CustomEvent?: unknown }).CustomEvent = this.origCustomEvent;
    (globalThis as { atob?: unknown }).atob = this.origAtob;
    (globalThis as { FileReader?: unknown }).FileReader = this.origFileReader;
  }
}

export function mountReactTree(initialElement: React.ReactElement) {
  const instances = new Map<string, ComponentRecord>();
  const hostRefs = new Map<string, FakeHostEl>();
  const contextValues = new Map<unknown, unknown>();
  let currentElement = initialElement;
  let renderedTree: React.ReactNode = null;
  let dirty = false;
  let flushing = false;
  let nextId = 1;

  const scheduleFlush = () => {
    dirty = true;
    if (!flushing) flush();
  };

  const renderNode = (
    node: React.ReactNode,
    path: string,
    pendingLayout: Array<{ rec: ComponentRecord; idx: number; deps?: unknown[]; run: () => (() => void) | undefined }>,
    pendingEffects: Array<{ rec: ComponentRecord; idx: number; deps?: unknown[]; run: () => (() => void) | undefined }>,
  ): React.ReactNode => {
    if (node === null || node === undefined || typeof node === 'boolean') return node;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const keyPart = React.isValidElement(child) && child.key !== null ? `k:${String(child.key)}` : `i:${idx}`;
        return renderNode(child, `${path}/${keyPart}`, pendingLayout, pendingEffects);
      });
    }
    if (!React.isValidElement(node)) return node;

    const type = node.type as unknown;
    const props = (node.props ?? {}) as Record<string, unknown>;
    const elRef = props.ref;

    if (type === React.Fragment || type === Symbol.for('react.fragment')) {
      return renderNode(props.children as React.ReactNode, `${path}/frag`, pendingLayout, pendingEffects);
    }

    const typeObj = type as {
      $$typeof?: symbol;
      _context?: unknown;
      render?: (p: unknown, r: unknown) => React.ReactNode;
      type?: unknown;
      name?: string;
      prototype?: { isReactComponent?: unknown };
      getDerivedStateFromError?: (err: Error) => Record<string, unknown>;
    } | null;
    if (
      typeObj &&
      typeof typeObj === 'object' &&
      (typeObj.$$typeof === Symbol.for('react.context') || typeObj.$$typeof === Symbol.for('react.provider'))
    ) {
      const ctx = typeObj.$$typeof === Symbol.for('react.provider') ? typeObj._context : typeObj;
      const had = contextValues.has(ctx);
      const prev = contextValues.get(ctx);
      contextValues.set(ctx, props.value);
      try {
        return renderNode(props.children as React.ReactNode, `${path}/ctx`, pendingLayout, pendingEffects);
      } finally {
        if (had) contextValues.set(ctx, prev);
        else contextValues.delete(ctx);
      }
    }

    if (typeof type === 'string') {
      if (elRef) {
        let hostEl = hostRefs.get(path);
        if (!hostEl) {
          hostEl = makeFakeHostEl(type);
          hostRefs.set(path, hostEl);
        }
        if (typeof elRef === 'function') {
          (elRef as (el: FakeHostEl | null) => void)(hostEl);
        } else if (typeof elRef === 'object' && elRef !== null && 'current' in elRef) {
          (elRef as { current: FakeHostEl | null }).current = hostEl;
        }
      }
      const nextChildren =
        props.children !== undefined
          ? renderNode(props.children as React.ReactNode, `${path}/${type}`, pendingLayout, pendingEffects)
          : props.children;
      return React.cloneElement(node, undefined, nextChildren);
    }

    if (typeof type === 'function' && typeObj?.prototype?.isReactComponent) {
      const compKey = `${path}:${typeObj.name || 'Class'}`;
      let rec = instances.get(compKey);
      if (!rec) {
        rec = {
          states: [],
          refs: [],
          callbacks: [],
          memos: [],
          effects: [],
          layoutEffects: [],
          id: `:r${nextId++}:`,
        };
        const ClassCtor = type as new (p: Record<string, unknown>) => React.Component<
          Record<string, unknown>,
          Record<string, unknown>
        >;
        const inst = new ClassCtor(props);
        inst.setState = (updater) => {
          const patch =
            typeof updater === 'function'
              ? (updater as (prev: Record<string, unknown>) => Record<string, unknown> | null)(inst.state)
              : updater;
          if (patch && typeof patch === 'object') {
            inst.state = { ...inst.state, ...patch };
            scheduleFlush();
          }
        };
        rec.classInst = inst;
        instances.set(compKey, rec);
      }
      const inst = rec.classInst!;
      (inst as { props: Record<string, unknown> }).props = props;
      try {
        const rendered = inst.render();
        return renderNode(rendered, compKey, pendingLayout, pendingEffects);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (typeof typeObj.getDerivedStateFromError === 'function') {
          inst.state = { ...inst.state, ...typeObj.getDerivedStateFromError(error) };
          inst.componentDidCatch?.(error, { componentStack: `    at ${compKey}` });
          return renderNode(inst.render(), compKey, pendingLayout, pendingEffects);
        }
        throw error;
      }
    }

    let renderFn: ((p: Record<string, unknown>) => React.ReactNode) | null = null;
    let compName = 'Component';

    if (typeObj && typeof typeObj === 'object' && typeObj.$$typeof === Symbol.for('react.memo')) {
      const inner = typeObj.type as ((p: Record<string, unknown>) => React.ReactNode) | { render: (p: unknown, r: unknown) => React.ReactNode; $$typeof?: symbol };
      if (typeof inner === 'function') {
        renderFn = inner;
        compName = inner.name || 'Memo';
      } else if (inner && typeof inner === 'object' && inner.$$typeof === Symbol.for('react.forward_ref')) {
        renderFn = (p) => inner.render(p, elRef);
        compName = 'MemoForwardRef';
      }
    } else if (typeObj && typeof typeObj === 'object' && typeObj.$$typeof === Symbol.for('react.forward_ref') && typeObj.render) {
      renderFn = (p) => typeObj.render!(p, elRef);
      compName = (typeObj.render as { name?: string }).name || 'ForwardRef';
    } else if (typeof type === 'function') {
      renderFn = type as (p: Record<string, unknown>) => React.ReactNode;
      compName = (type as { name?: string }).name || 'Fn';
    }

    if (!renderFn) return node;

    const compKey = `${path}:${compName}`;
    let rec = instances.get(compKey);
    if (!rec) {
      rec = {
        states: [],
        refs: [],
        callbacks: [],
        memos: [],
        effects: [],
        layoutEffects: [],
        id: `:r${nextId++}:`,
      };
      instances.set(compKey, rec);
    }

    let stateCursor = 0;
    let refCursor = 0;
    let cbCursor = 0;
    let memoCursor = 0;
    let effCursor = 0;
    let layoutCursor = 0;

    const runtime: HookRuntime = {
      useReducer: <S, A>(reducer: (prev: S, action: A) => S, initialArg: S, init?: (arg: S) => S) => {
        const idx = stateCursor++;
        if (!(idx in rec!.states)) {
          rec!.states[idx] = init ? init(initialArg) : initialArg;
        }
        const setter = (action: A) => {
          const resolved = reducer(rec!.states[idx] as S, action);
          if (!Object.is(resolved, rec!.states[idx])) {
            rec!.states[idx] = resolved;
            scheduleFlush();
          }
        };
        return [rec!.states[idx] as S, setter];
      },
      useState: <T,>(initial: T | (() => T)) => {
        const idx = stateCursor++;
        if (!(idx in rec!.states)) {
          rec!.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          const resolved =
            typeof next === 'function' ? (next as (prev: T) => T)(rec!.states[idx] as T) : next;
          if (!Object.is(resolved, rec!.states[idx])) {
            rec!.states[idx] = resolved;
            scheduleFlush();
          }
        };
        return [rec!.states[idx] as T, setter];
      },
      useRef: <T,>(initial: T) => {
        const idx = refCursor++;
        if (!(idx in rec!.refs)) rec!.refs[idx] = { current: initial };
        return rec!.refs[idx] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => {
        const idx = cbCursor++;
        const prev = rec!.callbacks[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          rec!.callbacks[idx] = { fn, deps };
        }
        return rec!.callbacks[idx]!.fn as T;
      },
      useMemo: <T,>(fn: () => T, deps: unknown[]) => {
        const idx = memoCursor++;
        const prev = rec!.memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          rec!.memos[idx] = { value: fn(), deps };
        }
        return rec!.memos[idx]!.value as T;
      },
      useEffect: (run, deps) => {
        const idx = effCursor++;
        const prev = rec!.effects[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          pendingEffects.push({ rec: rec!, idx, deps, run });
        }
      },
      useLayoutEffect: (run, deps) => {
        const idx = layoutCursor++;
        const prev = rec!.layoutEffects[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          pendingLayout.push({ rec: rec!, idx, deps, run });
        }
      },
      useId: () => rec!.id,
      useSyncExternalStore: <T,>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T, _getServerSnapshot: () => T) => {
        const [snapshot, setSnapshot] = runtime.useState(getSnapshot);
        runtime.useEffect(() => {
          const refresh = () => setSnapshot(() => getSnapshot());
          const unsubscribe = subscribe(refresh);
          refresh();
          return unsubscribe;
        }, [subscribe, getSnapshot]);
        return snapshot;
      },
      useInsertionEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => {
        const idx = effCursor++;
        if (!(idx in rec!.effects)) rec!.effects[idx] = { deps, cleanup: undefined };
        const record = rec!.effects[idx]!;
        if (!depsEqual(record.deps, deps)) {
          record.cleanup?.();
          record.deps = deps;
          const cleanup = run();
          record.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        }
      },
      useContext: <T,>(ctx: ReactModule.Context<T>) => {
        if (contextValues.has(ctx)) return contextValues.get(ctx) as T;
        return (ctx as unknown as { _currentValue: T })._currentValue;
      },
      useImperativeHandle: (ref, init, deps) => {
        const idx = memoCursor++;
        const prev = rec!.memos[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          const val = init();
          rec!.memos[idx] = { value: val, deps: deps ?? [] };
          if (typeof ref === 'function') (ref as (v: unknown) => void)(val);
          else if (ref && typeof ref === 'object' && 'current' in ref) {
            (ref as { current: unknown }).current = val;
          }
        }
      },
    };

    activeRuntime = runtime;
    const reactSharedInternals =
      (
        React as unknown as {
          __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
        }
      ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE ?? null;
    const prevDispatcher = reactSharedInternals ? reactSharedInternals.H : null;
    if (reactSharedInternals) {
      reactSharedInternals.H = runtime;
    }
    let output: React.ReactNode;
    try {
      output = renderFn(props);
    } finally {
      if (reactSharedInternals) {
        reactSharedInternals.H = prevDispatcher;
      }
    }
    return renderNode(output, compKey, pendingLayout, pendingEffects);
  };

  const flush = () => {
    flushing = true;
    let guard = 0;
    try {
      do {
        dirty = false;
        const pendingLayout: Array<{ rec: ComponentRecord; idx: number; deps?: unknown[]; run: () => (() => void) | undefined }> = [];
        const pendingEffects: Array<{ rec: ComponentRecord; idx: number; deps?: unknown[]; run: () => (() => void) | undefined }> = [];
        renderedTree = renderNode(currentElement, 'root', pendingLayout, pendingEffects);
        for (const item of pendingLayout) {
          item.rec.layoutEffects[item.idx]?.cleanup?.();
          const record: { deps?: unknown[]; cleanup?: () => void } = { deps: item.deps };
          item.rec.layoutEffects[item.idx] = record;
          const cleanup = item.run();
          record.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        }
        for (const item of pendingEffects) {
          item.rec.effects[item.idx]?.cleanup?.();
          const record: { deps?: unknown[]; cleanup?: () => void } = { deps: item.deps };
          item.rec.effects[item.idx] = record;
          const cleanup = item.run();
          record.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        }
        if (++guard > 40) {
          throw new Error('React mount loop did not converge (possible self-echo loop)');
        }
      } while (dirty);
    } finally {
      flushing = false;
    }
  };

  flush();

  return {
    get tree() {
      return renderedTree;
    },
    update(nextEl: React.ReactElement) {
      currentElement = nextEl;
      dirty = true;
      flush();
    },
    flush() {
      flush();
    },
    async settle(env?: FakeBrowserEnv) {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
        await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
        env?.flushTimers(500);
        env?.flushRaf();
        if (dirty) flush();
      }
    },
    unmount() {
      for (const rec of instances.values()) {
        for (const eff of rec.layoutEffects) eff?.cleanup?.();
        for (const eff of rec.effects) eff?.cleanup?.();
      }
      instances.clear();
      activeRuntime = null;
    },
  };
}

export function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = [],
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (!React.isValidElement(node)) return out;
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props?.children !== undefined) {
    findElements(el.props.children as React.ReactNode, predicate, out);
  }
  return out;
}

export function extractNodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

export function makeTurn(id: string, sessionId: string, status: Turn['status'] = 'completed'): Turn {
  return {
    id,
    sessionId,
    seq: 1,
    status,
    providerId: 'openai',
    modelId: 'gpt-4o',
    startedAt: '2026-11-26T00:00:00.000Z',
    endedAt: '2026-11-26T00:00:01.000Z',
    error: null,
  };
}

export function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'sessionId' | 'turnId' | 'role'>): Message {
  return {
    seq: 1,
    content: '',
    reasoning: null,
    reasoningVisible: false,
    toolCallId: null,
    toolName: null,
    status: 'completed',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:01.000Z',
    ...overrides,
  };
}

export const browserFixture: { activeEnv: FakeBrowserEnv | null } = { activeEnv: null };

export const activeUnmounts: Array<() => void> = [];

afterEach(() => {
  for (const fn of activeUnmounts.splice(0)) fn();
  browserFixture.activeEnv?.restore();
  browserFixture.activeEnv = null;
  activeRuntime = null;
  inlineEditorRecords.length = 0;
  monacoTracker.reset();
  clearPendingEditorReveal();
});
