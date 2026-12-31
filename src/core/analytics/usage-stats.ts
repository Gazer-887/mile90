import type {
  UsageStatsDailyPoint,
  UsageStatsModelBreakdown,
  UsageStatsModelSeries,
  UsageStatsOverview,
} from '../../shared/desktop.js';

export interface UsageStatsRowInput {
  sessionId: string | null;
  providerId: string;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  createdAt: string;
}

export interface UsageStatsDailyModelAggregateRow {
  date: string;
  providerId: string;
  modelId: string;
  calls: number;
  unattachedSessionCalls: number;
  unattachedSessionTokens: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export interface BuildUsageStatsFromAggregatesInput {
  aggregates: readonly UsageStatsDailyModelAggregateRow[];
  longestChatDurationMs: number;
  rangeDays?: 7 | 30;
  now?: Date;
}

export interface TurnDurationStatsRowInput {
  sessionId: string;
  startedAt: string;
  endedAt: string;
}

export interface BuildUsageStatsOverviewInput {
  usageRows: readonly UsageStatsRowInput[];
  turnRows: readonly TurnDurationStatsRowInput[];
  rangeDays?: 7 | 30;
  now?: Date;
}

const MAX_TURN_DURATION_MS = 24 * 3600 * 1000;
const HEATMAP_DAYS = 364;
const TOP_TREND_MODELS = 6;

function toNonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function toLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseLocalDateKeyToDayIndex(dateKey: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function createEmptyDailyPoint(date: string): UsageStatsDailyPoint {
  return {
    date,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    calls: 0,
  };
}

function buildDateWindow(endDate: Date, count: number): string[] {
  const dates: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const d = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - offset);
    dates.push(toLocalDateKey(d));
  }
  return dates;
}

function computeStreaks(activeDateKeys: Set<string>, now: Date): {
  currentStreakDays: number;
  longestStreakDays: number;
} {
  if (activeDateKeys.size === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }

  const sortedIndices = Array.from(activeDateKeys)
    .map((key) => parseLocalDateKeyToDayIndex(key))
    .filter((idx): idx is number => idx !== null)
    .sort((a, b) => a - b);

  let longestStreakDays = 0;
  let run = 0;
  let prevIdx: number | null = null;
  for (const idx of sortedIndices) {
    if (prevIdx !== null && idx === prevIdx + 1) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longestStreakDays) {
      longestStreakDays = run;
    }
    prevIdx = idx;
  }

  const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const todayKey = toLocalDateKey(todayDate);
  const yesterdayKey = toLocalDateKey(yesterdayDate);

  let cursorDate: Date | null = null;
  if (activeDateKeys.has(todayKey)) {
    cursorDate = todayDate;
  } else if (activeDateKeys.has(yesterdayKey)) {
    cursorDate = yesterdayDate;
  }

  let currentStreakDays = 0;
  if (cursorDate) {
    while (activeDateKeys.has(toLocalDateKey(cursorDate))) {
      currentStreakDays += 1;
      cursorDate = new Date(
        cursorDate.getFullYear(),
        cursorDate.getMonth(),
        cursorDate.getDate() - 1,
      );
    }
  }

  return { currentStreakDays, longestStreakDays };
}

function computeLongestChatDurationMs(turnRows: readonly TurnDurationStatsRowInput[]): number {
  const sessionDurations = new Map<string, number>();
  for (const row of turnRows) {
    if (!row.sessionId) continue;
    const startedMs = Date.parse(row.startedAt);
    const endedMs = Date.parse(row.endedAt);
    if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs)) {
      continue;
    }
    const clamped = Math.max(0, Math.min(endedMs - startedMs, MAX_TURN_DURATION_MS));
    sessionDurations.set(row.sessionId, (sessionDurations.get(row.sessionId) ?? 0) + clamped);
  }
  let longest = 0;
  for (const duration of sessionDurations.values()) {
    if (duration > longest) {
      longest = duration;
    }
  }
  return longest;
}

function resolveUsageRowTotalTokens(row: {
  totalTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}): number {
  if (typeof row.totalTokens === 'number' && Number.isFinite(row.totalTokens) && row.totalTokens >= 0) {
    return Math.round(row.totalTokens);
  }
  // 与 normalizeProviderUsage 口径一致：inputTokens 已包含缓存读/写部分，缺失 totalTokens 时不得重复累加 cacheReadTokens
  return toNonNegativeInt(row.inputTokens) + toNonNegativeInt(row.outputTokens);
}

