import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { CompleteOnceRequest, CompleteOnceResult, ProviderPort, ProviderTurnRequest } from '../../src/core/ports.js';
import type { CompactionStatus, RawProviderUsageInput } from '../../src/shared/contracts.js';
import { SessionService, SESSION_COMPACT_KEY_PREFIX } from '../../src/core/session-service.js';
import { disposeGoalRecovery } from '../../src/core/session/goal-controller.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { DEFAULT_AUTO_COMPACT, DEFAULT_HOST_APP_SETTINGS, networkGrantKey } from '../../src/shared/desktop.js';
import { startBackgroundCompaction } from '../../src/core/session/background-compaction.js';
import { estimateHistoryTokens } from '../../src/core/session/context-and-compact.js';
import { createIsolatedTestContext } from './test-helpers.js';
import type { SessionRuntimeState } from '../../src/core/session/session-state.js';
import type { HookEngine } from '../../src/core/hooks/hook-engine.js';
import * as modelCatalog from '../../src/core/provider/model-catalog.js';

interface FixtureOptions {
  background?: boolean;
  compressionOverride?: { providerId: string; modelId: string } | null;
  networkAutoApprove?: boolean;
  allowed?: boolean;
  usageTokens?: number;
  assistantDelta?: string;
  staticPrefix?: string;
}

function makeFixture(options: FixtureOptions = {}) {
  const ctx = createIsolatedTestContext('jsll-shadow-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const requests: ProviderTurnRequest[] = [];
  let shadowCallCount = 0;
  const complete = vi.fn(async (request: CompleteOnceRequest): Promise<CompleteOnceResult> => {
    if (request.signal.aborted) throw new DOMException('已中止', 'AbortError');
    shadowCallCount += 1;
    return { text: '后台接力摘要', usage: null, truncated: false, finishReason: 'stop' };
  });
  const usageByTurn = new Map<string, RawProviderUsageInput>();
  const provider: ProviderPort = {
    name: 'shadow-provider',
    completeOnceDetailed: complete,
    async *streamTurn(request) {
      requests.push(request);
      if (request.modelId === 'main') {
        const usage: RawProviderUsageInput = usageByTurn.get(request.turnId) ?? {
          id: `usage-${request.turnId}`, callId: request.callId, sessionId: request.sessionId, turnId: request.turnId,
          role: 'main', providerId: request.providerId, modelId: request.modelId, status: 'completed',
          inputTokens: options.usageTokens ?? 70_000, outputTokens: 10, totalTokens: (options.usageTokens ?? 70_000) + 10,
          cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
          contextInputTokens: options.usageTokens ?? 70_000, contextWindowTokens: 100_000, createdAt: new Date().toISOString(),
        };
        usageByTurn.set(request.turnId, usage);
        yield { type: 'usage', usage };
      }
      yield { type: 'text-delta', delta: options.assistantDelta ?? '主会话答复' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const config = storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1', defaultModelId: 'main', authMode: 'bearer',
    modelOptions: { main: { smart: false, overrides: { contextWindow: 100_000 } }, summary: { smart: false, overrides: { contextWindow: 100_000 } } } });
  const settings = { ...DEFAULT_HOST_APP_SETTINGS,
    autoCompact: { ...DEFAULT_AUTO_COMPACT, thresholdRatio: 0.8, background: options.background ?? true },
    compressionModelOverride: options.compressionOverride ?? null,
    networkAutoApprove: options.networkAutoApprove ?? true,
    networkAllowedProviders: options.allowed ? [networkGrantKey('p', config.baseUrl)] : [],
  };
  const credentialPort = {
    hasKey: async () => true,
    getKey: async () => 'test-key',
    setKey: async () => undefined,
    deleteKey: async () => undefined,
  };
  const service = new SessionService({
    storage, providerPort: provider, credentialPort, readSettings: () => settings,
    ...(options.staticPrefix ? { memory: { buildStaticPrefix: () => options.staticPrefix!, buildDynamicTail: () => null } } : {}),
  });
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir });
  storage.setSessionModel(session.id, { providerId: 'p', modelId: 'main' });
  return { ctx, storage, requests, complete, provider, service, session, usageByTurn, settings,
    get shadowCallCount() { return shadowCallCount; } };
}

