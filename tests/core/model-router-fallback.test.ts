import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { ModelRouter } from '../../src/core/provider/model-router.js';
import { compactSessionWithHooks, resolveShadowTarget } from '../../src/core/session/context-and-compact.js';
import { TOOL_LOOP_PAUSED, type LoopTurnRequest } from '../../src/core/provider/types.js';
import { forgetGoalWork } from '../../src/core/session/goal-controller.js';
import { CoreError, approvalDenied } from '../../src/core/errors.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import type { ModelRouteGroup, ProviderProtocol } from '../../src/shared/contracts.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

const protocols = ['openai-compatible', 'openai-responses', 'anthropic'] as const;
const frames = (...data: unknown[]) => createChunkedSseResponse(data.map(item => ({ data: item })));
const finish = (protocol: ProviderProtocol, text: string) => protocol === 'anthropic'
  ? frames({ type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 40, output_tokens: 5 } }, { type: 'message_stop' })
  : protocol === 'openai-responses'
    ? frames({ type: 'response.output_text.delta', delta: text },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 40, output_tokens: 5 } } })
    : frames({ choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 5 } }, '[DONE]');

function fixture(protocols: readonly ProviderProtocol[],
  answer: (provider: number, body: string, step: number) => Response | Promise<Response>,
  beforeRecordToolResult?: () => void, toolOutput = '已写入一次', settings: Partial<AppSettings> = {}) {
  const ctx = createIsolatedTestContext('jsll-route-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
  const group: ModelRouteGroup = { id: 'group', name: '可用模型', strategy: 'priority-fallback', cooldownSec: 180,
    members: protocols.map((_, index) => ({ providerId: `p${index}`, modelId: `m${index}` })),
  };
  for (const [index, protocol] of protocols.entries()) {
    storage.saveProviderConfig({ id: `p${index}`, name: `供应商 ${index}`, protocol,
      baseUrl: `http://127.0.0.1:${10001 + index}/v1`, defaultModelId: `m${index}`,
      modelOptions: { [`m${index}`]: { smart: false, overrides: { contextWindow: 1000 } } } });
  }
  const authorizations: string[] = [];
  const requests: Array<{ index: number; body: string }> = [];
  const file = path.join(ctx.workspaceDir, 'receipt.txt');
  const deny = new Set<string>();
  const service = new SessionService({ storage, clock,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, ...settings, modelRouteGroups: settings.modelRouteGroups ?? [group] }),
    providerPort: createGenericMultiProtocolProvider({ storage, credentials: new InMemoryCredentialPort(), clock, spillDir: ctx.dataDir,
      authorizeNetwork: async ({ providerId }) => {
        authorizations.push(providerId);
        if (deny.has(providerId)) throw approvalDenied('验收拒绝联网');
      },
      fetch: async (url, init) => {
        const index = Number(new URL(String(url)).port) - 10001;
        const body = String(init?.body);
        const step = requests.filter(request => request.index === index).length;
        requests.push({ index, body });
        return answer(index, body, step);
      },
      tools: {
        getSchemas: () => getToolSchemas().filter(({ name }) => name === 'write_file'),
        async executeTool() { fs.appendFileSync(file, '执行成功\n'); return { ok: true, result: toolOutput }; },
      },
      onToolEvent: event => {
        if (event.type !== 'tool-result') return;
        beforeRecordToolResult?.();
        service.recordToolMessage({ id: `msg_tool_${event.turnId}_${event.toolCallId}`, sessionId: event.sessionId, turnId: event.turnId,
          toolCallId: event.toolCallId, toolName: event.toolName, content: JSON.stringify(event.output),
          status: event.isError ? 'failed' : 'completed' });
      },
    }),
  });
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir, routeGroupId: group.id });
  return { storage, service, session, requests, authorizations, clock, deny, file, group,
    send: (text = '继续') => service.send({ sessionId: session.id, text }),
    close: () => { storage.close(); ctx.cleanup(); },
  };
}

test.each(protocols)('429 由下一协议接管，按 Retry-After 恢复主选 · %s', async protocol => {
  const next = protocols[(protocols.indexOf(protocol) + 1) % protocols.length]!;
  const f = fixture([protocol, next], (index, _, step) => index === 0 && step === 0
    ? Response.json({ error: { message: 'rate limit' } }, { status: 429, headers: { 'Retry-After': '90' } })
    : finish(index === 0 ? protocol : next, '收到回复'));
  try {
    expect(f.service.getSessionDetail(f.session.id)?.session.routeGroupId).toBe('group');
    const result = await f.send();
    expect(result.assistantMessage?.content).toBe('收到回复');
    expect(f.requests.map(request => request.index)).toEqual([0, 1]);
    expect(f.authorizations).toEqual(['p0', 'p1']);
    expect(f.storage.listRunEvents(f.session.id)).toContainEqual(expect.objectContaining({
      turnId: result.turn.id, type: 'turn.model_switched', payload: expect.objectContaining({ mode: 'retry' }),
    }));
    expect(f.service.getModelRouteStatus({ groupId: 'group' })[0]?.cooldownUntil).toBe(f.clock.nowMs() + 90_000);
    await f.send();
    f.clock.advanceMs(90_001);
    await f.send();
    expect(f.requests.map(request => request.index)).toEqual([0, 1, 1, 0]);
  } finally { f.close(); }
});

