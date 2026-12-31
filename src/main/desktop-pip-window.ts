import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow, BrowserWindowConstructorOptions, WebContents } from 'electron';
import { sanitizeWindowBounds, type WindowBounds } from '../shared/workbench-window.js';
import { IPC_CHANNELS } from '../host/ipc-channels.js';
import type { DesktopAutomationRunState } from '../shared/desktop.js';
import { getLocale } from '../shared/i18n/index.js';
import { clampBoundsToWorkArea, type ScreenLike } from './window-bounds.js';
import type { InitialThemeQuery } from './window-chrome.js';

interface PipOptions {
  storageDir: string;
  preloadPath: string;
  iconPath?: string;
  screenApi: ScreenLike;
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow;
  loadWindow(win: BrowserWindow, query: Record<string, string>): Promise<void>;
  getInitialThemeQuery?(): InitialThemeQuery;
  hardenWindow?(win: BrowserWindow): void;
  cleanupSubscriptions?(id: number): void;
  onClosed?(): void;
}

const limits = { minWidth: 260, minHeight: 204, maxWidth: 640, maxHeight: 520 };

export class DesktopPipWindowController {
  private win: BrowserWindow | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: WindowBounds;
  private readonly file: string;
  private disposed = false;
  private readyWin: BrowserWindow | null = null;
  private closeActive?: () => void;

  constructor(private readonly options: PipOptions) {
    this.file = path.join(options.storageDir, 'desktop-pip-bounds.json');
  }

  private initialBounds() {
    const screen = this.options.screenApi;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const bounds = sanitizeWindowBounds(raw);
      if (bounds && raw.width > 0 && raw.height > 0) {
        // 通用校验按工作台的最小尺寸修正宽高，小窗允许更小。
        bounds.width = Math.max(limits.minWidth, Math.min(limits.maxWidth, Math.round(raw.width)));
        bounds.height = Math.max(limits.minHeight, Math.min(limits.maxHeight, Math.round(raw.height)));
        const visible = clampBoundsToWorkArea(bounds, screen);
        if (visible) return visible;
      }
    } catch { /* 首次打开或记录损坏时使用默认位置。 */ }
    try {
      const area = screen.getPrimaryDisplay().workArea;
      const fallback = {
        x: area.x + Math.max(0, area.width - 356), y: area.y + Math.max(0, area.height - 280),
        width: 340, height: 264,
      };
      return clampBoundsToWorkArea(fallback, screen) ?? fallback;
    } catch {
      return { x: 0, y: 0, width: 340, height: 264 };
    }
  }

  private flushBounds() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending) return;
    const tmp = this.file + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.pending));
      fs.renameSync(tmp, this.file);
    } catch { /* 位置保存失败不影响控制权交还。 */ }
    this.pending = undefined;
  }

  getWindow(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  getWebContents(): WebContents | null {
    const wc = this.getWindow()?.webContents;
    return wc && !wc.isDestroyed() ? wc : null;
  }

  notifyLocaleChanged(locale: string) {
    try {
      this.getWebContents()?.send(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, locale);
    } catch { /* 关窗竞态不影响设置保存 */ }
  }

  show() {
    if (this.disposed) return;
    const existing = this.getWindow();
    if (existing) {
      if (this.readyWin === existing) {
        try {
          existing.show();
          existing.moveTop();
        } catch {
          this.closeActive?.();
        }
      }
      return;
    }
    const opts = this.options;
    let win: BrowserWindow | null = null;
    let id: number | undefined;
    let closedHandled = false;
    let cleanedUp = false;
    const finishClosed = () => {
      if (closedHandled) return;
      closedHandled = true;
      const wasCurrent = this.win === win || (win === null && (this.win === null || this.win.isDestroyed()));
      if (this.win === win || (win === null && wasCurrent)) this.win = null;
      if (this.readyWin === win) this.readyWin = null;
      if (this.closeActive === closeCurrent) this.closeActive = undefined;
      this.flushBounds();
      if (!cleanedUp && id !== undefined) {
        cleanedUp = true;
        try { opts.cleanupSubscriptions?.(id); } catch { /* 订阅清理失败不阻断状态回落 */ }
      }
      if (wasCurrent) {
        try { opts.onClosed?.(); } catch { /* 状态回调异常不外溢 */ }
      }
    };
    const closeCurrent = () => {
      if (closedHandled) return;
      this.flushBounds();
      try {
        if (win && !win.isDestroyed()) win.destroy();
      } catch { /* destroy 异常仍走本地收口 */ }
      finishClosed();
    };
    try {
      const theme = opts.getInitialThemeQuery?.();
      win = opts.createWindow({
        ...this.initialBounds(), ...limits, icon: opts.iconPath,
        alwaysOnTop: true, frame: false, resizable: true, maximizable: false, minimizable: false,
        skipTaskbar: true, show: false, autoHideMenuBar: true,
        backgroundColor: theme?.baseTheme === 'dark' ? '#111013' : '#f3efed',
        webPreferences: {
          preload: opts.preloadPath, contextIsolation: true, sandbox: true, webSecurity: true,
          nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
          webviewTag: false, allowRunningInsecureContent: false,
        },
      });
      this.win = win;
      this.closeActive = closeCurrent;
      id = win.webContents.id;
      win.once('closed', finishClosed);
      win.webContents.once('render-process-gone', closeCurrent);
      const schedule = () => {
        if (!win || this.getWindow() !== win) return;
        this.pending = win.getBounds();
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.flushBounds(), 300);
      };
      win.on('resize', schedule);
      win.on('move', schedule);
      win.setAlwaysOnTop(true, 'floating');
      opts.hardenWindow?.(win);
      void opts.loadWindow(win, { jsllWindow: 'desktop-pip', locale: getLocale(), ...theme })
        .then(() => {
          if (closedHandled || !win || this.getWindow() !== win) return;
          this.readyWin = win;
          try { win.show(); } catch { closeCurrent(); }
        })
        .catch(closeCurrent);
    } catch {
      closeCurrent();
    }
  }

  onStateChanged(state: DesktopAutomationRunState) {
    if (!state.active && !state.paused) this.close();
  }

  close() {
    this.flushBounds();
    if (this.closeActive) {
      this.closeActive();
      return;
    }
    const current = this.getWindow();
    if (current) {
      try { current.destroy(); } catch { /* 关闭失败不阻断退出 */ }
    }
    this.win = null;
  }

  dispose() {
    this.disposed = true;
    this.close();
  }
}
