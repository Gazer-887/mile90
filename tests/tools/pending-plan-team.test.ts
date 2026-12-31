import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import type { ProviderPort } from '../../src/core/ports.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import type {
  ApprovalRequest, PendingPlanTeam, RunEvent, SendMessageResult, Session, SessionDetail, TeamTemplateMember,
} from '../../src/shared/contracts.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';

const member = (name: string): TeamTemplateMember => ({
  name, role: 'executor', modelId: null, enableWrite: false, enableMcp: false,
  enableSubagent: false, workspaceMode: 'inherit', brief: null,
});

const draft = {
  requestId: 'plan-team-first',
  selection: { kind: 'team', title: '实作队\n复核', members: [member('执行席')] },
  coordinatorModel: { providerId: 'test-local', modelId: 'planner' },
} satisfies PendingPlanTeam;

function unwrap<T>(receipt: IpcEnvelope<T>): T {
  assert.ok(receipt.ok, JSON.stringify(receipt));
  return receipt.data;
}

async function fixture(orchestrated = false) {
  const planning = '整理实施计划';
  const sends: Promise<IpcEnvelope<SendMessageResult>>[] = [];
  const providerCalls: Array<{ model: string; teamReady: boolean }> = [];
  const toolReturns: Array<{ result: unknown; mode: string | undefined; teamReady: boolean }> = [];
  const teamReady = (sessionId: string): boolean => {
    const team = h.runtime.teamService.getTeamByCoordinatorSession(sessionId);
    return team !== null && h.runtime.storage.getCollaborationStartForTeam(team.id)?.status === 'ready';
  };
  const providerPort: ProviderPort = {
    name: 'offline-plan-team',
    async completeOnce(request) {
      return request.operation === 'verify' ? '{"passed":true,"reason":"已经核对","nextAction":null}' : '';
    },
    async *streamTurn(request, signal) {
      providerCalls.push({ model: request.modelId, teamReady: teamReady(request.sessionId) });
      if (request.messages.findLast((message) => message.role === 'user')?.content === planning &&
        (!orchestrated || request.modelId === 'planner')) {
        const result = await h.runtime.toolExecutor.executeTool('exit_plan_mode', { summary: '核对实施顺序' }, {
          sessionId: request.sessionId, turnId: request.turnId, callId: `${request.callId}-exit-plan`, signal,
        });
        toolReturns.push({ result, mode: h.runtime.storage.getSession(request.sessionId)?.workMode,
          teamReady: teamReady(request.sessionId) });
      }
      yield { type: 'text-delta', delta: '主会话仍可响应' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const h = createIpcTestHarness({ providerPort });
  try {
    h.runtime.storage.saveProviderConfig({
      id: 'test-local', name: '离线测试', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:19999/v1',
      defaultModelId: 'planner', models: ['planner', 'executor'],
    });
    h.runtime.updateSettings({ defaultProviderId: 'test-local', defaultModelId: 'planner' });
    if (orchestrated) h.runtime.updateSettings({ orchestrator: {
      enabled: true, planner: { providerId: 'test-local', modelId: 'planner' },
      executor: { providerId: 'test-local', modelId: 'executor' }, maxConsecutiveExecutorFailures: 2,
    } });
    const session = unwrap(await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE, {
      workspaceRoot: h.runtime.layout.defaultWorkspaceDir, workMode: 'plan',
    }));
    const sessionId = session.id;
    unwrap(await h.invoke(IPC_CHANNELS.SESSION_SUBSCRIBE, { sessionId }));
    const stage = async (next: PendingPlanTeam | null) => unwrap(await h.invoke<PendingPlanTeam | null>(
      IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, { sessionId, draft: next },
    ));
    const detail = async () => unwrap(await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId }));
    const send = (text = planning) => {
      const pending = h.invoke<SendMessageResult>(IPC_CHANNELS.SESSION_SEND, {
        sessionId, text, providerId: 'test-local', modelId: 'planner',
      });
      sends.push(pending);
      return pending.then(unwrap);
    };
    const review = () => vi.waitFor(async () => {
      const requests = unwrap(await h.invoke<ApprovalRequest[]>(IPC_CHANNELS.SESSION_PENDING_APPROVALS, { sessionId }));
      const request = requests.find((entry) => entry.action.toolName === 'exit_plan_mode');
      assert.ok(request, '真实人工审批必须已挂起');
      return request;
    });
    const respond = async (request: ApprovalRequest, decision: 'approved' | 'denied', reason: string | null = null) => {
      unwrap(await h.invoke(IPC_CHANNELS.SESSION_RESPOND_APPROVAL, { sessionId, approvalId: request.id, decision, reason }));
    };
    const mode = async (workMode: Session['workMode']) => unwrap(await h.invoke<Session>(
      IPC_CHANNELS.SESSION_SET_WORK_MODE, { sessionId, mode: workMode },
    ));
    const events = () => h.sentEvents.filter(({ channel }) => channel === IPC_CHANNELS.SESSION_EVENT)
      .flatMap(({ payload }) => (payload as { events: RunEvent[] }).events)
      .filter((event) => event.type === 'session.plan_team_changed');
    const teams = () => h.runtime.teamService.listTeams(true);
    const stop = async () => unwrap(await h.invoke(IPC_CHANNELS.SESSION_STOP, { sessionId }));
    return {
      h, sessionId, stage, detail, send, review, respond, mode, events, teams, stop, providerCalls, toolReturns,
      close: async () => {
        try {
          h.runtime.service.stop(sessionId);
          await Promise.allSettled(sends);
        } finally {
          await h.cleanupAsync();
        }
      },
    };
  } catch (error) {
    await h.cleanupAsync();
    throw error;
  }
}

