import { t } from '../../shared/i18n/index.js';
import type {
  ProviderAuthMode,
  ProviderProtocol,
  ProviderRequestIdentity,
} from '../../shared/contracts.js';
import type { ProbeFaceConfidence } from '../../shared/desktop.js';
import { isSafeGenericProviderUrl, redactSecrets, validateCustomHeaders } from './config.js';
import { buildProviderRequestHeaders, providerRedirectMode, resolveProviderCompletionEndpoint } from './protocol-http.js';
import type { ProviderNetworkRoute, ProxyAwareFetch } from './network-proxy.js';

/**
 * 协议探测：对一个供应商的候选协议面各发一次最小请求，按响应码与响应体判定该面是否可用。
 * 结果只回给调用方，不写库——由用户确认后再落成 faces。
 */
export type ProbeFaceState = 'available' | 'auth-failed' | 'absent' | 'error';

export interface ProbeFaceCandidate {
  protocol: ProviderProtocol;
  baseUrl: string;
  modelsUrl?: string | null;
  authMode?: ProviderAuthMode | null;
  pathMode?: 'versioned' | 'as-is' | null;
}

export interface ProbeFaceResult extends ProbeFaceCandidate {
  state: ProbeFaceState;
  httpStatus: number | null;
  message: string;
  endpoint: string;
  authModeUsed: ProviderAuthMode;
  confidence: ProbeFaceConfidence;
}

/** 占位模型名：端点存在但模型不存在时返回 400/404，仍能证明路由存在。 */
const PROBE_MODEL_PLACEHOLDER = '__probe__';
const MAX_SERVER_SUMMARY_CHARS = 120;

export function minimalCompletionBody(protocol: ProviderProtocol, modelId: string): Record<string, unknown> {
  if (protocol === 'gemini') {
    return { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } };
  }
  if (protocol === 'anthropic') {
    return { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
  }
  if (protocol === 'openai-responses') {
    return { model: modelId, input: 'ping', max_output_tokens: 1, stream: false };
  }
  return {
    model: modelId,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    stream: false,
  };
}

function faceAuthMode(candidate: ProbeFaceCandidate): ProviderAuthMode {
  if (candidate.protocol === 'gemini') return candidate.authMode === 'bearer' ? 'bearer' : 'x-goog-api-key';
  if (candidate.protocol === 'openai-compatible' || candidate.protocol === 'openai-responses') {
    return 'bearer';
  }
  return candidate.authMode === 'bearer' ? 'bearer' : 'x-api-key';
}

function extractErrorSummary(bodyText: string, knownSecrets: readonly string[]): string {
  const trimmed = bodyText.trim();
  if (!trimmed || /<(?:!doctype|html|head|body)\b/i.test(trimmed)) {
    return '';
  }
  let raw = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown } | string;
      message?: unknown;
      msg?: unknown;
      detail?: unknown;
    };
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      raw = parsed.error.trim();
    } else if (
      typeof parsed?.error === 'object' &&
      parsed.error !== null &&
      typeof parsed.error.message === 'string' &&
      parsed.error.message.trim()
    ) {
      raw = parsed.error.message.trim();
    } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
      raw = parsed.message.trim();
    } else if (typeof parsed?.msg === 'string' && parsed.msg.trim()) {
      raw = parsed.msg.trim();
    } else if (typeof parsed?.detail === 'string' && parsed.detail.trim()) {
      raw = parsed.detail.trim();
    }
  } catch {
    // 非 JSON 保持纯文本摘要
  }
  const collapsed = redactSecrets(raw, knownSecrets).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > MAX_SERVER_SUMMARY_CHARS
    ? `${collapsed.slice(0, MAX_SERVER_SUMMARY_CHARS)}…`
    : collapsed;
}

function isModelNotFound404(bodyText: string): boolean {
  if (!bodyText || /<(?:!doctype|html|head|body)\b/i.test(bodyText)) {
    return false;
  }
  const lower = bodyText.toLowerCase();
  return (
    lower.includes('not_found_error') ||
    lower.includes('model_not_found') ||
    /\bunknown[\s_-]+model\b/i.test(bodyText) ||
    /\binvalid[\s_-]+model\b/i.test(bodyText) ||
    /\bno[\s_-]+such[\s_-]+model\b/i.test(bodyText) ||
    /\bmodels\/[^\s]+\s+is\s+not\s+found\b/i.test(bodyText) ||
    /\bmodel\b[^\n]{0,40}\bnot[\s_-]+found\b/i.test(bodyText) ||
    /\bmodel\b[^\n]{0,40}\bdoes\s+not\s+exist\b/i.test(bodyText)
  );
}

