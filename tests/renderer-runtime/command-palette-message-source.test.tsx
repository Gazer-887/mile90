import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

import React from 'react';
import { expect, it, vi } from 'vitest';
import type { EffectiveShortcuts } from '@shared/shortcuts';
import { getLocale, setActiveLocale } from '@shared/i18n/index.js';
import { CommandPalette } from '../../src/renderer/src/components/common/CommandPalette';
import type { PaletteEntry } from '../../src/renderer/src/services/command-palette-index';

/**
 * 命令面板异步消息搜索（E-13）。
 *
 * 守的核心一条：消息正文命中**不能**被同步 `searchPalette` 二次过滤掉。
 * 那条路按 label/detail/keywords 打分，而命中是 FTS5 在库里按切词算的——
 * 再按标题打一次分，中文短查询会大面积假阴性。
 */

const shortcuts = {} as EffectiveShortcuts;

const entry = (over: Partial<PaletteEntry> = {}): PaletteEntry => ({
  id: 'cmd:1', group: 'action', label: '打开设置', run: vi.fn(), ...over,
});

function mount(messageSource?: Parameters<typeof CommandPalette>[0]['messageSource']) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const onClose = vi.fn();
  const mounted = mountReactTree(
    <CommandPalette
      open
      entries={[entry()]}
      shortcuts={shortcuts}
      messageSource={messageSource}
      onClose={onClose}
    />,
  );
  activeUnmounts.push(mounted.unmount);
  return { mounted, onClose };
}

const input = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'input')[0];

const type = (tree: React.ReactNode, value: string) => {
  (input(tree).props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
};

/** 推进假环境的定时器（防抖用的是 window.setTimeout，在 FakeBrowserEnv 里手动推进）。 */
const settle = async (mounted: ReturnType<typeof mountReactTree>) => {
  for (let step = 0; step < 6; step += 1) await Promise.resolve();
  (browserFixture.activeEnv as FakeBrowserEnv).flushTimers(500);
  for (let step = 0; step < 6; step += 1) await Promise.resolve();
  mounted.flush();
};

it('异步消息段独立成组：正文命中即使 detail/keywords 不含查询词也照样显示', async () => {
  const load = vi.fn(async () => [
    entry({ id: 'msg:m1', group: 'session', label: '…构建失败的那段日志…', detail: '某会话' }),
  ]);
  const { mounted } = mount({ key: 'src', load });
  type(mounted.tree, '构建失败');
  mounted.flush();
  await settle(mounted);

  expect(load).toHaveBeenCalledExactlyOnceWith('构建失败');
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('消息正文');
  // 关键：label 含查询词但 detail/keywords 没有——同步打分若参与就会筛掉它。
  expect(text).toContain('构建失败的那段日志');
  expect(text).toContain('某会话');
});

it('语言热切更新已打开的命令面板与异步结果分组，保留查询及结果', async () => {
  const previousLocale = getLocale();
  setActiveLocale('zh-CN');
  try {
    const load = vi.fn(async () => [entry({ id: 'msg:m2', group: 'session', label: '原有命中' })]);
    const { mounted } = mount({ key: 'src', load });
    type(mounted.tree, '原有');
    await settle(mounted);
    expect(input(mounted.tree).props['aria-label']).toBe('搜索命令');
    expect(extractNodeText(mounted.tree)).toContain('消息正文');

    setActiveLocale('en-US');

    expect(input(mounted.tree).props).toMatchObject({ 'aria-label': 'Search commands', value: '原有' });
    expect(extractNodeText(mounted.tree)).toContain('Message content');
    expect(extractNodeText(mounted.tree)).toContain('原有命中');
    expect(load).toHaveBeenCalledExactlyOnceWith('原有');
  } finally {
    setActiveLocale(previousLocale);
  }
});

it('150ms 防抖：连续打字只发最后一次查询', async () => {
  const load = vi.fn(async () => []);
  const { mounted } = mount({ key: 'src', load });
  for (const value of ['构', '构建', '构建失败']) {
    type(mounted.tree, value);
    mounted.flush();
    await Promise.resolve();
  }
  await settle(mounted);

  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledExactlyOnceWith('构建失败');
});

it('空查询不打库；加载失败不炸面板', async () => {
  const load = vi.fn(async () => []);
  const empty = mount({ key: 'src', load });
  type(empty.mounted.tree, '   ');
  empty.mounted.flush();
  await settle(empty.mounted);
  expect(load).not.toHaveBeenCalled();

  // 查询词换成能命中命令条目的「设置」：这样才能同时断言
  // 「命令条目照常显示」与「消息段不出现」。
  const failing = vi.fn(async () => { throw new Error('宿主没接搜索'); });
  const second = mount({ key: 'src2', load: failing });
  type(second.mounted.tree, '设置');
  second.mounted.flush();
  await settle(second.mounted);
  expect(failing).toHaveBeenCalled();
  expect(extractNodeText(second.mounted.tree)).not.toContain('消息正文');
  expect(extractNodeText(second.mounted.tree)).toContain('打开设置');
});

it('没有 messageSource 时面板照常工作（宿主未接搜索）', async () => {
  const { mounted } = mount(undefined);
  type(mounted.tree, '设置');
  mounted.flush();
  await settle(mounted);
  expect(extractNodeText(mounted.tree)).toContain('打开设置');
  expect(extractNodeText(mounted.tree)).not.toContain('消息正文');
});

it('选中异步条目照样关面板（run 由 onAfterClose 触发）', async () => {
  const run = vi.fn();
  const load = vi.fn(async () => [entry({ id: 'msg:m2', group: 'session', label: '命中的那句', run })]);
  const { mounted, onClose } = mount({ key: 'src', load });
  type(mounted.tree, '命中');
  mounted.flush();
  await settle(mounted);

  const option = findElements(mounted.tree, (element) =>
    element.type === 'button' && element.props.role === 'option' &&
    extractNodeText(element.props.children as React.ReactNode).includes('命中的那句'))[0];
  expect(option, '异步条目必须可选').toBeDefined();
  (option.props.onClick as () => void)();
  expect(onClose).toHaveBeenCalledTimes(1);
});