test.each([
  { mode: 'chat', reason: null }, { mode: 'goal', reason: 'approve_with_goal' },
])('预选经人工批准切到 $mode 后在工具返回前只装配一次', async ({ mode, reason }) => {
  const f = await fixture();
  try {
    expect(await f.stage(draft)).toEqual(draft);
    const invalid = await f.h.invoke(IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, {
      sessionId: f.sessionId, draft: { ...draft, selection: { ...draft.selection, unexpected: 'invalid' } },
    });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect((await f.detail()).pendingPlanTeam).toEqual(draft);
    expect(f.events().map(({ payload }) => payload)).toEqual([{ draft }]);
    const sent = f.send();
    const request = await f.review();
    expect(request.consequence).toContain('\n批准执行后将自动启动团队：实作队 复核\n计划要点：核对实施顺序');
    expect((await f.detail()).session).toMatchObject({ workMode: 'plan', status: 'waitingApproval' });
    expect(f.providerCalls).toEqual([{ model: 'planner', teamReady: false }]);
    expect(f.teams()).toHaveLength(0);

    await f.respond(request, 'approved', reason);
    expect((await sent).turn.status).toBe('completed');
    if (mode === 'goal') {
      await vi.waitFor(() => expect(f.h.runtime.storage.getSessionGoal(f.sessionId)?.status).toBe('done'));
    }
    expect(f.toolReturns).toEqual([{ mode, teamReady: true, result: expect.objectContaining({ ok: true, workMode: mode }) }]);
    const detail = await f.detail();
    expect(detail.approvalAudits).toContainEqual(expect.objectContaining({ approvalId: request.id, decision: 'approved' }));
    expect(detail.pendingPlanTeam).toBeNull();
    expect(f.events().map(({ payload }) => payload)).toEqual([{ draft }, { draft: null }]);
    expect(f.teams()).toHaveLength(1);
    const [team] = f.teams();
    expect(f.h.runtime.teamService.getStatus(team!.id).members.map(({ name }) => name)).toEqual(['coordinator', '执行席']);
  } finally { await f.close(); }
});

