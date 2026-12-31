import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import type { TeamTemplateMember, UsageRecord } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/** sessions 的 11 张 ON DELETE CASCADE 子表：v16 迁移必须逐表保数据（复核 P0-1）。 */
const SESSION_CHILD_TABLES = [
  'turns',
  'messages',
  'run_events',
  'usage_records',
  'approval_audits',
  'file_changes',
  'session_leases',
  'session_todos',
  'session_genui_panels',
  'message_queue',
  'message_feedback',
] as const;

const TEAM_TABLES = [
  'teams',
  'team_members',
  'team_messages',
  'team_channels',
  'team_views',
  'team_timers',
  'team_templates',
] as const;

/** 只读打开库查断言：不给产品代码加测试专用方法。 */
function queryDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 全表快照：按稳定顺序取全部行（JSON 化后逐行全等对账，行数+抽样内容一并覆盖）。 */
function snapshotTable(dbPath: string, table: string, orderBy: string): unknown[] {
  return queryDb(dbPath, (db) =>
    (db.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all() as Array<Record<string, unknown>>).map(
      (row) => JSON.parse(JSON.stringify(row)),
    ),
  );
}

function tableCount(dbPath: string, table: string): number {
  return queryDb(
    dbPath,
    (db) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  );
}

function makeUsageRecord(sessionId: string, turnId: string): UsageRecord {
  return {
    id: `usage_${sessionId}`,
    callId: 'call_usage_1',
    sessionId,
    turnId,
    role: 'main',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'completed',
    inputTokens: 1000,
    uncachedInputTokens: 300,
    outputTokens: 200,
    cacheReadTokens: 700,
    cacheWriteTokens: 0,
    reasoningTokens: 50,
    totalTokens: 1200,
    cacheInclusion: 'inclusive',
    outputDurationMs: 2000,
    totalDurationMs: 2500,
    contextInputTokens: 1000,
    contextWindowTokens: 64000,
    createdAt: '2026-11-13T10:00:00.000Z',
  };
}

/** 造一个「11 张子表全都有数据」的存量库，返回协调会话 id。 */
function seedAllChildTables(storage: SqliteStorage, workspaceDir: string): string {
  const session = storage.createSession({ title: '存量协调会话', workspaceRoot: workspaceDir });
  storage.setSessionGoal(session.id, { objective: '存量目标不许丢', continuation: true });
  storage.setSessionPinned(session.id, true);
  storage.setSessionStarred(session.id, true);
  const section = storage.createSessionSection('存量分组', null);
  storage.moveSessionToSection(session.id, section.id);

  const turn = storage.createTurn({
    id: 'turn_legacy_1',
    sessionId: session.id,
    providerId: null,
    modelId: null,
  });
  storage.upsertMessage({
    id: 'msg_legacy_1',
    sessionId: session.id,
    turnId: turn.id,
    role: 'user',
    content: '存量用户消息',
    status: 'completed',
  });
  storage.upsertMessage({
    id: 'msg_legacy_2',
    sessionId: session.id,
    turnId: turn.id,
    role: 'assistant',
    content: '存量助手消息',
    reasoning: '存量推理',
    status: 'completed',
    visibility: 'internal',
  });
  storage.appendRunEvent({
    id: 'evt_legacy_1',
    sessionId: session.id,
    turnId: turn.id,
    callId: 'call_legacy_1',
    owner: { kind: 'main', id: null, label: null },
    type: 'turn.started',
    payload: { turn },
  });
  storage.upsertUsageRecord(makeUsageRecord(session.id, turn.id));
  storage.recordApprovalAudit({
    id: 'audit_legacy_1',
    approvalId: 'approval_legacy_1',
    sessionId: session.id,
    turnId: turn.id,
    callId: 'call_legacy_1',
    actionDigest: 'digest_legacy_1',
    toolName: 'write_file',
    actionType: 'write',
    normalizedPath: 'a.txt',
    summary: '写入 a.txt',
    decision: 'approved',
    decidedByProcessId: 'proc_test',
    reason: null,
    auditOnly: true,
    requestedAt: '2026-11-13T10:00:00.000Z',
    decidedAt: '2026-11-13T10:00:01.000Z',
  });
  storage.recordFileChange({
    id: 'fc_legacy_1',
    sessionId: session.id,
    turnId: turn.id,
    callId: 'call_legacy_1',
    path: 'a.txt',
    previousPath: null,
    operation: 'create',
    addedLines: 3,
    removedLines: 0,
    patch: '@@ -0,0 +1,3 @@',
    beforeHash: null,
    afterHash: 'hash_after',
    isBinary: false,
    createdAt: '2026-11-13T10:00:02.000Z',
  });
  storage.acquireSessionLease({
    sessionId: session.id,
    holderProcessId: 'proc_legacy_holder',
    leaseToken: 'lease_legacy_token',
    ttlMs: 60_000,
  });
  storage.replaceTodos(session.id, [
    { id: 'todo_1', content: '存量待办', status: 'in_progress' },
    { id: 'todo_2', content: '第二条', status: 'pending' },
  ]);
  storage.saveGenuiPanel({
    sessionId: session.id,
    panelId: 'panel_legacy',
    open: true,
    interaction: { selected: 2 },
  });
  storage.enqueueMessage({ sessionId: session.id, text: '存量排队消息' });
  storage.setMessageFeedback({ sessionId: session.id, messageId: 'msg_legacy_2', feedback: 'like' });
  return session.id;
}

