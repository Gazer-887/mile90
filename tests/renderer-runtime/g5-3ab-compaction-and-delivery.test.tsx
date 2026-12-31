import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { CompactHistoryRecord, FileChange, RunEvent, SessionDetail } from '@shared/contracts';
import { CompactionHistoryCard, CompactionRunningCard, mapCompactionHistorySlots } from '@renderer/components/chat/CompactionHistoryCard';
import { summarizeDeliveredFiles, TurnDeliveryCard } from '@renderer/components/chat/TurnDeliveryCard';
import { OUTPUT_MOTION_PRESETS } from '@shared/desktop';
import { getLocale, setActiveLocale } from '@shared/i18n/index.js';
import { applyRunEventToDetail } from '@renderer/utils/events';
import { TimelineList } from '@renderer/components/chat/TimelineList';
import app from '../../src/renderer/src/App.tsx?raw';
import side from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, makeMessage, makeTurn, mountReactTree,
} from './plan18-stage2-ui-harness';

const record: CompactHistoryRecord = {
  id: 'cmp', trigger: 'manual', compactedAt: '2026-12-01T01:02:03Z', compactedBeforeSeq: 6,
  summary: '实际摘要正文', focus: '设计决定', droppedCount: 3, keptCount: 2,
};
const change: FileChange = {
  id: 'f', sessionId: 's', turnId: 'a', callId: 'c', path: 'docs/demo.html', previousPath: null, operation: 'create',
  addedLines: 9, removedLines: 1, patch: null, beforeHash: null, afterHash: null, isBinary: false, createdAt: record.compactedAt,
};

it('按最后命中轮次定位，较早历史置顶，恢复补写同号不抢位置', () => {
  const older = { ...record, id: 'old', compactedBeforeSeq: 2 };
  const middle = { ...record, id: 'mid', compactedBeforeSeq: 5 };
  const slots = mapCompactionHistorySlots([{ id: 'a' }, { id: 'b' }, { id: 'c' }], [
    { turnId: 'a', seq: 3 }, { turnId: 'a', seq: 4 }, { turnId: 'b', seq: 6 },
    { turnId: 'c', seq: 7 }, { turnId: 'c', seq: 4 },
  ], [older, middle, record]);
  expect(slots.beforeFirst).toEqual([older]);
  expect(slots.afterTurnIndex.get(0)).toEqual([middle]);
  expect(slots.afterTurnIndex.get(1)).toEqual([record]);
  expect(slots.afterTurnIndex.has(2)).toBe(false);
});

it('压缩卡默认折叠，展开读取真实摘要、重点与保留范围', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const mounted = mountReactTree(<CompactionHistoryCard record={record} />);
  activeUnmounts.push(mounted.unmount);
  const button = () => findElements(mounted.tree, e => e.type === 'button')[0]!;
  expect(button().props['aria-expanded']).toBe(false);
  const section = findElements(mounted.tree, e => e.type === 'section')[0]!;
  expect(String(section.props.className)).not.toContain('bg-[var(--bg-subtle)]');
  expect(extractNodeText(mounted.tree)).toContain('手动压缩');
  expect(extractNodeText(mounted.tree)).toContain('已生效');
  expect(extractNodeText(mounted.tree)).not.toContain(record.summary);
  (button().props.onClick as () => void)();
  mounted.flush();
  expect(button().props['aria-expanded']).toBe(true);
  for (const text of [record.summary, '设计决定', '保留范围', '已整理 3 条 · 保留 2 条']) {
    expect(extractNodeText(mounted.tree)).toContain(text);
  }
  expect(renderToStaticMarkup(<CompactionHistoryCard record={{ ...record, trigger: 'auto' }} />)).toContain('自动压缩');
  expect(renderToStaticMarkup(<CompactionRunningCard compacting={{ trigger: 'manual', startedAt: record.compactedAt }} />))
    .toContain('正在压缩上下文（手动）');
});

