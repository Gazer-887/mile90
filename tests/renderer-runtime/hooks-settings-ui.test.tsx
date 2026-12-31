import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import hooksPaneSource from '../../src/renderer/src/components/settings/HooksSettingsPane.tsx?raw';
import hookHostSource from '../../src/renderer/src/services/hook-host.ts?raw';
import {
  HOOK_EVENTS,
  type HookEntry,
  type HookProjectFileTrustInfo,
  type HookTemplate,
} from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import {
  DEFAULT_HOOKS_CONFIG,
  HOOK_EVENT_DESCRIPTIONS,
  HOOK_EVENT_LABELS,
  HOOK_SOURCE_LABELS,
  HOOK_STATUS_LABELS,
  HooksSettingsPane,
  filterHooksByEventAndQuery,
  formatHookDuration,
  hookDraftToSaveInput,
  hookEntryToDraft,
  hookTemplateToSaveInput,
  newHookDraft,
  partitionTrustBannerFiles,
  toggleHookEnabledPatch,
  validateHookDraft,
} from '../../src/renderer/src/components/settings/HooksSettingsPane';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SAMPLE_HOOKS: HookEntry[] = [
  {
    id: 'global:guard-rm',
    name: '阻断危险删除',
    description: '在执行 shell 删除前进行拦截提示',
    event: 'PreToolUse',
    kind: 'command',
    matcher: 'run_shell_command|bash',
    command: 'node scripts/guard-rm.js',
    prompt: null,
    timeoutMs: 5000,
    source: 'global',
    sourceLabel: '全局配置',
    filePath: 'hooks/hooks.json',
    enabled: true,
    readonly: false,
    trustStatus: 'trusted',
    fileHash: null,
  },
  {
    id: 'project:format-ts',
    name: '保存后自动格式化',
    description: '写入文件后运行 prettier',
    event: 'PostToolUse',
    kind: 'command',
    matcher: 'write_file|edit_file',
    command: 'npx prettier --write "$FILE"',
    prompt: null,
    timeoutMs: 12000,
    source: 'project',
    sourceLabel: '项目配置',
    filePath: '.jiushililu/hooks.json',
    enabled: true,
    readonly: false,
    trustStatus: 'untrusted',
    fileHash: 'abcdef1234567890',
  },
  {
    id: 'project-external:compact-note',
    name: '压缩前保留架构约束',
    description: '外部 .claude 语义检查钩子',
    event: 'PreCompact',
    kind: 'prompt',
    matcher: null,
    command: null,
    prompt: '压缩上下文时请保留核心接口契约与未完成待办。',
    timeoutMs: 8000,
    source: 'project-external',
    sourceLabel: '项目外部 (.claude)',
    filePath: '.claude/settings.json',
    enabled: false,
    readonly: true,
    trustStatus: 'changed',
    fileHash: '1122334455667788',
  },
];

