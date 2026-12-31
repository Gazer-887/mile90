import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppSettingsStore } from '../../src/host/app-settings-schema.js';
import {
  BridgeProtocolError,
  DesktopAutomationService,
  normalizeEmergencyHotkey,
  normalizeHighlightBounds,
  type DesktopAutomationBridgePort,
  type DesktopAutomationInspectResult,
} from '../../src/main/desktop-automation-service.js';
import {
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  type DesktopAutomationSettings,
  type DesktopAutomationWindowInfo,
} from '../../src/shared/desktop.js';
import { buildAllowedWindowId, td } from '../../src/shared/i18n/desktop-automation.js';

type RawWindow = Omit<DesktopAutomationWindowInfo, 'allowed' | 'blocked' | 'blockReason'>;

const SAMPLE_WINDOWS: RawWindow[] = [
  {
    hwnd: '0x1001',
    pid: 4100,
    processName: 'notepad.exe',
    title: 'notes.txt - Notepad',
    bounds: { x: 100, y: 100, width: 1000, height: 500 },
    isMinimized: false,
  },
  {
    hwnd: '0x1002',
    pid: process.pid,
    processName: 'jiushililu.exe',
    title: '九十里路主窗口',
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    isMinimized: false,
  },
  {
    hwnd: '0x1003',
    pid: 4200,
    processName: '1Password.exe',
    title: '1Password Vault',
    bounds: { x: 20, y: 20, width: 500, height: 400 },
    isMinimized: false,
  },
  {
    hwnd: '0x1004',
    pid: 4300,
    processName: 'consent.exe',
    title: 'User Account Control',
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    isMinimized: false,
  },
  {
    hwnd: '0x1005',
    pid: 4400,
    processName: 'slack.exe',
    title: 'Slack Workspace',
    bounds: { x: 10, y: 10, width: 900, height: 700 },
    isMinimized: false,
  },
];

