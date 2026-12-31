import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, inlineEditorRecords, makeMessage, makeTurn, mountReactTree,
} from './plan18-stage2-ui-harness';
import React from 'react';
import type * as ToastModule from '@renderer/components/ui/Toast';
import { expect, it, vi } from 'vitest';
import { getLocale, t } from '@shared/i18n/index.js';
import { ComposerTwinRail } from '@renderer/components/chat/ComposerTwinRail';
import { TimelineList, ToolGroupSection } from '@renderer/components/chat/TimelineList';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { ExplorerPane } from '@renderer/components/workbench/ExplorerPane';
import { MessageActions } from '@renderer/components/chat/MessageActions';
import { UserMessageActions } from '@renderer/components/chat/UserMessageActions';
import { SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { Composer, type ComposerProps } from '@renderer/components/chat/Composer';
import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import { encodeLongTextChip } from '@shared/long-text-chip';

const toast = vi.hoisted(() => ({ enabled: false, show: vi.fn() }));
vi.mock('@renderer/components/ui/Toast', async (original) => ({
  ...await original<typeof ToastModule>(),
  useToast: () => toast.enabled ? toast : null,
}));

function mount(element: React.ReactElement, bridge: Record<string, unknown> = {}) {
  const env = new FakeBrowserEnv(bridge);
  browserFixture.activeEnv = env;
  const view = mountReactTree(element);
  activeUnmounts.push(view.unmount);
  const click = (match: Parameters<typeof findElements>[1]) => {
    const button = findElements(view.tree, el => el.type === 'button' && match(el))[0];
    expect(button).toBeDefined();
    (button!.props.onClick as () => void)();
    view.flush();
  };
  const statuses = () => findElements(view.tree, el => el.props.role === 'status').map(el => extractNodeText(el));
  return { env, view, click, statuses };
}

it('错误横幅正文可选，失败重试成功，卸载清理复位计时器', async () => {
  const copyText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined);
  const { env, view, click, statuses } = mount(
    <ErrorBanner error={new Error('message')} title="title" hint="hint" />, { copyText });
  const body = findElements(view.tree, el => String(el.props.className).includes('select-text'))[0]!;
  for (const part of ['title', 'message', 'hint']) expect(extractNodeText(body)).toContain(part);
  click(el => el.props['aria-label'] === t('workbench.errorBannerCopyError'));
  await view.settle(env);
  expect(statuses()).toContain(t('workbench.errorBannerCopyFailed'));
  expect(findElements(view.tree, el => el.props['aria-label'] === t('workbench.errorBannerCopied'))).toHaveLength(0);
  click(el => el.props['aria-label'] === t('workbench.errorBannerCopyFailed'));
  await view.settle(env);
  expect(findElements(view.tree, el => el.props['aria-label'] === t('workbench.errorBannerCopied'))).toHaveLength(1);
  expect([...env.timers.values()].map(item => item.delay)).toContain(1800);
  activeUnmounts.pop()!();
  expect([...env.timers.values()].map(item => item.delay)).not.toContain(1800);
});

it('工作目录复制 reject 后显示失败，2400ms 后复位', async () => {
  const { env, view, click, statuses } = mount(<ComposerTwinRail workMode="plan" turnCount={1}
    controller={{ isOpen: () => true, onOpenChange: () => () => undefined }} workspaceRoot="/ws"
    onCopyWorkspaceRoot={vi.fn().mockRejectedValue(new Error('denied'))} />);
  click(el => el.props['data-twin-rail-copy'] === 'true');
  await view.settle(env);
  expect(statuses()).toContain(t('chat.composerCopyFailed'));
  expect(extractNodeText(view.tree)).not.toContain(t('chat.composerCopied'));
  env.flushTimers(2399);
  expect(statuses()).toContain(t('chat.composerCopyFailed'));
  env.flushTimers(2400);
  expect(statuses()).not.toContain(t('chat.composerCopyFailed'));
});

