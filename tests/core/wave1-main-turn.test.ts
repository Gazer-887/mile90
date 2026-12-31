import { expect, test } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import type { ProviderPort, ProviderTurnRequest } from '../../src/core/ports.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import { createIsolatedTestContext } from './test-helpers.js';
import { controlGoalCountdown } from '../../src/core/session/goal-controller.js';
import { proposeBtwHandback, readBtwParentProgress, resolveBtwHandback } from '../../src/core/session/btw-session.js';

function fixture(providerPort: ProviderPort) {
  const ctx = createIsolatedTestContext('wave1-turn-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const service = new SessionService({ storage, providerPort,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, defaultReasoningEffort: 'high' }) });
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir, providerId: 'p', modelId: 'm' });
  return { ctx, storage, service, session, close() { service.disposeGoalRecovery(); storage.close(); ctx.cleanup(); } };
}

test('工具步正文单独落库，发送结果返回最终结论', async () => {
  const harness = fixture({
    name: 'step-split',
    async *streamTurn(request: ProviderTurnRequest) {
      yield { type: 'text-delta', delta: '先检查' } as const;
      await request.takePendingInjections?.();
      yield { type: 'text-delta', delta: '检查完成' } as const;
      yield { type: 'reasoning-delta', delta: 'reasoning' } as const;
      yield { type: 'text-delta', delta: '\n结论' } as const;
      yield { type: 'finish', finishReason: 'stop' } as const;
    },
  });
  try {
    const { service, session, storage } = harness;
    const result = await service.send({ sessionId: session.id, text: '检查', providerId: 'p', modelId: 'm' });
    const messages = storage.listMessages(session.id).filter(message => message.role === 'assistant');
    expect(messages.map(({ content, status }) => [content, status])).toEqual([
      ['先检查', 'completed'], ['检查完成\n\n结论', 'completed'],
    ]);
    expect(result.assistantMessage?.id).toBe(messages[1]?.id);
  } finally {
    harness.close();
  }
});

test('计划说明只进入尾部，默认推理强度和 inspect_app 指引进入真实发送路径', async () => {
  const requests: ProviderTurnRequest[] = [];
  const f = fixture({ name: 'capture', async *streamTurn(request) {
    requests.push(request);
    yield { type: 'text-delta', delta: '结果' };
    yield { type: 'finish', finishReason: 'stop' };
  } });
  try {
    f.service.setWorkMode({ sessionId: f.session.id, mode: 'plan' });
    await f.service.send({ sessionId: f.session.id, text: '规划' });
    f.service.setWorkMode({ sessionId: f.session.id, mode: 'chat' });
    await f.service.send({ sessionId: f.session.id, text: '执行', reasoningEffort: 'low' });
    const [plan, chat] = requests;
    expect(plan!.messages.slice(0, plan!.turnTailStart)).toEqual(chat!.messages.slice(0, plan!.turnTailStart));
    expect(plan!.messages.slice(0, plan!.turnTailStart).map(m => m.content).join('\n')).toContain('inspect_app');
    expect(plan!.messages.slice(plan!.turnTailStart).map(m => m.content).join('\n')).toContain('五阶段工作流');
    expect(chat!.messages.map(m => m.content).join('\n')).not.toContain('五阶段工作流');
    expect(requests.map(request => request.reasoningEffort)).toEqual(['high', 'low']);
  } finally { f.close(); }
});

test('Goal 倒计时支持输入让位与立即继续，两次验证不可用后停止且内部输入保持隐身', async () => {
  const f = fixture({ name: 'goal', async *streamTurn() {
    yield { type: 'text-delta', delta: '正在核实' };
    yield { type: 'finish', finishReason: 'stop' };
  }, async completeOnce(request) {
    expect(request.maxOutputTokens).toBeGreaterThanOrEqual(1200);
    expect(request.prompt).toContain('当前待办');
    expect(request.prompt).toContain('正在核实');
    return '';
  } });
  try {
    const sessionId = f.session.id;
    f.service.setSessionGoal({ sessionId, objective: '目标', continuation: true });
    await f.service.send({ sessionId, text: '开始' });
    await expect.poll(() => f.service.listEvents(sessionId).find(event => event.type === 'goal.countdown')).toBeDefined();
    const event = f.service.listEvents(sessionId).find(event => event.type === 'goal.countdown');
    const countdownId = event!.payload.id;
    expect(controlGoalCountdown(f.storage, { sessionId, countdownId, action: 'set_typing', typing: true })).toBe(true);
    expect(f.service.listEvents(sessionId).at(-1)).toMatchObject({ payload: { status: 'typing' } });
    expect(controlGoalCountdown(f.storage, { sessionId, countdownId, action: 'continue_now' })).toBe(true);
    await expect.poll(() => f.storage.getSessionGoal(sessionId)).toMatchObject({ status: 'paused', rounds: 1,
      blockedReason: expect.stringContaining('连续两次') });
    expect(f.storage.listMessages(sessionId).filter(message => message.role === 'user').at(-1)?.visibility).toBe('internal');
    expect(controlGoalCountdown(f.storage, { sessionId, countdownId, action: 'continue_now' })).toBe(false);
  } finally { f.close(); }
});

