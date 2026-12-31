import { createServer } from 'node:http';
import { getEventListeners, once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { IPC_CHANNELS as channels } from '../../src/host/ipc-channels.js';
import { ProviderExtrasStore } from '../../src/host/runtime/provider-extras-store.js';
import { refreshPricingCatalogFromUrl } from '../../src/host/runtime/pricing-catalog-refresh.js';
import { createRuntimeUsageCostOptions } from '../../src/host/runtime/usage-host-actions.js';
import { computeUsageRowCost } from '../../src/core/analytics/usage-cost.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

const payload = { effectiveDate: '2026-12-23', models: { 'gpt-5': { currency: 'USD', inputPerMillion: 11 } } };
const row = { providerId: 'p', modelId: 'gpt-5', inputTokens: 1_000_000, outputTokens: 0,
  cacheReadTokens: 0, uncachedInputTokens: 1_000_000, reasoningTokens: 0 };

test('回环刷新经过真实存储与统计接线，失败保留旧值，IPC 重置恢复内置', async () => {
  const harness = createIpcTestHarness();
  const { runtime, invoke } = harness;
  const store = new ProviderExtrasStore(runtime.storage);
  let seenQuery = '';
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/auth')) seenQuery = req.url;
    switch (req.url?.split('?')[0]) {
      case '/bad': res.end('{'); break;
      case '/empty': res.end('{"entries":{}}'); break;
      case '/error': res.writeHead(500).end(); break;
      case '/redirect': res.writeHead(302, { location: '/rates' }).end(); break;
      case '/large': res.write(' '.repeat(512 * 1024)); res.end(JSON.stringify(payload)); break;
      default: res.end(JSON.stringify(payload));
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('缺少回环端口');
    const base = 'http://127.0.0.1:' + address.port;
    const refresh = (path: string) => refreshPricingCatalogFromUrl(base + path, store, { allowLoopbackForTest: true });
    const persisted = () => runtime.storage.getAppState('model_pricing_catalog_v1');
    const cost = () => computeUsageRowCost(row, createRuntimeUsageCostOptions(runtime)).costUsd;
    expect(cost()).toBe(1.25);
    expect(await refresh('/rates?token=private#x')).toMatchObject({ ok: true, status: { source: 'custom' } });
    const before = persisted();
    expect(before).toMatchObject({ savedUrl: base + '/rates', snapshot: { effectiveDate: '2026-12-23' } });
    expect(JSON.stringify(before)).not.toContain('private');
    expect(cost()).toBe(11);
    expect(await invoke(channels.MODEL_PRICING_CATALOG_STATUS)).toMatchObject({
      ok: true, data: { source: 'custom', coverage: { covered: 55, total: 55 } },
    });
    for (const [path, error] of Object.entries({
      bad: 'PRICING_INVALID_PAYLOAD', empty: 'PRICING_INVALID_PAYLOAD', error: 'PRICING_HTTP_ERROR',
      redirect: 'PRICING_REDIRECT_BLOCKED', large: 'PRICING_TOO_LARGE',
    })) {
      expect(await refresh('/' + path)).toMatchObject({ ok: false, error, status: { source: 'custom' } });
      expect(persisted()).toEqual(before);
    }
    const auth = await refresh('/auth?format=json&token=tok-live-998&api_key=sg-778#frag-991');
    expect(auth).toMatchObject({ ok: true, status: { source: 'custom', savedUrl: base + '/auth?format=json' } });
    expect(seenQuery).toContain('token=tok-live-998');
    expect(seenQuery).toContain('format=json');
    expect(JSON.stringify(persisted())).toContain('format=json');
    expect(JSON.stringify(persisted())).not.toMatch(/tok-live-998|sg-778|frag-991/);
    expect(await invoke(channels.MODEL_PRICING_CATALOG_RESET, { force: true })).toMatchObject({ ok: false });
    expect(cost()).toBe(11);
    expect(await invoke(channels.MODEL_PRICING_CATALOG_RESET)).toMatchObject({ ok: true, data: { source: 'bundled' } });
    expect(cost()).toBe(1.25);
    expect(persisted()).toEqual({ savedUrl: null, snapshot: null });
  } finally {
    server.close();
    await harness.cleanupAsync();
  }
});

test('生产 IPC 不允许回环、私网、凭证或注入选项，混合 DNS 不发请求', async () => {
  const harness = createIpcTestHarness();
  const { invoke } = harness;
  try {
    const channel = channels.MODEL_PRICING_CATALOG_REFRESH;
    expect(await invoke(channel, { url: 'http://127.0.0.1', allowLoopbackForTest: true })).toMatchObject({ ok: false });
    expect(await invoke(channels.MODEL_PRICING_CATALOG_STATUS, { extra: 1 })).toMatchObject({ ok: false });
    for (const url of ['http://example.invalid', 'https://user:pass@example.invalid', 'https://localhost',
      'https://a.localhost', 'https://a.local', 'https://127.0.0.1', 'https://[::1]', 'https://169.254.169.254']) {
      expect(await invoke(channel, { url })).toMatchObject({ ok: true, data: { ok: false,
        error: url.startsWith('http:') || url.includes('@') ? 'PRICING_INVALID_URL' : 'PRICING_BLOCKED_HOST' } });
    }
    const store = new ProviderExtrasStore(harness.runtime.storage);
    const fetchImpl = vi.fn(async () => Response.json(payload));
    const target = 'https://rates.invalid/';
    const address = { address: '8.8.8.8', family: 4 };
    expect(await refreshPricingCatalogFromUrl(target, store, {
      lookup: async () => [address, { address: '10.0.0.2', family: 4 }], fetchImpl,
    })).toMatchObject({ ok: false, error: 'PRICING_BLOCKED_HOST' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await refreshPricingCatalogFromUrl(target, store, {
      lookup: async () => [address], fetchImpl,
    })).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledWith(target, expect.objectContaining({ redirect: 'manual' }));
    const pending = refreshPricingCatalogFromUrl(target, store, { lookup: async () => [address], fetchImpl });
    store.resetPricingCatalog();
    expect(await pending).toMatchObject({ ok: false, status: { source: 'bundled' } });
    expect(store.getPricingCatalogSnapshot()).toBeNull();
  } finally {
    await harness.cleanupAsync();
  }
});

test('SSRF 特殊编码与 IPv4-mapped/私网/组播全拦截且零 DNS 零请求，307 不跟随且保旧快照', async () => {
  const harness = createIpcTestHarness();
  const store = new ProviderExtrasStore(harness.runtime.storage);
  const lookupSpy = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
  const fetchImpl = vi.fn(async () => Response.json(payload));
  const opts = { lookup: lookupSpy, fetchImpl };
  try {
    expect(await refreshPricingCatalogFromUrl('http://127.0.0.1:9/', store, opts)).toMatchObject({ ok: false, error: 'PRICING_INVALID_URL' });
    const blocked = [
      'https://LOCALHOST./', 'https://SUB.LOCAL./', 'https://user:pw@example.com/', 'https://127.0.0.1/',
      'https://2130706433/', 'https://0x7f000001/', 'https://10.1.2.3/', 'https://172.20.0.1/',
      'https://192.168.0.1/', 'https://100.64.0.1/', 'https://0.0.0.0/', 'https://224.0.0.1/',
      'https://169.254.169.254/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[fd12::1]/', 'https://[fe80::1]/',
    ];
    for (const url of blocked) {
      expect(await refreshPricingCatalogFromUrl(url, store, opts), url).toMatchObject({ ok: false });
      expect(store.getPricingCatalogSnapshot()).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();

    lookupSpy.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    expect(await refreshPricingCatalogFromUrl('https://rebind.invalid/', store, opts)).toMatchObject({ ok: false, error: 'PRICING_BLOCKED_HOST' });
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(await refreshPricingCatalogFromUrl('https://rates.invalid/', store, opts)).toMatchObject({ ok: true });
    const before = harness.runtime.storage.getAppState('model_pricing_catalog_v1');
    const redirectFetch = vi.fn(async () => new Response('go', { status: 307, headers: { location: 'https://127.0.0.1/' } }));
    expect(await refreshPricingCatalogFromUrl('https://rates.invalid/', store, { lookup: lookupSpy, fetchImpl: redirectFetch }))
      .toMatchObject({ ok: false, error: 'PRICING_REDIRECT_BLOCKED', status: { source: 'custom' } });
    expect(redirectFetch).toHaveBeenCalledTimes(1);
    expect(redirectFetch).toHaveBeenCalledWith('https://rates.invalid/', expect.objectContaining({ redirect: 'manual' }));
    expect(harness.runtime.storage.getAppState('model_pricing_catalog_v1')).toEqual(before);
  } finally {
    await harness.cleanupAsync();
  }
});

test('无 Content-Length 分块超限与流错误取消 body 且保旧快照，请求完成后释放全部超时监听器', async () => {
  const harness = createIpcTestHarness();
  const store = new ProviderExtrasStore(harness.runtime.storage);
  const lookupSpy = async () => [{ address: '8.8.8.8', family: 4 }];
  const target = 'https://rates.invalid/';
  try {
    let capturedSignal: AbortSignal | undefined;
    const seed = await refreshPricingCatalogFromUrl(target, store, {
      lookup: lookupSpy,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return Response.json(payload);
      }) as typeof globalThis.fetch,
    });
    expect(seed.ok).toBe(true);
    expect(capturedSignal).toBeDefined();
    expect(getEventListeners(capturedSignal!, 'abort')).toHaveLength(0);
    const before = harness.runtime.storage.getAppState('model_pricing_catalog_v1');

    let cancelled = false;
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024));
        controller.enqueue(new Uint8Array(256 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() { cancelled = true; },
    });
    expect(await refreshPricingCatalogFromUrl(target, store, {
      lookup: lookupSpy, fetchImpl: (async () => new Response(bigStream, { status: 200 })) as typeof globalThis.fetch,
    })).toMatchObject({ ok: false, error: 'PRICING_TOO_LARGE', status: { source: 'custom' } });
    expect(cancelled).toBe(true);
    expect(harness.runtime.storage.getAppState('model_pricing_catalog_v1')).toEqual(before);

    expect(await refreshPricingCatalogFromUrl(target, store, {
      lookup: lookupSpy,
      fetchImpl: (async () => new Response('{}', { status: 200, headers: { 'content-length': String(600 * 1024) } })) as typeof globalThis.fetch,
    })).toMatchObject({ ok: false, error: 'PRICING_TOO_LARGE' });
    expect(harness.runtime.storage.getAppState('model_pricing_catalog_v1')).toEqual(before);

    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(10)); controller.error(new Error('net down')); },
    });
    expect(await refreshPricingCatalogFromUrl(target, store, {
      lookup: lookupSpy, fetchImpl: (async () => new Response(brokenStream, { status: 200 })) as typeof globalThis.fetch,
    })).toMatchObject({ ok: false, error: 'PRICING_FETCH_FAILED' });
    expect(harness.runtime.storage.getAppState('model_pricing_catalog_v1')).toEqual(before);
  } finally {
    await harness.cleanupAsync();
  }
});

