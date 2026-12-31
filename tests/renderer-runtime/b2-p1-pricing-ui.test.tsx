import type React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { UsageStatsPane } from '../../src/renderer/src/components/settings/UsageStatsPane';
import { ModelPricingFields, ModelPricingHint } from '../../src/renderer/src/components/settings/ModelPricingFields';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

vi.mock('radix-ui', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const wrap = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return { ...actual, Popover: { Root: wrap, Trigger: wrap, Portal: wrap, Content: wrap } };
});

afterEach(() => setActiveLocale('zh-CN'));

const bundled = {
  effectiveDate: '2026-12-24', source: 'bundled', customSnapshot: null, savedUrl: null,
  coverage: { total: 162, covered: 159, ratio: 159 / 162 },
};
const url = 'https://rates.invalid/pricing';
const custom = { ...bundled, source: 'custom', savedUrl: url, effectiveDate: '2026-12-23',
  customSnapshot: { sourceUrl: url, fetchedAt: '2026-12-24T12:00:00Z' } };

test.each([{ width: 320, en: true }, { width: 820, en: false }, { width: 1280, en: true }])('宽度 $width 下双语快照卡、重复点击、失败重试和恢复', async ({ width, en }) => {
  setActiveLocale(en ? 'en-US' : 'zh-CN');
  const refresh = vi.fn().mockResolvedValueOnce({ ok: false, error: 'PRICING_INVALID_PAYLOAD', status: bundled })
    .mockResolvedValue({ ok: true, status: custom });
  const overview = vi.fn().mockResolvedValue({
    totalCalls: 3, unknownPricingCalls: 3, completedCalls: 3, failedCalls: 0, estimatedTotalCostUsd: null,
    dailySeries: [], modelLeaderboard: [], cacheHitDropAlerts: [], totalTokens: 0,
  });
  const env = new FakeBrowserEnv({
    queryUsageOverview: overview, queryUsageRequests: async () => ({ items: [], total: 0 }),
    queryContextHealth: async () => [], quotaGetSnapshot: async () => ({ windows: [] }),
    quotaRefresh: async () => ({ windows: [] }),
    getModelPricingCatalogStatus: async () => bundled, refreshModelPricingCatalog: refresh,
    resetModelPricingCatalog: async () => bundled,
  });
  browserFixture.activeEnv = env;
  Object.assign(window, { innerWidth: width });
  const mounted = mountReactTree(<UsageStatsPane settings={DEFAULT_HOST_APP_SETTINGS} projects={[]} providers={[]}
    onUpdateSettings={vi.fn()} />);
  activeUnmounts.push(() => mounted.unmount());
  const settle = () => mounted.settle(env);
  const text = () => extractNodeText(mounted.tree);
  const input = () => findElements(mounted.tree, el => el.props.type === 'url')[0]!.props;
  const button = (label: string) => findElements(mounted.tree, el =>
    el.type === 'button' && extractNodeText(el) === label)[0]!.props;
  const reset = () => button(en ? 'Restore bundled rates' : '恢复内置');
  const submit = () => button(en ? 'Refresh now' : '按需刷新');
  await settle();
  expect(text()).toContain('2026-12-24');
  expect(text()).toContain('159 / 162');
  expect(text()).toContain(en ? 'Unpriced calls: 3' : '未知计价调用：3');
  expect(text()).toContain(en ? 'Bundled reference' : '内置参考');
  expect(input().value).toBe('');
  expect(refresh).not.toHaveBeenCalled();
  expect(reset().disabled).toBe(true);
  (input().onChange as (ev: unknown) => void)({ target: { value: url } });
  mounted.flush();
  const click = submit().onClick as () => void;
  click();
  click();
  mounted.flush();
  expect(input().disabled).toBe(true);
  await settle();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledWith({ url });
  expect(text()).toContain(en ? 'last valid snapshot' : '已继续使用上次有效快照');
  expect(findElements(mounted.tree, el => el.props.role === 'alert').length).toBeGreaterThan(0);
  expect(text()).toContain('2026-12-24');
  const calls = overview.mock.calls.length;
  (submit().onClick as () => void)();
  await settle();
  expect(text()).toContain('2026-12-23');
  expect(text()).toContain('rates.invalid');
  expect(text()).toContain(en ? 'Custom pricing snapshot updated.' : '已更新自定义价目快照。');
  expect(findElements(mounted.tree, el => el.props.role === 'status').length).toBeGreaterThan(0);
  expect(overview.mock.calls.length).toBeGreaterThan(calls);
  expect(reset().disabled).toBe(false);
  const updated = overview.mock.calls.length;
  (reset().onClick as () => void)();
  await settle();
  expect(overview.mock.calls.length).toBeGreaterThan(updated);
  expect(text()).toContain(en ? 'Bundled reference rates restored.' : '已恢复内置参考价。');
  expect(input().value).toBe('');
  expect(reset().disabled).toBe(true);
  expect(text()).not.toContain('settings.catalog.');
  const classes = findElements(mounted.tree, el => typeof el.props.className === 'string').map(el => String(el.props.className));
  expect(classes.length).toBeGreaterThan(20);
  for (const cls of classes) {
    expect(cls).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cls).not.toMatch(/\bdark:/);
  }
});