test('验证器将可选清理交给用户时暂停 Goal，等待用户决策', async () => {
  const f = fixture({ name: 'goal-wait', async *streamTurn() {
    yield { type: 'text-delta', delta: '交付完成。由你决定是否清理临时文件。' };
    yield { type: 'finish', finishReason: 'stop' };
  }, async completeOnce() {
    return JSON.stringify({ state: 'waiting_user', reason: '等待你决定是否清理' });
  } });
  try {
    const sessionId = f.session.id;
    f.service.setSessionGoal({ sessionId, objective: '交付成品', continuation: true });
    await f.service.send({ sessionId, text: '开始' });
    await expect.poll(() => f.storage.getSessionGoal(sessionId)).toMatchObject({
      status: 'paused', rounds: 0, blockedReason: '等待你决定是否清理',
    });
    expect(f.service.listEvents(sessionId).find(event => event.type === 'goal.verified'))
      .toMatchObject({ payload: { verdict: 'waiting_user' } });
    expect(f.service.listEvents(sessionId).some(event => event.type === 'goal.countdown')).toBe(false);
  } finally { f.close(); }
});

test('验证器判 done 收口 Goal 时同步把 workMode 从 goal 退回 chat', async () => {
  const f = fixture({ name: 'goal-done-reset', async *streamTurn() {
    yield { type: 'text-delta', delta: '全部要求已完成并通过验证。' };
    yield { type: 'finish', finishReason: 'stop' };
  }, async completeOnce() {
    return JSON.stringify({ state: 'done', reason: '全部要求有实证达成' });
  } });
  try {
    const sessionId = f.session.id;
    f.service.setWorkMode({ sessionId, mode: 'goal' });
    f.service.setSessionGoal({ sessionId, objective: '完成收口任务', continuation: true });
    expect(f.storage.getSession(sessionId)?.workMode).toBe('goal');
    await f.service.send({ sessionId, text: '开始执行' });
    await expect.poll(() => f.storage.getSessionGoal(sessionId)).toMatchObject({ status: 'done' });
    expect(f.storage.getSession(sessionId)?.workMode).toBe('chat');
  } finally { f.close(); }
});

test('继续暂停的 Goal 会清除受阻原因并重新验证进展，不需要另发一条消息', async () => {
  let checks = 0;
  const f = fixture({ name: 'goal-resume', async *streamTurn() {
    yield { type: 'text-delta', delta: '等待确认交付。' };
    yield { type: 'finish', finishReason: 'stop' };
  }, async completeOnce() {
    checks++;
    return checks === 1
      ? JSON.stringify({ state: 'waiting_user', reason: '等待确认' })
      : JSON.stringify({ state: 'done', reason: '确认完毕' });
  } });
  try {
    const sessionId = f.session.id;
    f.service.setWorkMode({ sessionId, mode: 'goal' });
    f.service.setSessionGoal({ sessionId, objective: '确认交付', continuation: true });
    await f.service.send({ sessionId, text: '开始' });
    await expect.poll(() => f.storage.getSessionGoal(sessionId)).toMatchObject({
      status: 'paused', blockedReason: '等待确认',
    });
    expect(f.service.setSessionGoal({ sessionId, objective: '确认交付', status: 'active', continuation: true }))
      .toMatchObject({ status: 'active', blockedReason: null });
    await expect.poll(() => f.storage.getSessionGoal(sessionId)?.status).toBe('done');
    expect(checks).toBe(2);
    expect(f.storage.listTurns(sessionId)).toHaveLength(1);
    expect(f.storage.getSession(sessionId)?.workMode).toBe('chat');
  } finally { f.close(); }
});

