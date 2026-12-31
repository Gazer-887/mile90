import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import type { UsageRecord } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function queryDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function snapshotTable(dbPath: string, table: string, orderBy: string): unknown[] {
  return queryDb(dbPath, (db) =>
    (db.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all() as Array<Record<string, unknown>>).map(
      (row) => JSON.parse(JSON.stringify(row)),
    ),
  );
}

function downgradeToV16(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN;');
    db.exec(`
      CREATE TABLE sessions_v16 (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        status TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        active_turn_id TEXT,
        draft_text TEXT NOT NULL DEFAULT '',
        draft_updated_at TEXT,
        kind TEXT NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'side', 'member')),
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
      INSERT INTO sessions_v16 SELECT * FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v16 RENAME TO sessions;
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_archived ON sessions(archived_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_section ON sessions(section_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at);
    `);
    db.exec('DROP TABLE IF EXISTS subagent_runs;');
    db.exec('DELETE FROM schema_migrations WHERE version >= 17;');
    db.exec('COMMIT;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

function seedV16Data(storage: SqliteStorage, workspaceDir: string): { mainId: string; teamId: string } {
  const main = storage.createSession({ title: '主会话', workspaceRoot: workspaceDir, permissionMode: 'ask' });
  const turn = storage.createTurn({ id: 'turn_1', sessionId: main.id, providerId: null, modelId: null });
  storage.upsertMessage({
    id: 'msg_1',
    sessionId: main.id,
    turnId: turn.id,
    role: 'user',
    content: 'v16 原有消息',
    status: 'completed',
  });
  const team = storage.createTeam({ coordinatorSessionId: main.id, title: '存量团队' });
  const memberSess = storage.createSession({
    title: '成员会话',
    workspaceRoot: workspaceDir,
    kind: 'member',
    parentSessionId: main.id,
  });
  storage.createTeamMember({
    teamId: team.id,
    name: 'worker',
    role: 'executor',
    sessionId: memberSess.id,
    workspacePath: workspaceDir,
  });
  return { mainId: main.id, teamId: team.id };
}

test('v17 迁移专项：v16 升级到 v17 保留全部存量数据、自动生成 pre-v21 备份、扩展 kind CHECK 与 subagent_runs', () => {
  const ctx = createIsolatedTestContext('jsll-v17-migrate-');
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
    const { mainId, teamId } = seedV16Data(storage, ctx.workspaceDir);
    storage.close();
    storage = null;

    downgradeToV16(dbPath);
    const verBefore = queryDb(
      dbPath,
      (db) => (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v,
    );
    assert.equal(verBefore, 16);

    const sessionsBefore = snapshotTable(dbPath, 'sessions', 'id');
    const messagesBefore = snapshotTable(dbPath, 'messages', 'id');
    const teamsBefore = snapshotTable(dbPath, 'teams', 'id');

    clock.advanceMs(1000);
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);

    assert.deepEqual(snapshotTable(dbPath, 'sessions', 'id'), sessionsBefore);
    assert.deepEqual(snapshotTable(dbPath, 'messages', 'id'), messagesBefore);
    assert.deepEqual(snapshotTable(dbPath, 'teams', 'id'), teamsBefore);
    assert.equal(storage.getTeam(teamId)?.title, '存量团队');

    const violations = queryDb(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all());
    assert.equal(violations.length, 0);

    const ddl = queryDb(
      dbPath,
      (db) =>
        (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'").get() as { sql: string })
          .sql,
    );
    assert.ok(ddl.includes("'subagent'"));

    const subagentTable = queryDb(dbPath, (db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='subagent_runs'").get(),
    );
    assert.ok(subagentTable);

    const backups = fs
      .readdirSync(ctx.dataDir)
      .filter((name) => name.includes('.bak-pre-v22-') && !name.endsWith('-wal') && !name.endsWith('-shm'));
    assert.equal(backups.length, 1);

    // 验证新库可以创建 kind='subagent' 会话与 subagent_runs
    const child = storage.createSession({
      title: '子代理会话',
      workspaceRoot: ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: mainId,
    });
    assert.equal(child.kind, 'subagent');
    assert.equal(storage.listSessions().some((s) => s.id === child.id), false, 'subagent 不得进左栏列表');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('v17 迁移失败路径：悬空外键触发 ROLLBACK，库停留在 v16 且无 subagent_runs 残留', () => {
  const ctx = createIsolatedTestContext('jsll-v17-rollback-');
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
    seedV16Data(storage, ctx.workspaceDir);
    storage.close();
    storage = null;
    downgradeToV16(dbPath);

    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF;');
    raw.exec(
      `INSERT INTO turns (id, session_id, seq, status, started_at)
       VALUES ('turn_ghost_17', 'sess_missing_17', 1, 'completed', '2026-11-13T10:00:00.000Z')`,
    );
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    raw.close();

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

    const versionAfter = queryDb(
      dbPath,
      (db) => (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v,
    );
    assert.equal(versionAfter, 16);
    const subagentTable = queryDb(dbPath, (db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='subagent_runs'").get(),
    );
    assert.equal(subagentTable, undefined);

    // 清掉悬空行后重开能顺利升到最新（v17 -> v18）
    const fix = new DatabaseSync(dbPath);
    fix.exec("DELETE FROM turns WHERE id = 'turn_ghost_17';");
    fix.close();
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage.getStorageMeta().schemaVersion, 22);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('kind=subagent 权限继承、setPermissionMode 同事务同步、subagent_runs CRUD 与真实 token 聚合', () => {
  const ctx = createIsolatedTestContext('jsll-subagent-crud-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const project = storage.createProject({ name: 'P1', rootPath: ctx.workspaceDir });
    const main = storage.createSession({
      projectId: project.id,
      title: '主会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const side = storage.createSession({
      kind: 'side',
      parentSessionId: main.id,
      title: '侧边',
      workspaceRoot: ctx.workspaceDir,
    });

    // 强制 parent.kind === 'main'
    expect(() =>
      storage!.createSession({
        title: '非法子代理',
        workspaceRoot: ctx.workspaceDir,
        kind: 'subagent',
        parentSessionId: side.id,
      }),
    ).toThrow(/主会话/);

    const child1 = storage.createSession({
      title: '子代理1',
      workspaceRoot: ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: main.id,
    });
    const child2 = storage.createSession({
      title: '子代理2（已软删）',
      workspaceRoot: ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: main.id,
    });
    storage.deleteSession(child2.id, false);

    assert.equal(child1.projectId, project.id);
    assert.equal(child1.permissionMode, 'ask');
    assert.equal(child1.workspaceRoot, path.resolve(ctx.workspaceDir));

    // setPermissionMode 同事务同步未关闭 subagent 子会话权限
    storage.setPermissionMode(main.id, 'full');
    assert.equal(storage.getSession(main.id)?.permissionMode, 'full');
    assert.equal(storage.getSession(child1.id)?.permissionMode, 'full');
    assert.equal(storage.getSession(child2.id)?.permissionMode, 'ask', '已软删子会话不参与同步');

    // subagent_runs CRUD + 多次复用同一 childSessionId 时 usage 不重复计算
    const run1 = storage.createSubagentRun({
      parentSessionId: main.id,
      childSessionId: child1.id,
      tier: 'persistent',
      agentSlug: 'reviewer',
      agentName: '代码审查专员',
      taskSummary: '第一轮审查',
      status: 'done',
    });
    clock.advanceMs(1000);
    const run2 = storage.createSubagentRun({
      parentSessionId: main.id,
      childSessionId: child1.id,
      tier: 'persistent',
      agentSlug: 'reviewer',
      agentName: '代码审查专员',
      taskSummary: '第二轮续聊',
      status: 'running',
    });

    assert.equal(storage.getSubagentRun(run1.id)?.taskSummary, '第一轮审查');
    assert.equal(storage.getSubagentRunByChildSession(child1.id)?.id, run2.id);
    assert.equal(storage.listSubagentRuns(main.id).length, 2);

    const updated = storage.updateSubagentRun(run2.id, { status: 'done', suggestPromote: false });
    assert.equal(updated.status, 'done');

    const turn = storage.createTurn({
      id: 'turn_sub_1',
      sessionId: child1.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const usageRec: UsageRecord = {
      id: 'usage_sub_1',
      callId: 'call_sub_1',
      sessionId: child1.id,
      turnId: turn.id,
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 500,
      uncachedInputTokens: 200,
      outputTokens: 120,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
      reasoningTokens: 10,
      totalTokens: 620,
      cacheInclusion: 'inclusive',
      outputDurationMs: 100,
      totalDurationMs: 200,
      contextInputTokens: 500,
      contextWindowTokens: 64000,
      createdAt: clock.nowIso(),
    };
    storage.upsertUsageRecord(usageRec);

    const usageSummary = storage.getSubagentUsage(main.id);
    assert.equal(usageSummary.items.length, 1, '同 childSessionId 多次续聊应去重计费');
    assert.equal(usageSummary.items[0]!.runId, run2.id);
    assert.equal(usageSummary.items[0]!.inputTokens, 500);
    assert.equal(usageSummary.items[0]!.outputTokens, 120);
    assert.equal(usageSummary.items[0]!.totalTokens, 620);
    assert.equal(usageSummary.total.totalTokens, 620);
    assert.equal(usageSummary.total.callCount, 1);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('AgentProfileStore：两档 .md YAML frontmatter 读写、无 BOM UTF-8、slug 防穿越、项目级覆盖全局级', () => {
  const ctx = createIsolatedTestContext('jsll-profile-store-');
  const clock = new MutableClock();
  try {
    const store = new AgentProfileStore({ dataDir: ctx.dataDir, clock });

    // 路径穿越与非法 slug 必须被拒
    expect(() =>
      store.saveProfile({
        slug: '../escape',
        name: '坏',
        description: '坏',
        systemPrompt: '坏',
        scope: 'global',
      }),
    ).toThrow(/非法子智能体 slug/);
    expect(() =>
      store.saveProfile({
        slug: 'BadSlug',
        name: '坏',
        description: '坏',
        systemPrompt: '坏',
        scope: 'global',
      }),
    ).toThrow(/非法子智能体 slug/);

    // 保存全局画像
    const globalSaved = store.saveProfile({
      slug: 'code-reviewer',
      name: '代码审查: 全局版',
      description: '全局代码审查：核查边界与 "安全"',
      systemPrompt: '你是全局代码审查员。\n请逐条核对边界。',
      scope: 'global',
      modelId: 'deepseek-reasoner',
      enableWrite: false,
      enableMcp: false,
      workspaceMode: 'inherit',
      autoMatch: true,
      relationMode: 'independent',
    });

    assert.equal(
      globalSaved.filePath,
      path.join(ctx.dataDir, 'agents', 'code-reviewer.md'),
    );
    // 验证纯净 UTF-8 无 BOM
    const rawBytes = fs.readFileSync(globalSaved.filePath);
    assert.notDeepEqual([...rawBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    // 保存项目级同 slug 画像 -> 覆盖全局级
    const projectSaved = store.saveProfile({
      slug: 'code-reviewer',
      name: '代码审查: 项目版',
      description: '项目级代码审查专员',
      systemPrompt: '仅审查当前项目 src/ 目录。',
      scope: 'project',
      workspaceRoot: ctx.workspaceDir,
      modelId: null,
      enableWrite: true,
      enableMcp: true,
      workspaceMode: 'share',
      autoMatch: false,
      relationMode: 'team',
    });

    assert.equal(
      projectSaved.filePath,
      path.join(ctx.workspaceDir, '.jiushililu', 'agents', 'code-reviewer.md'),
    );

    const effective = store.listProfiles(ctx.workspaceDir);
    assert.equal(effective.length, 1);
    assert.equal(effective[0]!.scope, 'project');
    assert.equal(effective[0]!.name, '代码审查: 项目版');
    assert.equal(effective[0]!.enableWrite, true);
    assert.equal(effective[0]!.enableMcp, true);
    assert.equal(effective[0]!.workspaceMode, 'share');
    assert.equal(effective[0]!.autoMatch, false);
    assert.equal(effective[0]!.relationMode, 'team');

    // 删除项目级覆盖后，自动回退到全局级
    const delRes = store.deleteProfile({
      slug: 'code-reviewer',
      scope: 'project',
      workspaceRoot: ctx.workspaceDir,
    });
    assert.equal(delRes.deleted, true);

    const afterDelete = store.listProfiles(ctx.workspaceDir);
    assert.equal(afterDelete.length, 1);
    assert.equal(afterDelete[0]!.scope, 'global');
    assert.equal(afterDelete[0]!.modelId, 'deepseek-reasoner');
  } finally {
    ctx.cleanup();
  }
});
