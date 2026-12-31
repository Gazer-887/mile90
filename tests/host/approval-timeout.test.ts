import { expect, test, vi } from 'vitest';
import { runWithFiniteApprovalTimeout } from '../../src/core/session/approval-and-question.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import type { ApprovalRequest, RunEvent } from '../../src/shared/contracts.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { registerSessionExecutionHandlers } from '../../src/host/ipc/session-execution.js';
import { createIsolatedTestContext, MutableClock } from '../core/test-helpers.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

function createApprovalFlow(approvalTimeoutMs = DEFAULT_HOST_APP_SETTINGS.approvalTimeoutMs, interactive = true) {
  const clock = new MutableClock();
  const dirs = createIsolatedTestContext('jsll-approval-timeout-');
  const storage = new SqliteStorage({ dataDir: dirs.dataDir, workspaceRoots: [dirs.workspaceDir], requireTestMarker: true, clock });
  const service: SessionService = new SessionService({
    storage,
    clock,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, approvalTimeoutMs }),
    approvalPort: interactive ? { requestApproval: (request, signal) => service.registerInteractiveApproval(request, { signal }) } : undefined,
  });
  const session = service.createSession({ title: '审批时限', workspaceRoot: dirs.workspaceDir });
  const handlers = new Map<string, (sender: unknown, raw: unknown) => unknown>();
  registerSessionExecutionHandlers(
    (channel, handler) => { handlers.set(channel, handler); },
    (schema, raw) => schema.parse(raw),
    service,
    { getPendingApprovals: (id) => service.listPendingApprovals(id), resolveStagedDragSource: () => null },
  );
  const begin = (toolName: string) => {
    const turn = storage.createTurn({ id: `turn_${toolName}`, sessionId: session.id, providerId: null, modelId: null });
    return service.requestAndAuditApproval({
      sessionId: session.id, turnId: turn.id, callId: `call_${toolName}`,
      action: { toolName, actionType: 'exec' },
      summary: '运行命令', consequence: '在工作区运行测试',
    });
  };
  return {
    clock, service, session, begin,
    pendingCards: () => service.listPendingApprovals(session.id),
    invoke: (channel: string, raw: unknown) => handlers.get(channel)!(null, raw),
    cleanup: () => { storage.close(); dirs.cleanup(); },
  };
}

test('定时任务通过宿主发起审批时，无限等待设置使用有限回退时限', async () => {
  const started = Promise.withResolvers<string>();
  const harness = createIpcTestHarness({ providerPort: {
    name: 'scheduled-approval', async *streamTurn(request, signal) {
      started.resolve(request.sessionId);
      await runtime.service.requestAndAuditApproval({
        sessionId: request.sessionId, turnId: request.turnId, callId: request.callId,
        action: { toolName: 'run_command', actionType: 'exec' },
        summary: '执行检查', consequence: '需要批准', requireUserApproval: true, signal,
      });
      yield { type: 'finish', finishReason: 'stop' };
    },
  } });
  const { runtime } = harness;
  let sessionId: string | undefined;
  try {
    runtime.updateSettings({ approvalTimeoutMs: null });
    const task = runtime.savePersonalSchedule({ name: '定时审批', prompt: '运行检查', permissionMode: 'ask',
      schedule: { kind: 'interval', intervalMinutes: 10 } });
    const pending = runtime.runPersonalScheduleNow(task.id);
    sessionId = await started.promise;
    await expect.poll(() => runtime.service.listPendingApprovals(sessionId!)[0]).toMatchObject({
      timeoutMs: 120_000, canExtendTimeout: false,
    });
    const approval = runtime.service.listPendingApprovals(sessionId)[0]!;
    runtime.respondApproval({ sessionId, approvalId: approval.id, decision: 'denied' });
    await expect(pending).resolves.toMatchObject({ status: 'failed', sessionId });
  } finally {
    if (sessionId && runtime.storage.getSession(sessionId)?.activeTurnId) runtime.service.stop(sessionId);
    await harness.cleanupAsync();
  }
});

