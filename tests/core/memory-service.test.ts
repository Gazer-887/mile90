import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, test } from 'vitest';
import { MemoryService } from '../../src/core/memory/index.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';
import { packMessageForSend } from '../../src/shared/composer-chips.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

test('手动复盘的用户诉求与轮次记录解包正文和表情语义', async () => {
  const ctx = createIsolatedTestContext('jsll-mem-composer-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const prompts: string[] = [];
  const memory = new MemoryService({
    storage,
    isNetworkPreAuthorized: () => true,
    resolveModel: () => ({ providerId: 'test-provider', modelId: 'test-model' }),
    completeOnceDetailed: async ({ prompt }) => {
      prompts.push(prompt);
      return { text: 'NO_ENTRY', usage: null, truncated: false, finishReason: 'stop' };
    },
  });
  try {
    const project = storage.createProject({ name: '复盘', rootPath: ctx.workspaceDir });
    const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, title: '复盘测试', projectId: project.id });
    const turn = storage.createTurn({ id: 'reflect_turn', sessionId: session.id, providerId: null, modelId: null });
    const text = '回顾缓存失效的排查经过';
    storage.upsertMessage({
      id: 'reflect_message', sessionId: session.id, turnId: turn.id, role: 'user', status: 'completed',
      content: packMessageForSend({
        text, annotations: [], topLongTexts: [],
        userMeta: { badges: ['plan'], command: 'review', stickers: [{ name: 'smile.gif', label: '微笑' }] },
      }),
    });
    await memory.distillTurn({ sessionId: session.id, turnId: turn.id });
    assert.equal(prompts.length, 1);
    const body = `${text}\n\n[Sticker: smile.gif (微笑)]`;
    assert.ok(prompts[0].includes(`用户诉求：${body}`));
    assert.ok(prompts[0].includes(`[user] ${body}`));
    assert.doesNotMatch(prompts[0], /JSL_USER_META|"badges"|"command"|"stickers"/u);
  } finally {
    memory.dispose();
    storage.close();
    ctx.cleanup();
  }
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
    (
      db.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all() as Array<
        Record<string, unknown>
      >
    ).map((row) => JSON.parse(JSON.stringify(row))),
  );
}

