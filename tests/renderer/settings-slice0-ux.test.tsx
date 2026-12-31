import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings, type DesktopAppInfo } from '../../src/shared/desktop.js';
import { getLocale, setActiveLocale, translate } from '../../src/shared/i18n/index.js';
import { SettingsNavigation } from '../../src/renderer/src/components/settings/sections/SettingsNavigation';
import type { Project, SubagentProfile, TeamTemplate } from '../../src/shared/contracts.js';
import {
  SubagentSettingsPane,
  filterSubagentProfiles,
  subagentProfileToDraft,
} from '../../src/renderer/src/components/settings/SubagentSettingsPane';
import {
  SkillDetailSubpage,
  draftToSaveSkillInput,
  newSkillDraft,
  skillDetailToDraft,
} from '../../src/renderer/src/components/settings/SkillsSettingsPane';
import { HOOK_EVENT_LABELS, HookDetailSubpage, newHookDraft } from '../../src/renderer/src/components/settings/HooksSettingsPane';
import {
  SettingsOverlay,
  filterTeamTemplates,
} from '../../src/renderer/src/components/settings/SettingsOverlay';

function makeAppSettings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_HOST_APP_SETTINGS,
    updatedAt: null,
    ...patch,
  } as AppSettings;
}

function makeAppInfo(patch: Partial<DesktopAppInfo> = {}): DesktopAppInfo {
  return {
    version: '0.1.0',
    isTestMode: true,
    dataDir: 'D:/AppData/jiushililu',
    dataDirSource: 'default',
    defaultWorkspace: 'D:/Workspace',
    defaultWorkspaceDir: 'D:/Workspace',
    versions: { electron: '44.9.3', node: '22.12.0' },
    ...patch,
  } as DesktopAppInfo;
}

function installBrowserStubs() {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    jiushililu: {
      listAvailableShells: async () => ['powershell'],
      updaterGetStatus: async () => ({
        state: 'unconfigured',
        currentVersion: '0.1.0',
        availableVersion: null,
        releaseNotes: null,
        downloadProgress: null,
        installerPath: null,
        sha256: null,
        feedUrl: null,
        lastCheckedAt: null,
        message: '尚未配置上游发布源',
      }),
      onUpdaterStatus: () => () => {},
    },
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  };
}

let restoreWindow: (() => void) | null = null;
afterEach(() => {
  restoreWindow?.();
  restoreWindow = null;
});

