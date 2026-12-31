import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderConfigPublic } from '../../src/shared/contracts';
import { ProviderFormFields } from '../../src/renderer/src/components/settings/ProviderFormFields';
import { ProviderDetailPane } from '../../src/renderer/src/components/settings/ProviderDetailPane';
import {
  executeDraftConnectionTest,
  executeDraftFetchModels,
  executeDraftProtocolProbe,
  resolveConfirmedDraftModels,
  shouldInvalidateProbeOnDraftPatch,
  shouldInvalidateProbeOnFacePatch,
} from '../../src/renderer/src/components/settings/ModelSettingsPane';
import {
  fromProviderRecord,
  newCustomDraft,
  newDraftFromPreset,
  type MergedModelRow,
} from '../../src/renderer/src/components/settings/ProviderDraft';
import { getProviderPreset } from '../../src/shared/provider-presets';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index';
import {
  BRAND_BADGE_LABELS,
  BrandLogo,
  brandOf,
  describeProviderEndpoint,
} from '../../src/renderer/src/components/settings/BrandLogo';
import brandLogoRaw from '../../src/renderer/src/components/settings/BrandLogo.tsx?raw';

// 渲染层口径检查（SSR 字符串断言）：协议面信号只在编辑态出现，候选区自成一区。

const noop = () => undefined;

/** React SSR 在文本节点之间插入注释分隔符，断言前统一去掉。 */
const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const renderForm = (
  draft: ReturnType<typeof newCustomDraft>,
  probe: Parameters<typeof ProviderFormFields>[0]['probe'] = null,
): string =>
  textOf(
    renderToString(
      <ProviderFormFields
        draft={draft}
        errors={{}}
        apiKeyInput=""
        keyVisible={false}
        keyConfigured={false}
        testing={false}
        saving={false}
        testResult={null}
        probe={probe}
        probing={false}
        onPatch={noop}
        onApiKeyInput={noop}
        onToggleKeyVisible={noop}
        onProtocolChange={noop}
        onTest={noop}
        onSave={noop}
        onFetchModels={noop}
        fetchingModels={false}
        onProbe={noop}
        onAddFace={noop}
        onRemoveFace={noop}
        onFaceAddress={noop}
        onFaceUpdate={noop}
        onAddManualFace={noop}
      />,
    ),
  );

