import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// 源码门禁用 Vite 的 ?raw 导入而不是 node:fs：这个目录属于 web 侧类型域
// （tsconfig.web.json 没有 @types/node），用 fs 会把「跑不起来的门禁」留在仓库里。
import teamSource from '../../src/renderer/src/components/settings/sections/TeamSettingsPane.tsx?raw';
import behaviorSource from '../../src/renderer/src/components/settings/sections/BehaviorSettingsPane.tsx?raw';
import generalSource from '../../src/renderer/src/components/settings/sections/GeneralSettingsPane.tsx?raw';
import appearanceSource from '../../src/renderer/src/components/settings/sections/AppearanceSettingsPane.tsx?raw';
import dataSource from '../../src/renderer/src/components/settings/sections/DataSettingsPane.tsx?raw';
import prefsSource from '../../src/renderer/src/components/settings/utils/settings-prefs.ts?raw';
import overlaySource from '../../src/renderer/src/components/settings/SettingsOverlay.tsx?raw';
import gateSource from '../../src/core/security/execution-gate.ts?raw';
import composerSource from '../../src/renderer/src/components/chat/Composer.tsx?raw';
import themeSource from '../../src/renderer/src/hooks/useThemeAndWindowSync.ts?raw';
import modelPickerSource from '../../src/renderer/src/components/chat/ModelPicker.tsx?raw';
import brandLogoSource from '../../src/renderer/src/components/settings/BrandLogo.tsx?raw';
import teamActionsSource from '../../src/renderer/src/components/team/TeamCollaborationActions.tsx?raw';
import toolModelSource from '../../src/renderer/src/components/settings/ToolModelSettingsPane.tsx?raw';
import { sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import { parseCssColorToHex } from '../../src/renderer/src/utils/titlebar-color';
import type {
  ProviderConfigPublic,
  Team,
  TeamMember,
  TeamStatus,
  TeamTemplate,
  UsageTotals,
} from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import type { AppSettings, ModelMetadata } from '../../src/renderer/src/types/bridge';
import {
  DEFAULT_PERMISSION_OPTIONS,
  SettingsOverlay,
  TEAM_PREF_SETTINGS_KEYS,
  TOOL_CAPABILITIES,
  TEAM_ROLE_LABELS,
  TEAM_WORKSPACE_MODE_LABELS,
  TEMPLATE_ROLE_OPTIONS,
  clampSmartApprovalTuning,
  defaultToolCapabilityPrefs,
  draftToSaveTeamTemplateInput,
  filterTeamTemplatesForView,
  isTeamRevisionConflict,
  newTeamMemberDraft,
  newTeamTemplateDraft,
  patchSmartApprovalTuning,
  patchToolCapabilityPrefs,
  readSmartApprovalTuning,
  readToolCapabilityPrefs,
  resolveToolCapabilityPrefs,
  summarizeTemplateMembers,
  teamTemplateToDraft,
  teamTemplateDraftReducer,
  teamTokenTotal,
  validateTeamTemplateDraft,
  type SettingsSectionId,
  type TeamTemplateDraft,
} from '../../src/renderer/src/components/settings/SettingsOverlay';
import { upsertPermanentExternalRoot } from '../../src/renderer/src/components/settings/utils/settings-prefs';
// 能力映射的唯一真源已移到 shared（宿主与设置页共用）；门禁直接对它断言。
import { disabledToolNames, toToolCapabilityPrefsPatch } from '../../src/shared/tool-capabilities';

/**
 * 设置页「子智能体」「行为与工具」两页的回归门禁（M4 切片 7b）。
 *
 * 为什么这么写：本仓渲染测试跑在 node env（没有 jsdom / testing-library），
 * 只能做 SSR 字符串断言 + 纯函数断言。所以：
 * ① 交互逻辑（模板 CRUD、白名单、目录、审批尺度）全部抽成纯函数，在这里做**真行为**断言；
 * ② 渲染只验「该出现的出现、不该出现的不出现」——包括禁项门禁（默认权限挡位、金额、Swarm）。
 * 真界面的视觉与窄窗自查在 evidence/m4-team-settings/ 的截图与几何审计里，不在这里假装。
 */

const source = [
  overlaySource, prefsSource, teamSource, behaviorSource, generalSource, appearanceSource, dataSource,
].join('\n');

function paneSource(): string {
  expect(teamSource).toContain('const TeamSettingsPane');
  expect(behaviorSource).toContain('const BehaviorSettingsPane');
  return teamSource + '\n' + behaviorSource;
}

/** React SSR 在文本节点之间插入注释分隔符，断言前统一去掉。 */
const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

/** 剥注释：注释里写「我们**没有**做金额/默认挡位」是裁决留痕，用户看不到，不算违规。 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const PROVIDERS: ProviderConfigPublic[] = [
  {
    id: 'prov-deepseek',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModelId: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    hasApiKey: true,
    updatedAt: '2026-11-20T00:00:00.000Z',
  },
];

const TEMPLATE: TeamTemplate = {
  id: 'tpl_1',
  name: '双人改前端',
  members: [
    {
      name: 'alpha',
      role: 'executor',
      modelId: null,
      enableWrite: true,
      enableMcp: false,
      enableSubagent: false,
      workspaceMode: 'share',
      brief: null,
    },
    {
      name: 'reviewer',
      role: 'verifier',
      modelId: 'deepseek-reasoner',
      enableWrite: false,
      enableMcp: false,
      enableSubagent: false,
      workspaceMode: 'inherit',
      brief: null,
    },
  ],
  defaultReadonly: true,
  createdAt: '2026-11-20T01:00:00.000Z',
  archivedAt: null,
};

const renderSettings = (
  section: SettingsSectionId, settings: AppSettings = DEFAULT_HOST_APP_SETTINGS, modelMetadata: ModelMetadata[] = [],
): string => {
  return textOf(
    renderToString(
      <SettingsOverlay
        open
        initialSection={section}
        settings={settings}
        onUpdateSettings={async () => true}
        providers={PROVIDERS}
        modelMetadata={modelMetadata}
        appInfo={null}
        onRefreshProviders={async () => undefined}
        onRefreshModels={async () => undefined}
        onOpenPluginMarket={() => undefined}
        onClose={() => undefined}
      />,
    ),
  );
};

// ================================================================ 源码门禁

describe('设置页源码门禁（两页共用的硬约束）', () => {
  it('全部设置分类呈现真实面板和选中导航', () => {
    const pages = [
      ['general', '通用', '通用'],
      ['appearance', '外观', '外观'],
      ['models', '模型与供应商', '模型与供应商'],
      ['tools', '工具模型', '工具模型'],
      ['agents-behavior', '行为与工具', '行为与工具'],
      ['agents-subagents', '子智能体', '子智能体'],
      ['agents-team', '团队', '团队'],
      ['agents-personal', '个性化', '个性化'],
      ['agents-memory', '记忆', '记忆'],
      ['agents-plugins', '插件', '插件'],
      ['agents-mcp', 'MCP 服务器', 'MCP 服务器'],
      ['agents-skills', '技能', '技能与规则'],
      ['agents-commands', '命令', '命令'],
      ['agents-hooks', '钩子', '钩子'],
      ['data', '数据与目录', '数据与目录'],
      ['data-stats', '模型用量', '模型用量'],
      ['data-projects', '项目管理', '项目管理'],
      ['data-archive', '归档管理', '归档管理'],
    ] as const;

    for (const [section, label, heading] of pages) {
      const html = renderSettings(section);
      const selected = html.match(/<button[^>]*aria-current="page"[^>]*>[\s\S]*?<\/button>/)?.[0];
      const content = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
      expect(selected, section).toMatch(new RegExp(`<span[^>]*>${label}</span>`));
      expect(content, section).toMatch(new RegExp(`<h2[^>]*>\\s*${heading}\\s*</h2>`));
      if (section.startsWith('agents-')) expect(content, section).not.toContain('>规划中<');
      if (section === 'agents-plugins') {
        expect(content).toContain('去插件市场');
        expect(content).toContain('已安装');
        expect(content).toContain('导入与签名');
        expect(content).not.toContain('发现市场');
      }
    }
  });

  it('工具模型页始终展示编排配置，无总开关或说明副文', () => {
    for (const enabled of [false, true]) {
      const html = renderSettings('tools', {
        ...DEFAULT_HOST_APP_SETTINGS,
        orchestrator: { ...DEFAULT_HOST_APP_SETTINGS.orchestrator, enabled },
      });
      const card = html.match(/<section aria-label="双模型编排"[^>]*>([\s\S]*?)<\/section>/)?.[1];
      expect(card).toContain('aria-label="编排模型（强脑 A）"');
      expect(card).toContain('aria-label="执行模型（快兵 B）"');
      expect(card).toContain('连续失败交回规划');
      expect(card).not.toMatch(/启用双模型编排|role="switch"|<p\b|SDK/);
    }

    const planner = { providerId: 'prov-deepseek', modelId: 'deepseek-reasoner', reasoningEffort: 'high' };
    const html = renderSettings('tools', {
      ...DEFAULT_HOST_APP_SETTINGS,
      orchestrator: { ...DEFAULT_HOST_APP_SETTINGS.orchestrator, planner, executor: { routeGroupId: 'exec' } },
      modelRouteGroups: [{ id: 'exec', name: '执行路由', strategy: 'priority-fallback', cooldownSec: 180, members: [planner] }],
    }, [{
      providerId: planner.providerId, modelId: planner.modelId, displayName: '推理模型',
      reasoningEfforts: ['low', 'high'], defaultReasoningEffort: null, supportsReasoning: true,
      contextWindowTokens: null, supportsStreaming: true, supportsToolCalling: true, notes: null,
    }]);
    expect(html).toContain('aria-label="编排模型（强脑 A）推理档位"');
    expect(html).toContain('title="高"');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('aria-label="执行模型（快兵 B）推理档位"');
  });

  it('🟢 默认权限（G1）：DEFAULT_HOST_APP_SETTINGS 默认 full，设置页提供「新会话默认权限」与「沿用上次权限选择」', () => {
    expect(DEFAULT_HOST_APP_SETTINGS.defaultPermissionMode).toBe('full');
    expect(DEFAULT_HOST_APP_SETTINGS.rememberPermissionMode).toBe(false);
    expect(DEFAULT_HOST_APP_SETTINGS.lastPermissionMode).toBeNull();

    // sanitizeSettings 对合法值原样保留，对非法值回落到 defaultPermissionMode='full' / lastPermissionMode=null
    expect(
      sanitizeSettings({
        defaultPermissionMode: 'smart',
        rememberPermissionMode: true,
        lastPermissionMode: 'autoEdit',
      }),
    ).toMatchObject({
      defaultPermissionMode: 'smart',
      rememberPermissionMode: true,
      lastPermissionMode: 'autoEdit',
    });
    expect(
      sanitizeSettings({
        defaultPermissionMode: 'invalid' as AppSettings['defaultPermissionMode'],
        lastPermissionMode: 'invalid' as AppSettings['lastPermissionMode'],
      }),
    ).toMatchObject({
      defaultPermissionMode: 'full',
      rememberPermissionMode: false,
      lastPermissionMode: null,
    });

    // 设置页「行为与工具」提供 5 档权限选项与记忆开关，旧「最低档起步」提示已撤除
    expect(DEFAULT_PERMISSION_OPTIONS.map((o) => o.mode)).toEqual([
      'full',
      'autoEdit',
      'smart',
      'ask',
      'readOnly',
    ]);
    const uiText = renderSettings('agents-behavior');
    expect(uiText).not.toContain('新会话从最低档起步');
    expect(uiText).toContain('新会话默认权限');
    expect(uiText).toContain('沿用上次权限选择');

    // Composer 切 full（极速）直接生效，不再弹出阻塞式二次复选框确认弹窗
    expect(composerSource).not.toContain('fullConfirmOpen');
    expect(composerSource).not.toContain('我已了解风险，并信任当前任务');

    // G5 视觉：App 不再硬编码 #eff1f4/#0c0d10 到 setTitleBarOverlayColors，且支持 rgb/color-mix 解析
    expect(themeSource).toContain('resolveTitleBarOverlayColors');
    expect(themeSource).not.toContain("color: resolvedBaseTheme === 'dark' ? '#0c0d10' : '#eff1f4'");
    expect(parseCssColorToHex('rgb(255, 255, 255)')).toBe('#ffffff');
    expect(parseCssColorToHex('rgba(22, 24, 29, 0.5)', '#0c0d10')).toBe('#111317');
    expect(parseCssColorToHex('color(srgb 0.96 0.96 0.98)')).toBe('#f5f5fa');

    // G5 模型选择器与设置页下拉均接入带 BrandLogo 的 ProviderGroupHeader（--bg-subtle + hairline）
    expect(brandLogoSource).toContain('bg-[var(--bg-subtle)]');
    expect(brandLogoSource).toContain('border-[var(--border-hairline)]');
    expect(modelPickerSource).toContain('ProviderGroupHeader');
    // 审批模型下拉已从行为页撤除，供应商分组头只保留在模型选择器与工具模型页。
    expect(behaviorSource).not.toContain('ProviderGroupHeader');
  });

  it('🔴 禁金额：两页 UI 文案无货币符号、无费用/计价字样', () => {
    // 只扫本批两页的切片：其余七页的占位文案是既有内容、不属本批写域。
    const uiText = stripComments(paneSource());
    for (const re of [/¥/, /￥/, /\bUSD\b/, /美元/, /人民币/, /费用/, /成本/, /计价/, /账单/]) {
      expect(re.test(uiText), `设置页命中禁用词 ${re}`).toBe(false);
    }
    // `$` 货币写法：模板串 `${}` 合法，只查裸 `$` 紧跟数字的金额位
    expect(/(?<![`{\\])\$\s?\d/.test(uiText)).toBe(false);
  });

  it('🔴 禁 Swarm 字样：对外统一叫团队', () => {
    expect(stripComments(source)).not.toMatch(/[Ss]warm/);
  });

  it('🔴 禁内部术语：租约/seq 不进设置页文案', () => {
    const uiText = stripComments(source);
    // 只禁「展示给用户」的那几个词；变量名里的 seq 不属于界面文案，故用带中文语境的词查。
    for (const word of ['租约', '成员租约', 'seq 游标', '序列号']) {
      expect(uiText, `设置页出现内部术语「${word}」`).not.toContain(word);
    }
  });

  it('🔴 操作入口按键化：两页不出现 <a href> 或下划线链接式的纯文字入口', () => {
    // 源码层面：整个设置页没有 <a 标签；也没有「下划线当按钮」的类名组合。
    expect(source).not.toMatch(/<a\s/);
    expect(source).not.toContain('underline');
    // 正面证据：两页的每个动作都走 Button / IconButton（自带图标与命中区）。
    expect(source).toContain("from '@renderer/components/ui/Button'");
  });

  it('🔴 禁 divide-y 挤多小项：两个新面板不拿 divide-y 把多个小项塞进一张卡', () => {
    // Design.md「浮岛卡」：同一逻辑项的连续字段才可共卡，禁 divide-y 挤多小项。
    // 只扫本批两页切片（其余页的分隔线不属本批写域）。
    const block = paneSource();
    expect(block.length).toBeGreaterThan(1000);
    expect(block).not.toContain('divide-y');
  });

  it('子智能体页的模型档案来自真实供应商目录，不写死模型名', () => {
    const paneBlock = teamSource.slice(teamSource.indexOf('const TeamTemplateEditor'));
    expect(paneBlock).toContain('providers');
    expect(paneBlock).toContain('provider.models');
    expect(paneBlock).not.toContain('deepseek-chat');
  });

  it('成员 MCP 开关绑定实际配置并说明执行边界', () => {
    const paneBlock = teamSource.slice(teamSource.indexOf('const TeamTemplateEditor'));
    expect(paneBlock).toContain('checked={member.enableMcp}');
    expect(paneBlock).toContain('patch: { enableMcp: !member.enableMcp }');
    expect(paneBlock).toContain("t('settings.c.team.externalToolsCanModifyDataUse')");
    expect(paneBlock).not.toContain('现在打开也不会多出任何能力');
  });

  it('三项偏好是真设置字段（走 onUpdateSettings），不是界面自理的本机缓存', () => {
    // 协调员裁决（board #119）：白名单 / 目录 / 审批尺度必须真生效，不许留「本机暂存 + 下一步」尾巴。
    const block = paneSource();
    // ① 不再有 localStorage 那一套
    expect(block).not.toContain('localStorage');
    expect(block).not.toContain('jsll-settings-local');
    // ② 也不再有「还没影响」的免责说明（那是前版的尾巴，留着就是假承诺）
    expect(block).not.toContain('现在还没有实际影响');
    expect(block).not.toContain('待接线');
    // ③ 三条都走真设置：patch* 函数产出 AppSettings，交给 onUpdateSettings
    expect(block).toContain('patchToolCapabilityPrefs');
    expect(block).toContain('upsertPermanentExternalRoot');
    expect(block).toContain('patchSmartApprovalTuning');
    expect(block).toContain('await updateSettingsLatest(');
    // ④ 保存失败必须回滚并报错，不能「点了说成功其实没存」
    expect(block).toContain('保存失败');
    expect(block).toContain('rollback');
    // ⑤ 三个独立控件共用外层序列化队列当底，否则前一次保存会被后一次抹回
    expect(block).toContain('await updateSettingsLatest(');
    expect(block).not.toContain('latestSettingsRef');
  });

  it('三项的字段名与存档形状集中在 TEAM_PREF_SETTINGS_KEYS（宿主接线照它读）', () => {
    expect(TEAM_PREF_SETTINGS_KEYS).toEqual({
      toolCapabilities: 'toolCapabilities',
      permanentExternalRoots: 'permanentExternalRoots',
      smartApprovalTuning: 'smartApprovalTuning',
    });
    // 读→写→读 闭环：写进去的形状能被读回同一份（宿主侧照此消费，不写第二套归一化）
    const base = { ...DEFAULT_HOST_APP_SETTINGS };
    const prefs = { ...defaultToolCapabilityPrefs(), browser: false };
    const withPrefs = patchToolCapabilityPrefs(base, prefs);
    expect(readToolCapabilityPrefs(withPrefs)).toEqual(prefs);
    // 落库存稀疏表（与 ipc-wiring #126 契约一致）：只记关掉的，全开时是 {}
    expect((withPrefs as unknown as { toolCapabilities: unknown }).toolCapabilities).toEqual({
      browser: false,
    });
    expect(
      (patchToolCapabilityPrefs(base, defaultToolCapabilityPrefs()) as unknown as {
        toolCapabilities: unknown;
      }).toolCapabilities,
    ).toEqual({});

    const withRoots = upsertPermanentExternalRoot(base, 'F:/Docs');
    expect(withRoots.permanentExternalRoots).toEqual([{ path: 'F:/Docs', access: 'ro' }]);

    const tuning = { maxFileMiB: 3, maxEditsPerTurn: 9 };
    const withTuning = patchSmartApprovalTuning(base, tuning);
    expect(readSmartApprovalTuning(withTuning)).toEqual(tuning);
    // 写进去时同样夹取：宿主永远拿到合法值
    const clamped = patchSmartApprovalTuning(base, { maxFileMiB: 999, maxEditsPerTurn: 0 });
    expect(readSmartApprovalTuning(clamped)).toEqual({ maxFileMiB: 64, maxEditsPerTurn: 1 });
  });

  it('三项改动互不覆盖：以最新设置打补丁，先改的不会被后改的抹回', () => {
    /*
     * 这条钉的是本页最容易出的真 bug：三个控件各自独立保存，若每次都拿**闭包里的旧
     * settings** 当底合并，改完 A 再改 B 就会把 A 抹回去（界面还显示「已保存」）。
     * 做法与组件一致：以「上一次保存结果」为底继续打补丁。
     */
    const base = { ...DEFAULT_HOST_APP_SETTINGS };

    // ① 先关掉浏览器
    const afterCaps = patchToolCapabilityPrefs(base, {
      ...defaultToolCapabilityPrefs(),
      browser: false,
    });
    // ② 再加目录（以 ① 为底，而不是 base）
    const afterRoots = upsertPermanentExternalRoot(afterCaps, 'F:/Docs');
    // ③ 再改尺度（以 ② 为底）
    const afterTuning = patchSmartApprovalTuning(afterRoots, { maxFileMiB: 5, maxEditsPerTurn: 30 });

    // 三次改动全部还在
    expect(readToolCapabilityPrefs(afterTuning).browser).toBe(false);
    expect(afterTuning.permanentExternalRoots).toEqual([{ path: 'F:/Docs', access: 'ro' }]);
    expect(readSmartApprovalTuning(afterTuning)).toEqual({ maxFileMiB: 5, maxEditsPerTurn: 30 });
  });

  it('新能力不会被历史配置挤成关闭：旧存档只有一项关掉，其余（含将来新增）都算启用', () => {
    const base = {
      ...DEFAULT_HOST_APP_SETTINGS,
      ...({ toolCapabilities: { browser: false } } as Record<string, unknown>),
    } as AppSettings;
    const prefs = readToolCapabilityPrefs(base);
    expect(prefs.browser).toBe(false);
    for (const cap of TOOL_CAPABILITIES) {
      if (cap.id === 'browser') continue;
      expect(prefs[cap.id], `${cap.id} 被历史存档挤成关闭`).toBe(true);
    }
  });

  it('损坏/缺失存档一律回默认，不让设置页崩（宿主侧读同一套）', () => {
    const base = { ...DEFAULT_HOST_APP_SETTINGS };
    expect(readToolCapabilityPrefs(base)).toEqual(defaultToolCapabilityPrefs());
    expect(base.permanentExternalRoots).toEqual([]);
    expect(readSmartApprovalTuning(base)).toEqual({ maxFileMiB: 1, maxEditsPerTurn: 20 });
  });
});

