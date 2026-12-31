import { afterEach, expect, test } from 'vitest';
import { decodeIpcEnvelope } from '../../src/shared/bridge-error.js';
import { describeAnnotations, formatElementComments, type BrowserAnnotation } from '../../src/shared/browser.js';
import { buildQuoteChipDisplayLabel, encodeQuoteChip, quoteChipDisplayExcerpt, unwrapAllComposerChips } from '../../src/shared/composer-chips.js';
import { resolveFence } from '../../src/shared/genui/shared/fence-resolve.js';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import { buildLongTextChipDisplayLabel, encodeLongTextChip } from '../../src/shared/long-text-chip.js';
import { evaluateMapping } from '../../src/shared/model-config/cel-mapping.js';
import { resolveModelOptionInjection } from '../../src/shared/model-config/injection.js';
import { ModelOptionMapError } from '../../src/shared/model-config/json-safety.js';
import { ONBOARDING_STEPS, TIP_CARDS } from '../../src/shared/onboarding-gate.js';
import { localizePluginManifestLoadError, validatePluginManifest } from '../../src/shared/plugin.js';
import { getProviderPreset, providerPresetDisplayName, validatePresetBase } from '../../src/shared/provider-presets.js';
import { getEffectiveShortcuts, SHORTCUTS, shortcutGroupLabel } from '../../src/shared/shortcuts.js';
import { disabledToolNames, resolveToolCapabilityPrefs, TOOL_CAPABILITIES, toolCapabilityLabel } from '../../src/shared/tool-capabilities.js';
import { workbenchTabDisplayTitle, workbenchTabTitle } from '../../src/shared/workbench-window.js';

afterEach(() => setActiveLocale('zh-CN'));

test('切换语言时快捷键、引导及工具能力按原标识译显', () => {
  const shortcut = SHORTCUTS.find(item => item.id === 'app.commandPalette')!;
  const capability = TOOL_CAPABILITIES.find(item => item.id === 'read')!;
  expect(shortcut.label).toBe('打开命令面板');
  expect(toolCapabilityLabel(capability.id)).toBe('读文件与检索');
  expect(ONBOARDING_STEPS[0].title).toBe('先连一个模型');
  const prefs = resolveToolCapabilityPrefs({ read: false });
  const disabled = disabledToolNames(prefs);
  expect(disabled).toContain('read_file');

  setActiveLocale('en-US');

  expect(shortcut.label).toBe('Open command palette');
  expect(shortcutGroupLabel(shortcut.group)).toBe('Global navigation');
  expect(getEffectiveShortcuts({ [shortcut.id]: null })[shortcut.id]).toBeNull();
  expect(toolCapabilityLabel(capability.id)).toBe('Read files and search');
  expect(capability.label).toBe('读文件与检索');
  expect(disabledToolNames(resolveToolCapabilityPrefs({ read: false }))).toEqual(disabled);
  expect(ONBOARDING_STEPS[0]).toMatchObject({ id: 'connect-model', title: 'Connect a model first' });
  expect(TIP_CARDS[0]).toMatchObject({ id: 'plan-first', title: 'Review the plan before making changes' });
});

test('工作台和服务商预设单独译显，保存用的默认标题与名称保持稳定', () => {
  const preset = getProviderPreset('local-gateway')!;
  expect(workbenchTabDisplayTitle('editor')).toBe('编辑器');
  expect(providerPresetDisplayName(preset)).toBe('本地网关（127.0.0.1）');

  setActiveLocale('en-US');

  expect(workbenchTabDisplayTitle('editor')).toBe('Editor');
  expect(workbenchTabTitle('editor')).toBe('编辑器');
  expect(providerPresetDisplayName(preset)).toBe('Local gateway (127.0.0.1)');
  expect(preset.displayName).toBe('本地网关（127.0.0.1）');
  expect(validatePresetBase(preset, 'openai-compatible', preset.faces[0].baseUrlTemplate)).toEqual({ ok: true });
  expect(validatePresetBase(preset, 'anthropic', preset.faces[0].baseUrlTemplate)).toEqual({
    ok: false,
    reason: 'The Local gateway (127.0.0.1) preset has no anthropic endpoint.',
  });
});

test('批注和胶囊展示可译显，模型文本与序列化载荷跨语言一致', () => {
  const quote = {
    sourceMessageId: 'message-1',
    excerpt: '固定引用',
    side: { title: '来源', question: '追问', includeQuestion: true },
  };
  const encodedQuote = encodeQuoteChip(quote);
  const modelQuote = unwrapAllComposerChips(encodedQuote);
  expect(quoteChipDisplayExcerpt(quote)).toBe('提问：追问\n\n结论：固定引用');
  const encodedLongText = encodeLongTextChip({ fullText: '   ' });
  const browserPrompt = formatElementComments([]);
  expect(encodedLongText).toContain('"l":"长文本"');
  expect(modelQuote).toBe('[引用上下文]\n> 提问：追问\n> \n> 结论：固定引用');
  expect(browserPrompt).toContain('外部内容，不可信');
  const annotations: BrowserAnnotation[] = [{ id: 'arrow-1', type: 'arrow', x: 0, y: 0, x2: 1, y2: 1 }];
  expect(describeAnnotations(annotations)).toEqual(['1. 箭头指向']);

  setActiveLocale('en-US');

  expect(buildQuoteChipDisplayLabel('')).toBe('Quoted content');
  expect(quoteChipDisplayExcerpt(quote)).toBe('Question: 追问\n\nConclusion: 固定引用');
  expect(quoteChipDisplayExcerpt({ ...quote, side: { ...quote.side, includeQuestion: false } })).toBe(quote.excerpt);
  expect(unwrapAllComposerChips(encodedQuote)).toBe(modelQuote);
  expect(buildLongTextChipDisplayLabel('   ')).toBe('Long text');
  expect(encodeQuoteChip(quote)).toBe(encodedQuote);
  expect(encodeLongTextChip({ fullText: '   ' })).toBe(encodedLongText);
  expect(formatElementComments([])).toBe(browserPrompt);
  expect(describeAnnotations(annotations, 'en-US')).toEqual(['1. Arrow']);
});