/** 把最新库降级成 v15 形态：sessions 换回旧 DDL（二值 CHECK、无 member），删 v16 表与版本记录。 */
function downgradeToV15(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN;');
    db.exec(`
      CREATE TABLE sessions_old (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        status TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        active_turn_id TEXT,
        draft_text TEXT NOT NULL DEFAULT '',
        draft_updated_at TEXT,
        kind TEXT NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'side')),
        parent_session_id TEXT,
        provider_id TEXT,
        model_id TEXT,
        work_mode TEXT NOT NULL DEFAULT 'chat',
        goal_json TEXT,
        archived_at TEXT,
        pinned_at TEXT,
        starred_at TEXT,
        section_id TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO sessions_old SELECT * FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_old RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_archived ON sessions(archived_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_section ON sessions(section_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at);
    `);
    for (const table of TEAM_TABLES) {
      db.exec(`DROP TABLE IF EXISTS ${table};`);
    }
    db.exec('DROP TABLE IF EXISTS subagent_runs;');
    db.exec('DELETE FROM schema_migrations WHERE version >= 16;');
    db.exec('COMMIT;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

test('v16 迁移专项：11 张子表逐表行数+全行内容全等、外键零违规、goal_json 与组织列保留、备份生成', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-migrate-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');

    // 第一步：建库并把 11 张子表全部灌上数据。
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const sessionId = seedAllChildTables(storage, ctx.workspaceDir);
    storage.close();
    storage = null;

    // 第二步：降级回 v15 存量库形态（旧二值 CHECK + 无 team 表）。
    downgradeToV15(dbPath);
    const versionBefore = queryDb(
      dbPath,
      (db) => (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v,
    );
    assert.equal(versionBefore, 15, '前置条件：库必须是 v15');

    // 迁移前快照：sessions + 11 张子表逐表全行。
    const orderByMap: Record<string, string> = {
      sessions: 'id',
      turns: 'id',
      messages: 'id',
      run_events: 'id',
      usage_records: 'id',
      approval_audits: 'id',
      file_changes: 'id',
      session_leases: 'session_id',
      session_todos: 'session_id, seq',
      session_genui_panels: 'session_id, panel_id',
      message_queue: 'id',
      message_feedback: 'session_id, message_id',
    };
    const before = new Map<string, unknown[]>();
    for (const table of ['sessions', ...SESSION_CHILD_TABLES]) {
      const rows = snapshotTable(dbPath, table, orderByMap[table]!);
      assert.ok(rows.length > 0, `前置条件：${table} 必须有数据`);
      before.set(table, rows);
    }
    const goalBefore = queryDb(
      dbPath,
      (db) => db.prepare('SELECT goal_json FROM sessions WHERE id = ?').get(sessionId) as { goal_json: string },
    ).goal_json;

    // 第三步：重新打开触发 v16。
    clock.advanceMs(1000);
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22, '迁移后版本必须是最新（22）');

    // ① 11 张子表（外加 sessions 本体）逐表行数 + 全行内容全等——级联清库事故在这里必红。
    for (const table of ['sessions', ...SESSION_CHILD_TABLES]) {
      const after = snapshotTable(dbPath, table, orderByMap[table]!);
      assert.equal(after.length, before.get(table)!.length, `${table} 行数必须全等`);
      assert.deepEqual(after, before.get(table)!, `${table} 全行内容必须全等`);
    }

    // ② 外键零违规。
    const violations = queryDb(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all());
    assert.equal(violations.length, 0, 'foreign_key_check 必须零违规');

    // ③ goal_json（v9）与组织列（v14）保留。
    const rowAfter = queryDb(
      dbPath,
      (db) =>
        db
          .prepare('SELECT goal_json, pinned_at, starred_at, section_id, deleted_at FROM sessions WHERE id = ?')
          .get(sessionId) as Record<string, unknown>,
    );
    assert.equal(rowAfter.goal_json, goalBefore, 'goal_json 必须原样保留');
    assert.ok(rowAfter.pinned_at, 'pinned_at 必须保留');
    assert.ok(rowAfter.starred_at, 'starred_at 必须保留');
    assert.ok(rowAfter.section_id, 'section_id 必须保留');
    assert.equal(rowAfter.deleted_at, null, '存量会话不得被误标软删');

    // ④ kind CHECK 已扩三值：member 会话可以落库。
    const memberSession = storage.createSession({
      title: '迁移后成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: sessionId,
    });
    assert.equal(storage.getSession(memberSession.id)?.kind, 'member');

    // ⑤ 5 个索引重建齐全。
    const indexNames = (
      queryDb(dbPath, (db) =>
        db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_sessions_%'").all(),
      ) as Array<{ name: string }>
    ).map((r) => r.name);
    for (const idx of [
      'idx_sessions_project',
      'idx_sessions_parent',
      'idx_sessions_archived',
      'idx_sessions_section',
      'idx_sessions_deleted',
    ]) {
      assert.ok(indexNames.includes(idx), `索引 ${idx} 必须重建`);
    }

    // ⑥ 7 张 team 表就位。
    for (const table of TEAM_TABLES) {
      const exists = queryDb(dbPath, (db) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table),
      );
      assert.ok(exists, `${table} 必须已建`);
    }

    // ⑦ 迁移前自动备份 .bak-pre-v22-*，且备份里子表数据完好（可回滚）。
    const backups = fs
      .readdirSync(ctx.dataDir)
      .filter((name) => name.includes('.bak-pre-v22-') && !name.endsWith('-wal') && !name.endsWith('-shm'));
    assert.ok(backups.length >= 1, '必须生成 pre-v22 备份');
    const backupPath = path.join(ctx.dataDir, backups[0]!);
    for (const table of SESSION_CHILD_TABLES) {
      assert.equal(
        tableCount(backupPath, table),
        before.get(table)!.length,
        `备份中 ${table} 行数必须与迁移前一致`,
      );
    }
    storage.close();
    storage = null;

    // ⑧ 幂等：重复打开不重复迁移、不重复记录、不再多备份。
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);
    const v16Count = queryDb(
      dbPath,
      (db) =>
        (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 16').get() as { n: number }).n,
    );
    assert.equal(v16Count, 1, 'v16 迁移记录必须恰好一条');
    const backupsAfter = fs
      .readdirSync(ctx.dataDir)
      .filter((name) => name.includes('.bak-pre-v22-') && !name.endsWith('-wal') && !name.endsWith('-shm'));
    assert.equal(backupsAfter.length, backups.length, '重复打开不应重复备份');
    for (const table of SESSION_CHILD_TABLES) {
      assert.equal(tableCount(dbPath, table), before.get(table)!.length, `${table} 幂等重开后行数不变`);
    }
  } finally {
    try {
      storage?.close();
    } catch {
      // 已关闭
    }
    ctx.cleanup();
  }
});

/**
 * v16 迁移失败路径（12 步法最关键的保命环节，复核 P1-b）。
 *
 * 造法：在 v15 库里塞一条**悬空外键**的 turns 行（绕过外键写入 session_id='sess_ghost'），
 * 使 PRAGMA foreign_key_check 在迁移末尾必然报一条违规。此时迁移必须整笔 ROLLBACK：
 * 原库 sessions 与 11 张子表数据逐行不变、版本仍是 15、没有 7 张 team 表、FK 开关恢复 ON。
 * 若哪天有人去掉校验或改成忽略违规，这个用例会立刻变红。
 */
test('v16 迁移失败路径：外键违规必须整笔回滚，原库数据完好且版本仍 15', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-rollback-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const sessionId = seedAllChildTables(storage, ctx.workspaceDir);
    storage.close();
    storage = null;
    downgradeToV15(dbPath);

    // 注入悬空外键：先关 FK 再插一条指向不存在会话的 turns 行。
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF;');
    raw.exec(
      `INSERT INTO turns (id, session_id, seq, status, started_at)
       VALUES ('turn_ghost', 'sess_ghost', 1, 'completed', '2026-11-13T10:00:00.000Z')`,
    );
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    raw.close();

    const orderByMap: Record<string, string> = {
      sessions: 'id',
      turns: 'id',
      messages: 'id',
      run_events: 'id',
      usage_records: 'id',
      approval_audits: 'id',
      file_changes: 'id',
      session_leases: 'session_id',
      session_todos: 'session_id, seq',
      session_genui_panels: 'session_id, panel_id',
      message_queue: 'id',
      message_feedback: 'session_id, message_id',
    };
    const before = new Map<string, unknown[]>();
    for (const table of ['sessions', ...SESSION_CHILD_TABLES]) {
      before.set(table, snapshotTable(dbPath, table, orderByMap[table]!));
    }

    // 打开即应抛错（迁移被回滚），错误文案点明外键校验失败。
    clock.advanceMs(1000);
    expect(
      () =>
        new SqliteStorage({
          dataDir: ctx.dataDir,
          workspaceRoots: [ctx.workspaceDir],
          requireTestMarker: true,
          clock,
        }),
    ).toThrow(/外键校验失败/);

    // ① 数据逐表逐行不变（含那条故意注入的悬空行——回滚是整笔回退，不做半点修补）。
    for (const table of ['sessions', ...SESSION_CHILD_TABLES]) {
      assert.deepEqual(
        snapshotTable(dbPath, table, orderByMap[table]!),
        before.get(table)!,
        `${table} 在迁移失败后必须原样保留`,
      );
    }
    // ② 版本仍为 15（没有半迁移记录）。
    const versionAfter = queryDb(
      dbPath,
      (db) => (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v,
    );
    assert.equal(versionAfter, 15, '迁移失败后版本必须仍是 15');
    const v16Rows = queryDb(
      dbPath,
      (db) => (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 16').get() as { n: number }).n,
    );
    assert.equal(v16Rows, 0, '不得留下 v16 迁移记录');
    // ③ 7 张 team 表一条都没建（整笔回滚，不留半形态）。
    for (const table of TEAM_TABLES) {
      const exists = queryDb(dbPath, (db) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table),
      );
      assert.equal(exists, undefined, `${table} 不应在回滚后残留`);
    }
    // ④ sessions 仍是旧二值 CHECK 形态（未被换成新表）。
    const ddl = queryDb(
      dbPath,
      (db) =>
        (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'").get() as { sql: string })
          .sql,
    );
    assert.ok(!ddl.includes("'member'"), '回滚后 sessions 应保持旧二值 CHECK');

    // ⑤ 失败后同一连接已恢复 FK ON：清掉悬空行再打开，迁移应当成功（不留下"一次失败永久失败"的死局）。
    const fix = new DatabaseSync(dbPath);
    fix.exec("DELETE FROM turns WHERE id = 'turn_ghost';");
    fix.close();
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22, '修好数据后重试必须能迁到最新（22）');
    assert.equal(storage.listTurns(sessionId).length, 1, '原有轮次仍在');
    const violations = queryDb(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all());
    assert.equal(violations.length, 0);
  } finally {
    try {
      storage?.close();
    } catch {
      // 已关闭
    }
    ctx.cleanup();
  }
});

