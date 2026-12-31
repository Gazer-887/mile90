import React from 'react';
import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderConfigPublic } from '../../src/shared/contracts';
import { getProviderPreset } from '../../src/shared/provider-presets';
import { setActiveLocale, t } from '../../src/shared/i18n';
import { Button } from '../../src/renderer/src/components/ui/Button';
import { SelectMenu } from '../../src/renderer/src/components/ui/SelectMenu';
import { ModelCatalogGrid } from '../../src/renderer/src/components/settings/ModelCatalogGrid';
import { ModelSettingsPane } from '../../src/renderer/src/components/settings/ModelSettingsPane';
import { ProviderDetailPane } from '../../src/renderer/src/components/settings/ProviderDetailPane';
import { ProviderFormFields } from '../../src/renderer/src/components/settings/ProviderFormFields';
import { ProviderIconPicker } from '../../src/renderer/src/components/settings/ProviderIconPicker';
import {
  buildMemberModelRows, fromProviderRecord, makeUniqueProviderId, makeUniqueProviderName, newDraftFromPreset,
} from '../../src/renderer/src/components/settings/ProviderDraft';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

type El = React.ReactElement<Record<string, unknown>>;

function collectElements(node: unknown, predicate: (el: El) => boolean, out: El[] = []): El[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out);
    return out;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node);
    collectElements(node.props.children, predicate, out);
  }
  return out;
}

const preset = getProviderPreset('opencode-go')!;
const provider: ProviderConfigPublic = {
  id: 'custom-go', presetId: preset.id, name: preset.displayName, protocol: 'openai-compatible',
  baseUrl: preset.faces[0].baseUrlTemplate, defaultModelId: 'model-a', models: ['model-a'],
  hasApiKey: false, updatedAt: '2026-12-25T00:00:00Z',
};
const noop = () => undefined;
const hooks = new Set<ReturnType<typeof createHookRuntime>>();
function mount<P>(component: React.FC<P>) {
  const runtime = createHookRuntime();
  hooks.add(runtime);
  return (props: P) => {
    setActiveHookRuntime(runtime.runtime);
    runtime.beginRender();
    try {
      const tree = component(props);
      runtime.flushEffects();
      return tree;
    } finally {
      setActiveHookRuntime(null);
    }
  };
}

const formProps: Omit<React.ComponentProps<typeof ProviderFormFields>, 'draft'> = {
  errors: {}, apiKeyInput: '', keyVisible: false, keyConfigured: true,
  testing: false, saving: false, testResult: null, probe: null, probing: false,
  onPatch: noop, onApiKeyInput: noop, onToggleKeyVisible: noop,
  onProtocolChange: noop, onTest: noop, onSave: noop, onFetchModels: noop,
  fetchingModels: false, onProbe: noop, onAddFace: noop, onRemoveFace: noop, onFaceAddress: noop,
};

const detailProps: React.ComponentProps<typeof ProviderDetailPane> = {
  provider, isCurrentDefault: true, models: buildMemberModelRows(provider, []), conn: undefined,
  refreshing: false, testing: false, deleting: false, clearingKey: false, manualOnly: false,
  helpUrl: null, refreshMessage: null, pendingChangeCount: 0, onReviewRefreshChanges: noop,
  onEdit: noop, onTest: noop, onDelete: noop, onClearKey: noop, onSetDefaultProvider: noop,
  onRefreshModels: noop, onAddModel: noop, onRemoveModel: noop, onSetDefaultModel: noop,
  onSetModelProtocol: noop, onSaveModelOptions: async () => undefined,
};

function paneProps(onRefreshProviders: () => Promise<void>): React.ComponentProps<typeof ModelSettingsPane> {
  return {
    providers: [], modelMetadata: [],
    settings: { modelRouteGroups: [] } as unknown as React.ComponentProps<typeof ModelSettingsPane>['settings'],
    onRefreshProviders, onRefreshModels: async () => undefined, onSetDefaultModel: async () => true,
  };
}

afterEach(() => {
  for (const runtime of hooks) runtime.cleanupEffects();
  hooks.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setActiveHookRuntime(null);
  setActiveLocale('zh-CN');
});

