import { t, translate, type TranslationKey } from './i18n/index.js';
import type {
  ProviderAuthMode,
  ProviderProtocol,
  ProviderRequestIdentity,
} from './contracts.js';
import { parseProviderEndpoint } from './provider-identity.js';

export type PresetCategory = 'regular-api' | 'subscription' | 'custom' | 'local-gateway';

/** 快速接入分组的唯一真源：网格与选择器共用标题、顺序与分类，避免两处漂移。 */
export interface PresetGroupSection {
  key: string;
  title: string;
  categories: PresetCategory[];
}

export const PRESET_GROUP_SECTIONS: readonly PresetGroupSection[] = [
  { key: 'regular-api', get title() { return t('settings.providerPreset.group.regular-api'); }, categories: ['regular-api'] },
  { key: 'subscription', get title() { return t('settings.providerPreset.group.subscription'); }, categories: ['subscription'] },
  { key: 'local-gateway', get title() { return t('settings.providerPreset.group.local-gateway'); }, categories: ['local-gateway'] },
  { key: 'custom', get title() { return t('settings.providerPreset.group.custom'); }, categories: ['custom'] },
];
const PRESET_DISPLAY_NAME_KEYS: Readonly<Record<string, `settings.providerPreset.name.${string}` & TranslationKey>> = {
  'kimi-moonshot': 'settings.providerPreset.name.kimi-moonshot',
  'zhipu-glm': 'settings.providerPreset.name.zhipu-glm',
  'bailian': 'settings.providerPreset.name.bailian',
  'qianfan': 'settings.providerPreset.name.qianfan',
  'ark': 'settings.providerPreset.name.ark',
  'minimax': 'settings.providerPreset.name.minimax',
  'xiaomi-mimo-token-plan': 'settings.providerPreset.name.xiaomi-mimo-token-plan',
  'kimi-code': 'settings.providerPreset.name.kimi-code',
  'bailian-token-plan': 'settings.providerPreset.name.bailian-token-plan',
  'step-plan': 'settings.providerPreset.name.step-plan',
  'ark-coding-plan': 'settings.providerPreset.name.ark-coding-plan',
  'qianfan-token-plan': 'settings.providerPreset.name.qianfan-token-plan',
  'custom-openai-compatible': 'settings.providerPreset.name.custom-openai-compatible',
  'custom-anthropic': 'settings.providerPreset.name.custom-anthropic',
  'local-gateway': 'settings.providerPreset.name.local-gateway',
};

export type AuthChoice = 'auto' | ProviderAuthMode;
export type AuthDefault = 'unknown' | ProviderAuthMode;
export type CatalogPolicy = 'fetch-or-manual' | 'manual-only';

export interface PresetProtocolFace {
  authMode?: ProviderAuthMode;
  protocol: ProviderProtocol;
  baseUrlTemplate: string;
  modelsUrl?: string;
  /** 端点拼接方式：versioned（默认，无版本段补 /v1）或 as-is（原样拼后缀）。 */
  pathMode?: 'versioned' | 'as-is';
  notes?: string[];
}

export interface ProviderPreset {
  id: string;
  category: PresetCategory;
  displayName: string;
  faces: PresetProtocolFace[];
  requiredFields: string[];
  requestIdentity: ProviderRequestIdentity;
  authDefault: Partial<Record<ProviderProtocol, AuthDefault>>;
  helpUrl: string;
  /** 官方 API Key 管理页；未核实的预设留空，界面不放假链接。 */
  apiKeyManagementUrl?: string;
  catalogPolicy: CatalogPolicy;
  defaultModelPlaceholder?: string;
  notes?: string[];
}


export function normalizeBaseURL(baseURL: string): string {
  return baseURL.trim().replace(/\/+$/, '');
}

const TRAILING_VERSION_SEGMENT = /\/v\d+[a-z0-9]*$/i;