const makeOverviewMock = () => vi.fn().mockResolvedValue({
  totalCalls: 1, unknownPricingCalls: 0, completedCalls: 1, failedCalls: 0, estimatedTotalCostUsd: 0.01,
  dailySeries: [], modelLeaderboard: [], cacheHitDropAlerts: [], totalTokens: 10,
});
const baseBridge = (overview: ReturnType<typeof makeOverviewMock>) => ({
  queryUsageOverview: overview, queryUsageRequests: async () => ({ items: [], total: 0 }),
  queryContextHealth: async () => [], quotaGetSnapshot: async () => ({ windows: [] }),
});

test('快照卡初始状态读取失败给出告警与重试，重试后正常展示', async () => {
  setActiveLocale('zh-CN');
  const overview = makeOverviewMock();
  const getStatus = vi.fn().mockRejectedValueOnce(new Error('ipc down')).mockResolvedValue(bundled);
  const env = new FakeBrowserEnv({ ...baseBridge(overview), getModelPricingCatalogStatus: getStatus });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(<UsageStatsPane settings={DEFAULT_HOST_APP_SETTINGS} projects={[]} providers={[]} onUpdateSettings={vi.fn()} />);
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);
  const text = () => extractNodeText(mounted.tree);
  expect(text()).toContain('模型价目快照');
  expect(text()).toContain('无法读取价目快照状态');
  expect(text()).not.toContain('159 / 162');
  expect(findElements(mounted.tree, el => el.props.role === 'alert')).toHaveLength(1);
  const retry = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === '重试')[0]!;
  (retry.props.onClick as () => void)();
  await mounted.settle(env);
  expect(getStatus).toHaveBeenCalledTimes(2);
  expect(text()).toContain('159 / 162');
  expect(text()).toContain('2026-12-24');
});

test('快照刷新成功即使配额刷新抛错也直接重拉统计且不弹全局错误横幅', async () => {
  setActiveLocale('zh-CN');
  const overview = makeOverviewMock();
  const env = new FakeBrowserEnv({
    ...baseBridge(overview), quotaRefresh: async () => { throw new Error('quota offline'); },
    getModelPricingCatalogStatus: async () => bundled,
    refreshModelPricingCatalog: async () => ({ ok: true, status: custom }),
    resetModelPricingCatalog: async () => bundled,
  });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(<UsageStatsPane settings={DEFAULT_HOST_APP_SETTINGS} projects={[]} providers={[]} onUpdateSettings={vi.fn()} />);
  activeUnmounts.push(() => mounted.unmount());
  const settle = () => mounted.settle(env);
  await settle();
  const before = overview.mock.calls.length;
  const input = findElements(mounted.tree, el => el.props.type === 'url')[0]!.props;
  (input.onChange as (ev: unknown) => void)({ target: { value: url } });
  mounted.flush();
  const submit = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === '按需刷新')[0]!.props;
  (submit.onClick as () => void)();
  await settle();
  expect(overview.mock.calls.length).toBeGreaterThan(before);
  expect(extractNodeText(mounted.tree)).toContain('已更新自定义价目快照。');
  expect(extractNodeText(mounted.tree)).not.toContain('加载模型用量失败');
});

