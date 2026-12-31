import type React from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('radix-ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    Popover: {
      Root: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
      Trigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
      Portal: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
      Content: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    },
  };
});
import type { Project, ProviderConfigPublic } from '../../src/shared/contracts.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop.js';
import type {
  ContextHealthItem,
  QuotaWindow,
  UsageOverviewResult,
  UsageRequestItem,
  UsageRequestsResult,
  UsageSessionsResult,
} from '../../src/shared/usage-analytics.js';
import { UsageStatsPane } from '../../src/renderer/src/components/settings/UsageStatsPane';
import { ModelPicker } from '../../src/renderer/src/components/chat/ModelPicker';
import { RateLimitActionBar, formatCountdown, isRateLimitError } from '../../src/renderer/src/components/common/RateLimitActionBar';
import {
  maskBaseUrl,
  maskMoney,
  maskPath,
  maskSessionTitle,
} from '../../src/renderer/src/components/settings/usage/privacy-mask';
import {
  activeUnmounts,
  browserFixture,
  extractNodeText,
  FakeBrowserEnv,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';

const PROJECT: Project = {
  id: 'p1',
  name: 'alpha-project',
  rootPath: 'C:\\Users\\alice\\alpha-project',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const PROVIDER: ProviderConfigPublic = {
  id: 'openai',
  name: 'OpenAI',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com/v1',
  defaultModelId: 'gpt-4o',
  models: ['gpt-4o'],
  hasApiKey: true,
  updatedAt: '2026-12-05T00:00:00.000Z',
};

function makeOverview(): UsageOverviewResult {
  return {
    generatedAt: '2026-12-05T00:00:00.000Z',
    from: '2026-12-01T00:00:00.000Z',
    to: '2026-12-05T00:00:00.000Z',
    totalCalls: 2,
    completedCalls: 1,
    failedCalls: 1,
    failureRate: 0.5,
    inputTokens: 1000,
    uncachedInputTokens: 800,
    outputTokens: 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
    reasoningTokens: 50,
    totalTokens: 1750,
    weightedTokensPerSecond: 12.5,
    reasoningIncludedNote: true,
    approxTtftMs: 320,
    reasoningTaxRatio: 0.1,
    cacheHitRate: 0.25,
    estimatedCacheSavingsUsd: 0.12,
    estimatedTotalCostUsd: 1.5,
    isEstimated: true,
    dailySeries: [
      { date: '2026-12-04', inputTokens: 400, outputTokens: 200, cacheReadTokens: 100, reasoningTokens: 10, totalTokens: 700, estimatedCostUsd: 0.6, calls: 1 },
      { date: '2026-12-05', inputTokens: 600, outputTokens: 300, cacheReadTokens: 100, reasoningTokens: 40, totalTokens: 1050, estimatedCostUsd: 0.9, calls: 1 },
    ],
    modelLeaderboard: [{
      providerId: 'openai',
      modelId: 'gpt-4o',
      calls: 2,
      completedCalls: 1,
      failedCalls: 1,
      failureRate: 0.5,
      outputTokens: 500,
      weightedTokensPerSecond: 12.5,
      approxTtftMs: 320,
      cacheHitRate: 0.25,
      reasoningTaxRatio: 0.1,
      estimatedCostUsd: 1.5,
      isEstimated: true,
    }],
    cacheHitDropAlerts: [],
  };
}

function makeRequests(): UsageRequestsResult {
  const item: UsageRequestItem & Record<string, unknown> = {
    id: 'rec-1',
    callId: 'call-1',
    sessionId: 's1',
    turnId: 't1',
    projectId: 'p1',
    sessionTitle: 'secret-session-title',
    role: 'main',
    providerId: 'openai',
    modelId: 'gpt-4o',
    status: 'failed',
    inputTokens: 1000,
    uncachedInputTokens: 800,
    outputTokens: 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
    reasoningTokens: 50,
    totalTokens: 1750,
    outputDurationMs: 40_000,
    totalDurationMs: 40_320,
    contextInputTokens: 1000,
    contextWindowTokens: 8000,
    estimatedCostUsd: 1.5,
    isEstimated: true,
    createdAt: '2026-12-05T09:30:00.000Z',
    errorSummary: '429 too many requests',
    redactedCount: 2,
    rawPrompt: 'SECRET_PROMPT_TEXT',
    rawResponse: 'SECRET_RESPONSE_TEXT',
    rawHeaders: 'SECRET_HEADER_TEXT',
  };
  return { total: 1, limit: 20, offset: 0, items: [item] };
}

function makeSessions(): UsageSessionsResult {
  return {
    total: 1,
    limit: 50,
    offset: 0,
    items: [{
      sessionId: 's1',
      title: 'secret-session-title',
      projectId: 'p1',
      calls: 2,
      failedCalls: 1,
      totalTokens: 1750,
      estimatedCostUsd: 1.5,
      maxContextRatio: 0.82,
      lastActiveAt: '2026-12-05T09:30:00.000Z',
    }],
  };
}

function makeContext(): ContextHealthItem[] {
  return [{
    sessionId: 's1',
    title: 'secret-session-title',
    projectId: 'p1',
    ratio: 0.82,
    totalTokens: 29_000,
    windowTokens: 32_000,
    prunedToolCount: 3,
    duplicateCount: 1,
    cacheBreak: true,
    highPressure: true,
    layers: [{
      key: 'rules.static',
      layer: 'rules',
      label: 'Rules',
      tokens: 9000,
      duplicateOf: null,
      affectsPrefixCache: true,
    }],
  }];
}

const QUOTA_WINDOW: QuotaWindow = {
  id: 'quota-5h',
  providerId: 'openai',
  modelId: 'gpt-4o',
  label: '5h window',
  kind: 'subscription',
  used: 90,
  limit: 100,
  remaining: 10,
  unit: 'requests',
  resetsAt: null,
  source: 'response-header',
  updatedAt: '2026-12-05T09:30:00.000Z',
  burnRatePerHour: 2,
};

function makeSettings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_HOST_APP_SETTINGS,
    privacyMaskEnabled: false,
    usageMonthlyBudget: { amount: 10, currency: 'USD' },
    localQuotaRules: [],
    ...patch,
  };
}