function hasVersionSegment(base: string): boolean {
  return base
    .replace(/^https?:\/\//i, '')
    .split('/')
    .slice(1)
    .some((seg) => /^v\d+[a-z0-9]*$/i.test(seg));
}

export function resolveApiUrl(baseURL: string, pathSuffix: string, protocol?: ProviderProtocol): string {
  const base = normalizeBaseURL(baseURL);
  const suffix = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;
  if (TRAILING_VERSION_SEGMENT.test(base)) {
    return `${base}${suffix}`;
  }
  if (hasVersionSegment(base)) {
    return `${base}${suffix}`;
  }
  return `${base}/${protocol === 'gemini' ? 'v1beta' : 'v1'}${suffix}`;
}

export function geminiContentPath(modelId: string, stream: boolean): string {
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  // Google 文档以资源名 models/<id> 展示模型；端点路径已自带 /models/，重复前缀会 404。
  const trimmed = modelId.trim();
  const resourceId =
    trimmed.startsWith('models/') && trimmed.length > 'models/'.length
      ? trimmed.slice('models/'.length)
      : trimmed;
  return `/models/${encodeURIComponent(resourceId)}:${method}`;
}

export function resolveModelsEndpointUrl(
  baseURL: string,
  protocol: ProviderProtocol,
  explicitModelsUrl?: string | null,
): string {
  if (explicitModelsUrl && explicitModelsUrl.trim()) {
    return explicitModelsUrl.trim();
  }
  return resolveApiUrl(baseURL, '/models', protocol);
}

const REGULAR_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    category: 'regular-api',
    displayName: 'DeepSeek',
    // DeepSeek 官方不是独立协议，它支持 OpenAI 兼容 / OpenAI Responses / Anthropic
    // 三种标准协议；默认走 Anthropic 面（官方文档最全，模型参考数据与 effort 档位挂在这一面）。
    faces: [
      {
        protocol: 'anthropic',
        baseUrlTemplate: 'https://api.deepseek.com/anthropic',
        modelsUrl: 'https://api.deepseek.com/models',
        get notes() { return [t('settings.providerPreset.note.deepseek.1')]; },
      },
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://api.deepseek.com',
        modelsUrl: 'https://api.deepseek.com/models',
        get notes() { return [t('settings.providerPreset.note.deepseek.2')]; },
      },
      {
        protocol: 'openai-responses',
        baseUrlTemplate: 'https://api.deepseek.com',
        modelsUrl: 'https://api.deepseek.com/models',
        get notes() { return [t('settings.providerPreset.note.deepseek.3')]; },
      },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: {
      'openai-compatible': 'bearer',
      'openai-responses': 'bearer',
      // 官方 A 面同时接受 x-api-key 与 Bearer；用 Bearer 与官方 /models 口径一致。
      anthropic: 'bearer',
    },
    helpUrl: 'https://api-docs.deepseek.com/zh-cn',
    apiKeyManagementUrl: 'https://platform.deepseek.com/api_keys',
    catalogPolicy: 'fetch-or-manual',
    defaultModelPlaceholder: 'deepseek-flash',
  },
  {
    id: 'openai',
    category: 'regular-api',
    displayName: 'OpenAI',
    faces: [
      {
        protocol: 'openai-responses',
        baseUrlTemplate: 'https://api.openai.com/v1',
        get notes() { return [t('settings.providerPreset.note.openai.1')]; },
      },
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.openai.com/v1' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-responses': 'bearer', 'openai-compatible': 'bearer' },
    helpUrl: 'https://platform.openai.com/docs',
    apiKeyManagementUrl: 'https://platform.openai.com/api-keys',
    catalogPolicy: 'fetch-or-manual',
    defaultModelPlaceholder: 'gpt-4o',
  },
  {
    id: 'anthropic',
    category: 'regular-api',
    displayName: 'Anthropic',
    faces: [{ protocol: 'anthropic', baseUrlTemplate: 'https://api.anthropic.com' }],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { anthropic: 'x-api-key' },
    helpUrl: 'https://docs.claude.com/en/api/overview',
    apiKeyManagementUrl: 'https://console.anthropic.com/settings/keys',
    catalogPolicy: 'fetch-or-manual',
    defaultModelPlaceholder: 'claude-sonnet-4-5',
  },
  {
    id: 'google-gemini',
    category: 'regular-api',
    displayName: 'Google Gemini',
    faces: [
      {
        protocol: 'gemini',
        baseUrlTemplate: 'https://generativelanguage.googleapis.com/v1beta',
        authMode: 'x-goog-api-key',
      },
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://generativelanguage.googleapis.com/v1beta/openai',
        authMode: 'bearer',
        get notes() { return [t('settings.providerPreset.note.google-gemini.1')]; },
      },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { gemini: 'x-goog-api-key', 'openai-compatible': 'bearer' },
    helpUrl: 'https://ai.google.dev/gemini-api/docs/openai',
    apiKeyManagementUrl: 'https://aistudio.google.com/apikey',
    catalogPolicy: 'fetch-or-manual',
    defaultModelPlaceholder: 'gemini-2.5-flash',
  },
  {
    id: 'xai',
    category: 'regular-api',
    displayName: 'xAI',
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.x.ai/v1' },
      { protocol: 'openai-responses', baseUrlTemplate: 'https://api.x.ai/v1' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', 'openai-responses': 'bearer' },
    helpUrl: 'https://docs.x.ai/docs/overview',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'mistral',
    category: 'regular-api',
    displayName: 'Mistral',
    faces: [{ protocol: 'openai-compatible', baseUrlTemplate: 'https://api.mistral.ai/v1' }],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer' },
    helpUrl: 'https://docs.mistral.ai/api/',
    apiKeyManagementUrl: 'https://console.mistral.ai/api-keys',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'openrouter',
    category: 'regular-api',
    displayName: 'OpenRouter',
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://openrouter.ai/api/v1' },
      { protocol: 'openai-responses', baseUrlTemplate: 'https://openrouter.ai/api/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://openrouter.ai/api', modelsUrl: 'https://openrouter.ai/api/v1/models' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', 'openai-responses': 'bearer', anthropic: 'bearer' },
    helpUrl: 'https://openrouter.ai/docs/quickstart',
    apiKeyManagementUrl: 'https://openrouter.ai/settings/keys',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'kimi-moonshot',
    category: 'regular-api',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['kimi-moonshot']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.moonshot.cn/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://api.moonshot.cn/anthropic' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'x-api-key' },
    helpUrl: 'https://platform.moonshot.cn/docs/api/chat',
    apiKeyManagementUrl: 'https://platform.moonshot.cn/console/api-keys',
    catalogPolicy: 'fetch-or-manual',
    get notes() { return [t('settings.providerPreset.note.kimi-moonshot.1')]; },
  },
  {
    id: 'zhipu-glm',
    category: 'regular-api',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['zhipu-glm']),
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://open.bigmodel.cn/api/paas/v4',
        get notes() { return [t('settings.providerPreset.note.zhipu-glm.1')]; },
      },
      { protocol: 'anthropic', baseUrlTemplate: 'https://open.bigmodel.cn/api/anthropic' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'bearer' },
    helpUrl: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction',
    apiKeyManagementUrl: 'https://bigmodel.cn/usercenter/apikeys',
    catalogPolicy: 'fetch-or-manual',
    get notes() { return [t('settings.providerPreset.note.zhipu-glm.2')]; },
  },
  {
    id: 'bailian',
    category: 'regular-api',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['bailian']),
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        get notes() { return [t('settings.providerPreset.note.bailian.1')]; },
      },
      { protocol: 'anthropic', baseUrlTemplate: 'https://dashscope.aliyuncs.com/apps/anthropic', modelsUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'bearer' },
    helpUrl: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope',
    apiKeyManagementUrl: 'https://bailian.console.aliyun.com/cn-beijing?tab=model',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'qianfan',
    category: 'regular-api',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['qianfan']),
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://qianfan.baidubce.com/v2',
      },
      { protocol: 'openai-responses', baseUrlTemplate: 'https://qianfan.baidubce.com/v2' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://qianfan.baidubce.com/anthropic' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', 'openai-responses': 'bearer', anthropic: 'bearer' },
    helpUrl: 'https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'ark',
    category: 'regular-api',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['ark']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://ark.cn-beijing.volces.com/api/v3' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://ark.cn-beijing.volces.com/api/compatible' },
      { protocol: 'openai-responses', baseUrlTemplate: 'https://ark.cn-beijing.volces.com/api/v3' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', 'openai-responses': 'bearer', anthropic: 'x-api-key' },
    helpUrl: 'https://ark.volcengine.com/docs',
    apiKeyManagementUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'minimax',
    category: 'regular-api',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['minimax']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.minimax.cn/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://api.minimax.cn/anthropic' },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'bearer' },
    helpUrl: 'https://platform.minimax.io/docs/api-reference/text-openai-api',
    apiKeyManagementUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
    catalogPolicy: 'fetch-or-manual',
    get notes() { return [t('settings.providerPreset.note.minimax.1')]; },
  },
];

