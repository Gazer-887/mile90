import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

import React from 'react';
import { expect, it, vi } from 'vitest';
import type { MultiFacetTimeTravelInput, TimeTravelPreview } from '@shared/contracts';
import { TimeTravelDrawer } from '../../src/renderer/src/components/chat/TimeTravelDrawer';

const preview: TimeTravelPreview = {
  revision: 'a'.repeat(64),
  entries: [
    { path: 'C:/work/a.txt', action: 'restore', status: 'ready' },
    { path: 'C:/work/b.txt', action: 'trash', status: 'conflict' },
    { path: 'C:/work/c.txt', action: 'restore', status: 'missingSnapshot' },
  ],
};

type View = Parameters<typeof TimeTravelDrawer>[0]['travel']['view'];

function mount(view: View, running = false, bridge?: Record<string, unknown>) {
  const env = new FakeBrowserEnv(bridge);
  browserFixture.activeEnv = env;
  const travel = {
    available: true, applying: false, running, view, open: vi.fn(async () => undefined),
    close: vi.fn(), confirm: vi.fn(async () => undefined),
  };
  const mounted = mountReactTree(<TimeTravelDrawer travel={travel} />);
  activeUnmounts.push(mounted.unmount);
  return { env, mounted, travel };
}

const labels = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'button').map((element) => extractNodeText(element.props.children as React.ReactNode));

it('预览清单区分可执行与必须跳过的文件，确认只提交预览版本', () => {
  const { mounted, travel } = mount({ target: { sessionId: 's', messageId: 'm' }, phase: 'ready', preview });
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('回溯对话与文件');
  expect(text).toContain('C:/work/a.txt');
  expect(text).toContain('恢复文件');
  expect(text).toContain('移入回收站');
  expect(text).toContain('跳过：文件有其他修改');
  expect(text).toContain('跳过：没有可恢复的版本');
  expect(labels(mounted.tree)).toContain('确认回溯并分叉');
  const confirm = findElements(mounted.tree, (element) => element.type === 'button' &&
    extractNodeText(element.props.children as React.ReactNode) === '确认回溯并分叉')[0]!;
  (confirm.props.onClick as () => void)();
  expect(travel.confirm).toHaveBeenCalledTimes(1);
});

it('运行中、加载与失败状态给出提示且不出现确认入口，无改动时只分叉', () => {
  const running = mount({ target: { sessionId: 's', messageId: 'm' }, phase: 'ready', preview }, true);
  expect(extractNodeText(running.mounted.tree)).toContain('请等当前会话结束后再回溯');
  expect(running.travel.confirm).not.toHaveBeenCalled();

  const loading = mount({ target: { sessionId: 's', messageId: 'm' }, phase: 'loading' });
  expect(extractNodeText(loading.mounted.tree)).toContain('正在检查文件改动');
  expect(findElements(loading.mounted.tree, (element) => element.type === 'button' &&
    extractNodeText(element.props.children as React.ReactNode) === '确认回溯并分叉')
    .every((button) => button.props.disabled === true)).toBe(true);

  const failed = mount({ target: { sessionId: 's', messageId: 'm' }, phase: 'applyFailed' });
  expect(extractNodeText(failed.mounted.tree)).toContain('重新预览');
  expect(labels(failed.mounted.tree)).not.toContain('确认回溯并分叉');

  const empty = mount({ target: { sessionId: 's', messageId: 'm' }, phase: 'ready', preview: { revision: 'b'.repeat(64), entries: [] } });
  expect(extractNodeText(empty.mounted.tree)).toContain('没有可回溯的文件改动');
  expect(labels(empty.mounted.tree)).toContain('仅分叉会话');

  expect(extractNodeText(mount(null).mounted.tree)).not.toContain('回溯对话与文件');
});

function button(tree: React.ReactNode, label: string) {
  return findElements(tree, (element) => element.type === 'button' &&
    extractNodeText(element.props.children as React.ReactNode) === label)[0]!;
}