test('延迟的 Goal 异步验证器判 done 时发出 session.goal_changed（done + chat），不需另发消息', async () => {
  let releaseVerifier!: () => void;
  const verifierGate = new Promise<void>((resolve) => { releaseVerifier = resolve; });
  const events: Array<{ type: string; payload: unknown }> = [];
  const f = fixture({ name: 'goal-async-done-event', async *streamTurn() {
    yield { type: 'text-delta', delta: '已完成全部目标要求。' };
    yield { type: 'finish', finishReason: 'stop' };
  }, async completeOnce() {
    await verifierGate;
    return JSON.stringify({ state: 'done', reason: '全部达成' });
  } });
  const unsub = f.service.subscribe(f.session.id, (ev) => { events.push({ type: ev.type, payload: ev.payload }); });
  try {
    const sessionId = f.session.id;
    f.service.setWorkMode({ sessionId, mode: 'goal' });
    f.service.setSessionGoal({ sessionId, objective: '异步完成验证', continuation: true });
    events.length = 0;
    await f.service.send({ sessionId, text: '执行任务' });
    // 轮次刚完成时验证器尚在异步等待：turn.completed 已发，但目标仍未标 done。
    expect(events.some((ev) => ev.type === 'turn.completed')).toBe(true);
    expect(events.some((ev) => ev.type === 'session.goal_changed' && (ev.payload as { goal?: { status?: string } }).goal?.status === 'done')).toBe(false);
    expect(f.storage.getSession(sessionId)?.workMode).toBe('goal');
    releaseVerifier();
    await expect.poll(() =>
      events.find((ev) => ev.type === 'session.goal_changed' && (ev.payload as { goal?: { status?: string } }).goal?.status === 'done'),
    ).toMatchObject({
      type: 'session.goal_changed',
      payload: {
        workMode: 'chat',
        goal: expect.objectContaining({ objective: '异步完成验证', status: 'done' }),
      },
    });
    expect(f.storage.getSession(sessionId)?.workMode).toBe('chat');
  } finally {
    releaseVerifier();
    unsub();
    f.close();
  }
});

test('用户发起的 Goal 轮次受理后报错，目标自动暂停并附原因且发出 session.goal_changed', async () => {
  const events: Array<{ type: string; payload: unknown }> = [];
  const f = fixture({ name: 'goal-user-turn-failed', async *streamTurn() {
    yield { type: 'text-delta', delta: '准备执行' };
    throw new Error('上游接口返回 500');
  } });
  const unsub = f.service.subscribe(f.session.id, (ev) => { events.push({ type: ev.type, payload: ev.payload }); });
  try {
    const sessionId = f.session.id;
    await expect(f.service.send({
      sessionId,
      text: '完成核心模块改造',
      modeIntent: { mode: 'goal', objective: '完成核心模块改造' },
    })).rejects.toThrow('上游接口返回 500');
    expect(f.storage.listTurns(sessionId)).toMatchObject([{ status: 'failed' }]);
    const goal = f.storage.getSessionGoal(sessionId);
    expect(goal).toMatchObject({
      objective: '完成核心模块改造',
      status: 'paused',
    });
    expect(goal?.blockedReason).toContain('本轮执行出错');
    expect(goal?.blockedReason).toContain('上游接口返回 500');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session.goal_changed',
      payload: {
        workMode: 'goal',
        goal: expect.objectContaining({
          objective: '完成核心模块改造',
          status: 'paused',
          blockedReason: expect.stringContaining('上游接口返回 500'),
        }),
      },
    }));
  } finally {
    unsub();
    f.close();
  }
});

test('/btw 读父会话的最新进度，确认前父会话草稿和历史不变', async () => {
  const f = fixture({ name: 'btw', async *streamTurn(request) {
    yield { type: 'text-delta', delta: `回复 ${request.messages.at(-1)?.content}` };
    yield { type: 'finish', finishReason: 'stop' };
  } });
  try {
    const sessionId = f.session.id;
    await f.service.send({ sessionId, text: '创建支线前' });
    const side = f.service.createSideSession({ parentSessionId: sessionId });
    await f.service.send({ sessionId, text: '后续主线进展' });
    expect(readBtwParentProgress(f.storage, side.id).messages.at(-1)?.content).toContain('后续主线进展');
    const proposal = proposeBtwHandback(f.storage, side.id, { title: '结论', summary: '已核对' });
    expect(f.storage.getSession(sessionId)?.draftText).toBe('');
    const before = f.storage.listMessages(sessionId);
    resolveBtwHandback(f.storage, { sessionId: side.id, proposalId: proposal.id, decision: 'insert_draft' });
    expect(f.storage.getSession(sessionId)?.draftText).toBe('结论\n\n已核对');
    expect(f.storage.listMessages(sessionId)).toEqual(before);
  } finally { f.close(); }
});
