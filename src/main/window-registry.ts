import { BrowserWindow, dialog, screen, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import type { IpcTargetWebContents } from '../host/ipc-router.js';
import { getLocale, t, type Locale } from '../shared/i18n/index.js';
import { IPC_CHANNELS } from '../host/ipc-channels.js';
import {
  MAIN_WINDOW_ID,
  type WorkbenchFileRename,
  type WorkbenchLayoutCommand,
  type WorkbenchLayoutSnapshot,
  type WorkbenchWindowInfo,
  type WindowBounds,
} from '../shared/workbench-window.js';
import type { WorkbenchLayoutEffect, WorkbenchLayoutStore } from './workbench-layout-store.js';
import {
  captureWindowState,
  clampBoundsToWorkArea,
  resolveDefaultWindowSize,
} from './window-bounds.js';
import {
  getWindowChromeOptions, TITLE_BAR_OVERLAY_HEIGHT, withWindowQuery, type InitialThemeQuery,
} from './window-chrome.js';

/**
 * 多窗注册表：窗口 ↔ 页签的唯一落点。
 *
 * 分工：WorkbenchLayoutStore 只算状态（纯数据），这里把状态变成真实 BrowserWindow，
 * 并把「哪个 webContents 是哪个窗口」告诉 IPC 鉴权与窗口控制。
 * 任何渲染层都不缓存布局真源，只消费广播的快照。
 */

export interface WindowRegistryOptions {
  layoutStore: WorkbenchLayoutStore;
  rendererHtmlPath: string;
  devServerUrl?: string;
  preloadPath: string;
  iconPath?: string;
  /** 给每个新窗口套上导航/开窗限制（与主窗同一套硬约束）。 */
  hardenWindow?: (win: BrowserWindow) => void;
  /** 窗口关闭时清理该 webContents 的 IPC 订阅。 */
  cleanupSubscriptions?: (webContentsId: number) => void;
  /** 主窗被要求聚焦（从拖出窗口点「回到主窗」）。 */
  focusMainWindow?: () => void;
  /** 页签被关闭时真正终止其 PTY（PTY 归主进程，跨窗口共享）。 */
  closePty?: (ptyId: string) => void;
  isMainSession?: (sessionId: string) => boolean;
  reattachConversation?: (sessionId: string) => void;
  /** 为新建拖出窗口提供首帧主题查询参数，避免异步读设置前的空窗期。 */
  getInitialThemeQuery?: () => InitialThemeQuery | undefined;
  onError?: (err: unknown) => void;
}

interface DetachedWindowEntry {
  windowId: string;
  tabId: string;
  sessionId: string;
  win: BrowserWindow;
  webContentsId: number;
  boundsTimer: NodeJS.Timeout | null;
  maximizedHint: boolean;
  conversation: boolean;
  returnToMain?: boolean;
  conversationCloseAccepted?: boolean;
}

const DETACHED_DEFAULT_WIDTH = 900;
const DETACHED_DEFAULT_HEIGHT = 640;
const BOUNDS_SAVE_DELAY_MS = 400;

export class WorkbenchWindowRegistry {
  private readonly options: WindowRegistryOptions;
  private readonly detached = new Map<string, DetachedWindowEntry>();
  private mainWindow: BrowserWindow | null = null;
  private mainBoundsTimer: NodeJS.Timeout | null = null;
  private mainMaximizedHint = false;
  private broadcastTimer: NodeJS.Timeout | null = null;
  private conversationRevision = 0;
  /** 程序主动关窗（回嵌/关闭页签/退出）时跳过脏编辑器确认。 */
  private readonly closingProgrammatically = new Set<string>();

  constructor(options: WindowRegistryOptions) {
    this.options = options;
  }

  attachMainWindow(win: BrowserWindow): void {
    this.mainWindow = win;
    this.mainMaximizedHint = this.options.layoutStore.getMainMaximized() || win.isMaximized();
    const onBounds = () => this.scheduleMainBoundsSave();
    const onMaximize = () => {
      this.mainMaximizedHint = true;
      this.scheduleMainBoundsSave();
    };
    const onUnmaximize = () => {
      this.mainMaximizedHint = false;
      this.scheduleMainBoundsSave();
    };
    win.on('move', onBounds);
    win.on('resize', onBounds);
    win.on('maximize', onMaximize);
    win.on('unmaximize', onUnmaximize);
    // 必须在销毁前的 close 事件里同步落盘：closed 时部分平台下 getBounds() 已不可靠或窗口已销毁。
    win.on('close', (event) => {
      if (event.defaultPrevented) return;
      if (this.mainWindow === win) {
        this.flush();
      }
    });
    win.on('closed', () => {
      if (this.mainBoundsTimer) {
        clearTimeout(this.mainBoundsTimer);
        this.mainBoundsTimer = null;
      }
      if (this.mainWindow === win) {
        this.mainWindow = null;
      }
    });
  }

  /** 受控窗口集合：主窗 + 所有拖出窗口。IPC 鉴权只认这个集合。 */
  getAuthorizedWebContents(): IpcTargetWebContents[] {
    const list: IpcTargetWebContents[] = [];
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      list.push(this.mainWindow.webContents as unknown as IpcTargetWebContents);
    }
    for (const entry of this.detached.values()) {
      if (!entry.win.isDestroyed()) {
        list.push(entry.win.webContents as unknown as IpcTargetWebContents);
      }
    }
    return list;
  }

  /** 调用方窗口身份；不属于受控窗口时返回 null（IPC 层已先做鉴权）。 */
  getWindowInfo(webContents: WebContents | IpcTargetWebContents): WorkbenchWindowInfo | null {
    return this.getWindowInfoById(webContents.id);
  }

  getWindowInfoById(webContentsId: number): WorkbenchWindowInfo | null {
    if (
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.mainWindow.webContents.id === webContentsId
    ) {
      return { windowId: MAIN_WINDOW_ID, role: 'main', tabId: null, sessionId: null };
    }
    for (const entry of this.detached.values()) {
      if (entry.webContentsId === webContentsId) {
        return {
          windowId: entry.windowId,
          role: 'detached',
          tabId: entry.conversation ? null : entry.tabId,
          sessionId: entry.sessionId,
        };
      }
    }
    return null;
  }

  /** 按注册表窗口 ID 取真实 BrowserWindow（主窗或拖出/独立对话窗），用于原生弹窗归属。 */
  getBrowserWindowById(windowId: string): BrowserWindow | null {
    if (windowId === MAIN_WINDOW_ID) {
      return this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
    }
    const entry = this.detached.get(windowId);
    return entry && !entry.win.isDestroyed() ? entry.win : null;
  }

  getSnapshot(): WorkbenchLayoutSnapshot {
    const snapshot = this.options.layoutStore.getSnapshot();
    if (!this.conversationRevision) return snapshot;
    return {
      ...snapshot,
      revision: snapshot.revision + this.conversationRevision,
      mainSessionId: snapshot.main.sessionId,
      conversationWindows: Object.fromEntries([...this.detached.values()]
        .filter(entry => entry.conversation && !entry.win.isDestroyed()).map(entry => [entry.sessionId, entry.windowId])),
    };
  }

  /**
   * 归档或删除会话时同步关闭其独立对话窗（DetachedConversationWindow）。
   * 跳过脏编辑器确认与回嵌主窗，直接收敛快照并广播给其余受控窗口。
   */
  closeConversationWindow(sessionId: string): boolean {
    const removed = this.options.layoutStore.removeDetachedConversation({ sessionId });
    let closedAny = false;
    for (const [windowId, entry] of [...this.detached.entries()]) {
      if (!entry.conversation || entry.sessionId !== sessionId) continue;
      this.detached.delete(windowId);
      this.closingProgrammatically.add(windowId);
      entry.returnToMain = false;
      entry.conversationCloseAccepted = true;
      if (entry.boundsTimer) {
        clearTimeout(entry.boundsTimer);
        entry.boundsTimer = null;
      }
      if (!entry.win.isDestroyed()) {
        entry.win.close();
      }
      closedAny = true;
    }
    if (closedAny || removed) {
      this.options.layoutStore.flush();
      this.conversationRevision++;
      this.sendSnapshotNow();
    }
    return closedAny;
  }

  /**
   * 执行一条布局命令：先落状态，再执行窗口副作用，最后广播。
   * 返回值直接回给调用方，避免它等广播绕一圈。
   */
  dispatch(
    command: WorkbenchLayoutCommand,
    source: { windowId: string; role: 'main' | 'detached' },
  ): WorkbenchLayoutSnapshot {
    // 拖出窗口允许操作自己承载的页签、回嵌/聚焦自身或主窗，以及发起新建/复用页签。
    if (source.role === 'detached') {
      const entry = this.detached.get(source.windowId);
      const tabScoped =
        command.type === 'set-tab-dirty' || command.type === 'set-tab-pty';
      const selfReattach = command.type === 'reattach' && command.windowId === source.windowId;
      const selfFocus = command.type === 'focus-window' && command.windowId === source.windowId;
      const allowedFromDetached =
        command.type === 'add-tab' || command.type === 'focus-main';
      if (tabScoped && entry && command.tabId !== entry.tabId) {
        throw new Error(t('main.detachedOwnTabOnly'));
      }
      if (!tabScoped && !selfReattach && !selfFocus && !allowedFromDetached) {
        throw new Error(t('main.mainWindowOperationOnly'));
      }
    }

    if (command.type === 'detach-conversation') {
      if (!this.options.isMainSession?.(command.sessionId)) throw new Error(t('errors.layoutSessionNotFound'));
      const existing = [...this.detached.values()].find(entry =>
        entry.conversation && entry.sessionId === command.sessionId && !entry.win.isDestroyed());
      if (existing) this.runEffect({ type: 'focus-window', windowId: existing.windowId });
      else {
        const windowId = `win_${randomUUID().replaceAll('-', '')}`;
        this.options.layoutStore.upsertDetachedConversation({
          windowId, sessionId: command.sessionId, bounds: command.bounds, maximized: false,
        });
        try {
          this.createDetachedWindow(windowId, '', command.sessionId, command.bounds, false, true);
        } catch (err) {
          this.discardUnrestoredConversationWindow(windowId);
          throw err;
        }
        this.conversationRevision++;
        this.broadcast();
      }
      return this.getSnapshot();
    }
    if (command.type === 'reattach' || command.type === 'focus-window') {
      const target = this.detached.get(command.windowId);
      if (target?.conversation) {
        if (command.type === 'focus-window') this.runEffect({ type: 'focus-window', windowId: target.windowId });
        else if (source.windowId === target.windowId && source.role === 'detached') {
          target.returnToMain = !command.closeOnly;
          target.conversationCloseAccepted = true;
          target.win.close();
        } else if (!command.closeOnly) {
          target.win.webContents.send(IPC_CHANNELS.WORKBENCH_CONVERSATION_CLOSE_REQUESTED, true);
        }
        return this.getSnapshot();
      }
      if (command.type === 'reattach' && command.closeOnly) return this.getSnapshot();
    }

    const transition = this.options.layoutStore.apply(command);
    for (const effect of transition.effects) {
      this.runEffect(effect);
    }
    this.broadcast();
    return this.getSnapshot();
  }

  /** 窗口被系统关闭（点三键关闭 × 或 Alt+F4）→ 直接关闭该页签（回收 PTY，不再回嵌主窗）。 */
  handleDetachedWindowClosed(windowId: string): void {
    const entry = this.detached.get(windowId);
    if (!entry) return;
    this.detached.delete(windowId);
    if (entry.conversation) {
      this.options.layoutStore.removeDetachedConversation({ windowId });
      this.options.layoutStore.flush();
      this.conversationRevision++;
      this.sendSnapshotNow();
      if (entry.returnToMain) this.options.reattachConversation?.(entry.sessionId);
      return;
    }
    try {
      const transition = this.options.layoutStore.apply({
        type: 'close-tab',
        tabId: entry.tabId,
      });
      for (const effect of transition.effects) {
        if (effect.type === 'close-detached' && effect.windowId === windowId) continue;
        this.runEffect(effect);
      }
    } catch (err) {
      this.options.onError?.(err);
    }
    this.broadcast();
  }

  /** 启动时按持久布局重建拖出窗口；页签找不到就只收敛状态，不造幽灵窗口。 */
  restoreDetachedWindows(): void {
    const snapshot = this.getSnapshot();
    for (const record of snapshot.detached) {
      if (this.detached.has(record.windowId)) continue;
      const tab = snapshot.main.tabs.find((t) => t.id === record.tabId);
      if (!tab) continue;
      this.createDetachedWindow(
        record.windowId,
        record.tabId,
        record.sessionId,
        record.bounds,
        record.maximized === true,
      );
    }
    let restoredAny = false;
    let cleaned = false;
    for (const record of snapshot.detachedConversations ?? []) {
      if (!this.options.isMainSession?.(record.sessionId)) {
        this.options.layoutStore.removeDetachedConversation({ windowId: record.windowId });
        cleaned = true;
        continue;
      }
      if (this.detached.has(record.windowId) || [...this.detached.values()].some(entry =>
        entry.conversation && entry.sessionId === record.sessionId && !entry.win.isDestroyed())) continue;
      try {
        this.createDetachedWindow(record.windowId, '', record.sessionId, record.bounds, record.maximized === true, true);
        restoredAny = true;
      } catch (err) {
        this.options.onError?.(err);
        this.discardUnrestoredConversationWindow(record.windowId);
        cleaned = true;
      }
    }
    if (cleaned) this.options.layoutStore.flush();
    if (restoredAny || cleaned) {
      this.conversationRevision++;
      this.broadcast();
    }
  }

  /** 主窗最后一次已知 bounds，用于启动还原。 */
  getMainBounds(): WindowBounds | null {
    return this.options.layoutStore.getMainBounds();
  }

  /** 主窗最后一次已知最大化状态，用于启动还原。 */
  getMainMaximized(): boolean {
    return this.options.layoutStore.getMainMaximized();
  }

  /**
   * 应用退出：保存各窗口位置与最大化状态后摘表，不触发「关窗即回嵌」。
   * 退出是正常关闭，下次启动仍应按布局把拖出窗口还原回来。
   */
  beginShutdown(): boolean {
    for (const entry of this.detached.values()) {
      if (!this.confirmDetachedClose(entry)) return false;
    }
    this.saveAllWindowStates();
    for (const windowId of this.detached.keys()) {
      this.closingProgrammatically.add(windowId);
    }
    this.options.layoutStore.flush();
    this.detached.clear();
    return true;
  }

  private confirmDetachedClose({ tabId, win }: DetachedWindowEntry): boolean {
    const tab = this.options.layoutStore.getSnapshot().main.tabs.find(item => item.id === tabId);
    if (!tab?.dirty || win.isDestroyed()) return true;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: [t('main.detachedCancelClose'), t('main.detachedDiscardAndClose'), t('main.detachedSaveBeforeClose')],
      defaultId: 0, cancelId: 0, noLink: true,
      title: t('main.detachedUnsavedTitle'), message: t('main.detachedUnsavedMessage'),
      detail: t('main.detachedUnsavedDetail'),
    });
    if (choice === 2) {
      win.show();
      win.focus();
      const modifiers: Electron.KeyboardInputEvent['modifiers'] = [process.platform === 'darwin' ? 'meta' : 'control'];
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'S', modifiers });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'S', modifiers });
    }
    return choice === 1;
  }

  flush(): void {
    this.saveAllWindowStates();
    this.options.layoutStore.flush();
  }

  broadcast(): void {
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.sendSnapshotNow();
    }, 30);
    this.broadcastTimer.unref?.();
  }

  renameFilePaths(rename: WorkbenchFileRename): void {
    const occupiedTargetPaths = this.options.layoutStore.renameFilePaths(rename);
    // 路径变更必须逐次送达，普通布局快照可以合并。
    this.sendSnapshotNow({ ...rename, occupiedTargetPaths });
  }

  sendSnapshotNow(rename?: WorkbenchFileRename): void {
    const snapshot = this.getSnapshot();
    const payload = { snapshot, rename };
    for (const wc of this.getAuthorizedWebContents()) {
      if (wc.isDestroyed?.()) continue;
      try {
        wc.send(IPC_CHANNELS.WORKBENCH_LAYOUT_EVENT, payload);
      } catch (err) {
        this.options.onError?.(err);
      }
    }
  }

  notifyLocaleChanged(locale: Locale): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setTitle(t('common.brandName'));
    }
    for (const { win } of this.detached.values()) {
      if (!win.isDestroyed()) win.setTitle(t('main.detachedWindowTitle'));
    }
    for (const wc of this.getAuthorizedWebContents()) {
      if (wc.isDestroyed?.()) continue;
      try {
        wc.send(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, locale);
      } catch (err) {
        this.options.onError?.(err);
      }
    }
  }

  notifyDetachedThemeSettingsChanged(): void {
    for (const { win } of this.detached.values()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      try {
        win.webContents.send(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT);
      } catch {
        // 副窗关闭时可能无法投递。重开或聚焦会重新读取设置。
      }
    }
  }

  // ---- 窗口三键：作用在调用方自己的窗口，而不是固定主窗 ----

  minimize(webContentsId: number): void {
    const win = this.findWindow(webContentsId);
    win?.minimize();
  }

  toggleMaximize(webContentsId: number): boolean {
    const win = this.findWindow(webContentsId);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  }

  close(webContentsId: number): void {
    this.findWindow(webContentsId)?.close();
  }

  isMaximized(webContentsId: number): boolean {
    return Boolean(this.findWindow(webContentsId)?.isMaximized());
  }

  setTitleBarOverlayColors(
    webContentsId: number,
    { color, symbolColor }: { color: string; symbolColor: string },
  ): void {
    if (process.platform !== 'win32') return;
    const win = this.findWindow(webContentsId);
    if (!win) return;
    const role = win === this.mainWindow ? 'main' : 'detached';
    win.setTitleBarOverlay({ color, symbolColor, height: TITLE_BAR_OVERLAY_HEIGHT[role] });
  }

  private findWindow(webContentsId: number): BrowserWindow | null {
    if (
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.mainWindow.webContents.id === webContentsId
    ) {
      return this.mainWindow;
    }
    for (const entry of this.detached.values()) {
      if (entry.webContentsId === webContentsId && !entry.win.isDestroyed()) {
        return entry.win;
      }
    }
    return null;
  }

  private runEffect(effect: WorkbenchLayoutEffect): void {
    switch (effect.type) {
      case 'create-detached':
        this.createDetachedWindow(
          effect.record.windowId,
          effect.record.tabId,
          effect.record.sessionId,
          effect.record.bounds,
          effect.record.maximized === true,
        );
        break;
      case 'close-detached': {
        const entry = this.detached.get(effect.windowId);
        if (!entry) break;
        // 先从表里摘掉：窗口 closed 事件随后触发时不再重复回嵌。
        this.detached.delete(effect.windowId);
        if (entry.boundsTimer) clearTimeout(entry.boundsTimer);
        if (!entry.win.isDestroyed()) {
          this.closingProgrammatically.add(effect.windowId);
          entry.win.close();
        }
        break;
      }
      case 'focus-window': {
        const entry = this.detached.get(effect.windowId);
        if (entry && !entry.win.isDestroyed()) {
          if (entry.win.isMinimized()) entry.win.restore();
          entry.win.focus();
        }
        break;
      }
      case 'focus-main': {
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          if (this.mainWindow.isMinimized()) this.mainWindow.restore();
          this.mainWindow.focus();
        } else {
          this.options.focusMainWindow?.();
        }
        break;
      }
      case 'close-pty':
        // PTY 生命周期由宿主 WorkbenchPort 管；这里交给上层注入的关闭动作。
        this.options.closePty?.(effect.ptyId);
        break;
      default: {
        const exhaustive: never = effect;
        throw new Error(t('main.unknownWindowEffect', { effect: JSON.stringify(exhaustive) }));
      }
    }
  }

  private createDetachedWindow(
    windowId: string,
    tabId: string,
    sessionId: string,
    bounds: WindowBounds | null,
    maximized = false,
    conversation = false,
  ): void {
    if (this.detached.has(windowId)) return;
    const { options } = this;
    const safeBounds = clampBoundsToWorkArea(bounds, screen);
    const defaultSize = resolveDefaultWindowSize(
      DETACHED_DEFAULT_WIDTH,
      DETACHED_DEFAULT_HEIGHT,
      screen,
    );
    const initialTheme = options.getInitialThemeQuery?.();
    const win = new BrowserWindow({
      title: t('main.detachedWindowTitle'),
      icon: options.iconPath,
      width: safeBounds?.width ?? defaultSize.width,
      height: safeBounds?.height ?? defaultSize.height,
      ...(safeBounds ? { x: safeBounds.x, y: safeBounds.y } : {}),
      // 拖出的面板是辅助窗口：低于主窗的 560×480 下限会挤坏页签与终端。
      minWidth: 420,
      minHeight: 320,
      show: false,
      autoHideMenuBar: true,
      frame: true,
      titleBarStyle: 'hidden',
      ...getWindowChromeOptions('detached', initialTheme?.baseTheme ?? 'light'),
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        plugins: true,
      },
    });

    const entry: DetachedWindowEntry = {
      windowId,
      tabId,
      sessionId,
      win,
      webContentsId: win.webContents.id,
      boundsTimer: null,
      maximizedHint: maximized,
      conversation,
    };
    this.detached.set(windowId, entry);

    options.hardenWindow?.(win);

    const saveDetachedStateNow = () => this.saveDetachedState(entry);
    const scheduleDetachedSave = () => {
      if (entry.boundsTimer) clearTimeout(entry.boundsTimer);
      entry.boundsTimer = setTimeout(() => {
        entry.boundsTimer = null;
        saveDetachedStateNow();
      }, BOUNDS_SAVE_DELAY_MS);
      entry.boundsTimer.unref?.();
    };
    const onMaximize = () => {
      entry.maximizedHint = true;
      scheduleDetachedSave();
    };
    const onUnmaximize = () => {
      entry.maximizedHint = false;
      scheduleDetachedSave();
    };
    win.on('move', scheduleDetachedSave);
    win.on('resize', scheduleDetachedSave);
    win.on('maximize', onMaximize);
    win.on('unmaximize', onUnmaximize);

    // 脏编辑器在独立窗口里直接关窗会连渲染进程一起销毁、未保存内容无处可寻。
    // 关闭前确认（与主窗关闭脏页签同一口径：先保存再关）。回嵌走的是主动关窗，
    // 那条路径由主进程摘表后调用 close()，此时用户已通过占位卡明确要求收回，不重复询问。
    win.on('close', (event) => {
      // 只在窗口仍登记在册时拦截：渲染层加载失败时拿不到窗口身份，
      // 再拦就会把关闭请求无限弹回去，窗口永远关不掉。
      if (conversation && this.detached.has(windowId) && !entry.conversationCloseAccepted && !this.closingProgrammatically.has(windowId)) {
        event.preventDefault();
        win.webContents.send(IPC_CHANNELS.WORKBENCH_CONVERSATION_CLOSE_REQUESTED, false);
        return;
      }
      if (!this.closingProgrammatically.has(windowId) && !this.confirmDetachedClose(entry)) {
        event.preventDefault();
        return;
      }
      if (entry.boundsTimer) {
        clearTimeout(entry.boundsTimer);
        entry.boundsTimer = null;
      }
      if (this.detached.has(windowId)) {
        saveDetachedStateNow();
        this.options.layoutStore.flush();
      }
    });

    win.on('closed', () => {
      const wcId = entry.webContentsId;
      if (entry.boundsTimer) {
        clearTimeout(entry.boundsTimer);
        entry.boundsTimer = null;
      }
      options.cleanupSubscriptions?.(wcId);
      // 只有还在表里时才回嵌：主动关闭（关闭页签/回嵌）已先摘表。
      if (this.detached.has(windowId)) {
        this.handleDetachedWindowClosed(windowId);
      }
    });

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      win.show();
      if (maximized && !win.isMaximized()) {
        win.maximize();
      }
    });

    const returnFailedConversation = () => {
      if (!this.detached.has(windowId) || win.isDestroyed()) return;
      entry.conversationCloseAccepted = true;
      entry.returnToMain = true;
      win.close();
    };
    if (conversation) win.webContents.once('render-process-gone', returnFailedConversation);

    const query: Record<string, string> = {
      jsllWindow: conversation ? 'conversation' : 'detached',
      locale: getLocale(),
      windowId,
      tabId,
      sessionId,
      ...(initialTheme ? { theme: initialTheme.theme, baseTheme: initialTheme.baseTheme } : {}),
    };
    let load: Promise<void>;
    try {
      load = options.devServerUrl
        ? win.loadURL(withWindowQuery(options.devServerUrl, query))
        : win.loadFile(options.rendererHtmlPath, { query });
    } catch (err) {
      load = Promise.reject(err);
    }
    void load.catch((err: unknown) => {
      // 若窗口已被程序主动回嵌或关闭，忽略取消加载产生的 ERR_FAILED (-2)。
      if (!this.detached.has(windowId) || win.isDestroyed()) return;
      options.onError?.(err);
      // 页面尚未启动，无法确认关闭。此时也没有窗口内草稿需要保存。
      if (conversation) returnFailedConversation();
      else if (!win.isDestroyed()) win.close();
    });
  }

  private discardUnrestoredConversationWindow(windowId: string): void {
    const entry = this.detached.get(windowId);
    if (entry) {
      this.detached.delete(windowId);
      this.closingProgrammatically.add(windowId);
      if (entry.boundsTimer) clearTimeout(entry.boundsTimer);
      if (!entry.win.isDestroyed()) entry.win.close();
    }
    this.options.layoutStore.removeDetachedConversation({ windowId });
    this.options.layoutStore.flush();
  }

  private saveAllWindowStates(): void {
    if (this.mainBoundsTimer) {
      clearTimeout(this.mainBoundsTimer);
      this.mainBoundsTimer = null;
    }
    this.saveMainWindowState();
    for (const entry of this.detached.values()) {
      if (entry.boundsTimer) {
        clearTimeout(entry.boundsTimer);
        entry.boundsTimer = null;
      }
      this.saveDetachedState(entry);
    }
  }

  private saveDetachedState(entry: DetachedWindowEntry): void {
    if (entry.win.isDestroyed()) return;
    const state = captureWindowState(entry.win, entry.maximizedHint);
    if (!state) return;
    entry.maximizedHint = state.maximized;
    const { layoutStore } = this.options;
    if (entry.conversation) {
      layoutStore.setDetachedConversationBounds(entry.windowId, state.bounds, state.maximized);
    } else {
      layoutStore.setDetachedBounds(entry.windowId, state.bounds, state.maximized);
    }
  }

  private saveMainWindowState(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const state = captureWindowState(this.mainWindow, this.mainMaximizedHint);
    if (!state) return;
    this.mainMaximizedHint = state.maximized;
    this.options.layoutStore.setMainWindowState(state.bounds, state.maximized);
  }

  private scheduleMainBoundsSave(): void {
    if (this.mainBoundsTimer) clearTimeout(this.mainBoundsTimer);
    this.mainBoundsTimer = setTimeout(() => {
      this.mainBoundsTimer = null;
      this.saveMainWindowState();
    }, BOUNDS_SAVE_DELAY_MS);
    this.mainBoundsTimer.unref?.();
  }
}
