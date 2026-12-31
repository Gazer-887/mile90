import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  aggregateUsageTotals,
  computeCacheHitRate,
  normalizeProviderUsage,
  summarizeSessionUsage,
} from '../../src/shared/usage.js';

test('用量归一化：数值守恒（inclusive 与 exclusive 包含关系）', () => {
  const inclusive = normalizeProviderUsage({
    callId: 'c_inc',
    sessionId: 's1',
    turnId: 't1',
    role: 'main',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'completed',
    inputTokens: 1000,
    cacheReadTokens: 700,
    outputTokens: 200,
    cacheInclusion: 'inclusive',
    outputDurationMs: 2000,
    contextWindowTokens: 64000,
    createdAt: '2026-11-13T10:00:00.000Z',
  });

  assert.equal(inclusive.inputTokens, 1000);
  assert.equal(inclusive.cacheReadTokens, 700);
  assert.equal(inclusive.uncachedInputTokens, 300);
  assert.equal(inclusive.uncachedInputTokens! + inclusive.cacheReadTokens!, inclusive.inputTokens);
  assert.equal(inclusive.totalTokens, 1200);
  assert.equal(inclusive.inputTokens! + inclusive.outputTokens!, inclusive.totalTokens);
  assert.equal(
    computeCacheHitRate(inclusive.cacheReadTokens, inclusive.inputTokens, inclusive.cacheInclusion),
    0.7,
  );

  const exclusive = normalizeProviderUsage({
    callId: 'c_exc',
    sessionId: 's1',
    turnId: 't1',
    role: 'main',
    providerId: 'anthropic-compat',
    modelId: 'test-model',
    status: 'completed',
    inputTokens: 300,
    cacheReadTokens: 600,
    cacheWriteTokens: 100,
    outputTokens: 250,
    cacheInclusion: 'exclusive',
    createdAt: '2026-11-13T10:01:00.000Z',
  });

  assert.equal(exclusive.uncachedInputTokens, 300);
  assert.equal(exclusive.inputTokens, 1000);
  assert.equal(
    exclusive.uncachedInputTokens! + exclusive.cacheReadTokens! + exclusive.cacheWriteTokens!,
    exclusive.inputTokens,
  );
  assert.equal(exclusive.totalTokens, 1250);
  assert.equal(
    computeCacheHitRate(exclusive.cacheReadTokens, exclusive.inputTokens, exclusive.cacheInclusion),
    0.6,
  );
});

test('缺字段保持 null 不造 0；显式真实 0 正常保留显示；未指明包含关系不算缓存命中率', () => {
  const missingFields = normalizeProviderUsage({
    callId: 'c_missing',
    sessionId: 's1',
    turnId: 't1',
    role: 'main',
    providerId: 'unknown',
    modelId: 'unknown-model',
    status: 'completed',
    createdAt: '2026-11-13T10:00:00.000Z',
  });

  assert.equal(missingFields.inputTokens, null);
  assert.equal(missingFields.outputTokens, null);
  assert.equal(missingFields.cacheReadTokens, null);
  assert.equal(missingFields.totalTokens, null);
  assert.equal(missingFields.contextWindowTokens, null);

  const missingInclusion = normalizeProviderUsage({
    callId: 'c_no_inc',
    sessionId: 's1',
    turnId: 't1',
    role: 'main',
    providerId: 'custom',
    modelId: 'custom-model',
    status: 'completed',
    inputTokens: 500,
    cacheReadTokens: 250,
    outputTokens: 100,
    cacheInclusion: null,
    createdAt: '2026-11-13T10:00:01.000Z',
  });

  assert.equal(missingInclusion.uncachedInputTokens, null);
  assert.equal(
    computeCacheHitRate(
      missingInclusion.cacheReadTokens,
      missingInclusion.inputTokens,
      missingInclusion.cacheInclusion,
    ),
    null,
  );

  const realZero = normalizeProviderUsage({
    callId: 'c_zero',
    sessionId: 's1',
    turnId: 't1',
    role: 'main',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'completed',
    inputTokens: 400,
    cacheReadTokens: 0,
    outputTokens: 0,
    cacheInclusion: 'inclusive',
    outputDurationMs: 1000,
    createdAt: '2026-11-13T10:00:02.000Z',
  });

  assert.equal(realZero.cacheReadTokens, 0);
  assert.equal(realZero.outputTokens, 0);
  assert.equal(realZero.totalTokens, 400);

  const summaryMissing = summarizeSessionUsage('s1', [missingFields]);
  assert.equal(summaryMissing.total.inputTokens, null);
  assert.equal(summaryMissing.total.outputTokens, null);
  assert.equal(summaryMissing.total.cacheHitRate, null);
  assert.equal(summaryMissing.contextWindow.maxTokens, null);

  const summaryZero = summarizeSessionUsage('s1', [realZero]);
  assert.equal(summaryZero.total.cacheReadTokens, 0);
  assert.equal(summaryZero.total.outputTokens, 0);
  assert.equal(summaryZero.total.cacheHitRate, 0);
  assert.equal(summaryZero.latestMainTokensPerSecond, 0);
});