it('目录保留内聚的查看入口，已添加卡片仍新建，兼容单字符串且无嵌套按钮', () => {
  expect(preset.helpUrl).toBeTruthy();
  const render = mount(ModelCatalogGrid);
  const onPickPreset = vi.fn();
  const onOpenExisting = vi.fn();
  const cases: Array<{ value: readonly string[] | string; label: string; expectedId: string }> = [
    { value: ['one'], label: '已添加', expectedId: 'one' },
    { value: ['one', 'two'], label: '已添加 2 个', expectedId: 'one' },
    { value: 'one', label: '已添加', expectedId: 'one' },
  ];
  for (const item of cases) {
    const tree = render({
      existingByPreset: new Map<string, readonly string[] | string>([[preset.id, item.value]]),
      onPickPreset, onOpenExisting, onPickCustom: noop,
    });
    const card = findElementNode(tree, el => el.type === 'button' &&
      Boolean(findElementNode(el.props.children, child => child.props.children === item.label)))!;
    expect(card).not.toBeNull();
    expect(String(card.props.className)).toContain('pr-10');
    expect(findElementNode(card.props.children, el => el.type === 'button' || el.type === 'a')).toBeNull();

    const view = findElementNode(tree, el => el.type === 'button' && el.props.children === '查看已有')!;
    expect(view).not.toBeNull();
    expect(String(view.props.className)).not.toContain('absolute');
    const footer = findElementNode(tree, el => el.type === 'div' &&
      typeof el.props.className === 'string' && el.props.className.includes('border-t') &&
      findElementNode(el.props.children, child => child === view) !== null)!;
    expect(String(footer.props.className)).toContain('border-t');
    expect(String(footer.props.className)).not.toContain('absolute');

    const link = findElementNode(tree, el => el.type === 'a' && el.props.href === preset.helpUrl)!;
    expect(link).not.toBeNull();
    expect(String(link.props.className)).toContain('absolute');

    (card.props.onClick as () => void)();
    expect(onPickPreset).toHaveBeenLastCalledWith(preset);
    expect(onOpenExisting).not.toHaveBeenCalled();
    (view.props.onClick as () => void)();
    expect(onOpenExisting).toHaveBeenCalledTimes(1);
    expect(onOpenExisting).toHaveBeenCalledWith(item.expectedId);

    expect(collectElements(tree, el => el.type === 'button' && el.props.children === '查看已有')).toHaveLength(1);
    const markup = renderToStaticMarkup(tree as React.ReactElement);
    expect(markup).not.toMatch(/<button\b[^>]*>(?:(?!<\/?button\b)[\s\S])*<button\b/);
    for (const el of collectElements(tree, el => typeof el.props.className === 'string')) {
      expect(String(el.props.className)).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(String(el.props.className)).not.toMatch(/(^|\s)dark:/);
    }
    vi.clearAllMocks();
  }
});

