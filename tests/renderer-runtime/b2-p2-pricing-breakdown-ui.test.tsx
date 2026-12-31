import type React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import { UsageOverviewTab } from '../../src/renderer/src/components/settings/usage/UsageOverviewTab';
import { UsageRequestsTab } from '../../src/renderer/src/components/settings/usage/UsageRequestsTab';
import {
  ModelPricingFields, hasPricingOverrideContent, isValidPricingOverride,
} from '../../src/renderer/src/components/settings/ModelPricingFields';
import { ModelOptionsEditor } from '../../src/renderer/src/components/settings/ModelOptionsEditor';
import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

vi.mock('radix-ui', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const wrap = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return { ...actual, Popover: { Root: wrap, Trigger: wrap, Portal: wrap, Content: wrap } };
});

vi.mock('@renderer/components/ui/SelectMenu', () => ({
  SelectMenu: ({ options, ariaLabel, onValueChange }: {
    options: { value: string; label: string }[]; ariaLabel: string; onValueChange: (value: string) => void;
  }) => <select aria-label={ariaLabel} onChange={e => onValueChange(e.target.value)}>
    {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>,
}));

vi.mock('@renderer/components/ui/Dialog', () => ({
  ModalDialog: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => <>{children}{footer}</>,
}));

afterEach(() => setActiveLocale('zh-CN'));

function mount(node: React.ReactElement) {
  browserFixture.activeEnv = new FakeBrowserEnv({ listModelPricing: async () => ({ overrides: {} }) });
  const mounted = mountReactTree(node);
  activeUnmounts.push(() => mounted.unmount());
  return mounted;
}

function mountEditor(clear = false) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const override = clear ? {
    currency: 'USD' as const, inputPerMillion: null, cacheHitInputPerMillion: null, outputPerMillion: null,
    cacheWriteInputPerMillion: 0, billingMode: 'pay-as-you-go' as const, updatedAt: '2026-12-24T00:00:00Z',
  } : null;
  const m = mount(<ModelOptionsEditor open onOpenChange={vi.fn()} modelId="gpt-5" onSave={vi.fn()}
    provider={{ id: 'local', presetId: 'opencode-go', name: 'Plan', protocol: 'openai-compatible',
      baseUrl: 'https://example.invalid/v1', defaultModelId: 'gpt-5', models: ['gpt-5'],
      hasApiKey: false, updatedAt: '2026-12-24T00:00:00Z' }}
    pricing={{ status: 'ready', onRetry: vi.fn(), apiPricing: null, override, onSave }} />);
  const click = (label: string) => {
    const button = findElements(m.tree, el => el.type === 'button' && extractNodeText(el) === label)[0]!;
    (button.props.onClick as () => void)();
    m.flush();
  };
  return { m, click, onSave };
}

test.each(['subscription-included', 'pay-as-you-go', 3.75, 0] as const)('编辑器只设置 %s 后保存仍有覆盖对象', async value => {
  const { m, click, onSave } = mountEditor();
  const mode = typeof value === 'string';
  const field = mode
    ? findElements(m.tree, el => el.props['aria-label'] === '计费方式')[0]!
    : findElements(findElements(m.tree, el => el.type === 'label' && extractNodeText(el) === '缓存写入')[0]!,
      el => el.props.type === 'number')[0]!;
  (field.props.onChange as (event: unknown) => void)({ target: { value: String(value), valueAsNumber: value } });
  m.flush();
  click('保存');
  await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
    ...(mode ? { billingMode: value } : { cacheWriteInputPerMillion: value }), updatedAt: expect.any(String),
  }));
});

test('清除覆盖恢复预设套餐提示并保存为空', async () => {
  const { m, click, onSave } = mountEditor(true);
  const hints = () => findElements(m.tree, el => el.type === 'span' && extractNodeText(el) === '套餐免按量');
  expect(hints()).toHaveLength(0);
  click('清除定价覆盖');
  expect(hints()).toHaveLength(1);
  click('保存');
  await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith(null));
});