describe('Slice 0 · 设置页 UX 改进', () => {
  it('F-06：子智能体与技能编辑态解除英文标识锁定，技能保存携带 originalSlug', () => {
    const profile: SubagentProfile = {
      assetId: 'asset-sub-1',
      slug: 'code-reviewer',
      name: '代码审查员',
      description: '审查代码质量',
      systemPrompt: '你是代码审查员',
      scope: 'global',
      filePath: 'D:/agents/code-reviewer.md',
      modelId: null,
      enableWrite: false,
      enableMcp: false,
      workspaceMode: 'inherit',
      autoMatch: true,
      relationMode: 'inherit',
      builtin: false,
      assetScope: { kind: 'global' },
      tags: ['审查'],
    };

    const subagentHtml = renderToString(
      <SubagentSettingsPane
        settings={makeAppSettings()}
        providers={[]}
        initialProfiles={[profile]}
        initialEditorDraft={subagentProfileToDraft(profile)}
        onUpdateSettings={async () => true}
      />,
    );
    expect(subagentHtml).toContain('编辑子智能体');
    expect(subagentHtml).toContain('高级设置');

    const subagentPaneSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/SubagentSettingsPane.tsx'),
      'utf8',
    );
    expect(subagentPaneSource).not.toContain('disabled={!draft.isNew}');

    const skillDraft = skillDetailToDraft({
      entry: {
        id: 'global:api-check',
        slug: 'api-check',
        name: '接口检查',
        description: '检查接口回归',
        source: 'global',
        sourceLabel: '全局自建',
        readonly: false,
        enabled: true,
        category: 'custom',
        tags: ['接口'],
      },
      body: '检查步骤',
      resourceFiles: [],
    });
    expect(skillDraft.isNew).toBe(false);
    expect(skillDraft.originalSlug).toBe('api-check');

    const skillHtml = renderToString(
      <SkillDetailSubpage
        draft={skillDraft}
        error={null}
        busy={false}
        hasWorkspace={true}
        onChange={() => {}}
        onSave={() => {}}
        onCopyToCustom={() => {}}
        onBack={() => {}}
      />,
    );
    expect(skillHtml).toContain('高级设置');

    const renamedInput = draftToSaveSkillInput({ ...skillDraft, slug: 'api-check-v2' }, null, []);
    expect(renamedInput.slug).toBe('api-check-v2');
    expect(renamedInput.originalSlug).toBe('api-check');

    const createdInput = draftToSaveSkillInput(
      { ...newSkillDraft('global'), name: '新技能', description: '说明', body: '正文', slug: 'brand-new' },
      null,
      [],
    );
    expect(createdInput.originalSlug).toBeUndefined();

    // 验证源码中 SkillDetailSubpage 英文标识输入框已解除 disabled={!draft.isNew}
    const skillPaneSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/SkillsSettingsPane.tsx'),
      'utf8',
    );
    expect(skillPaneSource).not.toContain('disabled={!draft.isNew}');
  });

  it('F-07：子智能体与团队设置页支持多维搜索、适用范围筛选及命中内置预设自动展开', () => {
    const projects: Project[] = [
      {
        id: 'proj-alpha',
        name: 'Alpha支付网关',
        rootPath: 'D:/projects/alpha-pay',
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
      },
    ];
    const teams: TeamTemplate[] = [
      {
        id: 'team-sec',
        name: '安全审计小队',
        defaultReadonly: true,
        createdAt: '2026-11-01T00:00:00Z',
        archivedAt: null,
        scope: { kind: 'projects', projectIds: ['proj-alpha'] },
        members: [
          {
            name: '审查员',
            role: 'verifier',
            profileId: 'sec-auditor',
            modelId: null,
            enableWrite: false,
            enableMcp: false,
            enableSubagent: false,
            workspaceMode: 'branch',
            brief: '负责静态安全审计与越权检查',
          },
        ],
      },
      {
        id: 'team-builtin',
        name: '官方攻坚模板',
        defaultReadonly: false,
        createdAt: '2026-11-01T00:00:00Z',
        archivedAt: null,
        builtin: true,
        scope: { kind: 'global' },
        members: [
          {
            name: '执行手',
            role: 'executor',
            profileId: null,
            modelId: null,
            enableWrite: true,
            enableMcp: false,
            enableSubagent: false,
            workspaceMode: 'share',
            brief: '推进日常开发',
          },
        ],
      },
    ];
    const profiles: SubagentProfile[] = [
      {
        assetId: 'sec-auditor',
        slug: 'sec-auditor',
        name: '安全审计子智能体',
        description: '负责权限与注入漏洞扫描',
        systemPrompt: '你是安全审计子智能体',
        scope: 'global',
        filePath: 'D:/agents/sec-auditor.md',
        modelId: null,
        enableWrite: false,
        enableMcp: false,
        workspaceMode: 'share',
        autoMatch: true,
        relationMode: 'inherit',
        builtin: false,
        assetScope: { kind: 'projects', projectIds: ['proj-alpha'] },
        tags: ['安全'],
      },
      {
        slug: 'builtin-explorer',
        name: '内置探索者',
        description: '快速检索代码库结构',
        systemPrompt: '只读探索',
        scope: 'global',
        filePath: 'builtin://explorer',
        modelId: null,
        enableWrite: false,
        enableMcp: false,
        workspaceMode: 'inherit',
        autoMatch: true,
        relationMode: 'inherit',
        builtin: true,
        assetScope: { kind: 'global' },
        tags: ['内置'],
      },
    ];

    expect(
      filterSubagentProfiles(profiles, { query: '@sec-auditor', scopeFilter: 'projects', teams, projects }).map((p) => p.slug),
    ).toEqual(['sec-auditor']);
    expect(
      filterSubagentProfiles(profiles, { query: '安全审计小队 共享副本', scopeFilter: 'projects', teams, projects }).map(
        (p) => p.slug,
      ),
    ).toEqual(['sec-auditor']);
    expect(
      filterSubagentProfiles(profiles, { query: 'Alpha支付网关', scopeFilter: 'projects', teams, projects }).map((p) => p.slug),
    ).toEqual(['sec-auditor']);
    expect(
      filterSubagentProfiles(profiles, { scopeFilter: 'global', teams, projects }).map((p) => p.slug),
    ).toEqual(['builtin-explorer']);
    expect(
      filterSubagentProfiles(profiles, { scopeFilter: 'projects', teams, projects }).map((p) => p.slug),
    ).toEqual(['sec-auditor']);
    expect(
      filterSubagentProfiles(profiles, {
        scopeFilter: { mode: 'projects', projectIds: ['proj-alpha'] },
        teams,
        projects,
      }).map((p) => p.slug),
    ).toEqual(['sec-auditor']);

    expect(
      filterTeamTemplates(teams, { query: '@sec-auditor 独立副本', scopeFilter: 'projects', profiles, projects }).map((t) => t.id),
    ).toEqual(['team-sec']);
    expect(
      filterTeamTemplates(teams, { query: 'alpha-pay', scopeFilter: 'projects', profiles, projects }).map((t) => t.id),
    ).toEqual(['team-sec']);
    expect(
      filterTeamTemplates(teams, { scopeFilter: 'global', profiles, projects }).map((t) => t.id),
    ).toEqual(['team-builtin']);

    const subagentListHtml = renderToString(
      <SubagentSettingsPane
        settings={makeAppSettings()}
        providers={[]}
        initialProfiles={profiles}
        onUpdateSettings={async () => true}
      />,
    );
    expect(subagentListHtml).toContain('aria-label="搜索子智能体"');
    expect(subagentListHtml).toContain('按适用范围筛选子智能体');
    expect(subagentListHtml).toContain('全部范围');

    const subagentSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/SubagentSettingsPane.tsx'),
      'utf8',
    );
    expect(subagentSource).toContain('showBuiltinExpanded');
    expect(subagentSource).toContain('hasSearchOrFilter && builtinProfiles.length > 0');

    const overlaySource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/sections/TeamSettingsPane.tsx'),
      'utf8',
    );
    expect(overlaySource).toContain("aria-label={t('settings.c.team.searchTeamTemplates')}");
    expect(translate('zh-CN', 'settings.c.team.searchTeamTemplates')).toBe('搜索团队模板');
    expect(overlaySource).toContain('hasSearchOrFilter && builtinTemplates.length > 0');
  });

  it('F-08：触发时机包含消息提交并且没有里程碑提示', () => {
    const html = renderToString(
      <HookDetailSubpage
        draft={{
          ...newHookDraft('global'),
          name: '测试钩子',
          command: 'echo ok',
        }}
        error={null}
        busy={false}
        testing={false}
        testResult={null}
        hasWorkspace={false}
        onChange={() => {}}
        onTestDraft={() => {}}
        onSave={() => {}}
        onCopyToCustom={() => {}}
        onBack={() => {}}
      />,
    );
    const events = Object.entries(HOOK_EVENT_LABELS);
    expect(events).toHaveLength(10);
    expect(events).toContainEqual(['UserPromptSubmit', '消息提交前']);
    expect(html).toContain('aria-label="触发时机"');
    expect(html).toContain(`title="${HOOK_EVENT_LABELS[newHookDraft('global').event]}"`);
    expect(html).not.toContain('<select');
    expect(html).not.toContain('M12');
  });

  it('F-15 / F-17 / F-18：通用页托盘与更新开关、未配置发布源诚实提示，以及数据页默认工作区配置', () => {
    restoreWindow = installBrowserStubs();

    const generalHtml = renderToString(
      <SettingsOverlay
        open={true}
        initialSection="general"
        settings={makeAppSettings({ autoDownloadUpdate: false, closeToTray: true })}
        onUpdateSettings={async () => true}
        providers={[]}
        modelMetadata={[]}
        appInfo={makeAppInfo()}
        onRefreshProviders={async () => {}}
        onRefreshModels={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(generalHtml).toContain('自动下载并安装更新');
    expect(generalHtml).toContain('aria-label="自动下载并安装更新"');
    expect(generalHtml).toContain('有任务运行时，重启安装前会请你确认');
    expect(generalHtml).toContain('检查更新');
    expect(generalHtml).toContain('关闭窗口时隐藏到托盘');
    expect(generalHtml).toContain('aria-label="关闭窗口时隐藏到托盘"');
    expect(generalHtml).toMatch(/aria-label="关闭窗口时隐藏到托盘"[^>]*aria-checked="true"|aria-checked="true"[^>]*aria-label="关闭窗口时隐藏到托盘"/);

    const overlaySource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/sections/GeneralSettingsPane.tsx'),
      'utf8',
    );
    expect(generalHtml).toContain('role="status"');
    expect(overlaySource).toContain('{updateStatus?.message}');
    expect(overlaySource).toContain('onUpdaterStatus');
    expect(overlaySource).toContain("res.blockedReason === 'busy'");
    expect(overlaySource).toContain('updaterApply({ force: true })');

    const dataHtml = renderToString(
      <SettingsOverlay
        open={true}
        initialSection="data"
        settings={makeAppSettings({ defaultWorkspaceDir: 'D:/CustomWorkspace' })}
        onUpdateSettings={async () => true}
        providers={[]}
        modelMetadata={[]}
        appInfo={makeAppInfo()}
        onRefreshProviders={async () => {}}
        onRefreshModels={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(dataHtml).toContain('默认工作区');
    expect(dataHtml).toContain('D:/CustomWorkspace');
    expect(dataHtml).toContain('选择文件夹');
    expect(dataHtml).toContain('恢复默认');
  });

  it('设置搜索支持用另一种语言查找，结果沿用当前界面语言', () => {
    const renderNavigation = (searchQuery: string) => renderToString(
      <SettingsNavigation
        activeSection="appearance"
        searchInputRef={React.createRef<HTMLInputElement>()}
        searchQuery={searchQuery}
        onSearchChange={() => {}}
        onSelectSection={() => {}}
      />,
    );
    const originalLocale = getLocale();
    try {
      setActiveLocale('zh-CN');
      const inChinese = renderNavigation('Wallpaper');
      expect(inChinese).toContain('>外观</span>');
      expect(inChinese).not.toContain('>通用</span>');
      expect(renderNavigation('nonexistent-setting')).toContain('没有匹配的设置');

      setActiveLocale('en-US');
      const inEnglish = renderNavigation('壁纸');
      expect(inEnglish).toContain('>Appearance</span>');
      expect(inEnglish).toContain('title="Wallpaper and colors"');
      expect(inEnglish).not.toContain('>General</span>');
      expect(renderNavigation('nonexistent-setting')).toContain('No matching settings');
    } finally {
      setActiveLocale(originalLocale);
    }
  });
});
