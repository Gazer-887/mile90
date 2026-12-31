import { describe, expect, it } from 'vitest';
import type { ProviderConfigPublic } from '../../src/shared/contracts';
import type { ModelOptionConfig } from '../../src/shared/model-config/types';
import type { ModelMetadata } from '../../src/renderer/src/types/bridge';
import { getProviderPreset } from '../../src/shared/provider-presets';
import {
  applyProtocolChange,
  buildDraftConnectionTestInput,
  buildDraftProbeProtocolsInput,
  buildMemberModelRows,
  applyRefreshChanges,
  buildModelProtocols,
  buildProviderPatchInput,
  buildProviderSaveInput,
  computeRefreshDiff,
  declaredProtocols,
  defaultRetireSelection,
  draftFaces,
  effectiveModelProtocol,
  faceAuthMode,
  fromProviderRecord,
  newCustomDraft,
  newDraftFromPreset,
  protocolSupportLabel,
  validateDraft,
  withFaceAdded,
  withFaceAddress,
  withFaceRemoved,
  withFaceUpdated,
  withManualFaceAdded,
} from '../../src/renderer/src/components/settings/ProviderDraft';

const modelOptions: Record<string, ModelOptionConfig> = {
  'model-a': {
    smart: false,
    overrides: { contextWindow: 4096, reasoningLevels: ['low', 'high'] },
  },
  'model-b': { smart: true, overrides: { maxOutputTokens: null } },
};

const provider: ProviderConfigPublic = {
  id: 'custom-provider',
  name: '自定义供应商',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  defaultModelId: 'model-a',
  authMode: 'bearer',
  requestIdentity: 'default',
  presetId: null,
  models: ['model-a', 'model-b'],
  modelOptions,
  hasApiKey: true,
  updatedAt: '2026-11-15T00:00:00.000Z',
};

describe('供应商草稿的模型级配置携带（防丢）', () => {
  it('fromProviderRecord 携带模型级配置，缺省为空对象', () => {
    const draft = fromProviderRecord(provider);
    expect(draft.modelOptions).toEqual(modelOptions);
    const plain = fromProviderRecord({ ...provider, modelOptions: undefined });
    expect(plain.modelOptions).toEqual({});
  });

  it('增删模型与设默认的补丁不丢失模型级配置', () => {
    const removed = buildProviderPatchInput(provider, { models: ['model-a'] });
    expect(removed.modelOptions).toEqual(modelOptions);
    const added = buildProviderPatchInput(provider, { models: ['model-a', 'model-b', 'model-c'] });
    expect(added.modelOptions).toEqual(modelOptions);
    const switched = buildProviderPatchInput(provider, { defaultModelId: 'model-b' });
    expect(switched.modelOptions).toEqual(modelOptions);
    expect(switched.defaultModelId).toBe('model-b');
    const noop = buildProviderPatchInput(provider, {});
    expect(noop.modelOptions).toEqual(modelOptions);
  });

  it('补丁可显式更新模型级配置（高级配置保存路径）', () => {
    const next: Record<string, ModelOptionConfig> = {
      'model-a': { smart: true, overrides: {} },
    };
    const patched = buildProviderPatchInput(provider, { modelOptions: next });
    expect(patched.modelOptions).toEqual(next);
  });

  it('表单保存携带草稿中的模型级配置', () => {
    const draft = fromProviderRecord(provider);
    const result = buildProviderSaveInput(draft);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.modelOptions).toEqual(modelOptions);
    }
  });

  it('新建草稿的模型级配置为空对象', () => {
    const draft = newCustomDraft([provider]);
    expect(draft.modelOptions).toEqual({});
  });

  it('供应商无模型级配置时补丁落空对象，不携带 undefined', () => {
    const plain: ProviderConfigPublic = { ...provider, modelOptions: undefined };
    const patched = buildProviderPatchInput(plain, { models: ['model-a'] });
    expect(patched.modelOptions).toEqual({});
  });
});
const meta = (modelId: string, providerId = 'custom-provider'): ModelMetadata => ({
  providerId,
  modelId,
  displayName: modelId,
  contextWindowTokens: 128000,
  reasoningEfforts: null,
  defaultReasoningEffort: null,
  supportsStreaming: true,
  supportsReasoning: true,
  supportsToolCalling: true,
  notes: null,
  pricing: null,
});

