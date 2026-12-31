import { expect, it, vi } from 'vitest';
import type { CompactionStatus, CompactHistoryRecord } from '../../src/shared/contracts.js';
import { appendCompactHistory, readCompactHistory } from '../../src/core/session/compaction-state.js';
import { prepareAutomaticCompact } from '../../src/core/session/context-and-compact.js';
import type { SessionRuntimeState } from '../../src/core/session/session-state.js';
import { SessionService, SESSION_COMPACT_KEY_PREFIX } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { DEFAULT_AUTO_COMPACT, DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { createIsolatedTestContext } from './test-helpers.js';

function record(seq: number): CompactHistoryRecord {
  return { id: String(seq), compactedBeforeSeq: seq, compactedAt: new Date(seq).toISOString(),
    trigger: 'manual', summary: '摘要', focus: null, droppedCount: 2, keptCount: 1 };
}

it('同游标同时间替换，异时保留，逆序写入仍只留最新二十条', () => {
  let history: CompactHistoryRecord[] = [];
  for (let i = 22; i > 0; i--) history = appendCompactHistory(history, record(i));
  expect(history.map(item => item.compactedBeforeSeq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 3));
  history = appendCompactHistory(history, { ...record(22), summary: '替换' });
  expect(history.filter(r => r.compactedBeforeSeq === 22).map(r => r.summary)).toEqual(['替换']);
  expect(appendCompactHistory(history, { ...record(22), compactedAt: record(23).compactedAt })
    .filter(r => r.compactedBeforeSeq === 22)).toHaveLength(2);
});

function fixture(tokens = 70_000) {
  const ctx = createIsolatedTestContext('g5-history-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1',
    defaultModelId: 'main', authMode: 'bearer', modelOptions: {
      main: { smart: false, overrides: { contextWindow: 100_000 } },
      large: { smart: false, overrides: { contextWindow: 500_000 } },
    } });
  const complete = vi.fn(async () => ({ text: '后台摘要', usage: null, truncated: false, finishReason: 'stop' as const }));
  const extraSettings: { compressionModelOverride?: { providerId: string; modelId: string } | null } = {};
  const service = new SessionService({
    storage, credentialPort: { hasKey: async () => true, getKey: async () => 'test',
      setKey: async () => undefined, deleteKey: async () => undefined },
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, networkAutoApprove: true,
      autoCompact: { ...DEFAULT_AUTO_COMPACT, thresholdRatio: 0.8, background: true }, ...extraSettings }),
    providerPort: {
      name: 'fixture', completeOnceDetailed: complete,
      async *streamTurn(request) {
        const { sessionId, turnId, callId, modelId } = request;
        yield { type: 'usage', usage: { id: 'usage-' + turnId, sessionId, turnId, callId, modelId,
          providerId: 'p', role: 'main', status: 'completed', inputTokens: tokens, outputTokens: 10,
          totalTokens: tokens + 10, cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: null,
          reasoningTokens: 0, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
          contextInputTokens: tokens, contextWindowTokens: 100_000, createdAt: new Date().toISOString() } };
        yield { type: 'text-delta', delta: '回复' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    },
  });
  const { id } = service.createSession({ workspaceRoot: ctx.workspaceDir });
  storage.setSessionModel(id, { providerId: 'p', modelId: 'main' });
  const events: CompactionStatus[] = [];
  const unsubscribe = service.subscribe(id, event => {
    if (event.type === 'session.compaction_changed') events.push(event.payload);
  });
  function seed(tool = false) {
    for (let i = 0; i < 6; i++) {
      const turn = storage.createTurn({ id: 't' + i, sessionId: id, providerId: 'p', modelId: tool ? 'large' : 'main' });
      const base = { sessionId: id, turnId: turn.id, status: 'completed' as const };
      storage.upsertMessage(tool ? { ...base, id: 'u' + i, role: 'tool', toolName: 'read_file',
        content: JSON.stringify({ phase: 'result', toolName: 'read_file', input: {}, isError: false, output: 'o'.repeat(80_000) }) }
        : { ...base, id: 'u' + i, role: 'user', content: 'u'.repeat(10_000) });
      storage.upsertMessage({ ...base, id: 'a' + i, role: 'assistant', content: tool ? '结论' : 'a'.repeat(10_000) });
      storage.updateTurn(turn.id, { status: 'completed' });
    }
  }
  return { storage, service, seed, id, key: SESSION_COMPACT_KEY_PREFIX + id, events, complete, extraSettings,
    send: (modelId = 'main') => service.send({ sessionId: id, providerId: 'p', modelId, text: '继续' }),
    close() {
      unsubscribe();
      service.disposeBackgroundCompactions();
      storage.close();
      ctx.cleanup();
    } };
}