test.each(['拒绝', '停止'] as const)('%s 保持计划模式和草稿，不创建团队', async (decision) => {
  const f = await fixture();
  try {
    await f.stage(draft);
    const sent = f.send();
    const request = await f.review();
    expect(request.consequence).toContain('批准执行后将自动启动团队：实作队 复核');
    if (decision === '拒绝') await f.respond(request, 'denied', '先校核');
    else await f.stop();
    expect((await sent).turn.status).toBe(decision === '拒绝' ? 'completed' : 'stopped');
    const detail = await f.detail();
    expect(detail.session.workMode).toBe('plan');
    expect(detail.approvalAudits).toContainEqual(expect.objectContaining({
      approvalId: request.id, decision: decision === '拒绝' ? 'denied' : 'aborted',
    }));
    expect(detail.pendingPlanTeam).toEqual(draft);
    expect(f.teams()).toHaveLength(0);
  } finally { await f.close(); }
});

test('权限钩子返回 allow 时仍需用户批准计划与预选团队', async () => {
  const f = await fixture();
  const hooks = f.h.runtime.hookEngine;
  const trigger = hooks.trigger.bind(hooks);
  const spy = vi.spyOn(hooks, 'trigger').mockImplementation((input) => input.event === 'PermissionRequest'
    ? Promise.resolve({
        blocked: false, decision: 'allow', reason: '测试自动放行', updatedInput: null,
        additionalContext: null, executedCount: 1, skippedUntrustedCount: 0,
      })
    : trigger(input));
  try {
    await f.stage(draft);
    const sent = f.send();
    const request = await f.review();
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ event: 'PermissionRequest', target: 'exit_plan_mode' }));
    expect(f.teams()).toHaveLength(0);
    await f.respond(request, 'denied');
    expect((await sent).turn.status).toBe('completed');
    expect((await f.detail()).approvalAudits).toContainEqual(expect.objectContaining({ approvalId: request.id, decision: 'denied' }));
    expect(f.teams()).toHaveLength(0);
  } finally { spy.mockRestore(); await f.close(); }
});

test.each(['撤销', '替换', '手动切走后以同请求标识重新预选'] as const)('%s 后批准旧卡不会装配团队', async (change) => {
  const f = await fixture();
  try {
    await f.stage(draft);
    const sent = f.send();
    const request = await f.review();
    expect(request.consequence).toContain('批准执行后将自动启动团队：实作队 复核');
    if (change === '替换') {
      const replacement = { ...draft, requestId: 'plan-team-replacement', selection: { ...draft.selection, title: '新队' } };
      expect(await f.stage(replacement)).toEqual(replacement);
    } else if (change === '撤销') {
      expect(await f.stage(null)).toBeNull();
    } else {
      expect((await f.mode('chat')).workMode).toBe('chat');
      expect((await f.detail()).pendingPlanTeam).toBeNull();
      expect(f.events().at(-1)?.payload).toEqual({ draft: null });
      expect(f.teams()).toHaveLength(0);
      await f.mode('plan');
      expect(await f.stage(draft)).toEqual(draft);
    }
    await f.respond(request, 'approved');
    expect((await sent).turn.status).toBe('completed');
    expect(f.toolReturns).toEqual([{ mode: 'chat', teamReady: false, result: expect.objectContaining({ ok: true }) }]);
    expect((await f.detail()).pendingPlanTeam).toBeNull();
    expect(f.teams()).toHaveLength(0);
  } finally { await f.close(); }
});