function seed(storage: SqliteStorage, sessionId: string, rounds = 6): void {
  for (let index = 0; index < rounds; index += 1) {
    const turn = storage.createTurn({ id: `shadow-turn-${index}`, sessionId, providerId: 'p', modelId: 'main' });
    storage.upsertMessage({ id: `shadow-u-${index}`, sessionId, turnId: turn.id, role: 'user', status: 'completed', content: `第 ${index} 轮 ` + 'u'.repeat(10_000) });
    storage.upsertMessage({ id: `shadow-a-${index}`, sessionId, turnId: turn.id, role: 'assistant', status: 'completed', content: `第 ${index} 轮结论 ` + 'a'.repeat(10_000) });
    storage.updateTurn(turn.id, { status: 'completed' });
  }
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function usage(sessionId: string, turnId: string, modelId: string, tokens: number, id: string) {
  return {
    id, callId: `call-${id}`, sessionId, turnId, role: 'main' as const, providerId: 'p', modelId, status: 'completed' as const,
    inputTokens: tokens, uncachedInputTokens: null, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, totalTokens: tokens, cacheInclusion: null, outputDurationMs: null, totalDurationMs: null,
    contextInputTokens: tokens, contextWindowTokens: 100_000, createdAt: new Date().toISOString(),
  };
}

function dispose(service: SessionService): void {
  service.disposeBackgroundCompactions();
  disposeGoalRecovery((service as unknown as { state: SessionRuntimeState }).state);
}

test('65%..80% 仅生成内存 Shadow，不提前落盘、不抢租约；关闭后台零辅助调用', async () => {
  const { ctx, storage, complete, service, session, settings } = makeFixture();
  let unsubscribe: () => void = () => undefined;
  try {
    seed(storage, session.id);
    const key = SESSION_COMPACT_KEY_PREFIX + session.id;
    storage.setAppState(key, { compactedBeforeSeq: -1, summary: '', focus: null, compactedAt: '', droppedCount: 0, keptCount: 0 });
    const before = storage.getAppState(key);
    const statusEvents: CompactionStatus[] = [];
    unsubscribe = service.subscribe(session.id, event => {
      if (event.type === 'session.compaction_changed') statusEvents.push(event.payload);
    });
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'main', text: '后台草拟' });
    await waitFor(() => service.getCompactionStatus(session.id).shadowPending === false, '后台任务结束');
    assert.equal(complete.mock.calls.length, 1);
    assert.deepEqual(statusEvents.map(({ shadowPending, shadowReady }) => ({ shadowPending, shadowReady })), [
      { shadowPending: true, shadowReady: false },
      { shadowPending: true, shadowReady: true },
      { shadowPending: false, shadowReady: true },
    ], '后台任务必须先广播进行中，再广播就绪与结束');
    assert.equal(storage.listRunEvents(session.id).some(event => event.type === 'session.compaction_changed'), false, '状态事件不得落库');
    assert.deepEqual(storage.getAppState(key), before);
    assert.equal(storage.getSessionLease(session.id), null);
    assert.equal(service.getCompactionStatus(session.id).shadowReady, true);
    const { state } = service as unknown as { state: SessionRuntimeState };
    const readyShadow = state.compactShadows.get(session.id)!;
    state.compactShadows.set(session.id, { ...readyShadow, throughSeq: 999_999 });
    assert.equal(service.getCompactionStatus(session.id).shadowReady, false, '切点不存在时不得虚报 Shadow 就绪');
    state.compactShadows.set(session.id, readyShadow);
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'main', text: '同基线小增量' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(complete.mock.calls.length, 1, '同基线且新增不足 8k/2 轮时防抖');
    assert.equal(service.getCompactionStatus(session.id).shadowReady, true, '防抖不能作废已有 Shadow');
    assert.equal(service.getCompactionStatus(session.id).shadowPending, false);
    assert.equal(state.backgroundCompactTasks.size, 0, '预检未结束时不得提前登记 pending');
    const beforeDebounce = complete.mock.calls.length;
    const shadow = state.compactShadows.get(session.id)!;
    state.compactShadows.set(session.id, { ...shadow, baselineTokens: shadow.baselineTokens - 9_000 });
    startBackgroundCompaction(state, session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 0, window: 100_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(complete.mock.calls.length, beforeDebounce, '新增达到 8k 但不足两轮时仍防抖');
    settings.autoCompact.background = false;
    service.syncBackgroundCompactionSettings();
    assert.equal(service.getCompactionStatus(session.id).shadowReady, false, '关闭后台开关必须立即作废 Shadow');
    assert.equal(service.getCompactionStatus(session.id).shadowPending, false);
    settings.autoCompact.background = true;
    await service.compactSessionWithHooks({ sessionId: session.id, focus: '手动收口' });
    assert.equal(service.getCompactionStatus(session.id).shadowReady, false, '手动压缩必须作废已有 Shadow');
    assert.equal(complete.mock.calls.length, 2, '手动压缩仍生成自己的摘要，不得复用后台摘要');
  } finally {
    unsubscribe();
    dispose(service);
    storage.close();
    ctx.cleanup();
  }

  const crossed = makeFixture();
  try {
    seed(crossed.storage, crossed.session.id);
    const { state } = crossed.service as unknown as { state: SessionRuntimeState };
    startBackgroundCompaction(state, crossed.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 90_000, window: 100_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(crossed.complete.mock.calls.length, 0, '已越过 80% 时不得再启动后台模型调用');
  } finally {
    dispose(service);
    crossed.storage.close();
    crossed.ctx.cleanup();
  }

  const disabled = makeFixture({ background: false });
  try {
    seed(disabled.storage, disabled.session.id);
    await disabled.service.send({ sessionId: disabled.session.id, providerId: 'p', modelId: 'main', text: '关闭后台' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(disabled.complete.mock.calls.length, 0);
    assert.equal(disabled.service.getCompactionStatus(disabled.session.id).shadowReady, false);
  } finally {
    dispose(disabled.service);
    disabled.storage.close();
    disabled.ctx.cleanup();
  }
});

test('启动基线纳入刚完成轮次：64% 前序加本轮 85% 不再起草，82% 完成轮也不重复起草', async () => {
  const latest = makeFixture({ usageTokens: 85_000 });
  const delayed = makeFixture({ usageTokens: 82_000 });
  try {
    seed(latest.storage, latest.session.id);
    seed(delayed.storage, delayed.session.id);
    latest.storage.upsertUsageRecord(usage(latest.session.id, 'shadow-turn-5', 'main', 85_000, 'usage-latest-85k'));
    delayed.storage.upsertUsageRecord(usage(delayed.session.id, 'shadow-turn-5', 'main', 82_000, 'usage-delayed-82k'));
    const latestState = (latest.service as unknown as { state: SessionRuntimeState }).state;
    const delayedState = (delayed.service as unknown as { state: SessionRuntimeState }).state;
    startBackgroundCompaction(latestState, latest.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 64_000, window: 100_000 });
    startBackgroundCompaction(delayedState, delayed.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    await Promise.all([
      waitFor(() => latestState.backgroundCompactPreflights.size === 0, '85% 启动预检结束'),
      waitFor(() => delayedState.backgroundCompactPreflights.size === 0, '82% 启动预检结束'),
    ]);
    assert.equal(latest.shadowCallCount, 0, '调用前 64% 不能掩盖刚完成轮次的 85%');
    assert.equal(delayed.shadowCallCount, 0, '82% 完成轮必须留给下一轮自动压缩，不再重复起草');
    assert.equal(latestState.backgroundCompactTasks.size, 0);
    assert.equal(delayedState.backgroundCompactTasks.size, 0);
    assert.equal(latest.service.getCompactionStatus(latest.session.id).shadowReady, false);
    assert.equal(delayed.service.getCompactionStatus(delayed.session.id).shadowReady, false);
  } finally {
    dispose(latest.service);
    dispose(delayed.service);
    latest.storage.close();
    delayed.storage.close();
    latest.ctx.cleanup();
    delayed.ctx.cleanup();
  }
});

test('轮后预压估算同时计入系统前缀和刚生成的回复', async () => {
  const response = 'a'.repeat(24_000);
  const f = makeFixture({ usageTokens: 1, staticPrefix: 's'.repeat(112_000), assistantDelta: response });
  try {
    seed(f.storage, f.session.id);
    await f.service.send({ sessionId: f.session.id, providerId: 'p', modelId: 'main', text: '继续' });
    const beforeReply = estimateHistoryTokens(f.requests[0]!.messages);
    const afterReply = beforeReply + estimateHistoryTokens([{ role: 'assistant', content: response }]);
    assert.ok(beforeReply < 65_000 && afterReply >= 65_000 && afterReply < 80_000, `发送前 ${beforeReply}，回复后 ${afterReply}`);
    const state = (f.service as unknown as { state: SessionRuntimeState }).state;
    await waitFor(() => state.backgroundCompactPreflights.size === 0 && state.backgroundCompactTasks.size === 0, '后台预压结束');
    assert.equal(f.shadowCallCount, 1);
    assert.equal(f.service.getCompactionStatus(f.session.id).shadowReady, true);
  } finally {
    dispose(f.service);
    f.storage.close();
    f.ctx.cleanup();
  }
});

test('低于 65%、超过 80%、同基线小增量与无有效切点均不广播 pending', async () => {
  const low = makeFixture({ usageTokens: 10_000 });
  const high = makeFixture({ usageTokens: 90_000 });
  const debounce = makeFixture();
  const noCut = makeFixture({ usageTokens: 70_000 });
  const fixtures = [low, high, debounce, noCut];
  try {
    seed(low.storage, low.session.id);
    seed(high.storage, high.session.id);
    seed(debounce.storage, debounce.session.id);
    const turn = noCut.storage.createTurn({ id: 'no-cut-turn', sessionId: noCut.session.id, providerId: 'p', modelId: 'main' });
    noCut.storage.upsertMessage({ id: 'no-cut-u', sessionId: noCut.session.id, turnId: turn.id, role: 'user', status: 'completed', content: 'u'.repeat(120_000) });
    noCut.storage.upsertMessage({ id: 'no-cut-a', sessionId: noCut.session.id, turnId: turn.id, role: 'assistant', status: 'completed', content: 'a'.repeat(120_000) });
    noCut.storage.updateTurn(turn.id, { status: 'completed' });
    const events = fixtures.map(() => [] as CompactionStatus[]);
    const unsubscribes = fixtures.map((item, index) => item.service.subscribe(item.session.id, event => {
      if (event.type === 'session.compaction_changed') events[index]!.push(event.payload);
    }));
    try {
      for (const item of fixtures) {
        const state = (item.service as unknown as { state: SessionRuntimeState }).state;
        startBackgroundCompaction(state, item.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 0, window: 100_000 });
      }
      await waitFor(() => fixtures.every(item => (item.service as unknown as { state: SessionRuntimeState }).state.backgroundCompactPreflights.size === 0), '静默预检结束');
      assert.deepEqual(events.map(list => list.filter(event => event.shadowPending).length), [0, 0, 0, 0], '未真正调用模型不得出现 pending');
      assert.equal(low.shadowCallCount + high.shadowCallCount + debounce.shadowCallCount + noCut.shadowCallCount, 0);

      await debounce.service.send({ sessionId: debounce.session.id, providerId: 'p', modelId: 'main', text: '先生成 Shadow' });
      await waitFor(() => debounce.service.getCompactionStatus(debounce.session.id).shadowReady, '防抖基线 Shadow');
      const readyShadow = (debounce.service as unknown as { state: SessionRuntimeState }).state.compactShadows.get(debounce.session.id)!;
      (debounce.service as unknown as { state: SessionRuntimeState }).state.compactShadows.set(debounce.session.id, {
        ...readyShadow, baselineTokens: readyShadow.baselineTokens - 100,
      });
      const before = events[2]!.length;
      startBackgroundCompaction((debounce.service as unknown as { state: SessionRuntimeState }).state, debounce.session,
        { providerId: 'p', modelId: 'main' }, { estimatedTokens: 0, window: 100_000 });
      await waitFor(() => (debounce.service as unknown as { state: SessionRuntimeState }).state.backgroundCompactPreflights.size === 0, '同基线防抖结束');
      assert.equal(events[2]!.slice(before).some(event => event.shadowPending), false, '同基线小增量不得闪现 pending');
      assert.equal(debounce.shadowCallCount, 1, '防抖必须保持仅一次辅助调用');
    } finally {
      for (const unsubscribe of unsubscribes) unsubscribe();
    }
  } finally {
    for (const item of fixtures) {
      dispose(item.service);
      item.storage.close();
      item.ctx.cleanup();
    }
  }
});

test('撞 80% 时按 Shadow 游标原子扶正，后续请求带入摘要且清空 Shadow', async () => {
  const { ctx, storage, requests, service, session } = makeFixture();
  try {
    seed(storage, session.id);
    const key = SESSION_COMPACT_KEY_PREFIX + session.id;
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'main', text: '第一轮 70%' });
    await waitFor(() => service.getCompactionStatus(session.id).shadowReady, 'Shadow 就绪');
    const turn = storage.createTurn({ id: 'shadow-cross-80', sessionId: session.id, providerId: 'p', modelId: 'main' });
    storage.upsertUsageRecord({ id: 'usage-cross-80', callId: 'call-cross-80', sessionId: session.id, turnId: turn.id, role: 'main', providerId: 'p', modelId: 'main', status: 'completed',
      inputTokens: 82_000, uncachedInputTokens: null, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 82_000, cacheInclusion: null,
      outputDurationMs: null, totalDurationMs: null, contextInputTokens: 82_000, contextWindowTokens: 100_000, createdAt: new Date().toISOString() });
    storage.updateTurn(turn.id, { status: 'completed' });
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'main', text: '第二轮 82%' });
    const saved = storage.getAppState(key) as { compactedBeforeSeq: number; summary: string };
    assert.ok(saved.compactedBeforeSeq > 0);
    assert.ok(saved.summary.includes('后台接力摘要'));
    assert.equal(service.getCompactionStatus(session.id).shadowReady, false);
    assert.ok(requests.at(-1)!.messages.some(message => message.role === 'system' && String(message.content).includes('后台接力摘要')));
  } finally {
    dispose(service);
    storage.close();
    ctx.cleanup();
  }
});