function classify(
  status: number,
  bodyText: string,
  options: {
    usingRealModel: boolean;
    authModeUsed: ProviderAuthMode;
    knownSecrets: readonly string[];
  },
): { state: ProbeFaceState; confidence: ProbeFaceConfidence; message: string } {
  if (status >= 200 && status < 300) {
    return {
      state: 'available',
      confidence: 'verified',
      message: options.usingRealModel
        ? t('errors.coreExt.probe.endpointAvailable', { status })
        : t('errors.coreExt.probe.placeholderSucceeded', { status }),
    };
  }
  if (status === 400 || status === 422) {
    return {
      state: 'available',
      confidence: 'route-hint',
      message: options.usingRealModel
        ? t('errors.coreExt.probe.requestMismatch', { status })
        : t('errors.coreExt.probe.placeholderMismatch', { status }),
    };
  }
  if (status === 401 || status === 403) {
    const summary = extractErrorSummary(bodyText, options.knownSecrets);
    return {
      state: 'auth-failed',
      confidence: 'auth-or-permission',
      message:
        t('errors.coreExt.probe.authDenied', { status, auth: options.authModeUsed }) +
        (summary ? t('errors.coreExt.probe.serverReply', { detail: summary }) : '') +
        '）',
    };
  }
  if (status === 404) {
    // 仅当响应体明确命中模型缺失特征时判为路由线索；避免 HTML/通用 404 页因含裸 model 字样误报。
    if (isModelNotFound404(bodyText)) {
      return {
        state: 'available',
        confidence: 'route-hint',
        message: t('errors.coreExt.probe.modelNotFound'),
      };
    }
    return { state: 'absent', confidence: 'absent', message: t('errors.coreExt.probe.endpointNotFound') };
  }
  if (status === 405) {
    return { state: 'absent', confidence: 'absent', message: t('errors.coreExt.probe.methodNotAllowed') };
  }
  if (status === 429) {
    return { state: 'error', confidence: 'rate-limited', message: t('errors.coreExt.probe.rateLimited') };
  }
  return { state: 'error', confidence: 'error', message: t('errors.coreExt.probe.failed', { status }) };
}

export interface ProbeProtocolsInput {
  candidates: readonly (ProbeFaceCandidate & { network?: ProviderNetworkRoute })[];
  apiKey: string;
  requestIdentity: ProviderRequestIdentity;
  modelId?: string;
  trialModelId?: string;
  customHeaders?: Record<string, string>;
  fetchImpl: ProxyAwareFetch;
  signal: AbortSignal;
}

export async function probeProviderProtocols(params: ProbeProtocolsInput): Promise<ProbeFaceResult[]> {
  const trimmedModelId = params.trialModelId?.trim() || params.modelId?.trim() || '';
  const usingRealModel = trimmedModelId.length > 0;
  const modelId = trimmedModelId || PROBE_MODEL_PLACEHOLDER;
  const customHeaders = validateCustomHeaders(params.customHeaders);
  const knownSecrets = [params.apiKey, ...Object.values(customHeaders ?? {})];
  const results: ProbeFaceResult[] = [];
  for (const { network, ...candidate } of params.candidates) {
    if (params.signal.aborted) break;
    const authModeUsed = faceAuthMode(candidate);
    const endpoint = resolveProviderCompletionEndpoint(candidate, modelId);
    const safeEndpoint = redactSecrets(endpoint, knownSecrets);
    if (!isSafeGenericProviderUrl(candidate.baseUrl)) {
      results.push({ ...candidate, authMode: authModeUsed, authModeUsed, state: 'error', httpStatus: null,
        endpoint: safeEndpoint, message: t('errors.coreExt.provider.baseUrlHttps'), confidence: 'error' });
      continue;
    }
    const headers = buildProviderRequestHeaders({
      protocol: candidate.protocol,
      authMode: authModeUsed,
      requestIdentity: params.requestIdentity,
      apiKey: params.apiKey,
      sessionId: null,
      accept: 'application/json',
      contentType: 'application/json',
      customHeaders,
    });
    try {
      const response = await params.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(minimalCompletionBody(candidate.protocol, modelId)),
        redirect: providerRedirectMode(authModeUsed, customHeaders),
        signal: params.signal,
      }, network);
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        bodyText = '';
      }
      const verdict = classify(response.status, bodyText, {
        usingRealModel,
        authModeUsed,
        knownSecrets,
      });
      results.push({
        ...candidate,
        authMode: authModeUsed,
        state: verdict.state,
        httpStatus: response.status,
        message: verdict.message,
        endpoint: safeEndpoint,
        authModeUsed,
        confidence: verdict.confidence,
      });
    } catch (err) {
      if (params.signal.aborted) break;
      results.push({
        ...candidate,
        authMode: authModeUsed,
        state: 'error',
        httpStatus: null,
        message: redactSecrets(
          err instanceof Error ? err.message : String(err),
          knownSecrets,
        ),
        endpoint: safeEndpoint,
        authModeUsed,
        confidence: 'error',
      });
    }
  }
  return results;
}