it('问答无尾页，同路径累计行数，点击才打开最新差异或预览', () => {
  const onOpenFileDiff = vi.fn(), onOpenWorkbenchPreview = vi.fn();
  const props = { turnId: 'a', onOpenFileDiff, onOpenWorkbenchPreview };
  expect(renderToStaticMarkup(<TurnDeliveryCard {...props} fileChanges={[]} previews={[]} />)).toBe('');
  const latest = { ...change, id: 'new', addedLines: 3, removedLines: 2 };
  const binary = { ...change, path: 'other/demo.html', addedLines: null, removedLines: null };
  const files = [change, latest, binary];
  expect(summarizeDeliveredFiles(files)).toMatchObject([
    { latest, editCount: 2, addedLines: 12, removedLines: 3 },
    { latest: binary, addedLines: null, removedLines: null },
  ]);
  const preview = { kind: 'html' as const, target: change.path };
  const mounted = mountReactTree(<TurnDeliveryCard {...props} fileChanges={files} previews={[preview]}
    readyEntries={new Set(['a:preview:' + preview.target, 'file:f'])} />);
  activeUnmounts.push(mounted.unmount);
  expect(onOpenFileDiff).not.toHaveBeenCalled();
  expect(onOpenWorkbenchPreview).not.toHaveBeenCalled();
  const text = extractNodeText(mounted.tree);
  for (const part of ['本轮交付', '2 个文件', '+12 -3', '编辑 2 次', 'docs/', 'other/']) expect(text).toContain(part);
  expect(text).not.toContain('+0');
  expect(text).not.toContain('-0');
  expect(findElements(mounted.tree, e => String(e.props.className).includes('text-[var(--diff-add)]')).length).toBeGreaterThan(0);
  expect(findElements(mounted.tree, e => String(e.props.className).includes('text-[var(--diff-del)]')).length).toBeGreaterThan(0);
  expect(text).not.toContain('查看');
  const rows = findElements(mounted.tree, e => e.type === 'button');
  expect(rows).toHaveLength(3);
  expect(rows.filter(row => String(row.props.className).includes('output-artifact-ready'))).toEqual([rows[2]]);
  (rows[0]!.props.onClick as () => void)();
  (rows[2]!.props.onClick as () => void)();
  expect(onOpenFileDiff).toHaveBeenCalledWith(latest);
  expect(onOpenWorkbenchPreview).toHaveBeenCalledWith(preview);
});

it('结算切换不重复预览、不抢焦，压缩卡跟随真实轮次', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const onOpenFileDiff = vi.fn(), onOpenWorkbenchPreview = vi.fn();
  const messages = ['a', 'b'].map((turnId, i) => makeMessage({ id: turnId, turnId, sessionId: 's',
    role: 'user', content: '问题' + turnId, seq: 6 + i }));
  const render = (active: boolean) => <TimelineList sessionId="s" messages={messages} fileChanges={[change]}
    turns={[makeTurn('a', 's', active ? 'running' : 'completed'), makeTurn('b', 's', 'completed')]}
    approvalAudits={[]} onOpenFileDiff={onOpenFileDiff} onOpenWorkbenchPreview={onOpenWorkbenchPreview}
    compaction={{ sessionId: 's', prunedToolCount: 0, prunedTokens: 0, shadowReady: false, shadowPending: false,
      history: [record], compacting: { trigger: 'auto', startedAt: record.compactedAt } }} />;
  const mounted = mountReactTree(render(true));
  activeUnmounts.push(mounted.unmount);
  expect(extractNodeText(mounted.tree)).not.toContain('本轮交付');
  mounted.update(render(false));
  const text = extractNodeText(mounted.tree);
  expect(text).toMatch(/问题a.*本轮交付.*手动压缩.*问题b.*正在压缩上下文/s);
  expect(findElements(mounted.tree, e => e.type === 'button' && e.props.title === change.path)).toHaveLength(2);
  expect(onOpenFileDiff).not.toHaveBeenCalled();
  expect(onOpenWorkbenchPreview).not.toHaveBeenCalled();
});