test('桥接缺少价目快照方法时静默降级不渲染卡片，其余用量面板不受影响', async () => {
  setActiveLocale('zh-CN');
  const overview = makeOverviewMock();
  const env = new FakeBrowserEnv({ ...baseBridge(overview), quotaRefresh: async () => ({ windows: [] }) });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(<UsageStatsPane settings={DEFAULT_HOST_APP_SETTINGS} projects={[]} providers={[]} onUpdateSettings={vi.fn()} />);
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);
  expect(overview).toHaveBeenCalled();
  expect(extractNodeText(mounted.tree)).not.toContain('模型价目快照');
  expect(findElements(mounted.tree, el => el.props.type === 'url')).toHaveLength(0);
});

test('模型价目提示自动读取自定义目录并在卸载清空缓存，未知模型不显示目录日期且已知日期不重复', async () => {
  setActiveLocale('zh-CN');
  const customCatalog = {
    schemaVersion: 1 as const, effectiveDate: '2026-12-23', sourceUrl: 'https://rates.invalid/', fetchedAt: '2026-12-23T00:00:00Z',
    entries: { 'gpt-5': { currency: 'USD' as const, catalogId: 'gpt-5', inputPerMillion: 42, cacheHitInputPerMillion: null, outputPerMillion: 99, sourceNote: null } },
  };
  const listModelPricing = vi.fn()
    .mockResolvedValueOnce({ overrides: {}, catalogSnapshot: customCatalog })
    .mockResolvedValue({ overrides: {}, catalogSnapshot: null });
  const env = new FakeBrowserEnv({ listSessions: async () => [], listModelPricing });
  browserFixture.activeEnv = env;
  const bundledGpt5 = { currency: 'USD' as const, inputPerMillion: 1.25, cacheHitInputPerMillion: 0.125, outputPerMillion: 10, catalogId: 'gpt-5' };
  let cleanup: () => void = () => {};
  try {
    const m1 = mountReactTree(<ModelPricingHint pricing={bundledGpt5} />);
    cleanup = () => m1.unmount();
    await m1.settle(env);
    expect(extractNodeText(m1.tree)).toContain('42');
    expect(extractNodeText(m1.tree)).toContain('2026-12-23');
    expect(extractNodeText(m1.tree)).not.toContain('1.25');
    m1.unmount();

    let resolveSecond!: (value: { overrides: Record<string, never>; catalogSnapshot: null }) => void;
    const secondPending = new Promise<{ overrides: Record<string, never>; catalogSnapshot: null }>(r => { resolveSecond = r; });
    listModelPricing.mockReturnValueOnce(secondPending);
    const m2 = mountReactTree(<ModelPricingHint pricing={bundledGpt5} />);
    cleanup = () => m2.unmount();
    expect(listModelPricing).toHaveBeenCalledTimes(2);
    expect(extractNodeText(m2.tree)).toContain('1.25');
    expect(extractNodeText(m2.tree)).not.toContain('42');
    expect(extractNodeText(m2.tree)).not.toContain('2026-12-23');
    resolveSecond({ overrides: {}, catalogSnapshot: null });
    await m2.settle(env);
    expect(extractNodeText(m2.tree)).toContain('1.25');
    expect(extractNodeText(m2.tree)).toContain('2026-12-24');
    expect(extractNodeText(m2.tree)).not.toContain('42');
    m2.unmount();

    const fieldProps = { providerId: 'p', apiPricing: null, value: null, savedOverride: null, status: 'ready' as const, saving: false, onChange: vi.fn(), onRetry: vi.fn() };
    const m3 = mountReactTree(<ModelPricingFields {...fieldProps} modelId="emohaa" />);
    cleanup = () => m3.unmount();
    await m3.settle(env);
    expect(extractNodeText(m3.tree)).not.toContain('参考价生效于');
    m3.unmount();

    const m4 = mountReactTree(<ModelPricingFields {...fieldProps} modelId="gpt-5" />);
    cleanup = () => m4.unmount();
    await m4.settle(env);
    expect(extractNodeText(m4.tree).split('参考价生效于').length - 1).toBe(1);
  } finally {
    cleanup();
  }
});
