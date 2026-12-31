import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

import React from 'react';
import { expect, it, vi } from 'vitest';
import type { FileChange, Message } from '@shared/contracts';
import {
  dedupeAttachments,
  mergeFileChangesByPath,
  SECTION_PREVIEW_LIMIT,
  StatusCapsuleSections,
} from '../../src/renderer/src/components/chat/StatusCapsuleSections';

const stamp = '2026-12-04T00:00:00.000Z';

function change(over: Partial<FileChange> = {}): FileChange {
  return {
    id: 'fc_1', sessionId: 's', turnId: 't', callId: 'c', path: 'src/a.ts', previousPath: null,
    operation: 'modify', addedLines: 3, removedLines: 1, patch: null, beforeHash: null,
    afterHash: null, isBinary: false, createdAt: stamp, ...over,
  } as FileChange;
}

function message(over: Partial<Message> = {}): Message {
  return {
    id: 'm_1', sessionId: 's', turnId: 't', seq: 1, role: 'user', content: 'x',
    reasoning: null, reasoningVisible: false, toolCallId: null, toolName: null,
    status: 'completed', attachments: [], visibility: 'visible',
    createdAt: stamp, updatedAt: stamp, ...over,
  } as Message;
}

function mount(props: Partial<Parameters<typeof StatusCapsuleSections>[0]> = {}) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const onOpenFileDiff = vi.fn();
  const onOpenAttachment = vi.fn();
  const onBeforeOpenItem = vi.fn();
  const mounted = mountReactTree(
    <StatusCapsuleSections
      fileChanges={[]}
      messages={[]}
      usedSkills={[]}
      onOpenFileDiff={onOpenFileDiff}
      onOpenAttachment={onOpenAttachment}
      onBeforeOpenItem={onBeforeOpenItem}
      {...props}
    />,
  );
  activeUnmounts.push(mounted.unmount);
  return { mounted, onOpenFileDiff, onOpenAttachment, onBeforeOpenItem };
}

const buttons = (tree: React.ReactNode) => findElements(tree, (element) => element.type === 'button');

const byText = (tree: React.ReactNode, text: string) =>
  buttons(tree).find((element) => extractNodeText(element.props.children as React.ReactNode).includes(text));

it('同路径合并取最新一条，并保留次数徽标', () => {
  const merged = mergeFileChangesByPath([
    change({ id: 'fc_old', path: 'src/a.ts', addedLines: 1, removedLines: 0, createdAt: '2026-12-04T00:00:00.000Z' }),
    change({ id: 'fc_new', path: 'src/a.ts', addedLines: 9, removedLines: 4, createdAt: '2026-12-04T01:00:00.000Z' }),
    change({ id: 'fc_b', path: 'src/b.ts', addedLines: 2, removedLines: 2 }),
  ]);
  expect(merged).toHaveLength(2);
  const a = merged.find((item) => item.path === 'src/a.ts')!;
  // 取最新一条：id 与行数都来自最新那条。
  expect(a.id).toBe('fc_new');
  expect(a.addedLines).toBe(9);
  expect(a.removedLines).toBe(4);
  expect(a.occurrences).toBe(2);
  expect(a.latest.id).toBe('fc_new');
  expect(merged.find((item) => item.path === 'src/b.ts')!.occurrences).toBe(1);
});

it('时间相同取后出现的那条（列表顺序即写入顺序）', () => {
  const merged = mergeFileChangesByPath([
    change({ id: 'first', createdAt: stamp }),
    change({ id: 'second', createdAt: stamp }),
  ]);
  expect(merged).toHaveLength(1);
  expect(merged[0]!.id).toBe('second');
  expect(merged[0]!.occurrences).toBe(2);
});

it('附件按 path+sha256 去重：同一张图贴两次只显示一条', () => {
  const list = dedupeAttachments([
    message({ attachments: [{ path: 'C:/a.png', name: 'a.png', sha256: 'h1' } as never] }),
    message({ attachments: [{ path: 'C:/a.png', name: 'a.png', sha256: 'h1' } as never] }),
    message({ attachments: [{ path: 'C:/a.png', name: 'a.png', sha256: 'h2' } as never] }),
  ]);
  expect(list).toHaveLength(2);
  expect(list.map((item) => item.key)).toEqual(['C:/a.png|h1', 'C:/a.png|h2']);
});

