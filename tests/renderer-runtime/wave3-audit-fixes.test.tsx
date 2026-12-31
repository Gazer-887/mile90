import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeUnmounts,
  extractNodeText,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import packageLockRaw from '../../package-lock.json?raw';
import { BrowserSettingsPane } from '../../src/renderer/src/components/settings/BrowserSettingsPane';
import { MasterDetailLayout } from '../../src/renderer/src/components/settings/MasterDetailLayout';
import { MemorySettingsPane } from '../../src/renderer/src/components/settings/MemorySettingsPane';
import { ModelSettingsPane } from '../../src/renderer/src/components/settings/ModelSettingsPane';
import { ScheduledTasksPane } from '../../src/renderer/src/components/settings/ScheduledTasksPane';
import { SubagentToolResultCard } from '../../src/renderer/src/components/chat/TimelineList';
import { UsageOverviewTab } from '../../src/renderer/src/components/settings/usage/UsageOverviewTab';
import { subagentRunDisplayName } from '../../src/renderer/src/components/chat/subagent-store';
import type {
  MemoryEntry,
  Message,
  PagedResult,
  PersonalScheduleOverview,
  PersonalScheduleTask,
  Project,
  ProviderConfigPublic,
} from '../../src/shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS, type UsageStatsOverview } from '../../src/shared/desktop';
import { setActiveLocale, t } from '../../src/shared/i18n/index.js';
import type { UsageOverviewResult } from '../../src/shared/usage-analytics';

afterEach(() => {
  vi.unstubAllGlobals();
  setActiveLocale('zh-CN');
});

function makeProvider(): ProviderConfigPublic {
  return {
    id: 'prov_1',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModelId: 'deepseek-chat',
    models: ['deepseek-chat'],
    hasApiKey: true,
    updatedAt: '2026-12-07T00:00:00.000Z',
  };
}

