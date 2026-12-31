import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { AUTOMATIC_TEAM_TITLE, type ApprovalRequest, type OrchestratorSettings } from '../../src/shared/contracts.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

const target = (modelId: string) => ({ providerId: 'local', modelId });
const config: OrchestratorSettings = { enabled: true, planner: target('planner'), executor: { routeGroupId: 'exec' }, maxConsecutiveExecutorFailures: 2 };
const respondText = (content: string) => createChunkedSseResponse([
  { data: { choices: [{ delta: { content }, finish_reason: 'stop' }] } }, { data: '[DONE]' },
]);
const toolCalls = (...calls: [string, object][]) => createChunkedSseResponse([
  { data: { choices: [{ delta: { tool_calls: calls.map(([name, args], index) => ({
    index, id: `tool-${index}`, function: { name, arguments: JSON.stringify(args) },
  })) }, finish_reason: 'tool_calls' }] } }, { data: '[DONE]' },
]);

type WireRequest = { model: string; reasoning_effort?: string; stream?: boolean; tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string }> };
function createFixture(answer: (request: WireRequest, step: number) => Response | Promise<Response>, settings = config) {
  const ctx = createIsolatedTestContext('jsll-orchestration-');
  const clock = new MutableClock();
  const requests: WireRequest[] = [];
  const approvals: ApprovalRequest[] = [];
  const decision = { approved: true };
  const runtime = HostAppRuntime.create({ kind: 'cli', explicitDataDir: ctx.dataDir, testMode: true,
    workspaceRoots: [ctx.workspaceDir], clock, credentialPort: new InMemoryCredentialPort(),
    approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return { approvalId: request.id, sessionId: request.sessionId, actionDigest: request.action.actionDigest,
          decision: decision.approved ? 'approved' : 'denied', decidedByProcessId: 'test', reason: null, decidedAt: clock.nowIso() };
      },
    },
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as WireRequest;
      if (!request.stream) return Response.json({ choices: [{ message: { content: '[]' }, finish_reason: 'stop' }] });
      requests.push(request);
      return answer(request, requests.length - 1);
    },
  });
  runtime.storage.saveProviderConfig({ id: 'local', name: '离线测试', protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:19999/v1', defaultModelId: 'normal', models: ['planner', 'executor', 'normal'] });
  runtime.updateSettings({ orchestrator: settings, modelRouteGroups: [
    { id: 'exec', name: '执行路由', strategy: 'priority-fallback', cooldownSec: 180, members: [target('executor')] },
  ] });
  const { service, storage } = runtime;
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir, permissionMode: 'full' });
  return { service, storage, runtime, session, requests, approvals, decision,
    file: (name: string) => path.join(ctx.workspaceDir, name),
    send: () => service.send({ sessionId: session.id, text: '请规划并执行', ...target('normal') }),
    view: () => service.getSessionDetail(session.id)?.orchestrator,
    close: () => { runtime.dispose(); ctx.cleanup(); },
  };
}

const toolNames = (request: WireRequest) => request.tools?.map(tool => tool.function.name) ?? [];

