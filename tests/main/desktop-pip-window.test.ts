import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { DesktopPipWindowController } from '../../src/main/desktop-pip-window.js';
import { DesktopAutomationService, type DesktopAutomationBridgePort } from '../../src/main/desktop-automation-service.js';
import { DEFAULT_DESKTOP_AUTOMATION_SETTINGS, type DesktopAutomationRunState } from '../../src/shared/desktop.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { getLocale } from '../../src/shared/i18n/index.js';

interface MockWindow {
  emitter: EventEmitter;
  wc: EventEmitter & { id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
  win: BrowserWindow;
  show: ReturnType<typeof vi.fn>;
  moveTop: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  setAlwaysOnTop: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
}

function setup(options: { displayWidth?: number; displayHeight?: number } = {}) {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pip-'));
  const file = path.join(storageDir, 'desktop-pip-bounds.json');
  onTestFinished(() => {
    fs.rmSync(storageDir, { recursive: true, force: true });
  });
  const display = { workArea: { x: 0, y: 0, width: options.displayWidth ?? 1000, height: options.displayHeight ?? 800 } };
  const wins: MockWindow[] = [];
  let nextId = 42;
  const makeWindow = () => {
    const id = nextId++;
    let destroyed = false;
    const emitter = new EventEmitter();
    const wc = Object.assign(new EventEmitter(), {
      id,
      isDestroyed: () => destroyed,
      send: vi.fn(),
    });
    const show = vi.fn();
    const moveTop = vi.fn();
    const setAlwaysOnTop = vi.fn();
    const destroy = vi.fn(() => {
      if (destroyed) return;
      destroyed = true;
      emitter.emit('closed');
    });
    const win = Object.assign(emitter, {
      webContents: wc,
      show,
      moveTop,
      setAlwaysOnTop,
      isDestroyed: () => destroyed,
      getBounds: () => ({ x: 40, y: 50, width: 260, height: 204 }),
      destroy,
    }) as unknown as BrowserWindow;
    const entry: MockWindow = { emitter, wc, win, show, moveTop, destroy, setAlwaysOnTop, isDestroyed: () => destroyed };
    wins.push(entry);
    return entry;
  };
  const createWindow = vi.fn((_options: BrowserWindowConstructorOptions) => makeWindow().win);
  const loadWindow = vi.fn(async (_win: BrowserWindow, _query: Record<string, string>): Promise<void> => undefined);
  const onClosed = vi.fn();
  const cleanupSubscriptions = vi.fn();
  const hardenWindow = vi.fn();
  const controller = new DesktopPipWindowController({
    storageDir, preloadPath: 'preload.cjs', createWindow, loadWindow, onClosed, cleanupSubscriptions, hardenWindow,
    screenApi: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
    getInitialThemeQuery: () => ({ theme: 'custom', baseTheme: 'dark' }),
  });
  return {
    controller, file, wins, createWindow, loadWindow, onClosed, cleanupSubscriptions, hardenWindow,
    get win() { return wins[0]!; },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('独立置顶窗口使用安全预加载、当前语言和主题，重复打开复用，手动关闭清理一次', async () => {
  const { controller, wins, createWindow, loadWindow, onClosed, cleanupSubscriptions, hardenWindow } = setup();
  controller.show();
  await Promise.resolve();
  const win = wins[0]!;
  expect(createWindow).toHaveBeenCalledWith(expect.objectContaining({
    width: 340, height: 264, minWidth: 260, minHeight: 204, maxWidth: 640, maxHeight: 520,
    alwaysOnTop: true, frame: false, skipTaskbar: true, show: false, backgroundColor: '#111013',
    webPreferences: {
      preload: 'preload.cjs',
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  }));
  expect(hardenWindow).toHaveBeenCalledWith(win.win);
  expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
  expect(loadWindow).toHaveBeenCalledWith(win.win, {
    jsllWindow: 'desktop-pip', locale: getLocale(), theme: 'custom', baseTheme: 'dark',
  });
  expect(win.show).toHaveBeenCalledOnce();
  expect(controller.getWebContents()).toBe(win.wc);
  controller.show();
  expect(createWindow).toHaveBeenCalledTimes(1);
  expect(win.moveTop).toHaveBeenCalledOnce();
  win.win.destroy();
  controller.close();
  expect(controller.getWebContents()).toBeNull();
  expect(cleanupSubscriptions).toHaveBeenCalledWith(42);
  expect(cleanupSubscriptions).toHaveBeenCalledTimes(1);
  expect(onClosed).toHaveBeenCalledOnce();
});

it('移回可见工作区，移动和缩放共用 300ms 防抖并原子保存，rename 失败安全吞错', () => {
  vi.useFakeTimers();
  const { controller, file, wins, createWindow } = setup();
  const saved = { x: 5000, y: 5000, width: 260, height: 204 };
  fs.writeFileSync(file, JSON.stringify(saved));
  controller.show();
  expect(createWindow.mock.calls[0]?.[0]).toMatchObject({ x: 370, y: 298, width: 260, height: 204 });
  const win = wins[0]!.win;
  wins[0]!.emitter.emit('move');
  vi.advanceTimersByTime(200);
  wins[0]!.emitter.emit('resize');
  vi.advanceTimersByTime(299);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(saved);
  vi.advanceTimersByTime(1);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ x: 40, y: 50, width: 260, height: 204 });
  expect(win).toBeTruthy();
  expect(fs.existsSync(file + '.tmp')).toBe(false);

  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('EPERM'); });
  expect(() => {
    wins[0]!.emitter.emit('move');
    vi.advanceTimersByTime(300);
  }).not.toThrow();
  expect(renameSpy).toHaveBeenCalledTimes(1);
  expect(() => controller.dispose()).not.toThrow();
});