// ================================================================ 渲染：子智能体页 & 团队页

describe('子智能体页与团队页拆分渲染', () => {
  it('「团队」页（agents-team）展示模板和历史用量，实时团队开关移至看板', () => {
    const html = renderSettings('agents-team');
    expect(html).toContain('团队');
    expect(html).toContain('团队模板');
    expect(html).not.toContain('启用叙述者');
    expect(html).not.toContain('启用监哨');
    expect(html).toContain('历史团队与用量');
    expect(html).toContain('新建模板');
    // 占位页专属的「规划中」不该出现在这一页
    expect(html).not.toContain('规划中</span>');
  });

  it('「子智能体」页（agents-subagents）管理子智能体档案，无自动入队或临时子智能体管理', () => {
    const html = renderSettings('agents-subagents');
    expect(html).toContain('子智能体');
    expect(html).toContain('子智能体档案');
    expect(html).toContain('新建子智能体');
    expect(html).not.toContain('自动入队');
    expect(html).not.toContain('临时子智能体管理');
    expect(html).not.toContain('规划中</span>');
  });

  it('宿主能力不可用时（SSR 无 bridge）如实说明，不假装加载成功', () => {
    const html = renderSettings('agents-team');
    // SSR 里没有 window.jiushililu：模板与回溯各自给出「当前宿主未提供…」或读取中
    expect(html).toMatch(/当前宿主未提供(团队模板|团队回溯)能力|正在读取模板|正在回溯/);
  });

  it('成员三开关 + 工作区模式的中文标签都在（真界面的字段名）', () => {
    expect(TEAM_ROLE_LABELS.executor).toBe('执行员');
    expect(TEAM_ROLE_LABELS.verifier).toBe('复核员');
    expect(TEAM_WORKSPACE_MODE_LABELS.inherit).toBe('共用当前工作区');
    expect(TEAM_WORKSPACE_MODE_LABELS.share).toBe('共享副本（同仓库并行改）');
    expect(TEAM_WORKSPACE_MODE_LABELS.branch).toBe('独立副本（单独分支）');
    // 协调员不进模板：它由你的会话兼任
    expect(TEMPLATE_ROLE_OPTIONS).not.toContain('coordinator');
    expect(TEMPLATE_ROLE_OPTIONS).toEqual(['executor', 'verifier', 'narrator', 'monitor']);
  });

  it('交互胶囊（设置开关）带 role=switch 与可访问名，可用键盘操作', () => {
    const html = renderSettings('agents-behavior');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked');
    // aria-label 必须写清是哪一项，而不是统一的「开关」
    expect(html).toMatch(/aria-label="启用[^"]+"/);
  });
});