test('模型与窗口变化立即使 Shadow 失效，切回旧模型不复活；无关设置更新不误杀', async () => {
  const changed = makeFixture();
  const unrelated = makeFixture();
  try {
    seed(changed.storage, changed.session.id);
    seed(unrelated.storage, unrelated.session.id);
    await changed.service.send({ sessionId: changed.session.id, providerId: 'p', modelId: 'main', text: '生成旧模型 Shadow' });
    await unrelated.service.send({ sessionId: unrelated.session.id, providerId: 'p', modelId: 'main', text: '生成稳定 Shadow' });
    await Promise.all([
      waitFor(() => changed.service.getCompactionStatus(changed.session.id).shadowReady, '旧模型 Shadow'),
      waitFor(() => unrelated.service.getCompactionStatus(unrelated.session.id).shadowReady, '稳定 Shadow'),
    ]);
    const state = (changed.service as unknown as { state: SessionRuntimeState }).state;
    const unrelatedState = (unrelated.service as unknown as { state: SessionRuntimeState }).state;
    assert.ok(state.compactShadows.get(changed.session.id));
    changed.settings.autoCompact.thresholdRatio = 0.9;
    changed.service.syncBackgroundCompactionSettings();
    assert.equal(changed.service.getCompactionStatus(changed.session.id).shadowReady, true, '无关阈值更新不得误杀有效 Shadow');
    unrelated.settings.autoCompact.thresholdRatio = 0.9;
    unrelated.service.syncBackgroundCompactionSettings();
    assert.equal(unrelated.service.getCompactionStatus(unrelated.session.id).shadowReady, true, '无关阈值更新必须保留有效 Shadow');
    assert.equal(unrelated.shadowCallCount, 1);

    changed.service.setSessionModel(changed.session.id, { providerId: 'p', modelId: 'small' });
    assert.equal(changed.service.getCompactionStatus(changed.session.id).shadowReady, false, '切模型后旧 Shadow 必须立即失效');
    changed.service.setSessionModel(changed.session.id, { providerId: 'p', modelId: 'main' });
    assert.equal(changed.service.getCompactionStatus(changed.session.id).shadowReady, false, '切回旧模型不得复活已作废 Shadow');
    assert.equal(state.compactShadows.has(changed.session.id), false);

    unrelatedState.lastModelBySession.set(unrelated.session.id, { providerId: 'p', modelId: 'small' });
    assert.equal(unrelated.service.getCompactionStatus(unrelated.session.id).shadowReady, false, '运行时切模型也要被状态重验拦截');
    assert.equal(unrelated.service.peekCompactionShadow(unrelated.session.id), null);

    changed.storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1', defaultModelId: 'main',
      models: ['main', 'small'], modelOptions: {
        main: { smart: false, overrides: { contextWindow: 105_000 } },
        small: { smart: false, overrides: { contextWindow: 105_000 } },
      } });
    changed.service.setSessionModel(changed.session.id, { providerId: 'p', modelId: 'main' });
    await changed.service.send({ sessionId: changed.session.id, providerId: 'p', modelId: 'main', text: '切窗口后重新草拟' });
    await waitFor(() => changed.service.getCompactionStatus(changed.session.id).shadowReady, '新窗口 Shadow');
    const beforeWindow = changed.shadowCallCount;
    await changed.service.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1', defaultModelId: 'main',
      models: ['main', 'small'], modelOptions: {
        main: { smart: false, overrides: { contextWindow: 150_000 } },
        small: { smart: false, overrides: { contextWindow: 105_000 } },
      } });
    assert.equal(changed.service.getCompactionStatus(changed.session.id).shadowReady, false, '窗口配置变化必须作废旧 Shadow');
    assert.equal(changed.shadowCallCount, beforeWindow, '窗口变化不得额外触发模型调用');
  } finally {
    dispose(changed.service);
    dispose(unrelated.service);
    changed.storage.close();
    unrelated.storage.close();
    changed.ctx.cleanup();
    unrelated.ctx.cleanup();
  }
});

