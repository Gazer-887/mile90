import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  clearAllOverrides,
  clearOverride,
  defaultModelOptionConfig,
  effectiveModelOption,
  effectiveModelOptions,
  freezeRecommendationToManual,
  hasOverride,
  normalizeModelOptions,
  unfreezeRecommendation,
} from '../../src/shared/model-config/index.js';
import type { ModelOptionConfig, ResolvedModelConfig } from '../../src/shared/model-config/index.js';

const recommendation: ResolvedModelConfig = {
  matched: true,
  ruleId: '$.config.modelConfigRules.modelRules[0]',
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
  inputModalities: ['text', 'image'],
  capabilities: { toolCall: true, jsonSchemaOutput: false, nativeWebSearch: true, midConversationSystem: true },
  reasoningLevels: ['disabled', 'low', 'high', 'max'],
  reasoningMap: '{"reasoning":{"effort":reasoningLevel}}',
  maxOutputTokensMap: '{"max_output_tokens":maxOutputTokens}',
  source: null,
};

test('缺省配置为 smart 开启且无覆盖，生效值取推荐层', () => {
  const config = defaultModelOptionConfig();
  assert.deepEqual(config, { smart: true, overrides: {} });
  assert.equal(effectiveModelOption(config, recommendation, 'contextWindow'), 1_000_000);
  assert.deepEqual(effectiveModelOption(config, recommendation, 'reasoningLevels'), ['disabled', 'low', 'high', 'max']);
  const all = effectiveModelOptions(config, recommendation);
  assert.equal(all.maxOutputTokens, 384_000);
  assert.equal(all.reasoningMap, recommendation.reasoningMap);
});

test('覆盖按存在性判定：false、0、空数组与显式 null 都是有效值', () => {
  const config: ModelOptionConfig = {
    smart: true,
    overrides: {
      contextWindow: 0 as unknown as number,
      inputModalities: [],
      capabilities: { toolCall: false },
      reasoningLevels: [],
      reasoningMap: null,
    },
  };
  // 0 与空数组不被真假回退吞掉
  assert.equal(effectiveModelOption(config, recommendation, 'contextWindow'), 0);
  assert.deepEqual(effectiveModelOption(config, recommendation, 'inputModalities'), []);
  assert.deepEqual(effectiveModelOption(config, recommendation, 'reasoningLevels'), []);
  // false 覆盖优先于推荐的 true
  assert.deepEqual(effectiveModelOption(config, recommendation, 'capabilities'), { toolCall: false });
  // 显式 null 清空：即使 smart 开启也不回退推荐
  assert.equal(effectiveModelOption(config, recommendation, 'reasoningMap'), null);
  assert.equal(hasOverride(config.overrides, 'reasoningMap'), true);
  // 未覆盖字段仍跟推荐
  assert.equal(effectiveModelOption(config, recommendation, 'maxOutputTokens'), 384_000);
});

test('smart 关闭后只用手动值，推荐层不再参与', () => {
  const config: ModelOptionConfig = { smart: false, overrides: { contextWindow: 4096 } };
  assert.equal(effectiveModelOption(config, recommendation, 'contextWindow'), 4096);
  assert.equal(effectiveModelOption(config, recommendation, 'maxOutputTokens'), null);
  assert.equal(effectiveModelOption(config, recommendation, 'reasoningLevels'), null);
});

test('关闭智能配置把生效推荐固化为手动值，已有覆盖保持不变', () => {
  const config: ModelOptionConfig = { smart: true, overrides: { contextWindow: 4096 } };
  const frozen = freezeRecommendationToManual(config, recommendation);
  assert.equal(frozen.smart, false);
  assert.equal(frozen.overrides.contextWindow, 4096);
  assert.equal(frozen.overrides.maxOutputTokens, 384_000);
  assert.deepEqual(frozen.overrides.reasoningLevels, ['disabled', 'low', 'high', 'max']);
  // 固化后推荐变化不再影响生效值
  const changed = { ...recommendation, contextWindow: 2_000_000 };
  assert.equal(effectiveModelOption(frozen, changed, 'maxOutputTokens'), 384_000);
  // 原配置不被修改
  assert.deepEqual(config.overrides, { contextWindow: 4096 });
});

