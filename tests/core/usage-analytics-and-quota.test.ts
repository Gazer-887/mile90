import { afterEach, describe, expect, test } from 'vitest';
import {
  clearUsageData,
  exportUsageCsv,
  pruneUsageRetention,
  queryContextHealth,
  queryUsageOverview,
  queryUsageRequests,
  queryUsageSessions,
  type UsageAnalyticsStorage,
} from '../../src/core/analytics/usage-db.js';
import { CoreError } from '../../src/core/errors.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { sanitizeProviderError } from '../../src/core/provider/config.js';
import {
  evaluateLocalQuotaRules,
  parseQuotaHeaders,
  type ProviderQuotaAdapter,
} from '../../src/core/provider/quota-tracker.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { QuotaService } from '../../src/host/runtime/quota-service.js';
import { serializeSafeError } from '../../src/host/ipc-schemas.js';
import type { ModelRouteGroup, Session, UsageRecord } from '../../src/shared/contracts.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { createChunkedSseResponse, InMemoryCredentialPort } from '../provider/sse-fixtures.js';
import { createIsolatedTestContext, MutableClock, type IsolatedTestContext } from './test-helpers.js';

const FIXED_NOW = new Date('2026-12-05T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const openAiFrames = (...data: unknown[]): Response =>
  createChunkedSseResponse(data.map((item) => ({ data: item })));

function finishOpenAi(text: string, promptTokens = 100, completionTokens = 20): Response {
  return openAiFrames(
    { choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } },
    '[DONE]',
  );
}

function usageRecord(overrides: Partial<UsageRecord> & { createdAt: string }): UsageRecord {
  const callId = overrides.callId ?? `call_${Math.random().toString(36).slice(2, 10)}`;
  return {
    id: overrides.id ?? `usage_${callId}`,
    callId,
    sessionId: null,
    turnId: null,
    role: 'auxiliary',
    providerId: 'p',
    modelId: 'm',
    status: 'completed',
    inputTokens: null,
    uncachedInputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    totalTokens: null,
    cacheInclusion: null,
    outputDurationMs: null,
    totalDurationMs: null,
    contextInputTokens: null,
    contextWindowTokens: null,
    ...overrides,
  };
}

function sessionFixture(overrides: Partial<Session> & { id: string; title: string }): Session {
  return {
    projectId: null,
    workspaceRoot: 'C:/workspace',
    status: 'idle',
    permissionMode: 'ask',
    activeTurnId: null,
    draftText: '',
    draftUpdatedAt: null,
    kind: 'main',
    parentSessionId: null,
    providerId: null,
    modelId: null,
    routeGroupId: null,
    workMode: 'chat',
    archivedAt: null,
    pinnedAt: null,
    starredAt: null,
    sectionId: null,
    deletedAt: null,
    createdAt: FIXED_NOW.toISOString(),
    updatedAt: FIXED_NOW.toISOString(),
    ...overrides,
  };
}

const contexts: IsolatedTestContext[] = [];
const storages: SqliteStorage[] = [];

function createStorage(prefix: string): { ctx: IsolatedTestContext; storage: SqliteStorage; clock: MutableClock } {
  const ctx = createIsolatedTestContext(prefix);
  const clock = new MutableClock(FIXED_NOW.getTime());
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  contexts.push(ctx);
  storages.push(storage);
  return { ctx, storage, clock };
}

afterEach(() => {
  while (storages.length > 0) {
    try {
      storages.pop()!.close();
    } catch {
      // A failed close must not mask the real assertion result.
    }
  }
  while (contexts.length > 0) contexts.pop()!.cleanup();
});

