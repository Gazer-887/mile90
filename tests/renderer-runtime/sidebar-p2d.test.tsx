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
import {
  LeftSidebar,
  type LeftSidebarProps,
  type SidebarOrgActions,
} from '../../src/renderer/src/components/sidebar/LeftSidebar';
import { SessionRow } from '../../src/renderer/src/components/sidebar/SessionRow';
import type { Session, SessionSection } from '../../src/shared/contracts';
import { encodeUserMessageMeta } from '@shared/composer-chips';

function makeSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    projectId: null,
    title: `会话 ${id}`,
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

const noopAsync = async () => undefined;

function makeOrg(
  sections: SessionSection[] = [],
  archived: Session[] = [],
  deleted: Session[] = [],
): SidebarOrgActions {
  return {
    renameSession: noopAsync,
    setPinned: noopAsync,
    setStarred: noopAsync,
    setArchived: noopAsync,
    moveToSection: noopAsync,
    requestDelete: () => undefined,
    restoreSession: noopAsync,
    listArchived: async () => archived,
    listDeleted: async () => deleted,
    sections,
    createSection: noopAsync,
    renameSection: noopAsync,
    requestDeleteSection: () => undefined,
    renameProject: noopAsync,
    requestRemoveProject: () => undefined,
    copy: noopAsync,
  };
}

function mountSidebar(over: Partial<LeftSidebarProps> = {}) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const props: LeftSidebarProps = {
    projects: [],
    activeProjectId: null,
    sessions: [],
    activeSessionId: null,
    onSelectProject: () => undefined,
    onCreateProject: noopAsync,
    onSelectSession: () => undefined,
    onNewSession: () => undefined,
    onCollapse: () => undefined,
    onOpenSettings: () => undefined,
    org: makeOrg(),
    ...over,
  };
  const mounted = mountReactTree(<LeftSidebar {...props} />);
  activeUnmounts.push(mounted.unmount);
  return { mounted, props };
}

function mountSessionRow(over: {
  session?: Session;
  onRename?: (id: string, title: string) => Promise<void>;
} = {}) {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const onRename = over.onRename ?? vi.fn(async () => undefined);
  const mounted = mountReactTree(
    <SessionRow
      session={over.session ?? makeSession('s1', { title: '目标会话' })}
      selected={false}
      variant="default"
      sections={[]}
      actions={{
        onSelect: () => undefined,
        onRename,
        onSetPinned: noopAsync,
        onSetStarred: noopAsync,
        onSetArchived: noopAsync,
        onMoveToSection: noopAsync,
        onRequestDelete: () => undefined,
        onRestore: noopAsync,
        onCopy: noopAsync,
      }}
    />,
  );
  activeUnmounts.push(mounted.unmount);
  return { mounted, onRename };
}

it('自定义分组标题栏：更多菜单受控打开，菜单项进入可操作态', () => {
  const section: SessionSection = {
    id: 'sect_1',
    projectId: null,
    name: '进行中事项',
    sortOrder: 0,
    createdAt: '2026-11-19T00:00:00.000Z',
    updatedAt: '2026-11-19T00:00:00.000Z',
  };
  const { mounted } = mountSidebar({
    sessions: [makeSession('s1', { sectionId: 'sect_1' })],
    org: makeOrg([section]),
  });
  const trigger = findElements(mounted.tree, (element) =>
    element.type === 'button' &&
    typeof element.props['aria-label'] === 'string' &&
    element.props['aria-label'].includes('的操作'))[0]!;
  expect(trigger).toBeDefined();
  (trigger.props.onClick as (event: { stopPropagation: () => void }) => void)({
    stopPropagation: () => undefined,
  });
  mounted.flush();
  // 打开期间外层动作区必须保持 opacity-100；不再依赖 group-hover 的瞬时悬停。
  const visibleActionBar = findElements(mounted.tree, (element) => {
    const className = String(element.props.className ?? '');
    const tokens = className.split(/\s+/);
    return tokens.includes('transition-opacity') &&
      tokens.includes('opacity-100') &&
      !tokens.includes('opacity-0');
  });
  expect(visibleActionBar.length).toBeGreaterThan(0);
  expect(extractNodeText(mounted.tree)).toContain('重命名分组');
  expect(extractNodeText(mounted.tree)).toContain('删除分组');
});

