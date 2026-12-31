import assert from 'node:assert/strict';
import { test } from 'vitest';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import {
  ModelOptionMapError,
  buildRequestPreview,
  evaluateMapping,
  loadReference,
  mergePatch,
  resolveModelConfig,
} from '../../src/shared/model-config/index.js';
import { expandExactModelAlternatives } from '../../src/shared/model-config/reference.js';
import { effectiveModelOptions } from '../../src/shared/model-config/options.js';
import type {
  ModelApiFormat,
  ModelReference,
  RequestPreview,
  ResolvedModelConfig,
} from '../../src/shared/model-config/index.js';

// 契约测试覆盖受限 CEL 映射求值与公开模型参考规则（来源为九十里路自主整理的公开 API 文档配置）。

const reference: ModelReference = await loadReference();
const provider = (id: string) => reference.providers.find((item) => item.id === id)!;
const resolve = (id: string, modelId: string): ResolvedModelConfig =>
  resolveModelConfig(reference, {
    modelId,
    baseUrl: provider(id).baseUrl!,
    apiFormat: provider(id).apiFormat as ModelApiFormat,
  });
const preview = (
  id: string,
  modelId: string,
  values: Partial<{ reasoningLevel: string | null; maxOutputTokens: number | null; reasoningMap: string | null; maxOutputTokensMap: string | null }> = {},
): Promise<RequestPreview> => {
  const found = resolve(id, modelId);
  return buildRequestPreview({
    apiFormat: provider(id).apiFormat as ModelApiFormat,
    baseUrl: provider(id).baseUrl!,
    modelId,
    reasoningMap: found.reasoningMap,
    maxOutputTokensMap: found.maxOutputTokensMap,
    ...values,
  });
};

test('公开模板沿用精确协议与地址，不含账号配置，所有实例有来源', () => {
  assert.equal(reference.revision, 1);
  assert.equal(reference.providers.length, 19);
  assert.equal(provider('deepseek').apiFormat, 'anthropic-messages');
  assert.equal(provider('deepseek').baseUrl, 'https://api.deepseek.com/anthropic');
  assert.equal(provider('deepseek').keyUrl, 'https://platform.deepseek.com/api_keys');
  assert.equal(provider('bailian').baseUrl, 'https://dashscope.aliyuncs.com/apps/anthropic');
  assert.equal(provider('bailian-intl').apiFormat, 'openai-chat-completions');
  assert.equal(provider('openai').apiFormat, 'openai-responses');
  assert.equal((provider('google-gemini').modelIds ?? []).length, 0);
  assert.equal(provider('mistral').keyUrl, 'https://console.mistral.ai/api-keys');
  assert.equal((reference.rawRules as Record<string, unknown>).builtinProviderModelRules, undefined);
  assert.equal((reference.rawRules as Record<string, unknown>).providerRules, undefined);
  assert.ok(reference.models.length >= 3);
  for (const item of reference.models) {
    assert.ok(item.source!.rulePaths.length > 0);
    assert.deepEqual(item.defaults, { reasoningLevel: null, maxOutputTokens: null });
  }
});

test('三家精确实例的能力和来源逐层匹配已核实默认配置', () => {
  const cases: Array<[string, string, number, number, string[], string[], Record<string, boolean | null>]> = [
    ['deepseek', 'deepseek-flash', 1000000, 384000, ['text', 'image'], ['disabled', 'low', 'high', 'max'], { toolCall: true, jsonSchemaOutput: false, nativeWebSearch: true, midConversationSystem: true }],
    ['openai', 'gpt-6-astra', 1050000, 128000, ['text', 'image', 'pdf'], ['low', 'medium', 'high', 'xhigh', 'max'], { toolCall: true, jsonSchemaOutput: true, nativeWebSearch: false, midConversationSystem: false }],
    ['anthropic', 'claude-fable-5-1', 1000000, 128000, ['text', 'image', 'pdf'], ['low', 'medium', 'high', 'xhigh', 'max'], { toolCall: true, jsonSchemaOutput: true, nativeWebSearch: true, midConversationSystem: true }],
  ];
  for (const [id, modelId, contextWindow, maxOutputTokens, modalities, levels, capabilities] of cases) {
    const value = resolve(id, modelId);
    assert.equal(value.matched, true);
    assert.equal(value.contextWindow, contextWindow);
    assert.equal(value.maxOutputTokens, maxOutputTokens);
    assert.deepEqual(value.inputModalities, modalities);
    assert.deepEqual(value.reasoningLevels, levels);
    assert.deepEqual(value.capabilities, capabilities);
    assert.ok(
      value.source!.rulePaths.some((path) => path.startsWith('mile90.modelConfigRules.modelRules[')),
      `${modelId} should match mile90.modelConfigRules.modelRules`,
    );
  }
});

test('模型配置来源和合成请求预览随界面语言切换', async () => {
  const locale = getLocale();
  try {
    setActiveLocale('zh-CN');
    const recommendation = resolve('openai', 'gpt-6-astra');
    assert.equal(recommendation.source?.sourceId, 'mile90-public-reference');
    assert.match(recommendation.source.note, /^本机内置默认配置/);
    const chinese = await preview('openai', 'gpt-6-astra');
    assert.deepEqual(chinese.body.input, [{ role: 'user', content: [{ type: 'input_text', text: '这是一条本地合成预览消息。' }] }]);

    setActiveLocale('en-US');
    assert.match(recommendation.source.note, /built-in reference/);
    const english = await preview('openai', 'gpt-6-astra');
    assert.deepEqual(english, {
      ...chinese,
      body: { ...chinese.body, input: [{ role: 'user', content: [{ type: 'input_text', text: 'This is a sample message for the local preview.' }] }] },
    });
    const anthropic = await preview('deepseek', 'deepseek-flash');
    assert.deepEqual(anthropic.body.messages, [{ role: 'user', content: 'This is a sample message for the local preview.' }]);
  } finally {
    setActiveLocale(locale);
  }
});

