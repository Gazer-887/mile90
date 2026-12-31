import { expect, it, vi } from 'vitest';
import { CoreError } from '../../src/core/errors.js';
import type { ProviderStreamChunk, StoragePort } from '../../src/core/ports.js';
import { ProviderAccountPool } from '../../src/core/provider/account-pool.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/generic-provider.js';
import { ModelRouter } from '../../src/core/provider/model-router.js';
import type { ProviderAccountUsageEvent } from '../../src/core/provider/types.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { ProviderAccountStore } from '../../src/host/runtime/provider-account-store.js';
import { QuotaService } from '../../src/host/runtime/quota-service.js';
import { attachProviderExtrasIpc, registerProviderConfigHandlers } from '../../src/host/ipc/provider.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { ProviderExtrasStore } from '../../src/host/runtime/provider-extras-store.js';
import type { ProviderAccountPublic, ProviderConfigPublic } from '../../src/shared/contracts.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';
const accounts = [{ id: 'a' }, { id: 'b' }];
const target = { providerId: 'p', modelId: 'm' };
const error = (detail: string) => new CoreError('PROVIDER_ERROR', detail, { detail });
const failure = (status: number) => new Response('rejected', { status, headers: { 'retry-after': '90' } });
const frames = (delta: object, finish_reason = 'stop') => createChunkedSseResponse([
  { data: { choices: [{ delta, finish_reason }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } } },
  { data: '[DONE]' },
]);
const streamReq = { ...target, sessionId: 's', callId: 'c', turnId: 't', messages: [{ role: 'user' as const, content: 'test' }], workspaceRoot: '.' };
async function drain(p: { streamTurn: (r: typeof streamReq, s: AbortSignal) => AsyncIterable<ProviderStreamChunk> }, signal = new AbortController().signal, out: ProviderStreamChunk[] = []) {
  for await (const c of p.streamTurn(streamReq, signal)) out.push(c);
  return out;
}
type PoolResolver = NonNullable<Parameters<typeof createGenericMultiProtocolProvider>[0]['accountResolver']>;
function poolProvider(pool: ProviderAccountPool, resolver: PoolResolver, fetchImpl: typeof fetch,
  baseUrl = 'https://example.com/v1', onResponse?: (info: { accountId?: string | null }) => void, tools?: Parameters<typeof createGenericMultiProtocolProvider>[0]['tools']) {
  const base = { storage: { getSession: () => ({ permissionMode: 'default' }) } as unknown as StoragePort, credentials: new InMemoryCredentialPort(), authorizeNetwork: async () => {} };
  const getProviderConfig = async () => ({ id: 'p', name: 'pool', protocol: 'openai-compatible' as const, baseUrl, defaultModelId: 'm', updatedAt: new Date().toISOString() });
  return createGenericMultiProtocolProvider({ ...base, getProviderConfig, accountPool: pool, accountResolver: resolver, fetch: fetchImpl,
    ...(onResponse ? { onResponse } : {}), ...(tools ? { tools } : {}) });
}

function fixture(answer: (n: number) => Response) {
  const pool = new ProviderAccountPool(() => 0);
  const usage: ProviderAccountUsageEvent[] = [], keys: string[] = [], chunks: ProviderStreamChunk[] = [], observed: unknown[] = [];
  const controller = new AbortController();
  const executeTool = vi.fn(async () => ({ ok: true, result: 'ok' }));
  const fetchImpl = async (_: unknown, init?: RequestInit) => {
    keys.push(new Headers(init?.headers).get('authorization') ?? '');
    return answer(keys.length);
  };
  const provider = poolProvider(pool, { listActiveAccounts: async () => accounts,
    getAccountKey: async (_, id) => 'fixture-' + id, onAccountUsage: event => usage.push(event) },
  fetchImpl as typeof fetch, 'https://example.com/v1', info => observed.push(info.accountId),
  { getSchemas: () => getToolSchemas().filter(s => s.name === 'write_file'), executeTool });
  return { pool, usage, observed, keys, chunks, executeTool, controller,
    once: () => provider.completeOnceDetailed({ ...target, system: '', prompt: 'test', timeoutMs: 3000, maxOutputTokens: 20, signal: controller.signal }),
    stream: () => drain(provider, controller.signal, chunks).then(() => undefined) };
}