it('详情自定义 ID 订阅显示套餐免按量，非订阅显示估算，底栏新增受回调与合法预设约束', () => {
  const onAddAnotherPreset = vi.fn();
  const onEdit = vi.fn();
  const tree = mount(ProviderDetailPane)({ ...detailProps, onEdit, onAddAnotherPreset });
  const action = findElementNode(tree, el => el.props.onClick === onAddAnotherPreset)!;
  expect(action.props.variant).toBe('ghost');
  expect(action.props.size).toBe('sm');
  expect(action.props.children).toBe('再添加一个 OpenCode Go / Go Plus');
  (action.props.onClick as () => void)();
  expect(onAddAnotherPreset).toHaveBeenCalledTimes(1);
  expect(onEdit).not.toHaveBeenCalled();

  const markup = renderToStaticMarkup(tree as React.ReactElement);
  expect(markup).toContain('套餐免按量');
  const toolbar = findElementNode(tree, el => el.type === 'div' &&
    React.Children.toArray(el.props.children as React.ReactNode).some(child =>
      React.isValidElement<{ onClick?: unknown; variant?: string }>(child) &&
      child.props.onClick === onEdit && child.props.variant === 'secondary'))!;
  expect(renderToStaticMarkup(toolbar).match(/control-secondary/g)).toHaveLength(1);
  expect(renderToStaticMarkup(toolbar)).not.toContain('control-stamp');

  const nonSub: ProviderConfigPublic = {
    ...provider, id: 'plain-ds', presetId: null, name: 'DeepSeek 按量',
    defaultModelId: 'deepseek-flash', models: ['deepseek-flash'],
  };
  const nonSubTree = mount(ProviderDetailPane)({
    ...detailProps, provider: nonSub, models: buildMemberModelRows(nonSub, []), onAddAnotherPreset,
  });
  const row = findElementNode(nonSubTree, el => el.props['data-model-id'] === 'deepseek-flash')!;
  expect(row).not.toBeNull();
  const rowHtml = renderToStaticMarkup(row as React.ReactElement);
  expect(rowHtml).toContain('估算');
  expect(rowHtml).not.toContain('套餐免按量');
  expect(renderToStaticMarkup(nonSubTree as React.ReactElement)).not.toContain('再添加一个');

  const noCallback = renderToStaticMarkup(
    mount(ProviderDetailPane)({ ...detailProps, onAddAnotherPreset: undefined }) as React.ReactElement,
  );
  expect(noCallback).not.toContain('再添加一个');
  expect(noCallback).toContain('套餐免按量');

  const unknownPreset = renderToStaticMarkup(
    mount(ProviderDetailPane)({
      ...detailProps, provider: { ...provider, presetId: 'no-such-preset-xyz' }, onAddAnotherPreset,
    }) as React.ReactElement,
  );
  expect(unknownPreset).not.toContain('再添加一个');
});

it('图标在 API Key 正下方且在高级折叠之外，紧凑动作条顺序与忙态/报错守卫完整', async () => {
  setActiveLocale('en-US');
  const markup = renderToStaticMarkup(<ProviderFormFields {...formProps} draft={fromProviderRecord(provider)} />);
  const apiKeyIdx = markup.indexOf('id="provider-api-key"');
  const iconIdx = markup.indexOf('Fetch favicon');
  const labelIdx = markup.indexOf(t('settings.providerExtras.providerIcon'), apiKeyIdx);
  const detailsIdx = markup.indexOf('<details');
  expect(apiKeyIdx).toBeGreaterThan(0);
  expect(labelIdx).toBeGreaterThan(apiKeyIdx);
  expect(iconIdx).toBeGreaterThan(labelIdx);
  expect(detailsIdx).toBeGreaterThan(iconIdx);
  const detailsEnd = markup.lastIndexOf('</details>') + '</details>'.length;
  expect(detailsEnd).toBeGreaterThan(detailsIdx);
  const detailsRegion = markup.slice(detailsIdx, detailsEnd);
  expect(detailsRegion).toContain('<summary');
  expect(detailsRegion).toContain('Custom headers');
  expect(detailsRegion).not.toContain('Fetch favicon');
  expect(detailsRegion).not.toContain('Upload icon');

  const pickerRender = mount(ProviderIconPicker);
  const pickerProps = { brand: 'generic' as const, baseUrl: 'https://gateway.example/v1', value: { kind: 'builtin' as const, value: 'google' }, onChange: noop, onBusyChange: noop };
  const pickerTree = pickerRender(pickerProps);
  const row = findElementNode(pickerTree, el => el.type === 'div' && el.props.className === 'flex flex-wrap items-center gap-2')!;
  expect(row).not.toBeNull();
  const items = React.Children.toArray(row.props.children as React.ReactNode)
    .filter(child => React.isValidElement(child) && child.type !== 'input') as El[];
  expect(items).toHaveLength(5);
  expect(items[0].type).toBe('span');
  expect(String(items[0].props.className)).toContain('size-9');
  expect(items[1].type).toBe(Button);
  expect(items[1].props.children).toBe('Upload icon');
  expect(items[2].type).toBe(Button);
  expect(items[2].props.children).toBe('Fetch favicon');
  expect(items[3].type).toBe(SelectMenu);
  expect(String(items[3].props.className)).toContain('flex-1');
  expect(items[4].type).toBe(Button);
  expect(items[4].props.variant).toBe('ghost');
  expect(items[4].props.children).toBe('Reset to auto');

  const invalidTree = pickerRender({ ...pickerProps, baseUrl: 'not-a-url', value: null });
  const fetchDisabled = findElementNode(invalidTree, el => el.type === Button && el.props.children === 'Fetch favicon')!;
  expect(fetchDisabled.props.disabled).toBe(true);

  const gate = Promise.withResolvers<never>();
  const faviconStub = vi.fn(() => gate.promise);
  const onBusyChange = vi.fn();
  vi.stubGlobal('window', { jiushililu: { listSessions: async () => [], fetchProviderFavicon: faviconStub } });
  const busyRender = mount(ProviderIconPicker);
  const busyProps = { ...pickerProps, value: null, onBusyChange };
  (findElementNode(busyRender(busyProps), el => el.type === Button && el.props.children === 'Fetch favicon')!.props.onClick as () => void)();
  const busyTree = busyRender(busyProps);
  for (const label of ['Upload icon', 'Fetch favicon', 'Reset to auto']) {
    expect(findElementNode(busyTree, el => el.type === Button && el.props.children === label)!.props.disabled).toBe(true);
  }
  expect(findElementNode(busyTree, el => el.type === SelectMenu)!.props.disabled).toBe(true);
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  expect(faviconStub).toHaveBeenCalledTimes(1);

  gate.reject(new Error('offline'));
  await vi.waitFor(() => {
    const markupAfter = renderToStaticMarkup(busyRender(busyProps) as React.ReactElement);
    expect(markupAfter).toContain('role="alert"');
  });
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
  expect(renderToStaticMarkup(busyRender(busyProps) as React.ReactElement)).not.toContain('offline');
});