it('剪枝水位不可见，旧存档合成单条，过滤无效历史', () => {
  const f = fixture();
  try {
    for (const state of [{ ...record(-1) }, { ...record(1), summary: ' ' }]) {
      f.storage.setAppState(f.key, { ...state, history: [record(1)] });
      expect(readCompactHistory(f.storage, f.id)).toEqual([]);
    }
    f.storage.setAppState(f.key, { ...record(4), trigger: undefined });
    expect(readCompactHistory(f.storage, f.id)).toEqual([{ ...record(4), trigger: 'auto', id: 'legacy-4' }]);
    f.storage.setAppState(f.key, { ...record(4), history: [record(4), record(-1), record(2)] });
    expect(readCompactHistory(f.storage, f.id)).toEqual([record(2), record(4)]);
  } finally { f.close(); }
});

it('手动压缩广播起止并持久化，消息序号跨轮递增', async () => {
  const f = fixture();
  try {
    f.seed();
    expect(f.storage.listMessages(f.id).map(m => m.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    await f.service.compactSessionWithHooks({ sessionId: f.id, focus: '重点' });
    expect(f.events.map(e => e.compacting?.trigger ?? null)).toEqual(['manual', null]);
    expect(f.storage.getAppState(f.key)).toMatchObject({ trigger: 'manual', history: [{ trigger: 'manual', focus: '重点' }] });
    expect(f.events.at(-1)?.history).toEqual(readCompactHistory(f.storage, f.id));
  } finally { f.close(); }
});

it('静默草拟不显示压缩中', async () => {
  const f = fixture();
  try {
    f.seed();
    await f.send();
    await vi.waitFor(() => expect(f.events.at(-1)).toMatchObject({ shadowReady: true, shadowPending: false }));
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.events.every(e => e.compacting === null)).toBe(true);
    expect(readCompactHistory(f.storage, f.id)).toEqual([]);
  } finally { f.close(); }
});

it('自动压缩写历史并清理进行中状态', async () => {
  const f = fixture(82_000);
  try {
    f.seed();
    await f.send();
    await f.send();
    expect(f.events.some(e => e.compacting?.trigger === 'auto')).toBe(true);
    expect(f.events.at(-1)?.compacting).toBeNull();
    expect(f.storage.getAppState(f.key)).toMatchObject({ trigger: 'auto', history: [{ trigger: 'auto' }] });
  } finally { f.close(); }
});

it('真实剪枝推进水位时保留历史与触发来源', async () => {
  const f = fixture();
  try {
    f.seed(true);
    f.storage.setAppState(f.key, { ...record(2), history: [record(2)] });
    f.storage.upsertUsageRecord({ id: 'usage', callId: 'call', sessionId: f.id, turnId: 't5', role: 'main',
      providerId: 'p', modelId: 'large', status: 'completed', inputTokens: 490_000, outputTokens: 0,
      totalTokens: 490_000, uncachedInputTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0,
      reasoningTokens: 0, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
      contextInputTokens: 490_000, contextWindowTokens: 500_000, createdAt: new Date().toISOString() });
    await f.send('large');
    const state = f.storage.getAppState(f.key) as { prunedToolCount: number };
    expect(state.prunedToolCount).toBeGreaterThan(0);
    expect(state).toMatchObject({ trigger: 'manual', history: [record(2)] });
  } finally { f.close(); }
});

it('手动压缩并发写入触发租约冲突时清理 compacting、保留原历史且可重试', async () => {
  const f = fixture();
  try {
    f.seed();
    f.storage.setAppState(f.key, { ...record(4), history: [record(4)], trigger: 'manual' });
    const injected = vi.fn(async () => {
      f.storage.upsertMessage({ id: 'concurrent-manual', sessionId: f.id, turnId: 't5', role: 'user',
        content: '并发插入', status: 'completed' });
      return { text: '', usage: null, truncated: false, finishReason: 'stop' as const };
    });
    f.complete.mockImplementationOnce(injected);
    await expect(f.service.compactSessionWithHooks({ sessionId: f.id })).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    expect(injected).toHaveBeenCalledTimes(1);
    expect(f.service.getCompactionStatus(f.id).compacting).toBeNull();
    expect(f.events.some(e => e.compacting?.trigger === 'manual')).toBe(true);
    expect(f.events.at(-1)?.compacting).toBeNull();
    expect(f.events.at(-1)?.history).toEqual([record(4)]);
    expect(readCompactHistory(f.storage, f.id)).toEqual([record(4)]);
    const retry = await f.service.compactSessionWithHooks({ sessionId: f.id, focus: '恢复后压缩' });
    expect(retry.compacted).toBe(true);
    expect(f.service.getCompactionStatus(f.id).compacting).toBeNull();
    expect(readCompactHistory(f.storage, f.id)).toHaveLength(2);
  } finally { f.close(); }
});

it('手动压缩在摘要生成中被切模型中止时清理 compacting 且不写历史', async () => {
  const f = fixture();
  try {
    f.seed();
    f.complete.mockImplementationOnce(async () => {
      f.service.setSessionModel(f.id, { providerId: 'p', modelId: 'large' });
      return { text: '被中止的模型摘要', usage: null, truncated: false, finishReason: 'stop' as const };
    });
    await expect(f.service.compactSessionWithHooks({ sessionId: f.id })).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect(f.storage.getSession(f.id)?.modelId).toBe('large');
    expect(f.service.getCompactionStatus(f.id).compacting).toBeNull();
    expect(f.events.some(e => e.compacting?.trigger === 'manual')).toBe(true);
    expect(f.events.at(-1)?.compacting).toBeNull();
    expect(readCompactHistory(f.storage, f.id)).toEqual([]);
    expect(f.storage.getAppState(f.key) ?? null).toBeNull();
    const retry = await f.service.compactSessionWithHooks({ sessionId: f.id });
    expect(retry.compacted).toBe(true);
  } finally { f.close(); }
});

it('自动压缩在租约冲突与摘要中止时均清理 compacting 并广播且不写历史', async () => {
  const f = fixture();
  const { state } = f.service as unknown as { state: SessionRuntimeState };
  try {
    f.seed();
    f.storage.upsertUsageRecord({ id: 'usage-auto', callId: 'call-auto', sessionId: f.id, turnId: 't5', role: 'main',
      providerId: 'p', modelId: 'main', status: 'completed', inputTokens: 95_000, outputTokens: 0,
      totalTokens: 95_000, uncachedInputTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0,
      reasoningTokens: 0, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
      contextInputTokens: 95_000, contextWindowTokens: 100_000, createdAt: new Date().toISOString() });
    f.extraSettings.compressionModelOverride = { providerId: 'p', modelId: 'main' };
    const opts = () => ({
      session: f.storage.getSession(f.id)!,
      target: { providerId: 'p', modelId: 'main' },
      leaseToken: 'missing-lease-token',
      head: [], tail: [],
      history: f.storage.listMessages(f.id).map(m => ({
        role: m.role, content: m.content, toolName: m.toolName, seq: m.seq, turnId: m.turnId,
      })),
      currentTurnId: 't5',
      awaitShadow: async () => {},
    });
    await expect(prepareAutomaticCompact(state, { ...opts(), signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    expect(f.service.getCompactionStatus(f.id).compacting).toBeNull();
    expect(f.events.some(e => e.compacting?.trigger === 'auto')).toBe(true);
    expect(f.events.at(-1)?.compacting).toBeNull();
    expect(readCompactHistory(f.storage, f.id)).toEqual([]);

    const lease = f.storage.acquireSessionLease({ sessionId: f.id, holderProcessId: state.processId,
      leaseToken: 'auto-lease-token', ttlMs: 60_000 });
    expect(lease.acquired).toBe(true);
    const controller = new AbortController();
    const callsBefore = f.complete.mock.calls.length;
    f.complete.mockImplementationOnce(async () => {
      controller.abort();
      return { text: '不应落盘的自动摘要', usage: null, truncated: false, finishReason: 'stop' as const };
    });
    await expect(prepareAutomaticCompact(state, { ...opts(), leaseToken: 'auto-lease-token', signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(f.complete.mock.calls.length).toBe(callsBefore + 1);
    expect(f.service.getCompactionStatus(f.id).compacting).toBeNull();
    expect(state.activeCompactions.size).toBe(0);
    expect(f.events.at(-1)?.compacting).toBeNull();
    expect(f.events.at(-1)?.history).toEqual([]);
    expect(readCompactHistory(f.storage, f.id)).toEqual([]);
    expect(f.storage.getAppState(f.key) ?? null).toBeNull();
  } finally {
    f.extraSettings.compressionModelOverride = null;
    f.storage.releaseSessionLease({ sessionId: f.id, leaseToken: 'auto-lease-token' });
    f.close();
  }
});
