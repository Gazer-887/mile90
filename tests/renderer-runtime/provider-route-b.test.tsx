import React from 'react';
import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderConfigPublic } from '../../src/shared/contracts';
import type { SaveModelPricingInput, VerifyProviderModelsResult } from '../../src/shared/desktop';
import { setActiveLocale } from '../../src/shared/i18n';
import { BrandLogo } from '../../src/renderer/src/components/settings/BrandLogo';
import { ModelOptionsEditor } from '../../src/renderer/src/components/settings/ModelOptionsEditor';
import { ModelPricingFields } from '../../src/renderer/src/components/settings/ModelPricingFields';
import { ProviderIconPicker } from '../../src/renderer/src/components/settings/ProviderIconPicker';
import { ProviderDetailPane } from '../../src/renderer/src/components/settings/ProviderDetailPane';
import { ProviderFormFields } from '../../src/renderer/src/components/settings/ProviderFormFields';
import { executeDraftProtocolProbe } from '../../src/renderer/src/components/settings/ModelSettingsPane';
import {
  applyProtocolChange,
  buildMemberModelRows,
  buildProviderPatchInput,
  buildProviderSaveInput,
  fromProviderRecord,
  withFaceUpdated,
} from '../../src/renderer/src/components/settings/ProviderDraft';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const provider: ProviderConfigPublic = {
  id: 'gateway', name: 'Gateway', protocol: 'openai-compatible',
  baseUrl: 'https://gateway.example/v1',
  faces: [
    { protocol: 'openai-compatible', baseUrl: 'https://gateway.example/v1' },
    { protocol: 'gemini', baseUrl: 'https://gemini.example/v1beta', authMode: 'bearer' },
  ],
  defaultModelId: 'gemini-2.5-flash',
  models: ['gemini-2.5-flash', 'model-denied', 'model-offline'],
  modelProtocols: { 'gemini-2.5-flash': { defaultProtocol: 'gemini' } },
  customHeaders: { 'X-Project': 'fixture-value' },
  customIcon: { kind: 'builtin', value: 'google' },
  hasApiKey: true, updatedAt: '2026-12-05T00:00:00.000Z',
};

const noop = () => undefined;
const html = (tree: React.ReactNode) => renderToStaticMarkup(tree).replaceAll('<!-- -->', '');

function installBridge(methods: Record<string, unknown>) {
  vi.stubGlobal('window', { jiushililu: { listSessions: async () => [], ...methods } });
}

function mount<Props>(component: React.FC<Props>) {
  const hooks = createHookRuntime();
  return {
    render(props: Props) {
      setActiveHookRuntime(hooks.runtime);
      hooks.beginRender();
      try {
        const tree = component(props);
        if (!React.isValidElement<{ children: React.ReactNode; footer?: React.ReactNode }>(tree)) {
          throw new Error('预期组件返回单个 React 元素');
        }
        hooks.flushEffects();
        return tree;
      } finally {
        setActiveHookRuntime(null);
      }
    },
    dispose: hooks.cleanupEffects,
  };
}

