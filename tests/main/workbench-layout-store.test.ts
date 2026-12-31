import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  WorkbenchLayoutStore,
  normalizeWorkbenchLayout,
} from '../../src/main/workbench-layout-store.js';
import { isCoreError } from '../../src/core/errors.js';
import { MAX_DETACHED_CONVERSATIONS, type WorkbenchTabState } from '../../src/shared/workbench-window.js';

test('v1 旧布局补空数组，对话窗更新、移动、最大化和删除可落盘重载', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-layout-conv-'));
  try {
    const filePath = path.join(dir, 'workbench-layout.json');
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, layout: { main: {}, detached: [] } }));
    const store = new WorkbenchLayoutStore({ filePath, sessionExists: id => id === 's' });
    assert.deepEqual(store.load().detachedConversations, []);
    const record = { windowId: 'win_conv1', sessionId: 's', bounds: null };
    assert.throws(() => store.upsertDetachedConversation({ ...record, sessionId: 'missing' }), isCoreError);
    store.upsertDetachedConversation(record);
    const windowId = 'win_conv2';
    store.upsertDetachedConversation({ ...record, windowId });
    const bounds = { x: 123, y: 234, width: 740, height: 520 };
    store.setDetachedConversationBounds(windowId, bounds, true);
    store.flush();
    const next = new WorkbenchLayoutStore({ filePath });
    assert.deepEqual(next.load().detachedConversations, [{ windowId, sessionId: 's', bounds, maximized: true }]);
    assert.equal(next.removeDetachedConversation({ windowId: record.windowId }), false);
    assert.equal(next.removeDetachedConversation({ sessionId: 's' }), true);
    next.flush();
    assert.deepEqual(new WorkbenchLayoutStore({ filePath }).load().detachedConversations, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读盘过滤失效会话、非法记录、重复会话和窗口、页签窗冲突，收敛结果立即落盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-layout-invalid-'));
  try {
    const filePath = path.join(dir, 'workbench-layout.json');
    const tab = { id: 'tab_a', kind: 'editor', pane: 'primary', detachedWindowId: 'win_tabs' };
    const valid = { windowId: 'win_good', sessionId: 'ok', bounds: null };
    const layout = {
      main: { tabs: [tab] },
      detached: [{ windowId: 'win_tabs', tabId: tab.id, sessionId: 'tab' }],
      detachedConversations: [
        null, { ...valid, windowId: 'main' }, { ...valid, windowId: 'win_tabs' },
        ...['missing', 'deleted', 'archived', ' ', 'x'.repeat(129)].map(sessionId => ({ ...valid, sessionId })),
        { ...valid, sessionId: ' ok ', maximized: 'true', bounds: {} },
        { ...valid, sessionId: 'other' }, { ...valid, windowId: 'win_other' },
        ...Array.from({ length: 20 }, (_, i) => ({ windowId: 'win_test' + i, sessionId: 's' + i })),
      ],
    };
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, layout }));
    const store = new WorkbenchLayoutStore({
      filePath, sessionExists: () => true,
      conversationSessionExists: id => !['missing', 'deleted', 'archived'].includes(id),
    });
    const snapshot = store.load();
    assert.equal(snapshot.detached.length, 1);
    const rows = snapshot.detachedConversations!;
    assert.equal(rows.length, MAX_DETACHED_CONVERSATIONS);
    assert.deepEqual(rows[0], { ...valid, maximized: false });
    assert.deepEqual(rows.slice(1).map(row => row.sessionId),
      Array.from({ length: MAX_DETACHED_CONVERSATIONS - 1 }, (_, i) => 's' + i));
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).layout.detachedConversations, rows);
    const empty = new WorkbenchLayoutStore({
      filePath: null, sessionExists: () => true, conversationSessionExists: id => id !== 'archived',
    });
    assert.throws(() => empty.upsertDetachedConversation({ ...valid, sessionId: 'archived' }), isCoreError);
    empty.upsertDetachedConversation(valid);
    assert.throws(() => empty.upsertDetachedConversation({ ...valid, sessionId: 'another' }), isCoreError);
    assert.throws(() => store.upsertDetachedConversation({ ...valid, windowId: 'win_tabs' }), isCoreError);
    assert.throws(() => store.upsertDetachedConversation({ windowId: 'win_more', sessionId: 'more', bounds: null }), isCoreError);
    store.upsertDetachedConversation({ ...valid, maximized: true });
    store.flush();
    assert.equal(store.load().detachedConversations?.[0]?.maximized, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createStore(overrides?: {
  filePath?: string | null;
  tabIds?: string[];
  windowIds?: string[];
}) {
  const tabIds = [...(overrides?.tabIds ?? [])];
  const windowIds = [...(overrides?.windowIds ?? [])];
  let tabSeq = 0;
  let winSeq = 0;
  const store = new WorkbenchLayoutStore({
    filePath: overrides?.filePath ?? null,
    newTabId: (kind) => tabIds.shift() ?? `tab_${kind}_gen${(tabSeq += 1)}`,
    newWindowId: () => windowIds.shift() ?? `win_gen${(winSeq += 1)}aaaa`,
  });
  store.load();
  return store;
}

function findTab(tabs: WorkbenchTabState[], id: string): WorkbenchTabState {
  const tab = tabs.find((t) => t.id === id);
  assert.ok(tab, `页签 ${id} 应存在`);
  return tab;
}

test('目录改名更新主窗及独立编辑页签的路径，保留身份、会话和脏状态', () => {
  const store = createStore({ tabIds: ['tab_editor_main', 'tab_editor_peer', 'tab_editor_unrelated', 'tab_changes'] });
  const root = path.resolve('tree');
  const fromPath = path.join(root, 'before');
  const toPath = path.join(root, 'after');
  const original = path.join(fromPath, 'nested', 'text.txt');
  const unrelated = path.join(root, 'before-copy', 'text.txt');
  for (const [kind, sessionId, selectedFilePath] of [
    ['editor', 'parent', original],
    ['editor', 'side', original],
    ['editor', 'parent', unrelated],
    ['changes', 'parent', original],
  ] as const) {
    store.apply({ type: 'add-tab', input: { kind, sessionId, selectedFilePath, pane: 'primary', title: 'text.txt' } });
  }
  store.apply({ type: 'detach', tabId: 'tab_editor_peer', sessionId: 'side', bounds: null });
  for (const tabId of ['tab_editor_main', 'tab_editor_peer']) store.apply({ type: 'set-tab-dirty', tabId, dirty: true });
  const baseline = store.getSnapshot();
  store.renameFilePaths({ fromPath, toPath, isDirectory: true, windows: process.platform === 'win32' });
  const next = store.getSnapshot();
  assert.ok(next.revision > baseline.revision);
  assert.deepEqual(next.detached, baseline.detached);
  assert.equal(next.main.activePrimaryTabId, baseline.main.activePrimaryTabId);
  for (const id of ['tab_editor_main', 'tab_editor_peer']) {
    assert.deepEqual(findTab(next.main.tabs, id), {
      ...findTab(baseline.main.tabs, id), selectedFilePath: path.join(toPath, 'nested', 'text.txt'),
    });
  }
  for (const id of ['tab_editor_unrelated', 'tab_changes']) {
    assert.deepEqual(findTab(next.main.tabs, id), findTab(baseline.main.tabs, id));
  }
});

test('目录改名遇已有目标页签时保留两条路径，未冲突的子路径仍迁移', () => {
  const store = createStore({ tabIds: ['tab_editor_source', 'tab_editor_target', 'tab_editor_free'] });
  const fromPath = path.resolve('before');
  const toPath = path.resolve('after');
  const source = path.join(fromPath, 'draft.txt');
  const target = path.join(toPath, 'draft.txt');
  const free = path.join(fromPath, 'free.txt');
  for (const [pane, selectedFilePath] of [['primary', source], ['secondary', target], ['primary', free]] as const) {
    store.apply({ type: 'add-tab', input: { kind: 'editor', sessionId: 'same-session', title: path.basename(selectedFilePath), selectedFilePath, pane } });
  }
  store.apply({ type: 'detach', tabId: 'tab_editor_target', sessionId: 'same-session', bounds: null });
  store.apply({ type: 'set-tab-dirty', tabId: 'tab_editor_source', dirty: true });
  store.apply({ type: 'set-tab-dirty', tabId: 'tab_editor_target', dirty: true });
  const before = store.getSnapshot();
  assert.equal(findTab(before.main.tabs, 'tab_editor_source').selectedFilePath, source);
  assert.ok(findTab(before.main.tabs, 'tab_editor_target').detachedWindowId);
  const occupied = store.renameFilePaths({ fromPath, toPath, isDirectory: true, windows: process.platform === 'win32' });
  const after = store.getSnapshot();
  assert.deepEqual(occupied, [target]);
  for (const id of ['tab_editor_source', 'tab_editor_target']) {
    assert.deepEqual(findTab(after.main.tabs, id), findTab(before.main.tabs, id));
  }
  assert.equal(findTab(after.main.tabs, 'tab_editor_free').selectedFilePath, path.join(toPath, 'free.txt'));
  assert.deepEqual(after.detached, before.detached);
  assert.ok(after.revision > before.revision);
});

test('布局收敛：未知页签类型、非法 id、指向不存在窗口的页签一律清除', () => {
  const snapshot = normalizeWorkbenchLayout({
    mainBounds: { x: 10, y: 20, width: 1280, height: 820 },
    main: {
      open: true,
      fullscreen: true,
      split: true,
      activePrimaryTabId: 'tab_missing',
      tabs: [
        { id: 'tab_a1', kind: 'terminal', pane: 'primary', title: '终端' },
        { id: 'bad id!', kind: 'terminal', pane: 'primary', title: '非法' },
        { id: 'tab_a2', kind: 'not-a-kind', pane: 'primary', title: '未知类型' },
        {
          id: 'tab_a3',
          kind: 'editor',
          pane: 'primary',
          title: '编辑器',
          detachedWindowId: 'win_missing0000',
        },
      ],
    },
    detached: [
      // 页签不存在 → 窗口记录丢弃（不留幽灵窗口）。
      { windowId: 'win_ghost0001', tabId: 'tab_nope', sessionId: 's1' },
      // 页签存在但没标记该窗口 → 记录丢弃。
      { windowId: 'win_ghost0002', tabId: 'tab_a1', sessionId: 's1' },
    ],
  });

  assert.deepEqual(
    snapshot.main.tabs.map((t) => t.id),
    ['tab_a1', 'tab_a3'],
  );
  assert.equal(snapshot.detached.length, 0);
  assert.equal(findTab(snapshot.main.tabs, 'tab_a3').detachedWindowId, null);
  assert.equal(snapshot.main.activePrimaryTabId, 'tab_a1');
  assert.equal(snapshot.main.split, false);
  assert.deepEqual(snapshot.mainBounds, { x: 10, y: 20, width: 1280, height: 820 });
});

test('布局收敛：会话已不存在的拖出窗口被丢弃，页签回嵌主窗', () => {
  const snapshot = normalizeWorkbenchLayout(
    {
      main: {
        open: true,
        sessionId: 'session_gone',
        tabs: [
          {
            id: 'tab_t1',
            kind: 'terminal',
            pane: 'primary',
            title: '终端',
            detachedWindowId: 'win_alive0001',
          },
        ],
      },
      detached: [
        { windowId: 'win_alive0001', tabId: 'tab_t1', sessionId: 'session_gone' },
      ],
    },
    { sessionExists: (id) => id === 'session_kept' },
  );
  assert.equal(snapshot.detached.length, 0);
  assert.equal(snapshot.main.tabs[0]?.detachedWindowId, null);
  assert.equal(snapshot.main.sessionId, null);
});

test('拖出：页签标记窗口、产生建窗效果，PTY 不因拖出而关闭', () => {
  const store = createStore({
    tabIds: ['tab_term_1'],
    windowIds: ['win_detach01'],
  });
  const added = store.apply({
    type: 'add-tab',
    input: { kind: 'terminal', pane: 'primary', title: '终端' },
  });
  assert.equal(added.snapshot.main.open, true);
  store.apply({ type: 'set-tab-pty', tabId: 'tab_term_1', ptyId: 'pty_abc' });

  const detach = store.apply({
    type: 'detach',
    tabId: 'tab_term_1',
    sessionId: 'session_1',
    bounds: { x: 40, y: 40, width: 900, height: 640 },
  });

  assert.equal(detach.effects.length, 1);
  const effect = detach.effects[0];
  assert.ok(effect && effect.type === 'create-detached');
  assert.equal(effect.record.windowId, 'win_detach01');
  assert.equal(effect.record.tabId, 'tab_term_1');

  const tab = findTab(detach.snapshot.main.tabs, 'tab_term_1');
  assert.equal(tab.detachedWindowId, 'win_detach01');
  // PTY 归属不变：拖出只换宿主窗口，不重建 shell。
  assert.equal(tab.ptyId, 'pty_abc');
  assert.equal(detach.snapshot.detached.length, 1);
});

test('拖出：会话不存在时拒绝，不留幽灵窗口', () => {
  const store = new WorkbenchLayoutStore({
    filePath: null,
    newTabId: () => 'tab_term_1',
    newWindowId: () => 'win_detach01',
    sessionExists: (id) => id === 'session_ok',
  });
  store.load();
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });

  assert.throws(
    () =>
      store.apply({
        type: 'detach',
        tabId: 'tab_term_1',
        sessionId: 'session_gone',
        bounds: null,
      }),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );
  assert.equal(store.getSnapshot().detached.length, 0);
  assert.equal(store.getSnapshot().main.tabs[0]?.detachedWindowId, null);

  // 存在的会话照常放行
  store.apply({ type: 'detach', tabId: 'tab_term_1', sessionId: 'session_ok', bounds: null });
  assert.equal(store.getSnapshot().detached.length, 1);
});