test('并发刷新后发意图恒优先（无论谁先返回），损坏 app_state 全部回退内置且不抛错', async () => {
  const harness = createIpcTestHarness();
  const store = new ProviderExtrasStore(harness.runtime.storage);
  const deferred = () => {
    let resolve!: (value: Response) => void;
    const promise = new Promise<Response>(r => { resolve = r; });
    return { promise, resolve };
  };
  const ratePayload = (inputPerMillion: number) => ({ effectiveDate: '2026-12-23', models: { 'gpt-5': { currency: 'USD', inputPerMillion } } });
  const lookupSpy = async () => [{ address: '8.8.8.8', family: 4 }];
  const price = () => store.getPricingCatalogSnapshot()?.entries['gpt-5']?.inputPerMillion;
  const startPair = async (rateA: number, rateB: number) => {
    const dA = deferred(), dB = deferred();
    const fetchImpl = vi.fn().mockReturnValueOnce(dA.promise).mockReturnValueOnce(dB.promise);
    const opts = { lookup: lookupSpy, fetchImpl: fetchImpl as unknown as typeof globalThis.fetch };
    const pA = refreshPricingCatalogFromUrl('https://rates.invalid/a', store, opts);
    const pB = refreshPricingCatalogFromUrl('https://rates.invalid/b', store, opts);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    return { dA, dB, pA, pB, rateA, rateB };
  };
  try {
    const first = await startPair(31, 32);
    first.dB.resolve(Response.json(ratePayload(first.rateB)));
    expect(await first.pB).toMatchObject({ ok: true });
    first.dA.resolve(Response.json(ratePayload(first.rateA)));
    expect(await first.pA).toMatchObject({ ok: false });
    expect(price()).toBe(32);

    const second = await startPair(41, 42);
    second.dA.resolve(Response.json(ratePayload(second.rateA)));
    expect(await second.pA).toMatchObject({ ok: false });
    expect(price()).toBe(32);
    second.dB.resolve(Response.json(ratePayload(second.rateB)));
    expect(await second.pB).toMatchObject({ ok: true });
    expect(price()).toBe(42);

    const valid = store.getPricingCatalogSnapshot()!;
    const badStates: unknown[] = [
      'string-state', [1, 2], { snapshot: 'x' },
      { snapshot: { ...valid, schemaVersion: 2 } },
      { snapshot: { ...valid, sourceUrl: 'javascript:alert(1)' } },
      { snapshot: { ...valid, sourceUrl: 'file:///c:/x' } },
      { snapshot: { ...valid, sourceUrl: 'https://u:pw@a.example/' } },
      { snapshot: { ...valid, fetchedAt: 'bad-date' } },
      { snapshot: { ...valid, effectiveDate: '2026-02-30' } },
      { snapshot: { ...valid, entries: {} } },
    ];
    for (const state of badStates) {
      harness.runtime.storage.setAppState('model_pricing_catalog_v1', state);
      expect(store.getPricingCatalogSnapshot()).toBeNull();
      expect(store.getPricingCatalogStatus(['gpt-5']).source).toBe('bundled');
      expect(await harness.invoke(channels.MODEL_PRICING_CATALOG_STATUS)).toMatchObject({ ok: true, data: { source: 'bundled' } });
    }
    const rawBrokenStorage = { getAppState: () => '{broken-json', setAppState: vi.fn() };
    expect(new ProviderExtrasStore(rawBrokenStorage as never).getPricingCatalogSnapshot()).toBeNull();
  } finally {
    await harness.cleanupAsync();
  }
});