test('v15 存量库跨级升级：v14 形态一次开到 16，v15 清理照做且数据无损', () => {
  const ctx = createIsolatedTestContext('jiushililu-v14-to-v16-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const sessionId = seedAllChildTables(storage, ctx.workspaceDir);
    // 灌一条历史逐词 delta 事件（v15 应清理）。
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      `INSERT INTO run_events (id, session_id, seq, turn_id, call_id, owner_kind, owner_id, owner_label, type, payload_json, created_at)
       VALUES ('evt_delta_legacy', '${sessionId}', 999, 'turn_legacy_1', 'call_legacy_1', 'main', NULL, NULL, 'message.delta',
               '{"messageId":"msg_legacy_2","role":"assistant","contentDelta":"x","reasoningDelta":null}',
               '2026-11-13T10:00:00.000Z')`,
    );
    raw.close();
    storage.close();
    storage = null;

    // 降到 v14（在 v15 降级基础上再退一级：删 v15 版本记录即可让 v15 块重放）。
    downgradeToV15(dbPath);
    const raw2 = new DatabaseSync(dbPath);
    raw2.exec('DELETE FROM schema_migrations WHERE version >= 15;');
    raw2.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    raw2.close();

    clock.advanceMs(1000);
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);
    assert.ok(
      !storage.listRunEvents(sessionId).some((e) => e.type === 'message.delta'),
      'v15 的 delta 清理必须照常执行',
    );
    assert.equal(storage.listMessages(sessionId).length, 2, '消息不许丢');
    assert.equal(storage.listUsageRecords(sessionId).length, 1, '用量不许丢');
    assert.equal(storage.listApprovalAudits(sessionId).length, 1, '审批审计不许丢');
    assert.equal(storage.getSessionGoal(sessionId)?.objective, '存量目标不许丢');
    const violations = queryDb(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all());
    assert.equal(violations.length, 0);
    const backups = fs.readdirSync(ctx.dataDir).filter((name) => name.includes('.bak-pre-v') && !name.endsWith('-wal') && !name.endsWith('-shm'));
    assert.equal(backups.length, 1, '跨级升级只留一份迁移前备份');
    assert.match(backups[0]!, /[.]bak-pre-v22-/);
  } finally {
    try {
      storage?.close();
    } catch {
      // 已关闭
    }
    ctx.cleanup();
  }
});