test('预算不足且 PreCompact 拦截时作废旧 Shadow 并广播，不用旧 ready 伪装可用', async () => {
  const f = makeFixture();
  try {
    seed(f.storage, f.session.id);
    await f.service.send({ sessionId: f.session.id, providerId: 'p', modelId: 'main', text: '70% 草拟' });
    await waitFor(() => f.service.getCompactionStatus(f.session.id).shadowReady, '70% Shadow');
    const state = (f.service as unknown as { state: SessionRuntimeState }).state;
    const shadow = state.compactShadows.get(f.session.id)!;
    const turn = f.storage.createTurn({ id: 'shadow-budget-block', sessionId: f.session.id, providerId: 'p', modelId: 'main' });
    f.storage.upsertUsageRecord(usage(f.session.id, turn.id, 'main', 82_000, 'usage-shadow-budget-block'));
    f.storage.updateTurn(turn.id, { status: 'completed' });
    state.hookEngine = {
      trigger: async (req: { event: string }) => req.event === 'PreCompact'
        ? { blocked: true, additionalContext: null, reason: '测试阻止自动压缩' }
        : { blocked: false, additionalContext: null, reason: null },
    } as unknown as HookEngine;
    const statuses: boolean[] = [];
    const unsubscribe = f.service.subscribe(f.session.id, event => {
      if (event.type === 'session.compaction_changed') statuses.push(event.payload.shadowReady);
    });
    try {
      await f.service.send({ sessionId: f.session.id, providerId: 'p', modelId: 'main', text: '82% 触发预算不足' });
      assert.ok(statuses.length > 0, '必须真的广播压缩状态变化');
      assert.equal(statuses.at(-1), false, '预算不足且钩子拦截后 ready 必须为 false');
      assert.equal(f.service.getCompactionStatus(f.session.id).shadowReady, false);
      assert.equal(state.compactShadows.has(f.session.id), false);
      assert.equal((f.storage.getAppState(SESSION_COMPACT_KEY_PREFIX + f.session.id) as { compactedBeforeSeq: number } | undefined)?.compactedBeforeSeq ?? -1, -1, '钩子拦截不得推进持久游标');
      assert.equal(shadow.throughSeq > 0, true, '前提校准：此前确实存在有效 Shadow');
    } finally {
      unsubscribe();
    }
  } finally {
    dispose(f.service);
    f.storage.close();
    f.ctx.cleanup();
  }
});

