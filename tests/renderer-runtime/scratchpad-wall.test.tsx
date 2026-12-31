import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

import React from 'react';
import { expect, it, vi } from 'vitest';
import { SCRATCHPAD_COLORS, type SaveScratchpadNoteInput, type ScratchpadNote } from '@shared/contracts';
import { getLocale, setActiveLocale } from '@shared/i18n/index.js';
import { ScratchpadWall } from '../../src/renderer/src/components/scratchpad/ScratchpadWall';
import { useScratchpad, type ScratchpadState } from '../../src/renderer/src/hooks/useScratchpad';

const stamp = '2026-12-04T00:00:00.000Z';

function note(over: Partial<ScratchpadNote> = {}): ScratchpadNote {
  return {
    id: 'note_1', content: '第一条便签', color: 'butter', pinned: false, archivedAt: null,
    sortOrder: 0, projectId: null, sessionId: null, createdAt: stamp, updatedAt: stamp, ...over,
  };
}

function mount(
  over: Partial<Parameters<typeof ScratchpadWall>[0]['scratchpad']> = {},
  onAttachNote?: Parameters<typeof ScratchpadWall>[0]['onAttachNote'],
) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const scratchpad = {
    available: true,
    notes: [note()],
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
    ...over,
  };
  const mounted = mountReactTree(<ScratchpadWall scratchpad={scratchpad} onAttachNote={onAttachNote} />);
  activeUnmounts.push(mounted.unmount);
  return { mounted, scratchpad };
}

const buttons = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'button');

const byLabel = (tree: React.ReactNode, label: string) =>
  buttons(tree).find((element) => element.props['aria-label'] === label);

const click = (tree: React.ReactNode, label: string) => {
  const button = byLabel(tree, label);
  expect(button, label).toBeDefined();
  (button!.props.onClick as () => void)();
};

const textareaValue = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'textarea')[0]?.props.value as string;

it('同一便签的失焦、换色、置顶和拖拽依序保存，最终保留全部新字段', async () => {
  const firstWrite = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const disk = new Map([['note_1', note()], ['note_2', note({ id: 'note_2', sortOrder: 10 })]]);
  const save = vi.fn(async (input: SaveScratchpadNoteInput) => {
    const id = input.id!;
    if (id === 'note_1' && input.content === '失焦保存的正文' && !input.pinned) {
      started.resolve();
      await firstWrite.promise;
    }
    const saved = { ...disk.get(id)!, ...input, id };
    disk.set(id, saved);
    return saved;
  });
  browserFixture.activeEnv = new FakeBrowserEnv({
    listScratchpadNotes: async (archived: boolean) => archived ? [] : [...disk.values()],
    saveScratchpadNote: save,
  });
  let state!: ScratchpadState;
  function Harness() {
    state = useScratchpad();
    return null;
  }
  const mounted = mountReactTree(<Harness />);
  activeUnmounts.push(mounted.unmount);
  await state.refresh();
  mounted.flush();
  expect(state.notes).toHaveLength(2);
  const edit = state.update('note_1', { content: '失焦保存的正文' });
  await started.promise;
  const color = state.setColor('note_1', 'mint');
  const pin = state.togglePin('note_1');
  const order = state.reorder(['note_2', 'note_1']);
  await state.refresh();
  const callsBeforeReceipt = save.mock.calls.filter(([input]) => input.id === 'note_1').length;
  firstWrite.resolve();
  await Promise.all([edit, color, pin, order]);
  mounted.flush();
  expect(callsBeforeReceipt).toBe(1);
  const expected = { content: '失焦保存的正文', color: 'mint', pinned: true, sortOrder: 10 };
  expect(disk.get('note_1')).toMatchObject(expected);
  expect(state.notes.find((item) => item.id === 'note_1')).toMatchObject(expected);
  expect(disk.get('note_2')?.sortOrder).toBe(0);
  expect(state.saving).toBe(false);
});

