import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { GenuiNode, GenuiSpec } from '../../src/shared/genui/client/spec.js';
import {
  reducePanelEntries,
  removePanelEntry,
  upsertPanelEntry,
  type GenuiPanelEntry,
} from '../../src/shared/genui-state/panel-state.js';
import {
  GENUI_ACTION_QUEUE_LIMIT,
  enqueueGenuiAction,
  foldGenuiActions,
  isSessionRunning,
  type QueuedGenuiAction,
} from '../../src/shared/genui-state/action-queue.js';

// G3 面板停靠与操作队列的纯逻辑测试（渲染层行为由 render.test.tsx 覆盖）。

function spec(
  title: string,
  items: GenuiSpec['items'] = [],
  extra: Partial<GenuiSpec> = {},
): GenuiSpec {
  return { title, items, ...extra };
}

test('面板折叠：单源即内容，append 源并入前文，非 append 源整体替换', () => {
  const a = spec('A', [{ type: 'text', content: 'a1' }]);
  const b = spec('B', [{ type: 'text', content: 'b1' }], { append: true });
  const c = spec('C', [{ type: 'text', content: 'c1' }]);

  assert.equal(reducePanelEntries([]), null);
  assert.deepEqual(reducePanelEntries([{ sourceId: 'a', spec: a, append: false }]), a);

  // A 之后 append B：标题沿用 A，项目追加到尾部。
  const merged = reducePanelEntries([
    { sourceId: 'a', spec: a, append: false },
    { sourceId: 'b', spec: b, append: true },
  ]);
  assert.equal(merged?.title, 'A');
  assert.deepEqual(
    merged?.items.map((node: GenuiNode) => (node as { content?: string }).content),
    ['a1', 'b1'],
  );

  // 不带 append 的 C 替换全部前文。
  const replaced = reducePanelEntries([
    { sourceId: 'a', spec: a, append: false },
    { sourceId: 'b', spec: b, append: true },
    { sourceId: 'c', spec: c, append: false },
  ]);
  assert.equal(replaced?.title, 'C');
  assert.equal(replaced?.items.length, 1);
});

test('面板折叠：同标签页签的追加项合并进同一页签', () => {
  const first = spec('面板', [{ type: 'tabs', tabs: [{ label: '概览', items: [{ type: 'text', content: '一' }] }] }]);
  const second = spec('面板', [
    {
      type: 'tabs',
      tabs: [
        { label: '概览', items: [{ type: 'text', content: '二' }] },
        { label: '明细', items: [{ type: 'text', content: '三' }] },
      ],
    },
  ], { append: true });
  const merged = reducePanelEntries([
    { sourceId: 'a', spec: first, append: false },
    { sourceId: 'b', spec: second, append: true },
  ]);
  const tabs = (merged?.items[0] as { tabs?: Array<{ label: string; items: unknown[] }> }).tabs ?? [];
  assert.deepEqual(tabs.map((tab) => tab.label), ['概览', '明细']);
  assert.equal(tabs[0]?.items.length, 2);
  assert.equal(tabs[1]?.items.length, 1);
});

test('发布源写入：同源原位替换（流式重发不重复追加），新源追加到末尾', () => {
  const entry = (sourceId: string, content: string): GenuiPanelEntry => ({
    sourceId,
    spec: spec(sourceId, [{ type: 'text', content }]),
    append: false,
  });
  const once = upsertPanelEntry([], entry('a', 'v1'));
  const twice = upsertPanelEntry(once, entry('a', 'v2'));
  assert.equal(twice.length, 1);
  assert.deepEqual((twice[0]?.spec.items[0] as { content: string }).content, 'v2');

  const both = upsertPanelEntry(twice, entry('b', 'x'));
  assert.deepEqual(both.map((item) => item.sourceId), ['a', 'b']);
});

test('发布源移除：只删自己的内容，其余顺序不变', () => {
  const entries: GenuiPanelEntry[] = [
    { sourceId: 'a', spec: spec('A'), append: false },
    { sourceId: 'b', spec: spec('B'), append: true },
  ];
  assert.deepEqual(removePanelEntry(entries, 'a').map((item) => item.sourceId), ['b']);
  assert.deepEqual(removePanelEntry(entries, 'missing').map((item) => item.sourceId), ['a', 'b']);
});

test('操作队列：单条直发，多条折叠成一条带 actions 数组的消息', () => {
  assert.equal(foldGenuiActions([]), null);
  const one: QueuedGenuiAction = { action: 'submit', payload: { a: 1 }, queuedAt: '2026-01-01T00:00:00.000Z' };
  assert.deepEqual(foldGenuiActions([one]), { action: 'submit', payload: { a: 1 } });

  const two = foldGenuiActions([
    one,
    { action: 'table-edit', payload: { row: 0 }, queuedAt: '2026-01-01T00:00:01.000Z', source: 'panel' },
  ]);
  assert.equal(two?.action, 'genui-actions');
  assert.equal(two?.payload.count, 2);
  const actions = two?.payload.actions as Array<{ action: string; source?: string }>;
  assert.deepEqual(actions.map((item) => item.action), ['submit', 'table-edit']);
  assert.equal(actions[1]?.source, 'panel');
});

test('操作队列：超出上限丢最旧的并报告丢弃数', () => {
  let queue: QueuedGenuiAction[] = [];
  let totalDropped = 0;
  for (let index = 0; index < GENUI_ACTION_QUEUE_LIMIT + 2; index += 1) {
    const result = enqueueGenuiAction(queue, {
      action: `a${index}`,
      payload: {},
      queuedAt: '2026-01-01T00:00:00.000Z',
    });
    queue = result.queue;
    totalDropped += result.dropped;
  }
  assert.equal(queue.length, GENUI_ACTION_QUEUE_LIMIT);
  // 每次越界只丢一条，累加即总丢弃数。
  assert.equal(totalDropped, 2);
  // 保留的是最新的一批（最早两条被丢弃）。
  assert.equal(queue[0]?.action, 'a2');
});

test('运行判定：running 与 waitingApproval 都算本轮未结束', () => {
  assert.equal(isSessionRunning(['completed']), false);
  assert.equal(isSessionRunning(['running']), true);
  assert.equal(isSessionRunning(['waitingApproval']), true);
  assert.equal(isSessionRunning(['completed', 'running']), true);
});
