import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import skillsPaneSource from '../../src/renderer/src/components/settings/SkillsSettingsPane.tsx?raw';
import skillHostSource from '../../src/renderer/src/services/skill-host.ts?raw';
import type { RuleEntry, SkillDetail, SkillEntry, SubagentProfile } from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import {
  DEFAULT_SKILLS_CONFIG,
  SkillsSettingsPane,
  draftToSaveSkillInput,
  formatSkillOverrideBadge,
  matchRuleEntry,
  matchRuleGlob,
  newSkillDraft,
  partitionAndFilterSkills,
  partitionRules,
  resolveSkillSlug,
  skillDetailToDraft,
  toggleMountedSkillExposedPatch,
  toggleRuleEnabledPatch,
  toggleSkillEnabledPatch,
  validateSkillDraft,
} from '../../src/renderer/src/components/settings/SkillsSettingsPane';
import {
  draftToSaveSubagentProfileInput,
  subagentProfileToDraft,
} from '../../src/renderer/src/components/settings/SubagentSettingsPane';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SAMPLE_SKILLS: SkillEntry[] = [
  {
    id: 'builtin:brainstorming',
    slug: 'brainstorming',
    name: '头脑风暴',
    description: '在动手写代码前先梳理需求与设计边界',
    category: 'thinking',
    source: 'builtin',
    sourceLabel: '内置通用',
    filePath: null,
    enabled: true,
    exposedInPrompt: true,
    readonly: true,
    hasExecutableScripts: false,
    overridesSource: null,
    shadowedBy: 'project',
    tags: ['设计', '思维'],
  },
  {
    id: 'builtin:tdd',
    slug: 'tdd',
    name: '测试驱动开发',
    description: '先写失败测试再补最小实现',
    category: 'engineering',
    source: 'builtin',
    sourceLabel: '内置通用',
    filePath: null,
    enabled: true,
    exposedInPrompt: true,
    readonly: true,
    hasExecutableScripts: false,
    overridesSource: null,
    shadowedBy: null,
    tags: ['测试'],
  },
  {
    id: 'builtin:skill-creator',
    slug: 'skill-creator',
    name: '技能工坊',
    description: '协助沉淀可复用技能模板',
    category: 'meta',
    source: 'builtin',
    sourceLabel: '内置通用',
    filePath: null,
    enabled: false,
    exposedInPrompt: false,
    readonly: true,
    hasExecutableScripts: false,
    overridesSource: null,
    shadowedBy: null,
    tags: ['元能力'],
  },
  {
    id: 'global:api-check',
    slug: 'api-check',
    name: '接口巡检',
    description: '核对契约字段与错误码',
    category: 'custom',
    source: 'global',
    sourceLabel: '全局自建',
    filePath: 'skills/api-check/SKILL.md',
    enabled: true,
    exposedInPrompt: true,
    readonly: false,
    hasExecutableScripts: false,
    overridesSource: null,
    shadowedBy: null,
    tags: ['接口'],
  },
  {
    id: 'project:brainstorming',
    slug: 'brainstorming',
    name: '项目头脑风暴定制版',
    description: '结合本仓工作流的设计前导',
    category: 'custom',
    source: 'project',
    sourceLabel: '项目级',
    filePath: '.jiushililu/skills/brainstorming/SKILL.md',
    enabled: true,
    exposedInPrompt: true,
    readonly: false,
    hasExecutableScripts: true,
    overridesSource: 'builtin',
    shadowedBy: null,
    tags: ['定制'],
  },
];

const SAMPLE_RULES: RuleEntry[] = [
  {
    id: 'agents:root',
    name: 'AGENTS.md',
    source: 'agents-md',
    filePath: 'AGENTS.md',
    alwaysApply: true,
    globs: [],
    enabled: true,
    readonly: true,
    preview: '遵循仓内代码规范与中文注释要求。',
  },
  {
    id: 'rule:renderer-tsx',
    name: '前端组件样式约束',
    source: 'project',
    filePath: '.jiushililu/rules/renderer.md',
    alwaysApply: false,
    globs: ['src/renderer/**/*.tsx'],
    enabled: true,
    readonly: false,
    preview: '禁止使用裸十六进制色值，统一使用语义变量。',
  },
  {
    id: 'rule:disabled-core',
    name: '已停用核心规则',
    source: 'project-external',
    filePath: '.cursor/rules/core.mdc',
    alwaysApply: false,
    globs: ['src/core/**/*.ts'],
    enabled: false,
    readonly: true,
    preview: '已停用的外部规则。',
  },
];