test('未知模型不借通配兜底伪造能力或推理档位', () => {
  for (const modelId of ['unknown-model', 'gpt-made-up', 'claude-unpublished', 'deepseek-invented']) {
    const result = resolve('openai', modelId);
    assert.equal(result.matched, false);
    for (const [key, value] of Object.entries(result)) {
      if (key !== 'matched') assert.equal(value, null, key);
    }
  }
  assert.equal(
    resolveModelConfig(reference, { modelId: 'gpt-6-astra', baseUrl: 'bad-url', apiFormat: 'openai-responses' }).matched,
    false,
  );
});

test('规则整串匹配、模型忽略大小写，协议与 URL 保持大小写敏感', () => {
  const fake = {
    schemaVersion: 1,
    revision: null,
    sources: [],
    providers: [],
    models: [],
    rawRules: {
      modelRules: [{ modelMatch: 'exact-model', config: { properties: { contextWindow: 100, supportsToolCall: true }, optionSpecs: { reasoningLevel: { values: ['high'] } } } }],
      modelApiRules: [{ modelMatch: 'exact-model', apiTypeMatch: 'openai-responses', config: { properties: { contextWindow: 200 } } }],
      providerSiteRules: [{ modelMatch: 'exact-model', apiTypeMatch: 'openai-responses', baseUrlMatch: 'https://example\\.com/Api', config: { properties: { contextWindow: 300, supportsToolCall: null }, optionSpecs: { reasoningLevel: { values: ['max'] } } } }],
    },
  } as unknown as ModelReference;
  assert.equal(
    resolveModelConfig(fake, { modelId: 'prefix-exact-model', baseUrl: 'https://example.com/Api', apiFormat: 'openai-responses' }).matched,
    false,
  );
  const exact = resolveModelConfig(fake, { modelId: 'EXACT-MODEL', baseUrl: 'https://EXAMPLE.com/Api/', apiFormat: 'openai-responses' });
  assert.equal(exact.contextWindow, 300);
  assert.equal(exact.capabilities!.toolCall, null);
  assert.deepEqual(exact.reasoningLevels, ['max']);
  assert.equal(
    resolveModelConfig(fake, { modelId: 'exact-model', baseUrl: 'https://example.com/api', apiFormat: 'openai-responses' }).contextWindow,
    200,
  );
});

test('三协议原始真实映射逐档求值，字段和值准确', async () => {
  const common = reference.rawRules!.modelApiRules!;
  const mappings = [common[1], common[2], common[3]];
  for (const rule of mappings) {
    const specs = rule.config!.optionSpecs as { reasoningLevel: { map: string } };
    for (const level of ['disabled', 'enabled', 'low', 'high', 'max', 'none']) {
      const actual = await evaluateMapping(specs.reasoningLevel.map, { reasoningLevel: level });
      const effort = level === 'disabled' ? 'none' : level === 'enabled' ? 'high' : level;
      if (rule.apiTypeMatch === 'anthropic-messages') {
        assert.deepEqual(
          actual,
          level === 'disabled'
            ? { thinking: { type: 'disabled' } }
            : { thinking: { type: 'adaptive' }, output_config: { effort: level === 'enabled' ? 'high' : level } },
        );
      } else if (rule.apiTypeMatch === 'openai-responses') {
        assert.deepEqual(actual, { reasoning: { effort } });
      } else {
        assert.deepEqual(actual, {
          thinking: { type: ['disabled', 'none'].includes(level) ? 'disabled' : 'enabled' },
          enable_thinking: !['disabled', 'none'].includes(level),
          reasoning_effort: effort,
          reasoning: { effort },
        });
      }
    }
  }
});

test('三家 preset 所有真实档位生成准确协议字段和输出限制', async () => {
  const cases: Array<[string, string, string]> = [
    ['deepseek', 'deepseek-flash', 'max_tokens'],
    ['openai', 'gpt-6-astra', 'max_output_tokens'],
    ['anthropic', 'claude-fable-5-1', 'max_tokens'],
  ];
  for (const [id, modelId, maxField] of cases) {
    for (const reasoningLevel of resolve(id, modelId).reasoningLevels!) {
      const request = await preview(id, modelId, { reasoningLevel, maxOutputTokens: 4096 });
      assert.equal(request.body[maxField], 4096);
      assert.equal(request.method, 'POST');
      assert.equal(request.body.model, modelId);
      if (id === 'openai') {
        assert.deepEqual(request.body.reasoning, { effort: reasoningLevel });
      } else if (reasoningLevel === 'disabled') {
        assert.deepEqual(request.body.thinking, { type: 'disabled' });
      } else {
        assert.equal((request.body.thinking as { type: string }).type, id === 'deepseek' ? 'enabled' : 'adaptive');
        assert.equal((request.body.output_config as { effort: string }).effort, reasoningLevel);
      }
    }
  }
});

