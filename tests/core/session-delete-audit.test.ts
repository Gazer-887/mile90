import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_SESSION_DELETE_AUDITS,
  SESSION_DELETE_AUDITS_STATE_KEY,
  SessionService,
} from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

describe('A4 合规：会话删除审计持久化（app_state）', () => {
  it('0 轮软删与带轮次级联永久删除均可真正写入 SQLite app_state 并在新实例读回', async () => {
    const ctx = createIsolatedTestContext();
    const clock = new MutableClock(Date.parse('2026-12-01T10:00:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        clock,
        requireTestMarker: true,
      });
      const service = new SessionService({
        storage,
        clock,
        processId: 'proc_audit_test',
      });

      // 1. 0 轮会话软删（此前传 turnId='' 撞 FK 静默失败）
      const zeroTurnSession = await service.createSession({
        title: ctx.workspaceDir,
        workspaceRoot: ctx.workspaceDir,
      });
      const softRes = service.deleteSession({ sessionId: zeroTurnSession.id });
      expect(softRes).toEqual({ deleted: true, permanent: false });

      // 2. 带轮次与消息会话永久删除（此前即便传 turnId 也会被 ON DELETE CASCADE 级联删光）
      clock.advanceMs(5_000);
      const activeSession = await service.createSession({
        title: '带轮次永久删除会话',
        workspaceRoot: ctx.workspaceDir,
      });
      const turn = storage.createTurn({
        id: 'turn_del_1',
        sessionId: activeSession.id,
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      storage.upsertMessage({
        id: 'msg_del_1',
        sessionId: activeSession.id,
        turnId: turn.id,
        role: 'user',
        content: '要被永久删除的记录',
        status: 'completed',
      });
      const permRes = service.deleteSession({
        sessionId: activeSession.id,
        permanent: true,
      });
      expect(permRes).toEqual({ deleted: true, permanent: true });

      const inMemAudits = service.listSessionDeleteAudits();
      expect(inMemAudits).toHaveLength(2);
      expect(inMemAudits[0]).toMatchObject({
        sessionId: zeroTurnSession.id,
        permanent: false,
        decidedByProcessId: 'proc_audit_test',
        deletedAt: '2026-12-01T10:00:00.000Z',
      });
      expect(inMemAudits[1]).toMatchObject({
        sessionId: activeSession.id,
        permanent: true,
        decidedByProcessId: 'proc_audit_test',
        deletedAt: '2026-12-01T10:00:05.000Z',
      });
      storage.close();

      // 重开全新 SqliteStorage 与 SessionService 实例验证真实磁盘落盘
      const reopenedStorage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        clock,
        requireTestMarker: true,
      });
      const reopenedService = new SessionService({
        storage: reopenedStorage,
        clock,
      });
      const rawAppState = reopenedStorage.getAppState(SESSION_DELETE_AUDITS_STATE_KEY);
      expect(Array.isArray(rawAppState)).toBe(true);
      expect(JSON.stringify(rawAppState)).not.toContain('title');
      expect(JSON.stringify(rawAppState)).not.toContain('workspaceRoot');
      const persistedAudits = reopenedService.listSessionDeleteAudits();
      expect(persistedAudits).toHaveLength(2);
      expect(persistedAudits.map((a) => [a.sessionId, a.permanent])).toEqual([
        [zeroTurnSession.id, false],
        [activeSession.id, true],
      ]);
      reopenedStorage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('删除审计保留最近 500 条上限，且写入异常时记录 console.error 而不静默吞错也不回滚删除', async () => {
    const ctx = createIsolatedTestContext();
    const clock = new MutableClock(Date.parse('2026-12-01T11:00:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        clock,
        requireTestMarker: true,
      });
      const service = new SessionService({ storage, clock, processId: 'proc_cap' });

      // 预置 500 条旧审计
      const seeded = Array.from({ length: MAX_SESSION_DELETE_AUDITS }, (_, idx) => ({
        id: `aud_seed_${idx}`,
        sessionId: `sess_seed_${idx}`,
        projectId: null,
        parentSessionId: null,
        title: `seed-${idx}`,
        permanent: false,
        decidedByProcessId: 'proc_seed',
        reason: '软删会话（可恢复）',
        deletedAt: '2026-12-01T00:00:00.000Z',
      }));
      storage.setAppState(SESSION_DELETE_AUDITS_STATE_KEY, [
        ...seeded,
        { ...seeded[0], sessionId: 'invalid-session-audit', deletedAt: 'invalid' },
        { ...seeded[0], sessionId: ctx.workspaceDir },
      ]);
      expect(service.listSessionDeleteAudits()).toHaveLength(MAX_SESSION_DELETE_AUDITS);
      expect(service.listSessionDeleteAudits()[0]).not.toHaveProperty('title');

      const extraSession = await service.createSession({
        title: '第501条删除',
        workspaceRoot: ctx.workspaceDir,
      });
      service.deleteSession({ sessionId: extraSession.id });

      const afterCap = service.listSessionDeleteAudits();
      expect(afterCap).toHaveLength(MAX_SESSION_DELETE_AUDITS);
      expect(afterCap[0]?.sessionId).toBe('sess_seed_1');
      expect(afterCap.at(-1)?.sessionId).toBe(extraSession.id);

      // 模拟 setAppState 异常：删除结果仍为 true，但必须打印 console.error
      const failingSession = await service.createSession({
        title: '审计写入失败测试',
        workspaceRoot: ctx.workspaceDir,
      });
      const setSpy = vi.spyOn(storage, 'setAppState').mockImplementation(() => {
        throw Object.assign(new Error(`disk full: ${ctx.dataDir}`), { code: 'SQLITE_FULL' });
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = service.deleteSession({ sessionId: failingSession.id });
        assert.deepEqual(res, { deleted: true, permanent: false });
        expect(errSpy).toHaveBeenCalledTimes(1);
        expect(String(errSpy.mock.calls[0]?.[0])).toContain('记录会话删除审计失败');
        expect(errSpy.mock.calls[0]?.[1]).toEqual({
          code: 'SQLITE_FULL', sessionId: failingSession.id, permanent: false,
        });
        expect(storage.getSession(failingSession.id)?.deletedAt).toBeTruthy();
      } finally {
        errSpy.mockRestore();
        setSpy.mockRestore();
      }
      storage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('会话门面和删除审计实现均不写入空 turnId 的审批占位记录', () => {
    for (const file of ['session-service.ts', 'session/session-delete-audit.ts']) {
      const source = fs.readFileSync(path.resolve(process.cwd(), 'src/core', file), 'utf8');
      expect(source).not.toContain('approvalId: `del_');
      expect(source).not.toContain("'session_delete_permanent'");
    }
  });
});
