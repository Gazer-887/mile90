import { t, translate } from '../i18n/index.js';

import type { JsonValue } from '../contracts.js';
import { geminiContentPath, resolveApiUrl } from '../provider-presets.js';
import { isValidEndpointHostname, parseProviderEndpoint } from '../provider-identity.js';
import { evaluateMapping, jsonValue } from './cel-mapping.js';
import { ModelOptionMapError, plainObject, safeKey, type ModelOptionDiagnostic } from './json-safety.js';
import type { ModelApiFormat, RequestPreview } from './types.js';
import { MODEL_API_FORMATS } from './types.js';

/**
 * 请求预览与映射合入（移植自已验证原型运行库）。
 * 映射结果按 JSON Merge Patch 合入请求体：null 删除、数组替换；
 * 两张映射写入重叠路径报错；请求身份与凭证等控制字段禁止覆盖。
 * 预览全程离线：消息为合成数据，头部仅脱敏占位，不发起网络请求。
 */

const FORMATS: Readonly<Record<ModelApiFormat, { path: string }>> = Object.freeze({
  'openai-chat-completions': { path: '/chat/completions' },
  'openai-responses': { path: '/responses' },
  'anthropic-messages': { path: '/v1/messages' },
  'gemini-generate-content': { path: '/models' },
});

const CONTROL_KEYS = new Set([
  'model', 'messages', 'input', 'stream', 'tools', 'tool_choice', 'functions', 'function_call',
  'system', 'instructions', 'auth', 'authorization', 'headers', 'api_key', 'apikey', 'apiKey',
  'access_token', 'base_url', 'baseUrl', 'url', 'method', 'credentials', 'provider', 'providerOptions',
  'contents', 'systeminstruction', 'toolconfig',
]);

function fail(diagnostic: ModelOptionDiagnostic): never {
  throw new ModelOptionMapError(diagnostic);
}

export function mergePatch(target: unknown, patch: unknown): JsonValue {
  // 与原型一致：非对象补丁也走 JSON 安全校验（bigint 转 number、拒绝不安全值）。
  if (!plainObject(patch)) return jsonValue(patch);
  const result: Record<string, JsonValue> = plainObject(target)
    ? (structuredClone(target) as Record<string, JsonValue>)
    : {};
  for (const [key, value] of Object.entries(patch)) {
    safeKey(key);
    if (value === null) delete result[key];
    else {
      result[key] = plainObject(value)
        ? (mergePatch(result[key], value) as JsonValue)
        : (structuredClone(value) as JsonValue);
    }
  }
  return result;
}

export function mergeModelRequestPatch(
  body: unknown,
  patch: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const merged = mergePatch(body, patch) as Record<string, JsonValue>;
  // 兼容已有映射的其余参数。缓存字段由协议层在合入之后按本轮状态生成。
  for (const key of Object.keys(merged)) {
    const normalized = key.toLowerCase();
    if (normalized === 'cache_control' || normalized === 'prompt_cache_key') delete merged[key];
  }
  return merged;
}

function patchPaths(patch: Record<string, unknown>, prefix: string[] = []): string[][] {
  const paths: string[][] = [];
  for (const [key, value] of Object.entries(patch)) {
    const path = [...prefix, key];
    if (plainObject(value) && Object.keys(value).length) paths.push(...patchPaths(value, path));
    else paths.push(path);
  }
  return paths;
}

export function protectPatch(patch: Record<string, JsonValue>): void {
  for (const key of Object.keys(patch)) {
    if (CONTROL_KEYS.has(key) || CONTROL_KEYS.has(key.toLowerCase())) {
      fail(locale => translate(locale, 'settings.modelConfig.error.controlField', { field: key }));
    }
  }
}

export function assertNoOverlap(first: Record<string, JsonValue>, second: Record<string, JsonValue>): void {
  for (const left of patchPaths(first)) {
    for (const right of patchPaths(second)) {
      const size = Math.min(left.length, right.length);
      if (left.slice(0, size).every((key, index) => key === right[index])) {
        fail(locale => translate(locale, 'settings.modelConfig.error.pathConflict', { left: left.join('/'), right: right.join('/') }));
      }
    }
  }
}

