import type * as ReactModule from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RendererBridge } from '../../src/shared/contracts/bridge';
import { MAX_PTY_WRITE_BYTES } from '../../src/shared/contracts/workbench';
import { TerminalPane, resolveTerminalTheme } from '../../src/renderer/src/components/workbench/TerminalPane';
import { ModalDialog } from '../../src/renderer/src/components/ui/Dialog';
import {
  TERMINAL_PASTE_BRACKET_START as start, TERMINAL_PASTE_BRACKET_END as end,
  TERMINAL_PASTE_CHUNK_BYTES,
} from '../../src/renderer/src/components/workbench/terminal-input';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const api = vi.hoisted(() => ({
  input: (_data: string) => {},
  open: vi.fn(), dispose: vi.fn(), focus: vi.fn(),
  fit: vi.fn(),
  resizeTerm: vi.fn(),
  writeTerm: vi.fn(),
  ctorOptions: [] as Array<Record<string, unknown>>,
  deferWrites: false,
  writeCallbacks: [] as Array<() => void>,
  ptyListener: null as null | ((event: unknown) => void),
  workbenchPtySubscribe: vi.fn((ptyId: string, listener: (event: unknown) => void) => {
    api.ptyListener = listener;
    listener({ type: 'replay', phase: 'start', ptyId, cols: 80, rows: 24 });
    listener({ type: 'replay', phase: 'end', ptyId, cols: 80, rows: 24 });
    return vi.fn();
  }),
  workbenchPtyResize: vi.fn(async () => {}),
  workbenchPtyWrite: vi.fn(async (_id: string, _text: string) => {}),
}));
vi.mock('@renderer/services/host-bridge', () => ({
  requireBridge: () => api,
  detectAvailableShells: async () => ({ shells: ['powershell'] }),
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    open = api.open;
    focus = api.focus;
    dispose = api.dispose;
    constructor(options: Record<string, unknown>) {
      api.ctorOptions.push(options ?? {});
    }
    loadAddon() {}
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      api.resizeTerm(cols, rows);
    }
    write(data: string, cb?: () => void) {
      api.writeTerm(data);
      if (api.deferWrites) api.writeCallbacks.push(() => cb?.());
      else cb?.();
    }
    onData(listener: typeof api.input) {
      api.input = listener;
      return { dispose() {} };
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() { api.fit(); } } }));

let hooks: ReturnType<typeof createHookRuntime> | undefined;
afterEach(() => {
  api.deferWrites = false;
  api.writeCallbacks.length = 0;
  hooks?.cleanupEffects();
  hooks = undefined;
  setActiveHookRuntime(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.doUnmock('electron');
});

function mount() {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe() { this.callback(); }
    disconnect() {}
  });
  const runtime = createHookRuntime();
  hooks = runtime;
  setActiveHookRuntime(runtime.runtime);
  const render = () => {
    runtime.beginRender();
    const tree = TerminalPane({
      sessionId: 's', workspaceRoot: 'F:/workspace', tabId: 'tab',
      themeMode: 'light', ptyId: 'pty', onPtyChange: () => {},
    });
    const host = findElementNode(tree, (el) => el.type === 'div' && !!el.props.ref);
    (host!.props.ref as { current: unknown }).current = {};
    runtime.flushEffects();
    const dialog = findElementNode(tree, (el) => el.type === ModalDialog)!.props;
    const click = (node: unknown, variant: string) => {
      const button = findElementNode(node, (el) => el.props.variant === variant);
      (button!.props.onClick as () => void)();
    };
    return {
      tree, dialog,
      confirm: () => click(dialog.footer, 'primary'),
      cancel: () => click(dialog.footer, 'ghost'),
      stop: () => click(tree, 'ghost-danger'),
    };
  };
  render();
  return render;
}

it('回写回调变化不重建终端，相同尺寸只同步一次', () => {
  const render = mount();
  render();
  render();
  expect(api.open).toHaveBeenCalledTimes(1);
  expect(api.dispose).not.toHaveBeenCalled();
  expect(api.workbenchPtySubscribe).toHaveBeenCalledTimes(1);
  expect(api.workbenchPtyResize).toHaveBeenCalledTimes(1);
});

