import React from 'react';
import { expect, it, vi } from 'vitest';
import { decodeComposerDraft, parseQuoteSegments } from '@shared/composer-chips';
import type { UserQuestionRequest } from '@shared/contracts';
import { QuestionCard } from '@renderer/components/chat/QuestionCard';
import { useConversationActions } from '@renderer/hooks/useConversationActions';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

const timestamp = '2026-12-06T00:00:00.000Z';
const request: UserQuestionRequest = {
  id: 'question', sessionId: 'active', turnId: 'turn', callId: 'call',
  createdAt: timestamp, expiresAt: timestamp,
  questions: [{ question: '请选择', options: [{ label: '方案 A' }], choiceOnly: true }],
};

function mountActions(bridge: Record<string, unknown>, showQuestion = false) {
  type Args = Parameters<typeof useConversationActions>;
  const addAttachmentPaths = vi.fn(async () => true);
  const updateDraft = vi.fn();
  const toast = { show: vi.fn() };
  const composer = { addAttachmentPaths, getAttachmentPaths: () => Array.from({ length: 8 }, (_, i) => 'file-' + i) };
  const activeSessionIdRef = { current: 'active' };
  const pendingDrafts = { current: {} };
  const env = new FakeBrowserEnv({ listSessions: vi.fn(async () => []), ...bridge });
  browserFixture.activeEnv = env;
  let actions!: ReturnType<typeof useConversationActions>;
  function Harness() {
    const [questions, setPendingQuestions] = React.useState({ active: [request] });
    actions = useConversationActions(
      {} as Args[0],
      {
        activeSessionIdRef, setPendingQuestions, toast, activeDetailRef: { current: null },
      } as unknown as Args[1],
      { composerHandleRef: { current: composer } } as unknown as Args[2],
      {
        sessionDraftsRef: pendingDrafts, handleActiveDraftChange: updateDraft, setSessionDrafts: vi.fn(),
        sessionDraftCoordinatorRef: { current: { flushSession: vi.fn(async () => {}) } },
      } as unknown as Args[3],
      {} as Args[4], {} as Args[5],
    );
    return showQuestion && questions.active[0]
      ? <QuestionCard request={questions.active[0]} onRespond={actions.handleRespondQuestion} />
      : null;
  }
  const mounted = mountReactTree(<Harness />);
  activeUnmounts.push(mounted.unmount);
  return { mounted, env, actions, addAttachmentPaths, updateDraft, toast };
}

function buttonByText(tree: React.ReactNode, label: string) {
  return findElements(tree, (element) => element.type === 'button' &&
    extractNodeText(element.props.children as React.ReactNode).trim() === label)[0]!;
}

it('提问的宿主提交失败保留卡片及选项，重试成功才清除', async () => {
  const respondQuestion = vi.fn()
    .mockRejectedValueOnce(new Error('Host unavailable'))
    .mockResolvedValueOnce(undefined);
  const { mounted, env } = mountActions({ respondQuestion }, true);
  const option = () => buttonByText(mounted.tree, '方案 A');
  (option().props.onClick as () => void)();
  expect(option().props['aria-pressed']).toBe(true);
  const submit = () => (buttonByText(mounted.tree, '提交回答').props.onClick as () => void)();
  submit();
  await mounted.settle(env);
  expect(extractNodeText(mounted.tree)).toContain('Host unavailable');
  expect(option().props['aria-pressed']).toBe(true);
  submit();
  await mounted.settle(env);
  expect(respondQuestion).toHaveBeenCalledTimes(2);
  expect(respondQuestion.mock.calls[1]?.[0]).toMatchObject({ answers: { 请选择: '方案 A' } });
  expect(extractNodeText(mounted.tree)).toBe('');
});

it('截图会超过附件数量上限时返回失败，保留批注和原草稿', () => {
  const { actions, addAttachmentPaths, updateDraft, toast } = mountActions({});
  expect(actions.handleInsertBrowserCapture({
    sessionId: 'active', text: '截图批注', attachments: [{
      id: 'shot', kind: 'image', path: 'C:/screens/shot.png', name: 'shot.png',
      sha256: 'hash', sizeBytes: 100, mimeType: 'image/png', createdAt: timestamp,
    }],
  })).toBe(false);
  expect(addAttachmentPaths).not.toHaveBeenCalled();
  expect(updateDraft).not.toHaveBeenCalled();
  expect(toast.show).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
});

it('支线回传写入所属主会话草稿，当前会话草稿不串台', async () => {
  const saveDraft = vi.fn(async () => undefined);
  const getSession = vi.fn(async () => ({ session: { draftText: '已有草稿', deletedAt: null, archivedAt: null } }));
  const { actions, mounted, env, updateDraft, toast } = mountActions({ saveDraft, getSession });
  expect(await actions.insertQuoteInMain({ excerpt: '支线回复' }, 'parent')).toBe(true);
  await mounted.settle(env);
  expect(updateDraft).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'parent');
  const [[text]] = updateDraft.mock.calls as [[string, string]];
  const segments = parseQuoteSegments(decodeComposerDraft(text).text);
  expect(segments).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'text', text: expect.stringContaining('已有草稿') }),
    expect.objectContaining({ type: 'quote', quote: expect.objectContaining({ excerpt: '支线回复' }) }),
  ]));
  expect(toast.show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tone: 'success' }));
});