test('批准时优先复用主会话已有活动团队', async () => {
  const f = await fixture();
  try {
    await f.mode('chat');
    const team = f.h.runtime.teamService.createTeam({ coordinatorSessionId: f.sessionId, title: '已有团队' });
    await f.mode('plan');
    await f.stage(draft);
    const sent = f.send();
    await f.respond(await f.review(), 'approved');
    expect((await sent).turn.status).toBe('completed');
    expect((await f.detail()).pendingPlanTeam).toBeNull();
    expect(f.teams().map(({ id, title }) => ({ id, title }))).toEqual([{ id: team.id, title: '已有团队' }]);
    expect(f.h.runtime.storage.getCollaborationStart(draft.requestId)).toBeNull();
    expect(f.events().at(-1)?.payload).toEqual({ draft: null });
  } finally { await f.close(); }
});

test('部分席位装配失败时收回本次团队，通知脱敏错误且主会话可续聊', async () => {
  const f = await fixture();
  const service = f.h.runtime.teamService;
  const addMember = service.addMember.bind(service);
  const injected = vi.spyOn(service, 'addMember').mockImplementation(async (input, options) => {
    if (input.name === '失败席') throw new Error('席位模型不可用\nOPENAI_API_KEY=fake-credential');
    return addMember(input, options);
  });
  try {
    await f.stage({ ...draft, selection: { ...draft.selection, members: [member('执行席'), member('失败席')] } });
    const sent = f.send();
    await f.respond(await f.review(), 'approved');
    expect((await sent).turn.status).toBe('completed');
    expect(injected.mock.calls.map(([input]) => input.name)).toEqual(['执行席', '失败席']);
    const [partial] = f.teams();
    expect(partial?.archivedAt).toEqual(expect.any(String));
    expect(service.getStatus(partial!.id).members.map(({ name }) => name)).toContain('执行席');
    const failed = f.h.runtime.storage.getCollaborationStart(draft.requestId);
    expect(failed).toMatchObject({ teamId: partial!.id, status: 'failed', error: expect.stringContaining('[REDACTED]') });
    expect(failed?.error).not.toContain('fake-credential');
    const event = f.events().at(-1);
    expect(event?.payload).toMatchObject({ draft: null, error: expect.stringContaining('席位模型不可用') });
    expect(event?.payload.error).not.toContain('fake-credential');
    expect((await f.detail()).events).toContainEqual(event);
    expect((await f.send('继续聊天')).assistantMessage?.content).toBe('主会话仍可响应');
  } finally { injected.mockRestore(); await f.close(); }
});

test('双模型规划轮提交切模式后仍持租约，团队就绪才启动执行轮', async () => {
  const f = await fixture(true);
  const { storage, teamService } = f.h.runtime;
  const start = teamService.collaborationStart.bind(teamService);
  const assembly: Array<{ mode: string | undefined; turns: string[]; hasLease: boolean }> = [];
  const spy = vi.spyOn(teamService, 'collaborationStart').mockImplementation((input, assertCurrent) => {
    assembly.push({ mode: storage.getSession(f.sessionId)?.workMode,
      turns: storage.listTurns(f.sessionId).map(({ status }) => status), hasLease: storage.getSessionLease(f.sessionId) !== null });
    return start(input, assertCurrent);
  });
  try {
    await f.stage(draft);
    const sent = f.send();
    const request = await f.review();
    expect(f.teams()).toHaveLength(0);
    await f.respond(request, 'approved');
    expect((await sent).turn.status).toBe('completed');
    await vi.waitFor(() => expect(storage.listTurns(f.sessionId).map(({ status }) => status)).toEqual(['completed', 'completed']));
    expect(f.toolReturns).toEqual([{ mode: 'plan', teamReady: false, result: expect.objectContaining({ handoff: 'execute' }) }]);
    expect(assembly).toEqual([{ mode: 'chat', turns: ['completed'], hasLease: true }]);
    expect(f.providerCalls).toEqual([{ model: 'planner', teamReady: false }, { model: 'executor', teamReady: true }]);
    expect((await f.detail()).pendingPlanTeam).toBeNull();
    expect(f.teams()).toHaveLength(1);
  } finally { spy.mockRestore(); await f.close(); }
});