test.each([401, 402, 403])('HTTP %s 跳过同供应商备模，且可重置冷却', async status => {
  const f = fixture(['openai-compatible', 'openai-compatible'], (index, _, step) =>
    index === 0 && step === 0 ? Response.json({ error: 'unavailable' }, { status }) : finish('openai-compatible', '回复'));
  f.group.members.splice(1, 0, { providerId: 'p0', modelId: 'second-model' });
  try {
    await f.send();
    expect(f.requests.map(request => request.index)).toEqual([0, 1]);
    expect(f.service.getModelRouteStatus({ groupId: 'group' }).map(member => member.cooldownUntil)).toEqual([
      f.clock.nowMs() + 180_000, f.clock.nowMs() + 180_000, null,
    ]);
    expect(f.service.getModelRouteStatus({ groupId: 'group', reset: true }).map(member => member.cooldownUntil)).toEqual([null, null, null]);
    await f.send();
    expect(f.requests.map(request => request.index)).toEqual([0, 1, 0]);
  } finally { f.close(); }
});

test.each([
  new TypeError('fetch failed', { cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }) }),
  ...['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].map(code => Object.assign(new Error('连接失败'), { code })),
  new Error('net::ERR_NAME_NOT_RESOLVED'),
  new Error('net::ERR_PROXY_CONNECTION_FAILED'),
  new Error('无法连接模型端点'),
])('端点直连失败后切往同供应商备模并冷却故障成员 · %s', async failure => {
  const f = fixture(['openai-compatible', 'openai-compatible'], (index, body) => {
    if (index === 0 && JSON.parse(body).model === 'm0') throw failure;
    return finish('openai-compatible', '备模回复');
  });
  f.group.members.splice(1, 0, { providerId: 'p0', modelId: 'backup' });
  try {
    const result = await f.send();
    expect(result.assistantMessage?.content).toBe('备模回复');
    const retryable = ['fetch failed', 'ECONNRESET', 'ETIMEDOUT'].some(value => failure.message.includes(value) || ('code' in failure && failure.code === value));
    expect(f.requests.map(({ body }) => JSON.parse(body).model)).toEqual(retryable ? ['m0', 'm0', 'backup'] : ['m0', 'backup']);
    expect(f.authorizations).toEqual(['p0', 'p0']);
    expect(f.service.getModelRouteStatus({ groupId: 'group' }).map(member => member.cooldownUntil)).toEqual([
      f.clock.nowMs() + 180_000, null, null,
    ]);
    expect(f.storage.listRunEvents(f.session.id)).toContainEqual(expect.objectContaining({
      turnId: result.turn.id, type: 'turn.model_switched', payload: expect.objectContaining({ reason: '无法连接模型端点' }),
    }));
  } finally { f.close(); }
});

test('主动中止不切换路由或开始冷却', async () => {
  const f = fixture(['openai-compatible', 'openai-compatible'], () => { throw new DOMException('fetch failed', 'AbortError'); });
  try {
    expect((await f.send()).turn.status).toBe('stopped');
    expect(f.requests.map(request => request.index)).toEqual([0]);
    expect(f.service.getModelRouteStatus({ groupId: 'group' }).map(member => member.cooldownUntil)).toEqual([null, null]);
  } finally { f.close(); }
});

test('用户停止正在读取的流时不续接、不切模也不冷却', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const f = fixture(['openai-compatible', 'openai-compatible'], () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  try {
    const result = f.send();
    await vi.waitFor(() => expect(body.locked).toBe(true));
    expect(f.service.stop(f.session.id).stopped).toBe(true);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('SSE 未在 300ms 内释放')), 300);
      });
      expect((await Promise.race([result, timeout])).turn.status).toBe('stopped');
    } finally { clearTimeout(deadline); }
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.anything());
    expect(f.requests.map(({ index }) => index)).toEqual([0]);
    expect(f.storage.listRunEvents(f.session.id).some(event => event.type === 'turn.model_switched')).toBe(false);
    expect(f.service.getModelRouteStatus({ groupId: 'group' }).map(member => member.cooldownUntil)).toEqual([null, null]);
  } finally { f.close(); }
});