it('语言热切更新便签墙的标签，保留编辑内容与便签身份', () => {
  const previousLocale = getLocale();
  setActiveLocale('zh-CN');
  try {
    const { mounted, scratchpad } = mount();
    const textarea = findElements(mounted.tree, (element) => element.type === 'textarea')[0]!;
    (textarea.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '编辑中的内容' } });
    click(mounted.tree, '调色板');
    mounted.flush();
    expect(byLabel(mounted.tree, '暖鹅黄')).toBeDefined();
    expect(textareaValue(mounted.tree)).toBe('编辑中的内容');

    setActiveLocale('en-US');

    expect(byLabel(mounted.tree, 'Butter yellow')).toBeDefined();
    expect(byLabel(mounted.tree, '暖鹅黄')).toBeUndefined();
    expect(textareaValue(mounted.tree)).toBe('编辑中的内容');
    click(mounted.tree, 'Archive');
    expect(scratchpad.archive).toHaveBeenCalledExactlyOnceWith('note_1');
  } finally {
    setActiveLocale(previousLocale);
  }
});

it('桌面视图：显示便签、十二个色点可换色、置顶与归档各发一次请求', () => {
  const { mounted, scratchpad } = mount();
  // 便签内容在 textarea 的 value 上（extractNodeText 只读 children，读不到它）。
  expect(textareaValue(mounted.tree)).toBe('第一条便签');
  expect(extractNodeText(mounted.tree)).toContain('桌面 · 1');

  expect(byLabel(mounted.tree, '暖鹅黄')).toBeUndefined();
  click(mounted.tree, '调色板');
  mounted.flush();
  // 打开后仍能操作全部十二色，当前色保持 aria-pressed。
  for (const color of SCRATCHPAD_COLORS) {
    const swatch = byLabel(mounted.tree, {
      butter: '暖鹅黄', sakura: '樱花粉', mint: '薄荷青',
      sky: '天水蓝', lavender: '香芋紫', ivory: '经典米白',
      apricot: '杏子橙', mist: '雾青', moss: '苔绿',
      coral: '珊瑚', clay: '陶土', stone: '青石',
    }[color]);
    expect(swatch, color).toBeDefined();
    expect(swatch!.props['aria-pressed']).toBe(color === 'butter');
  }
  click(mounted.tree, '薄荷青');
  expect(scratchpad.setColor).toHaveBeenCalledExactlyOnceWith('note_1', 'mint');
  mounted.flush();
  expect(byLabel(mounted.tree, '暖鹅黄')).toBeUndefined();

  click(mounted.tree, '置顶');
  expect(scratchpad.togglePin).toHaveBeenCalledExactlyOnceWith('note_1');
  click(mounted.tree, '归档');
  expect(scratchpad.archive).toHaveBeenCalledExactlyOnceWith('note_1');
});

it('归档箱：显示已归档便签，「放回桌面」走 unarchive 而不是再归档', () => {
  const { mounted, scratchpad } = mount({
    notes: [],
    archivedNotes: [note({ id: 'note_a', content: '收起来的', archivedAt: stamp })],
  });
  const tab = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode).startsWith('已归档'));
  expect(tab).toBeDefined();
  expect(tab?.props).toMatchObject({ role: 'radio', 'aria-checked': false });
  (tab!.props.onClick as () => void)();
  mounted.flush();

  expect(buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode).startsWith('已归档'))?.props['aria-checked']).toBe(true);
  expect(textareaValue(mounted.tree)).toBe('收起来的');
  click(mounted.tree, '放回桌面');
  expect(scratchpad.unarchive).toHaveBeenCalledExactlyOnceWith('note_a');
  expect(scratchpad.archive).not.toHaveBeenCalled();
});

it('永久删除必须先弹确认：点删除只开弹窗，确认键才真删', () => {
  const { mounted, scratchpad } = mount();
  click(mounted.tree, '永久删除');
  mounted.flush();
  // 第一次点击只是打开确认，不删。
  expect(scratchpad.remove).not.toHaveBeenCalled();
  expect(extractNodeText(mounted.tree)).toContain('永久删除这张便签？');
  expect(extractNodeText(mounted.tree)).toContain('删除后无法找回');

  const confirm = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '永久删除' &&
    element.props['aria-label'] !== '永久删除');
  expect(confirm, '确认弹窗的危险键').toBeDefined();
  (confirm!.props.onClick as () => void)();
  expect(scratchpad.remove).toHaveBeenCalledExactlyOnceWith('note_1');
});

it('取消确认弹窗不删；空态与未接入分别给出不同说明', () => {
  const { mounted, scratchpad } = mount();
  click(mounted.tree, '永久删除');
  mounted.flush();
  const cancel = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '取消');
  (cancel!.props.onClick as () => void)();
  mounted.flush();
  expect(scratchpad.remove).not.toHaveBeenCalled();

  expect(extractNodeText(mount({ notes: [] }).mounted.tree)).toContain('桌面上还没有便签');
  expect(extractNodeText(mount({ available: false }).mounted.tree)).toContain('没有接入便签');
});

