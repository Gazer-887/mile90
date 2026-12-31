import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import { createIsolatedTestContext, type IsolatedTestContext } from './test-helpers.js';
import {
  SESSION_TIMER_RESTART_GRACE_MS,
  SessionTimerService,
  type SessionTimerSchedulerPort,
} from '../../src/core/scheduler/session-timer-service.js';
import {
  batchPurgeSessionsInputSchema,
  batchRestoreSessionsInputSchema,
  batchSoftDeleteSessionsInputSchema,
} from '../../src/host/ipc-schemas.js';

const contexts: IsolatedTestContext[] = [];

function createTestEnv() {
  const ctx = createIsolatedTestContext('jsll-p30-3a-');
  contexts.push(ctx);
  const workspace = ctx.workspaceDir;
  let nowMs = Date.parse('2026-12-09T00:00:00.000Z');
  const clock = {
    nowMs: () => nowMs,
    nowIso: () => new Date(nowMs).toISOString(),
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [workspace],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({ storage, clock });
  const armedHandles = new Map<number, () => void>();
  let nextHandle = 1;
  const scheduler: SessionTimerSchedulerPort = {
    setTimer(fn) {
      const id = nextHandle++;
      armedHandles.set(id, fn);
      return id;
    },
    clearTimer(handle) {
      armedHandles.delete(handle as number);
    },
  };
  const wokenTimerIds: string[] = [];
  const timers = new SessionTimerService({
    storage,
    clock,
    scheduler,
    wake: (timer) => {
      wokenTimerIds.push(timer.id);
      return true;
    },
  });
  service.attachSessionTimers(timers);
  return { storage, service, timers, clock, workspace, armedHandles, wokenTimerIds };
}

afterEach(() => {
  while (contexts.length > 0) {
    contexts.pop()!.cleanup();
  }
});

describe('P30-3A · 批量软删、8s 撤销、定时器防烧与孤儿清理（3.0-R4-1 / 3.0-SWM-6）', () => {
  it('3 条闲置（含 1 条即将到期定时器）+ 1 条 running 批量软删：跳过 running、不烧定时器、撤销后恢复并正常触发', async () => {
    const { storage, service, timers, clock, workspace, armedHandles, wokenTimerIds } = createTestEnv();
    try {
      const s1 = service.createSession({ title: 'Idle 1', workspaceRoot: workspace });
      const s2 = service.createSession({ title: 'Idle 2 (timer)', workspaceRoot: workspace });
      const s3 = service.createSession({ title: 'Idle 3', workspaceRoot: workspace });
      const sRun = service.createSession({ title: 'Running', workspaceRoot: workspace });
      storage.updateSessionStatus(sRun.id, 'running', 'turn_busy');

      const deletedWindowEvents: Array<{ sessionId: string; permanent: boolean }> = [];
      service.setSessionDeletedCleanup((sessionId, permanent) => {
        deletedWindowEvents.push({ sessionId, permanent });
      });

      const timer = timers.schedule({
        sessionId: s2.id,
        durationSeconds: 5,
        prompt: '继续检查状态',
      });
      expect(timer.status).toBe('pending');

      // 执行批量软删
      const delRes = service.batchSoftDeleteSessions({
        sessionIds: [s1.id, s2.id, s3.id, sRun.id, s2.id],
      });
      expect(delRes.updatedIds).toEqual([s1.id, s2.id, s3.id]);
      expect(delRes.skippedRunningIds).toEqual([sRun.id]);
      expect(delRes.skippedMissingIds).toEqual([]);
      expect(delRes.failedIds).toEqual([]);
      expect(delRes.undoToken).toBeTruthy();

      // 软删同步触发独立对话窗关闭回调（跳过 running 会话）
      expect(deletedWindowEvents).toEqual([
        { sessionId: s1.id, permanent: false },
        { sessionId: s2.id, permanent: false },
        { sessionId: s3.id, permanent: false },
      ]);
      expect(storage.getSession(sRun.id)?.deletedAt).toBeNull();
      expect(storage.getSession(s2.id)?.deletedAt).not.toBeNull();

      // 时钟越过 fireAt 后运行 sweep()：软删会话的定时器绝不能被烧成 fired！
      clock.advance(6_000);
      const sweepWhileDeleted = await timers.sweep();
      expect(sweepWhileDeleted.fired).toBe(0);
      expect(sweepWhileDeleted.skipped).toBeGreaterThanOrEqual(1);
      expect(storage.getSessionTimer(timer.id)?.status).toBe('pending');
      expect(wokenTimerIds).toEqual([]);
      expect(await timers.wakeNow(timer.id)).toBe(false);
      expect(storage.getSessionTimer(timer.id)?.status).toBe('pending');

      // 即使跨过重启宽限期调用 restore()，软删态定时器也不提前标 expired
      clock.advance(SESSION_TIMER_RESTART_GRACE_MS + 10_000);
      const restoreWhileDeleted = timers.restore();
      expect(restoreWhileDeleted.expired).toHaveLength(0);
      expect(storage.getSessionTimer(timer.id)?.status).toBe('pending');

      // 点击「撤销」：凭 undoToken 全部恢复，并自动重新挂起 pending 定时器
      armedHandles.clear();
      const undoRes = service.batchRestoreSessions({
        sessionIds: delRes.updatedIds,
        undoToken: delRes.undoToken,
      });
      expect(undoRes.updatedIds).toEqual([s1.id, s2.id, s3.id]);
      expect(storage.getSession(s2.id)?.deletedAt).toBeNull();
      expect(armedHandles.size).toBeGreaterThanOrEqual(1);

      // 恢复后再 sweep()：原定时器正常触发唤醒！
      const sweepAfterRestore = await timers.sweep();
      expect(sweepAfterRestore.fired).toBe(1);
      expect(storage.getSessionTimer(timer.id)?.status).toBe('fired');
      expect(wokenTimerIds).toEqual([timer.id]);
    } finally {
      timers.dispose();
      storage.close();
    }
  });

  it('有效租约 / 活跃团队成员保护 + 过期 undoToken 不得误恢复再次删除的会话', () => {
    const { storage, service, timers, workspace } = createTestEnv();
    try {
      const sLeased = service.createSession({ title: 'Leased', workspaceRoot: workspace });
      const sTeamBusy = service.createSession({ title: 'Team Busy', workspaceRoot: workspace });
      const sTeamIdle = service.createSession({ title: 'Team Idle', workspaceRoot: workspace });

      storage.acquireSessionLease({
        sessionId: sLeased.id,
        holderProcessId: 'other-proc',
        leaseToken: 'lease_tok_1',
        ttlMs: 60_000,
      });
      const restoredTeams: string[] = [];
      service.attachTeamHooks({
        describeMemberContext: () => null,
        consumeParkRequest: () => false,
        hasActiveMembersForSession: (sid) => sid === sTeamBusy.id,
        onSessionSoftDeleted: (sid) => (sid === sTeamIdle.id ? ['team_idle_1'] : []),
        onSessionUndoRestore: (ids) => restoredTeams.push(...ids),
      });

      const first = service.batchSoftDeleteSessions({
        sessionIds: [sLeased.id, sTeamBusy.id, sTeamIdle.id],
      });
      expect(first.updatedIds).toEqual([sTeamIdle.id]);
      expect(first.skippedRunningIds).toEqual([sLeased.id, sTeamBusy.id]);

      // 先单条恢复再单条重新删除，旧 undoToken 必须失效
      service.restoreSession(sTeamIdle.id);
      service.deleteSession({ sessionId: sTeamIdle.id, permanent: false });
      const staleUndo = service.batchRestoreSessions({
        sessionIds: [sTeamIdle.id],
        undoToken: first.undoToken,
      });
      expect(staleUndo.updatedIds).toEqual([]);
      expect(staleUndo.skippedMissingIds).toEqual([sTeamIdle.id]);
      expect(storage.getSession(sTeamIdle.id)?.deletedAt).not.toBeNull();

      // 合法批次 undo 应还原自动归档的空闲团队
      service.restoreSession(sTeamIdle.id);
      const second = service.batchSoftDeleteSessions({ sessionIds: [sTeamIdle.id] });
      const validUndo = service.batchRestoreSessions({
        sessionIds: [sTeamIdle.id],
        undoToken: second.undoToken,
      });
      expect(validUndo.updatedIds).toEqual([sTeamIdle.id]);
      expect(restoredTeams).toEqual(['team_idle_1']);
    } finally {
      timers.dispose();
      storage.close();
    }
  });

  it('batchPurgeSessions 禁止绕过废纸篓；永久删除父会话时同步清 /btw 子会话与 session_handoffs', () => {
    const { storage, service, timers, workspace } = createTestEnv();
    try {
      const parent = service.createSession({ title: 'Parent', workspaceRoot: workspace });
      const activeKeep = service.createSession({ title: 'Active Keep', workspaceRoot: workspace });
      const side = service.createSideSession({
        parentSessionId: parent.id,
        question: '顺便问一句',
      });
      expect(storage.listSideSessions(parent.id)).toHaveLength(1);

      const hOpen = storage.createSessionHandoff({
        title: '来自父会话的交接',
        completedSummary: '已完成步骤 1',
        sourceSessionId: parent.id,
      });
      const hOther = storage.createSessionHandoff({
        title: '其他会话交接',
        completedSummary: '保留',
        sourceSessionId: activeKeep.id,
      });

      // 未进废纸篓的会话严禁批量永删
      const blocked = service.batchPurgeSessions({ sessionIds: [parent.id, activeKeep.id] });
      expect(blocked.updatedIds).toEqual([]);
      expect(blocked.skippedMissingIds).toEqual([parent.id, activeKeep.id]);
      expect(storage.getSession(parent.id)).not.toBeNull();

      // 软删后再批量永删：父会话、/btw 子会话均彻底清除，关联交接单转为 dismissed，其他会话交接单不受影响
      const delHook = vi.fn();
      service.setSessionDeletedCleanup(delHook);
      service.batchSoftDeleteSessions({ sessionIds: [parent.id] });
      const purged = service.batchPurgeSessions({ sessionIds: [parent.id, activeKeep.id] });
      expect(purged.updatedIds).toEqual([parent.id]);
      expect(purged.skippedMissingIds).toEqual([activeKeep.id]);
      expect(storage.getSession(parent.id)).toBeNull();
      expect(storage.getSession(side.id)).toBeNull();
      expect(storage.listSideSessions(parent.id)).toHaveLength(0);
      expect(storage.getSessionHandoff(hOpen.id)?.state).toBe('dismissed');
      expect(storage.getSessionHandoff(hOther.id)?.state).toBe('open');
      expect(delHook).toHaveBeenCalledWith(parent.id, true);
    } finally {
      timers.dispose();
      storage.close();
    }
  });

  it('IPC 批量删除/恢复/永删 schema 严格限制 1..200 条且拒绝未知字段', () => {
    const ids200 = Array.from({ length: 200 }, (_, i) => `sess_${i}`);
    const ids201 = [...ids200, 'sess_200'];
    expect(batchSoftDeleteSessionsInputSchema.safeParse({ sessionIds: ids200 }).success).toBe(true);
    expect(batchSoftDeleteSessionsInputSchema.safeParse({ sessionIds: ids201 }).success).toBe(false);
    expect(batchSoftDeleteSessionsInputSchema.safeParse({ sessionIds: [] }).success).toBe(false);
    expect(batchSoftDeleteSessionsInputSchema.safeParse({ sessionIds: ['s1'], permanent: true }).success).toBe(false);

    expect(batchRestoreSessionsInputSchema.safeParse({ sessionIds: ids200, undoToken: 'del_1' }).success).toBe(true);
    expect(batchRestoreSessionsInputSchema.safeParse({ sessionIds: ids201 }).success).toBe(false);

    expect(batchPurgeSessionsInputSchema.safeParse({ sessionIds: ids200 }).success).toBe(true);
    expect(batchPurgeSessionsInputSchema.safeParse({ sessionIds: ids201 }).success).toBe(false);
  });

  it('子会话运行或持有有效租约时，批量永删完整保留父子会话', () => {
    const { storage, service, timers, workspace } = createTestEnv();
    try {
      const parent = service.createSession({ title: 'Parent', workspaceRoot: workspace });
      const side = service.createSideSession({ parentSessionId: parent.id, question: 'Side' });
      service.batchSoftDeleteSessions({ sessionIds: [parent.id] });

      storage.updateSessionStatus(side.id, 'running', 'turn_busy');
      expect(service.batchPurgeSessions({ sessionIds: [parent.id] }).skippedRunningIds).toEqual([parent.id]);
      expect(storage.getSession(side.id)).not.toBeNull();
      storage.updateSessionStatus(side.id, 'idle', null);
      storage.acquireSessionLease({
        sessionId: side.id, holderProcessId: 'other-proc', leaseToken: 'lease_side', ttlMs: 60_000,
      });
      expect(service.batchPurgeSessions({ sessionIds: [parent.id] }).skippedRunningIds).toEqual([parent.id]);
      expect(storage.getSession(parent.id)?.deletedAt).not.toBeNull();
      expect(storage.getSession(side.id)).not.toBeNull();
    } finally {
      timers.dispose();
      storage.close();
    }
  });
});
