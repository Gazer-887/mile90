import React from 'react';
import { expect, test, vi } from 'vitest';
import {
  FakeBrowserEnv, extractNodeText, findElements, makeMessage, makeTurn, mountReactTree,
} from './plan18-stage2-ui-harness';
import type { MemoryEvent, TurnMemoryActivityItem, TurnMemoryActivityRecord } from '../../src/shared/contracts';
import { ReplyMemoryActions } from '../../src/renderer/src/components/chat/ReplyMemoryPopover';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import { useTurnMemoryActivity } from '../../src/renderer/src/hooks/useTurnMemoryActivity';

function Reply() {
  const { activity, refresh, markRead } = useTurnMemoryActivity('s');
  return <ReplyMemoryActions content="回答" createdAt="2026-01-01T00:00:00Z" feedback={null}
    onFeedback={() => undefined} activity={activity.get('t')} onRefresh={refresh}
    onMarkRead={() => void markRead('t')} />;
}

test('真实回复操作条随事件刷新，打开清点，轻反馈直达编辑和撤回', async () => {
  let notify: (event: MemoryEvent) => void = () => { throw new Error('尚未订阅'); };
  const item: TurnMemoryActivityItem = {
    id: 'auto', title: '复盘记录', summary: '先备份', origin: 'auto-reflect',
    layer: 'playbook', scope: 'project', status: 'active', updatedAt: '2026-01-01T00:00:00Z',
  };
  const row: TurnMemoryActivityRecord = {
    sessionId: 's', turnId: 't', recalled: [], saved: [], unread: false, updatedAt: item.updatedAt,
  };
  const mark = vi.fn(async () => {
    row.unread = false;
    return { updated: true };
  });
  const active: TurnMemoryActivityItem = { ...item, id: 'active', title: '主动条目', origin: 'active' };
  const update = vi.fn(async (input: { title: string; summary: string }) => Object.assign(active, input));
  const revoke = vi.fn(async () => {
    active.status = 'revoked';
    return { revokedIds: ['active'], cascadedIds: [], skippedCount: 0 };
  });
  const read = vi.fn(async () => [structuredClone(row)]);
  const env = new FakeBrowserEnv({
    memorySubscribe: (fn: typeof notify) => { notify = fn; return () => undefined; },
    memoryGetTurnActivity: read, memoryMarkTurnActivityRead: mark,
    memoryUpdateEntry: update, memoryRevokeEntry: revoke,
  });
  const view = mountReactTree(<Reply />);
  const attr = (name: string) => findElements(view.tree, el => el.props[name] !== undefined);
  const trigger = () => attr('data-memory-trigger');
  const dot = () => attr('data-memory-unread-dot');
  const line = () => attr('data-memory-active-save-line');
  const buttons = (label: string) => findElements(view.tree, el => el.type === 'button' && extractNodeText(el) === label);
  const click = (el: React.ReactElement<Record<string, unknown>>) => {
    expect(el).toBeDefined();
    (el.props.onClick as () => void)();
    view.flush();
  };
  const changed = { type: 'turnActivity.changed', sessionId: 's', turnId: 't' } as const;
  try {
    await view.settle(env);
    expect(attr('data-message-actions')).toHaveLength(1);
    expect(read).toHaveBeenCalledWith({ sessionId: 's' });
    expect(trigger()).toHaveLength(0);
    notify({ ...changed, sessionId: 'other' });
    await view.settle(env);
    expect(read).toHaveBeenCalledTimes(1);
    row.saved.push(item);
    row.unread = true;
    notify(changed);
    await view.settle(env);
    expect(trigger()).toHaveLength(1);
    expect(dot()).toHaveLength(1);
    expect(line()).toHaveLength(0);
    click(trigger()[0]);
    expect(mark).toHaveBeenCalledWith({ sessionId: 's', turnId: 't', seenSavedIds: ['auto'] });
    expect(dot()).toHaveLength(0);
    await view.settle(env);
    for (const label of ['本轮带入', '新保存', '自动复盘']) expect(extractNodeText(view.tree)).toContain(label);
    expect(buttons('查看')).toHaveLength(0);
    expect(update).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    click(trigger()[0]);
    row.saved.push(active);
    notify({ type: 'entry.changed', entryIds: ['active'], action: 'save' });
    await view.settle(env);
    expect(line()).toHaveLength(1);
    expect(dot()).toHaveLength(0);
    click(line()[0]);
    expect(extractNodeText(view.tree)).toContain('主动保存');
    expect(buttons('查看')).toHaveLength(0);
    click(buttons('修改')[0]);
    for (const [type, value] of [['input', '修正标题'], ['textarea', '新摘要']]) {
      const field = findElements(view.tree, el => el.type === type)[0];
      (field.props.onChange as (event: unknown) => void)({ target: { value } });
      view.flush();
    }
    click(buttons('保存')[0]);
    await view.settle(env);
    expect(update).toHaveBeenCalledWith({ id: 'active', title: '修正标题', summary: '新摘要' });
    expect(extractNodeText(line()[0])).toContain('修正标题');
    click(buttons('撤回')[0]);
    await view.settle(env);
    expect(revoke).toHaveBeenCalledWith({ id: 'active' });
    expect(extractNodeText(view.tree)).toContain('已撤回');
    expect(buttons('撤回')).toHaveLength(0);
    expect(line()).toHaveLength(0);
    expect(buttons('修改')).toHaveLength(0);
  } finally {
    view.unmount();
    env.restore();
  }
});