it.each([true, false])('资源管理器路径复制失败可见，Toast=%s', async enabled => {
  toast.enabled = enabled;
  toast.show.mockClear();
  const path = '/ws/test.md';
  const { env, view, click } = mount(<ExplorerPane sessionId="s" workspaceRoot="/ws" />, {
    listSessions: async () => [],
    workbenchReadTree: async () => [{ name: 'test.md', path, kind: 'file', children: [], childrenLoaded: true }],
  });
  await view.settle(env);
  const row = findElements(view.tree, el => el.props['data-import-path'] === path)[0]!;
  (row.props.onContextMenu as (event: unknown) => void)({
    clientX: 20, clientY: 30, preventDefault: vi.fn(), stopPropagation: vi.fn(),
  });
  click(el => extractNodeText(el).trim() === t('workbench.explorerCopyPath'));
  await view.settle(env);
  const message = t('workbench.tabPathCopyFailed');
  if (enabled) expect(toast.show).toHaveBeenCalledWith({ tone: 'error', message });
  else expect(extractNodeText(view.tree)).toContain(message);
  expect(toast.show).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }));
});

it.each(['reasoning', 'tool'])('%s 全文复制失败，卸载后不残留失败计时器', async kind => {
  const text = 'detail\\n'.repeat(200);
  const base = { id: 'm', sessionId: 's', turnId: 'turn' };
  const { env, view, click, statuses } = mount(kind === 'tool'
    ? <ToolGroupSection group={{ key: 'g', kind: 'explore', items: [
        makeMessage({ ...base, role: 'tool', toolName: 'read_file', content: text }),
      ] }} open onToggle={vi.fn()} contentId="tools" fileChanges={[]} />
    : <TimelineList sessionId="s" turns={[makeTurn('turn', 's')]} messages={[
        makeMessage({ ...base, role: 'assistant', content: 'answer', reasoning: text, reasoningVisible: true,
          createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:04Z' }),
      ]} fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} />);
  click(el => el.props['aria-expanded'] === false && Boolean(el.props['aria-controls']));
  click(el => extractNodeText(el) === t('team.copyFullText'));
  await view.settle(env);
  expect(statuses()).toContain(t('team.messageCopyFailed'));
  expect(extractNodeText(view.tree)).not.toContain(t('team.copiedFullText'));
  expect([...env.timers.values()].map(item => item.delay)).toContain(2400);
  activeUnmounts.pop()!();
  expect([...env.timers.values()].map(item => item.delay)).not.toContain(2400);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function CopyProbe({ write }: { write: () => Promise<boolean> }) {
  const [state, copy] = useTemporaryCopy();
  return <button type="button" data-copy-state={state} onClick={() => void copy(write)}>{state}</button>;
}

const probeState = (view: { tree: React.ReactNode }) =>
  String(findElements(view.tree, el => typeof el.props['data-copy-state'] === 'string')[0]!.props['data-copy-state']);
const clickProbe = (view: { tree: React.ReactNode; flush: () => void }) => {
  (findElements(view.tree, el => typeof el.props['data-copy-state'] === 'string')[0]!.props.onClick as () => void)();
  view.flush();
};

it('useTemporaryCopy 对 reject 显示失败并 2400ms 复位，成功后 1800ms 复位', async () => {
  const write = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(true);
  const { env, view } = mount(<CopyProbe write={write} />);
  clickProbe(view);
  await view.settle(env);
  expect(write).toHaveBeenCalledTimes(1);
  expect(probeState(view)).toBe('failed');
  env.flushTimers(2399); view.flush();
  expect(probeState(view)).toBe('failed');
  env.flushTimers(2400); view.flush();
  expect(probeState(view)).toBe('idle');
  clickProbe(view);
  await view.settle(env);
  expect(probeState(view)).toBe('copied');
  expect([...env.timers.values()].map(item => item.delay)).toContain(1800);
  env.flushTimers(1800); view.flush();
  expect(probeState(view)).toBe('idle');
});

it('useTemporaryCopy 连点乱序时慢旧请求不覆盖新结果、不顶掉新计时器', async () => {
  const slow = deferred<boolean>();
  const write = vi.fn().mockImplementationOnce(() => slow.promise).mockResolvedValueOnce(true);
  const { env, view } = mount(<CopyProbe write={write} />);
  clickProbe(view);
  await flushMicrotasks(4);
  expect(write).toHaveBeenCalledTimes(1);
  clickProbe(view);
  await view.settle(env);
  expect(write).toHaveBeenCalledTimes(2);
  expect(probeState(view)).toBe('copied');
  slow.resolve(false);
  await view.settle(env);
  expect(probeState(view)).toBe('copied');
  expect([...env.timers.values()].filter(item => item.delay === 1800)).toHaveLength(1);
  env.flushTimers(1800); view.flush();
  expect(probeState(view)).toBe('idle');
});

it('useTemporaryCopy 在请求未完成时卸载，晚到结果不新建计时器', async () => {
  const slow = deferred<boolean>();
  const write = vi.fn().mockImplementation(() => slow.promise);
  const { env, view } = mount(<CopyProbe write={write} />);
  clickProbe(view);
  await flushMicrotasks(4);
  expect(write).toHaveBeenCalledTimes(1);
  view.unmount();
  const timersBefore = env.timers.size;
  slow.resolve(true);
  await flushMicrotasks(10);
  expect(env.timers.size).toBe(timersBefore);
});

it.each(['assistant', 'user'])('%s 消息复制 false/reject 不伪造已复制，失败与卸载计时器成对', async role => {
  toast.enabled = false;
  const copyText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined);
  const { env, view, click, statuses } = mount(role === 'assistant'
    ? <MessageActions content="reply body" createdAt="2026-01-01T00:00:00Z" feedback={null} onFeedback={vi.fn()} />
    : <UserMessageActions content="user text" createdAt="2026-01-01T00:00:00Z" />, { copyText });
  click(el => el.props['aria-label'] === (role === 'assistant' ? t('team.copyReply') : t('team.copyMessage')));
  await view.settle(env);
  expect(copyText).toHaveBeenCalledTimes(1);
  expect(statuses()).toContain(t('team.messageCopyFailed'));
  expect(extractNodeText(view.tree)).not.toContain(t('team.messageCopied'));
  expect([...env.timers.values()].map(item => item.delay)).toContain(2400);
  activeUnmounts.pop()!();
  expect([...env.timers.values()].map(item => item.delay)).not.toContain(2400);
});

it('SafeTextRenderer 代码块与表格复制失败均给出可见危险色状态且不伪造已复制', async () => {
  toast.enabled = false;
  const copyText = vi.fn().mockRejectedValue(new Error('denied'));
  const { env, view, click, statuses } = mount(
    <SafeTextRenderer text={'```ts\nconst answer = 42;\n```\n\n| Name | Value |\n| --- | --- |\n| A | 1 |'} />, { copyText });
  await view.settle(env);
  click(el => el.props['aria-label'] === t('workbench.markdownCopyCode'));
  await view.settle(env);
  expect(statuses()).toContain(t('workbench.markdownClipboardFailed'));
  expect(findElements(view.tree, el => el.props['aria-label'] === t('workbench.markdownCodeCopied'))).toHaveLength(0);
  expect(findElements(view.tree, el =>
    el.props.role === 'status' && extractNodeText(el) === t('workbench.markdownClipboardFailed'))).toHaveLength(1);
  click(el => el.type === 'button' && extractNodeText(el).includes(t('workbench.markdownCopyTable')));
  await view.settle(env);
  const tableStatus = findElements(view.tree, el =>
    el.props.role === 'status' && extractNodeText(el) === t('workbench.markdownTableCopyFailed'));
  expect(tableStatus).toHaveLength(1);
  expect(String(tableStatus[0]!.props.className)).toContain('text-[var(--status-danger)]');
  expect(extractNodeText(view.tree)).not.toContain(t('workbench.markdownTableCopied'));
});

it('ExplorerPane 无 toast 且 copyText reject 时渲染可关闭的 ErrorBanner 并在点击后消失', async () => {
  toast.enabled = false;
  const copyText = vi.fn().mockRejectedValue(new Error('denied'));
  const path = '/ws/test.md';
  const { env, view, click } = mount(<ExplorerPane sessionId="s" workspaceRoot="/ws" />, {
    copyText, listSessions: async () => [],
    workbenchReadTree: async () => [{ name: 'test.md', path, kind: 'file', children: [], childrenLoaded: true }],
  });
  await view.settle(env);
  const row = findElements(view.tree, el => el.props['data-import-path'] === path)[0]!;
  (row.props.onContextMenu as (event: unknown) => void)({
    clientX: 20, clientY: 30, preventDefault: vi.fn(), stopPropagation: vi.fn(),
  });
  click(el => extractNodeText(el).trim() === t('workbench.explorerCopyPath'));
  await view.settle(env);
  expect(copyText).toHaveBeenCalledWith(path);
  const findAlerts = () => findElements(view.tree, el =>
    el.props.role === 'alert' && extractNodeText(el).includes(t('workbench.tabPathCopyFailed')));
  expect(findAlerts()).toHaveLength(1);
  click(el => el.props['aria-label'] === t('workbench.errorBannerDismiss'));
  await view.settle(env);
  expect(findAlerts()).toHaveLength(0);
});

const composerCopyBase: ComposerProps = {
  draft: '', onDraftChange: () => undefined, onSend: () => undefined, permissionMode: 'ask', onPermissionModeChange: () => undefined,
  providers: [], modelMetadata: [], selectedProviderId: null, selectedModelId: null, onSelectModel: () => undefined,
  reasoningEffort: null, onReasoningEffortChange: () => undefined, reasoningSliderEffect: 'stars', reducedMotion: true,
  onOpenProviderSettings: () => undefined,
};

it('Composer 长文本弹窗复制失败可见，关闭弹窗后晚到复制结果不新建计时器', async () => {
  const slow = deferred<void>();
  const copyText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockImplementationOnce(() => slow.promise);
  const { env, view, click } = mount(<Composer {...composerCopyBase} workspaceRoot="/ws" />, { copyText });
  await view.settle(env);
  const openPreview = inlineEditorRecords.at(-1)!.onOpenLongTextPreview!;
  expect(openPreview).toBeTypeOf('function');
  openPreview({ label: '长文', fullText: '弹窗全文内容', charCount: 1200 });
  view.flush();
  const labels = [t('chat.composerCopyText'), t('chat.composerCopyFailed'), t('chat.composerCopied')];
  const isCopyBtn = (el: React.ReactElement<Record<string, unknown>>) =>
    el.type === 'button' && labels.includes(extractNodeText(el));
  expect(findElements(view.tree, isCopyBtn)).toHaveLength(1);
  click(isCopyBtn);
  await view.settle(env);
  expect(extractNodeText(view.tree)).toContain(t('chat.composerCopyFailed'));
  click(isCopyBtn);
  await flushMicrotasks(4);
  expect(copyText).toHaveBeenCalledTimes(2);
  click(el => el.type === 'button' && extractNodeText(el) === t('chat.composerClose'));
  const timersAfterClose = env.timers.size;
  slow.resolve(undefined);
  await flushMicrotasks(10);
  expect(env.timers.size).toBe(timersAfterClose);
  expect([...env.timers.values()].filter(item => item.delay === 1600 || item.delay === 2400)).toHaveLength(0);
});

it('TimelineList 长文本弹窗复制失败显示重试文案且不伪造已复制，关闭后晚到结果不建计时器', async () => {
  const slow = deferred<void>();
  const copyText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockImplementationOnce(() => slow.promise);
  const fullText = '用户长文内容 '.repeat(40);
  const msg = makeMessage({
    id: 'u1', sessionId: 's', turnId: 'turn', role: 'user',
    content: encodeLongTextChip({ fullText }), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  });
  const { env, view, click } = mount(
    <TimelineList sessionId="s" turns={[makeTurn('turn', 's')]} messages={[msg]} fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} />,
    { copyText });
  await view.settle(env);
  const chipTitle = t('team.viewFullText', { count: fullText.length.toLocaleString(getLocale()) });
  const chipBtn = findElements(view.tree, el => el.type === 'button' && el.props.title === chipTitle)[0];
  expect(chipBtn).toBeDefined();
  (chipBtn!.props.onClick as () => void)();
  view.flush();
  const labels = [t('team.copyFullText'), t('team.retryCopy'), t('team.messageCopied')];
  click(el => el.type === 'button' && labels.includes(extractNodeText(el)));
  await view.settle(env);
  expect(findElements(view.tree, el => el.type === 'button' && extractNodeText(el) === t('team.retryCopy')).length).toBeGreaterThan(0);
  expect(findElements(view.tree, el => el.type === 'button' && extractNodeText(el) === t('team.messageCopied'))).toHaveLength(0);
  click(el => el.type === 'button' && labels.includes(extractNodeText(el)));
  await flushMicrotasks(4);
  expect(copyText).toHaveBeenCalledTimes(2);
  click(el => el.type === 'button' && extractNodeText(el) === t('team.close'));
  slow.resolve(undefined);
  await flushMicrotasks(10);
  expect([...env.timers.values()].filter(item => item.delay === 1600 || item.delay === 2400)).toHaveLength(0);
});
