import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SubagentProfile, TeamTemplate, TeamTemplateMember } from '../../src/shared/contracts';
import {
  SubagentProfileCard,
  archivedTeamsReferencingProfile,
  teamsReferencingProfile,
} from '../../src/renderer/src/components/settings/SubagentSettingsPane';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const PROFILE: SubagentProfile = {
  slug: 'code-reviewer',
  name: '代码审查员',
  description: '聚焦回归风险与测试覆盖的只读审查专员',
  systemPrompt: '你是代码审查专员。',
  scope: 'global',
  filePath: 'agents/code-reviewer.md',
  modelId: null,
  enableWrite: false,
  enableMcp: false,
  workspaceMode: 'inherit',
  autoMatch: true,
  relationMode: 'independent',
  updatedAt: '2026-11-22T00:00:00.000Z',
  assetId: 'agent-reviewer-1',
};

function seat(profileId: string | null, duty: string | null): TeamTemplateMember {
  return {
    name: '审查席',
    role: 'verifier',
    profileId,
    duty,
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    brief: null,
  };
}

function team(id: string, name: string, members: TeamTemplateMember[], archivedAt: string | null = null): TeamTemplate {
  return { id, name, members, defaultReadonly: false, createdAt: '2026-11-22T00:00:00.000Z', archivedAt };
}

describe('设置页「所属团队」反查', () => {
  it('接线：把档案的 assetId 与 slug 一起交给共享规则，并映射成卡片要的形状', () => {
    const teams: TeamTemplate[] = [
      team('team:1', '研发复核', [seat('agent-reviewer-1', '独立复核正确性与边界')]),
      team('team:2', '历史验收组', [seat('code-reviewer', '验收前复核')]),
      team('team:3', '文档小队', [seat('agent-writer-9', '完成初稿')]),
      team('team:4', '退役评审组', [seat('agent-reviewer-1', '评审老改动')], '2026-11-01T00:00:00.000Z'),
    ];

    // 两种标识（稳定 assetId / 历史 slug）都得被传进规则；判定细节由
    // tests/shared/collaboration-reference.test.ts 覆盖，这里只盯「接线与形状」。
    expect(teamsReferencingProfile(teams, PROFILE)).toEqual([
      { id: 'team:1', name: '研发复核', duties: ['独立复核正确性与边界'] },
      { id: 'team:2', name: '历史验收组', duties: ['验收前复核'] },
    ]);
    // 成对：没引用它的、已归档的一条都不出现。
    const ids = teamsReferencingProfile(teams, PROFILE).map((item) => item.id);
    expect(ids).not.toContain('team:3');
    expect(ids).not.toContain('team:4');

    // 另一个档案拿到的是它自己那支，不共享结果。
    const writer: SubagentProfile = { ...PROFILE, slug: 'doc-writer', assetId: 'agent-writer-9' };
    expect(teamsReferencingProfile(teams, writer).map((item) => item.id)).toEqual(['team:3']);
  });

  it('卡片正文显示队伍名，职责放进悬停说明，不造假跳转按钮', () => {
    const html = textOf(
      renderToString(
        <SubagentProfileCard
          profile={PROFILE}
          teamBacklinks={[
            { id: 'team:1', name: '研发复核', duties: ['独立复核正确性与边界'] },
            { id: 'team:2', name: '历史验收组', duties: ['验收前复核'] },
          ]}
          archivedTeamCount={0}
          teamsKnown
          editing={false}
          busy={false}
          onEdit={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(html).toContain('所属团队');
    expect(html).toContain('>研发复核和历史验收组</span>');
    expect(html).toContain('data-subagent-teams="研发复核和历史验收组"');
    expect(html).toMatch(/title="[^"]*研发复核：独立复核正确性与边界[^"]*历史验收组：验收前复核[^"]*"/);
    // 没有队伍编辑路由：名字只能是纯文本，不能渲染成可点的链接/按钮骗用户。
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
  });

  it('没有被引用与没读到队伍数据是两种状态，不能混成一句话', () => {
    const emptyHtml = textOf(
      renderToString(
        <SubagentProfileCard
          profile={PROFILE}
          teamBacklinks={[]}
          archivedTeamCount={0}
          teamsKnown
          editing={false}
          busy={false}
          onEdit={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(emptyHtml).toContain('所属团队');
    expect(emptyHtml).toContain('未被引用');
    expect(emptyHtml).toContain('data-subagent-teams="none"');

    const unknownHtml = textOf(
      renderToString(
        <SubagentProfileCard
          profile={PROFILE}
          teamBacklinks={[]}
          archivedTeamCount={0}
          teamsKnown={false}
          editing={false}
          busy={false}
          onEdit={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(unknownHtml).toContain('未能读取队伍列表');
    expect(unknownHtml).toContain('data-subagent-teams="unknown"');
    // 成对：读不到数据时绝不能把「未被引用」当事实报出去。
    expect(unknownHtml).not.toContain('未被引用');
  });
});
describe('只被归档队伍引用时不能显示成「未被引用」', () => {
  const ARCHIVED_TEAM: TeamTemplate = {
    id: 'team:9',
    name: '退役复核组',
    members: [
      {
        name: '审查代理人', role: 'verifier', modelId: null, profileId: 'agent-reviewer-1',
        duty: '退役前的复核', enableWrite: false, enableMcp: false, enableSubagent: false,
        workspaceMode: 'inherit', brief: null,
      },
    ],
    defaultReadonly: false,
    createdAt: '2026-11-20T01:00:00.000Z',
    archivedAt: '2026-11-21T01:00:00.000Z',
  };

  it('归档计数只数归档队，在役队不计入', () => {
    const live: TeamTemplate = { ...ARCHIVED_TEAM, id: 'team:1', name: '研发复核', archivedAt: null };
    expect(archivedTeamsReferencingProfile([ARCHIVED_TEAM, live], PROFILE)).toBe(1);
    // 成对：在役那支走的是另一个函数，两边不重叠。
    expect(teamsReferencingProfile([ARCHIVED_TEAM, live], PROFILE).map((t) => t.id)).toEqual(['team:1']);
    // 没引用它的档案两边都是空。
    const other: SubagentProfile = { ...PROFILE, slug: 'nobody', assetId: 'agent-nobody' };
    expect(archivedTeamsReferencingProfile([ARCHIVED_TEAM, live], other)).toBe(0);
  });

  it('卡片把「只有退役队伍还在用」说出来，不诱导用户删档', () => {
    const html = textOf(
      renderToString(
        <SubagentProfileCard
          profile={PROFILE}
          teamBacklinks={[]}
          archivedTeamCount={2}
          teamsKnown
          editing={false}
          busy={false}
          onEdit={() => undefined}
          onDelete={() => undefined}
        />,
      ),
    );
    expect(html).toContain('另有 2 支已归档队伍引用');
    // 不能只剩一句光秃秃的「未被引用」——那会让用户以为删掉没影响。
    expect(html).not.toContain('>未被引用<');
  });
});
