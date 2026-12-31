import { describe, expect, test } from 'vitest';
import { runStartupUsageRetention } from '../../src/host/runtime/usage-retention.js';
import { acquireMigrationLock } from '../../src/host/data-dir.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import {
  LocalQuotaRuleSchema,
  UsageQueryFilterSchema,
} from '../../src/host/ipc-schemas.js';
import { translate } from '../../src/shared/i18n/index.js';
import { SETTINGS_SECTIONS } from '../../src/shared/settings-sections.js';
import type {
  ContextHealthItem,
  QuotaWindowsResult,
  UsageCsvExportResult,
  UsageOverviewResult,
  UsageRequestsResult,
  UsageRetentionResult,
  UsageSessionsResult,
} from '../../src/shared/usage-analytics.js';
import { createIpcTestHarness, type HarnessResult } from './ipc-test-harness.js';

const DAY_MS = 24 * 60 * 60 * 1000;

interface SeededUsage {
  projectId: string;
  sessionId: string;
  callId: string;
}

function seedUsage(h: HarnessResult, createdAt = new Date().toISOString()): SeededUsage {
  const { layout, service, storage } = h.runtime;
  const project = service.createProject({ name: '用量分析项目', rootPath: layout.defaultWorkspaceDir });
  const session = service.createSession({
    title: '用量分析会话',
    projectId: project.id,
    workspaceRoot: project.rootPath,
  });
  const turn = storage.createTurn({
    id: `turn-${session.id}`,
    sessionId: session.id,
    providerId: 'p-test',
    modelId: 'm-test',
  });
  const callId = `call-${session.id}`;
  storage.upsertUsageRecord({
    id: `usage-${session.id}`,
    callId,
    sessionId: session.id,
    turnId: turn.id,
    role: 'main',
    providerId: 'p-test',
    modelId: 'm-test',
    status: 'completed',
    inputTokens: 80,
    uncachedInputTokens: 60,
    outputTokens: 20,
    totalTokens: 100,
    cacheReadTokens: 20,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cacheInclusion: 'inclusive',
    outputDurationMs: 40,
    totalDurationMs: 60,
    contextInputTokens: 80,
    contextWindowTokens: 200,
    createdAt,
  });
  storage.updateTurn(turn.id, { status: 'completed', endedAt: createdAt });
  return { projectId: project.id, sessionId: session.id, callId };
}

function seedOldGlobalUsage(h: HarnessResult): string {
  const createdAt = new Date(Date.now() - 400 * DAY_MS).toISOString();
  h.runtime.storage.upsertUsageRecord({
    id: 'usage-old-global',
    callId: 'call-old-global',
    sessionId: null,
    turnId: null,
    role: 'auxiliary',
    providerId: 'p-old',
    modelId: 'm-old',
    status: 'completed',
    inputTokens: 10,
    uncachedInputTokens: 10,
    outputTokens: 1,
    totalTokens: 11,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cacheInclusion: 'inclusive',
    outputDurationMs: 5,
    totalDurationMs: 8,
    contextInputTokens: null,
    contextWindowTokens: null,
    createdAt,
  });
  return createdAt;
}