test('Chat Completions 真实 DeepSeek 规则逐档生成不同字段', async () => {
  const config = resolveModelConfig(reference, { modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', apiFormat: 'openai-chat-completions' });
  assert.equal(config.matched, true);
  for (const reasoningLevel of config.reasoningLevels!) {
    const request = await buildRequestPreview({
      apiFormat: 'openai-chat-completions',
      baseUrl: 'https://api.deepseek.com/v1',
      modelId: 'deepseek-flash',
      reasoningLevel,
      maxOutputTokens: 256,
      reasoningMap: config.reasoningMap,
      maxOutputTokensMap: config.maxOutputTokensMap,
    });
    assert.equal(request.body.max_completion_tokens, 256);
    assert.deepEqual(request.body.thinking, { type: reasoningLevel === 'disabled' ? 'disabled' : 'enabled' });
    assert.equal(request.body.reasoning_effort, reasoningLevel === 'disabled' ? undefined : reasoningLevel);
  }
});

test('用户未选档位或输出值时不注入映射，不把上限当默认值', async () => {
  const result = await preview('deepseek', 'deepseek-flash');
  assert.deepEqual(Object.keys(result.body).sort(), ['messages', 'model', 'stream']);
  const noSelection = await preview('openai', 'gpt-6-astra', { reasoningLevel: null, maxOutputTokens: null });
  assert.equal(noSelection.body.reasoning, undefined);
  assert.equal(noSelection.body.max_output_tokens, undefined);
});

test('真正 CEL 运算支持 JSON 值、括号、条件、逻辑、比较和四则', async () => {
  assert.deepEqual(
    await evaluateMapping('{"ok": !(reasoningLevel == "disabled") && (3 < 4 || false), "s": "ab", "n": +(9 - 1) * 3 / 2 % 5, "json": [1, true, null, {"x": "y"}]}', { reasoningLevel: 'high' }),
    { ok: true, s: 'ab', n: 2, json: [1, true, null, { x: 'y' }] },
  );
  assert.deepEqual(await evaluateMapping('{"division": 1/2, "mixed": 1+0.5, "modulo": 5.5%2}'), { division: 0.5, mixed: 1.5, modulo: 1.5 });
  await assert.rejects(evaluateMapping('{"x": "a" + "b"}'), /只支持 JSON 数值/);
  assert.deepEqual(await evaluateMapping('reasoningLevel == "high" ? {"x": 1} : {"x": 2}', { reasoningLevel: 'high' }), { x: 1 });
  assert.deepEqual(await evaluateMapping('{"x": 1.5 + 2.5}'), { x: 4 });
});

test('禁函数/宏/成员/索引/未知变量，即使位于未选分支也拒绝', async () => {
  const cases = [
    '{"x": size("a")}', '{"x": "a".size()}', '{"x": {"a":1}.a}', '{"x": [1][0]}',
    '{"x": [1].map(x, x)}', '{"x": "a" in ["a"]}', '{"x": missing}', '{"x": maxOutputTokens}',
    'true ? {} : {"x": size("a")}', '{"x": b"bytes"}',
  ];
  for (const source of cases) {
    await assert.rejects(evaluateMapping(source, { reasoningLevel: 'high' }), ModelOptionMapError, source);
  }
  await assert.rejects(evaluateMapping('{}', { unknown: 1 } as never), /每张映射只能/);
  await assert.rejects(evaluateMapping('{}', { reasoningLevel: 'high', maxOutputTokens: 1 }), /每张映射只能/);
});

test('重复键、恶意键、动态键以及非对象顶层在保存前拦截', async () => {
  for (const source of ['{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '{"__proto__":{}}', '{"nested":{"constructor":1}}', '{"prototype":1}', '{1:2}', '{reasoningLevel:1}', '[]', 'null', '1', 'true ? {} : []', '{} + {}']) {
    await assert.rejects(evaluateMapping(source, { reasoningLevel: 'high' }), ModelOptionMapError, source);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('不安全数值、非 JSON 数值格式、除零及被逻辑掩盖的错误全部拒绝', async () => {
  for (const source of ['{"x":9007199254740992}', '{"x":9007199254740993}', '{"x":9.007199254740992e15}', '{"x":1e309}', '{"x":0x10}', '{"x":10u}', '{"x":01}', '{"x":01.5}', '{"x":(9007199254740991 + 1) - 1}', '{"x":1/0}', '{"x":1%0}', '{"x":1.0/0.0}', '{"x":(1/0==0)||true}', '{"x":1e308*1e308}', '{"x":1 + true}']) {
    await assert.rejects(evaluateMapping(source), ModelOptionMapError, source);
  }
  await assert.rejects(evaluateMapping('{"x":maxOutputTokens}', { maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 }), /安全整数/);
  await assert.rejects(evaluateMapping('{"x":maxOutputTokens}', { maxOutputTokens: Infinity }), /安全整数/);
  assert.deepEqual(await evaluateMapping('{"x":maxOutputTokens}', { maxOutputTokens: Number.MAX_SAFE_INTEGER }), { x: Number.MAX_SAFE_INTEGER });
});

test('语法错误保留原因和 offset，资源超限有明确报错', async () => {
  await assert.rejects(
    evaluateMapping('{"x": }'),
    (error: unknown) => error instanceof ModelOptionMapError && /Unexpected token/.test(error.message) && Number.isInteger(error.offset),
  );
  await assert.rejects(evaluateMapping(' '.repeat(16385) + '{}'), /超过/);
  await assert.rejects(evaluateMapping(`{"x":${'!'.repeat(500)}true}`), /maxDepth|资源限制/);
  await assert.rejects(evaluateMapping(`{"x":[${Array.from({ length: 300 }, () => '1').join(',')}]}`), /maxListElements|资源限制/);
});

test('RFC JSON Merge Patch 保留兄弟值、null 删除、数组整体替换且不修改输入', () => {
  const base = { config: { removed: 1, kept: 2, list: [1, 2, 3] }, replaced: 1 };
  const patch = { config: { removed: null, list: [9], added: true }, replaced: { child: 2 } };
  assert.deepEqual(mergePatch(base, patch), { config: { kept: 2, list: [9], added: true }, replaced: { child: 2 } });
  assert.deepEqual(base, { config: { removed: 1, kept: 2, list: [1, 2, 3] }, replaced: 1 });
  assert.deepEqual(mergePatch({}, { nested: { removed: null, present: [null] } }), { nested: { present: [null] } });
  assert.deepEqual(mergePatch({ old: true }, [1, 2]), [1, 2]);
  assert.equal(mergePatch({ old: true }, null), null);
});

test('mergePatch 非对象补丁保持 JSON 安全校验：bigint 转 number、不安全值与非 JSON 值拒绝', () => {
  assert.equal(mergePatch({ old: 1 }, BigInt(42)), 42);
  assert.throws(
    () => mergePatch({}, BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1)),
    ModelOptionMapError,
  );
  assert.throws(() => mergePatch({}, Number.POSITIVE_INFINITY), ModelOptionMapError);
  assert.throws(() => mergePatch({}, new Date()), /非 JSON/);
});

test('两映射写同路径或祖先后代报错，兄弟路径可合并', async () => {
  const args = { apiFormat: 'openai-responses' as ModelApiFormat, baseUrl: 'https://example.com/v1', modelId: 'custom', reasoningLevel: 'high', maxOutputTokens: 10 };
  const conflicts: Array<[string, string]> = [
    ['{"x":1}', '{"x":maxOutputTokens}'],
    ['{"x":{"y":1}}', '{"x":null}'],
    ['{"x":1}', '{"x":{"y":maxOutputTokens}}'],
    ['{"x":{}}', '{"x":{"y":maxOutputTokens}}'],
  ];
  for (const [reasoningMap, maxOutputTokensMap] of conflicts) {
    await assert.rejects(buildRequestPreview({ ...args, reasoningMap, maxOutputTokensMap }), /路径冲突/);
  }
  const result = await buildRequestPreview({ ...args, reasoningMap: '{"config":{"effort":reasoningLevel}}', maxOutputTokensMap: '{"config":{"max":maxOutputTokens}}' });
  assert.deepEqual(result.body.config, { effort: 'high', max: 10 });
});

test('控制字段禁止覆盖，恶意映射不会静默成为空对象', async () => {
  for (const key of ['model', 'messages', 'input', 'stream', 'tools', 'auth', 'Authorization', 'apiKey', 'headers', 'system']) {
    await assert.rejects(
      preview('openai', 'gpt-6-astra', { reasoningLevel: 'high', reasoningMap: `{${JSON.stringify(key)}:null}` }),
      /不能覆盖请求控制字段/,
    );
  }
  await assert.rejects(preview('openai', 'gpt-6-astra', { reasoningLevel: 'high', reasoningMap: 'bad CEL' }), ModelOptionMapError);
  await assert.rejects(preview('openai', 'gpt-6-astra', { maxOutputTokens: 10, maxOutputTokensMap: '[]' }), /顶层/);
});

test('三协议路由完整路径去重，Anthropic /v1 不重复', async () => {
  const cases: Array<[ModelApiFormat, string, string]> = [
    ['anthropic-messages', 'https://api.anthropic.com/v1', 'https://api.anthropic.com/v1/messages'],
    ['anthropic-messages', 'https://api.anthropic.com/v1/messages/', 'https://api.anthropic.com/v1/messages'],
    ['anthropic-messages', 'https://api.deepseek.com/anthropic', 'https://api.deepseek.com/anthropic/v1/messages'],
    ['anthropic-messages', 'https://example.com/messages', 'https://example.com/messages'],
    ['openai-responses', 'https://api.openai.com/v1', 'https://api.openai.com/v1/responses'],
    ['openai-responses', 'https://api.openai.com/v1/responses', 'https://api.openai.com/v1/responses'],
    ['openai-chat-completions', 'https://example.com/v1/chat', 'https://example.com/v1/chat/completions'],
    ['openai-chat-completions', 'https://example.com/v1/chat/completions', 'https://example.com/v1/chat/completions'],
  ];
  for (const [apiFormat, baseUrl, expected] of cases) {
    assert.equal((await buildRequestPreview({ apiFormat, baseUrl, modelId: 'custom' })).url, expected);
  }
  for (const baseUrl of ['file:///tmp/test', 'https://user:pass@example.com', 'https://example.com?api_key=secret', 'https://example.com/#secret']) {
    await assert.rejects(buildRequestPreview({ apiFormat: 'openai-responses', baseUrl, modelId: 'x' }), /URL/);
  }
  for (const apiFormat of ['__proto__', 'constructor', 'unsupported']) {
    await assert.rejects(
      buildRequestPreview({ apiFormat: apiFormat as ModelApiFormat, baseUrl: 'https://example.com', modelId: 'x' }),
      /不支持的 API/,
    );
    assert.equal(
      resolveModelConfig(reference, { apiFormat: apiFormat as ModelApiFormat, baseUrl: 'https://example.com', modelId: 'gpt-6-astra' }).matched,
      false,
    );
  }
});

test('请求预览全程离线，消息为合成数据，头部仅脱敏占位', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('禁止网络');
  };
  try {
    for (const [id, modelId] of [['deepseek', 'deepseek-flash'], ['openai', 'gpt-6-astra'], ['anthropic', 'claude-fable-5-1']]) {
      const request = await preview(id, modelId, { reasoningLevel: 'high', maxOutputTokens: 128 });
      assert.ok(Object.values(request.headers).some((value) => value.includes('<API_KEY_REDACTED>')));
      assert.match(JSON.stringify(request.body), /本地合成预览/);
      assert.ok(!JSON.stringify(request).includes('undefined'));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('随包公开参考数据只加载一次且离线可用', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('禁止网络');
  };
  try {
    const first = await loadReference();
    const second = await loadReference();
    assert.strictEqual(first, second);
    assert.strictEqual(first, reference);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('所有公开模型映射均可由真实引擎逐档求值，输出上限可表达', async () => {
  const checked = new Set<string>();
  for (const item of reference.models) {
    for (const reasoningLevel of item.reasoningLevels ?? []) {
      const key = JSON.stringify([item.reasoningMap, reasoningLevel]);
      if (checked.has(key) || item.reasoningMap == null) continue;
      checked.add(key);
      const value = await evaluateMapping(item.reasoningMap, { reasoningLevel });
      assert.equal(typeof value, 'object', item.modelId);
    }
    if (item.maxOutputTokensMap && item.maxOutputTokens) {
      await evaluateMapping(item.maxOutputTokensMap, { maxOutputTokens: item.maxOutputTokens });
    }
  }
  assert.ok(checked.size >= 15);
});

test('条件分支允许不同 JSON 类型，null 按 Merge Patch 删除而其它静态检查保留', async () => {
  assert.deepEqual(
    await evaluateMapping(String.raw`{"reasoning_effort": reasoningLevel == "disabled" ? null : reasoningLevel}`, { reasoningLevel: 'disabled' }),
    { reasoning_effort: null },
  );
  assert.deepEqual(
    await evaluateMapping(String.raw`{"reasoning_effort": reasoningLevel == "disabled" ? null : reasoningLevel}`, { reasoningLevel: 'high' }),
    { reasoning_effort: 'high' },
  );
  const conditional = String.raw`reasoningLevel == "disabled" ? {"reasoning_effort": null} : {"reasoning_effort": reasoningLevel}`;
  assert.deepEqual(await evaluateMapping(conditional, { reasoningLevel: 'disabled' }), { reasoning_effort: null });
  assert.deepEqual(await evaluateMapping(conditional, { reasoningLevel: 'high' }), { reasoning_effort: 'high' });
  await assert.rejects(evaluateMapping(String.raw`{"x": reasoningLevel == "disabled" ? null : reasoningLevel + 1}`, { reasoningLevel: 'high' }));
  await assert.rejects(evaluateMapping(String.raw`reasoningLevel == "disabled" ? null : "text"`, { reasoningLevel: 'high' }), /顶层必须是对象/);
});

test('仅有启用标记的模板收录不构成能力依据', () => {
  for (const modelId of ['anthropic/claude-opus-4.7', 'anthropic/claude-opus-4.6', 'anthropic/claude-opus-4.5', 'anthropic/claude-sonnet-4.6', 'anthropic/claude-sonnet-4.5']) {
    const result = resolveModelConfig(reference, { modelId, baseUrl: 'https://openrouter.ai/api', apiFormat: 'anthropic-messages' });
    assert.equal(result.matched, false, modelId);
    for (const [key, value] of Object.entries(result)) {
      if (key !== 'matched') assert.equal(value, null, key);
    }
  }
});

test('拼写错误、旧型号和明确禁用的条目都不会获得已核实能力', () => {
  const cases: Array<[string, string, ModelApiFormat]> = [
    ['claude-made-up-9', 'https://api.anthropic.com/v1', 'anthropic-messages'],
    ['claude-3-opus-20240229', 'https://api.anthropic.com/v1', 'anthropic-messages'],
    ['gpt-5.6-typo', 'https://api.openai.com/v1', 'openai-responses'],
    ['anthropic/claude-opus-4.7', 'https://openrouter.ai/api', 'anthropic-messages'],
  ];
  for (const [modelId, baseUrl, apiFormat] of cases) {
    const result = resolveModelConfig(reference, { modelId, baseUrl, apiFormat });
    assert.equal(result.matched, false, modelId);
    assert.equal(result.reasoningLevels, null, modelId);
    assert.equal(result.contextWindow, null, modelId);
  }
});

test('P1-04 未知模型在自定义中转、官方与本地端点均不得凭家族正则或版本数字伪造能力', () => {
  const mustStayUnknown: Array<[string, string, ModelApiFormat]> = [
    // 复现独立复检核心反例：自定义端点下的虚构型号不得获得 400000 上下文
    ['gpt-6-nonexistent-test', 'https://relay.invalid/v1', 'openai-responses'],
    ['gpt-6-nonexistent-test', 'https://relay.invalid/v1', 'openai-chat-completions'],
    ['gpt-6-nonexistent-test', 'https://api.openai.com/v1', 'openai-responses'],
    ['unlisted-random', 'https://relay.invalid/v1', 'openai-responses'],
    ['unlisted-random', 'http://127.0.0.1:11434/v1', 'openai-chat-completions'],
    // 拼写错误、追加任意后缀、替换版本数字、未来不存在版本
    ['gpt-6-astr', 'https://relay.invalid/v1', 'openai-responses'],
    ['gpt-6-astra-custom-suffix', 'https://relay.invalid/v1', 'openai-responses'],
    ['gpt-6-astra-2099', 'https://api.openai.com/v1', 'openai-responses'],
    ['gpt-5.9-sol', 'https://relay.invalid/v1', 'openai-responses'],
    ['gpt-7-omega', 'https://relay.invalid/v1', 'openai-responses'],
    ['deepseek-flash-v99', 'https://relay.invalid/v1', 'anthropic-messages'],
    ['kimi-k3-nonexistent', 'https://relay.invalid/v1', 'openai-chat-completions'],
    ['glm-5.9-fake', 'https://relay.invalid/v1', 'openai-chat-completions'],
    ['qwen3.99-max', 'https://relay.invalid/v1', 'openai-chat-completions'],
    ['minimax-m3.9-turbo', 'https://relay.invalid/v1', 'anthropic-messages'],
    ['grok-4.99-experimental', 'https://relay.invalid/v1', 'openai-responses'],
    ['mimo-v2.9-ultra', 'https://relay.invalid/v1', 'anthropic-messages'],
    // 非法输入（前后空白、控制字符、跨官方端点张冠李戴）
    [' gpt-6-astra ', 'https://api.openai.com/v1', 'openai-responses'],
    ['gpt-6-astra\u0000', 'https://api.openai.com/v1', 'openai-responses'],
    ['deepseek-flash', 'https://api.openai.com/v1', 'openai-responses'],
  ];

  for (const [modelId, baseUrl, apiFormat] of mustStayUnknown) {
    const res = resolveModelConfig(reference, { modelId, baseUrl, apiFormat });
    assert.equal(res.matched, false, `must not match: ${modelId} @ ${baseUrl}`);
    assert.equal(res.contextWindow, null, `contextWindow must be null: ${modelId}`);
    assert.equal(res.maxOutputTokens, null, `maxOutputTokens must be null: ${modelId}`);
    assert.equal(res.inputModalities, null, `inputModalities must be null: ${modelId}`);
    assert.equal(res.capabilities, null, `capabilities must be null: ${modelId}`);
    assert.equal(res.reasoningLevels, null, `reasoningLevels must be null: ${modelId}`);
    assert.equal(res.reasoningMap, null, `reasoningMap must be null: ${modelId}`);
    assert.equal(res.maxOutputTokensMap, null, `maxOutputTokensMap must be null: ${modelId}`);
    assert.equal(res.source, null, `source must be null: ${modelId}`);
  }

  // 合法中转与大小写变化访问已核实收录型号仍正常保留，并带可追溯 docUrl
  const relayReal = resolveModelConfig(reference, {
    modelId: 'GPT-6-ASTRA',
    baseUrl: 'https://relay.invalid/v1',
    apiFormat: 'openai-responses',
  });
  assert.equal(relayReal.matched, true);
  assert.equal(relayReal.contextWindow, 1050000);
  assert.equal(relayReal.source?.verifiedBy, 'template-listed');
  assert.match(relayReal.source?.docUrl ?? '', /^https:\/\/platform\.openai\.com\/docs\/models/);

  // 即使规则库中人为放入带数字的家族正则，解析算法也必须拒绝将其标为已核实
  const hostileRef = {
    schemaVersion: 1,
    revision: 1,
    sources: [],
    providers: [],
    models: [],
    rawRules: {
      modelRules: [
        {
          modelMatch: 'gpt-6-[a-z0-9-]+',
          config: { properties: { contextWindow: 400000 } },
        },
      ],
    },
  } as unknown as ModelReference;
  const blockedByAlgorithm = resolveModelConfig(hostileRef, {
    modelId: 'gpt-6-nonexistent-test',
    baseUrl: 'https://relay.invalid/v1',
    apiFormat: 'openai-responses',
  });
  assert.equal(blockedByAlgorithm.matched, false);
  assert.equal(blockedByAlgorithm.contextWindow, null);

  // 已禁用模板条目（enabled: false）强制否决匹配
  const disabledRef = {
    ...reference,
    rawRules: {
      ...reference.rawRules,
      templateModelRules: [
        ...(reference.rawRules?.templateModelRules ?? []),
        { templateId: 'openai', modelId: 'gpt-6-astra', config: { enabled: false } },
      ],
    },
  } as unknown as ModelReference;
  const disabledRes = resolveModelConfig(disabledRef, {
    modelId: 'gpt-6-astra',
    baseUrl: 'https://api.openai.com/v1',
    apiFormat: 'openai-responses',
  });
  assert.equal(disabledRes.matched, false);
  assert.equal(disabledRes.contextWindow, null);
});

test('P1-04 闭集交替规则只放行枚举内精确型号，拒绝分支外挂通配与前后缀变体', () => {
  assert.deepEqual(expandExactModelAlternatives(String.raw`gemini-2\.5-(?:pro|flash)`), ['gemini-2.5-pro', 'gemini-2.5-flash']);
  assert.deepEqual(expandExactModelAlternatives('deepseek-(?:chat|reasoner)'), ['deepseek-chat', 'deepseek-reasoner']);
  assert.deepEqual(expandExactModelAlternatives(String.raw`gpt-6\.1-sol|gpt-6-luna`), ['gpt-6.1-sol', 'gpt-6-luna']);
  for (const hostile of [
    'gpt-6-astra|gpt-6-.*',
    'gpt-6-[a-z0-9-]+',
    String.raw`gpt-6\d+`,
    'gpt-6.*',
    'gpt-6..com',
    '(?=gpt-6)astra',
    '(gpt-6-astra)',
    '(?:gpt-6-astra',
    'gpt-6-astra)',
    '',
  ]) {
    assert.equal(expandExactModelAlternatives(hostile), null, `must not expand open/invalid pattern: ${hostile}`);
  }

  // 官方空 modelIds 模板（Google Gemini）与自定义中转：闭集规则枚举的型号正常匹配，带来源 docUrl
  for (const baseUrl of ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://relay.invalid/v1']) {
    for (const modelId of ['gemini-2.5-pro', 'gemini-2.5-flash']) {
      const res = resolveModelConfig(reference, { modelId, baseUrl, apiFormat: 'openai-chat-completions' });
      assert.equal(res.matched, true, `${modelId} @ ${baseUrl}`);
      assert.equal(res.contextWindow, 1048576);
      assert.equal(res.source?.verifiedBy, 'exact-rule');
      assert.equal(res.source?.docUrl, 'https://ai.google.dev/gemini-api/docs/models');
    }
    // 成对反例：闭集前后加后缀、截断或通配型号必须仍判未知且能力全空
    for (const modelId of ['gemini-2.5-pro-preview', 'gemini-2.5-flash-lite', 'gemini-2.5', 'deepseek-chatter', 'deepseek-chat-2099']) {
      const res = resolveModelConfig(reference, { modelId, baseUrl, apiFormat: 'openai-chat-completions' });
      assert.equal(res.matched, false, `must stay unknown: ${modelId} @ ${baseUrl}`);
      assert.equal(res.contextWindow, null);
      assert.equal(res.capabilities, null);
      assert.equal(res.source, null);
    }
  }
});

test('P1-04 未知模型不伪造推荐层，用户显式覆盖按字段独立生效且不反向污染 matched', () => {
  const rec = resolveModelConfig(reference, {
    modelId: 'gpt-6-nonexistent-test',
    baseUrl: 'https://relay.invalid/v1',
    apiFormat: 'openai-responses',
  });
  assert.equal(rec.matched, false);
  const effective = effectiveModelOptions(
    { smart: true, overrides: { contextWindow: 64000, reasoningLevels: ['high'] } },
    rec,
  );
  assert.equal(effective.contextWindow, 64000);
  assert.deepEqual(effective.reasoningLevels, ['high']);
  assert.equal(effective.maxOutputTokens, null);
  assert.equal(effective.reasoningMap, null);
  assert.equal(rec.matched, false);
  assert.equal(rec.contextWindow, null);
});

test('R3-P1-01 跨供应商官方主机隔离：查询参数、协议错配、非规范路径与全角混淆绝不落入中转宽松分支', async () => {
  // 1. 精准复现第三轮独立复检全部 3 项反例
  const r3ReproCases: Array<[string, string, ModelApiFormat]> = [
    ['deepseek-flash', 'https://api.openai.com/v1?x=1', 'openai-responses'],
    ['gpt-6-astra', 'https://api.anthropic.com/v1', 'openai-responses'],
    ['deepseek-flash', 'https://api.anthropic.com/v1', 'openai-responses'],
  ];
  for (const [modelId, baseUrl, apiFormat] of r3ReproCases) {
    const res = resolveModelConfig(reference, { modelId, baseUrl, apiFormat });
    assert.equal(res.matched, false, `R3 repro must stay unknown: ${modelId} @ ${baseUrl} (${apiFormat})`);
    assert.equal(res.contextWindow, null);
    assert.equal(res.maxOutputTokens, null);
    assert.equal(res.inputModalities, null);
    assert.equal(res.capabilities, null);
    assert.equal(res.reasoningLevels, null);
    assert.equal(res.source, null);
  }

  // 2. 同类排查扩展：查询参数、片段、非标准端口、全角主机、跨官方协议错配、无固定清单单一官方端点、非法/空地址
  const mustReject: Array<[string, string, ModelApiFormat]> = [
    ['gpt-6-astra', 'https://api.openai.com/v1?x=1', 'openai-responses'],
    ['gpt-6-astra', 'https://api.openai.com/v1#frag', 'openai-responses'],
    ['gpt-6-astra', 'https://api.openai.com:8443/v1', 'openai-responses'],
    ['gpt-6-astra', 'https://ａｐｉ.openai.com/v1', 'openai-responses'],
    ['deepseek-flash', 'https://ａｐｉ.openai.com/v1', 'openai-responses'],
    ['gpt-6-astra', 'https://api.openai.com/v1', 'anthropic-messages'],
    ['deepseek-flash', 'https://api.openai.com/v1', 'openai-chat-completions'],
    ['claude-fable-5-1', 'https://api.anthropic.com/v1', 'openai-responses'],
    ['claude-fable-5-1', 'https://api.anthropic.com', 'openai-chat-completions'],
    ['deepseek-flash', 'https://api.anthropic.com', 'anthropic-messages'],
    ['gpt-6-astra', 'https://api.deepseek.com/anthropic', 'anthropic-messages'],
    ['gpt-6-astra', 'https://api.deepseek.com/v1', 'openai-chat-completions'],
    ['deepseek-flash', 'https://generativelanguage.googleapis.com/v1beta/openai', 'openai-chat-completions'],
    ['gpt-6-astra', 'https://api.mistral.ai/v1', 'openai-chat-completions'],
    ['deepseek-flash', 'https://api.stepfun.com/step_plan', 'anthropic-messages'],
    ['gpt-6-astra', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai-chat-completions'],
    ['deepseek-flash', 'https://api.x.ai/v1', 'openai-responses'],
    ['deepseek-flash', 'https://open.bigmodel.cn/api/paas/v4', 'openai-chat-completions'],
    ['deepseek-flash', 'https://api.openai.com./v1', 'openai-chat-completions'],
    ['deepseek-flash', 'https://api.openai.com\u3002/v1', 'openai-chat-completions'],
    ['gpt-6-astra', 'https://api.anthropic.com./v1', 'anthropic-messages'],
    ['deepseek-flash', 'https://api.deepseek.com./anthropic', 'anthropic-messages'],
    // 非法主机名（R4-P2-01）与不规范输入：不得降级为合法自定义中转
    ['deepseek-flash', 'https://ark.-.volces.com', 'anthropic-messages'],
    ['deepseek-flash', 'https://ark.-.volces.com/api/v3', 'openai-chat-completions'],
    ['gpt-6-astra', 'https://token-plan.-.maas.aliyuncs.com', 'openai-responses'],
    ['gpt-6-astra', 'https://token-plan.-.maas.aliyuncs.com/compatible-mode/v1', 'openai-chat-completions'],
    ['gpt-6-astra', 'https://ark.-cn.volces.com/api/v3', 'openai-responses'],
    ['gpt-6-astra', 'https://ark.cn-.volces.com/api/v3', 'openai-responses'],
    ['gpt-6-astra', 'https://ark..volces.com/api/v3', 'openai-responses'],
    ['gpt-6-astra', 'https://.volces.com/api/v3', 'openai-responses'],
    ['gpt-6-astra', 'https://-/v1', 'openai-responses'],
    ['gpt-6-astra', 'https://bad_host.example.com/v1', 'openai-responses'],
    ['gpt-6-astra', `https://${'a'.repeat(64)}.example.com/v1`, 'openai-responses'],
    ['gpt-6-astra', 'https://例子.-.测试/v1', 'openai-responses'],
    ['gpt-6-astra', 'https://foo.123/v1', 'openai-responses'],
    ['gpt-6-astra', 'http://2130706433:11434/v1', 'openai-responses'],
    ['gpt-6-astra', 'http://api.openai.com/v1', 'openai-responses'],
    ['gpt-6-astra', 'https://user:pass@relay.invalid/v1', 'openai-responses'],
    ['gpt-6-astra', '', 'openai-responses'],
  ];
  for (const [modelId, baseUrl, apiFormat] of mustReject) {
    const res = resolveModelConfig(reference, { modelId, baseUrl, apiFormat });
    assert.equal(res.matched, false, `must reject: ${modelId} @ ${baseUrl} (${apiFormat})`);
    assert.equal(res.contextWindow, null);
    assert.equal(res.maxOutputTokens, null);
    assert.equal(res.capabilities, null);
    assert.equal(res.source, null);
  }

  // R4-P2-01 正向成对：合法自定义服务、IPv4、IPv6、回环、单段内网与合法国际化域名仍正常保留参考能力
  for (const validRelay of [
    'https://relay.invalid/v1',
    'https://192.168.1.10:8443/v1',
    'https://[fd00::1]:8443/v1',
    'http://127.0.0.1:11434/v1',
    'http://localhost:11434/v1',
    'http://[::1]:11434/v1',
    'https://intranet-llm/v1',
    'https://例子.测试/v1',
    'https://münchen.example/v1',
  ]) {
    const ok = resolveModelConfig(reference, { modelId: 'gpt-6-astra', baseUrl: validRelay, apiFormat: 'openai-responses' });
    assert.equal(ok.matched, true, `valid custom/local/IDN/IP must remain supported: ${validRelay}`);
    assert.equal(ok.contextWindow, 1050000);
  }

  // R4-P2-01 手动覆盖保护与请求预览拒绝无效主机名
  const invalidRec = resolveModelConfig(reference, {
    modelId: 'deepseek-flash',
    baseUrl: 'https://ark.-.volces.com',
    apiFormat: 'anthropic-messages',
  });
  assert.equal(invalidRec.matched, false);
  const keptManual = effectiveModelOptions(
    { smart: true, overrides: { contextWindow: 32768, maxOutputTokens: 4096 } },
    invalidRec,
  );
  assert.equal(keptManual.contextWindow, 32768);
  assert.equal(keptManual.maxOutputTokens, 4096);
  await assert.rejects(
    buildRequestPreview({ apiFormat: 'openai-responses', baseUrl: 'https://ark.-.volces.com/v1', modelId: 'gpt-6-astra' }),
    /URL/,
  );

  // R4 独立审修补强：请求预览必须拒绝非规范 IPv4 简写/十六进制/前导零（URL 解析器归一后会变回合法 IPv4）
  for (const nonCanonical of [
    'http://2130706433:11434/v1',
    'http://127.1:11434/v1',
    'https://0x7f000001/v1',
    'https://192.168.001.1/v1',
    'https://192.168.1.10.:443/v1',
  ]) {
    await assert.rejects(
      buildRequestPreview({ apiFormat: 'openai-chat-completions', baseUrl: nonCanonical, modelId: 'm' }),
      /URL/,
      `request preview must reject non-canonical IP host: ${nonCanonical}`,
    );
  }
  for (const goodIp of ['http://127.0.0.1:11434/v1', 'https://192.168.1.10/v1', 'http://[::1]:11434/v1']) {
    const p = await buildRequestPreview({ apiFormat: 'openai-chat-completions', baseUrl: goodIp, modelId: 'm' });
    assert.ok(p.url.startsWith(goodIp.replace(/\/$/, '')), `canonical IP preview must pass: ${goodIp} -> ${p.url}`);
  }

  // 3. 合法正向对照：官方尾斜杠、同厂商多协议合法面、区域端点、多厂商聚合平台、自定义中转与本地网关均正常保留
  const mustMatch: Array<[string, string, ModelApiFormat, number]> = [
    ['gpt-6-astra', 'https://api.openai.com/v1/', 'openai-responses', 1050000],
    ['gpt-5.4', 'https://api.openai.com/v1', 'openai-chat-completions', 400000],
    ['claude-fable-5-1', 'https://api.anthropic.com', 'anthropic-messages', 1000000],
    ['deepseek-flash', 'https://api.deepseek.com', 'openai-chat-completions', 1000000],
    ['deepseek-flash', 'https://api.deepseek.com/v1', 'openai-responses', 1000000],
    ['qwen3.8-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai-chat-completions', 262144],
    ['kimi-k2.7-code', 'https://api.kimi.com/coding', 'anthropic-messages', 262144],
    ['gemini-2.5-pro', 'https://generativelanguage.googleapis.com/v1beta/openai', 'openai-chat-completions', 1048576],
    ['gpt-6-astra', 'https://openrouter.ai/api/v1', 'openai-responses', 1050000],
    ['deepseek-flash', 'https://ark.cn-beijing.volces.com/api/v3', 'openai-chat-completions', 1000000],
    ['deepseek-flash', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'openai-chat-completions', 1000000],
    ['deepseek-flash', 'https://relay.invalid/v1', 'openai-chat-completions', 1000000],
    ['gpt-6-astra', 'http://127.0.0.1:11434/v1', 'openai-responses', 1050000],
  ];
  for (const [modelId, baseUrl, apiFormat, expectedCtx] of mustMatch) {
    const res = resolveModelConfig(reference, { modelId, baseUrl, apiFormat });
    assert.equal(res.matched, true, `must match: ${modelId} @ ${baseUrl} (${apiFormat})`);
    assert.equal(res.contextWindow, expectedCtx, `ctx mismatch: ${modelId} @ ${baseUrl}`);
    assert.match(res.source?.docUrl ?? '', /^https:\/\//);
  }

  // 4. 实际配置读取链（model-catalog.ts resolveContextWindowTokens + injection.ts resolveModelOptionInjection）
  const { resolveContextWindowTokens } = await import('../../src/core/provider/model-catalog.js');
  const { resolveModelOptionInjection } = await import('../../src/shared/model-config/injection.js');
  const nullCache = () => null;

  assert.equal(
    await resolveContextWindowTokens(nullCache, {
      providerId: 'openai',
      modelId: 'deepseek-flash',
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1?x=1',
    }),
    null,
  );
  assert.equal(
    await resolveContextWindowTokens(nullCache, {
      providerId: 'anthropic',
      modelId: 'gpt-6-astra',
      protocol: 'openai-responses',
      baseUrl: 'https://api.anthropic.com/v1',
    }),
    null,
  );
  // 用户手工覆盖仍最高优先，不被官方拒认清除
  assert.equal(
    await resolveContextWindowTokens(nullCache, {
      providerId: 'openai',
      modelId: 'deepseek-flash',
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1?x=1',
      modelOptions: { 'deepseek-flash': { smart: true, overrides: { contextWindow: 81920 } } },
    }),
    81920,
  );
  const crossInjection = await resolveModelOptionInjection({
    modelOptions: undefined,
    protocol: 'openai-responses',
    baseUrl: 'https://api.anthropic.com/v1',
    modelId: 'gpt-6-astra',
    reasoningEffort: 'high',
  });
  assert.deepEqual(crossInjection, { patch: null, reasoningInjected: false });
});