function createStubBridge(overrides: Partial<DesktopAutomationBridgePort> = {}): DesktopAutomationBridgePort & {
  inspectCalls: number;
  actCalls: number;
  captureCalls: number;
  disposeCalls: number;
} {
  const state = {
    inspectCalls: 0,
    actCalls: 0,
    captureCalls: 0,
    disposeCalls: 0,
    async selfCheck() {
      return { available: true, runtimeVersion: 'cua-driver', pid: 9999 };
    },
    async listWindows() {
      return SAMPLE_WINDOWS;
    },
    async inspectWindow(hwnd: string): Promise<DesktopAutomationInspectResult> {
      state.inspectCalls += 1;
      return {
        hwnd,
        hasUiaTree: true,
        windowBounds: { x: 100, y: 100, width: 1000, height: 500 },
        frameDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        nodes: [
          {
            id: '0.1',
            controlType: 'Button',
            name: 'Save',
            automationId: 'btnSave',
            isPassword: false,
            isEnabled: true,
            supportedPatterns: ['Invoke'],
            bounds: { x: 200, y: 200, width: 100, height: 50 },
          },
          {
            id: '0.2',
            controlType: 'Edit',
            name: 'Password',
            automationId: 'txtPassword',
            isPassword: true,
            isEnabled: true,
            supportedPatterns: ['Value'],
            bounds: { x: 200, y: 300, width: 200, height: 40 },
          },
        ],
      };
    },
    async captureWindow(hwnd: string) {
      state.captureCalls += 1;
      return {
        hwnd,
        frameDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      };
    },
    async actWindow(input: Parameters<DesktopAutomationBridgePort['actWindow']>[0]) {
      state.actCalls += 1;
      return {
        acted: true,
        action: input.action,
        nodeId: input.nodeId ?? '',
        bounds: { x: 200, y: 200, width: 100, height: 50 },
      };
    },
    dispose() {
      state.disposeCalls += 1;
    },
    ...overrides,
  };
  return state;
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DesktopAutomationService 安全门禁与交互状态机（P4-A）', () => {
  it('默认关闭时拒绝所有枚举、探查与操作且不触发底层桥', async () => {
    const bridge = createStubBridge();
    const service = new DesktopAutomationService({
      bridge,
      settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: false }),
    });
    await expect(service.listWindows()).rejects.toThrow(/默认关闭|disabled by default/i);
    await expect(service.inspectWindow('0x1001')).rejects.toThrow(/默认关闭|disabled by default/i);
    await expect(service.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke' })).rejects.toThrow(
      /默认关闭|disabled by default/i,
    );
    expect(bridge.inspectCalls).toBe(0);
    expect(bridge.actCalls).toBe(0);
    service.dispose();
  });

  it('三重禁碰清单拦截自身进程、系统密码管理器与自定义黑名单', async () => {
    const bridge = createStubBridge();
    const service = new DesktopAutomationService({
      bridge,
      confirmWindowAuthorization: async () => 'session',
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        customBlockedApps: ['slack'],
      }),
    });
    const visible = await service.listWindows();
    expect(visible.map((w) => w.processName)).toEqual(['notepad.exe']);

    await expect(service.inspectWindow('0x1002')).rejects.toThrow(/九十里路自身|Mile90's own/i);
    await expect(service.inspectWindow('0x1003')).rejects.toThrow(/1Password|password manager/i);
    await expect(service.inspectWindow('0x1004')).rejects.toThrow(/consent|system process/i);
    await expect(service.inspectWindow('0x1005')).rejects.toThrow(/自定义禁碰|custom blocked/i);
    expect(() =>
      service.authorizeWindow({ processName: 'Bitwarden.exe', title: 'Vault', scope: 'persistent' }),
    ).toThrow(/Bitwarden/i);
    expect(bridge.inspectCalls).toBe(0);
    service.dispose();
  });

  it('首访弹窗拒绝/仅本会话/长期允许分流，超长标题 ID 仍满足 AppSettingsStore schema 校验', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-desktop-settings-'));
    tempDirs.push(tmpDir);
    const store = new AppSettingsStore(path.join(tmpDir, 'config.json'));

    const longTitle = `LongWindow_${'A'.repeat(240)}.txt`;
    const bridge = createStubBridge({
      async listWindows() {
        return [
          {
            hwnd: '0x2001',
            pid: 5100,
            processName: 'notepad.exe',
            title: longTitle,
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            isMinimized: false,
          },
        ];
      },
    });

    let currentDecision: 'session' | 'persistent' | 'deny' = 'deny';
    const confirmSpy = vi.fn(async () => currentDecision);
    const service = new DesktopAutomationService({
      bridge,
      settingsProvider: () => ({
        ...(store.load().desktopAutomation ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS),
        enabled: true,
      }),
      persistSettings: (next: DesktopAutomationSettings) => {
        store.update({ desktopAutomation: next });
      },
      confirmWindowAuthorization: confirmSpy,
    });

    // 1. Deny blocks before hitting bridge
    await expect(service.inspectWindow('0x2001')).rejects.toThrow(/未获得用户许可|User approval was not granted/i);
    expect(bridge.inspectCalls).toBe(0);
    expect(store.load().desktopAutomation?.allowedWindows ?? []).toHaveLength(0);

    // 2. Session grant allows repeated calls in memory without prompting again or writing persistent settings
    currentDecision = 'session';
    await service.inspectWindow('0x2001');
    await service.inspectWindow('0x2001');
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(bridge.inspectCalls).toBe(2);
    expect(store.load().desktopAutomation?.allowedWindows ?? []).toHaveLength(0);

    // 3. Revoke forces re-prompt, then persistent writes capped <= 128 char id into real AppSettingsStore
    service.revokeWindow('notepad.exe');
    currentDecision = 'persistent';
    await service.inspectWindow('0x2001');
    expect(confirmSpy).toHaveBeenCalledTimes(3);
    const persistedGrants = store.load().desktopAutomation?.allowedWindows ?? [];
    expect(persistedGrants).toHaveLength(1);
    expect(persistedGrants[0]!.id.length).toBeLessThanOrEqual(128);
    expect(persistedGrants[0]!.scope).toBe('persistent');

    service.dispose();
  });

  it('IsPassword 控件在缓存与桥协议双层永久阻断', async () => {
    const bridge = createStubBridge({
      async actWindow(input: Parameters<DesktopAutomationBridgePort['actWindow']>[0]) {
        if (input.nodeId === '0.99') {
          throw new BridgeProtocolError('PASSWORD_BLOCKED', 'blocked');
        }
        return { acted: true, action: input.action, nodeId: input.nodeId ?? '' };
      },
    });
    const service = new DesktopAutomationService({
      bridge,
      confirmWindowAuthorization: async () => 'session',
      settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true }),
    });

    await service.inspectWindow('0x1001');
    await expect(
      service.actWindow({ hwnd: '0x1001', nodeId: '0.2', action: 'set_value', value: 'secret' }),
    ).rejects.toThrow(/密码输入框|password fields/i);
    expect(bridge.actCalls).toBe(0);

    // Direct act without prior inspect hitting PASSWORD_BLOCKED on bridge also fails closed
    await expect(
      service.actWindow({ hwnd: '0x1001', nodeId: '0.99', action: 'invoke' }),
    ).rejects.toThrow(/密码输入框|password fields/i);
    service.dispose();
  });

  it('无 UIA 树按设置暂停接管并卸载热键，或提示人工接管', async () => {
    let hotkeyRegistered = false;
    const bridgePause = createStubBridge({
      async actWindow() {
        throw new BridgeProtocolError('NO_UIA_TREE', 'no tree');
      },
    });
    const servicePause = new DesktopAutomationService({
      bridge: bridgePause,
      confirmWindowAuthorization: async () => 'session',
      globalShortcut: {
        register: () => {
          hotkeyRegistered = true;
          return true;
        },
        unregister: () => {
          hotkeyRegistered = false;
        },
      },
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        nonUiaFallback: 'pause',
      }),
    });

    const continued = vi.fn();
    servicePause.subscribeHandbackContinue(() => { throw new Error('closed'); });
    servicePause.subscribeHandbackContinue(continued);
    expect(servicePause.setPipDetached(true).pipDetached).toBe(false);
    const resPause = await servicePause.actWindow({ sessionId: 'source', hwnd: '0x1001', nodeId: '0.1', action: 'invoke' });
    expect(resPause.ok).toBe(false);
    expect(resPause.pausedForTakeover).toBe(true);
    expect(resPause.errorCode).toBe('NO_UIA_TREE');
    expect(servicePause.getStatus()).toMatchObject({
      active: false,
      paused: true,
      nonUiaNeedTakeover: true,
    });
    expect(hotkeyRegistered).toBe(false);
    await expect(servicePause.inspectWindow('0x1001')).rejects.toThrow(/人工接管|taking over/i);

    expect(servicePause.getStatus()).toMatchObject({ sessionId: 'source', pausedReason: 'non_uia' });
    expect(servicePause.setPipDetached(true).pipDetached).toBe(true);
    expect(servicePause.handback({ resume: true })).toMatchObject({ pipDetached: false, pausedReason: null });
    servicePause.handback({ resume: true });
    expect(continued).toHaveBeenCalledOnce();
    expect(continued).toHaveBeenCalledWith({
      token: expect.stringMatching(/^[a-f0-9-]{36}$/), sessionId: 'source',
      targetTitle: 'notes.txt - Notepad', processName: 'notepad.exe',
    });
    const cached = { sessionId: 'other', hwnd: '0x1001', action: 'invoke' as const, nodeId: '0.1' };
    await servicePause.actWindow(cached);
    expect(servicePause.getStatus()).toMatchObject({ sessionId: 'other', pausedReason: 'non_uia' });
    servicePause.handback({ resume: false });
    await servicePause.actWindow(cached);
    servicePause.handback();
    expect(servicePause.takeover().pausedReason).toBe('takeover');
    servicePause.handback({ resume: true });
    expect(continued).toHaveBeenCalledOnce();
    await servicePause.actWindow(cached);
    servicePause.handback({ resume: true });
    expect(continued).toHaveBeenCalledTimes(2);
    expect(continued.mock.calls[1]?.[0].sessionId).toBe('other');
    expect(continued.mock.calls[1]?.[0].token).not.toBe(continued.mock.calls[0]?.[0].token);
    expect(servicePause.getStatus().paused).toBe(false);
    servicePause.dispose();

    const servicePrompt = new DesktopAutomationService({
      bridge: bridgePause,
      confirmWindowAuthorization: async () => 'session',
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        nonUiaFallback: 'prompt',
      }),
    });
    const resPrompt = await servicePrompt.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke' });
    expect(resPrompt.ok).toBe(false);
    expect(resPrompt.pausedForTakeover).toBe(false);
    expect(resPrompt.errorCode).toBe('NO_UIA_TREE');
    expect(servicePrompt.getStatus().paused).toBe(false);
    servicePrompt.dispose();
  });

  it('仅运行期注册急停组合键（拒绝裸 Esc），急停触发即中止在途操作并清会话授权', async () => {
    expect(normalizeEmergencyHotkey('Esc')).toBeNull();
    expect(normalizeEmergencyHotkey('Escape')).toBeNull();
    expect(normalizeEmergencyHotkey('Ctrl+Esc')).toBeNull();
    expect(normalizeEmergencyHotkey('X')).toBeNull();
    expect(normalizeEmergencyHotkey('CommandOrControl+Shift+X')).toBe('CommandOrControl+Shift+X');

    let registeredAcc: string | null = null;
    let triggerHotkey: (() => void) | null = null;
    const unregisterCalls: string[] = [];

    let resolveAct: ((val: { acted: boolean; action: string; nodeId: string }) => void) | null = null;
    const bridge = createStubBridge({
      async actWindow() {
        return new Promise((resolve) => {
          resolveAct = resolve;
        });
      },
    });
    const service = new DesktopAutomationService({
      bridge,
      confirmWindowAuthorization: async () => 'session',
      globalShortcut: {
        register: (acc, cb) => {
          registeredAcc = acc;
          triggerHotkey = cb;
          return true;
        },
        unregister: (acc) => {
          unregisterCalls.push(acc);
          registeredAcc = null;
          triggerHotkey = null;
        },
      },
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        pipAutoOpen: false,
      }),
    });

    expect(registeredAcc).toBeNull();
    const pendingAct = service.actWindow({ sessionId: 'source', hwnd: '0x1001', nodeId: '0.1', action: 'invoke' });
    // Flush microtasks up to beginRun / actWindow suspension
    await vi.waitFor(() => {
      expect(registeredAcc).toBe('CommandOrControl+Alt+X');
    });

    const continued = vi.fn();
    service.subscribeHandbackContinue(continued);
    expect(service.getStatus()).toMatchObject({ sessionId: 'source', pausedReason: null });
    triggerHotkey!();
    expect(registeredAcc).toBeNull();
    expect(unregisterCalls).toEqual(['CommandOrControl+Alt+X']);
    expect(bridge.disposeCalls).toBe(1);
    expect(service.getStatus().paused).toBe(true);

    resolveAct!({ acted: true, action: 'invoke', nodeId: '0.1' });
    await expect(pendingAct).rejects.toThrow(/急停|Emergency stop/i);
    expect(service.getStatus()).toMatchObject({ sessionId: null, pausedReason: 'emergency_stop', nonUiaNeedTakeover: false });
    service.handback({ resume: true });
    expect(continued).not.toHaveBeenCalled();
    service.dispose();
  });

  it('PiP 抓帧定时器按生命周期启停，并在 actWindow 执行中发出归一化高亮框坐标', async () => {
    vi.useFakeTimers();
    let captureResolveCount = 0;
    let holdAct!: () => void;
    const bridge = createStubBridge({
      async captureWindow(hwnd) {
        captureResolveCount += 1;
        return {
          hwnd,
          frameDataUrl: 'data:image/png;base64,AA==',
        };
      },
      async actWindow() {
        return new Promise((resolve) => {
          holdAct = () => resolve({ acted: true, action: 'invoke', nodeId: '0.1' });
        });
      },
    });

    expect(
      normalizeHighlightBounds({ x: 200, y: 200, width: 100, height: 50 }, { x: 100, y: 100, width: 1000, height: 500 }),
    ).toEqual({ x: 10, y: 20, width: 10, height: 10 });

    const observedHighlightStates: Array<{ active: boolean; highlightBounds: unknown }> = [];
    const service = new DesktopAutomationService({
      bridge,
      confirmWindowAuthorization: async () => 'session',
      settingsProvider: () => ({
        ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
        enabled: true,
        pipAutoOpen: true,
        pipFps: 10,
      }),
    });
    service.subscribe((next) => {
      if (next.active && next.highlightBounds) {
        observedHighlightStates.push({ active: next.active, highlightBounds: next.highlightBounds });
      }
    });

    await service.inspectWindow('0x1001');
    const actPromise = service.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke' });
    await vi.waitFor(() => {
      expect(observedHighlightStates.length).toBeGreaterThan(0);
    });
    expect(observedHighlightStates[0]!.highlightBounds).toEqual({ x: 10, y: 20, width: 10, height: 10 });

    await vi.advanceTimersByTimeAsync(250);
    const countDuringRun = captureResolveCount;
    expect(countDuringRun).toBeGreaterThanOrEqual(2);

    expect(service.setPipDetached(true).pipDetached).toBe(true);
    holdAct();
    await actPromise;
    await vi.advanceTimersByTimeAsync(500);
    expect(service.getStatus()).toMatchObject({ active: false, pipDetached: false, sessionId: null, pausedReason: null });
    expect(captureResolveCount).toBe(countDuringRun);

    service.dispose();
  });
});

