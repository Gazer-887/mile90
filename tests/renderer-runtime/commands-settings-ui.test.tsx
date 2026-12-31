import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import commandsPaneSource from '../../src/renderer/src/components/settings/CommandsSettingsPane.tsx?raw';
import commandHostSource from '../../src/renderer/src/services/command-host.ts?raw';
import type { SlashCommandDetail, SlashCommandEntry } from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import {
  CommandsSettingsPane,
  DEFAULT_COMMANDS_CONFIG,
  commandDetailToDraft,
  commandDraftToSaveInput,
  filterCommandsByQuery,
  formatCommandOverrideBadge,
  newCommandDraft,
  normalizeCommandDraftName,
  partitionCommandsForDisplay,
  toggleCommandEnabledPatch,
  validateCommandDraft,
} from '../../src/renderer/src/components/settings/CommandsSettingsPane';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SAMPLE_COMMANDS: SlashCommandEntry[] = [
  {
    id: 'builtin:plan',
    command: 'plan',
    title: '规划模式',
    description: '先拆分步骤并确认方案后再执行',
    argumentHint: '[目标说明]',
    source: 'builtin',
    sourceLabel: '内置命令',
    executionKind: 'action',
    actionId: 'toggle_plan',
    skillSlug: null,
    filePath: null,
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  },
  {
    id: 'builtin:compact',
    command: 'compact',
    title: '压缩上下文',
    description: '手动总结并压缩当前会话上下文',
    argumentHint: '[聚焦主题]',
    source: 'builtin',
    sourceLabel: '内置命令',
    executionKind: 'action',
    actionId: 'compact_session',
    skillSlug: null,
    filePath: null,
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  },
  {
    id: 'global:review-pr',
    command: 'review-pr',
    title: '代码审查',
    description: '按变更清单审查风险与回归点',
    argumentHint: '<文件路径>',
    source: 'global',
    sourceLabel: '全局命令',
    executionKind: 'prompt',
    actionId: null,
    skillSlug: null,
    filePath: 'commands/review-pr.md',
    enabled: true,
    readonly: false,
    overridesSource: null,
    shadowedBy: null,
  },
  {
    id: 'project-external:deploy-check',
    command: 'deploy-check',
    title: '发布前检查',
    description: '核对环境变量与构建产物',
    argumentHint: null,
    source: 'project-external',
    sourceLabel: '项目外部 (.claude/commands)',
    executionKind: 'prompt',
    actionId: null,
    skillSlug: null,
    filePath: '.claude/commands/deploy-check.md',
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  },
  {
    id: 'project:release-plan',
    command: 'release-plan',
    title: '项目发布模板',
    description: '覆盖全局命令的项目级发布模板',
    argumentHint: '<版本>',
    source: 'project',
    sourceLabel: '项目命令',
    executionKind: 'prompt',
    actionId: null,
    skillSlug: null,
    filePath: '.jiushililu/commands/release-plan.md',
    enabled: true,
    readonly: false,
    overridesSource: 'global',
    shadowedBy: null,
  },
  {
    id: 'skill:tdd',
    command: 'tdd',
    title: '测试驱动开发',
    description: '先写失败测试再补最小实现',
    argumentHint: null,
    source: 'skill',
    sourceLabel: '技能映射',
    executionKind: 'skill',
    actionId: null,
    skillSlug: 'tdd',
    filePath: null,
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  },
  {
    id: 'skill:shadowed-skill',
    command: 'review-pr',
    title: '被覆盖的技能',
    description: '被全局命令遮蔽的技能映射',
    argumentHint: null,
    source: 'skill',
    sourceLabel: '技能映射',
    executionKind: 'skill',
    actionId: null,
    skillSlug: 'review-pr',
    filePath: null,
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: 'global',
  },
  {
    id: 'skill:disabled-skill',
    command: 'brainstorming',
    title: '已停用技能',
    description: '未启用的技能不计入映射总数',
    argumentHint: null,
    source: 'skill',
    sourceLabel: '技能映射',
    executionKind: 'skill',
    actionId: null,
    skillSlug: 'brainstorming',
    filePath: null,
    enabled: false,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  },
];