test('单轮规划在批准前拒写、批准后解除本轮限制，下轮保留会话原模式', async () => {
  const f = createFixture(async (_request, step) => {
    if (step === 0) {
      const activeTurn = f.storage.getSession(f.session.id)?.activeTurnId;
      expect(activeTurn).toBeTruthy();
      await expect(f.runtime.toolExecutor.gate.authorizeWrite({
        sessionId: f.session.id, turnId: activeTurn!, callId: 'verify-plan-gate',
        toolName: 'write_file', rawPath: 'direct-gate.txt',
        beforeContentHash: null, afterContentHash: null, newSizeBytes: 1,
        summary: '单轮规划回归', consequence: '校验真实写入权限',
      })).rejects.toThrow(/当前会话处于计划模式/);
      return toolCalls(
        ['write_file', { path: 'before-approval.txt', content: '不可写' }],
        ['exit_plan_mode', { summary: '只创建 approved-once.txt' }],
      );
    }
    if (step === 1) return toolCalls(['write_file', { path: 'approved-once.txt', content: '获批后已写' }]);
    if (step === 3) return toolCalls(['write_file', { path: 'next-turn.txt', content: '下轮独立执行' }]);
    return respondText('完成');
  }, { ...config, enabled: false });
  try {
    await f.service.send({ sessionId: f.session.id, text: '只规划这一轮', planForTurn: true, ...target('normal') });
    expect(toolNames(f.requests[0]!)).toContain('exit_plan_mode');
    expect(f.requests[0]!.messages.some(message => message.content.includes('当前会话处于「计划模式」'))).toBe(true);
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode']);
    expect(fs.existsSync(f.file('before-approval.txt'))).toBe(false);
    expect(fs.readFileSync(f.file('approved-once.txt'), 'utf8')).toBe('获批后已写');
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('chat');

    await f.service.send({ sessionId: f.session.id, text: '普通下一轮', ...target('normal') });
    expect(toolNames(f.requests[3]!)).toContain('write_file');
    expect(toolNames(f.requests[3]!)).not.toContain('exit_plan_mode');
    expect(fs.readFileSync(f.file('next-turn.txt'), 'utf8')).toBe('下轮独立执行');
  } finally { f.close(); }
});

test('规划同时请求 Goal，拒绝计划后没有落库 Goal 或自动执行', async () => {
  const f = createFixture((_request, step) => step === 0
    ? toolCalls(['exit_plan_mode', { summary: '未经批准的目标' }])
    : respondText('等待你确认'), { ...config, enabled: false });
  try {
    f.decision.approved = false;
    await f.service.send({
      sessionId: f.session.id, text: '为这个目标做计划', planForTurn: true, goalAfterPlan: true, ...target('normal'),
    });
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode']);
    expect(f.storage.getSessionGoal(f.session.id)).toBeNull();
    expect(f.storage.listTurns(f.session.id)).toHaveLength(1);
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('chat');
  } finally { f.close(); }
});

test('规划附带的 Goal 仅在批准后落库，规划不写入会话常驻模式', async () => {
  const f = createFixture((_request, step) => {
    if (step !== 0) return respondText('已批准');
    expect(f.storage.getSessionGoal(f.session.id)).toBeNull();
    return toolCalls(['exit_plan_mode', { summary: '核对正式交付回执' }]);
  }, { ...config, enabled: false });
  try {
    await f.service.send({
      sessionId: f.session.id, text: '规划后按目标续行', planForTurn: true, goalAfterPlan: true, ...target('normal'),
    });
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode']);
    expect(f.storage.getSessionGoal(f.session.id)?.objective).toContain('核对正式交付回执');
    expect(f.storage.getSessionGoal(f.session.id)?.maxRounds).toBe(20);
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('chat');
  } finally { f.close(); }
});

test('撤回待发规划到草稿时还原 Plan 与待批准的 Goal 命令', () => {
  const f = createFixture(() => respondText('本测试不发模型'), { ...config, enabled: false });
  try {
    const item = f.service.enqueueMessage({
      sessionId: f.session.id, text: '等待处理', planForTurn: true, goalAfterPlan: true,
    });
    expect(f.service.reclaimQueuedMessage(f.session.id, item.id)).toMatchObject({
      reclaimed: true, text: '/plan /goal\n等待处理',
    });
    expect(f.storage.getSession(f.session.id)?.draftText).toBe('/plan /goal\n等待处理');
    expect(f.storage.listQueuedMessages(f.session.id)).toEqual([]);
  } finally { f.close(); }
});

test('带单轮规划的运行中插话排为独立轮，出队后仍等待审批', async () => {
  let releaseRequest!: () => void;
  const held = new Promise<void>((resolve) => { releaseRequest = resolve; });
  const f = createFixture(async (_request, step) => {
    if (step === 0) await held;
    if (step === 1) return toolCalls(['exit_plan_mode', { summary: '在排队轮单独确认' }]);
    return respondText('已处理');
  }, { ...config, enabled: false });
  const running = f.service.send({ sessionId: f.session.id, text: '当前轮', ...target('normal') });
  try {
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    const queued = await f.service.send({
      sessionId: f.session.id, text: '下一轮规划', sendMode: 'inject', planForTurn: true, ...target('normal'),
    });
    expect(queued.turn.id).toBe('');
    expect(f.storage.listQueuedMessages(f.session.id)).toMatchObject([{ mode: 'queue', attachments: { planForTurn: true } }]);
    releaseRequest();
    await running;
    await vi.waitFor(() => expect(f.storage.listTurns(f.session.id).map(turn => turn.status))
      .toEqual(['completed', 'completed']));
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode']);
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('chat');
  } finally {
    releaseRequest();
    await running.catch(() => undefined);
    f.close();
  }
});

