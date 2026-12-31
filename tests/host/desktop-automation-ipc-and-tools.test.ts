import assert from 'node:assert/strict';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  buildDesktopToolSchemas,
  DESKTOP_TOOL_NAMES,
  isDesktopToolName,
  runDesktopTool,
  type DesktopToolPorts,
} from '../../src/core/tools/desktop-tools.js';
import { createToolExecutor, type CreateToolExecutorOptions } from '../../src/core/tools/executor.js';
import type { SubagentToolContextInfo } from '../../src/core/tools/subagent-tools.js';
import type { TeamToolMemberContext } from '../../src/core/tools/team-tools.js';
import {
  DESKTOP_AUTOMATION_CHANNELS,
  registerDesktopAutomationHandlers,
  type DesktopAutomationActions,
} from '../../src/host/ipc/desktop-automation.js';
import type { IpcTargetWebContents } from '../../src/host/ipc/registration.js';
import {
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  type DesktopAutomationHandbackContinueEvent,
  type DesktopAutomationRunState,
  type DesktopBridge,
} from '../../src/shared/desktop.js';
import { enDesktopAutomation, zhDesktopAutomation } from '../../src/shared/i18n/desktop-automation.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

type IpcHandler = (sender: IpcTargetWebContents, raw: unknown) => Promise<unknown> | unknown;

function makeRegistrar(): {
  handlers: Map<string, IpcHandler>;
  register: (channel: string, handler: IpcHandler) => void;
} {
  const handlers = new Map<string, IpcHandler>();
  return {
    handlers,
    register: (channel, handler) => {
      handlers.set(channel, handler);
    },
  };
}

const parseWithSchema = <T>(schema: z.ZodType<T>, raw: unknown): T => schema.parse(raw);

