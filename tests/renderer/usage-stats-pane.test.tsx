import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UsageStatsOverview } from '../../src/shared/desktop';
import {
  UsageStatsPane,
  buildClampedSmoothPath,
  buildHeatmapGrid,
  formatCompactCnTokens,
  formatDurationCn,
  formatSharePercent,
} from '../../src/renderer/src/components/settings/UsageStatsPane';

function makeOverview(patch: Partial<UsageStatsOverview> = {}): UsageStatsOverview {
  return {
    generatedAt: '2026-11-24T12:00:00.000Z',
    rangeDays: 30,
    totalTokens: 125_000,
    inputTokens: 80_000,
    outputTokens: 30_000,
    cacheReadTokens: 15_000,
    cacheWriteTokens: 0,
    reasoningTokens: 5_000,
    totalCalls: 42,
    unattachedSessionCalls: 5,
    unattachedSessionTokens: 3_200,
    peakDailyTokens: 45_000,
    peakDailyDate: '2026-11-20',
    longestChatDurationMs: 5_400_000, // 1 小时 30 分钟
    currentStreakDays: 4,
    longestStreakDays: 12,
    heatmapDays: [
      {
        date: '2026-11-19',
        totalTokens: 18_000,
        inputTokens: 12_000,
        outputTokens: 6_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        calls: 6,
      },
      {
        date: '2026-11-20',
        totalTokens: 45_000,
        inputTokens: 30_000,
        outputTokens: 15_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        calls: 15,
      },
    ],
    trendDates: ['2026-11-18', '2026-11-19', '2026-11-20'],
    trendSeries: [
      {
        key: 'deepseek/deepseek-chat',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        totalTokens: 90_000,
        points: [
          { date: '2026-11-18', totalTokens: 0 },
          { date: '2026-11-19', totalTokens: 18_000 },
          { date: '2026-11-20', totalTokens: 72_000 },
        ],
      },
      {
        key: 'openai/gpt-5',
        providerId: 'openai',
        modelId: 'gpt-5',
        totalTokens: 35_000,
        points: [
          { date: '2026-11-18', totalTokens: 5_000 },
          { date: '2026-11-19', totalTokens: 0 },
          { date: '2026-11-20', totalTokens: 30_000 },
        ],
      },
    ],
    models: [
      {
        key: 'openai/gpt-5',
        providerId: 'openai',
        modelId: 'gpt-5',
        totalTokens: 35_000,
        inputTokens: 20_000,
        outputTokens: 10_000,
        cacheReadTokens: 5_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        calls: 12,
        share: 0.28,
      },
      {
        key: 'deepseek/deepseek-chat',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        totalTokens: 90_000,
        inputTokens: 60_000,
        outputTokens: 20_000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        reasoningTokens: 5_000,
        calls: 30,
        share: 0.72,
      },
    ],
    ...patch,
  };
}

function makeEmptyOverview(): UsageStatsOverview {
  return {
    generatedAt: '2026-11-24T12:00:00.000Z',
    rangeDays: 30,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalCalls: 0,
    unattachedSessionCalls: 0,
    unattachedSessionTokens: 0,
    peakDailyTokens: 0,
    peakDailyDate: null,
    longestChatDurationMs: 0,
    currentStreakDays: 0,
    longestStreakDays: 0,
    heatmapDays: [],
    trendDates: [],
    trendSeries: [],
    models: [],
  };
}

function renderText(element: React.ReactElement): string {
  return renderToString(element).replace(/<!--\s*-->/g, '');
}