it.each([429, 401])('输出前 HTTP %i 轮换成功丢弃暂存失败用量，不重复 yield 失败 callId 且只记原账号', async status => {
  const f = fixture(n => n === 1 ? failure(status) : frames({ content: 'ok' }));
  await f.stream();
  expect(f.keys).toEqual(['Bearer fixture-a', 'Bearer fixture-b']);
  expect(f.observed).toEqual(['a', 'b']);
  expect(f.usage.map(e => [e.accountId, e.status])).toEqual([['a', 'failed'], ['b', 'completed']]);
  const usageChunks = f.chunks.filter(c => c.type === 'usage');
  expect(usageChunks.map(c => [c.usage.callId, c.usage.status])).toEqual([['c', 'completed']]);
  expect(f.chunks).toContainEqual({ type: 'text-delta', delta: 'ok' });
  expect(f.pool.status(' P ', accounts).get('a')).toMatchObject({ healthState: 'cooling', cooldownUntil: status === 429 ? 90000 : 300000 });
  expect(f.pool.status('p', accounts).get('b')?.healthState).toBe('ready');
  expect(f.pool.start('p2', accounts).first.id).toBe('a');
});

it('传输失败无用量块也记账，尝试过的密钥不出现在最终错误中', async () => {
  const f = fixture(n => {
    if (n === 1) throw new Error('ECONNREFUSED');
    return new Response('fixture-a fixture-b', { status: 400 });
  });
  await expect(f.stream()).rejects.toMatchObject({ detail: 'http_400', message: expect.not.stringContaining('fixture-') });
  expect(f.usage.map(e => [e.accountId, e.status, e.totalTokens])).toEqual([['a', 'failed', 0], ['b', 'failed', 0]]);
  expect(f.chunks.filter(c => c.type === 'usage')).toHaveLength(1);
});

it('并发失败只推进一代，各自仍可改用健康备号', () => {
  const pool = new ProviderAccountPool(() => 0);
  const first = pool.start('p', accounts), second = pool.start('p', accounts);
  for (const run of [first, second]) expect(run.fallback(run.first, error('http_429'))?.to.id).toBe('b');
  expect(pool.status('p', accounts).get('a')?.consecutiveFailures).toBe(1);
});

it.each(['http_400', 'http_404', 'stuck_loop_detected'])('%s 不冷却也不轮换', detail => {
  const pool = new ProviderAccountPool(() => 0);
  const run = pool.start('p', accounts);
  expect(run.fallback(run.first, error(detail))).toBeNull();
  expect(pool.status('p', accounts).get('a')?.healthState).toBe('ready');
});

it('账号列表快照后停用的备号不再交付凭据', async () => {
  const map = new Map<string, unknown>();
  const store = new ProviderAccountStore({ getAppState: k => map.get(k),
    setAppState: (k, v) => map.set(k, v), getProviderConfig: () => null }, new InMemoryCredentialPort());
  const b = await store.saveAccount({ providerId: 'p', label: 'B', apiKey: 'fixture' });
  expect(await store.getAccountKey('p', b.id, true)).toBe('fixture');
  await store.saveAccount({ providerId: 'p', accountId: b.id, label: 'B', enabled: false });
  expect(await store.getAccountKey('p', b.id, true)).toBeNull();
});

it('单次补全轮换并关联响应和用量', async () => {
  const f = fixture(n => n === 1 ? failure(401) : Response.json({
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 8 },
  }));
  expect((await f.once()).text).toBe('ok');
  expect(f.observed).toEqual(['a', 'b']);
  expect(f.usage).toMatchObject([{ accountId: 'a', status: 'failed' }, { accountId: 'b', totalTokens: 8 }]);
});

