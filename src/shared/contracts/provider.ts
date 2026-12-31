/**
 * 供应商契约面：协议面、模型协议归属、公开配置、写入与 Key 状态类型。
 * 纯类型模块（不含运行时导出）；既有导入路径由 src/shared/contracts.ts 原样转出。
 */
import type { ModelOptionConfig } from '../model-config/types.js';

/**
 * 供应商协议。DeepSeek 官方不是独立协议——它本身就是
 * OpenAI 兼容 / OpenAI Responses / Anthropic 三种标准协议（见官方文档）。
 */
export type ProviderProtocol =
  | 'openai-compatible'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini';

export type ProviderAuthMode = 'bearer' | 'x-api-key' | 'x-goog-api-key';

export type ProviderCustomIcon = { kind: 'builtin' | 'data-url' | 'favicon'; value: string };

export type ProviderRequestIdentity = 'default' | 'self-ua' | 'opencode-v1';

export interface ProviderNetworkSettings {
  networkMode?: 'global' | 'direct' | 'custom';
  proxyUrl?: string | null;
}

/**
 * 供应商的一个协议面：协议 + 端点（+ 可选模型目录地址 / 认证 / 路径拼接方式）。
 * 同一供应商可并存多个面（如同时支持 OpenAI / Responses / Anthropic / Gemini 的聚合平台）。
 */
export interface ProviderFacePublic extends ProviderNetworkSettings {
  protocol: ProviderProtocol;
  baseUrl: string;
  /** 模型目录地址；缺省按协议推导。 */
  modelsUrl?: string | null;
  /** 面级认证方式；缺省沿用实例默认。 */
  authMode?: ProviderAuthMode | null;
  /**
   * 端点拼接方式：versioned = 无版本段时补 /v1（默认）；
   * as-is = base 原样拼后缀（用于 /zen/messages 这类不补 /v1 的端点）。
   */
  pathMode?: 'versioned' | 'as-is' | null;
}

/**
 * 模型级协议归属。`defaultProtocol` 决定发送走哪个面——必须已在供应商 `faces` 中声明，
 * 否则硬报错并引导补面（绝不静默换面）。`alsoProtocols` 是说明性的「厂商另外也供这些面」，
 * 供界面提示使用；发送不主动切换，也不做协议互译。
 */
export interface ModelProtocolAssignment {
  defaultProtocol: ProviderProtocol;
  alsoProtocols?: ProviderProtocol[];
}

export type ProviderAccountHealthState = 'ready' | 'cooling' | 'probing';

export interface ProviderAccountUsageSummary {
  calls: number;
  completedCalls: number;
  failedCalls: number;
  totalTokens: number;
  lastUsedAt: string | null;
}

export interface ProviderAccountPublic {
  id: string;
  label: string;
  enabled: boolean;
  priority: number;
  hasApiKey: boolean;
  keyFingerprint?: string | null;
  usesLegacySlot: boolean;
  healthState?: ProviderAccountHealthState;
  cooldownUntil?: number | null;
  consecutiveFailures?: number;
  lastFailureReason?: string | null;
  usage?: ProviderAccountUsageSummary;
  updatedAt: string;
}

export interface SaveProviderAccountInput {
  providerId: string;
  accountId?: string;
  label: string;
  enabled?: boolean;
  priority?: number;
  apiKey?: string;
}

export interface DeleteProviderAccountInput {
  providerId: string;
  accountId: string;
}

export interface SetProviderAccountKeyInput extends DeleteProviderAccountInput {
  apiKey: string;
}

export interface ResetProviderAccountCooldownInput {
  providerId: string;
  accountId?: string;
}

export interface ProviderConfigPublic extends ProviderNetworkSettings {
  accounts?: ProviderAccountPublic[];
  id: string;
  name: string;
  /** 默认面协议（faces[0] 的投影，兼容旧读者）。 */
  protocol: ProviderProtocol;
  /** 默认面地址（faces[0] 的投影）。 */
  baseUrl: string;
  /** 并存协议面；至少一个，faces[0] 为默认面。 */
  faces?: ProviderFacePublic[];
  defaultModelId: string;
  authMode?: ProviderAuthMode | null;
  requestIdentity?: ProviderRequestIdentity | null;
  presetId?: string | null;
  models?: string[];
  /** 模型级协议归属：键为模型 ID；缺省用默认面。 */
  modelProtocols?: Record<string, ModelProtocolAssignment>;
  /** 模型级高级配置，键为模型 ID；缺省等价于 smart=true 无覆盖。 */
  modelOptions?: Record<string, ModelOptionConfig>;
  customHeaders?: Record<string, string>;
  customIcon?: ProviderCustomIcon | null;
  hasApiKey: boolean;
  updatedAt: string;
}

export interface SaveProviderConfigInput extends ProviderNetworkSettings {
  createNew?: boolean;
  customHeaders?: Record<string, string>;
  customIcon?: ProviderCustomIcon | null;
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  faces?: ProviderFacePublic[];
  defaultModelId: string;
  authMode?: ProviderAuthMode | null;
  requestIdentity?: ProviderRequestIdentity | null;
  presetId?: string | null;
  models?: string[];
  modelProtocols?: Record<string, ModelProtocolAssignment>;
  modelOptions?: Record<string, ModelOptionConfig>;
}

export interface SetProviderKeyInput {
  providerId: string;
  apiKey: string;
}

export interface ProviderKeyStatus {
  providerId: string;
  hasKey: boolean;
}