function click(tree: React.ReactNode, label: string) {
  const button = findElementNode(tree, el => el.props.children === label && typeof el.props.onClick === 'function');
  expect(button, label).not.toBeNull();
  return (button!.props.onClick as () => void | Promise<void>)();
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

afterEach(() => {
  vi.unstubAllGlobals();
  setActiveHookRuntime(null);
  setActiveLocale('zh-CN');
});

it('供应商操作栏编辑使用细边副键，模型六列跟随详情区宽度并保留默认行尾轨', () => {
  const detail = mount(ProviderDetailPane);
  const onEdit = vi.fn();
  const onTest = vi.fn();
  const tree = detail.render({ ...detailProps, onEdit, onTest });
  const edit = findElementNode(tree, el => el.props.onClick === onEdit && el.props.variant !== undefined);
  const test = findElementNode(tree, el => el.props.onClick === onTest);
  expect(html(edit)).toContain('control-secondary');
  expect(html(edit)).not.toContain('control-stamp');
  expect(html(test)).toContain('control-micro');
  expect(html(test)).not.toContain('control-stamp');
  expect(html(edit)).toContain('control-micro');

  const defaultRow = findElementNode(tree, el => el.props['data-model-id'] === provider.defaultModelId);
  const otherRow = findElementNode(tree, el => el.props['data-model-id'] === 'model-denied');
  expect(defaultRow).not.toBeNull();
  expect(otherRow).not.toBeNull();
  expect(html(defaultRow)).toContain('@min-[36rem]/provider-models:grid-cols-');
  expect(html(defaultRow)).toMatch(/<span aria-hidden="true"[^>]*><\/span><\/li>$/);
  expect(html(otherRow)).toContain('text-[var(--status-danger)]');
  expect(html(otherRow)).toContain('hover:bg-[var(--status-danger-hover-bg)]');
  detail.dispose();
});

it('保存草稿与增删重排模型都携带已存请求头和自定义图标', () => {
  const extras = { customHeaders: provider.customHeaders, customIcon: provider.customIcon };
  expect(buildProviderSaveInput(fromProviderRecord(provider))).toMatchObject({ ok: true, input: extras });
  const patch = buildProviderPatchInput(provider, { models: ['model-offline', provider.defaultModelId] });
  expect(patch.models).toEqual(['model-offline', provider.defaultModelId]);
  expect(patch).toMatchObject(extras);
});

it('Gemini 默认使用专用认证头，允许 Bearer，并携带试用模型和请求头探测', async () => {
  const probe = vi.fn(async () => ({ ok: true, message: '', faces: [] }));
  installBridge({ probeProviderProtocols: probe });
  const base = { ...provider, faces: undefined, modelProtocols: undefined };
  const switched = applyProtocolChange(fromProviderRecord(base), undefined, 'gemini');
  expect(switched.authMode).toBe('x-goog-api-key');
  const draft = {
    ...withFaceUpdated(switched, 'gemini', { authMode: 'bearer' }),
    trialModelId: 'gemini-2.0-flash',
  };
  await executeDraftProtocolProbe(draft, '');
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({
    trialModelId: draft.trialModelId, customHeaders: provider.customHeaders,
    faces: [expect.objectContaining({ protocol: 'gemini', authMode: 'bearer' })],
  }));
});

it('表单把请求头与图标收进高级区，并显示试用模型输入和 Gemini 认证选项', () => {
  setActiveLocale('en-US');
  const draft = applyProtocolChange(fromProviderRecord(provider), undefined, 'gemini');
  const markup = html(<ProviderFormFields {...formProps} draft={draft} />);
  expect(markup).toContain('Trial model');
  expect(markup).toContain('x-goog-api-key');
  expect(markup).toMatch(/<details[^>]*>(?:(?!<\/details>).)*<summary[^>]*>Custom headers<\/summary>/s);
  expect(markup).toMatch(/type="password"[^>]*value="fixture-value"/);
  expect(markup).toContain('Fetch favicon');
  expect(markup).toContain('Reset to auto');
});

it('只允许本地图片数据作为自定义图标来源，非法值与旧内置图标均平滑安全回退', () => {
  const value = 'data:image/png;base64,aGVsbG8=';
  expect(html(<BrandLogo brand="generic" customIcon={{ kind: 'favicon', value }} />)).toContain('src="' + value + '"');
  expect(html(<BrandLogo brand="google" customIcon={{ kind: 'data-url', value: 'https://tracker.example/icon.png' }} />))
    .toBe(html(<BrandLogo brand="google" />));
  const legacyKnown = html(<BrandLogo brand="generic" customIcon={{ kind: 'builtin', value: 'moonshot' }} />);
  expect(legacyKnown).toContain('data-icon-source="custom-decorative"');
  expect(legacyKnown).toContain('data-custom-icon="moonshot"');
  expect(legacyKnown).toContain('data-verified-brand="generic"');
  expect(legacyKnown).not.toContain('data-brand-badge="moonshot"');
  expect(legacyKnown).toContain('>KM<');
  const legacyUnknown = html(<BrandLogo brand="qwen" customIcon={{ kind: 'builtin', value: 'sparkle' }} />);
  expect(legacyUnknown).toContain('data-icon-source="verified-endpoint"');
  expect(legacyUnknown).toContain('data-brand-badge="qwen"');
  expect(legacyUnknown).toContain('>BL<');
});