it.each(['content', 'reasoning_content'] as const)('硬反重放：输出 %s 后流失败 account2Calls 为 0、首段保留且账号 1 冷却', async field => {
  let sent = false;
  const f = fixture(() => new Response(new ReadableStream({
    pull(controller) {
      if (sent) return controller.error(error('http_500'));
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"' + field + '":"part"}}]}\n\n'));
      sent = true;
    },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  await expect(f.stream()).rejects.toMatchObject({ detail: 'http_500' });
  const account2Calls = f.keys.filter(k => k === 'Bearer fixture-b').length;
  expect(account2Calls).toBe(0);
  expect(f.keys).toEqual(['Bearer fixture-a']);
  expect(f.chunks).toContainEqual({ type: field === 'content' ? 'text-delta' : 'reasoning-delta', delta: 'part' });
  expect(f.pool.status('p', accounts).get('a')?.healthState).toBe('cooling');
  expect(f.pool.status('p', accounts).get('b')?.healthState).toBe('ready');
});

it('工具已执行后下一步限流，account2Calls 为 0 绝不重放且下轮避让', async () => {
  const f = fixture(n => n === 1 ? frames({ tool_calls: [{ index: 0, id: 'w', function: {
    name: 'write_file', arguments: JSON.stringify({ path: 'sample', content: 'ok' }),
  } }] }, 'tool_calls') : failure(429));
  await expect(f.stream()).rejects.toMatchObject({ detail: 'http_429' });
  expect(f.executeTool).toHaveBeenCalledTimes(1);
  const account2Calls = f.keys.filter(k => k === 'Bearer fixture-b').length;
  expect(account2Calls).toBe(0);
  expect(f.keys).toEqual(['Bearer fixture-a', 'Bearer fixture-a']);
  expect(f.pool.status('p', accounts).get('a')?.healthState).toBe('cooling');
  expect(f.pool.start('p', accounts).first.id).toBe('b');
});

it('并发成功不吞失败、半开互斥，取消/超时/重置与迟到旧结果不覆盖新状态', () => {
  let now = 0;
  const pool = new ProviderAccountPool(() => now, 500);
  const start = () => pool.start('p', accounts);
  const a = accounts[0]!;
  const old = start(), failed = start(), ok = start();
  ok.succeed(a);
  failed.recordFailure(a, error('http_429'));
  old.succeed(a);
  expect(start().first.id).toBe('b');
  now = 60000;
  expect(pool.status('P', accounts).get('a')?.healthState).toBe('ready');
  const probe = start();
  expect(probe.first.id).toBe('a');
  expect(start().first.id).toBe('b');
  probe.cancel();
  expect(pool.status('p', accounts).get('a')?.consecutiveFailures).toBe(1);
  const late = start();
  now += 501;
  const fresh = start();
  late.succeed(a);
  expect(pool.status('p', accounts).get('a')?.healthState).toBe('probing');
  pool.reset(' P ', ' A ');
  fresh.recordFailure(a, error('http_500'));
  expect(start().first.id).toBe('a');
  const stale = start();
  pool.reset('p');
  start().recordFailure(a, error('http_401'));
  stale.succeed(a);
  expect(pool.status('p', accounts).get('a')?.healthState).toBe('cooling');
  const staleOld = pool.start('p2', accounts);
  pool.clearProvider(' P2 ');
  pool.start('p2', accounts).recordFailure(a, error('http_401'));
  const before = pool.status('p2', accounts).get('a');
  staleOld.succeed(a);
  staleOld.recordFailure(a, error('http_401'));
  staleOld.cancel();
  expect(pool.status('p2', accounts).get('a')).toEqual(before);
});