const SUBSCRIPTION_PRESETS: ProviderPreset[] = [
  {
    id: 'minimax-m-plan',
    category: 'subscription',
    displayName: 'MiniMax M Plan',
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.minimax.cn/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://api.minimax.cn/anthropic' },
    ],
    requiredFields: [],
    requestIdentity: 'self-ua',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'bearer' },
    helpUrl: 'https://platform.minimax.io/docs/m-plan/other-tools.md',
    catalogPolicy: 'fetch-or-manual',
    get notes() { return [t('settings.providerPreset.note.minimax-m-plan.1')]; },
  },
  {
    id: 'xiaomi-mimo-token-plan',
    category: 'subscription',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['xiaomi-mimo-token-plan']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://token-plan-cn.xiaomimimo.com/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://token-plan-cn.xiaomimimo.com/anthropic' },
    ],
    requiredFields: [],
    requestIdentity: 'self-ua',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://mimo.mi.com/static/docs/tokenplan/integration/tools-overview.md',
    catalogPolicy: 'fetch-or-manual',
    get notes() { return [t('settings.providerPreset.note.xiaomi-mimo-token-plan.1')]; },
  },
  {
    id: 'kimi-code',
    category: 'subscription',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['kimi-code']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.kimi.com/coding/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://api.kimi.com/coding/' },
    ],
    requiredFields: [],
    requestIdentity: 'self-ua',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://www.kimi.com/code/docs/',
    catalogPolicy: 'manual-only',
    get notes() { return [t('settings.providerPreset.note.kimi-code.1')]; },
  },
  {
    id: 'bailian-token-plan',
    category: 'subscription',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['bailian-token-plan']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: '' },
      { protocol: 'anthropic', baseUrlTemplate: '' },
    ],
    requiredFields: ['baseUrl'],
    requestIdentity: 'self-ua',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://help.aliyun.com/zh/model-studio/token-plan-overview',
    catalogPolicy: 'manual-only',
    get notes() { return [t('settings.providerPreset.note.bailian-token-plan.1')]; },
  },
  {
    id: 'step-plan',
    category: 'subscription',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['step-plan']),
    faces: [
      { protocol: 'openai-compatible', baseUrlTemplate: 'https://api.stepfun.com/step_plan/v1' },
      { protocol: 'anthropic', baseUrlTemplate: 'https://api.stepfun.com/step_plan' },
    ],
    requiredFields: [],
    requestIdentity: 'self-ua',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://platform.stepfun.com/docs/zh/step-plan/overview',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'opencode-go',
    category: 'subscription',
    displayName: 'OpenCode Go / Go Plus',
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://opencode.ai/inference/go/openai/v1',
        modelsUrl: 'https://opencode.ai/inference/go/v1/models',
      },
      {
        protocol: 'anthropic',
        baseUrlTemplate: 'https://opencode.ai/inference/go/anthropic',
        modelsUrl: 'https://opencode.ai/inference/go/v1/models',
      },
      { protocol: 'openai-responses', baseUrlTemplate: 'https://opencode.ai/inference/go/openai/v1', modelsUrl: 'https://opencode.ai/inference/go/v1/models' },
    ],
    requiredFields: [],
    requestIdentity: 'opencode-v1',
    authDefault: { 'openai-compatible': 'bearer', 'openai-responses': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://opencode.ai/docs/go/',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'opencode-zen',
    category: 'regular-api',
    displayName: 'OpenCode Zen',
    // 聚合平台样例：同一条目并存多协议面（OpenAI / Responses / Anthropic / Gemini），模型按自身协议调用。
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://opencode.ai/zen/v1',
        modelsUrl: 'https://opencode.ai/zen/v1/models',
        get notes() { return [t('settings.providerPreset.note.opencode-zen.1')]; },
      },
      {
        protocol: 'openai-responses',
        baseUrlTemplate: 'https://opencode.ai/zen/v1',
        modelsUrl: 'https://opencode.ai/zen/v1/models',
        get notes() { return [t('settings.providerPreset.note.opencode-zen.2')]; },
      },
      {
        protocol: 'anthropic',
        baseUrlTemplate: 'https://opencode.ai/zen',
        modelsUrl: 'https://opencode.ai/zen/v1/models',
        get notes() { return [t('settings.providerPreset.note.opencode-zen.3')]; },
      },
      {
        protocol: 'gemini',
        baseUrlTemplate: 'https://opencode.ai/inference/google/v1beta',
        modelsUrl: 'https://opencode.ai/zen/v1/models',
        authMode: 'x-goog-api-key',
      },
    ],
    requiredFields: [],
    requestIdentity: 'opencode-v1',
    authDefault: {
      'openai-compatible': 'bearer',
      'openai-responses': 'bearer',
      anthropic: 'unknown',
      gemini: 'x-goog-api-key',
    },
    helpUrl: 'https://opencode.ai/docs/zen/',
    apiKeyManagementUrl: 'https://opencode.ai/auth',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'ark-coding-plan',
    category: 'subscription',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['ark-coding-plan']),
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://ark.cn-beijing.volces.com/api/coding/v3',
      },
      {
        protocol: 'anthropic',
        baseUrlTemplate: 'https://ark.cn-beijing.volces.com/api/coding',
      },
    ],
    requiredFields: [],
    requestIdentity: 'self-ua',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://ark.volcengine.com/region:cn-beijing/docs/coding-plan-personal-plan-overview.md',
    apiKeyManagementUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    catalogPolicy: 'manual-only',
    get notes() {
      return [
        t('settings.providerPreset.note.ark-coding-plan.1'),
        t('settings.providerPreset.note.ark-coding-plan.2'),
        t('settings.providerPreset.note.ark-coding-plan.3'),
        t('settings.providerPreset.note.ark-coding-plan.4'),
      ];
    },
  },
];