it('批量验活把返回结果按模型显示，保留延迟和错误提示', async () => {
  setActiveLocale('en-US');
  const verify = vi.fn(async (): Promise<VerifyProviderModelsResult> => ({ results: [
    { modelId: provider.defaultModelId, protocol: 'gemini', ok: true, status: 200, latencyMs: 24 },
    { modelId: 'model-denied', protocol: 'openai-compatible', ok: false, status: 401, latencyMs: 10, errorMessage: 'Denied by endpoint' },
    { modelId: 'model-offline', protocol: 'openai-compatible', ok: false, status: null, latencyMs: 100, errorMessage: 'Timed out' },
  ] }));
  installBridge({ verifyProviderModels: verify, listModelPricing: async () => ({ overrides: {} }) });
  const detail = mount(ProviderDetailPane);
  try {
    click(detail.render(detailProps), 'Verify Selected Models');
    expect(verify).toHaveBeenCalledWith({ providerId: provider.id, modelIds: provider.models });
    expect(html(detail.render(detailProps))).toContain('Stop waiting');
    await vi.waitFor(() => {
      const markup = html(detail.render(detailProps));
      expect(markup).toMatch(/Available[^<]*24 ms/);
      expect(markup).toMatch(/title="Denied by endpoint"[^>]*>Auth failed[^<]*10 ms/);
      expect(markup).toMatch(/title="Timed out"[^>]*>Unavailable[^<]*100 ms/);
      expect(markup).toContain('Est.');
    });
  } finally {
    detail.dispose();
  }
});

it('高级模型设置来源区真实渲染可追溯 docUrl 链接（P1-04）', async () => {
  const editor = mount(ModelOptionsEditor);
  const openaiProvider: ProviderConfigPublic = {
    ...provider,
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    faces: [{ protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }],
    defaultModelId: 'gpt-6-astra',
    models: ['gpt-6-astra'],
    modelProtocols: {},
  };
  const props = { open: true, provider: openaiProvider, modelId: 'gpt-6-astra', onSave: async () => {}, onOpenChange: noop };
  try {
    editor.render(props);
    await vi.waitFor(() => {
      const markup = html(editor.render(props)?.props.children);
      expect(markup).toContain('data-testid="model-source-doc-url"');
      expect(markup).toContain('href="https://platform.openai.com/docs/models"');
      expect(markup).toContain('rel="noreferrer noopener"');
    });
  } finally {
    editor.dispose();
  }
});