test('概览显示三类调用，套餐模型不提示补价', () => {
  const metrics = {
    failureRate: 0, outputTokens: 0, weightedTokensPerSecond: null, approxTtftMs: null,
    cacheHitRate: 0, reasoningTaxRatio: 0, isEstimated: true as const,
  };
  const overview = {
    ...metrics, generatedAt: '2026-12-24T17:00:00Z', from: null, to: '2026-12-24T17:00:00Z',
    inputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    reasoningIncludedNote: true as const, estimatedCacheSavingsUsd: 0,
    totalCalls: 3, completedCalls: 3, failedCalls: 0, totalTokens: 0,
    pricedCalls: 1, subscriptionIncludedCalls: 1, unknownPricingCalls: 1,
    dailySeries: [], cacheHitDropAlerts: [], estimatedTotalCostUsd: 1,
    modelLeaderboard: [{ modelId: 'gpt-5', providerId: 'kimi-code', calls: 1, subscriptionIncludedCalls: 1,
      ...metrics, completedCalls: 1, failedCalls: 0, estimatedCostUsd: null, estimatedCostCny: null }],
  };
  const m = mount(<UsageOverviewTab overview={overview}
    quotaWindows={[]} privacyMaskEnabled={false} monthlyBudget={{ amount: null, currency: 'USD' }}
    onDrillDown={vi.fn()} onOpenQuotaRules={vi.fn()} />);
  const text = extractNodeText(m.tree);
  for (const label of ['已计价：1', '套餐免按量：1', '未知计价调用：1', '未按 0 元计入']) expect(text).toContain(label);
  expect(extractNodeText(findElements(m.tree, el => el.props['data-testid'] === 'usage-model-row')[0]!)).toContain('套餐免按量');
  expect(text).not.toContain('这些模型还没有单价');
});

test('请求列表区分套餐与未知，展开显示实际计价规则', () => {
  const items = ['priced', 'subscription-included', 'unknown'].map((billingStatus, i) => ({
    id: String(i), modelId: 'm', providerId: 'p', createdAt: '2026-12-24T17:00:00Z', status: 'completed',
    billingStatus, appliedLongContextTier: !i, appliedOffPeakDiscount: !i, estimatedCostUsd: i ? null : 1,
  }));
  const result = { total: 3, items } as React.ComponentProps<typeof UsageRequestsTab>['result'];
  const m = mount(<UsageRequestsTab result={result} page={1} pageSize={10} privacyMaskEnabled={false} onPageChange={vi.fn()} />);
  const rows = findElements(m.tree, el => el.props['data-testid'] === 'usage-request-row');
  expect(extractNodeText(rows[1]!)).toContain('套餐免按量');
  expect(extractNodeText(rows[2]!)).toContain('未定价');
  expect(extractNodeText(m.tree)).not.toContain('谷时');
  (rows[0]!.props.onClick as () => void)();
  m.flush();
  expect(extractNodeText(m.tree)).toContain('>200k 阶梯');
  expect(extractNodeText(m.tree)).toContain('谷时 5 折');
});

test.each(['zh-CN', 'en-US'] as const)('旧价格可编辑缓存写和计费方式 %s', locale => {
  setActiveLocale(locale);
  const onChange = vi.fn();
  const m = mount(<ModelPricingFields providerId="p" modelId="gpt-5" apiPricing={null} status="ready" saving={false}
    value={{ currency: 'USD', inputPerMillion: 1, cacheHitInputPerMillion: null, outputPerMillion: 2, updatedAt: '' }}
    savedOverride={null} onChange={onChange} onRetry={vi.fn()} />);
  const text = extractNodeText(m.tree);
  const en = locale === 'en-US';
  for (const label of en ? ['Cache write', 'Automatic', 'Pay as you go', 'Plan included'] :
    ['缓存写入', '自动', '按量估算', '套餐免按量']) expect(text).toContain(label);
  expect(text).not.toContain('settings.');
  const mode = findElements(m.tree, el => el.props['aria-label'] === (en ? 'Billing mode' : '计费方式'))[0]!;
  (mode.props.onChange as (e: unknown) => void)({ target: { value: 'subscription-included' } });
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ billingMode: 'subscription-included' }));
  const input = findElements(m.tree, el => el.props.type === 'number')[2]!;
  expect(input.props['aria-invalid']).toBeUndefined();
  (input.props.onChange as (e: unknown) => void)({ target: { value: '3', valueAsNumber: 3 } });
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ cacheWriteInputPerMillion: 3 }));
});

const includedSpan = (tree: Parameters<typeof findElements>[0]) =>
  findElements(tree, el => el.type === 'span' && extractNodeText(el) === '套餐免按量');

test('mode 切回自动且无其他覆盖内容时仍保存 null，覆盖保存纯谓词边界', async () => {
  const { m, click, onSave } = mountEditor();
  const mode = findElements(m.tree, el => el.props['aria-label'] === '计费方式')[0]!;
  (mode.props.onChange as (e: unknown) => void)({ target: { value: 'pay-as-you-go' } });
  m.flush();
  (mode.props.onChange as (e: unknown) => void)({ target: { value: '' } });
  m.flush();
  click('保存');
  await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith(null));

  const empty = { currency: 'USD' as const, inputPerMillion: null, cacheHitInputPerMillion: null, outputPerMillion: null, updatedAt: '' };
  expect(hasPricingOverrideContent({ ...empty, billingMode: 'pay-as-you-go' })).toBe(true);
  expect(hasPricingOverrideContent({ ...empty, cacheWriteInputPerMillion: 0 })).toBe(true);
  expect(hasPricingOverrideContent({ ...empty, billingMode: null, cacheWriteInputPerMillion: null })).toBe(false);
});