test('拖出：脏编辑器与启动菜单被拒绝，重复拖出被拒绝', () => {
  const store = createStore({ tabIds: ['tab_ed_1', 'tab_menu_1'], windowIds: ['win_d1', 'win_d2'] });
  store.apply({
    type: 'add-tab',
    input: {
      kind: 'editor',
      pane: 'primary',
      title: 'a.ts',
      selectedFilePath: 'D:/ws/a.ts',
    },
  });
  store.apply({
    type: 'add-tab',
    input: { kind: 'menu', pane: 'primary', title: '新标签页' },
  });

  store.apply({ type: 'set-tab-dirty', tabId: 'tab_ed_1', dirty: true });
  assert.throws(
    () => store.apply({ type: 'detach', tabId: 'tab_ed_1', sessionId: 's1', bounds: null }),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );

  store.apply({ type: 'set-tab-dirty', tabId: 'tab_ed_1', dirty: false });
  assert.throws(
    () => store.apply({ type: 'detach', tabId: 'tab_menu_1', sessionId: 's1', bounds: null }),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );

  store.apply({ type: 'detach', tabId: 'tab_ed_1', sessionId: 's1', bounds: null });
  assert.throws(
    () => store.apply({ type: 'detach', tabId: 'tab_ed_1', sessionId: 's1', bounds: null }),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );
});