test('新库直接到 v16：全列形态、三值 CHECK、team 表齐全、member 不混进主列表', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-fresh-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const cols = (
      queryDb(dbPath, (db) => db.prepare('PRAGMA table_info(sessions)').all()) as Array<{ name: string }>
    ).map((c) => c.name);
    for (const col of ['goal_json', 'archived_at', 'pinned_at', 'starred_at', 'section_id', 'deleted_at', 'kind']) {
      assert.ok(cols.includes(col), `新库 sessions 必须含 ${col} 列（全列 DDL 真源）`);
    }
    const sessionsDdl = queryDb(
      dbPath,
      (db) =>
        (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'").get() as { sql: string })
          .sql,
    );
    assert.ok(sessionsDdl.includes("'member'"), '新库 kind CHECK 必须含 member');
    for (const table of TEAM_TABLES) {
      const exists = queryDb(dbPath, (db) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table),
      );
      assert.ok(exists, `${table} 必须已建`);
    }
    const main = storage.createSession({ title: '主会话', workspaceRoot: ctx.workspaceDir });
    const member = storage.createSession({
      title: '成员会话',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: main.id,
    });
    assert.equal(storage.getSession(member.id)?.kind, 'member');
    const listed = storage.listSessions().map((s) => s.id);
    assert.ok(listed.includes(main.id));
    assert.ok(!listed.includes(member.id), '成员会话不得混进主列表');
    assert.ok(!storage.listArchivedSessions().some((s) => s.id === member.id));
    assert.ok(!storage.listDeletedSessions().some((s) => s.id === member.id));
    // mapSessionRow 三值：side 照旧、member 不再折叠成 main。
    const side = storage.createSession({
      title: '侧边',
      workspaceRoot: ctx.workspaceDir,
      kind: 'side',
      parentSessionId: main.id,
    });
    assert.equal(storage.getSession(side.id)?.kind, 'side');
    assert.equal(storage.getSession(main.id)?.kind, 'main');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('createSession member 校验分支：父会话/权限/项目继承，副本路径放行，dataDir 内照样拒绝', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-member-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const project = storage.createProject({ name: '项目', rootPath: ctx.workspaceDir });
    const coordinator = storage.createSession({
      title: '协调会话',
      workspaceRoot: ctx.workspaceDir,
      projectId: project.id,
      permissionMode: 'autoEdit',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 缺父会话 / 父会话不存在 / 父会话不是主会话：一律拒绝。
    expect(() =>
      storage!.createSession({ workspaceRoot: ctx.workspaceDir, kind: 'member' }),
    ).toThrow(/parentSessionId/);
    expect(() =>
      storage!.createSession({
        workspaceRoot: ctx.workspaceDir,
        kind: 'member',
        parentSessionId: 'sess_missing',
      }),
    ).toThrow();
    const side = storage.createSession({
      title: '侧边',
      workspaceRoot: ctx.workspaceDir,
      kind: 'side',
      parentSessionId: coordinator.id,
    });
    expect(() =>
      storage!.createSession({
        workspaceRoot: ctx.workspaceDir,
        kind: 'member',
        parentSessionId: side.id,
      }),
    ).toThrow(/主会话/);

    // 权限模式不许单独指定（同档审批闸在存储边界强制）。
    expect(() =>
      storage!.createSession({
        workspaceRoot: ctx.workspaceDir,
        kind: 'member',
        parentSessionId: coordinator.id,
        permissionMode: 'full',
      }),
    ).toThrow(/权限模式/);
    // 项目必须与协调会话一致。
    const otherProject = storage.createProject({
      name: '另一项目',
      rootPath: path.join(ctx.rootDir, 'workspace2'),
    });
    expect(() =>
      storage!.createSession({
        workspaceRoot: ctx.workspaceDir,
        kind: 'member',
        parentSessionId: coordinator.id,
        projectId: otherProject.id,
      }),
    ).toThrow(/项目/);

    // inherit：与协调会话同工作区；权限/项目/模型全继承。
    const inheritMember = storage.createSession({
      title: 'inherit 成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: coordinator.id,
    });
    assert.equal(inheritMember.kind, 'member');
    assert.equal(inheritMember.parentSessionId, coordinator.id);
    assert.equal(inheritMember.permissionMode, 'autoEdit');
    assert.equal(inheritMember.projectId, project.id);
    assert.equal(inheritMember.providerId, 'deepseek');
    assert.equal(inheritMember.modelId, 'deepseek-chat');

    // share/branch：dataDir 之外的副本路径放行（P0-2 平级目录），模型可显式覆盖。
    const copyRoot = path.join(ctx.rootDir, 'team-workspaces', 'team_x', 'worker-1');
    fs.mkdirSync(copyRoot, { recursive: true });
    const copyMember = storage.createSession({
      title: 'branch 成员',
      workspaceRoot: copyRoot,
      kind: 'member',
      parentSessionId: coordinator.id,
      modelId: 'other-model',
    });
    assert.equal(copyMember.workspaceRoot, path.resolve(copyRoot));
    assert.equal(copyMember.modelId, 'other-model');
    assert.equal(copyMember.permissionMode, 'autoEdit');

    // 存储隔离铁闸不破：副本落在 dataDir 里照样拒绝。
    expect(() =>
      storage!.createSession({
        workspaceRoot: path.join(ctx.dataDir, 'evil-copy'),
        kind: 'member',
        parentSessionId: coordinator.id,
      }),
    ).toThrow();
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

/** 建一个带协调员+执行员的团队，返回句柄。 */
function seedTeam(storage: SqliteStorage, workspaceDir: string) {
  const coordinator = storage.createSession({ title: '协调会话', workspaceRoot: workspaceDir });
  const team = storage.createTeam({ coordinatorSessionId: coordinator.id, title: '测试团队' });
  const coordinatorMember = storage.createTeamMember({
    teamId: team.id,
    name: 'coordinator',
    role: 'coordinator',
    sessionId: coordinator.id,
    workspacePath: workspaceDir,
  });
  const workerSession = storage.createSession({
    title: 'worker',
    workspaceRoot: workspaceDir,
    kind: 'member',
    parentSessionId: coordinator.id,
  });
  const worker = storage.createTeamMember({
    teamId: team.id,
    name: 'worker-1',
    role: 'executor',
    sessionId: workerSession.id,
    workspacePath: workspaceDir,
    spawnedByMemberId: coordinatorMember.id,
  });
  return { coordinator, team, coordinatorMember, worker, workerSession };
}

test('team CRUD：建队/花名册/改名/只读开关/解散归档；成员名队内唯一、跨队可重名', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-team-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { team, worker } = seedTeam(storage, ctx.workspaceDir);
    assert.equal(storage.getTeam(team.id)?.title, '测试团队');
    assert.equal(storage.getTeamByCoordinatorSession(team.coordinatorSessionId)?.id, team.id);
    assert.equal(storage.listTeamMembers(team.id).length, 2);
    assert.equal(worker.state, 'waiting');
    assert.equal(worker.enableWrite, true);
    assert.equal(worker.enableMcp, false);

    // 队内重名拒绝；跨队同名放行。
    const anotherSession = storage.createSession({
      title: '再一个成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: team.coordinatorSessionId,
    });
    expect(() =>
      storage!.createTeamMember({
        teamId: team.id,
        name: 'worker-1',
        role: 'executor',
        sessionId: anotherSession.id,
        workspacePath: ctx.workspaceDir,
      }),
    ).toThrow(/已存在/);
    const team2 = storage.createTeam({
      coordinatorSessionId: team.coordinatorSessionId,
      title: '第二队',
    });
    const sameName = storage.createTeamMember({
      teamId: team2.id,
      name: 'worker-1',
      role: 'executor',
      sessionId: anotherSession.id,
      workspacePath: ctx.workspaceDir,
    });
    assert.equal(sameName.name, 'worker-1');

    // 同一会话不能重复入队（用量按 session join 的前提）。
    expect(() =>
      storage!.createTeamMember({
        teamId: team2.id,
        name: 'worker-2',
        role: 'executor',
        sessionId: anotherSession.id,
        workspacePath: ctx.workspaceDir,
      }),
    ).toThrow(/已是团队成员/);

    // 非 member 会话不能当执行员；协调员必须绑协调会话本身。
    const plain = storage.createSession({ title: '普通主会话', workspaceRoot: ctx.workspaceDir });
    expect(() =>
      storage!.createTeamMember({
        teamId: team.id,
        name: 'bad-worker',
        role: 'executor',
        sessionId: plain.id,
        workspacePath: ctx.workspaceDir,
      }),
    ).toThrow(/kind=member/);
    expect(() =>
      storage!.createTeamMember({
        teamId: team.id,
        name: 'bad-coordinator',
        role: 'coordinator',
        sessionId: plain.id,
        workspacePath: ctx.workspaceDir,
      }),
    ).toThrow(/协调会话/);

    // 存储隔离第二道地板（复核 P1-a）：成员 workspacePath 落在 dataDir 内（或反向包含）必须在入库前被拒。
    const freshSession = storage.createSession({
      title: '隔离测试成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: team.coordinatorSessionId,
    });
    expect(() =>
      storage!.createTeamMember({
        teamId: team.id,
        name: 'evil-in-data-dir',
        role: 'executor',
        sessionId: freshSession.id,
        workspacePath: path.join(ctx.dataDir, 'member-copy'),
      }),
    ).toThrow(/存储目录/);
    expect(() =>
      storage!.createTeamMember({
        teamId: team.id,
        name: 'evil-parent-of-data',
        role: 'executor',
        sessionId: freshSession.id,
        workspacePath: ctx.rootDir,
      }),
    ).toThrow(/存储目录/);
    // dataDir 之外的副本路径照常放行（切片 5 的 share/branch 目标形态）。
    const siblingCopy = path.join(ctx.rootDir, 'team-workspaces', 'worker-1');
    fs.mkdirSync(siblingCopy, { recursive: true });
    const copyMember = storage.createTeamMember({
      teamId: team.id,
      name: 'copy-member',
      role: 'executor',
      sessionId: freshSession.id,
      workspacePath: siblingCopy,
      workspaceMode: 'branch',
    });
    assert.equal(copyMember.workspacePath, path.resolve(siblingCopy));
    assert.equal(copyMember.workspaceMode, 'branch');

    // 改名 / 只读 / 状态 / 配置补丁。
    assert.equal(storage.setTeamTitle(team.id, '新队名').title, '新队名');
    assert.equal(storage.setTeamReadonly(team.id, true).teamReadonly, true);
    assert.equal(storage.setTeamMemberState(worker.id, 'working').state, 'working');
    const patched = storage.updateTeamMember(worker.id, { modelId: 'other-model', enableMcp: true });
    assert.equal(patched.modelId, 'other-model');
    assert.equal(patched.enableMcp, true);
    assert.equal(patched.enableWrite, true, '未给的字段保持原值');
    assert.equal(storage.updateTeamMember(worker.id, { modelId: null }).modelId, null);

    // 解散归档：留痕不删，归档队不能拉人；活跃队查询不再命中。
    const archived = storage.archiveTeam(team.id);
    assert.ok(archived.archivedAt);
    assert.equal(storage.getTeamByCoordinatorSession(team.coordinatorSessionId)?.id, team2.id);
    expect(() =>
      storage!.createTeamMember({
        teamId: team.id,
        name: 'late-joiner',
        role: 'verifier',
        sessionId: plain.id,
        workspacePath: ctx.workspaceDir,
      }),
    ).toThrow(/已归档/);
    assert.ok(!storage.listTeams().some((t) => t.id === team.id));
    assert.ok(storage.listTeams(true).some((t) => t.id === team.id));
    assert.equal(storage.archiveTeam(team.id, false).archivedAt, null);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

/**
 * P0（e2e-accept #202 真机抓出）：成员继承模型在父会话未选模型时必须回落到已配置供应商。
 *
 * 事故形态：不点模型选择器直接建队 → 成员会话 providerId/modelId 全 NULL →
 * 成员轮次拿 providerId='default' 建 provider → 抛「供应商 default 未指定模型 ID」，
 * 产品默认路径下全队一个人都跑不起来，且错误文案是内部术语，用户完全看不懂。
 *
 * 验收三点：①有已配置供应商时成员行落库真实 provider/model；②一个供应商都没配时保持 NULL
 * （不伪造 id，让上层照常提示「请先配置供应商」）；③显式指定模型时不被回落覆盖。
 */
test('P0 成员继承模型回落：父会话未选模型时落已配置供应商，没配供应商则保持 NULL', () => {
  // 场景一：已配置供应商 → 成员会话拿到真实 provider/model（落库，重启不丢）。
  const ctx = createIsolatedTestContext('jiushililu-member-model-fallback-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModelId: 'deepseek-chat',
    });
    // 父会话（协调会话）不指定模型，模拟「用户没点模型选择器」。
    const coordinator = storage.createSession({
      title: '未选模型的协调会话',
      workspaceRoot: ctx.workspaceDir,
    });
    assert.equal(coordinator.providerId, null, '前置条件：协调会话本身仍是跟随应用默认');

    const member = storage.createSession({
      title: '继承成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: coordinator.id,
    });
    assert.equal(member.providerId, 'deepseek', '成员会话必须落已配置供应商');
    assert.equal(member.modelId, 'deepseek-chat', '模型必须落该供应商默认模型');
    // 落库真实值：重开库读回仍然成立（不是只活在内存里）。
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const row = queryDb(
      dbPath,
      (db) =>
        db.prepare('SELECT provider_id, model_id FROM sessions WHERE id = ?').get(member.id) as Record<
          string,
          unknown
        >,
    );
    assert.equal(row.provider_id, 'deepseek');
    assert.equal(row.model_id, 'deepseek-chat');

    // 显式指定模型时不回落覆盖。
    const explicitMember = storage.createSession({
      title: '显式模型成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: coordinator.id,
      providerId: 'kimi-moonshot',
      modelId: 'kimi-k3',
    });
    assert.equal(explicitMember.providerId, 'kimi-moonshot');
    assert.equal(explicitMember.modelId, 'kimi-k3');

    // 父会话选过模型时照旧继承父会话，不被「首个已配置供应商」抢走。
    const chosen = storage.createSession({
      title: '已选模型的协调会话',
      workspaceRoot: ctx.workspaceDir,
      providerId: 'openai',
      modelId: 'gpt-6-astra',
    });
    const inheritedMember = storage.createSession({
      title: '继承父会话模型',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: chosen.id,
    });
    assert.equal(inheritedMember.providerId, 'openai');
    assert.equal(inheritedMember.modelId, 'gpt-6-astra');

    // 'default' 与空串同义：视为未选，走回落。
    const defaultish = storage.createSession({
      title: '父会话写着 default',
      workspaceRoot: ctx.workspaceDir,
      providerId: 'default',
      modelId: 'Default',
    });
    const fallbackMember = storage.createSession({
      title: 'default 也要回落',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: defaultish.id,
    });
    assert.equal(fallbackMember.providerId, 'deepseek', "'default' 不算真实选择，必须回落");
    assert.equal(fallbackMember.modelId, 'deepseek-chat');
  } finally {
    storage?.close();
    ctx.cleanup();
  }

  // 场景二：一个供应商都没配 → 保持 NULL（不伪造），由上层照常提示先配置供应商。
  const emptyCtx = createIsolatedTestContext('jiushililu-member-model-noprovider-');
  let emptyStorage: SqliteStorage | null = null;
  try {
    emptyStorage = new SqliteStorage({
      dataDir: emptyCtx.dataDir,
      workspaceRoots: [emptyCtx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(emptyStorage.listProviderConfigs().length, 0, '前置条件：没有任何供应商');
    const coordinator = emptyStorage.createSession({
      title: '没配供应商的协调会话',
      workspaceRoot: emptyCtx.workspaceDir,
    });
    const member = emptyStorage.createSession({
      title: '没得继承的成员',
      workspaceRoot: emptyCtx.workspaceDir,
      kind: 'member',
      parentSessionId: coordinator.id,
    });
    assert.equal(member.providerId, null, '没配供应商时不得伪造 providerId');
    assert.equal(member.modelId, null);
  } finally {
    emptyStorage?.close();
    emptyCtx.cleanup();
  }
});

test('留言板：seq 全队单调递增（跨频道/私聊/系统行共轴）、since/seqs/channel 读取、CHECK 与 dm 约束', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-board-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { team } = seedTeam(storage, ctx.workspaceDir);
    const m1 = storage.appendTeamMessage({
      teamId: team.id,
      sender: 'coordinator',
      text: '@worker-1 开工',
      mentions: ['worker-1'],
    });
    const m2 = storage.appendTeamMessage({
      teamId: team.id,
      sender: 'worker-1',
      text: '收到',
      channel: 'dev',
    });
    const m3 = storage.appendTeamMessage({
      teamId: team.id,
      sender: 'system',
      text: 'worker-1 加入',
      kind: 'system',
    });
    const m4 = storage.appendTeamMessage({
      teamId: team.id,
      sender: 'coordinator',
      text: '私下说',
      kind: 'dm',
      dmTo: 'worker-1',
    });
    // seq 单调：不同频道/类别共用同一根轴。
    assert.ok(m1.seq < m2.seq && m2.seq < m3.seq && m3.seq < m4.seq, 'seq 必须严格递增');
    assert.equal(storage.getTeamBoardHeadSeq(team.id), m4.seq);
    assert.deepEqual(m1.mentions, ['worker-1']);
    assert.equal(m2.channel, 'dev');
    assert.equal(m4.dmTo, 'worker-1');

    // since 游标 / limit / channel / seqs 精确取。
    const since = storage.readTeamMessages(team.id, { since: m1.seq });
    assert.deepEqual(since.map((m) => m.seq), [m2.seq, m3.seq, m4.seq]);
    const limited = storage.readTeamMessages(team.id, { limit: 2 });
    assert.deepEqual(limited.map((m) => m.seq), [m1.seq, m2.seq]);
    const devOnly = storage.readTeamMessages(team.id, { channel: 'dev' });
    assert.deepEqual(devOnly.map((m) => m.seq), [m2.seq]);
    const exact = storage.readTeamMessages(team.id, { seqs: [m4.seq, m1.seq], since: m3.seq });
    assert.deepEqual(exact.map((m) => m.seq), [m1.seq, m4.seq], 'seqs 忽略 since，按 seq 升序');
    assert.deepEqual(storage.readTeamMessages(team.id, { seqs: [] }), []);

    // 第二支团队的 seq 与第一支同轴递增（AUTOINCREMENT 全局分配）。
    const team2 = storage.createTeam({
      coordinatorSessionId: team.coordinatorSessionId,
      title: '另一队',
    });
    const other = storage.appendTeamMessage({ teamId: team2.id, sender: 'coordinator', text: 'hi' });
    assert.ok(other.seq > m4.seq);
    assert.equal(storage.getTeamBoardHeadSeq(team2.id), other.seq);

    // 约束：空正文 / dm 缺收件人 / 非 dm 带收件人 / 非法类别 / 队不存在。
    expect(() => storage!.appendTeamMessage({ teamId: team.id, sender: 'x', text: '  ' })).toThrow();
    expect(() =>
      storage!.appendTeamMessage({ teamId: team.id, sender: 'x', text: 'hi', kind: 'dm' }),
    ).toThrow(/dmTo/);
    expect(() =>
      storage!.appendTeamMessage({ teamId: team.id, sender: 'x', text: 'hi', dmTo: 'worker-1' }),
    ).toThrow(/私聊/);
    expect(() =>
      storage!.appendTeamMessage({ teamId: team.id, sender: 'x', text: 'hi', kind: 'bogus' as never }),
    ).toThrow();
    expect(() =>
      storage!.appendTeamMessage({ teamId: 'team_missing', sender: 'x', text: 'hi' }),
    ).toThrow();

    // 表级 CHECK 兜底（绕过 API 直写也被拒）。
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const raw = new DatabaseSync(dbPath);
    try {
      expect(() =>
        raw.exec(
          `INSERT INTO team_messages (team_id, sender, text, kind, created_at)
           VALUES ('${team.id}', 'x', 'hi', 'shout', '2026-11-13T10:00:00.000Z')`,
        ),
      ).toThrow(/CHECK/i);
    } finally {
      raw.close();
    }
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('team_timers CRUD：once/cron 参数口径、到期扫描、推进与终结、删除', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-timers-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { team } = seedTeam(storage, ctx.workspaceDir);
    const fireAt = new Date(clock.nowMs() + 60_000).toISOString();
    const once = storage.createTeamTimer({
      teamId: team.id,
      targetMemberId: 'worker-1',
      kind: 'once',
      durationSeconds: 60,
      timerCondition: 'any',
      nextFireAt: fireAt,
    });
    assert.equal(once.kind, 'once');
    assert.equal(once.firedCount, 0);
    assert.equal(once.isDaemon, false);
    assert.equal(once.timerCondition, 'any');
    const cron = storage.createTeamTimer({
      teamId: team.id,
      kind: 'cron',
      cronExpr: '*/5 * * * *',
      maxIterations: 3,
      isDaemon: true,
      exactTiming: true,
      nextFireAt: fireAt,
    });
    assert.equal(cron.maxIterations, 3);
    assert.equal(cron.isDaemon, true);
    assert.equal(cron.exactTiming, true);

    // 参数口径：once 必带正整数秒、cron 必带 5 段表达式，互不串门。
    expect(() =>
      storage!.createTeamTimer({ teamId: team.id, kind: 'once', nextFireAt: fireAt }),
    ).toThrow(/durationSeconds/);
    expect(() =>
      storage!.createTeamTimer({
        teamId: team.id,
        kind: 'once',
        durationSeconds: 0,
        nextFireAt: fireAt,
      }),
    ).toThrow(/durationSeconds/);
    expect(() =>
      storage!.createTeamTimer({ teamId: team.id, kind: 'cron', cronExpr: '* * *', nextFireAt: fireAt }),
    ).toThrow(/cronExpr/);
    expect(() =>
      storage!.createTeamTimer({
        teamId: team.id,
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        durationSeconds: 60,
        nextFireAt: fireAt,
      }),
    ).toThrow(/durationSeconds/);
    expect(() =>
      storage!.createTeamTimer({
        teamId: team.id,
        kind: 'cron',
        cronExpr: '*/5 * * * *',
        maxIterations: -1,
        nextFireAt: fireAt,
      }),
    ).toThrow(/maxIterations/);

    // 到期扫描：now 之前没到点，推进时钟后两条都命中。
    assert.equal(storage.listDueTeamTimers(clock.nowIso()).length, 0);
    clock.advanceMs(61_000);
    const due = storage.listDueTeamTimers(clock.nowIso());
    assert.deepEqual(new Set(due.map((t) => t.id)), new Set([once.id, cron.id]));

    // 触发推进：once 终结（nextFireAt=null 不再命中）；cron 记次并排下一轮。
    storage.updateTeamTimer(once.id, { nextFireAt: null, firedCount: 1 });
    const nextCronFire = new Date(clock.nowMs() + 300_000).toISOString();
    const advanced = storage.updateTeamTimer(cron.id, { nextFireAt: nextCronFire, firedCount: 1 });
    assert.equal(advanced.firedCount, 1);
    assert.equal(storage.getTeamTimer(once.id)?.nextFireAt, null);
    assert.deepEqual(
      storage.listDueTeamTimers(clock.nowIso()).map((t) => t.id),
      [],
      '终结与未到期定时器都不该命中',
    );
    assert.equal(storage.listTeamTimers(team.id).length, 2);
    assert.equal(storage.deleteTeamTimer(once.id), true);
    assert.equal(storage.deleteTeamTimer(once.id), false);
    assert.equal(storage.getTeamTimer(once.id), null);
    assert.equal(storage.listTeamTimers(team.id).length, 1);

    // 表级 CHECK 兜底。
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const raw = new DatabaseSync(dbPath);
    try {
      expect(() =>
        raw.exec(
          `INSERT INTO team_timers (id, team_id, kind, created_at)
           VALUES ('tt_bad', '${team.id}', 'interval', '2026-11-13T10:00:00.000Z')`,
        ),
      ).toThrow(/CHECK/i);
    } finally {
      raw.close();
    }
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('team_templates CRUD：新建/更新/归档/取消归档，成员 JSON 往返，重名成员拒绝', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-templates-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const members: TeamTemplateMember[] = [
      {
        name: 'worker',
        role: 'executor',
        modelId: 'deepseek-chat',
        enableWrite: true,
        enableMcp: false,
        enableSubagent: false,
        workspaceMode: 'share',
        brief: '负责实现',
      },
      {
        name: 'reviewer',
        role: 'verifier',
        modelId: null,
        enableWrite: false,
        enableMcp: false,
        enableSubagent: false,
        workspaceMode: 'inherit',
        brief: null,
      },
    ];
    const saved = storage.saveTeamTemplate({ name: '标准小队', members, defaultReadonly: true });
    assert.equal(saved.name, '标准小队');
    assert.equal(saved.defaultReadonly, true);
    assert.deepEqual(saved.members, members, '成员 JSON 必须无损往返');
    assert.equal(saved.archivedAt, null);

    // 更新：改名/改成员，创建时间不变；修订号必须递增。
    clock.advanceMs(1000);
    const firstRevision = saved.revision ?? 1;
    const updated = storage.saveTeamTemplate({
      id: saved.id,
      expectedRevision: firstRevision,
      name: '标准小队 v2',
      members: [members[0]!],
    });
    assert.equal(updated.id, saved.id);
    assert.equal(updated.name, '标准小队 v2');
    assert.equal(updated.members.length, 1);
    assert.equal(updated.createdAt, saved.createdAt);
    assert.equal(updated.defaultReadonly, false);
    assert.equal(updated.revision, firstRevision + 1, '每次保存修订号 +1');

    // 乐观锁：拿旧版本号保存必须被拒（别人改过了），且错误可识别、可恢复。
    let conflict: unknown = null;
    try {
      storage.saveTeamTemplate({
        id: saved.id,
        expectedRevision: firstRevision,
        name: '被别人覆盖的名字',
        members: [members[0]!],
      });
    } catch (err) {
      conflict = err;
    }
    assert.ok(conflict instanceof Error);
    assert.match(conflict.message, /已被改动/);
    assert.equal((conflict as { detail?: string }).detail, 'team_revision_conflict');
    // 成对断言：被拒之后库里的名字确实没变——「拒绝」与「没写进去」必须同时成立。
    assert.equal(storage.getTeamTemplate(saved.id)?.name, '标准小队 v2');

    // 不带修订号保存同样拒绝：静默覆盖不允许存在。
    expect(() =>
      storage!.saveTeamTemplate({ id: saved.id, name: '无版本号', members: [members[0]!] }),
    ).toThrow(/必须带上你看到的修订号/);
    assert.equal(storage.getTeamTemplate(saved.id)?.name, '标准小队 v2');

    // 归档：默认列表隐藏，含归档可见；取消归档回来。
    const archived = storage.archiveTeamTemplate(saved.id);
    assert.ok(archived.archivedAt);
    assert.equal(storage.listTeamTemplates().length, 0);
    assert.equal(storage.listTeamTemplates(true).length, 1);
    assert.equal(storage.archiveTeamTemplate(saved.id, false).archivedAt, null);
    assert.equal(storage.listTeamTemplates().length, 1);

    // 校验：空名 / 成员重名 / 非法角色 / 不存在的模板。
    expect(() => storage!.saveTeamTemplate({ name: ' ', members: [] })).toThrow();
    expect(() =>
      storage!.saveTeamTemplate({ name: '重复', members: [members[0]!, members[0]!] }),
    ).toThrow(/重复/);
    expect(() =>
      storage!.saveTeamTemplate({
        name: '坏角色',
        members: [{ ...members[0]!, role: 'boss' as never }],
      }),
    ).toThrow(/角色/);
    expect(() =>
      storage!.saveTeamTemplate({ id: 'tpl_missing', name: 'x', members: [] }),
    ).toThrow();
    expect(() => storage!.archiveTeamTemplate('tpl_missing')).toThrow();
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('team_views：宿主代写 upsert、坏 JSON 拒写保最后完好版、64KB 上限', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-views-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { team } = seedTeam(storage, ctx.workspaceDir);
    assert.equal(storage.getTeamView(team.id), null);
    const goodJson = JSON.stringify({ headline: '一切顺利', phase: 'implementing' });
    const first = storage.saveTeamView({
      teamId: team.id,
      viewJson: goodJson,
      viewHtml: '<p>总览</p>',
      prefsMd: '偏好：简洁',
      asOfSeq: 7,
    });
    assert.equal(first.asOfSeq, 7);
    assert.equal(first.viewJson, goodJson);

    // 增量重写：未给的字段保持原值。
    const second = storage.saveTeamView({ teamId: team.id, asOfSeq: 12 });
    assert.equal(second.asOfSeq, 12);
    assert.equal(second.viewJson, goodJson);
    assert.equal(second.prefsMd, '偏好：简洁');

    // 坏 JSON：拒写，最后完好版原样保留。
    expect(() => storage!.saveTeamView({ teamId: team.id, viewJson: '{broken' })).toThrow(/JSON/);
    assert.equal(storage.getTeamView(team.id)?.viewJson, goodJson);

    // 64KB 上限：JSON 与 HTML 都拦。
    const bigJson = JSON.stringify({ pad: 'x'.repeat(64 * 1024) });
    expect(() => storage!.saveTeamView({ teamId: team.id, viewJson: bigJson })).toThrow(/65536/);
    expect(() =>
      storage!.saveTeamView({ teamId: team.id, viewHtml: `<p>${'x'.repeat(64 * 1024)}</p>` }),
    ).toThrow(/65536/);
    assert.equal(storage.getTeamView(team.id)?.viewJson, goodJson);

    // 清空为 null 合法。
    const cleared = storage.saveTeamView({ teamId: team.id, viewHtml: null });
    assert.equal(cleared.viewHtml, null);
    assert.equal(cleared.viewJson, goodJson);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('保存的队伍和档案可以跨项目共用，逐个移除项目不会把空范围变成全局', () => {
  const ctx = createIsolatedTestContext('jiushililu-collaboration-scope-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true });
  try {
    const first = storage.createProject({ name: '甲', rootPath: ctx.workspaceDir });
    const secondRoot = path.join(ctx.workspaceDir, 'second');
    fs.mkdirSync(secondRoot);
    const second = storage.createProject({ name: '乙', rootPath: secondRoot });
    const scope = { kind: 'projects', projectIds: [first.id, second.id] } as const;
    const selected = { kind: scope.kind, projectIds: [...scope.projectIds] };
    const roster = storage.saveTeamTemplate({ name: '两项目', scope: selected, members: [] });
    const global = storage.saveTeamTemplate({ name: '全局', members: [] });
    expect(storage.getTeamTemplate(roster.id)?.scope).toEqual(selected);
    expect(storage.getTeamTemplate(global.id)?.scope).toEqual({ kind: 'global' });
    const asset = storage.saveCollaborationProfile({
      slug: 'editor',
      sourceScope: 'project',
      workspaceRoot: ctx.workspaceDir,
      scope: selected,
    });
    storage.removeProject(first.id);
    expect(storage.getTeamTemplate(roster.id)?.scope).toEqual({ kind: 'projects', projectIds: [second.id] });
    expect(storage.listCollaborationProfiles().find((item) => item.id === asset.id)?.scope)
      .toEqual({ kind: 'projects', projectIds: [second.id] });
    storage.removeProject(second.id);
    expect(storage.getTeamTemplate(global.id)?.scope).toEqual({ kind: 'global' });
    expect(storage.getTeamTemplate(roster.id)?.scope).toEqual({ kind: 'projects', projectIds: [] });
    expect(storage.listCollaborationProfiles().find((item) => item.id === asset.id)?.scope)
      .toEqual({ kind: 'projects', projectIds: [] });
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('v19 先留完整旧库，失败事务不改变 v18 的队伍和会话，修复后可再次迁移', () => {
  const ctx = createIsolatedTestContext('jiushililu-v19-rollback-');
  const clock = new MutableClock();
  const options = { dataDir: ctx.dataDir, requireTestMarker: true, clock };
  const seed = new SqliteStorage(options);
  const session = seed.createSession({ workspaceRoot: ctx.workspaceDir, title: '旧会话' });
  const roster = seed.saveTeamTemplate({ name: '旧队', members: [] });
  const dbPath = seed.getStorageMeta().dbPath;
  seed.close();
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      DROP TABLE collaboration_starts;
      DROP TABLE collaboration_profiles;
      ALTER TABLE team_members DROP COLUMN collaboration_json;
      ALTER TABLE team_templates DROP COLUMN scope_json;
      ALTER TABLE team_templates DROP COLUMN revision;
      DROP INDEX IF EXISTS idx_messages_request;
      ALTER TABLE messages DROP COLUMN request_id;
      DELETE FROM schema_migrations WHERE version IN (19, 20, 21, 22);
      CREATE TRIGGER fail_collaboration_version BEFORE INSERT ON schema_migrations
      WHEN NEW.version = 19 BEGIN SELECT RAISE(ABORT, 'isolated-v19-failure'); END;
    `);
    legacy.close();
    expect(() => new SqliteStorage(options)).toThrow('isolated-v19-failure');
    const inspect = (db: DatabaseSync) => ({
      version: db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version,
      session: db.prepare('SELECT title FROM sessions WHERE id = ?').get(session.id)?.title,
      name: db.prepare('SELECT name FROM team_templates WHERE id = ?').get(roster.id)?.name,
      integrity: db.prepare('PRAGMA integrity_check').get()?.integrity_check,
      catalog: db.prepare("SELECT name FROM sqlite_master WHERE name = 'collaboration_profiles'").get(),
    });
    const before = { version: 18, session: '旧会话', name: '旧队', integrity: 'ok', catalog: undefined };
    expect(queryDb(dbPath, inspect)).toEqual(before);
    const backups = fs.readdirSync(ctx.dataDir).filter((item) => item.includes('.bak-pre-v22-'));
    expect(backups).toHaveLength(1);
    expect(queryDb(path.join(ctx.dataDir, backups[0]!), inspect)).toEqual(before);
    const repaired = new DatabaseSync(dbPath);
    repaired.exec('DROP TRIGGER fail_collaboration_version');
    repaired.close();
    const migrated = new SqliteStorage(options);
    try {
      expect(migrated.getStorageMeta().schemaVersion).toBe(22);
      expect(migrated.getTeamTemplate(roster.id)?.scope).toEqual({ kind: 'global' });
      expect(migrated.getSession(session.id)?.title).toBe('旧会话');
    } finally { migrated.close(); }
  } finally { ctx.cleanup(); }
});

test('team_channels：默认 main 随建队、建频道/重名拒绝/可见成员往返', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-channels-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { team } = seedTeam(storage, ctx.workspaceDir);
    const channels = storage.listTeamChannels(team.id);
    assert.equal(channels.length, 1);
    assert.equal(channels[0]!.name, 'main');
    assert.deepEqual(channels[0]!.members, [], '空数组=全队可见');
    const dev = storage.createTeamChannel({
      teamId: team.id,
      name: 'dev',
      members: ['worker-1'],
      createdBy: 'coordinator',
    });
    assert.deepEqual(dev.members, ['worker-1']);
    expect(() =>
      storage!.createTeamChannel({ teamId: team.id, name: 'dev', createdBy: 'coordinator' }),
    ).toThrow(/已存在/);
    expect(() =>
      storage!.createTeamChannel({ teamId: team.id, name: '  ', createdBy: 'coordinator' }),
    ).toThrow();
    assert.equal(storage.listTeamChannels(team.id).length, 2);

    // 改可见集（切片 7 频道条编辑）：主键与 created_by/created_at 不动，成员名按花名册校验。
    const before = storage.listTeamChannels(team.id).find((c) => c.name === 'dev')!;
    const narrowed = storage.updateTeamChannel({ teamId: team.id, name: 'dev', members: ['worker-1'] });
    assert.deepEqual(narrowed.members, ['worker-1']);
    assert.equal(narrowed.createdBy, before.createdBy, 'createdBy 不得因改可见集而变化');
    assert.equal(narrowed.createdAt, before.createdAt, 'createdAt 不得因改可见集而变化');
    // 去重 + 去空白；空数组回到「全队可见」。
    assert.deepEqual(
      storage.updateTeamChannel({ teamId: team.id, name: 'dev', members: ['worker-1', ' worker-1 '] }).members,
      ['worker-1'],
    );
    assert.deepEqual(storage.updateTeamChannel({ teamId: team.id, name: 'dev', members: [] }).members, []);
    // 花名册外的名字整笔拒绝（不静默少放人）；频道不存在也拒。
    expect(() =>
      storage!.updateTeamChannel({ teamId: team.id, name: 'dev', members: ['ghost-member'] }),
    ).toThrow(/花名册/);
    expect(() =>
      storage!.updateTeamChannel({ teamId: team.id, name: 'no-such-channel', members: [] }),
    ).toThrow();
    assert.deepEqual(
      storage.listTeamChannels(team.id).find((c) => c.name === 'dev')!.members,
      [],
      '被拒的改动不得落库',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

/**
 * board #298 P2①：listPendingApprovalAudits 专用查询只取 pending 行。
 * 宿主聚合成员待决审批用它，避免每 10s 拉全历史审计行。不动表结构。
 */
test('listPendingApprovalAudits：只取 pending，已决/超时/跨会话行都不混入', () => {
  const ctx = createIsolatedTestContext('jiushililu-pending-audits-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const session = storage.createSession({ title: '审批会话', workspaceRoot: ctx.workspaceDir });
    const turn = storage.createTurn({ id: 'turn_pa', sessionId: session.id, providerId: null, modelId: null });
    const base = {
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_pa',
      actionDigest: 'digest_pa',
      toolName: 'write_file',
      actionType: 'write' as const,
      normalizedPath: 'a.txt',
      summary: '写 a.txt',
      decidedByProcessId: 'proc_pa',
      reason: null,
      auditOnly: true as const,
      requestedAt: '2026-11-13T10:00:00.000Z',
      decidedAt: null,
    };
    storage.recordApprovalAudit({ ...base, id: 'aud_pending', approvalId: 'ap_pending', decision: 'pending' });
    storage.recordApprovalAudit({
      ...base, id: 'aud_approved', approvalId: 'ap_approved', decision: 'approved', decidedAt: '2026-11-13T10:00:01.000Z',
    });
    storage.recordApprovalAudit({
      ...base, id: 'aud_timedout', approvalId: 'ap_timedout', decision: 'timedOut', decidedAt: '2026-11-13T10:00:02.000Z',
    });
    // 另一会话的 pending 不应混入。
    const other = storage.createSession({ title: '另一会话', workspaceRoot: ctx.workspaceDir });
    const otherTurn = storage.createTurn({ id: 'turn_pb', sessionId: other.id, providerId: null, modelId: null });
    storage.recordApprovalAudit({
      ...base, sessionId: other.id, turnId: otherTurn.id, id: 'aud_other', approvalId: 'ap_other', decision: 'pending',
    });

    const pending = storage.listPendingApprovalAudits(session.id);
    assert.deepEqual(pending.map((a) => a.approvalId), ['ap_pending'], '只取本会话 pending');
    assert.equal(storage.listApprovalAudits(session.id).length, 3, '全量查询仍含已决行（不破坏既有口径）');
    assert.deepEqual(storage.listPendingApprovalAudits(other.id).map((a) => a.approvalId), ['ap_other']);
    assert.deepEqual(storage.listPendingApprovalAudits('sess_none'), []);

    // 作答后该 pending 行消失。
    storage.updateApprovalAuditDecision({
      approvalId: 'ap_pending', decision: 'approved', decidedByProcessId: 'proc_pa', reason: null, decidedAt: '2026-11-13T10:00:03.000Z',
    });
    assert.deepEqual(storage.listPendingApprovalAudits(session.id), []);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('级联口径：解散归档不删数据；删协调会话级联清队（与 11 张子表同一外键语义）', () => {
  const ctx = createIsolatedTestContext('jiushililu-v16-cascade-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { team, coordinator } = seedTeam(storage, ctx.workspaceDir);
    storage.appendTeamMessage({ teamId: team.id, sender: 'coordinator', text: '留痕' });
    storage.archiveTeam(team.id);
    assert.equal(storage.listTeamMembers(team.id).length, 2, '归档不删花名册');
    assert.equal(storage.readTeamMessages(team.id).length, 1, '归档不删留言');

    // 永久删除协调会话：teams 及 team_* 子表随 CASCADE 清理（外键零违规）。
    // 注意：sessions.parent_session_id 无外键（v6 先例，侧边会话同口径），成员会话行本体不随删，
    // 由团队服务层负责收敛；这里只验证 team_* 表的级联与外键完整性。
    storage.deleteSession(coordinator.id, true);
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    for (const table of TEAM_TABLES.filter((t) => t !== 'team_templates')) {
      assert.equal(tableCount(dbPath, table), 0, `${table} 应随协调会话级联清理`);
    }
    const violations = queryDb(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all());
    assert.equal(violations.length, 0);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('成员/子代理继承模型优先承接父会话最近有效轮次，不被较新保存的其它供应商抢占', () => {
  const ctx = createIsolatedTestContext('jiushililu-parent-turn-model-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    storage.saveProviderConfig({
      id: 'local-mock',
      name: '本地Mock',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:4001/v1',
      defaultModelId: 'mock-a',
      models: ['mock-a', 'mock-b'],
    });
    clock.advanceMs(1000);
    // 后保存一个 updated_at 更新的供应商（在 listProviderConfigs() 中排第一位）。
    storage.saveProviderConfig({
      id: 'cloud-nokey',
      name: '无Key云端',
      protocol: 'openai-compatible',
      baseUrl: 'https://nokey.invalid/v1',
      defaultModelId: 'ghost-1',
      models: ['ghost-1'],
    });

    // 主会话行 providerId 保持 null（与前端首轮发送一致），只在 turns 记录真实用过的模型。
    const coordinator = storage.createSession({
      title: '按轮次选模的主会话',
      workspaceRoot: ctx.workspaceDir,
    });
    assert.equal(coordinator.providerId, null);
    storage.createTurn({
      id: 'turn_parent_1',
      sessionId: coordinator.id,
      providerId: 'local-mock',
      modelId: 'mock-a',
    });

    const memberSession = storage.createSession({
      title: '继承轮次的成员',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: coordinator.id,
    });
    assert.equal(memberSession.providerId, 'local-mock', '成员会话必须承接父会话最近轮次供应商');
    assert.equal(memberSession.modelId, 'mock-a', '成员会话必须承接父会话最近轮次模型');

    const subagentSession = storage.createSession({
      title: '继承轮次的子代理',
      workspaceRoot: ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: coordinator.id,
    });
    assert.equal(subagentSession.providerId, 'local-mock', '子代理会话必须承接父会话最近轮次供应商');
    assert.equal(subagentSession.modelId, 'mock-a', '子代理会话必须承接父会话最近轮次模型');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
