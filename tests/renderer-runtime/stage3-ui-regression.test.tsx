import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionRow } from '../../src/renderer/src/components/sidebar/SessionRow';
import { GenuiPanelHost } from '../../src/renderer/src/components/genui/GenuiPanelHost';

describe('Stage 3 渲染组件 SSR 回归（SessionRow 与 GenuiPanelHost）', () => {
  it('SessionRow：动作条改用行内 flex 让位，不再以 absolute right-0.5 叠压长标题', () => {
    const html = renderToString(
      <SessionRow
        session={{
          id: 'sess_long',
          title: 'A01-COLD1-VERY-LONG-TITLE-1795101463196',
          projectId: null,
          workspaceRoot: 'C:/tmp/w',
          workMode: 'chat',
          permissionMode: 'ask',
          providerId: null,
          modelId: null,
          activeTurnId: null,
          status: 'completed',
          draftText: '',
          draftUpdatedAt: null,
          kind: 'main',
          parentSessionId: null,
          archivedAt: null,
          pinnedAt: null,
          starredAt: null,
          deletedAt: null,
          sectionId: null,
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-20T00:00:00.000Z',
        }}
        selected
        variant="default"
        sections={[]}
        actions={{
          onSelect: () => undefined,
          onRename: async () => undefined,
          onSetPinned: async () => undefined,
          onSetStarred: async () => undefined,
          onSetArchived: async () => undefined,
          onMoveToSection: async () => undefined,
          onRequestDelete: () => undefined,
          onRestore: async () => undefined,
          onCopy: async () => undefined,
        }}
      />,
    );
    expect(html).not.toContain('absolute right-0.5 top-0');
    expect(html).toContain('group-hover/sess:flex group-focus-within/sess:flex');
    expect(html).toContain('A01-COLD1-VERY-LONG-TITLE-1795101463196');
  });

  it('GenuiPanelHost：带已持久化交互态挂载时不触发未就绪异常并保留恢复结构', () => {
    const html = renderToString(
      <GenuiPanelHost
        sessionId="sess_genui"
        initialPanels={[
          {
            panelId: 'panel:sess_genui',
            open: true,
            interaction: { fields: { k1: 'v1' }, answers: { q1: 'A' } },
          },
        ]}
      >
        <div>timeline-body</div>
      </GenuiPanelHost>,
    );
    expect(html).toContain('timeline-body');
  });
});
