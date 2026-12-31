import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SlashCommandEntry } from '../../src/shared/contracts';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import {
  buildSlashCommandMenu,
  buildSlashCommandToneMap,
  detectSlashTrigger,
  resolveSlashCommandTone,
  resolveSlashSelectBehavior,
  stepSlashIndex,
} from '../../src/renderer/src/components/chat/composer-slash';
import {
  Composer,
  ComposerSlashMenu,
} from '../../src/renderer/src/components/chat/Composer';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const makeEntry = (overrides: Partial<SlashCommandEntry>): SlashCommandEntry => ({
  id: overrides.id ?? `cmd:${overrides.source ?? 'builtin'}:${overrides.command ?? 'test'}`,
  command: 'test',
  title: '测试命令',
  description: '测试说明',
  argumentHint: null,
  source: 'builtin',
  sourceLabel: '内置',
  executionKind: 'action',
  actionId: 'toggle_plan',
  skillSlug: null,
  filePath: null,
  enabled: true,
  readonly: true,
  overridesSource: null,
  shadowedBy: null,
  ...overrides,
});

describe('composer-slash 纯函数', () => {
  it('detectSlashTrigger 在句中和后续行触发，排除 URL 和文件路径', () => {
    expect(detectSlashTrigger('/')).toEqual({ query: '', matchLength: 1 });
    expect(detectSlashTrigger('/pl')).toEqual({ query: 'pl', matchLength: 3 });
    expect(detectSlashTrigger('   /grill-me')).toEqual({ query: 'grill-me', matchLength: 9 });
    expect(detectSlashTrigger('')).toBeNull();
    expect(detectSlashTrigger('请帮我 /plan')).toEqual({ query: 'plan', matchLength: 5 });
    expect(detectSlashTrigger('/plan\n/goal')).toEqual({ query: 'goal', matchLength: 5 });
    expect(detectSlashTrigger('访问 https://example.org/f')).toBeNull();
    expect(detectSlashTrigger('查看 D:/work')).toBeNull();
    expect(detectSlashTrigger('/plan 先调研')).toBeNull();
    expect(detectSlashTrigger('/usr/local')).toBeNull();
    expect(detectSlashTrigger('//comment')).toBeNull();
  });

  it('buildSlashCommandMenu 过滤未启用与被覆盖条目，按三分组与前缀优先级排序', () => {
    const entries: SlashCommandEntry[] = [
      makeEntry({
        command: 'compact',
        title: '压缩上下文',
        description: '压缩历史对话',
        source: 'builtin',
        sourceLabel: '内置',
        executionKind: 'action',
        actionId: 'compact_session',
      }),
      makeEntry({
        command: 'plan',
        title: '计划模式',
        description: '切换先规划再执行',
        argumentHint: '[任务描述]',
        source: 'builtin',
        sourceLabel: '内置',
        executionKind: 'action',
        actionId: 'toggle_plan',
      }),
      makeEntry({
        command: 'disabled-cmd',
        title: '已停用',
        enabled: false,
        source: 'builtin',
        sourceLabel: '内置',
      }),
      makeEntry({
        command: 'review',
        title: '全局审查',
        description: '代码审查模板',
        source: 'global',
        sourceLabel: '全局命令',
        executionKind: 'prompt',
        actionId: null,
        shadowedBy: 'project',
      }),
      makeEntry({
        command: 'review',
        title: '项目审查',
        description: '按项目规范审查代码',
        argumentHint: '<文件路径>',
        source: 'project',
        sourceLabel: '项目命令',
        executionKind: 'prompt',
        actionId: null,
      }),
      makeEntry({
        command: 'claude-helper',
        title: '外部命令',
        description: '来自外部目录',
        source: 'project-external',
        sourceLabel: '外部命令',
        executionKind: 'prompt',
        actionId: null,
      }),
      makeEntry({
        id: 'plugin:demo:scan',
        command: 'demo-scan',
        title: '插件扫描',
        description: '插件触发类命令',
        source: 'project-external',
        sourceLabel: '插件：演示',
        executionKind: 'prompt',
        actionId: null,
      }),
      makeEntry({
        command: 'grill-me',
        title: '深度追问',
        description: '通过多轮追问对齐需求',
        argumentHint: '<需求主题>',
        source: 'skill',
        sourceLabel: '技能',
        executionKind: 'skill',
        actionId: null,
        skillSlug: 'grill-me',
      }),
    ];

    const fullMenu = buildSlashCommandMenu(entries, '');
    expect(fullMenu.groups.map((g) => g.label)).toEqual(['模式', '内置', '自定义', '技能', '插件']);
    expect(fullMenu.flatOptions.map((o) => o.id)).toEqual([
      'cmd:builtin:plan',
      'cmd:builtin:compact',
      'cmd:project:review',
      'cmd:project-external:claude-helper',
      'cmd:skill:grill-me',
      'plugin:demo:scan',
    ]);

    const tones = buildSlashCommandToneMap(entries);
    expect(tones.get('plan')).toBe('plan');
    expect(tones.get('compact')).toBe('builtin');
    expect(tones.get('review')).toBe('custom');
    expect(tones.get('grill-me')).toBe('skill');
    expect(tones.get('demo-scan')).toBe('plugin');
    expect(resolveSlashCommandTone(makeEntry({ command: 'goal', actionId: 'set_goal' }))).toBe('goal');
    expect(resolveSlashCommandTone(makeEntry({ command: 'mcp:docs:search', source: 'mcp', executionKind: 'prompt', actionId: null }))).toBe('mcp');

    const onlyPlan = buildSlashCommandMenu(entries, 'pl');
    expect(onlyPlan.groups.map((g) => g.id)).toEqual(['mode']);
    expect(onlyPlan.flatOptions.map((o) => o.command)).toEqual(['plan']);

    const priorityEntries: SlashCommandEntry[] = [
      makeEntry({
        id: 'desc-hit',
        command: 'alpha',
        title: '辅助命令',
        description: '包含 plan 关键词',
        source: 'builtin',
      }),
      makeEntry({
        id: 'prefix-hit',
        command: 'plan-x',
        title: '扩展计划',
        source: 'builtin',
      }),
      makeEntry({
        id: 'exact-hit',
        command: 'plan',
        title: '计划模式',
        source: 'builtin',
      }),
    ];
    const ranked = buildSlashCommandMenu(priorityEntries, 'plan');
    expect(ranked.flatOptions.map((o) => o.id)).toEqual([
      'exact-hit',
      'prefix-hit',
      'desc-hit',
    ]);
  });

  it('stepSlashIndex 支持循环步进与空列表保护', () => {
    expect(stepSlashIndex(0, 1, 3)).toBe(1);
    expect(stepSlashIndex(2, 1, 3)).toBe(0);
    expect(stepSlashIndex(0, -1, 3)).toBe(2);
    expect(stepSlashIndex(5, 1, 3)).toBe(1);
    expect(stepSlashIndex(0, 1, 0)).toBe(0);
  });

  it('resolveSlashSelectBehavior 统一补全，选中菜单项不执行动作', () => {
    const actionCmd = makeEntry({
      command: 'plan',
      executionKind: 'action',
      actionId: 'toggle_plan',
    });
    const promptCmd = makeEntry({
      command: 'review',
      source: 'project',
      executionKind: 'prompt',
      actionId: null,
    });
    const skillCmd = makeEntry({
      command: 'grill-me',
      source: 'skill',
      executionKind: 'skill',
      actionId: null,
      skillSlug: 'grill-me',
    });

    expect(resolveSlashSelectBehavior(actionCmd, 'tab')).toEqual({
      mode: 'insert',
      insertText: '/plan ',
    });
    expect(resolveSlashSelectBehavior(actionCmd, 'enter')).toEqual({
      mode: 'insert',
      insertText: '/plan ',
    });
    expect(resolveSlashSelectBehavior(actionCmd, 'click')).toEqual({
      mode: 'insert',
      insertText: '/plan ',
    });

    expect(resolveSlashSelectBehavior(promptCmd, 'enter')).toEqual({
      mode: 'insert',
      insertText: '/review ',
    });
    expect(resolveSlashSelectBehavior(skillCmd, 'click')).toEqual({
      mode: 'insert',
      insertText: '/grill-me ',
    });
  });
});