test('回嵌：页签恢复进主窗原位，产生关窗效果且 PTY 仍在', () => {
  const store = createStore({ tabIds: ['tab_term_1'], windowIds: ['win_detach01'] });
  store.apply({
    type: 'add-tab',
    input: { kind: 'terminal', pane: 'secondary', title: '终端' },
  });
  store.apply({ type: 'main-patch', patch: { split: true } });
  store.apply({ type: 'set-tab-pty', tabId: 'tab_term_1', ptyId: 'pty_keep' });
  store.apply({ type: 'detach', tabId: 'tab_term_1', sessionId: 's1', bounds: null });

  const reattach = store.apply({ type: 'reattach', windowId: 'win_detach01' });

  assert.equal(reattach.snapshot.detached.length, 0);
  const tab = findTab(reattach.snapshot.main.tabs, 'tab_term_1');
  assert.equal(tab.detachedWindowId, null);
  // 原位：仍在副栏，分栏保持打开。
  assert.equal(tab.pane, 'secondary');
  assert.equal(reattach.snapshot.main.split, true);
  assert.equal(tab.ptyId, 'pty_keep');
  assert.deepEqual(
    reattach.effects.map((e) => e.type),
    ['close-detached'],
  );
});

test('关闭页签：终止其 PTY 并收起空工作台', () => {
  const store = createStore({ tabIds: ['tab_term_1'] });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
  store.apply({ type: 'set-tab-pty', tabId: 'tab_term_1', ptyId: 'pty_x' });

  const closed = store.apply({ type: 'close-tab', tabId: 'tab_term_1' });

  assert.equal(closed.snapshot.main.tabs.length, 0);
  assert.equal(closed.snapshot.main.open, false);
  assert.deepEqual(
    closed.effects.filter((e) => e.type === 'close-pty'),
    [{ type: 'close-pty', ptyId: 'pty_x' }],
  );
});