it('损坏 JSON、负宽高与小屏工作区默认位置均回退到合法可见范围', () => {
  const { controller, file, createWindow } = setup({ displayWidth: 300, displayHeight: 220 });
  fs.writeFileSync(file, '{broken json');
  controller.show();
  expect(createWindow.mock.calls[0]?.[0]).toMatchObject({ width: 300, height: 220, x: 0, y: 0 });
  controller.close();

  fs.writeFileSync(file, JSON.stringify({ x: -5000, y: -5000, width: -10, height: -20 }));
  controller.show();
  const second = createWindow.mock.calls[1]?.[0];
  expect(second?.width).toBeGreaterThanOrEqual(1);
  expect(second!.width).toBeLessThanOrEqual(300);
  expect(second!.height).toBeLessThanOrEqual(220);
  expect(second!.x).toBeGreaterThanOrEqual(0);
  expect(second!.y).toBeGreaterThanOrEqual(0);
  expect(second!.x! + second!.width!).toBeLessThanOrEqual(300);
  expect(second!.y! + second!.height!).toBeLessThanOrEqual(220);
  controller.dispose();
});

it.each(['idle', 'crash', 'dispose'])('%s 关闭小窗且重复释放安全', reason => {
  const { controller, wins, onClosed } = setup();
  controller.show();
  const win = wins[0]!;
  controller.onStateChanged({ active: false, paused: true } as DesktopAutomationRunState);
  expect(win.destroy).not.toHaveBeenCalled();
  if (reason === 'idle') controller.onStateChanged({ active: false, paused: false } as DesktopAutomationRunState);
  else if (reason === 'crash') win.wc.emit('render-process-gone');
  else controller.dispose();
  expect(controller.getWindow()).toBeNull();
  controller.dispose();
  expect(win.destroy).toHaveBeenCalledOnce();
  expect(onClosed).toHaveBeenCalledOnce();
});

it('loadWindow reject 不向外抛错、销毁小窗且恰好回调一次 onClosed，随后可重新打开', async () => {
  const { controller, wins, loadWindow, onClosed, cleanupSubscriptions, createWindow } = setup();
  loadWindow.mockRejectedValueOnce(new Error('ERR_FILE_NOT_FOUND'));
  expect(() => controller.show()).not.toThrow();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(wins).toHaveLength(1);
  expect(wins[0]!.isDestroyed()).toBe(true);
  expect(wins[0]!.show).not.toHaveBeenCalled();
  expect(controller.getWindow()).toBeNull();
  expect(controller.getWebContents()).toBeNull();
  expect(onClosed).toHaveBeenCalledTimes(1);
  expect(cleanupSubscriptions).toHaveBeenCalledTimes(1);
  expect(cleanupSubscriptions).toHaveBeenCalledWith(42);

  controller.show();
  await Promise.resolve();
  expect(createWindow).toHaveBeenCalledTimes(2);
  expect(wins).toHaveLength(2);
  expect(wins[1]!.isDestroyed()).toBe(false);
  expect(wins[1]!.show).toHaveBeenCalledOnce();
  expect(controller.getWindow()).toBe(wins[1]!.win);
  controller.dispose();
  expect(onClosed).toHaveBeenCalledTimes(2);
});