it('全冷却按最早到期时间切到兄弟实例，手动重置双层恢复', () => {
  const pool = new ProviderAccountPool(() => 100);
  const run = pool.start('p', accounts);
  const next = run.fallback(run.first, error('http_401'))!;
  run.recordFailure(next.to, error('http_503'));
  const group = { id: 'g', name: 'g', strategy: 'priority-fallback' as const, cooldownSec: 60,
    members: [target, { ...target, modelId: 'other' }, { ...target, providerId: 'p2' }] };
  const router = new ModelRouter(() => ({ ...DEFAULT_HOST_APP_SETTINGS, modelRouteGroups: [group] }), () => 100);
  const route = router.start(group);
  let blocked: unknown;
  try { pool.start('p', accounts); } catch (e) { blocked = e; }
  expect(blocked).toMatchObject({ detail: 'provider_accounts_cooling', retryAfterMs: 30000 });
  expect(route.fallback(route.first, blocked)?.to.providerId).toBe('p2');
  expect(router.start(group).first.providerId).toBe('p2');
  router.clearProviderCooldown(' P ');
  pool.reset('p');
  expect(router.start(group).first).toEqual(target);
  expect(pool.start('p', accounts).first.id).toBe('a');
});

it('取消请求不再轮换，失败次数不增加', async () => {
  const f = fixture(() => {
    f.controller.abort();
    return failure(429);
  });
  await f.stream();
  expect(f.keys).toEqual(['Bearer fixture-a']);
  expect(f.usage).toMatchObject([{ accountId: 'a', status: 'stopped' }]);
  expect(f.pool.status('p', accounts).get('a')?.consecutiveFailures).toBe(0);
});

it('账号 2 的 200 不擦除账号 1 的 429：逐号隔离响应头窗口和计数，删除精确清理', async () => {
  const map = new Map<string, unknown>();
  const storage = { getAppState: (k: string) => map.get(k), setAppState: (k: string, v: unknown) => map.set(k, v),
    getProviderConfig: () => null };
  const quota = new QuotaService({ storage, now: () => 0 });
  const info = { ...target, nowMs: 0, headers: new Headers({ 'retry-after': '90' }) };
  quota.observeHttpResponse({ ...info, accountId: 'a', status: 429 });
  quota.observeHttpResponse({ ...info, accountId: 'b', status: 200 });
  expect(quota.listWindows({ accountId: 'a' }).map(w => w.id)).toEqual(['quota:p:a:m:header:retry-after']);
  expect(quota.listWindows({ accountId: 'b' })).toEqual([]);
  quota.observeHttpResponse({ ...info, accountId: 'a', status: 200 });
  expect(quota.listWindows()).toEqual([]);
  const store = new ProviderAccountStore(storage, new InMemoryCredentialPort());
  const b = await store.saveAccount({ providerId: 'p', label: 'B' });
  const event = { providerId: 'P', accountId: 'default', status: 'completed' as const, totalTokens: 20, createdAt: new Date().toISOString() };
  store.recordAccountUsage(event);
  store.recordAccountUsage({ ...event, accountId: b.id, status: 'failed', totalTokens: 2 });
  expect((await store.listAccounts('p')).map(a => a.usage?.totalTokens)).toEqual([20, 2]);
  const before = map.get('provider_account_usage_v1');
  const read = vi.spyOn(storage, 'getAppState').mockImplementation(k => {
    if (k === 'provider_account_usage_v1') throw new Error('unavailable');
    return map.get(k);
  });
  store.recordAccountUsage(event);
  expect(map.get('provider_account_usage_v1')).toBe(before);
  read.mockRestore();
  await store.deleteAccount({ providerId: 'p', accountId: b.id });
  expect(Object.keys(map.get('provider_account_usage_v1') as object)).toEqual(['p:default']);
  await store.deleteProviderAccounts('p');
  expect(map.get('provider_account_usage_v1')).toEqual({});
  quota.observeHttpResponse({ ...info, accountId: ' a ', status: 429 });
  expect(quota.listWindows({ accountId: 'a' }).map(w => w.accountId)).toEqual(['a']);
  quota.observeHttpResponse({ ...info, accountId: '   ', status: 429 });
  expect(quota.listWindows().map(w => w.id)).toContain('quota:p:m:header:retry-after');
  quota.observeHttpResponse({ ...info, headers: new Headers(), accountId: ' ', status: 200 });
  expect(quota.listWindows().map(w => w.id)).toEqual(['quota:p:a:m:header:retry-after']);
});