const writeArgs = { path: 'receipt.txt', content: '执行成功\n', mode: 'append' };
test('中途断流保全正文与已落盘工具结果，同轮续写时不重跑工具', async () => {
  const f = fixture(['anthropic', 'openai-compatible'], (index, body, step) => {
    if (index === 0) {
      if (step === 0) return frames(
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '旧模型思考', signature: 'opaque-signature' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'old-id', name: 'write_file', input: writeArgs } },
        { type: 'content_block_stop', index: 1 }, { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' },
      );
      if (step === 2) {
        expect(body).toContain('[模型续接]');
        expect(body).toContain('已写入一次');
        return frames();
      }
      return frames(
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '文件已经' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'unfinished', name: 'write_file', input: writeArgs } },
      );
    }
    if (step === 0) {
      expect(body).toContain('文件已经');
      expect(body).toContain('已写入一次');
      expect(body).not.toContain('opaque-signature');
      expect(body).not.toContain('旧模型思考');
      expect(body).not.toContain('old-id');
      return frames({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'new-id', function: { name: 'write_file', arguments: JSON.stringify(writeArgs) } }] }, finish_reason: 'tool_calls' }] }, '[DONE]');
    }
    expect(body).toContain('已写入一次');
    return finish('openai-compatible', '写好了。');
  });
  try {
    const result = await f.send('把回执写入文件');
    expect(result.assistantMessage?.content).toBe('写好了。');
    expect(
      f.storage.listMessages(f.session.id)
        .filter((message) => message.role === 'assistant')
        .map((message) => message.content),
    ).toEqual(['文件已经', '写好了。']);
    expect(fs.readFileSync(f.file, 'utf8')).toBe('执行成功\n');
    expect(f.storage.listMessages(f.session.id).filter(message => message.role === 'tool')).toHaveLength(1);
    expect(f.storage.listTurns(f.session.id)).toHaveLength(1);
    expect(f.requests.map(({ index }) => index)).toEqual([0, 0, 0, 1, 1]);
    expect(f.storage.listRunEvents(f.session.id)).toContainEqual(expect.objectContaining({
      turnId: result.turn.id, type: 'turn.model_switched', payload: expect.objectContaining({ mode: 'resume' }),
    }));
    const usage = f.storage.listUsageRecords(f.session.id);
    expect(new Set(usage.map(item => item.providerId))).toEqual(new Set(['p0', 'p1']));
    expect(new Set(usage.map(item => item.callId)).size).toBe(usage.length);
    expect(f.authorizations).toEqual(['p0', 'p0', 'p1']);
  } finally { f.close(); }
});

test('中断发生在写入与结果保存之间，续接不能再次执行同一写入', async () => {
  let interrupted = false;
  const f = fixture(['openai-compatible'], (_index, body, step) => {
    if (step < 2) {
      if (step === 1) expect(body).toContain('状态未知，请先用只读工具核实磁盘现状');
      return frames({ choices: [{ delta: { tool_calls: [{ index: 0, id: `write-${step}`, function: {
        name: 'write_file', arguments: JSON.stringify(writeArgs),
      } }] }, finish_reason: 'tool_calls' }] }, '[DONE]');
    }
    return finish('openai-compatible', '保留原文件，等待核实。');
  }, () => {
    if (!interrupted) {
      interrupted = true;
      throw new Error('ECONNRESET');
    }
  });
  try {
    const result = await f.send();
    expect(result.assistantMessage?.content).toBe('保留原文件，等待核实。');
    expect(fs.readFileSync(f.file, 'utf8').split('执行成功').length - 1).toBe(1);
    expect(f.requests[2]?.body).toContain('上一尝试的操作状态未知');
    expect(f.requests).toHaveLength(3);
    expect(f.storage.listTurns(f.session.id)).toHaveLength(1);
  } finally { f.close(); }
});

test('备选端点拒绝授权后收尾，不访问任何其余端点', async () => {
  const f = fixture(protocols, () => Response.json({ error: 'busy' }, { status: 503, headers: { 'Retry-After': '0' } }));
  try {
    f.deny.add('p1');
    await expect(f.send()).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(f.requests.map(request => request.index)).toEqual([0, 0]);
    expect(f.requests[0]?.body).toBe(f.requests[1]?.body);
    expect(f.authorizations).toEqual(['p0', 'p1']);
    expect(f.storage.listTurns(f.session.id)).toHaveLength(1);
  } finally { f.close(); }
});

test('Goal 验证器沿用路由组，单次补全遇限流可切换', async () => {
  const f = fixture(['openai-compatible', 'openai-compatible'], (index, body) => {
    if (JSON.parse(body).stream) return finish('openai-compatible', '工作已完成');
    if (index === 0) return Response.json({ error: 'busy' }, { status: 429 });
    return Response.json({ choices: [{ message: { content: '{"passed":true,"reason":"已有证据","nextAction":null}' } }] });
  });
  try {
    f.service.setSessionGoal({ sessionId: f.session.id, objective: '核对工作结果', continuation: true });
    await f.send();
    await vi.waitFor(() => expect(f.storage.getSessionGoal(f.session.id)?.status).toBe('done'));
    expect(f.requests.map(request => request.index)).toEqual([0, 0, 1]);
  } finally { f.close(); }
});

