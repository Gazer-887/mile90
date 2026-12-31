import type {
  CacheInclusionMode,
  ContextWindowSnapshot,
  RawProviderUsageInput,
  SessionUsageSummary,
  UsageRecord,
  UsageTotals,
} from './contracts.js';

export function sanitizeTokenCount(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function sanitizeDurationMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function computeCacheHitRate(
  cacheReadTokens: number | null,
  totalInputTokens: number | null,
  cacheInclusion: CacheInclusionMode | null,
): number | null {
  if (
    cacheInclusion === null ||
    cacheReadTokens === null ||
    totalInputTokens === null ||
    totalInputTokens <= 0 ||
    cacheReadTokens < 0 ||
    cacheReadTokens > totalInputTokens
  ) {
    return null;
  }
  return cacheReadTokens / totalInputTokens;
}

export function normalizeProviderUsage(input: RawProviderUsageInput): UsageRecord {
  const rawInput = sanitizeTokenCount(input.inputTokens);
  const outputTokens = sanitizeTokenCount(input.outputTokens);
  const cacheReadTokens = sanitizeTokenCount(input.cacheReadTokens);
  const cacheWriteTokens = sanitizeTokenCount(input.cacheWriteTokens);
  const reasoningTokens = sanitizeTokenCount(input.reasoningTokens);
  const cacheInclusion: CacheInclusionMode | null =
    input.cacheInclusion === 'inclusive' || input.cacheInclusion === 'exclusive'
      ? input.cacheInclusion
      : null;

  let inputTokens: number | null = null;
  let uncachedInputTokens: number | null = null;

  if (cacheInclusion === 'inclusive') {
    inputTokens = rawInput;
    if (rawInput !== null && (cacheReadTokens !== null || cacheWriteTokens !== null)) {
      const writePortion = cacheWriteTokens ?? 0;
      const uncached = rawInput - (cacheReadTokens ?? 0) - writePortion;
      uncachedInputTokens = uncached >= 0 ? uncached : null;
    }
  } else if (cacheInclusion === 'exclusive') {
    uncachedInputTokens = rawInput;
    if (rawInput !== null && (cacheReadTokens !== null || cacheWriteTokens !== null)) {
      inputTokens = rawInput + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    }
  } else {
    inputTokens = rawInput;
    uncachedInputTokens = null;
  }

  const explicitTotal = sanitizeTokenCount(input.totalTokens);
  const totalTokens =
    explicitTotal !== null
      ? explicitTotal
      : inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : null;

  let contextInputTokens: number | null;
  if (input.contextInputTokens !== undefined) {
    contextInputTokens = sanitizeTokenCount(input.contextInputTokens);
  } else {
    contextInputTokens = input.role === 'main' ? inputTokens : null;
  }

  const contextWindowTokens = sanitizeTokenCount(input.contextWindowTokens);
  const outputDurationMs = sanitizeDurationMs(input.outputDurationMs);
  const totalDurationMs = sanitizeDurationMs(input.totalDurationMs);

  return {
    id: input.id ?? `usage_${input.sessionId ?? 'global'}_${input.callId}`,
    callId: input.callId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    role: input.role,
    providerId: input.providerId,
    modelId: input.modelId,
    status: input.status,
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    cacheInclusion,
    outputDurationMs,
    totalDurationMs,
    contextInputTokens,
    contextWindowTokens,
    createdAt: input.createdAt,
  };
}

export function deduplicateUsageRecords(records: readonly UsageRecord[]): UsageRecord[] {
  const indexByCallId = new Map<string, number>();
  const deduped: UsageRecord[] = [];

  for (const record of records) {
    const existingIndex = indexByCallId.get(record.callId);
    if (existingIndex === undefined) {
      indexByCallId.set(record.callId, deduped.length);
      deduped.push(record);
    } else {
      deduped[existingIndex] = record;
    }
  }

  return deduped;
}

function sumNullable(values: readonly (number | null)[]): number | null {
  let hasAny = false;
  let sum = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v)) {
      hasAny = true;
      sum += v;
    }
  }
  return hasAny ? sum : null;
}

