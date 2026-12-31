import { t, translate } from '../i18n/index.js';
import {
  classifyEndpointForModelReference,
  officialBrandOfHost,
  type KnownBrandId,
} from '../provider-identity.js';

import referenceData from './model-reference.js';
import type { JsonValue } from '../contracts.js';
import { plainObject, safeKey } from './json-safety.js';
import type {
  ModelApiFormat,
  ModelCapabilities,
  ModelConfigSource,
  ModelInputModality,
  ModelReference,
  ReferenceProviderTemplate,
  ResolvedModelConfig,
} from './types.js';
import { MODEL_API_FORMATS, MODEL_INPUT_MODALITIES } from './types.js';

/**
 * 公开默认配置匹配（移植自已验证原型运行库）。
 * 数据为本机内置公开默认配置（公开文档来源见 model-reference.json 的 sources），
 * 不是联网查询结果；maxOutputTokens 是能力上限，不是默认请求值。
 * 「已核实」要求公开模板明确收录且未被禁用；未知模型不伪造推荐。
 */

const RULE_GROUPS = ['modelRules', 'modelApiRules', 'providerSiteRules', 'templateModelRules'] as const;

/**
 * 各官方品牌真实支持的 ModelApiFormat 列表（与 provider-presets.ts / 官方文档保持一致）。
 * 官方端点使用了该厂商不支持的协议（例如 Anthropic 端点配 openai-responses）时，
 * 严禁落入自定义中转分支误认模型能力。
 */
