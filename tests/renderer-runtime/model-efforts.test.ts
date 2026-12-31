import { describe, expect, it } from 'vitest';
import type { ProviderConfigPublic } from '../../src/shared/contracts';
import { loadReference } from '../../src/shared/model-config/reference';
import type { ModelReference } from '../../src/shared/model-config/types';
import {
  resolveDefaultEffort,
  resolveSupportedEfforts,
} from '../../src/renderer/src/services/model-efforts';
import type { ModelMetadata } from '../../src/renderer/src/types/bridge';

const reference: ModelReference = await loadReference();

const provider: ProviderConfigPublic = {
  id: 'p',
  name: 'P',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.deepseek.com',
  defaultModelId: 'deepseek-flash',
  models: ['deepseek-flash'],
  hasApiKey: true,
  updatedAt: '2026-11-15T00:00:00.000Z',
};

const metaWithoutEfforts: ModelMetadata = {
  providerId: 'p',
  modelId: 'deepseek-flash',
  displayName: 'deepseek-flash',
  contextWindowTokens: null,
  reasoningEfforts: null,
  defaultReasoningEffort: null,
  supportsStreaming: true,
  supportsReasoning: null,
  supportsToolCalling: null,
  notes: null,
};

describe('输入台档位解析（Composer 与发送闸门共用）', () => {
  it('端点不上报档位时，公开推荐档位生效（P1 回归：选择不再被静默丢弃）', () => {
    const levels = resolveSupportedEfforts({
      provider,
      modelId: 'deepseek-flash',
      reference,
      meta: metaWithoutEfforts,
    });
    expect(levels).toEqual(['disabled', 'low', 'high', 'max']);
  });

  it('端点实报档位优先于公开推荐（网关同步上游真实能力）', () => {
    const levels = resolveSupportedEfforts({
      provider,
      modelId: 'deepseek-flash',
      reference,
      meta: { ...metaWithoutEfforts, reasoningEfforts: ['high', 'max'] },
    });
    expect(levels).toEqual(['high', 'max']);
  });

  it('端点只上报单档或明确否定推理时不回退参考数据', () => {
    const single = resolveSupportedEfforts({
      provider,
      modelId: 'deepseek-flash',
      reference,
      meta: { ...metaWithoutEfforts, reasoningEfforts: ['high'] },
    });
    expect(single).toBeNull();

    const denied = resolveSupportedEfforts({
      provider,
      modelId: 'deepseek-flash',
      reference,
      meta: { ...metaWithoutEfforts, supportsReasoning: false },
    });
    expect(denied).toBeNull();
  });

  it('手动覆盖档位优先于推荐与端点元数据', () => {
    const levels = resolveSupportedEfforts({
      provider: {
        ...provider,
        modelOptions: {
          'deepseek-flash': { smart: true, overrides: { reasoningLevels: ['a', 'b', 'c'] } },
        },
      },
      modelId: 'deepseek-flash',
      reference,
      meta: { ...metaWithoutEfforts, reasoningEfforts: ['x', 'y'] },
    });
    expect(levels).toEqual(['a', 'b', 'c']);
  });

  it('未知模型无推荐时回退端点元数据', () => {
    const levels = resolveSupportedEfforts({
      provider: { ...provider, baseUrl: 'https://api.example.com/v1' },
      modelId: 'made-up-xyz',
      reference,
      meta: { ...metaWithoutEfforts, modelId: 'made-up-xyz', reasoningEfforts: ['low', 'high'] },
    });
    expect(levels).toEqual(['low', 'high']);
  });

  it('smart 关闭且无覆盖 → 推荐不参与，回退端点元数据', () => {
    const levels = resolveSupportedEfforts({
      provider: {
        ...provider,
        modelOptions: { 'deepseek-flash': { smart: false, overrides: {} } },
      },
      modelId: 'deepseek-flash',
      reference,
      meta: { ...metaWithoutEfforts, reasoningEfforts: ['low', 'high'] },
    });
    expect(levels).toEqual(['low', 'high']);
  });

  it('显式 null 覆盖清空推荐档位 → 回退端点元数据', () => {
    const levels = resolveSupportedEfforts({
      provider: {
        ...provider,
        modelOptions: { 'deepseek-flash': { smart: true, overrides: { reasoningLevels: null } } },
      },
      modelId: 'deepseek-flash',
      reference,
      meta: metaWithoutEfforts,
    });
    expect(levels).toBeNull();
  });

  it('参考数据未加载时不阻断：回退端点元数据', () => {
    const levels = resolveSupportedEfforts({
      provider,
      modelId: 'deepseek-flash',
      reference: null,
      meta: { ...metaWithoutEfforts, reasoningEfforts: ['low', 'high'] },
    });
    expect(levels).toEqual(['low', 'high']);
  });

  it('默认档位仅在生效列表内才作为默认选中', () => {
    const meta = { ...metaWithoutEfforts, defaultReasoningEffort: 'high' };
    expect(resolveDefaultEffort(meta, ['disabled', 'low', 'high', 'max'])).toBe('high');
    expect(resolveDefaultEffort(meta, ['a', 'b'])).toBeNull();
    expect(resolveDefaultEffort(meta, null)).toBeNull();
    expect(resolveDefaultEffort(null, ['a', 'b'])).toBeNull();
  });
});