test('重新开启撤销与推荐一致的覆盖（自动固化），用户手动字段保留', () => {
  const config: ModelOptionConfig = { smart: true, overrides: { contextWindow: 4096 } };
  const frozen = freezeRecommendationToManual(config, recommendation);
  // 关闭后重开（无会话记录）：按值推导撤销自动固化字段。
  const reopened = unfreezeRecommendation(frozen, recommendation);
  assert.equal(reopened.smart, true);
  assert.deepEqual(reopened.overrides, { contextWindow: 4096 });
});

test('重新开启保留与推荐不同的手动值，等值手动覆盖由推荐接管', () => {
  const config: ModelOptionConfig = {
    smart: false,
    overrides: {
      contextWindow: 4096,
      maxOutputTokens: 384_000,
      reasoningLevels: ['custom-a', 'custom-b'],
    },
  };
  const reopened = unfreezeRecommendation(config, recommendation);
  assert.equal(reopened.smart, true);
  assert.equal(reopened.overrides.contextWindow, 4096);
  assert.deepEqual(reopened.overrides.reasoningLevels, ['custom-a', 'custom-b']);
  assert.equal(hasOverride(reopened.overrides, 'maxOutputTokens'), false);
  // 等值覆盖撤销后生效值不变（推荐层接管）。
  assert.equal(effectiveModelOption(reopened, recommendation, 'maxOutputTokens'), 384_000);
});

test('恢复推荐只清除相应字段覆盖，不影响其它字段与开关', () => {
  const config: ModelOptionConfig = {
    smart: true,
    overrides: { contextWindow: 4096, maxOutputTokens: 1024 },
  };
  const cleared = clearOverride(config, 'contextWindow');
  assert.deepEqual(cleared.overrides, { maxOutputTokens: 1024 });
  assert.equal(effectiveModelOption(cleared, recommendation, 'contextWindow'), 1_000_000);
  const all = clearAllOverrides(cleared);
  assert.deepEqual(all.overrides, {});
  assert.equal(all.smart, true);
});

test('未知模型无推荐时生效值全为 null，不伪造档位', () => {
  const config = defaultModelOptionConfig();
  const unknown: ResolvedModelConfig = {
    matched: false,
    ruleId: null,
    contextWindow: null,
    maxOutputTokens: null,
    inputModalities: null,
    capabilities: null,
    reasoningLevels: null,
    reasoningMap: null,
    maxOutputTokensMap: null,
    source: null,
  };
  const all = effectiveModelOptions(config, unknown);
  for (const value of Object.values(all)) assert.equal(value, null);
});

test('存储归一化只保留结构合法的模型与字段', () => {
  const normalized = normalizeModelOptions({
    'good-model': {
      smart: false,
      overrides: {
        contextWindow: 4096,
        maxOutputTokens: -1,
        inputModalities: ['text', 'bogus'],
        capabilities: { toolCall: true, evil: true },
        reasoningLevels: ['high', 'high', ''],
        reasoningMap: '{"x":1}',
        unknownField: 1,
      },
    },
    '': { smart: true, overrides: {} },
    'bad-value': 'not-an-object',
  });
  assert.deepEqual(Object.keys(normalized!), ['good-model']);
  const entry = normalized!['good-model'];
  assert.equal(entry.smart, false);
  assert.equal(entry.overrides.contextWindow, 4096);
  assert.equal(hasOverride(entry.overrides, 'maxOutputTokens'), false);
  assert.deepEqual(entry.overrides.inputModalities, ['text']);
  assert.deepEqual(entry.overrides.capabilities, { toolCall: true });
  assert.deepEqual(entry.overrides.reasoningLevels, ['high']);
  assert.equal(entry.overrides.reasoningMap, '{"x":1}');
  assert.equal(hasOverride(entry.overrides, 'unknownField' as never), false);
  assert.equal(normalizeModelOptions(undefined), undefined);
  assert.equal(normalizeModelOptions(null), undefined);
  assert.equal(normalizeModelOptions('bad'), undefined);
});

test('存储归一化保留显式 null 清空与空数组覆盖', () => {
  const normalized = normalizeModelOptions({
    m: { smart: true, overrides: { reasoningMap: null, reasoningLevels: [], contextWindow: null } },
  });
  const entry = normalized!['m'];
  assert.equal(hasOverride(entry.overrides, 'reasoningMap'), true);
  assert.equal(entry.overrides.reasoningMap, null);
  assert.deepEqual(entry.overrides.reasoningLevels, []);
  assert.equal(entry.overrides.contextWindow, null);
});