const CUSTOM_AND_LOCAL_PRESETS: ProviderPreset[] = [
  {
    id: 'qianfan-token-plan',
    category: 'subscription',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['qianfan-token-plan']),
    // 仅收录已核实的兼容面与 Anthropic 面；不臆造未证实的 Responses 或 /models 地址。
    faces: [
      {
        protocol: 'openai-compatible',
        baseUrlTemplate: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
      },
      {
        protocol: 'anthropic',
        baseUrlTemplate: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal',
      },
    ],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer', anthropic: 'unknown' },
    helpUrl: 'https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb',
    catalogPolicy: 'fetch-or-manual',
    get notes() {
      return [
        t('settings.providerPreset.note.qianfan-token-plan.1'),
        t('settings.providerPreset.note.qianfan-token-plan.2'),
      ];
    },
  },
  {
    id: 'custom-openai-compatible',
    category: 'custom',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['custom-openai-compatible']),
    faces: [{ protocol: 'openai-compatible', baseUrlTemplate: '' }],
    requiredFields: ['baseUrl'],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer' },
    helpUrl: '',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'custom-anthropic',
    category: 'custom',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['custom-anthropic']),
    faces: [{ protocol: 'anthropic', baseUrlTemplate: '' }],
    requiredFields: ['baseUrl'],
    requestIdentity: 'default',
    authDefault: { anthropic: 'unknown' },
    helpUrl: '',
    catalogPolicy: 'fetch-or-manual',
  },
  {
    id: 'local-gateway',
    category: 'local-gateway',
    displayName: translate('zh-CN', PRESET_DISPLAY_NAME_KEYS['local-gateway']),
    faces: [{ protocol: 'openai-compatible', baseUrlTemplate: 'http://127.0.0.1:11434/v1' }],
    requiredFields: [],
    requestIdentity: 'default',
    authDefault: { 'openai-compatible': 'bearer' },
    helpUrl: '',
    catalogPolicy: 'fetch-or-manual',
  },
];

