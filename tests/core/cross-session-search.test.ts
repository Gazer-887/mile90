import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createIsolatedTestContext } from './test-helpers.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { packMessageForSend } from '../../src/shared/composer-chips.js';

/**
 * 跨会话全文搜索定向单测（E-13）。
 *
 * 守的四条：
 * ① 1 字 / 2 字 / 多字中文与中英混排跨会话全命中；
 * ② 软删、归档、内部消息一律搜不到（缺一条就是隐私泄漏）；
 * ③ 项目与时间范围过滤生效；
 * ④ 标题搜索与正文搜索分两段，且同样屏蔽软删/归档。
 */

function setup() {
  const ctx = createIsolatedTestContext('jsll-search-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
  return { ctx, storage, close() { storage.close(); ctx.cleanup(); } };
}

function seed(storage: SqliteStorage, workspaceRoot: string, title: string, over: Record<string, unknown> = {}) {
  const session = storage.createSession({ workspaceRoot, title, ...over });
  const turn = storage.createTurn({ id: `turn_${session.id}`, sessionId: session.id, providerId: null, modelId: null });
  const say = (id: string, content: string, extra: Record<string, unknown> = {}) =>
    storage.upsertMessage({
      id, sessionId: session.id, turnId: turn.id, role: 'user', content, status: 'completed', ...extra,
    });
  return { session, turn, say };
}

test('宿主搜索摘要解包完整正文，不返回隐藏元数据', () => {
  const f = setup();
  try {
    const session = seed(f.storage, f.ctx.workspaceDir, '检索测试');
    const body = '构建失败，请检查日志';
    session.say('meta_message', packMessageForSend({
      text: body, annotations: [], topLongTexts: [],
      userMeta: { badges: ['goal'], command: 'review', stickers: [{ name: 'hidden.gif', tags: ['hidden-tag'] }] },
    }));
    const result = HostAppRuntime.prototype.searchMessages.call({ storage: f.storage }, { query: '构建失败' });
    assert.deepEqual(result.messages.map(({ messageId, snippet }) => ({ messageId, snippet })), [
      { messageId: 'meta_message', snippet: body },
    ]);
  } finally {
    f.close();
  }
});

test('跨会话检索：1 字 / 2 字 / 多字中文、拉丁与中英混排全命中', () => {
  const f = setup();
  try {
    const a = seed(f.storage, f.ctx.workspaceDir, '会话甲');
    a.say('m1', '帮我检索中文分词');
    const b = seed(f.storage, f.ctx.workspaceDir, '会话乙');
    b.say('m2', '全文检索 with English 混排 v22');
    const c = seed(f.storage, f.ctx.workspaceDir, '会话丙');
    c.say('m3', '完全无关的一条消息');

    const hit = (q: string) => f.storage.searchMessages(q).map((h) => h.messageId);
    assert.deepEqual(hit('中'), ['m1']);
    assert.deepEqual(hit('中文'), ['m1']);
    assert.deepEqual(hit('检索中文'), ['m1']);
    assert.deepEqual(hit('English'), ['m2']);
    assert.deepEqual(hit('混排'), ['m2']);
    assert.deepEqual(hit('检索'), ['m2', 'm1'], '两个会话都命中，按时间倒序');
    assert.deepEqual(hit('无关'), ['m3']);
    assert.deepEqual(hit('不存在'), []);

    // 命中行带会话标题：界面上要显示「哪条会话里的哪句话」。
    const first = f.storage.searchMessages('中文')[0];
    assert.equal(first?.sessionTitle, '会话甲');
    assert.equal(first?.sessionId, a.session.id);
    assert.equal(first?.role, 'user');
    assert.ok(first?.createdAt);
  } finally {
    f.close();
  }
});

test('软删、归档与内部消息一律搜不到', () => {
  const f = setup();
  try {
    const live = seed(f.storage, f.ctx.workspaceDir, '正常会话');
    live.say('m_live', '构建失败的日志');

    const softDeleted = seed(f.storage, f.ctx.workspaceDir, '软删会话');
    softDeleted.say('m_soft', '构建失败的日志');
    f.storage.deleteSession(softDeleted.session.id, false);

    const archived = seed(f.storage, f.ctx.workspaceDir, '归档会话');
    archived.say('m_archived', '构建失败的日志');
    f.storage.setSessionArchived(archived.session.id, true);

    const internal = seed(f.storage, f.ctx.workspaceDir, '内部消息会话');
    internal.say('m_internal', '构建失败的日志', { visibility: 'internal' });

    const ids = f.storage.searchMessages('构建失败').map((h) => h.messageId);
    assert.deepEqual(ids, ['m_live'], '只剩正常会话那条');
  } finally {
    f.close();
  }
});

test('项目与时间范围过滤生效', () => {
  const f = setup();
  try {
    const project = f.storage.createProject({ name: '项目一', rootPath: f.ctx.workspaceDir });
    const inProject = seed(f.storage, f.ctx.workspaceDir, '项目内会话', { projectId: project.id });
    inProject.say('m_proj', '部署脚本报错');
    const outside = seed(f.storage, f.ctx.workspaceDir, '项目外会话');
    outside.say('m_out', '部署脚本报错');

    assert.deepEqual(
      f.storage.searchMessages('部署脚本').map((h) => h.messageId).sort(),
      ['m_out', 'm_proj'],
    );
    assert.deepEqual(
      f.storage.searchMessages('部署脚本', { projectId: project.id }).map((h) => h.messageId),
      ['m_proj'],
    );

    // 时间范围：since 取未来 → 什么都搜不到；until 取过去同理。
    assert.deepEqual(f.storage.searchMessages('部署脚本', { since: '2999-01-01T00:00:00.000Z' }), []);
    assert.deepEqual(f.storage.searchMessages('部署脚本', { until: '2000-01-01T00:00:00.000Z' }), []);
    // limit 生效。
    assert.equal(f.storage.searchMessages('部署脚本', { limit: 1 }).length, 1);
  } finally {
    f.close();
  }
});

test('标题搜索：与正文分两段，同样屏蔽软删与归档', () => {
  const f = setup();
  try {
    seed(f.storage, f.ctx.workspaceDir, '重构搜索模块');
    const soft = seed(f.storage, f.ctx.workspaceDir, '重构旧版搜索');
    f.storage.deleteSession(soft.session.id, false);
    const arch = seed(f.storage, f.ctx.workspaceDir, '重构归档搜索');
    f.storage.setSessionArchived(arch.session.id, true);

    const titles = f.storage.searchSessionTitles('重构').map((h) => h.title);
    assert.deepEqual(titles, ['重构搜索模块']);
    // 空查询返回空（不是全表）。
    assert.deepEqual(f.storage.searchSessionTitles('   '), []);
    assert.deepEqual(f.storage.searchSessionTitles(''), []);
    // 正文搜索不受标题影响：两条路各走各的。
    assert.deepEqual(f.storage.searchMessages('重构'), []);
  } finally {
    f.close();
  }
});

test('搜索不产生副作用：索引行数与消息数不变', () => {
  const f = setup();
  try {
    const s = seed(f.storage, f.ctx.workspaceDir, '副作用检查');
    s.say('m1', '第一条');
    s.say('m2', '第二条');
    const before = f.storage.listMessages(s.session.id).length;
    for (const q of ['第一条', '第二条', '不存在', '  ', 'AND*']) {
      f.storage.searchMessages(q);
      f.storage.searchSessionTitles(q);
    }
    assert.equal(f.storage.listMessages(s.session.id).length, before);
    // 纯标点/空查询返回空，不抛 FTS 语法错。
    assert.deepEqual(f.storage.searchMessages('   '), []);
    assert.deepEqual(f.storage.searchMessages('()^:'), []);
  } finally {
    f.close();
  }
});

test('跨会话检索：仅限 main 会话且标题 LIKE 通配符按字面匹配', () => {
  const f = setup();
  try {
    const main = seed(f.storage, f.ctx.workspaceDir, '进度_50%_完成');
    main.say('m_main', '主会话命中关键词 AlphaTarget');
    const plain = seed(f.storage, f.ctx.workspaceDir, '普通会话标题');
    plain.say('m_plain', '无关文本');
    const side = seed(f.storage, f.ctx.workspaceDir, '进度_50%_侧边', { kind: 'side', parentSessionId: main.session.id });
    side.say('m_side', '侧边子会话 AlphaTarget');
    const subagent = seed(f.storage, f.ctx.workspaceDir, '子代理_50%', { kind: 'subagent', parentSessionId: main.session.id });
    subagent.say('m_sub', '子代理 AlphaTarget');

    const msgHits = f.storage.searchMessages('AlphaTarget');
    assert.deepEqual(msgHits.map((h) => h.sessionId), [main.session.id]);

    assert.deepEqual(f.storage.searchSessionTitles('50%').map((h) => h.title), ['进度_50%_完成']);
    assert.deepEqual(f.storage.searchSessionTitles('_50%').map((h) => h.title), ['进度_50%_完成']);
    assert.deepEqual(f.storage.searchSessionTitles('%').map((h) => h.title), ['进度_50%_完成']);
  } finally {
    f.close();
  }
});
