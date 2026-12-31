import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import memoryPaneSource from '../../src/renderer/src/components/settings/MemorySettingsPane.tsx?raw';
import usageOverviewSource from '../../src/renderer/src/components/settings/usage/UsageOverviewTab.tsx?raw';
import usagePaneSource from '../../src/renderer/src/components/settings/UsageStatsPane.tsx?raw';
import {
  buildDailyStacks,
  UsageOverviewTab,
} from '../../src/renderer/src/components/settings/usage/UsageOverviewTab';
import type { UsageOverviewResult } from '../../src/shared/usage-analytics';
import type { UsageStatsModelSeries } from '../../src/shared/desktop';
import { buildMemoryEpisodesQuery, buildMemoryFactsQuery } from '../../src/renderer/src/components/settings/MemorySettingsPane';

/**
 * P3-B 记忆与用量回归：
 * - R39#4：经历分页只走真实后端分页，不再把同义层合并后写死 pageSize 100；
 * - R46 B#31：列表/交接/撤回查询带请求序号，迟到回执不覆盖新结果；
 * - R46 B#33：换筛选立即清掉旧请求明细；
 * - R4#3：KPI 网格补齐 4+4（含「最常用模型」）；
 * - R6：热力图与多色堆叠柱图回到新版概览。
 */

const overview = (patch: Partial<UsageOverviewResult> = {}): UsageOverviewResult => ({
  generatedAt: '2026-12-06T00:00:00.000Z',
  from: '2026-11-07T00:00:00.000Z',
  to: '2026-12-06T00:00:00.000Z',
  totalCalls: 12,
  completedCalls: 10,
  failedCalls: 2,
  failureRate: 2 / 12,
  inputTokens: 1000,
  uncachedInputTokens: 800,
  outputTokens: 500,
  cacheReadTokens: 300,
  cacheWriteTokens: 0,
  reasoningTokens: 50,
  totalTokens: 1800,
  weightedTokensPerSecond: 42.5,
  reasoningIncludedNote: true,
  approxTtftMs: 320,
  reasoningTaxRatio: 0.1,
  cacheHitRate: 0.4,
  estimatedCacheSavingsUsd: 0,
  estimatedTotalCostUsd: null,
  isEstimated: true,
  dailySeries: [
    {
      date: '2026-12-05',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 30,
      reasoningTokens: 5,
      totalTokens: 180,
      estimatedCostUsd: null,
      calls: 2,
    },
  ],
  modelLeaderboard: [
    {
      providerId: 'p',
      modelId: 'm1',
      calls: 4,
      completedCalls: 4,
      failedCalls: 0,
      failureRate: 0,
      outputTokens: 900,
      weightedTokensPerSecond: 40,
      approxTtftMs: 300,
      cacheHitRate: 0.5,
      reasoningTaxRatio: 0.1,
      estimatedCostUsd: null,
      isEstimated: true,
    },
    {
      providerId: 'p',
      modelId: 'm2',
      calls: 2,
      completedCalls: 2,
      failedCalls: 0,
      failureRate: 0,
      outputTokens: 200,
      weightedTokensPerSecond: 20,
      approxTtftMs: 400,
      cacheHitRate: 0.2,
      reasoningTaxRatio: 0.1,
      estimatedCostUsd: 0.01,
      isEstimated: true,
    },
  ],
  cacheHitDropAlerts: [],
  ...patch,
});

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

describe('记忆页查询口径', () => {
  it('经历分页走真实 page/pageSize，不再合并同义层', () => {
    const query = buildMemoryEpisodesQuery({
      episodeScope: 'all',
      activeProjectId: null,
      episodeQuery: '',
      episodePage: 3,
    });
    expect(query.layer).toBe('episode');
    expect(query.page).toBe(3);
    expect(memoryPaneSource).not.toContain("layer: 'episodic'");
    expect(memoryPaneSource).not.toContain('pageSize: 100');
  });

  it('列表/交接/撤回都带请求序号守卫', () => {
    expect(memoryPaneSource).toContain('queryEpoch');
    for (const key of ['facts', 'episodes', 'handoffs', 'trash']) {
      expect(memoryPaneSource).toContain(`queryEpoch.current.${key}`);
    }
  });

  it('范围筛选保留项目 id 绑定与条目级分页大小', () => {
    expect(buildMemoryFactsQuery({
      factLayer: 'fact',
      factScope: 'project',
      activeProjectId: 'proj',
      factQuery: ' x ',
      factPage: 2,
    })).toMatchObject({ projectId: 'proj', query: 'x', page: 2 });
  });
});