const ALL_PRESETS: readonly ProviderPreset[] = [
  ...REGULAR_PRESETS,
  ...SUBSCRIPTION_PRESETS,
  ...CUSTOM_AND_LOCAL_PRESETS,
];

export function listProviderPresets(): readonly ProviderPreset[] {
  return ALL_PRESETS;
}

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return ALL_PRESETS.find((p) => p.id === id);
}


/** 供预设目录展示，创建服务商仍使用 preset.displayName 作为默认名称。 */
export function providerPresetDisplayName(preset: Pick<ProviderPreset, 'id' | 'displayName'>): string {
  return Object.hasOwn(PRESET_DISPLAY_NAME_KEYS, preset.id)
    ? t(PRESET_DISPLAY_NAME_KEYS[preset.id])
    : preset.displayName;
}

export function validatePresetBase(
  preset: ProviderPreset,
  protocol: ProviderProtocol,
  baseUrl: string,
): { ok: boolean; reason?: string } {
  const face = preset.faces.find((f) => f.protocol === protocol);
  if (!face) {
    return { ok: false, reason: t('settings.providerPreset.error.missingProtocol', { name: providerPresetDisplayName(preset), protocol }) };
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason:
        preset.category === 'subscription'
          ? t('settings.providerPreset.error.subscriptionBase')
          : t('settings.providerPreset.error.requiredBase'),
    };
  }
  if (/\{[^}]*\}/.test(trimmed)) {
    return { ok: false, reason: t('settings.providerPreset.error.placeholderBase') };
  }
  const parsed = parseProviderEndpoint(trimmed);
  if (parsed.status === 'invalid') {
    if (parsed.reason === 'https-required') {
      return { ok: false, reason: t('settings.providerPreset.error.endpointScheme') };
    }
    return { ok: false, reason: t('settings.providerPreset.error.invalidBase') };
  }
  if (parsed.status !== 'local' && parsed.status !== 'remote') {
    return { ok: false, reason: t('settings.providerPreset.error.invalidBase') };
  }
  return { ok: true };
}