test('运行中的规划请求在出队时才激活持久 Plan，拒绝后带目标留到下一轮批准', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = createFixture(async (_request, step) => {
    if (step === 0) await held;
    if (step === 1 || step === 3) return toolCalls(['exit_plan_mode', { summary: '核对目标进展' }]);
    return respondText('已处理');
  }, { ...config, enabled: false });
  const running = f.service.send({ sessionId: f.session.id, text: '当前轮', ...target('normal') });
  try {
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.decision.approved = false;
    const next = { sessionId: f.session.id, text: '规划下一步', sendMode: 'inject' as const,
      modeIntent: { mode: 'plan' as const, objective: '核对正式回执' }, ...target('normal') };
    await f.service.send(next);
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('chat');
    expect(f.storage.getSessionGoal(f.session.id)).toBeNull();
    expect(f.storage.listQueuedMessages(f.session.id)).toMatchObject([{ mode: 'queue' }]);
    release();
    await running;
    await vi.waitFor(() => expect(f.storage.listTurns(f.session.id).map(turn => turn.status))
      .toEqual(['completed', 'completed']));
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode']);
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('plan');
    expect(f.storage.getSessionGoal(f.session.id)).toMatchObject({
      objective: '核对正式回执', status: 'active', continuation: true,
    });
    f.decision.approved = true;
    await f.service.send({ sessionId: f.session.id, text: '同意修订后的计划', ...target('normal') });
    expect(toolNames(f.requests[3]!)).toContain('exit_plan_mode');
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode', 'exit_plan_mode']);
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('goal');
  } finally {
    release();
    await running.catch(() => undefined);
    f.close();
  }
});

test('同模式下排队写入新目标（Plan 中 /plan /goal）在出队建轮时立即发出 session.goal_changed，不等轮次结束', async () => {
  let releaseTurn1!: () => void;
  let releaseTurn2!: () => void;
  const holdTurn1 = new Promise<void>((resolve) => { releaseTurn1 = resolve; });
  const holdTurn2 = new Promise<void>((resolve) => { releaseTurn2 = resolve; });
  const events: Array<{ type: string; payload: unknown }> = [];
  const f = createFixture(async (_request, step) => {
    if (step === 0) await holdTurn1;
    if (step === 1) await holdTurn2;
    return respondText(`第 ${step + 1} 轮回复`);
  }, { ...config, enabled: false });
  f.service.setWorkMode({ sessionId: f.session.id, mode: 'plan' });
  const unsub = f.service.subscribe(f.session.id, (ev) => { events.push({ type: ev.type, payload: ev.payload }); });
  const turn1 = f.service.send({ sessionId: f.session.id, text: '先澄清需求', ...target('normal') });
  try {
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    events.length = 0;
    await f.service.send({
      sessionId: f.session.id,
      text: '批准后按目标持续执行',
      sendMode: 'inject',
      modeIntent: { mode: 'plan', objective: '同模式出队新目标' },
      ...target('normal'),
    });
    expect(f.storage.getSessionGoal(f.session.id)).toBeNull();
    releaseTurn1();
    await turn1;
    // 等第 2 轮已出队并进入模型请求（此时第 2 轮仍挂住未结束、且 workMode 一直为 plan 未变化）。
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    expect(f.storage.listTurns(f.session.id)[1]?.status).toBe('running');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session.goal_changed',
      payload: {
        workMode: 'plan',
        goal: expect.objectContaining({ objective: '同模式出队新目标', status: 'active', continuation: true }),
      },
    }));
    releaseTurn2();
    await vi.waitFor(() => expect(f.storage.listTurns(f.session.id).map((turn) => turn.status)).toEqual(['completed', 'completed']));
  } finally {
    releaseTurn1();
    releaseTurn2();
    unsub();
    await turn1.catch(() => undefined);
    f.close();
  }
});