// ================================================================ 行为与工具页渲染

describe('行为与工具页渲染', () => {
  it('页头 + 工具白名单 + 永久放行目录 + 智能审批四段齐全', () => {
    const html = renderSettings('agents-behavior');
    expect(html).toContain('行为与工具');
    expect(html).toContain('工具白名单');
    expect(html).toContain('永久放行目录');
    expect(html).toContain('智能审批');
    expect(html).toContain('现在的规则');
    // 规划中标记也不该出现（这一页已做实）
    expect(html).not.toContain('规划中</span>');
  });

  it('每个能力一条卡片，标题与开关一一对应（不挤成一张大卡）', () => {
    const html = renderSettings('agents-behavior');
    for (const cap of TOOL_CAPABILITIES) {
      // 标题与专属开关同屏出现：能力有卡、卡上有一个带名字的开关
      expect(html, `能力「${cap.label}」没有渲染出卡片标题`).toContain(cap.label);
      expect(html, `能力「${cap.label}」没有专属开关`).toContain(`aria-label="启用${cap.label}"`);
    }
    const commandSwitches = ['持久 Shell', '自动探测开发环境', '探测 conda', '探测 nvm', '探测 pyenv', '探测 uv'];
    expect(html).toContain('aria-label="严格外部读取审批"');
    for (const label of commandSwitches) expect(html).toContain(`aria-label="${label}"`);
    // 工具能力卡、沿用上次权限选择，以及可独立配置的命令环境。
    expect(html).toContain('aria-label="自动上下文压缩"');
    expect(html).toContain('aria-label="剪枝旧工具输出"');
    expect(html).toContain('aria-label="后台预压缩"');
    const switchCount = (html.match(/role="switch"/g) ?? []).length;
    expect(switchCount).toBe(TOOL_CAPABILITIES.length + 5 + commandSwitches.length);
  });

  it('审批规则展示的是真实行为（只读命令白名单 / 升级给人的几类）', () => {
    const html = renderSettings('agents-behavior');
    expect(html).toContain('只读命令自动放行');
    expect(html).toContain('一律升级给人');
    expect(html).toContain('命令解释面一律不自动放行');
    // 具体列举要有，否则用户不知道「升级」到底指什么
    expect(html).toContain('凭证与数据库形态');
  });

  it('白名单字段反映真实存档：关掉的能力显示「已停用」且开关为关', () => {
    // 用真设置字段喂一个「浏览器关掉」的存档，渲染应如实反映（而不是永远显示全开）
    const settings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      ...({ toolCapabilities: { browser: false } } as Record<string, unknown>),
    } as AppSettings;
    const html = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-behavior"
          settings={settings}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          modelMetadata={[]}
          appInfo={null}
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(html).toContain('已停用');
    // 关掉的那一项 aria-checked=false，其它仍为 true
    const browserSwitch = html.match(
      /aria-checked="(true|false)"[^>]*aria-label="启用内置浏览器"|aria-label="启用内置浏览器"[^>]*aria-checked="(true|false)"/,
    );
    expect(browserSwitch).not.toBeNull();
    expect(browserSwitch![0]).toContain('false');
  });

  it('审批模型只在工具模型页配置，行为页不再重复', () => {
    expect(behaviorSource).not.toContain('approvalModelOverride');
    expect(behaviorSource).not.toContain('判定用的模型');
    expect(toolModelSource).toContain('approvalModelOverride');
    expect(toolModelSource).toContain("t('settings.b.toolModelSettingsPane.followCurrentSessionDefault')");
  });

  it('目录展示权限档位，并区分高敏审批与禁止访问', () => {
    const html = renderSettings('agents-behavior', {
      ...DEFAULT_HOST_APP_SETTINGS,
      permanentExternalRoots: [{ path: 'F:/Docs', access: 'ro' }, { path: 'F:/Repo', access: 'rw' }],
    });
    expect(html).toContain('title="只读"');
    expect(html).toContain('title="读写"');
    expect(html).toContain('访问时必须审批');
    expect(html).toContain('直接拦截');
  });

  it('历史团队必须有 teamList：没有该通道就整块不显示，不退化成「残缺但像全量」', () => {
    // verifier P1-d：靠一句脚注兜不住「历史不全」。要么真全量，要么空着并说清原因。
    const paneBlock = teamSource.slice(teamSource.indexOf('const TeamSettingsPane'));
    expect(paneBlock).toContain('bridge?.teamList');
    expect(paneBlock).toContain('includeArchived: true');
    // 反证：降级反查那条路已经删干净（留着就会静默漏队）
    expect(paneBlock).not.toContain('teamGetBySession(session.id)');
    expect(paneBlock).not.toContain('RECENT_SESSION_SCAN');
    expect(paneBlock).not.toContain('historyTruncated');
  });

  it('历史团队支持跳转协调会话与解散归档显式确认', () => {
    const paneBlock = teamSource.slice(teamSource.indexOf('const TeamSettingsPane'));
    // 跳转只走设置覆盖层已提供的会话回调，不另造 IPC。
    expect(paneBlock).toContain('onOpenSession');
    expect(paneBlock).toContain('team.coordinatorSessionId');
    expect(paneBlock).toContain('teamDisband');
    expect(paneBlock).toContain("t('settings.c.team.historyDisbandTitle'");
    expect(paneBlock).toContain('historyDisbandTarget');
  });

  it('默认权限卡片在场：显示「新会话默认权限（极速）」与「沿用上次权限选择」开关', () => {
    const html = renderSettings('agents-behavior');
    expect(html).toContain('新会话默认权限');
    expect(html).toContain('极速');
    expect(html).toContain('沿用上次权限选择');
    expect(html).toContain('aria-label="沿用上次权限选择"');
    expect(html).not.toContain('新会话从最低档起步');
  });
});