it('内容失焦才落库：打字不写，改完失焦才发 update', () => {
  const { mounted, scratchpad } = mount();
  const textarea = findElements(mounted.tree, (element) => element.type === 'textarea')[0];
  expect(textarea.props.value).toBe('第一条便签');
  (textarea.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: '改过的内容' },
  });
  mounted.flush();
  // 打字期间不写库。
  expect(scratchpad.update).not.toHaveBeenCalled();
  // 重渲染后要重新取元素：旧引用还挂着上一次的 onBlur 闭包（draft 还是初值）。
  const after = findElements(mounted.tree, (element) => element.type === 'textarea')[0];
  expect(after.props.value).toBe('改过的内容');
  (after.props.onBlur as () => void)();
  expect(scratchpad.update).toHaveBeenCalledExactlyOnceWith('note_1', { content: '改过的内容' });
});

it('置顶态有实心角标和 is-pinned 强反馈，按钮变成取消置顶', () => {
  const { mounted } = mount({
    notes: [note({ pinned: true, content: '钉在墙上' })],
  });
  const article = findElements(mounted.tree, (element) => element.type === 'article')[0];
  expect(String(article.props.className)).toContain('is-pinned');
  expect(findElements(mounted.tree, (element) => element.props['aria-label'] === '已置顶')).toHaveLength(1);
  expect(byLabel(mounted.tree, '取消置顶')).toBeDefined();
});

it('作为附件导入：没有回调时禁用并提示，有回调时交出 id/正文/颜色', () => {
  const without = mount();
  const disabledAttach = byLabel(without.mounted.tree, '作为附件导入');
  expect(disabledAttach!.props.disabled).toBe(true);
  const wrapper = findElements(without.mounted.tree, (element) =>
    element.type === 'span' && element.props.title === '没有活跃会话，无法作为附件导入');
  expect(wrapper.length).toBeGreaterThan(0);

  const onAttachNote = vi.fn();
  const withAttach = mount({}, onAttachNote);
  click(withAttach.mounted.tree, '作为附件导入');
  expect(onAttachNote).toHaveBeenCalledExactlyOnceWith({
    id: 'note_1',
    content: '第一条便签',
    color: 'butter',
  });
});

it('编辑未失焦时，回形针同步保存并交出编辑器中的正文', () => {
  const attach = vi.fn();
  const { mounted, scratchpad } = mount({}, attach);
  const textarea = findElements(mounted.tree, (element) => element.type === 'textarea')[0]!;
  (textarea.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '未失焦的新正文' } });
  mounted.flush();
  expect(scratchpad.update).not.toHaveBeenCalled();
  click(mounted.tree, '作为附件导入');
  expect(scratchpad.update).toHaveBeenCalledExactlyOnceWith('note_1', { content: '未失焦的新正文' });
  expect(attach).toHaveBeenCalledExactlyOnceWith({ id: 'note_1', color: 'butter', content: '未失焦的新正文' });
});

