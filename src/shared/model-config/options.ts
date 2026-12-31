import { plainObject } from './json-safety.js';
import type {
  EffectiveModelOptions,
  ModelCapabilityKey,
  ModelInputModality,
  ModelOptionConfig,
  ModelOptionField,
  ModelOptionOverrides,
  ResolvedModelConfig,
} from './types.js';
import { MODEL_INPUT_MODALITIES, MODEL_OPTION_FIELDS } from './types.js';

/**
 * 模型级配置的生效值语义（与原型一致）：
 * 覆盖按字段「存在性」判定——false、0、空数组与显式 null 都是有效覆盖；
 * 无覆盖时 smart=true 取推荐层，smart=false 只用手动值。
 */

export function defaultModelOptionConfig(): ModelOptionConfig {
  return { smart: true, overrides: {} };
}

export function hasOverride(overrides: ModelOptionOverrides, field: ModelOptionField): boolean {
  return Object.prototype.hasOwnProperty.call(overrides, field);
}

export function effectiveModelOption<K extends ModelOptionField>(
  config: ModelOptionConfig,
  recommendation: ResolvedModelConfig | null | undefined,
  field: K,
): EffectiveModelOptions[K] {
  if (hasOverride(config.overrides, field)) {
    return config.overrides[field] as EffectiveModelOptions[K];
  }
  if (config.smart) {
    return (recommendation?.[field] ?? null) as EffectiveModelOptions[K];
  }
  return null as EffectiveModelOptions[K];
}

export function effectiveModelOptions(
  config: ModelOptionConfig,
  recommendation: ResolvedModelConfig | null | undefined,
): EffectiveModelOptions {
  return Object.fromEntries(
    MODEL_OPTION_FIELDS.map((field) => [field, effectiveModelOption(config, recommendation, field)]),
  ) as unknown as EffectiveModelOptions;
}

/**
 * 关闭智能配置时把当前生效推荐固化为手动值（不丢配置），此后只用手动值。
 * 已有覆盖保持不变；仅补齐无覆盖的字段。
 */
export function freezeRecommendationToManual(
  config: ModelOptionConfig,
  recommendation: ResolvedModelConfig | null | undefined,
): ModelOptionConfig {
  const overrides: ModelOptionOverrides = { ...config.overrides };
  for (const field of MODEL_OPTION_FIELDS) {
    if (!hasOverride(overrides, field)) {
      const value = recommendation?.[field] ?? null;
      if (value !== null) {
        (overrides as Record<string, unknown>)[field] = structuredClone(value);
      }
    }
  }
  return { smart: false, overrides };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
  return `{${entries.join(',')}}`;
}

/**
 * 重新开启智能配置时撤销「与推荐一致」的覆盖（关闭瞬间自动固化的字段，
 * 或与推荐等值的手动值——两者生效后都由推荐层接管，结果不变）；
 * 与推荐不同的覆盖是用户手动意图，保留。按值推导而非会话记录，
 * 编辑器关闭重开后依然成立。
 */
export function unfreezeRecommendation(
  config: ModelOptionConfig,
  recommendation: ResolvedModelConfig | null | undefined,
): ModelOptionConfig {
  const overrides: ModelOptionOverrides = { ...config.overrides };
  for (const field of MODEL_OPTION_FIELDS) {
    if (!hasOverride(overrides, field)) continue;
    const recommended = recommendation?.[field] ?? null;
    if (canonical(overrides[field]) === canonical(recommended)) {
      delete overrides[field];
    }
  }
  return { smart: true, overrides };
}

/** 恢复某字段推荐 = 清除该字段覆盖（不改动其它字段与 smart 开关）。 */
export function clearOverride(
  config: ModelOptionConfig,
  field: ModelOptionField,
): ModelOptionConfig {
  const overrides: ModelOptionOverrides = { ...config.overrides };
  delete overrides[field];
  return { ...config, overrides };
}

/** 恢复全部推荐 = 清空覆盖层（保留 smart 开关现状）。 */
export function clearAllOverrides(config: ModelOptionConfig): ModelOptionConfig {
  return { ...config, overrides: {} };
}

const CAPABILITY_KEYS: readonly ModelCapabilityKey[] = [
  'toolCall',
  'jsonSchemaOutput',
  'nativeWebSearch',
  'midConversationSystem',
];

const MAX_MAP_SOURCE_LENGTH = 16384;

function positiveSafeIntOrNull(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  return undefined;
}

function sanitizeOverrides(raw: Record<string, unknown>): ModelOptionOverrides {
  const overrides: ModelOptionOverrides = {};
  for (const field of ['contextWindow', 'maxOutputTokens'] as const) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const value = positiveSafeIntOrNull(raw[field]);
    if (value !== undefined) overrides[field] = value;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'inputModalities')) {
    const value = raw.inputModalities;
    if (value === null) overrides.inputModalities = null;
    else if (Array.isArray(value)) {
      overrides.inputModalities = value.filter(
        (item): item is ModelInputModality =>
          typeof item === 'string' && MODEL_INPUT_MODALITIES.includes(item as ModelInputModality),
      );
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'capabilities')) {
    const value = raw.capabilities;
    if (value === null) overrides.capabilities = null;
    else if (plainObject(value)) {
      const capabilities: Partial<Record<ModelCapabilityKey, boolean>> = {};
      for (const key of CAPABILITY_KEYS) {
        if (typeof value[key] === 'boolean') capabilities[key] = value[key] as boolean;
      }
      overrides.capabilities = capabilities;
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'reasoningLevels')) {
    const value = raw.reasoningLevels;
    if (value === null) overrides.reasoningLevels = null;
    else if (Array.isArray(value)) {
      const levels = value.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0 && item.length <= 128,
      );
      overrides.reasoningLevels = Array.from(new Set(levels));
    }
  }
  for (const field of ['reasoningMap', 'maxOutputTokensMap'] as const) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const value = raw[field];
    if (value === null) overrides[field] = null;
    else if (typeof value === 'string' && value.length <= MAX_MAP_SOURCE_LENGTH) {
      overrides[field] = value;
    }
  }
  return overrides;
}

/**
 * 存储边界的防御性归一化：只保留结构合法的模型与字段。
 * IPC 边界另有 zod 严格校验负责向用户报错；此处保证落盘数据始终可解析。
 */
export function normalizeModelOptions(
  input: unknown,
): Record<string, ModelOptionConfig> | undefined {
  if (input === undefined || input === null) return undefined;
  if (!plainObject(input)) return undefined;
  const out: Record<string, ModelOptionConfig> = {};
  for (const [key, value] of Object.entries(input)) {
    const modelId = key.trim();
    if (!modelId || modelId.length > 128 || !plainObject(value)) continue;
    const smart = typeof value.smart === 'boolean' ? value.smart : true;
    const overrides = plainObject(value.overrides) ? sanitizeOverrides(value.overrides) : {};
    out[modelId] = { smart, overrides };
  }
  return out;
}