describe('候选与成员分离（#37 视觉污染回归）', () => {
  it('成员行只来自 models，刷新发现的候选不进入列表', () => {
    const rows = buildMemberModelRows(provider, [], [meta('model-a'), meta('model-b'), meta('model-c')]);
    expect(rows.map((r) => r.modelId)).toEqual(['model-a', 'model-b']);
    expect(rows.some((r) => r.modelId === 'model-c')).toBe(false);
  });

  it('成员行不带「新增」状态；未刷新时 freshness 为 null，已刷新则区分 active/retired', () => {
    const before = buildMemberModelRows(provider, [], []);
    expect(before.map((r) => r.freshness)).toEqual([null, null]);
    const after = buildMemberModelRows(provider, [], [meta('model-a')]);
    expect(after.map((r) => [r.modelId, r.freshness])).toEqual([
      ['model-a', 'active'],
      ['model-b', 'retired'],
    ]);
  });

  it('刷新差异拆成「未加入」与「已退役」两组', () => {
    const diff = computeRefreshDiff(provider, [
      meta('model-a'),
      meta('model-b'),
      meta('model-c'),
      meta('model-d'),
    ]);
    expect(diff.added.map((m) => m.modelId)).toEqual(['model-c', 'model-d']);
    expect(diff.retired).toEqual([]);

    const shrinking = computeRefreshDiff(provider, [meta('model-a')]);
    expect(shrinking.added).toEqual([]);
    expect(shrinking.retired).toEqual(['model-b']);
  });

  it('退役默认勾选排除当前默认模型（默认必须先换掉）', () => {
    const selection = defaultRetireSelection(provider, ['model-a', 'model-b']);
    expect(selection).toEqual(['model-b']);
  });

  it('新模型不会被默认勾选（不用就不放的落地口径）', () => {
    const diff = computeRefreshDiff(provider, [meta('model-a'), meta('model-b'), meta('model-z')]);
    const addedIds = diff.added.map((m) => m.modelId);
    const retireSelection = defaultRetireSelection(provider, diff.retired);
    expect(addedIds).toEqual(['model-z']);
    // 默认勾选集只来自退役项，新增项一个都不进去。
    expect(retireSelection.filter((id) => addedIds.includes(id))).toEqual([]);
  });
});

describe('变更面板写库规则（applyRefreshChanges）', () => {
  it('只勾选新增：并入成员，默认模型不变', () => {
    const patch = applyRefreshChanges(provider, ['model-c'], []);
    expect(patch).toEqual({ models: ['model-a', 'model-b', 'model-c'], defaultModelId: 'model-a' });
  });

  it('默认模型不在勾选退役里：退役生效，默认不变', () => {
    const patch = applyRefreshChanges(provider, [], ['model-b']);
    expect(patch).toEqual({ models: ['model-a'], defaultModelId: 'model-a' });
  });

  it('默认模型被列为退役时不动它（先换默认才允许）', () => {
    const patch = applyRefreshChanges(provider, [], ['model-a']);
    expect(patch).toEqual({ models: ['model-a', 'model-b'], defaultModelId: 'model-a' });
  });

  it('应用后默认不在成员里时顺移到第一个，保持默认必属成员', () => {
    const lonely: ProviderConfigPublic = { ...provider, models: ['model-b'], defaultModelId: 'model-a' };
    const patch = applyRefreshChanges(lonely, ['model-c'], []);
    expect(patch?.models).toContain('model-c');
    expect(patch && patch.models.includes(patch.defaultModelId)).toBe(true);
  });

  it('会清空列表时返回 null，交给调用方报错而不是静默写空', () => {
    const single: ProviderConfigPublic = { ...provider, models: ['model-a'], defaultModelId: 'model-a' };
    expect(applyRefreshChanges(single, [], ['model-a'])).toEqual({
      models: ['model-a'],
      defaultModelId: 'model-a',
    });
    const stale: ProviderConfigPublic = { ...provider, models: ['model-b'], defaultModelId: '' };
    expect(applyRefreshChanges(stale, [], ['model-b'])).toBeNull();
  });
});

// 多协议供应商：面级信号只在编辑态可见，草稿层保证默认面单一真源、写库不丢面。