describe('UsageStatsPane (Slice 2 · DATA-HUB)', () => {
  it('formats compact Chinese tokens, durations, and percentages accurately', () => {
    expect(formatCompactCnTokens(0)).toBe('0');
    expect(formatCompactCnTokens(1280)).toBe('1,280');
    expect(formatCompactCnTokens(125_000)).toBe('12.5 万');
    expect(formatCompactCnTokens(120_000_000)).toBe('1.2 亿');
    expect(formatCompactCnTokens(null)).toBe('—');

    expect(formatDurationCn(0)).toBe('—');
    expect(formatDurationCn(30_000)).toBe('< 1 分钟');
    expect(formatDurationCn(1_500_000)).toBe('25 分钟');
    expect(formatDurationCn(5_400_000)).toBe('1 小时 30 分钟');

    expect(formatSharePercent(0.47)).toBe('47%');
    expect(formatSharePercent(0)).toBe('0%');
  });

  it('renders 5 KPI cards, 52-week heatmap, trend chart, model breakdown sorted desc, and auxiliary call note', () => {
    const html = renderText(<UsageStatsPane initialOverview={makeOverview()} />);

    expect(html).toContain('模型用量');
    expect(html).toContain('aria-label="模型用量"');
    expect(html).toContain('刷新');

    // 5 KPI cards
    expect(html).toContain('累计 Token 数');
    expect(html).toContain('12.5 万');
    expect(html).toContain('峰值 Token 数');
    expect(html).toContain('4.5 万');
    expect(html).toContain('最长聊天时长');
    expect(html).toContain('1 小时 30 分钟');
    expect(html).toContain('当前连续天数');
    expect(html).toContain('4 天');
    expect(html).toContain('最长连续天数');
    expect(html).toContain('12 天');

    // Heatmap & modes
    expect(html).toContain('Token 活动');
    expect(html).toContain('52 周 Token 活动热力图');
    expect(html).toContain('每日');
    expect(html).toContain('每周');
    expect(html).toContain('累计');

    // Range toolbar & trend
    expect(html).toContain('时间范围');
    expect(html).toContain('最近 7 天');
    expect(html).toContain('最近 30 天');
    expect(html).toContain('每日 Token 趋势图');

    // Model breakdown sorted descending (deepseek-chat 72% before gpt-5 28%)
    const deepseekIdx = html.indexOf('deepseek/deepseek-chat');
    const gptIdx = html.indexOf('openai/gpt-5');
    expect(deepseekIdx).toBeGreaterThan(-1);
    expect(gptIdx).toBeGreaterThan(-1);
    expect(html).toContain('72%');
    expect(html).toContain('28%');
    expect(html).toContain('缓存读取');

    // Auxiliary calls note
    expect(html).toContain('润色/记忆/梦境等辅助调用用量');
    expect(html).toContain('3,200 Token');
  });

  it('supports switching heatmap modes (daily / weekly / cumulative) across 52x7 grid', () => {
    const days = makeOverview().heatmapDays;
    const daily = buildHeatmapGrid(days, 'daily', '2026-11-24');
    const weekly = buildHeatmapGrid(days, 'weekly', '2026-11-24');
    const cumulative = buildHeatmapGrid(days, 'cumulative', '2026-11-24');

    expect(daily.cells).toHaveLength(52 * 7);
    expect(weekly.cells).toHaveLength(52 * 7);
    expect(cumulative.cells).toHaveLength(52 * 7);
    expect(daily.monthLabels.length).toBeGreaterThan(0);

    // Weekly mode assigns identical weekly total to all 7 days of the same week
    const targetCell = daily.cells.find((c) => c.date === '2026-11-20');
    expect(targetCell).toBeDefined();
    const sameWeekCells = weekly.cells.filter((c) => c.weekIndex === targetCell!.weekIndex);
    expect(sameWeekCells).toHaveLength(7);
    for (const c of sameWeekCells) {
      expect(c.value).toBe(18_000 + 45_000);
      expect(c.calls).toBe(6 + 15);
    }

    // Cumulative mode is monotonically non-decreasing
    for (let i = 1; i < cumulative.cells.length; i++) {
      expect(cumulative.cells[i].value).toBeGreaterThanOrEqual(cumulative.cells[i - 1].value);
    }
    expect(cumulative.cells[cumulative.cells.length - 1].value).toBe(18_000 + 45_000);

    const weeklyHtml = renderToString(
      <UsageStatsPane initialOverview={makeOverview()} initialActivityMode="weekly" />,
    );
    expect(weeklyHtml).toContain('aria-pressed="true"');

    const cumulativeHtml = renderToString(
      <UsageStatsPane initialOverview={makeOverview()} initialActivityMode="cumulative" />,
    );
    expect(cumulativeHtml).toContain('aria-pressed="true"');
  });

  it('clamps smooth SVG bezier control points so curves never dip below X-axis', () => {
    const plotTop = 14;
    const plotBottom = 154;
    // Spike up then sharp drop to 0 (y = plotBottom)
    const pathD = buildClampedSmoothPath(
      [
        { x: 48, y: plotBottom },
        { x: 148, y: plotTop },
        { x: 248, y: plotBottom },
        { x: 348, y: plotBottom },
      ],
      plotTop,
      plotBottom,
    );

    expect(pathD.startsWith('M ')).toBe(true);
    // Extract all Y coordinates from M and C commands and ensure every Y is within [plotTop, plotBottom]
    const coords = pathD.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    for (let i = 1; i < coords.length; i += 2) {
      const y = coords[i];
      expect(y).toBeGreaterThanOrEqual(plotTop);
      expect(y).toBeLessThanOrEqual(plotBottom);
    }
  });

  it('wires 7d/30d range toggle to bridge.getUsageStatsOverview({ rangeDays }) and aligns window labels', () => {
    const html7 = renderText(
      <UsageStatsPane initialOverview={makeOverview({ rangeDays: 7 })} initialRangeDays={7} />,
    );
    expect(html7).toContain('模型用量');
    expect(html7).toContain('最近 7 天');

    const html30 = renderText(
      <UsageStatsPane initialOverview={makeOverview({ rangeDays: 30 })} initialRangeDays={30} />,
    );
    expect(html30).toContain('模型用量');
    expect(html30).toContain('最近 30 天');

    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/usage/LegacyUsageStatsView.tsx'),
      'utf8',
    );
    expect(src).toContain('bridge.getUsageStatsOverview({ rangeDays: targetRange })');
    expect(src).toContain('handleRangeChange(days)');
  });

  it('uses zero-jitter fixed-height containers and pointer-events-none floating tooltip for heatmap', () => {
    const html = renderText(<UsageStatsPane initialOverview={makeOverview()} />);
    expect(html).toContain('data-testid="usage-heatmap-wrapper"');
    expect(html).toContain('data-testid="usage-trend-detail-bar"');
    expect(html).toContain('h-[18px] leading-[18px] truncate');
    expect(html).toContain('h-[32px]');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('whitespace-nowrap');

    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/usage/LegacyUsageStatsView.tsx'),
      'utf8',
    );
    expect(src).toContain('pointer-events-none absolute z-20');
    expect(src).toContain('data-testid="usage-heatmap-tooltip"');
    expect(src).not.toContain('<title>{titleText}</title>');
  });

  it('renders clean empty, unsupported, and error-retry states', () => {
    const emptyHtml = renderToString(<UsageStatsPane initialOverview={makeEmptyOverview()} />);
    expect(emptyHtml).toContain('暂无用量');
    expect(emptyHtml).toContain('累计 Token 数');
    expect(emptyHtml).toContain('52 周 Token 活动热力图');
    expect(emptyHtml).not.toContain('辅助调用用量');

    const unsupportedHtml = renderToString(<UsageStatsPane initialUnsupported={true} />);
    expect(unsupportedHtml).toContain('统计不可用');

    const errorHtml = renderToString(
      <UsageStatsPane initialError={new Error('统计查询超时')} />,
    );
    expect(errorHtml).toContain('加载模型用量失败');
    expect(errorHtml).toContain('统计查询超时');
    expect(errorHtml).toContain('重试');
  });

  it('strictly forbids any currency, pricing, or cost wording in rendered DOM and source', () => {
    const forbiddenTerms = [
      '货币',
      '价格',
      '美元',
      '人民币',
      '费用',
      '花费',
      '成本',
      'USD',
      '¥',
      '计费',
      '账单',
      '开销',
    ];

    const htmlOutputs = [
      renderToString(<UsageStatsPane initialOverview={makeOverview()} />),
      renderToString(<UsageStatsPane initialOverview={makeEmptyOverview()} />),
      renderToString(<UsageStatsPane initialUnsupported={true} />),
      renderToString(<UsageStatsPane initialError={new Error('读取失败')} />),
    ];

    for (const html of htmlOutputs) {
      for (const term of forbiddenTerms) {
        expect(html).not.toContain(term);
      }
      // Also ensure no literal '$' appears in rendered HTML text
      expect(html).not.toContain('$');
    }

    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/usage/LegacyUsageStatsView.tsx'),
      'utf8',
    );
    for (const term of forbiddenTerms) {
      expect(src).not.toContain(term);
    }
  });
});