it('使用当前模式的预览版本，保留冲突状态、文本差异与宿主报错', async () => {
  const target = { sessionId: 's', messageId: 'm' };
  const onPreview = vi.fn(async ({ mode }: MultiFacetTimeTravelInput): Promise<TimeTravelPreview> => ({
    mode, revision: mode === 'files_only' ? 'files-revision' : 'branch-revision',
    entries: mode === 'branch_only' ? [] : preview.entries,
    commandSideEffectNotice: 'Command side effects may remain',
  }));
  const applyTimeTravel = vi.fn()
    .mockRejectedValueOnce({ message: 'Preview became stale', detail: 'a.txt changed on disk' })
    .mockResolvedValueOnce({ session: { id: 'branch' }, entries: [], mode: 'branch_only' });
  const { env, mounted } = mount({ target, phase: 'ready', preview }, false, {
    previewTimeTravel: onPreview, applyTimeTravel,
    getSession: async () => ({
      messages: [{ id: 'm', turnId: 'anchor', createdAt: '2026-12-02T01:00' }],
      turns: [{ id: 'anchor', seq: 0 }, { id: 'later', seq: 1 }],
      fileChanges: [{ turnId: 'later', path: 'c:\\WORK\\a.txt', patch: '-new\n+old' }],
    }),
  });
  const chooseMode = async (index: number) => {
    const radios = findElements(mounted.tree, (node) => node.type === 'input' && node.props.type === 'radio');
    (radios[index]!.props.onChange as () => void)();
    await mounted.settle(env);
  };
  await chooseMode(0);
  expect(onPreview).toHaveBeenLastCalledWith({ ...target, mode: 'files_only' });
  expect(extractNodeText(mounted.tree)).toContain('Command side effects may remain');
  expect(extractNodeText(mounted.tree)).toContain('-new\n+old');
  expect(extractNodeText(mounted.tree)).not.toContain('确认后会新建分叉会话');
  const checkboxes = findElements(mounted.tree, (node) => node.type === 'input' && node.props.type === 'checkbox');
  expect(checkboxes[0]?.props).toMatchObject({ checked: true, disabled: false });
  expect(checkboxes[1]?.props).toMatchObject({ checked: false, disabled: true });
  const toggle = checkboxes[0]!.props.onChange as (event: { target: { checked: boolean } }) => void;
  toggle({ target: { checked: false } });
  mounted.flush();
  expect(button(mounted.tree, '仅恢复文件').props.disabled).toBe(true);
  toggle({ target: { checked: true } });
  mounted.flush();
  (button(mounted.tree, '仅恢复文件').props.onClick as () => void)();
  await mounted.settle(env);
  expect(applyTimeTravel).toHaveBeenCalledWith({ ...target, mode: 'files_only', revision: 'files-revision' });
  expect(extractNodeText(mounted.tree)).toContain('Preview became stale');
  expect(extractNodeText(mounted.tree)).toContain('a.txt changed on disk');
  await chooseMode(2);
  (button(mounted.tree, '仅分叉会话').props.onClick as () => void)();
  await mounted.settle(env);
  expect(applyTimeTravel).toHaveBeenLastCalledWith({ ...target, mode: 'branch_only', revision: 'branch-revision' });
  expect(env.dispatchedEvents).toContainEqual({
    type: 'jsll:time-travel-applied', detail: { sourceSessionId: 's', select: true, result: { session: { id: 'branch' }, entries: [], mode: 'branch_only' } },
  });
});

it('空的默认预览只分叉，离开后完成的请求不关闭新抽屉或抢走会话选择', async () => {
  let resolveApply!: (result: unknown) => void;
  const applyTimeTravel = vi.fn(() => new Promise((resolve) => { resolveApply = resolve; }));
  const target = { sessionId: 's', messageId: 'm' };
  const { env, mounted, travel } = mount({ target, phase: 'ready', preview: { revision: 'empty', entries: [] } }, false, { applyTimeTravel });
  (button(mounted.tree, '仅分叉会话').props.onClick as () => void)();
  expect(applyTimeTravel).toHaveBeenCalledWith({ ...target, mode: 'files_and_branch', revision: 'empty' });
  mounted.unmount();
  const result = { session: { id: 'branch' }, entries: [], mode: 'files_and_branch' };
  resolveApply(result);
  await Promise.resolve();
  await Promise.resolve();
  expect(travel.close).not.toHaveBeenCalled();
  expect(env.dispatchedEvents).toContainEqual({
    type: 'jsll:time-travel-applied', detail: { sourceSessionId: 's', select: false, result },
  });
});