test('压缩状态订阅者抛错不回滚手动、自动或剪枝事务', async () => {
  const manual = makeFixture();
  const automatic = makeFixture({ usageTokens: 82_000 });
  const pruning = makeFixture();
  const throwing = () => { throw new Error('订阅者故障'); };
  const unsubscribes = [
    manual.service.subscribe(manual.session.id, event => { if (event.type === 'session.compaction_changed') throwing(); }),
    automatic.service.subscribe(automatic.session.id, event => { if (event.type === 'session.compaction_changed') throwing(); }),
    pruning.service.subscribe(pruning.session.id, event => { if (event.type === 'session.compaction_changed') throwing(); }),
  ];
  try {
    seed(manual.storage, manual.session.id);
    seed(automatic.storage, automatic.session.id);
    for (let index = 0; index < 6; index += 1) {
      const turn = pruning.storage.createTurn({ id: `throw-prune-${index}`, sessionId: pruning.session.id, providerId: 'p', modelId: 'large' });
      pruning.storage.upsertMessage({ id: `throw-prune-t-${index}`, sessionId: pruning.session.id, turnId: turn.id, role: 'tool', toolName: 'read_file', status: 'completed',
        content: JSON.stringify({ phase: 'result', toolName: 'read_file', input: {}, isError: false, output: 'o'.repeat(80_000) }) });
      pruning.storage.upsertMessage({ id: `throw-prune-a-${index}`, sessionId: pruning.session.id, turnId: turn.id, role: 'assistant', status: 'completed', content: '结论' });
      pruning.storage.updateTurn(turn.id, { status: 'completed' });
    }
    pruning.storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1', defaultModelId: 'main',
      modelOptions: { main: { smart: false, overrides: { contextWindow: 100_000 } }, large: { smart: false, overrides: { contextWindow: 500_000 } } } });
    pruning.storage.upsertUsageRecord(usage(pruning.session.id, 'throw-prune-5', 'large', 490_000, 'throw-prune-usage'));
    manual.provider.completeOnceDetailed = vi.fn(async (): Promise<CompleteOnceResult> => ({
      text: ['### 目标约束', '保留', '### 已验证事实', '通过', '### 活跃文件与符号', 'a.ts', '### 关键决策', '保留', '### 下一步', '继续'].join('\n'),
      usage: null, truncated: false, finishReason: 'stop',
    }));
    const compacted = await manual.service.compactSessionWithHooks({ sessionId: manual.session.id });
    assert.equal(compacted.compacted, true);
    assert.ok((manual.storage.getAppState(SESSION_COMPACT_KEY_PREFIX + manual.session.id) as { compactedBeforeSeq: number }).compactedBeforeSeq > 0);
    await automatic.service.send({ sessionId: automatic.session.id, providerId: 'p', modelId: 'main', text: '自动压缩' });
    assert.equal(automatic.storage.getTurn((await automatic.service.send({ sessionId: automatic.session.id, providerId: 'p', modelId: 'main', text: '继续' })).turn.id)?.status, 'completed');
    assert.ok((automatic.storage.getAppState(SESSION_COMPACT_KEY_PREFIX + automatic.session.id) as { compactedBeforeSeq: number }).compactedBeforeSeq > 0);
    await pruning.service.send({ sessionId: pruning.session.id, providerId: 'p', modelId: 'large', text: '剪枝' });
    assert.ok((pruning.storage.getAppState(SESSION_COMPACT_KEY_PREFIX + pruning.session.id) as { prunedToolCount: number }).prunedToolCount > 0);
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe();
    for (const item of [manual, automatic, pruning]) {
      dispose(item.service);
      item.storage.close();
      item.ctx.cleanup();
    }
  }
});

