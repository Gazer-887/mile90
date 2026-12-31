import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Project, SubagentProfile, TeamTemplate } from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import {
  DEFAULT_SCOPE_FILTER,
  ScopeFilterDropdown,
  filterScopeProjects,
  isScopeFilterActive,
  resolveScopeFilterLabel,
  toggleProjectInScopeFilter,
} from '../../src/renderer/src/components/settings/ScopeFilterDropdown';
import { filterSubagentProfiles } from '../../src/renderer/src/components/settings/SubagentSettingsPane';
import { SettingsOverlay, filterTeamTemplates } from '../../src/renderer/src/components/settings/SettingsOverlay';
import scopeDropdownSource from '../../src/renderer/src/components/settings/ScopeFilterDropdown.tsx?raw';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const PROJECTS: Project[] = [
  {
    id: 'proj-alpha',
    name: '九十里路主仓',
    rootPath: 'C:/workspace/mile90',
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
  },
  {
    id: 'proj-beta',
    name: '插件实验仓',
    rootPath: 'F:/PluginLab',
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
  },
];

const PROFILES: SubagentProfile[] = [
  {
    slug: 'global-reviewer',
    name: '全局审查员',
    description: '只读审查跨项目代码规范',
    systemPrompt: '只读审查。',
    scope: 'global',
    filePath: 'agents/global-reviewer.md',
    assetScope: { kind: 'global' },
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    workspaceMode: 'inherit',
    autoMatch: true,
    relationMode: 'independent',
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
  {
    slug: 'issue-investigator',
    name: '问题排查员',
    description: '按项目只读排查问题',
    systemPrompt: '只读排查。',
    scope: 'project',
    filePath: 'C:/workspace/mile90/.jiushililu/agents/issue-investigator.md',
    assetScope: { kind: 'projects', projectIds: ['proj-alpha'] },
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    workspaceMode: 'inherit',
    autoMatch: true,
    relationMode: 'independent',
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
  {
    slug: 'alpha-builder',
    name: '主仓实现员',
    description: '负责主仓功能实现',
    systemPrompt: '编码实现。',
    scope: 'project',
    filePath: 'C:/workspace/mile90/.jiushililu/agents/alpha-builder.md',
    assetScope: { kind: 'projects', projectIds: ['proj-alpha'] },
    modelId: null,
    enableWrite: true,
    enableMcp: false,
    workspaceMode: 'share',
    autoMatch: true,
    relationMode: 'independent',
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
  {
    slug: 'beta-readonly-by-path',
    name: '实验仓只读员',
    description: '未显式写 assetScope 但位于项目目录的只读专员',
    systemPrompt: '只读分析。',
    scope: 'project',
    filePath: 'F:/PluginLab/.jiushililu/agents/beta-readonly-by-path.md',
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    workspaceMode: 'inherit',
    autoMatch: true,
    relationMode: 'independent',
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
];

const TEAMS: TeamTemplate[] = [
  {
    id: 'tpl-global',
    name: '全局代码审查队',
    builtin: false,
    scope: { kind: 'global' },
    defaultReadonly: true,
    archivedAt: null,
    createdAt: '2026-11-22T00:00:00.000Z',
    members: [],
  },
  {
    id: 'tpl-alpha',
    name: '主仓攻坚队',
    builtin: false,
    scope: { kind: 'projects', projectIds: ['proj-alpha'] },
    defaultReadonly: false,
    archivedAt: null,
    createdAt: '2026-11-22T00:00:00.000Z',
    members: [],
  },
  {
    id: 'tpl-beta',
    name: '插件实验队',
    builtin: false,
    scope: { kind: 'projects', projectIds: ['proj-beta'] },
    defaultReadonly: false,
    archivedAt: null,
    createdAt: '2026-11-22T00:00:00.000Z',
    members: [],
  },
];

describe('Plan 18 #12：ScopeFilterDropdown 与多选项目/只读筛选回归', () => {
  it('ScopeFilterDropdown 仅提供全局与项目多选语义，支持多选切换与文案汇总', () => {
    expect(isScopeFilterActive(DEFAULT_SCOPE_FILTER)).toBe(false);
    expect(resolveScopeFilterLabel(DEFAULT_SCOPE_FILTER, PROJECTS)).toBe('全部范围');
    expect(resolveScopeFilterLabel({ mode: 'global', projectIds: [] }, PROJECTS)).toBe('作用域：全局');

    const one = toggleProjectInScopeFilter(DEFAULT_SCOPE_FILTER, 'proj-alpha');
    expect(one).toEqual({ mode: 'projects', projectIds: ['proj-alpha'] });
    expect(isScopeFilterActive(one)).toBe(true);
    expect(resolveScopeFilterLabel(one, PROJECTS)).toBe('项目：九十里路主仓');

    const two = toggleProjectInScopeFilter(one, 'proj-beta');
    expect(two).toEqual({ mode: 'projects', projectIds: ['proj-alpha', 'proj-beta'] });
    expect(resolveScopeFilterLabel(two, PROJECTS)).toBe('已选 2 个项目');

    const backToOne = toggleProjectInScopeFilter(two, 'proj-alpha');
    expect(backToOne).toEqual({ mode: 'projects', projectIds: ['proj-beta'] });

    const backToAll = toggleProjectInScopeFilter(backToOne, 'proj-beta');
    expect(backToAll).toEqual({ mode: 'all', projectIds: [] });

    const triggerHtml = textOf(
      renderToString(
        <ScopeFilterDropdown
          value={two}
          onChange={() => {}}
          projects={PROJECTS}
        />,
      ),
    );
    expect(triggerHtml).toContain('已选 2 个项目');
    expect(triggerHtml).not.toContain('仅全局');

    expect(resolveScopeFilterLabel({ mode: 'projects', projectIds: [] }, PROJECTS)).toBe(
      '作用域：全部项目',
    );
    expect(filterScopeProjects(PROJECTS, '主仓').map((p) => p.id)).toEqual(['proj-alpha']);
    expect(filterScopeProjects(PROJECTS, 'PluginLab').map((p) => p.id)).toEqual(['proj-beta']);
    expect(scopeDropdownSource).toContain('scope-filter-projects-subtrigger');
    expect(scopeDropdownSource).toContain('scope-filter-project-search');
  });

  it('filterSubagentProfiles 严格区分全局与项目条目，并组合只读/实现筛选、项目多选与路径映射', () => {
    // U11：全局模式严格只返回全局条目（不混入项目专属专员）；只读过滤精确命中 @global-reviewer
    const globalReadonly = filterSubagentProfiles(PROFILES, {
      scopeFilter: { mode: 'global', projectIds: [] },
      writeFilter: 'readonly',
      projects: PROJECTS,
    });
    expect(globalReadonly.map((p) => p.slug)).toEqual(['global-reviewer']);

    const allReadonly = filterSubagentProfiles(PROFILES, {
      scopeFilter: DEFAULT_SCOPE_FILTER,
      writeFilter: 'readonly',
      projects: PROJECTS,
    });
    expect(allReadonly.map((p) => p.slug)).toEqual(expect.arrayContaining([
      'global-reviewer',
      'issue-investigator',
      'beta-readonly-by-path',
    ]));

    // 全部项目模式（projects + []）排除全局条目，命中全部项目专属只读专员
    const allProjectReadonly = filterSubagentProfiles(PROFILES, {
      scopeFilter: { mode: 'projects', projectIds: [] },
      writeFilter: 'readonly',
      projects: PROJECTS,
    });
    expect(allProjectReadonly.map((p) => p.slug)).toEqual([
      'issue-investigator',
      'beta-readonly-by-path',
    ]);

    // 仅选 proj-alpha + 只读 -> 精确命中 @issue-investigator
    const alphaReadonly = filterSubagentProfiles(PROFILES, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-alpha'] },
      writeFilter: 'readonly',
      projects: PROJECTS,
    });
    expect(alphaReadonly.map((p) => p.slug)).toEqual(['issue-investigator']);

    // 多选 proj-alpha + proj-beta + 只读 -> 命中 @issue-investigator 与路径归属 proj-beta 的 @beta-readonly-by-path
    const multiReadonly = filterSubagentProfiles(PROFILES, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-alpha', 'proj-beta'] },
      writeFilter: 'readonly',
      projects: PROJECTS,
    });
    expect(multiReadonly.map((p) => p.slug)).toEqual([
      'issue-investigator',
      'beta-readonly-by-path',
    ]);

    // 选 proj-alpha + 实现 -> 命中 @alpha-builder，排除 @issue-investigator
    const alphaWritable = filterSubagentProfiles(PROFILES, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-alpha'] },
      writeFilter: 'writable',
      projects: PROJECTS,
    });
    expect(alphaWritable.map((p) => p.slug)).toEqual(['alpha-builder']);
  });

  it('filterTeamTemplates 严格区分全局与项目条目，且团队设置页使用 ScopeFilterDropdown', () => {
    // U11：全局模式严格只返回全局模板，不再混入项目模板
    const globalList = filterTeamTemplates(TEAMS, {
      scopeFilter: { mode: 'global', projectIds: [] },
      projects: PROJECTS,
    });
    expect(globalList.map((t) => t.id)).toEqual(['tpl-global']);

    const allList = filterTeamTemplates(TEAMS, {
      scopeFilter: DEFAULT_SCOPE_FILTER,
      projects: PROJECTS,
    });
    expect(allList.map((t) => t.id)).toEqual(expect.arrayContaining([
      'tpl-global',
      'tpl-alpha',
      'tpl-beta',
    ]));

    const allProjectTeams = filterTeamTemplates(TEAMS, {
      scopeFilter: { mode: 'projects', projectIds: [] },
      projects: PROJECTS,
    });
    expect(allProjectTeams.map((t) => t.id)).toEqual(['tpl-alpha', 'tpl-beta']);

    const multiProjectTeams = filterTeamTemplates(TEAMS, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-alpha', 'proj-beta'] },
      projects: PROJECTS,
    });
    expect(multiProjectTeams.map((t) => t.id)).toEqual(['tpl-alpha', 'tpl-beta']);

    const singleProjectTeams = filterTeamTemplates(TEAMS, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-beta'] },
      projects: PROJECTS,
    });
    expect(singleProjectTeams.map((t) => t.id)).toEqual(['tpl-beta']);

    const overlayHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-team"
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={[]}
          modelMetadata={[]}
          appInfo={null}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(overlayHtml).toContain('data-testid="team-scope-filter"');
    expect(overlayHtml).toContain('全部范围');
    expect(overlayHtml).not.toContain('仅全局');
  });
});