describe('后台不可用时的单次前台审批', () => {
  const input = { hwnd: '0x1001', action: 'click' as const, nodeId: '0.2' };
  const settingsProvider = () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true });
  function setup(decision?: 'takeover' | 'deny' | 'allow_once', blocked = false) {
    const target = { ...SAMPLE_WINDOWS[0] };
    const modes: string[] = [];
    const bridge = createStubBridge({
      listWindows: async () => [target],
      async actWindow(args) {
        modes.push(args.deliveryMode ?? 'missing');
        if (args.deliveryMode === 'background') throw new BridgeProtocolError('BACKGROUND_UNAVAILABLE', 'background');
        if (blocked) throw new BridgeProtocolError('FOREGROUND_UNAVAILABLE', 'foreground');
        return { acted: true, action: args.action, nodeId: args.nodeId ?? '' };
      },
    });
    const confirm = vi.fn(async () => decision ?? 'deny' as const);
    const service = new DesktopAutomationService({
      bridge, settingsProvider, confirmWindowAuthorization: async () => 'session',
      confirmForegroundEscalation: decision ? confirm : undefined,
    });
    return { modes, service, target, confirm };
  }

  it.each([undefined, 'takeover', 'deny'] as const)('未授权 %s 时零前台调用', async decision => {
    const { service, modes } = setup(decision);
    try {
      const pending = service.actWindow(input);
      if (decision === 'deny') await expect(pending).rejects.toThrow();
      else {
        await expect(pending).resolves.toMatchObject({ acted: false, pausedForTakeover: true, errorCode: 'BACKGROUND_UNAVAILABLE' });
        expect(service.getStatus()).toMatchObject({ paused: true, nonUiaNeedTakeover: true });
      }
      expect(modes).toEqual(['background']);
    } finally { service.dispose(); }
  });

  it('批准仅对本次有效，下一次重新走后台并询问', async () => {
    const { service, modes, confirm } = setup('allow_once');
    try {
      for (let i = 0; i < 2; i++) {
        await expect(service.actWindow({ hwnd: input.hwnd, action: 'press_key', key: 'a' }))
          .resolves.toMatchObject({ acted: true, nodeId: '' });
      }
      expect(modes).toEqual(['background','foreground','background','foreground']);
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally { service.dispose(); }
  });

  it.each(['pid', 'title', 'className', 'processName', '撤权', '急停', '接管', '密码框'])('审批期间发生 %s 变化即拒绝', async change => {
    const { service, modes, target, confirm } = setup('allow_once');
    try {
      confirm.mockImplementationOnce(async () => {
        if (change === '急停') service.emergencyStop();
        else if (change === '接管') service.takeover();
        else if (change === '撤权') service.revokeWindow(target.processName);
        else if (change === '密码框') await service.inspectWindow(input.hwnd);
        else Object.assign(target, { [change]: change === 'pid' ? 5000 : 'changed' });
        return 'allow_once' as const;
      });
      const expectedMessage = change === '密码框' ? td('errorPasswordControl')
        : change === '急停' || change === '接管' ? td('errorEmergencyStopped') : undefined;
      await expect(service.actWindow(input)).rejects.toMatchObject({
        code: 'APPROVAL_DENIED',
        ...(expectedMessage ? { message: expectedMessage } : {}),
      });
      expect(confirm).toHaveBeenCalledOnce();
      expect(modes).toEqual(['background']);
      expect(service.getStatus().active).toBe(false);
    } finally { service.dispose(); }
  });

  it('审批期间新出现密码框时，无 nodeId 盲按在服务层拒绝而不只依赖桥缓存', async () => {
    let hasPassword = false;
    const modes: string[] = [];
    const bridge = createStubBridge({
      listWindows: async () => [{ ...SAMPLE_WINDOWS[0] }],
      inspectWindow: async (hwnd) => ({
        hwnd, hasUiaTree: true,
        windowBounds: { x: 100, y: 100, width: 1000, height: 500 }, frameDataUrl: null,
        nodes: [{
          id: hasPassword ? 'pw-new' : 'btn-1', controlType: hasPassword ? 'Edit' : 'Button',
          name: 'field', automationId: '', isPassword: hasPassword, isEnabled: true,
          supportedPatterns: [], bounds: { x: 200, y: 200, width: 100, height: 30 },
        }],
      }),
      actWindow: async args => {
        modes.push(args.deliveryMode ?? 'missing');
        if (args.deliveryMode === 'background') throw new BridgeProtocolError('BACKGROUND_UNAVAILABLE', 'no bg');
        return { acted: true, action: args.action, nodeId: args.nodeId ?? '' };
      },
    });
    const service = new DesktopAutomationService({
      bridge, settingsProvider, confirmWindowAuthorization: async () => 'session',
      confirmForegroundEscalation: async () => {
        hasPassword = true;
        await service.inspectWindow(input.hwnd);
        return 'allow_once';
      },
    });
    try {
      await service.inspectWindow(input.hwnd);
      expect(hasPassword).toBe(false);
      await expect(service.actWindow({ hwnd: input.hwnd, action: 'hotkey', keys: ['ctrl', 'v'] }))
        .rejects.toMatchObject({ code: 'APPROVAL_DENIED', message: td('errorPasswordControl') });
      expect(modes).toEqual(['background']);
      expect(service.getStatus().active).toBe(false);
    } finally { service.dispose(); }
  });

  it('窗口已知有密码框时，无 nodeId 的 press_key/hotkey 在后台发送前即被服务层拒绝', async () => {
    let hasPassword = true;
    const bridge = createStubBridge({
      listWindows: async () => [{ ...SAMPLE_WINDOWS[0] }],
      inspectWindow: async (hwnd) => ({
        hwnd, hasUiaTree: true,
        windowBounds: { x: 100, y: 100, width: 1000, height: 500 }, frameDataUrl: null,
        nodes: [{
          id: 'pw-1', controlType: 'Edit', name: 'pw', automationId: '', isPassword: hasPassword, isEnabled: true,
          supportedPatterns: [], bounds: { x: 200, y: 200, width: 100, height: 30 },
        }],
      }),
    });
    const service = new DesktopAutomationService({
      bridge, settingsProvider, confirmWindowAuthorization: async () => 'session',
    });
    try {
      await service.inspectWindow(input.hwnd);
      await expect(service.actWindow({ hwnd: input.hwnd, action: 'press_key', key: 'a' }))
        .rejects.toMatchObject({ code: 'APPROVAL_DENIED', message: td('errorPasswordControl') });
      expect(bridge.actCalls).toBe(0);
      hasPassword = false;
      await service.inspectWindow(input.hwnd);
      await expect(service.actWindow({ hwnd: input.hwnd, action: 'press_key', key: 'a' }))
        .resolves.toMatchObject({ ok: true, acted: true });
      expect(bridge.actCalls).toBe(1);
    } finally { service.dispose(); }
  });

  it('无审批回调暂停时急停快捷键已注销、交还后可恢复后台且不误入非 UIA 缓存', async () => {
    let failBg = true;
    const modes: string[] = [];
    const bridge = createStubBridge({
      listWindows: async () => [{ ...SAMPLE_WINDOWS[0] }],
      async actWindow(args) {
        modes.push(args.deliveryMode ?? 'missing');
        if (args.deliveryMode === 'background' && failBg) {
          failBg = false;
          throw new BridgeProtocolError('BACKGROUND_UNAVAILABLE', 'no bg');
        }
        return { acted: true, action: args.action, nodeId: args.nodeId ?? '' };
      },
    });
    const globalShortcut = { register: vi.fn(() => true), unregister: vi.fn() };
    const service = new DesktopAutomationService({
      bridge, settingsProvider, confirmWindowAuthorization: async () => 'session', globalShortcut,
    });
    try {
      await expect(service.actWindow(input)).resolves.toMatchObject({
        ok: false, acted: false, pausedForTakeover: true, errorCode: 'BACKGROUND_UNAVAILABLE',
      });
      expect(service.getStatus()).toMatchObject({ paused: true, active: false });
      expect(service.getStatus()).toMatchObject({ pausedReason: 'background_unavailable', nonUiaNeedTakeover: true });
      expect(globalShortcut.register).toHaveBeenCalledTimes(1);
      expect(globalShortcut.unregister).toHaveBeenCalledTimes(1);

      service.handback();
      expect(service.getStatus()).toMatchObject({ paused: false, nonUiaNeedTakeover: false });
      await expect(service.actWindow(input)).resolves.toMatchObject({ ok: true, acted: true });
      expect(modes).toEqual(['background', 'background']);
      expect(globalShortcut.register).toHaveBeenCalledTimes(2);
    } finally { service.dispose(); }
  });

  it('前台不可用时暂停，不循环重试', async () => {
    const { service, modes } = setup('allow_once', true);
    try {
      await expect(service.actWindow(input)).resolves.toMatchObject({
        acted: false, pausedForTakeover: true, errorCode: 'FOREGROUND_UNAVAILABLE',
      });
      expect(modes).toEqual(['background','foreground']);
      expect(service.getStatus().paused).toBe(true);
    } finally { service.dispose(); }
  });

  it('未安装驱动时明确报告不可用', async () => {
    const service = new DesktopAutomationService({ settingsProvider });
    try {
      await expect(service.selfCheck()).resolves.toMatchObject({ engine: 'cua-driver', available: false, executablePath: null });
      await expect(service.listWindows()).rejects.toThrow(/cua-driver/);
      await expect(service.inspectWindow(input.hwnd)).rejects.toThrow(/cua-driver/);
      await expect(service.actWindow(input)).rejects.toThrow(/cua-driver/);
    } finally { service.dispose(); }
  });
});