it('不可轮换错误不冷却不换号（Abort/ABORTED/VALIDATION_ERROR/APPROVAL_DENIED/400/stuck_loop）并释放试用租约', () => {
  const cases: Array<[string, unknown]> = [
    ['AbortError', Object.assign(new Error('aborted'), { name: 'AbortError' })], ['ABORTED', new CoreError('ABORTED', 'aborted')],
    ['VALIDATION_ERROR', new CoreError('VALIDATION_ERROR', 'invalid')], ['APPROVAL_DENIED', new CoreError('APPROVAL_DENIED', 'denied')],
    ['http_400', error('http_400')], ['stuck_loop_detected', error('stuck_loop_detected')],
  ];
  for (const [label, err] of cases) {
    let now = 0;
    const pool = new ProviderAccountPool(() => now);
    pool.start('p', accounts).recordFailure({ id: 'a' }, error('http_429'));
    expect(pool.status('p', accounts).get('a')?.healthState, label + ' 前提：先冷却').toBe('cooling');
    now = 60000;
    const run = pool.start('p', accounts);
    expect([run.first.id, pool.status('p', accounts).get('a')?.healthState], label).toEqual(['a', 'probing']);
    expect(run.fallback(run.first, err), label + ' 不换号').toBeNull();
    expect(pool.status('p', accounts).get('a'), label + ' 不冷却且释放租约').toMatchObject({ healthState: 'ready', cooldownUntil: null, consecutiveFailures: 1 });
    expect(pool.start('p', accounts).first.id, label + ' 租约可再取').toBe('a');
  }
});

it('冷却分类基数、指数退避与 Retry-After 优先规则准确', () => {
  const pool = new ProviderAccountPool(() => 10_000);
  for (const [detail, retry, want] of [['http_401', undefined, 300_000], ['http_403', 500_000, 500_000], ['http_503', undefined, 30_000], ['http_429', 1_200_000, 1_200_000]] as const) {
    pool.reset('p');
    const run = pool.start('p', accounts);
    run.recordFailure(run.first, new CoreError('PROVIDER_ERROR', detail, { detail, ...(retry !== undefined ? { retryAfterMs: retry } : {}) }));
    expect(pool.status('p', accounts).get('a')?.cooldownUntil).toBe(10_000 + want);
  }
  let now = 0;
  const timed = new ProviderAccountPool(() => now);
  const first = timed.start('p', accounts);
  first.recordFailure(first.first, error('http_503'));
  expect(timed.status('p', accounts).get('a')?.cooldownUntil).toBe(30_000);
  now = 31_000;
  const probe = timed.start('p', accounts);
  probe.recordFailure(probe.first, error('http_503'));
  expect(timed.status('p', accounts).get('a')).toMatchObject({ healthState: 'cooling', consecutiveFailures: 2, cooldownUntil: 91_000 });
});

it('全部账号失败时最终失败用量只 yield 一次且不重复调 onAccountUsage', async () => {
  const f = fixture(n => n === 1 ? failure(429) : new Response('rejected-503', { status: 503, headers: { 'retry-after': '0' } }));
  await expect(f.stream()).rejects.toMatchObject({ detail: 'http_503' });
  const usageChunks = f.chunks.filter(c => c.type === 'usage');
  expect(usageChunks).toHaveLength(1);
  expect(usageChunks[0]).toMatchObject({ usage: { callId: 'c', status: 'failed' } });
  expect(f.usage.map(e => [e.accountId, e.status])).toEqual([['a', 'failed'], ['b', 'failed']]);
  expect(f.keys[0]).toBe('Bearer fixture-a');
  expect(f.keys.length).toBeGreaterThanOrEqual(2);
  expect(f.keys.slice(1).every(k => k === 'Bearer fixture-b')).toBe(true);
});

