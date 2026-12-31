import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

import React from 'react';
import { expect, it, vi } from 'vitest';
import type { ScratchpadNote } from '@shared/contracts';
import { QuickNotePopover } from '../../src/renderer/src/components/scratchpad/QuickNotePopover';

const stamp = '2026-12-04T00:00:00.000Z';

function note(over: Partial<ScratchpadNote> = {}): ScratchpadNote {
  return {
    id: 'note_1', content: '', color: 'butter', pinned: false, archivedAt: null,
    sortOrder: 0, projectId: null, sessionId: null, createdAt: stamp, updatedAt: stamp, ...over,
  };
}

function mount(over: {
  scratchpad?: Partial<Parameters<typeof QuickNotePopover>[0]['scratchpad']>;
  canFillDraft?: boolean;
  onFillDraft?: (content: string) => void;
  onAttachNote?: Parameters<typeof QuickNotePopover>[0]['onAttachNote'];
  onSetGoal?: Parameters<typeof QuickNotePopover>[0]['onSetGoal'];
} = {}) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const scratchpad = {
    available: true,
    notes: [] as ScratchpadNote[],
    archivedNotes: [],
    loading: false,
    saving: false,
    refresh: vi.fn(async () => undefined),
    create: vi.fn(async () => note({ id: 'note_new' })),
    update: vi.fn(async () => note()),
    setColor: vi.fn(async () => undefined),
    togglePin: vi.fn(async () => undefined),
    archive: vi.fn(async () => undefined),
    unarchive: vi.fn(async () => undefined),
    remove: vi.fn(async () => true),
    reorder: vi.fn(async () => undefined),
    ...over.scratchpad,
  };
  const onFillDraft = over.onFillDraft ?? vi.fn();
  const mounted = mountReactTree(
    <QuickNotePopover
      scratchpad={scratchpad}
      onFillDraft={onFillDraft}
      canFillDraft={over.canFillDraft ?? true}
      onAttachNote={over.onAttachNote}
      onSetGoal={over.onSetGoal}
    />,
  );
  activeUnmounts.push(mounted.unmount);
  return { mounted, scratchpad, onFillDraft };
}

const buttons = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'button');

const openPopover = (mounted: ReturnType<typeof mountReactTree>) => {
  const trigger = buttons(mounted.tree).find((element) => element.props['aria-label'] === '速记');
  expect(trigger, '速记触发器').toBeDefined();
  (trigger!.props.onClick as () => void)();
  mounted.flush();
};

const textarea = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'textarea')[0];

const type = (tree: React.ReactNode, value: string) => {
  const field = textarea(tree);
  (field.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
};

it('未接入便签时不渲染入口（不给一个点了必炸的按钮）', () => {
  const { mounted } = mount({ scratchpad: { available: false } });
  expect(buttons(mounted.tree)).toHaveLength(0);
});

it('速记内容为空时两个动作都禁用；写完才可提交', () => {
  const { mounted } = mount();
  openPopover(mounted);
  for (const label of ['存为便签', '填入输入台']) {
    const button = buttons(mounted.tree).find((element) =>
      extractNodeText(element.props.children as React.ReactNode) === label);
    expect(button!.props.disabled, label).toBe(true);
  }
  type(mounted.tree, '想到一件事');
  mounted.flush();
  for (const label of ['存为便签', '填入输入台']) {
    const button = buttons(mounted.tree).find((element) =>
      extractNodeText(element.props.children as React.ReactNode) === label);
    expect(button!.props.disabled, label).toBe(false);
  }
});

it('没有活跃会话时禁用「填入输入台」，存为便签仍可用', () => {
  const { mounted, onFillDraft } = mount({ canFillDraft: false });
  openPopover(mounted);
  type(mounted.tree, '没会话时也能记');
  mounted.flush();
  const fill = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '填入输入台');
  expect(fill!.props.disabled).toBe(true);
  expect(fill!.props.title).toContain('没有活跃会话');
  const save = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '存为便签');
  expect(save!.props.disabled).toBe(false);
  (save!.props.onClick as () => void)();
  expect(onFillDraft).not.toHaveBeenCalled();
});

it('填入输入台走追加回调并清空草稿；不落库', () => {
  const { mounted, scratchpad, onFillDraft } = mount();
  openPopover(mounted);
  type(mounted.tree, '填进输入台的话');
  mounted.flush();
  const fill = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '填入输入台');
  (fill!.props.onClick as () => void)();
  mounted.flush();
  // 追加由调用方做（走 decode/encode 保住既有胶囊），这里只验证回调拿到原文。
  expect(onFillDraft).toHaveBeenCalledExactlyOnceWith('填进输入台的话');
  expect(scratchpad.create).not.toHaveBeenCalled();
  expect(scratchpad.update).not.toHaveBeenCalled();
});