test('计划批准后在下一轮接力，执行交回后继续由规划复核', async () => {
  const f = createFixture((request, step) => {
    if (step === 0) return toolCalls(
      ['exit_plan_mode', { summary: '写回执并核对', plan: '## 回执\n只创建 approved.txt，写入后复核。' }],
      ['write_file', { path: 'from-planner.txt', content: '不可写' }],
    );
    if (step === 1) return toolCalls(
      ['write_file', { path: 'approved.txt', content: '已执行' }],
      ['handoff_to_planner', { summary: '已写 approved.txt', reason: '核对回执' }],
      ['write_file', { path: 'after-handoff.txt', content: '不可写' }],
    );
    return respondText(request.model === 'planner' ? '复核完成' : '错误模型');
  });
  try {
    await f.send();
    await vi.waitFor(() => expect(f.storage.listTurns(f.session.id).map(turn => turn.status)).toEqual(['completed', 'completed', 'completed']), { timeout: 8000 });
    expect(f.requests.map(({ model }) => model)).toEqual(['planner', 'executor', 'planner']);
    const [plan, execute, verify] = f.requests;
    expect(toolNames(plan!)).toContain('exit_plan_mode');
    expect(toolNames(plan!)).toContain('handoff_to_planner');
    expect(execute!.tools).toEqual(plan!.tools);
    expect(verify!.tools).toEqual(plan!.tools);
    expect(execute?.messages.at(-1)?.content).toContain('写回执并核对');
    expect(verify?.messages.at(-1)?.content).toContain('已写 approved.txt');
    expect(f.approvals.map(request => request.action.toolName)).toContain('exit_plan_mode');
    expect(fs.readFileSync(f.file('approved.txt'), 'utf8')).toBe('已执行');
    expect(fs.existsSync(f.file('from-planner.txt'))).toBe(false);
    expect(fs.existsSync(f.file('after-handoff.txt'))).toBe(false);
    expect(f.view()).toMatchObject({ phase: 'plan', handoff: { reason: '核对回执' } });
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('plan');
  } finally { f.close(); }
});

test('执行路由预检失败向原会话报错，成功的规划轮保留且可继续发送', async () => {
  const f = createFixture((request, step) => {
    if (request.model === 'executor' && step < 2) return Response.json({ error: 'busy' }, { status: 503 });
    if (request.model === 'planner') return toolCalls(['exit_plan_mode', { summary: '申请执行' }]);
    return respondText('恢复执行');
  });
  const listener = vi.fn();
  const unsubscribe = f.service.subscribe(f.session.id, listener);
  try {
    const probe = f.service.createSession({ workspaceRoot: f.session.workspaceRoot, permissionMode: 'full' });
    f.service.setSessionOrchestrator({ sessionId: probe.id, enabled: false });
    await expect(f.service.send({ sessionId: probe.id, text: '预置冷却', routeGroupId: 'exec' })).rejects.toThrow('HTTP 503');
    expect(f.service.getModelRouteStatus({ groupId: 'exec' })[0]?.cooldownUntil).not.toBeNull();
    const plan = await f.send();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: f.session.id, turnId: plan.turn.id, type: 'session.orchestration_start_failed',
      payload: { error: expect.objectContaining({ detail: 'route_group_cooling' }) },
    })));
    expect(f.requests.map(({ model }) => model)).toEqual(['executor', 'executor', 'planner']);
    expect(f.storage.listTurns(f.session.id).map(({ status }) => status)).toEqual(['completed']);
    expect(f.service.getSessionDetail(f.session.id)?.events).toContainEqual(expect.objectContaining({
      turnId: plan.turn.id, type: 'session.orchestration_start_failed',
    }));
    expect(f.storage.getSessionLease(f.session.id)).toBeNull();
    f.service.getModelRouteStatus({ groupId: 'exec', reset: true });
    expect((await f.send()).assistantMessage?.content).toBe('恢复执行');
  } finally { unsubscribe(); f.close(); }
});

