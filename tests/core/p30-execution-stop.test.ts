import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import type { ProviderStreamChunk } from '../../src/core/ports.js';
import type { JsonValue } from '../../src/shared/contracts.js';
import { expect, test, vi } from 'vitest';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/generic-provider.js';
import { SessionService } from '../../src/core/session-service.js';
import { enableInteractiveLoopPrompts } from '../../src/core/session/turn-execution.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createChunkedSseResponse, createTestNetworkAuthorizer, InMemoryCredentialPort } from '../provider/sse-fixtures.js';
import { createIsolatedTestContext } from './test-helpers.js';

function fixture(toolResult: () => Promise<JsonValue>, maxToolSteps?: number, finalAfter = Infinity) {
  const ctx = createIsolatedTestContext('jsll-p30-stop-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  storage.saveProviderConfig({
    id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:9980/v1', defaultModelId: 'm',
  });
  let steps = 0;
  const providerPort = createGenericMultiProtocolProvider({
    storage,
    credentials: new InMemoryCredentialPort(),
    authorizeNetwork: createTestNetworkAuthorizer('approve'),
    fetch: async () => steps === finalAfter
      ? createChunkedSseResponse([{ data: { choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] } }])
      : createChunkedSseResponse([
      { data: { choices: [{ delta: { tool_calls: [{
        index: 0, id: `tool-${++steps}`, function: { name: 'browser_eval', arguments: '{}' },
      }] }, finish_reason: 'tool_calls' }] } },
      { data: '[DONE]' },
    ]),
    tools: {
      getSchemas: () => [{ name: 'browser_eval', description: '测试工具', parameters: { type: 'object' }, supported: true }],
      executeTool: toolResult,
    },
  });
  const service = new SessionService({ storage, providerPort, readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, maxToolSteps }) });
  const session = storage.createSession({ workspaceRoot: ctx.workspaceDir });
  const run = (id = session.id) => service.send({ sessionId: id, text: '执行', providerId: 'p', modelId: 'm' });
  return { storage, service, session, run, ctx, steps: () => steps, close: () => { storage.close(); ctx.cleanup(); } };
}

test('停止挂起工具在 300ms 内结束轮次、释放租约并广播 idle', async () => {
  let started!: () => void;
  let rejectTool!: (error: Error) => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const f = fixture(() => {
    started();
    return new Promise((_, reject) => { rejectTool = reject; });
  });
  try {
    const events: string[] = [];
    f.service.subscribe(f.session.id, (event) => events.push(event.type));
    const run = f.run();
    await Promise.race([entered, run.then(() => { throw new Error('轮次未调用测试工具'); })]);
    f.service.stop(f.session.id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('挂起工具未在 300ms 内停止')), 300);
      });
      expect((await Promise.race([run, deadline])).turn.status).toBe('stopped');
    } finally {
      clearTimeout(timer);
    }
    rejectTool(new Error('底层迟到失败'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toContain('turn.stopped');
    expect(f.storage.getSession(f.session.id)?.status).toBe('idle');
    expect(f.storage.getSessionLease(f.session.id)).toBeNull();
  } finally { f.close(); }
});

test('只有具备交互订阅的主会话才弹停滞确认，停止后 Goal 为 paused', async () => {
  for (const [kind, interactive, subscribed] of [
    ['main', true, true], ['main', true, false], ['main', false, true], ['subagent', true, true], ['member', true, true],
  ] as const) {
    const f = fixture(async () => ({ ok: false, code: 'NOT_FOUND', message: '固定错误' }));
    try {
      if (interactive) enableInteractiveLoopPrompts(f.service);
      const session = kind === 'main' ? f.session :
        f.storage.createSession({ kind, workspaceRoot: f.ctx.workspaceDir, parentSessionId: f.session.id });
      if (kind === 'main') f.service.setSessionGoal({ sessionId: session.id, objective: '核对', continuation: true });
      const ask = vi.spyOn(f.service, 'askUserQuestions');
      if (subscribed) f.service.subscribe(session.id, (event) => {
        if (event.type !== 'question.requested') return;
        const { id: requestId, questions } = event.payload.request;
        const question = questions[0]!;
        queueMicrotask(() => f.service.submitUserQuestion({
          sessionId: session.id, requestId, answers: { [question.question]: question.options[2]!.label },
        }));
      });
      const outcome = await f.run(session.id);
      expect(f.steps()).toBe(6);
      expect(ask).toHaveBeenCalledTimes(kind === 'main' && interactive && subscribed ? 1 : 0);
      expect(outcome.turn.status).toBe('stopped');
      expect(outcome.turn.error).toBeNull();
      if (kind === 'main') expect(f.storage.getSessionGoal(session.id)?.status).toBe('paused');
    } finally { f.close(); }
  }
});

test('陈旧 running 会话停止后落库并广播 idle', () => {
  const f = fixture(async () => ({}));
  try {
    const turn = f.storage.createTurn({ id: 'stale-turn', sessionId: f.session.id, providerId: 'p', modelId: 'm' });
    f.storage.updateSessionStatus(f.session.id, 'running', turn.id);
    const statuses: string[] = [];
    f.service.subscribe(f.session.id, (event) => {
      if (event.type === 'session.status') statuses.push(event.payload.status);
    });
    expect(f.service.stop(f.session.id).stopped).toBe(true);
    expect(statuses).toEqual(['idle']);
    expect(f.service.getSessionDetail(f.session.id)?.session).toMatchObject({ status: 'idle', activeTurnId: null });
  } finally { f.close(); }
});


test('软上限确认可以续跑一段，然后放开本轮上限', async () => {
  let toolCalls = 0;
  const f = fixture(async () => ({ ordinal: ++toolCalls }), 2, 7);
  try {
    enableInteractiveLoopPrompts(f.service);
    const prompts: string[] = [];
    f.service.subscribe(f.session.id, (event) => {
      if (event.type !== 'question.requested') return;
      const { id, questions } = event.payload.request;
      const question = questions[0]!;
      prompts.push(question.question);
      const option = question.options[prompts.length === 1 ? 0 : 1]!;
      queueMicrotask(() => f.service.submitUserQuestion({
        sessionId: f.session.id, requestId: id, answers: { [question.question]: option.label },
      }));
    });
    const result = await f.run();
    expect(result.assistantMessage?.content).toBe('完成');
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('2');
    expect(prompts[1]).toContain('4');
    expect(toolCalls).toBe(7);
  } finally { f.close(); }
});

test('不响应中止的 provider 由停机兜底围栏在 1.5s 落盘并释放租约', async () => {
  const f = fixture(async () => ({}));
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const service = new SessionService({ storage: f.storage, providerPort: {
    name: 'fixture',
    async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
      start();
      await pending;
      yield { type: 'finish', finishReason: 'stop' };
    },
  } });
  try {
    const run = service.send({ sessionId: f.session.id, text: '开始', providerId: 'p', modelId: 'm' });
    await started;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    service.stop(f.session.id);
    await vi.advanceTimersByTimeAsync(1499);
    expect(f.storage.getSessionLease(f.session.id)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.storage.getSessionLease(f.session.id)).toBeNull();
    expect(f.storage.getSession(f.session.id)?.status).toBe('idle');
    expect(f.storage.listRunEvents(f.session.id).filter((event) => event.type === 'turn.stopped')).toHaveLength(1);
    expect((await run).turn.status).toBe('stopped');
    finish();
    await Promise.resolve();
    expect(f.storage.listRunEvents(f.session.id).filter((event) => event.type === 'turn.stopped')).toHaveLength(1);
  } finally {
    finish();
    vi.useRealTimers();
    f.close();
  }
});
