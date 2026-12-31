import React from 'react';
import { expect, it, vi } from 'vitest';
import {
  activeUnmounts,
  browserFixture,
  extractNodeText,
  FakeBrowserEnv,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import { renderAppDialogs } from '../../src/renderer/src/components/common/AppDialogs';
import type { Session } from '../../src/shared/contracts';

function makeSession(over: Partial<Session> = {}): Session {
  return {
    id: 's1',
    projectId: null,
    title: '待删会话',
    workspaceRoot: 'D:/ws',
    status: 'idle',
    permissionMode: 'ask',
    activeTurnId: null,
    draftText: '',
    draftUpdatedAt: null,
    kind: 'main',
    parentSessionId: null,
    providerId: null,
    modelId: null,
    workMode: 'chat',
    archivedAt: null,
    pinnedAt: null,
    starredAt: null,
    sectionId: null,
    deletedAt: null,
    createdAt: '2026-11-19T00:00:00.000Z',
    updatedAt: '2026-11-19T00:00:00.000Z',
    ...over,
  };
}

function mountDialogs(deleteTarget: Session | null) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const handleConfirmDeleteSession = vi.fn(async () => undefined);
  const setDeleteTarget = vi.fn();
  const tree = renderAppDialogs(
    {
      mainCrashDiagnostics: null,
      setMainCrashDiagnostics: vi.fn(),
      setMainCrashRecoverToNewSession: vi.fn(),
      mainCrashRecoverToNewSession: false,
      setMainBoundaryKey: vi.fn(),
    } as never,
    {
      activeSessionIdRef: { current: null },
      toast: null,
      activeProjectId: null,
      deleteTarget,
      setDeleteTarget,
      orgBusy: false,
      deleteSectionTarget: null,
      setDeleteSectionTarget: vi.fn(),
      removeProjectTarget: null,
      setRemoveProjectTarget: vi.fn(),
    } as never,
    { handleAskAiDiagnostics: vi.fn() } as never,
    {
      newSessionDraft: '',
      newSessionDraftTouchedRef: { current: false },
      setNewSessionDraft: vi.fn(),
    } as never,
    {
      handleNewSession: vi.fn(),
      handleConfirmDeleteSession,
      handleConfirmDeleteSection: vi.fn(async () => undefined),
      handleConfirmRemoveProject: vi.fn(async () => undefined),
    } as never,
  );
  const mounted = mountReactTree(<>{tree}</>);
  activeUnmounts.push(mounted.unmount);
  return { mounted, handleConfirmDeleteSession, setDeleteTarget };
}

const buttons = (tree: React.ReactNode) =>
  findElements(tree, (element) => element.type === 'button');

it('普通删除确认只留取消与移入废纸篓，不提供永久删除', () => {
  const { mounted, handleConfirmDeleteSession } = mountDialogs(makeSession());
  expect(extractNodeText(mounted.tree)).toContain('移入废纸篓');
  const permanent = buttons(mounted.tree).filter((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '永久删除');
  expect(permanent).toHaveLength(0);
  const move = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '移入废纸篓');
  (move!.props.onClick as () => void)();
  expect(handleConfirmDeleteSession).toHaveBeenCalledExactlyOnceWith(false);
});

it('废纸篓里的彻底删除保留独立二次确认，只提供永久删除', () => {
  const { mounted, handleConfirmDeleteSession } = mountDialogs(makeSession({
    deletedAt: '2026-11-20T00:00:00.000Z',
  }));
  const title = findElements(mounted.tree, (element) => element.type === 'h2')[0];
  expect(extractNodeText(title?.props.children as React.ReactNode)).toContain('永久删除会话');
  expect(extractNodeText(mounted.tree)).toContain('全部消息、审批记录与用量记录');
  const move = buttons(mounted.tree).filter((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '移入废纸篓');
  expect(move).toHaveLength(0);
  const permanent = buttons(mounted.tree).find((element) =>
    extractNodeText(element.props.children as React.ReactNode) === '永久删除');
  (permanent!.props.onClick as () => void)();
  expect(handleConfirmDeleteSession).toHaveBeenCalledExactlyOnceWith(true);
});