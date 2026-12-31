import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import type { AppSettingsPatch } from '../../src/shared/desktop.js';
import type { WindowBounds } from '../../src/shared/workbench-window.js';

interface MockDisplay {
  workArea: { x: number; y: number; width: number; height: number };
}

class MockBrowserWindow extends EventEmitter {
  static instances: MockBrowserWindow[] = [];
  static nextLoadFileError: Error | undefined;
  static getAllWindows = vi.fn(() => MockBrowserWindow.instances);

  readonly options: Record<string, unknown>;
  readonly webContents: EventEmitter & { id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };

  private destroyed = false;
  private maximized = false;
  private minimized = false;
  private bounds: WindowBounds;
  private normalBounds: WindowBounds;

  show = vi.fn(() => {});
  focus = vi.fn(() => {});
  restore = vi.fn(() => {
    this.minimized = false;
  });
  minimize = vi.fn(() => {
    this.minimized = true;
  });
  maximize = vi.fn(() => {
    this.maximized = true;
    this.bounds = { x: -8, y: -8, width: 1936, height: 1056 };
    this.emit('maximize');
    this.emit('resize');
  });
  unmaximize = vi.fn(() => {
    this.maximized = false;
    this.bounds = { ...this.normalBounds };
    this.emit('unmaximize');
    this.emit('resize');
  });
  setTitle = vi.fn<(title: string) => void>();
  setTitleBarOverlay = vi.fn(() => {});
  loadURL = vi.fn(async () => {});
  loadFile = vi.fn<(filePath: string, options?: Electron.LoadFileOptions) => Promise<void>>(async () => {
    const error = MockBrowserWindow.nextLoadFileError;
    MockBrowserWindow.nextLoadFileError = undefined;
    if (error) throw error;
  });

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
    const x = typeof options.x === 'number' ? options.x : 100;
    const y = typeof options.y === 'number' ? options.y : 80;
    const width = typeof options.width === 'number' ? options.width : 900;
    const height = typeof options.height === 'number' ? options.height : 640;
    this.bounds = { x, y, width, height };
    this.normalBounds = { x, y, width, height };
    const id = MockBrowserWindow.instances.length + 100;
    this.webContents = Object.assign(new EventEmitter(), {
      id,
      isDestroyed: () => this.destroyed,
      send: vi.fn(),
    });
    MockBrowserWindow.instances.push(this);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isMaximized(): boolean {
    return this.maximized;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  getBounds(): WindowBounds {
    return { ...this.bounds };
  }

  getNormalBounds(): WindowBounds {
    return { ...this.normalBounds };
  }

  setNormalAndCurrentBounds(normal: WindowBounds, current?: WindowBounds): void {
    this.normalBounds = { ...normal };
    this.bounds = { ...(current ?? normal) };
  }

  setMaximizedState(maximized: boolean, maximizedFrame?: WindowBounds): void {
    this.maximized = maximized;
    if (maximized) {
      this.bounds = { ...(maximizedFrame ?? { x: -8, y: -8, width: 1936, height: 1056 }) };
    } else {
      this.bounds = { ...this.normalBounds };
    }
  }

  setMinimizedState(minimized: boolean, windowsTaskbarHide = true): void {
    this.minimized = minimized;
    if (minimized && windowsTaskbarHide) {
      // 模拟 Windows 最小化时 isMaximized 暂时变 false 且 getBounds 返回 (-32000, -32000)
      this.maximized = false;
      this.bounds = { x: -32000, y: -32000, width: 160, height: 28 };
    }
  }

  close(): void {
    let prevented = false;
    const event = {
      get defaultPrevented() {
        return prevented;
      },
      preventDefault() {
        prevented = true;
      },
    };
    this.emit('close', event);
    if (prevented) return;
    this.destroyed = true;
    this.emit('closed');
  }
}

const mockDisplaysState: {
  displays: MockDisplay[];
  primaryIndex: number;
} = {
  displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  primaryIndex: 0,
};

const chooseDetachedClose = vi.fn(() => 1);

function intersectionArea(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

const mockScreen = {
  getAllDisplays: vi.fn(() => mockDisplaysState.displays),
  getPrimaryDisplay: vi.fn(
    () => mockDisplaysState.displays[mockDisplaysState.primaryIndex] ?? mockDisplaysState.displays[0]!,
  ),
  getDisplayMatching: vi.fn((rect: { x: number; y: number; width: number; height: number }) => {
    let best = mockDisplaysState.displays[mockDisplaysState.primaryIndex] ?? mockDisplaysState.displays[0]!;
    let bestArea = 0;
    for (const d of mockDisplaysState.displays) {
      const area = intersectionArea(rect, d.workArea);
      if (area > bestArea) {
        bestArea = area;
        best = d;
      }
    }
    return best;
  }),
};

const { registerDesktopIpc } = vi.hoisted(() => ({ registerDesktopIpc: vi.fn() }));

vi.mock('electron', () => ({
  BrowserWindow: MockBrowserWindow,
  screen: mockScreen,
  ipcMain: {},
  app: { getLocale: () => 'zh-CN' },
  dialog: {
    showMessageBoxSync: chooseDetachedClose,
  },
}));
vi.mock('../../src/host/ipc-router.js', () => ({ registerDesktopIpcHandlers: registerDesktopIpc }));
vi.mock('../../src/host/ipc/hardware.js', () => ({ HardwareMonitor: class { setEnabled() {} } }));

const {
  captureWindowState,
  clampBoundsToWorkArea,
  resolveDefaultWindowSize,
} = await import('../../src/main/window-bounds.js');
const {
  WorkbenchLayoutStore,
  normalizeWorkbenchLayout,
} = await import('../../src/main/workbench-layout-store.js');
const { WorkbenchWindowRegistry } = await import('../../src/main/window-registry.js');
const { registerDesktopHostActions } = await import('../../src/main/desktop-host-actions.js');

describe('布局净化与最大化标志持久化', () => {
  test('normalizeWorkbenchLayout 严格按 === true 收敛 mainMaximized 与 detached.maximized', () => {
    const normalized = normalizeWorkbenchLayout({
      mainBounds: { x: 40, y: 50, width: 1200, height: 800 },
      mainMaximized: true,
      main: {
        open: true,
        tabs: [
          {
            id: 'tab_t1',
            kind: 'terminal',
            pane: 'primary',
            title: '终端',
            detachedWindowId: 'win_d1111',
          },
          {
            id: 'tab_t2',
            kind: 'editor',
            pane: 'primary',
            title: 'a.ts',
            detachedWindowId: 'win_d2222',
          },
        ],
      },
      detached: [
        {
          windowId: 'win_d1111',
          tabId: 'tab_t1',
          sessionId: 's1',
          bounds: { x: 100, y: 100, width: 900, height: 640 },
          maximized: true,
        },
        {
          windowId: 'win_d2222',
          tabId: 'tab_t2',
          sessionId: 's1',
          bounds: { x: 120, y: 120, width: 900, height: 640 },
          maximized: 'false',
        },
      ],
    });

    assert.equal(normalized.mainMaximized, true);
    assert.deepEqual(normalized.mainBounds, { x: 40, y: 50, width: 1200, height: 800 });
    assert.equal(normalized.detached[0]?.maximized, true);
    assert.equal(normalized.detached[1]?.maximized, false);

    const invalidFlag = normalizeWorkbenchLayout({
      mainMaximized: 'true',
      main: { tabs: [] },
      detached: [],
    });
    assert.equal(invalidFlag.mainMaximized, false);
  });

  test('WorkbenchLayoutStore 落盘与重载完整保留 mainMaximized 与 detached.maximized', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-win-restore-'));
    const filePath = path.join(dir, 'workbench-layout.json');
    try {
      const store = new WorkbenchLayoutStore({
        filePath,
        newTabId: () => 'tab_term_1',
        newWindowId: () => 'win_detach01',
      });
      store.load();
      store.apply({
        type: 'add-tab',
        input: { kind: 'terminal', pane: 'primary', title: '终端' },
      });
      const detached = store.apply({
        type: 'detach',
        tabId: 'tab_term_1',
        sessionId: 's1',
        bounds: { x: 80, y: 90, width: 880, height: 620 },
      });
      assert.equal(detached.snapshot.detached[0]?.maximized, false);

      store.setMainWindowState({ x: 50, y: 60, width: 1280, height: 820 }, true);
      store.setDetachedBounds('win_detach01', { x: 120, y: 100, width: 920, height: 660 }, true);
      store.flush();

      const reloaded = new WorkbenchLayoutStore({ filePath }).load();
      assert.deepEqual(reloaded.mainBounds, { x: 50, y: 60, width: 1280, height: 820 });
      assert.equal(reloaded.mainMaximized, true);
      assert.deepEqual(reloaded.detached[0]?.bounds, {
        x: 120,
        y: 100,
        width: 920,
        height: 660,
      });
      assert.equal(reloaded.detached[0]?.maximized, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('窗口状态采集（captureWindowState）', () => {
  test('最大化时使用 getNormalBounds() 保留正常态尺寸，不拿全屏外框覆盖', () => {
    const win = new MockBrowserWindow({ x: 120, y: 90, width: 1200, height: 780 });
    win.setMaximizedState(true, { x: -8, y: -8, width: 1936, height: 1056 });

    const state = captureWindowState(win, false);
    assert.deepEqual(state, {
      bounds: { x: 120, y: 90, width: 1200, height: 780 },
      maximized: true,
    });
  });

  test('最小化时采信 getNormalBounds() 并沿用最小化前的最大化标志，避免 (-32000, -32000) 污染', () => {
    const win = new MockBrowserWindow({ x: 140, y: 100, width: 1100, height: 740 });
    win.setMinimizedState(true, true);

    assert.deepEqual(captureWindowState(win, true), {
      bounds: { x: 140, y: 100, width: 1100, height: 740 },
      maximized: true,
    });
    assert.deepEqual(captureWindowState(win, false), {
      bounds: { x: 140, y: 100, width: 1100, height: 740 },
      maximized: false,
    });

    // 若无 getNormalBounds 且 getBounds 返回 -32000，应拒绝覆盖已有位置
    const degraded = {
      isDestroyed: () => false,
      isMaximized: () => false,
      isMinimized: () => true,
      getBounds: () => ({ x: -32000, y: -32000, width: 160, height: 28 }),
    };
    assert.equal(captureWindowState(degraded, true), null);
  });

  test('已销毁窗口返回 null', () => {
    const win = new MockBrowserWindow({ x: 100, y: 100, width: 1000, height: 700 });
    win.close();
    assert.equal(captureWindowState(win, false), null);
  });
});

describe('跨显示器与 DPI 工作区钳位（clampBoundsToWorkArea）', () => {
  beforeEach(() => {
    mockDisplaysState.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
    mockDisplaysState.primaryIndex = 0;
    mockScreen.getAllDisplays.mockClear();
    mockScreen.getPrimaryDisplay.mockClear();
    mockScreen.getDisplayMatching.mockClear();
  });

  test('工作区内合法坐标保持原样，副屏负坐标不误伤', () => {
    mockDisplaysState.displays = [
      { workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
      { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    ];
    mockDisplaysState.primaryIndex = 1;

    const onLeftMonitor = clampBoundsToWorkArea(
      { x: -1700, y: 60, width: 1200, height: 800 },
      mockScreen,
    );
    assert.deepEqual(onLeftMonitor, { x: -1700, y: 60, width: 1200, height: 800 });
    assert.equal(mockScreen.getDisplayMatching.mock.calls.length, 1);
  });

  test('外接屏断开后坐标完全落在屏幕外：缩放到主屏工作区并居中', () => {
    mockDisplaysState.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
    const clamped = clampBoundsToWorkArea(
      { x: 2400, y: 120, width: 1200, height: 800 },
      mockScreen,
    );
    assert.deepEqual(clamped, { x: 360, y: 120, width: 1200, height: 800 });

    // 外接 4K 大屏曾保存 2400x1400 窗口，断屏后缩回主屏工作区以内
    const oversized = clampBoundsToWorkArea(
      { x: -2400, y: 0, width: 2400, height: 1400 },
      mockScreen,
    );
    assert.deepEqual(oversized, { x: 0, y: 0, width: 1920, height: 1040 });
  });

  test('DPI 缩放切换导致工作区缩小时：限制宽高不超过工作区并拉回溢出边缘', () => {
    // 例如 1920x1080 切到 150% 缩放后，逻辑工作区变成 1280x680
    mockDisplaysState.displays = [{ workArea: { x: 0, y: 0, width: 1280, height: 680 } }];
    const clamped = clampBoundsToWorkArea(
      { x: 300, y: 200, width: 1400, height: 900 },
      mockScreen,
    );
    assert.deepEqual(clamped, { x: 0, y: 0, width: 1280, height: 680 });

    const partialOverflow = clampBoundsToWorkArea(
      { x: 480, y: 240, width: 1000, height: 600 },
      mockScreen,
    );
    assert.deepEqual(partialOverflow, { x: 280, y: 80, width: 1000, height: 600 });
  });

  test('标题栏越过工作区顶部或顶部任务栏时强制拉回 workArea.y 以下', () => {
    mockDisplaysState.displays = [{ workArea: { x: 40, y: 48, width: 1880, height: 992 } }];
    const offTop = clampBoundsToWorkArea(
      { x: 10, y: -40, width: 1000, height: 700 },
      mockScreen,
    );
    assert.deepEqual(offTop, { x: 40, y: 48, width: 1000, height: 700 });
  });

  test('仅有边缘搭在屏幕上（如右屏断开仅剩 20px 重叠）时整体拉回工作区内', () => {
    const edgeOverlap = clampBoundsToWorkArea(
      { x: 1900, y: 100, width: 1000, height: 700 },
      mockScreen,
    );
    assert.deepEqual(edgeOverlap, { x: 920, y: 100, width: 1000, height: 700 });
  });

  test('resolveDefaultWindowSize 在小屏高 DPI 下限制默认尺寸不越界', () => {
    mockDisplaysState.displays = [{ workArea: { x: 0, y: 0, width: 1280, height: 680 } }];
    assert.deepEqual(resolveDefaultWindowSize(1280, 820, mockScreen), {
      width: 1280,
      height: 680,
    });
  });
});

describe('WorkbenchWindowRegistry 窗口恢复与关闭落盘集成', () => {
  let tempDir = '';

  beforeEach(() => {
    MockBrowserWindow.instances = [];
    mockDisplaysState.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
    mockDisplaysState.primaryIndex = 0;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-reg-restore-'));
  });

  afterEach(() => {
    setActiveLocale('zh-CN');
    vi.useRealTimers();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('主窗在 close 事件同步记录正常态 bounds 与 mainMaximized 并立即 flush 落盘', () => {
    const filePath = path.join(tempDir, 'workbench-layout.json');
    const store = new WorkbenchLayoutStore({ filePath });
    store.load();

    const registry = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
    });

    const mainWin = new MockBrowserWindow({ x: 150, y: 110, width: 1180, height: 760 });
    registry.attachMainWindow(mainWin as unknown as Electron.BrowserWindow);

    // 刚最大化尚未等到 400ms 防抖到期就立刻关窗
    mainWin.setMaximizedState(true, { x: -8, y: -8, width: 1936, height: 1056 });
    mainWin.emit('maximize');

    // close 触发瞬间即写盘，不等 closed（closed 时 win.isDestroyed() 为 true）
    let fileExistsAtClose = false;
    mainWin.on('closed', () => {
      // 若在 close 时已同步写盘，closed 阶段即使尚未调用 beginShutdown 也已真落盘
      fileExistsAtClose = fs.existsSync(filePath);
    });

    mainWin.close();
    assert.equal(fileExistsAtClose, true, 'close 事件期间必须已同步 flush 落盘');

    // 再模拟关闭后 index.ts 调用 beginShutdown()，不应因主窗已销毁而抹掉或覆盖记录
    registry.beginShutdown();

    const reloaded = new WorkbenchLayoutStore({ filePath }).load();
    assert.deepEqual(reloaded.mainBounds, { x: 150, y: 110, width: 1180, height: 760 });
    assert.equal(reloaded.mainMaximized, true);
  });

  test('maximize / unmaximize / resize / move 事件按 400ms 防抖保存最新状态', () => {
    vi.useFakeTimers();
    const filePath = path.join(tempDir, 'workbench-layout.json');
    const store = new WorkbenchLayoutStore({ filePath });
    store.load();

    const registry = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
    });

    const mainWin = new MockBrowserWindow({ x: 100, y: 80, width: 1280, height: 820 });
    registry.attachMainWindow(mainWin as unknown as Electron.BrowserWindow);

    // 1. 拖动 resize 到新正常态尺寸
    mainWin.setNormalAndCurrentBounds({ x: 210, y: 140, width: 1360, height: 860 });
    mainWin.emit('resize');
    vi.advanceTimersByTime(450);
    assert.deepEqual(store.getMainBounds(), { x: 210, y: 140, width: 1360, height: 860 });
    assert.equal(store.getMainMaximized(), false);

    // 2. 最大化后必须保留正常态尺寸并置 mainMaximized = true
    mainWin.maximize();
    vi.advanceTimersByTime(450);
    assert.deepEqual(store.getMainBounds(), { x: 210, y: 140, width: 1360, height: 860 });
    assert.equal(store.getMainMaximized(), true);

    // 3. 最大化状态下最小化并关窗（模拟 Windows 最小化后点任务栏关闭）仍保留 mainMaximized = true
    mainWin.setMinimizedState(true, true);
    mainWin.close();
    const reloadedAfterMinClose = new WorkbenchLayoutStore({ filePath }).load();
    assert.deepEqual(reloadedAfterMinClose.mainBounds, {
      x: 210,
      y: 140,
      width: 1360,
      height: 860,
    });
    assert.equal(reloadedAfterMinClose.mainMaximized, true);
  });

  test('拖出子窗恢复：越界坐标先钳位、正常态创建并在 ready-to-show 还原最大化；关闭时同步保存', () => {
    const filePath = path.join(tempDir, 'workbench-layout.json');
    // 预先落盘两个拖出子窗：一个最大化且坐标在已拔掉的外接屏，一个非最大化且仅部分溢出工作区
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        savedAt: new Date().toISOString(),
        layout: {
          revision: 1,
          mainBounds: { x: 100, y: 80, width: 1280, height: 820 },
          mainMaximized: false,
          main: {
            open: true,
            fullscreen: false,
            split: false,
            sessionId: 's1',
            activePrimaryTabId: null,
            activeSecondaryTabId: null,
            tabs: [
              {
                id: 'tab_1',
                kind: 'terminal',
                title: '终端 1',
                pane: 'primary',
                selectedFilePath: null,
                selectedTurnId: null,
                sessionId: 's1',
                ptyId: null,
                dirty: false,
                detachedWindowId: 'win_d1111',
              },
              {
                id: 'tab_2',
                kind: 'editor',
                title: 'a.ts',
                pane: 'primary',
                selectedFilePath: null,
                selectedTurnId: null,
                sessionId: 's1',
                ptyId: null,
                dirty: false,
                detachedWindowId: 'win_d2222',
              },
            ],
          },
          detached: [
            {
              windowId: 'win_d1111',
              tabId: 'tab_1',
              sessionId: 's1',
              bounds: { x: 2600, y: 100, width: 1000, height: 700 },
              maximized: true,
            },
            {
              windowId: 'win_d2222',
              tabId: 'tab_2',
              sessionId: 's1',
              bounds: { x: 1200, y: -30, width: 900, height: 640 },
              maximized: false,
            },
          ],
        },
      }),
      'utf8',
    );

    const store = new WorkbenchLayoutStore({ filePath });
    store.load();
    const registry = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
    });

    const mainWin = new MockBrowserWindow({ x: 100, y: 80, width: 1280, height: 820 });
    registry.attachMainWindow(mainWin as unknown as Electron.BrowserWindow);
    setActiveLocale('en-US');
    registry.restoreDetachedWindows();

    // instances[0] 是 mainWin，[1] 是 win_d1111，[2] 是 win_d2222
    const w1 = MockBrowserWindow.instances[1]!;
    const w2 = MockBrowserWindow.instances[2]!;
    assert.equal(w1.options.title, 'Mile90 · Workbench');
    assert.equal(w1.loadFile.mock.calls[0]?.[1]?.query?.locale, 'en-US');

    setActiveLocale('zh-CN');
    registry.notifyLocaleChanged('zh-CN');
    assert.deepEqual(mainWin.setTitle.mock.calls, [['九十里路']]);
    for (const win of [w1, w2]) {
      assert.deepEqual(win.setTitle.mock.calls, [['九十里路 · 工作台']]);
    }
    for (const win of [mainWin, w1, w2]) {
      assert.deepEqual(win.webContents.send.mock.calls, [[IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, 'zh-CN']]);
    }

    // 1. 断屏位置已居中到主屏工作区，以正常态创建
    assert.deepEqual(w1.getBounds(), { x: 460, y: 170, width: 1000, height: 700 });
    assert.equal(w1.maximize.mock.calls.length, 0);
    w1.emit('ready-to-show');
    assert.equal(w1.show.mock.calls.length, 1);
    assert.equal(w1.maximize.mock.calls.length, 1);
    assert.equal(w1.isMaximized(), true);

    // 2. 顶部越界坐标 y=-30 已被拉回 y=0，且非最大化子窗不会调用 maximize()
    assert.deepEqual(w2.getBounds(), { x: 1020, y: 0, width: 900, height: 640 });
    w2.emit('ready-to-show');
    assert.equal(w2.show.mock.calls.length, 1);
    assert.equal(w2.maximize.mock.calls.length, 0);

    // 3. 主窗关闭时，所有子窗的状态（正常态 bounds + maximized）同步落盘
    registry.dispatch({ type: 'set-tab-dirty', tabId: 'tab_2', dirty: true }, { windowId: 'main', role: 'main' });
    chooseDetachedClose.mockReturnValueOnce(0);
    assert.equal(registry.beginShutdown(), false);
    assert.equal(registry.getAuthorizedWebContents().length, 3);
    mainWin.close();
    assert.equal(registry.beginShutdown(), true);

    const afterClose = new WorkbenchLayoutStore({ filePath }).load();
    assert.deepEqual(afterClose.detached[0]?.bounds, { x: 460, y: 170, width: 1000, height: 700 });
    assert.equal(afterClose.detached[0]?.maximized, true);
    assert.deepEqual(afterClose.detached[1]?.bounds, { x: 1020, y: 0, width: 900, height: 640 });
    assert.equal(afterClose.detached[1]?.maximized, false);
  });
});

describe('独立会话窗关闭与主进程清理', () => {
  let tempDir = '';

  const createRegistry = (active = true) => {
    const filePath = path.join(tempDir, 'workbench-layout.json');
    const store = new WorkbenchLayoutStore({ filePath });
    store.load();
    const reattached: string[] = [];
    const registry = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
      isMainSession: () => active,
      reattachConversation: (sessionId: string) => { reattached.push(sessionId); },
    });
    registry.attachMainWindow(new MockBrowserWindow({ x: 100, y: 80, width: 1280, height: 820 }) as unknown as Electron.BrowserWindow);
    return { registry, reattached };
  };

  beforeEach(() => {
    MockBrowserWindow.instances = [];
    mockDisplaysState.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
    mockDisplaysState.primaryIndex = 0;
    chooseDetachedClose.mockReturnValue(1);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-conv-window-'));
  });

  afterEach(() => {
    setActiveLocale('zh-CN');
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function openConversation(registry: InstanceType<typeof WorkbenchWindowRegistry>, sessionId = 'sess_active') {
    const snapshot = registry.dispatch(
      { type: 'detach-conversation', sessionId, bounds: null },
      { windowId: 'main', role: 'main' },
    );
    const windowId = snapshot.conversationWindows?.[sessionId];
    assert.ok(windowId);
    return { windowId, win: MockBrowserWindow.instances.at(-1)! };
  }

  function assertNoRestart() {
    const { registry } = createRegistry();
    assert.deepEqual(registry.getSnapshot().detachedConversations, []);
    const count = MockBrowserWindow.instances.length;
    registry.restoreDetachedWindows();
    assert.equal(MockBrowserWindow.instances.length, count);
  }

  test('退出保留移动缩放后的普通边界，重启钳位、恢复最大化并立即暴露窗口归属', () => {
    const { registry } = createRegistry();
    const { win, windowId } = openConversation(registry);
    const bounds = { x: 1660, y: 950, width: 820, height: 630 };
    win.setNormalAndCurrentBounds(bounds);
    win.emit('move');
    win.emit('resize');
    win.maximize();
    assert.equal(registry.beginShutdown(), true);
    win.close();
    const { registry: next } = createRegistry();
    assert.deepEqual(next.getSnapshot().detachedConversations,
      [{ windowId, sessionId: 'sess_active', bounds, maximized: true }]);
    const count = MockBrowserWindow.instances.length;
    next.restoreDetachedWindows();
    next.restoreDetachedWindows();
    assert.equal(MockBrowserWindow.instances.length, count + 1);
    assert.deepEqual(next.getSnapshot().conversationWindows, { sess_active: windowId });
    const restored = MockBrowserWindow.instances.at(-1)!;
    assert.deepEqual(restored.getBounds(), { ...bounds, x: 1100, y: 410 });
    restored.emit('ready-to-show');
    assert.equal(restored.isMaximized(), true);
    next.beginShutdown();
  });

  test('多窗还原后重复拖出只聚焦，关闭其中一窗保留其余会话', () => {
    const { registry } = createRegistry();
    const first = openConversation(registry, 'first');
    const second = openConversation(registry, 'second');
    registry.beginShutdown();
    const { registry: next } = createRegistry();
    next.restoreDetachedWindows();
    assert.deepEqual(next.getSnapshot().conversationWindows, { first: first.windowId, second: second.windowId });
    const count = MockBrowserWindow.instances.length;
    openConversation(next, 'second');
    assert.equal(MockBrowserWindow.instances.length, count);
    assert.equal(MockBrowserWindow.instances.at(-1)?.focus.mock.calls.length, 1);
    next.closeConversationWindow('first');
    assert.deepEqual(next.getSnapshot().conversationWindows, { second: second.windowId });
    const after = createRegistry().registry.getSnapshot();
    assert.deepEqual(after.detachedConversations?.map(item => item.sessionId), ['second']);
  });

  test('读盘后会话失效，恢复时零建窗并立即清除磁盘记录', () => {
    const { registry } = createRegistry();
    openConversation(registry);
    registry.beginShutdown();
    const { registry: next } = createRegistry(false);
    assert.equal(next.getSnapshot().detachedConversations?.length, 1);
    const count = MockBrowserWindow.instances.length;
    next.restoreDetachedWindows();
    assert.equal(MockBrowserWindow.instances.length, count);
    assert.deepEqual(next.getSnapshot().conversationWindows, {});
    assertNoRestart();
  });

  test.each([true, false])('删除或归档清除持久记录，窗口仍存活 %s', (live) => {
    const { registry } = createRegistry();
    const { win } = openConversation(registry);
    registry.flush();
    if (!live) {
      registry.beginShutdown();
      win.close();
    }
    const target = live ? registry : createRegistry().registry;
    assert.equal(target.getSnapshot().detachedConversations?.length, 1);
    const before = target.getSnapshot().revision;
    target.closeConversationWindow('sess_active');
    assert.ok(target.getSnapshot().revision > before);
    if (live) assert.equal(win.isDestroyed(), true);
    assertNoRestart();
  });

  test('单条和批量归档关闭对应独立窗，取消归档不触发清理', async () => {
    const { MutableClock, createIsolatedTestContext } = await import('../core/test-helpers.js');
    const { SessionService } = await import('../../src/core/session-service.js');
    const { SqliteStorage } = await import('../../src/core/sqlite-storage.js');
    const ctx = createIsolatedTestContext('jsll-archive-window-');
    const clock = new MutableClock();
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
    });
    try {
      const service = new SessionService({ storage, clock, processId: 'proc_archive' });
      const { registry } = createRegistry();
      const cleanup = vi.fn((id: string) => { registry.closeConversationWindow(id); });
      service.setSessionArchivedCleanup(cleanup);
      const create = (title: string) => service.createSession({
        title, workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
      }).id;
      const one = create('单条');
      const two = create('批量');
      const first = openConversation(registry, one);
      const second = openConversation(registry, two);
      service.setSessionArchived({ sessionId: one, archived: true });
      assert.equal(first.win.isDestroyed(), true);
      assert.equal(second.win.isDestroyed(), false);
      service.setSessionArchived({ sessionId: one, archived: false });
      assert.deepEqual(service.batchSetSessionArchived({ sessionIds: [two], archived: true }).updatedIds, [two]);
      assert.equal(second.win.isDestroyed(), true);
      assert.deepEqual(cleanup.mock.calls, [[one], [two]]);
      assertNoRestart();
    } finally {
      storage.close();
      ctx.cleanup();
    }
  });

  test('渲染层落盘后以自身身份请求关闭：窗口真正销毁且 conversationWindows 清理', () => {
    const { registry, reattached } = createRegistry();
    const snapshot = registry.dispatch(
      { type: 'detach-conversation', sessionId: 'sess_conv', bounds: null },
      { windowId: 'main', role: 'main' },
    );
    const windowId = snapshot.conversationWindows?.sess_conv;
    assert.ok(windowId, '独立会话窗必须登记在 conversationWindows');
    const win = MockBrowserWindow.instances.at(-1)!;
    assert.equal(win.loadFile.mock.calls[0]?.[1]?.query?.jsllWindow, 'conversation');
    assert.equal(win.loadFile.mock.calls[0]?.[1]?.query?.windowId, windowId);

    // 首次原生关窗必须被拦下，把草稿落盘的责任交回渲染层。
    win.close();
    assert.equal(win.isDestroyed(), false);
    assert.ok(win.webContents.send.mock.calls.some(call =>
      call[0] === IPC_CHANNELS.WORKBENCH_CONVERSATION_CLOSE_REQUESTED && call[1] === false));

    registry.dispatch({ type: 'reattach', windowId, closeOnly: true }, { windowId, role: 'detached' });
    assert.equal(win.isDestroyed(), true, '渲染层确认后窗口必须真正销毁');
    assert.deepEqual(registry.getSnapshot().conversationWindows ?? {}, {});
    assert.deepEqual(reattached, [], '仅关闭不把会话交回主窗');
    assertNoRestart();
  });

  test('回嵌请求在窗口销毁后把会话交回主窗', () => {
    const { registry, reattached } = createRegistry();
    const snapshot = registry.dispatch(
      { type: 'detach-conversation', sessionId: 'sess_back', bounds: null },
      { windowId: 'main', role: 'main' },
    );
    const windowId = snapshot.conversationWindows?.sess_back;
    assert.ok(windowId, '独立会话窗必须登记在 conversationWindows');
    const win = MockBrowserWindow.instances.at(-1)!;
    registry.dispatch({ type: 'reattach', windowId }, { windowId, role: 'detached' });
    assert.equal(win.isDestroyed(), true);
    assert.deepEqual(registry.getSnapshot().conversationWindows ?? {}, {});
    assert.deepEqual(reattached, ['sess_back']);
    assertNoRestart();
  });

  test('Electron 页面加载拒绝时直接关闭，释放会话归属并返回主窗', async () => {
    const { registry, reattached } = createRegistry();
    MockBrowserWindow.nextLoadFileError = new Error('fixture: Electron loadFile rejected');
    const snapshot = registry.dispatch(
      { type: 'detach-conversation', sessionId: 'sess_stuck', bounds: null },
      { windowId: 'main', role: 'main' },
    );
    const windowId = snapshot.conversationWindows?.sess_stuck;
    assert.ok(windowId, '独立会话窗必须登记在 conversationWindows');
    const win = MockBrowserWindow.instances.at(-1)!;
    assert.equal(win.isDestroyed(), false, '拒绝回调执行前窗口仍存在');
    await Promise.resolve();
    assert.equal(win.isDestroyed(), true, '未激活渲染层的窗口也能关闭');
    assert.deepEqual(registry.getSnapshot().conversationWindows ?? {}, {});
    assert.deepEqual(reattached, ['sess_stuck']);
    assertNoRestart();
    assert.equal(
      win.webContents.send.mock.calls.filter(call => call[0] === IPC_CHANNELS.WORKBENCH_CONVERSATION_CLOSE_REQUESTED).length,
      0,
      '不得再把关闭请求弹回渲染层造成死循环',
    );
  });

  test('独立会话窗载入后进程崩溃，释放宿主归属并把会话交回主窗', async () => {
    const { registry, reattached } = createRegistry();
    const snapshot = registry.dispatch(
      { type: 'detach-conversation', sessionId: 'sess_crashed', bounds: null },
      { windowId: 'main', role: 'main' },
    );
    assert.ok(snapshot.conversationWindows?.sess_crashed);
    const win = MockBrowserWindow.instances.at(-1)!;
    await Promise.resolve();
    assert.equal(win.isDestroyed(), false);
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    assert.equal(win.isDestroyed(), true);
    assert.deepEqual(registry.getSnapshot().conversationWindows, {});
    assert.deepEqual(reattached, ['sess_crashed']);
    assertNoRestart();
  });

  test('loadFile 同步抛错与异步拒绝同样走失败收敛：清持久记录、销毁窗口并回嵌', async () => {
    const filePath = path.join(tempDir, 'workbench-layout.json');
    const store = new WorkbenchLayoutStore({ filePath });
    store.load();
    const reattached: string[] = [];
    const registry = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
      isMainSession: () => true,
      reattachConversation: (sessionId: string) => { reattached.push(sessionId); },
      hardenWindow: (win) => {
        (win as unknown as MockBrowserWindow).loadFile =
          vi.fn<(filePath: string, options?: Electron.LoadFileOptions) => Promise<void>>(() => {
            throw new Error('sync loadFile failure');
          });
      },
    });
    registry.attachMainWindow(new MockBrowserWindow({ x: 100, y: 80, width: 1280, height: 820 }) as unknown as Electron.BrowserWindow);

    const snapshot = registry.dispatch(
      { type: 'detach-conversation', sessionId: 'sess_sync_fail', bounds: null },
      { windowId: 'main', role: 'main' },
    );
    assert.ok(snapshot.conversationWindows?.sess_sync_fail);
    await vi.waitFor(() => {
      assert.deepEqual(store.getSnapshot().detachedConversations, []);
    });
    const child = MockBrowserWindow.instances.at(-1)!;
    assert.equal(child.isDestroyed(), true);
    assert.deepEqual(reattached, ['sess_sync_fail']);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(filePath, 'utf8')).layout.detachedConversations,
      [],
    );
  });

  test('恢复时单个对话窗建窗同步异常不阻断其余窗口，坏记录落盘清除且好记录保留', () => {
    const { registry } = createRegistry();
    openConversation(registry, 's_bad');
    const good = openConversation(registry, 's_good');
    registry.beginShutdown();

    const filePath = path.join(tempDir, 'workbench-layout.json');
    const store = new WorkbenchLayoutStore({ filePath });
    store.load();
    let hardened = 0;
    const next = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
      isMainSession: () => true,
      hardenWindow: () => {
        hardened++;
        if (hardened === 1) throw new Error('harden sync failure');
      },
    });
    const count = MockBrowserWindow.instances.length;
    next.restoreDetachedWindows();
    const created = MockBrowserWindow.instances.slice(count);
    assert.equal(created.length, 2);
    assert.equal(created.filter(win => !win.isDestroyed()).length, 1);
    assert.equal(created[0]?.isDestroyed(), true);
    assert.equal(created[1]?.isDestroyed(), false);
    assert.deepEqual(next.getSnapshot().conversationWindows, { s_good: good.windowId });
    assert.deepEqual(next.getSnapshot().detachedConversations?.map(item => item.sessionId), ['s_good']);
    const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8')).layout.detachedConversations;
    assert.deepEqual(persisted.map((item: { sessionId: string }) => item.sessionId), ['s_good']);
    next.beginShutdown();
  });

  test('恢复准入与手动拖出同为 fail-closed：未配置 isMainSession 时不建窗并清除持久记录', () => {
    const { registry } = createRegistry();
    openConversation(registry, 'sess_closed_guard');
    registry.beginShutdown();

    const store = new WorkbenchLayoutStore({ filePath: path.join(tempDir, 'workbench-layout.json') });
    store.load();
    const next = new WorkbenchWindowRegistry({
      layoutStore: store,
      rendererHtmlPath: '/tmp/renderer/index.html',
      preloadPath: '/tmp/preload/index.cjs',
    });
    assert.throws(() => next.dispatch(
      { type: 'detach-conversation', sessionId: 'sess_closed_guard', bounds: null },
      { windowId: 'main', role: 'main' },
    ));
    const count = MockBrowserWindow.instances.length;
    next.restoreDetachedWindows();
    assert.equal(MockBrowserWindow.instances.length, count);
    assert.deepEqual(next.getSnapshot().detachedConversations, []);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(tempDir, 'workbench-layout.json'), 'utf8')).layout.detachedConversations,
      [],
    );
  });

  test('底层窗口已销毁但 closed 未派发时不误报 conversationWindows，且能重新拖出', () => {
    const { registry } = createRegistry();
    const first = openConversation(registry, 'sess_dead');
    (first.win as unknown as { destroyed: boolean }).destroyed = true;
    assert.deepEqual(registry.getSnapshot().conversationWindows, {});

    const second = openConversation(registry, 'sess_dead');
    assert.notEqual(second.windowId, first.windowId);
    assert.deepEqual(registry.getSnapshot().conversationWindows, { sess_dead: second.windowId });
    registry.closeConversationWindow('sess_dead');
  });

  test('updateSettings 对副窗消费的设置字段广播副窗刷新，无关字段不滥发广播', async () => {
    const saved = { ...DEFAULT_HOST_APP_SETTINGS, locale: getLocale() };
    const notifyDetachedThemeSettingsChanged = vi.fn();
    const systemMock = {
      getSettings: () => saved,
      updateSettings: vi.fn(async (_runtime: unknown, patch: AppSettingsPatch) => ({ ...saved, ...patch })),
    };
    registerDesktopHostActions(
      { mainWindow: null, runtime: null, dragStager: null, appUpdater: null, isQuitting: false },
      {
        activeRuntime: { getSettings: () => saved, layout: { storageDir: tempDir } },
        system: systemMock,
        registry: { notifyDetachedThemeSettingsChanged, getAuthorizedWebContents: () => [] },
      } as unknown as Parameters<typeof registerDesktopHostActions>[1],
    );
    const { hostActions } = registerDesktopIpc.mock.calls.at(-1)?.[0] as {
      hostActions: { updateSettings: (patch: AppSettingsPatch) => Promise<unknown> };
    };
    const update = (patch: AppSettingsPatch) => hostActions.updateSettings(patch);

    await update({ theme: 'dark' });
    assert.equal(notifyDetachedThemeSettingsChanged.mock.calls.length, 1, '前提校准：已知外观字段确实触发广播');

    for (const patch of [
      { showHardwareStatusBar: true },
      { shortcutOverrides: { 'session.find': 'Ctrl+Shift+F' } },
      { browser: { ...DEFAULT_HOST_APP_SETTINGS.browser, htmlFileClickPreview: false } },
    ] satisfies AppSettingsPatch[]) {
      notifyDetachedThemeSettingsChanged.mockClear();
      await update(patch);
      assert.equal(notifyDetachedThemeSettingsChanged.mock.calls.length, 1, JSON.stringify(patch));
    }

    notifyDetachedThemeSettingsChanged.mockClear();
    await update({ openAtLogin: !saved.openAtLogin });
    assert.equal(notifyDetachedThemeSettingsChanged.mock.calls.length, 0, '无关字段不得滥发广播');
  });
});