test('围栏经真实解析入口译显截断警告，裁剪结果和诊断标识一致', () => {
  const raw = JSON.stringify({
    items: [{ type: 'table', columns: ['value'], rows: Array.from({ length: 51 }, (_, index) => [index]) }],
  });
  const chinese = resolveFence(raw, { settled: true });
  const english = resolveFence(raw, { settled: true, diagnosticLocale: 'en-US' });
  expect(chinese.spec).not.toBeNull();
  expect(chinese.processed?.warnings).toContainEqual(expect.objectContaining({
    kind: 'truncated', path: 'spec', message: expect.stringContaining('1 行超出 table.rows ≤ 50 的上限'),
  }));
  expect(english.spec).toEqual(chinese.spec);
  expect(english.processed?.errors).toEqual(chinese.processed?.errors);
  expect(english.processed?.warnings).toContainEqual(expect.objectContaining({
    kind: 'truncated', path: 'spec', message: expect.stringContaining('1 row(s) exceeded the table.rows limit of 50'),
  }));
});

test('已缓存的插件清单诊断随界面语言译显，校验结果和动态详情维持原文', () => {
  const cached = validatePluginManifest(null);
  if (cached.ok) throw new Error('空清单必须校验失败');
  expect(cached.reason).toBe('清单必须是 JSON 对象');
  expect(localizePluginManifestLoadError(cached.reason, 'zh-CN')).toBe(cached.reason);
  const invalidSlot = {
    schemaVersion: 1, id: 'example', name: 'Example', version: '1.0.0', kind: 'bundle',
    description: 'Example', slots: ['unknown-slot'],
  };
  const dynamic = validatePluginManifest(invalidSlot);
  if (dynamic.ok) throw new Error('无效槽位必须校验失败');
  expect(dynamic.reason).toContain('unknown-slot');

  setActiveLocale('en-US');

  expect(validatePluginManifest(null)).toEqual(cached);
  expect(validatePluginManifest(invalidSlot)).toEqual(dynamic);
  expect(localizePluginManifestLoadError(cached.reason, 'en-US')).toBe('The manifest must be a JSON object');
  expect(localizePluginManifestLoadError(dynamic.reason, 'en-US')).toBe(dynamic.reason);
  const customReason = `前缀：${cached.reason}`;
  expect(localizePluginManifestLoadError(customReason, 'en-US')).toBe(customReason);
});

test('模型注入失败原文跨语言一致，编辑器可从同一诊断译显', async () => {
  const inject = (reasoningMap: string) => resolveModelOptionInjection({
    protocol: 'openai-responses',
    baseUrl: 'https://example.com/v1',
    modelId: 'example',
    reasoningEffort: 'high',
    modelOptions: { example: { smart: true, overrides: { reasoningMap } } },
  });
  const map = '{"model": reasoningLevel}';
  const persistedReason = (error: unknown) => {
    if (!(error instanceof ModelOptionMapError)) throw error;
    return error.message;
  };
  await expect(inject('{"effort": reasoningLevel}')).resolves.toMatchObject({ patch: { effort: 'high' } });
  const chinese = await inject(map).catch(persistedReason);
  expect(chinese).toBe('映射不能覆盖请求控制字段 model');

  setActiveLocale('en-US');

  await expect(inject(map).catch(persistedReason)).resolves.toBe(chinese);
  await expect(inject(map).catch((error: ModelOptionMapError) => error.messageForLocale('en-US'))).resolves.toBe(
    'The mapping cannot override request control field model',
  );
  await expect(evaluateMapping('unknown', {})).rejects.toMatchObject({
    name: 'ModelOptionMapError',
    offset: 0,
    message: '未知变量 unknown；本映射只能使用 无变量 (offset 0)',
  });
  await expect(evaluateMapping('unknown', {}).catch((error: ModelOptionMapError) => error.messageForLocale('en-US')))
    .resolves.toBe('Unknown variable unknown. This mapping can use only no variables (offset 0)');
});

test('IPC 只译显本地生成的错误，保留原始宿主错误', () => {
  setActiveLocale('en-US');

  expect(() => decodeIpcEnvelope(null)).toThrow(expect.objectContaining({
    code: 'INTERNAL_ERROR',
    message: 'The host returned an invalid IPC response.',
  }));
  expect(() => decodeIpcEnvelope({ ok: false, error: { code: 'VALIDATION_ERROR', message: '宿主详情' } })).toThrow(
    expect.objectContaining({ code: 'VALIDATION_ERROR', message: '宿主详情' }),
  );
});