test('关闭页签时其拖出窗口一并关闭，不留幽灵窗口', () => {
  const store = createStore({ tabIds: ['tab_term_1'], windowIds: ['win_detach01'] });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
  store.apply({ type: 'detach', tabId: 'tab_term_1', sessionId: 's1', bounds: null });

  const closed = store.apply({ type: 'close-tab', tabId: 'tab_term_1' });
  assert.equal(closed.snapshot.detached.length, 0);
  assert.ok(closed.effects.some((e) => e.type === 'close-detached'));
});

test('编辑器按同路径复用、更改按类型复用，不重复开页签', () => {
  const store = createStore({ tabIds: ['tab_ed_1', 'tab_ch_1'] });
  store.apply({
    type: 'add-tab',
    input: {
      kind: 'editor',
      pane: 'primary',
      title: 'a.ts',
      selectedFilePath: 'D:/ws/a.ts',
      reuse: 'path',
    },
  });
  store.apply({
    type: 'add-tab',
    input: {
      kind: 'editor',
      pane: 'primary',
      title: 'a.ts',
      selectedFilePath: 'D:/ws/a.ts',
      reuse: 'path',
    },
  });
  assert.equal(store.getSnapshot().main.tabs.length, 1);

  store.apply({
    type: 'add-tab',
    input: { kind: 'changes', pane: 'primary', title: '更改', reuse: 'kind' },
  });
  store.apply({
    type: 'add-tab',
    input: {
      kind: 'changes',
      pane: 'primary',
      title: '更改',
      selectedFilePath: 'D:/ws/b.ts',
      reuse: 'kind',
    },
  });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.main.tabs.length, 2);
  const changes = snapshot.main.tabs.find((t) => t.kind === 'changes');
  assert.equal(changes?.selectedFilePath, 'D:/ws/b.ts');
});