test('执行模型缺少凭据时编排不可用，按普通模型发送且不请求任一编排槽位', async () => {
  const f = createFixture(() => respondText('按普通模型回复'));
  try {
    f.storage.saveProviderConfig({ id: 'remote', name: '需凭据的端点', protocol: 'openai-compatible',
      baseUrl: 'https://endpoint.example/v1', defaultModelId: 'executor' });
    f.runtime.updateSettings({ orchestrator: { ...config, executor: { providerId: 'remote', modelId: 'executor' } } });
    await f.send();
    expect(f.requests.map(request => request.model)).toEqual(['normal']);
    expect(f.service.getSessionDetail(f.session.id)?.events).not.toContainEqual(expect.objectContaining({
      type: 'session.orchestration_start_failed',
    }));
    expect(f.storage.listTurns(f.session.id)).toHaveLength(1);
  } finally { f.close(); }
});

test('执行阶段连续两次失败后交回规划，切换与开关可持久化', async () => {
  const f = createFixture((request, step) => step === 0 ? toolCalls(
    ['missing_first', {}], ['missing_second', {}], ['write_file', { path: 'after-failure.txt', content: '不可写' }],
  ) : respondText(`${request.model} 已复核`));
  try {
    expect(f.service.setSessionOrchestrator({ sessionId: f.session.id, phase: 'execute' }).orchestrator?.phase).toBe('execute');
    await f.send();
    await vi.waitFor(() => expect(f.storage.listTurns(f.session.id).map(turn => turn.status)).toEqual(['completed', 'completed']));
    expect(f.requests.map(({ model }) => model)).toEqual(['executor', 'planner']);
    expect(f.requests[1]?.messages.at(-1)?.content).toContain('连续失败 2 次');
    expect(fs.existsSync(f.file('after-failure.txt'))).toBe(false);
    const disabled = f.service.setSessionOrchestrator({ sessionId: f.session.id, enabled: false });
    expect(disabled.orchestrator?.enabled).toBe(false);
    expect(disabled.session.workMode).toBe('chat');
    await f.send();
    expect(f.requests[2]?.model).toBe('normal');
  } finally { f.close(); }
});

test('拒绝计划后不发起执行轮，原会话保持只读规划', async () => {
  const f = createFixture((_, step) => step === 0 ? toolCalls(
    ['exit_plan_mode', { summary: '申请执行' }],
  ) : respondText('收到，请继续修订'));
  f.decision.approved = false;
  try {
    await f.send();
    expect(f.approvals.map(request => request.action.toolName)).toEqual(['exit_plan_mode']);
    expect(f.requests.map(request => request.model)).toEqual(['planner', 'planner']);
    expect(f.storage.listTurns(f.session.id)).toHaveLength(1);
    expect(f.view()?.phase).toBe('plan');
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('plan');
  } finally { f.close(); }
});

test('显式选择在首发使用持久阶段和模型，旧会话仍按全局默认', async () => {
  const settings = { ...config, enabled: false, planner: { ...target('planner'), reasoningEffort: 'high' } };
  const f = createFixture(({ model }) => respondText(model), settings);
  const { service, storage } = f;
  const input = { workspaceRoot: f.session.workspaceRoot, permissionMode: 'full' } as const;
  const send = (sessionId: string) => service.send({ sessionId, text: '首条消息', ...target('normal'), reasoningEffort: 'medium' });
  try {
    f.runtime.updateSettings({ modelRouteGroups: [{
      id: 'exec', name: '执行路由', strategy: 'priority-fallback', cooldownSec: 180,
      members: [{ ...target('executor'), reasoningEffort: 'low' }],
    }] });
    const plan = service.createSession({ ...input, workMode: 'goal', orchestratorEnabled: true });
    const execute = service.createSession({
      ...input, workMode: 'plan', orchestratorEnabled: true, orchestratorPhase: 'execute',
    });
    const plain = service.createSession({ ...input, orchestratorEnabled: false });
    expect(storage.getSession(plan.id)?.workMode).toBe('plan');
    expect(storage.getSession(execute.id)?.workMode).toBe('chat');
    expect(service.getSessionDetail(execute.id)?.orchestrator).toMatchObject({ enabled: true, available: true, phase: 'execute' });
    expect((await send(plan.id)).assistantMessage?.content).toBe('planner');
    expect((await send(execute.id)).assistantMessage?.content).toBe('executor');
    expect((await f.send()).assistantMessage?.content).toBe('normal');

    f.runtime.updateSettings({ orchestrator: { ...settings, enabled: true } });
    expect((await send(plain.id)).assistantMessage?.content).toBe('normal');
    expect((await f.send()).assistantMessage?.content).toBe('planner');
    expect(f.requests.map(({ model, reasoning_effort }) => [model, reasoning_effort])).toEqual([
      ['planner', 'high'], ['executor', 'low'], ['normal', undefined], ['normal', 'medium'], ['planner', 'high'],
    ]);
    const restored = service.setSessionModel(execute.id, { ...target('normal'), disableOrchestration: true });
    expect(restored.workMode).toBe('plan');
    expect(service.getSessionDetail(execute.id)?.orchestrator?.enabled).toBe(false);
  } finally { f.close(); }
});