describe('用量概览：热力图、堆叠柱与 4+4 KPI', () => {
  it('KPI 补齐 8 张卡（含最常用模型），四列网格不空角', () => {
    const html = textOf(
      renderToString(
        <UsageOverviewTab
          overview={overview()}
          quotaWindows={[]}
          privacyMaskEnabled={false}
          monthlyBudget={{ amount: null, currency: 'USD' }}
          onDrillDown={() => undefined}
          onOpenQuotaRules={() => undefined}
        />,
      ),
    );
    expect((html.match(/data-testid="usage-kpi-/g) ?? []).length).toBe(8);
    expect(html).toContain('最常用模型');
    expect(html).toContain('m1');
    expect(html).toContain('xl:grid-cols-4');
  });

  it('未定价模型显示「未定价 / —」并给出补价入口，绝不显示 0 元', () => {
    const html = textOf(
      renderToString(
        <UsageOverviewTab
          overview={overview()}
          quotaWindows={[]}
          privacyMaskEnabled={false}
          monthlyBudget={{ amount: null, currency: 'USD' }}
          onDrillDown={() => undefined}
          onOpenQuotaRules={() => undefined}
          onQuickPricing={() => undefined}
        />,
      ),
    );
    expect(html).toContain('未定价 / —');
    expect(html).toContain('去补填单价');
    expect(usageOverviewSource).toContain('unpriced');
  });

  it('热力图与堆叠柱图都在概览里，图例可钉住', () => {
    const html = textOf(
      renderToString(
        <UsageOverviewTab
          overview={overview()}
          activityOverview={{
            heatmapDays: [{ date: '2026-12-05', totalTokens: 180, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 2 }],
            trendSeries: [],
          } as never}
          quotaWindows={[]}
          privacyMaskEnabled={false}
          monthlyBudget={{ amount: null, currency: 'USD' }}
          onDrillDown={() => undefined}
          onOpenQuotaRules={() => undefined}
        />,
      ),
    );
    expect(html).toContain('data-testid="usage-heatmap"');
    expect(html).toContain('data-testid="usage-daily-trend"');
    expect(html).toContain('data-testid="usage-trend-legend"');
  });

  it('按模型堆叠：逐日分模型序列齐全时按模型分色，不按占比反推', () => {
    const series: UsageStatsModelSeries[] = [
      { key: 'p::m1', providerId: 'p', modelId: 'm1', totalTokens: 100, points: [{ date: '2026-12-05', totalTokens: 60 }] },
      { key: 'p::m2', providerId: 'p', modelId: 'm2', totalTokens: 50, points: [{ date: '2026-12-05', totalTokens: 20 }] },
    ];
    const { stacks, legend } = buildDailyStacks(overview().dailySeries, series, (key) => key);
    expect(legend.map((item) => item.key)).toEqual(['p::m1', 'p::m2']);
    expect(stacks[0]?.segments.map((segment) => segment.value)).toEqual([60, 20]);
  });

  it('没有分模型序列时退回 Token 构成分色，并对得上真实分量', () => {
    const { stacks, legend } = buildDailyStacks(overview().dailySeries, null, (key) => key);
    expect(legend.map((item) => item.key)).toEqual(['input', 'output', 'cache', 'rest']);
    expect(stacks[0]?.segments.map((segment) => segment.value)).toEqual([100, 50, 30, 0]);
  });

  it('换筛选立即清空旧请求明细（B#33）', () => {
    expect(usagePaneSource).toContain('setRequests(null)');
    expect(usagePaneSource).toContain('setSessions(null)');
  });
});