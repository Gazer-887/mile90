import type { JsonValue, ProviderProtocol } from '../contracts.js';
import { evaluateMapping } from './cel-mapping.js';
import { effectiveModelOption } from './options.js';
import { protocolToModelApiFormat } from './protocol-map.js';
import { loadReference, resolveModelConfig } from './reference.js';
import { assertNoOverlap, mergePatch, protectPatch } from './request.js';
import type { ModelOptionConfig } from './types.js';

/**
 * 推理参数注入解析：仅当用户显式选择档位/输出值且存在生效映射时求值，
 * 产出可合入请求体的 JSON Merge Patch。未选择、未知模型、无映射一律返回 null，
 * 不替用户选档位，也不把能力上限当默认值。映射非法时抛错，不吞成空对象。
 */

export interface ModelOptionInjectionInput {
  modelOptions: Record<string, ModelOptionConfig> | undefined;
  protocol: ProviderProtocol;
  baseUrl: string;
  modelId: string;
  reasoningEffort: string | null | undefined;
  maxOutputTokens?: number | null;
}

export interface ModelOptionInjection {
  patch: Record<string, JsonValue> | null;
  /** 推理映射已注入时，适配器不再叠加临时 reasoning_effort/reasoning 字段。 */
  reasoningInjected: boolean;
}

const NO_INJECTION: ModelOptionInjection = { patch: null, reasoningInjected: false };

export async function resolveModelOptionInjection(
  input: ModelOptionInjectionInput,
): Promise<ModelOptionInjection> {
  const apiFormat = protocolToModelApiFormat(input.protocol);
  if (!apiFormat) {
    return NO_INJECTION;
  }
  const hasReasoning =
    input.reasoningEffort !== undefined && input.reasoningEffort !== null;
  const hasMax =
    input.maxOutputTokens !== undefined && input.maxOutputTokens !== null;
  if (!hasReasoning && !hasMax) {
    return NO_INJECTION;
  }

  const reference = await loadReference();
  const recommendation = resolveModelConfig(reference, {
    modelId: input.modelId,
    baseUrl: input.baseUrl,
    apiFormat,
  });
  const config: ModelOptionConfig = input.modelOptions?.[input.modelId] ?? {
    smart: true,
    overrides: {},
  };
  const reasoningMap = effectiveModelOption(config, recommendation, 'reasoningMap');
  const maxOutputTokensMap = effectiveModelOption(
    config,
    recommendation,
    'maxOutputTokensMap',
  );

  const first =
    hasReasoning && reasoningMap != null
      ? await evaluateMapping(reasoningMap, { reasoningLevel: input.reasoningEffort as string })
      : null;
  const second =
    hasMax && maxOutputTokensMap != null
      ? await evaluateMapping(maxOutputTokensMap, { maxOutputTokens: input.maxOutputTokens as number })
      : null;

  if (first === null && second === null) {
    return NO_INJECTION;
  }
  if (first !== null) {
    protectPatch(first);
  }
  if (second !== null) {
    protectPatch(second);
  }
  if (first !== null && second !== null) {
    assertNoOverlap(first, second);
  }
  let patch: Record<string, JsonValue> = first ?? {};
  if (second !== null) {
    patch = mergePatch(patch, second) as Record<string, JsonValue>;
  }
  return { patch, reasoningInjected: first !== null };
}