test('修改/撤回失败给角色告警且不伪装成功，同拍连点只发一次撤回，多主动项只计生效项', async () => {
  const a1: TurnMemoryActivityItem = {
    id: 'active-1', title: '第一条主动', summary: '摘要一', origin: 'active',
    layer: 'fact', scope: 'project', status: 'active', updatedAt: '2026-01-01T00:00:00Z',
  };
  const a2: TurnMemoryActivityItem = {
    ...a1, id: 'active-2', title: '第二条主动', summary: '摘要二',
  };
  const row: TurnMemoryActivityRecord = {
    sessionId: 's', turnId: 't', recalled: [], saved: [a1, a2], unread: false, updatedAt: a1.updatedAt,
  };
  let failRevoke = false;
  const update = vi.fn(async () => ({ ...a1 }));
  const revoke = vi.fn(async (input: { id: string }) => {
    if (failRevoke) throw new Error('IPC revoked failed');
    const target = [a1, a2].find(item => item.id === input.id)!;
    target.status = 'revoked';
    return { revokedIds: [input.id], cascadedIds: [], skippedCount: 0 };
  });
  const read = vi.fn(async () => [structuredClone(row)]);
  const env = new FakeBrowserEnv({
    memoryGetTurnActivity: read, memoryRevokeEntry: revoke, memoryUpdateEntry: update,
  });
  const view = mountReactTree(<Reply />);
  const buttons = (label: string) => findElements(view.tree, el => el.type === 'button' && extractNodeText(el) === label);
  const alerts = () => findElements(view.tree, el => el.props.role === 'alert');
  const line = () => findElements(view.tree, el => el.props['data-memory-active-save-line'] !== undefined);
  const click = (el: React.ReactElement<Record<string, unknown>>) => {
    expect(el).toBeDefined();
    (el.props.onClick as () => void)();
    view.flush();
  };
  try {
    await view.settle(env);
    expect(line()).toHaveLength(1);
    expect(extractNodeText(line()[0])).toContain('已保存 2 条记忆');
    click(line()[0]);
    expect(buttons('撤回')).toHaveLength(1);

    failRevoke = true;
    click(buttons('撤回')[0]);
    await view.settle(env);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(alerts()).toHaveLength(1);
    expect(buttons('撤回')).toHaveLength(1);
    expect(a1.status).toBe('active');
    expect(extractNodeText(line()[0])).toContain('已保存 2 条记忆');

    failRevoke = false;
    revoke.mockClear();
    const handler = buttons('撤回')[0].props.onClick as () => void;
    handler();
    handler();
    view.flush();
    await view.settle(env);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(alerts()).toHaveLength(0);
    expect(extractNodeText(line()[0])).toContain('第二条主动');
    expect(extractNodeText(line()[0])).not.toContain('第一条主动');
    expect(buttons('撤回')).toHaveLength(0);
    expect(buttons('修改')).toHaveLength(0);
    expect(extractNodeText(view.tree)).toContain('已撤回');
  } finally {
    view.unmount();
    env.restore();
  }
});