test.each(protocols)('单模型传输抖动重试，流断后原地续接两次 · %s', async protocol => {
  const f = fixture([protocol], (_index, _body, step) => {
    if (step === 0) return new Response(null, { status: 502, headers: { 'Retry-After': '0' } });
    if (step === 1) return new Response(null, { status: 504, headers: { 'Retry-After': '0' } });
    if (step === 2) return new Response(null, { status: 529, headers: { 'Retry-After': '0' } });
    if (step === 3) throw new Error('EOF');
    if (step === 4 || step === 5) {
      const text = step === 4 ? '前' : '中';
      if (protocol === 'anthropic') return frames({ type: 'content_block_start', index: 0, content_block: { type: 'text', text } });
      if (protocol === 'openai-responses') return frames({ type: 'response.output_text.delta', delta: text });
      return frames({ choices: [{ delta: { content: text } }] });
    }
    return finish(protocol, '后');
  });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    const result = await f.service.send({ sessionId: f.session.id, text: '续接验收', routeGroupId: null, providerId: 'p0', modelId: 'm0' });
    expect(result.assistantMessage?.content).toBe('前中后');
    expect(f.requests).toHaveLength(7);
    expect(f.requests.slice(0, 5).every(({ body }) => body === f.requests[0]?.body)).toBe(true);
    expect(f.requests[5]?.body).toContain('[模型续接]');
    const switches = f.storage.listRunEvents(f.session.id).filter(event => event.type === 'turn.model_switched');
    expect(switches).toHaveLength(2);
    expect(switches.every(({ payload }) => payload.mode === 'resume' && payload.from.modelId === payload.to.modelId)).toBe(true);
  } finally { random.mockRestore(); f.close(); }
}, 12_000);

test('单模型持续断流时最多原地续接两次，原轮次失败', async () => {
  const f = fixture(['openai-compatible'], () => frames({ choices: [{ delta: { content: '片段' } }] }));
  try {
    await expect(f.service.send({ sessionId: f.session.id, text: '断流封顶', routeGroupId: null, providerId: 'p0', modelId: 'm0' }))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR', detail: 'stream_disconnected' });
    expect(f.requests).toHaveLength(3);
    expect(f.storage.listTurns(f.session.id).map(({ status }) => status)).toEqual(['failed']);
  } finally { f.close(); }
}, 12_000);