export function buildUsageStatsOverviewFromAggregates(
  input: BuildUsageStatsFromAggregatesInput,
): UsageStatsOverview {
  const rangeDays: 7 | 30 = input.rangeDays === 30 ? 30 : 7;
  const now = input.now ?? new Date();

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalCalls = 0;
  let unattachedSessionCalls = 0;
  let unattachedSessionTokens = 0;
  let windowTotalTokens = 0;

  const dailyMap = new Map<string, UsageStatsDailyPoint>();
  const activeDateKeys = new Set<string>();
  const modelMap = new Map<
    string,
    {
      key: string;
      providerId: string;
      modelId: string;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      reasoningTokens: number;
      calls: number;
    }
  >();

  const trendDates = buildDateWindow(now, rangeDays);
  const trendDateSet = new Set(trendDates);
  const trendModelMap = new Map<
    string,
    {
      key: string;
      providerId: string;
      modelId: string;
      totalTokens: number;
      byDate: Map<string, number>;
    }
  >();

  for (const row of input.aggregates) {
    const dateKey = parseLocalDateKeyToDayIndex(row.date) !== null ? row.date : null;
    const rowTotal = toNonNegativeInt(row.totalTokens);
    const rowInput = toNonNegativeInt(row.inputTokens);
    const rowOutput = toNonNegativeInt(row.outputTokens);
    const rowCacheRead = toNonNegativeInt(row.cacheReadTokens);
    const rowCacheWrite = toNonNegativeInt(row.cacheWriteTokens);
    const rowReasoning = toNonNegativeInt(row.reasoningTokens);
    const rowCalls = toNonNegativeInt(row.calls);
    const rowUnattachedCalls = toNonNegativeInt(row.unattachedSessionCalls);
    const rowUnattachedTokens = toNonNegativeInt(row.unattachedSessionTokens);

    totalTokens += rowTotal;
    inputTokens += rowInput;
    outputTokens += rowOutput;
    cacheReadTokens += rowCacheRead;
    cacheWriteTokens += rowCacheWrite;
    reasoningTokens += rowReasoning;
    totalCalls += rowCalls;
    unattachedSessionCalls += rowUnattachedCalls;
    unattachedSessionTokens += rowUnattachedTokens;

    if (dateKey) {
      activeDateKeys.add(dateKey);
      let daily = dailyMap.get(dateKey);
      if (!daily) {
        daily = createEmptyDailyPoint(dateKey);
        dailyMap.set(dateKey, daily);
      }
      daily.totalTokens += rowTotal;
      daily.inputTokens += rowInput;
      daily.outputTokens += rowOutput;
      daily.cacheReadTokens += rowCacheRead;
      daily.cacheWriteTokens += rowCacheWrite;
      daily.reasoningTokens += rowReasoning;
      daily.calls += rowCalls;
    }

    // P2-06：模型排行与趋势图严格遵循同一 rangeDays 时间窗
    if (dateKey && trendDateSet.has(dateKey)) {
      windowTotalTokens += rowTotal;
      const modelKey = `${row.providerId}/${row.modelId}`;
      let modelAcc = modelMap.get(modelKey);
      if (!modelAcc) {
        modelAcc = {
          key: modelKey,
          providerId: row.providerId,
          modelId: row.modelId,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          calls: 0,
        };
        modelMap.set(modelKey, modelAcc);
      }
      modelAcc.totalTokens += rowTotal;
      modelAcc.inputTokens += rowInput;
      modelAcc.outputTokens += rowOutput;
      modelAcc.cacheReadTokens += rowCacheRead;
      modelAcc.cacheWriteTokens += rowCacheWrite;
      modelAcc.reasoningTokens += rowReasoning;
      modelAcc.calls += rowCalls;

      let trendAcc = trendModelMap.get(modelKey);
      if (!trendAcc) {
        trendAcc = {
          key: modelKey,
          providerId: row.providerId,
          modelId: row.modelId,
          totalTokens: 0,
          byDate: new Map<string, number>(),
        };
        trendModelMap.set(modelKey, trendAcc);
      }
      trendAcc.totalTokens += rowTotal;
      trendAcc.byDate.set(dateKey, (trendAcc.byDate.get(dateKey) ?? 0) + rowTotal);
    }
  }

  let peakDailyTokens = 0;
  let peakDailyDate: string | null = null;
  const sortedDailyEntries = Array.from(dailyMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  for (const point of sortedDailyEntries) {
    if (point.totalTokens > peakDailyTokens) {
      peakDailyTokens = point.totalTokens;
      peakDailyDate = point.date;
    }
  }
  if (peakDailyTokens === 0) {
    peakDailyDate = null;
  }

  const longestChatDurationMs = toNonNegativeInt(input.longestChatDurationMs);
  const { currentStreakDays, longestStreakDays } = computeStreaks(activeDateKeys, now);

  const heatmapDates = buildDateWindow(now, HEATMAP_DAYS);
  const heatmapDays: UsageStatsDailyPoint[] = heatmapDates.map(
    (date) => dailyMap.get(date) ?? createEmptyDailyPoint(date),
  );

  const sortedTrendModels = Array.from(trendModelMap.values()).sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return a.key.localeCompare(b.key);
  });

  const topTrendModels = sortedTrendModels.slice(0, TOP_TREND_MODELS);
  const otherTrendModels = sortedTrendModels.slice(TOP_TREND_MODELS);

  const trendSeries: UsageStatsModelSeries[] = topTrendModels.map((item) => ({
    key: item.key,
    providerId: item.providerId,
    modelId: item.modelId,
    totalTokens: item.totalTokens,
    points: trendDates.map((date) => ({
      date,
      totalTokens: item.byDate.get(date) ?? 0,
    })),
  }));

  if (otherTrendModels.length > 0) {
    const otherByDate = new Map<string, number>();
    let otherTotalTokens = 0;
    for (const item of otherTrendModels) {
      otherTotalTokens += item.totalTokens;
      for (const date of trendDates) {
        const val = item.byDate.get(date) ?? 0;
        if (val > 0) {
          otherByDate.set(date, (otherByDate.get(date) ?? 0) + val);
        }
      }
    }
    trendSeries.push({
      key: '其他',
      providerId: 'other',
      modelId: '其他',
      totalTokens: otherTotalTokens,
      points: trendDates.map((date) => ({
        date,
        totalTokens: otherByDate.get(date) ?? 0,
      })),
    });
  }

  const models: UsageStatsModelBreakdown[] = Array.from(modelMap.values())
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return a.key.localeCompare(b.key);
    })
    .map((m) => ({
      ...m,
      share: windowTotalTokens > 0 ? m.totalTokens / windowTotalTokens : 0,
    }));

  return {
    generatedAt: now.toISOString(),
    rangeDays,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalCalls,
    unattachedSessionCalls,
    unattachedSessionTokens,
    peakDailyTokens,
    peakDailyDate,
    longestChatDurationMs,
    currentStreakDays,
    longestStreakDays,
    heatmapDays,
    trendDates,
    trendSeries,
    models,
  };
}