function makeTask(id: string, name: string, prompt: string): PersonalScheduleTask {
  return {
    id,
    name,
    enabled: true,
    prompt,
    projectId: null,
    workspaceRoot: 'F:\\Work\\Demo',
    permissionMode: 'ask',
    providerId: 'prov_1',
    modelId: 'deepseek-chat',
    schedule: { kind: 'daily', timeOfDay: '09:00', daysOfWeek: [] },
    nextRunAt: '2026-12-08T01:00:00.000Z',
    lastRunAt: null,
    lastStatus: 'idle',
    lastError: null,
    lastSessionId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function makeMemoryEntry(id: string, projectId: string, layer: 'fact' | 'episodic', title: string): MemoryEntry {
  return {
    id,
    projectId,
    scope: 'project',
    layer,
    title,
    summary: `${title} 摘要`,
    body: `${title} 详细正文`,
    triggerCondition: '测试条件',
    tags: ['wave3'],
    touchedFiles: [],
    emotion: layer === 'episodic' ? '专注' : null,
    intensity: layer === 'episodic' ? 3 : null,
    occurredOn: layer === 'episodic' ? '2026-12-06' : null,
    quoteAnchor: null,
    confidence: 0.9,
    sourceSessionId: 'sess_1',
    sourceTurnId: 'turn_1',
    sourceSnippet: null,
    sourceMissing: false,
    revokedAt: null,
    supersededById: null,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    importance: 3,
    accessCount: 1,
    lastAccessedAt: null,
    pinned: false,
  } as unknown as MemoryEntry;
}

describe('Wave 3 审稿 11 项缺陷回归（S1-S2, F1-F9）', () => {
  it('S1 + F1: MasterDetailLayout 只渲染一个新建按钮，且点击新建/路由组新建立即切入窄窗详情', () => {
    setActiveLocale('zh-CN');
    const createCalls: number[] = [];
    const mounted = mountReactTree(
      <MasterDetailLayout
        listLabel="测试清单"
        searchPlaceholder="搜索"
        items={[{ id: 'a', label: '条目A' }]}
        selectedId="a"
        onSelect={() => undefined}
        createAction={{ label: '新建测试项', onClick: () => createCalls.push(1) }}
        renderDetail={(id) => <div>详情:{id}</div>}
      />,
    );
    activeUnmounts.push(mounted.unmount);

    const createButtons = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes('新建测试项'),
    );
    expect(createButtons).toHaveLength(1);

    const rootBefore = findElements(mounted.tree, (el) => el.props['data-master-detail'] !== undefined)[0]!;
    expect(rootBefore.props['data-narrow-detail']).toBe('false');

    (createButtons[0]!.props.onClick as () => void)();
    mounted.flush();
    expect(createCalls).toEqual([1]);

    const rootAfter = findElements(mounted.tree, (el) => el.props['data-master-detail'] !== undefined)[0]!;
    expect(rootAfter.props['data-narrow-detail']).toBe('true');

    // ModelSettingsPane 行内「新建路由组」同样必须把窄窗切入详情并在点返回时退出
    const modelMounted = mountReactTree(
      <ModelSettingsPane
        providers={[makeProvider()]}
        modelMetadata={[]}
        settings={{ ...DEFAULT_HOST_APP_SETTINGS, modelRouteGroups: [] }}
        onSaveRouteGroups={async () => true}
        onSetDefaultModel={async () => true}
        onRefreshProviders={async () => undefined}
        onRefreshModels={async () => undefined}
      />,
    );
    activeUnmounts.push(modelMounted.unmount);

    const routeCreateBtn = findElements(
      modelMounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes(t('settings.b.modelSettingsPane.newRouteGroup')),
    )[0];
    expect(routeCreateBtn).toBeDefined();
    (routeCreateBtn!.props.onClick as () => void)();
    modelMounted.flush();

    const modelRoot = findElements(modelMounted.tree, (el) => el.props['data-master-detail'] !== undefined)[0]!;
    expect(modelRoot.props['data-narrow-detail']).toBe('true');

    const backBtn = findElements(
      modelMounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes(t('settings.a.masterDetail.backToList')),
    )[0];
    expect(backBtn).toBeDefined();
    (backBtn!.props.onClick as () => void)();
    modelMounted.flush();
    const modelRootAfterBack = findElements(modelMounted.tree, (el) => el.props['data-master-detail'] !== undefined)[0]!;
    expect(modelRootAfterBack.props['data-narrow-detail']).toBe('false');
  });

  it('S2: BrowserSettingsPane 标题下方不渲染解释性副标题', () => {
    setActiveLocale('zh-CN');
    const html = renderToString(
      <BrowserSettingsPane settings={DEFAULT_HOST_APP_SETTINGS} onUpdateSettings={async () => true} />,
    );
    expect(html).toContain(t('settings.a.browser.title'));
    expect(html).not.toContain(t('settings.a.browser.subtitle'));
  });

  it('F2 + F3: ScheduledTasksPane 卡片点击与回车切入窄窗详情，搜索同步过滤任务卡片', () => {
    setActiveLocale('zh-CN');
    const initialOverview: PersonalScheduleOverview = {
      tasks: [
        makeTask('task_1', '日报汇总', '总结今日提交'),
        makeTask('task_2', '代码巡检', '扫描构建与测试'),
      ],
      runs: [],
    };
    const mounted = mountReactTree(
      <ScheduledTasksPane
        initialOverview={initialOverview}
        projects={[]}
        providers={[makeProvider()]}
        defaultWorkspaceRoot="F:\\Work\\Demo"
        defaultPermissionMode="ask"
      />,
    );
    activeUnmounts.push(mounted.unmount);

    const cards = findElements(mounted.tree, (el) => el.props['data-schedule-task-card'] !== undefined);
    expect(cards).toHaveLength(2);
    const rootBefore = findElements(mounted.tree, (el) => el.props['data-master-detail'] !== undefined)[0]!;
    expect(rootBefore.props['data-narrow-detail']).toBe('false');

    // Click card 2 -> detail switches & narrow detail opens
    (cards[1]!.props.onClick as () => void)();
    mounted.flush();
    const rootAfterClick = findElements(mounted.tree, (el) => el.props['data-master-detail'] !== undefined)[0]!;
    expect(rootAfterClick.props['data-narrow-detail']).toBe('true');
    expect(extractNodeText(mounted.tree)).toContain('扫描构建与测试');

    // Enter key on card 1 -> selects task 1 and keeps narrow detail open
    const cardsAgain = findElements(mounted.tree, (el) => el.props['data-schedule-task-card'] !== undefined);
    (cardsAgain[0]!.props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void)({
      key: 'Enter',
      preventDefault: () => undefined,
    });
    mounted.flush();
    expect(extractNodeText(mounted.tree)).toContain('总结今日提交');

    // F3: Search query filters visible cards
    const searchInput = findElements(
      mounted.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    )[0];
    expect(searchInput).toBeDefined();

    (searchInput!.props.onChange as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: '巡检' },
    });
    mounted.flush();
    const matchedCards = findElements(mounted.tree, (el) => el.props['data-schedule-task-card'] !== undefined);
    expect(matchedCards).toHaveLength(1);
    expect(matchedCards[0]!.props['data-schedule-task-id']).toBe('task_2');

    // Zero-match query hides all cards and shows single noResults empty state
    (searchInput!.props.onChange as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: '完全不存在的任务' },
    });
    mounted.flush();
    const zeroCards = findElements(mounted.tree, (el) => el.props['data-schedule-task-card'] !== undefined);
    expect(zeroCards).toHaveLength(0);
    expect(extractNodeText(mounted.tree)).toContain(t('settings.a.masterDetail.noResults'));
  });

  it('F4 + F5 + F6: 记忆页加载保留搜索框聚焦输入、切项目清空勾选、经历末页撤空回跳上一页', async () => {
    setActiveLocale('zh-CN');
    const projects: Project[] = [
      { id: 'proj_a', name: '项目A', rootPath: 'F:\\Work\\A', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'proj_b', name: '项目B', rootPath: 'F:\\Work\\B', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];

    const factA = makeMemoryEntry('fact_a1', 'proj_a', 'fact', '项目A规范');
    const factB = makeMemoryEntry('fact_b1', 'proj_b', 'fact', '项目B规范');
    const ep1 = makeMemoryEntry('ep_1', 'proj_a', 'episodic', '第一页经历');

    const revokeCalls: string[] = [];
    let pendingFactsResolve: ((val: PagedResult<MemoryEntry>) => void) | null = null;
    const episodePagesRequested: number[] = [];

    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout,
      jiushililu: {
        memoryListProfiles: async () => ({ items: [], total: 0, page: 1, pageSize: 10 }),
        memoryGetStatus: async () => ({
          revokedCount: 0,
          supersededCount: 0,
          dreamRunning: false,
          lastDreamAt: null,
          lastReflectAt: null,
        }),
        memoryGetConfig: async () => ({
          dreamEnabled: false,
          dreamIdleMinutes: 30,
          reflectEnabled: true,
        }),
        memoryListHandoffs: async () => [],
        memoryListJournal: async () => [],
        memoryListEntries: async (input?: {
          layer?: string;
          layers?: string[];
          projectId?: string | null;
          query?: string;
          page?: number;
          pageSize?: number;
        }): Promise<PagedResult<MemoryEntry>> => {
          const isEpisode =
            input?.layer === 'episode' ||
            input?.layer === 'episodic' ||
            input?.layers?.includes('episode') ||
            input?.layers?.includes('episodic');
          if (isEpisode) {
            const page = input?.page ?? 1;
            episodePagesRequested.push(page);
            if (page === 2) {
              return { items: [], total: 6, page: 2, pageSize: 6 };
            }
            const hasVisitedPage2 = episodePagesRequested.includes(2);
            return { items: [ep1], total: hasVisitedPage2 ? 6 : 7, page: 1, pageSize: 6 };
          }
          if (input?.query === '延迟查询') {
            return new Promise((resolve) => {
              pendingFactsResolve = resolve;
            });
          }
          if (input?.projectId === 'proj_b') {
            return { items: [factB], total: 1, page: 1, pageSize: 6 };
          }
          return { items: [factA], total: 1, page: 1, pageSize: 6 };
        },
        memoryRevokeEntry: async (input: { id: string }) => {
          revokeCalls.push(input.id);
          return { revokedIds: [input.id], cascadedIds: [], skippedCount: 0 };
        },
      },
    });

    const mounted = mountReactTree(
      <MemorySettingsPane
        projects={projects}
        activeProjectId="proj_a"
        activeSessionId="sess_1"
      />,
    );
    activeUnmounts.push(mounted.unmount);
    await mounted.settle();

    // F5: Check project A item, switch to project B, check project B item, batch revoke -> ONLY proj_b revoked
    const selectProjectScope = async (projectName: string) => {
      const trigger = findElements(
        mounted.tree,
        (el) =>
          el.type === 'button' &&
          el.props['aria-label'] === t('settings.b.memorySettingsPane.filterMemoryByScopeAndProject'),
      )[0];
      expect(trigger).toBeDefined();
      (trigger!.props.onClick as () => void)();
      mounted.flush();
      const menuItem = findElements(
        mounted.tree,
        (el) =>
          el.type === 'button' &&
          el.props.role === 'menuitem' &&
          extractNodeText(el).includes(projectName),
      )[0];
      expect(menuItem).toBeDefined();
      (menuItem!.props.onClick as () => void)();
      await mounted.settle();
    };

    await selectProjectScope('项目A');

    const checkboxA = findElements(
      mounted.tree,
      (el) => el.type === 'input' && el.props.type === 'checkbox' && String(el.props['aria-label'] ?? '').includes('项目A规范'),
    )[0];
    expect(checkboxA).toBeDefined();
    (checkboxA!.props.onChange as () => void)();
    mounted.flush();

    await selectProjectScope('项目B');

    // Switching projects must clear prior selection automatically
    expect(
      findElements(
        mounted.tree,
        (el) => el.type === 'button' && extractNodeText(el).includes(t('settings.b.memorySettingsPane.batchRevokeSelected')),
      ),
    ).toHaveLength(0);

    const checkboxB = findElements(
      mounted.tree,
      (el) => el.type === 'input' && el.props.type === 'checkbox' && String(el.props['aria-label'] ?? '').includes('项目B规范'),
    )[0];
    expect(checkboxB).toBeDefined();
    (checkboxB!.props.onChange as () => void)();
    mounted.flush();

    const batchTrigger = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes(t('settings.b.memorySettingsPane.batchRevokeSelected')),
    )[0];
    expect(batchTrigger).toBeDefined();
    (batchTrigger!.props.onClick as () => void)();
    mounted.flush();

    const confirmBtn = findElements(
      mounted.tree,
      (el) => el.type === 'button' && extractNodeText(el) === t('settings.b.memorySettingsPane.batchRevokeConfirm'),
    )[0];
    expect(confirmBtn).toBeDefined();
    await (confirmBtn!.props.onClick as () => Promise<void>)();
    await mounted.settle();
    expect(revokeCalls).toEqual(['fact_b1']);

    // F4: Triggering remote search keeps search <input> mounted with value during loading
    const factSearchInput = findElements(
      mounted.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    )[0]!;
    (factSearchInput.props.onChange as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: '延迟查询' },
    });
    mounted.flush();

    const searchInputsWhileLoading = findElements(
      mounted.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    );
    expect(searchInputsWhileLoading.length).toBeGreaterThan(0);
    expect(searchInputsWhileLoading[0]!.props.value).toBe('延迟查询');
    pendingFactsResolve!({ items: [factB], total: 1, page: 1, pageSize: 6 });
    await mounted.settle();

    // F6: Navigating to page 2 when only page 1 remains re-fetches page 1 with items instead of leaving empty page 2
    const experienceTab = findElements(
      mounted.tree,
      (el) => el.props.role === 'tab' && extractNodeText(el).includes(t('settings.c.memory.tab.experience')),
    )[0]!;
    (experienceTab.props.onClick as () => void)();
    await mounted.settle();

    // Clear query so ep_1 loads on page 1 (total 7 -> 2 pages), then click page 2 (empty -> safePage=1 auto-refetch)
    const epSearch = findElements(mounted.tree, (el) => el.type === 'input' && el.props.type === 'search')[1]!;
    (epSearch.props.onChange as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: '' },
    });
    await mounted.settle();

    const pagerGroup = findElements(
      mounted.tree,
      (el) =>
        el.type === 'div' &&
        extractNodeText(el).includes(t('settings.b.personalProfileSettingsPane.previousPage')) &&
        extractNodeText(el).includes('2'),
    ).at(-1);
    expect(pagerGroup).toBeDefined();
    const page2Btn = findElements(
      pagerGroup!,
      (el) => el.type === 'button' && extractNodeText(el) === '2',
    )[0];
    expect(page2Btn).toBeDefined();
    (page2Btn!.props.onClick as () => void)();
    await mounted.settle();

    const lastPage2Idx = episodePagesRequested.lastIndexOf(2);
    expect(lastPage2Idx).toBeGreaterThanOrEqual(0);
    expect(episodePagesRequested.slice(lastPage2Idx)).toEqual([2, 1]);
    expect(extractNodeText(mounted.tree)).toContain('第一页经历');
  });

  it('F7: UsageOverviewTab 在筛选状态下不混用全局分模型趋势，且热力图明确标出全局范围', () => {
    setActiveLocale('zh-CN');
    const scopedOverview: UsageOverviewResult = {
      generatedAt: '2026-12-07T00:00:00.000Z',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-07T00:00:00.000Z',
      totalCalls: 1,
      completedCalls: 1,
      failedCalls: 0,
      failureRate: 0,
      inputTokens: 100,
      uncachedInputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 150,
      weightedTokensPerSecond: 30,
      reasoningIncludedNote: true,
      approxTtftMs: 200,
      reasoningTaxRatio: 0,
      cacheHitRate: 0,
      estimatedCacheSavingsUsd: 0,
      estimatedTotalCostUsd: 0.01,
      isEstimated: true,
      dailySeries: [
        {
          date: '2026-12-06',
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
          estimatedCostUsd: 0.01,
          calls: 1,
        },
      ],
      modelLeaderboard: [],
      cacheHitDropAlerts: [],
    };
    const globalLegacy: UsageStatsOverview = {
      rangeDays: 7,
      totalRequests: 20,
      totalInputTokens: 500_000,
      totalOutputTokens: 499_999,
      totalCachedTokens: 0,
      estimatedCostUsd: 10,
      activeSessions: 2,
      avgLatencyMs: 500,
      topModels: [],
      heatmapDays: [],
      trendSeries: [
        {
          key: 'anthropic/other-project-claude',
          modelId: 'other-project-claude',
          providerId: 'anthropic',
          totalTokens: 999_999,
          points: [
            {
              date: '2026-12-06',
              totalTokens: 999_999,
            },
          ],
        },
      ],
    } as unknown as UsageStatsOverview;

    // Premise calibration: unscoped view uses trendSeries and renders other-project-claude
    const unscopedHtml = renderToString(
      <UsageOverviewTab
        overview={scopedOverview}
        activityOverview={globalLegacy}
        hasScopedFilter={false}
        quotaWindows={[]}
        privacyMaskEnabled={false}
        monthlyBudget={{ amount: null, currency: 'USD' }}
        onDrillDown={() => undefined}
        onOpenQuotaRules={() => undefined}
      />,
    );
    expect(unscopedHtml).toContain('other-project-claude');

    // Scoped view MUST drop global trendSeries so other projects' tokens do not pollute project bars
    const scopedHtml = renderToString(
      <UsageOverviewTab
        overview={scopedOverview}
        activityOverview={globalLegacy}
        hasScopedFilter
        quotaWindows={[]}
        privacyMaskEnabled={false}
        monthlyBudget={{ amount: null, currency: 'USD' }}
        onDrillDown={() => undefined}
        onOpenQuotaRules={() => undefined}
      />,
    );
    expect(scopedHtml).not.toContain('other-project-claude');
    expect(scopedHtml).toContain('data-usage-heatmap-scope="global"');
    expect(scopedHtml).toContain(t('settings.a.usageV2.heatmap.globalScope'));

    // F7 R2: When scoped overview carries dailyModelSeries, scoped chart keeps per-model stacking
    const scopedWithModelsHtml = renderToString(
      <UsageOverviewTab
        overview={{
          ...scopedOverview,
          dailyModelSeries: [
            {
              key: 'deepseek/scoped-chat',
              providerId: 'deepseek',
              modelId: 'scoped-chat',
              totalTokens: 100,
              points: [{ date: '2026-12-06', totalTokens: 100 }],
            },
            {
              key: 'deepseek/scoped-reasoner',
              providerId: 'deepseek',
              modelId: 'scoped-reasoner',
              totalTokens: 50,
              points: [{ date: '2026-12-06', totalTokens: 50 }],
            },
          ],
        }}
        activityOverview={globalLegacy}
        hasScopedFilter
        quotaWindows={[]}
        privacyMaskEnabled={false}
        monthlyBudget={{ amount: null, currency: 'USD' }}
        onDrillDown={() => undefined}
        onOpenQuotaRules={() => undefined}
      />,
    );
    expect(scopedWithModelsHtml).toContain('deepseek/scoped-chat');
    expect(scopedWithModelsHtml).toContain('deepseek/scoped-reasoner');
    expect(scopedWithModelsHtml).not.toContain('other-project-claude');
    expect(scopedWithModelsHtml).not.toContain(t('settings.a.usageV2.legend.input'));
  });

  it('F8 + F9: package-lock.json 根版本为 1.0.0 且临时子智能体文案不再残余旧称（兼顾历史记录兼容与结果卡）', () => {
    setActiveLocale('zh-CN');
    const lock = JSON.parse(packageLockRaw) as {
      version?: string;
      packages?: Record<string, { version?: string }>;
    };
    expect(lock.version).toBe('1.0.0');
    expect(lock.packages?.['']?.version).toBe('1.0.0');
    expect(t('chat.composerTempAgent')).toBe('临时子智能体');

    expect(
      subagentRunDisplayName({ tier: 'ephemeral', agentSlug: null, agentName: '临时子智能体' }),
    ).toBe('临时子智能体');
    expect(
      subagentRunDisplayName({ tier: 'ephemeral', agentSlug: null, agentName: '临时子代理' }),
    ).toBe('临时子智能体');
    expect(
      subagentRunDisplayName({ tier: 'ephemeral', agentSlug: null, agentName: '临时检索员' }),
    ).toBe('临时检索员');

    const legacyResultMsg: Message = {
      id: 'msg-sub-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      seq: 1,
      role: 'tool',
      content: JSON.stringify({
        phase: 'result',
        toolName: 'subagent',
        output: { runId: 'run-legacy-1', tier: 'ephemeral', agentSlug: null, agentName: '临时子代理', output: 'done' },
      }),
      reasoning: null,
      reasoningVisible: false,
      toolName: 'subagent',
      toolCallId: 'call-sub-1',
      status: 'completed',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    };
    const zhCardHtml = renderToString(<SubagentToolResultCard message={legacyResultMsg} />);
    expect(zhCardHtml).toContain('临时子智能体');
    expect(zhCardHtml).not.toContain('临时子代理');

    setActiveLocale('en-US');
    expect(
      subagentRunDisplayName({ tier: 'ephemeral', agentSlug: null, agentName: '临时子智能体' }),
    ).toBe('Temporary subagent');
    expect(
      subagentRunDisplayName({ tier: 'ephemeral', agentSlug: null, agentName: '临时子代理' }),
    ).toBe('Temporary subagent');
    expect(
      subagentRunDisplayName({ tier: 'ephemeral', agentSlug: null, agentName: '临时检索员' }),
    ).toBe('临时检索员');
    const enCardHtml = renderToString(<SubagentToolResultCard message={legacyResultMsg} />);
    expect(enCardHtml).toContain('Temporary subagent');
  });
});