test('创建编排选择写入失败时，会话与路由绑定一并回滚', () => {
  const f = createFixture(() => respondText('不会发送'));
  const { service, storage } = f;
  const input = { workspaceRoot: f.session.workspaceRoot, routeGroupId: 'exec' };
  const write = storage.setAppState.bind(storage);
  const writeState = vi.spyOn(storage, 'setAppState').mockImplementation((key, value) => {
    if (key.startsWith('session:orchestrator:')) throw new Error('编排状态写入失败');
    write(key, value);
  });
  try {
    expect(() => service.createSession({ ...input, orchestratorEnabled: true })).toThrow(/只能选择/);
    const before = storage.listSessions();
    expect(() => service.createSession({ ...input, orchestratorEnabled: false })).toThrow('编排状态写入失败');
    const [routeKey, orchestrationKey] = writeState.mock.calls.map(([key]) => key);
    expect(routeKey).toMatch(/^session:routeGroup:/);
    expect(orchestrationKey).toMatch(/^session:orchestrator:/);
    expect(storage.getAppState(routeKey!)).toBeUndefined();
    expect(storage.getAppState(orchestrationKey!)).toBeUndefined();
    expect(storage.listSessions()).toEqual(before);
    expect(f.requests).toHaveLength(0);
  } finally { writeState.mockRestore(); f.close(); }
});