function sampleState(overrides: Partial<DesktopAutomationRunState> = {}): DesktopAutomationRunState {
  return {
    active: false,
    paused: false,
    targetHwnd: null,
    targetTitle: null,
    processName: null,
    currentAction: null,
    hotkey: DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey,
    nonUiaNeedTakeover: false,
    frameDataUrl: null,
    highlightBounds: null,
    updatedAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

function createPorts(overrides: Partial<DesktopToolPorts> = {}): {
  ports: DesktopToolPorts;
  listSpy: ReturnType<typeof vi.fn>;
  inspectSpy: ReturnType<typeof vi.fn>;
  actSpy: ReturnType<typeof vi.fn>;
} {
  const listSpy = vi.fn(async () => [
    {
      hwnd: '0x1234',
      pid: 3100,
      processName: 'notepad.exe',
      title: 'Draft - Notepad',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      isMinimized: false,
      allowed: true,
      blocked: false,
      blockReason: null,
    },
  ]);
  const inspectSpy = vi.fn(async (hwnd: string) => ({
    hwnd,
    hasUiaTree: true,
    windowBounds: { x: 0, y: 0, width: 800, height: 600 },
    nodes: [],
  }));
  const actSpy = vi.fn(async (input: Parameters<DesktopToolPorts['actWindow']>[0]) => ({
    ok: true,
    acted: true,
    action: input.action,
    nodeId: input.nodeId ?? '',
  }));
  return {
    listSpy,
    inspectSpy,
    actSpy,
    ports: {
      isEnabled: () => true,
      listWindows: listSpy,
      inspectWindow: inspectSpy,
      actWindow: actSpy,
      ...overrides,
    },
  };
}

function createExecutorHarness(portsFactory: () => DesktopToolPorts | null, teamReadonly = false) {
  const ctx = createIsolatedTestContext('jsll-desktop-exec-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_desktop_exec',
  });
  const mainSession = service.createSession({
    title: 'Desktop Main',
    workspaceRoot: ctx.workspaceDir,
    permissionMode: 'full',
  });
  const turn = storage.createTurn({
    id: 'turn_desktop_1',
    sessionId: mainSession.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });

  let memberCtx: TeamToolMemberContext | null = null;
  let teamDeniedReason: string | null = teamReadonly ? 'team readonly active' : null;
  let activePhase = false;
  let subagentCtx: SubagentToolContextInfo | null = null;

  const toolService = Object.assign(service, {
    orchestration: {
      phase: () => (activePhase ? ('execute' as const) : null),
      handoff: () => false,
    },
  });

  const executor = createToolExecutor({
    service: toolService,
    desktopAutomation: portsFactory,
    team: {
      resolveMemberContext: () => memberCtx,
      describeWriteDenial: () => teamDeniedReason,
    } as unknown as NonNullable<CreateToolExecutorOptions['team']>,
    subagent: {
      resolveSubagentContext: () => subagentCtx,
    } as unknown as NonNullable<CreateToolExecutorOptions['subagent']>,
  });

  return {
    storage,
    service,
    mainSession,
    turnId: turn.id,
    executor,
    setMember(next: TeamToolMemberContext | null) {
      memberCtx = next;
    },
    setTeamDenied(reason: string | null) {
      teamDeniedReason = reason;
    },
    setActivePhase(next: boolean) {
      activePhase = next;
    },
    setSubagent(next: typeof subagentCtx) {
      subagentCtx = next;
    },
    cleanup() {
      storage.close();
      ctx.cleanup();
    },
  };
}

describe('Desktop Automation IPC 路由与核心工具门控（P4-A）', () => {
  it('注册全部桌面自动化 IPC 通道，执行 Zod 入参校验并转发/退订事件广播', async () => {
    const registrar = makeRegistrar();
    const sentEvents: DesktopAutomationRunState[] = [];
    const deadSentEvents: DesktopAutomationRunState[] = [];
    let subscriber: ((state: DesktopAutomationRunState) => void) | null = null;
    const unsubscribeSpy = vi.fn(() => {
      subscriber = null;
    });
    const authorizeSpy = vi.fn(() => ({ ok: true }));
    const revokeSpy = vi.fn(() => ({ ok: true }));
    const testHotkeySpy = vi.fn((hotkey: string) => ({ ok: true, normalized: hotkey }));

    const handback = vi.fn(() => sampleState());
    const setPipDetached = vi.fn(() => sampleState());
    const actions: DesktopAutomationActions = {
      selfCheck: async () => ({ available: true, runtimeVersion: 'cua-driver', executablePath: 'x.exe', pid: 100 }),
      listWindows: async () => [],
      getStatus: async () => sampleState(),
      authorizeWindow: authorizeSpy,
      revokeWindow: revokeSpy,
      takeover: async () => sampleState({ paused: true }),
      handback, setPipDetached,
      emergencyStop: async () => sampleState({ paused: true }),
      testHotkey: testHotkeySpy,
      subscribe: (listener) => {
        subscriber = listener;
        return unsubscribeSpy;
      },
    };

    const sender = {
      id: 10,
      isDestroyed: () => false,
      send: (_ch: string, payload: unknown) => {
        sentEvents.push(payload as DesktopAutomationRunState);
      },
    } as unknown as IpcTargetWebContents;
    const destroyedSender = {
      id: 11,
      isDestroyed: () => true,
      send: (_ch: string, payload: unknown) => {
        deadSentEvents.push(payload as DesktopAutomationRunState);
      },
    } as unknown as IpcTargetWebContents;

    const reg = registerDesktopAutomationHandlers(
      registrar.register,
      parseWithSchema,
      actions,
      () => [sender, destroyedSender],
    );

    expect([...registrar.handlers.keys()].sort()).toEqual([
      DESKTOP_AUTOMATION_CHANNELS.GET_DRIVER_STATUS,
      DESKTOP_AUTOMATION_CHANNELS.INSTALL_DRIVER,
      DESKTOP_AUTOMATION_CHANNELS.CANCEL_DRIVER_INSTALL,
      DESKTOP_AUTOMATION_CHANNELS.UNINSTALL_DRIVER,
      DESKTOP_AUTOMATION_CHANNELS.AUTHORIZE_WINDOW,
      DESKTOP_AUTOMATION_CHANNELS.EMERGENCY_STOP,
      DESKTOP_AUTOMATION_CHANNELS.GET_STATUS,
      DESKTOP_AUTOMATION_CHANNELS.SET_PIP_DETACHED,
      DESKTOP_AUTOMATION_CHANNELS.HANDBACK,
      DESKTOP_AUTOMATION_CHANNELS.LIST_WINDOWS,
      DESKTOP_AUTOMATION_CHANNELS.REVOKE_WINDOW,
      DESKTOP_AUTOMATION_CHANNELS.SELF_CHECK,
      DESKTOP_AUTOMATION_CHANNELS.TAKEOVER,
      DESKTOP_AUTOMATION_CHANNELS.TEST_HOTKEY,
    ].sort());

    const back = registrar.handlers.get(DESKTOP_AUTOMATION_CHANNELS.HANDBACK)!;
    const detach = registrar.handlers.get(DESKTOP_AUTOMATION_CHANNELS.SET_PIP_DETACHED)!;
    for (const input of [undefined, null, {}, { resume: false }, { resume: true }]) await back(sender, input);
    for (const input of [true, { detached: false }]) await detach(sender, input);
    for (const input of [{ resume: true, extra: true }, { resume: 1 }, true]) expect(() => back(sender, input)).toThrow();
    for (const input of [{ detached: false, extra: true }, { detached: 'true' }, null]) expect(() => detach(sender, input)).toThrow();
    expect(handback.mock.calls).toEqual([[undefined], [undefined], [{ resume: false }], [{ resume: false }], [{ resume: true }]]);
    expect(setPipDetached.mock.calls).toEqual([[true], [false]]);

    const authHandler = registrar.handlers.get(DESKTOP_AUTOMATION_CHANNELS.AUTHORIZE_WINDOW)!;
    expect(() => authHandler(sender, { processName: '', title: 'x', scope: 'session' })).toThrow();
    expect(() => authHandler(sender, { processName: 'notepad.exe', title: 'x', scope: 'forever' })).toThrow();
    // 超过 500 字符真实窗口标题在 IPC 层归一截断，不炸 Zod 校验
    expect(
      await authHandler(sender, {
        processName: 'notepad.exe',
        title: 'T'.repeat(700),
        scope: 'persistent',
        hwnd: '0x1234',
        pid: 3100,
        className: 'Notepad',
      }),
    ).toEqual({ ok: true });
    expect(authorizeSpy).toHaveBeenCalledWith({
      processName: 'notepad.exe',
      title: 'T'.repeat(500),
      scope: 'persistent',
      hwnd: '0x1234',
      pid: 3100,
      className: 'Notepad',
    });

    const testHotkeyHandler = registrar.handlers.get(DESKTOP_AUTOMATION_CHANNELS.TEST_HOTKEY)!;
    expect(await testHotkeyHandler(sender, 'CommandOrControl+Shift+X')).toEqual({
      ok: true,
      normalized: 'CommandOrControl+Shift+X',
    });
    expect(testHotkeySpy).toHaveBeenCalledWith('CommandOrControl+Shift+X');

    const revokeHandler = registrar.handlers.get(DESKTOP_AUTOMATION_CHANNELS.REVOKE_WINDOW)!;
    expect(() => revokeHandler(sender, '')).toThrow();
    expect(await revokeHandler(sender, { idOrProcessName: 'notepad.exe' })).toEqual({ ok: true });
    expect(await revokeHandler(sender, 'notepad.exe:Notes')).toEqual({ ok: true });
    expect(revokeSpy).toHaveBeenNthCalledWith(1, 'notepad.exe');
    expect(revokeSpy).toHaveBeenNthCalledWith(2, 'notepad.exe:Notes');

    expect(subscriber).not.toBeNull();
    subscriber!(sampleState({ active: true, targetTitle: 'Notepad' }));
    expect(sentEvents).toHaveLength(1);
    expect(sentEvents[0]!.targetTitle).toBe('Notepad');
    expect(deadSentEvents).toHaveLength(0);

    reg.dispose();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(subscriber).toBeNull();
  });

  it('desktop_* 工具校验及 createToolExecutor 按开关/主会话/只读/plan/团队门控', async () => {
    expect([...DESKTOP_TOOL_NAMES]).toEqual([
      'desktop_list_windows',
      'desktop_inspect_window',
      'desktop_act_window',
    ]);
    expect(isDesktopToolName('desktop_inspect_window')).toBe(true);
    expect(isDesktopToolName('browser_click')).toBe(false);
    expect(buildDesktopToolSchemas().map((s) => s.name)).toEqual([...DESKTOP_TOOL_NAMES]);

    const { ports, listSpy, inspectSpy, actSpy } = createPorts();
    await expect(runDesktopTool('desktop_inspect_window', {}, ports)).rejects.toThrow(/hwnd/);
    await expect(runDesktopTool('desktop_list_windows', null, ports)).rejects.toThrow();
    await expect(runDesktopTool('desktop_list_windows', { unexpected: true }, ports)).rejects.toThrow();
    await expect(
      runDesktopTool('desktop_inspect_window', { hwnd: `  0x1234${' '.repeat(60)}` }, ports),
    ).rejects.toThrow();
    await expect(
      runDesktopTool('desktop_act_window', { hwnd: '0x1', nodeId: ` 0.1${' '.repeat(254)}`, action: 'invoke' }, ports),
    ).rejects.toThrow();
    await expect(
      runDesktopTool('desktop_act_window', { hwnd: '0x1', nodeId: '0.1', action: ' invoke ' }, ports),
    ).rejects.toThrow();
    await expect(
      runDesktopTool('desktop_act_window', { hwnd: '0x1', nodeId: '0.1', action: 'invoke', value: 'x'.repeat(33_000) }, ports),
    ).rejects.toThrow();
    await expect(
      runDesktopTool('desktop_act_window', { hwnd: '0x1', nodeId: '0.1', action: 'bogus' }, ports),
    ).rejects.toThrow();
    expect(listSpy).toHaveBeenCalledTimes(0);
    expect(inspectSpy).toHaveBeenCalledTimes(0);
    expect(actSpy).toHaveBeenCalledTimes(0);

    let enabled = false;
    const h = createExecutorHarness(() => ({ ...ports, isEnabled: () => enabled }));
    try {
      const ctx = { sessionId: h.mainSession.id, turnId: h.turnId, callId: 'c1' };

      // 1. Disabled -> hidden from schemas and ALL THREE denied on execution
      expect(
        h.executor.getSchemas({ sessionId: h.mainSession.id }).some((s) => isDesktopToolName(s.name)),
      ).toBe(false);
      await assert.rejects(() => h.executor.executeTool('desktop_list_windows', {}, ctx));
      await assert.rejects(() => h.executor.executeTool('desktop_inspect_window', { hwnd: '0x1234' }, ctx));
      await assert.rejects(
        () => h.executor.executeTool('desktop_act_window', { hwnd: '0x1234', nodeId: '0.1', action: 'invoke' }, ctx),
      );
      expect(listSpy).toHaveBeenCalledTimes(0);
      expect(inspectSpy).toHaveBeenCalledTimes(0);
      expect(actSpy).toHaveBeenCalledTimes(0);

      // 2. Enabled on main editable session -> exposed and all three succeed with sessionId forwarded
      enabled = true;
      expect(
        h.executor.getSchemas({ sessionId: h.mainSession.id }).filter((s) => isDesktopToolName(s.name)).length,
      ).toBe(3);
      await h.executor.executeTool('desktop_list_windows', {}, ctx);
      await h.executor.executeTool('desktop_inspect_window', { hwnd: '0x1234' }, { ...ctx, callId: 'c2' });
      const actResult = (await h.executor.executeTool(
        'desktop_act_window',
        { hwnd: '0x1234', nodeId: '0.1', action: 'invoke' },
        { ...ctx, callId: 'c3' },
      )) as Record<string, unknown>;
      expect(actResult.ok).toBe(true);
      expect(listSpy).toHaveBeenCalledWith(h.mainSession.id);
      expect(inspectSpy).toHaveBeenCalledWith('0x1234', h.mainSession.id);
      expect(actSpy).toHaveBeenCalledTimes(1);

      // 3. readOnly / plan / orchestrated / teamReadonly block ALL THREE desktop_* tools consistently
      h.storage.setPermissionMode(h.mainSession.id, 'readOnly');
      expect(
        h.executor.getSchemas({ sessionId: h.mainSession.id }).some((s) => isDesktopToolName(s.name)),
      ).toBe(false);
      await assert.rejects(() => h.executor.executeTool('desktop_list_windows', {}, ctx));
      await assert.rejects(() => h.executor.executeTool('desktop_inspect_window', { hwnd: '0x1234' }, ctx));
      await assert.rejects(() =>
        h.executor.executeTool('desktop_act_window', { hwnd: '0x1234', nodeId: '0.1', action: 'invoke' }, ctx),
      );

      h.storage.setPermissionMode(h.mainSession.id, 'full');
      h.storage.setWorkMode(h.mainSession.id, 'plan');
      await assert.rejects(() => h.executor.executeTool('desktop_inspect_window', { hwnd: '0x1234' }, ctx));
      await assert.rejects(() =>
        h.executor.executeTool('desktop_act_window', { hwnd: '0x1234', nodeId: '0.1', action: 'invoke' }, ctx),
      );

      h.storage.setWorkMode(h.mainSession.id, 'goal');
      h.setActivePhase(true);
      await assert.rejects(() => h.executor.executeTool('desktop_inspect_window', { hwnd: '0x1234' }, ctx));
      await assert.rejects(() =>
        h.executor.executeTool('desktop_act_window', { hwnd: '0x1234', nodeId: '0.1', action: 'invoke' }, ctx),
      );
      h.setActivePhase(false);

      h.setTeamDenied('team readonly');
      await assert.rejects(() => h.executor.executeTool('desktop_list_windows', {}, ctx));
      await assert.rejects(() =>
        h.executor.executeTool('desktop_act_window', { hwnd: '0x1234', nodeId: '0.1', action: 'invoke' }, ctx),
      );
      h.setTeamDenied(null);

      // 4. Non-main (subagent / team member / side session) blocked for all desktop_* tools (returns UNSUPPORTED error result)
      h.setSubagent({
        enableWrite: true,
        enableMcp: false,
        agentName: 'worker',
      });
      const subagentRes = await h.executor.executeTool('desktop_list_windows', {}, ctx);
      expect(JSON.stringify(subagentRes)).toContain('UNSUPPORTED');
      h.setSubagent(null);

      h.setMember({
        teamId: 'team_1',
        teamTitle: 'Team',
        memberId: 'mem_1',
        memberName: 'coder',
        role: 'executor',
        teamReadonly: false,
        enableWrite: true,
        enableMcp: false,
        enableSubagent: false,
        spawnedByMemberId: null,
        workspacePath: h.mainSession.workspaceRoot,
        workspaceMode: 'inherit',
      });
      const memberRes = await h.executor.executeTool('desktop_list_windows', {}, ctx);
      expect(JSON.stringify(memberRes)).toContain('UNSUPPORTED');
      h.setMember(null);

      const sideSession = h.storage.createSession({
        title: 'Side',
        kind: 'side',
        parentSessionId: h.mainSession.id,
        workspaceRoot: h.mainSession.workspaceRoot,
      });
      const sideRes = await h.executor.executeTool(
        'desktop_list_windows',
        {},
        { sessionId: sideSession.id, turnId: 't2', callId: 'c4' },
      );
      expect(JSON.stringify(sideRes)).toContain('UNSUPPORTED');

      // Pairwise invariant: only the single calibrated main-session call ever invoked listSpy/actSpy
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(actSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('desktop-automation 双语词典键、占位符完全对齐且 en-US 无 CJK', () => {
    const zhKeys = Object.keys(zhDesktopAutomation).sort();
    const enKeys = Object.keys(enDesktopAutomation).sort();
    expect(enKeys).toEqual(zhKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const key of zhKeys as Array<keyof typeof zhDesktopAutomation>) {
      const zhVal = zhDesktopAutomation[key];
      const enVal = enDesktopAutomation[key];
      expect(typeof zhVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(placeholders(enVal)).toEqual(placeholders(zhVal));
      expect(/[\u4e00-\u9fff]/.test(enVal), `Unexpected CJK in en-US key ${key}`).toBe(false);
    }
  });
});

it('驱动管理只接收严格参数与无凭证 HTTPS 镜像', async () => {
  const { register, handlers } = makeRegistrar();
  const installDriver = vi.fn();
  registerDesktopAutomationHandlers(register, parseWithSchema, { installDriver, cancelDriverInstall: () => true });
  const sender = {} as IpcTargetWebContents;
  const channels = DESKTOP_AUTOMATION_CHANNELS;
  const install = handlers.get(channels.INSTALL_DRIVER)!;
  for (const value of [undefined, null, {}, { mirrorBaseUrl: 'https://example.test/files' }]) await install(sender, value);
  expect(installDriver).toHaveBeenCalledTimes(4);
  for (const value of [{ path: 'x' }, ...['http://host', 'https://a:b@host', 'https://host/#x'].map(mirrorBaseUrl => ({ mirrorBaseUrl }))]) {
    expect(() => install(sender, value)).toThrow();
  }
  for (const channel of [channels.GET_DRIVER_STATUS, channels.UNINSTALL_DRIVER, channels.CANCEL_DRIVER_INSTALL]) {
    await expect(handlers.get(channel)!(sender, { path: 'x' })).rejects.toThrow();
  }
  expect(await handlers.get(channels.CANCEL_DRIVER_INSTALL)!(sender, undefined)).toBe(true);
});

it('13 种动作严格校验，模型不能选择前台输入', async () => {
  const { ports, actSpy } = createPorts();
  const schema = buildDesktopToolSchemas()[2].parameters;
  expect(schema.additionalProperties).toBe(false);
  expect(schema.properties).not.toHaveProperty('deliveryMode');
  expect(schema.properties).not.toHaveProperty('foreground');
  const run = (args: object) => runDesktopTool('desktop_act_window', { hwnd: '16', ...args }, ports);
  for (const action of ['invoke','toggle','select','expand','set_value','click','double_click','right_click','type_text']) {
    await expect(run({ action, value: 'a' })).rejects.toThrow();
    await run({ action, nodeId: 'e', value: 'a' });
  }
  await run({ action: 'scroll', value: 'up' });
  expect(actSpy.mock.lastCall?.[0]).toMatchObject({ direction: 'up' });
  await run({ action: 'press_key', key: 'a', modifiers: ['ctrl','ctrl'] });
  expect(actSpy.mock.lastCall?.[0].modifiers).toEqual(['ctrl']);
  await run({ action: 'hotkey', keys: ['Control','ctrl','A'] });
  expect(actSpy.mock.lastCall?.[0].keys).toEqual(['ctrl','a']);
  const drag = { action: 'drag', fromX: 0, fromY: 0, toX: 3, toY: 4 };
  await run(drag);
  expect(actSpy).toHaveBeenCalledTimes(13);
  await run({ action: 'scroll', value: '' });
  expect(actSpy.mock.lastCall?.[0].direction).toBe('down');
  actSpy.mockClear();
  for (const args of [
    { deliveryMode: 'foreground' }, { foreground: true }, { nodeId: ' ' }, { value: 'bad' },
    { direction: 'bad' }, { amount: 51 }, { amount: 1.5 }, { by: 'bad' },
    { action: 'type_text', nodeId: 'e', value: '' }, { action: 'click', nodeId: 'e', button: 'bad' },
    { action: 'press_key', key: 'a b' }, { action: 'press_key', key: 'L', modifiers: ['win'] },
    { action: 'press_key', key: 'a', modifiers: ['meta'] },
    ...[['ctrl','alt','del'],['Control','Alt','Delete'],['Windows','l'],['a'],['x','a'],['ctrl','alt']]
      .map(keys => ({ action: 'hotkey', keys })),
    { action: 'drag' }, { ...drag, toX: Infinity }, { ...drag, fromY: -1 },
    { ...drag, steps: 201 }, { ...drag, durationMs: 10001 }, { ...drag, button: 'bad' },
  ]) await expect(run({ action: 'scroll', ...args })).rejects.toThrow();
  expect(actSpy).not.toHaveBeenCalled();
});

it('模型传 deliveryMode / delivery_mode 或系统热键变体均拒绝且热键命中专用文案', async () => {
  const { ports, actSpy } = createPorts();
  const run = (args: Record<string, unknown>) => runDesktopTool(
    'desktop_act_window', { hwnd: '16', action: 'click', nodeId: 'e', ...args }, ports,
  );
  await run({});
  expect(actSpy).toHaveBeenCalledTimes(1);
  actSpy.mockClear();
  for (const extra of [
    { deliveryMode: 'background' }, { deliveryMode: 'foreground' },
    { delivery_mode: 'foreground' }, { delivery_mode: 'background' }, { foreground: false },
  ]) {
    await expect(run(extra)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  }
  for (const keys of [['win', 'shift', 'L'], ['Windows', 'L'], ['control', 'alt', 'DEL'], ['alt', 'ctrl', 'delete']]) {
    await expect(runDesktopTool('desktop_act_window', { hwnd: '16', action: 'hotkey', nodeId: 'e', keys }, ports))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: zhDesktopAutomation.errorForbiddenHotkey });
  }
  expect(actSpy).not.toHaveBeenCalled();
});

it('TAKEOVER IPC 严格校验可选 sessionId 并归一化转发，状态广播绝不携带 HANDBACK_CONTINUE', async () => {
  const { register, handlers } = makeRegistrar();
  const takeover = vi.fn(async (sessionId?: string | null) => sampleState({ sessionId: sessionId ?? null }));
  let emitState: ((state: DesktopAutomationRunState) => void) | undefined;
  const unsubscribe = vi.fn();
  const wc1 = { id: 11, isDestroyed: () => false, send: vi.fn() } as unknown as IpcTargetWebContents;
  const wcGone = { id: 12, isDestroyed: () => true, send: vi.fn() } as unknown as IpcTargetWebContents;
  const wcThrow = {
    id: 13,
    isDestroyed: () => false,
    send: vi.fn(() => { throw new Error('closed'); }),
  } as unknown as IpcTargetWebContents;
  const wc2 = { id: 14, isDestroyed: () => false, send: vi.fn() } as unknown as IpcTargetWebContents;
  const registration = registerDesktopAutomationHandlers(register, parseWithSchema, {
    takeover,
    subscribe: listener => { emitState = listener; return unsubscribe; },
  }, () => [wc1, wcGone, wcThrow, wc2]);

  const sender = {} as IpcTargetWebContents;
  const channel = DESKTOP_AUTOMATION_CHANNELS.TAKEOVER;
  const handler = handlers.get(channel)!;
  for (const [raw, expected] of [
    [undefined, undefined],
    [null, undefined],
    [' s1 ', 's1'],
    [{ sessionId: 's2' }, 's2'],
  ] as const) {
    await handler(sender, raw);
    expect(takeover).toHaveBeenLastCalledWith(expected);
  }
  expect(takeover).toHaveBeenCalledTimes(4);

  for (const bad of [
    '', '   ', { sessionId: '' }, { sessionId: '   ' }, { sessionId: 1, extra: 1 },
    { sessionId: 's', extra: 1 }, 'x'.repeat(129), { sessionId: 'x'.repeat(129) }, 123, true,
  ]) {
    await expect(Promise.resolve().then(() => handler(sender, bad))).rejects.toBeTruthy();
  }
  expect(takeover).toHaveBeenCalledTimes(4);

  emitState?.(sampleState({ active: true }));
  const eventChannel = DESKTOP_AUTOMATION_CHANNELS.EVENT;
  for (const wc of [wc1, wc2]) {
    expect(wc.send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(wc.send).mock.calls[0]?.[0]).toBe(eventChannel);
  }
  expect(wcGone.send).not.toHaveBeenCalled();
  expect(wcThrow.send).toHaveBeenCalledTimes(1);
  for (const call of vi.mocked(wc1.send).mock.calls) {
    expect(call[0]).not.toBe(DESKTOP_AUTOMATION_CHANNELS.HANDBACK_CONTINUE);
  }
  registration.dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('preload 缓存订阅前的续跑事件并在订阅时补投、过滤非法载荷且不叠加 ipcRenderer 监听', async () => {
  const { EventEmitter } = await import('node:events');
  const { DESKTOP_AUTOMATION_CHANNELS: channels } = await import('../../src/host/ipc/desktop-automation.js');
  type Bridge = DesktopBridge;
  type ContinueEvent = DesktopAutomationHandbackContinueEvent;

  vi.resetModules();
  const invokeMock = vi.fn(async () => ({ ok: true, data: sampleState() }));
  const ipc = Object.assign(new EventEmitter(), { invoke: invokeMock });
  let exposed: Bridge | undefined;
  vi.doMock('electron', () => ({
    contextBridge: {
      exposeInMainWorld: (name: string, bridge: unknown) => {
        if (name === 'jiushililu') exposed = bridge as Bridge;
      },
    },
    ipcRenderer: ipc,
    webUtils: { getPathForFile: () => '' },
  }));

  try {
    await import('../../src/preload/index.js');
    const bridge = exposed!;
    const eventChannel = channels.HANDBACK_CONTINUE;
    expect(ipc.listenerCount(eventChannel)).toBe(1);

    const e1: ContinueEvent = { token: 'tok-1', sessionId: 'sess-a', targetTitle: 'Notepad', processName: null };
    const e2: ContinueEvent = { token: 'tok-2', sessionId: 'sess-a', targetTitle: 'Notepad', processName: null };
    const e3: ContinueEvent = { token: 'tok-3', sessionId: 'sess-b', processName: 'calc.exe', targetTitle: null };

    for (const bad of [null, undefined, {}, { token: '', sessionId: 'x' }, { token: 1, sessionId: 'x' }, { token: 't', sessionId: '' }, { token: 't' }]) {
      ipc.emit(eventChannel, {}, bad);
    }
    // 模拟主窗 React useEffect 挂载前，用户在独立小窗点了「交还并继续」。
    ipc.emit(eventChannel, {}, e1);
    ipc.emit(eventChannel, {}, e2);

    const first = vi.fn();
    const unsubscribe1 = bridge.onDesktopAutomationHandbackContinue!(first);
    expect(first.mock.calls.map(call => call[0])).toEqual([e1, e2]);
    expect(ipc.listenerCount(eventChannel)).toBe(1);

    const second = vi.fn(() => { throw new Error('listener boom'); });
    const unsubscribe2 = bridge.onDesktopAutomationHandbackContinue!(second);
    const third = vi.fn();
    const unsubscribe3 = bridge.onDesktopAutomationHandbackContinue!(third);
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    ipc.emit(eventChannel, {}, e3);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledWith(e3);
    expect(first).toHaveBeenCalledTimes(3);

    unsubscribe1();
    unsubscribe2();
    unsubscribe3();
    ipc.emit(eventChannel, {}, { token: 'tok-4', sessionId: 'sess-c' });
    expect(first).toHaveBeenCalledTimes(3);
    expect(third).toHaveBeenCalledTimes(1);

    const late = vi.fn();
    const unsubscribeLate = bridge.onDesktopAutomationHandbackContinue!(late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late.mock.calls[0]?.[0]).toMatchObject({ token: 'tok-4', sessionId: 'sess-c' });
    unsubscribeLate();
    expect(ipc.listenerCount(eventChannel)).toBe(1);

    invokeMock.mockClear();
    await bridge.desktopAutomationTakeover!('s1');
    expect(invokeMock).toHaveBeenNthCalledWith(1, channels.TAKEOVER, { sessionId: 's1' });
    await bridge.desktopAutomationTakeover!();
    expect(invokeMock).toHaveBeenNthCalledWith(2, channels.TAKEOVER, undefined);
    await bridge.desktopAutomationTakeover!(null);
    expect(invokeMock).toHaveBeenNthCalledWith(3, channels.TAKEOVER, undefined);
    await bridge.desktopAutomationHandback!({ resume: false });
    expect(invokeMock).toHaveBeenNthCalledWith(4, channels.HANDBACK, { resume: false });
  } finally {
    vi.doUnmock('electron');
    vi.resetModules();
  }
});
