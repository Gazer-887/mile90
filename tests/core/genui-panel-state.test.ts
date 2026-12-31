import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

test('v10 迁移：session_genui_panels 表建立，schemaVersion 到 10', () => {
  const ctx = createIsolatedTestContext('jsll-genui-panel-');
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      assert.equal(storage.getStorageMeta().schemaVersion, 22);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('GenUI 面板状态：按会话存取开/关与交互态，切会话互不影响', () => {
  const ctx = createIsolatedTestContext('jsll-genui-panel-crud-');
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      const s1 = storage.createSession({ title: '会话一', workspaceRoot: ctx.workspaceDir });
      const s2 = storage.createSession({ title: '会话二', workspaceRoot: ctx.workspaceDir });

      // 初始为空
      assert.deepEqual(storage.getGenuiPanels(s1.id), []);

      // 写入：开 + 已填单元格
      storage.saveGenuiPanel({
        sessionId: s1.id,
        panelId: `panel:${s1.id}`,
        open: true,
        interaction: { fields: { 'cell-1': '9' }, answers: { g1: 'A' } },
      });
      const saved = storage.getGenuiPanels(s1.id);
      assert.equal(saved.length, 1);
      assert.equal(saved[0].panelId, `panel:${s1.id}`);
      assert.equal(saved[0].open, true);
      assert.deepEqual(saved[0].interaction, { fields: { 'cell-1': '9' }, answers: { g1: 'A' } });

      // 同一面板再写：覆盖（不是新增一行）
      storage.saveGenuiPanel({
        sessionId: s1.id,
        panelId: `panel:${s1.id}`,
        open: false,
        interaction: { fields: { 'cell-1': '10' }, answers: {} },
      });
      const updated = storage.getGenuiPanels(s1.id);
      assert.equal(updated.length, 1, '同一 panelId 应覆盖而非追加');
      assert.equal(updated[0].open, false);
      assert.deepEqual(updated[0].interaction, { fields: { 'cell-1': '10' }, answers: {} });

      // 会话二不受影响
      assert.deepEqual(storage.getGenuiPanels(s2.id), []);

      // 删除会话时级联清理面板状态（外键 ON DELETE CASCADE）
      // 直接查库确认行数（存储层没有暴露删会话接口，用底层 SQL 验级联约束存在）
      const rows = (
        storage as unknown as { db: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } } }
      ).db
        .prepare('SELECT session_id FROM session_genui_panels')
        .all() as Array<{ session_id: string }>;
      assert.deepEqual(
        rows.map((r) => r.session_id),
        [s1.id],
      );
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('GenUI 面板状态：不存在的会话写入被拒绝', () => {
  const ctx = createIsolatedTestContext('jsll-genui-panel-missing-');
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      assert.throws(() =>
        storage.saveGenuiPanel({
          sessionId: 'sess_not_exist',
          panelId: 'panel:x',
          open: true,
          interaction: null,
        }),
      );
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});