test('同会话乱序刷新不拿旧响应覆盖新状态', async () => {
  let notify: (event: MemoryEvent) => void = () => undefined;
  const makeItem = (title: string): TurnMemoryActivityItem => ({
    id: 'm1', title, summary: '内容', origin: 'active',
    layer: 'fact', scope: 'global', status: 'active', updatedAt: '2026-01-01T00:00:00Z',
  });
  const oldRow: TurnMemoryActivityRecord = {
    sessionId: 's', turnId: 't', recalled: [], saved: [makeItem('旧标题记忆')], unread: false, updatedAt: '2026-01-01T00:00:00Z',
  };
  const newRow: TurnMemoryActivityRecord = {
    ...oldRow, saved: [makeItem('新标题记忆')], updatedAt: '2026-01-01T00:05:00Z',
  };
  let resolveFirst!: (rows: TurnMemoryActivityRecord[]) => void;
  const firstPromise = new Promise<TurnMemoryActivityRecord[]>(resolve => { resolveFirst = resolve; });
  const read = vi.fn()
    .mockImplementationOnce(() => firstPromise)
    .mockImplementation(async () => [structuredClone(newRow)]);
  const env = new FakeBrowserEnv({
    memorySubscribe: (fn: typeof notify) => { notify = fn; return () => undefined; },
    memoryGetTurnActivity: read,
  });
  const view = mountReactTree(<Reply />);
  try {
    await view.settle(env);
    expect(read).toHaveBeenCalledTimes(1);
    expect(findElements(view.tree, el => el.props['data-memory-trigger'] !== undefined)).toHaveLength(0);

    notify({ type: 'entry.changed', entryIds: ['m1'], action: 'update' });
    await view.settle(env);
    expect(read).toHaveBeenCalledTimes(2);
    const line = () => findElements(view.tree, el => el.props['data-memory-active-save-line'] !== undefined);
    expect(line()).toHaveLength(1);
    expect(extractNodeText(line()[0])).toContain('新标题记忆');

    resolveFirst([structuredClone(oldRow)]);
    await view.settle(env);
    expect(line()).toHaveLength(1);
    expect(extractNodeText(line()[0])).toContain('新标题记忆');
    expect(extractNodeText(line()[0])).not.toContain('旧标题记忆');
  } finally {
    view.unmount();
    env.restore();
  }
});

test('切换会话后旧会话迟到响应不写入新会话视图', async () => {
  const rowFor = (sessionId: string, turnId: string, title: string): TurnMemoryActivityRecord => ({
    sessionId, turnId, recalled: [], unread: false, updatedAt: '2026-01-01T00:00:00Z',
    saved: [{
      id: 'm-' + sessionId, title, summary: '内容', origin: 'active',
      layer: 'fact', scope: 'global', status: 'active', updatedAt: '2026-01-01T00:00:00Z',
    }],
  });
  let resolveA!: (rows: TurnMemoryActivityRecord[]) => void;
  const pendingA = new Promise<TurnMemoryActivityRecord[]>(resolve => { resolveA = resolve; });
  const read = vi.fn(async (input: { sessionId: string }) => {
    if (input.sessionId === 'sA') return pendingA;
    return [rowFor('sB', 'tB', 'B会话记忆')];
  });
  function Probe({ sessionId }: { sessionId: string }) {
    const { activity, refresh, markRead } = useTurnMemoryActivity(sessionId);
    const first = Array.from(activity.values())[0];
    return <ReplyMemoryActions content="回答" createdAt="2026-01-01T00:00:00Z" feedback={null}
      onFeedback={() => undefined} activity={first} onRefresh={refresh} onMarkRead={() => void markRead(first?.turnId ?? '')} />;
  }
  const env = new FakeBrowserEnv({ memoryGetTurnActivity: read });
  const view = mountReactTree(<Probe sessionId="sA" />);
  try {
    await view.settle(env);
    expect(read).toHaveBeenCalledWith({ sessionId: 'sA' });
    view.update(<Probe sessionId="sB" />);
    await view.settle(env);
    expect(read).toHaveBeenCalledWith({ sessionId: 'sB' });
    expect(extractNodeText(view.tree)).toContain('B会话记忆');
    expect(extractNodeText(view.tree)).not.toContain('A会话记忆');

    resolveA([rowFor('sA', 'tA', 'A会话记忆')]);
    await view.settle(env);
    expect(extractNodeText(view.tree)).toContain('B会话记忆');
    expect(extractNodeText(view.tree)).not.toContain('A会话记忆');
  } finally {
    view.unmount();
    env.restore();
  }
});