it('预加载真实订阅入口丢弃旧代回放，重复清理旧监听不影响新代', async () => {
  // 宿主和预加载由 Node 工程编译，渲染测试仅在运行时加载它们。
  const { IPC_CHANNELS } = await vi.importActual<{ IPC_CHANNELS: Record<string, string> }>('../../src/host/ipc-channels');
  let bridge!: RendererBridge;
  let receive!: (event: unknown, payload: unknown) => void;
  const ids: string[] = [];
  vi.doMock('electron', () => ({
    contextBridge: { exposeInMainWorld(key: string, value: RendererBridge) {
      if (key === 'jiushililu') bridge = value;
    } },
    ipcRenderer: {
      on(channel: string, handler: typeof receive) {
        if (channel === IPC_CHANNELS.PTY_EVENT) receive = handler;
      },
      removeListener() {},
      async invoke(channel: string, payload: { subscriptionId: string }) {
        if (channel === IPC_CHANNELS.PTY_SUBSCRIBE) ids.push(payload.subscriptionId);
        return { ok: true, data: null };
      },
    },
    webUtils: { getPathForFile: () => '' },
  }));
  await vi.importActual('../../src/preload/index');
  const listener = vi.fn();
  const off = bridge.workbenchPtySubscribe('pty', listener);
  off();
  const cleanup = bridge.workbenchPtySubscribe('pty', listener);
  off();
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
  const event = { type: 'data', ptyId: 'pty', data: 'history' };
  for (const subscriptionId of ids) receive(null, { ptyId: 'pty', subscriptionId, event });
  expect(listener.mock.calls).toEqual([[event]]);
  cleanup();
});

const raw = '一行🐉\r\n'.repeat(6000);
const writes = () => api.workbenchPtyWrite.mock.calls.map(([, text]) => text);

it('超限先预览，取消零写入，确认后逐段原样发送', async () => {
  vi.useFakeTimers();
  const render = mount();
  expect(new TextEncoder().encode(raw).length).toBeGreaterThan(MAX_PTY_WRITE_BYTES);
  api.input(raw);
  const preview = render();
  expect(preview.dialog.open).toBe(true);
  expect(findElementNode(preview.dialog.children, (el) => el.props.role === 'alert')).toBeTruthy();
  preview.cancel();
  expect(render().dialog.open).toBe(false);
  expect(api.focus).toHaveBeenCalled();
  expect(writes()).toEqual([]);
  api.input(raw);
  render().confirm();
  expect(writes()).toHaveLength(1);
  await vi.runAllTimersAsync();
  expect(writes().join('')).toBe(raw);
  expect(writes().every((part) => new TextEncoder().encode(part).length <= TERMINAL_PASTE_CHUNK_BYTES)).toBe(true);
});

it('发送期间拒绝大粘贴重入，取消时仅补发括号结束标记', async () => {
  vi.useFakeTimers();
  const render = mount();
  api.input(start + raw + end);
  render().confirm();
  await Promise.resolve();
  api.input(raw);
  const sending = render();
  expect(sending.dialog.open).toBe(false);
  expect(findElementNode(sending.tree, (el) => el.props['data-testid'] === 'terminal-paste-progress')).toBeTruthy();
  sending.stop();
  await vi.runAllTimersAsync();
  expect(writes()).toHaveLength(2);
  expect(writes()[0]?.startsWith(start)).toBe(true);
  expect(writes()[1]).toBe(end);
  expect(findElementNode(render().tree, (el) => el.props['data-testid'] === 'terminal-paste-notice')).toBeTruthy();
});

it('第二段写入失败后停止并向原终端补发结束标记', async () => {
  vi.useFakeTimers();
  const render = mount();
  api.workbenchPtyWrite.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('write failed'));
  api.input(start + raw + end);
  render().confirm();
  await vi.runAllTimersAsync();
  expect(writes()).toHaveLength(3);
  expect(api.workbenchPtyWrite.mock.calls[2]).toEqual(['pty', end]);
  expect(findElementNode(render().tree, (el) => el.props.error instanceof Error)).toBeTruthy();
});

it('读取两种青色的主题变量', () => {
  vi.stubGlobal('document', { querySelector: () => null, documentElement: {} });
  const colors = new Map([['--term-cyan', 'rgb(1, 2, 3)'], ['--term-bright-cyan', 'rgb(4, 5, 6)']]);
  vi.stubGlobal('window', { getComputedStyle: () => ({ getPropertyValue: (key: string) => colors.get(key) ?? '' }) });
  const theme = resolveTerminalTheme();
  expect(theme.cyan?.slice(1)).toBe('010203');
  expect(theme.brightCyan?.slice(1)).toBe('040506');
});

