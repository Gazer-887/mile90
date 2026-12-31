import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { buildFtsMatchQuery, tokenizeForFts } from '../../src/core/storage/v22-schema.js';
import { createIsolatedTestContext } from './test-helpers.js';

/**
 * v22 迁移与全文检索定向单测（V22-1）。
 *
 * 口径：**真 v21 老库无损升级**——用真 `SqliteStorage` 建库，再手工降级回 v21 形态
 * （删三张新表 + 清版本记录），然后重新打开触发迁移。mock 掉迁移等于测了自己写的 if。
 */

function openStorage(ctx: ReturnType<typeof createIsolatedTestContext>): SqliteStorage {
  return new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
}

function queryDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 把库降级回 v21 形态：删三张新表、清掉 22 版本记录。 */
function downgradeToV21(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      DROP TABLE IF EXISTS session_timers;
      DROP TABLE IF EXISTS scratchpad_notes;
      DROP TABLE IF EXISTS messages_fts;
      DELETE FROM schema_migrations WHERE version = 22;
    `);
  } finally {
    db.close();
  }
}

function seedConversation(storage: SqliteStorage, workspaceRoot: string) {
  const session = storage.createSession({ workspaceRoot, title: 'v22 老库会话' });
  const turn = storage.createTurn({ id: 'turn-v22', sessionId: session.id, providerId: null, modelId: null });
  const say = (id: string, role: 'user' | 'assistant', content: string, over: Record<string, unknown> = {}) =>
    storage.upsertMessage({ id, sessionId: session.id, turnId: turn.id, role, content, status: 'completed', ...over });
  return { session, turn, say };
}

// ---------------------------------------------------------------- 切词与查询构造（纯函数）

test('切词：CJK 逐字、拉丁保整词转小写、标点当分隔', () => {
  assert.equal(tokenizeForFts('中文'), '中 文');
  assert.equal(tokenizeForFts('v22'), 'v22');
  assert.equal(tokenizeForFts('Hello_World'), 'hello_world');
  assert.equal(tokenizeForFts('中文 v22'), '中 文 v22');
  assert.equal(tokenizeForFts('他说「你好」'), '他 说 你 好');
  assert.equal(tokenizeForFts(''), '');
  assert.equal(tokenizeForFts('  ！！！ '), '');
});

test('查询构造：整串包成短语；切不出词返回 null（不是空串）', () => {
  assert.equal(buildFtsMatchQuery('中文'), '"中 文"');
  assert.equal(buildFtsMatchQuery('  '), null);
  assert.equal(buildFtsMatchQuery('()^:'), null);
  // FTS 语法字符与引号不得漏进表达式：拼成短语后只是普通词。
  assert.equal(buildFtsMatchQuery('a"b'), '"a b"');
  assert.equal(buildFtsMatchQuery('AND OR*'), '"and or"');
});

// ---------------------------------------------------------------- 老库升级

test('真 v21 老库升级到 v22：三表就位、历史消息可搜、单份备份、数据零丢失', () => {
  const ctx = createIsolatedTestContext('jsll-v22-legacy-');
  try {
    const first = openStorage(ctx);
    const { session, say } = seedConversation(first, ctx.workspaceDir);
    say('m-cjk', 'user', '帮我检索中文分词');
    say('m-mix', 'assistant', '全文检索 with English 混排 v22');
    say('m-other', 'user', '完全无关的一条消息');
    // 内部消息与流式中间态都不该进索引。
    say('m-internal', 'assistant', '内部消息不该被搜到', { visibility: 'internal' });
    say('m-running', 'assistant', '流式中间态不该被搜到', { status: 'running' });
    const dbPath = first.getStorageMeta().dbPath;
    first.close();

    downgradeToV21(dbPath);
    // 降级后确认回到了 v21 形态（前提校准：不然测的是「没降级也能过」）。
    assert.equal(queryDb(dbPath, (db) => Number(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v)), 21);
    assert.equal(
      queryDb(dbPath, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'messages_fts'").get()),
      undefined,
    );

    const storage = openStorage(ctx);
    try {
      assert.equal(storage.getStorageMeta().schemaVersion, 22);
      // 三张表都在。
      for (const table of ['session_timers', 'scratchpad_notes', 'messages_fts']) {
        assert.ok(
          queryDb(dbPath, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(table)),
          `${table} 必须已建`,
        );
      }
      // 老数据一条不少。
      assert.equal(storage.listMessages(session.id).length, 5);
      assert.equal(storage.getSession(session.id)?.title, 'v22 老库会话');

      // 升级后的历史消息可搜（回填生效）：1 字 / 2 字 / 多字中文、拉丁、中英混排。
      assert.deepEqual(storage.searchMessages('中').map((h) => h.messageId), ['m-cjk']);
      assert.deepEqual(storage.searchMessages('中文').map((h) => h.messageId), ['m-cjk']);
      assert.deepEqual(storage.searchMessages('检索中文').map((h) => h.messageId), ['m-cjk']);
      assert.deepEqual(storage.searchMessages('English').map((h) => h.messageId), ['m-mix']);
      assert.deepEqual(storage.searchMessages('混排').map((h) => h.messageId), ['m-mix']);
      assert.deepEqual(storage.searchMessages('中文分词 with English'), []);
      // 内部消息与流式中间态没进索引。
      assert.deepEqual(storage.searchMessages('不该被搜到'), []);
      // 切不出词直接给空结果，不抛 FTS 语法错。
      assert.deepEqual(storage.searchMessages('   '), []);
    } finally {
      storage.close();
    }

    // 单份备份：升级只备一次，重复打开不再多备。
    const backups = fs
      .readdirSync(ctx.dataDir)
      .filter((name) => name.includes('.bak-pre-v22-') && !name.endsWith('-wal') && !name.endsWith('-shm'));
    assert.equal(backups.length, 1, '必须恰好生成一份 pre-v22 备份');
    // 备份是升级前的 v21 形态：可回滚。
    assert.equal(
      queryDb(path.join(ctx.dataDir, backups[0]!), (db) => Number(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v)),
      21,
    );
  } finally {
    ctx.cleanup();
  }
});

test('幂等：重复打开不重复迁移、不重复备份、不重复回填索引', () => {
  const ctx = createIsolatedTestContext('jsll-v22-idempotent-');
  try {
    const first = openStorage(ctx);
    const { say } = seedConversation(first, ctx.workspaceDir);
    say('m-1', 'user', '幂等校验');
    const dbPath = first.getStorageMeta().dbPath;
    first.close();
    downgradeToV21(dbPath);

    const second = openStorage(ctx);
    second.close();
    const third = openStorage(ctx);
    try {
      assert.equal(third.getStorageMeta().schemaVersion, 22);
      // 重复打开不得让同一条消息出现两行索引（否则搜索结果重复）。
      assert.equal(third.searchMessages('幂等').length, 1);
      assert.equal(
        queryDb(dbPath, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 22").get()?.n)),
        1,
        'v22 迁移记录必须恰好一条',
      );
      assert.equal(
        fs.readdirSync(ctx.dataDir).filter((name) => name.includes('.bak-pre-v22-') && !name.endsWith('-wal') && !name.endsWith('-shm')).length,
        1,
      );
    } finally {
      third.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('极简库（无 sessions / messages）不记版本：不留不可自愈的半形态', () => {
  const ctx = createIsolatedTestContext('jsll-v22-minimal-');
  try {
    const dbPath = path.join(ctx.dataDir, 'minimal.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        CREATE TABLE providers (id TEXT PRIMARY KEY);
        INSERT INTO schema_migrations (version, name, applied_at) VALUES (21, '021_message_requests', '2026-12-04T00:00:00.000Z');
      `);
    } finally {
      db.close();
    }
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      dbPath,
    });
    try {
      // 版本停在 21：等表就绪后还能重跑补建。
      assert.equal(storage.getStorageMeta().schemaVersion, 21);
      assert.equal(
        queryDb(dbPath, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'messages_fts'").get()),
        undefined,
        '缺表时不得建 FTS 表（没有 messages 可索引）',
      );
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------- 写入与清理

test('写入即索引：流式 running 不索引，转完成后可搜；内容改写后不出现旧词', () => {
  const ctx = createIsolatedTestContext('jsll-v22-write-');
  try {
    const storage = openStorage(ctx);
    try {
      const { say } = seedConversation(storage, ctx.workspaceDir);
      say('m-stream', 'assistant', '流式中的内容', { status: 'running' });
      assert.deepEqual(storage.searchMessages('流式'), [], 'running 中间态不得进索引');

      storage.upsertMessage({
        id: 'm-stream', sessionId: storage.listSessions()[0]!.id, turnId: 'turn-v22',
        role: 'assistant', content: '流式完成后的正文', status: 'completed',
      });
      // 命中行自包 6 起多了 sessionTitle / createdAt：按字段断言，不比整对象。
      const hit = storage.searchMessages('流式')[0];
      assert.equal(hit?.messageId, 'm-stream');
      assert.equal(hit?.sessionId, storage.listSessions()[0]!.id);
      assert.equal(hit?.role, 'assistant');
      assert.equal(hit?.snippet, '流式完成后的正文');
      assert.ok(hit?.sessionTitle);
      assert.ok(hit?.createdAt);

      // 改写内容：旧词必须搜不到（先删后插，不是只插）。
      storage.upsertMessage({
        id: 'm-stream', sessionId: storage.listSessions()[0]!.id, turnId: 'turn-v22',
        role: 'assistant', content: '换成了另一段话', status: 'completed',
      });
      assert.deepEqual(storage.searchMessages('流式'), []);
      assert.equal(storage.searchMessages('另一段').length, 1);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('分叉同步索引：子会话里的历史在跨会话搜索中不消失', () => {
  const ctx = createIsolatedTestContext('jsll-v22-fork-');
  try {
    const storage = openStorage(ctx);
    try {
      const { session, say } = seedConversation(storage, ctx.workspaceDir);
      say('m-anchor', 'user', '分叉锚点消息');
      say('m-after', 'assistant', '锚点之后的内容');

      const forked = storage.forkSession({ sessionId: session.id, atMessageId: 'm-anchor' });
      // 锚点及之前的消息：原会话与分叉各一条。
      const anchorHits = storage.searchMessages('分叉锚点');
      assert.equal(anchorHits.length, 2, '原会话与分叉各一条');
      assert.deepEqual(anchorHits.map((hit) => hit.sessionId).sort(), [session.id, forked.id].sort());
      // 锚点之后的消息只属于原会话，分叉里不该有。
      assert.deepEqual(storage.searchMessages('锚点之后').map((hit) => hit.sessionId), [session.id]);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('永久删除：索引行与 worktree/goalCheckpoint 状态一并清掉，软删不动', () => {
  const ctx = createIsolatedTestContext('jsll-v22-delete-');
  try {
    const storage = openStorage(ctx);
    try {
      const { session, say } = seedConversation(storage, ctx.workspaceDir);
      say('m-gone', 'user', '即将被永久删除的内容');
      storage.setAppState(`session:worktree:${session.id}`, { path: 'C:/x' });
      storage.setAppState(`session:goalCheckpoint:${session.id}`, { step: 1 });
      assert.equal(storage.searchMessages('即将被永久删除').length, 1);

      /**
       * 软删：会话还在（能恢复），但搜索**不再命中**（包 6 起的硬过滤）。
       *
       * 为什么改口径：软删的内容会在「最近」里消失，用户看不到却能搜到，
       * 搜到了点进去又是一个空会话——那比搜不到更糟。
       */
      storage.deleteSession(session.id, false);
      assert.deepEqual(storage.searchMessages('即将被永久删除'), []);
      // 状态键不动：软删只置 deleted_at，恢复后一切照旧。
      assert.ok(storage.getAppState(`session:worktree:${session.id}`));

      // 永删：索引与两条状态都清干净——否则会话没了还能搜到内容。
      storage.deleteSession(session.id, true);
      assert.deepEqual(storage.searchMessages('即将被永久删除'), []);
      // 缺键时 getAppState 返回 undefined（不是 null）。
      assert.equal(storage.getAppState(`session:worktree:${session.id}`), undefined);
      assert.equal(storage.getAppState(`session:goalCheckpoint:${session.id}`), undefined);

      /**
       * 必须直接查索引表：`searchMessages` 里的 `JOIN messages/sessions` 会把
       * 指向已删会话的索引行过滤掉，于是「永删没清索引」这个缺陷在搜索结果里看不出来——
       * 但那些行会随会话删除越积越多。断言索引表本身为空，才是真正在守这条契约。
       */
      const dbPath = storage.getStorageMeta().dbPath;
      assert.equal(
        queryDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM messages_fts').get()?.n)),
        0,
        '永删后索引表不得留下孤儿行',
      );
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});
