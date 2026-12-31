import type { JsonValue } from '../contracts.js';

/** 公开模型参考表与请求预览使用的 API 格式。 */
export type ModelApiFormat =
  | 'openai-chat-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'gemini-generate-content';

export const MODEL_API_FORMATS: readonly ModelApiFormat[] = [
  'openai-chat-completions',
  'openai-responses',
  'anthropic-messages',
  'gemini-generate-content',
];

export type ModelInputModality = 'text' | 'image' | 'video' | 'audio' | 'pdf';

export const MODEL_INPUT_MODALITIES: readonly ModelInputModality[] = [
  'text',
  'image',
  'video',
  'audio',
  'pdf',
];

export type ModelCapabilityKey =
  | 'toolCall'
  | 'jsonSchemaOutput'
  | 'nativeWebSearch'
  | 'midConversationSystem';

export interface ModelCapabilities {
  toolCall: boolean | null;
  jsonSchemaOutput: boolean | null;
  nativeWebSearch: boolean | null;
  midConversationSystem: boolean | null;
}

/**
 * 模型级手动覆盖。字段「存在」即覆盖（含显式 null 清空），
 * false、0、空数组都是有效值，不得被真假回退吞掉。
 */
export interface ModelOptionOverrides {
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  inputModalities?: ModelInputModality[] | null;
  capabilities?: Partial<Record<ModelCapabilityKey, boolean>> | null;
  reasoningLevels?: string[] | null;
  reasoningMap?: string | null;
  maxOutputTokensMap?: string | null;
}

export interface ModelOptionConfig {
  /** true 跟随推荐层；false 只用手动值（关闭时由 UI 先把生效推荐固化为覆盖）。 */
  smart: boolean;
  overrides: ModelOptionOverrides;
}

export type ModelOptionField = keyof ModelOptionOverrides;

export const MODEL_OPTION_FIELDS: readonly ModelOptionField[] = [
  'contextWindow',
  'maxOutputTokens',
  'inputModalities',
  'capabilities',
  'reasoningLevels',
  'reasoningMap',
  'maxOutputTokensMap',
];

/** 生效值：覆盖优先；无覆盖时 smart 取推荐，否则 null。capabilities 推荐为全集、覆盖可为子集。 */
export interface EffectiveModelOptions {
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputModalities: ModelInputModality[] | null;
  capabilities: Partial<Record<ModelCapabilityKey, boolean | null>> | null;
  reasoningLevels: string[] | null;
  reasoningMap: string | null;
  maxOutputTokensMap: string | null;
}

export interface ModelConfigSource {
  sourceId: string;
  revision: number | null;
  modelId: string;
  baseUrl: string;
  apiFormat: ModelApiFormat;
  templateId: string | null;
  verifiedBy: 'template-listed' | 'exact-rule';
  docUrl?: string | null;
  rulePaths: string[];
  note: string;
}

/** 公开默认配置匹配结果。matched=false 时其余字段全为 null，不伪造推荐。 */
export interface ResolvedModelConfig {
  matched: boolean;
  ruleId: string | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputModalities: ModelInputModality[] | null;
  capabilities: ModelCapabilities | null;
  reasoningLevels: string[] | null;
  reasoningMap: string | null;
  maxOutputTokensMap: string | null;
  source: ModelConfigSource | null;
}

export interface ReferenceProviderTemplate {
  id?: string;
  templateId?: string;
  baseUrl?: string;
  apiFormat?: string;
  modelIds?: Array<string | { modelId?: string; id?: string }>;
  builtinModelIds?: Array<string | { modelId?: string; id?: string }>;
  keyUrl?: string;
  [key: string]: JsonValue | undefined;
}

export interface ReferenceRule {
  modelMatch?: string;
  apiTypeMatch?: string;
  baseUrlMatch?: string;
  templateId?: string;
  modelId?: string;
  config?: Record<string, JsonValue>;
  /** 可选：该闭集精确型号规则对应的官方能力说明文档 URL（仅 https）。 */
  docUrl?: string;
}

export interface ReferenceRules {
  modelRules?: ReferenceRule[];
  modelApiRules?: ReferenceRule[];
  providerSiteRules?: ReferenceRule[];
  templateModelRules?: ReferenceRule[];
  templates?: ReferenceProviderTemplate[];
}

export interface ReferenceModelFixture extends ResolvedModelConfig {
  modelId: string;
  baseUrl: string;
  apiFormat: ModelApiFormat;
  defaults?: { reasoningLevel: string | null; maxOutputTokens: number | null };
}

export interface ModelReference {
  schemaVersion: number;
  revision: number | null;
  sources: JsonValue;
  apiFormats?: JsonValue;
  /** 可选：经人工核实的官方别名到规范型号 ID 的精确映射（禁止通配符）。 */
  aliases?: Record<string, string>;
  providers: ReferenceProviderTemplate[];
  models: ReferenceModelFixture[];
  rawRules?: ReferenceRules;
  semantics?: JsonValue;
}

export interface RequestPreview {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: Record<string, JsonValue>;
}