export function aggregateUsageTotals(records: readonly UsageRecord[]): UsageTotals {
  const deduped = deduplicateUsageRecords(records);

  let eligibleCacheRead = 0;
  let eligibleInput = 0;
  let hasEligibleCache = false;

  for (const r of deduped) {
    if (
      r.cacheInclusion !== null &&
      r.cacheReadTokens !== null &&
      r.inputTokens !== null &&
      r.inputTokens > 0 &&
      r.cacheReadTokens >= 0 &&
      r.cacheReadTokens <= r.inputTokens
    ) {
      hasEligibleCache = true;
      eligibleCacheRead += r.cacheReadTokens;
      eligibleInput += r.inputTokens;
    }
  }

  return {
    callCount: deduped.length,
    inputTokens: sumNullable(deduped.map((r) => r.inputTokens)),
    outputTokens: sumNullable(deduped.map((r) => r.outputTokens)),
    cacheReadTokens: sumNullable(deduped.map((r) => r.cacheReadTokens)),
    cacheWriteTokens: sumNullable(deduped.map((r) => r.cacheWriteTokens)),
    reasoningTokens: sumNullable(deduped.map((r) => r.reasoningTokens)),
    totalTokens: sumNullable(deduped.map((r) => r.totalTokens)),
    cacheHitRate:
      hasEligibleCache && eligibleInput > 0 ? eligibleCacheRead / eligibleInput : null,
  };
}

export function computeMainRates(records: readonly UsageRecord[]): {
  latestMainTokensPerSecond: number | null;
  averageMainTokensPerSecond: number | null;
} {
  const dedupedMain = deduplicateUsageRecords(records).filter((r) => r.role === 'main');

  let latestMainTokensPerSecond: number | null = null;
  const lastMain = dedupedMain.at(-1);
  if (
    lastMain !== undefined &&
    lastMain.outputTokens !== null &&
    lastMain.outputDurationMs !== null &&
    lastMain.outputDurationMs > 0
  ) {
    latestMainTokensPerSecond = lastMain.outputTokens / (lastMain.outputDurationMs / 1000);
  }

  let totalOutput = 0;
  let totalDurationMs = 0;
  let hasTimed = false;
  for (const r of dedupedMain) {
    if (r.outputTokens !== null && r.outputDurationMs !== null && r.outputDurationMs > 0) {
      hasTimed = true;
      totalOutput += r.outputTokens;
      totalDurationMs += r.outputDurationMs;
    }
  }

  const averageMainTokensPerSecond =
    hasTimed && totalDurationMs > 0 ? totalOutput / (totalDurationMs / 1000) : null;

  return {
    latestMainTokensPerSecond,
    averageMainTokensPerSecond,
  };
}

export function computeContextWindowSnapshot(
  records: readonly UsageRecord[],
): ContextWindowSnapshot {
  const lastMain = deduplicateUsageRecords(records)
    .filter((r) => r.role === 'main')
    .at(-1);
  if (!lastMain) {
    return {
      modelId: null,
      providerId: null,
      usedTokens: null,
      maxTokens: null,
      utilizationRatio: null,
      cacheReadTokens: null,
      uncachedInputTokens: null,
    };
  }

  const usedTokens = lastMain.contextInputTokens;
  const maxTokens = lastMain.contextWindowTokens;
  const utilizationRatio =
    usedTokens !== null && maxTokens !== null && maxTokens > 0
      ? usedTokens / maxTokens
      : null;

  return {
    modelId: lastMain.modelId,
    providerId: lastMain.providerId,
    usedTokens,
    maxTokens,
    utilizationRatio,
    cacheReadTokens: lastMain.cacheReadTokens,
    uncachedInputTokens: lastMain.uncachedInputTokens,
  };
}

export function summarizeSessionUsage(
  sessionId: string,
  records: readonly UsageRecord[],
): SessionUsageSummary {
  const sessionRecords = deduplicateUsageRecords(
    records.filter((r) => r.sessionId === sessionId),
  );
  const mainRecords = sessionRecords.filter((r) => r.role === 'main');
  const auxiliaryRecords = sessionRecords.filter((r) => r.role === 'auxiliary');

  const byTurnMap = new Map<string, UsageRecord[]>();
  for (const record of sessionRecords) {
    if (!record.turnId) {
      continue;
    }
    const bucket = byTurnMap.get(record.turnId);
    if (bucket === undefined) {
      byTurnMap.set(record.turnId, [record]);
    } else {
      bucket.push(record);
    }
  }

  const byTurn: Record<string, UsageTotals> = {};
  for (const [turnId, turnRecords] of byTurnMap.entries()) {
    byTurn[turnId] = aggregateUsageTotals(turnRecords);
  }

  const { latestMainTokensPerSecond, averageMainTokensPerSecond } =
    computeMainRates(sessionRecords);

  return {
    sessionId,
    total: aggregateUsageTotals(sessionRecords),
    main: aggregateUsageTotals(mainRecords),
    auxiliary: aggregateUsageTotals(auxiliaryRecords),
    latestMainTokensPerSecond,
    averageMainTokensPerSecond,
    contextWindow: computeContextWindowSnapshot(sessionRecords),
    byTurn,
  };
}