it('回放写队列未排空时即使收到回放结束标记也不 fit 或 resize PTY', async () => {
  vi.useFakeTimers();
  api.deferWrites = true;
  api.workbenchPtySubscribe.mockImplementationOnce((ptyId: string, listener: (event: unknown) => void) => {
    api.ptyListener = listener;
    listener({ type: 'replay', phase: 'start', ptyId, cols: 116, rows: 36 });
    listener({ type: 'data', ptyId, data: 'part1' });
    listener({ type: 'data', ptyId, data: 'part2' });
    listener({ type: 'replay', phase: 'end', ptyId, cols: 116, rows: 36 });
    return vi.fn();
  });
  mount();
  expect(api.ctorOptions[0]).toMatchObject({ reflowCursorLine: true });
  expect(api.resizeTerm).toHaveBeenCalledWith(116, 36);
  expect(api.writeTerm.mock.calls.map((call) => call[0])).toEqual(['part1', 'part2']);
  expect(api.fit).toHaveBeenCalledTimes(1);
  expect(api.workbenchPtyResize).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(100);
  expect(api.workbenchPtyResize).not.toHaveBeenCalled();
  api.writeCallbacks.shift()?.();
  expect(api.workbenchPtyResize).not.toHaveBeenCalled();
  expect(api.fit).toHaveBeenCalledTimes(1);

  api.writeCallbacks.shift()?.();
  expect(api.fit).toHaveBeenCalledTimes(2);
  expect(api.workbenchPtyResize).toHaveBeenCalledTimes(1);
  await vi.runAllTimersAsync();
  expect(api.workbenchPtyResize).toHaveBeenCalledTimes(1);
});

it('回放结束标记未到时即使写队列已排空也不 fit 或 resize PTY', async () => {
  vi.useFakeTimers();
  api.deferWrites = true;
  let deliverEnd: () => void = () => {};
  api.workbenchPtySubscribe.mockImplementationOnce((ptyId: string, listener: (event: unknown) => void) => {
    api.ptyListener = listener;
    listener({ type: 'replay', phase: 'start', ptyId, cols: 116, rows: 36 });
    listener({ type: 'data', ptyId, data: 'part1' });
    deliverEnd = () => listener({ type: 'replay', phase: 'end', ptyId, cols: 116, rows: 36 });
    return vi.fn();
  });
  mount();
  api.writeCallbacks.shift()?.();
  await vi.advanceTimersByTimeAsync(200);
  expect(api.fit).toHaveBeenCalledTimes(1);
  expect(api.workbenchPtyResize).not.toHaveBeenCalled();

  deliverEnd();
  expect(api.fit).toHaveBeenCalledTimes(2);
  expect(api.workbenchPtyResize).toHaveBeenCalledTimes(1);
});

it('恰好 64 KiB 直写放行，超 1 字节立即拦截并弹预览确认', () => {
  const exact = 'a'.repeat(MAX_PTY_WRITE_BYTES);
  const render = mount();
  api.input(exact);
  expect(writes()).toEqual([exact]);
  expect(render().dialog.open).toBe(false);

  api.workbenchPtyWrite.mockClear();
  api.input(exact + 'b');
  expect(writes()).toEqual([]);
  expect(render().dialog.open).toBe(true);
});

it('括号粘贴进行中收到 PTY exit 停止后续分片且不补发结束标记', async () => {
  vi.useFakeTimers();
  const render = mount();
  api.input(start + raw + end);
  render().confirm();
  expect(writes()).toHaveLength(1);

  api.ptyListener?.({ type: 'exit', ptyId: 'pty', exitCode: 1, signal: null });
  await vi.runAllTimersAsync();
  expect(writes()).toHaveLength(1);
  expect(findElementNode(render().tree, (el) => el.props.variant === 'secondary')).toBeTruthy();
});

it('进度条使用浅深语义色令牌而非默认原生配色', () => {
  vi.useFakeTimers();
  const render = mount();
  api.input(raw);
  render().confirm();
  const bar = findElementNode(render().tree, (el) => el.type === 'progress');
  expect(bar).toBeTruthy();
  const cls = String(bar?.props.className ?? '');
  expect(cls).toContain('[&::-webkit-progress-value]:bg-[var(--ink-pine)]');
  expect(cls).toContain('[&::-webkit-progress-bar]:bg-[var(--bg-active)]');
  expect(cls).not.toContain('dark:');
});