test('模型切换沿用已剪枝工具结果的 spillId，最近十步仍提供全文', async () => {
  const output = `工作摘要 ${'输出材料'.repeat(240)} 原文尾部`;
  const f = fixture(['openai-compatible', 'openai-compatible'], (index, _body, step) => {
    if (index !== 0) return finish('openai-compatible', '切模完成');
    if (step === 11) return Response.json({ error: 'rate limit' }, { status: 429, headers: { 'Retry-After': '90' } });
    return frames({ choices: [{ delta: { tool_calls: [{ index: 0, id: `tc_${step}`, function: {
      name: 'write_file', arguments: JSON.stringify({ ...writeArgs, content: `step ${step}` }),
    } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 780, completion_tokens: 4 } }, '[DONE]');
  }, undefined, output);
  try {
    const result = await f.send();
    expect(result.assistantMessage?.content).toBe('切模完成');
    const before = f.requests.filter((request) => request.index === 0).at(-1)?.body;
    const after = f.requests.find((request) => request.index === 1)?.body;
    const toolOutput = (body: string | undefined) => (JSON.parse(body!) as { messages: Array<{ role: string; content: string }> })
      .messages.filter((message) => message.role === 'tool' || message.content?.includes('read_tool_output'));
    const pruned = toolOutput(before).find((item) => item.content.includes('read_tool_output'));
    expect(pruned?.content).toContain('spillId');
    const { spillId } = JSON.parse(pruned!.content) as { spillId: string };
    expect(after).toContain(spillId);
    expect(after?.split('原文尾部').length).toBe(11);
    expect(f.storage.listMessages(f.session.id, result.turn.id).filter((row) => row.role === 'tool')).toHaveLength(11);
  } finally { f.close(); }
});


test('五步切模后，续接记录随本轮推进达到十步龄时转成回查摘要', async () => {
  const output = `进度 ${'结果'.repeat(450)} 回查原文`;
  const f = fixture(['openai-compatible', 'openai-compatible'], (index, _body, step) => {
    if (index === 0 && step === 5) return Response.json({ error: 'rate limit' }, {
      status: 429, headers: { 'Retry-After': '90' },
    });
    if (index === 1 && step === 7) return finish('openai-compatible', '已跨模型完成');
    return frames({ choices: [{ delta: { tool_calls: [{ index: 0, id: `try_${index}_${step}`, function: {
      name: 'write_file', arguments: JSON.stringify({ ...writeArgs, content: `${index} step ${step}` }),
    } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 780, completion_tokens: 4 } }, '[DONE]');
  }, undefined, output);
  try {
    expect((await f.send()).assistantMessage?.content).toBe('已跨模型完成');
    const requests = f.requests.filter(({ index }) => index === 1);
    expect(requests[0]?.body).not.toContain('read_tool_output');
    expect(requests[0]?.body.split('回查原文').length).toBe(6);
    const final = requests[7]?.body;
    expect(final?.match(/read_tool_output/g)).toHaveLength(2);
    expect(final?.split('回查原文').length).toBe(11);
  } finally { f.close(); }
});

const busy = (retryAfterMs: number | null = null, status = 429) =>
  new CoreError('PROVIDER_ERROR', 'busy', { detail: 'http_' + status, retryAfterMs });

function healthFixture() {
  let now = 100;
  const primary = { providerId: 'a', modelId: 'm' };
  const backup = { providerId: 'b', modelId: 'm' };
  const group: ModelRouteGroup = { id: 'one', name: '组', members: [primary, backup], cooldownSec: 180, strategy: 'priority-fallback' };
  const solo = { ...group, members: [primary] };
  const other = { ...group, id: 'two', members: [primary, { ...primary, modelId: 'other' }] };
  const router = new ModelRouter(() => ({ ...DEFAULT_HOST_APP_SETTINGS, modelRouteGroups: [group, other] }), () => now);
  const expire = () => {
    router.start(solo).fallback(primary, busy());
    now += 180_000;
  };
  return { group, solo, other, router, primary, backup, expire, advance: (ms: number) => { now += ms; },
    status: () => router.status(group.id)[0]!, now: () => now };
}

test('只读预览优先健康备选，无健康备选时反复预览不抢占半开试用', () => {
  const { router, primary, backup, group, solo, expire, status } = healthFixture();
  expire();
  expect(router.preview(group)).toEqual(backup);
  for (let i = 0; i < 3; i++) expect(router.preview(solo)).toEqual(primary);
  expect(status().state).toBe('half_open');
  const probe = router.start(group);
  expect(probe.first).toEqual(primary);
  expect(status().state).toBe('probing');
  expect(router.start(group).first).toEqual(backup);
  probe.succeed(primary);
  expect(status()).toMatchObject({ state: 'ready', consecutiveFailures: 0, lastFailureReason: null });
});

test('退避封顶，首次严格遵守 Retry-After，成功后从头计数', () => {
  const { router, primary, solo, status, advance, now } = healthFixture();
  for (const [retry, delay] of [[90, 90], [1, 360], [800, 800], [null, 1440], [9999, 1440]] as const) {
    router.start(solo).fallback(primary, busy(retry === null ? null : retry * 1000));
    expect(status().cooldownUntil).toBe(now() + delay * 1000);
    advance(delay * 1000);
  }
  router.start(solo).succeed(primary);
  router.start(solo).fallback(primary, busy());
  expect(status().cooldownUntil).toBe(now() + 180_000);
});

test('取消、停止与拒绝授权保留失败次数并释放租约', () => {
  const { router, primary, solo, expire, status } = healthFixture();
  expire();
  for (const error of [null, new DOMException('timeout', 'AbortError'), approvalDenied('拒绝')]) {
    const probe = router.start(solo);
    expect(status().state).toBe('probing');
    if (error) expect(probe.fallback(primary, error)).toBeNull();
    else probe.cancel();
    expect(status()).toMatchObject({ state: 'half_open', consecutiveFailures: 1, probingSince: null });
  }
});

test.each(['fallback', 'succeed', 'cancel'] as const)('重置后迟到的 %s 不影响新试用', action => {
  const { router, primary, solo, expire, status, group } = healthFixture();
  expire();
  const old = router.start(solo);
  expect(router.status(group.id, true)[0]?.state).toBe('ready');
  expire();
  router.start(solo);
  const before = status();
  expect(before.state).toBe('probing');
  if (action === 'fallback') old.fallback(primary, busy());
  else old[action](primary);
  expect(status()).toEqual(before);
});

test.each([401, 402, 403])('跨组共享账号故障 %i，另一账号同名模型独立', code => {
  const { router, primary, backup, group, other } = healthFixture();
  expect(router.start(group).fallback(primary, busy(null, code))?.to).toEqual(backup);
  expect(router.status(other.id).map(row => row.state)).toEqual(['cooling', 'cooling']);
  expect(router.status(group.id)[1]?.state).toBe('ready');
  router.status(group.id, true);
  expect(router.status(other.id).map(row => row.state)).toEqual(['ready', 'cooling']);
});

test('全冷却和试用中的最早恢复时间，超时接管隔离旧租约', () => {
  const { router, primary, backup, group, solo, advance, status } = healthFixture();
  const attempt = router.start(group);
  attempt.fallback(primary, busy(1000));
  attempt.fallback(backup, busy(4000));
  const unavailable = (retryAfterMs: number) => expect.objectContaining({ detail: 'route_group_cooling', retryAfterMs });
  expect(() => router.start(group)).toThrowError(unavailable(1000));
  advance(1000);
  const old = router.start(group);
  expect(() => router.preview(group)).toThrowError(unavailable(3000));
  expect(() => router.start(solo)).toThrowError(unavailable(120_000));
  advance(120_000);
  expect(router.preview(solo)).toEqual(primary);
  router.start(solo);
  old.cancel();
  expect(status().state).toBe('probing');
});

test('回退重新检查并独占半开备选', () => {
  const { router, primary, backup, group } = healthFixture();
  const a = router.start(group);
  const b = router.start(group);
  router.start({ ...group, members: [backup] }).fallback(backup, busy(0));
  expect(a.fallback(primary, busy())?.to).toEqual(backup);
  expect(b.fallback(primary, busy())).toBeNull();
  expect(router.status(group.id)[1]?.state).toBe('probing');
});

test('压缩预选不消耗试用，真实停止后释放试用', async () => {
  const body = new ReadableStream<Uint8Array>();
  const f = fixture(['openai-compatible'], () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  try {
    const state = f.service['state'];
    const router = state.modelRouter;
    const primary = f.group.members[0]!;
    router.start(f.group).fallback(primary, busy(0));
    expect(resolveShadowTarget(state, f.session)).toMatchObject(primary);
    expect(router.status('group')[0]?.state).toBe('half_open');
    const result = f.send();
    await vi.waitFor(() => expect(body.locked).toBe(true));
    expect(router.status('group')[0]?.state).toBe('probing');
    f.service.stop(f.session.id);
    expect((await result).turn.status).toBe('stopped');
    expect(router.status('group')[0]).toMatchObject({ state: 'half_open', consecutiveFailures: 1 });
  } finally { f.close(); }
});

test('目标验证取消时归还试用资格', async () => {
  const f = fixture(['openai-compatible', 'openai-compatible'], () => {
    f.clock.advanceMs(2000);
    return finish('openai-compatible', '已完成');
  });
  try {
    const state = f.service['state'];
    const router = state.modelRouter;
    router.start(f.group).fallback(f.group.members[0]!, busy(1000));
    const verify = vi.spyOn(state.providerPort, 'completeOnceDetailed').mockImplementation(async request =>
      new Promise((_resolve, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('停止', 'AbortError')))));
    f.service.setSessionGoal({ sessionId: f.session.id, objective: '核对结果', continuation: true });
    await f.send();
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    expect(router.status('group')[0]?.state).toBe('probing');
    forgetGoalWork(state, f.session.id);
    await vi.waitFor(() => expect(router.status('group')[0]).toMatchObject({ state: 'half_open', consecutiveFailures: 1 }));
  } finally { f.close(); }
});

test('重置使普通请求的迟到失败失效，同账号独立重置也受保护', () => {
  const { router, primary, group, other } = healthFixture();
  const old = router.start(group);
  router.status(group.id, true);
  old.fallback(primary, busy());
  expect(router.status(group.id)[0]?.state).toBe('ready');
  const sibling = other.members[1]!;
  const active = router.start({ ...other, members: [sibling] });
  router.status(group.id, true);
  active.fallback(sibling, busy(null, 401));
  expect(router.status(other.id).map(row => row.state)).toEqual(['ready', 'cooling']);
});

test('真实发送试用成功后恢复主选并清空退避', async () => {
  const f = fixture(['openai-compatible'], () => finish('openai-compatible', '已恢复'));
  try {
    const router = f.service['state'].modelRouter;
    router.start(f.group).fallback(f.group.members[0]!, busy(0));
    expect(router.status('group')[0]?.state).toBe('half_open');
    expect((await f.send()).assistantMessage?.content).toBe('已恢复');
    expect(router.status('group')[0]).toMatchObject({ state: 'ready', consecutiveFailures: 0 });
  } finally { f.close(); }
});

test('健康 ready 并发一个成功不吞掉另一个随后的真实 429 冷却', () => {
  const { router, primary, backup, group, now } = healthFixture();
  const a = router.start(group);
  const b = router.start(group);
  expect(a.first).toEqual(primary);
  expect(b.first).toEqual(primary);
  expect(router.status(group.id)[0]).toMatchObject({ state: 'ready', cooldownUntil: null });

  a.succeed(primary);
  expect(router.status(group.id)[0]).toMatchObject({ state: 'ready', consecutiveFailures: 0 });
  expect(b.fallback(primary, busy(90_000))?.to).toEqual(backup);
  expect(router.status(group.id)[0]).toMatchObject({
    state: 'cooling', cooldownUntil: now() + 90_000, consecutiveFailures: 1,
  });

  // 反序对照：B 先真实失败冷却，A 迟到的成功不得清除 B 刚写入的冷却
  const reverse = healthFixture();
  const lateSuccess = reverse.router.start(reverse.group);
  const firstFailure = reverse.router.start(reverse.group);
  expect(firstFailure.fallback(reverse.primary, busy(90_000))?.to).toEqual(reverse.backup);
  const cooled = reverse.status();
  expect(cooled).toMatchObject({ state: 'cooling', consecutiveFailures: 1 });
  lateSuccess.succeed(reverse.primary);
  expect(reverse.status()).toEqual(cooled);
});

test('真实双会话并发：主选先成功者不吞掉另一会话随后的 429 冷却', async () => {
  const pending: Array<(response: Response) => void> = [];
  const f = fixture(['openai-compatible', 'openai-compatible'], index => {
    if (index === 1) return finish('openai-compatible', '备选接管');
    return new Promise<Response>(resolve => { pending.push(resolve); });
  });
  try {
    const secondSession = f.service.createSession({ workspaceRoot: f.session.workspaceRoot, routeGroupId: f.group.id });
    const pa = f.send('并发 A');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const pb = f.service.send({ sessionId: secondSession.id, text: '并发 B' });
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    // 前提校准：两请求均已并发打到主选 p0，且主选健康表中无冷却/试用占用
    expect(f.requests.map(request => request.index)).toEqual([0, 0]);
    expect(f.service.getModelRouteStatus({ groupId: 'group' })[0]).toMatchObject({ state: 'ready', cooldownUntil: null });

    pending[0]!(finish('openai-compatible', 'A 正常完成'));
    const ra = await pa;
    expect(ra.turn.status).toBe('completed');
    expect(ra.assistantMessage?.content).toBe('A 正常完成');

    pending[1]!(Response.json({ error: 'rate limit' }, { status: 429, headers: { 'Retry-After': '90' } }));
    const rb = await pb;
    expect(rb.turn.status).toBe('completed');
    expect(rb.assistantMessage?.content).toBe('备选接管');
    expect(f.requests.map(request => request.index)).toEqual([0, 0, 1]);
    expect(f.service.getModelRouteStatus({ groupId: 'group' })[0]).toMatchObject({
      state: 'cooling', cooldownUntil: f.clock.nowMs() + 90_000, consecutiveFailures: 1,
    });
  } finally { f.close(); }
});

test('401 跨组传播只冷却未被重置的同账号成员并排除同账号候选', () => {
  const m0 = { providerId: 'a', modelId: 'm0' };
  const m1 = { providerId: 'a', modelId: 'm1' };
  const m2 = { providerId: 'a', modelId: 'm2' };
  const b0 = { providerId: 'b', modelId: 'm0' };
  const c9 = { providerId: 'c', modelId: 'm9' };
  const makeGroup = (id: string, members: ModelRouteGroup['members']): ModelRouteGroup => ({
    id, name: id, members, strategy: 'priority-fallback', cooldownSec: 180,
  });
  const g1 = makeGroup('g1', [m0, m1, b0]);
  const gm1 = makeGroup('gm1', [m1]);
  const gOther = makeGroup('gOther', [c9, m2]);
  const router = new ModelRouter(
    () => ({ ...DEFAULT_HOST_APP_SETTINGS, modelRouteGroups: [g1, gm1, gOther] }), () => 1000,
  );

  router.start(gm1).fallback(m1, busy(0));
  expect(router.status('gm1')[0]?.state).toBe('half_open');
  const a = router.start(g1);
  expect(a.first).toEqual(m0);

  // B 在另一个组手动重置 m1：m1 代际推进到 A 的快照之后
  expect(router.status('gm1', true)[0]?.state).toBe('ready');
  expect(a.fallback(m0, busy(null, 401))?.to).toEqual(b0);

  // m0 冷却；m1 因快照后被重置而不被误伤；同组异账号 b0 接管且不被 401 冷却；
  // 跨组未重置的同账号 m2 仍收到 401 传播冷却，无关账号 c9 不动。
  expect(router.status('g1').map(row => row.state)).toEqual(['cooling', 'ready', 'ready']);
  expect(router.status('gm1')[0]?.state).toBe('ready');
  expect(router.status('gOther').map(row => row.state)).toEqual(['ready', 'cooling']);
});

test('status 轮询不抢未超时试用，超时回收保留退避且不覆盖新租约', () => {
  const { router, primary, group, solo, expire, advance, now } = healthFixture();
  expire();
  const old = router.start(solo);
  const probingSince = now();
  const before = router.status(group.id)[0];
  expect(before).toMatchObject({ state: 'probing', probingSince, consecutiveFailures: 1 });

  advance(60_000);
  expect(router.status(group.id)[0]).toEqual(before);
  expect(router.status(group.id)[0]).toEqual(before);

  advance(60_000);
  const reclaimed = router.status(group.id)[0];
  expect(reclaimed).toMatchObject({ state: 'half_open', probingSince: null, consecutiveFailures: 1 });
  expect(router.status(group.id)[0]).toEqual(reclaimed);

  const current = router.start(solo);
  expect(current.first).toEqual(primary);
  const afterNewLease = router.status(group.id)[0];
  expect(afterNewLease).toMatchObject({ state: 'probing', consecutiveFailures: 1 });
  old.cancel(primary);
  old.succeed(primary);
  expect(old.fallback(primary, busy())).toBeNull();
  expect(router.status(group.id)[0]).toEqual(afterNewLease);
});

test('工具循环软预算暂停归还半开试用且不计故障也不误报成功', async () => {
  const f = fixture(['openai-compatible'], () => finish('openai-compatible', '不应走网络'));
  try {
    const state = f.service['state'];
    const router = state.modelRouter;
    const primary = f.group.members[0]!;
    router.start(f.group).fallback(primary, busy(0));
    expect(router.status('group')[0]).toMatchObject({ state: 'half_open', consecutiveFailures: 1 });

    let confirms = 0;
    const streamSpy = vi.spyOn(state.providerPort, 'streamTurn').mockImplementation(async function* (request) {
      confirms += 1;
      const decision = await (request as LoopTurnRequest).confirmLoopContinue?.('测试软上限');
      expect(decision).toBe('stop');
      yield { type: 'finish', finishReason: TOOL_LOOP_PAUSED };
    });
    const result = await f.send('触发软预算暂停');
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(confirms).toBe(1);
    expect(f.requests).toHaveLength(0);
    expect(result.turn.status).toBe('stopped');
    expect(router.status('group')[0]).toMatchObject({
      state: 'half_open', probingSince: null, consecutiveFailures: 1,
    });
  } finally { f.close(); }
});

test('半开试用收到中止后迟到 finish 不误报成功', async () => {
  const f = fixture(['openai-compatible'], () => finish('openai-compatible', '不应走网络'));
  try {
    const state = f.service['state'];
    const router = state.modelRouter;
    const primary = f.group.members[0]!;
    router.start(f.group).fallback(primary, busy(0));
    expect(router.status('group')[0]).toMatchObject({ state: 'half_open', consecutiveFailures: 1 });

    const streamSpy = vi.spyOn(state.providerPort, 'streamTurn').mockImplementation(async function* () {
      yield { type: 'text-delta', delta: '已输出片段' };
      f.service.stop(f.session.id);
      yield { type: 'finish', finishReason: 'stop' };
    });
    const result = await f.send('中止后迟到完成');
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(result.turn.status).toBe('stopped');
    expect(router.status('group')[0]).toMatchObject({
      state: 'half_open', probingSince: null, consecutiveFailures: 1,
    });
  } finally { f.close(); }
});

test('手动重置前的迟到成功不得清除重置后新写入的冷却', () => {
  const { router, primary, backup, group, now } = healthFixture();
  const stale = router.start(group);
  expect(stale.first).toEqual(primary);
  router.status(group.id, true);
  const fresh = router.start(group);
  expect(fresh.first).toEqual(primary);
  expect(fresh.fallback(primary, busy(90_000))?.to).toEqual(backup);
  const cooled = router.status(group.id)[0];
  expect(cooled).toMatchObject({ state: 'cooling', cooldownUntil: now() + 90_000, consecutiveFailures: 1 });

  stale.succeed(primary);
  expect(router.status(group.id)[0]).toEqual(cooled);
});

test('手动压缩只读预览半开主选不抢占试用资格', async () => {
  const f = fixture(['openai-compatible'], () => finish('openai-compatible', '正常回复'));
  try {
    await f.send('第一轮需求');
    await f.send('第二轮需求');
    const state = f.service['state'];
    const router = state.modelRouter;
    const primary = f.group.members[0]!;
    state.lastModelBySession.delete(f.session.id);
    router.start(f.group).fallback(primary, busy(0));
    expect(router.status('group')[0]).toMatchObject({ state: 'half_open', probingSince: null, consecutiveFailures: 1 });

    const anchored = [
      '### 目标约束', '保留上下文',
      '### 已验证事实', '无',
      '### 活跃文件与符号', '无',
      '### 关键决策', '无',
      '### 下一步', '继续',
    ].join('\n');
    const complete = vi.spyOn(state.providerPort, 'completeOnceDetailed').mockResolvedValue({
      text: anchored, usage: null, truncated: false, finishReason: 'stop',
    });
    const result = await compactSessionWithHooks(state, { sessionId: f.session.id });
    expect(result.compacted).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      providerId: primary.providerId, modelId: primary.modelId, operation: 'compact_summary',
    });
    expect(router.status('group')[0]).toMatchObject({
      state: 'half_open', probingSince: null, consecutiveFailures: 1,
    });
  } finally { f.close(); }
});