it('草稿按空缺序号命名，ID 大小写避让与 64 长度、名称 128 长度边界安全', () => {
  const existing = [provider, { ...provider, name: provider.name + ' (2)', id: preset.id }];
  expect(newDraftFromPreset(preset, 0, existing)).toMatchObject({ id: preset.id + '-2', name: provider.name + ' (3)' });
  const id = 'x'.repeat(64);
  expect(newDraftFromPreset({ ...preset, id }, 0, [{ ...provider, id }]).id).toBe('x'.repeat(62) + '-2');
  expect(makeUniqueProviderId('opencode-go', [{ ...provider, id: 'OpenCode-Go' }])).toBe('opencode-go-2');
  expect(makeUniqueProviderName('  Solo  ', [])).toBe('Solo');
  const longName = '名'.repeat(128);
  const nextName = makeUniqueProviderName(longName, [{ ...provider, name: longName }]);
  expect(nextName).toBe('名'.repeat(124) + ' (2)');
  expect(nextName.length).toBe(128);
});

it('配置成功后密钥与刷新均失败仍保留原文与部分成功态，重试更新宿主实例并关闭表单', async () => {
  const savedProvider = { ...provider, id: 'host-allocated-9', hasApiKey: false };
  const saveProviderConfig = vi.fn(async () => savedProvider);
  const setProviderKey = vi.fn().mockRejectedValueOnce(new Error('key write failed')).mockResolvedValue(undefined);
  vi.stubGlobal('window', { jiushililu: { listSessions: async () => [], saveProviderConfig, setProviderKey } });
  const onRefreshProviders = vi.fn().mockRejectedValueOnce(new Error('refresh failed')).mockResolvedValue(undefined);
  const render = mount(ModelSettingsPane);
  const props = paneProps(onRefreshProviders);
  const grid = findElementNode(render(props), el => el.type === ModelCatalogGrid)!;
  (grid.props as unknown as React.ComponentProps<typeof ModelCatalogGrid>).onPickPreset(preset);
  const form = () => findElementNode(render(props), el => el.type === ProviderFormFields)!.props as unknown as React.ComponentProps<typeof ProviderFormFields>;
  const key = '  fixture-key  ';
  form().onPatch({ defaultModelId: 'model-a' });
  form().onApiKeyInput(key);
  form().onSave();
  await vi.waitFor(() => expect(onRefreshProviders).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(form().saving).toBe(false));
  expect(saveProviderConfig).toHaveBeenNthCalledWith(1, expect.objectContaining({ createNew: true }));
  expect(form()).toMatchObject({ draft: { id: savedProvider.id, isNew: false }, apiKeyInput: key, saving: false });
  const error = findElementNode(render(props), el => typeof el.props.error === 'string');
  expect(String(error?.props.error)).toContain(provider.name);
  expect(String(error?.props.error)).toContain('API Key');
  expect(String(error?.props.error)).not.toContain('refresh failed');

  form().onSave();
  await vi.waitFor(() => expect(setProviderKey).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(findElementNode(render(props), el => el.type === ProviderFormFields)).toBeNull());
  expect(saveProviderConfig).toHaveBeenCalledTimes(2);
  expect(saveProviderConfig).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: savedProvider.id }));
  expect(saveProviderConfig).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ createNew: true }));
  expect(setProviderKey).toHaveBeenLastCalledWith({ providerId: savedProvider.id, apiKey: key.trim() });
  expect(onRefreshProviders).toHaveBeenCalledTimes(2);
});

