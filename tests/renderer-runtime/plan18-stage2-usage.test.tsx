import {
  FakeBrowserEnv, browserFixture, mountReactTree, activeUnmounts, findElements,
  extractNodeText,
} from './plan18-stage2-ui-harness';
import { describe, expect, it, vi } from 'vitest';
import type { UsageStatsOverview } from '@shared/desktop';
import { UsageStatsPane } from '../../src/renderer/src/components/settings/UsageStatsPane';

describe('Plan 18 U14: UsageStatsPane usage-trend-detail-bar 单行定高、横向滚轮与完整 title', () => {
  it('悬停趋势图日期柱实时更新 usage-trend-detail-bar 与完整 title，并响应横向滚轮偏移', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;

    const overview: UsageStatsOverview = {
      generatedAt: '2026-11-26T00:00:00.000Z',
      rangeDays: 7,
      totalTokens: 12000,
      inputTokens: 8000,
      outputTokens: 4000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCalls: 6,
      unattachedSessionCalls: 0,
      unattachedSessionTokens: 0,
      peakDailyTokens: 6000,
      peakDailyDate: '2026-11-25',
      longestChatDurationMs: 120_000,
      currentStreakDays: 2,
      longestStreakDays: 5,
      heatmapDays: [{ date: '2026-11-25', totalTokens: 6000, inputTokens: 4000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 3 }],
      trendDates: ['2026-11-24', '2026-11-25'],
      trendSeries: [
        {
          key: 'openai:gpt-4o',
          providerId: 'openai',
          modelId: 'gpt-4o',
          totalTokens: 8000,
          points: [
            { date: '2026-11-24', totalTokens: 3000 },
            { date: '2026-11-25', totalTokens: 5000 },
          ],
        },
        {
          key: 'anthropic:claude-sonnet',
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          totalTokens: 4000,
          points: [
            { date: '2026-11-24', totalTokens: 1500 },
            { date: '2026-11-25', totalTokens: 2500 },
          ],
        },
      ],
      models: [
        {
          key: 'openai:gpt-4o',
          providerId: 'openai',
          modelId: 'gpt-4o',
          totalTokens: 8000,
          inputTokens: 5000,
          outputTokens: 3000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          calls: 4,
          share: 0.67,
        },
      ],
    };

    const mounted = mountReactTree(<UsageStatsPane initialOverview={overview} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    const barBefore = findElements(
      mounted.tree,
      (el) => el.props['data-testid'] === 'usage-trend-detail-bar',
    )[0]!;
    expect(String(barBefore.props.className)).toContain('h-[32px]');
    expect(String(barBefore.props.className)).toContain('overflow-x-auto');
    expect(String(barBefore.props.className)).toContain('whitespace-nowrap');
    expect(barBefore.props.title).toBeUndefined();

    // 悬停 2026-11-25 趋势图热区
    const hoverRect = findElements(
      mounted.tree,
      (el) => el.type === 'rect' && el.props['aria-label'] === '2026-11-25 模型趋势明细',
    )[0];
    expect(hoverRect).toBeDefined();
    (hoverRect!.props.onMouseEnter as () => void)();
    mounted.flush();

    const barAfter = findElements(
      mounted.tree,
      (el) => el.props['data-testid'] === 'usage-trend-detail-bar',
    )[0]!;
    expect(barAfter.props.title).toBe(
      '2026-11-25 · openai/gpt-4o: 5,000 · anthropic/claude-sonnet: 2,500',
    );
    expect(extractNodeText(barAfter)).toContain('2026-11-25');
    expect(extractNodeText(barAfter)).toContain('5,000');
    expect(extractNodeText(barAfter)).toContain('2,500');
    expect(String(barAfter.props.className)).toContain('h-[32px]');
    expect(String(barAfter.props.className)).toContain('whitespace-nowrap');

    const overflow = Object.assign(new EventTarget(), {
      scrollWidth: 640, clientWidth: 240, scrollHeight: 32, clientHeight: 32, scrollLeft: 0,
    });
    const attach = barAfter.props.ref as (node: typeof overflow) => () => void;
    const detach = attach(overflow);
    const roll = (deltaY: number, deltaX = 0) => overflow.dispatchEvent(Object.assign(
      new Event('wheel', { cancelable: true }), { deltaY, deltaX, deltaMode: 0 },
    ));
    expect(roll(48)).toBe(false);
    expect(overflow.scrollLeft).toBe(48);
    expect(roll(1, 40)).toBe(true);
    expect(overflow.scrollLeft).toBe(48);
    overflow.scrollLeft = 400;
    expect(roll(48)).toBe(true);
    expect(overflow.scrollLeft).toBe(400);
    detach();
    expect(roll(-48)).toBe(true);
    expect(overflow.scrollLeft).toBe(400);
  });
});

