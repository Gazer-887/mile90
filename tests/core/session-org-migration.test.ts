import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/** 只读打开库查断言：不给产品代码加测试专用方法。 */
function queryDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}


/**
 * 迁移 v14 · 会话组织与软删（2026-11-19）。
 *
 * 这个迁移做了四件事，每一件都必须单独验证：
 * ① sessions 加 5 个新列（archived_at/pinned_at/starred_at/section_id/deleted_at）
 * ② 新建 session_sections 表
 * ③ 存量会话在新列上保持 NULL（不被误标为已归档/已删除）
 * ④ 重复打开幂等（不重复执行、不重复插 schema_migrations）
 *
 * 做法：先用 SqliteStorage 建好最新库，再把 schema_migrations 回退到 v13、
 * 删掉新列与新表——比手写全部旧 DDL 可靠（旧的建表语句有十几张表）。
 */
test('v13 旧库迁到 v14：补齐 5 个组织/软删列，存量会话不被误标', () => {
  const ctx = createIsolatedTestContext('jiushililu-v14-migrate-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');

    // 第一步：用当前代码建一个完整库，写入一条会话
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const session = storage.createSession({
      title: '存量会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);
    storage.close();
    storage = null;

    // 第二步：把库"降级"回 v13 的样子（删新列与新表，版本号退回 13）
    const legacy = new DatabaseSync(dbPath);
    // 先删索引再删列：SQLite 的 DROP COLUMN 会因为索引仍引用该列而失败。
    legacy.exec('DROP INDEX IF EXISTS idx_sessions_archived;');
    legacy.exec('DROP INDEX IF EXISTS idx_sessions_section;');
    legacy.exec('DROP INDEX IF EXISTS idx_sessions_deleted;');
    for (const col of ['archived_at', 'pinned_at', 'starred_at', 'section_id', 'deleted_at']) {
      legacy.exec(`ALTER TABLE sessions DROP COLUMN ${col};`);
    }
    legacy.exec('DROP TABLE IF EXISTS session_sections;');
    legacy.exec('DELETE FROM schema_migrations WHERE version >= 14;');
    const versionBefore = (
      legacy.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }
    ).v;
    assert.equal(versionBefore, 13, '前置条件：库必须是 v13');
    legacy.close();

    // 第三步：重新打开触发迁移
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22, '迁移后版本必须是最新（22）');

    // ④ 新列存在且存量会话全为 NULL（不被误标为已归档/已删除）
    const row = queryDb(dbPath, (db) =>
      db
        .prepare('SELECT archived_at, pinned_at, starred_at, section_id, deleted_at FROM sessions WHERE id = ?')
        .get(session.id),
    ) as Record<string, unknown>;
    assert.ok(row, '存量会话必须还在');
    for (const key of ['archived_at', 'pinned_at', 'starred_at', 'section_id', 'deleted_at']) {
      assert.equal(row[key], null, `存量会话的 ${key} 必须为 NULL（不能被误标）`);
    }

    // 新表存在
    const sectionsTable = queryDb(dbPath, (db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_sections'").get(),
    );
    assert.ok(sectionsTable, 'session_sections 表必须已建');

    // 迁移记录只有一条 v14
    const v14Count = (
      queryDb(dbPath, (db) =>
        db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 14').get(),
      ) as { n: number }
    ).n;
    assert.equal(v14Count, 1, 'v14 迁移记录必须恰好一条');
    storage.close();
    storage = null;

    // 第四步：再开一次，验证幂等（不重复执行、不重复记录）
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);
    const v14After = (
      queryDb(dbPath, (db) =>
        db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 14').get(),
      ) as { n: number }
    ).n;
    assert.equal(v14After, 1, '重复打开不应重复记录 v14');
    // 索引也在
    const indexes = queryDb(dbPath, (db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_sessions_%'").all(),
    ) as Array<{ name: string }>;
    const names = indexes.map((i) => i.name);
    assert.ok(names.includes('idx_sessions_archived'), '归档索引必须存在');
    assert.ok(names.includes('idx_sessions_section'), '分组索引必须存在');
    assert.ok(names.includes('idx_sessions_deleted'), '软删索引必须存在');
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
 * 软删的结构性理由：sessions 的子表全是 ON DELETE CASCADE。
 * 这条测试确认「外键确实是 CASCADE」——如果有人改成硬删，这里会先红。
 */
test('v14 前置事实：会话子表对 sessions 的外键都是 CASCADE（所以必须软删）', () => {
  const ctx = createIsolatedTestContext('jiushililu-v14-cascade-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const dbPath2 = path.join(ctx.dataDir, 'jiushililu.db');
    const tables = [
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
    ];
    for (const table of tables) {
      const fks = queryDb(dbPath2, (db) =>
        db.prepare(`PRAGMA foreign_key_list(${table})`).all(),
      ) as Array<{ table: string; on_delete: string }>;
      const toSessions = fks.filter((fk) => fk.table === 'sessions');
      assert.ok(toSessions.length > 0, `${table} 应该有指向 sessions 的外键`);
      assert.equal(
        toSessions[0]!.on_delete,
        'CASCADE',
        `${table} 对 sessions 的外键必须是 CASCADE——所以删会话只能软删，硬删会连带抹掉这张表的数据`,
      );
    }
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