describe('single-model minimum accounting unit', () => {
  test('route fallback records the failed and successful concrete models once each', async () => {
    const { ctx, storage, clock } = createStorage('jsll-usage-iron-');
    const group: ModelRouteGroup = {
      id: 'route-group-alpha',
      name: 'Route Group Alpha',
      strategy: 'priority-fallback',
      cooldownSec: 180,
      members: [
        { providerId: 'p0', modelId: 'm0' },
        { providerId: 'p1', modelId: 'm1' },
      ],
    };
    for (const [index, providerId] of ['p0', 'p1'].entries()) {
      storage.saveProviderConfig({
        id: providerId,
        name: providerId,
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${10031 + index}/v1`,
        defaultModelId: `m${index}`,
      });
    }
    const service = new SessionService({
      storage,
      clock,
      readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, modelRouteGroups: [group] }),
      providerPort: createGenericMultiProtocolProvider({
        storage,
        credentials: new InMemoryCredentialPort(),
        clock,
        authorizeNetwork: async () => undefined,
        fetch: async (url) => {
          const port = Number(new URL(String(url)).port);
          if (port === 10031) {
            return Response.json({ error: { message: 'rate limit' } }, { status: 429, headers: { 'Retry-After': '60' } });
          }
          return finishOpenAi('concrete answer');
        },
        tools: {
          getSchemas: () => [],
          async executeTool() {
            return { ok: true };
          },
        },
        onToolEvent: async () => undefined,
      }),
    });
    const session = service.createSession({ workspaceRoot: ctx.workspaceDir, routeGroupId: group.id });
    const result = await service.send({ sessionId: session.id, text: '跑一次' });
    expect(result.assistantMessage?.content).toBe('concrete answer');

    const now = new Date(clock.nowMs());
    const overview = queryUsageOverview(storage, { range: 'all', now });
    expect(overview.totalCalls).toBe(2);
    expect(overview.modelLeaderboard).toHaveLength(2);
    expect(overview.modelLeaderboard).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'p0', modelId: 'm0', calls: 1, failedCalls: 1 }),
      expect.objectContaining({ providerId: 'p1', modelId: 'm1', calls: 1, completedCalls: 1 }),
    ]));
    // Zero double counting: leaderboard calls sum back to the overview total.
    expect(overview.modelLeaderboard.reduce((sum, row) => sum + row.calls, 0)).toBe(overview.totalCalls);

    const requests = queryUsageRequests(storage, { range: 'all', now });
    expect(requests.items).toHaveLength(2);
    expect(requests.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'p0', modelId: 'm0', status: 'failed' }),
      expect.objectContaining({ providerId: 'p1', modelId: 'm1', status: 'completed' }),
    ]));
    const forbidden = new Set(['route-group-alpha', 'orchestrator', 'default', 'group']);
    for (const item of requests.items) {
      expect(forbidden.has(item.providerId)).toBe(false);
      expect(forbidden.has(item.modelId)).toBe(false);
    }
  });

  test('two providers exposing the same model id stay separate accounting units', () => {
    const { storage } = createStorage('jsll-usage-split-');
    storage.upsertUsageRecord(usageRecord({
      providerId: 'provider-a', modelId: 'shared-model', outputTokens: 10, createdAt: FIXED_NOW.toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      providerId: 'provider-b', modelId: 'shared-model', outputTokens: 20, createdAt: FIXED_NOW.toISOString(),
    }));
    const overview = queryUsageOverview(storage, { range: 'all', now: FIXED_NOW });
    expect(overview.modelLeaderboard.map((row) => `${row.providerId}::${row.modelId}`).sort())
      .toEqual(['provider-a::shared-model', 'provider-b::shared-model']);
    expect(overview.modelLeaderboard.reduce((sum, row) => sum + row.calls, 0)).toBe(2);
  });

  test('orchestrator executor turn records the concrete member, not the route group', async () => {
    const ctx = createIsolatedTestContext('jsll-usage-orchestrator-');
    contexts.push(ctx);
    const clock = new MutableClock(FIXED_NOW.getTime());
    const runtime = HostAppRuntime.create({
      kind: 'cli',
      explicitDataDir: ctx.dataDir,
      testMode: true,
      workspaceRoots: [ctx.workspaceDir],
      clock,
      credentialPort: new InMemoryCredentialPort(),
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { stream?: boolean };
        if (!request.stream) {
          return Response.json({ choices: [{ message: { content: '[]' }, finish_reason: 'stop' }] });
        }
        return finishOpenAi('该成员已执行', 500, 50);
      },
    });
    try {
      runtime.storage.saveProviderConfig({
        id: 'local',
        name: 'Local provider',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:19998/v1',
        defaultModelId: 'normal',
        models: ['normal', 'planner', 'executor'],
      });
      runtime.updateSettings({
        orchestrator: {
          enabled: true,
          planner: { providerId: 'local', modelId: 'planner' },
          executor: { routeGroupId: 'exec' },
          maxConsecutiveExecutorFailures: 2,
        },
        modelRouteGroups: [{
          id: 'exec',
          name: 'Executor route',
          strategy: 'priority-fallback',
          cooldownSec: 180,
          members: [{ providerId: 'local', modelId: 'executor' }],
        }],
      });
      const session = runtime.service.createSession({
        workspaceRoot: ctx.workspaceDir,
        workMode: 'chat',
        orchestratorEnabled: true,
        orchestratorPhase: 'execute',
      });
      const result = await runtime.service.send({
        sessionId: session.id,
        text: '执行这一步',
        providerId: 'local',
        modelId: 'normal',
      });
      expect(result.assistantMessage?.content).toBe('该成员已执行');

      const now = new Date(clock.nowMs());
      const requests = queryUsageRequests(runtime.storage, { range: 'all', now }).items;
      expect(requests.length).toBeGreaterThanOrEqual(1);
      for (const item of requests) {
        expect(item.providerId).toBe('local');
        expect(item.modelId).toBe('executor');
      }
      expect(requests.some((item) => item.providerId === 'exec' || item.modelId === 'exec')).toBe(false);
    } finally {
      runtime.dispose();
    }
  });
});

describe('usage overview math and filters', () => {
  test('weighted tok/s, approximate TTFT, reasoning tax, cache rate and estimated cost', () => {
    const { storage } = createStorage('jsll-usage-math-');
    storage.upsertUsageRecord(usageRecord({
      callId: 'fast', providerId: 'openai', modelId: 'gpt-4.1-mini', status: 'completed',
      inputTokens: 1_000_000, uncachedInputTokens: 100_000, cacheReadTokens: 900_000,
      outputTokens: 100_000, reasoningTokens: 20_000, totalTokens: 1_100_000,
      outputDurationMs: 2_000, totalDurationMs: 3_000, createdAt: new Date(FIXED_NOW.getTime() - 3_600_000).toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'slow', providerId: 'openai', modelId: 'gpt-4.1-mini', status: 'failed',
      inputTokens: 500_000, uncachedInputTokens: 500_000, cacheReadTokens: 0,
      outputTokens: 300_000, reasoningTokens: 30_000, totalTokens: 800_000,
      outputDurationMs: 1_000, totalDurationMs: 5_000, createdAt: new Date(FIXED_NOW.getTime() - 7_200_000).toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'unpriced', providerId: 'local', modelId: 'unknown-model-x', status: 'completed',
      outputTokens: 50_000, outputDurationMs: 500, totalDurationMs: 800,
      createdAt: new Date(FIXED_NOW.getTime() - 10_800_000).toISOString(),
    }));

    const overview = queryUsageOverview(storage, { range: 'today', now: FIXED_NOW });
    expect(overview.totalCalls).toBe(3);
    expect(overview.completedCalls).toBe(2);
    expect(overview.failedCalls).toBe(1);
    expect(overview.failureRate).toBeCloseTo(1 / 3, 10);
    expect(overview.outputTokens).toBe(450_000);
    expect(overview.reasoningTaxRatio).toBeCloseTo(50_000 / 450_000, 10);
    expect(overview.reasoningIncludedNote).toBe(true);
    expect(overview.weightedTokensPerSecond).toBeCloseTo(450_000 / 3.5, 6);
    expect(overview.approxTtftMs).toBeCloseTo((1_000 + 4_000 + 300) / 3, 6);
    expect(overview.cacheHitRate).toBeCloseTo(900_000 / 1_500_000, 10);
    // gpt-4.1-mini: input 0.4 / cache-hit 0.1 / output 1.6 USD per million tokens.
    expect(overview.estimatedTotalCostUsd).toBeCloseTo(0.29 + 0.68, 6);
    expect(overview.estimatedCacheSavingsUsd).toBeCloseTo(0.27, 6);
    expect(overview.isEstimated).toBe(true);
    expect(overview.dailySeries.reduce((sum, point) => sum + point.calls, 0)).toBe(3);
    expect(overview.modelLeaderboard[0]).toMatchObject({ providerId: 'openai', modelId: 'gpt-4.1-mini', calls: 2 });
  });

  test('project filter joins sessions accurately and excludes unattached auxiliary calls', () => {
    const { ctx, storage } = createStorage('jsll-usage-project-');
    const projectA = storage.createProject({ name: 'Project A', rootPath: ctx.workspaceDir });
    const projectB = storage.createProject({ name: 'Project B', rootPath: ctx.workspaceDir });
    const sessionA = storage.createSession({ projectId: projectA.id, title: 'Session A', workspaceRoot: ctx.workspaceDir });
    const sessionB = storage.createSession({ projectId: projectB.id, title: 'Session B', workspaceRoot: ctx.workspaceDir });
    storage.createTurn({ id: 'turn_a', sessionId: sessionA.id, providerId: 'pa', modelId: 'ma' });
    storage.createTurn({ id: 'turn_b', sessionId: sessionB.id, providerId: 'pb', modelId: 'mb' });
    storage.upsertUsageRecord(usageRecord({
      callId: 'a1', sessionId: sessionA.id, turnId: 'turn_a', role: 'main',
      providerId: 'pa', modelId: 'ma', outputTokens: 100, totalTokens: 100,
      createdAt: FIXED_NOW.toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'b1', sessionId: sessionB.id, turnId: 'turn_b', role: 'main',
      providerId: 'pb', modelId: 'mb', outputTokens: 200, totalTokens: 200,
      createdAt: FIXED_NOW.toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'aux', providerId: 'p-aux', modelId: 'm-aux', outputTokens: 50,
      createdAt: FIXED_NOW.toISOString(),
    }));

    const overview = queryUsageOverview(storage, { range: 'all', projectId: projectA.id, now: FIXED_NOW });
    expect(overview.totalCalls).toBe(1);
    expect(overview.outputTokens).toBe(100);
    expect(overview.modelLeaderboard).toEqual([
      expect.objectContaining({ providerId: 'pa', modelId: 'ma', calls: 1 }),
    ]);

    const sessions = queryUsageSessions(storage, { range: 'all', projectId: projectA.id, now: FIXED_NOW });
    expect(sessions.items).toHaveLength(1);
    expect(sessions.items[0]).toMatchObject({ sessionId: sessionA.id, title: 'Session A', calls: 1, totalTokens: 100 });

    // Without a project filter the unattached auxiliary call is included.
    expect(queryUsageOverview(storage, { range: 'all', now: FIXED_NOW }).totalCalls).toBe(3);

    const page = queryUsageRequests(storage, { range: 'all', now: FIXED_NOW }, { limit: 1, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.items).toHaveLength(1);
  });

  test('F7: scoped queryUsageOverview builds dailyModelSeries exclusively for filtered project models', () => {
    const { ctx, storage } = createStorage('jsll-usage-f7-scoped-');
    const projectA = storage.createProject({ name: 'Project A', rootPath: ctx.workspaceDir });
    const projectB = storage.createProject({ name: 'Project B', rootPath: ctx.workspaceDir });
    const sessionA = storage.createSession({ projectId: projectA.id, title: 'Session A', workspaceRoot: ctx.workspaceDir });
    const sessionB = storage.createSession({ projectId: projectB.id, title: 'Session B', workspaceRoot: ctx.workspaceDir });
    storage.createTurn({ id: 'turn_a1', sessionId: sessionA.id, providerId: 'deepseek', modelId: 'deepseek-chat' });
    storage.createTurn({ id: 'turn_b1', sessionId: sessionB.id, providerId: 'anthropic', modelId: 'claude-other' });

    storage.upsertUsageRecord(usageRecord({
      callId: 'fa1', sessionId: sessionA.id, turnId: 'turn_a1', role: 'main',
      providerId: 'deepseek', modelId: 'deepseek-chat', inputTokens: 300, outputTokens: 100, totalTokens: 400,
      createdAt: FIXED_NOW.toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'fa2', sessionId: sessionA.id, turnId: 'turn_a1', role: 'main',
      providerId: 'deepseek', modelId: 'deepseek-reasoner', inputTokens: 200, outputTokens: 50, totalTokens: 250,
      createdAt: FIXED_NOW.toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'fb1', sessionId: sessionB.id, turnId: 'turn_b1', role: 'main',
      providerId: 'anthropic', modelId: 'claude-other', inputTokens: 900, outputTokens: 100, totalTokens: 1000,
      createdAt: FIXED_NOW.toISOString(),
    }));

    const scopedA = queryUsageOverview(storage, { range: '7d', projectId: projectA.id, now: FIXED_NOW });
    expect(scopedA.dailyModelSeries?.map((s) => s.key)).toEqual([
      'deepseek/deepseek-chat',
      'deepseek/deepseek-reasoner',
    ]);
    expect(scopedA.dailyModelSeries?.find((s) => s.key === 'deepseek/deepseek-chat')?.totalTokens).toBe(400);
    expect(scopedA.dailyModelSeries?.some((s) => s.key.includes('claude-other'))).toBe(false);
  });

  test('request metadata exposes only a sanitized turn error summary', () => {
    const { ctx, storage } = createStorage('jsll-usage-error-summary-');
    const project = storage.createProject({ name: 'Errors', rootPath: ctx.workspaceDir });
    const session = storage.createSession({ projectId: project.id, title: 'Error session', workspaceRoot: ctx.workspaceDir });
    storage.createTurn({ id: 'turn_err', sessionId: session.id, providerId: 'pe', modelId: 'me' });
    storage.upsertUsageRecord(usageRecord({
      callId: 'err-call', sessionId: session.id, turnId: 'turn_err', role: 'main',
      providerId: 'pe', modelId: 'me', status: 'failed', outputTokens: 1, createdAt: FIXED_NOW.toISOString(),
    }));
    storage.updateTurn('turn_err', {
      status: 'failed',
      endedAt: FIXED_NOW.toISOString(),
      error: {
        code: 'PROVIDER_ERROR',
        message: 'upstream echoed SECRET_PROMPT_TEXT SECRET_RESPONSE_TEXT x-internal-header: SECRET_HEADER_TEXT',
        recoverable: true,
        detail: 'http_429',
        retryAfterMs: 9_000,
        providerId: 'pe',
        modelId: 'me',
      },
    });

    const requests = queryUsageRequests(storage, { range: 'all', now: FIXED_NOW });
    const item = requests.items[0]!;
    expect(item.errorSummary).toBe('HTTP 429');
    expect(item.redactedCount).toBe(1);
    expect(JSON.stringify(requests)).not.toMatch(/SECRET_(PROMPT|RESPONSE|HEADER)_TEXT/);
  });

  test('cache-hit drop alert requires five calls per window and a 25-point drop', () => {
    const { storage } = createStorage('jsll-usage-drop-');
    const previous = new Date(FIXED_NOW.getTime() - 5 * DAY_MS).toISOString();
    const recent = new Date(FIXED_NOW.getTime() - 1 * DAY_MS).toISOString();
    for (let index = 0; index < 5; index += 1) {
      storage.upsertUsageRecord(usageRecord({
        callId: `old-${index}`, providerId: 'pdrop', modelId: 'm-drop',
        inputTokens: 1_000, uncachedInputTokens: 100, cacheReadTokens: 900, outputTokens: 10, createdAt: previous,
      }));
      storage.upsertUsageRecord(usageRecord({
        callId: `new-${index}`, providerId: 'pdrop', modelId: 'm-drop',
        inputTokens: 1_000, uncachedInputTokens: 1_000, cacheReadTokens: 0, outputTokens: 10, createdAt: recent,
      }));
    }
    const overview = queryUsageOverview(storage, { range: '7d', now: FIXED_NOW });
    expect(overview.cacheHitDropAlerts).toHaveLength(1);
    expect(overview.cacheHitDropAlerts[0]).toMatchObject({ providerId: 'pdrop', modelId: 'm-drop' });
    expect(overview.cacheHitDropAlerts[0]!.previousRate).toBeCloseTo(0.9, 10);
    expect(overview.cacheHitDropAlerts[0]!.recentRate).toBeCloseTo(0, 10);
    expect(overview.cacheHitDropAlerts[0]!.dropPoints).toBeCloseTo(90, 6);
  });

  test('provider/model tuples remain separate even when their identifiers contain separators', () => {
    const { storage } = createStorage('jsll-usage-tuple-');
    for (const [providerId, modelId] of [['a::b', 'c'], ['a', 'b::c']] as const) {
      storage.upsertUsageRecord(usageRecord({ providerId, modelId, createdAt: FIXED_NOW.toISOString() }));
    }
    const overview = queryUsageOverview(storage, { range: 'all', now: FIXED_NOW });
    expect(overview.totalCalls).toBe(2);
    expect(overview.modelLeaderboard).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'a::b', modelId: 'c', calls: 1 }),
      expect.objectContaining({ providerId: 'a', modelId: 'b::c', calls: 1 }),
    ]));
  });

  test('monthly budget totals its own currency independently of the overview filter', () => {
    const { storage } = createStorage('jsll-usage-budget-');
    for (const offset of [1, 4, 35]) {
      storage.upsertUsageRecord(usageRecord({
        providerId: 'p', modelId: 'm', inputTokens: 1_000_000, outputTokens: 0,
        createdAt: new Date(FIXED_NOW.getTime() - offset * DAY_MS).toISOString(),
      }));
    }
    const options = {
      budgetCurrency: 'CNY' as const,
      pricingOverrides: { 'p::m': {
        currency: 'CNY' as const, inputPerMillion: 10, cacheHitInputPerMillion: null, outputPerMillion: 0, updatedAt: FIXED_NOW.toISOString(),
      } },
    };
    const overview = queryUsageOverview(storage, { range: 'today', providerId: 'other', now: FIXED_NOW }, options);
    expect(overview.totalCalls).toBe(0);
    expect(overview.monthlySpend).toEqual({ currency: 'CNY', amount: 20 });
    const all = { range: 'all' as const, now: FIXED_NOW };
    expect(queryUsageOverview(storage, all, options).estimatedTotalCostCny).toBe(30);
    expect(queryUsageRequests(storage, all, options).items[0]).toMatchObject({
      estimatedCostUsd: null, estimatedCostCny: 10,
    });
    expect(exportUsageCsv(storage, all, options).split('\r\n')[0]).toMatch(/estimatedCostUsd,estimatedCostCny$/);
  });

  test('人民币预算按配置折算美元，用量聚合保留未知价格', () => {
    const { storage } = createStorage('m90-usage-priced-');
    for (const modelId of ['priced', 'unpriced']) {
      storage.upsertUsageRecord(usageRecord({
        providerId: 'gateway', modelId, inputTokens: 1_000_000, outputTokens: 0,
        createdAt: FIXED_NOW.toISOString(),
      }));
    }
    const overview = queryUsageOverview(storage, { range: 'all', now: FIXED_NOW }, {
      apiPricing: (_, modelId) => modelId === 'priced'
        ? { currency: 'USD', inputPerMillion: 2, cacheHitInputPerMillion: null, outputPerMillion: null } : null,
      budgetCurrency: 'CNY', usdToCnyRate: 7,
    });
    expect(overview.monthlySpend).toEqual({ currency: 'CNY', amount: 14 });
    expect(overview.modelLeaderboard).toEqual([
      expect.objectContaining({ modelId: 'priced', estimatedCostUsd: 2 }),
      expect.objectContaining({ modelId: 'unpriced', estimatedCostUsd: null }),
    ]);
    const unpriced = queryUsageOverview(storage, { range: 'all', modelId: 'unpriced', now: FIXED_NOW });
    expect(unpriced.estimatedTotalCostUsd).toBeNull();
    expect(unpriced.dailySeries[0]?.estimatedCostUsd).toBeNull();
  });

  test('CSV neutralizes spreadsheet formulas and escapes RFC 4180 fields', () => {
    const { ctx, storage } = createStorage('jsll-usage-csv-');
    const project = storage.createProject({ name: 'CSV', rootPath: ctx.workspaceDir });
    const session = storage.createSession({
      projectId: project.id,
      title: '=SUM(A1:A2)',
      workspaceRoot: ctx.workspaceDir,
    });
    storage.createTurn({ id: 'turn_csv', sessionId: session.id, providerId: 'p', modelId: '-evil' });
    storage.upsertUsageRecord(usageRecord({
      callId: 'csv,1', sessionId: session.id, turnId: 'turn_csv', role: 'main',
      providerId: 'p', modelId: '-evil', outputTokens: 5, createdAt: FIXED_NOW.toISOString(),
    }));
    const csv = exportUsageCsv(storage, { range: 'all', now: FIXED_NOW });
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("'-evil");
    expect(csv).toContain('"csv,1"');
    expect(csv.split('\r\n')[0]).toContain('createdAt,sessionId');
  });

  test('physical retention delete and clear remove rows', () => {
    const { storage } = createStorage('jsll-usage-retention-');
    const dbPath = storage.getStorageMeta().dbPath;
    storage.upsertUsageRecord(usageRecord({
      callId: 'old', outputTokens: 1, createdAt: new Date(FIXED_NOW.getTime() - 100 * DAY_MS).toISOString(),
    }));
    storage.upsertUsageRecord(usageRecord({
      callId: 'new', outputTokens: 2, createdAt: FIXED_NOW.toISOString(),
    }));
    expect(queryUsageOverview(storage, { range: 'all', now: FIXED_NOW }).totalCalls).toBe(2);

    const pruned = pruneUsageRetention(dbPath, 30, FIXED_NOW);
    expect(pruned).toEqual({ deletedCount: 1 });
    expect(queryUsageOverview(storage, { range: 'all', now: FIXED_NOW }).totalCalls).toBe(1);

    const cleared = clearUsageData(dbPath);
    expect(cleared).toEqual({ deletedCount: 1 });
    expect(queryUsageOverview(storage, { range: 'all', now: FIXED_NOW }).totalCalls).toBe(0);
  });
});

describe('in-memory storage fallback', () => {
  function memoryStorage(): UsageAnalyticsStorage & { setState(key: string, value: unknown): void } {
    const session = sessionFixture({ id: 'session-mem', title: 'Memory session' });
    const records: UsageRecord[] = [
      usageRecord({
        callId: 'mem-1', sessionId: session.id, role: 'main', providerId: 'pm', modelId: 'mm',
        inputTokens: 800, uncachedInputTokens: 800, cacheReadTokens: 0, outputTokens: 200,
        contextInputTokens: 8_000, contextWindowTokens: 10_000,
        outputDurationMs: 1_000, totalDurationMs: 1_500, createdAt: FIXED_NOW.toISOString(),
      }),
      usageRecord({
        callId: 'mem-global', providerId: 'pg', modelId: 'mg', outputTokens: 10,
        createdAt: FIXED_NOW.toISOString(),
      }),
    ];
    const state = new Map<string, unknown>();
    state.set('session.contextXray.v1:session-mem', {
      sessionId: 'session-mem',
      totalTokens: 8_000,
      prunedToolCount: 2,
      blockedKeys: ['memory.static'],
      items: [
        { key: 'memory.static', layer: 'memory', label: 'Memory', tokens: 4_000, duplicateOf: null, affectsPrefixCache: true, injected: true, blocked: true },
        { key: 'history.tail', layer: 'history', label: 'History', tokens: 4_000, duplicateOf: 'memory.static', affectsPrefixCache: false, injected: true, blocked: false },
      ],
    });
    return {
      getStorageMeta: () => ({
        dataDir: '',
        dbPath: ':memory:',
        schemaVersion: 22,
        journalMode: 'memory',
        busyTimeoutMs: 0,
      }),
      listAllSessions: () => [session],
      listUsageRecords: (sessionId) => records.filter((record) => record.sessionId === sessionId),
      listGlobalUsageRecords: () => records.filter((record) => record.sessionId === null),
      getAppState: (key) => state.get(key),
      setState: (key, value) => state.set(key, value),
    };
  }

  test('overview and context health read through storage APIs without a database file', () => {
    const storage = memoryStorage();
    const overview = queryUsageOverview(storage, { range: 'all', now: FIXED_NOW });
    expect(overview.totalCalls).toBe(2);
    expect(overview.modelLeaderboard.map((row) => `${row.providerId}/${row.modelId}`).sort())
      .toEqual(['pg/mg', 'pm/mm']);
    expect(overview.approxTtftMs).toBe(500);

    const health = queryContextHealth(storage);
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({
      sessionId: 'session-mem',
      ratio: 0.8,
      windowTokens: 10_000,
      prunedToolCount: 2,
      duplicateCount: 1,
      cacheBreak: true,
      highPressure: true,
    });
  });

  test('physical retention and clear report unsupported for :memory:', () => {
    expect(pruneUsageRetention(':memory:', 30, FIXED_NOW)).toEqual({ deletedCount: 0, unsupportedInMemory: true });
    expect(clearUsageData(':memory:')).toEqual({ deletedCount: 0, unsupportedInMemory: true });
  });
});

describe('provider quota tracking', () => {
  test('passive header sniffing covers OpenAI, Anthropic and retry-after', () => {
    const now = FIXED_NOW.getTime();
    const openai = parseQuotaHeaders('openai-provider', 'gpt-x', {
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '40',
      'x-ratelimit-reset-requests': '30s',
      'x-ratelimit-limit-tokens': '200000',
      'x-ratelimit-remaining-tokens': '150000',
      'x-ratelimit-reset-tokens': '6m0s',
    }, now);
    const requestWindow = openai.find((window) => window.unit === 'requests')!;
    expect(requestWindow).toMatchObject({
      providerId: 'openai-provider', modelId: 'gpt-x', used: 60, limit: 100, remaining: 40,
      source: 'response-header', kind: 'subscription',
    });
    expect(Date.parse(requestWindow.resetsAt!)).toBe(now + 30_000);
    const tokenWindow = openai.find((window) => window.unit === 'tokens')!;
    expect(Date.parse(tokenWindow.resetsAt!)).toBe(now + 6 * 60_000);

    const anthropic = parseQuotaHeaders('anthropic-provider', 'claude-x', {
      'anthropic-ratelimit-tokens-limit': '200000',
      'anthropic-ratelimit-tokens-remaining': '120000',
      'anthropic-ratelimit-tokens-reset': new Date(now + 90_000).toISOString(),
    }, now);
    expect(anthropic).toHaveLength(1);
    expect(anthropic[0]).toMatchObject({ unit: 'tokens', used: 80_000, remaining: 120_000 });
    expect(anthropic[0]!.resetsAt).toBe(new Date(now + 90_000).toISOString());

    const limited = parseQuotaHeaders('gemini-provider', 'gemini-x', {
      'retry-after': '90',
      'x-goog-quota-limit': '500',
      'x-goog-quota-remaining': '0',
    }, now, 429);
    expect(limited.find((window) => window.id.endsWith(':retry-after'))?.resetsAt)
      .toBe(new Date(now + 90_000).toISOString());
    expect(limited.find((window) => window.id.endsWith(':requests'))).toMatchObject({ limit: 500, remaining: 0, used: 500 });
  });

  test('adapter registration fetches live windows and persists them', async () => {
    const state = new Map<string, unknown>();
    let observedNow = 0;
    const adapter: ProviderQuotaAdapter = {
      id: 'magpie-bridge',
      supports: (provider) => provider.providerId === 'magpie',
      async fetchQuota(provider, context) {
        observedNow = context.nowMs;
        return [{
          id: 'quota:magpie:route-group:live', providerId: provider.providerId, modelId: null,
          label: 'Magpie route group', kind: 'subscription', used: 10, limit: 100, remaining: 90,
          unit: 'requests', resetsAt: null, source: 'live-api', updatedAt: new Date(context.nowMs).toISOString(),
          burnRatePerHour: 2,
        }];
      },
    };
    const service = new QuotaService({
      storage: {
        getAppState: (key) => state.get(key),
        setAppState: (key, value) => state.set(key, value),
      },
      now: () => FIXED_NOW.getTime(),
    });
    service.registerAdapter({
      id: 'broken-match',
      supports: () => { throw new Error('adapter match failed'); },
      fetchQuota: async () => [],
    });
    service.registerAdapter(adapter);
    service.registerAdapter(adapter);
    expect(service.listAdapters()).toHaveLength(2);
    const windows = await service.fetchQuota({ providerId: 'magpie' });
    expect(windows).toHaveLength(1);
    expect(observedNow).toBe(FIXED_NOW.getTime());
    expect(service.listWindows({ providerId: 'magpie' })).toHaveLength(1);
    expect(service.listWindows({ providerId: 'magpie', modelId: 'gateway-model' })).toHaveLength(1);
    const cached = state.get('provider_quota_cache_v1') as { windows: unknown[] };
    expect(cached.windows).toHaveLength(1);
  });

  test('quota telemetry isolates invalid resets and limits cooldown to live 429s', () => {
    const now = FIXED_NOW.getTime();
    let time = now;
    const service = new QuotaService({ storage: {}, now: () => time });
    const headers = {
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '10',
      'x-ratelimit-reset-requests': '90000000000000',
      'retry-after': '3',
    };
    const observe = (status: number, values = headers) =>
      service.observeHttpResponse({ providerId: 'p', modelId: 'm', status, headers: values, nowMs: time });
    observe(503);
    expect(service.listWindows()).toMatchObject([{ remaining: 10, resetsAt: null }]);
    observe(429);
    expect(service.listWindows().find((window) => window.id.endsWith(':retry-after'))?.resetsAt)
      .toBe(new Date(now + 3_000).toISOString());
    time += 1_000;
    observe(200);
    expect(service.listWindows().some((window) => window.id.endsWith(':retry-after'))).toBe(false);
    observe(429);
    time += 3_000;
    expect(service.listWindows().some((window) => window.id.endsWith(':retry-after'))).toBe(false);
  });

  test('local rules fall back to recorded usage when no live adapter applies', () => {
    const state = new Map<string, unknown>();
    const service = new QuotaService({
      storage: {
        getAppState: (key) => state.get(key),
        setAppState: (key, value) => state.set(key, value),
      },
      getSettings: () => ({
        localQuotaRules: [{
          id: 'daily-requests', providerId: 'p-local', modelId: 'm-local', label: 'Daily requests',
          windowType: 'daily', limitType: 'requests', limitValue: 10,
        }],
      }),
      now: () => FIXED_NOW.getTime(),
    });
    const windows = service.refreshLocalEstimates([
      { providerId: 'p-local', modelId: 'm-local', createdAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString() },
      { providerId: 'p-local', modelId: 'm-local', createdAt: new Date(FIXED_NOW.getTime() - 2_000).toISOString() },
      { providerId: 'p-local', modelId: 'm-local', createdAt: new Date(FIXED_NOW.getTime() - 3_000).toISOString() },
      { providerId: 'p-other', modelId: 'm-local', createdAt: FIXED_NOW.toISOString() },
    ]);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      providerId: 'p-local', used: 3, limit: 10, remaining: 7, unit: 'requests', source: 'local-estimate',
    });
    expect(evaluateLocalQuotaRules([], [], FIXED_NOW.getTime())).toEqual([]);
  });

  test('sanitized provider errors preserve retryAfterMs and concrete identity', () => {
    const core = new CoreError('PROVIDER_ERROR', 'rate limited', {
      recoverable: true,
      retryAfterMs: 9_000,
      providerId: 'p429',
      modelId: 'm429',
    });
    expect(core.toErrorInfo()).toMatchObject({
      code: 'PROVIDER_ERROR', retryAfterMs: 9_000, providerId: 'p429', modelId: 'm429',
    });

    const sanitized = sanitizeProviderError(
      { statusCode: 429, message: 'rate limit', retryAfterMs: 9_000 },
      [],
      '模型请求失败',
      'p429',
      undefined,
      { providerId: 'p429', modelId: 'm429' },
    );
    expect(sanitized.retryAfterMs).toBe(9_000);
    expect(sanitized.toErrorInfo()).toMatchObject({
      retryAfterMs: 9_000, providerId: 'p429', modelId: 'm429',
    });
    // The IPC boundary must not drop the identity/countdown fields.
    expect(serializeSafeError(sanitized)).toMatchObject({
      retryAfterMs: 9_000, providerId: 'p429', modelId: 'm429',
    });
  });
});