it('存为便签：最近一张是空便签时填它，否则新建；提交后清空并收起', () => {
  const fresh = mount({ scratchpad: { notes: [] } });
  openPopover(fresh.mounted);
  type(fresh.mounted.tree, '新的便签');
  fresh.mounted.flush();
  const save = buttons(fresh.mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '存为便签');
  (save!.props.onClick as () => void)();
  expect(fresh.scratchpad.create).toHaveBeenCalledExactlyOnceWith({ content: '新的便签' });

  // 桌面已有一张空便签：填它而不是再造一张。
  const reuse = mount({ scratchpad: { notes: [note({ id: 'note_blank', content: '   ' })] } });
  openPopover(reuse.mounted);
  type(reuse.mounted.tree, '填进空便签');
  reuse.mounted.flush();
  const save2 = buttons(reuse.mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '存为便签');
  (save2!.props.onClick as () => void)();
  expect(reuse.scratchpad.update).toHaveBeenCalledExactlyOnceWith('note_blank', { content: '填进空便签' });
  expect(reuse.scratchpad.create).not.toHaveBeenCalled();

  // 有内容的旧便签：必须新建，不悄悄并进旧便签（否则用户找不到刚写的字）。
  const alongside = mount({ scratchpad: { notes: [note({ id: 'note_full', content: '已有内容' })] } });
  openPopover(alongside.mounted);
  type(alongside.mounted.tree, '第二条');
  alongside.mounted.flush();
  const save3 = buttons(alongside.mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '存为便签');
  (save3!.props.onClick as () => void)();
  expect(alongside.scratchpad.create).toHaveBeenCalledExactlyOnceWith({ content: '第二条' });
  expect(alongside.scratchpad.update).not.toHaveBeenCalled();
});

it('保存期间用户续写：保留最新草稿，不因回执而清空或关窗（R46 B#20）', async () => {
  let resolveCreate!: (value: ScratchpadNote) => void;
  const create = vi.fn(() => new Promise<ScratchpadNote>((resolve) => {
    resolveCreate = resolve;
  }));
  const { mounted } = mount({ scratchpad: { notes: [], create } });
  openPopover(mounted);
  type(mounted.tree, '初始想法');
  mounted.flush();
  const save = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '存为便签');
  (save!.props.onClick as () => void)();
  mounted.flush();
  // 回执未到时用户继续写。
  type(mounted.tree, '初始想法 续写');
  mounted.flush();
  resolveCreate(note({ id: 'note_new', content: '初始想法' }));
  await Promise.resolve();
  mounted.flush();
  // 只移除已提交前缀，保留续写内容，浮窗不关。
  expect(textarea(mounted.tree)!.props.value).toBe('续写');
});

it('优先露出置顶便签快览，并可直接作为附件导入当前会话', () => {
  const onAttachNote = vi.fn();
  const { mounted } = mount({
    scratchpad: { notes: [note({ id: 'pinned_1', content: '置顶的想法', pinned: true })] },
    onAttachNote,
  });
  openPopover(mounted);
  expect(extractNodeText(mounted.tree)).toContain('置顶便签');
  expect(extractNodeText(mounted.tree)).toContain('置顶的想法');
  const attach = buttons(mounted.tree).find((element) =>
    element.props['aria-label'] === '作为附件导入');
  expect(attach).toBeDefined();
  expect(attach!.props.disabled).toBe(false);
  (attach!.props.onClick as () => void)();
  expect(onAttachNote).toHaveBeenCalledExactlyOnceWith({
    id: 'pinned_1',
    content: '置顶的想法',
    color: 'butter',
  });
});

it.each([
  ['初始目标', undefined],
  ['初始目标 续写', '续写'],
  ['重新编辑的目标', '重新编辑的目标'],
])('设为目标回执到达时按草稿快照收口（%s）', async (current, remaining) => {
  const receipt = Promise.withResolvers<void>();
  const onSetGoal = vi.fn(() => receipt.promise);
  const { mounted } = mount({ onSetGoal });
  openPopover(mounted);
  type(mounted.tree, '初始目标');
  mounted.flush();
  const goal = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '设为当前会话目标');
  expect(goal?.props.disabled).toBe(false);
  (goal!.props.onClick as () => void)();
  expect(onSetGoal).toHaveBeenCalledExactlyOnceWith('初始目标');
  type(mounted.tree, current);
  mounted.flush();
  receipt.resolve();
  await receipt.promise;
  mounted.flush();
  expect(textarea(mounted.tree)?.props.value).toBe(remaining);
});