function makeBridge(overrides: Record<string, unknown> = {}) {
  return {
    queryUsageOverview: vi.fn().mockResolvedValue(makeOverview()),
    queryUsageRequests: vi.fn().mockResolvedValue(makeRequests()),
    queryUsageSessions: vi.fn().mockResolvedValue(makeSessions()),
    queryContextHealth: vi.fn().mockResolvedValue(makeContext()),
    quotaGetSnapshot: vi.fn().mockResolvedValue({ windows: [QUOTA_WINDOW] }),
    quotaRefresh: vi.fn().mockResolvedValue({ windows: [QUOTA_WINDOW] }),
    exportUsageCsv: vi.fn().mockResolvedValue({ csv: 'a,b\n1,2', suggestedFilename: 'usage.csv' }),
    quotaSaveLocalRules: vi.fn().mockResolvedValue({ windows: [QUOTA_WINDOW] }),
    ...overrides,
  };
}

function byTestId(tree: unknown, id: string) {
  return findElements(tree as React.ReactNode, (el) => el.props['data-testid'] === id);
}

function click(element: { props: Record<string, unknown> }, handler = 'onClick', event: unknown = {}) {
  (element.props[handler] as (ev: unknown) => void)(event);
}

describe('Model Usage 1A · 四视图、统一筛选、零原文请求页与隐私遮罩', () => {
  it('四个页签可切换，统一筛选联动 overview 查询', async () => {
    const bridge = makeBridge();
    const env = new FakeBrowserEnv(bridge);
    browserFixture.activeEnv = env;
    const updateSettings = vi.fn().mockResolvedValue(true);
    const mounted = mountReactTree(
      <UsageStatsPane
        settings={makeSettings()}
        projects={[PROJECT]}
        providers={[PROVIDER]}
        onUpdateSettings={updateSettings}
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    const tabs = ['overview', 'requests', 'sessions', 'context'].map((id) => byTestId(mounted.tree, `usage-tab-${id}`)[0]!);
    expect(tabs.map((tab) => extractNodeText(tab))).toEqual(['概览', '请求', '会话', '上下文']);
    expect(tabs.map((tab) => tab.props['aria-selected'])).toEqual([true, false, false, false]);

    click(tabs[1]!); mounted.flush();
    expect(byTestId(mounted.tree, 'usage-tab-requests')[0]!.props['aria-selected']).toBe(true);
    expect(byTestId(mounted.tree, 'usage-request-row').length).toBe(1);

    click(byTestId(mounted.tree, 'usage-tab-sessions')[0]!); await mounted.settle(env);
    expect(byTestId(mounted.tree, 'usage-session-row').length).toBe(1);

    click(byTestId(mounted.tree, 'usage-tab-context')[0]!); mounted.flush();
    expect(byTestId(mounted.tree, 'usage-context-session').length).toBe(1);
    expect(extractNodeText(mounted.tree)).toContain('Rules');

    click(byTestId(mounted.tree, 'usage-tab-overview')[0]!); mounted.flush();

    const providerSelect = byTestId(mounted.tree, 'usage-filter-provider')[0]!;
    click(providerSelect, 'onChange', { target: { value: 'openai' } });
    await mounted.settle(env);
    expect(bridge.queryUsageOverview).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'openai' }));

    const modelSelect = byTestId(mounted.tree, 'usage-filter-model')[0]!;
    click(modelSelect, 'onChange', { target: { value: JSON.stringify(['openai', 'gpt-4o']) } });
    await mounted.settle(env);
    expect(bridge.queryUsageOverview).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'openai',
      modelId: 'gpt-4o',
    }));

    const projectSelect = byTestId(mounted.tree, 'usage-filter-project')[0]!;
    click(projectSelect, 'onChange', { target: { value: 'p1' } });
    const range = byTestId(mounted.tree, 'usage-range-7d')[0]!;
    click(range);
    await mounted.settle(env);
    expect(bridge.queryUsageOverview).toHaveBeenLastCalledWith(expect.objectContaining({
      range: '7d',
      projectId: 'p1',
      providerId: 'openai',
      modelId: 'gpt-4o',
    }));
    expect(bridge.queryContextHealth).toHaveBeenLastCalledWith({
      range: '7d', projectId: 'p1', providerId: 'openai', modelId: 'gpt-4o',
    });

    click(byTestId(mounted.tree, 'usage-model-row')[0]!);
    await mounted.settle(env);
    expect(bridge.queryUsageOverview).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'openai',
      modelId: 'gpt-4o',
    }));
  });

  it('请求详情零原文，跳转轮次回调带回 sessionId 与 turnId', async () => {
    const bridge = makeBridge();
    const env = new FakeBrowserEnv(bridge);
    browserFixture.activeEnv = env;
    const jump = vi.fn();
    const mounted = mountReactTree(
      <UsageStatsPane
        settings={makeSettings()}
        projects={[PROJECT]}
        providers={[PROVIDER]}
        onJumpToSessionTurn={jump}
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    click(byTestId(mounted.tree, 'usage-tab-requests')[0]!); mounted.flush();
    click(byTestId(mounted.tree, 'usage-request-row')[0]!); mounted.flush();

    const detail = byTestId(mounted.tree, 'usage-request-detail');
    expect(detail.length).toBe(1);
    const detailText = extractNodeText(detail[0]!);
    expect(detailText).toContain('输入 Token');
    expect(detailText).toContain('已脱敏 2 处');
    expect(detailText).toContain('429 too many requests');
    expect(detailText).toContain('40.3 s');

    const allText = extractNodeText(mounted.tree);
    expect(allText).not.toContain('SECRET_PROMPT_TEXT');
    expect(allText).not.toContain('SECRET_RESPONSE_TEXT');
    expect(allText).not.toContain('SECRET_HEADER_TEXT');

    click(byTestId(mounted.tree, 'usage-jump-turn')[0]!);
    expect(jump).toHaveBeenCalledWith('s1', 't1');
  });

  it('隐私遮罩按开关遮蔽路径、标题、BaseURL 与金额', async () => {
    expect(maskPath(PROJECT.rootPath, false)).toBe(PROJECT.rootPath);
    expect(maskPath(PROJECT.rootPath, true)).not.toContain('alice');
    expect(maskPath(PROJECT.rootPath, true)).toContain('C:\\');
    expect(maskSessionTitle('secret-session-title', false)).toBe('secret-session-title');
    expect(maskSessionTitle('secret-session-title', true)).not.toContain('secret');
    expect(maskBaseUrl(PROVIDER.baseUrl, false)).toBe(PROVIDER.baseUrl);
    expect(maskBaseUrl(PROVIDER.baseUrl, true)).not.toContain('openai.com');
    expect(maskMoney('$1.50', false)).toBe('$1.50');
    expect(maskMoney('$1.50', true)).toBe('••••');

    const bridge = makeBridge({ quotaGetSnapshot: vi.fn().mockResolvedValue({
      windows: [{ ...QUOTA_WINDOW, unit: 'USD', used: 90, limit: 100, burnRatePerHour: 42.5 }],
    }) });
    const env = new FakeBrowserEnv(bridge);
    browserFixture.activeEnv = env;
    const updateSettings = vi.fn().mockResolvedValue(true);
    const mounted = mountReactTree(
      <UsageStatsPane
        settings={makeSettings()}
        projects={[PROJECT]}
        providers={[PROVIDER]}
        onUpdateSettings={updateSettings}
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    const costBefore = extractNodeText(byTestId(mounted.tree, 'usage-kpi-cost')[0]!);
    expect(costBefore).toContain('$');
    expect(costBefore).toContain('估算');
    const quotaBefore = extractNodeText(byTestId(mounted.tree, 'usage-quota-window')[0]!);
    expect(quotaBefore).toContain('42.5');
    expect(quotaBefore).toContain('$');

    click(byTestId(mounted.tree, 'usage-privacy-toggle')[0]!);
    mounted.flush();
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ privacyMaskEnabled: true }));
    const costAfter = extractNodeText(byTestId(mounted.tree, 'usage-kpi-cost')[0]!);
    expect(costAfter).toContain('••••');
    expect(costAfter).toContain('估算');
    const quotaAfter = extractNodeText(byTestId(mounted.tree, 'usage-quota-window')[0]!);
    expect(quotaAfter).not.toMatch(/\$|42\.5/);

    click(byTestId(mounted.tree, 'usage-tab-sessions')[0]!); await mounted.settle(env);
    const sessionText = extractNodeText(byTestId(mounted.tree, 'usage-session-row')[0]!);
    expect(sessionText).not.toContain('secret-session-title');
    expect(sessionText).toContain('••••••');

    click(byTestId(mounted.tree, 'usage-privacy-toggle')[0]!); mounted.flush();
    const sessionTextOff = extractNodeText(byTestId(mounted.tree, 'usage-session-row')[0]!);
    expect(sessionTextOff).toContain('secret-session-title');
  });
});