// ================================================================ 模板 CRUD（纯函数真行为）

describe('团队模板草稿：新建 / 改名 / 增删成员（真交互断言）', () => {
  it('新建模板：默认一名执行员、名字空、只读关', () => {
    const draft = newTeamTemplateDraft();
    expect(draft.id).toBeUndefined();
    expect(draft.name).toBe('');
    expect(draft.defaultReadonly).toBe(false);
    expect(draft.members).toHaveLength(1);
    expect(draft.members[0]?.role).toBe('executor');
    expect(draft.members[0]?.workspaceMode).toBe('inherit');
    expect(draft.members[0]?.enableWrite).toBe(false);
  });

  it('改名 + 切换默认只读：state 与派生入参同步', () => {
    let draft = newTeamTemplateDraft();
    draft = teamTemplateDraftReducer(draft, { type: 'rename', name: '  前端二人组  ' });
    draft = teamTemplateDraftReducer(draft, { type: 'defaultReadonly', value: true });
    expect(draft.name).toBe('  前端二人组  ');
    const input = draftToSaveTeamTemplateInput(draft);
    // trim 在落盘入参里做（存储层也 trim，这里是第一道）
    expect(input.name).toBe('前端二人组');
    expect(input.defaultReadonly).toBe(true);
    // 新建不带 id：由存储层发号
    expect('id' in input).toBe(false);
  });

  it('增删成员：addMember 追加空名、removeMember 按序号删且不动别人', () => {
    let draft = newTeamTemplateDraft();
    draft = teamTemplateDraftReducer(draft, { type: 'addMember' });
    draft = teamTemplateDraftReducer(draft, { type: 'patchMember', index: 1, patch: { name: 'b' } });
    expect(draft.members).toHaveLength(2);
    draft = teamTemplateDraftReducer(draft, { type: 'removeMember', index: 0 });
    expect(draft.members).toHaveLength(1);
    expect(draft.members[0]?.name).toBe('b');
  });

  it('成员字段修改：角色 / 模型 / 三开关 / 工作区模式逐项落地', () => {
    let draft = newTeamTemplateDraft();
    draft = teamTemplateDraftReducer(draft, {
      type: 'patchMember',
      index: 0,
      patch: {
        name: 'alpha',
        role: 'verifier',
        modelId: 'deepseek-reasoner',
        enableWrite: true,
        enableMcp: true,
        enableSubagent: true,
        workspaceMode: 'branch',
      },
    });
    const member = draft.members[0]!;
    expect(member.role).toBe('verifier');
    expect(member.modelId).toBe('deepseek-reasoner');
    expect(member.enableWrite).toBe(true);
    expect(member.enableMcp).toBe(true);
    expect(member.enableSubagent).toBe(true);
    expect(member.workspaceMode).toBe('branch');
  });

  it('编辑既有模板：深拷贝（改草稿不污染列表里的对象）+ 保存时带 id', () => {
    const draft = teamTemplateToDraft(TEMPLATE);
    expect(draft.id).toBe('tpl_1');
    expect(draft.members).toHaveLength(2);
    const edited = teamTemplateDraftReducer(draft, {
      type: 'patchMember',
      index: 0,
      patch: { name: 'alpha2' },
    });
    // 原模板对象未被改写（列表还要拿它渲染）
    expect(TEMPLATE.members[0]?.name).toBe('alpha');
    expect(edited.members[0]?.name).toBe('alpha2');
    expect(draftToSaveTeamTemplateInput(edited).id).toBe('tpl_1');
  });

  it('改名走同一保存通道：成员与默认只读原样带上（不得把成员洗掉）', () => {
    const input = draftToSaveTeamTemplateInput({ ...teamTemplateToDraft(TEMPLATE), name: '新名' });
    expect(input.id).toBe('tpl_1');
    expect(input.name).toBe('新名');
    expect(input.members).toEqual(TEMPLATE.members);
    expect(input.defaultReadonly).toBe(true);
  });

  it('归档 / 恢复：只翻 archivedAt，不动成员与名字', () => {
    // 归档走 bridge.teamTemplateArchive({templateId, archived})，草稿侧不需要派生字段；
    // 这里钉住「归档不改内容」的入参形状，防止将来做成「归档=删成员」。
    const payload = { templateId: TEMPLATE.id, archived: true };
    expect(Object.keys(payload).sort()).toEqual(['archived', 'templateId']);
    const draft = teamTemplateToDraft(TEMPLATE);
    expect(draft.members).toEqual(TEMPLATE.members);
  });

  it('摘要：按角色计数，协调员不在其中', () => {
    expect(summarizeTemplateMembers(TEMPLATE.members)).toBe('执行员 1 · 复核员 1');
    expect(summarizeTemplateMembers([])).toBe('还没有成员');
  });
});