it('全 probing / cooling 混合与全 probing 的 earliest 有限准确，status 只读不消耗半开资格', () => {
  const blockedOf = (fn: () => unknown) => { try { fn(); } catch (e) { return e; } throw new Error('expected start to throw'); };
  let now = 1000;
  const pool = new ProviderAccountPool(() => now, 500);
  for (const [id, ms] of [['a', 90_000], ['b', 120_000]] as const) {
    pool.start('p', [{ id }]).recordFailure({ id }, new CoreError('PROVIDER_ERROR', 'http_429', { detail: 'http_429', retryAfterMs: ms }));
  }
  expect(['a', 'b'].map(id => pool.status('p', [{ id }]).get(id)!.cooldownUntil)).toEqual([91_000, 121_000]);
  now = 91_000; // a half_open（试用窗到 91_500），b 仍 cooling 到 121_000
  const probingA = pool.start('p', accounts);
  expect(probingA.first.id).toBe('a');
  for (let i = 0; i < 3; i++) expect(pool.status('p', [{ id: 'a' }]).get('a')?.healthState).toBe('probing');
  const mixedErr = blockedOf(() => pool.start('p', accounts)) as CoreError;
  expect(mixedErr).toMatchObject({ code: 'PROVIDER_ERROR', detail: 'provider_accounts_cooling', recoverable: true, retryAfterMs: 500 });
  probingA.cancel();
  expect(pool.status('p', [{ id: 'a' }]).get('a')).toMatchObject({ healthState: 'ready', consecutiveFailures: 1, cooldownUntil: null });
  now = 0;
  const pool2 = new ProviderAccountPool(() => now, 500);
  for (const id of ['a', 'b']) pool2.start('p', [{ id }]).recordFailure({ id }, error('http_503'));
  now = 30_000;
  const pA = pool2.start('p', accounts), pB = pool2.start('p', accounts);
  expect([pA.first.id, pB.first.id].sort()).toEqual(['a', 'b']);
  expect(['a', 'b'].map(id => pool2.status('p', [{ id }]).get(id)!.healthState)).toEqual(['probing', 'probing']);
  const allProbingErr = blockedOf(() => pool2.start('p', accounts)) as CoreError;
  expect(allProbingErr).toMatchObject({ detail: 'provider_accounts_cooling', retryAfterMs: 500 });
  pA.cancel();
  pB.cancel();
  now = 0;
  const pool3 = new ProviderAccountPool(() => now);
  pool3.start('solo', [{ id: 'a' }]).recordFailure({ id: 'a' }, error('http_503'));
  now = 30_001;
  expect(pool3.status('solo', [{ id: 'a' }]).get('a')?.healthState).toBe('ready');
  expect(pool3.status('solo', [{ id: 'a' }]).get('a')?.healthState).toBe('ready');
  expect(pool3.start('solo', [{ id: 'a' }]).first.id).toBe('a');
  expect(pool3.status('solo', [{ id: 'a' }]).get('a')?.healthState).toBe('probing');
  expect(() => pool3.start('empty', [])).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
});