it('归档区收起时也显示归档与废纸篓计数徽标', async () => {
  const { mounted } = mountSidebar({
    org: makeOrg([], [makeSession('a1', { archivedAt: '2026-11-19T00:00:00.000Z' })], [makeSession('d1', { deletedAt: '2026-11-19T00:00:00.000Z' })]),
  });
  await Promise.resolve();
  mounted.flush();
  await Promise.resolve();
  mounted.flush();
  expect(findElements(mounted.tree, (element) =>
    element.props['aria-label'] === '已归档 1 条').length).toBeGreaterThan(0);
  expect(findElements(mounted.tree, (element) =>
    element.props['aria-label'] === '废纸篓 1 条').length).toBeGreaterThan(0);
});

it.each([
  `${encodeUserMessageMeta({ badges: ['goal'] })}\n命中的正文`,
  '…"badges":["goal"]}:JSL_USER_META_END\uE001命中的正文',
  '命中的正文\n\uE000JSL_USER_META_V1:{"badges":["goal"]…',
])('搜索正文回执过滤完整或截断的元数据（%s）', async (snippet) => {
  let resolveHits!: (hits: readonly unknown[]) => void;
  const onSearchMessages = vi.fn(() => new Promise<readonly unknown[]>((resolve) => {
    resolveHits = resolve;
  }));
  const { mounted } = mountSidebar({ onSearchMessages: onSearchMessages as never });
  const search = findElements(mounted.tree, (element) =>
    element.type === 'input' && element.props['aria-label'] === '搜索会话')[0]!;
  (search.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: '正文' },
  });
  mounted.flush();
  expect(extractNodeText(mounted.tree)).toContain('正在搜索');
  (browserFixture.activeEnv as FakeBrowserEnv).flushTimers(500);
  mounted.flush();
  resolveHits([{
    messageId: 'm1',
    sessionId: 's1',
    sessionTitle: '会话 s1',
    role: 'user',
    snippet,
    createdAt: '2026-11-19T00:00:00.000Z',
  }]);
  await Promise.resolve();
  mounted.flush();
  expect(extractNodeText(mounted.tree)).toContain('命中的正文');
  expect(extractNodeText(mounted.tree)).not.toContain('JSL_USER_META_V1');
  expect(extractNodeText(mounted.tree)).not.toMatch(/JSL_USER_META_END|"badges"/u);
});

it('正文提及元数据标识符时，侧栏仍显示完整消息', async () => {
  const snippet = '命中的正文包含 JSL_USER_META_V1: { 示例 }:JSL_USER_META_END';
  const { mounted } = mountSidebar({ onSearchMessages: async () => [{
    messageId: 'm1', sessionId: 's1', sessionTitle: '会话 s1', role: 'user', snippet, createdAt: '2026-11-19T00:00:00.000Z',
  }] });
  const search = findElements(mounted.tree, (element) => element.props['aria-label'] === '搜索会话')[0]!;
  (search.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '正文' } });
  (browserFixture.activeEnv as FakeBrowserEnv).flushTimers(500);
  await Promise.resolve();
  mounted.flush();
  expect(extractNodeText(mounted.tree)).toContain(snippet);
});

it('中文输入法组合期间，重命名不按 Enter/Esc 提交或取消', () => {
  const { mounted, onRename } = mountSessionRow();
  const row = findElements(mounted.tree, (element) =>
    element.props['aria-label'] === '目标会话')[0]!;
  (row.props.onDoubleClick as (event: { preventDefault: () => void }) => void)({
    preventDefault: () => undefined,
  });
  mounted.flush();
  const input = findElements(mounted.tree, (element) =>
    element.type === 'input' && element.props['aria-label'] === '重命名会话')[0]!;
  (input.props.onKeyDown as (event: {
    key: string;
    keyCode: number;
    preventDefault: () => void;
    nativeEvent: { isComposing: boolean };
  }) => void)({
    key: 'Enter',
    keyCode: 229,
    preventDefault: () => undefined,
    nativeEvent: { isComposing: true },
  });
  mounted.flush();
  expect(onRename).not.toHaveBeenCalled();
});