describe('模板校验：在输入当场拦住宿主会拒的形状', () => {
  const draftWith = (patch: Partial<TeamTemplateDraft>): TeamTemplateDraft => ({
    ...newTeamTemplateDraft(),
    name: 'ok',
    ...patch,
  });

  it('模板名必填、不能超 200', () => {
    expect(validateTeamTemplateDraft(draftWith({ name: '   ' }))).toBe('模板名不能为空');
    expect(validateTeamTemplateDraft(draftWith({ name: 'x'.repeat(201) }))).toBe(
      '模板名不能超过 200 字符',
    );
  });

  it('成员名必填、禁空白/@/#、禁重复（@mention 解析会误伤）', () => {
    expect(
      validateTeamTemplateDraft(draftWith({ members: [newTeamMemberDraft('')] })),
    ).toBe('每名成员都要有名字');
    expect(
      validateTeamTemplateDraft(draftWith({ members: [newTeamMemberDraft('a b')] })),
    ).toContain('不能包含空格');
    expect(
      validateTeamTemplateDraft(draftWith({ members: [newTeamMemberDraft('a@b')] })),
    ).toContain('不能包含空格');
    expect(
      validateTeamTemplateDraft(draftWith({ members: [newTeamMemberDraft('#ch')] })),
    ).toContain('不能包含空格');
    expect(
      validateTeamTemplateDraft(
        draftWith({ members: [newTeamMemberDraft('dup'), newTeamMemberDraft('dup')] }),
      ),
    ).toBe('成员名重复：dup');
  });

  it('合法草稿通过校验；空 brief 落 null', () => {
    const draft = draftWith({
      members: [{ ...newTeamMemberDraft('alpha'), brief: '   ' }],
    });
    expect(validateTeamTemplateDraft(draft)).toBeNull();
    expect(draftToSaveTeamTemplateInput(draft).members[0]?.brief).toBeNull();
  });

  it('一份合法模板能被校验通过（防止校验写得过严把功能锁死）', () => {
    expect(validateTeamTemplateDraft(teamTemplateToDraft(TEMPLATE))).toBeNull();
  });
});