function downgradeToV17(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('DROP TABLE IF EXISTS user_profile_items;');
    db.exec('DROP TABLE IF EXISTS memory_entries;');
    db.exec('DROP TABLE IF EXISTS session_handoffs;');
    db.exec('DROP TABLE IF EXISTS memory_journal;');
    db.exec('DROP TABLE IF EXISTS memory_config;');
    db.exec('DELETE FROM schema_migrations WHERE version >= 18;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

test('v18 迁移：v17 老库升级保留全部 sessions/messages/turns 且自动生成 pre-v21 备份与 5 张记忆表', () => {
  const ctx = createIsolatedTestContext('jsll-v18-migrate-');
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
    const session = storage.createSession({
      title: '存量主会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_v17_1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    storage.upsertMessage({
      id: 'msg_v17_1',
      sessionId: session.id,
      turnId: turn.id,
      role: 'user',
      content: 'v17 历史消息',
      status: 'completed',
    });
    storage.close();
    storage = null;

    downgradeToV17(dbPath);
    const sessionsBefore = snapshotTable(dbPath, 'sessions', 'id');
    const messagesBefore = snapshotTable(dbPath, 'messages', 'id');
    const turnsBefore = snapshotTable(dbPath, 'turns', 'id');

    clock.advanceMs(2000);
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    assert.equal(storage.getStorageMeta().schemaVersion, 22);
    assert.deepEqual(snapshotTable(dbPath, 'sessions', 'id'), sessionsBefore);
    assert.deepEqual(snapshotTable(dbPath, 'messages', 'id'), messagesBefore);
    assert.deepEqual(snapshotTable(dbPath, 'turns', 'id'), turnsBefore);

    const files = fs.readdirSync(ctx.dataDir);
    assert.ok(files.some((f) => f.includes('.bak-pre-v22-')));

    const tables = queryDb(
      dbPath,
      (db) =>
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
    );
    for (const expected of [
      'user_profile_items',
      'memory_entries',
      'session_handoffs',
      'memory_journal',
      'memory_config',
    ]) {
      assert.ok(tables.includes(expected), `缺少表 ${expected}`);
    }

    const cfg = storage.getMemoryConfig();
    assert.equal(cfg.dreamEnabled, false);
    assert.equal(cfg.dreamIdleMinutes, 15);
    assert.equal(cfg.autoExtractProfileEnabled, true);
    assert.equal(cfg.autoReflectEnabled, true);
    assert.equal(
      queryDb(dbPath, (db) => db.prepare('PRAGMA foreign_key_check').all()).length,
      0,
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('验收故事 1 & 2：经验召回、预算裁剪、零分不强塞、只读检索不计数与程序绑定来源溯源', () => {
  const ctx = createIsolatedTestContext('jsll-mem-story12-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const project = storage.createProject({ name: 'P1', rootPath: ctx.workspaceDir });
    const s1 = storage.createSession({
      projectId: project.id,
      title: '主会话 1',
      workspaceRoot: ctx.workspaceDir,
    });
    const memory = new MemoryService({
      storage,
      clock,
      dynamicRecallMaxChars: 240,
    });

    // 程序绑定来源：传入伪造 sourceSessionId/sourceTurnId 应被 boundContext 覆盖
    const e1 = memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'playbook',
        title: 'SQLite WAL 锁表处理',
        summary: '遇到 SQLITE_BUSY 时先检查长事务并设置 busy_timeout=5000，再重跑迁移脚本。',
        triggerCondition: 'SQLite 迁移报 SQLITE_BUSY',
        tags: ['sqlite', 'migration', 'wal'],
        sourceSessionId: 'forged_session_999',
        sourceTurnId: 'forged_turn_999',
      },
      { sessionId: s1.id, turnId: 'turn_real_1' },
    );
    assert.equal(e1.sourceSessionId, s1.id);
    assert.equal(e1.sourceTurnId, 'turn_real_1');
    assert.equal(e1.sourceMissing, false);

    // 另一条同主题条目用于测试预算裁剪（trimmedCount）
    memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'negative',
        title: 'SQLite 禁止在事务中直接 DROP sessions',
        summary: 'SQLite 外键开启时 DROP sessions 会级联清空所有消息与审计，迁移必须谨慎处理约束。',
        triggerCondition: '修改 sqlite sessions 表结构时',
        tags: ['sqlite', 'migration'],
      },
      { sessionId: s1.id, turnId: 'turn_real_1' },
    );

    // 完全无关的条目（即使有命中也不得被无关问题强塞）
    const unrelated = memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'playbook',
        title: 'React CSS 动画帧优化',
        summary: '使用 transform 与 opacity 避免主线程回流。',
        triggerCondition: '渲染卡顿',
        tags: ['css', 'react'],
      },
      { sessionId: s1.id, turnId: 'turn_real_1' },
    );

    // 只读检索 listEntries 不递增 hitCount，不自动注入下轮
    const listed = memory.listEntries({ projectId: project.id });
    assert.equal(listed.total, 3);
    assert.equal(memory.getEntry(e1.id)?.hitCount, 0);

    // 相关请求触发动态召回 + 预算裁剪
    const tail = memory.buildDynamicTail({
      session: s1,
      userText: 'sqlite migration 又报锁表了怎么处理？',
      isFirstTurn: false,
    });
    assert.ok(tail !== null);
    assert.ok(tail.includes('SQLite'));
    assert.ok(!tail.includes('React CSS'));
    const stats = memory.getLastRecallStats();
    assert.ok(stats.injectedCount >= 1);
    assert.ok(stats.trimmedCount >= 1);
    assert.equal(memory.getEntry(unrelated.id)?.hitCount, 0);

    const injectedCountTotal = listed.items
      .map((item) => memory.getEntry(item.id)?.hitCount ?? 0)
      .reduce((acc, n) => acc + n, 0);
    assert.equal(injectedCountTotal, stats.injectedCount);

    // 软删原会话后，sourceMissing 如实变为 true
    storage.deleteSession(s1.id, false);
    const reloaded = memory.getEntry(e1.id)!;
    assert.equal(reloaded.sourceMissing, true);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('验收故事 3：梦境归并可溯、级联撤回、阻止恢复已撤回上游、还原归并前版本与五铁律中止', async () => {
  const ctx = createIsolatedTestContext('jsll-mem-dream-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const project = storage.createProject({ name: 'P2', rootPath: ctx.workspaceDir });
    const s1 = storage.createSession({
      projectId: project.id,
      title: '主会话',
      workspaceRoot: ctx.workspaceDir,
    });
    const memory = new MemoryService({ storage, clock });
    // 默认 dreamEnabled 为 false
    assert.equal(memory.getConfig().dreamEnabled, false);

    const a = memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'playbook',
        title: 'Vitest 测试隔离规范 1',
        summary: '运行 Vitest 单测时必须使用 createIsolatedTestContext 隔离临时数据目录。',
        tags: ['vitest', 'isolation', 'test'],
      },
      { sessionId: s1.id, turnId: 't1' },
    );
    const b = memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'playbook',
        title: 'Vitest 测试隔离规范 2',
        summary: 'Vitest 测试隔离目录需要写入测试标记文件 .jiushililu-test-dir。',
        tags: ['vitest', 'isolation', 'test'],
      },
      { sessionId: s1.id, turnId: 't2' },
    );

    const dreamRes = await memory.runDream({ projectId: project.id });
    assert.equal(dreamRes.status, 'succeeded');
    assert.equal(dreamRes.mergedGroups, 1);
    assert.equal(dreamRes.createdIds.length, 1);
    expect(dreamRes.supersededIds.sort()).toEqual([a.id, b.id].sort());

    const mergedId = dreamRes.createdIds[0]!;
    const mergedEntry = memory.getEntry(mergedId)!;
    assert.equal(mergedEntry.status, 'active');
    expect(mergedEntry.mergedFromIds.sort()).toEqual([a.id, b.id].sort());
    assert.equal(memory.getEntry(a.id)?.status, 'superseded');
    assert.equal(memory.getEntry(a.id)?.supersededById, mergedId);

    // 还原归并前版本：原条目恢复 active、清 supersededById、派生条标 revoked 并记 dream_restore
    const restoredDream = memory.restoreMemory({ id: a.id, actor: 'user' });
    expect(restoredDream.restoredIds.sort()).toEqual([a.id, b.id].sort());
    assert.equal(memory.getEntry(a.id)?.status, 'active');
    assert.equal(memory.getEntry(a.id)?.supersededById, null);
    assert.equal(memory.getEntry(mergedId)?.status, 'revoked');
    assert.ok(memory.listJournal().some((j) => j.action === 'dream_restore'));

    // 再次归并后测试级联撤回 + 阻止恢复已撤回上游
    const dreamRes2 = await memory.runDream({ projectId: project.id });
    assert.equal(dreamRes2.status, 'succeeded');
    const mergedId2 = dreamRes2.createdIds[0]!;
    // 再构造一条二级派生条目，验证递归级联撤回
    const grandChild = storage.saveMemoryEntryRecord({
      projectId: project.id,
      scope: 'project',
      layer: 'playbook',
      title: '二级派生经验',
      summary: '基于归并条进一步派生',
      status: 'active',
      mergedFromIds: [mergedId2],
    });

    // 把原条目 a 标回 active 模拟可直撤，或直接撤回 mergedId2 级联到 grandChild；
    // 先恢复 a/b 之前先测撤回上游 a 能否通过直接撤回同源条验证：
    const c = memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'playbook',
        title: 'Vitest 隔离清理 3',
        summary: 'Vitest 隔离测试结束后必须清理临时目录防止磁盘残留。',
        tags: ['vitest', 'isolation', 'cleanup'],
      },
      { sessionId: s1.id, turnId: 't3' },
    );
    const derivedFromC = storage.saveMemoryEntryRecord({
      projectId: project.id,
      scope: 'project',
      layer: 'playbook',
      title: '派生规则 C',
      summary: '基于 C 派生',
      status: 'active',
      mergedFromIds: [c.id],
    });
    const derivedLevel2 = storage.saveMemoryEntryRecord({
      projectId: project.id,
      scope: 'project',
      layer: 'playbook',
      title: '二级派生规则 C',
      summary: '基于派生规则 C 再次派生',
      status: 'active',
      mergedFromIds: [derivedFromC.id],
    });

    const revokeRes = memory.revokeMemory({ id: c.id, reason: '错误经验' });
    expect(revokeRes.revokedIds).toEqual([c.id]);
    expect(revokeRes.cascadedIds.sort()).toEqual([derivedFromC.id, derivedLevel2.id].sort());
    assert.equal(memory.getEntry(derivedFromC.id)?.revokedReason, 'cascade_upstream_revoked');
    assert.equal(memory.getEntry(derivedLevel2.id)?.revokedReason, 'cascade_upstream_revoked');

    // 上游 c 仍为 revoked 时，禁止恢复 derivedFromC 或 derivedLevel2
    const blockedRestore = memory.restoreMemory({ id: derivedLevel2.id });
    assert.deepEqual(blockedRestore.restoredIds, []);
    assert.ok(blockedRestore.blockedByUpstreamIds.includes(c.id));

    // 先恢复 c 再恢复 derivedFromC，应放行
    assert.deepEqual(memory.restoreMemory({ id: c.id }).restoredIds, [c.id]);
    assert.deepEqual(memory.restoreMemory({ id: derivedFromC.id }).restoredIds, [derivedFromC.id]);
    assert.equal(memory.getEntry(grandChild.id)?.status, 'active');

    // 已中止信号运行梦境
    const ac = new AbortController();
    ac.abort();
    const abortedDream = await memory.runDream({ projectId: project.id, signal: ac.signal });
    assert.equal(abortedDream.status, 'aborted');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('Offer-not-Claim 跨会话交接：peek 不改状态、原子抢占防双认领', () => {
  const ctx = createIsolatedTestContext('jsll-mem-handoff-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const project = storage.createProject({ name: 'PH', rootPath: ctx.workspaceDir });
    const s1 = storage.createSession({ projectId: project.id, title: '旧会话', workspaceRoot: ctx.workspaceDir });
    const s2 = storage.createSession({ projectId: project.id, title: '新会话 A', workspaceRoot: ctx.workspaceDir });
    const s3 = storage.createSession({ projectId: project.id, title: '新会话 B', workspaceRoot: ctx.workspaceDir });
    const memory = new MemoryService({ storage, clock });

    const handoff = memory.createHandoff(
      {
        projectId: project.id,
        title: 'M5 接续包',
        completedSummary: '完成存储迁移与召回内核',
        commitBaseline: 'abc1234',
        nextSteps: ['接通工具与 IPC'],
        verifiedPitfalls: ['勿重建 sessions 表'],
        touchedFiles: ['src/core/sqlite-storage.ts'],
        blockers: [],
      },
      { sessionId: s1.id, turnId: 't_end' },
    );
    assert.equal(handoff.state, 'open');

    // peek 严格只读不改变 open 状态
    const peeked = memory.peekHandoff(handoff.id);
    assert.equal(peeked?.state, 'open');

    // 第一个会话原子认领成功
    const claim1 = memory.claimHandoff({ id: handoff.id, targetSessionId: s2.id });
    assert.equal(claim1.claimed, true);
    assert.equal(claim1.handoff?.state, 'accepted');
    assert.equal(claim1.handoff?.acceptedSessionId, s2.id);

    // 第二个会话抢占失败
    const claim2 = memory.claimHandoff({ id: handoff.id, targetSessionId: s3.id });
    assert.equal(claim2.claimed, false);
    assert.equal(claim2.handoff?.acceptedSessionId, s2.id);

    // s2 首轮自动带入 5 要素交接单
    const tail = memory.buildDynamicTail({
      session: s2,
      userText: '继续推进下一步',
      isFirstTurn: true,
    });
    assert.ok(tail && tail.includes('M5 接续包') && tail.includes('abc1234'));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('双轨提取与 Hermes 4 类负面禁写门禁 + auxiliary 用量入账', async () => {
  const ctx = createIsolatedTestContext('jsll-mem-extract-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const project = storage.createProject({ name: 'PE', rootPath: ctx.workspaceDir });
    const s1 = storage.createSession({ projectId: project.id, title: '提取测试', workspaceRoot: ctx.workspaceDir });
    const turn = storage.createTurn({ id: 't_ext_1', sessionId: s1.id, providerId: 'deepseek', modelId: 'deepseek-chat' });
    storage.upsertMessage({
      id: 'm_u1',
      sessionId: s1.id,
      turnId: turn.id,
      role: 'user',
      content: '以后请称呼我为阿明，记住千万别用 var 声明变量；今天终于搞定这个上线好开心！',
      status: 'completed',
    });
    storage.upsertMessage({
      id: 'm_build_failure', sessionId: s1.id, turnId: turn.id, role: 'tool',
      toolName: 'run_command', content: 'npm run build failed', status: 'failed',
    });
    storage.upsertMessage({
      id: 'm_build_edit', sessionId: s1.id, turnId: turn.id, role: 'tool',
      toolName: 'edit_file', content: 'updated src/config.ts', status: 'completed',
    });
    storage.upsertMessage({
      id: 'm_tool_1',
      sessionId: s1.id,
      turnId: turn.id,
      role: 'tool',
      toolName: 'run_command',
      content: 'npm run build succeeded',
      status: 'completed',
    });

    const auxUsages: unknown[] = [];
    const memory = new MemoryService({
      storage,
      clock,
      isNetworkPreAuthorized: () => true,
      resolveModel: () => ({ providerId: 'deepseek', modelId: 'deepseek-chat' }),
      recordAuxiliaryUsage: (u) => {
        auxUsages.push(u);
      },
      completeOnceDetailed: async () => ({
        text: JSON.stringify([
          {
            layer: 'negative',
            scope: 'project',
            title: '环境缺少命令',
            evidenceStatus: 'verified',
            summary: 'command not found: foo',
            triggerCondition: '跑脚本时',
            tags: ['env'],
          },
          {
            layer: 'negative',
            scope: 'project',
            title: '工具限制',
            evidenceStatus: 'verified',
            summary: '我无法访问外部内网',
            triggerCondition: '访问外部接口',
            tags: ['tool'],
          },
          {
            layer: 'negative',
            scope: 'project',
            title: '瞬态重试',
            evidenceStatus: 'verified',
            summary: '网络超时后重试后通过',
            triggerCondition: '网络请求',
            tags: ['net'],
          },
          {
            layer: 'negative',
            scope: 'project',
            title: '盲试未果',
            evidenceStatus: 'verified',
            summary: '改了参数但仍然失败，无法确定原因',
            triggerCondition: '调试',
            tags: ['debug'],
          },
          {
            layer: 'playbook',
            scope: 'project',
            title: 'Windows UTF-8 无 BOM 写入规范',
            evidenceStatus: 'verified',
            summary: '写 TS 与配置文件必须用 UTF-8 无 BOM，避免解析器识别异常。',
            triggerCondition: '生成或修改项目源码时',
            tags: ['utf8', 'encoding'],
          },
        ]),
        usage: {
          inputTokens: 100,
          outputTokens: 60,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 160,
          cacheInclusion: 'inclusive',
          totalDurationMs: 120,
        },
        truncated: false,
        finishReason: 'stop',
      }),
    });

    // Track 1：纯寒暄不提取（独立无工具轮次）
    const greetingTurn = storage.createTurn({
      id: 't_ext_0',
      sessionId: s1.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    memory.handleTurnCompleted({
      session: s1,
      turn: greetingTurn,
      userText: '你好',
      hadToolCalls: false,
      hadErrorRecovery: false,
    });
    await memory.flushBackgroundTasks();
    assert.equal(memory.listProfiles().total, 0);
    assert.equal(auxUsages.length, 0);

    // Track 1 + Track 2
    memory.handleTurnCompleted({
      session: s1,
      turn,
      userText: '以后请称呼我为阿明，记住千万别用 var 声明变量；今天终于搞定这个上线好开心！',
      hadToolCalls: true,
      hadErrorRecovery: true,
    });
    await memory.flushBackgroundTasks();

    const profiles = memory.listProfiles().items;
    assert.ok(profiles.some((p) => p.category === 'identity' && p.value === '阿明'));
    assert.ok(profiles.some((p) => p.category === 'taboo'));

    const episodes = memory.listEntries({ layer: 'episode' }).items;
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0]?.emotion, 'joy');
    assert.equal(episodes[0]?.scope, 'project');
    assert.ok((episodes[0]?.intensity ?? 0) >= 4);
    assert.ok(episodes[0]?.quoteAnchor);

    // Hermes 4 类负面禁写应全部被拦掉，只有 1 条合法 playbook 落库
    const playbooks = memory.listEntries({ layer: 'playbook' }).items;
    assert.equal(playbooks.length, 1);
    assert.equal(playbooks[0]?.title, 'Windows UTF-8 无 BOM 写入规范');
    assert.equal(memory.listEntries({ layer: 'negative' }).total, 0);

    // auxiliary 用量记录入账
    assert.equal(auxUsages.length, 1);
    assert.equal((auxUsages[0] as { role: string }).role, 'auxiliary');
    assert.equal(memory.getConfig().lastReflectStatus, 'succeeded');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('同轮主动写入与后台自动提取去重：不生成重复称呼或重复共同经历', async () => {
  const ctx = createIsolatedTestContext('jsll-mem-dedupe-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const project = storage.createProject({ name: 'PD', rootPath: ctx.workspaceDir });
    const s1 = storage.createSession({
      projectId: project.id,
      title: '同轮去重测试',
      workspaceRoot: ctx.workspaceDir,
    });
    const turn = storage.createTurn({
      id: 't_dedupe_1',
      sessionId: s1.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const memory = new MemoryService({ storage, clock });
    // Agent 在本轮已经显式写入：称呼（即使传入别名 key='称呼'）与共同经历（episode）
    memory.saveProfile(
      {
        category: 'identity',
        scope: 'global',
        key: '称呼',
        label: '称呼',
        value: '直接称呼用户为 Alice',
        changedBy: 'agent',
      },
      { sessionId: s1.id, turnId: turn.id },
    );
    memory.saveEntry(
      {
        projectId: project.id,
        scope: 'project',
        layer: 'episode',
        title: '记忆系统装机跑通',
        summary: '今天一起把记忆系统正式装机跑通，排查虽累但跑通那一刻很踏实。',
        emotion: '踏实',
        intensity: 4,
      },
      { sessionId: s1.id, turnId: turn.id },
    );

    memory.handleTurnCompleted({
      session: s1,
      turn,
      userText:
        '以后直接叫我 Alice，顺便记一下今天我们把九十里路记忆系统正式装机跑通了，好开心！',
      hadToolCalls: true,
      hadErrorRecovery: false,
    });
    await memory.flushBackgroundTasks();

    const identityProfiles = memory.listProfiles({ category: 'identity' }).items;
    assert.equal(identityProfiles.length, 1, '同轮称呼不得被自动提取再双写第二条');
    assert.equal(identityProfiles[0]?.key, 'preferred_address');

    const episodes = memory.listEntries({ layer: 'episode' }).items;
    assert.equal(episodes.length, 1, '同轮共同经历不得被自动提取再复制一份全局条目');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