it('createWindow 或 hardenWindow 同步抛错时 show 不抛出、onClosed 恰好一次且无残留窗口', () => {
  const first = setup();
  first.createWindow.mockImplementationOnce(() => { throw new Error('create failed'); });
  expect(() => first.controller.show()).not.toThrow();
  expect(first.controller.getWindow()).toBeNull();
  expect(first.onClosed).toHaveBeenCalledTimes(1);
  first.controller.close();
  expect(first.onClosed).toHaveBeenCalledTimes(1);

  const second = setup();
  second.hardenWindow.mockImplementationOnce(() => { throw new Error('harden failed'); });
  expect(() => second.controller.show()).not.toThrow();
  expect(second.wins[0]!.isDestroyed()).toBe(true);
  expect(second.controller.getWindow()).toBeNull();
  expect(second.onClosed).toHaveBeenCalledTimes(1);
  expect(second.cleanupSubscriptions).toHaveBeenCalledTimes(1);
});

it('loadWindow 未完成前重复 show 不提前亮窗也不另开新窗', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const { controller, wins, loadWindow } = setup();
  loadWindow.mockImplementationOnce(() => pending);
  controller.show();
  controller.show();
  expect(wins).toHaveLength(1);
  expect(wins[0]!.show).not.toHaveBeenCalled();
  release();
  await pending;
  await Promise.resolve();
  expect(wins[0]!.show).toHaveBeenCalledTimes(1);
  controller.dispose();
});

it('notifyLocaleChanged 在 send 抛错或 webContents 已销毁时不外抛、不误发', () => {
  const { controller, wins } = setup();
  controller.show();
  const wc = wins[0]!.wc;
  wc.send.mockImplementationOnce(() => { throw new Error('Render frame was disposed'); });
  expect(() => controller.notifyLocaleChanged('en-US')).not.toThrow();
  expect(wc.send).toHaveBeenCalledTimes(1);
  expect(wc.send).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, 'en-US');

  wc.send.mockClear();
  // isDestroyed 为 true 的 wc 视为不可用（模拟 wc 销毁但 window 尚未 closed 的窗口期）。
  wc.isDestroyed = () => true;
  controller.notifyLocaleChanged('zh-CN');
  expect(wc.send).not.toHaveBeenCalled();
  controller.dispose();
});

function createServiceBridge(): DesktopAutomationBridgePort {
  return {
    async selfCheck() { return { available: true, runtimeVersion: 'stub', pid: 1234 }; },
    async listWindows() {
      return [{
        hwnd: '0x1001', pid: 4100, processName: 'notepad.exe', title: 'notes.txt - Notepad',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, isMinimized: false,
      }];
    },
    async inspectWindow(hwnd) {
      return { hwnd, hasUiaTree: true, windowBounds: { x: 0, y: 0, width: 800, height: 600 }, nodes: [] };
    },
    async captureWindow(hwnd) { return { hwnd, frameDataUrl: null }; },
    async actWindow(input) { return { acted: true, action: input.action, nodeId: input.nodeId ?? '' }; },
    dispose() {},
  };
}

// 与 desktop-lifecycle.ts 的 DesktopAutomationActions.setPipDetached 逐行同构，
// 用来验证「控制器 + 真实 DesktopAutomationService」闭环（lifecycle 顶层 import electron 不可直接单测加载）。
function wireLikeLifecycle(service: DesktopAutomationService, pip: DesktopPipWindowController) {
  const desktopPipWindow: DesktopPipWindowController | null = pip;
  service.subscribe(state => pip.onStateChanged(state));
  return (detached: boolean): DesktopAutomationRunState => {
    try {
      service.setPipDetached(detached);
      if (service.getStatus().pipDetached) {
        if (desktopPipWindow) desktopPipWindow.show();
        else service.setPipDetached(false);
      } else {
        desktopPipWindow?.close();
      }
    } catch {
      service.setPipDetached(false);
    }
    return service.getStatus();
  };
}