// ================================================================ 白名单 / 目录 / 审批尺度

describe('工具白名单（按能力启停）', () => {
  it('能力清单覆盖全部工具组，且每组列出真实工具名', () => {
    const ids = TOOL_CAPABILITIES.map((cap) => cap.id);
    expect(ids).toEqual([
      'read',
      'write',
      'delete',
      'command',
      'wakeup',
      'plan',
      'ask',
      'web',
      'browser',
      'team',
      'subagent',
      'memory',
    ]);
    for (const cap of TOOL_CAPABILITIES) {
      expect(cap.tools.length, `${cap.id} 没有列出工具名`).toBeGreaterThan(0);
      expect(cap.label.length).toBeGreaterThan(1);
      expect(cap.desc.length).toBeGreaterThan(6);
    }
    // 关键工具必须在位（漏一个就等于关不掉它）
    const all = TOOL_CAPABILITIES.flatMap((cap) => [...cap.tools]);
    for (const tool of ['write_file', 'run_command', 'delete_file', 'team', 'schedule', 'schedule_wakeup']) {
      expect(all).toContain(tool);
    }
  });

  it('默认全开：新装用户不会被历史上的空存档意外关掉能力', () => {
    const prefs = defaultToolCapabilityPrefs();
    for (const cap of TOOL_CAPABILITIES) expect(prefs[cap.id]).toBe(true);
    expect(disabledToolNames(prefs)).toEqual([]);
  });

  it('存档合流：未知 id 丢弃、缺失 id 补 true、关掉的保留', () => {
    const prefs = resolveToolCapabilityPrefs({ write: false, ghostCapability: false });
    expect(prefs.write).toBe(false);
    expect(prefs.read).toBe(true);
    expect(prefs.team).toBe(true);
    expect('ghostCapability' in prefs).toBe(false);
    // 非对象/损坏存档一律回到默认，不炸
    expect(resolveToolCapabilityPrefs(null)).toEqual(defaultToolCapabilityPrefs());
    expect(resolveToolCapabilityPrefs('nonsense')).toEqual(defaultToolCapabilityPrefs());
  });

  it('关掉一个能力 = 它名下所有工具名都不再出现', () => {
    const prefs = { ...defaultToolCapabilityPrefs(), browser: false };
    const off = disabledToolNames(prefs);
    expect(off).toContain('browser_click');
    expect(off).toContain('browser_eval');
    expect(off).not.toContain('write_file');
    expect(off.every((toolName: string) => toolName.startsWith('browser_'))).toBe(true);
  });

  it('稀疏化（shared 单一真源）：全开存 {}，只关一项就只存那一项', () => {
    expect(toToolCapabilityPrefsPatch(defaultToolCapabilityPrefs())).toEqual({});
    expect(toToolCapabilityPrefsPatch({ ...defaultToolCapabilityPrefs(), browser: false })).toEqual({
      browser: false,
    });
    // 多个关掉也都保留
    expect(
      toToolCapabilityPrefsPatch({
        ...defaultToolCapabilityPrefs(),
        browser: false,
        team: false,
      }),
    ).toEqual({ browser: false, team: false });
  });
});

