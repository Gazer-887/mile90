import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  ModelOptionMapError,
  resolveModelOptionInjection,
} from '../../src/shared/model-config/index.js';

const deepseekAnthropic = {
  protocol: 'anthropic' as const,
  baseUrl: 'https://api.deepseek.com/anthropic',
  modelId: 'deepseek-flash',
};

test('DeepSeek 走 Anthropic 面时参与推理档位映射', async () => {
  const result = await resolveModelOptionInjection({
    modelOptions: undefined,
    ...deepseekAnthropic,
    reasoningEffort: 'high',
  });
  assert.equal(result.reasoningInjected, true);
  assert.notEqual(result.patch, null);
});

test('未显式选择档位/输出值时不注入', async () => {
  const result = await resolveModelOptionInjection({
    modelOptions: undefined,
    ...deepseekAnthropic,
    reasoningEffort: null,
  });
  assert.equal(result.patch, null);
  const undefinedSelection = await resolveModelOptionInjection({
    modelOptions: undefined,
    ...deepseekAnthropic,
    reasoningEffort: undefined,
  });
  assert.equal(undefinedSelection.patch, null);
});

test('未知模型即使选择档位也不伪造注入', async () => {
  const result = await resolveModelOptionInjection({
    modelOptions: undefined,
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'made-up-model-xyz',
    reasoningEffort: 'high',
  });
  assert.equal(result.patch, null);
  assert.equal(result.reasoningInjected, false);
});

test('已知模型选择档位 → 按协议真实映射注入', async () => {
  const anthropic = await resolveModelOptionInjection({
    modelOptions: undefined,
    ...deepseekAnthropic,
    reasoningEffort: 'high',
  });
  assert.equal(anthropic.reasoningInjected, true);
  // DeepSeek 的 anthropic 端点规则为 enabled（非 anthropic 官方的 adaptive）。
  assert.deepEqual(anthropic.patch, {
    thinking: { type: 'enabled' },
    output_config: { effort: 'high' },
  });

  const responses = await resolveModelOptionInjection({
    modelOptions: undefined,
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-6-astra',
    reasoningEffort: 'max',
  });
  assert.deepEqual(responses.patch, { reasoning: { effort: 'max' } });

  const chat = await resolveModelOptionInjection({
    modelOptions: undefined,
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    modelId: 'deepseek-flash',
    reasoningEffort: 'disabled',
  });
  assert.deepEqual(chat.patch, {
    thinking: { type: 'disabled' },
  });
});

test('手动覆盖映射优先于推荐；显式 null 清空后不注入', async () => {
  const overridden = await resolveModelOptionInjection({
    modelOptions: {
      'deepseek-flash': {
        smart: true,
        overrides: { reasoningMap: '{"custom_effort":reasoningLevel}' },
      },
    },
    ...deepseekAnthropic,
    reasoningEffort: 'high',
  });
  assert.deepEqual(overridden.patch, { custom_effort: 'high' });

  const cleared = await resolveModelOptionInjection({
    modelOptions: {
      'deepseek-flash': { smart: true, overrides: { reasoningMap: null } },
    },
    ...deepseekAnthropic,
    reasoningEffort: 'high',
  });
  assert.equal(cleared.patch, null);
  assert.equal(cleared.reasoningInjected, false);

  // smart 关闭且无手动映射 → 不注入
  const smartOff = await resolveModelOptionInjection({
    modelOptions: {
      'deepseek-flash': { smart: false, overrides: {} },
    },
    ...deepseekAnthropic,
    reasoningEffort: 'high',
  });
  assert.equal(smartOff.patch, null);
});

test('输出上限映射：仅在选择时注入，reasoningInjected 保持 false', async () => {
  const result = await resolveModelOptionInjection({
    modelOptions: {
      'deepseek-flash': {
        smart: true,
        overrides: { maxOutputTokensMap: '{"max_tokens":maxOutputTokens}' },
      },
    },
    ...deepseekAnthropic,
    reasoningEffort: null,
    maxOutputTokens: 4096,
  });
  assert.deepEqual(result.patch, { max_tokens: 4096 });
  assert.equal(result.reasoningInjected, false);

  const noSelection = await resolveModelOptionInjection({
    modelOptions: {
      'deepseek-flash': {
        smart: true,
        overrides: { maxOutputTokensMap: '{"max_tokens":maxOutputTokens}' },
      },
    },
    ...deepseekAnthropic,
    reasoningEffort: null,
    maxOutputTokens: null,
  });
  assert.equal(noSelection.patch, null);
});

test('两映射合并；重叠路径、控制字段、非法映射均抛错不吞', async () => {
  const merged = await resolveModelOptionInjection({
    modelOptions: {
      m: {
        smart: true,
        overrides: {
          reasoningMap: '{"config":{"effort":reasoningLevel}}',
          maxOutputTokensMap: '{"config":{"max":maxOutputTokens}}',
        },
      },
    },
    protocol: 'openai-responses',
    baseUrl: 'https://example.com/v1',
    modelId: 'm',
    reasoningEffort: 'high',
    maxOutputTokens: 128,
  });
  assert.deepEqual(merged.patch, { config: { effort: 'high', max: 128 } });

  await assert.rejects(
    resolveModelOptionInjection({
      modelOptions: {
        m: {
          smart: true,
          overrides: {
            reasoningMap: '{"x":1}',
            maxOutputTokensMap: '{"x":maxOutputTokens}',
          },
        },
      },
      protocol: 'openai-responses',
      baseUrl: 'https://example.com/v1',
      modelId: 'm',
      reasoningEffort: 'high',
      maxOutputTokens: 128,
    }),
    /路径冲突/,
  );

  await assert.rejects(
    resolveModelOptionInjection({
      modelOptions: {
        m: { smart: true, overrides: { reasoningMap: '{"model":"hijack"}' } },
      },
      protocol: 'openai-responses',
      baseUrl: 'https://example.com/v1',
      modelId: 'm',
      reasoningEffort: 'high',
    }),
    /控制字段/,
  );

  await assert.rejects(
    resolveModelOptionInjection({
      modelOptions: {
        m: { smart: true, overrides: { reasoningMap: 'bad cel syntax' } },
      },
      protocol: 'openai-responses',
      baseUrl: 'https://example.com/v1',
      modelId: 'm',
      reasoningEffort: 'high',
    }),
    ModelOptionMapError,
  );
});