export function buildUsageStatsOverview(
  input: BuildUsageStatsOverviewInput,
): UsageStatsOverview {
  const aggMap = new Map<string, UsageStatsDailyModelAggregateRow>();
  for (const row of input.usageRows) {
    const parsedTime = Date.parse(row.createdAt);
    const dateKey = Number.isFinite(parsedTime) ? toLocalDateKey(new Date(parsedTime)) : '';
    const aggKey = `${dateKey}\0${row.providerId}\0${row.modelId}`;
    let acc = aggMap.get(aggKey);
    if (!acc) {
      acc = {
        date: dateKey,
        providerId: row.providerId,
        modelId: row.modelId,
        calls: 0,
        unattachedSessionCalls: 0,
        unattachedSessionTokens: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      };
      aggMap.set(aggKey, acc);
    }
    const rowTotal = resolveUsageRowTotalTokens(row);
    acc.calls += 1;
    acc.totalTokens += rowTotal;
    acc.inputTokens += toNonNegativeInt(row.inputTokens);
    acc.outputTokens += toNonNegativeInt(row.outputTokens);
    acc.cacheReadTokens += toNonNegativeInt(row.cacheReadTokens);
    acc.cacheWriteTokens += toNonNegativeInt(row.cacheWriteTokens);
    acc.reasoningTokens += toNonNegativeInt(row.reasoningTokens);
    if (!row.sessionId) {
      acc.unattachedSessionCalls += 1;
      acc.unattachedSessionTokens += rowTotal;
    }
  }

  return buildUsageStatsOverviewFromAggregates({
    aggregates: Array.from(aggMap.values()),
    longestChatDurationMs: computeLongestChatDurationMs(input.turnRows),
    rangeDays: input.rangeDays,
    now: input.now,
  });
}