it('首笔保存未回执时改回初始正文，换色仍会保存本次编辑', async () => {
  const firstWrite = Promise.withResolvers<ScratchpadNote>();
  const update = vi.fn().mockReturnValueOnce(firstWrite.promise).mockResolvedValue(note());
  const { mounted, scratchpad } = mount({ update });
  const field = () => findElements(mounted.tree, (element) => element.type === 'textarea')[0]!;
  const type = (value: string) => {
    (field().props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
    mounted.flush();
  };
  type('等待保存的版本');
  (field().props.onBlur as () => void)();
  expect(update).toHaveBeenCalledExactlyOnceWith('note_1', { content: '等待保存的版本' });
  type('第一条便签');
  click(mounted.tree, '调色板');
  mounted.flush();
  click(mounted.tree, '薄荷青');
  expect(update).toHaveBeenNthCalledWith(2, 'note_1', { content: '第一条便签' });
  expect(scratchpad.setColor).toHaveBeenCalledExactlyOnceWith('note_1', 'mint');
  mounted.flush();
  expect(byLabel(mounted.tree, '暖鹅黄')).toBeUndefined();
  firstWrite.resolve(note({ content: '等待保存的版本' }));
  await firstWrite.promise;
  expect(textareaValue(mounted.tree)).toBe('第一条便签');
});

it('搜索按正文与 #标签实时过滤，标签胶囊可一键筛选', () => {
  const { mounted } = mount({
    notes: [
      note({ id: 'note_1', content: '写点想法 #灵感' }),
      note({ id: 'note_2', content: '买牛奶 #生活' }),
    ],
  });
  const searchInput = findElements(mounted.tree, (element) =>
    element.props['aria-label'] === '搜索便签或标签')[0]!;
  (searchInput.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: '牛奶' },
  });
  mounted.flush();
  expect(textareaValue(mounted.tree)).toBe('买牛奶 #生活');
  expect(findElements(mounted.tree, (element) => element.type === 'article')).toHaveLength(1);

  (searchInput.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: '' },
  });
  mounted.flush();
  const tagChip = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '#灵感' &&
    element.props['aria-pressed'] !== undefined);
  expect(tagChip).toBeDefined();
  (tagChip!.props.onClick as () => void)();
  mounted.flush();
  expect(textareaValue(mounted.tree)).toBe('写点想法 #灵感');
  expect(findElements(mounted.tree, (element) => element.type === 'article')).toHaveLength(1);
});

it('一键添加标签：写入正文并走同一条 update 落库', () => {
  const { mounted, scratchpad } = mount();
  const add = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode).includes('添加标签'));
  expect(add).toBeDefined();
  (add!.props.onClick as () => void)();
  mounted.flush();
  const tagInput = findElements(mounted.tree, (element) =>
    element.props['aria-label'] === '添加标签' && element.type === 'input')[0]!;
  (tagInput.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: '灵感' },
  });
  mounted.flush();
  const after = findElements(mounted.tree, (element) =>
    element.props['aria-label'] === '添加标签' && element.type === 'input')[0]!;
  (after.props.onKeyDown as (event: {
    key: string;
    keyCode: number;
    preventDefault: () => void;
    nativeEvent: { isComposing: boolean };
  }) => void)({ key: 'Enter', keyCode: 13, preventDefault: () => undefined, nativeEvent: { isComposing: false } });
  expect(scratchpad.update).toHaveBeenCalledExactlyOnceWith('note_1', {
    content: '第一条便签 #灵感',
  });
});

it('拖拽重排写回 sortOrder 顺序', () => {
  const { mounted, scratchpad } = mount({
    notes: [
      note({ id: 'note_1', content: '第一张' }),
      note({ id: 'note_2', content: '第二张' }),
    ],
  });
  const handles = buttons(mounted.tree).filter((element) =>
    element.props['aria-label'] === '拖动排序');
  expect(handles).toHaveLength(2);
  const dataTransfer = {
    effectAllowed: '',
    dropEffect: '',
    setData: vi.fn(),
    getData: () => 'note_1',
  };
  (handles[0].props.onDragStart as (event: { dataTransfer: typeof dataTransfer }) => void)({ dataTransfer });
  mounted.flush();
  const target = findElements(mounted.tree, (element) =>
    element.type === 'article' && element.props['data-note-id'] === 'note_2')[0]!;
  (target.props.onDrop as (event: {
    dataTransfer: typeof dataTransfer;
    preventDefault: () => void;
  }) => void)({ dataTransfer, preventDefault: () => undefined });
  expect(scratchpad.reorder).toHaveBeenCalledExactlyOnceWith(['note_2', 'note_1']);
});

it('保存期间不全局禁用颜色/置顶按钮，首击直接生效（R46 A#3）', () => {
  const { mounted, scratchpad } = mount({ saving: true });
  click(mounted.tree, '调色板');
  mounted.flush();
  const swatch = byLabel(mounted.tree, '薄荷青')!;
  expect(swatch.props.disabled).toBeUndefined();
  (swatch.props.onClick as () => void)();
  expect(scratchpad.setColor).toHaveBeenCalledExactlyOnceWith('note_1', 'mint');
  mounted.flush();
  expect(byLabel(mounted.tree, '暖鹅黄')).toBeUndefined();
  expect(byLabel(mounted.tree, '置顶')!.props.disabled).toBeUndefined();
  expect(findElements(mounted.tree, (element) => element.type === 'textarea')[0]!.props.disabled).toBe(false);
});