test('配置 override 后无关设置更新不误杀在途任务，preflight 单飞且停止后零 Shadow', async () => {
  const overridden = makeFixture({ compressionOverride: { providerId: 'p', modelId: 'summary' } });
  const single = makeFixture();
  try {
    seed(overridden.storage, overridden.session.id);
    seed(single.storage, single.session.id);
    let release: (() => void) | null = null;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let captured: CompleteOnceRequest | null = null;
    overridden.provider.completeOnceDetailed = vi.fn(async (request: CompleteOnceRequest): Promise<CompleteOnceResult> => {
      captured = request;
      await gate;
      return { text: 'override 后台摘要', usage: null, truncated: false, finishReason: 'stop' };
    });
    await overridden.service.send({ sessionId: overridden.session.id, providerId: 'p', modelId: 'main', text: '在途 override' });
    await waitFor(() => captured !== null, 'override 后台调用开始');
    assert.equal(captured!.modelId, 'summary');
    const overrideState = (overridden.service as unknown as { state: SessionRuntimeState }).state;
    const task = overrideState.backgroundCompactTasks.get(overridden.session.id)!;
    overridden.settings.autoCompact.thresholdRatio = 0.85;
    overridden.service.syncBackgroundCompactionSettings();
    await Promise.resolve();
    assert.equal(overrideState.backgroundCompactTasks.get(overridden.session.id), task, 'override 在途任务不得被无关设置更新取消');
    assert.equal(task.controller.signal.aborted, false);
    release!();
    await waitFor(() => overridden.service.getCompactionStatus(overridden.session.id).shadowReady, 'override Shadow 发布');

    const singleState = (single.service as unknown as { state: SessionRuntimeState }).state;
    let releasePreflight: (() => void) | null = null;
    const preflightGate = new Promise<void>(resolve => { releasePreflight = resolve; });
    let preflightReads = 0;
    const singleWindow = modelCatalog.resolveContextWindowTokens.bind(modelCatalog);
    const windowSpy = vi.spyOn(modelCatalog, 'resolveContextWindowTokens').mockImplementation(async (...args) => {
      preflightReads += 1;
      if (preflightReads === 1) await preflightGate;
      return singleWindow(...args);
    });
    startBackgroundCompaction(singleState, single.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    await waitFor(() => preflightReads === 1, '单飞预检进入窗口等待');
    const preflight = singleState.backgroundCompactPreflights.get(single.session.id);
    assert.ok(preflight, '前提校准：第一次启动确实进入异步预检');
    startBackgroundCompaction(singleState, single.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    assert.equal(singleState.backgroundCompactPreflights.get(single.session.id), preflight, '预检期间第二次启动必须被单飞拒绝');
    single.settings.autoCompact.thresholdRatio = 0.85;
    single.service.syncBackgroundCompactionSettings();
    assert.equal(singleState.backgroundCompactPreflights.get(single.session.id), preflight, '无关设置更新必须保留窗口预检');
    assert.equal(preflight.controller.signal.aborted, false);
    single.service.stop(single.session.id);
    assert.equal(preflight.controller.signal.aborted, true);
    releasePreflight!();
    await waitFor(() => singleState.backgroundCompactPreflights.size === 0, '停止后预检清理');
    windowSpy.mockRestore();
    assert.equal(single.shadowCallCount, 0, '停止后不得发起后台模型调用');
    assert.equal(single.service.getCompactionStatus(single.session.id).shadowReady, false);
  } finally {
    dispose(overridden.service);
    dispose(single.service);
    overridden.storage.close();
    single.storage.close();
    overridden.ctx.cleanup();
    single.ctx.cleanup();
  }
});

test('preflight 等待期间撤销授权或修改 override 后，旧请求零调用、零 Shadow', async () => {
  const authorized = makeFixture({ networkAutoApprove: false, allowed: true });
  const changedTarget = makeFixture({ compressionOverride: { providerId: 'p', modelId: 'main' } });
  let releaseWindow: () => void = () => {};
  const windowGate = new Promise<void>(resolve => { releaseWindow = resolve; });
  const gatedWindow = modelCatalog.resolveContextWindowTokens.bind(modelCatalog);
  let windowReads = 0;
  vi.spyOn(modelCatalog, 'resolveContextWindowTokens').mockImplementation(async (...args) => {
    windowReads += 1;
    if (windowReads <= 2) await windowGate;
    return gatedWindow(...args);
  });
  try {
    seed(authorized.storage, authorized.session.id);
    seed(changedTarget.storage, changedTarget.session.id);
    const authState = (authorized.service as unknown as { state: SessionRuntimeState }).state;
    const targetState = (changedTarget.service as unknown as { state: SessionRuntimeState }).state;
    startBackgroundCompaction(authState, authorized.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    startBackgroundCompaction(targetState, changedTarget.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    await waitFor(() => windowReads >= 2, '两次窗口预检进入等待');
    assert.ok(authState.backgroundCompactPreflights.has(authorized.session.id), '前提校准：授权用例已进入预检');
    assert.ok(targetState.backgroundCompactPreflights.has(changedTarget.session.id), '前提校准：override 用例已进入预检');
    authorized.settings.networkAllowedProviders = [];
    changedTarget.settings.compressionModelOverride = { providerId: 'p', modelId: 'summary' };
    releaseWindow!();
    await Promise.all([
      waitFor(() => authState.backgroundCompactPreflights.size === 0, '撤销授权预检结束'),
      waitFor(() => targetState.backgroundCompactPreflights.size === 0, '修改 override 预检结束'),
    ]);
    assert.equal(authorized.shadowCallCount, 0);
    assert.equal(authorized.service.getCompactionStatus(authorized.session.id).shadowReady, false);
    assert.equal(changedTarget.shadowCallCount, 0);
    assert.equal(changedTarget.service.getCompactionStatus(changedTarget.session.id).shadowReady, false);
  } finally {
    releaseWindow();
    vi.restoreAllMocks();
    dispose(authorized.service);
    dispose(changedTarget.service);
    authorized.storage.close();
    changedTarget.storage.close();
    authorized.ctx.cleanup();
    changedTarget.ctx.cleanup();
  }
});

test('Goal、队列、未授权联网和停止生命周期分别静默跳过或中止', async () => {
  const goal = makeFixture();
  try {
    seed(goal.storage, goal.session.id);
    goal.storage.setSessionGoal(goal.session.id, { objective: '持续目标', status: 'active', continuation: true });
    const { state } = goal.service as unknown as { state: SessionRuntimeState };
    startBackgroundCompaction(state, goal.session, { providerId: 'p', modelId: 'main' }, {
      estimatedTokens: 0, window: 100_000,
    });
    assert.equal(goal.complete.mock.calls.length, 0, 'Goal 活跃未暂停时后台压缩必须静默跳过');
    assert.equal(goal.service.getCompactionStatus(goal.session.id).shadowReady, false);
  } finally {
    dispose(goal.service);
    goal.storage.close();
    goal.ctx.cleanup();
  }

  const queue = makeFixture();
  try {
    seed(queue.storage, queue.session.id);
    queue.storage.enqueueMessage({ sessionId: queue.session.id, text: '排队消息' });
    const { state } = queue.service as unknown as { state: SessionRuntimeState };
    startBackgroundCompaction(state, queue.session, { providerId: 'p', modelId: 'main' }, {
      estimatedTokens: 0, window: 100_000,
    });
    assert.equal(queue.complete.mock.calls.length, 0, '队列非空时后台压缩必须静默跳过');
    assert.equal(queue.service.getCompactionStatus(queue.session.id).shadowReady, false);
  } finally {
    dispose(queue.service);
    queue.storage.close();
    queue.ctx.cleanup();
  }

  const network = makeFixture({ networkAutoApprove: false, allowed: false });
  try {
    seed(network.storage, network.session.id);
    await network.service.send({ sessionId: network.session.id, providerId: 'p', modelId: 'main', text: '未授权联网' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(network.complete.mock.calls.length, 0);
  } finally {
    dispose(network.service);
    network.storage.close();
    network.ctx.cleanup();
  }

  const stopped = makeFixture();
  try {
    seed(stopped.storage, stopped.session.id);
    await stopped.service.send({ sessionId: stopped.session.id, providerId: 'p', modelId: 'main', text: '等待后台' });
    await waitFor(() => stopped.service.getCompactionStatus(stopped.session.id).shadowReady, 'Shadow 就绪');
    assert.equal(stopped.service.getCompactionStatus(stopped.session.id).shadowReady, true);
    stopped.service.stop(stopped.session.id);
    assert.equal(stopped.service.getCompactionStatus(stopped.session.id).shadowReady, false);
  } finally {
    dispose(stopped.service);
    stopped.storage.close();
    stopped.ctx.cleanup();
  }
});

test('多协议面未授权时静默跳过，授权变化后中止且不生成 Shadow', async () => {
  const network = makeFixture({ networkAutoApprove: false, allowed: false });
  try {
    network.storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1', defaultModelId: 'main', authMode: 'bearer',
      faces: [
        { protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1', authMode: 'bearer' },
        { protocol: 'anthropic', baseUrl: 'http://127.0.0.1:10001/v1', authMode: 'bearer' },
      ],
      modelProtocols: { main: { defaultProtocol: 'anthropic' } },
      modelOptions: { main: { smart: false, overrides: { contextWindow: 100_000 } }, summary: { smart: false, overrides: { contextWindow: 100_000 } } } });
    seed(network.storage, network.session.id);
    const { state } = network.service as unknown as { state: SessionRuntimeState };
    startBackgroundCompaction(state, network.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    assert.equal(network.complete.mock.calls.length, 0, '默认面已授权但生效面未授权时仍须静默跳过');
    assert.equal(network.service.getCompactionStatus(network.session.id).shadowReady, false);

    let capturedSignal: AbortSignal | null = null;
    let finish: (() => void) | null = null;
    network.provider.completeOnceDetailed = vi.fn(async (request: CompleteOnceRequest): Promise<CompleteOnceResult> => {
      capturedSignal = request.signal;
      await new Promise<void>(resolve => { finish = resolve; });
      return { text: '不应发布', usage: null, truncated: false, finishReason: 'stop' };
    });
    network.settings.networkAllowedProviders = [networkGrantKey('p', 'http://127.0.0.1:10001/v1')];
    startBackgroundCompaction(state, network.session, { providerId: 'p', modelId: 'main' }, { estimatedTokens: 70_000, window: 100_000 });
    await waitFor(() => capturedSignal !== null, '后台调用开始');
    network.settings.networkAllowedProviders = [];
    await waitFor(() => capturedSignal!.aborted, '撤销授权中止在途任务');
    finish!();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(network.service.getCompactionStatus(network.session.id).shadowReady, false, '授权撤销后不得发布 Shadow');
  } finally {
    dispose(network.service);
    network.storage.close();
    network.ctx.cleanup();
  }
});

test('独立压缩模型优先，未配置时使用主会话模型，参数为 1536/20000', async () => {
  const fallback = makeFixture();
  try {
    seed(fallback.storage, fallback.session.id);
    await fallback.service.send({ sessionId: fallback.session.id, providerId: 'p', modelId: 'main', text: '主模型兜底' });
    await waitFor(() => fallback.service.getCompactionStatus(fallback.session.id).shadowReady, '主模型 Shadow');
    assert.equal(fallback.complete.mock.calls[0]?.[0].modelId, 'main');
    assert.equal(fallback.complete.mock.calls[0]?.[0].networkPreauthorized, true, '后台请求必须在宿主授权边界显式禁止弹框');
    assert.equal(fallback.complete.mock.calls[0]?.[0].maxOutputTokens, 1_536);
    assert.equal(fallback.complete.mock.calls[0]?.[0].timeoutMs, 20_000);
  } finally {
    dispose(fallback.service);
    fallback.storage.close();
    fallback.ctx.cleanup();
  }
  const override = makeFixture({ compressionOverride: { providerId: 'p', modelId: 'summary' } });
  try {
    seed(override.storage, override.session.id);
    await override.service.send({ sessionId: override.session.id, providerId: 'p', modelId: 'main', text: '独立模型' });
    await waitFor(() => override.service.getCompactionStatus(override.session.id).shadowReady, '独立模型 Shadow');
    assert.equal(override.complete.mock.calls[0]?.[0].modelId, 'summary');
  } finally {
    dispose(override.service);
    override.storage.close();
    override.ctx.cleanup();
  }
});