test('桌面审批延时 IPC 更新待处理卡片，越过原截止点仍可审批', async () => {
  const h = createApprovalFlow();
  vi.useFakeTimers();
  try {
    const { service, session, pendingCards, clock, invoke } = h;
    const events: RunEvent[] = [];
    const unsubscribe = service.subscribe(session.id, (event) => events.push(event));
    const pending = h.begin('run_command');
    await vi.waitFor(() => expect(pendingCards()).toHaveLength(1));
    const [request] = pendingCards();
    expect(request).toMatchObject({ timeoutMs: 300_000, canExtendTimeout: true });
    expect(Date.parse(request.expiresAt) - clock.nowMs()).toBe(300_000);
    expect(() => invoke(IPC_CHANNELS.SESSION_EXTEND_APPROVAL_TIMEOUT, { approvalId: request.id, extraMs: 0 })).toThrow();
    const extended = invoke(IPC_CHANNELS.SESSION_EXTEND_APPROVAL_TIMEOUT, { approvalId: request.id }) as ApprovalRequest;
    expect(extended).toMatchObject({ id: request.id, extendedByMs: 300_000 });
    expect(Date.parse(pendingCards()[0].expiresAt) - Date.parse(request.expiresAt)).toBe(300_000);
    expect(invoke(IPC_CHANNELS.SESSION_EXTEND_APPROVAL_TIMEOUT, { approvalId: request.id, extraMs: 60_000 }))
      .toMatchObject({ extendedByMs: 360_000 });
    expect(Date.parse(pendingCards()[0].expiresAt) - Date.parse(request.expiresAt)).toBe(360_000);
    expect(events.filter(({ type }) => type === 'approval.requested')).toHaveLength(1);

    clock.advanceMs(300_001);
    await vi.advanceTimersByTimeAsync(300_001);
    expect(pendingCards()).toHaveLength(1);
    expect(invoke(IPC_CHANNELS.SESSION_RESPOND_APPROVAL, { sessionId: session.id, approvalId: request.id, decision: 'approved' })).toBeNull();
    await expect(pending).resolves.toMatchObject({ audit: { decision: 'approved' } });
    expect(() => invoke(IPC_CHANNELS.SESSION_EXTEND_APPROVAL_TIMEOUT, { approvalId: request.id })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    unsubscribe();
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});

test('无人值守的审批从无限等待回退到有限时限', async () => {
  const scheduled = createApprovalFlow(null);
  const headless = createApprovalFlow(null, false);
  vi.useFakeTimers();
  try {
    const headlessEvents: RunEvent[] = [];
    headless.service.subscribe(headless.session.id, (event) => headlessEvents.push(event));
    await expect(headless.begin('run_command')).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(headlessEvents.find(({ type }) => type === 'approval.requested')?.payload)
      .toMatchObject({ request: { timeoutMs: 120_000, canExtendTimeout: false } });
    expect(headless.pendingCards()).toHaveLength(0);

    const pending = runWithFiniteApprovalTimeout(scheduled.session.id, () => scheduled.begin('run_command'));
    await vi.waitFor(() => expect(scheduled.pendingCards()).toHaveLength(1));
    const [request] = scheduled.pendingCards();
    expect(request).toMatchObject({ timeoutMs: 120_000, canExtendTimeout: false });
    expect(() => scheduled.service.extendApprovalTimeout(request.id)).toThrow();
    const denied = expect(pending).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    scheduled.clock.advanceMs(120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    await denied;
    expect(scheduled.pendingCards()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    headless.cleanup();
    scheduled.cleanup();
  }
});

test.each([
  { configured: 120_000, expected: 900_000 },
  { configured: 1_800_000, expected: 1_800_000 },
  { configured: null, expected: null },
])('退出计划遵守 15 分钟下限及无限等待设置（$configured）', async ({ configured, expected }) => {
  const h = createApprovalFlow(configured);
  vi.useFakeTimers();
  try {
    const pending = h.begin('exit_plan_mode');
    await vi.waitFor(() => expect(h.pendingCards()).toHaveLength(1));
    const [request] = h.pendingCards();
    expect(request).toMatchObject({ timeoutMs: expected, canExtendTimeout: expected !== null });
    if (expected === null) {
      expect(() => h.service.extendApprovalTimeout(request.id)).toThrow();
      h.clock.advanceMs(2_000_000);
      await vi.advanceTimersByTimeAsync(2_000_000);
      expect(h.pendingCards()).toHaveLength(1);
      h.service.submitInteractiveApproval({ sessionId: h.session.id, approvalId: request.id, decision: 'approved' });
      await expect(pending).resolves.toMatchObject({ audit: { decision: 'approved' } });
    } else {
      expect(Date.parse(request.expiresAt) - h.clock.nowMs()).toBe(expected);
      const denied = expect(pending).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
      h.clock.advanceMs(expected);
      await vi.advanceTimersByTimeAsync(expected);
      await denied;
      expect(h.pendingCards()).toHaveLength(0);
      expect(h.service.storage.listApprovalAudits(h.session.id).at(-1)).toMatchObject({ decision: 'timedOut' });
    }
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});