it('真实服务接线：loadWindow 失败自动回落 pipDetached=false 并销毁小窗，修复后可重开，空闲自动收口', async () => {
  const service = new DesktopAutomationService({
    bridge: createServiceBridge(),
    settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true, pipAutoOpen: false }),
    confirmWindowAuthorization: async () => 'session',
  });
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pip-int-'));
  onTestFinished(() => {
    service.dispose();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });
  let shouldFailLoad = true;
  const created: MockWindow[] = [];
  const onClosed = vi.fn(() => { service.setPipDetached(false); });
  const cleanupSubscriptions = vi.fn();
  let seq = 100;
  const display = { workArea: { x: 0, y: 0, width: 1280, height: 800 } };
  const pip = new DesktopPipWindowController({
    storageDir,
    preloadPath: 'preload.cjs',
    screenApi: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
    createWindow: () => {
      const id = seq++;
      let destroyed = false;
      const emitter = new EventEmitter();
      const wc = Object.assign(new EventEmitter(), { id, isDestroyed: () => destroyed, send: vi.fn() });
      const destroy = vi.fn(() => { if (!destroyed) { destroyed = true; emitter.emit('closed'); } });
      const entry = {
        emitter, wc, destroy,
        win: Object.assign(emitter, {
          webContents: wc, show: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
          isDestroyed: () => destroyed, getBounds: () => ({ x: 10, y: 10, width: 340, height: 264 }), destroy,
        }) as unknown as BrowserWindow,
      } as unknown as MockWindow;
      created.push(entry);
      return entry.win;
    },
    loadWindow: async () => {
      if (shouldFailLoad) throw new Error('renderer load failed');
    },
    hardenWindow: () => {},
    cleanupSubscriptions,
    onClosed,
  });
  const setPipDetached = wireLikeLifecycle(service, pip);

  await service.inspectWindow('0x1001', 'sess-int');
  // 运行已结束回到空闲，先手动置为暂停态再测浮出（对应交还前的人工接管暂停）。
  service.takeover('sess-int');
  expect(service.getStatus()).toMatchObject({ paused: true, pausedReason: 'takeover', pipDetached: false });

  const observedPipFlags: boolean[] = [];
  const unsubscribeFlags = service.subscribe(s => observedPipFlags.push(Boolean(s.pipDetached)));
  const firstState = setPipDetached(true);
  // loadWindow 异步拒绝后必须经 onClosed 广播纠正为 false（不能只靠 IPC 同步返回值）。
  await new Promise(resolve => setTimeout(resolve, 0));
  unsubscribeFlags();
  expect(firstState.pipDetached).toBe(true);
  expect(observedPipFlags).toEqual([true, false]);
  expect(service.getStatus().pipDetached).toBe(false);
  expect(pip.getWindow()).toBeNull();
  expect(created[0]!.win.isDestroyed()).toBe(true);
  expect(onClosed).toHaveBeenCalledTimes(1);
  expect(cleanupSubscriptions).toHaveBeenCalledTimes(1);

  shouldFailLoad = false;
  expect(setPipDetached(true).pipDetached).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(created).toHaveLength(2);
  expect(service.getStatus().pipDetached).toBe(true);
  expect(pip.getWindow()).toBe(created[1]!.win);

  service.handback({ resume: false });
  expect(service.getStatus()).toMatchObject({ paused: false, active: false, pipDetached: false });
  expect(pip.getWindow()).toBeNull();
  expect(created[1]!.win.isDestroyed()).toBe(true);
  expect(onClosed).toHaveBeenCalledTimes(2);

  // 空闲态拒绝 setPipDetached(true)。
  expect(setPipDetached(true).pipDetached).toBe(false);
  expect(created).toHaveLength(2);

  // createWindow 同步抛错时 setPipDetached(true) 同步返回 pipDetached=false（无内嵌消失+无悬浮窗窗口期）。
  service.takeover('sess-sync');
  const throwingPip = new DesktopPipWindowController({
    storageDir,
    preloadPath: 'preload.cjs',
    screenApi: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
    createWindow: () => { throw new Error('sync create failure'); },
    loadWindow: async () => undefined,
    onClosed: () => { service.setPipDetached(false); },
  });
  let syncPip: DesktopPipWindowController | null = throwingPip;
  const syncSet = (detached: boolean) => {
    try {
      service.setPipDetached(detached);
      if (service.getStatus().pipDetached) {
        if (syncPip) syncPip.show();
        else service.setPipDetached(false);
      } else {
        syncPip?.close();
      }
    } catch {
      service.setPipDetached(false);
    }
    return service.getStatus();
  };
  expect(syncSet(true)).toMatchObject({ pipDetached: false, paused: true });
  expect(throwingPip.getWindow()).toBeNull();
  syncPip = null;
  throwingPip.dispose();
});