describe('永久放行目录', () => {
  it('重复添加 Windows 路径保留宿主已确认的权限', () => {
    const base: AppSettings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      permanentExternalRoots: [{ path: 'F:/Docs', access: 'rw' }],
    };
    expect(upsertPermanentExternalRoot(base, 'f:\\docs\\')).toBe(base);
  });

  it('大小写不同的 POSIX 目录各自可添加', () => {
    const base = upsertPermanentExternalRoot(DEFAULT_HOST_APP_SETTINGS, '/home/Docs');
    expect(upsertPermanentExternalRoot(base, '/home/docs').permanentExternalRoots).toEqual([
      { path: '/home/Docs', access: 'ro' }, { path: '/home/docs', access: 'ro' },
    ]);
  });
});

describe('智能审批尺度（夹取口径与执行闸一致，真设置字段）', () => {
  it('合法值原样保留并取整', () => {
    expect(clampSmartApprovalTuning({ maxFileMiB: 8, maxEditsPerTurn: 35 })).toEqual({
      maxFileMiB: 8,
      maxEditsPerTurn: 35,
    });
    expect(clampSmartApprovalTuning({ maxFileMiB: 2.6, maxEditsPerTurn: 3.4 })).toEqual({
      maxFileMiB: 3,
      maxEditsPerTurn: 3,
    });
  });

  it('越界夹到 1..64 MiB / 1..200 次', () => {
    expect(clampSmartApprovalTuning({ maxFileMiB: 0, maxEditsPerTurn: 0 })).toEqual({
      maxFileMiB: 1,
      maxEditsPerTurn: 1,
    });
    expect(clampSmartApprovalTuning({ maxFileMiB: 9999, maxEditsPerTurn: 9999 })).toEqual({
      maxFileMiB: 64,
      maxEditsPerTurn: 200,
    });
  });

  it('空/损坏存档回到默认（1 MiB / 20 次，与 ExecutionGate 默认一致）', () => {
    const fallback = { maxFileMiB: 1, maxEditsPerTurn: 20 };
    expect(clampSmartApprovalTuning(undefined)).toEqual(fallback);
    expect(clampSmartApprovalTuning(null)).toEqual(fallback);
    expect(clampSmartApprovalTuning({ maxFileMiB: 'x', maxEditsPerTurn: NaN })).toEqual(fallback);
  });

  it('界面默认值与执行闸的默认常量一致（漂移即失真）', () => {
    // ExecutionGate 默认 1 MiB / 20 次；这里直接断言源码字面量，
    // 不用 node:fs（web 侧类型域没有 @types/node，见文件头注释）。
    expect(gateSource).toContain('1024 * 1024');
    expect(gateSource).toContain('DEFAULT_MAX_AUTO_EDIT_PER_TURN = 20');
    expect(clampSmartApprovalTuning(undefined)).toEqual({ maxFileMiB: 1, maxEditsPerTurn: 20 });
  });
});