test('用量汇总：callId 去重、辅助调用计入总量且单列、主模型上下文窗口只取最近一次快照、跨会话隔离、失败部分数据', () => {
  const records = [
    // 同 callId 重复/流式更新：后者覆盖前者
    normalizeProviderUsage({
      callId: 'call_main_1',
      sessionId: 's1',
      turnId: 't1',
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 100,
      cacheReadTokens: 0,
      outputTokens: 10,
      cacheInclusion: 'inclusive',
      createdAt: '2026-11-13T10:00:00.000Z',
    }),
    normalizeProviderUsage({
      callId: 'call_main_1',
      sessionId: 's1',
      turnId: 't1',
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 1000,
      cacheReadTokens: 800,
      outputTokens: 100,
      cacheInclusion: 'inclusive',
      outputDurationMs: 2000,
      contextWindowTokens: 64000,
      createdAt: '2026-11-13T10:00:01.000Z',
    }),
    // 辅助调用计入总量并单列，但不应污染主模型窗口快照或主模型速率
    normalizeProviderUsage({
      callId: 'call_aux_1',
      sessionId: 's1',
      turnId: 't1',
      role: 'auxiliary',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 500,
      cacheReadTokens: 200,
      outputTokens: 50,
      cacheInclusion: 'inclusive',
      outputDurationMs: 500,
      contextWindowTokens: 128000,
      createdAt: '2026-11-13T10:00:02.000Z',
    }),
    // 第二轮失败仅上报部分输入，output 与 total 为 null
    normalizeProviderUsage({
      callId: 'call_main_2',
      sessionId: 's1',
      turnId: 't2',
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'failed',
      inputTokens: 1200,
      cacheReadTokens: 600,
      outputTokens: null,
      cacheInclusion: 'inclusive',
      outputDurationMs: null,
      contextWindowTokens: null,
      createdAt: '2026-11-13T10:01:00.000Z',
    }),
    // 其他会话的数据不得混入 s1
    normalizeProviderUsage({
      callId: 'call_other_session',
      sessionId: 's2',
      turnId: 't9',
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 99999,
      cacheReadTokens: 99999,
      outputTokens: 9999,
      cacheInclusion: 'inclusive',
      outputDurationMs: 100,
      contextWindowTokens: 64000,
      createdAt: '2026-11-13T10:02:00.000Z',
    }),
  ];

  const summary = summarizeSessionUsage('s1', records);
  assert.equal(summary.total.callCount, 3);
  assert.equal(summary.total.inputTokens, 2700); // 1000 + 500 + 1200
  assert.equal(summary.total.outputTokens, 150); // 100 + 50 + null
  assert.equal(summary.total.cacheReadTokens, 1600); // 800 + 200 + 600
  assert.equal(summary.total.totalTokens, 1650); // 1100 + 550 (failed call total is null)
  assert.equal(summary.main.callCount, 2);
  assert.equal(summary.auxiliary.callCount, 1);
  assert.equal(summary.auxiliary.inputTokens, 500);

  // 最近一次主请求缺失 outputDurationMs，latest 为 null；average 取有效主请求 (100 / 2s = 50)
  assert.equal(summary.latestMainTokensPerSecond, null);
  assert.equal(summary.averageMainTokensPerSecond, 50);

  // 上下文窗口只看最近一次主请求（call_main_2 的 1200，不是累计 2700，也不是 aux 的 128000）
  assert.equal(summary.contextWindow.usedTokens, 1200);
  assert.equal(summary.contextWindow.maxTokens, null);
  assert.equal(summary.contextWindow.utilizationRatio, null);

  // 轮次明细隔离正确
  const turn1 = summary.byTurn['t1'];
  const turn2 = summary.byTurn['t2'];
  assert.ok(turn1);
  assert.ok(turn2);
  assert.equal(turn1.callCount, 2);
  assert.equal(turn1.inputTokens, 1500);
  assert.equal(turn2.callCount, 1);
  assert.equal(turn2.outputTokens, null);

  // 聚合函数直接校验 cacheHitRate 数值守恒
  const agg = aggregateUsageTotals(records.filter((r) => r.sessionId === 's1'));
  assert.ok(agg.cacheHitRate !== null);
  assert.ok(Math.abs(agg.cacheHitRate - 1600 / 2700) < 1e-12);
});

test('P2-4 上下文窗口只取最近一条 main 记录，即使其输入未知也绝不回退旧模型快照', () => {
  const records = [
    normalizeProviderUsage({
      callId: 'call_old_model',
      sessionId: 's_switch',
      turnId: 't1',
      role: 'main',
      providerId: 'deepseek',
      modelId: 'model-old',
      status: 'completed',
      inputTokens: 1200,
      cacheReadTokens: 600,
      outputTokens: 100,
      cacheInclusion: 'inclusive',
      contextWindowTokens: 64000,
      createdAt: '2026-11-13T10:00:00.000Z',
    }),
    normalizeProviderUsage({
      callId: 'call_new_model_unknown_input',
      sessionId: 's_switch',
      turnId: 't2',
      role: 'main',
      providerId: 'openai-compatible',
      modelId: 'model-new',
      status: 'failed',
      inputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
      cacheInclusion: null,
      contextInputTokens: null,
      contextWindowTokens: 128000,
      createdAt: '2026-11-13T10:01:00.000Z',
    }),
  ];

  const summary = summarizeSessionUsage('s_switch', records);
  assert.equal(summary.contextWindow.modelId, 'model-new');
  assert.equal(summary.contextWindow.providerId, 'openai-compatible');
  assert.equal(summary.contextWindow.maxTokens, 128000);
  assert.equal(summary.contextWindow.usedTokens, null);
  assert.equal(summary.contextWindow.utilizationRatio, null);
});