describe('D2-A 审修回归：接管会话归属、getOwnPids 与交还续跑红线', () => {
  const settingsProvider = () => ({
    ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
    enabled: true,
    pipAutoOpen: false,
  });

  it('getOwnPids 中的独立小窗渲染进程 PID 即使进程名普通且已授权也禁碰，并传入桥 guard.blockedPids', async () => {
    const pipPid = 8899;
    const guardList: Array<{ blockedPids?: number[]; expectedPid?: number } | undefined> = [];
    const bridge = createStubBridge({
      async listWindows() {
        return [
          {
            hwnd: '0x9001',
            pid: pipPid,
            processName: 'notepad.exe',
            title: '普通进程名但属于 PiP 渲染进程',
            bounds: { x: 0, y: 0, width: 340, height: 264 },
            isMinimized: false,
          },
          SAMPLE_WINDOWS[0]!,
        ];
      },
      async actWindow(args) {
        guardList.push(args.guard);
        return { acted: true, action: args.action, nodeId: args.nodeId ?? '' };
      },
    });
    const service = new DesktopAutomationService({
      bridge,
      getOwnPids: () => [process.pid, pipPid],
      settingsProvider: () => ({
        ...settingsProvider(),
        allowedWindows: [{
          id: buildAllowedWindowId('notepad.exe', '普通进程名但属于 PiP 渲染进程'),
          processName: 'notepad.exe',
          title: '普通进程名但属于 PiP 渲染进程',
          scope: 'persistent',
          grantedAt: '2026-12-23T00:00:00.000Z',
        }],
      }),
      confirmWindowAuthorization: async () => 'session',
    });
    try {
      const visible = await service.listWindows('sess-own-pid');
      expect(visible.map(w => w.hwnd)).toEqual(['0x1001']);

      await expect(service.inspectWindow('0x9001', 'sess-own-pid')).rejects.toThrow(/自身|Mile90/i);
      await expect(service.actWindow({ hwnd: '0x9001', sessionId: 'sess-own-pid', nodeId: '0.1', action: 'invoke' }))
        .rejects.toThrow(/自身|Mile90/i);
      expect(bridge.inspectCalls).toBe(0);
      expect(guardList).toHaveLength(0);

      await expect(service.inspectWindow('0x1001', 'sess-own-pid')).resolves.toMatchObject({ hwnd: '0x1001', hasUiaTree: true });
      expect(bridge.inspectCalls).toBe(1);
      await expect(service.actWindow({ hwnd: '0x1001', sessionId: 'sess-own-pid', nodeId: '0.1', action: 'invoke' }))
        .resolves.toMatchObject({ ok: true, acted: true });
      expect(guardList).toHaveLength(1);
      expect(guardList[0]?.expectedPid).toBe(4100);
      expect(guardList[0]?.blockedPids).toEqual(expect.arrayContaining([process.pid, pipPid]));
    } finally {
      service.dispose();
    }
  });

  it('手动 takeover 携带显式 sessionId 时「交还并继续」按该会话发射一次，只交还与无参绝不发射', () => {
    const bridge = createStubBridge();
    const service = new DesktopAutomationService({
      bridge,
      settingsProvider,
      confirmWindowAuthorization: async () => 'session',
    });
    const continued = vi.fn();
    service.subscribeHandbackContinue(continued);
    try {
      expect(service.getStatus().sessionId).toBeNull();
      expect(service.takeover('  sess-manual  ')).toMatchObject({
        paused: true, pausedReason: 'takeover', sessionId: 'sess-manual',
      });
      service.handback({ resume: false });
      expect(continued).not.toHaveBeenCalled();

      service.takeover('sess-manual');
      service.handback();
      expect(continued).not.toHaveBeenCalled();

      service.takeover('sess-manual');
      const after = service.handback({ resume: true });
      expect(after).toMatchObject({ paused: false, sessionId: null, pipDetached: false });
      expect(continued).toHaveBeenCalledTimes(1);
      expect(continued.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'sess-manual' });

      service.takeover('   ');
      service.handback({ resume: true });
      expect(continued).toHaveBeenCalledTimes(1);
    } finally {
      service.dispose();
    }
  });

  it('FOREGROUND_UNAVAILABLE 归因 foreground_unavailable 且续跑回原会话；BACKGROUND_UNAVAILABLE 只交还不续跑', async () => {
    const bridge = createStubBridge({
      async actWindow(args) {
        if (args.deliveryMode === 'background') throw new BridgeProtocolError('BACKGROUND_UNAVAILABLE', 'bg');
        throw new BridgeProtocolError('FOREGROUND_UNAVAILABLE', 'fg');
      },
    });
    const service = new DesktopAutomationService({
      bridge,
      settingsProvider,
      confirmWindowAuthorization: async () => 'session',
      confirmForegroundEscalation: async () => 'allow_once',
    });
    const continued = vi.fn();
    service.subscribeHandbackContinue(continued);
    try {
      await expect(service.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke', sessionId: 'sess-fg' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'FOREGROUND_UNAVAILABLE', pausedForTakeover: true });
      expect(service.getStatus()).toMatchObject({
        paused: true, pausedReason: 'foreground_unavailable', sessionId: 'sess-fg',
      });
      service.handback({ resume: true });
      expect(continued).toHaveBeenCalledTimes(1);
      expect(continued.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'sess-fg' });

      const bgBridge = createStubBridge({
        async actWindow() { throw new BridgeProtocolError('BACKGROUND_UNAVAILABLE', 'bg-only'); },
      });
      const noConfirmService = new DesktopAutomationService({
        bridge: bgBridge,
        settingsProvider,
        confirmWindowAuthorization: async () => 'session',
      });
      const bgContinued = vi.fn();
      noConfirmService.subscribeHandbackContinue(bgContinued);
      try {
        await expect(noConfirmService.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke', sessionId: 'sess-bg' }))
          .resolves.toMatchObject({ errorCode: 'BACKGROUND_UNAVAILABLE', pausedForTakeover: true });
        expect(noConfirmService.getStatus()).toMatchObject({ pausedReason: 'background_unavailable', sessionId: 'sess-bg' });
        noConfirmService.handback({ resume: false });
        expect(bgContinued).not.toHaveBeenCalled();

        await noConfirmService.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke', sessionId: 'sess-bg' });
        noConfirmService.handback();
        expect(bgContinued).not.toHaveBeenCalled();

        await noConfirmService.actWindow({ hwnd: '0x1001', nodeId: '0.1', action: 'invoke', sessionId: 'sess-bg' });
        noConfirmService.handback({ resume: true });
        expect(bgContinued).toHaveBeenCalledTimes(1);
        expect(bgContinued.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'sess-bg' });
      } finally {
        noConfirmService.dispose();
      }
    } finally {
      service.dispose();
    }
  });

  it('急停后 pausedReason=emergency_stop 且 sessionId=null，即使浮出小窗并硬调 handback({resume:true}) 也绝不续跑', () => {
    const bridge = createStubBridge();
    const service = new DesktopAutomationService({
      bridge,
      settingsProvider,
      confirmWindowAuthorization: async () => 'session',
    });
    const continued = vi.fn();
    service.subscribeHandbackContinue(continued);
    try {
      service.takeover('sess-before-stop');
      service.emergencyStop();
      expect(service.getStatus()).toMatchObject({
        active: false, paused: true, pausedReason: 'emergency_stop', sessionId: null,
      });
      expect(service.setPipDetached(true).pipDetached).toBe(true);

      const after = service.handback({ resume: true });
      expect(continued).not.toHaveBeenCalled();
      expect(after).toMatchObject({
        active: false, paused: false, pausedReason: null, sessionId: null, pipDetached: false,
      });
      service.handback({ resume: true });
      expect(continued).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it('inspectWindow 无 UIA 树暂停保留传入的 sessionId，交还并继续按该会话发射', async () => {
    const bridge = createStubBridge({
      async inspectWindow(hwnd) {
        return { hwnd, hasUiaTree: false, windowBounds: { x: 0, y: 0, width: 800, height: 600 }, nodes: [] };
      },
    });
    const service = new DesktopAutomationService({
      bridge,
      settingsProvider: () => ({ ...settingsProvider(), nonUiaFallback: 'pause' }),
      confirmWindowAuthorization: async () => 'session',
    });
    const continued = vi.fn();
    service.subscribeHandbackContinue(continued);
    try {
      await expect(service.inspectWindow('0x1001', 'sess-nouia')).resolves.toMatchObject({
        hasUiaTree: false, pausedForTakeover: true,
      });
      expect(service.getStatus()).toMatchObject({ paused: true, pausedReason: 'non_uia', sessionId: 'sess-nouia' });
      service.handback({ resume: true });
      expect(continued).toHaveBeenCalledTimes(1);
      expect(continued.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'sess-nouia' });
    } finally {
      service.dispose();
    }
  });
});