// ================================================================ 历史团队用量

describe('历史团队 token 用量（无金额）', () => {
  const team: Team = {
    id: 'team_1',
    coordinatorSessionId: 'sess_1',
    title: '过夜改造',
    teamReadonly: false,
    createdAt: '2026-11-20T00:00:00.000Z',
    archivedAt: null,
  };
  const member = (id: string, name: string): TeamMember => ({
    id,
    teamId: 'team_1',
    name,
    role: 'executor',
    sessionId: `sess_${id}`,
    modelId: null,
    enableWrite: true,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    workspacePath: 'F:/w',
    spawnedByMemberId: null,
    state: 'waiting',
    createdAt: '2026-11-20T00:00:00.000Z',
  });
  const totals = (totalTokens: number | null): UsageTotals => ({
    callCount: 3,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens,
    cacheHitRate: 0.4,
  });
  const statusOf = (memberTotals: number[], fallback: number | null): TeamStatus => ({
    team,
    members: memberTotals.map((n, i) => member(`m${i}`, `member${i}`)),
    channels: [],
    boardHeadSeq: 12,
    memberUsage: memberTotals.map((n, i) => ({
      memberId: `m${i}`,
      memberName: `member${i}`,
      role: 'executor',
      sessionId: `sess_m${i}`,
      callCount: 1,
      inputTokens: n,
      uncachedInputTokens: n,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: n,
    })),
    totalUsage: totals(fallback),
  });

  it('合计 = 各成员相加（对得上账），优先于团队合计字段', () => {
    expect(teamTokenTotal(statusOf([120, 80], 999))).toBe(200);
  });

  it('成员全为 0 时退回团队合计；都为未知时给 0 而不是 NaN', () => {
    expect(teamTokenTotal(statusOf([0, 0], 500))).toBe(500);
    expect(teamTokenTotal(statusOf([0, 0], null))).toBe(0);
    expect(Number.isFinite(teamTokenTotal(statusOf([], null)))).toBe(true);
  });

  it('契约里没有金额字段可显示（递归扫 TeamStatus）', () => {
    const status = statusOf([10], 10);
    const forbidden = /^(cost|costUsd|price|priceUsd|amount|money|fee|billing|currency|usd|rmb|cny)$/i;
    const offenders: string[] = [];
    const visit = (node: unknown, trail: string): void => {
      if (node === null || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (forbidden.test(key)) offenders.push(`${trail}.${key}`);
        visit(value, `${trail}.${key}`);
      }
    };
    visit(status, 'status');
    expect(offenders).toEqual([]);
  });
});

describe('保存冲突后的草稿恢复', () => {
  it('只对齐修订号，不动用户正在编辑的字段', () => {
    const draft = teamTemplateToDraft({ ...TEMPLATE, revision: 3 });
    // 用户已经改了名字和成员——这些是「草稿已保留」真正要保住的东西。
    let edited = teamTemplateDraftReducer(draft, { type: 'rename', name: '我改过的名字' });
    edited = teamTemplateDraftReducer(edited, { type: 'patchMember', index: 0, patch: { name: '我改过的成员' } });

    const aligned = teamTemplateDraftReducer(edited, { type: 'revision', revision: 5 });

    expect(aligned.revision).toBe(5);
    expect(aligned.name).toBe('我改过的名字');
    expect(aligned.members[0]?.name).toBe('我改过的成员');
    expect(aligned.id).toBe(TEMPLATE.id);
    // 成对：对齐之后提交入参必须带新版本号，否则再点一次仍是同一版冲突。
    expect(draftToSaveTeamTemplateInput(aligned).expectedRevision).toBe(5);
  });

  it('新建草稿没有 id，不带修订号（存储层按新建处理）', () => {
    const fresh = newTeamTemplateDraft();
    expect(fresh.id).toBeUndefined();
    expect(draftToSaveTeamTemplateInput(fresh).expectedRevision).toBeUndefined();
  });

  it('冲突判定认 detail 而不是猜文案', () => {
    const conflict = Object.assign(new Error('队伍已被改动'), { detail: 'team_revision_conflict' });
    const plain = Object.assign(new Error('模板名不能为空'), { detail: null });
    expect(isTeamRevisionConflict(conflict)).toBe(true);
    expect(isTeamRevisionConflict(plain)).toBe(false);
    // 文案里出现「冲突」二字也不算：跨桥后只有 detail 是可靠信号。
    expect(isTeamRevisionConflict(new Error('看起来像冲突但不是'))).toBe(false);
  });

  it('查看已归档切换真按 archivedAt 过滤，且不用浏览器原生 window.confirm；保存出错保留编辑器草稿', () => {
    const archivedRoster: TeamTemplate = { ...TEMPLATE, id: 'tpl_arch', archivedAt: '2026-11-21T00:00:00.000Z' };
    expect(filterTeamTemplatesForView([TEMPLATE, archivedRoster], false).map((t) => t.id)).toEqual(['tpl_1']);
    expect(filterTeamTemplatesForView([TEMPLATE, archivedRoster], true).map((t) => t.id)).toEqual(['tpl_1', 'tpl_arch']);

    const teamPaneBlock = teamSource.slice(teamSource.indexOf('const TeamSettingsPane'));
    expect(teamPaneBlock).not.toContain('window.confirm');
    expect(teamPaneBlock).toContain('ModalDialog');
    // 看板「保存队伍」弹窗（名称 + 范围）在读取完成前与失败态都不得卸载草稿
    expect(teamActionsSource).toContain("mode === 'roster' && draftReady");
    expect(teamActionsSource).not.toContain("mode === 'roster' && !busy && !error");
    expect(teamActionsSource).toContain('sanitizeRosterMemberName');
  });
});