it('高级模型设置的请求预览使用模型所属 Gemini 面及该面的地址', async () => {
  const editor = mount(ModelOptionsEditor);
  const props = { open: true, provider, modelId: provider.defaultModelId, onSave: async () => {}, onOpenChange: noop };
  try {
    const tree = editor.render(props);
    const preview = findElementNode(tree, el => el.props.children === '生成预览');
    expect(preview).not.toBeNull();
    (preview!.props.onClick as () => void)();
    await vi.waitFor(() => {
      const markup = html(editor.render(props)?.props.children);
      expect(markup).toContain('https://gemini.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
      expect(markup).toContain('[REDACTED]');
      expect(markup).not.toContain('fixture-value');
    });
  } finally {
    editor.dispose();
  }
});

it.each(['Authorization', 'X-Goog-Api-Key', 'Connection', 'Host', 'bad name'])('非法请求头名称 %s 阻断草稿保存和试用探测', async name => {
  const draft = { ...fromProviderRecord(provider), customHeaderRows: [{ id: 0, name, value: 'fixture' }] };
  const probe = vi.fn();
  installBridge({ probeProviderProtocols: probe });
  expect(buildProviderSaveInput(draft)).toMatchObject({ ok: false });
  expect(await executeDraftProtocolProbe(draft, '')).toMatchObject({ ok: false });
  expect(probe).not.toHaveBeenCalled();
  expect(html(<ProviderFormFields {...formProps} draft={draft} />)).toContain('role="alert"');
});

it.each(['a\r\nb', 'a\0b', 'a'.repeat(4097)])('非法请求头值阻断保存', value => {
  const draft = { ...fromProviderRecord(provider), customHeaderRows: [{ id: 0, name: 'X-Project', value }] };
  expect(buildProviderSaveInput(draft)).toMatchObject({ ok: false });
});

it('编辑器最多允许 20 行，删除最后一行明确清空已存请求头', () => {
  const base = fromProviderRecord(provider);
  const rows = Array.from({ length: 21 }, (_, id) => ({ id, name: 'X-Test-' + id, value: '' }));
  expect(buildProviderSaveInput({ ...base, customHeaderRows: rows.slice(0, 20) })).toMatchObject({ ok: true });
  expect(buildProviderSaveInput({ ...base, customHeaderRows: rows })).toMatchObject({ ok: false });
  expect(buildProviderSaveInput({ ...base, customHeaderRows: [], customHeaders: {}, customIcon: null }))
    .toMatchObject({ ok: true, input: { customHeaders: {}, customIcon: null } });
});

it('站点图标通过桥接抓取并更换图标，恢复默认向草稿写入 null', async () => {
  setActiveLocale('en-US');
  const icon = { kind: 'favicon', value: 'data:image/png;base64,aGVsbG8=' } as const;
  const fetchProviderFavicon = vi.fn(async () => ({ ok: true, icon }));
  installBridge({ fetchProviderFavicon });
  const picker = mount(ProviderIconPicker);
  const onChange = vi.fn();
  const props = { baseUrl: 'https://gateway.example/v1', brand: 'generic' as const, value: null, onChange, onBusyChange: noop };
  try {
    click(picker.render(props), 'Fetch favicon');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(icon));
    expect(fetchProviderFavicon).toHaveBeenCalledWith({ baseUrl: props.baseUrl });
    click(picker.render({ ...props, value: icon }), 'Reset to auto');
    expect(onChange).toHaveBeenLastCalledWith(null);
  } finally {
    picker.dispose();
  }
});

it('停止等待后丢弃迟到的验活结果，宿主返回后恢复检测入口', async () => {
  setActiveLocale('en-US');
  const result = Promise.withResolvers<VerifyProviderModelsResult>();
  const verify = vi.fn(() => result.promise);
  installBridge({ verifyProviderModels: verify, listModelPricing: async () => ({ overrides: {} }) });
  const detail = mount(ProviderDetailPane);
  try {
    click(detail.render(detailProps), 'Verify Selected Models');
    click(detail.render(detailProps), 'Stop waiting');
    expect(html(detail.render(detailProps))).toContain('Stopped waiting.');
    click(detail.render(detailProps), 'Verify Selected Models');
    expect(verify).toHaveBeenCalledTimes(1);
    result.resolve({ results: [{ modelId: provider.defaultModelId, protocol: 'gemini', ok: true, status: 200, latencyMs: 5 }] });
    await vi.waitFor(() => {
      const tree = detail.render(detailProps);
      const button = findElementNode(tree, el => el.props.children === 'Verify Selected Models');
      expect(button?.props.disabled).toBe(false);
      expect(html(tree)).not.toContain('5 ms');
    });
  } finally {
    detail.dispose();
  }
});