it('有文件回溯结果时停留展示逐项真实回执与分叉状态（不显示可执行），确认进入分叉后再切换', async () => {
  const target = { sessionId: 's', messageId: 'm' };
  const result = {
    session: { id: 'branch-new' },
    entries: preview.entries,
    outcomes: [
      { path: 'C:/work/a.txt', action: 'restore' as const, outcome: 'restored' as const },
      { path: 'C:/work/b.txt', action: 'trash' as const, outcome: 'skippedConflict' as const },
      { path: 'C:/work/c.txt', action: 'restore' as const, outcome: 'skippedMissingSnapshot' as const },
    ],
    branched: true,
    mode: 'files_and_branch' as const,
  };
  const applyTimeTravel = vi.fn().mockResolvedValueOnce(result);
  const { env, mounted, travel } = mount({ target, phase: 'ready', preview }, false, { applyTimeTravel });
  (button(mounted.tree, '确认回溯并分叉').props.onClick as () => void)();
  await mounted.settle(env);
  const text = extractNodeText(mounted.tree);
  expect(travel.close).not.toHaveBeenCalled();
  expect(text).toContain('回溯结果');
  expect(text).toContain('已新建分叉会话；已处理 1 项，跳过 2 项。');
  expect(text).toContain('已恢复');
  expect(text).toContain('已跳过：文件有其他修改（未改动）');
  expect(text).toContain('已跳过：无可用快照（未改动）');
  expect(text).not.toContain('可执行');
  expect(env.dispatchedEvents).toContainEqual({
    type: 'jsll:time-travel-applied', detail: { sourceSessionId: 's', select: false, result },
  });

  (button(mounted.tree, '进入新分叉会话').props.onClick as () => void)();
  expect(travel.close).toHaveBeenCalledTimes(1);
  expect(env.dispatchedEvents).toContainEqual({
    type: 'jsll:time-travel-applied', detail: { sourceSessionId: 's', select: true, result },
  });
});

it('files_only 回溯成功后展示未创建分叉与完成按钮', async () => {
  const target = { sessionId: 's', messageId: 'm' };
  const result = {
    session: { id: 's' },
    entries: [{ path: 'C:/work/a.txt', action: 'restore' as const, outcome: 'ready' as const }],
    outcomes: [{ path: 'C:/work/a.txt', action: 'restore' as const, outcome: 'restored' as const }],
    branched: false,
    mode: 'files_only' as const,
  };
  const { env, mounted, travel } = mount({ target, phase: 'ready', preview: { revision: 'r-files', entries: [{ path: 'C:/work/a.txt', action: 'restore', status: 'ready' }] } }, false, {
    previewTimeTravel: vi.fn().mockResolvedValue({ mode: 'files_only', revision: 'r-files', entries: [{ path: 'C:/work/a.txt', action: 'restore', status: 'ready' }] }),
    applyTimeTravel: vi.fn().mockResolvedValue(result),
  });
  const radios = findElements(mounted.tree, (node) => node.type === 'input' && node.props.type === 'radio');
  (radios[0]!.props.onChange as () => void)();
  await mounted.settle(env);
  (button(mounted.tree, '仅恢复文件').props.onClick as () => void)();
  await mounted.settle(env);
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('未创建分叉，留在当前会话；已处理 1 项，跳过 0 项。');
  expect(button(mounted.tree, '完成')).toBeDefined();
  expect(button(mounted.tree, '进入新分叉会话')).toBeUndefined();
  (button(mounted.tree, '完成').props.onClick as () => void)();
  expect(travel.close).toHaveBeenCalledTimes(1);
});