it('结算轮次新增 HTML 成果仅徽章与预览各亮一次', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const turns = [makeTurn('a', 's', 'completed')];
  const messages = [makeMessage({ id: 'user', turnId: 'a', sessionId: 's', role: 'user', content: '页面' })];
  const render = (fileChanges: FileChange[]) => <TimelineList sessionId="s" turns={turns} messages={messages}
    approvalAudits={[]} fileChanges={fileChanges} onOpenFileDiff={vi.fn()} onOpenWorkbenchPreview={vi.fn()}
    outputMotion={OUTPUT_MOTION_PRESETS.balanced} />;
  const mounted = mountReactTree(render([]));
  activeUnmounts.push(mounted.unmount);
  mounted.update(render([{ ...change, createdAt: new Date().toISOString() }]));
  const glowing = findElements(mounted.tree, e => String(e.props.className).includes('output-artifact-ready'));
  expect(glowing).toHaveLength(2);
  expect(glowing.filter(e => e.props.title === change.path)).toHaveLength(1);
});

it('主会话和侧栏把压缩状态交给时间线', () => {
  expect(app).toMatch(/<TimelineList\s+compaction=\{activeDetail\.compaction\}/);
  expect(side).toMatch(/<TimelineList\s+compaction=\{detail\.compaction\}/);
});

it('跨会话同 legacy 记录 id 不复用展开状态', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const legacy = { ...record, id: 'legacy-2', compactedBeforeSeq: 2 };
  const render = (sessionId: string, turnId: string) => {
    const messages = [10, 11].map(seq => makeMessage({ id: `${sessionId}-m${seq}`, turnId, sessionId,
      role: 'user', content: '问题' + seq, seq }));
    return <TimelineList sessionId={sessionId} messages={messages} turns={[makeTurn(turnId, sessionId, 'completed')]}
      fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} onOpenWorkbenchPreview={vi.fn()}
      compaction={{ sessionId, prunedToolCount: 0, prunedTokens: 0, shadowReady: false, shadowPending: false,
        history: [legacy], compacting: null }} />;
  };
  const mounted = mountReactTree(render('s1', 'ta'));
  activeUnmounts.push(mounted.unmount);
  const cardButton = () => findElements(mounted.tree, e => e.type === 'button' && extractNodeText(e).includes('手动压缩'))[0]!;
  expect(cardButton().props['aria-expanded']).toBe(false);
  (cardButton().props.onClick as () => void)();
  mounted.flush();
  expect(cardButton().props['aria-expanded']).toBe(true);
  expect(extractNodeText(mounted.tree)).toContain(legacy.summary);
  mounted.update(render('s2', 'tb'));
  expect(cardButton().props['aria-expanded']).toBe(false);
  expect(extractNodeText(mounted.tree)).not.toContain(legacy.summary);
});

it('切换语言不重挂载即刷新文案，交付卡早退切换不破坏 hook 顺序', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const previousLocale = getLocale();
  try {
    setActiveLocale('zh-CN');
    const onOpenFileDiff = vi.fn();
    const render = (fileChanges: FileChange[]) => <div>
      <CompactionHistoryCard record={record} />
      <TurnDeliveryCard turnId="a" fileChanges={fileChanges} previews={[]} onOpenFileDiff={onOpenFileDiff} />
    </div>;
    const mounted = mountReactTree(render([change]));
    activeUnmounts.push(mounted.unmount);
    expect(extractNodeText(mounted.tree)).toContain('手动压缩');
    expect(extractNodeText(mounted.tree)).toContain('本轮交付');
    setActiveLocale('en-US');
    mounted.flush();
    const english = extractNodeText(mounted.tree);
    expect(english).toContain('Manual compaction');
    expect(english).toContain('Delivered this turn');
    expect(english).not.toContain('手动压缩');
    expect(english).not.toContain('本轮交付');
    mounted.update(render([]));
    expect(extractNodeText(mounted.tree)).toContain('Manual compaction');
    expect(extractNodeText(mounted.tree)).not.toContain('Delivered this turn');
  } finally {
    setActiveLocale(previousLocale);
  }
});