describe('Wave 1B 设置页生命周期钩子面板与钻取编辑', () => {
  it('源码不含裸 hex 色值、window.confirm 与英文内部术语', () => {
    const cleanPane = stripComments(hooksPaneSource);
    const cleanHost = stripComments(hookHostSource);
    expect(cleanPane).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cleanHost).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cleanPane).not.toContain('window.confirm');
    expect(cleanPane).not.toMatch(/System Prompt/i);
    expect(cleanPane).not.toMatch(/\bslug\b/i);

    const html = textOf(renderToString(<HooksSettingsPane workspaceRoot="F:/repo" />));
    expect(html).not.toMatch(/\bslug\b/i);
    expect(html).not.toMatch(/System Prompt/i);
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('事件阶段、来源与状态标签映射完整且为纯中文', () => {
    expect(Object.keys(HOOK_EVENT_LABELS)).toHaveLength(HOOK_EVENTS.length);
    expect(Object.keys(HOOK_EVENT_DESCRIPTIONS)).toHaveLength(HOOK_EVENTS.length);
    for (const ev of HOOK_EVENTS) {
      expect(HOOK_EVENT_LABELS[ev]).toBeTruthy();
      expect(HOOK_EVENT_DESCRIPTIONS[ev]).toBeTruthy();
    }
    expect(HOOK_EVENT_LABELS).toEqual({
      PreToolUse: '工具执行前',
      PostToolUse: '工具执行后',
      PermissionRequest: '权限请求时',
      UserPromptSubmit: '消息提交前',
      TurnStart: '轮次开始前',
      TurnEnd: '轮次结束后',
      PreCompact: '上下文压缩前',
      SubagentStart: '子智能体启动前',
      SubagentStop: '子智能体结束后',
      SessionEnd: '会话结束时',
    });
    expect(HOOK_SOURCE_LABELS).toEqual({
      global: '全局配置',
      project: '项目配置',
      'project-external': '项目外部 (.claude)',
    });
    expect(HOOK_STATUS_LABELS).toEqual({
      ok: '执行通过',
      blocked: '已拦截',
      timeout: '执行超时',
      error: '执行异常',
      skipped_untrusted: '未信任已跳过',
      invalid_json_ignored: '忽略异常输出',
    });
  });

  it('validateHookDraft 正反校验名称、命令/提示词、超时范围与项目工作区', () => {
    const draft = newHookDraft('global');
    expect(validateHookDraft(draft, true)).toBe('钩子名称不能为空');

    draft.name = 'a'.repeat(81);
    expect(validateHookDraft(draft, true)).toBe('钩子名称不能超过 80 个字符');

    draft.name = '合规检查';
    expect(validateHookDraft(draft, true)).toBe('脚本命令内容不能为空');

    draft.kind = 'prompt';
    expect(validateHookDraft(draft, true)).toBe('轻量语义提示词不能为空');

    draft.prompt = '检查是否遗漏单元测试';
    draft.timeoutMs = 200;
    expect(validateHookDraft(draft, true)).toContain('500 至 60000 毫秒');

    draft.timeoutMs = 65000;
    expect(validateHookDraft(draft, true)).toContain('500 至 60000 毫秒');

    draft.timeoutMs = 10000;
    draft.scope = 'project';
    expect(validateHookDraft(draft, false)).toBe('未打开工作区目录，无法保存到项目级');
    expect(validateHookDraft(draft, true)).toBeNull();

    draft.kind = 'command';
    draft.command = 'echo ok';
    expect(validateHookDraft(draft, true)).toBeNull();
  });

  it('hookEntryToDraft、hookDraftToSaveInput 与 hookTemplateToSaveInput 转换正确', () => {
    expect(DEFAULT_HOOKS_CONFIG.autoDiscoverExternal.projectClaudeHooks).toBe(false);
    const entryDraft = hookEntryToDraft(SAMPLE_HOOKS[1]!);
    expect(entryDraft.isNew).toBe(false);
    expect(entryDraft.readonlyPreview).toBe(false);
    expect(entryDraft.scope).toBe('project');
    expect(entryDraft.trustStatus).toBe('untrusted');
    expect(entryDraft.matcher).toBe('write_file|edit_file');

    const readonlyDraft = hookEntryToDraft(SAMPLE_HOOKS[2]!);
    expect(readonlyDraft.readonlyPreview).toBe(true);
    expect(readonlyDraft.trustStatus).toBe('changed');

    const saveFromDraft = hookDraftToSaveInput(
      {
        ...entryDraft,
        name: '  保存后格式化  ',
        matcher: '  ',
        timeoutMs: 15000,
      },
      'F:/repo',
    );
    expect(saveFromDraft).toEqual({
      id: 'project:format-ts',
      name: '保存后格式化',
      description: '写入文件后运行 prettier',
      event: 'PostToolUse',
      kind: 'command',
      matcher: null,
      command: 'npx prettier --write "$FILE"',
      prompt: null,
      timeoutMs: 15000,
      enabled: true,
      scope: 'project',
      workspaceRoot: 'F:/repo',
    });

    const template: HookTemplate = {
      id: 'tpl-guard-env',
      name: '拦截敏感凭证读取',
      description: '阻止直接读取 .env 或密钥目录',
      event: 'PreToolUse',
      kind: 'prompt',
      matcher: 'read_file',
      command: null,
      prompt: '若目标路径包含 .env 或凭证库请拒绝。',
      timeoutMs: 6000,
    };
    expect(hookTemplateToSaveInput(template, 'project', 'F:/repo')).toEqual({
      name: '拦截敏感凭证读取',
      description: '阻止直接读取 .env 或密钥目录',
      event: 'PreToolUse',
      kind: 'prompt',
      matcher: 'read_file',
      command: null,
      prompt: '若目标路径包含 .env 或凭证库请拒绝。',
      timeoutMs: 6000,
      enabled: true,
      scope: 'project',
      workspaceRoot: 'F:/repo',
      templateId: 'tpl-guard-env',
    });
  });

  it('filterHooksByEventAndQuery、partitionTrustBannerFiles、formatHookDuration 与启停补丁正确', () => {
    expect(filterHooksByEventAndQuery(SAMPLE_HOOKS, 'PostToolUse', '').map((h) => h.id)).toEqual([
      'project:format-ts',
    ]);
    expect(filterHooksByEventAndQuery(SAMPLE_HOOKS, 'all', 'prettier').map((h) => h.id)).toEqual([
      'project:format-ts',
    ]);
    expect(filterHooksByEventAndQuery(SAMPLE_HOOKS, 'all', '压缩前').map((h) => h.id)).toEqual([
      'project-external:compact-note',
    ]);

    const files: HookProjectFileTrustInfo[] = [
      {
        filePath: 'F:/repo/.jiushililu/hooks.json',
        displayPath: '.jiushililu/hooks.json',
        source: 'project',
        sha256: 'aaaa111122223333',
        trustStatus: 'trusted',
        hookCount: 2,
        trustedAt: '2026-11-23T10:00:00Z',
      },
      {
        filePath: 'F:/repo/.claude/settings.json',
        displayPath: '.claude/settings.json',
        source: 'project-external',
        sha256: 'bbbb444455556666',
        trustStatus: 'untrusted',
        hookCount: 1,
        trustedAt: null,
      },
      {
        filePath: 'F:/repo/.jiushililu/extra-hooks.json',
        displayPath: '.jiushililu/extra-hooks.json',
        source: 'project',
        sha256: 'cccc777788889999',
        trustStatus: 'changed',
        hookCount: 3,
        trustedAt: '2026-11-22T10:00:00Z',
      },
    ];
    expect(partitionTrustBannerFiles(files).map((f) => f.displayPath)).toEqual([
      '.claude/settings.json',
      '.jiushililu/extra-hooks.json',
      '.jiushililu/hooks.json',
    ]);

    expect(formatHookDuration(-5)).toBe('0ms');
    expect(formatHookDuration(42)).toBe('42ms');
    expect(formatHookDuration(1500)).toBe('1.5s');
    expect(formatHookDuration(2000)).toBe('2s');

    const disablePatch = toggleHookEnabledPatch(SAMPLE_HOOKS[0]!, DEFAULT_HOOKS_CONFIG);
    expect(disablePatch.disabledHookIds).toEqual(['global:guard-rm']);
    const enablePatch = toggleHookEnabledPatch(
      { ...SAMPLE_HOOKS[0]!, enabled: false },
      { ...DEFAULT_HOOKS_CONFIG, disabledHookIds: ['global:guard-rm'] },
    );
    expect(enablePatch.disabledHookIds).toEqual([]);
  });

  it('SSR 渲染 HooksSettingsPane 与 SettingsOverlay agents-hooks 真实面板（非规划中）', () => {
    const paneHtml = textOf(renderToString(<HooksSettingsPane workspaceRoot="F:/repo" />));
    expect(paneHtml).toContain('新建钩子');
    expect(paneHtml).toContain('全部（0）');
    expect(paneHtml).toContain('工具执行前（0）');
    expect(paneHtml).toContain('常用模板（0）');
    expect(paneHtml).toContain('自动发现项目 .claude/settings.json 钩子（默认锁定待信任）');
    expect(paneHtml).toContain('最近触发日志（0）');

    const overlayHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-hooks"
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
    expect(overlayHtml).toContain('新建钩子');
    expect(overlayHtml).toContain('工具执行前（0）');
    expect(overlayHtml).not.toContain('规划中');
    expect(overlayHtml).not.toMatch(/\bslug\b/i);
    expect(overlayHtml).not.toMatch(/System Prompt/i);
  });
});