describe('用量趋势图例：悬停临时聚焦、点击固定、再点恢复全部', () => {
  function overview(keys: string[], rangeDays: 7 | 30 = 7): UsageStatsOverview {
    const trendDates = ['2026-11-24', '2026-11-25'];
    return {
      generatedAt: '2026-11-26T00:00:00.000Z', rangeDays,
      totalTokens: 12000, inputTokens: 8000, outputTokens: 4000,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      totalCalls: 6, unattachedSessionCalls: 0, unattachedSessionTokens: 0,
      peakDailyTokens: 6000, peakDailyDate: '2026-11-25',
      longestChatDurationMs: 120_000, currentStreakDays: 2, longestStreakDays: 5,
      heatmapDays: [], trendDates,
      trendSeries: keys.map((key, index) => ({
        key, providerId: 'p', modelId: key, totalTokens: 3000 + 1100 * index,
        points: trendDates.map((date, day) => ({ date, totalTokens: 1000 * (day + 1) + 550 * index })),
      })),
      models: [],
    };
  }

  function mountUsage(bridge?: Record<string, unknown>, initialOverview?: UsageStatsOverview) {
    const env = new FakeBrowserEnv(bridge);
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<UsageStatsPane initialRangeDays={7} initialOverview={initialOverview} />);
    activeUnmounts.push(() => mounted.unmount());
    const legends = () => findElements(mounted.tree, (el) => el.type === 'button' && Boolean(el.props['data-usage-series-legend']));
    const paths = () => findElements(mounted.tree, (el) => el.type === 'path' && String(el.props.stroke).startsWith('var(--chart-series-'));
    const opacities = () => paths()
      .map(({ props }) => props)
      .sort((a, b) => String(a.stroke).localeCompare(String(b.stroke)))
      .map((props) => props.opacity);
    const pressed = () => legends().map(({ props }) => props['aria-pressed']);
    const activate = (element: ReturnType<typeof legends>[number], event = 'onClick') => {
      (element.props[event] as () => void)();
      mounted.flush();
    };
    return { mounted, settle: () => mounted.settle(env), legends, paths, opacities, pressed, activate };
  }

  it('图例固定、指针预览与键盘预览各自收口，激活取消立即恢复全部', () => {
    const { mounted, legends, paths, opacities, pressed, activate } = mountUsage(undefined, overview(['a', 'b']));
    expect(legends()).toHaveLength(2);
    expect(opacities()).toEqual([1, 1]);
    activate(legends()[0]!, 'onFocus');
    expect(opacities()).toEqual([1, 0.18]);
    activate(legends()[1]!, 'onMouseEnter');
    expect(opacities()).toEqual([0.18, 1]);
    activate(legends()[1]!, 'onMouseLeave');
    expect(opacities()).toEqual([1, 0.18]);
    activate(legends()[0]!, 'onBlur');
    expect(opacities()).toEqual([1, 1]);

    activate(legends()[1]!, 'onMouseEnter');
    activate(legends()[1]!, 'onFocus');
    activate(legends()[1]!);
    expect(pressed()).toEqual([false, true]);
    expect(opacities()).toEqual([0.18, 1]);
    activate(legends()[0]!, 'onMouseEnter');
    expect(opacities()).toEqual([1, 0.18]);
    expect(paths().at(-1)!.props.stroke).toBe('var(--chart-series-1)');
    activate(legends()[0]!, 'onMouseLeave');
    expect(opacities()).toEqual([0.18, 1]);
    const date = findElements(mounted.tree, (element) => element.props['aria-label'] === '2026-11-25 模型趋势明细')[0]!;
    activate(date, 'onMouseEnter');
    const detail = findElements(mounted.tree, (element) => element.props['data-testid'] === 'usage-trend-detail-bar')[0]!;
    expect(detail.props.title).toBe('2026-11-25 · p/a: 2,000 · p/b: 2,550');
    expect(findElements(detail, (element) => String(element.props.className).includes('font-semibold')).map(extractNodeText)).toEqual(['p/b:']);
    activate(legends()[1]!, 'onMouseEnter');
    activate(legends()[1]!);
    expect(pressed()).toEqual([false, false]);
    expect(opacities()).toEqual([1, 1]);
  });

  it('六种线型与图例一一对应，聚合线、单条和空态分别显示', async () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'];
    const getUsageStatsOverview = vi.fn()
      .mockResolvedValueOnce(overview([...six, '其他']))
      .mockResolvedValueOnce(overview(['a']))
      .mockResolvedValueOnce(overview([]));
    const { mounted, settle, legends, paths, opacities, activate } = mountUsage(
      { getUsageStatsOverview }, overview(six),
    );
    expect(opacities()).toEqual([1, 1, 1, 1, 1, 1]);
    const dashes = paths().map((line) => line.props.strokeDasharray);
    expect(new Set(dashes).size).toBe(6);
    expect(legends().map((legend) => findElements(legend, (el) => el.type === 'line')[0]?.props.strokeDasharray)).toEqual(dashes);
    const refresh = () => findElements(mounted.tree, (el) => el.props['aria-label'] === '刷新模型用量' && el.type === 'button')[0]!;
    activate(refresh());
    await settle();
    expect(legends()).toHaveLength(7);
    expect(paths().at(-1)!.props.stroke).toBe('var(--chart-series-other)');
    expect(new Set(paths().map((line) => line.props.strokeDasharray)).size).toBe(7);
    activate(refresh());
    await settle();
    expect(legends()).toHaveLength(1);
    expect(opacities()).toEqual([1]);
    activate(refresh());
    await settle();
    expect(legends()).toHaveLength(0);
    expect(paths()).toHaveLength(0);
    expect(extractNodeText(mounted.tree)).toContain('暂无趋势');
    expect(getUsageStatsOverview).toHaveBeenCalledTimes(3);
  });

  it('范围切换、刷新失败与重试后不会残留或恢复已卸载的图例状态', async () => {
    const range30 = overview(['a', 'c'], 30);
    const getUsageStatsOverview = vi.fn()
      .mockResolvedValueOnce(overview(['a', 'b']))
      .mockResolvedValueOnce(range30)
      .mockRejectedValueOnce(new Error('统计暂不可用'))
      .mockResolvedValueOnce(range30)
      .mockResolvedValueOnce(overview(['a', 'b']));
    const { mounted, settle, legends, opacities, pressed, activate } = mountUsage({ getUsageStatsOverview });
    const button = (label: string) => findElements(mounted.tree, (el) => el.type === 'button' && (
      el.props['aria-label'] === label || extractNodeText(el) === label
    ))[0]!;
    await settle();
    expect(opacities()).toEqual([1, 1]);
    activate(legends()[1]!);
    expect(pressed()).toEqual([false, true]);
    expect(opacities()).toEqual([0.18, 1]);
    activate(legends()[1]!, 'onFocus');
    activate(legends()[1]!, 'onMouseEnter');
    activate(button('最近 30 天'));
    await settle();
    expect(getUsageStatsOverview.mock.calls).toEqual([[{ rangeDays: 7 }], [{ rangeDays: 30 }]]);
    expect(legends().map((el) => el.props['data-usage-series-legend'])).toEqual(['a', 'c']);
    expect(pressed()).toEqual([false, false]);
    expect(opacities()).toEqual([1, 1]);

    activate(legends()[0]!);
    expect(pressed()).toEqual([true, false]);
    activate(button('刷新模型用量'));
    await settle();
    expect(legends()).toHaveLength(0);
    expect(extractNodeText(mounted.tree)).toContain('加载模型用量失败');
    activate(button('重试'));
    await settle();
    expect(pressed()).toEqual([false, false]);
    expect(opacities()).toEqual([1, 1]);
    activate(button('最近 7 天'));
    await settle();
    expect(legends().map((el) => el.props['data-usage-series-legend'])).toEqual(['a', 'b']);
    expect(pressed()).toEqual([false, false]);
    expect(opacities()).toEqual([1, 1]);
    expect(getUsageStatsOverview).toHaveBeenLastCalledWith({ rangeDays: 7 });
  });

  it('相邻操作的旧响应迟到时保留最新范围与曲线', async () => {
    const earlier = Promise.withResolvers<UsageStatsOverview>();
    const latest = Promise.withResolvers<UsageStatsOverview>();
    const getUsageStatsOverview = vi.fn().mockReturnValueOnce(earlier.promise).mockReturnValueOnce(latest.promise);
    const { mounted, settle, legends, opacities } = mountUsage({ getUsageStatsOverview }, overview(['a', 'b']));
    const refresh = findElements(mounted.tree, (el) => el.type === 'button' && el.props['aria-label'] === '刷新模型用量')[0]!;
    const range = findElements(mounted.tree, (el) => el.type === 'button' && extractNodeText(el) === '最近 30 天')[0]!;
    expect(refresh.props.disabled).toBeFalsy();
    expect(range.props.disabled).toBe(false);
    (refresh.props.onClick as () => void)();
    (range.props.onClick as () => void)();
    expect(getUsageStatsOverview.mock.calls).toEqual([[{ rangeDays: 7 }], [{ rangeDays: 30 }]]);

    latest.resolve(overview(['b', 'c'], 30));
    await settle();
    const keys = () => legends().map((el) => el.props['data-usage-series-legend']);
    expect(keys()).toEqual(['b', 'c']);
    earlier.resolve(overview(['a', 'b']));
    await settle();
    expect(keys()).toEqual(['b', 'c']);
    expect(opacities()).toEqual([1, 1]);
  });
});