it('session.compaction_changed 经真实详情归约后驱动时间线卡片更新', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const runningStatus = { sessionId: 's', prunedToolCount: 0, prunedTokens: 0, shadowReady: false, shadowPending: false,
    history: [], compacting: { trigger: 'manual' as const, startedAt: record.compactedAt } };
  const appliedStatus = { ...runningStatus, compacting: null, history: [record] };
  const event: RunEvent<'session.compaction_changed'> = {
    id: 'evt-cmp-1', seq: 0, sessionId: 's', turnId: null, callId: null,
    owner: { kind: 'system', id: 'compact', label: null },
    type: 'session.compaction_changed', payload: appliedStatus, createdAt: record.compactedAt,
  };
  const detail = applyRunEventToDetail({ compaction: runningStatus } as unknown as SessionDetail, event);
  expect(detail.compaction).toEqual(appliedStatus);
  const messages = [makeMessage({ id: 'u1', turnId: 't1', sessionId: 's', role: 'user', content: '问题', seq: 20 })];
  const render = (compaction: typeof runningStatus) => <TimelineList sessionId="s" messages={messages}
    turns={[makeTurn('t1', 's', 'completed')]} fileChanges={[]} approvalAudits={[]} compaction={compaction}
    onOpenFileDiff={vi.fn()} onOpenWorkbenchPreview={vi.fn()} />;
  const mounted = mountReactTree(render(runningStatus));
  activeUnmounts.push(mounted.unmount);
  expect(extractNodeText(mounted.tree)).toContain('正在压缩上下文（手动）');
  expect(extractNodeText(mounted.tree)).not.toContain(record.summary);
  mounted.update(render(detail.compaction as typeof runningStatus));
  const text = extractNodeText(mounted.tree);
  expect(text).toContain('手动压缩');
  expect(text).toContain('已整理 3 条');
  expect(text).not.toContain('正在压缩上下文（手动）');
  expect(text).not.toContain(record.summary);
});

it('长会话全局序号下多记录与部分可见轮次的槽位准确', () => {
  const turns = Array.from({ length: 40 }, (_, i) => ({ id: 't' + i }));
  const messages = turns.flatMap((turn, i) => [
    { turnId: turn.id, seq: 2 * i + 1 }, { turnId: turn.id, seq: 2 * i + 2 },
  ]);
  const at = (seq: number, id = 'r' + seq): CompactHistoryRecord => ({ ...record, id, compactedBeforeSeq: seq });
  const history = [at(0, 'zero'), at(9), at(10), at(30, 'hidden'), at(60, 'vis'), at(80, 'last')];
  const full = mapCompactionHistorySlots(turns, messages, history);
  expect(full.beforeFirst.map(r => r.id)).toEqual(['zero']);
  expect(full.afterTurnIndex.get(4)?.map(r => r.id)).toEqual(['r9', 'r10']);
  expect(full.afterTurnIndex.get(14)?.map(r => r.id)).toEqual(['hidden']);
  expect(full.afterTurnIndex.get(39)?.map(r => r.id)).toEqual(['last']);

  const visibleTurns = turns.slice(20);
  const windowed = mapCompactionHistorySlots(visibleTurns, messages, history);
  expect(windowed.beforeFirst.map(r => r.id)).toEqual(['zero', 'r9', 'r10', 'hidden']);
  expect(windowed.afterTurnIndex.get(9)?.map(r => r.id)).toEqual(['vis']);
  expect(windowed.afterTurnIndex.has(10)).toBe(false);
  expect(windowed.afterTurnIndex.get(19)?.map(r => r.id)).toEqual(['last']);
});