test('关闭分栏：副栏页签并入主栏，选中项回落到主栏首个页签', () => {
  const store = createStore({ tabIds: ['tab_term_1', 'tab_term_2'] });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'secondary', title: '终端' } });
  store.apply({ type: 'main-patch', patch: { split: true } });

  const merged = store.apply({ type: 'main-patch', patch: { split: false } });
  assert.ok(merged.snapshot.main.tabs.every((t) => t.pane === 'primary'));
  assert.equal(merged.snapshot.main.activeSecondaryTabId, null);
  assert.ok(merged.snapshot.main.activePrimaryTabId);
});

test('切会话：工作台收起但页签保留（沿用既有行为）', () => {
  const store = createStore({ tabIds: ['tab_menu_1', 'tab_term_1'] });
  store.apply({ type: 'open-workbench' });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
  const before = store.getSnapshot().main.tabs.length;
  assert.equal(before, 2);

  const switched = store.apply({ type: 'main-patch', patch: { sessionId: 'session_b' } });
  assert.equal(switched.snapshot.main.open, false);
  assert.equal(switched.snapshot.main.sessionId, 'session_b');
  assert.equal(switched.snapshot.main.tabs.length, before);
});

test('持久化：重启按落盘布局还原，损坏文件退回空布局', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-layout-'));
  const filePath = path.join(dir, 'workbench-layout.json');
  try {
    const store = createStore({ filePath, tabIds: ['tab_term_1'], windowIds: ['win_detach01'] });
    store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
    store.apply({ type: 'main-patch', patch: { sessionId: 'session_1', split: true } });
    store.apply({ type: 'detach', tabId: 'tab_term_1', sessionId: 'session_1', bounds: null });
    store.setMainBounds({ x: 100, y: 60, width: 1400, height: 900 });
    store.flush();

    assert.ok(fs.existsSync(filePath), '布局应落盘');

    const reopened = new WorkbenchLayoutStore({ filePath });
    const loaded = reopened.load();
    assert.deepEqual(loaded.mainBounds, { x: 100, y: 60, width: 1400, height: 900 });
    assert.equal(loaded.main.sessionId, 'session_1');
    assert.equal(loaded.main.tabs.length, 1);
    assert.equal(loaded.detached.length, 1);
    assert.equal(loaded.detached[0]?.windowId, 'win_detach01');
    // 重启后 PTY 已不存在，必须清空（否则渲染层会去订阅一个死 shell）。
    assert.equal(loaded.main.tabs[0]?.ptyId, null);

    fs.writeFileSync(filePath, '{ not json', 'utf8');
    const broken = new WorkbenchLayoutStore({ filePath });
    const brokenLayout = broken.load();
    assert.equal(brokenLayout.main.tabs.length, 0);
    assert.equal(brokenLayout.mainBounds, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('快照是深拷贝：外部修改不会污染主进程状态源', () => {
  const store = createStore({ tabIds: ['tab_term_1'] });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
  const snapshot = store.getSnapshot();
  snapshot.main.tabs[0]!.title = '被外部改掉';
  assert.equal(store.getSnapshot().main.tabs[0]?.title, '终端');
});

test('重排页签：reorder-tab 按目标索引移动页签顺序并做越界裁剪', () => {
  const store = createStore({ tabIds: ['tab_1', 'tab_2', 'tab_3'] });
  store.apply({ type: 'add-tab', input: { kind: 'explorer', pane: 'primary', title: '资源管理器' } });
  store.apply({ type: 'add-tab', input: { kind: 'changes', pane: 'primary', title: '更改' } });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });

  const moved = store.apply({ type: 'reorder-tab', tabId: 'tab_3', targetIndex: 0 });
  assert.equal(moved.changed, true);
  assert.deepEqual(
    moved.snapshot.main.tabs.map((t) => t.id),
    ['tab_3', 'tab_1', 'tab_2'],
  );

  const clamped = store.apply({ type: 'reorder-tab', tabId: 'tab_3', targetIndex: 99 });
  assert.equal(clamped.changed, true);
  assert.deepEqual(
    clamped.snapshot.main.tabs.map((t) => t.id),
    ['tab_1', 'tab_2', 'tab_3'],
  );

  const noop = store.apply({ type: 'reorder-tab', tabId: 'tab_missing', targetIndex: 0 });
  assert.equal(noop.changed, false);
});

test('拖出激活页签：主窗 activePrimaryTabId 自动切到相邻的在位页签，回嵌后重新激活', () => {
  const store = createStore({
    tabIds: ['tab_1', 'tab_2', 'tab_3'],
    windowIds: ['win_d1', 'win_d2', 'win_d3'],
  });
  store.apply({ type: 'add-tab', input: { kind: 'explorer', pane: 'primary', title: '资源管理器' } });
  store.apply({ type: 'add-tab', input: { kind: 'changes', pane: 'primary', title: '更改' } });
  store.apply({ type: 'add-tab', input: { kind: 'terminal', pane: 'primary', title: '终端' } });
  store.apply({ type: 'select-tab', tabId: 'tab_2', pane: 'primary' });
  assert.equal(store.getSnapshot().main.activePrimaryTabId, 'tab_2');

  // 拖出中间激活项 tab_2 → 自动切到相邻在位项 tab_3
  const d1 = store.apply({
    type: 'detach',
    tabId: 'tab_2',
    sessionId: 's1',
    bounds: null,
  });
  assert.equal(d1.snapshot.main.activePrimaryTabId, 'tab_3');

  // 拖出末尾激活项 tab_3 → 自动切到仅剩的在位项 tab_1
  const d2 = store.apply({
    type: 'detach',
    tabId: 'tab_3',
    sessionId: 's1',
    bounds: null,
  });
  assert.equal(d2.snapshot.main.activePrimaryTabId, 'tab_1');

  // 拖出最后一个在位项 tab_1 → 主栏无在位页签，activePrimaryTabId 为 null
  const d3 = store.apply({
    type: 'detach',
    tabId: 'tab_1',
    sessionId: 's1',
    bounds: null,
  });
  assert.equal(d3.snapshot.main.activePrimaryTabId, null);

  // 回嵌 win_d2 (tab_3) → 恢复为在位激活页签
  const reattached = store.apply({ type: 'reattach', windowId: 'win_d2' });
  assert.equal(reattached.snapshot.main.activePrimaryTabId, 'tab_3');
});
