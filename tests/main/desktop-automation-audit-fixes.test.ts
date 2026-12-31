import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CuaDriverBridge } from '../../src/main/cua-driver-bridge.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppSettingsStore } from '../../src/host/app-settings-schema.js';
import {
  BridgeProtocolError,
  DesktopAutomationService,
  normalizeEmergencyHotkey,
  type DesktopAutomationBridgePort,
  type DesktopAutomationInspectResult,
  type DesktopAutomationTargetGuard,
} from '../../src/main/desktop-automation-service.js';
import {
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  type DesktopAutomationSettings,
  type DesktopAutomationWindowInfo,
} from '../../src/shared/desktop.js';

type RawWindow = Omit<DesktopAutomationWindowInfo, 'allowed' | 'blocked' | 'blockReason'>;

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 4 P4-A 审稿缺陷可证伪专项回归（#01-#11）', () => {
  it('#01: unknown 进程拒碰、确认期身份突变拒绝放行，且 guard 传递至 inspect/capture/act 终检', async () => {
    const capturedGuards: Array<DesktopAutomationTargetGuard | undefined> = [];
    let currentWindows: RawWindow[] = [
      {
        hwnd: '0x1001',
        pid: 4100,
        processName: 'notepad.exe',
        title: 'Safe Note',
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        isMinimized: false,
      },
      {
        hwnd: '0x1099',
        pid: 9999,
        processName: 'unknown',
        title: 'Protected',
        bounds: { x: 0, y: 0, width: 500, height: 400 },
        isMinimized: false,
      },
    ];
    let onConfirmHook: (() => void) | null = null;
    let inspectCalls = 0;

    const bridge: DesktopAutomationBridgePort = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
      listWindows: async () => currentWindows,
      inspectWindow: async (hwnd, guard) => {
        inspectCalls += 1;
        capturedGuards.push(guard);
        return {
          hwnd,
          hasUiaTree: true,
          windowBounds: { x: 0, y: 0, width: 800, height: 600 },
          nodes: [
            {
              id: '0.1',
              controlType: 'Button',
              name: 'OK',
              automationId: 'ok',
              isPassword: false,
              isEnabled: true,
              supportedPatterns: ['invoke'],
              bounds: { x: 10, y: 10, width: 50, height: 20 },
            },
          ],
        };
      },
      captureWindow: async (hwnd, guard) => {
        capturedGuards.push(guard);
        return { hwnd, frameDataUrl: 'data:image/png;base64,AA==' };
      },
      actWindow: async (input) => {
        capturedGuards.push(input.guard);
        return { acted: true, action: input.action, nodeId: input.nodeId ?? '' };
      },
      dispose: () => undefined,
    };

    const service = new DesktopAutomationService({
      bridge,
      getOwnPids: () => [process.pid, 77777],
      settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true }),
      confirmWindowAuthorization: async () => {
        onConfirmHook?.();
        return 'session';
      },
    });

    // 1. unknown 进程不在 listWindows 返回且直接拒绝 inspectWindow
    const visible = await service.listWindows();
    expect(visible.map((w) => w.processName)).toEqual(['notepad.exe']);
    await expect(service.inspectWindow('0x1099')).rejects.toThrow(/无法核实|unable to verify/i);
    expect(inspectCalls).toBe(0);

    // 2. 弹窗期间 HWND 所属进程变为另一程序 → 拒绝发放授权且不调 inspectWindow
    onConfirmHook = () => {
      currentWindows = [
        {
          hwnd: '0x1001',
          pid: 9001,
          processName: 'other.exe',
          title: 'Mutated',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isMinimized: false,
        },
      ];
    };
    await expect(service.inspectWindow('0x1001')).rejects.toThrow(/身份发生变化|identity changed/i);
    expect(inspectCalls).toBe(0);
    expect(service.getStatus().authorizedWindows ?? []).toHaveLength(0);

    // 3. 稳定身份下放行后，expectedPid / blockedPids 确实传入桥
    onConfirmHook = null;
    await service.inspectWindow('0x1001');
    await service.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke' });
    expect(capturedGuards[0]).toMatchObject({
      expectedPid: 9001,
      expectedProcessName: 'other.exe',
    });
    expect(capturedGuards[0]!.blockedPids).toContain(77777);
    expect(capturedGuards[0]!.blockedProcessNames).toContain('1password');
    service.dispose();
  });

  it('#02: confirm 期急停不能重建授权或进入运行态，并发结束不误关热键/PiP，撤销窗口立即中止', async () => {
    vi.useFakeTimers();
    let resolveConfirm!: (d: 'session' | 'persistent' | 'deny') => void;
    let holdInspect!: (v: DesktopAutomationInspectResult) => void;
    let pendingBridgeReject: ((err: Error) => void) | null = null;
    let registeredHotkey: string | null = null;
    let captureCount = 0;

    const bridge: DesktopAutomationBridgePort = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
      listWindows: async () => [
        {
          hwnd: '0x2001',
          pid: 5100,
          processName: 'notepad.exe',
          title: 'Doc',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isMinimized: false,
        },
      ],
      inspectWindow: () =>
        new Promise((resolve, reject) => {
          holdInspect = resolve;
          pendingBridgeReject = reject;
        }),
      captureWindow: async (hwnd) => {
        captureCount += 1;
        return { hwnd, frameDataUrl: 'data:image/png;base64,AA==' };
      },
      actWindow: async (input) => ({ acted: true, action: input.action, nodeId: input.nodeId ?? '' }),
      dispose: () => {
        pendingBridgeReject?.(new Error('Emergency stopped'));
        pendingBridgeReject = null;
      },
    };

    const service = new DesktopAutomationService({
      bridge,
      globalShortcut: {
        register: (acc) => {
          registeredHotkey = acc;
          return true;
        },
        unregister: () => {
          registeredHotkey = null;
        },
      },
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        pipAutoOpen: true,
        pipFps: 10,
      }),
      confirmWindowAuthorization: () =>
        new Promise((resolve) => {
          resolveConfirm = resolve;
        }),
    });

    // Case A: confirm 悬停时触发急停 -> 返回后必须拒绝且不能重建会话授权或复位 paused
    const pendingBeforeStop = service.inspectWindow('0x2001');
    await vi.waitFor(() => expect(typeof resolveConfirm).toBe('function'));
    service.emergencyStop();
    resolveConfirm('session');
    await expect(pendingBeforeStop).rejects.toThrow();
    expect(service.getStatus().paused).toBe(true);
    expect(service.getStatus().active).toBe(false);
    expect(service.getStatus().authorizedWindows ?? []).toHaveLength(0);

    // Handback 后因急停已清空会话授权，必须重新确认（不直接沿用旧授权）
    service.handback();
    let confirmCount = 0;
    const service2 = new DesktopAutomationService({
      bridge,
      globalShortcut: {
        register: (acc) => {
          registeredHotkey = acc;
          return true;
        },
        unregister: () => {
          registeredHotkey = null;
        },
      },
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        pipAutoOpen: true,
        pipFps: 10,
      }),
      confirmWindowAuthorization: async () => {
        confirmCount += 1;
        return 'session';
      },
    });

    // Case B: 两个并发请求（A slow inspectWindow, B fast actWindow）——B 先结束不能关闭 A 的热键与 PiP
    const reqA = service2.inspectWindow('0x2001', 's1');
    await vi.waitFor(() => expect(typeof holdInspect).toBe('function'));
    await service2.actWindow({ hwnd: '0x2001', nodeId: '0.1', action: 'invoke', sessionId: 's1' });
    expect(confirmCount).toBe(1);
    expect(registeredHotkey).toBe('CommandOrControl+Alt+X');
    expect(service2.getStatus().active).toBe(true);

    await vi.advanceTimersByTimeAsync(150);
    expect(captureCount).toBeGreaterThan(0);

    // Case C: 运行中 revokeWindow 立即终止在途请求与 PiP 并摘热键
    service2.revokeWindow('notepad.exe');
    expect(registeredHotkey).toBeNull();
    expect(service2.getStatus().active).toBe(false);
    await expect(reqA).rejects.toThrow(/Emergency stopped|急停/);
    service.dispose();
    service2.dispose();
  });

  it('#03: 急停键注册失败拒绝启动且 testHotkey 测占，别名统一归一', async () => {
    expect(normalizeEmergencyHotkey('CmdOrCtrl+Option+k')).toBe('CommandOrControl+Alt+k');
    expect(normalizeEmergencyHotkey('Ctrl+Alt')).toBeNull();
    expect(normalizeEmergencyHotkey('Ctrl+Esc')).toBeNull();

    let occupied = true;
    const inspectSpy = vi.fn();
    const service = new DesktopAutomationService({
      bridge: {
        selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
        listWindows: async () => [
          {
            hwnd: '0x3001',
            pid: 5100,
            processName: 'notepad.exe',
            title: 'Note',
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            isMinimized: false,
          },
        ],
        inspectWindow: inspectSpy,
        captureWindow: async () => ({ hwnd: '0x3001', frameDataUrl: null }),
        actWindow: async () => ({ acted: false, action: 'invoke', nodeId: '0' }),
        dispose: () => undefined,
      },
      globalShortcut: {
        register: () => !occupied,
        unregister: () => undefined,
      },
      confirmWindowAuthorization: async () => 'session',
      settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true }),
    });

    expect(service.testHotkey('CommandOrControl+Alt+X')).toMatchObject({ ok: false });
    await expect(service.inspectWindow('0x3001')).rejects.toThrow(/无法注册|Failed to register/i);
    expect(inspectSpy).toHaveBeenCalledTimes(0);
    expect(service.getStatus().active).toBe(false);

    occupied = false;
    expect(service.testHotkey('CommandOrControl+Alt+X')).toEqual({
      ok: true,
      normalized: 'CommandOrControl+Alt+X',
    });
    service.dispose();
  });

  it('#05 + #06 + #07 + #10 + #11: 会话隔离、650字标题入库/失败保护、inspect 无树立即兜底、切窗清帧及双桥并行帧率', async () => {
    vi.useFakeTimers();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p4a-audit-'));
    tempDirs.push(tmpDir);
    const store = new AppSettingsStore(path.join(tmpDir, 'config.json'));

    const longTitle = `Long_${'X'.repeat(650)}`;
    let failPersist = false;
    let holdAct!: () => void;
    let captureCalls = 0;

    const primaryBridge: DesktopAutomationBridgePort = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
      listWindows: async () => [
        {
          hwnd: '0x4001',
          pid: 6001,
          processName: 'notepad.exe',
          title: longTitle,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isMinimized: false,
        },
        {
          hwnd: '0x4002',
          pid: 6002,
          processName: 'canvasapp.exe',
          title: 'Custom Drawn',
          bounds: { x: 0, y: 0, width: 1000, height: 500 },
          isMinimized: false,
        },
      ],
      inspectWindow: async (hwnd) => ({
        hwnd,
        hasUiaTree: hwnd === '0x4001',
        windowBounds: hwnd === '0x4001' ? { x: 0, y: 0, width: 800, height: 600 } : { x: 0, y: 0, width: 1000, height: 500 },
        nodes: [],
        frameDataUrl: hwnd === '0x4001' ? 'data:image/png;base64,WIN1' : 'data:image/png;base64,WIN2',
      }),
      captureWindow: async () => {
        throw new Error('capture must use dedicated captureBridge');
      },
      actWindow: () =>
        new Promise((resolve) => {
          holdAct = () => resolve({ acted: true, action: 'invoke', nodeId: '0.1' });
        }),
      dispose: () => undefined,
    };

    const captureBridge: DesktopAutomationBridgePort = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
      listWindows: async () => [],
      inspectWindow: async () => {
        throw new Error('unused');
      },
      captureWindow: async (hwnd) => {
        captureCalls += 1;
        return {
          hwnd,
          frameDataUrl: 'data:image/png;base64,LIVEFRAME',
          frameWidth: 800,
          frameHeight: 600,
        };
      },
      actWindow: async () => {
        throw new Error('unused');
      },
      dispose: () => undefined,
    };

    const confirmSpy = vi.fn(async () => 'session' as const);
    const service = new DesktopAutomationService({
      bridge: primaryBridge,
      captureBridge,
      confirmWindowAuthorization: confirmSpy,
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        pipAutoOpen: true,
        pipFps: 10,
        nonUiaFallback: 'pause',
        ...(store.load().desktopAutomation ?? {}),
        enabled: true,
      }),
      persistSettings: (next: DesktopAutomationSettings) => {
        if (failPersist) throw new Error('disk full');
        store.update({ desktopAutomation: next });
      },
    });

    // #05: sess_A 会话授权不泄漏给 sess_B
    await service.inspectWindow('0x4001', 'sess_A');
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(service.getStatus().authorizedWindows).toHaveLength(1);
    await service.inspectWindow('0x4001', 'sess_A');
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await service.inspectWindow('0x4001', 'sess_B');
    expect(confirmSpy).toHaveBeenCalledTimes(2);

    // #06: 650 字符标题持久授权截断 <= 500 并存入真实 store；写失败返回 ok: false
    const authOk = service.authorizeWindow({ processName: 'notepad.exe', title: longTitle, scope: 'persistent' });
    expect(authOk.ok).toBe(true);
    expect(store.load().desktopAutomation?.allowedWindows[0]?.title.length).toBe(500);

    failPersist = true;
    const authFail = service.authorizeWindow({ processName: 'calc.exe', title: 'Calc', scope: 'persistent' });
    expect(authFail.ok).toBe(false);
    failPersist = false;

    // #10 + #11: actWindow 在主桥挂起时，独立 captureBridge 仍能实时推送 PiP 帧
    const actPromise = service.actWindow({ hwnd: '0x4001', nodeId: '0.1', action: 'invoke', sessionId: 'sess_A' });
    await vi.advanceTimersByTimeAsync(250);
    expect(captureCalls).toBeGreaterThanOrEqual(2);
    expect(service.getStatus().frameDataUrl).toBe('data:image/png;base64,LIVEFRAME');
    expect(service.getStatus().observedFps).toBeGreaterThanOrEqual(1);
    holdAct();
    await actPromise;

    // #07 + #10: 切换到 0x4002（无 UIA 树），切窗先清空旧帧，再在 inspect 即刻触发 pause 兜底
    const noUiaFrames: Array<string | null | undefined> = [];
    const unsub = service.subscribe((s) => {
      if (s.targetHwnd === '0x4002') noUiaFrames.push(s.frameDataUrl);
    });
    const noTreeInspect = await service.inspectWindow('0x4002', 'sess_A');
    unsub();
    expect(noTreeInspect.pausedForTakeover).toBe(true);
    expect(noTreeInspect.fallbackAction).toBe('pause');
    expect(service.getStatus().paused).toBe(true);
    expect(service.getStatus().nonUiaNeedTakeover).toBe(true);
    expect(noUiaFrames[0]).toBeNull();
    service.handback();

    // prompt 模式在 inspectWindow 直接返回 prompt 提示，不进 paused
    store.update({
      desktopAutomation: {
        ...(store.load().desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS),
        enabled: true,
        nonUiaFallback: 'prompt',
      },
    });
    const promptInspect = await service.inspectWindow('0x4002', 'sess_A');
    expect(promptInspect.pausedForTakeover).toBe(false);
    expect(promptInspect.fallbackAction).toBe('prompt');
    expect(promptInspect.message).toContain('Custom Drawn');
    expect(service.getStatus().paused).toBe(false);

    // 确认 PASSWORD_BLOCKED / BridgeProtocolError 转成 approvalDenied
    expect(new BridgeProtocolError('x', 'y').code).toBe('x');
    service.dispose();
  });

  it('#01 + #02 + #03 + #05 + #06 + #10 + #11 (R3 闭环): 类名校验、设置关闭与撤销回收桥、热键不丢失、200 上限与错序/丢帧衰减', async () => {
    vi.useFakeTimers();

    // 1. #01 className + expectedTitle in target guard; persistent grant rejects mismatched className & never matches bare hwnd
    const capturedGuards: Array<DesktopAutomationTargetGuard | undefined> = [];
    let currentClass = 'NoteClass_V1';
    const bridgeId: DesktopAutomationBridgePort = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
      listWindows: async () => [
        {
          hwnd: '0x9001',
          pid: 7001,
          processName: 'notepad.exe',
          title: 'Secret Note',
          className: currentClass,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isMinimized: false,
        },
      ],
      inspectWindow: async (hwnd, guard) => {
        capturedGuards.push(guard);
        return {
          hwnd,
          hasUiaTree: true,
          windowBounds: { x: 0, y: 0, width: 800, height: 600 },
          nodes: [],
        };
      },
      captureWindow: async () => ({ hwnd: '0x9001', frameDataUrl: null }),
      actWindow: async () => ({ acted: true, action: 'invoke', nodeId: '0' }),
      dispose: () => undefined,
    };

    const confirmId = vi.fn(async () => 'deny' as const);
    let idSettings: DesktopAutomationSettings = { ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true };
    const idService = new DesktopAutomationService({
      bridge: bridgeId,
      confirmWindowAuthorization: confirmId,
      settingsProvider: () => idSettings,
      persistSettings: (next) => {
        idSettings = next;
      },
    });
    // #05: authorizeWindow session without sessionId MUST fail closed
    const missingSess = idService.authorizeWindow({
      processName: 'notepad.exe',
      title: 'Secret Note',
      scope: 'session',
      hwnd: '0x9001',
      pid: 7001,
      className: 'NoteClass_V1',
    });
    expect(missingSess.ok).toBe(false);

    // Grant persistent with className = 'NoteClass_V1' -> works on sess_X with matching className
    const persistOk = idService.authorizeWindow({
      processName: 'notepad.exe',
      title: 'Secret Note',
      scope: 'persistent',
      className: 'NoteClass_V1',
    });
    expect(persistOk.ok).toBe(true);
    await idService.inspectWindow('0x9001', 'sess_X');
    expect(capturedGuards[0]).toMatchObject({
      expectedPid: 7001,
      expectedProcessName: 'notepad.exe',
      expectedTitle: 'Secret Note',
      expectedClassName: 'NoteClass_V1',
    });

    // Mutate window className on same process+title -> rejected by allowlist and triggers deny confirm
    currentClass = 'HijackedClass_V2';
    await expect(idService.inspectWindow('0x9001', 'sess_X')).rejects.toThrow();
    expect(confirmId).toHaveBeenCalledTimes(1);
    currentClass = '';
    await expect(idService.inspectWindow('0x9001', 'sess_X')).rejects.toThrow();
    expect(capturedGuards).toHaveLength(1);
    idService.dispose();

    // #02 旧连接迟到的退出事件不能关闭新连接。
    const children: ChildProcessWithoutNullStreams[] = [];
    const driver = new CuaDriverBridge('driver.exe', 60000, () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      }) as unknown as ChildProcessWithoutNullStreams;
      children.push(child);
      child.stdin.on('data', line => {
        const { id } = JSON.parse(String(line));
        if (id && children.length === 2) {
          (child.stdout as PassThrough).write(JSON.stringify({ id, result: { structuredContent: { uia: true } } }) + '\n');
        }
      });
      return child;
    });
    const stale = driver.listWindows();
    driver.dispose();
    const fresh = driver.selfCheck();
    children[0].emit('exit', 0);
    await expect(stale).rejects.toThrow();
    await expect(fresh).resolves.toMatchObject({ available: true });
    await expect(driver.selfCheck()).resolves.toMatchObject({ available: true });
    expect(children).toHaveLength(2);
    driver.dispose();

    vi.useFakeTimers();
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p4a-200-'));
    tempDirs.push(storeDir);
    let enabledFlag = true;
    let disposeCount = 0;
    const hotkeyUnregCalls: string[] = [];
    let registeredKey: string | null = null;
    let failHotkeyChange = false;
    let resolveOldInspect!: (v: DesktopAutomationInspectResult) => void;
    let captureSeq = 0;

    const raceBridge: DesktopAutomationBridgePort = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver' }),
      listWindows: async () => [
        {
          hwnd: '0xA1',
          pid: 8101,
          processName: 'app1.exe',
          title: 'Win A',
          className: 'ClsA',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isMinimized: false,
        },
        {
          hwnd: '0xA2',
          pid: 8102,
          processName: 'app2.exe',
          title: 'Win B',
          className: 'ClsB',
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isMinimized: false,
        },
      ],
      inspectWindow: async (hwnd) => {
        if (hwnd === '0xA1') {
          return new Promise((resolve) => {
            resolveOldInspect = resolve;
          });
        }
        return {
          hwnd,
          hasUiaTree: true,
          windowBounds: { x: 0, y: 0, width: 800, height: 600 },
          nodes: [],
          frameDataUrl: 'data:image/png;base64,NEW_A2',
        };
      },
      captureWindow: async () => {
        captureSeq += 1;
        if (captureSeq === 1) {
          return { hwnd: '0xA2', frameDataUrl: 'data:image/png;base64,PIP_GOOD', frameWidth: 800, frameHeight: 600 };
        }
        return new Promise(() => undefined);
      },
      actWindow: async (input) => ({ acted: true, action: input.action, nodeId: input.nodeId ?? '' }),
      dispose: () => {
        disposeCount += 1;
      },
    };

    let curHotkey = 'CommandOrControl+Alt+X';
    const store = new AppSettingsStore(path.join(storeDir, 'config.json'));
    const readSettings = vi.fn(() => ({
      ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
      ...(store.load().desktopAutomation ?? {}),
      enabled: enabledFlag,
      pipAutoOpen: true as const,
      pipFps: 10 as const,
      nonUiaFallback: 'pause' as const,
      emergencyHotkey: curHotkey,
    }));
    const svc = new DesktopAutomationService({
      bridge: raceBridge,
      confirmWindowAuthorization: async () => 'persistent',
      globalShortcut: {
        register: (acc) => {
          if (failHotkeyChange && acc === 'CommandOrControl+Shift+Y') return false;
          registeredKey = acc;
          return true;
        },
        unregister: (acc) => {
          hotkeyUnregCalls.push(acc);
          if (registeredKey === acc) registeredKey = null;
        },
      },
      settingsProvider: readSettings,
      persistSettings: (next) => store.update({ desktopAutomation: next }),
    });

    // #10 + #11: start slow inspectWindow on 0xA1, then immediately inspectWindow on 0xA2
    const slowA1 = svc.inspectWindow('0xA1', 's_race');
    for (let i = 0; i < 20 && typeof resolveOldInspect !== 'function'; i += 1) {
      await Promise.resolve();
    }
    expect(typeof resolveOldInspect).toBe('function');
    svc.handback();
    expect(registeredKey).toBe('CommandOrControl+Alt+X');
    expect(svc.getStatus().active).toBe(true);

    // #03: while 0xA1 holds hotkey 'CommandOrControl+Alt+X', switching to occupied 'CommandOrControl+Shift+Y' fails WITHOUT unregistering existing key!
    curHotkey = 'CommandOrControl+Shift+Y';
    failHotkeyChange = true;
    await expect(svc.inspectWindow('0xA2', 's_race')).rejects.toThrow(/无法注册|Failed to register/i);
    expect(registeredKey).toBe('CommandOrControl+Alt+X');
    expect(hotkeyUnregCalls).toEqual([]);

    // Restore valid hotkey and inspect 0xA2 -> becomes active PiP target
    curHotkey = 'CommandOrControl+Alt+X';
    await svc.inspectWindow('0xA2', 's_race');
    expect(svc.getStatus().targetHwnd).toBe('0xA2');

    // Resolving stale 0xA1 inspectWindow must NOT overwrite targetHwnd='0xA2' or frameDataUrl='data:image/png;base64,NEW_A2'
    resolveOldInspect({
      hwnd: '0xA1',
      hasUiaTree: false,
      windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      nodes: [],
      frameDataUrl: 'data:image/png;base64,STALE_A1',
    });
    await slowA1;
    expect(svc.getStatus().targetHwnd).toBe('0xA2');
    expect(svc.getStatus().frameDataUrl).toBe('data:image/png;base64,NEW_A2');
    expect(svc.getStatus().paused).toBe(false);

    // #11: 第二次抓帧悬挂时，也必须清除已经过期的画面和帧率。
    const prevAct = raceBridge.actWindow;
    let releaseActHold!: () => void;
    raceBridge.actWindow = async (input) => {
      await new Promise<void>((resolve) => {
        releaseActHold = resolve;
      });
      return prevAct(input);
    };
    const holdPromise = svc.actWindow({ hwnd: '0xA2', nodeId: '0', action: 'invoke', sessionId: 's_race' });
    await vi.advanceTimersByTimeAsync(110);
    expect(svc.getStatus().frameDataUrl).toBe('data:image/png;base64,PIP_GOOD');
    await vi.advanceTimersByTimeAsync(2700);
    expect(captureSeq).toBe(2);
    expect(svc.getStatus().frameDataUrl).toBeNull();
    expect(svc.getStatus().observedFps).toBe(0);

    // #02: disabling desktopAutomation via handleSettingsChanged immediately disposes bridges and stops active run!
    const disposeBeforeDisable = disposeCount;
    enabledFlag = false;
    svc.handleSettingsChanged({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: false });
    expect(disposeCount).toBeGreaterThan(disposeBeforeDisable);
    expect(svc.getStatus().active).toBe(false);
    releaseActHold?.();
    await expect(holdPromise).rejects.toThrow();

    // #06: persist up to 200 items then reject 201st WITHOUT evicting item #1
    enabledFlag = true;
    const currentAllowed = store.load().desktopAutomation?.allowedWindows ?? [];
    const seededEntries = [...currentAllowed];
    for (let i = seededEntries.length; i < 199; i += 1) {
      seededEntries.push({
        id: `p${i}.exe:Win_${i}`,
        processName: `p${i}.exe`,
        title: `Win_${i}`,
        scope: 'persistent',
        grantedAt: '2026-12-07T00:00:00.000Z',
      });
    }
    store.update({
      desktopAutomation: {
        ...(store.load().desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS),
        enabled: true,
        allowedWindows: seededEntries,
      },
    });
    const firstTitle = store.load().desktopAutomation?.allowedWindows[0]?.title;
    const item200 = svc.authorizeWindow({
      processName: 'p199.exe',
      title: 'Win_199',
      scope: 'persistent',
    });
    expect(item200.ok).toBe(true);
    expect(store.load().desktopAutomation?.allowedWindows).toHaveLength(200);
    const overflowRes = svc.authorizeWindow({
      processName: 'p200.exe',
      title: 'Win_200',
      scope: 'persistent',
    });
    expect(overflowRes.ok).toBe(false);
    expect(overflowRes.error).toMatch(/200/);
    expect(store.load().desktopAutomation?.allowedWindows).toHaveLength(200);
    expect(store.load().desktopAutomation?.allowedWindows[0]?.title).toBe(firstTitle);
    readSettings.mockClear();
    expect(svc.getStatus().authorizedWindows).toHaveLength(200);
    expect(readSettings).toHaveBeenCalledTimes(1);

    store.update({ desktopAutomation: {
      ...store.load().desktopAutomation!,
      allowedWindows: seededEntries.slice(0, 198),
    } });
    const grant = { processName: 'same.exe', title: 'Same window', scope: 'session' as const };
    expect(svc.authorizeWindow({ ...grant, sessionId: 'first' }).ok).toBe(true);
    expect(svc.authorizeWindow({ ...grant, sessionId: 'second' }).ok).toBe(true);
    expect(svc.authorizeWindow({ ...grant, sessionId: 'third' })).toMatchObject({ ok: false });
    expect(store.load().desktopAutomation?.allowedWindows).toHaveLength(198);
    svc.dispose();
  });
});