test('纯套餐概览不出现未按 0 元计入与补价提示，旧形状正确回退已计价数', () => {
  const metrics = {
    failureRate: 0, outputTokens: 0, weightedTokensPerSecond: null, approxTtftMs: null,
    cacheHitRate: 0, reasoningTaxRatio: 0, isEstimated: true as const,
  };
  const base = {
    ...metrics, generatedAt: '2026-12-24T17:00:00Z', from: null, to: '2026-12-24T17:00:00Z',
    inputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    reasoningIncludedNote: true as const, estimatedCacheSavingsUsd: 0,
    completedCalls: 5, failedCalls: 0, totalTokens: 0, estimatedTotalCostUsd: 2,
    dailySeries: [], cacheHitDropAlerts: [],
  };
  const subRow = { modelId: 'gpt-5', providerId: 'p', calls: 2, subscriptionIncludedCalls: 2,
    ...metrics, completedCalls: 2, failedCalls: 0, estimatedCostUsd: null, estimatedCostCny: null };
  const pure = mount(<UsageOverviewTab overview={{
    ...base, totalCalls: 5, pricedCalls: 3, subscriptionIncludedCalls: 2, unknownPricingCalls: 0,
    modelLeaderboard: [subRow],
  }} quotaWindows={[]} privacyMaskEnabled={false} monthlyBudget={{ amount: null, currency: 'USD' }}
    onDrillDown={vi.fn()} onOpenQuotaRules={vi.fn()} onQuickPricing={vi.fn()} />);
  const pureText = extractNodeText(pure.tree);
  expect(pureText).toContain('已计价：3');
  expect(pureText).toContain('套餐免按量：2');
  expect(includedSpan(pure.tree)).toHaveLength(1);
  expect(pureText).not.toContain('未按 0 元计入');
  expect(pureText).not.toContain('这些模型还没有单价');
  expect(pureText).not.toContain('去补填单价');

  const legacy = mount(<UsageOverviewTab overview={{
    ...base, completedCalls: 3, totalCalls: 3, unknownPricingCalls: 2, estimatedTotalCostUsd: 1,
    modelLeaderboard: [{ ...subRow, calls: 2, subscriptionIncludedCalls: undefined, estimatedCostUsd: 1 }],
  }} quotaWindows={[]} privacyMaskEnabled={false} monthlyBudget={{ amount: null, currency: 'USD' }}
    onDrillDown={vi.fn()} onOpenQuotaRules={vi.fn()} onQuickPricing={vi.fn()} />);
  const legacyText = extractNodeText(legacy.tree);
  expect(legacyText).toContain('已计价：1');
  expect(legacyText).toContain('未知计价调用：2');
  expect(legacyText).toContain('未按 0 元计入');
});

test('排行榜含未知计价的非全套餐行仍给补价入口，纯套餐行不给', () => {
  const metrics = {
    failureRate: 0, outputTokens: 0, weightedTokensPerSecond: null, approxTtftMs: null,
    cacheHitRate: 0, reasoningTaxRatio: 0, isEstimated: true as const,
  };
  const row = { ...metrics, providerId: 'p', completedCalls: 1, failedCalls: 0,
    estimatedCostUsd: null, estimatedCostCny: null };
  const overview = {
    ...metrics, generatedAt: '2026-12-24T17:00:00Z', from: null, to: '2026-12-24T17:00:00Z',
    inputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    reasoningIncludedNote: true as const, estimatedCacheSavingsUsd: 0,
    totalCalls: 2, completedCalls: 2, failedCalls: 0, totalTokens: 0, estimatedTotalCostUsd: null,
    dailySeries: [], cacheHitDropAlerts: [], unknownPricingCalls: 1, subscriptionIncludedCalls: 1,
    modelLeaderboard: [
      { ...row, modelId: 'sub-m', calls: 1, subscriptionIncludedCalls: 1 },
      { ...row, modelId: 'unk-m', calls: 1, subscriptionIncludedCalls: 0, unknownPricingCalls: 1 },
    ],
  };
  const m = mount(<UsageOverviewTab overview={overview} quotaWindows={[]} privacyMaskEnabled={false}
    monthlyBudget={{ amount: null, currency: 'USD' }} onDrillDown={vi.fn()} onOpenQuotaRules={vi.fn()} onQuickPricing={vi.fn()} />);
  const text = extractNodeText(m.tree);
  expect(text).toContain('套餐免按量');
  expect(text).toContain('这些模型还没有单价');
  expect(text).toContain('去补填单价');
});