describe('Wave 1C 设置页命令面板与钻取编辑', () => {
  it('源码不含裸 hex 色值、window.confirm 与英文内部术语', () => {
    const cleanPane = stripComments(commandsPaneSource);
    const cleanHost = stripComments(commandHostSource);
    expect(cleanPane).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cleanHost).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cleanPane).not.toContain('window.confirm');
    expect(cleanPane).not.toMatch(/System Prompt/i);
    expect(cleanPane).not.toMatch(/\bslug\b/i);

    const html = textOf(renderToString(<CommandsSettingsPane workspaceRoot="F:/repo" />));
    expect(html).not.toMatch(/\bslug\b/i);
    expect(html).not.toMatch(/System Prompt/i);
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('normalizeCommandDraftName 剥前导斜杠、去空白并转 ASCII 小写，保留中英文', () => {
    expect(normalizeCommandDraftName('  ///Review-PR  ')).toBe('review-pr');
    expect(normalizeCommandDraftName('/代码审查_v2')).toBe('代码审查_v2');
    expect(normalizeCommandDraftName('  /Plan  ')).toBe('plan');
  });

  it('validateCommandDraft 校验路径穿越、非法字符、中英文、无工作区禁存项目级与覆盖语义', () => {
    const draft = newCommandDraft('global');
    draft.description = '说明';
    draft.body = '正文 $ARGUMENTS';

    draft.command = '../secret';
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, true)).toContain('路径分隔符');

    draft.command = 'foo:bar';
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, true)).toContain('仅支持');

    draft.command = '/代码审查_2';
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, true)).toBeNull();

    // 同一项目作用域重名应拦截
    draft.scope = 'project';
    draft.command = 'release-plan';
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, false)).toBe(
      '未打开工作区目录，无法保存到项目级',
    );
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, true)).toBe('项目命令中已存在 /release-plan');

    // 内置保留命令名不允许覆盖或重复创建
    draft.scope = 'global';
    draft.command = 'compact';
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, true)).toBe(
      '内置命令名称受系统保留，不可覆盖或重复创建',
    );

    // 高优先级项目级允许覆盖全局命令
    draft.scope = 'project';
    draft.command = 'review-pr';
    expect(validateCommandDraft(draft, SAMPLE_COMMANDS, true)).toBeNull();
  });

  it('partitionCommandsForDisplay 将自定义与外部命令置顶并独立统计有效技能映射数', () => {
    const partitioned = partitionCommandsForDisplay(SAMPLE_COMMANDS);
    expect(partitioned.customAndExternal.map((c) => c.id)).toEqual([
      'project:release-plan',
      'project-external:deploy-check',
      'global:review-pr',
    ]);
    expect(partitioned.builtin.map((c) => c.id)).toEqual(['builtin:plan', 'builtin:compact']);
    expect(partitioned.enabledSkillCount).toBe(1);
  });

  it('formatCommandOverrideBadge 正确生成中文覆盖与被覆盖徽章', () => {
    expect(formatCommandOverrideBadge(SAMPLE_COMMANDS[4]!)).toEqual({
      text: '已覆盖全局命令',
      kind: 'override',
    });
    expect(formatCommandOverrideBadge(SAMPLE_COMMANDS[6]!)).toEqual({
      text: '已被全局自建覆盖',
      kind: 'shadowed',
    });
    expect(formatCommandOverrideBadge(SAMPLE_COMMANDS[1]!)).toBeNull();
  });

  it('filterCommandsByQuery 支持按命令名、带斜杠、说明与参数提示筛选', () => {
    expect(filterCommandsByQuery(SAMPLE_COMMANDS, '/review-pr').map((c) => c.id)).toEqual([
      'global:review-pr',
      'skill:shadowed-skill',
    ]);
    expect(filterCommandsByQuery(SAMPLE_COMMANDS, '<文件路径>').map((c) => c.id)).toEqual([
      'global:review-pr',
    ]);
    expect(filterCommandsByQuery(SAMPLE_COMMANDS, '环境变量').map((c) => c.id)).toEqual([
      'project-external:deploy-check',
    ]);
  });

  it('草稿转换与启停补丁纯函数正确运行', () => {
    const detail: SlashCommandDetail = {
      entry: SAMPLE_COMMANDS[3]!,
      body: '请核对发布配置 $ARGUMENTS',
    };
    const copied = commandDetailToDraft(detail, true);
    expect(copied.isNew).toBe(true);
    expect(copied.readonlyPreview).toBe(false);
    expect(copied.command).toBe('deploy-check-copy');
    expect(copied.title).toBe('发布前检查（定制）');

    // 复制 .claude/commands 子目录命令（sub:review）时，将冒号归一化为连字符避免非法字符
    const nestedDetail: SlashCommandDetail = {
      entry: {
        ...SAMPLE_COMMANDS[3]!,
        id: 'project-external:sub:review',
        command: 'sub:review',
      },
      body: '子目录命令模板',
    };
    const copiedNested = commandDetailToDraft(nestedDetail, true);
    expect(copiedNested.command).toBe('sub-review-copy');
    expect(validateCommandDraft(copiedNested, SAMPLE_COMMANDS, true)).toBeNull();

    const saveInput = commandDraftToSaveInput(
      {
        ...copied,
        command: '/Deploy-Check-2',
        argumentHint: '<环境>',
        scope: 'project',
      },
      'F:/repo',
    );
    expect(saveInput).toEqual({
      command: 'deploy-check-2',
      title: '发布前检查（定制）',
      description: '核对环境变量与构建产物',
      argumentHint: '<环境>',
      body: '请核对发布配置 $ARGUMENTS',
      scope: 'project',
      workspaceRoot: 'F:/repo',
    });

    const disablePatch = toggleCommandEnabledPatch(SAMPLE_COMMANDS[1]!, DEFAULT_COMMANDS_CONFIG);
    expect(disablePatch.disabledCommandIds).toEqual(['builtin:compact']);
    const enablePatch = toggleCommandEnabledPatch(
      { ...SAMPLE_COMMANDS[1]!, enabled: false },
      {
        ...DEFAULT_COMMANDS_CONFIG,
        disabledCommandIds: ['builtin:compact'],
      },
    );
    expect(enablePatch.disabledCommandIds).toEqual([]);
  });

  it('SSR 渲染 CommandsSettingsPane 与 SettingsOverlay agents-commands 真实面板（非规划中）', () => {
    const paneHtml = textOf(renderToString(<CommandsSettingsPane workspaceRoot="F:/repo" />));
    expect(paneHtml).toContain('新建命令');
    expect(paneHtml).toMatch(/<button\b[^>]*class="[^"]*control-micro[^"]*control-primary[^"]*"[^>]*>(?:(?!<\/button>).)*新建命令/s);
    expect(paneHtml).toMatch(/<div[^>]*data-master-list=""[^>]*class="[^"]*pb-2/);
    expect(paneHtml).toContain('自定义与外部命令（0）');
    expect(paneHtml).toContain('自动发现项目内的 .claude/commands 命令（只读）');
    expect(paneHtml).toContain('内置命令（0）');
    expect(paneHtml).toContain('技能斜杠映射');
    expect(paneHtml).toContain('如需启停或新建技能，请前往设置 → 技能');

    const overlayHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-commands"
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
    expect(overlayHtml).toContain('新建命令');
    expect(overlayHtml).toContain('技能斜杠映射');
    expect(overlayHtml).not.toContain('规划中');
    expect(overlayHtml).not.toMatch(/\bslug\b/i);
    expect(overlayHtml).not.toMatch(/System Prompt/i);
  });
});
