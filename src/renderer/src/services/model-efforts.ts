import type { ProviderConfigPublic } from '@shared/contracts';
import { effectiveModelOption } from '@shared/model-config/options';
import { protocolToModelApiFormat } from '@shared/model-config/protocol-map';
import { resolveModelConfig } from '@shared/model-config/reference';
import type { ModelReference } from '@shared/model-config/types';
import type { ModelMetadata } from '@renderer/types/bridge';
import { effectiveModelFace } from '@renderer/components/settings/ProviderDraft';

/**
 * 输入台推理档位的唯一解析入口（Composer 展示与 App 发送闸门共用）：
 * 模型级手动覆盖 > 端点实时上报 > 公开推荐；均无则 null（不显示滑条）。
 * 端点（如自定义兼容网关）已经明确上报可用档位时以实报为准，避免静态推荐
 * 覆盖上游真实能力；参考数据只在上游未上报时兜底。
 * 直连子模块导入，避免 barrel 把 CEL 引擎带进渲染首屏主包。
 */
export function resolveSupportedEfforts(params: {
  provider: ProviderConfigPublic | null;
  modelId: string | null;
  reference: ModelReference | null;
  meta: ModelMetadata | null;
}): string[] | null {
  const { provider, modelId, reference, meta } = params;
  const endpointLevels = meta?.reasoningEfforts;
  if (provider && modelId) {
    const option = provider.modelOptions?.[modelId];
    const overrideLevels = option?.overrides?.reasoningLevels;
    if (Array.isArray(overrideLevels) && overrideLevels.length >= 2) {
      return overrideLevels;
    }
    // 端点明确否定推理能力时，不拿静态参考伪造档位。
    if (meta?.supportsReasoning === false) {
      return null;
    }
    // 端点只要上报了档位数组（含单档 / 空数组）就视为真值：单档不显示滑条，但不回退参考。
    if (Array.isArray(endpointLevels)) {
      return endpointLevels.length >= 2 ? endpointLevels : null;
    }
    const face = effectiveModelFace(provider, modelId);
    const apiFormat = face ? protocolToModelApiFormat(face.protocol) : null;
    const recommendation =
      apiFormat && reference && face
        ? resolveModelConfig(reference, {
            modelId,
            baseUrl: face.baseUrl,
            apiFormat,
          })
        : null;
    const levels = option
      ? effectiveModelOption(option, recommendation, 'reasoningLevels')
      : (recommendation?.reasoningLevels ?? null);
    if (Array.isArray(levels) && levels.length >= 2) {
      return levels;
    }
  }
  if (meta?.supportsReasoning === false || !Array.isArray(endpointLevels)) {
    return null;
  }
  return endpointLevels.length >= 2 ? endpointLevels : null;
}

/** 端点默认档位仅在其属于生效档位列表时才作为默认选中，避免标签与滑条错位。 */
export function resolveDefaultEffort(
  meta: ModelMetadata | null,
  supportedEfforts: string[] | null,
): string | null {
  const fallback = meta?.defaultReasoningEffort ?? null;
  if (fallback && supportedEfforts?.includes(fallback)) {
    return fallback;
  }
  return null;
}