async function invokeOk<T>(h: HarnessResult, channel: string, arg?: unknown): Promise<T> {
  const result = await h.invoke<T>(channel, arg);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

describe('模型用量四视图与 CSV 导出 IPC', () => {
  test('概览、请求、会话、上下文与导出均从真实存储返回', async () => {
    const h = createIpcTestHarness();
    try {
      const seeded = seedUsage(h);
      const overview = await invokeOk<UsageOverviewResult>(h, IPC_CHANNELS.USAGE_QUERY_OVERVIEW, {
        range: 'all',
      });
      expect(overview).toMatchObject({
        totalCalls: 1,
        completedCalls: 1,
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        isEstimated: true,
      });
      expect(overview.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(overview.modelLeaderboard).toContainEqual(
        expect.objectContaining({ providerId: 'p-test', modelId: 'm-test', calls: 1 }),
      );

      const requests = await invokeOk<UsageRequestsResult>(h, IPC_CHANNELS.USAGE_QUERY_REQUESTS, {
        range: 'all',
        limit: 10,
        offset: 0,
      });
      expect(requests.total).toBe(1);
      expect(requests.items[0]).toMatchObject({
        callId: seeded.callId,
        sessionId: seeded.sessionId,
        providerId: 'p-test',
        modelId: 'm-test',
        isEstimated: true,
      });

      const sessions = await invokeOk<UsageSessionsResult>(h, IPC_CHANNELS.USAGE_QUERY_SESSIONS, {
        range: 'all',
      });
      expect(sessions.items).toContainEqual(
        expect.objectContaining({
          sessionId: seeded.sessionId,
          calls: 1,
          totalTokens: 100,
          maxContextRatio: 0.4,
        }),
      );

      const context = await invokeOk<ContextHealthItem[]>(
        h,
        IPC_CHANNELS.USAGE_QUERY_CONTEXT_HEALTH,
        { projectId: seeded.projectId },
      );
      expect(context).toContainEqual(
        expect.objectContaining({
          sessionId: seeded.sessionId,
          totalTokens: 80,
          windowTokens: 200,
          highPressure: false,
        }),
      );

      const exported = await invokeOk<UsageCsvExportResult>(h, IPC_CHANNELS.USAGE_EXPORT_CSV, {
        range: 'all',
      });
      const lines = exported.csv.split('\r\n');
      expect(lines[0]).toContain('createdAt');
      expect(lines[0]).toContain('estimatedCostUsd');
      expect(lines).toHaveLength(2);
      expect(exported.csv).toContain(seeded.callId);
      expect(exported.suggestedFilename).toMatch(/^jiushililu-usage-all-\d{8}\.csv$/);
    } finally {
      await h.cleanupAsync();
    }
  });

  test('筛选与分页边界非法时在 IPC 层被拒绝', async () => {
    const h = createIpcTestHarness();
    try {
      await expect(
        h.invoke(IPC_CHANNELS.USAGE_QUERY_REQUESTS, { range: 'all', limit: 0 }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
      await expect(
        h.invoke(IPC_CHANNELS.USAGE_QUERY_OVERVIEW, { range: 'all', now: new Date().toISOString() }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    } finally {
      await h.cleanupAsync();
    }
  });
});

describe('用量保留周期与清理', () => {
  test('启动保留周期清理只删除窗口外的记录', async () => {
    const h = createIpcTestHarness();
    try {
      h.runtime.updateSettings({ usageRetentionDays: 90 });
      seedOldGlobalUsage(h);
      seedUsage(h);
      const pruned = runStartupUsageRetention(
        h.runtime.storage,
        () => h.runtime.getSettings(),
      );
      expect(pruned).toMatchObject({ deletedCount: 1 });
      const overview = await invokeOk<UsageOverviewResult>(h, IPC_CHANNELS.USAGE_QUERY_OVERVIEW, {
        range: 'all',
      });
      expect(overview.totalCalls).toBe(1);
    } finally {
      await h.cleanupAsync();
    }
  });

  test('显式保留周期清理与一键清空走真 IPC 并返回删除条数', async () => {
    const h = createIpcTestHarness();
    try {
      seedOldGlobalUsage(h);
      const { sessionId } = seedUsage(h);
      const diagnostic = `session.contextXray.v1:${sessionId}`;
      const blocks = `session.contextBlocks.v1:${sessionId}`;
      h.runtime.storage.setAppState(diagnostic, { totalTokens: 80 });
      h.runtime.storage.setAppState(blocks, ['memory.static']);
      h.runtime.updateSettings({ usageRetentionDays: 30 });
      expect(await invokeOk<UsageRetentionResult>(
        h, IPC_CHANNELS.USAGE_PRUNE_RETENTION, { retentionDays: null },
      )).toMatchObject({ deletedCount: 0 });
      expect((await invokeOk<UsageOverviewResult>(
        h, IPC_CHANNELS.USAGE_QUERY_OVERVIEW, { range: 'all' },
      )).totalCalls).toBe(2);
      const pruned = await invokeOk<UsageRetentionResult>(
        h,
        IPC_CHANNELS.USAGE_PRUNE_RETENTION,
        { retentionDays: 365 },
      );
      expect(pruned).toMatchObject({ deletedCount: 1 });
      expect(h.runtime.storage.getAppState(diagnostic)).toEqual({ totalTokens: 80 });
      const cleared = await invokeOk<UsageRetentionResult>(h, IPC_CHANNELS.USAGE_CLEAR_DATA);
      expect(cleared.deletedCount).toBe(1);
      expect(h.runtime.storage.getAppState(diagnostic)).toBeUndefined();
      expect(h.runtime.storage.getAppState(blocks)).toEqual(['memory.static']);
      const overview = await invokeOk<UsageOverviewResult>(h, IPC_CHANNELS.USAGE_QUERY_OVERVIEW, {
        range: 'all',
      });
      expect(overview.totalCalls).toBe(0);
    } finally {
      await h.cleanupAsync();
    }
  });

  test('迁移锁期间拒绝清空并保留现有用量', async () => {
    const h = createIpcTestHarness();
    try {
      seedUsage(h);
      const release = acquireMigrationLock(h.runtime.layout.baseDataDir);
      try {
        await expect(h.invoke(IPC_CHANNELS.USAGE_CLEAR_DATA)).resolves.toMatchObject({
          ok: false, error: { code: 'STORAGE_ISOLATION_VIOLATION' },
        });
      } finally {
        release();
      }
      expect((await invokeOk<UsageOverviewResult>(h, IPC_CHANNELS.USAGE_QUERY_OVERVIEW, { range: 'all' })).totalCalls)
        .toBe(1);
    } finally {
      await h.cleanupAsync();
    }
  });
});

describe('订阅余量与本地规则 IPC', () => {
  test('保存本地规则后快照与刷新返回同一窗口', async () => {
    const h = createIpcTestHarness();
    try {
      seedUsage(h);
      const rule = {
        id: 'daily-requests',
        providerId: 'p-test',
        modelId: 'm-test',
        label: 'Daily requests',
        windowType: 'daily' as const,
        limitType: 'requests' as const,
        limitValue: 10,
      };
      expect(
        await invokeOk<QuotaWindowsResult>(h, IPC_CHANNELS.QUOTA_GET_SNAPSHOT),
      ).toEqual({ windows: [] });
      const saved = await invokeOk<QuotaWindowsResult>(
        h,
        IPC_CHANNELS.QUOTA_SAVE_LOCAL_RULES,
        { rules: [rule] },
      );
      expect(h.runtime.getSettings().localQuotaRules).toEqual([rule]);
      expect(saved.windows).toContainEqual(
        expect.objectContaining({
          id: 'quota:p-test:m-test:local:daily-requests',
          providerId: 'p-test',
          used: 1,
          limit: 10,
          remaining: 9,
          source: 'local-estimate',
        }),
      );
      const snapshot = await invokeOk<QuotaWindowsResult>(
        h,
        IPC_CHANNELS.QUOTA_GET_SNAPSHOT,
        { providerId: 'p-test' },
      );
      expect(snapshot.windows).toHaveLength(1);
      const refreshed = await invokeOk<QuotaWindowsResult>(h, IPC_CHANNELS.QUOTA_REFRESH, {
        providerId: 'p-test',
        modelId: 'm-test',
      });
      expect(refreshed.windows).toHaveLength(1);
    } finally {
      await h.cleanupAsync();
    }
  });
});

describe('用量配置 schema 与导航更名', () => {
  test('appSettingsPatchSchema 接受隐私遮罩、保留周期、软预算与本地规则', () => {
    const rule = {
      id: 'weekly-tokens',
      providerId: 'p-test',
      modelId: 'm-test',
      label: 'Weekly tokens',
      windowType: 'weekly',
      limitType: 'tokens',
      limitValue: 100_000,
    };
    expect(LocalQuotaRuleSchema.parse(rule)).toEqual(rule);
    const parsed = appSettingsPatchSchema.parse({
      privacyMaskEnabled: true,
      usageRetentionDays: 90,
      usageMonthlyBudget: { amount: 25.5, currency: 'CNY' },
      localQuotaRules: [rule],
    });
    expect(parsed).toMatchObject({
      privacyMaskEnabled: true,
      usageRetentionDays: 90,
      usageMonthlyBudget: { amount: 25.5, currency: 'CNY' },
      localQuotaRules: [rule],
    });
    expect(() => appSettingsPatchSchema.parse({ usageRetentionDays: 45 })).toThrow();
    expect(() => appSettingsPatchSchema.parse({
      localQuotaRules: [{ ...rule, extra: true }],
    })).toThrow();
    expect(() => appSettingsPatchSchema.parse({
      usageMonthlyBudget: { amount: -1, currency: 'USD' },
    })).toThrow();
  });

  test('UsageQueryFilterSchema 严格拒绝未知字段并补默认时间范围', () => {
    expect(UsageQueryFilterSchema.parse({})).toEqual({ range: '30d' });
    expect(UsageQueryFilterSchema.parse({ range: '90d', projectId: null })).toEqual({
      range: '90d',
      projectId: null,
    });
    expect(() => UsageQueryFilterSchema.parse({ range: 'all', unknown: 1 })).toThrow();
    expect(() => UsageQueryFilterSchema.parse({ range: 'year' })).toThrow();
  });

  test('data-stats 分区 ID 稳定，中文/英文显示标签已更名', () => {
    expect(SETTINGS_SECTIONS.some(({ id }) => id === 'data-stats')).toBe(true);
    expect(translate('zh-CN', 'settings.a.nav.group.data')).toBe('数据与系统');
    expect(translate('en-US', 'settings.a.nav.group.data')).toBe('Data & system');
    expect(translate('zh-CN', 'settings.a.nav.data-stats')).toBe('模型用量');
    expect(translate('en-US', 'settings.a.nav.data-stats')).toBe('Usage statistics');
    expect(translate('zh-CN', 'settings.a.nav.keywords.data-stats')).toContain('模型用量');
    expect(translate('en-US', 'settings.a.nav.keywords.data-stats')).toContain('model usage');
  });
});