it('空组自动隐藏：有内容才渲染分组标题', () => {
  const empty = mount();
  expect(extractNodeText(empty.mounted.tree)).toBe('');

  const some = mount({ fileChanges: [change()] });
  const text = extractNodeText(some.mounted.tree);
  expect(text).toContain('文件更改');
  // 没有附件/产物/技能时，那三组连标题都不占位。
  expect(text).not.toContain('附件');
  expect(text).not.toContain('已用技能');
  expect(text).not.toContain('产物');
});

it('默认最多 4 条并给「查看全部」，展开后整组折叠可收起', () => {
  const many = Array.from({ length: 7 }, (_, index) =>
    change({ id: `fc_${index}`, path: `src/f${index}.ts` }));
  const { mounted } = mount({ fileChanges: many });
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('查看全部 7 项');
  // 折叠态只列前 4 条条目（标题按钮也带 justify-between，按 aria-expanded 排除）。
  const rows = buttons(mounted.tree).filter((element) =>
    String(element.props.className ?? '').includes('justify-between') &&
    element.props['aria-expanded'] === undefined);
  expect(rows.length).toBe(SECTION_PREVIEW_LIMIT);
  expect(rows.every((row) => !extractNodeText(row.props.children as React.ReactNode).includes('f5.ts'))).toBe(true);

  const more = byText(mounted.tree, '查看全部 7 项');
  expect(more?.props['aria-expanded']).toBe(false);
  (more!.props.onClick as () => void)();
  mounted.flush();
  expect(byText(mounted.tree, 'f6.ts')).toBeDefined();
  (byText(mounted.tree, '收起')!.props.onClick as () => void)();
  mounted.flush();
  expect(byText(mounted.tree, 'f6.ts')).toBeUndefined();

  const header = byText(mounted.tree, '文件更改');
  expect(header?.props['aria-expanded']).toBe(true);
  (header!.props.onClick as () => void)();
  mounted.flush();
  expect(byText(mounted.tree, '文件更改')?.props['aria-expanded']).toBe(false);
});

it('点条目先关浮层再打开：附件走预览，文件改动走 diff', () => {
  const { mounted, onOpenFileDiff, onOpenAttachment, onBeforeOpenItem } = mount({
    fileChanges: [change({ id: 'fc_x', path: 'src/x.ts' })],
    messages: [message({ attachments: [
      { path: 'C:/pic.png', name: 'pic.png', sha256: 'h1' } as never,
      { path: 'C:/pic.png', name: 'pic-new.png', sha256: 'h2' } as never,
    ] })],
  });
  const fileRow = byText(mounted.tree, 'x.ts');
  expect(fileRow).toBeDefined();
  expect(findElements(fileRow, (el) => (el.props.style as React.CSSProperties | undefined)?.transform === 'scaleX(0.75)')).toHaveLength(1);
  expect(findElements(fileRow, (el) => (el.props.style as React.CSSProperties | undefined)?.transform === 'scaleX(0.25)')).toHaveLength(1);
  (fileRow!.props.onClick as () => void)();
  // 先关 Popover（z-[60]）再开预览（z-[58..59]），否则预览被盖住。
  expect(onBeforeOpenItem).toHaveBeenCalledTimes(1);
  expect(onOpenFileDiff).toHaveBeenCalledTimes(1);

  const attachmentRow = byText(mounted.tree, 'pic.png');
  expect(attachmentRow).toBeDefined();
  (attachmentRow!.props.onClick as () => void)();
  expect(onBeforeOpenItem).toHaveBeenCalledTimes(2);
  expect(onOpenAttachment).toHaveBeenCalledExactlyOnceWith('C:/pic.png', 'h1');
  const latest = byText(mounted.tree, 'pic-new.png');
  (latest!.props.onClick as () => void)();
  expect(onOpenAttachment).toHaveBeenNthCalledWith(2, 'C:/pic.png', 'h2');
  expect(onBeforeOpenItem.mock.invocationCallOrder[2]).toBeLessThan(onOpenAttachment.mock.invocationCallOrder[1]!);
});

it('产物组只收 .html 改动；已用技能按去重列表展示', () => {
  const { mounted } = mount({
    fileChanges: [
      change({ id: 'fc_html', path: 'out/report.html' }),
      change({ id: 'fc_ts', path: 'src/a.ts' }),
    ],
    usedSkills: ['pdf', 'docx'],
  });
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('产物');
  expect(text).toContain('report.html');
  expect(text).toContain('已用技能');
  expect(text).toContain('pdf');
  expect(text).toContain('docx');
});
