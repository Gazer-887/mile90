import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  DEFAULT_SCRATCHPAD_COLOR,
  SCRATCHPAD_COLORS,
  type ScratchpadColor,
} from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from './test-helpers.js';

/**
 * 便签纸条墙仓储定向单测（M12-2）。
 *
 * 口径：真 SQLite 落库回读。守的四条：
 * ① CRUD 含 color / pinned / archived / sort_order 全部回读一致；
 * ② 排序是「置顶在前 → sort_order → 创建时间」，不被新建冲掉；
 * ③ 归档是**收走不是删除**，「放回桌面」原样找回；
 * ④ 未知色名回落默认色，不丢整张便签。
 */

function setup() {
  const ctx = createIsolatedTestContext('jsll-scratchpad-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
  return {
    ctx,
    storage,
    close() {
      storage.close();
      ctx.cleanup();
    },
  };
}

test('新建即回读：默认值与显式值都如实落库', () => {
  const f = setup();
  try {
    const plain = f.storage.saveScratchpadNote({ content: '默认便签' });
    assert.equal(plain.color, DEFAULT_SCRATCHPAD_COLOR);
    assert.equal(plain.pinned, false);
    assert.equal(plain.archivedAt, null);
    assert.equal(plain.sortOrder, 0);
    assert.equal(plain.content, '默认便签');

    const custom = f.storage.saveScratchpadNote({
      content: '带颜色', color: 'mint', pinned: true, sortOrder: 3,
    });
    assert.equal(custom.color, 'mint');
    assert.equal(custom.pinned, true);
    assert.equal(custom.sortOrder, 3);

    // 回读一致（不是只在返回值里对）。
    assert.deepEqual(f.storage.getScratchpadNote(custom.id), custom);
    assert.equal(f.storage.listScratchpadNotes(false).length, 2);
  } finally {
    f.close();
  }
});

test('十二色全部可用，未知色名回落默认色而不是丢便签', () => {
  const f = setup();
  try {
    for (const color of SCRATCHPAD_COLORS) {
      const note = f.storage.saveScratchpadNote({ content: color, color });
      assert.equal(note.color, color);
      assert.equal(f.storage.getScratchpadNote(note.id)?.color, color);
    }
    // 库里被手工写成未知色名：读出来回落默认色，内容不丢。
    const hacked = f.storage.saveScratchpadNote({ content: '被改过的便签' });
    const db = f.storage.getStorageMeta().dbPath;
    assert.ok(db);
    const raw = new DatabaseSync(db);
    try {
      raw.prepare('UPDATE scratchpad_notes SET color = ? WHERE id = ?').run('neon', hacked.id);
    } finally {
      raw.close();
    }
    const read = f.storage.getScratchpadNote(hacked.id);
    assert.equal(read?.color, DEFAULT_SCRATCHPAD_COLOR);
    assert.equal(read?.content, '被改过的便签');
  } finally {
    f.close();
  }
});

test('排序：置顶在前，其次 sort_order，最后创建时间；新建不冲掉已有顺序', () => {
  const f = setup();
  try {
    const a = f.storage.saveScratchpadNote({ content: 'A', sortOrder: 2 });
    const b = f.storage.saveScratchpadNote({ content: 'B', sortOrder: 1 });
    const c = f.storage.saveScratchpadNote({ content: 'C', sortOrder: 1 });
    const pinned = f.storage.saveScratchpadNote({ content: '置顶', sortOrder: 9, pinned: true });

    const order = f.storage.listScratchpadNotes(false).map((note) => note.content);
    // 置顶最前；sortOrder=1 的 B、C 按创建时间；sortOrder=2 的 A 最后。
    assert.deepEqual(order, ['置顶', 'B', 'C', 'A']);

    // 新建一张 sort_order 更大的便签：它排在最后，不冲掉 B/C/A 的相对顺序。
    // （默认 sort_order=0 的新便签会排到最前——那是「拖到最前」的语义，不是 bug。）
    f.storage.saveScratchpadNote({ content: '新来的', sortOrder: 5 });
    assert.deepEqual(
      f.storage.listScratchpadNotes(false).map((note) => note.content),
      ['置顶', 'B', 'C', 'A', '新来的'],
    );
    // 取消置顶后回到 sort_order 序列（置顶那张 sort_order=9，排最后）。
    f.storage.saveScratchpadNote({ id: pinned.id, content: pinned.content, pinned: false });
    assert.deepEqual(
      f.storage.listScratchpadNotes(false).map((note) => note.content),
      ['B', 'C', 'A', '新来的', '置顶'],
    );
    assert.ok([a.id, b.id, c.id].every((id) => typeof id === 'string'));
  } finally {
    f.close();
  }
});

test('归档是收走不是删除：桌面不再显示，放回后原样找回', () => {
  const f = setup();
  try {
    const note = f.storage.saveScratchpadNote({
      content: '要收起来的', color: 'sky' as ScratchpadColor, pinned: true, sortOrder: 4,
    });
    const archived = f.storage.saveScratchpadNote({ id: note.id, content: note.content, archived: true });
    assert.ok(archived.archivedAt, '归档必须留下时间戳');
    assert.deepEqual(f.storage.listScratchpadNotes(false), []);
    const inBox = f.storage.listScratchpadNotes(true);
    assert.equal(inBox.length, 1);
    // 颜色、置顶、排序都还在。
    assert.equal(inBox[0]?.color, 'sky');
    assert.equal(inBox[0]?.pinned, true);
    assert.equal(inBox[0]?.sortOrder, 4);

    const back = f.storage.saveScratchpadNote({ id: note.id, content: note.content, archived: false });
    assert.equal(back.archivedAt, null);
    assert.equal(f.storage.listScratchpadNotes(false).length, 1);
    assert.deepEqual(f.storage.listScratchpadNotes(true), []);
  } finally {
    f.close();
  }
});

test('更新只改传入的字段：换色不动内容与排序', () => {
  const f = setup();
  try {
    const note = f.storage.saveScratchpadNote({ content: '原文', color: 'butter', sortOrder: 7 });
    const recolored = f.storage.saveScratchpadNote({ id: note.id, content: note.content, color: 'lavender' });
    assert.equal(recolored.color, 'lavender');
    assert.equal(recolored.content, '原文');
    assert.equal(recolored.sortOrder, 7);
    assert.equal(recolored.pinned, false);

    // 不存在的 id：明确报 notFound，不静默新建一条。
    assert.throws(
      () => f.storage.saveScratchpadNote({ id: 'note_不存在', content: 'x' }),
      /ScratchpadNote/,
    );
  } finally {
    f.close();
  }
});

test('永久删除：删掉后两个列表都查不到；删不存在的返回 false', () => {
  const f = setup();
  try {
    const note = f.storage.saveScratchpadNote({ content: '要删的' });
    assert.equal(f.storage.deleteScratchpadNote(note.id), true);
    assert.equal(f.storage.getScratchpadNote(note.id), null);
    assert.deepEqual(f.storage.listScratchpadNotes(false), []);
    assert.equal(f.storage.deleteScratchpadNote(note.id), false);
    assert.equal(f.storage.deleteScratchpadNote('note_不存在'), false);
  } finally {
    f.close();
  }
});
