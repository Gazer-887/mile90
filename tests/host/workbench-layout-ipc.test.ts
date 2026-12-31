import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers,
  type IpcMainLike,
  type IpcTargetWebContents,
  type WorkbenchLayoutActions,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import {
  MAIN_WINDOW_ID,
  WORKBENCH_TAB_KINDS,
  workbenchTabTitle,
  type WorkbenchLayoutCommand,
  type WorkbenchLayoutSnapshot,
  type WorkbenchWindowInfo,
} from '../../src/shared/workbench-window.js';
import { WorkbenchLayoutStore } from '../../src/main/workbench-layout-store.js';

interface Harness {
  cleanup(): void;
  invoke<T>(
    channel: string,
    arg?: unknown,
    senderId?: number,
    frame?: 'subframe',
  ): Promise<IpcEnvelope<T>>;
  store: WorkbenchLayoutStore;
  dispatched: Array<{ command: WorkbenchLayoutCommand; senderId: number }>;
  windowControls: Array<{
    action: string;
    webContentsId?: number;
    colors?: { color: string; symbolColor: string };
  }>;
}

function createHarness(options?: {
  tabIds?: string[];
  windowIds?: string[];
  withoutLayoutHost?: boolean;
  withoutWindowControls?: boolean;
}): Harness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-multiwindow-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');

  const rendererHtmlPath = path.join(tmp, 'renderer', 'index.html');
  const rendererFileUrl = pathToFileURL(rendererHtmlPath).href;

  const handlers = new Map<
    string,
    (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
  >();

  // 两个受控窗口：主窗（101）与拖出窗口（202）。
  const makeWc = (id: number): IpcTargetWebContents => {
    const mainFrame = { url: rendererFileUrl };
    return {
      id,
      mainFrame,
      getURL: () => rendererFileUrl,
      send: () => {},
      isDestroyed: () => false,
    };
  };
  const mainWc = makeWc(101);
  const detachedWc = makeWc(202);

  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };

  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(`enc:${t}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    },
  });

  const tabIds = [...(options?.tabIds ?? [])];
  const windowIds = [...(options?.windowIds ?? [])];
  let tabSeq = 0;
  let winSeq = 0;
  const store = new WorkbenchLayoutStore({
    filePath: null,
    newTabId: (kind) => tabIds.shift() ?? `tab_${kind}_gen${(tabSeq += 1)}`,
    newWindowId: () => windowIds.shift() ?? `win_gen${(winSeq += 1)}aaaa`,
  });
  store.load();

  const dispatched: Harness['dispatched'] = [];
  const windowControls: Harness['windowControls'] = [];
  const maximizedWindows = new Set<number>();
  let legacyMaximized = false;

  const windowInfoById = (webContentsId: number): WorkbenchWindowInfo | null => {
    if (webContentsId === 101) {
      return { windowId: MAIN_WINDOW_ID, role: 'main', tabId: null, sessionId: null };
    }
    if (webContentsId === 202) {
      const detached = store.getSnapshot().detached[0];
      if (!detached) return null;
      return {
        windowId: detached.windowId,
        role: 'detached',
        tabId: detached.tabId,
        sessionId: detached.sessionId,
      };
    }
    return null;
  };

  const layout: WorkbenchLayoutActions = {
    getSnapshot: () => store.getSnapshot(),
    dispatch: (command, senderWebContentsId) => {
      dispatched.push({ command, senderId: senderWebContentsId });
      const info = windowInfoById(senderWebContentsId);
      if (!info) {
        throw new Error('当前窗口未登记在工作台布局中');
      }
      // 与 WindowRegistry 同一套约束：拖出窗口只动自己的页签或回嵌自己。
      if (info.role === 'detached') {
        const tabScoped = command.type === 'set-tab-dirty' || command.type === 'set-tab-pty';
        const selfReattach =
          command.type === 'reattach' && command.windowId === info.windowId;
        if (tabScoped && command.tabId !== info.tabId) {
          throw new Error('拖出窗口只能更新自己承载的页签');
        }
        if (!tabScoped && !selfReattach && command.type !== 'focus-main') {
          throw new Error('该布局操作只能在主窗执行');
        }
      }
      const transition = store.apply(command);
      return transition.snapshot as WorkbenchLayoutSnapshot;
    },
    getWindowInfo: windowInfoById,
  };

  registerDesktopIpcHandlers({
    ipcMain,
    service: runtime.service,
    getWindowWebContents: () => [mainWc, detachedWc],
    allowedOriginConfig: { rendererHtmlPath },
    hostActions: {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
      listAvailableShells: () => runtime.listAvailableShells(),
      listModelMetadata: (providerId) => runtime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) => runtime.refreshProviderModels(providerId),
      testProviderConnection: (input) => runtime.testProviderConnection(input),
      probeProviderProtocols: (input) => runtime.probeProviderProtocols(input),
      getPendingApprovals: (sessionId) => runtime.getPendingApprovals(sessionId),
      copyText: (text) => runtime.copyText(text),
      copyImage: async () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: '测试环境不落盘' }),
      minimizeWindow: () => { windowControls.push({ action: 'minimize' }); },
      toggleMaximizeWindow: async () => {
        windowControls.push({ action: 'toggleMaximize' });
        legacyMaximized = !legacyMaximized;
        return legacyMaximized;
      },
      closeWindow: () => { windowControls.push({ action: 'close' }); },
      isWindowMaximized: () => {
        windowControls.push({ action: 'isMaximized' });
        return legacyMaximized;
      },
      setTitleBarOverlayColors: async (colors) => {
        windowControls.push({ action: 'setTitleBarOverlayColors', colors });
      },
      windowControls: options?.withoutWindowControls ? undefined : {
        minimize: (webContentsId) => {
          windowControls.push({ action: 'minimize', webContentsId });
        },
        toggleMaximize: (webContentsId) => {
          windowControls.push({ action: 'toggleMaximize', webContentsId });
          if (maximizedWindows.delete(webContentsId)) return false;
          maximizedWindows.add(webContentsId);
          return true;
        },
        close: (webContentsId) => {
          windowControls.push({ action: 'close', webContentsId });
        },
        isMaximized: (webContentsId) => {
          windowControls.push({ action: 'isMaximized', webContentsId });
          return maximizedWindows.has(webContentsId);
        },
        setTitleBarOverlayColors: (webContentsId, colors) => {
          windowControls.push({ action: 'setTitleBarOverlayColors', webContentsId, colors });
        },
      },
      workbenchLayout: options?.withoutLayoutHost ? undefined : layout,
    },
  });

  return {
    store,
    dispatched,
    windowControls,
    async invoke<T>(channel: string, arg?: unknown, senderId = 101, frame?: 'subframe'): Promise<IpcEnvelope<T>> {
      const fn = handlers.get(channel);
      assert.ok(fn, `未注册 IPC 通道：${channel}`);
      // 非受控 id 也造一个结构相同的 sender，用来验证鉴权拒绝而不是抛异常。
      const sender =
        senderId === 202 ? detachedWc : senderId === 101 ? mainWc : makeWc(senderId);
      return (await fn(
        { sender, senderFrame: frame === 'subframe' ? { url: sender.getURL() } : sender.mainFrame },
        arg,
      )) as IpcEnvelope<T>;
    },
    cleanup() {
      runtime.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('多窗布局 IPC：主窗建页签并拿到快照', async () => {
  const h = createHarness({ tabIds: ['tab_term_1'] });
  try {
    const res = await h.invoke<WorkbenchLayoutSnapshot>(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, {
      kind: 'terminal',
      pane: 'primary',
      title: '终端',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.main.open, true);
    assert.equal(res.data.main.tabs.length, 1);
    assert.equal(res.data.main.tabs[0]?.id, 'tab_term_1');
    assert.deepEqual(
      await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_GET),
      { ok: true, data: res.data },
      '布局查询须返回宿主最新的共享快照',
    );

    const info = await h.invoke<WorkbenchWindowInfo>(
      IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO,
    );
    assert.equal(info.ok, true);
    if (info.ok) {
      assert.equal(info.data.windowId, MAIN_WINDOW_ID);
      assert.equal(info.data.role, 'main');
    }
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：四个布局操作严格校验并按调用窗口分派', async () => {
  const h = createHarness({ tabIds: ['tab_term_1', 'tab_files_1'] });
  try {
    const patch = { open: true, sessionId: 'session_1' };
    const terminal = { kind: 'terminal', pane: 'primary', title: '终端' } as const;
    const explorer = { kind: 'explorer', pane: 'primary', title: '资源管理器' } as const;
    const select = { tabId: 'tab_term_1', pane: 'primary' } as const;
    const close = { tabId: 'tab_term_1' };
    const operations = [
      { channel: IPC_CHANNELS.WORKBENCH_LAYOUT_PATCH_MAIN, input: patch, command: { type: 'main-patch', patch }, active: null },
      { channel: IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, input: terminal, command: { type: 'add-tab', input: terminal }, active: 'tab_term_1' },
      { channel: IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, input: explorer, command: { type: 'add-tab', input: explorer }, active: 'tab_files_1' },
      { channel: IPC_CHANNELS.WORKBENCH_LAYOUT_SELECT_TAB, input: select, command: { type: 'select-tab', ...select }, active: 'tab_term_1' },
      { channel: IPC_CHANNELS.WORKBENCH_LAYOUT_CLOSE_TAB, input: close, command: { type: 'close-tab', ...close }, active: 'tab_files_1' },
    ] satisfies Array<{ channel: string; input: object; command: WorkbenchLayoutCommand; active: string | null }>;

    for (const { channel, input, command, active } of operations) {
      const before = h.dispatched.length;
      const snapshot = h.store.getSnapshot();
      const unknownField = await h.invoke(channel, { ...input, unexpected: true });
      assert.ok(!unknownField.ok, `${channel} 须拒绝未知字段`);
      assert.equal(unknownField.error.code, 'VALIDATION_ERROR');
      assert.match(unknownField.error.message, /参数校验失败.*unexpected/, '布局参数错误须保留严格校验回执');

      const unregistered = await h.invoke(channel, input, 202);
      assert.ok(!unregistered.ok, `${channel} 须拒绝尚未登记布局的窗口`);
      assert.equal(unregistered.error.code, 'VALIDATION_ERROR');
      assert.equal(unregistered.error.message, '当前窗口未登记在工作台布局中，拒绝布局操作', '布局操作须保留未登记窗口的拒绝回执');

      const unauthorized = await h.invoke(channel, input, 999);
      assert.ok(!unauthorized.ok, `${channel} 须拒绝未授权窗口`);
      assert.equal(unauthorized.error.code, 'APPROVAL_DENIED');
      assert.equal(h.dispatched.length, before, '被拒请求不得执行宿主分派');
      assert.deepEqual(h.store.getSnapshot(), snapshot);

      const receipt = await h.invoke<WorkbenchLayoutSnapshot>(channel, input);
      assert.deepEqual(receipt, { ok: true, data: h.store.getSnapshot() }, '布局操作须返回宿主分派后的快照');
      assert.deepEqual(h.dispatched.slice(before), [{ command, senderId: 101 }], '布局操作须按当前窗口分派原命令');
      assert.equal(h.store.getSnapshot().main.activePrimaryTabId, active);
    }
    const main = h.store.getSnapshot().main;
    assert.equal(main.sessionId, patch.sessionId);
    assert.equal(main.open, true);
    assert.deepEqual(main.tabs.map(tab => tab.id), ['tab_files_1']);
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：页签状态分派保留可空绑定和可选标题', async () => {
  const terminalId = 'tab_term_1';
  const editorId = 'tab_editor_1';
  const h = createHarness({ tabIds: [terminalId, editorId], windowIds: ['win_detach01'] });
  try {
    for (const [kind, title] of [['terminal', '终端'], ['editor', '草稿编辑器']]) {
      const receipt = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, { kind, pane: 'primary', title });
      assert.ok(receipt.ok, JSON.stringify(receipt));
    }
    type TabStateCommand = Extract<WorkbenchLayoutCommand, { type: 'set-tab-dirty' | 'set-tab-pty' | 'set-tab-file' }>;
    const channels = {
      'set-tab-dirty': IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_DIRTY,
      'set-tab-pty': IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_PTY,
      'set-tab-file': IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_FILE,
    };
    const dirty = { type: 'set-tab-dirty', tabId: terminalId, dirty: true } as const;
    const terminal = { type: 'set-tab-pty', tabId: terminalId, ptyId: 'pty_fixture' } as const;
    const editor = {
      type: 'set-tab-file', tabId: editorId, filePath: path.join(os.tmpdir(), '样本.md'), title: '预览标题',
    } as const;
    const before = h.store.getSnapshot();
    const dispatchesBefore = h.dispatched.length;
    for (const { type, ...input } of [dirty, terminal, editor]) {
      const channel = channels[type];
      const invalid = await h.invoke(channel, { ...input, unexpected: true });
      assert.ok(!invalid.ok);
      assert.equal(invalid.error.code, 'VALIDATION_ERROR');
      assert.match(invalid.error.message, /参数校验失败.*unexpected/);
      const unregistered = await h.invoke(channel, input, 202);
      assert.ok(!unregistered.ok);
      assert.equal(unregistered.error.code, 'VALIDATION_ERROR');
      assert.equal(unregistered.error.message, '当前窗口未登记在工作台布局中，拒绝布局操作', '页签状态须保留未登记窗口的拒绝回执');
      const unauthorized = await h.invoke(channel, input, 999);
      assert.ok(!unauthorized.ok);
      assert.equal(unauthorized.error.code, 'APPROVAL_DENIED');
    }
    assert.equal(h.dispatched.length, dispatchesBefore, '拒绝的页签状态请求不得分派');
    assert.deepEqual(h.store.getSnapshot(), before);

    const detached = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, {
      tabId: terminalId, sessionId: 'session_1', bounds: null,
    });
    assert.ok(detached.ok, JSON.stringify(detached));
    const update = async (command: TabStateCommand, senderId = 101) => {
      const { type, ...input } = command;
      const previousCount = h.dispatched.length;
      const receipt = await h.invoke(channels[type], input, senderId);
      const snapshot = h.store.getSnapshot();
      assert.deepEqual(receipt, { ok: true, data: snapshot }, '页签状态须返回宿主分派后的快照');
      assert.deepEqual(h.dispatched.slice(previousCount), [{ command, senderId }], '页签状态须按调用窗口分派完整原命令');
      const tab = snapshot.main.tabs.find(item => item.id === command.tabId);
      assert.ok(tab);
      return tab;
    };

    assert.equal((await update(dirty, 202)).dirty, true);
    assert.equal((await update({ ...dirty, dirty: false }, 202)).dirty, false);
    assert.equal((await update(terminal, 202)).ptyId, terminal.ptyId);
    assert.equal((await update({ ...terminal, ptyId: null }, 202)).ptyId, null);

    const selected = await update(editor);
    assert.equal(selected.selectedFilePath, editor.filePath);
    assert.equal(selected.title, editor.title);
    const cleared = await update({ type: editor.type, tabId: editorId, filePath: null });
    assert.equal(cleared.selectedFilePath, null);
    assert.equal(cleared.title, editor.title, '省略标题须保留现有标题');
    const reset = await update({ type: editor.type, tabId: editorId, filePath: null, title: null });
    assert.equal(reset.title, workbenchTabTitle('editor'), '显式 null 须恢复默认标题');
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：集合外窗口被鉴权拒绝', async () => {
  const h = createHarness();
  try {
    for (const channel of [IPC_CHANNELS.WORKBENCH_LAYOUT_GET, IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO]) {
      const res = await h.invoke(channel, undefined, 999);
      assert.ok(!res.ok);
      assert.equal(res.error.code, 'APPROVAL_DENIED');
    }
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：两类查询保留宿主能力缺失回执', async () => {
  const h = createHarness({ withoutLayoutHost: true });
  try {
    for (const channel of [IPC_CHANNELS.WORKBENCH_LAYOUT_GET, IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO]) {
      const receipt = await h.invoke(channel);
      assert.ok(!receipt.ok);
      assert.equal(receipt.error.code, 'UNSUPPORTED', '布局宿主缺失时查询须返回不支持');
      assert.equal(receipt.error.message, '当前版本或运行时不支持：工作台多窗布局（当前桌面应用未提供该能力）');
    }
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：已授权窗口查询自身身份时须已登记布局', async () => {
  const h = createHarness();
  try {
    assert.deepEqual(
      await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_GET, undefined, 202),
      { ok: true, data: h.store.getSnapshot() },
      '授权窗口可读取共享快照',
    );
    const receipt = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO, { windowId: MAIN_WINDOW_ID }, 202);
    assert.ok(!receipt.ok, '身份查询须按实际调用窗口核对登记');
    assert.equal(receipt.error.code, 'VALIDATION_ERROR');
    assert.equal(receipt.error.message, '当前窗口未登记在工作台布局中', '须保留布局未登记回执');
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：拖出后拖出窗口只能改自己的页签，不能替主窗改布局', async () => {
  const h = createHarness({ tabIds: ['tab_term_1'], windowIds: ['win_detach01'] });
  try {
    await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, {
      kind: 'terminal',
      pane: 'primary',
      title: '终端',
    });
    const detach = await h.invoke<WorkbenchLayoutSnapshot>(
      IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB,
      { tabId: 'tab_term_1', sessionId: 'session_1', bounds: null },
    );
    assert.equal(detach.ok, true);
    if (detach.ok) assert.equal(detach.data.detached.length, 1);

    const info = await h.invoke<WorkbenchWindowInfo>(
      IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO,
      undefined,
      202,
    );
    assert.equal(info.ok, true);
    if (info.ok) {
      assert.equal(info.data.role, 'detached');
      assert.equal(info.data.tabId, 'tab_term_1');
    }

    // 拖出窗口改自己的脏标记：放行。
    const dirty = await h.invoke(
      IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_DIRTY,
      { tabId: 'tab_term_1', dirty: true },
      202,
    );
    assert.equal(dirty.ok, true);

    // 拖出窗口替主窗加页签：拒绝。
    const foreign = await h.invoke(
      IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB,
      { kind: 'explorer', pane: 'primary', title: '资源管理器' },
      202,
    );
    assert.equal(foreign.ok, false);

    // 拖出窗口回嵌自己：放行。
    const reattach = await h.invoke<WorkbenchLayoutSnapshot>(
      IPC_CHANNELS.WORKBENCH_LAYOUT_REATTACH,
      { windowId: 'win_detach01' },
      202,
    );
    assert.equal(reattach.ok, true);
    if (reattach.ok) assert.equal(reattach.data.detached.length, 0);
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：窗口操作透传尺寸、会话和调用窗口', async () => {
  const tabId = 'tab_term_1';
  const windowId = 'win_detach01';
  const nextWindowId = 'win_detach02';
  const sessionId = 'session_1';
  const h = createHarness({ tabIds: [tabId], windowIds: [windowId, nextWindowId] });
  try {
    const added = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, {
      kind: 'terminal', pane: 'primary', title: '终端',
    });
    assert.ok(added.ok, JSON.stringify(added));
    const bounds = { x: 40, y: 56, width: 800, height: 560 };
    const input = { tabId, sessionId, bounds };
    const initial = h.store.getSnapshot();
    const dispatchesBefore = h.dispatched.length;
    const badBounds = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, {
      ...input, bounds: { ...bounds, width: 319 },
    });
    assert.ok(!badBounds.ok);
    assert.equal(badBounds.error.code, 'VALIDATION_ERROR');
    assert.match(badBounds.error.message, /参数校验失败.*bounds\.width/, '拖出须保留尺寸校验回执');
    const deniedFocus = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_WINDOW, { windowId }, 999);
    assert.ok(!deniedFocus.ok);
    assert.equal(deniedFocus.error.code, 'APPROVAL_DENIED');
    assert.equal(h.dispatched.length, dispatchesBefore, '未通过参数和鉴权的请求不得进入宿主');
    assert.deepEqual(h.store.getSnapshot(), initial);

    const apply = async (channel: string, payload: unknown, command: WorkbenchLayoutCommand, senderId = 101) => {
      const count = h.dispatched.length;
      const receipt = await h.invoke<WorkbenchLayoutSnapshot>(channel, payload, senderId);
      const snapshot = h.store.getSnapshot();
      assert.deepEqual(receipt, { ok: true, data: snapshot }, '窗口操作须返回宿主分派后的快照');
      assert.deepEqual(h.dispatched.slice(count), [{ command, senderId }], '窗口操作须按调用窗口分派完整原命令');
      return snapshot;
    };
    const conversationPayload = { sessionId, bounds };
    const invalidConversation = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_CONVERSATION, {
      ...conversationPayload, tabId,
    });
    assert.ok(!invalidConversation.ok, '独立会话入口不得接受工作台页签标识');
    assert.equal(invalidConversation.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(await apply(
      IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_CONVERSATION,
      conversationPayload,
      { type: 'detach-conversation', ...conversationPayload },
    ), initial, '会话窗口由注册表承载，不改工作台页签');
    const detached = await apply(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, input, { type: 'detach', ...input });
    assert.deepEqual(detached.detached.map(entry => [entry.windowId, entry.tabId, entry.sessionId, entry.bounds]), [
      [windowId, tabId, sessionId, bounds],
    ]);
    await apply(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_WINDOW, { windowId }, { type: 'focus-window', windowId });
    await apply(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_MAIN, undefined, { type: 'focus-main' }, 202);

    const foreign = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_REATTACH, { windowId: nextWindowId }, 202);
    assert.ok(!foreign.ok);
    assert.equal(foreign.error.code, 'INTERNAL_ERROR');
    assert.match(foreign.error.message, /该布局操作只能在主窗执行/);
    assert.deepEqual(h.store.getSnapshot(), detached);

    const docked = await apply(IPC_CHANNELS.WORKBENCH_LAYOUT_REATTACH, { windowId }, { type: 'reattach', windowId }, 202);
    assert.deepEqual(docked.detached, []);
    assert.equal(docked.main.activePrimaryTabId, tabId);
    const count = h.dispatched.length;
    const closed = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_MAIN, undefined, 202);
    assert.ok(!closed.ok);
    assert.equal(closed.error.code, 'VALIDATION_ERROR');
    assert.equal(closed.error.message, '当前窗口未登记在工作台布局中，拒绝布局操作', '回嵌后须保留原窗口的拒绝回执');
    assert.equal(h.dispatched.length, count);
    assert.deepEqual(h.store.getSnapshot(), docked);

    await apply(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, { tabId, sessionId }, { type: 'detach', tabId, sessionId, bounds: null });
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：参数校验拦住非法页签 id 与越界窗口尺寸', async () => {
  const h = createHarness();
  try {
    const badTab = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_CLOSE_TAB, {
      tabId: '../../etc/passwd',
    });
    assert.equal(badTab.ok, false);
    if (!badTab.ok) assert.equal(badTab.error.code, 'VALIDATION_ERROR');

    const badBounds = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, {
      tabId: 'tab_x',
      sessionId: 'session_1',
      bounds: { x: 0, y: 0, width: 10, height: 10 },
    });
    assert.equal(badBounds.ok, false);
    if (!badBounds.ok) assert.equal(badBounds.error.code, 'VALIDATION_ERROR');

    const badPane = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_SELECT_TAB, {
      tabId: 'tab_x',
      pane: 'middle',
    });
    assert.equal(badPane.ok, false);
  } finally {
    h.cleanup();
  }
});

test('窗口控制 IPC：五个通道按调用窗口分派', async () => {
  const h = createHarness({ tabIds: ['tab_term_1'], windowIds: ['win_detach01'] });
  try {
    const added = await h.invoke(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, {
      kind: 'terminal', pane: 'primary', title: '终端',
    });
    assert.ok(added.ok, JSON.stringify(added));
    const detached = await h.invoke<WorkbenchLayoutSnapshot>(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, {
      tabId: 'tab_term_1', sessionId: 'session_1', bounds: null,
    });
    assert.ok(detached.ok, JSON.stringify(detached));
    assert.equal(detached.data.detached[0]?.windowId, 'win_detach01');

    const checks = [
      [IPC_CHANNELS.APP_WINDOW_MINIMIZE, 'minimize', 101, null],
      [IPC_CHANNELS.APP_WINDOW_MINIMIZE, 'minimize', 202, null],
      [IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE, 'toggleMaximize', 202, true],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, 'isMaximized', 101, false],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, 'isMaximized', 202, true],
      [IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE, 'toggleMaximize', 202, false],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, 'isMaximized', 202, false],
      [IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE, 'toggleMaximize', 101, true],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, 'isMaximized', 101, true],
    ] as const;
    for (const [channel, action, senderId, data] of checks) {
      const before = h.windowControls.length;
      assert.deepEqual(await h.invoke(channel, undefined, senderId), { ok: true, data }, '窗口控制须保留多窗宿主回执');
      assert.deepEqual(h.windowControls.slice(before), [{ action, webContentsId: senderId }], '窗口控制须按调用窗口分派');
    }

    const defaults = { color: '#f4f0ee', symbolColor: '#1f1c1e' };
    const custom = { color: '#16181d', symbolColor: '#f3f4f6' };
    for (const [senderId, input, colors] of [
      [202, custom, custom],
      [101, undefined, defaults],
      [202, {}, defaults],
      [202, { symbolColor: custom.symbolColor }, { ...defaults, symbolColor: custom.symbolColor }],
      [101, { color: custom.color }, { ...defaults, color: custom.color }],
    ] as const) {
      const before = h.windowControls.length;
      assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, input, senderId), { ok: true, data: null });
      assert.deepEqual(h.windowControls.slice(before), [{ action: 'setTitleBarOverlayColors', webContentsId: senderId, colors }], '顶框颜色须逐字段沿用显式值或默认值');
    }

    for (const bad of [
      null,
      { color: null, symbolColor: custom.symbolColor },
      { color: custom.color, symbolColor: 123 },
      { color: 'red' },
      { color: '#16181d', extra: true },
    ]) {
      const before = h.windowControls.length;
      const rejected = await h.invoke(IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, bad, 101);
      assert.equal(rejected.ok, false, `非法顶框颜色输入须被 Zod 拒绝：${JSON.stringify(bad)}`);
      if (!rejected.ok) {
        assert.equal(rejected.error.code, 'VALIDATION_ERROR');
      }
      assert.equal(h.windowControls.length, before, '被拒绝的顶框颜色调用不得分派宿主');
    }

    for (const senderId of [202, 101]) {
      const before = h.windowControls.length;
      assert.deepEqual(await h.invoke(IPC_CHANNELS.APP_WINDOW_CLOSE, undefined, senderId), { ok: true, data: null });
      assert.deepEqual(h.windowControls.slice(before), [{ action: 'close', webContentsId: senderId }], '关闭请求须交给实际调用窗口');
    }
  } finally {
    h.cleanup();
  }
});

test('窗口控制 IPC：缺少多窗能力时五路回退到兼容宿主', async () => {
  const h = createHarness({ withoutWindowControls: true });
  try {
    const defaults = { color: '#f4f0ee', symbolColor: '#1f1c1e' };
    const custom = { color: '#16181d', symbolColor: '#f3f4f6' };
    for (const [channel, input, data, call] of [
      [IPC_CHANNELS.APP_WINDOW_MINIMIZE, undefined, undefined, { action: 'minimize' }],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, undefined, false, { action: 'isMaximized' }],
      [IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE, undefined, true, { action: 'toggleMaximize' }],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, undefined, true, { action: 'isMaximized' }],
      [IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, undefined, undefined, { action: 'setTitleBarOverlayColors', colors: defaults }],
      [IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, custom, undefined, { action: 'setTitleBarOverlayColors', colors: custom }],
      [IPC_CHANNELS.APP_WINDOW_CLOSE, undefined, undefined, { action: 'close' }],
    ] as const) {
      const before = h.windowControls.length;
      assert.deepEqual(await h.invoke(channel, input), { ok: true, data }, '窗口控制须保留兼容宿主回执');
      assert.deepEqual(h.windowControls.slice(before), [call], '缺少多窗能力时须分派到兼容宿主');
    }
  } finally {
    h.cleanup();
  }
});

test('窗口控制 IPC：五路拒绝未授权窗口及同源子帧', async () => {
  const h = createHarness();
  try {
    for (const [channel, input] of [
      [IPC_CHANNELS.APP_WINDOW_MINIMIZE, undefined],
      [IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE, undefined],
      [IPC_CHANNELS.APP_WINDOW_CLOSE, undefined],
      [IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, undefined],
      [IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, { color: '#16181d', symbolColor: '#f3f4f6' }],
    ] as const) {
      const before = h.windowControls.length;
      const accepted = await h.invoke(channel, input, 101);
      assert.ok(accepted.ok, JSON.stringify(accepted));
      assert.equal(h.windowControls.length, before + 1, '须先确认授权调用能被同一个宿主记录');
      assert.equal(h.windowControls.at(-1)?.webContentsId, 101);

      const outsider = await h.invoke(channel, input, 999);
      assert.ok(!outsider.ok, channel);
      assert.equal(outsider.error.code, 'APPROVAL_DENIED', '窗口控制须保留未授权窗口的拒绝码');
      assert.match(outsider.error.message, /IPC sender 不属于受控窗口集合/);
      const subframe = await h.invoke(channel, input, 101, 'subframe');
      assert.ok(!subframe.ok, channel);
      assert.equal(subframe.error.code, 'APPROVAL_DENIED');
      assert.match(subframe.error.message, /禁止非主 frame/, '窗口控制须保留子帧拒绝回执');
      assert.equal(h.windowControls.length, before + 1, '拒绝后宿主调用次数须保持一致');
    }
  } finally {
    h.cleanup();
  }
});

test('多窗布局 IPC：共享真源里的每一种页签类型都能通过参数校验', async () => {
  const h = createHarness();
  try {
    // 回归 T-13：手写枚举漏掉 browser 时，界面能点、主进程 schema 直接拒。
    // 这里逐种 kind 走真实 IPC，确保「共享真源新增类型 → schema 自动接受」。
    for (const kind of WORKBENCH_TAB_KINDS) {
      const res = await h.invoke<WorkbenchLayoutSnapshot>(
        IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB,
        { kind, pane: 'primary', title: `页签-${kind}` },
      );
      assert.equal(res.ok, true, `页签类型 ${kind} 被 IPC 拒绝：${
        res.ok ? '' : res.error.message
      }`);
    }
  } finally {
    h.cleanup();
  }
});

test('preload ensureSessionEvents 首次订阅拒绝后清除失败缓存，重试可重新发起 IPC 并在成功后复用缓存', async () => {
  const captured: {
    bridge: { ensureSessionEvents?: (sessionId: string) => Promise<void> } | null;
  } = { bridge: null };
  let subscribeInvokeCount = 0;

  vi.doMock('electron', () => ({
    contextBridge: {
      exposeInMainWorld: (key: string, api: unknown) => {
        if (key === 'jiushililu') {
          captured.bridge = api as { ensureSessionEvents?: (sessionId: string) => Promise<void> };
        }
      },
    },
    ipcRenderer: {
      invoke: async (channel: string) => {
        if (channel === IPC_CHANNELS.SESSION_SUBSCRIBE) {
          subscribeInvokeCount += 1;
          if (subscribeInvokeCount === 1) {
            throw new Error('Simulated subscribe IPC rejection');
          }
          return { ok: true, data: { subscribed: true } };
        }
        return { ok: true, data: null };
      },
      on: () => undefined,
      removeListener: () => undefined,
    },
    webUtils: {
      getPathForFile: () => '',
    },
  }));

  try {
    vi.resetModules();
    await import('../../src/preload/index.js');
    assert.ok(captured.bridge?.ensureSessionEvents);
    const ensure = captured.bridge.ensureSessionEvents;

    await assert.rejects(
      () => ensure('sess-subscribe-retry'),
      /Simulated subscribe IPC rejection/,
    );
    assert.equal(subscribeInvokeCount, 1);

    await ensure('sess-subscribe-retry');
    assert.equal(subscribeInvokeCount, 2);

    await ensure('sess-subscribe-retry');
    assert.equal(subscribeInvokeCount, 2);
  } finally {
    vi.doUnmock('electron');
    vi.resetModules();
  }
});