it('定价从目录与端点取估算，保留三档 0、币种及目录别名，并可清除覆盖', async () => {
  setActiveLocale('en-US');
  const meta = {
    providerId: provider.id, modelId: provider.defaultModelId, displayName: provider.defaultModelId,
    contextWindowTokens: null, reasoningEfforts: null, defaultReasoningEffort: null,
    supportsStreaming: true, supportsReasoning: null, supportsToolCalling: null,
    pricing: { currency: 'USD', inputPerMillion: 51, cacheHitInputPerMillion: 5, outputPerMillion: 108, sourceNote: null },
  };
  const listModelPricing = vi.fn(async () => ({ overrides: {} }));
  const saveModelPricing = vi.fn(async (_input: SaveModelPricingInput) => null);
  installBridge({ listModelPricing, saveModelPricing });
  const detail = mount(ProviderDetailPane);
  const editor = mount(ModelOptionsEditor);
  const fields = mount(ModelPricingFields);
  const currentDetail = () => detail.render({ ...detailProps, models: buildMemberModelRows(provider, [meta]) });
  const getEditorProps = () => {
    const element = findElementNode(currentDetail(), el => el.type === ModelOptionsEditor);
    expect(element).not.toBeNull();
    return element!.props as unknown as React.ComponentProps<typeof ModelOptionsEditor>;
  };
  try {
    const tree = currentDetail();
    const edit = findElementNode(tree, el => typeof el.props.label === 'string' && el.props.label.includes(provider.defaultModelId));
    expect(edit).not.toBeNull();
    (edit!.props.onClick as () => void)();
    await vi.waitFor(() => expect(getEditorProps().pricing?.status).toBe('ready'));
    expect(listModelPricing).toHaveBeenCalledTimes(1);
    const modelRow = () => findElementNode(currentDetail(), el => el.props['data-model-id'] === provider.defaultModelId);
    expect(html(modelRow())).toContain('Input 51');

    const editPriceFields = () => {
      const dialog = editor.render(getEditorProps());
      const node = findElementNode(dialog?.props.children, el => el.type === ModelPricingFields);
      expect(node).not.toBeNull();
      return fields.render(node!.props as unknown as React.ComponentProps<typeof ModelPricingFields>);
    };
    const initial = html(editPriceFields());
    expect(initial).toContain('placeholder="0.3"');
    expect(initial).toContain('placeholder="0.03"');
    expect(initial).toContain('placeholder="2.5"');
    expect(initial).toContain('Est.');
    const select = (label: string, value: string) => {
      const menu = findElementNode(editPriceFields(), el => el.props.ariaLabel === label);
      expect(menu).not.toBeNull();
      (menu!.props.onValueChange as (value: string) => void)(value);
    };
    select('Price alias', 'gpt-4o');
    expect(html(editPriceFields())).toContain('placeholder="1.25"');
    expect(html(editPriceFields())).toContain('Output 10');
    for (const placeholder of ['2.5', '1.25', '10']) {
      const input = findElementNode(editPriceFields(), el => el.type === 'input' && el.props.placeholder === placeholder);
      expect(input?.props.min).toBe(0);
      (input!.props.onChange as (event: unknown) => void)({ target: { value: '0', valueAsNumber: 0 } });
    }
    select('Currency', 'CNY');
    await click(editor.render(getEditorProps())?.props.footer, 'Save');
    await vi.waitFor(() => expect(saveModelPricing).toHaveBeenCalledWith({
      providerId: provider.id, modelId: provider.defaultModelId,
      override: { currency: 'CNY', inputPerMillion: 0, cacheHitInputPerMillion: 0, outputPerMillion: 0, catalogAlias: 'gpt-4o', updatedAt: expect.any(String) },
    }));
    expect(html(modelRow())).toContain('Input 0');
    (edit!.props.onClick as () => void)();
    click(editPriceFields(), 'Clear pricing override');
    await click(editor.render(getEditorProps())?.props.footer, 'Save');
    await vi.waitFor(() => expect(saveModelPricing).toHaveBeenLastCalledWith({
      providerId: provider.id, modelId: provider.defaultModelId, override: null,
    }));
    expect(html(modelRow())).toContain('Input 51');
  } finally {
    fields.dispose();
    editor.dispose();
    detail.dispose();
  }
});