describe('供应商表单的兼容协议向导', () => {
  it('切换语言更新表单标签并保留用户值、协议和品牌识别', () => {
    const previousLocale = getLocale();
    const draft = { ...newCustomDraft([]), name: '自己的供应商', baseUrl: 'https://api.example.com/v1' };
    try {
      setActiveLocale('zh-CN');
      const chinese = renderForm(draft);
      expect(chinese).toContain('检测协议');
      expect(chinese).toContain('OpenAI 兼容');

      setActiveLocale('en-US');
      const english = renderForm(draft);
      expect(english).toContain('Detect protocols');
      expect(english).toContain('OpenAI-compatible');
      expect(english).not.toContain('检测协议');
      expect(english).not.toContain('OpenAI 兼容');
      expect(english).toContain('value="自己的供应商"');
      expect(english).toContain('value="https://api.example.com/v1"');
      expect(draft.protocol).toBe('openai-compatible');
      // 仅凭名称而不提供经核验的官方 HTTPS 端点时，一律不认定官方身份。
      expect(brandOf({ name: '百度千帆' })).toBe('generic');
      expect(brandOf({ name: 'Baidu AI Cloud' })).toBe('generic');
      expect(brandOf({ name: '火山引擎' })).toBe('generic');
      expect(brandOf({ name: 'Volcengine' })).toBe('generic');
      expect(brandOf({ baseUrl: 'https://qianfan.baidubce.com/v2' })).toBe('qianfan');
      expect(brandOf({ baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' })).toBe('ark');
    } finally {
      setActiveLocale(previousLocale);
    }
  });
  it('检测入口常驻，计费提示与支持行按已声明面渲染', () => {
    const html = renderForm(newCustomDraft([]));
    expect(html).toContain('检测协议');
    expect(html).toContain('检测会向候选端点各发一次最小请求，可能产生极少计费');
    expect(html).toContain('支持 OpenAI');
    expect(html).toContain('>API 格式<');
    expect(html).toContain('手动添加兼容协议');
    expect(html).toContain('手动添加 OpenAI Responses 兼容协议');
    expect(html).toContain('手动添加 Anthropic 兼容协议');
  });

  it('多面预设接入后显示「默认 API 格式」与全部面，高级配置支持每面目录与 Anthropic 认证方式', () => {
    const preset = getProviderPreset('deepseek');
    if (!preset) throw new Error('缺少 deepseek 预设');
    const draft = newDraftFromPreset(preset, 0, []);
    const html = renderForm(draft);

    expect(html).toContain('默认 API 格式');
    expect(html).toContain('支持 OpenAI / Responses / Anthropic');
    expect(html).toContain('高级：兼容协议配置');
    expect(html).toContain('默认面');
    expect(html).toContain('provider-face-default-models-url');
    expect(html).toContain('provider-face-openai-compatible');
    expect(html).toContain('provider-face-openai-compatible-models-url');
    expect(html).toContain('provider-face-openai-responses');
    expect(html).toContain('provider-face-openai-responses-models-url');
    expect(html.match(/移除 /g)?.length).toBe(2);
    // 预设已有的协议不重复列出，新增的 Gemini 面仍可手动接入。
    expect(html).toContain('手动添加 Gemini 兼容协议');
    expect(html).not.toMatch(/手动添加 (?:OpenAI|Anthropic)/);

    const qianfanPreset = getProviderPreset('qianfan-token-plan');
    if (!qianfanPreset) throw new Error('缺少 qianfan-token-plan 预设');
    const qianfanHtml = renderForm(newDraftFromPreset(qianfanPreset, 0, []));
    expect(qianfanHtml).toContain('Anthropic 兼供面认证方式');
    expect(qianfanHtml).toContain('手动添加 OpenAI Responses 兼容协议');
  });

  it('检测结果区将「已配置协议核验」与「可加入的协议候选」分离，已声明面不混入候选列表', () => {
    const draft = { ...newCustomDraft([]), name: '自定义', baseUrl: 'https://api.example.com/v1' };
    const html = renderForm(draft, {
      ok: true,
      message: '检测完成：1 个协议面可用。',
      faces: [
        {
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          state: 'available',
          httpStatus: 200,
          message: '端点可用（HTTP 200）',
          confidence: 'verified',
          endpoint: 'https://api.example.com/v1/chat/completions',
          authModeUsed: 'bearer',
        },
        {
          protocol: 'openai-responses',
          baseUrl: 'https://api.example.com/v1',
          state: 'auth-failed',
          httpStatus: 401,
          message: '端点存在但鉴权失败（HTTP 401）',
          confidence: 'auth-or-permission',
          endpoint: 'https://api.example.com/v1/responses',
          authModeUsed: 'bearer',
        },
        {
          protocol: 'anthropic',
          baseUrl: 'https://api.example.com',
          state: 'absent',
          httpStatus: 404,
          message: '端点不存在（HTTP 404）',
          confidence: 'absent',
          endpoint: 'https://api.example.com/v1/messages',
          authModeUsed: 'x-api-key',
        },
      ],
    });

    expect(html).toContain('协议检测结果');
    expect(html).toContain('已配置协议核验');
    expect(html).toContain('可加入的协议候选');
    expect(html).toContain('可用（已验证）');
    expect(html).toContain('服务端拒绝');
    expect(html).toContain('不存在');
    expect(html).toContain('Bearer · https://api.example.com/v1/chat/completions');
    expect(html).toContain('x-api-key · https://api.example.com/v1/messages');

    // 已声明面只出现在「已配置协议核验」区块，绝不混入「可加入的协议候选」区块。
    const candidateStart = html.indexOf('aria-label="可加入的协议候选"');
    const candidateEnd = html.indexOf('</section>', candidateStart);
    expect(candidateStart).toBeGreaterThan(0);
    expect(candidateEnd).toBeGreaterThan(candidateStart);
    const candidateSection = html.slice(candidateStart, candidateEnd);
    expect(candidateSection).not.toContain('OpenAI 兼容');
    expect(candidateSection).not.toContain('已声明');
    expect(candidateSection.match(/>\s*加入\s*</g)?.length).toBe(1);
    expect(candidateSection).toContain('无法加入');
  });

  it('置信度标签完整映射 route-hint、rate-limited 与 error', () => {
    const draft = { ...newCustomDraft([]), baseUrl: 'https://api.example.com/v1' };
    const html = renderForm(draft, {
      ok: true,
      message: '检测完成',
      faces: [
        {
          protocol: 'openai-responses',
          baseUrl: 'https://api.example.com/v1',
          state: 'available',
          httpStatus: 400,
          message: '模型不存在',
          confidence: 'route-hint',
        },
        {
          protocol: 'anthropic',
          baseUrl: 'https://api.example.com',
          state: 'available',
          httpStatus: 429,
          message: '请求频率超限',
          confidence: 'rate-limited',
        },
      ],
    });
    expect(html).toContain('路由线索（待填模型实测）');
    expect(html).toContain('限流');
  });

  it('网络层失败的原生文案不进正文，原始信息留在 title', () => {
    const draft = { ...newCustomDraft([]), baseUrl: 'http://127.0.0.1:8123' };
    const html = renderForm(draft, {
      ok: true,
      message: '检测完成：0 个协议面可用。',
      faces: [
        {
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:8123',
          state: 'error',
          httpStatus: null,
          message: 'fetch failed',
        },
      ],
    });
    expect(html).toContain('无法连接该端点，检查地址与网络后重试。');
    expect(html).not.toContain('>fetch failed<');
    expect(html).toContain('title="fetch failed"');
  });

  it('检测失败时只报原因，不渲染候选行与加入入口', () => {
    const draft = newCustomDraft([]);
    const html = renderForm(draft, {
      ok: false,
      message: '已拒绝协议检测：用户拒绝',
      faces: [],
    });
    expect(html).toContain('已拒绝协议检测：用户拒绝');
    expect(html).not.toContain('>加入<');
    expect(html).not.toContain('已配置协议核验');
    expect(html).not.toContain('可加入的协议候选');
  });
});

const memberProvider: ProviderConfigPublic = {
  id: 'multi',
  name: 'DeepSeek',
  protocol: 'anthropic',
  baseUrl: 'https://api.deepseek.com/anthropic',
  faces: [
    { protocol: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic', authMode: 'bearer' },
    { protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com', authMode: 'bearer' },
  ],
  defaultModelId: 'deepseek-chat',
  authMode: 'bearer',
  requestIdentity: 'default',
  presetId: 'deepseek',
  models: ['deepseek-chat', 'deepseek-reasoner'],
  modelProtocols: { 'deepseek-reasoner': { defaultProtocol: 'openai-compatible' } },
  hasApiKey: true,
  updatedAt: '2026-11-17T00:00:00.000Z',
};

const MEMBER_ROWS: MergedModelRow[] = [
  { modelId: 'deepseek-chat', isDefault: true, meta: null, freshness: null },
  { modelId: 'deepseek-reasoner', isDefault: false, meta: null, freshness: null },
];

const baseDetailProps = {
  isCurrentDefault: false,
  models: MEMBER_ROWS,
  conn: undefined,
  refreshing: false,
  testing: false,
  deleting: false,
  clearingKey: false,
  manualOnly: false,
  helpUrl: null,
  refreshMessage: null,
  pendingChangeCount: 0,
  onReviewRefreshChanges: noop,
  onEdit: noop,
  onTest: noop,
  onDelete: noop,
  onClearKey: noop,
  onSetDefaultProvider: noop,
  onRefreshModels: noop,
  onAddModel: noop,
  onRemoveModel: noop,
  onSetDefaultModel: noop,
  onSetModelProtocol: noop,
  onSaveModelOptions: async () => undefined,
};

describe('供应商详情只报协议面概览，成员行给出生效协议徽章', () => {
  const html = textOf(
    renderToString(<ProviderDetailPane {...baseDetailProps} provider={memberProvider} />),
  );

  it('协议只显示一行支持概况，不铺开每个协议面的地址', () => {
    expect(html).toContain('支持 OpenAI / Anthropic');
    // 详情只保留供应商自己的端点这一个事实行，兼供面（无路径的裸地址）不在这里逐条列出。
    expect(html).not.toMatch(/https:\/\/api\.deepseek\.com(?=["<])/);
    expect(html).not.toContain('modelsUrl');
    expect(html).not.toContain('兼供面');
  });

  it('每个成员一行生效协议徽章，覆盖面标注为模型级指定', () => {
    expect(html).toContain('deepseek-chat 的生效协议：Anthropic（跟随默认面），点击更改');
    expect(html).toContain('deepseek-reasoner 的生效协议：OpenAI 兼容（模型级指定），点击更改');
    expect(html).toContain('data-member="true"');
  });

  it('草稿回读保留协议面与模型级归属（编辑不丢面）', () => {
    const draft = fromProviderRecord(memberProvider);
    expect(draft.faces.map((face) => face.protocol)).toEqual(['anthropic', 'openai-compatible']);
  });

  it('模型归属指向已移除的协议面时，徽章标出「未声明」而不是静默换面', () => {
    const html = textOf(
      renderToString(
        <ProviderDetailPane
          {...baseDetailProps}
          provider={{
            ...memberProvider,
            // 兼供面被移除，但模型级归属还指向它。
            faces: [
              { protocol: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic' },
            ],
            modelProtocols: { 'deepseek-chat': { defaultProtocol: 'openai-compatible' } },
          }}
        />,
      ),
    );
    expect(html).toContain('该兼容协议已不再声明');
    expect(html).toContain('未声明');
    // 候选菜单只列已声明面，不会给出一个已不存在面的选项。
    expect(html).not.toContain('兼供面');
  });
});

interface BridgeCalls {
  saveProviderConfig: unknown[];
  setProviderKey: unknown[];
  testProviderConnection: unknown[];
  probeProviderProtocols: unknown[];
}

function installMockBridge(handlers?: {
  testProviderConnection?: (input: unknown) => Promise<unknown>;
  probeProviderProtocols?: (input: unknown) => Promise<unknown>;
}): { calls: BridgeCalls; restore: () => void } {
  const calls: BridgeCalls = {
    saveProviderConfig: [],
    setProviderKey: [],
    testProviderConnection: [],
    probeProviderProtocols: [],
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    jiushililu: {
      listSessions: async () => [],
      saveProviderConfig: async (input: unknown) => {
        calls.saveProviderConfig.push(input);
        return input;
      },
      setProviderKey: async (input: unknown) => {
        calls.setProviderKey.push(input);
        return { providerId: 'x', hasKey: true };
      },
      testProviderConnection: async (input: unknown) => {
        calls.testProviderConnection.push(input);
        if (handlers?.testProviderConnection) {
          return handlers.testProviderConnection(input);
        }
        return {
          ok: true,
          status: 'connected',
          providerId: 'p',
          modelId: null,
          message: 'ok',
          latencyMs: 20,
          checkedAt: '2026-11-21T00:00:00.000Z',
          models: [],
        };
      },
      probeProviderProtocols: async (input: unknown) => {
        calls.probeProviderProtocols.push(input);
        if (handlers?.probeProviderProtocols) {
          return handlers.probeProviderProtocols(input);
        }
        return { ok: true, message: 'ok', faces: [] };
      },
    },
  };
  return {
    calls,
    restore: () => {
      if (previous === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previous;
      }
    },
  };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('ModelSettingsPane 草稿拉取、测试连接、协议探测真入口行为', () => {
  it('handleFetchDraftModels / handleTestDraft 空默认模型 ID 通过校验且零落盘副作用', async () => {
    const preset = getProviderPreset('qianfan-token-plan');
    if (!preset) throw new Error('缺少 qianfan-token-plan 预设');
    const newDraft = {
      ...newDraftFromPreset(preset, 0, []),
      name: '',
      defaultModelId: '',
    };

    const { calls, restore } = installMockBridge({
      testProviderConnection: async () => ({
        ok: true,
        status: 'connected',
        providerId: newDraft.id,
        modelId: null,
        message: '已连接',
        latencyMs: 12,
        checkedAt: '2026-11-21T00:00:00.000Z',
        models: [
          {
            providerId: newDraft.id,
            modelId: 'ernie-4.5',
            displayName: 'ERNIE 4.5',
            contextWindowTokens: 128000,
            reasoningEfforts: null,
            defaultReasoningEffort: null,
            supportsStreaming: true,
            supportsReasoning: true,
            supportsToolCalling: true,
            notes: null,
            pricing: null,
          },
        ],
      }),
    });

    try {
      const fetchOutcome = await executeDraftFetchModels(newDraft, {
        apiKeyInput: 'bce-v3-secret',
        keyConfigured: false,
      });
      expect(fetchOutcome.ok).toBe(true);
      if (fetchOutcome.ok) {
        expect(fetchOutcome.models.map((m) => m.modelId)).toEqual(['ernie-4.5']);
      }

      const testOutcome = await executeDraftConnectionTest(newDraft, {
        apiKeyInput: 'bce-v3-secret',
        keyConfigured: false,
      });
      expect(testOutcome.ok).toBe(true);

      // 严禁在拉取或测试连接时提前落盘配置或写入 Key。
      expect(calls.saveProviderConfig).toEqual([]);
      expect(calls.setProviderKey).toEqual([]);
      expect(calls.testProviderConnection.length).toBe(2);
      const sent = calls.testProviderConnection[0] as Record<string, unknown>;
      expect(sent.apiKey).toBe('bce-v3-secret');
      expect(sent.persistCache).toBe(false);
      expect(sent.modelId).toBeUndefined();
      expect(Array.isArray(sent.faces)).toBe(true);
    } finally {
      restore();
    }
  });

  it('拉取失败或空目录时完整保留草稿且零落盘，新草稿缺名称时回填模型并提示补全名称', async () => {
    const draft = {
      ...newCustomDraft([]),
      name: '',
      baseUrl: 'https://qianfan.baidubce.com/v2',
      defaultModelId: '',
    };

    const failBridge = installMockBridge({
      testProviderConnection: async () => ({
        ok: false,
        status: 'failed',
        providerId: draft.id,
        modelId: null,
        message: '401 Unauthorized',
        latencyMs: null,
        checkedAt: '2026-11-21T00:00:00.000Z',
      }),
    });
    try {
      const failed = await executeDraftFetchModels(draft, {
        apiKeyInput: 'bad-key',
        keyConfigured: false,
      });
      expect(failed.ok).toBe(false);
      if (!failed.ok && 'error' in failed) {
        expect(failed.error).toBe('401 Unauthorized');
      }
      expect(failBridge.calls.saveProviderConfig).toEqual([]);
      expect(failBridge.calls.setProviderKey).toEqual([]);
    } finally {
      failBridge.restore();
    }

    const emptyBridge = installMockBridge({
      testProviderConnection: async () => ({
        ok: true,
        status: 'connected',
        providerId: draft.id,
        modelId: null,
        message: 'ok',
        latencyMs: 10,
        checkedAt: '2026-11-21T00:00:00.000Z',
        models: [],
      }),
    });
    try {
      const empty = await executeDraftFetchModels(draft, {
        apiKeyInput: 'valid-key',
        keyConfigured: false,
      });
      expect(empty.ok).toBe(false);
      if (!empty.ok && 'error' in empty) {
        expect(empty.error).toContain('手动填写模型 ID');
      }
      expect(emptyBridge.calls.saveProviderConfig).toEqual([]);
      expect(emptyBridge.calls.setProviderKey).toEqual([]);
    } finally {
      emptyBridge.restore();
    }

    const confirmed = resolveConfirmedDraftModels(draft, ['ernie-4.5', 'ernie-x1']);
    expect(confirmed.needsName).toBe(true);
    expect(confirmed.defaultModelId).toBe('ernie-4.5');
    expect(confirmed.nextDraft.models).toEqual(['ernie-4.5', 'ernie-x1']);
    expect(confirmed.nextDraft.defaultModelId).toBe('ernie-4.5');
  });

  it('探测调用透传草稿 faces（含 A 面 x-api-key）、modelId 与临时 apiKey，不被默认面 bearer 污染', async () => {
    const preset = getProviderPreset('qianfan-token-plan');
    if (!preset) throw new Error('缺少 qianfan-token-plan 预设');
    const draft = {
      ...newDraftFromPreset(preset, 0, []),
      defaultModelId: 'kimi-k2',
    };
    const { calls, restore } = installMockBridge();
    try {
      const outcome = await executeDraftProtocolProbe(draft, 'temp-probe-key');
      expect(outcome.ok).toBe(true);
      expect(calls.probeProviderProtocols.length).toBe(1);
      const sent = calls.probeProviderProtocols[0] as {
        faces?: Array<{ protocol: string; authMode?: string }>;
        modelId?: string;
        apiKey?: string;
        authMode?: string;
      };
      expect(sent.modelId).toBe('kimi-k2');
      expect(sent.apiKey).toBe('temp-probe-key');
      // 不再只传默认面的 authMode='bearer' 污染 A 面。
      expect(sent.authMode).toBeUndefined();
      expect(sent.faces?.find((f) => f.protocol === 'openai-compatible')?.authMode).toBe('bearer');
      expect(sent.faces?.find((f) => f.protocol === 'anthropic')?.authMode).toBe('x-api-key');
    } finally {
      restore();
    }
  });

  it('修改协议、地址、modelsUrl、authMode 或 pathMode 都会触发旧探测结果失效', () => {
    expect(shouldInvalidateProbeOnDraftPatch({ baseUrl: 'https://next.example.com' })).toBe(true);
    expect(shouldInvalidateProbeOnDraftPatch({ modelsUrl: 'https://next.example.com/models' })).toBe(
      true,
    );
    expect(shouldInvalidateProbeOnDraftPatch({ authMode: 'x-api-key' })).toBe(true);
    expect(shouldInvalidateProbeOnDraftPatch({ protocol: 'anthropic' })).toBe(true);
    expect(shouldInvalidateProbeOnDraftPatch({ name: '改个显示名称' })).toBe(false);

    expect(shouldInvalidateProbeOnFacePatch({ baseUrl: 'https://a.example.com' })).toBe(true);
    expect(shouldInvalidateProbeOnFacePatch({ modelsUrl: 'https://a.example.com/models' })).toBe(
      true,
    );
    expect(shouldInvalidateProbeOnFacePatch({ authMode: 'bearer' })).toBe(true);
    expect(shouldInvalidateProbeOnFacePatch({ pathMode: 'as-is' })).toBe(true);
  });

  it('BRAND-01 源码净度门禁：零第三方 SVG 路径、零品牌主色，16 家精确映射原创双字母', () => {
    expect(brandLogoRaw).not.toContain('BRAND_COLORS');
    expect(brandLogoRaw).not.toContain('Simple Icons');
    expect(brandLogoRaw).not.toContain('小米的企业标');
    expect(brandLogoRaw.match(/<path\b/g) ?? []).toHaveLength(1);
    expect(BRAND_BADGE_LABELS).toEqual({
      deepseek: 'DS',
      anthropic: 'AN',
      moonshot: 'KM',
      qianfan: 'QF',
      google: 'GE',
      openai: 'OA',
      xai: 'XA',
      mistral: 'MI',
      openrouter: 'OR',
      zhipu: 'ZP',
      qwen: 'BL',
      ark: 'AR',
      minimax: 'MM',
      xiaomi: 'XM',
      stepfun: 'SF',
      opencode: 'OC',
    });
    const rendered = textOf(renderToString(<BrandLogo brand="moonshot" />));
    expect(rendered).toContain('data-brand-badge="moonshot"');
    expect(rendered).toContain('>KM<');
  });

  it('BRAND-01 防伪装与配置前透明度：自定义中转不认领官方标，表单与详情页如实展示主机/接入类型/凭证种类', () => {
    const previousLocale = getLocale();
    try {
      // 伪装成 DeepSeek 官方的第三方中转域名不得认领官方标，也不得标为官方预设。
      expect(brandOf({
        baseUrl: 'https://deepseek-proxy.example.com/v1',
        name: 'DeepSeek 官方',
        presetId: 'deepseek',
      })).toBe('generic');
      expect(brandOf({
        baseUrl: 'https://api.deepseek.com.evil.example/v1',
        name: 'DeepSeek',
        presetId: 'deepseek',
      })).toBe('generic');
      expect(describeProviderEndpoint({
        baseUrl: 'https://deepseek-proxy.example.com/v1',
        presetId: 'deepseek',
        presetCategory: 'regular-api',
      })).toEqual({
        host: 'deepseek-proxy.example.com',
        accessKind: 'custom-endpoint',
        credentialKind: 'api-key',
        officialBrand: null,
      });

      // 官方域名 + 官方预设认领官方标；订阅预设标出 subscription-key。
      expect(brandOf({
        baseUrl: 'https://api.deepseek.com/anthropic',
        name: '自命名',
        presetId: 'deepseek',
      })).toBe('deepseek');
      expect(describeProviderEndpoint({
        baseUrl: 'https://api.deepseek.com/anthropic',
        presetId: 'deepseek',
        presetCategory: 'regular-api',
      })).toEqual({
        host: 'api.deepseek.com',
        accessKind: 'official-preset',
        credentialKind: 'api-key',
        officialBrand: 'deepseek',
      });
      expect(describeProviderEndpoint({
        baseUrl: 'https://api.kimi.com/coding/v1',
        presetId: 'kimi-code',
        presetCategory: 'subscription',
      })).toEqual({
        host: 'api.kimi.com',
        accessKind: 'official-preset',
        credentialKind: 'subscription-key',
        officialBrand: 'moonshot',
      });
      expect(describeProviderEndpoint({
        baseUrl: 'http://127.0.0.1:11434/v1',
        presetId: 'local-gateway',
        presetCategory: 'local-gateway',
      })).toEqual({
        host: '127.0.0.1:11434',
        accessKind: 'local-gateway',
        credentialKind: 'local-optional',
        officialBrand: null,
      });

      const proxyDraft = {
        ...newCustomDraft([]),
        name: 'DeepSeek 官方',
        presetId: 'deepseek',
        baseUrl: 'https://deepseek-proxy.example.com/v1',
      };
      setActiveLocale('zh-CN');
      const zhHtml = renderForm(proxyDraft);
      expect(zhHtml).toContain('data-testid="provider-endpoint-summary"');
      expect(zhHtml).toContain('deepseek-proxy.example.com');
      expect(zhHtml).toContain('自定义端点');
      expect(zhHtml).not.toContain('官方预设端点');
      expect(zhHtml).toContain('API Key（Bearer）');

      setActiveLocale('en-US');
      const enHtml = renderForm(proxyDraft);
      expect(enHtml).toContain('Target host');
      expect(enHtml).toContain('Custom endpoint');
      expect(enHtml).toContain('API key (Bearer)');

      const provider: ProviderConfigPublic = {
        id: 'proxy-ds',
        name: 'DeepSeek 官方',
        presetId: 'deepseek',
        protocol: 'openai-compatible',
        baseUrl: 'https://deepseek-proxy.example.com/v1',
        defaultModelId: 'model-a',
        models: ['model-a'],
        hasApiKey: true,
        authMode: 'bearer',
        updatedAt: '2026-12-31T00:00:00.000Z',
      };
      setActiveLocale('zh-CN');
      const detailHtml = textOf(renderToString(
        <ProviderDetailPane
          provider={provider}
          isCurrentDefault={false}
          models={[]}
          conn={undefined}
          refreshing={false}
          testing={false}
          deleting={false}
          clearingKey={false}
          manualOnly={false}
          helpUrl={null}
          refreshMessage={null}
          pendingChangeCount={0}
          onReviewRefreshChanges={noop}
          onEdit={noop}
          onTest={noop}
          onDelete={noop}
          onClearKey={noop}
          onSetDefaultProvider={noop}
          onRefreshModels={noop}
          onAddModel={noop}
          onRemoveModel={noop}
          onSetDefaultModel={noop}
          onSetModelProtocol={noop}
          onSaveModelOptions={async () => undefined}
        />,
      ));
      expect(detailHtml).toContain('data-testid="provider-access-kind"');
      expect(detailHtml).toContain('自定义端点');
      expect(detailHtml).toContain('data-brand-badge="generic"');
    } finally {
      setActiveLocale(previousLocale);
    }
  });

  it('P1-05 官方主机白名单严守协议/端口/租户边界，装饰图标绝不覆盖系统端点身份判定', async () => {
    const { isAllowedProviderEndpointUrl } = await import('../../src/shared/provider-identity.js');
    const { listProviderPresets } = await import('../../src/shared/provider-presets.js');
    const { loadReference } = await import('../../src/shared/model-config/reference.js');
    const { catalogBrandOfPreset, officialBrandOfHost, ProviderGroupHeader } = await import(
      '../../src/renderer/src/components/settings/BrandLogo.js'
    );

    // 1. 复现独立复检所有核心反例
    expect(brandOf({ baseUrl: 'https://api.openai.com/v1', presetId: 'openai' })).toBe('openai');
    expect(brandOf({ baseUrl: 'https://API.OPENAI.COM/v1', presetId: 'openai' })).toBe('openai');
    expect(brandOf({ baseUrl: 'https://api.openai.com:443/v1', presetId: 'openai' })).toBe('openai');
    expect(brandOf({ baseUrl: 'https://openai.com.invalid', presetId: 'openai' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://openai.com@relay.invalid', presetId: 'openai' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://example.volces.com', presetId: 'ark' })).toBe('generic');
    expect(brandOf({ baseUrl: 'http://api.openai.com:8080/v1', presetId: 'openai' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://api.openai.com:8443/v1', presetId: 'openai' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://api.openai.com./v1', presetId: 'openai' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://xn--openai-abc.com/v1', presetId: 'openai' })).toBe('generic');
    expect(brandOf({ baseUrl: 'not-a-valid-url', presetId: 'openai', name: 'OpenAI' })).toBe('generic');
    expect(brandOf({ baseUrl: '', presetId: 'openai', name: 'OpenAI' })).toBe('generic');

    // 百炼 Token Plan 与地域 Ark 官方地址可正确识别，而共享云任意子域被拒
    expect(officialBrandOfHost('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('qwen');
    expect(officialBrandOfHost('https://ark.cn-beijing.volces.com/api/v3')).toBe('ark');
    expect(officialBrandOfHost('https://evil.aliyuncs.com/v1')).toBeNull();
    expect(officialBrandOfHost('https://example.volces.com/api/v3')).toBeNull();

    // 2. 与宿主安全校验口径严格一致（不存在宿主拒绝而界面展示官方端点的矛盾）
    for (const bad of [
      'http://api.openai.com:8080/v1',
      'https://openai.com@relay.invalid/v1',
      'https://user:pass@api.openai.com/v1',
      'not-a-url',
    ]) {
      expect(isAllowedProviderEndpointUrl(bad), bad).toBe(false);
      expect(describeProviderEndpoint({ baseUrl: bad, presetId: 'openai' })).toMatchObject({
        accessKind: 'invalid-endpoint',
        officialBrand: null,
      });
    }

    // 非标准端口 HTTPS 不得认定为官方主机
    expect(describeProviderEndpoint({ baseUrl: 'https://api.openai.com:8443/v1', presetId: 'openai' })).toMatchObject({
      host: 'api.openai.com:8443',
      accessKind: 'custom-endpoint',
      officialBrand: null,
    });

    // 3. 预设与参考库全量交叉核对：每个官方预设及全部 19 个参考模板地址都命中各自品牌
    for (const preset of listProviderPresets()) {
      if (preset.category === 'custom' || preset.category === 'local-gateway') continue;
      for (const face of preset.faces) {
        if (!face.baseUrlTemplate) continue;
        expect(officialBrandOfHost(face.baseUrlTemplate), `${preset.id}:${face.baseUrlTemplate}`).not.toBeNull();
      }
      expect(catalogBrandOfPreset(preset.id, preset.faces[0]?.baseUrlTemplate), preset.id).not.toBe('generic');
    }
    const ref = await loadReference();
    for (const pr of ref.providers) {
      if (!pr.baseUrl) continue;
      expect(officialBrandOfHost(pr.baseUrl), `ref:${pr.id}:${pr.baseUrl}`).not.toBeNull();
    }

    // 4. 用户自定义 builtin 图标在自定义端点上仅渲染为装饰图标，不覆盖系统认证身份
    const decorated = textOf(renderToString(
      <ProviderGroupHeader
        provider={{
          name: '中转节点',
          baseUrl: 'https://relay.invalid/v1',
          presetId: 'openai',
          customIcon: { kind: 'builtin', value: 'openai' },
        }}
      />,
    ));
    expect(decorated).toContain('data-icon-source="custom-decorative"');
    expect(decorated).toContain('data-custom-icon="openai"');
    expect(decorated).toContain('data-verified-brand="generic"');
    expect(decorated).not.toContain('data-brand-badge="openai"');
  });

  it('R3-P1-02 原始主机前置校验：拦截非法地域标签、全角混淆与规范化差异，保留合法地域与非 ASCII 路径', async () => {
    const {
      isAllowedProviderEndpointUrl,
      isStrictAsciiDnsHostname,
      officialBrandOfHost,
    } = await import('../../src/shared/provider-identity.js');
    const { getProviderPreset, validatePresetBase } = await import('../../src/shared/provider-presets.js');

    // 1. 精准复现第三轮独立复检全部 3 项反例
    expect(brandOf({ baseUrl: 'https://ark.-.volces.com', presetId: 'ark' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://token-plan.-.maas.aliyuncs.com', presetId: 'bailian-token-plan' })).toBe('generic');
    expect(brandOf({ baseUrl: 'https://ａｐｉ.openai.com', presetId: 'openai' })).toBe('generic');

    // 2. 同类扩展：单连字符、首尾连字符、空标签、超长标签、未核实地域、全角大写、百分号主机、反斜杠、控制字符、尾点、Punycode
    const longLabel = 'a'.repeat(64);
    const mustNotBeOfficial = [
      'https://ark.-.volces.com/api/v3',
      'https://ark.-cn.volces.com/api/v3',
      'https://ark.cn-.volces.com/api/v3',
      'https://ark..volces.com/api/v3',
      `https://ark.${longLabel}.volces.com/api/v3`,
      'https://ark.evil-tenant.volces.com/api/v3',
      'https://token-plan.-.maas.aliyuncs.com/compatible-mode/v1',
      'https://token-plan.-beijing.maas.aliyuncs.com/compatible-mode/v1',
      'https://token-plan.beijing-.maas.aliyuncs.com/compatible-mode/v1',
      'https://token-plan.unverified-region.maas.aliyuncs.com/compatible-mode/v1',
      'https://ａｐｉ.openai.com/v1',
      'https://ＡＰＩ.openai.com/v1',
      'https://%61pi.openai.com/v1',
      'https://api.openai.com./v1',
      'https://api.openai.com:/v1',
      'https://api.openai.com\\@relay.invalid/v1',
      'https://api.openai.com/v1?x=1',
      'https://api.openai.com/v1#frag',
      'https://api.openai.com\t/v1',
      'https://xn--api-xyz.openai.com/v1',
    ];
    for (const url of mustNotBeOfficial) {
      expect(officialBrandOfHost(url), url).toBeNull();
      expect(brandOf({ baseUrl: url, presetId: 'openai', name: 'OpenAI' }), url).toBe('generic');
      expect(describeProviderEndpoint({ baseUrl: url, presetId: 'openai' }).officialBrand, url).toBeNull();
    }

    // 3. 原始 DNS 主机名检查：合法 ASCII 主机放行，全角/连字符边界/超长/Punycode 拒绝
    expect(describeProviderEndpoint({ baseUrl: 'https://ａｐｉ.openai.com/v1', presetId: 'openai' })).toMatchObject({
      host: 'ａｐｉ.openai.com',
      accessKind: 'custom-endpoint',
      officialBrand: null,
    });
    expect(isStrictAsciiDnsHostname('api.openai.com')).toBe(true);
    expect(isStrictAsciiDnsHostname('ark.cn-beijing.volces.com')).toBe(true);
    expect(isStrictAsciiDnsHostname('ａｐｉ.openai.com')).toBe(false);
    expect(isStrictAsciiDnsHostname('ark.-.volces.com')).toBe(false);
    expect(isStrictAsciiDnsHostname('ark.-cn.volces.com')).toBe(false);
    expect(isStrictAsciiDnsHostname('ark.cn-.volces.com')).toBe(false);
    expect(isStrictAsciiDnsHostname('api.openai.com.')).toBe(false);
    expect(isStrictAsciiDnsHostname('xn--bcher-kva.example')).toBe(false);
    expect(isStrictAsciiDnsHostname(`${longLabel}.example.com`)).toBe(false);

    // 4. 正向对照：真实官方地域端点与带非 ASCII 路径的合法官方/自定义地址不受误伤
    expect(officialBrandOfHost('https://ark.cn-beijing.volces.com/api/v3')).toBe('ark');
    expect(officialBrandOfHost('https://ark.cn-shanghai.volces.com/api/v3')).toBe('ark');
    expect(officialBrandOfHost('https://ark.ap-southeast.bytepluses.com/api/v3')).toBe('ark');
    expect(officialBrandOfHost('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('qwen');
    expect(officialBrandOfHost('https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1')).toBe('qwen');
    expect(officialBrandOfHost('https://api.openai.com/v1/测试路径')).toBe('openai');
    expect(isAllowedProviderEndpointUrl('https://relay.example.com/v1/测试路径')).toBe(true);
    expect(isAllowedProviderEndpointUrl('https://api.openai.com\\@relay.invalid/v1')).toBe(false);

    // 5. 预设校验与共享身份真源保持一致，无相互矛盾
    const openaiPreset = getProviderPreset('openai')!;
    for (const url of [
      'https://openai.com@relay.invalid/v1',
      'http://api.openai.com/v1',
      'https://api.openai.com\n/v1',
      'https://api.openai.com\\@relay.invalid/v1',
    ]) {
      expect(isAllowedProviderEndpointUrl(url), url).toBe(false);
      expect(validatePresetBase(openaiPreset, 'openai-responses', url).ok, url).toBe(false);
    }

    // 6. 渲染层模型推理档位解析链同样受 R3-P1-01 跨供应商隔离保护
    const { resolveSupportedEfforts } = await import('../../src/renderer/src/services/model-efforts.js');
    const { loadReference } = await import('../../src/shared/model-config/reference.js');
    const reference = await loadReference();
    expect(
      resolveSupportedEfforts({
        provider: {
          id: 'anthropic',
          name: 'Anthropic',
          protocol: 'openai-responses',
          baseUrl: 'https://api.anthropic.com/v1',
          defaultModelId: 'gpt-6-astra',
          models: ['gpt-6-astra'],
          hasApiKey: true,
          updatedAt: '2026-12-31T00:00:00.000Z',
        },
        modelId: 'gpt-6-astra',
        reference,
        meta: null,
      }),
    ).toBeNull();
  });

  it('R4-P2-01 无效主机名（含单独连字符标签）在共享身份、预设、表单与渲染模型参考全链路一致拒绝，保留旧配置手动参数', async () => {
    const {
      classifyEndpointForModelReference,
      isAllowedProviderEndpointUrl,
      parseProviderEndpoint,
    } = await import('../../src/shared/provider-identity.js');
    const { getProviderPreset, validatePresetBase } = await import('../../src/shared/provider-presets.js');
    const { validateBaseUrl, validateDraft } = await import('../../src/renderer/src/components/settings/ProviderDraft.js');
    const { resolveSupportedEfforts } = await import('../../src/renderer/src/services/model-efforts.js');
    const { loadReference } = await import('../../src/shared/model-config/reference.js');
    const reference = await loadReference();

    const invalidHostUrls = [
      'https://ark.-.volces.com',
      'https://token-plan.-.maas.aliyuncs.com',
      'https://ark.-cn.volces.com/api/v3',
      'https://ark.cn-.volces.com/api/v3',
      'https://ark..volces.com/api/v3',
      'https://bad_host.example.com/v1',
      'https://-/v1',
      'https://例子.-.测试/v1',
      'http://2130706433:11434/v1',
    ];
    const arkPreset = getProviderPreset('ark')!;
    for (const url of invalidHostUrls) {
      expect(parseProviderEndpoint(url), url).toMatchObject({ status: 'invalid', reason: 'invalid-host' });
      expect(isAllowedProviderEndpointUrl(url), url).toBe(false);
      expect(classifyEndpointForModelReference(url).kind, url).toBe('invalid');
      expect(describeProviderEndpoint({ baseUrl: url, presetId: 'ark' }), url).toMatchObject({
        accessKind: 'invalid-endpoint',
        officialBrand: null,
      });
      expect(validateBaseUrl(url).ok, url).toBe(false);
      expect(validatePresetBase(arkPreset, 'openai-compatible', url).ok, url).toBe(false);
    }

    // 表单摘要显式标出非法端点，绝不降级显示自定义端点或官方端点
    const badDraft = { ...newCustomDraft([]), name: 'Bad Ark', presetId: 'ark', baseUrl: 'https://ark.-.volces.com' };
    const prevLocale = getLocale();
    try {
      setActiveLocale('zh-CN');
      const formHtml = renderForm(badDraft);
      expect(formHtml).toContain('地址无效');
      expect(formHtml).not.toContain('自定义端点');
      expect(formHtml).not.toContain('官方主机');
    } finally {
      setActiveLocale(prevLocale);
    }
    expect(validateDraft(badDraft, { keyInput: 'sk-test', keyConfigured: false, requireKey: true }).baseUrl).toBeTruthy();

    // 旧配置恢复：已落盘的非法地址不丢用户手动 modelOptions，修正为合法地址后可通过校验
    const legacyRecord: ProviderConfigPublic = {
      id: 'legacy-bad',
      name: 'Legacy Bad',
      protocol: 'openai-responses',
      baseUrl: 'https://token-plan.-.maas.aliyuncs.com',
      defaultModelId: 'gpt-6-astra',
      models: ['gpt-6-astra'],
      modelOptions: {
        'gpt-6-astra': {
          smart: true,
          overrides: { contextWindow: 88000, reasoningLevels: ['low', 'high'] },
        },
      },
      hasApiKey: true,
      updatedAt: '2026-12-31T00:00:00.000Z',
    };
    const recoveredDraft = fromProviderRecord(legacyRecord);
    expect(recoveredDraft.modelOptions['gpt-6-astra']?.overrides).toEqual({
      contextWindow: 88000,
      reasoningLevels: ['low', 'high'],
    });
    expect(resolveSupportedEfforts({ provider: legacyRecord, modelId: 'gpt-6-astra', reference, meta: null })).toEqual(['low', 'high']);
    expect(resolveSupportedEfforts({
      provider: { ...legacyRecord, modelOptions: {} },
      modelId: 'gpt-6-astra',
      reference,
      meta: null,
    })).toBeNull();
    const fixedDraft = { ...recoveredDraft, baseUrl: 'https://relay.example.com/v1' };
    expect(validateDraft(fixedDraft, { keyInput: '', keyConfigured: true, requireKey: true })).toEqual({});

    // 成对正向：合法 IPv4、IPv6、回环、单段内网、合法国际化域名全部放行
    for (const goodUrl of [
      'https://relay.example.com/v1',
      'https://192.168.1.20:8443/v1',
      'https://[fd00::1]:8443/v1',
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'http://[::1]:11434/v1',
      'https://intranet-gateway/v1',
      'https://例子.测试/v1',
      'https://münchen.example/v1',
    ]) {
      expect(isAllowedProviderEndpointUrl(goodUrl), goodUrl).toBe(true);
      expect(validateBaseUrl(goodUrl).ok, goodUrl).toBe(true);
    }
  });
});