describe('Quota surfaces', () => {
  it('模型选择器迷你余量条：<20% 琥珀预警，点击跳转模型用量', async () => {
    const bridge = makeBridge({ quotaGetSnapshot: vi.fn().mockResolvedValue({
      windows: [
        { ...QUOTA_WINDOW, id: 'quota-cooldown', limit: null, used: null, remaining: 0 },
        { ...QUOTA_WINDOW, id: 'quota-week', limit: 100, used: 30, remaining: null },
        QUOTA_WINDOW,
      ],
    }) });
    const env = new FakeBrowserEnv(bridge);
    browserFixture.activeEnv = env;
    const onOpenUsage = vi.fn();
    const onSelectModel = vi.fn();
    const mounted = mountReactTree(
      <ModelPicker
        providers={[PROVIDER]}
        modelMetadata={[]}
        activeProvider={PROVIDER}
        activeModelId="gpt-4o"
        onSelectModel={onSelectModel}
        efforts={null}
        effortValue={null}
        onEffortChange={vi.fn()}
        effect="huaxin"
        reducedMotion
        onOpenProviderSettings={vi.fn()}
        onOpenUsage={onOpenUsage}
        open
        onOpenChange={vi.fn()}
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    const bar = findElements(mounted.tree, (el) => Boolean(el.props['data-quota-window']))[0]!;
    expect(bar.props['data-quota-window']).toBe('quota-5h');
    expect(bar.props['data-quota-low']).toBe('true');
    expect(extractNodeText(bar)).toContain('10%');

    click(bar);
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onOpenUsage).toHaveBeenCalledTimes(1);
  });

  it('429 报错卡展示恢复倒计时与切换模型按钮', () => {
    const onSwitchModel = vi.fn();
    const error = {
      code: 'PROVIDER_ERROR',
      message: '429 Too Many Requests',
      detail: 'http_429',
      retryAfterMs: 90_000,
      providerId: 'openai',
      modelId: 'gpt-4o',
    };
    expect(isRateLimitError(error)).toBe(true);
    expect(isRateLimitError({ detail: 'http_500', message: 'server error' })).toBe(false);
    expect(isRateLimitError({ detail: 'http_503', retryAfterMs: 30_000 })).toBe(false);
    expect(formatCountdown(90_000)).toBe('1:30');
    expect(formatCountdown(3_600_000 + 90_000)).toBe('1:01:30');

    const mounted = mountReactTree(<RateLimitActionBar error={error} onSwitchModel={onSwitchModel} />);
    activeUnmounts.push(() => mounted.unmount());
    const bar = byTestId(mounted.tree, 'rate-limit-action-bar')[0]!;
    expect(bar).toBeDefined();
    const text = extractNodeText(bar);
    expect(text).toContain('触发限流');
    expect(text).toContain('1:30');
    expect(text).toContain('切换模型');
    click(byTestId(mounted.tree, 'rate-limit-switch-model')[0]!);
    expect(onSwitchModel).toHaveBeenCalledTimes(1);
  });
});