describe('M6-1 技能与规则设置页前端', () => {
  it('源码中不含裸 hex 色值、window.confirm，且界面渲染文案不含英文内部术语', () => {
    const cleanPane = stripComments(skillsPaneSource);
    const cleanHost = stripComments(skillHostSource);
    expect(cleanPane).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cleanHost).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cleanPane).not.toContain('window.confirm');
    expect(cleanPane).not.toMatch(/System Prompt/i);

    const html = textOf(renderToString(<SkillsSettingsPane workspaceRoot="F:/repo" />));
    expect(html).not.toMatch(/\bslug\b/i);
    expect(html).not.toMatch(/System Prompt/i);
  });

  it('SkillsSettingsPane 渲染竖排浮岛与纯中文文案', () => {
    const html = textOf(renderToString(<SkillsSettingsPane workspaceRoot="F:/repo" />));
    expect(html).toContain('技能与规则');
    expect(html).toContain('新建技能');
    expect(html).toContain('内置技能（0）');
    expect(html).toContain('外部发现与只读目录挂载');
    expect(html).toContain('挂载目录');
  });

  it('SettingsOverlay 渲染 agents-skills 真实面板与 general 显示待办开关', () => {
    const generalHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="general"
          onSectionChange={() => undefined}
          onClose={() => undefined}
          settings={{ ...DEFAULT_HOST_APP_SETTINGS, showTodoCardInTimeline: false }}
          onUpdateSettings={async () => true}
          appInfo={null}
          providers={[]}
          modelMetadata={[]}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
        />,
      ),
    );
    expect(generalHtml).toContain('显示待办');
    expect(generalHtml).not.toContain('在消息流中展示待办清单卡片');
    expect(generalHtml).toContain('aria-label="显示待办"');
    expect(generalHtml).toContain('aria-checked="false"');

    const skillsHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-skills"
          onSectionChange={() => undefined}
          onClose={() => undefined}
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          appInfo={null}
          providers={[]}
          modelMetadata={[]}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
        />,
      ),
    );
    expect(skillsHtml).toContain('技能与规则');
    expect(skillsHtml).not.toContain('规划中');
  });

  it('partitionAndFilterSkills 将自建置顶并按内置三分类分组，支持搜索筛选', () => {
    const full = partitionAndFilterSkills(SAMPLE_SKILLS, '');
    expect(full.customAndExternal.map((s) => s.id)).toEqual([
      'project:brainstorming',
      'global:api-check',
    ]);
    expect(full.totalBuiltinCount).toBe(3);
    expect(full.builtinGroups.map((g) => g.category)).toEqual([
      'thinking',
      'engineering',
      'meta',
    ]);

    const filtered = partitionAndFilterSkills(SAMPLE_SKILLS, '测试');
    expect(filtered.customAndExternal).toHaveLength(0);
    expect(filtered.totalBuiltinCount).toBe(1);
    expect(filtered.builtinGroups[0]?.items[0]?.id).toBe('builtin:tdd');
  });

  it('formatSkillOverrideBadge 正确生成五级覆盖微徽章', () => {
    expect(formatSkillOverrideBadge(SAMPLE_SKILLS[4]!)).toEqual({
      text: '已覆盖内置',
      kind: 'override',
    });
    expect(formatSkillOverrideBadge(SAMPLE_SKILLS[0]!)).toEqual({
      text: '已被项目覆盖',
      kind: 'shadowed',
    });
    expect(formatSkillOverrideBadge(SAMPLE_SKILLS[1]!)).toBeNull();
  });

  it('新建与复制定制草稿校验及自动标识生成', () => {
    const draft = newSkillDraft('global');
    expect(validateSkillDraft(draft, SAMPLE_SKILLS, true)).toBe('技能名称不能为空');

    draft.name = '接口回归检查';
    draft.description = '每次修改接口后核对输入输出';
    draft.body = '1. 核对字段\n2. 跑类型检查';
    expect(validateSkillDraft(draft, SAMPLE_SKILLS, true)).toBeNull();

    const saveInput = draftToSaveSkillInput(draft, null, SAMPLE_SKILLS);
    expect(saveInput.slug).toMatch(/^skill-[a-z0-9]+$/);
    expect(saveInput.scope).toBe('global');

    const conflictDraft = {
      ...draft,
      slug: '',
      name: 'api-check',
    };
    const resolved = resolveSkillSlug(conflictDraft, SAMPLE_SKILLS);
    expect(resolved).toBe('api-check-2');

    const detail: SkillDetail = {
      entry: SAMPLE_SKILLS[0]!,
      body: '内置正文',
      resourceFiles: ['checklist.md'],
    };
    const copied = skillDetailToDraft(detail, true);
    expect(copied.isNew).toBe(true);
    expect(copied.readonlyPreview).toBe(false);
    expect(copied.name).toBe('头脑风暴（定制）');
    expect(copied.body).toBe('内置正文');
  });

  it('开关配置补丁纯函数正确增删 disabledSkillIds / enabledMountedSkillIds / disabledRuleIds', () => {
    const disablePatch = toggleSkillEnabledPatch(SAMPLE_SKILLS[1]!, DEFAULT_SKILLS_CONFIG);
    expect(disablePatch.disabledSkillIds).toEqual(['builtin:tdd']);

    const enablePatch = toggleSkillEnabledPatch(SAMPLE_SKILLS[2]!, {
      ...DEFAULT_SKILLS_CONFIG,
      disabledSkillIds: ['builtin:skill-creator'],
    });
    expect(enablePatch.disabledSkillIds).toEqual([]);

    const exposePatch = toggleMountedSkillExposedPatch(
      { id: 'mounted:m1:lint', exposedInPrompt: false },
      DEFAULT_SKILLS_CONFIG,
    );
    expect(exposePatch.enabledMountedSkillIds).toEqual(['mounted:m1:lint']);

    const rulePatch = toggleRuleEnabledPatch(SAMPLE_RULES[0]!, DEFAULT_SKILLS_CONFIG);
    expect(rulePatch.disabledRuleIds).toEqual(['agents:root']);
  });

  it('规则分区与路径匹配试测逻辑精确命中', () => {
    const { alwaysRules, conditionalRules } = partitionRules(SAMPLE_RULES);
    expect(alwaysRules.map((r) => r.id)).toEqual(['agents:root']);
    expect(conditionalRules.map((r) => r.id)).toEqual([
      'rule:renderer-tsx',
      'rule:disabled-core',
    ]);

    expect(matchRuleGlob('src/renderer/**/*.tsx', 'src/renderer/App.tsx')).toBe(true);
    expect(matchRuleGlob('src/renderer/**/*.tsx', 'src\\renderer\\components\\A.tsx')).toBe(true);
    expect(matchRuleGlob('src/renderer/**/*.tsx', 'src/core/a.ts')).toBe(false);
    expect(matchRuleGlob('*.ts', 'src/index.ts')).toBe(true);

    expect(matchRuleEntry(SAMPLE_RULES[1]!, 'src/renderer/App.tsx')).toBe(true);
    expect(matchRuleEntry(SAMPLE_RULES[2]!, 'src/core/a.ts')).toBe(false);
  });

  it('专员档案 defaultSkills 在草稿与保存输入间正确透传', () => {
    const profile: SubagentProfile = {
      slug: 'reviewer',
      name: '代码审查员',
      description: '专注审查回归风险',
      systemPrompt: '你是审查员。',
      scope: 'global',
      filePath: 'agents/reviewer.md',
      modelId: null,
      enableWrite: false,
      enableMcp: false,
      workspaceMode: 'inherit',
      autoMatch: true,
      relationMode: 'independent',
      defaultSkills: ['tdd', 'api-check'],
      updatedAt: '2026-11-23T00:00:00.000Z',
    };
    const draft = subagentProfileToDraft(profile);
    expect(draft.defaultSkills).toEqual(['tdd', 'api-check']);

    const saved = draftToSaveSubagentProfileInput(
      { ...draft, defaultSkills: ['tdd', 'api-check', 'tdd', ' '] },
      null,
      [profile],
    );
    expect(saved.defaultSkills).toEqual(['tdd', 'api-check']);
  });
});