test('切模拒绝持租约的轮次，回滚时保留预选，成功后恢复原模式并实际走新路由', async () => {
  let resume: () => void = () => undefined;
  const holdPlanner = new Promise<void>((resolve) => { resume = resolve; });
  const f = createFixture(async ({ model }, step) => {
    if (step === 0) await holdPlanner;
    return respondText(model);
  }, { ...config, enabled: false });
  const { service, storage } = f;
  const listener = vi.fn();
  let running: ReturnType<typeof service.send> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    const session = service.createSession({ workspaceRoot: f.session.workspaceRoot, workMode: 'goal', orchestratorEnabled: true });
    const objective = '核对结果';
    service.setSessionGoal({ sessionId: session.id, objective });
    const pending = { requestId: 'plan-team', selection: { kind: 'team', mode: 'auto', title: AUTOMATIC_TEAM_TITLE } } as const;
    service.setPendingPlanTeam({ sessionId: session.id, draft: pending });
    unsubscribe = service.subscribe(session.id, listener);
    const routeKey = `session:routeGroup:${session.id}`;
    const orchestrationKey = `session:orchestrator:${session.id}`;
    const pinned = { providerId: null, modelId: null, routeGroupId: 'exec', disableOrchestration: true };
    running = service.send({ sessionId: session.id, text: '开始规划' });
    await vi.waitFor(() => expect(f.requests.map(({ model }) => model)).toEqual(['planner']));
    expect(storage.getSessionLease(session.id)).not.toBeNull();
    const orchestrationBefore = storage.getAppState(orchestrationKey);
    expect(() => service.setSessionModel(session.id, pinned)).toThrow(expect.objectContaining({ code: 'LEASE_CONFLICT' }));
    expect(storage.getAppState(orchestrationKey)).toEqual(orchestrationBefore);
    expect(storage.getAppState(routeKey)).toBeUndefined();
    expect(service.getPendingPlanTeam(session.id)?.draft).toEqual(pending);
    resume();
    expect((await running).assistantMessage?.content).toBe('planner');

    listener.mockClear();
    const append = vi.spyOn(storage, 'appendRunEvent').mockImplementationOnce(() => { throw new Error('事件写入失败'); });
    try {
      expect(() => service.setSessionModel(session.id, pinned)).toThrow('事件写入失败');
      expect(storage.getAppState(orchestrationKey)).toEqual(orchestrationBefore);
      expect(storage.getAppState(routeKey)).toBeUndefined();
      expect(service.getSession(session.id)?.workMode).toBe('plan');
      expect(service.getPendingPlanTeam(session.id)?.draft).toEqual(pending);
      expect(listener).not.toHaveBeenCalled();
    } finally { append.mockRestore(); }

    const switched = service.setSessionModel(session.id, pinned);
    expect(switched).toMatchObject({ routeGroupId: 'exec', workMode: 'goal' });
    expect(service.getPendingPlanTeam(session.id)).toBeNull();
    expect(listener.mock.calls.map(([event]) => event.type)).toEqual(['session.plan_team_changed', 'session.orchestrator_changed']);
    expect((await service.send({ sessionId: session.id, text: '由路由回复' })).assistantMessage?.content).toBe('executor');
    const reenabled = service.setSessionOrchestrator({ sessionId: session.id, enabled: true });
    expect(reenabled.session.workMode).toBe('plan');
    expect(storage.getAppState(routeKey)).toBeNull();
    expect(reenabled.orchestrator).toMatchObject({ enabled: true, phase: 'plan', handoff: null });
    expect((await service.send({ sessionId: session.id, text: '重新规划' })).assistantMessage?.content).toBe('planner');
    service.setSessionGoal({ sessionId: session.id, objective, status: 'paused' });
    expect(service.setSessionModel(session.id, { ...target('normal'), disableOrchestration: true }).workMode).toBe('chat');
    expect(service.getSessionDetail(session.id)?.goal?.status).toBe('paused');
  } finally { resume(); await running?.catch(() => undefined); unsubscribe?.(); f.close(); }
});

test('组队新建使用同一份编排选择，阶段校验失败不留会话，重试保留原会话', async () => {
  const f = createFixture(({ model }) => respondText(model), { ...config, enabled: false });
  const { service, storage, runtime } = f;
  const launch = {
    requestId: 'team-orchestrator', selection: { kind: 'team', mode: 'auto', title: AUTOMATIC_TEAM_TITLE },
    createSession: { workspaceRoot: f.session.workspaceRoot, orchestratorEnabled: true },
  } as const;
  try {
    const before = storage.listSessions();
    await expect(runtime.teamService.collaborationStart(launch)).rejects.toThrow(/计划模式/);
    expect(storage.listSessions()).toEqual(before);
    expect(storage.getCollaborationStart(launch.requestId)).toBeNull();
    const execute = { ...launch, createSession: { ...launch.createSession, orchestratorPhase: 'execute' as const } };
    const first = await runtime.teamService.collaborationStart(execute);
    expect(first.status).toBe('ready');
    expect(first.session.workMode).toBe('chat');
    expect((await runtime.teamService.collaborationStart(execute)).session.id).toBe(first.session.id);
    expect(storage.listSessions().map(({ id }) => id).sort()).toEqual([...before.map(({ id }) => id), first.session.id].sort());
    expect((await service.send({ sessionId: first.session.id, text: '执行首发' })).assistantMessage?.content).toBe('executor');
  } finally { f.close(); }
});

test('编排缺槽时沿用普通发送，保留会话原模式', async () => {
  const f = createFixture(() => respondText('普通对话完成'), { ...config, executor: null });
  try {
    expect(f.view()).toMatchObject({ enabled: true, available: false });
    const sent = await f.send();
    expect(sent.assistantMessage?.content).toBe('普通对话完成');
    expect(f.requests[0]?.model).toBe('normal');
    expect(f.storage.getSession(f.session.id)?.workMode).toBe('chat');
  } finally { f.close(); }
});