export function requestUrl(apiFormat: ModelApiFormat, baseUrl: string, modelId = ''): string {
  if (!MODEL_API_FORMATS.includes(apiFormat)) fail(locale => translate(locale, 'settings.modelConfig.error.apiFormat', { format: String(apiFormat) }));
  const format = FORMATS[apiFormat];
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    fail(locale => translate(locale, 'settings.modelConfig.error.baseUrl'));
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    fail(locale => translate(locale, 'settings.modelConfig.error.baseUrlCredentials'));
  }
  const classified = parseProviderEndpoint(baseUrl);
  if (
    (classified.status === 'invalid' && classified.reason === 'invalid-host') ||
    !isValidEndpointHostname(url.hostname)
  ) {
    fail(locale => translate(locale, 'settings.modelConfig.error.baseUrl'));
  }
  if (url.search || url.hash) fail(locale => translate(locale, 'settings.modelConfig.error.baseUrlParts'));
  if (apiFormat === 'gemini-generate-content') {
    return resolveApiUrl(url.toString(), geminiContentPath(modelId, true), 'gemini');
  }
  const original = url.pathname.replace(/\/+$/, '');
  url.pathname = original || '/';
  const target = format.path.split('/').filter(Boolean);
  const existing = original.split('/').filter(Boolean);
  // 用最长路径段交集补路由；完整端点和已有 /v1 均不会重复。
  if (
    !original.endsWith(format.path) &&
    !(apiFormat === 'anthropic-messages' && existing.at(-1) === 'messages')
  ) {
    let overlap = Math.min(existing.length, target.length);
    while (overlap && !existing.slice(-overlap).every((part, index) => part === target[index])) {
      overlap--;
    }
    url.pathname = `/${[...existing, ...target.slice(overlap)].join('/')}`;
  }
  return url.toString();
}

export interface BuildRequestPreviewInput {
  apiFormat: ModelApiFormat;
  baseUrl: string;
  modelId: string;
  reasoningLevel?: string | null;
  maxOutputTokens?: number | null;
  reasoningMap?: string | null;
  maxOutputTokensMap?: string | null;
  customHeaders?: Record<string, string>;
}

export async function buildRequestPreview({
  apiFormat,
  baseUrl,
  modelId,
  reasoningLevel,
  maxOutputTokens,
  reasoningMap,
  maxOutputTokensMap,
  customHeaders,
}: BuildRequestPreviewInput): Promise<RequestPreview> {
  if (
    typeof modelId !== 'string' ||
    !modelId.trim() ||
    modelId.length > 256 ||
    // eslint-disable-next-line no-control-regex -- 边界校验：模型 ID 禁止控制字符
    /[\u0000-\u001f]/.test(modelId)
  ) {
    fail(locale => translate(locale, 'settings.modelConfig.error.modelId'));
  }
  const url = requestUrl(apiFormat, baseUrl, modelId);
  if (
    reasoningLevel !== undefined &&
    reasoningLevel !== null &&
    (typeof reasoningLevel !== 'string' || !reasoningLevel)
  ) {
    fail(locale => translate(locale, 'settings.modelConfig.error.reasoningLevel'));
  }
  if (
    maxOutputTokens !== undefined &&
    maxOutputTokens !== null &&
    (typeof maxOutputTokens !== 'number' || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0)
  ) {
    fail(locale => translate(locale, 'settings.modelConfig.error.maxOutputTokens'));
  }
  // 空值表示用户未选择，不能替用户选择档位或把上限当成默认值。
  const hasReasoning = reasoningLevel !== undefined && reasoningLevel !== null;
  const hasMax = maxOutputTokens !== undefined && maxOutputTokens !== null;
  const first =
    hasReasoning && reasoningMap != null
      ? await evaluateMapping(reasoningMap, { reasoningLevel })
      : {};
  const second =
    hasMax && maxOutputTokensMap != null
      ? await evaluateMapping(maxOutputTokensMap, { maxOutputTokens })
      : {};
  protectPatch(first);
  protectPatch(second);
  assertNoOverlap(first, second);
  const previewMessage = t('common.modelConfig.previewMessage');
  const body: Record<string, JsonValue> =
    apiFormat === 'gemini-generate-content'
      ? {
          contents: [{ role: 'user', parts: [{ text: previewMessage }] }],
          ...(hasMax && maxOutputTokensMap == null ? { generationConfig: { maxOutputTokens } } : {}),
        }
      : apiFormat === 'openai-responses'
      ? {
          model: modelId,
          input: [
            {
              role: 'user',
              content: [{ type: 'input_text', text: previewMessage }],
            },
          ],
          stream: false,
        }
      : {
          model: modelId,
          messages: [{ role: 'user', content: previewMessage }],
          stream: false,
        };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiFormat === 'anthropic-messages') {
    headers['x-api-key'] = '<API_KEY_REDACTED>';
    headers['anthropic-version'] = '2023-06-01';
  } else if (apiFormat === 'gemini-generate-content') {
    headers['x-goog-api-key'] = '<API_KEY_REDACTED>';
  } else {
    headers.Authorization = 'Bearer <API_KEY_REDACTED>';
  }
  return {
    url,
    method: 'POST',
    headers: Object.fromEntries([
      ...Object.keys(customHeaders ?? {}).map((name) => [name, '[REDACTED]']),
      ...Object.entries(headers),
    ]),
    body: mergeModelRequestPatch(mergePatch(body, first), second),
  };
}