describe('ComposerSlashMenu 与 Composer（SSR 渲染断言）', () => {
  it('渲染等高单行语义分色分组、底栏参数提示与管理入口，且不含裸 #hex 或内部术语', () => {
    const entries: SlashCommandEntry[] = [
      makeEntry({
        command: 'plan',
        title: '计划模式',
        description: '进入计划模式',
        argumentHint: '[任务描述]',
        source: 'builtin',
        sourceLabel: '内置',
        executionKind: 'action',
        actionId: 'toggle_plan',
      }),
      makeEntry({
        command: 'model',
        title: '切换模型',
        description: '快速搜索并切换当前模型',
        argumentHint: '[关键字]',
        source: 'builtin',
        sourceLabel: '内置',
        executionKind: 'action',
        actionId: 'open_model_picker',
      }),
      makeEntry({
        command: 'deploy',
        title: '发布检查',
        description: '执行上线前检查清单',
        source: 'project',
        sourceLabel: '项目命令',
        executionKind: 'prompt',
        actionId: null,
      }),
      makeEntry({
        command: 'grill-me',
        title: '需求追问',
        description: '对齐边界条件',
        argumentHint: '<主题>',
        source: 'skill',
        sourceLabel: '技能',
        executionKind: 'skill',
        actionId: null,
        skillSlug: 'grill-me',
      }),
      makeEntry({
        id: 'plugin:hw:check',
        command: 'hw-check',
        title: '硬件体检',
        description: '检查本机硬件状态',
        source: 'project-external',
        sourceLabel: '插件',
        executionKind: 'prompt',
        actionId: null,
      }),
    ];
    const menu = buildSlashCommandMenu(entries, '');
    const view = (
      <ComposerSlashMenu
        groups={menu.groups}
        flatOptions={menu.flatOptions}
        activeIndex={1}
        onSelect={() => undefined}
        onOpenCommandsSettings={() => undefined}
      />
    );
    const html = textOf(renderToString(view));

    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="选择斜杠命令"');
    expect(html).toContain('z-[60]');
    expect(html).toContain('模式');
    expect(html).toContain('内置');
    expect(html).toContain('自定义');
    expect(html).toContain('技能');
    expect(html).toContain('插件');
    expect(html).toContain('data-slash-tone="plan"');
    expect(html).toContain('data-slash-tone="builtin"');
    expect(html).toContain('data-slash-tone="custom"');
    expect(html).toContain('data-slash-tone="skill"');
    expect(html).toContain('data-slash-tone="plugin"');
    expect(html).toContain('h-[34px]');
    expect(html).not.toContain('flex-wrap');
    expect(html).toContain('/model');
    expect(html).toContain('/model [模型关键字]');
    expect(html).toContain('/deploy');
    expect(html).toContain('/grill-me');
    expect(html).toContain('/hw-check');
    expect(html).toContain('管理命令…');
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(html).not.toContain('System Prompt');
    expect(html).not.toContain('slug');

    const previousLocale = getLocale();
    setActiveLocale('en-US');
    try {
      const english = textOf(renderToString(view));
      expect(english).toContain('aria-label="Choose a slash command"');
      expect(english).toContain('Switch model');
      expect(english).toContain('/model [model keyword]');
      expect(english).toContain('/model');
      expect(english).toContain('发布检查');
      expect(english).not.toContain('切换模型');
      expect(resolveSlashSelectBehavior(entries[1]!, 'tab')).toEqual({ mode: 'insert', insertText: '/model ' });
    } finally {
      setActiveLocale(previousLocale);
    }
  });

  it('空选项时不渲染浮层', () => {
    const html = renderToString(
      <ComposerSlashMenu
        groups={[]}
        flatOptions={[]}
        activeIndex={0}
        onSelect={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('Composer 默认占位提示包含 @ 与 / 引导', () => {
    const html = textOf(
      renderToString(
        <Composer
          draft=""
          onDraftChange={() => undefined}
          onSend={() => undefined}
          permissionMode="ask"
          onPermissionModeChange={() => undefined}
          providers={[]}
          modelMetadata={[]}
          selectedProviderId={null}
          selectedModelId={null}
          onSelectModel={() => undefined}
          reasoningEffort={null}
          onReasoningEffortChange={() => undefined}
          reasoningSliderEffect="aurora"
          reducedMotion={false}
          onOpenProviderSettings={() => undefined}
        />,
      ),
    );
    expect(html).toContain('输入任务描述，@ 提及子智能体，/ 执行命令…');
  });
});
