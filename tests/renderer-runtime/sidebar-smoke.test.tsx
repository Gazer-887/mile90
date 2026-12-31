import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  LeftSidebar,
  type LeftSidebarProps,
  type SidebarOrgActions,
} from '../../src/renderer/src/components/sidebar/LeftSidebar';
import type { Project, Session, SessionSection } from '../../src/shared/contracts';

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

function makeOrg(sections: SessionSection[] = []): SidebarOrgActions {
  return {
    renameSession: noopAsync,
    setPinned: noopAsync,
    setStarred: noopAsync,
    setArchived: noopAsync,
    moveToSection: noopAsync,
    requestDelete: () => undefined,
    restoreSession: noopAsync,
    listArchived: async () => [],
    listDeleted: async () => [],
    sections,
    createSection: noopAsync,
    renameSection: noopAsync,
    requestDeleteSection: () => undefined,
    renameProject: noopAsync,
    requestRemoveProject: () => undefined,
    copy: noopAsync,
  };
}

function render(over: Partial<LeftSidebarProps> = {}): string {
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
  return renderToString(React.createElement(LeftSidebar, props));
}

describe('LeftSidebar 结构冒烟（v14 侧栏）', () => {
  it('空态给出可执行的下一步，而不是白板', () => {
    const html = render();
    expect(html).toContain('新建会话');
    expect(html).toContain('搜索会话');
    expect(html).toContain('暂无项目');
    expect(html).toContain('分组');
    expect(html).toContain('归档与删除');
  });

  it('置顶 / 分组 / 项目 / 默认工作区四类分区各自渲染', () => {
    const project: Project = {
      id: 'proj_1',
      name: '示例项目',
      rootPath: 'D:/demo',
      createdAt: '2026-11-19T00:00:00.000Z',
      updatedAt: '2026-11-19T00:00:00.000Z',
    };
    const section: SessionSection = {
      id: 'sect_1',
      projectId: null,
      name: '进行中事项',
      sortOrder: 0,
      createdAt: '2026-11-19T00:00:00.000Z',
      updatedAt: '2026-11-19T00:00:00.000Z',
    };
    const html = render({
      projects: [project],
      sessions: [
        makeSession('p1', { title: '置顶会话甲', pinnedAt: '2026-11-19T01:00:00.000Z' }),
        makeSession('s1', { title: '分组会话乙', sectionId: 'sect_1' }),
        makeSession('j1', { title: '项目会话丙', projectId: 'proj_1' }),
        makeSession('u1', { title: '默认会话丁' }),
      ],
      org: makeOrg([section]),
    });

    expect(html).toContain('置顶');
    expect(html).toContain('置顶会话甲');
    expect(html).toContain('进行中事项');
    expect(html).toContain('分组会话乙');
    expect(html).toContain('示例项目');
    expect(html).toContain('项目会话丙');
    expect(html).toContain('默认工作区');
    expect(html).toContain('默认会话丁');
  });

  it('已置顶的会话只出现在置顶区，不再落到默认工作区', () => {
    const html = render({
      sessions: [
        makeSession('dup', {
          title: '唯一的置顶会话',
          pinnedAt: '2026-11-19T01:00:00.000Z',
          projectId: null,
          sectionId: null,
        }),
      ],
    });
    expect(html).toContain('唯一的置顶会话');
    expect(html).toContain('置顶');
    // 该会话三个归属字段都为空，若没被置顶区吸收就会落到「默认工作区」。
    expect(html).not.toContain('默认工作区');
  });

  it('归档区默认收起，不发起加载', () => {
    const html = render({ sessions: [makeSession('a1')] });
    expect(html).toContain('归档与删除');
    expect(html).not.toContain('没有已归档或已删除的会话');
  });
});