it('在途保存防重入：同帧两次保存只发一次 createNew，在途期间 saving 不被第二次调用复位', async () => {
  const gate = Promise.withResolvers<ProviderConfigPublic>();
  const saveProviderConfig = vi.fn(() => gate.promise);
  const setProviderKey = vi.fn(async () => undefined);
  const onRefreshProviders = vi.fn(async () => undefined);
  vi.stubGlobal('window', { jiushililu: { listSessions: async () => [], saveProviderConfig, setProviderKey } });
  const render = mount(ModelSettingsPane);
  const props = paneProps(onRefreshProviders);
  const grid = findElementNode(render(props), el => el.type === ModelCatalogGrid)!;
  (grid.props as unknown as React.ComponentProps<typeof ModelCatalogGrid>).onPickPreset(preset);
  const form = () => findElementNode(render(props), el => el.type === ProviderFormFields)!.props as unknown as React.ComponentProps<typeof ProviderFormFields>;
  form().onPatch({ defaultModelId: 'model-a' });
  form().onApiKeyInput('race-key');

  form().onSave();
  form().onSave();
  expect(saveProviderConfig).toHaveBeenCalledTimes(1);
  expect(setProviderKey).not.toHaveBeenCalled();
  expect(form().saving).toBe(true);

  gate.resolve({ ...provider, id: 'host-race-1' });
  await vi.waitFor(() => {
    expect(findElementNode(render(props), el => el.type === ProviderFormFields)).toBeNull();
  });
  expect(saveProviderConfig).toHaveBeenCalledTimes(1);
  expect(setProviderKey).toHaveBeenCalledTimes(1);
  expect(setProviderKey).toHaveBeenCalledWith({ providerId: 'host-race-1', apiKey: 'race-key' });
});

it('buildProviderSaveInput 失败时 persistDraft 返回 null，保留表单与草稿且不调宿主保存', async () => {
  const saveProviderConfig = vi.fn();
  vi.stubGlobal('window', { jiushililu: { listSessions: async () => [], saveProviderConfig } });
  const onRefreshProviders = vi.fn(async () => undefined);
  const render = mount(ModelSettingsPane);
  const props = paneProps(onRefreshProviders);
  const grid = findElementNode(render(props), el => el.type === ModelCatalogGrid)!;
  (grid.props as unknown as React.ComponentProps<typeof ModelCatalogGrid>).onPickPreset(preset);
  const form = () => findElementNode(render(props), el => el.type === ProviderFormFields)!.props as unknown as React.ComponentProps<typeof ProviderFormFields>;
  form().onPatch({
    defaultModelId: 'model-a',
    customHeaderRows: [{ id: 0, name: 'bad header name', value: 'x' }],
  });
  form().onSave();
  await vi.waitFor(() => expect(form().saving).toBe(false));
  expect(form().draft.isNew).toBe(true);
  expect(saveProviderConfig).not.toHaveBeenCalled();
  expect(onRefreshProviders).not.toHaveBeenCalled();
});