it('skipMissing 跳过无 Key 账号不误标冷却；全部无 Key 给清晰校验错且不打网络', async () => {
  const make = (keyFor: Record<string, string>, baseUrl = 'https://example.com/v1', active = [{ id: 'a' }, { id: 'b' }]) => {
    const pool = new ProviderAccountPool(() => 0);
    const usage: ProviderAccountUsageEvent[] = [];
    const authHeaders: Array<string | null> = [];
    const fetchImpl = async (_: unknown, init?: RequestInit) => {
      authHeaders.push(new Headers(init?.headers).get('authorization'));
      return frames({ content: 'ok' });
    };
    const provider = poolProvider(pool, { listActiveAccounts: async () => active,
      getAccountKey: async (_, id) => keyFor[id] ?? null, onAccountUsage: e => usage.push(e) }, fetchImpl as typeof fetch, baseUrl);
    return { pool, usage, authHeaders, provider };
  };
  const partial = make({ b: 'secret-key-b' });
  expect(await drain(partial.provider)).toContainEqual({ type: 'text-delta', delta: 'ok' });
  expect(partial.authHeaders).toEqual(['Bearer secret-key-b']);
  expect(partial.usage.map(e => [e.accountId, e.status])).toEqual([['b', 'completed']]);
  expect(partial.pool.status('p', [{ id: 'a' }]).get('a')).toMatchObject({ healthState: 'ready', consecutiveFailures: 0 });
  const missingAll = make({});
  await expect(drain(missingAll.provider)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(missingAll.authHeaders).toEqual([]);
  for (const id of ['a', 'b']) {
    expect(missingAll.pool.status('p', [{ id }]).get(id)).toMatchObject({ healthState: 'ready', consecutiveFailures: 0, cooldownUntil: null });
  }
  const loopback = make({}, 'http://127.0.0.1:11434/v1', []);
  expect(await drain(loopback.provider)).toContainEqual({ type: 'text-delta', delta: 'ok' });
  expect(loopback.authHeaders).toEqual([null]);
  expect(loopback.usage).toEqual([]);
  const remoteEmpty = make({}, 'https://example.com/v1', []);
  await expect(drain(remoteEmpty.provider)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(remoteEmpty.authHeaders).toEqual([]);
});

it('completeOnceDetailed 取消走 attempt.cancel 释放半开租约且不计故障，全冷却带有限 retryAfterMs', async () => {
  let now = 0;
  const pool = new ProviderAccountPool(() => now);
  pool.start('p', [{ id: 'a' }]).recordFailure({ id: 'a' }, error('http_429'));
  now = 60_000;
  const usage: ProviderAccountUsageEvent[] = [], controller = new AbortController();
  const fetchSpy = vi.fn(async () => { controller.abort(); throw new DOMException('aborted', 'AbortError'); });
  const once = (sig: AbortSignal) => poolProvider(pool, { listActiveAccounts: async () => [{ id: 'a' }],
    getAccountKey: async () => 'fixture-a', onAccountUsage: e => usage.push(e) }, fetchSpy)
    .completeOnceDetailed({ ...target, system: '', prompt: 't', timeoutMs: 3000, maxOutputTokens: 20, signal: sig });
  await expect(once(controller.signal)).rejects.toBeTruthy();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(usage).toMatchObject([{ accountId: 'a', status: 'stopped' }]);
  expect(pool.status('p', [{ id: 'a' }]).get('a')).toMatchObject({ healthState: 'ready', consecutiveFailures: 1, cooldownUntil: null });
  pool.reset('p');
  pool.start('p', [{ id: 'a' }]).recordFailure({ id: 'a' }, new CoreError('PROVIDER_ERROR', 'http_429', { detail: 'http_429', retryAfterMs: 90_000 }));
  fetchSpy.mockClear();
  await expect(once(new AbortController().signal)).rejects.toMatchObject({ detail: 'provider_accounts_cooling', recoverable: true, retryAfterMs: 90_000 });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('用量表损坏时 deleteAccount / deleteProviderAccounts 仍完成删除且不篡改原始用量数据', async () => {
  const map = new Map<string, unknown>();
  const store = new ProviderAccountStore({ getAppState: k => map.get(k),
    setAppState: (k, v) => map.set(k, v), getProviderConfig: () => null }, new InMemoryCredentialPort());
  const saved = await store.saveAccount({ providerId: 'p', label: 'Temp', apiKey: 'fixture-temp-key' });
  const corrupt = { broken: { calls: 'not-a-number' } };
  map.set('provider_account_usage_v1', corrupt);
  expect(await store.deleteAccount({ providerId: 'p', accountId: saved.id })).toEqual({ deleted: true });
  expect(map.get('provider_account_usage_v1')).toEqual(corrupt);
  expect(await store.listAccounts('p')).toHaveLength(1);
  expect(await store.getAccountKey('p', saved.id)).toBeNull();
  await store.deleteProviderAccounts('p');
  expect(map.get('provider_account_usage_v1')).toEqual(corrupt);
});

it('7 个账号/配置 IPC 返回点全部透传 healthOverlay 且不泄露明文 Key，重置冷却即刻清状态', async () => {
  const stateMap = new Map<string, unknown>();
  const store = new ProviderAccountStore({ getAppState: k => stateMap.get(k),
    setAppState: (k, v) => stateMap.set(k, v), getProviderConfig: () => null }, new InMemoryCredentialPort());
  const secret = 'fixture-synthetic-credential-key';
  await store.saveAccount({ providerId: 'p', accountId: 'default', label: 'Main', apiKey: secret });
  store.recordAccountUsage({ providerId: 'p', accountId: 'default', status: 'completed', totalTokens: 12, createdAt: new Date(1000).toISOString() });
  const pool = new ProviderAccountPool(() => 1000);
  pool.start('p', [{ id: 'default' }]).recordFailure({ id: 'default' }, new CoreError('PROVIDER_ERROR', 'http_429', { detail: 'http_429', retryAfterMs: 90_000 }));
  const resetSpy = vi.fn((pid: string, aid?: string) => pool.reset(pid, aid));
  const base: ProviderConfigPublic = {
    id: 'p', name: 'Pool Provider', protocol: 'openai-compatible', baseUrl: 'https://example.com/v1',
    defaultModelId: 'm', hasApiKey: true, updatedAt: new Date().toISOString(),
  };
  const service = {
    listProviderConfigs: async () => [base],
    saveProviderConfig: async (input: Record<string, unknown>) => ({ ...base, ...input }) as ProviderConfigPublic,
    deleteProviderConfig: async () => undefined, hasProviderKey: async () => true,
    setProviderKey: async () => undefined, deleteProviderKey: async () => undefined,
  } as unknown as Parameters<typeof attachProviderExtrasIpc>[0];
  attachProviderExtrasIpc(service, {
    store: undefined as unknown as ProviderExtrasStore, accountStore: store,
    verifyProviderModels: (async () => ({ ok: true })) as never,
    healthOverlay: (id, accounts) => pool.status(id, accounts), resetAccountCooldown: resetSpy,
  });
  const handlers = new Map<string, (sender: unknown, raw: unknown) => unknown>();
  registerProviderConfigHandlers((channel, handler) => handlers.set(channel, handler as (sender: unknown, raw: unknown) => unknown),
    (schema, input) => schema.parse(input), service);
  const invoke = async (channel: string, input?: unknown) => {
    const out = await handlers.get(channel)!(null, input);
    expect(JSON.stringify(out)).not.toContain(secret);
    return out;
  };
  const C = IPC_CHANNELS;
  const cfgInput = { id: 'p', name: 'Pool Provider', protocol: 'openai-compatible', baseUrl: 'https://example.com/v1', defaultModelId: 'm' };
  const rows: Array<[string, unknown, Record<string, unknown>]> = [
    [C.PROVIDER_CONFIG_LIST, undefined, { usage: { calls: 1, totalTokens: 12 } }],
    [C.PROVIDER_CONFIG_SAVE, cfgInput, {}], [C.PROVIDER_ACCOUNT_LIST, { providerId: 'p' }, {}],
    [C.PROVIDER_ACCOUNT_SAVE, { providerId: 'p', accountId: 'default', label: 'Main Renamed' }, { label: 'Main Renamed' }],
    [C.PROVIDER_ACCOUNT_SET_KEY, { providerId: 'p', accountId: 'default', apiKey: secret }, { hasApiKey: true }],
    [C.PROVIDER_ACCOUNT_DELETE_KEY, { providerId: 'p', accountId: 'default' }, { hasApiKey: false }],
  ];
  for (const [channel, input, extra] of rows) {
    const out = await invoke(channel, input);
    const first = (Array.isArray(out) ? out[0] : out) as { accounts?: ProviderAccountPublic[] } & ProviderAccountPublic;
    expect(first.accounts?.[0] ?? first).toMatchObject({ healthState: 'cooling', cooldownUntil: 91_000, ...extra });
  }
  const resetOut = await invoke(C.PROVIDER_ACCOUNT_RESET_COOLDOWN, { providerId: 'p', accountId: 'default' }) as ProviderAccountPublic[];
  expect(resetSpy).toHaveBeenCalledWith('p', 'default');
  expect(resetOut[0]).toMatchObject({ healthState: 'ready', cooldownUntil: null });
});
