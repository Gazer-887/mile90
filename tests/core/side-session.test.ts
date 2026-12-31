import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

test('v5 旧库迁到 v6：补齐 kind/parent_session_id，存量会话默认主会话', () => {
  const ctx = createIsolatedTestContext('jiushililu-side-migrate-');
  const clock = new MutableClock();
  try {
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, '001_initial', '2026-11-13T00:00:00.000Z'),
        (2, '002_provider_configs_ext', '2026-11-13T00:00:00.000Z'),
        (3, '003_provider_model_options', '2026-11-13T00:00:00.000Z'),
        (4, '004_provider_faces_and_deepseek_convergence', '2026-11-13T00:00:00.000Z'),
        (5, '005_file_snapshots', '2026-11-13T00:00:00.000Z');
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        status TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        active_turn_id TEXT,
        draft_text TEXT NOT NULL DEFAULT '',
        draft_updated_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_sessions_project ON sessions(project_id, updated_at);
      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        provider_id TEXT,
        model_id TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        error_json TEXT,
        UNIQUE(session_id, seq),
        UNIQUE(session_id, id)
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        reasoning TEXT,
        reasoning_visible INTEGER NOT NULL DEFAULT 1,
        tool_call_id TEXT,
        tool_name TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE file_snapshots (
        change_id TEXT PRIMARY KEY,
        rel_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES
        ('proj_legacy', '旧项目', '${ctx.workspaceDir}', '2026-11-13T00:00:00.000Z', '2026-11-13T00:00:00.000Z');
      INSERT INTO sessions (
        id, project_id, title, workspace_root, status, permission_mode,
        active_turn_id, draft_text, draft_updated_at, created_at, updated_at
      ) VALUES (
        'sess_legacy', 'proj_legacy', '旧会话', '${ctx.workspaceDir}', 'idle', 'ask',
        NULL, '', NULL, '2026-11-13T00:00:00.000Z', '2026-11-13T00:00:00.000Z'
      );
    `);
    legacy.close();

    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      // 只钉「v6 已执行」，不钉总版本号：后续迁移还会往上加，v6 记录存在即可。
      assert.ok(storage.getStorageMeta().schemaVersion >= 6);
      const applied = new DatabaseSync(path.join(ctx.dataDir, 'jiushililu.db'), { readOnly: true });
      try {
        const row = applied
          .prepare('SELECT name FROM schema_migrations WHERE version = 6')
          .get() as { name?: string } | undefined;
        assert.equal(row?.name, '006_session_kind_and_parent');
      } finally {
        applied.close();
      }

      const migrated = storage.getSession('sess_legacy');
      assert.ok(migrated);
      assert.equal(migrated.kind, 'main');
      assert.equal(migrated.parentSessionId, null);

      // 存量行仍在主会话列表里，没有被迁移漏掉。
      assert.deepEqual(
        storage.listSessions().map((s) => s.id),
        ['sess_legacy'],
      );
      assert.deepEqual(storage.listSideSessions('sess_legacy'), []);
    } finally {
      storage.close();
    }

    // 重开不再重复执行 v6。
    const reopened = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      assert.ok(reopened.getStorageMeta().schemaVersion >= 6);
      assert.equal(reopened.getSession('sess_legacy')?.kind, 'main');
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('createSideSession 复制已完成前缀，保留父会话运行并默认只读', () => {
  const ctx = createIsolatedTestContext('jiushililu-side-create-');
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      const project = storage.createProject({ name: '侧边项目', rootPath: ctx.workspaceDir });
      const parent = storage.createSession({
        projectId: project.id,
        title: '主会话',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'smart',
      });
      assert.equal(parent.kind, 'main');
      assert.equal(parent.parentSessionId, null);

      const service = new SessionService({ storage, clock });
      assert.throws(() => service.createSideSession({ parentSessionId: parent.id }), /请输入要在/);
      assert.equal(storage.listSideSessions(parent.id).length, 0);
      const legacy = storage.createSession({ kind: 'side', parentSessionId: parent.id, workspaceRoot: parent.workspaceRoot });
      assert.equal(service.getSessionDetail(legacy.id)?.btwPrefixTurnSeq, undefined);
      assert.throws(() => service.setPermissionMode(legacy.id, 'full'), /仅供查看/);
      const done = storage.createTurn({ id: 'done', sessionId: parent.id, providerId: null, modelId: null });
      for (const [id, role, content] of [['history-q', 'user', '已完成提问'], ['history-a', 'assistant', '已完成答案']] as const) {
        storage.upsertMessage({ id, role, content, sessionId: parent.id, turnId: done.id, status: 'completed' });
      }
      storage.updateTurn(done.id, { status: 'completed', endedAt: clock.nowIso() });
      const active = storage.createTurn({ id: 'running', sessionId: parent.id, providerId: null, modelId: null });
      storage.upsertMessage({ id: 'pending-q', sessionId: parent.id, turnId: active.id, role: 'user', status: 'completed', content: '当前未完成提问' });
      storage.updateSessionStatus(parent.id, 'running', active.id);
      assert.throws(() => service.createSideSession({ parentSessionId: parent.id, atMessageId: 'pending-q' }), /已完成的消息/);
      const side = service.createSideSession({ parentSessionId: parent.id });

      assert.equal(side.kind, 'side');
      assert.equal(side.parentSessionId, parent.id);
      assert.equal(side.projectId, parent.projectId);
      assert.equal(side.workspaceRoot, parent.workspaceRoot);
      assert.equal(side.permissionMode, 'readOnly');
      assert.equal(side.status, 'idle');
      assert.equal(side.draftText, '');
      assert.equal(storage.listTurns(side.id).length, 1);
      assert.equal(service.getSessionDetail(side.id)?.btwPrefixTurnSeq, 1);
      const copied = storage.listMessages(side.id);
      assert.deepEqual(copied.map(message => message.content), ['已完成提问', '已完成答案']);
      assert.notEqual(copied[0]?.id, 'history-q');
      assert.equal(service.setPermissionMode(side.id, 'ask').permissionMode, 'ask');
      assert.notEqual(side.id, parent.id);

      // 父会话不被改动。
      const parentAfter = storage.getSession(parent.id);
      assert.equal(parentAfter?.kind, 'main');
      assert.equal(parentAfter?.parentSessionId, null);
      assert.equal(parentAfter?.activeTurnId, active.id);
      assert.equal(parentAfter?.permissionMode, 'smart');

      const titled = service.createSideSession({ parentSessionId: parent.id, title: '调试 A' });
      assert.equal(titled.title, '调试 A');

      // 模型继承：父会话选过的模型被侧边会话继承；未选过则保持 null（跟随应用默认）。
      assert.equal(side.providerId, null);
      assert.equal(side.modelId, null);
      storage.setSessionModel(parent.id, { providerId: 'deepseek', modelId: 'deepseek-flash' });
      const inherited = service.createSideSession({ parentSessionId: parent.id });
      assert.equal(inherited.providerId, 'deepseek');
      assert.equal(inherited.modelId, 'deepseek-flash');

      // 侧边会话可单独切模型，不影响父会话。
      storage.setSessionModel(inherited.id, { providerId: 'zen', modelId: 'gpt-5.5' });
      assert.equal(storage.getSession(inherited.id)?.modelId, 'gpt-5.5');
      assert.equal(storage.getSession(parent.id)?.modelId, 'deepseek-flash');

      // 显式指定的模型优先于继承。
      const explicit = service.createSideSession({
        parentSessionId: parent.id,
        providerId: 'zen',
        modelId: 'gpt-5.5',
      });
      assert.equal(explicit.providerId, 'zen');
      assert.equal(explicit.modelId, 'gpt-5.5');
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('listSessions 不含侧边会话，listSideSessions 按 updated_at 升序列出', () => {
  const ctx = createIsolatedTestContext('jiushililu-side-list-');
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      const project = storage.createProject({ name: '列表项目', rootPath: ctx.workspaceDir });
      const parentA = storage.createSession({
        projectId: project.id,
        title: '主会话 A',
        workspaceRoot: ctx.workspaceDir,
      });
      const parentB = storage.createSession({
        projectId: project.id,
        title: '主会话 B',
        workspaceRoot: ctx.workspaceDir,
      });

      clock.advanceMs(1000);
      const sideA1 = storage.createSession({
        projectId: project.id,
        title: '侧边 A1',
        workspaceRoot: ctx.workspaceDir,
        kind: 'side',
        parentSessionId: parentA.id,
      });
      clock.advanceMs(1000);
      const sideA2 = storage.createSession({
        projectId: project.id,
        title: '侧边 A2',
        workspaceRoot: ctx.workspaceDir,
        kind: 'side',
        parentSessionId: parentA.id,
      });
      clock.advanceMs(1000);
      const sideB1 = storage.createSession({
        projectId: project.id,
        title: '侧边 B1',
        workspaceRoot: ctx.workspaceDir,
        kind: 'side',
        parentSessionId: parentB.id,
      });

      // 主列表（含按项目过滤）只出主会话。
      assert.deepEqual(
        new Set(storage.listSessions().map((s) => s.id)),
        new Set([parentA.id, parentB.id]),
      );
      assert.deepEqual(
        new Set(storage.listSessions(project.id).map((s) => s.id)),
        new Set([parentA.id, parentB.id]),
      );

      // 侧边列表按主会话隔离且按 updated_at 升序。
      assert.deepEqual(
        storage.listSideSessions(parentA.id).map((s) => s.id),
        [sideA1.id, sideA2.id],
      );
      assert.deepEqual(
        storage.listSideSessions(parentB.id).map((s) => s.id),
        [sideB1.id],
      );

      // 更新侧边会话只改自己的 updated_at，不挤进主列表。
      clock.advanceMs(1000);
      storage.saveDraft(sideA1.id, '侧边草稿');
      assert.deepEqual(
        storage.listSideSessions(parentA.id).map((s) => s.id),
        [sideA2.id, sideA1.id],
      );
      assert.equal(storage.getSession(sideA1.id)?.draftText, '侧边草稿');
      assert.equal(storage.getSession(parentA.id)?.draftText, '');
      assert.equal(storage.listSessions().length, 2);

      // 全量列表覆盖侧边会话，供启动巡检与关闭收尾使用。
      assert.equal(storage.listAllSessions().length, 5);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('父会话不存在时创建侧边会话报 NOT_FOUND；侧边会话不能脱离父会话创建', () => {
  const ctx = createIsolatedTestContext('jiushililu-side-missing-');
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      const service = new SessionService({ storage });
      assert.throws(
        () => service.createSideSession({ parentSessionId: 'sess_not_exist' }),
        (err) => isCoreError(err) && err.code === 'NOT_FOUND',
      );
      assert.throws(
        () =>
          storage.createSession({
            title: '孤儿侧边',
            workspaceRoot: ctx.workspaceDir,
            kind: 'side',
          }),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
      assert.throws(
        () =>
          storage.createSession({
            title: '侧边缺父',
            workspaceRoot: ctx.workspaceDir,
            kind: 'side',
            parentSessionId: 'sess_not_exist',
          }),
        (err) => isCoreError(err) && err.code === 'NOT_FOUND',
      );
      assert.throws(
        () =>
          storage.createSession({
            title: '主会话带父',
            workspaceRoot: ctx.workspaceDir,
            parentSessionId: 'sess_whatever',
          }),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
      // 失败路径没有留下半成品会话。
      assert.equal(storage.listAllSessions().length, 0);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('存储边界强制继承：侧边会话不能换工作区/项目/权限，也不能以侧边会话为父', () => {
  const ctx = createIsolatedTestContext('jiushililu-side-inherit-');
  const otherWorkspace = path.join(ctx.rootDir, 'other-workspace');
  fs.mkdirSync(otherWorkspace, { recursive: true });
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir, otherWorkspace],
      requireTestMarker: true,
    });
    try {
      const projectA = storage.createProject({ name: '项目 A', rootPath: ctx.workspaceDir });
      const projectB = storage.createProject({ name: '项目 B', rootPath: otherWorkspace });
      const parent = storage.createSession({
        projectId: projectA.id,
        title: '父会话',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'autoEdit',
      });

      assert.throws(
        () =>
          storage.createSession({
            title: '换工作区的侧边',
            workspaceRoot: otherWorkspace,
            kind: 'side',
            parentSessionId: parent.id,
          }),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
      assert.throws(
        () =>
          storage.createSession({
            projectId: projectB.id,
            title: '换项目的侧边',
            workspaceRoot: ctx.workspaceDir,
            kind: 'side',
            parentSessionId: parent.id,
          }),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );
      assert.throws(
        () =>
          storage.createSession({
            title: '换权限的侧边',
            workspaceRoot: ctx.workspaceDir,
            permissionMode: 'full',
            kind: 'side',
            parentSessionId: parent.id,
          }),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );

      const side = storage.createSession({
        title: '合规侧边',
        workspaceRoot: ctx.workspaceDir,
        kind: 'side',
        parentSessionId: parent.id,
      });
      assert.equal(side.permissionMode, 'autoEdit');
      assert.equal(side.projectId, projectA.id);

      // 侧边会话不能当作父会话：避免出现三层嵌套。
      assert.throws(
        () =>
          storage.createSession({
            title: '侧边的侧边',
            workspaceRoot: ctx.workspaceDir,
            kind: 'side',
            parentSessionId: side.id,
          }),
        (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
      );

      // 父会话权限切换后，新侧边会话跟随最新权限；旧侧边会话保留创建时快照。
      storage.setPermissionMode(parent.id, 'smart');
      const sideLater = storage.createSession({
        title: '后建侧边',
        workspaceRoot: ctx.workspaceDir,
        kind: 'side',
        parentSessionId: parent.id,
      });
      assert.equal(sideLater.permissionMode, 'smart');
      assert.equal(storage.getSession(side.id)?.permissionMode, 'autoEdit');

      // kind 只允许 main/side：绕过 API 直接写库也被 CHECK 拦下。
      const raw = new DatabaseSync(path.join(ctx.dataDir, 'jiushililu.db'));
      try {
        assert.throws(
          () =>
            raw
              .prepare(
                'INSERT INTO sessions (id, project_id, title, workspace_root, status, permission_mode, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
              )
              .run(
                'sess_bogus_kind',
                projectA.id,
                '非法种类',
                ctx.workspaceDir,
                'idle',
                'ask',
                'thread',
                '2026-11-13T00:00:00.000Z',
                '2026-11-13T00:00:00.000Z',
              ),
          /CHECK constraint failed/,
        );
      } finally {
        raw.close();
      }
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('T-16 会话分叉：复制到锚点为止的消息与文件改动，血缘记在 parentSessionId', async () => {
  const ctx = createIsolatedTestContext('jsll-fork-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({ storage, clock, processId: 'proc_fork' });
    const parent = service.createSession({
      title: '原会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn1 = storage.createTurn({
      id: 'turn_fork_1',
      sessionId: parent.id,
      providerId: 'p',
      modelId: 'm',
    });
    const user1 = storage.upsertMessage({
      id: 'msg_u1',
      sessionId: parent.id,
      turnId: turn1.id,
      role: 'user',
      content: '第一个问题',
      status: 'completed',
    });
    const assistant1 = storage.upsertMessage({
      id: 'msg_a1',
      sessionId: parent.id,
      turnId: turn1.id,
      role: 'assistant',
      content: '第一个回答',
      status: 'completed',
    });
    const turn2 = storage.createTurn({
      id: 'turn_fork_2',
      sessionId: parent.id,
      providerId: 'p',
      modelId: 'm',
    });
    storage.upsertMessage({
      id: 'msg_u2',
      sessionId: parent.id,
      turnId: turn2.id,
      role: 'user',
      content: '第二个问题',
      status: 'completed',
    });

    const forked = service.forkSession({ sessionId: parent.id, atMessageId: assistant1.id });

    assert.notEqual(forked.id, parent.id);
    assert.equal(forked.parentSessionId, parent.id, '必须记录血缘');
    assert.equal(forked.kind, 'main', '分叉会话应像普通会话一样出现在左栏');
    assert.match(forked.title, /分叉/);

    const forkedMessages = storage.listMessages(forked.id);
    assert.deepEqual(
      forkedMessages.map((m) => m.content),
      ['第一个问题', '第一个回答'],
      '只复制到锚点消息为止',
    );
    // 主键全局唯一：分叉必须换新 id，不能沿用原会话的 id。
    assert.notEqual(user1.id, forkedMessages[0]!.id);
    assert.equal(storage.listMessages(parent.id).length, 3, '原会话不受影响');

    const forkedTurns = storage.listTurns(forked.id);
    assert.equal(forkedTurns.length, 1, '只复制锚点所在的轮次');
    assert.notEqual(forkedTurns[0]!.id, turn1.id, '轮次 id 也必须换新');
    assert.equal(forkedTurns[0]!.sessionId, forked.id);

    // 分叉会话独立：给它加消息不影响原会话
    storage.upsertMessage({
      id: 'msg_fork_new',
      sessionId: forked.id,
      turnId: forkedTurns[0]!.id,
      role: 'user',
      content: '分叉后的新问题',
      status: 'completed',
    });
    assert.equal(storage.listMessages(parent.id).length, 3);
    assert.equal(storage.listMessages(forked.id).length, 3);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
