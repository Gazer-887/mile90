import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { buildUsageStatsOverview } from '../../src/core/analytics/usage-stats.js';
import type { ClockPort } from '../../src/core/clock.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';

class MutableClock implements ClockPort {
  private currentMs: number;

  constructor(initialIso: string) {
    this.currentMs = Date.parse(initialIso);
  }

  setIso(iso: string): void {
    this.currentMs = Date.parse(iso);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }
}

const tempRoots: string[] = [];

function createTempStorageEnv(initialIso = '2026-11-20T10:00:00.000Z') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-usage-stats-'));
  tempRoots.push(root);
  const dataDir = path.join(root, 'storage');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'test\n', 'utf8');
  const clock = new MutableClock(initialIso);
  const storage = new SqliteStorage({
    dataDir,
    workspaceRoots: [workspaceDir],
    requireTestMarker: true,
    clock,
  });
  return { root, dataDir, workspaceDir, clock, storage };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('usage-stats analytics & SqliteStorage stats queries', () => {
  test('counts attached session usage and unattached (session_id IS NULL) auxiliary calls, streaks, durations, 7d/30d series, and has zero currency words', () => {
    const { storage, clock, workspaceDir } = createTempStorageEnv('2026-11-18T10:00:00.000Z');
    try {
      const project = storage.createProject({ name: 'DemoProj', rootPath: workspaceDir });

      // Session 1: active, 2 turns (30s + 45s = 75_000ms)
      const s1 = storage.createSession({
        projectId: project.id,
        title: 'Main Chat 1',
        workspaceRoot: workspaceDir,
        permissionMode: 'full',
      });
      storage.createTurn({ id: 'turn_1', sessionId: s1.id, providerId: 'p1', modelId: 'm1' });
      storage.updateTurn('turn_1', {
        status: 'completed',
        endedAt: '2026-11-18T10:00:30.000Z',
      });

      clock.setIso('2026-11-19T10:00:00.000Z');
      storage.createTurn({ id: 'turn_2', sessionId: s1.id, providerId: 'p1', modelId: 'm1' });
      storage.updateTurn('turn_2', {
        status: 'completed',
        endedAt: '2026-11-19T10:00:45.000Z',
      });

      // Session 2: archived, 1 turn (120_000ms -> longestChatDurationMs = 120_000ms)
      const s2 = storage.createSession({
        projectId: project.id,
        title: 'Archived Chat',
        workspaceRoot: workspaceDir,
        permissionMode: 'full',
      });
      clock.setIso('2026-11-20T09:00:00.000Z');
      storage.createTurn({ id: 'turn_3', sessionId: s2.id, providerId: 'p2', modelId: 'm2' });
      storage.updateTurn('turn_3', {
        status: 'completed',
        endedAt: '2026-11-20T09:02:00.000Z',
      });
      storage.setSessionArchived(s2.id, true);

      // Session 3: soft-deleted
      const s3 = storage.createSession({
        projectId: project.id,
        title: 'Deleted Chat',
        workspaceRoot: workspaceDir,
        permissionMode: 'full',
      });
      storage.deleteSession(s3.id);

      // Verify listProjectSessionCounts
      const counts = storage.listProjectSessionCounts();
      expect(counts).toHaveLength(1);
      expect(counts[0]).toMatchObject({
        projectId: project.id,
        activeCount: 1,
        archivedCount: 1,
        deletedCount: 1,
      });
      expect(counts[0]!.lastActivityAt).toBeTruthy();

      // Record attached usage on 2026-11-18, 2026-11-19, 2026-11-20
      storage.upsertUsageRecord({
        id: 'u_1',
        callId: 'c_1',
        sessionId: s1.id,
        turnId: 'turn_1',
        role: 'main',
        providerId: 'openai',
        modelId: 'gpt-4o',
        status: 'completed',
        inputTokens: 100,
        uncachedInputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        reasoningTokens: 5,
        totalTokens: 160,
        cacheInclusion: 'inclusive',
        outputDurationMs: 500,
        totalDurationMs: 800,
        contextInputTokens: 100,
        contextWindowTokens: 128000,
        createdAt: '2026-11-18T10:00:10.000Z',
      });

      storage.upsertUsageRecord({
        id: 'u_2',
        callId: 'c_2',
        sessionId: s1.id,
        turnId: 'turn_2',
        role: 'main',
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        status: 'completed',
        inputTokens: 300,
        uncachedInputTokens: 300,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 50,
        reasoningTokens: 20,
        totalTokens: 550,
        cacheInclusion: 'inclusive',
        outputDurationMs: 600,
        totalDurationMs: 900,
        contextInputTokens: 300,
        contextWindowTokens: 200000,
        createdAt: '2026-11-19T10:00:10.000Z',
      });

      // Unattached auxiliary call (session_id IS NULL, e.g., polish / dream) on 2026-11-20
      storage.upsertUsageRecord({
        id: 'u_aux_1',
        callId: 'c_aux_1',
        sessionId: null,
        turnId: null,
        role: 'auxiliary',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        status: 'completed',
        inputTokens: 40,
        uncachedInputTokens: 40,
        outputTokens: 20,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null, // fallback to input + output + cacheRead + cacheWrite = 60
        cacheInclusion: null,
        outputDurationMs: 200,
        totalDurationMs: 300,
        contextInputTokens: 40,
        contextWindowTokens: 64000,
        createdAt: '2026-11-20T09:01:00.000Z',
      });

      const usageRows = storage.listUsageRecordsForStats();
      const turnRows = storage.listTurnDurationsForStats();
      expect(usageRows).toHaveLength(3);
      expect(turnRows).toHaveLength(3);

      const now = new Date('2026-11-20T12:00:00.000Z');
      const overview7 = buildUsageStatsOverview({ usageRows, turnRows, rangeDays: 7, now });
      const overview30 = buildUsageStatsOverview({ usageRows, turnRows, rangeDays: 30, now });

      expect(overview7.totalCalls).toBe(3);
      expect(overview7.totalTokens).toBe(160 + 550 + 60);
      expect(overview7.unattachedSessionCalls).toBe(1);
      expect(overview7.unattachedSessionTokens).toBe(60);
      expect(overview7.peakDailyTokens).toBe(550);
      expect(overview7.peakDailyDate).toBe('2026-11-19');
      expect(overview7.longestChatDurationMs).toBe(120_000);
      expect(overview7.currentStreakDays).toBe(3);
      expect(overview7.longestStreakDays).toBe(3);
      expect(overview7.heatmapDays).toHaveLength(364);
      expect(overview7.trendDates).toHaveLength(7);
      expect(overview30.trendDates).toHaveLength(30);
      expect(overview7.models[0]?.key).toBe('anthropic/claude-sonnet');
      expect(overview7.models[0]?.share).toBeCloseTo(550 / 770, 5);

      const serialized = JSON.stringify(overview7).toLowerCase();
      expect(serialized).not.toMatch(/usd|cost|price|billing|fee|yuan|cny|人民币|美元|费用|成本|计费/);
    } finally {
      storage.close();
    }
  });

  test('aggregates models beyond top 6 into 其他 in trendSeries and handles empty state', () => {
    const now = new Date(2026, 10, 20, 12, 0, 0);
    const empty = buildUsageStatsOverview({ usageRows: [], turnRows: [], rangeDays: 7, now });
    expect(empty.totalTokens).toBe(0);
    expect(empty.peakDailyDate).toBeNull();
    expect(empty.longestChatDurationMs).toBe(0);
    expect(empty.currentStreakDays).toBe(0);
    expect(empty.longestStreakDays).toBe(0);
    expect(empty.heatmapDays).toHaveLength(364);

    const usageRows = Array.from({ length: 8 }, (_, idx) => ({
      sessionId: idx === 7 ? null : `s_${idx}`,
      providerId: 'prov',
      modelId: `model-${idx + 1}`,
      inputTokens: (8 - idx) * 100,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: (8 - idx) * 100,
      createdAt: new Date(2026, 10, 20, 10, idx, 0).toISOString(),
    }));

    const overview = buildUsageStatsOverview({ usageRows, turnRows: [], rangeDays: 7, now });
    expect(overview.trendSeries).toHaveLength(7);
    expect(overview.trendSeries[6]).toMatchObject({
      key: '其他',
      providerId: 'other',
      modelId: '其他',
      totalTokens: 200 + 100,
    });
    expect(overview.models).toHaveLength(8);
  });

  test('P2-06 & P2-07: filters models by 7d/30d window, avoids double-counting cacheReadTokens, matches SQL GROUP BY, and allows sessionId: null on empty sessions', () => {
    const { storage } = createTempStorageEnv('2026-11-20T10:00:00.000Z');
    try {
      expect(storage.getStorageMeta().schemaVersion).toBe(22);

      // P2-07: zero sessions exist, yet auxiliary calls with sessionId: null must succeed cleanly
      storage.upsertUsageRecord({
        id: 'u_judge_1',
        callId: 'call_judge_1',
        sessionId: null,
        turnId: null,
        role: 'auxiliary',
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        status: 'completed',
        inputTokens: 120, // inclusive of 80 cacheReadTokens
        uncachedInputTokens: 40,
        outputTokens: 30,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: null, // missing totalTokens -> must be 120 + 30 = 150 (NOT 150 + 80 = 230)
        cacheInclusion: 'inclusive',
        outputDurationMs: 100,
        totalDurationMs: 200,
        contextInputTokens: null,
        contextWindowTokens: null,
        createdAt: '2026-11-19T12:00:00.000Z',
      });

      // Older record 15 days ago: visible in 30d window, excluded from 7d model leaderboard
      storage.upsertUsageRecord({
        id: 'u_hook_old',
        callId: 'call_hook_old',
        sessionId: null,
        turnId: null,
        role: 'auxiliary',
        providerId: 'anthropic',
        modelId: 'claude-haiku',
        status: 'completed',
        inputTokens: 500,
        uncachedInputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 600,
        cacheInclusion: 'inclusive',
        outputDurationMs: 100,
        totalDurationMs: 200,
        contextInputTokens: null,
        contextWindowTokens: null,
        createdAt: '2026-11-05T12:00:00.000Z',
      });

      const now = new Date('2026-11-20T12:00:00.000Z');
      const sql7 = storage.getUsageStatsOverview({ rangeDays: 7, now });
      const sql30 = storage.getUsageStatsOverview({ rangeDays: 30, now });
      const js7 = buildUsageStatsOverview({
        usageRows: storage.listUsageRecordsForStats(),
        turnRows: storage.listTurnDurationsForStats(),
        rangeDays: 7,
        now,
      });

      expect(sql7.unattachedSessionCalls).toBe(2);
      expect(sql7.unattachedSessionTokens).toBe(150 + 600);
      expect(sql7.models).toHaveLength(1);
      expect(sql7.models[0]).toMatchObject({
        key: 'openai/gpt-4o-mini',
        totalTokens: 150,
        share: 1,
      });

      expect(sql30.models).toHaveLength(2);
      expect(sql30.models[0]).toMatchObject({
        key: 'anthropic/claude-haiku',
        totalTokens: 600,
      });
      expect(sql30.models[0]!.share).toBeCloseTo(600 / 750, 5);

      expect(sql7.totalTokens).toBe(js7.totalTokens);
      expect(sql7.models).toEqual(js7.models);
      expect(sql7.trendSeries).toEqual(js7.trendSeries);
    } finally {
      storage.close();
    }
  });
});