test('TimelineList 真入口：普通轮零记忆图标，图标只挂最后一条带操作条的回复', async () => {
  const recalledItem: TurnMemoryActivityItem = {
    id: 'rec-1', title: '本轮召回经验', summary: '先备份再迁移', origin: undefined,
    layer: 'playbook', scope: 'project', status: 'active', updatedAt: '2026-11-26T00:00:00Z',
  };
  const activityMap: ReadonlyMap<string, TurnMemoryActivityRecord> = new Map([
    ['turn-mem', {
      sessionId: 's', turnId: 'turn-mem', recalled: [recalledItem], saved: [], unread: false,
      updatedAt: '2026-11-26T00:00:00Z',
    }],
  ]);
  const turns = [makeTurn('turn-plain', 's', 'completed'), makeTurn('turn-mem', 's', 'stopped')];
  const messages = [
    makeMessage({ id: 'u1', turnId: 'turn-plain', sessionId: 's', role: 'user', content: '普通提问', seq: 1 }),
    makeMessage({ id: 'a-plain', turnId: 'turn-plain', sessionId: 's', role: 'assistant', content: '普通回复正文', seq: 2 }),
    makeMessage({ id: 'u2', turnId: 'turn-mem', sessionId: 's', role: 'user', content: '长任务提问', seq: 3 }),
    makeMessage({ id: 'a-mid', turnId: 'turn-mem', sessionId: 's', role: 'assistant', status: 'completed', content: '中途已完成片段', seq: 4 }),
    makeMessage({ id: 'a-last', turnId: 'turn-mem', sessionId: 's', role: 'assistant', status: 'stopped', content: '被中止的最终回复', seq: 5 }),
  ];
  const env = new FakeBrowserEnv();
  const view = mountReactTree(
    <TimelineList sessionId="s" turns={turns} messages={messages} fileChanges={[]} approvalAudits={[]}
      onOpenFileDiff={() => undefined} onOpenWorkbenchPreview={() => undefined}
      turnMemoryActivity={activityMap} onMarkTurnMemoryRead={() => undefined} />,
  );
  try {
    await view.settle(env);
    const order: Array<{ kind: 'msg' | 'actions'; el: React.ReactElement<Record<string, unknown>> }> = [];
    const walk = (node: React.ReactNode): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (!React.isValidElement(node)) return;
      const props = node.props as Record<string, unknown> & { children?: React.ReactNode };
      if (typeof props['data-message-id'] === 'string') order.push({ kind: 'msg', el: node as React.ReactElement<Record<string, unknown>> });
      if (props['data-message-actions'] !== undefined) order.push({ kind: 'actions', el: node as React.ReactElement<Record<string, unknown>> });
      walk(props.children);
    };
    walk(view.tree);
    const byReply = new Map<string, number>();
    let currentMsg = '';
    for (const entry of order) {
      if (entry.kind === 'msg') currentMsg = String(entry.el.props['data-message-id']);
      else byReply.set(currentMsg, findElements(entry.el, el => el.props['data-memory-trigger'] !== undefined).length);
    }
    expect(byReply.get('a-plain')).toBe(0);
    expect(byReply.has('a-mid')).toBe(true);
    expect(byReply.get('a-mid')).toBe(0);
    expect(byReply.get('a-last')).toBe(1);
    expect(findElements(view.tree, el => el.props['data-memory-trigger'] !== undefined)).toHaveLength(1);
  } finally {
    view.unmount();
    env.restore();
  }
});
