import { extractNodeText, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import subagentSettingsPaneSource from '../../src/renderer/src/components/settings/SubagentSettingsPane.tsx?raw';
import promoteCardSource from '../../src/renderer/src/components/chat/SubagentPromoteDraftCard.tsx?raw';
import subagentSessionTabSource from '../../src/renderer/src/components/chat/SubagentSessionTabView.tsx?raw';
import subagentStoreSource from '../../src/renderer/src/components/chat/subagent-store.ts?raw';
import composerMentionSource from '../../src/renderer/src/components/chat/composer-mention.ts?raw';
import usageBarSource from '../../src/renderer/src/components/chat/UsageBar.tsx?raw';
import type {
  Message,
  ProviderConfigPublic,
  SessionUsageSummary,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  SubagentUsageItem,
  TeamTemplate,
  UsageTotals,
} from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { WORKBENCH_TAB_KINDS, type WorkbenchTabState } from '../../src/shared/workbench-window';
import { sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import { SettingsOverlay, TeamSettingsPane } from '../../src/renderer/src/components/settings/SettingsOverlay';
import {
  SubagentSettingsPane,
  collectProfileTags,
  draftToSaveSubagentProfileInput,
  filterProfilesByTag,
  filterSubagentProfiles,
  groupSubagentProfilesByScope,
  newSubagentProfileDraft,
  parseSubagentTagsInput,
  resolveSubagentSlug,
  validateSubagentProfileDraft,
} from '../../src/renderer/src/components/settings/SubagentSettingsPane';
import {
  buildPickerModelOptions,
  buildTempRosterMembers,
} from '../../src/renderer/src/components/chat/CollaborationPicker';
import {
  SubagentPromoteDraftCard,
  validatePromoteDraft,
} from '../../src/renderer/src/components/chat/SubagentPromoteDraftCard';
import { SubagentToolResultCard } from '../../src/renderer/src/components/chat/TimelineList';
import { SubagentCapsuleSection } from '../../src/renderer/src/components/chat/WorkspacePanel';
import { SubagentSessionTabView } from '../../src/renderer/src/components/chat/SubagentSessionTabView';
import { RightWorkbench } from '../../src/renderer/src/components/workbench/RightWorkbench';
import { TAB_KIND_META } from '../../src/renderer/src/components/workbench/tab-meta';
import {
  buildComposerMentionOptions,
  detectAtMention,
  stepMentionIndex,
} from '../../src/renderer/src/components/chat/composer-mention';
import { ComposerMentionMenu } from '../../src/renderer/src/components/chat/Composer';
import {
  SubagentUsagePanel,
  UsageBar,
  summarizeAllTokenUsage,
} from '../../src/renderer/src/components/chat/UsageBar';
import {
  parseSubagentToolResult,
  subagentRunStatusLabel,
  subagentTierLabel,
  summarizeSubagentUsage,
} from '../../src/renderer/src/components/chat/subagent-store';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const PROVIDERS: ProviderConfigPublic[] = [
  {
    id: 'prov-1',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModelId: 'deepseek-chat',
    models: ['deepseek-chat'],
    hasApiKey: true,
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
];

const PROFILES: SubagentProfile[] = [
  {
    slug: 'code-reviewer',
    name: '代码审查员',
    description: '聚焦回归风险与测试覆盖的只读审查子智能体',
    systemPrompt: '你是代码审查子智能体。',
    scope: 'project',
    filePath: '.jiushililu/agents/code-reviewer.md',
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    workspaceMode: 'inherit',
    autoMatch: true,
    relationMode: 'independent',
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
  {
    slug: 'doc-writer',
    name: '文档整理员',
    description: '整理接口文档与使用说明',
    systemPrompt: '你是文档子智能体。',
    scope: 'global',
    filePath: 'agents/doc-writer.md',
    modelId: 'deepseek-chat',
    enableWrite: true,
    enableMcp: false,
    workspaceMode: 'share',
    autoMatch: false,
    relationMode: 'team',
    updatedAt: '2026-11-22T00:00:00.000Z',
  },
];

const RUN_EPHEMERAL: SubagentRunRecord = {
  id: 'run-1',
  parentSessionId: 'sess-main',
  childSessionId: 'sess-child-1',
  tier: 'ephemeral',
  agentSlug: null,
  agentName: '临时检索员',
  taskSummary: '排查登录回调失败原因',
  status: 'done',
  suggestPromote: true,
  promotedSlug: null,
  errorMessage: null,
  createdAt: '2026-11-22T01:00:00.000Z',
  updatedAt: '2026-11-22T01:01:00.000Z',
};

const RUN_PERSISTENT: SubagentRunRecord = {
  id: 'run-2',
  parentSessionId: 'sess-main',
  childSessionId: 'sess-child-2',
  tier: 'persistent',
  agentSlug: 'code-reviewer',
  agentName: '代码审查员',
  taskSummary: '复核权限变更补丁',
  status: 'running',
  suggestPromote: false,
  promotedSlug: null,
  errorMessage: null,
  createdAt: '2026-11-22T01:02:00.000Z',
  updatedAt: '2026-11-22T01:03:00.000Z',
};

const EMPTY_TOTALS: UsageTotals = {
  callCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
};

describe('任务一：settings 同步与双页拆分（子智能体 Tier 2 vs 团队 Tier 3）', () => {
  it('sanitizeSettings 正确校验并标准化 subagentDefaultRelation', () => {
    expect(sanitizeSettings({ subagentDefaultRelation: 'team' }).subagentDefaultRelation).toBe(
      'team',
    );
    expect(
      sanitizeSettings({ subagentDefaultRelation: 'independent' }).subagentDefaultRelation,
    ).toBe('independent');
    expect(
      sanitizeSettings({ subagentDefaultRelation: 'invalid' as never }).subagentDefaultRelation,
    ).toBe('independent');
  });

  it('设置页拆分为「子智能体（仅管 Tier 2）」与「团队（管 Tier 3）」，且不含 Tier 1 管理页', () => {
    const subHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-subagents"
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          modelMetadata={[]}
          appInfo={null}
          workspaceRoot="F:/workspace"
          onRefreshProviders={async () => undefined}
          onRefreshModels={async () => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(subHtml).toContain('子智能体');
    expect(subHtml).toContain('新建子智能体');
    expect(subHtml).toContain('子智能体档案');
    expect(subHtml).not.toContain('自动入队');
    expect(subHtml).not.toContain('临时子智能体管理');

    const teamHtml = textOf(
      renderToString(
        <SettingsOverlay
          open
          initialSection="agents-team"
          settings={DEFAULT_HOST_APP_SETTINGS}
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
    expect(teamHtml).not.toContain('启用叙述者');
    expect(teamHtml).not.toContain('启用监哨');
    expect(teamHtml).toContain('团队模板');
    expect(teamHtml).toContain('历史团队与用量');
  });

  it('SubagentSettingsPane 纯草稿与分组校验按 scope / slug 正确工作', () => {
    const grouped = groupSubagentProfilesByScope(PROFILES);
    expect(grouped.project).toHaveLength(1);
    expect(grouped.global).toHaveLength(1);

    const draft = newSubagentProfileDraft('project');
    expect(validateSubagentProfileDraft(draft, PROFILES, true)).toBe('子智能体名称不能为空');

    const conflictDraft = {
      ...draft,
      name: '重复审查员',
      slug: 'code-reviewer',
      description: 'desc',
      systemPrompt: 'prompt',
    };
    expect(validateSubagentProfileDraft(conflictDraft, PROFILES, true)).toContain('已存在英文标识');

    const noWsDraft = {
      ...conflictDraft, slug: 'unique-agent',
      assetScope: { kind: 'projects' as const, projectIds: ['proj-a', 'proj-b'] },
    };
    expect(validateSubagentProfileDraft(noWsDraft, PROFILES, false)).toBeNull();

    const validInput = draftToSaveSubagentProfileInput(noWsDraft, 'F:/repo');
    expect(validInput.scope).toBe('project');
    expect(validInput.workspaceRoot).toBe('F:/repo');
    expect(validInput.assetScope).toEqual({ kind: 'projects', projectIds: ['proj-a', 'proj-b'] });
  });

  it('SubagentSettingsPane 支持直接传入 initialProfiles 进行双分组图形化列表渲染', () => {
    const globalHtml = textOf(
      renderToString(
        <SubagentSettingsPane
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          workspaceRoot="F:/repo"
          initialProfiles={PROFILES}
        />,
      ),
    );
    expect(globalHtml).toContain('文档整理员');
    expect(globalHtml).toContain('@doc-writer');
    expect(globalHtml).toContain('可写');
    expect(globalHtml).toContain('代码审查员');

    const projectHtml = textOf(
      renderToString(
        <SubagentSettingsPane
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          workspaceRoot="F:/repo"
          initialProfiles={PROFILES}
          initialScopeFilter={{ mode: 'projects', projectIds: [] }}
        />,
      ),
    );
    expect(projectHtml).toContain('代码审查员');
    expect(projectHtml).toContain('@code-reviewer');
    expect(projectHtml).toContain('只读');
    expect(projectHtml).toContain('自动匹配');
  });
});

describe('任务二：胶囊整合 + 单人子会话轻量页签 + 1→2 三行升格草稿', () => {
  it('SubagentPromoteDraftCard 渲染三行极简草稿并校验必填字段', () => {
    const draft: SubagentPromoteDraft = {
      runId: 'run-1',
      slug: 'auth-debugger',
      name: '认证排查子智能体',
      description: '专精登录鉴权链路与回调错误排查',
      systemPrompt: '聚焦鉴权日志与回调校验。',
      scope: 'project',
      enableWrite: false,
      enableMcp: false,
      autoMatch: true,
      relationMode: 'independent',
    };
    expect(validatePromoteDraft(draft)).toBeNull();
    expect(validatePromoteDraft({ ...draft, name: '   ' })).toContain('通用名');

    const html = textOf(
      renderToString(
        <SubagentPromoteDraftCard
          runId="run-1"
          initialDraft={draft}
          onCancel={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-subagent-promote-draft="run-1"');
    expect(html).toContain('data-promote-line="1"');
    expect(html).toContain('data-promote-line="2"');
    expect(html).toContain('data-promote-line="3"');
    expect(html).toContain('认证排查子智能体');
    expect(html).toContain('项目级');
    expect(html).toContain('全局级');
    expect(html).toContain('专精登录鉴权链路与回调错误排查');
    expect(html).toContain('只读');
    expect(html).toContain('自动匹配');
    // 形态（独立子智能体 / 自动入队）已由调用入口决定，卡片不再提供该开关——
    // 保留它会让用户以为选择生效，实际保存时会被强制改成独立。
    expect(html).not.toContain('独立子智能体');
    expect(html).not.toContain('自动入队');
    expect(html).toContain('确认升格');
    expect(html).toContain('取消');
  });

  it('SubagentToolResultCard 对普通 Tier 1 结果给安静升格按键，suggestPromote=true 时首轮完成自动展开三行草稿', () => {
    const makeToolMsg = (suggestPromote: boolean): Message => ({
      id: `msg-${suggestPromote ? 'auto' : 'quiet'}`,
      sessionId: 'sess-main',
      turnId: 'turn-1',
      seq: 1,
      role: 'tool',
      reasoning: null,
      reasoningVisible: false,
      toolCallId: 'call-1',
      toolName: 'subagent',
      status: 'completed',
      content: JSON.stringify({
        ok: true,
        runId: 'run-1',
        childSessionId: 'sess-child-1',
        tier: 'ephemeral',
        agentName: '临时检索员',
        status: 'done',
        suggestPromote,
        output: '已定位到回调校验失败原因。',
      }),
      createdAt: '2026-11-22T01:00:00.000Z',
      updatedAt: '2026-11-22T01:00:00.000Z',
    });

    const quietParsed = parseSubagentToolResult(makeToolMsg(false).content);
    expect(quietParsed?.suggestPromote).toBe(false);

    const quietHtml = textOf(
      renderToString(<SubagentToolResultCard message={makeToolMsg(false)} />),
    );
    expect(quietHtml).toContain('临时检索员');
    expect(quietHtml).toContain('升格为子智能体');
    expect(quietHtml).not.toContain('确认升格');

    const autoHtml = textOf(
      renderToString(
        <SubagentToolResultCard
          message={makeToolMsg(true)}
          initialPromoteDraft={{
            runId: 'run-1',
            slug: 'auth-debugger',
            name: '认证排查子智能体',
            description: '专精登录鉴权链路排查',
            systemPrompt: 'prompt',
            scope: 'project',
            enableWrite: false,
            enableMcp: false,
            autoMatch: true,
            relationMode: 'independent',
          }}
        />,
      ),
    );
    expect(autoHtml).toContain('确认升格');
    expect(autoHtml).toContain('认证排查子智能体');
  });

  it('SubagentCapsuleSection 集成 Tier 1/2 徽标、状态、停下、看会话、升格、合入团队与待审批上浮', () => {
    expect(subagentTierLabel('ephemeral')).toBe('临时');
    expect(subagentTierLabel('persistent')).toBe('子智能体');
    expect(subagentRunStatusLabel('running')).toBe('运行中');
    expect(subagentRunStatusLabel('running', true)).toBe('等你批准');

    const approvals: SubagentPendingApproval[] = [
      {
        runId: 'run-2',
        parentSessionId: 'sess-main',
        agentName: '代码审查员',
        sessionId: 'sess-child-2',
        approvalId: 'appr-1',
        toolName: 'write_file',
        actionType: 'write',
        summary: '写入审查记录到 docs/review.md',
        consequence: '将新建或覆盖 docs/review.md',
        isProtectedPath: false,
        isCrossWorkspace: false,
        sendsToModel: false,
        requestedAt: '2026-11-22T01:02:10.000Z',
        expiresAt: '2026-11-22T01:12:10.000Z',
        state: 'pending',
        decision: null,
      },
    ];

    const html = textOf(
      renderToString(
        <SubagentCapsuleSection
          runs={[RUN_EPHEMERAL, RUN_PERSISTENT]}
          approvals={approvals}
          busy={null}
          approvalBusyId={null}
          onOpenSession={() => undefined}
          onStopRun={() => undefined}
          onMergeToTeam={() => undefined}
          onRespondApproval={() => undefined}
        />,
      ),
    );
    expect(html).toContain('子智能体（2）');
    expect(html).toContain('合入团队');
    expect(html).toContain('临时');
    expect(html).toContain('子智能体');
    expect(html).toContain('看会话');
    expect(html).toContain('停下');
    expect(html).toContain('升格');
    expect(html).toContain('等你批准');
    expect(html).toContain('批准');
    expect(html).toContain('拒绝');
  });

  it("工作台 'subagent-session' 页签渲染轻量单人子会话视图，绝不打开 4 标签团队重看板", () => {
    expect(WORKBENCH_TAB_KINDS).toContain('subagent-session');
    expect(TAB_KIND_META['subagent-session'].title).toBe('子智能体会话');

    const tab: WorkbenchTabState = {
      id: 'tab-sub-1',
      kind: 'subagent-session',
      pane: 'primary',
      title: '临时检索员',
      selectedFilePath: null,
      selectedTurnId: null,
      selectedSubagentRunId: RUN_EPHEMERAL.id,
      selectedSubagentSessionId: RUN_EPHEMERAL.childSessionId,
      dirty: false,
      ptyId: null,
      detachedWindowId: null,
      sessionId: 'sess-main',
    };

    const html = textOf(
      renderToString(
        <RightWorkbench
          sessionId="sess-main"
          workspaceRoot="F:/repo"
          sessionFileChanges={[]}
          themeMode="light"
          tabs={[tab]}
          activePrimaryTabId={tab.id}
          activeSecondaryTabId={null}
          splitOpen={false}
          isFullscreen={false}
          onAddTab={() => undefined}
          onSelectTab={() => undefined}
          onCloseTab={() => undefined}
          onToggleSplit={() => undefined}
          onToggleFullscreen={() => undefined}
          onCloseWorkbench={() => undefined}
          renderSubagentSession={() => (
            <SubagentSessionTabView
              run={RUN_EPHEMERAL}
              workspaceRoot="F:/repo"
              approvals={[]}
              onRefreshApprovals={() => undefined}
              onStopRun={() => undefined}
            />
          )}
        />,
      ),
    );
    expect(html).toContain('临时检索员');
    expect(html).toContain('临时');
    expect(html).toContain('升格为子智能体');
    expect(html).not.toContain('留言板');
    expect(html).not.toContain('关系图');
  });
});

describe('任务三：`@` 显式选单与 UsageBar 全量 token 对账', () => {
  it('detectAtMention 与 buildComposerMentionOptions 支持精确触发与过滤', () => {
    expect(detectAtMention('@')).toEqual({ query: '', matchLength: 1 });
    expect(detectAtMention('请让 @code')).toEqual({ query: 'code', matchLength: 5 });
    expect(detectAtMention('foo@bar.com')).toBeNull();

    const allOptions = buildComposerMentionOptions(PROFILES, '');
    expect(allOptions.map((o) => o.kind)).toEqual(['profile', 'profile', 'ephemeral', 'create']);

    const filtered = buildComposerMentionOptions(PROFILES, '审查');
    expect(filtered.some((o) => o.kind === 'profile' && o.slug === 'code-reviewer')).toBe(true);
    expect(filtered.some((o) => o.kind === 'profile' && o.slug === 'doc-writer')).toBe(false);

    expect(stepMentionIndex(0, 1, 4)).toBe(1);
    expect(stepMentionIndex(0, -1, 4)).toBe(3);

    const menuHtml = textOf(
      renderToString(
        <ComposerMentionMenu options={allOptions} activeIndex={0} onSelect={() => undefined} />,
      ),
    );
    expect(menuHtml).toContain('role="listbox"');
    expect(menuHtml).toContain('代码审查员');
    expect(menuHtml).toContain('@code-reviewer');
    expect(menuHtml).toContain('派临时子智能体（1）');
    expect(menuHtml).toContain('新建子智能体…');
  });

  it('UsageBar 将主会话 + 独立子智能体 + 非协调团队成员真实 token 统一加总且不去重复算 coordinator', () => {
    const usage: SessionUsageSummary = {
      sessionId: 'sess-main',
      total: {
        ...EMPTY_TOTALS,
        callCount: 2,
        inputTokens: 1000,
        cacheReadTokens: 400,
        outputTokens: 200,
        totalTokens: 1200,
        cacheHitRate: 0.4,
      },
      main: {
        ...EMPTY_TOTALS,
        callCount: 1,
        inputTokens: 800,
        cacheReadTokens: 300,
        outputTokens: 150,
        totalTokens: 950,
      },
      auxiliary: {
        ...EMPTY_TOTALS,
        callCount: 1,
        inputTokens: 200,
        cacheReadTokens: 100,
        outputTokens: 50,
        totalTokens: 250,
      },
      latestMainTokensPerSecond: 40,
      averageMainTokensPerSecond: 38,
      contextWindow: {
        modelId: 'deepseek-chat',
        providerId: 'prov-1',
        maxTokens: 64000,
        usedTokens: 1200,
        uncachedInputTokens: 600,
        cacheReadTokens: 400,
        utilizationRatio: 0.02,
      },
      byTurn: {},
    };

    const subagentItems: SubagentUsageItem[] = [
      {
        runId: 'run-1',
        childSessionId: 'sess-child-1',
        agentName: '临时检索员',
        tier: 'ephemeral',
        agentSlug: null,
        status: 'done',
        inputTokens: 500,
        uncachedInputTokens: 300,
        outputTokens: 100,
        cacheReadTokens: 200,
        totalTokens: 600,
      },
    ];
    const subagentSummary = summarizeSubagentUsage(subagentItems);
    expect(subagentSummary.totalTokens).toBe(600);

    const reconciled = summarizeAllTokenUsage({
      usage,
      subagents: {
        items: subagentItems,
        total: {
          ...EMPTY_TOTALS,
          totalTokens: 600,
          inputTokens: 500,
          cacheReadTokens: 200,
          outputTokens: 100,
        },
      },
      team: {
        title: '测试团队',
        totalUsage: { ...EMPTY_TOTALS, totalTokens: 1500 },
        memberUsage: [
          {
            memberId: 'coord',
            memberName: 'coordinator',
            role: 'coordinator',
            sessionId: 'sess-main',
            callCount: 2,
            inputTokens: 1000,
            uncachedInputTokens: 600,
            outputTokens: 200,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 1200,
          },
          {
            memberId: 'exec-1',
            memberName: 'exec-1',
            role: 'executor',
            sessionId: 'sess-exec-1',
            callCount: 1,
            inputTokens: 250,
            uncachedInputTokens: 200,
            outputTokens: 50,
            cacheReadTokens: 50,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 300,
          },
        ],
      },
    });

    // 1200 (主会话) + 600 (独立子智能体) + 300 (仅非协调成员，不重复计算 1200) = 2100
    expect(reconciled.mainSessionTokens).toBe(1200);
    expect(reconciled.subagentTokens).toBe(600);
    expect(reconciled.teamExtraTokens).toBe(300);
    expect(reconciled.grandTotalTokens).toBe(2100);

    const subagents = {
      items: subagentItems,
      total: {
        ...EMPTY_TOTALS,
        totalTokens: 600,
        inputTokens: 500,
        cacheReadTokens: 200,
        outputTokens: 100,
      },
    };
    const bar = mountReactTree(<UsageBar usage={usage} subagents={subagents} />);
    const forbiddenMoneyTerms = ['¥', '￥', '$', 'USD', '费用', '成本', '计价', '账单'];
    try {
      const [trigger] = findElements(bar.tree, (el) =>
        el.type === 'button' && el.props.title === '查看会话累计用量与各轮明细');
      expect(extractNodeText(trigger)).toContain('总量 1.8k');
      const usageDetails = () => findElements(bar.tree, (el) =>
        el.props['aria-label'] === '会话用量详情');
      expect(usageDetails()).toHaveLength(0);
      expect(trigger?.props.onClick).toBeTypeOf('function');
      (trigger!.props.onClick as (event: unknown) => void)({});
      bar.flush();
      const details = usageDetails();
      expect(details).toHaveLength(1);
      const detailText = extractNodeText(details[0]);
      expect(detailText).toContain('Token 总量1,800');
      expect(detailText).toContain('独立子智能体（1 个）600');
      for (const forbidden of forbiddenMoneyTerms) {
        expect(extractNodeText(bar.tree)).not.toContain(forbidden);
      }
    } finally {
      bar.unmount();
    }

    const panelHtml = textOf(
      renderToString(<SubagentUsagePanel subagents={subagents} />),
    );
    expect(panelHtml).toContain('子智能体用量');
    expect(panelHtml).toContain('临时检索员');
    expect(panelHtml).toContain('600');
    for (const forbidden of forbiddenMoneyTerms) {
      expect(panelHtml).not.toContain(forbidden);
    }
  });
});

describe('源码门禁：无硬编码 hex、无 Swarm、无金额词汇', () => {
  const SOURCES: Array<[string, string]> = [
    ['SubagentSettingsPane.tsx', subagentSettingsPaneSource],
    ['SubagentPromoteDraftCard.tsx', promoteCardSource],
    ['SubagentSessionTabView.tsx', subagentSessionTabSource],
    ['subagent-store.ts', subagentStoreSource],
    ['composer-mention.ts', composerMentionSource],
  ];

  it('所有新建文件不含硬编码 hex、Swarm 与费用词汇', () => {
    for (const [name, content] of SOURCES) {
      expect(content.charCodeAt(0), `${name} 含 UTF-8 BOM`).not.toBe(0xfeff);
      const codeOnly = stripComments(content);
      expect(codeOnly, `${name} 含硬编码 hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(codeOnly, `${name} 含 Swarm`).not.toMatch(/\bswarm\b/i);
    }
    const usageCode = stripComments(usageBarSource);
    for (const forbidden of ['¥', '￥', 'USD', '费用', '成本', '计价', '账单']) {
      expect(usageCode, `UsageBar 含 ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe('Wave 1 修复：标签洗净筛选与选人面板过滤清洗', () => {
  it('parseSubagentTagsInput 过滤空串、支持中文逗号去重；卡片露出标签并支持筛选', () => {
    expect(parseSubagentTagsInput('审查， 文档, , 审查, ')).toEqual(['审查', '文档']);
    expect(parseSubagentTagsInput('')).toEqual([]);

    const dirtyDraft = {
      ...newSubagentProfileDraft('global'),
      slug: 'clean-tag-agent',
      name: '干净子智能体',
      description: '职责',
      systemPrompt: 'prompt',
      tags: ['', '  审查 ', ''],
    };
    expect(draftToSaveSubagentProfileInput(dirtyDraft).tags).toEqual(['审查']);

    const taggedProfiles: SubagentProfile[] = [
      { ...PROFILES[0]!, assetId: 'ag-1', tags: ['审查', '安全'] },
      { ...PROFILES[1]!, assetId: 'ag-2', tags: ['文档'] },
    ];
    expect(collectProfileTags(taggedProfiles)).toEqual(['审查', '安全', '文档']);
    expect(filterProfilesByTag(taggedProfiles, '审查').map((p) => p.slug)).toEqual(['code-reviewer']);

    const html = textOf(
      renderToString(
        <SubagentSettingsPane
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          workspaceRoot="F:/repo"
          initialProfiles={taggedProfiles}
          initialScopeFilter={{ mode: 'projects', projectIds: [] }}
        />,
      ),
    );
    expect(html).toContain('#审查');
    expect(html).toContain('按标签筛选子智能体');
  });

  it('CollaborationPicker 排除无 Key 云供应商保留本机与 defaultModelId，并清洗临时成员名空格/@/#', () => {
    const providers: ProviderConfigPublic[] = [
      PROVIDERS[0]!,
      {
        id: 'cloud-nokey',
        name: '无Key云端',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModelId: 'cloud-m',
        models: ['cloud-m'],
        hasApiKey: false,
        updatedAt: '2026-11-22T00:00:00.000Z',
      },
      {
        id: 'local-ollama',
        name: '本地Ollama',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        defaultModelId: 'qwen3',
        models: [],
        hasApiKey: false,
        updatedAt: '2026-11-22T00:00:00.000Z',
      },
    ];
    const opts = buildPickerModelOptions(providers);
    expect(opts.map((o) => `${o.provider.id}:${o.modelId}`)).toEqual([
      'prov-1:deepseek-chat',
      'local-ollama:qwen3',
    ]);

    const seats = buildTempRosterMembers(
      [{ ...PROFILES[0]!, name: '代码 审查 @1', assetId: 'ag-1' }],
      ['ag-1'],
    );
    expect(seats[0]?.name).toBe('代码-审查-1');
    expect(seats[0]?.role).toBe('verifier');
  });
});

describe('工具结果信封解包（真机 P1 回归）', () => {
  it('parseSubagentToolResult 解包运行时 {phase:result,output} 信封且渲染结果卡与看会话入口', () => {
    const envelopeJson = JSON.stringify({
      phase: 'result',
      stepIndex: 0,
      toolName: 'subagent',
      input: { action: 'run', task: 'SUBAGENT_CHILD_PING', agentSlug: 'tag-specialist' },
      output: {
        ok: true,
        runId: 'subrun_1',
        childSessionId: 'sess_c1',
        tier: 'persistent',
        agentSlug: 'tag-specialist',
        agentName: '标签排查子智能体',
        status: 'done',
        output: 'CHILD_OK model=mock-a',
        suggestPromote: false,
      },
      isError: false,
    });

    const parsed = parseSubagentToolResult(envelopeJson);
    expect(parsed).not.toBeNull();
    expect(parsed?.runId).toBe('subrun_1');
    expect(parsed?.childSessionId).toBe('sess_c1');
    expect(parsed?.agentName).toBe('标签排查子智能体');
    expect(parsed?.tier).toBe('persistent');
    expect(parsed?.status).toBe('done');
    expect(parsed?.output).toBe('CHILD_OK model=mock-a');

    expect(
      parseSubagentToolResult(
        JSON.stringify({
          phase: 'call',
          stepIndex: 0,
          toolName: 'subagent',
          input: { action: 'run', task: 'ping', agentSlug: 'tag-specialist' },
        }),
      ),
    ).toBeNull();

    expect(
      parseSubagentToolResult(
        JSON.stringify({
          phase: 'result',
          stepIndex: 0,
          toolName: 'subagent',
          input: { action: 'list' },
          output: { ok: true, profiles: [] },
        }),
      ),
    ).toBeNull();

    const msg: Message = {
      id: 'msg-sub-1',
      sessionId: 'sess-main',
      turnId: 'turn-1',
      seq: 2,
      role: 'tool',
      content: envelopeJson,
      reasoning: null,
      reasoningVisible: false,
      toolCallId: 'call-1',
      toolName: 'subagent',
      status: 'completed',
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:01.000Z',
    };
    const cardMarkup = renderToString(
      <SubagentToolResultCard message={msg} onOpenSession={() => undefined} />,
    );
    expect(cardMarkup).toContain('data-subagent-result-card="subrun_1"');
    expect(cardMarkup).toContain('看会话');
    expect(cardMarkup).toContain('标签排查子智能体');
  });
});

describe('F13/F14/F15：设置页子智能体与团队导航重构与去门槛', () => {
  const BUILTIN_PROFILES: SubagentProfile[] = [
    {
      ...PROFILES[0]!,
      slug: 'builtin-architect',
      name: '内置架构师',
      description: '内置预设架构分析子智能体',
      builtin: true,
      assetId: 'builtin:architect',
    },
    {
      ...PROFILES[1]!,
      slug: 'builtin-qa',
      name: '内置测试官',
      description: '内置预设测试验收子智能体',
      builtin: true,
      assetId: 'builtin:qa',
    },
  ];

  const TEAM_TEMPLATES: TeamTemplate[] = [
    {
      id: 'tpl-custom-1',
      name: '我的前端攻坚队',
      builtin: false,
      defaultReadonly: false,
      archivedAt: null,
      createdAt: '2026-11-22T00:00:00.000Z',
      members: [
        {
          name: '前端主程',
          role: 'executor',
          profileId: null,
          duty: '负责前端页面',
          modelId: null,
          enableWrite: true,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'inherit',
          brief: null,
        },
      ],
    },
    {
      id: 'tpl-builtin-1',
      name: '内置全栈预设队',
      builtin: true,
      defaultReadonly: false,
      archivedAt: null,
      createdAt: '2026-11-22T00:00:00.000Z',
      members: [],
    },
    {
      id: 'tpl-builtin-2',
      name: '内置只读审计队',
      builtin: true,
      defaultReadonly: true,
      archivedAt: null,
      createdAt: '2026-11-22T00:00:00.000Z',
      members: [],
    },
  ];

  it('F13：SubagentSettingsPane 与 TeamSettingsPane 进入编辑态时渲染顶部返回钻取子页，不压在列表底部', () => {
    const subEditorHtml = textOf(
      renderToString(
        <SubagentSettingsPane
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          workspaceRoot="F:/repo"
          initialProfiles={[...PROFILES, ...BUILTIN_PROFILES]}
          initialEditorDraft={newSubagentProfileDraft('global')}
        />,
      ),
    );
    expect(subEditorHtml).toContain('返回子智能体');
    expect(subEditorHtml).toContain('新建子智能体');
    expect(subEditorHtml).toContain('子智能体名称');
    expect(subEditorHtml).toContain('一句话职责');
    expect(subEditorHtml).toContain('角色指令（选填）');
    expect(subEditorHtml).toContain('高级设置');
    // 高级设置默认折叠，不露出英文标识输入框
    expect(subEditorHtml).not.toContain('英文标识（选填）');
    // 列表页卡片与内置预设不出现在编辑子页下方
    expect(subEditorHtml).not.toContain('代码审查员');
    expect(subEditorHtml).not.toContain('内置预设');

    const teamEditorHtml = textOf(
      renderToString(
        <TeamSettingsPane
          providers={PROVIDERS}
          initialTemplates={TEAM_TEMPLATES}
          initialEditorOpen
        />,
      ),
    );
    expect(teamEditorHtml).toContain('返回团队');
    expect(teamEditorHtml).toContain('新建团队模板');
    expect(teamEditorHtml).toContain('模板名');
    expect(teamEditorHtml).not.toContain('我的前端攻坚队');
    expect(teamEditorHtml).not.toContain('系统成员');
    expect(teamEditorHtml).not.toContain('历史团队与用量');
  });

  it('F14：SubagentSettingsPane 与 TeamSettingsPane 自建条目置顶展示，内置预设默认收起可展开', () => {
    const subListHtml = textOf(
      renderToString(
        <SubagentSettingsPane
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          workspaceRoot="F:/repo"
          initialProfiles={[...BUILTIN_PROFILES, ...PROFILES]}
        />,
      ),
    );
    expect(subListHtml).toContain('文档整理员');
    expect(subListHtml).toContain('内置预设（2）');
    expect(subListHtml).toContain('aria-expanded="false"');
    expect(subListHtml).not.toContain('内置架构师');
    expect(subListHtml).not.toContain('内置测试官');

    const teamListHtml = textOf(
      renderToString(
        <TeamSettingsPane
          providers={PROVIDERS}
          initialTemplates={TEAM_TEMPLATES}
        />,
      ),
    );
    expect(teamListHtml).toContain('我的前端攻坚队');
    expect(teamListHtml).toContain('内置预设（2）');
    expect(teamListHtml).toContain('aria-expanded="false"');
    expect(teamListHtml).not.toContain('内置全栈预设队');
    expect(teamListHtml).not.toContain('内置只读审计队');
  });

  it('F15：纯中文名留空英文标识与角色指令可直接通过校验并生成无冲突合法入参，UI 无裸 slug/System Prompt', () => {
    const draft = {
      ...newSubagentProfileDraft('global'),
      name: '代码巡检员',
      description: '只读巡检代码质量与潜在边界问题',
      slug: '',
      systemPrompt: '',
    };
    expect(validateSubagentProfileDraft(draft, PROFILES, true)).toBeNull();

    const generatedSlug = resolveSubagentSlug(draft, PROFILES);
    expect(generatedSlug).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);

    // 冲突避让：若已存在同标识，自动追加后缀
    const conflictingExisting: SubagentProfile[] = [
      ...PROFILES,
      { ...PROFILES[0]!, slug: generatedSlug, scope: 'global', assetId: 'ag-conflict' },
    ];
    const dedupedSlug = resolveSubagentSlug(draft, conflictingExisting);
    expect(dedupedSlug).toBe(`${generatedSlug}-2`);

    const saveInput = draftToSaveSubagentProfileInput(draft, 'F:/repo', PROFILES);
    expect(saveInput.slug).toBe(generatedSlug);
    expect(saveInput.systemPrompt).toContain('代码巡检员');
    expect(saveInput.systemPrompt).toContain('禁止修改文件');

    const codeOnly = stripComments(subagentSettingsPaneSource);
    expect(codeOnly).not.toContain('System Prompt');
    expect(codeOnly).not.toContain('slug 不能为空');
    expect(codeOnly).not.toContain('已存在 slug');
    expect(codeOnly).not.toContain('aria-label="子智能体 slug"');
  });

  it('#12：项目级只读子智能体 @issue-investigator 在全局与按项目多选模式下均可被「只读」命中且被「实现」排除', () => {
    const projects = [
      { id: 'proj-a', name: '项目A', rootPath: 'F:/repo-a', createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z' },
      { id: 'proj-b', name: '项目B', rootPath: 'F:/repo-b', createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z' },
    ];
    const issueInvestigator: SubagentProfile = {
      ...PROFILES[0]!,
      slug: 'issue-investigator',
      name: '问题排查员',
      description: '只读定位项目缺陷与调用链',
      scope: 'project',
      filePath: 'F:/repo-a/.jiushililu/agents/issue-investigator.md',
      assetScope: { kind: 'projects', projectIds: ['proj-a'] },
      enableWrite: false,
    };
    const writerAgent: SubagentProfile = {
      ...PROFILES[0]!,
      slug: 'feature-implementer',
      name: '功能实现员',
      description: '负责编码修改与测试',
      scope: 'project',
      filePath: 'F:/repo-a/.jiushililu/agents/feature-implementer.md',
      assetScope: { kind: 'projects', projectIds: ['proj-a'] },
      enableWrite: true,
    };
    const pool = [issueInvestigator, writerAgent];

    // U11：全局模式严格排除项目专属 @issue-investigator
    const globalReadonly = filterSubagentProfiles(pool, {
      scopeFilter: { mode: 'global', projectIds: [] },
      writeFilter: 'readonly',
      projects,
    });
    expect(globalReadonly.map((p) => p.slug)).toEqual([]);

    const projectReadonly = filterSubagentProfiles(pool, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-a'] },
      writeFilter: 'readonly',
      projects,
    });
    expect(projectReadonly.map((p) => p.slug)).toEqual(['issue-investigator']);

    const multiProjectReadonly = filterSubagentProfiles(pool, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-a', 'proj-b'] },
      writeFilter: 'readonly',
      projects,
    });
    expect(multiProjectReadonly.map((p) => p.slug)).toEqual(['issue-investigator']);

    const projectWritable = filterSubagentProfiles(pool, {
      scopeFilter: { mode: 'projects', projectIds: ['proj-a'] },
      writeFilter: 'writable',
      projects,
    });
    expect(projectWritable.map((p) => p.slug)).toEqual(['feature-implementer']);

    const listHtml = textOf(
      renderToString(
        <SubagentSettingsPane
          settings={DEFAULT_HOST_APP_SETTINGS}
          onUpdateSettings={async () => true}
          providers={PROVIDERS}
          workspaceRoot="F:/repo-a"
          initialProfiles={pool}
        />,
      ),
    );
    expect(listHtml).toContain('全部范围');
    expect(listHtml).toContain('只读');
    expect(listHtml).toContain('实现');
    expect(listHtml).not.toContain('仅全局');
  });
});