test('未定价与套餐行展开不显计价规则，已计价行支持自定义阈值/倍率与中英切换', () => {
  const items = [
    { id: 'u', billingStatus: 'unknown', appliedLongContextTier: true, appliedOffPeakDiscount: true, estimatedCostUsd: null },
    { id: 's', billingStatus: 'subscription-included', appliedLongContextTier: true, appliedOffPeakDiscount: true, estimatedCostUsd: null },
    { id: 'p', billingStatus: 'priced', appliedLongContextTier: true, appliedOffPeakDiscount: true,
      thresholdTokens: 100_000, discountMultiplier: 0.75, estimatedCostUsd: 2 },
  ].map(r => ({ modelId: 'm', providerId: 'p', createdAt: '2026-12-24T17:00:00Z', status: 'completed', ...r }));
  const result = { total: 3, items } as unknown as React.ComponentProps<typeof UsageRequestsTab>['result'];
  const m = mount(<UsageRequestsTab result={result} page={1} pageSize={10} privacyMaskEnabled={false} onPageChange={vi.fn()} />);
  const rows = findElements(m.tree, el => el.props['data-testid'] === 'usage-request-row');
  const detail = () => findElements(m.tree, el => el.props['data-testid'] === 'usage-request-detail')[0]!;
  for (const i of [0, 1]) {
    (rows[i]!.props.onClick as () => void)();
    m.flush();
    const text = extractNodeText(detail());
    expect(text).not.toContain('阶梯');
    expect(text).not.toContain('谷时');
  }
  (rows[2]!.props.onClick as () => void)();
  m.flush();
  expect(extractNodeText(detail())).toContain('>100k 阶梯');
  expect(extractNodeText(detail())).toContain('谷时 7.5 折');

  setActiveLocale('en-US');
  const enItems = [{ ...items[2]!, discountMultiplier: 0.5 }];
  const en = mount(<UsageRequestsTab result={{ total: 1, items: enItems } as unknown as React.ComponentProps<typeof UsageRequestsTab>['result']}
    page={1} pageSize={10} privacyMaskEnabled={false} onPageChange={vi.fn()} />);
  const enRows = findElements(en.tree, el => el.props['data-testid'] === 'usage-request-row');
  (enRows[0]!.props.onClick as () => void)();
  en.flush();
  const enDetail = extractNodeText(findElements(en.tree, el => el.props['data-testid'] === 'usage-request-detail')[0]!);
  expect(enDetail).toContain('>100k tier');
  expect(enDetail).toContain('50% of base rate');
});

test('presetId 透传识别订阅提示，显式 0 价有效且脏 billingMode 被拒，820×720 类名无 hex 与 dark:', () => {
  const onChange = vi.fn();
  const props = { providerId: 'inst-1', modelId: 'gpt-5', apiPricing: null, savedOverride: null,
    status: 'ready' as const, saving: false, onChange, onRetry: vi.fn() };
  const sub = mount(<ModelPricingFields {...props} presetId="kimi-code" value={null} />);
  expect(includedSpan(sub.tree)).toHaveLength(1);
  const normal = mount(<ModelPricingFields {...props} value={null} />);
  expect(includedSpan(normal.tree)).toHaveLength(0);

  const zero = { currency: 'USD' as const, inputPerMillion: null, cacheHitInputPerMillion: null,
    cacheWriteInputPerMillion: 0, outputPerMillion: null, billingMode: 'pay-as-you-go' as const, updatedAt: '' };
  expect(isValidPricingOverride(zero)).toBe(true);
  expect(isValidPricingOverride({ ...zero, billingMode: 'free' as never })).toBe(false);
  expect(isValidPricingOverride({ ...zero, cacheWriteInputPerMillion: -1 })).toBe(false);
  const m = mount(<ModelPricingFields {...props} value={zero} />);
  const input = findElements(m.tree, el => el.props.type === 'number')[2]!;
  expect(input.props.value).toBe(0);
  expect(input.props['aria-invalid']).toBeUndefined();

  const prevWidth = window.innerWidth;
  const prevHeight = window.innerHeight;
  window.innerWidth = 820;
  window.innerHeight = 720;
  try {
    const editor = mount(<ModelPricingFields {...props} presetId="kimi-code" value={zero} />);
    const classes = findElements(editor.tree, el => typeof el.props.className === 'string').map(el => String(el.props.className));
    expect(classes.length).toBeGreaterThan(10);
    for (const cls of classes) {
      expect(cls).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(cls).not.toMatch(/\bdark:/);
    }
  } finally {
    window.innerWidth = prevWidth;
    window.innerHeight = prevHeight;
  }
});