const multiFaceProvider: ProviderConfigPublic = {
  ...provider,
  protocol: 'anthropic',
  baseUrl: 'https://api.deepseek.com/anthropic',
  authMode: 'bearer',
  faces: [
    {
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      modelsUrl: 'https://api.deepseek.com/models',
      authMode: 'bearer',
    },
    { protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com', authMode: 'bearer' },
  ],
  modelProtocols: { 'model-b': { defaultProtocol: 'openai-compatible' } },
};

describe('协议面草稿（faces）', () => {
  it('fromProviderRecord 读已存协议面；旧记录缺 faces 时用顶层单面构造', () => {
    const draft = fromProviderRecord(multiFaceProvider);
    expect(draft.faces.map((face) => face.protocol)).toEqual([
      'anthropic',
      'openai-compatible',
    ]);
    expect(draft.faces[0].modelsUrl).toBe('https://api.deepseek.com/models');

    const legacy = fromProviderRecord({ ...multiFaceProvider, faces: undefined });
    expect(legacy.faces).toEqual([
      { protocol: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic', authMode: 'bearer' },
    ]);
  });

  it('newDraftFromPreset 带入预设全部面，选中的那个排在首位', () => {
    const preset = getProviderPreset('deepseek');
    expect(preset).toBeDefined();
    if (!preset) return;

    const first = newDraftFromPreset(preset, 0, []);
    expect(first.protocol).toBe('anthropic');
    expect(first.faces.map((face) => face.protocol)).toEqual([
      'anthropic',
      'openai-compatible',
      'openai-responses',
    ]);
    // 预设声明 A 面接受 Bearer，默认面认证沿用预设口径。
    expect(first.authMode).toBe('bearer');

    const second = newDraftFromPreset(preset, 1, []);
    expect(second.protocol).toBe('openai-compatible');
    expect(second.faces[0].protocol).toBe('openai-compatible');
    expect(second.faces.map((face) => face.protocol)).toContain('anthropic');
  });

  it('draftFaces 以顶层字段为默认面唯一真源，并按协议去重', () => {
    const draft = fromProviderRecord(multiFaceProvider);
    const stale = {
      ...draft,
      protocol: 'openai-responses' as const,
      baseUrl: 'https://api.deepseek.com/responses',
      faces: [
        { protocol: 'anthropic' as const, baseUrl: 'https://api.deepseek.com/anthropic' },
        { protocol: 'anthropic' as const, baseUrl: 'https://dup.example.com' },
        { protocol: 'openai-compatible' as const, baseUrl: 'https://api.deepseek.com' },
      ],
    };
    expect(draftFaces(stale).map((face) => face.protocol)).toEqual([
      'openai-responses',
      'anthropic',
      'openai-compatible',
    ]);
    expect(draftFaces(stale)[0].baseUrl).toBe('https://api.deepseek.com/responses');
  });

  it('保存输入携带 faces，且 faces[0] 与顶层 protocol/baseUrl 一致', () => {
    const input = buildProviderSaveInput(fromProviderRecord(multiFaceProvider));
    expect(input.ok).toBe(true);
    if (!input.ok) return;
    expect(input.input.faces?.map((face) => face.protocol)).toEqual([
      'anthropic',
      'openai-compatible',
    ]);
    expect(input.input.faces?.[0].protocol).toBe(input.input.protocol);
    expect(input.input.faces?.[0].baseUrl).toBe(input.input.baseUrl);
  });

  it('兼供面地址不可用时保存报错，不静默丢面', () => {
    const draft = fromProviderRecord(multiFaceProvider);
    const broken = {
      ...draft,
      faces: [
        draft.faces[0],
        { ...draft.faces[1], baseUrl: 'ftp://api.deepseek.com' },
      ],
    };
    const input = buildProviderSaveInput(broken);
    expect(input.ok).toBe(false);
    if (!input.ok) {
      expect(input.error).toContain('OpenAI 兼容');
    }
  });

  it('加入检测到的面：默认面不动，已声明的协议不重复加入', () => {
    const draft = fromProviderRecord(provider);
    const withAnthropic = withFaceAdded(draft, {
      protocol: 'anthropic',
      baseUrl: 'https://api.example.com/anthropic',
    });
    expect(withAnthropic.protocol).toBe('openai-compatible');
    expect(draftFaces(withAnthropic).map((face) => face.protocol)).toEqual([
      'openai-compatible',
      'anthropic',
    ]);
    // A 面未定预设时落到官方 x-api-key，O/R 只用 Bearer。
    expect(draftFaces(withAnthropic)[1].authMode).toBe('x-api-key');
    expect(faceAuthMode('openai-responses')).toBe('bearer');

    const again = withFaceAdded(withAnthropic, {
      protocol: 'anthropic',
      baseUrl: 'https://other.example.com',
    });
    expect(draftFaces(again).map((face) => face.protocol)).toEqual([
      'openai-compatible',
      'anthropic',
    ]);
    expect(draftFaces(again)[1].baseUrl).toBe('https://api.example.com/anthropic');

    // 默认面已承担该协议：加入被忽略，不产生重复面。
    const sameProtocol = withFaceAdded(draft, {
      protocol: 'openai-compatible',
      baseUrl: 'https://dup.example.com',
    });
    expect(draftFaces(sameProtocol).map((face) => face.protocol)).toEqual(['openai-compatible']);
  });

  it('移除与改地址只作用于兼供面，默认面由顶部字段承担', () => {
    const draft = withFaceAdded(fromProviderRecord(provider), {
      protocol: 'anthropic',
      baseUrl: 'https://api.example.com/anthropic',
    });
    expect(draftFaces(withFaceRemoved(draft, 'openai-compatible')).map((f) => f.protocol)).toEqual([
      'openai-compatible',
      'anthropic',
    ]);
    expect(draftFaces(withFaceRemoved(draft, 'anthropic')).map((f) => f.protocol)).toEqual([
      'openai-compatible',
    ]);

    const moved = withFaceAddress(draft, 'anthropic', 'https://api.example.com/v2/anthropic');
    expect(draftFaces(moved)[1].baseUrl).toBe('https://api.example.com/v2/anthropic');
    expect(draftFaces(moved)[0].baseUrl).toBe('https://api.example.com/v1');
    expect(withFaceAddress(draft, 'openai-compatible', 'https://x.example.com')).toBe(draft);
  });

  it('切换默认协议：预设面切换保留其余已声明面，自定义供应商只换默认面', () => {
    const preset = getProviderPreset('deepseek');
    if (!preset) throw new Error('缺少 deepseek 预设');
    const presetDraft = newDraftFromPreset(preset, 0, []);
    const switched = applyProtocolChange(presetDraft, preset, 'openai-responses');
    expect(switched.protocol).toBe('openai-responses');
    expect(switched.baseUrl).toBe('https://api.deepseek.com');
    expect(draftFaces(switched).map((face) => face.protocol)).toEqual([
      'openai-responses',
      'anthropic',
      'openai-compatible',
    ]);

    const custom = { ...newCustomDraft([]), baseUrl: 'https://gateway.example.com/v1' };
    const toAnthropic = applyProtocolChange(custom, undefined, 'anthropic');
    expect(draftFaces(toAnthropic).map((face) => face.protocol)).toEqual(['anthropic']);
    expect(toAnthropic.baseUrl).toBe('https://gateway.example.com/v1');
    expect(toAnthropic.authMode).toBe('x-api-key');
  });

  it('多面自定义供应商切换默认协议：旧默认面降为兼供面保留，不静默丢面', () => {
    const base = withFaceAdded(
      { ...newCustomDraft([]), name: '网关', baseUrl: 'https://gateway.example.com/v1' },
      { protocol: 'anthropic', baseUrl: 'https://gateway.example.com/anthropic' },
    );
    const switched = applyProtocolChange(base, undefined, 'anthropic');
    expect(switched.protocol).toBe('anthropic');
    expect(switched.baseUrl).toBe('https://gateway.example.com/anthropic');
    expect(draftFaces(switched).map((face) => face.protocol)).toEqual([
      'anthropic',
      'openai-compatible',
    ]);
    // 旧默认面地址原样保留，不被新默认面的地址覆盖。
    expect(draftFaces(switched)[1].baseUrl).toBe('https://gateway.example.com/v1');
  });
});

describe('模型生效协议（modelProtocols）', () => {
  it('有效协议取模型级归属，缺省跟随默认面', () => {
    expect(effectiveModelProtocol(multiFaceProvider, 'model-b')).toEqual({
      protocol: 'openai-compatible',
      overridden: true,
    });
    expect(effectiveModelProtocol(multiFaceProvider, 'model-a')).toEqual({
      protocol: 'anthropic',
      overridden: false,
    });
    expect(declaredProtocols(multiFaceProvider)).toEqual(['openai-compatible', 'anthropic']);
  });

  it('写覆盖用 defaultProtocol，选默认面即删覆盖，清空后不留空记录', () => {
    const assigned = buildModelProtocols(multiFaceProvider, 'model-a', 'openai-compatible');
    expect(assigned).toEqual({
      'model-a': { defaultProtocol: 'openai-compatible' },
      'model-b': { defaultProtocol: 'openai-compatible' },
    });

    const followDefault = buildModelProtocols(multiFaceProvider, 'model-b', null);
    expect(followDefault).toEqual({});

    const pickDefaultFace = buildModelProtocols(multiFaceProvider, 'model-b', 'anthropic');
    expect(pickDefaultFace).toEqual({});
  });

  it('模型协议补丁不携带 faces，避免顺手清空协议面', () => {
    const patch = buildProviderPatchInput(multiFaceProvider, {});
    expect(patch.faces).toBeUndefined();
    // 成员没变时归属原样保留；移除成员后指向它的归属被剪掉。
    expect(patch.modelProtocols).toEqual({ 'model-b': { defaultProtocol: 'openai-compatible' } });
    const removed = buildProviderPatchInput(multiFaceProvider, { models: ['model-a'] });
    expect(removed.modelProtocols).toEqual({});
  });

  it('没有模型归属的供应商，普通补丁不塞空 modelProtocols（避免存储层被空对象覆盖）', () => {
    const plain: ProviderConfigPublic = { ...provider, modelProtocols: undefined };
    expect(buildProviderPatchInput(plain, { models: ['model-a'] }).modelProtocols).toBeUndefined();
  });
});

describe('支持行协议可读短名', () => {
  it('按 OpenAI / Responses / Anthropic / Gemini 固定次序给出已声明协议，缺面不占位', () => {
    expect(protocolSupportLabel([{ protocol: 'anthropic' }])).toBe('Anthropic');
    expect(protocolSupportLabel([{ protocol: 'openai-responses' }])).toBe('Responses');
    expect(
      protocolSupportLabel([
        { protocol: 'anthropic' },
        { protocol: 'openai-responses' },
        { protocol: 'openai-compatible' },
        { protocol: 'anthropic' },
      ]),
    ).toBe('OpenAI / Responses / Anthropic');
    expect(
      protocolSupportLabel([
        { protocol: 'gemini' },
        { protocol: 'openai-compatible' },
      ]),
    ).toBe('OpenAI / Gemini');
  });
});

describe('千帆 P1 草稿校验与面级编辑', () => {
  it('空默认模型 ID 与空名称走 validateDraft({ requireDefaultModel: false, requireName: false }) 通过', () => {
    const draft = {
      ...newCustomDraft([]),
      name: '',
      baseUrl: 'https://qianfan.baidubce.com/v2',
      defaultModelId: '',
    };

    const strictErrors = validateDraft(draft, {
      keyInput: 'bce-key-123',
      keyConfigured: false,
      requireKey: true,
    });
    expect(strictErrors.name).toBeDefined();
    expect(strictErrors.defaultModelId).toBeDefined();

    const fetchErrors = validateDraft(draft, {
      keyInput: 'bce-key-123',
      keyConfigured: false,
      requireKey: true,
      requireDefaultModel: false,
      requireName: false,
    });
    expect(fetchErrors).toEqual({});

    const missingKeyErrors = validateDraft(draft, {
      keyInput: '',
      keyConfigured: false,
      requireKey: true,
      requireDefaultModel: false,
      requireName: false,
    });
    expect(missingKeyErrors.key).toBeDefined();
  });

  it('applyProtocolChange 保留用户改过的面地址、modelsUrl、认证方式与 pathMode，不被预设覆盖', () => {
    const preset = getProviderPreset('deepseek');
    if (!preset) throw new Error('缺少 deepseek 预设');
    const base = newDraftFromPreset(preset, 0, []);

    const editedA = withFaceUpdated(base, 'anthropic', {
      baseUrl: 'https://proxy.example.com/custom-anthropic',
      modelsUrl: 'https://proxy.example.com/custom-models',
      authMode: 'x-api-key',
      pathMode: 'as-is',
    });

    const toOpenAi = applyProtocolChange(editedA, preset, 'openai-compatible');
    expect(toOpenAi.protocol).toBe('openai-compatible');

    const backToAnthropic = applyProtocolChange(toOpenAi, preset, 'anthropic');
    expect(backToAnthropic.baseUrl).toBe('https://proxy.example.com/custom-anthropic');
    expect(backToAnthropic.modelsUrl).toBe('https://proxy.example.com/custom-models');
    expect(backToAnthropic.authMode).toBe('x-api-key');
    expect(draftFaces(backToAnthropic)[0].pathMode).toBe('as-is');
  });

  it('withFaceUpdated 更新默认面同步顶层字段，更新兼供面保留其余面', () => {
    const preset = getProviderPreset('qianfan-token-plan');
    if (!preset) throw new Error('缺少 qianfan-token-plan 预设');
    const draft = newDraftFromPreset(preset, 0, []);

    const updatedDefault = withFaceUpdated(draft, 'openai-compatible', {
      baseUrl: 'https://custom-qianfan.example.com/v2',
      modelsUrl: 'https://custom-qianfan.example.com/models',
    });
    expect(updatedDefault.baseUrl).toBe('https://custom-qianfan.example.com/v2');
    expect(updatedDefault.modelsUrl).toBe('https://custom-qianfan.example.com/models');

    const updatedExtra = withFaceUpdated(updatedDefault, 'anthropic', {
      baseUrl: 'https://custom-qianfan.example.com/anthropic',
      modelsUrl: 'https://custom-qianfan.example.com/anthropic/models',
      authMode: 'bearer',
    });
    const extraFace = draftFaces(updatedExtra).find((f) => f.protocol === 'anthropic');
    expect(extraFace?.baseUrl).toBe('https://custom-qianfan.example.com/anthropic');
    expect(extraFace?.modelsUrl).toBe('https://custom-qianfan.example.com/anthropic/models');
    expect(extraFace?.authMode).toBe('bearer');
  });

  it('withManualFaceAdded 可为未声明协议补面并复用合理默认地址与认证', () => {
    const preset = getProviderPreset('mistral');
    if (!preset) throw new Error('缺少 mistral 预设');
    const draft = newDraftFromPreset(preset, 0, []);
    expect(draftFaces(draft).map((f) => f.protocol)).toEqual(['openai-compatible']);

    const addedA = withManualFaceAdded(draft, 'anthropic');
    expect(draftFaces(addedA).map((f) => f.protocol)).toEqual([
      'openai-compatible',
      'anthropic',
    ]);
    const aFace = draftFaces(addedA).find((f) => f.protocol === 'anthropic');
    expect(aFace?.baseUrl).toBe('https://api.mistral.ai/v1');
    expect(aFace?.authMode).toBe('x-api-key');

    // 已声明的协议不重复添加
    expect(withManualFaceAdded(addedA, 'anthropic')).toEqual(addedA);
  });

  it('buildDraftConnectionTestInput 与 buildDraftProbeProtocolsInput 透传逐面配置与临时参数', () => {
    const preset = getProviderPreset('qianfan-token-plan');
    if (!preset) throw new Error('缺少 qianfan-token-plan 预设');
    const draft = withFaceUpdated(newDraftFromPreset(preset, 0, []), 'anthropic', {
      authMode: 'x-api-key',
    });

    const testBuilt = buildDraftConnectionTestInput(draft, { apiKeyInput: ' temp-key ' });
    expect(testBuilt.ok).toBe(true);
    if (testBuilt.ok) {
      expect(testBuilt.input.apiKey).toBe('temp-key');
      expect(testBuilt.input.persistCache).toBe(false);
      expect(testBuilt.input.modelId).toBeUndefined();
      expect(testBuilt.input.faces?.find((f) => f.protocol === 'anthropic')?.authMode).toBe(
        'x-api-key',
      );
    }

    const probeBuilt = buildDraftProbeProtocolsInput(draft, { apiKeyInput: ' temp-key ' });
    expect(probeBuilt.ok).toBe(true);
    if (probeBuilt.ok) {
      expect(probeBuilt.input.apiKey).toBe('temp-key');
      expect(probeBuilt.input.modelId).toBeUndefined();
      expect((probeBuilt.input as { authMode?: unknown }).authMode).toBeUndefined();
      expect(probeBuilt.input.faces?.find((f) => f.protocol === 'anthropic')?.authMode).toBe(
        'x-api-key',
      );
    }
  });
});
