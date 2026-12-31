import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { createApprovalActionIdentity } from '../../src/core/approval.js';
import { isCoreError } from '../../src/core/errors.js';
import { resolveAppDataSubdirs } from '../../src/core/paths.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { normalizeProviderUsage } from '../../src/shared/usage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

test('目录隔离防线：拒绝无标记目录、非 tmpdir 路径、以及 storage 与 workspace 嵌套', () => {
  const unmarkedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiushililu-unmarked-'));
  try {
    assert.throws(
      () => new SqliteStorage({ dataDir: unmarkedDir, requireTestMarker: true }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );
  } finally {
    fs.rmSync(unmarkedDir, { recursive: true, force: true });
  }

  // 非临时目录路径（模拟真实库路径）在 requireTestMarker=true 时必须被拒绝
  const fakeRealPath = path.join(os.homedir(), 'JiushililuRealDataShouldNotOpen');
  assert.throws(
    () => new SqliteStorage({ dataDir: fakeRealPath, requireTestMarker: true }),
    (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
  );

  // workspace 与 storage 嵌套必须被拒绝
  const ctx = createIsolatedTestContext();
  try {
    assert.throws(
      () =>
        new SqliteStorage({
          dataDir: ctx.dataDir,
          workspaceRoots: [path.join(ctx.dataDir, 'nested-ws')],
          requireTestMarker: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );

    const insideWsStorage = path.join(ctx.workspaceDir, '.jiushililu-db');
    fs.mkdirSync(insideWsStorage, { recursive: true });
    fs.writeFileSync(path.join(insideWsStorage, '.jiushililu-test-dir'), 'x', 'utf8');
    assert.throws(
      () =>
        new SqliteStorage({
          dataDir: insideWsStorage,
          workspaceRoots: [ctx.workspaceDir],
          requireTestMarker: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );

    // resolveAppDataSubdirs 派生的 storage 与 default-workspace 互不嵌套，可正常打开
    const layout = resolveAppDataSubdirs(ctx.rootDir);
    fs.mkdirSync(layout.storageDir, { recursive: true });
    fs.writeFileSync(path.join(layout.storageDir, '.jiushililu-test-dir'), 'x', 'utf8');
    const storage = new SqliteStorage({
      dataDir: layout.storageDir,
      workspaceRoots: [layout.defaultWorkspaceDir],
      requireTestMarker: true,
    });
    try {
      const meta = storage.getStorageMeta();
      assert.equal(meta.journalMode, 'wal');
      assert.equal(meta.schemaVersion, 22);
      assert.equal(meta.busyTimeoutMs, 5000);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('SQLite 存储全实体持久化、原子草稿保存与重开恢复', () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage1 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    const project = storage1.createProject({
      name: '示例项目',
      rootPath: ctx.workspaceDir,
    });
    storage1.setActiveProjectId(project.id);

    const session = storage1.createSession({
      projectId: project.id,
      title: '首期测试会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    const draft = storage1.saveDraft(session.id, '尚未发送的草稿内容');
    assert.equal(draft.text, '尚未发送的草稿内容');

    const turn = storage1.createTurn({
      id: 'turn_1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    storage1.upsertMessage({
      id: 'msg_u1',
      sessionId: session.id,
      turnId: turn.id,
      role: 'user',
      content: '你好',
      status: 'completed',
    });
    storage1.upsertMessage({
      id: 'msg_a1',
      sessionId: session.id,
      turnId: turn.id,
      role: 'assistant',
      content: '已收到。',
      reasoning: '思考过程测试',
      status: 'completed',
    });

    const evt1 = storage1.appendRunEvent({
      id: 'evt_1',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_1',
      owner: { kind: 'main', id: 'call_1', label: null },
      type: 'turn.started',
      payload: { turn },
    });
    const evt2 = storage1.appendRunEvent({
      id: 'evt_2',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_1',
      owner: { kind: 'main', id: 'call_1', label: null },
      type: 'turn.completed',
      payload: { turn: { ...turn, status: 'completed' } },
    });
    assert.equal(evt1.seq, 1);
    assert.equal(evt2.seq, 2);

    const usage = normalizeProviderUsage({
      callId: 'call_1',
      sessionId: session.id,
      turnId: turn.id,
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 200,
      cacheReadTokens: 100,
      outputTokens: 50,
      cacheInclusion: 'inclusive',
      outputDurationMs: 1000,
      contextWindowTokens: 64000,
      createdAt: clock.nowIso(),
    });
    storage1.upsertUsageRecord(usage);
    // 同 callId 再次写入应更新而非重复累计数
    storage1.upsertUsageRecord({ ...usage, outputTokens: 60, totalTokens: 260 });

    const action = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_1',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: path.join(ctx.workspaceDir, 'a.txt'),
      afterContentHash: 'abc',
    });
    storage1.recordApprovalAudit({
      id: 'aud_1',
      approvalId: 'appr_1',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_1',
      actionDigest: action.actionDigest,
      toolName: action.toolName,
      actionType: action.actionType,
      normalizedPath: action.normalizedPath,
      summary: '写入 a.txt',
      decision: 'approved',
      decidedByProcessId: 'proc_1',
      reason: null,
      auditOnly: true,
      requestedAt: clock.nowIso(),
      decidedAt: clock.nowIso(),
    });

    storage1.recordFileChange({
      id: 'fc_1',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_1',
      path: path.join(ctx.workspaceDir, 'a.txt'),
      previousPath: null,
      operation: 'create',
      addedLines: 3,
      removedLines: 0,
      patch: '@@ -0,0 +1,3 @@\n+line1\n+line2\n+line3\n',
      beforeHash: null,
      afterHash: 'abc',
      isBinary: false,
      createdAt: clock.nowIso(),
    });

    storage1.updateTurn(turn.id, { status: 'completed', endedAt: clock.nowIso() });
    storage1.updateSessionStatus(session.id, 'completed', null);
    storage1.close();

    // 重新打开同一数据库验证完整持久化恢复
    const storage2 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    assert.equal(storage2.getActiveProjectId(), project.id);
    const reloadedSession = storage2.getSession(session.id)!;
    assert.equal(reloadedSession.draftText, '尚未发送的草稿内容');
    assert.equal(reloadedSession.status, 'completed');
    const messages = storage2.listMessages(session.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.reasoning, '思考过程测试');
    assert.equal(storage2.listRunEvents(session.id).length, 2);
    const usages = storage2.listUsageRecords(session.id);
    assert.equal(usages.length, 1);
    assert.equal(usages[0]?.outputTokens, 60);
    assert.equal(storage2.listApprovalAudits(session.id)[0]?.auditOnly, true);
    assert.equal(storage2.listFileChanges(session.id)[0]?.addedLines, 3);
    storage2.close();
  } finally {
    ctx.cleanup();
  }
});

test('同会话单写租约互斥、心跳续期、超时接管与崩溃半写入恢复', () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const desktop = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const cli = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    const session = desktop.createSession({
      title: '双端并发会话',
      workspaceRoot: ctx.workspaceDir,
    });

    // desktop 获取租约
    const acq1 = desktop.acquireSessionLease({
      sessionId: session.id,
      holderProcessId: 'desktop-pid-1',
      leaseToken: 'tok_desktop',
      ttlMs: 10_000,
    });
    assert.equal(acq1.acquired, true);

    // 模拟写入中途状态
    const turn = desktop.createTurn({
      id: 'turn_crash',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    desktop.updateSessionStatus(session.id, 'running', turn.id);

    // 租约未到期时，cli 获取租约必须被拒绝
    const conflict = cli.acquireSessionLease({
      sessionId: session.id,
      holderProcessId: 'cli-pid-2',
      leaseToken: 'tok_cli',
      ttlMs: 10_000,
    });
    assert.equal(conflict.acquired, false);
    if (!conflict.acquired) {
      assert.equal(conflict.conflict.holderProcessId, 'desktop-pid-1');
    }

    // 存活租约期间调用恢复不得误杀
    assert.equal(cli.recoverStaleSessionRuns(session.id), false);

    // 心跳续期成功
    clock.advanceMs(6_000);
    assert.equal(
      desktop.heartbeatSessionLease({
        sessionId: session.id,
        leaseToken: 'tok_desktop',
        ttlMs: 10_000,
      }),
      true,
    );

    // 仍在续期后 5 秒内，cli 依然冲突
    clock.advanceMs(5_000);
    assert.equal(
      cli.acquireSessionLease({
        sessionId: session.id,
        holderProcessId: 'cli-pid-2',
        leaseToken: 'tok_cli',
        ttlMs: 10_000,
      }).acquired,
      false,
    );

    // 超过 TTL 且无心跳（模拟 desktop 进程崩溃），cli 接管并自动完成崩溃恢复
    clock.advanceMs(6_000);
    const takeover = cli.acquireSessionLease({
      sessionId: session.id,
      holderProcessId: 'cli-pid-2',
      leaseToken: 'tok_cli',
      ttlMs: 10_000,
    });
    assert.equal(takeover.acquired, true);
    if (takeover.acquired) {
      assert.equal(takeover.recoveredStaleRun, true);
    }

    const recoveredTurn = cli.listTurns(session.id)[0];
    assert.ok(recoveredTurn);
    assert.equal(recoveredTurn.status, 'failed');
    assert.equal(recoveredTurn.error?.detail, 'CRASH_RECOVERY');
    assert.equal(cli.getSession(session.id)?.status, 'failed');
    assert.equal(cli.getSession(session.id)?.activeTurnId, null);

    desktop.close();
    cli.close();
  } finally {
    ctx.cleanup();
  }
});

test('P2-6 显式 dbPath 越界与 Junction 穿透逃逸均在建库前被拒绝，真实库哨兵文件零改动', () => {
  const ctx = createIsolatedTestContext();
  const realOutsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiushililu-real-sentinel-'));
  try {
    const sentinelDbPath = path.join(realOutsideDir, 'real-sentinel.db');
    fs.writeFileSync(sentinelDbPath, 'REAL_SENTINEL_DO_NOT_TOUCH', 'utf8');

    // 1. 即使 dataDir 合法且带标记，显式 dbPath 指向外部真实哨兵库必须被拒
    assert.throws(
      () =>
        new SqliteStorage({
          dataDir: ctx.dataDir,
          dbPath: sentinelDbPath,
          requireTestMarker: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );
    assert.equal(fs.readFileSync(sentinelDbPath, 'utf8'), 'REAL_SENTINEL_DO_NOT_TOUCH');
    assert.equal(fs.existsSync(`${sentinelDbPath}-wal`), false);

    // 2. 在合法 dataDir 内构造指向外部目录的 Junction / Symlink，再通过该链接传 dbPath 也必须被拒，且不创建未建子目录
    const linkInDataDir = path.join(ctx.dataDir, 'escaped-link');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(realOutsideDir, linkInDataDir, linkType);

    const escapedNewSubdirDb = path.join(linkInDataDir, 'should-not-mkdir', 'real-sentinel.db');
    assert.throws(
      () =>
        new SqliteStorage({
          dataDir: ctx.dataDir,
          dbPath: escapedNewSubdirDb,
          requireTestMarker: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );
    assert.equal(fs.existsSync(path.join(realOutsideDir, 'should-not-mkdir')), false);

    // 3. dataDir 下不存在的逃逸父目录也应在 mkdir 前被拦截
    const outsideNonExistent = path.join(realOutsideDir, 'never-created-dir', 'db.sqlite');
    assert.throws(
      () =>
        new SqliteStorage({
          dataDir: ctx.dataDir,
          dbPath: outsideNonExistent,
          requireTestMarker: true,
        }),
      (err) => isCoreError(err) && err.code === 'STORAGE_ISOLATION_VIOLATION',
    );
    assert.equal(fs.existsSync(path.join(realOutsideDir, 'never-created-dir')), false);
  } finally {
    fs.rmSync(realOutsideDir, { recursive: true, force: true });
    ctx.cleanup();
  }
});

test('P1-3 & P1-2 跨会话同 callId 不碰撞、跨会话/跨轮次归属校验拒写、withSessionLease 事务内原位 fencing', () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage1 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const storage2 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    const s1 = storage1.createSession({ title: 'S1', workspaceRoot: ctx.workspaceDir });
    const s2 = storage1.createSession({ title: 'S2', workspaceRoot: ctx.workspaceDir });
    const t1 = storage1.createTurn({ id: 'turn_s1_1', sessionId: s1.id, providerId: 'p', modelId: 'm' });
    const t1b = storage1.createTurn({ id: 'turn_s1_2', sessionId: s1.id, providerId: 'p', modelId: 'm' });
    const t2 = storage1.createTurn({ id: 'turn_s2_1', sessionId: s2.id, providerId: 'p', modelId: 'm' });

    // 1. 跨会话同 callId 默认 usage id 含 sessionId，不碰撞且各自独立
    const u1 = normalizeProviderUsage({
      callId: 'shared_call_1',
      sessionId: s1.id,
      turnId: t1.id,
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 100,
      outputTokens: 20,
      createdAt: clock.nowIso(),
    });
    const u2 = normalizeProviderUsage({
      callId: 'shared_call_1',
      sessionId: s2.id,
      turnId: t2.id,
      role: 'main',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'completed',
      inputTokens: 300,
      outputTokens: 40,
      createdAt: clock.nowIso(),
    });
    storage1.upsertUsageRecord(u1);
    storage1.upsertUsageRecord(u2);
    assert.notEqual(u1.id, u2.id);
    assert.equal(storage1.listUsageRecords(s1.id)[0]?.inputTokens, 100);
    assert.equal(storage1.listUsageRecords(s2.id)[0]?.inputTokens, 300);

    // 2. upsertMessage 不得跨会话或跨轮次篡改已有消息 ID
    storage1.upsertMessage({
      id: 'msg_fixed_1',
      sessionId: s1.id,
      turnId: t1.id,
      role: 'user',
      content: '原始消息',
      status: 'completed',
    });
    assert.throws(
      () =>
        storage1.upsertMessage({
          id: 'msg_fixed_1',
          sessionId: s2.id,
          turnId: t2.id,
          role: 'user',
          content: '篡改到S2',
          status: 'completed',
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        storage1.upsertMessage({
          id: 'msg_fixed_1',
          sessionId: s1.id,
          turnId: t1b.id,
          role: 'user',
          content: '篡改到T1b',
          status: 'completed',
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.equal(storage1.listMessages(s1.id)[0]?.content, '原始消息');

    // 3. 其它 record 传入错位 (sessionId, turnId) 必须拒绝且不落库
    assert.throws(
      () =>
        storage1.upsertUsageRecord({
          ...u1,
          id: 'usage_bad_owner',
          callId: 'bad_call',
          sessionId: s1.id,
          turnId: t2.id,
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        storage1.appendRunEvent({
          id: 'evt_bad_owner',
          sessionId: s1.id,
          turnId: t2.id,
          callId: null,
          owner: { kind: 'main', id: null, label: null },
          type: 'session.status',
          payload: { status: 'running', reason: null },
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        storage1.recordFileChange({
          id: 'fc_bad_owner',
          sessionId: s1.id,
          turnId: t2.id,
          callId: null,
          path: path.join(ctx.workspaceDir, 'x.ts'),
          previousPath: null,
          operation: 'create',
          addedLines: 1,
          removedLines: 0,
          patch: '+a',
          beforeHash: null,
          afterHash: 'h',
          isBinary: false,
          createdAt: clock.nowIso(),
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.equal(storage1.listFileChanges(s1.id).length, 0);

    // 4. withSessionLease 在同一 BEGIN IMMEDIATE 事务内校验证明：租约过期或被接管后原子回滚/拒绝
    const acq = storage1.acquireSessionLease({
      sessionId: s1.id,
      holderProcessId: 'p1',
      leaseToken: 'tok_1',
      ttlMs: 5_000,
    });
    assert.equal(acq.acquired, true);

    clock.advanceMs(6_000);
    const acq2 = storage2.acquireSessionLease({
      sessionId: s1.id,
      holderProcessId: 'p2',
      leaseToken: 'tok_2',
      ttlMs: 5_000,
    });
    assert.equal(acq2.acquired, true);

    assert.throws(
      () =>
        storage1.withSessionLease(s1.id, 'tok_1', () => {
          storage1.upsertMessage({
            id: 'msg_should_never_exist',
            sessionId: s1.id,
            turnId: t1b.id,
            role: 'assistant',
            content: '越权消息',
            status: 'completed',
          });
        }),
      (err) => isCoreError(err) && err.code === 'LEASE_CONFLICT',
    );
    assert.equal(
      storage2.listMessages(s1.id).some((m) => m.id === 'msg_should_never_exist'),
      false,
    );

    storage2.close();
    storage1.close();
  } finally {
    ctx.cleanup();
  }
});

test('D3 新建会话的工作模式随创建落库，旧调用方不传时保持 chat', () => {
  const ctx = createIsolatedTestContext('jsll-d3-workmode-');
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    // 计划模式必须落库成 plan（此前写死 chat，界面选了也不生效）
    const plan = storage.createSession({
      title: '计划会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
      workMode: 'plan',
    });
    assert.equal(plan.workMode, 'plan');
    assert.equal(storage.getSession(plan.id)?.workMode, 'plan');

    // 目标模式同理
    const goal = storage.createSession({
      title: '目标会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
      workMode: 'goal',
    });
    assert.equal(storage.getSession(goal.id)?.workMode, 'goal');

    // 旧调用方不传该字段：默认普通对话，不被误标成别的模式
    const legacy = storage.createSession({
      title: '旧调用',
      workspaceRoot: ctx.workspaceDir,
    });
    assert.equal(legacy.workMode, 'chat');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('重设目标必须重新开始：status 回 active、轮次归零、旧验证结论清空', () => {
  const ctx = createIsolatedTestContext();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
  try {
    const session = storage.createSession({
      title: '目标重设',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
      workMode: 'goal',
    });
    const first = storage.setSessionGoal(session.id, {
      objective: '第一版目标',
      continuation: true,
      maxRounds: 3,
    });
    assert.equal(first?.status, 'active');
    assert.equal(first?.rounds, 0);

    // 第一版目标被判定达成后置 done
    storage.setSessionGoal(session.id, {
      objective: '第一版目标',
      status: 'done',
      rounds: 2,
      maxRounds: 3,
      verification: { passed: true, reason: '已完成', nextAction: null, at: new Date().toISOString() },
    });
    assert.equal(storage.getSessionGoal(session.id)?.status, 'done');

    // 换成新目标：不得沿用 done/rounds/verification，否则新目标永远不启动（D9）
    const next = storage.setSessionGoal(session.id, {
      objective: '第二版目标',
      continuation: true,
      maxRounds: 3,
    });
    assert.equal(next?.status, 'active');
    assert.equal(next?.rounds, 0);
    assert.equal(next?.verification, null);
    assert.equal(next?.blockedReason, null);

    // 目标正文不变、只调整续行/轮次：保留原状态与轮次
    storage.setSessionGoal(session.id, { objective: '第二版目标', status: 'paused', rounds: 1, maxRounds: 3 });
    const keep = storage.setSessionGoal(session.id, { objective: '第二版目标', continuation: false });
    assert.equal(keep?.status, 'paused');
    assert.equal(keep?.rounds, 1);
    assert.equal(keep?.continuation, false);

    // objective=null 清空整条目标
    assert.equal(storage.setSessionGoal(session.id, { objective: null }), null);
    assert.equal(storage.getSessionGoal(session.id), null);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('G1 SqliteStorage 支持注入默认权限模式且显式传参优先', () => {
  const ctx = createIsolatedTestContext();
  let injectedMode: 'full' | 'ask' | 'smart' = 'full';
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    defaultPermissionMode: () => injectedMode,
  });
  try {
    const s1 = storage.createSession({
      title: '默认跟随注入',
      workspaceRoot: ctx.workspaceDir,
    });
    assert.equal(s1.permissionMode, 'full');

    injectedMode = 'smart';
    const s2 = storage.createSession({
      title: '动态注入变化',
      workspaceRoot: ctx.workspaceDir,
    });
    assert.equal(s2.permissionMode, 'smart');

    const s3 = storage.createSession({
      title: '显式优先',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    assert.equal(s3.permissionMode, 'ask');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});


test('永久删除精确清理会话状态和文件快照，软删及相似键维持原状', () => {
  const ctx = createIsolatedTestContext('jsll-storage-permanent-cleanup-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true });
  const prefixes = [
    'session.contextXray.v1:', 'session.contextBlocks.v1:', 'session.compact.v1:',
    'session:routeGroup:', 'session:orchestrator:', 'session:pending-plan-team:',
    'session:btwPrefixTurn:', 'session_draft_attachments:', 'subagent-profile:', 'subagent-next-model:',
  ];
  try {
    const seed = (title: string) => {
      const session = storage.createSession({ title, workspaceRoot: ctx.workspaceDir });
      const turn = storage.createTurn({ id: `${title}-turn`, sessionId: session.id, providerId: 'p', modelId: 'm' });
      const changeId = `${title}-change`;
      const createdAt = new Date().toISOString();
      storage.recordFileChange({ id: changeId, sessionId: session.id, turnId: turn.id, callId: `${title}-call`, path: path.join(ctx.workspaceDir, `${title}.txt`),
        previousPath: null, operation: 'create', addedLines: 1, removedLines: 0, patch: null, beforeHash: null, afterHash: 'hash', isBinary: false, createdAt });
      storage.recordFileSnapshot({ changeId, relPath: `${title}.txt`, sizeBytes: 1, sha256: 'hash', createdAt });
      return { id: session.id, changeId };
    };
    const target = seed('target');
    const other = seed('other');
    for (const prefix of prefixes) {
      storage.setAppState(prefix + target.id, '目标');
      storage.setAppState(prefix + target.id + '0', '相似键');
      storage.setAppState(prefix + other.id, '另一会话');
    }
    storage.deleteSession(target.id);
    assert.ok(storage.getFileSnapshot(target.changeId));
    for (const prefix of prefixes) assert.equal(storage.getAppState(prefix + target.id), '目标');
    assert.deepEqual(storage.deleteSession(target.id, true), { deleted: true, permanent: true });
    assert.equal(storage.getSession(target.id), null);
    assert.equal(storage.getFileSnapshot(target.changeId), null);
    assert.ok(storage.getFileSnapshot(other.changeId));
    for (const prefix of prefixes) {
      assert.equal(storage.getAppState(prefix + target.id), undefined);
      assert.equal(storage.getAppState(prefix + target.id + '0'), '相似键');
      assert.equal(storage.getAppState(prefix + other.id), '另一会话');
    }
  } finally { storage.close(); ctx.cleanup(); }
});

test('通用状态按 JSON UTF-8 字节限定 1 MB，拒绝超限且保留原值', () => {
  const ctx = createIsolatedTestContext('jsll-app-state-size-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true });
  try {
    const boundary = '中'.repeat(349_524) + 'ab';
    assert.equal(Buffer.byteLength(JSON.stringify(boundary)), 1_048_576);
    storage.setAppState('size-test', boundary);
    assert.equal(storage.getAppState('size-test'), boundary);
    assert.throws(() => storage.setAppState('size-test', boundary + 'x'),
      (error) => isCoreError(error) && error.code === 'VALIDATION_ERROR');
    assert.equal(storage.getAppState('size-test'), boundary);
  } finally { storage.close(); ctx.cleanup(); }
});