export const OFFICIAL_BRAND_SUPPORTED_API_FORMATS: Readonly<Record<KnownBrandId, readonly ModelApiFormat[]>> = {
  deepseek: ['anthropic-messages', 'openai-chat-completions', 'openai-responses'],
  openai: ['openai-responses', 'openai-chat-completions'],
  anthropic: ['anthropic-messages'],
  google: ['openai-chat-completions'],
  xai: ['openai-responses', 'openai-chat-completions'],
  mistral: ['openai-chat-completions'],
  openrouter: ['openai-chat-completions', 'openai-responses', 'anthropic-messages'],
  moonshot: ['openai-chat-completions', 'anthropic-messages'],
  zhipu: ['openai-chat-completions', 'anthropic-messages'],
  qwen: ['openai-chat-completions', 'anthropic-messages'],
  qianfan: ['openai-chat-completions', 'openai-responses', 'anthropic-messages'],
  ark: ['openai-chat-completions', 'openai-responses', 'anthropic-messages'],
  minimax: ['openai-chat-completions', 'anthropic-messages'],
  xiaomi: ['openai-chat-completions', 'anthropic-messages'],
  stepfun: ['openai-chat-completions', 'anthropic-messages'],
  opencode: ['openai-chat-completions', 'openai-responses', 'anthropic-messages'],
};

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  // 根路径仅用于 URL 规范化，不给匹配额外制造尾斜杠。
  return url.toString().replace(/\/(?=[?#]|$)/, '');
}

function overlay(target: unknown, patch: unknown): unknown {
  if (!plainObject(patch)) return structuredClone(patch);
  const result: Record<string, unknown> = plainObject(target) ? structuredClone(target) : {};
  for (const [key, value] of Object.entries(patch)) {
    safeKey(key);
    if (value === undefined) continue;
    result[key] = plainObject(value) ? overlay(result[key], value) : structuredClone(value);
  }
  return result;
}

function matchPattern(pattern: unknown, value: string, flags = ''): boolean {
  return (
    typeof pattern === 'string' &&
    typeof value === 'string' &&
    new RegExp(`^(?:${pattern})$`, flags).test(value)
  );
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const MAX_EXACT_EXPANSIONS = 512;

function concatAlternatives(left: string[], right: string[]): string[] | null {
  const out: string[] = [];
  for (const a of left) {
    for (const b of right) {
      if (a.length + b.length === 0) return null;
      out.push(a + b);
      if (out.length > MAX_EXACT_EXPANSIONS) return null;
    }
  }
  return out;
}

/**
 * 把仅由精确字面量、转义点号 `\\.`、交替 `|` 与非捕获分组 `(?:...)` 构成的闭集规则展开为有限字面量集合。
 * 任何字符集、量词、通配点、断言或其他转义一律返回 null（绝不可展开成开放家族）。
 */
export function expandExactModelAlternatives(pattern: unknown): string[] | null {
  if (typeof pattern !== 'string' || !pattern) return null;
  const pat: string = pattern;
  let pos = 0;

  function parseSequence(): string[] | null {
    let acc: string[] = [''];
    while (pos < pat.length) {
      const ch = pat[pos];
      if (ch === '|' || ch === ')') break;
      if (ch === '(') {
        if (pat.slice(pos, pos + 3) !== '(?:') return null;
        pos += 3;
        const inner = parseAlternation(true);
        if (!inner || pat[pos] !== ')') return null;
        pos += 1;
        const next = concatAlternatives(acc, inner);
        if (!next) return null;
        acc = next;
        continue;
      }
      if (ch === '\\') {
        if (pat[pos + 1] !== '.') return null;
        pos += 2;
        const next = concatAlternatives(acc, ['.']);
        if (!next) return null;
        acc = next;
        continue;
      }
      if (!/[A-Za-z0-9_-]/.test(ch)) return null;
      pos += 1;
      const next = concatAlternatives(acc, [ch]);
      if (!next) return null;
      acc = next;
    }
    return acc;
  }

  function parseAlternation(inGroup: boolean): string[] | null {
    let result = parseSequence();
    if (!result) return null;
    while (pat[pos] === '|') {
      pos += 1;
      const branch = parseSequence();
      if (!branch) return null;
      result = result.concat(branch);
      if (result.length > MAX_EXACT_EXPANSIONS) return null;
    }
    if (inGroup) {
      if (pat[pos] !== ')') return null;
      return result;
    }
    if (pos !== pat.length) return null;
    return result;
  }

  const expanded = parseAlternation(false);
  if (!expanded || expanded.some((item) => item.length === 0)) return null;
  return expanded.map((item) => item.toLowerCase());
}

/**
 * 仅允许闭集精确字面量规则（含有限交替如 `a|b` 或 `x-(?:p|q)`）与目标型号精确相等。
 * 开放家族正则（如 `gpt-6.*`、`gpt-6-[a-z0-9-]+`）返回 false，绝不赋予未收录型号已核实身份。
 */
function isExactLiteralModelMatch(pattern: unknown, modelId: string): boolean {
  const expanded = expandExactModelAlternatives(pattern);
  return expanded !== null && expanded.includes(modelId.toLowerCase());
}

function unknownConfig(): ResolvedModelConfig {
  return {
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
}

function metadata(
  config: Record<string, unknown>,
  source: ModelConfigSource,
  ruleId: string | null,
): ResolvedModelConfig {
  const properties = (config.properties ?? {}) as Record<string, unknown>;
  const specs = (config.optionSpecs ?? {}) as Record<string, unknown>;
  const input = properties.inputFormat as Record<string, unknown> | undefined;
  const inputModalities: ModelInputModality[] | null = input
    ? MODEL_INPUT_MODALITIES.filter(
        (kind) => input[`supports${kind[0].toUpperCase()}${kind.slice(1)}`] === true,
      )
    : null;
  const capabilities = Object.fromEntries(
    (
      [
        ['toolCall', 'supportsToolCall'],
        ['jsonSchemaOutput', 'supportsJsonSchemaOutput'],
        ['nativeWebSearch', 'supportsNativeWebSearch'],
        ['midConversationSystem', 'supportsMidConversationSystem'],
      ] as const
    ).map(([key, original]) => [key, properties[original] ?? null]),
  ) as unknown as ModelCapabilities;
  const reasoningSpec = specs.reasoningLevel as { values?: string[]; map?: string } | undefined;
  const maxOutputSpec = specs.maxOutputTokens as { max?: number; map?: string } | undefined;
  return {
    matched: true,
    ruleId,
    contextWindow: (properties.contextWindow as number | undefined) ?? null,
    maxOutputTokens: maxOutputSpec?.max ?? null,
    inputModalities,
    capabilities,
    reasoningLevels: reasoningSpec?.values ?? null,
    reasoningMap: reasoningSpec?.map ?? null,
    maxOutputTokensMap: maxOutputSpec?.map ?? null,
    source,
  };
}

function templateModelIds(provider: ReferenceProviderTemplate | undefined): string[] {
  return (provider?.modelIds ?? provider?.builtinModelIds ?? [])
    .map((item) => (typeof item === 'string' ? item : (item?.modelId ?? item?.id)))
    .filter((id): id is string => Boolean(id));
}

export interface ResolveModelConfigInput {
  modelId: string;
  baseUrl: string;
  apiFormat: ModelApiFormat;
}

export function resolveModelConfig(
  reference: ModelReference | null | undefined,
  { modelId, baseUrl, apiFormat }: Partial<ResolveModelConfigInput> = {},
): ResolvedModelConfig {
  if (
    !reference ||
    typeof modelId !== 'string' ||
    !modelId ||
    modelId.trim() !== modelId ||
    hasControlChar(modelId) ||
    !apiFormat ||
    !MODEL_API_FORMATS.includes(apiFormat)
  ) {
    return unknownConfig();
  }
  let normalized: string;
  try {
    normalized = normalizeBaseUrl(baseUrl ?? '');
  } catch {
    return unknownConfig();
  }
  const endpoint = classifyEndpointForModelReference(baseUrl);
  // 1. 无效、未设置或非规范官方主机（带查询参数、片段、非标准端口或全角规范化混淆）：
  //    保守拒认，绝不落入自定义中转分支。
  if (
    endpoint.kind === 'unset' ||
    endpoint.kind === 'invalid' ||
    endpoint.kind === 'official-noncanonical'
  ) {
    return unknownConfig();
  }
  // 2. 严格官方端点：必须使用该官方品牌真实支持的协议面（例如 Anthropic 端点拒绝 openai-responses）。
  const officialBrand = endpoint.strictOfficialBrand;
  if (
    endpoint.kind === 'official-strict' &&
    officialBrand &&
    !OFFICIAL_BRAND_SUPPORTED_API_FORMATS[officialBrand].includes(apiFormat)
  ) {
    return unknownConfig();
  }

  const providers: ReferenceProviderTemplate[] = [
    ...(reference.providers ?? []),
    ...(reference.rawRules?.templates ?? []),
  ];
  const provider = providers.find(
    (item) =>
      item.baseUrl &&
      item.apiFormat === apiFormat &&
      normalizeBaseUrl(item.baseUrl) === normalized,
  );
  const rules = reference.rawRules;
  if (!rules) {
    const fixture = reference.models?.find(
      (item) =>
        item.modelId.toLowerCase() === modelId.toLowerCase() &&
        item.apiFormat === apiFormat &&
        normalizeBaseUrl(item.baseUrl) === normalized,
    );
    return fixture ? { ...unknownConfig(), ...structuredClone(fixture), matched: true } : unknownConfig();
  }
  const modelIdLower = modelId.toLowerCase();
  const canonicalAlias = reference.aliases
    ? Object.entries(reference.aliases).find(([alias]) => alias.toLowerCase() === modelIdLower)?.[1]
    : undefined;
  const effectiveModelId = canonicalAlias ?? modelId;
  const effectiveLower = effectiveModelId.toLowerCase();

  // 汇总同官方品牌的所有公开模板（覆盖该厂商的兼容协议面、子套餐与区域模板）。
  const brandTemplates = officialBrand
    ? providers.filter((item) => item.baseUrl && officialBrandOfHost(item.baseUrl) === officialBrand)
    : [];
  const brandDocUrls = new Set(
    brandTemplates
      .map((item) => (item.source as { docUrl?: unknown } | undefined)?.docUrl)
      .filter((u): u is string => typeof u === 'string' && u.startsWith('https://')),
  );
  const brandListedLower = new Set(
    brandTemplates.flatMap((item) => templateModelIds(item).map((id) => id.toLowerCase())),
  );

  const listed = templateModelIds(provider);
  const listedLower = new Set(listed.map((id) => id.toLowerCase()));
  const allListedProviders = providers.filter((item) =>
    templateModelIds(item).some((id) => id.toLowerCase() === effectiveLower),
  );
  const isSingleVendorOfficial =
    endpoint.kind === 'official-strict' && officialBrand !== null && !endpoint.isMultiVendorPlatform;

  // 归属判定：
  // - 精确命中自带模型清单的官方模板：只认该模板收录型号；
  // - 单一厂商官方端点（含其合法第二协议面、区域端点或无固定清单的官方模板如 Gemini / Mistral）：
  //   只认该厂商归属型号，绝不落入跨供应商中转放宽分支；
  // - 多厂商聚合平台（OpenRouter / OpenCode / Ark / Qianfan / 百炼 Token Plan）、自定义中转与本地网关：
  //   允许匹配公开库已核实收录的规范型号。
  const listedExact =
    provider && listedLower.size > 0
      ? listedLower.has(effectiveLower)
      : isSingleVendorOfficial
        ? brandListedLower.has(effectiveLower)
        : allListedProviders.length > 0;

  let templateDisabled = false;
  const paths: string[] = [];
  let config: Record<string, unknown> = {};
  let capabilityRules = 0;
  let exactLiteralRule = false;
  let exactLiteralRuleOwnedByBrand = false;
  let exactRuleDocUrl: string | null = null;
  const brandTemplateIds = new Set(
    brandTemplates.map((item) => item.templateId).filter((id): id is string => Boolean(id)),
  );
  for (const group of RULE_GROUPS) {
    for (const [index, rule] of (rules[group] ?? []).entries()) {
      let matches: boolean;
      if (group === 'templateModelRules') {
        const matchesTemplate = provider
          ? rule.templateId === provider.templateId
          : Boolean(rule.templateId && brandTemplateIds.has(rule.templateId));
        matches = Boolean(
          matchesTemplate &&
            typeof rule.modelId === 'string' &&
            rule.modelId.toLowerCase() === effectiveLower,
        );
      } else {
        matches =
          matchPattern(rule.modelMatch, effectiveModelId, 'i') &&
          (!rule.apiTypeMatch || matchPattern(rule.apiTypeMatch, apiFormat)) &&
          (!rule.baseUrlMatch || matchPattern(rule.baseUrlMatch, normalized));
      }
      if (!matches) continue;
      config = overlay(config, rule.config) as Record<string, unknown>;
      paths.push(`mile90.modelConfigRules.${group}[${index}]`);
      // 模板条目只说明收录与启用状态，不声明能力；enabled:false 是可用的否证。
      if (group === 'templateModelRules') {
        if ((rule.config as { enabled?: boolean } | undefined)?.enabled === false) {
          templateDisabled = true;
        }
        continue;
      }
      // 只有真正给出属性或参数规格的规则才算能力依据。
      const ruleConfig = rule.config as Record<string, JsonValue> | undefined;
      if (!plainObject(ruleConfig) || !(ruleConfig.properties || ruleConfig.optionSpecs)) continue;
      capabilityRules++;
      if (isExactLiteralModelMatch(rule.modelMatch, effectiveModelId)) {
        exactLiteralRule = true;
        const ruleDoc = typeof rule.docUrl === 'string' && rule.docUrl.startsWith('https://') ? rule.docUrl : null;
        if (!exactRuleDocUrl && ruleDoc) {
          exactRuleDocUrl = ruleDoc;
        }
        if (ruleDoc && brandDocUrls.has(ruleDoc)) {
          exactLiteralRuleOwnedByBrand = true;
        }
      }
    }
  }
  // 「已核实」仅认可公开模板明确收录的规范型号，或无任何通配符的精确字面量型号规则，
  // 且未被模板禁用；单一厂商官方端点严格隔离跨厂商型号与不兼容协议，绝不借中转分支张冠李戴；
  // 家族正则或版本号通配绝不赋予未知模型已核实状态。
  const ownershipVerified =
    provider && listedLower.size > 0
      ? listedExact
      : isSingleVendorOfficial
        ? listedExact || exactLiteralRuleOwnedByBrand
        : listedExact || exactLiteralRule;
  const verified = capabilityRules > 0 && !templateDisabled && ownershipVerified;
  if (!verified) return unknownConfig();
  const firstSourceRevision = (reference.sources as Array<{ revision?: number }> | undefined)?.[0]
    ?.revision;
  const docOwner =
    (provider && typeof (provider.source as { docUrl?: unknown } | undefined)?.docUrl === 'string'
      ? provider
      : isSingleVendorOfficial
        ? brandTemplates.find(
            (item) => typeof (item.source as { docUrl?: unknown } | undefined)?.docUrl === 'string',
          )
        : allListedProviders.find(
            (item) => typeof (item.source as { docUrl?: unknown } | undefined)?.docUrl === 'string',
          )) ?? null;
  const docUrl =
    (docOwner?.source as { docUrl?: string } | undefined)?.docUrl ?? exactRuleDocUrl ?? null;
  const source: ModelConfigSource = {
    sourceId: 'mile90-public-reference',
    revision: reference.revision ?? firstSourceRevision ?? null,
    modelId: effectiveModelId,
    baseUrl: normalized,
    apiFormat,
    templateId: provider?.templateId ?? null,
    verifiedBy: listedExact ? 'template-listed' : 'exact-rule',
    docUrl,
    rulePaths: paths,
    get note() { return t('common.modelConfig.builtinSourceNote'); },
  };
  return metadata(config, source, paths.at(-1) ?? null);
}

function validateReference(data: unknown): ModelReference {
  if (!plainObject(data)) throw new Error(translate('zh-CN', 'settings.modelConfig.error.referenceObject'));
  const ref = data as unknown as ModelReference;
  if (!Array.isArray(ref.providers) || !Array.isArray(ref.models)) {
    throw new Error(translate('zh-CN', 'settings.modelConfig.error.referenceLists'));
  }
  if (ref.rawRules !== undefined && !plainObject(ref.rawRules)) {
    throw new Error(translate('zh-CN', 'settings.modelConfig.error.referenceRules'));
  }
  return ref;
}

let referencePromise: Promise<ModelReference> | undefined;

/**
 * 随包公开参考数据只加载一次；失败后重置缓存可重试。离线可用，不发起网络请求。
 *
 * 数据以 TS 常量形式随包编译（见 model-reference.ts，由 model-reference.json 生成）。
 * 不用 JSON 模块动态导入——该断言在 Vite dev server 下会以 text/javascript MIME
 * 返回 JSON，触发「Expected a JSON module script」使渲染层整体加载失败；
 * 打包模式恰好能过，所以问题只在开发迭代时暴露。
 */
export function loadReference(): Promise<ModelReference> {
  referencePromise ??= Promise.resolve()
    .then(() => validateReference(referenceData))
    .catch((error: unknown) => {
      referencePromise = undefined;
      throw error;
    });
  return referencePromise;
}