export function resolvePresetAuth(
  preset: ProviderPreset | undefined,
  protocol: ProviderProtocol,
  choice: AuthChoice,
): { ok: boolean; auth?: ProviderAuthMode; reason?: string } {
  if (protocol === 'gemini') {
    if (choice === 'x-api-key') return { ok: false, reason: t('settings.providerPreset.error.geminiAuthOnly') };
    return { ok: true, auth: choice === 'auto' ? 'x-goog-api-key' : choice };
  }
  if (choice === 'x-goog-api-key') return { ok: false, reason: t('settings.providerPreset.error.xGoogApiKeyOnly') };
  if (
    choice === 'x-api-key' &&
    (protocol === 'openai-compatible' || protocol === 'openai-responses')
  ) {
    return { ok: false, reason: t('settings.providerPreset.error.bearerOnly', { protocol }) };
  }
  if (choice === 'bearer' || choice === 'x-api-key') {
    return { ok: true, auth: choice };
  }
  if (!preset) {
    return protocol === 'anthropic'
      ? { ok: false, reason: t('settings.providerPreset.error.anthropicAuth') }
      : { ok: true, auth: 'bearer' };
  }
  const known = preset.authDefault[protocol];
  if (!known || known === 'unknown') {
    return { ok: false, reason: t('settings.providerPreset.error.requiredAuth', { name: providerPresetDisplayName(preset) }) };
  }
  return { ok: true, auth: known };
}
