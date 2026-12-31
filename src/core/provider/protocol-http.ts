import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import type { ProviderAuthMode,ProviderProtocol,ProviderRequestIdentity } from '../../shared/contracts.js';
import type { ModelMetadata } from '../../shared/desktop.js';
import { geminiContentPath, normalizeBaseURL, resolveApiUrl } from '../../shared/provider-presets.js';
import { CoreError } from '../errors.js';
import { validateCustomHeaders } from './config.js';

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

export function resolveProviderCompletionEndpoint(
  face: { protocol: ProviderProtocol; baseUrl: string; pathMode?: 'versioned' | 'as-is' | null },
  modelId: string,
  stream = false,
): string {
  const suffix = face.protocol === 'gemini' ? geminiContentPath(modelId, stream)
    : face.protocol === 'anthropic' ? '/messages'
      : face.protocol === 'openai-responses' ? '/responses' : '/chat/completions';
  return face.pathMode === 'as-is'
    ? `${normalizeBaseURL(face.baseUrl)}${suffix}`
    : resolveApiUrl(face.baseUrl, suffix, face.protocol);
}

function buildStableOpencodeSessionId(sessionId: string | null): string {
  const seed = sessionId?.trim() || 'probe';
  const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
  return `jsll_${digest}`;
}

export function buildProviderRequestHeaders(params: {
  protocol: ProviderProtocol;
  authMode: ProviderAuthMode;
  requestIdentity: ProviderRequestIdentity;
  apiKey: string;
  sessionId: string | null;
  accept: string;
  contentType?: string;
  customHeaders?: Record<string, string>;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: params.accept,
  };
  if (params.contentType) {
    headers['Content-Type'] = params.contentType;
  }

  // 严禁同时发送 Authorization 与 x-api-key，确保互斥。
  // 没有 Key（本地回环端点）时完全不发鉴权头，避免发出空的 Bearer 凭证。
  if (params.apiKey) {
    if (params.protocol === 'anthropic') {
      headers['anthropic-version'] = DEFAULT_ANTHROPIC_VERSION;
      if (params.authMode === 'bearer') {
        headers.Authorization = `Bearer ${params.apiKey}`;
      } else {
        headers['x-api-key'] = params.apiKey;
      }
    } else if (params.authMode === 'x-goog-api-key') {
      headers['x-goog-api-key'] = params.apiKey;
    } else {
      headers.Authorization = `Bearer ${params.apiKey}`;
    }
  } else if (params.protocol === 'anthropic') {
    headers['anthropic-version'] = DEFAULT_ANTHROPIC_VERSION;
  }

  if (params.requestIdentity === 'opencode-v1') {
    headers['x-opencode-session'] = buildStableOpencodeSessionId(params.sessionId);
  } else if (params.requestIdentity === 'self-ua') {
    headers['User-Agent'] = 'Jiushililu/0.14.0-dev.1';
  }

  const entries = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), [key, value]]));
  for (const [key, value] of Object.entries(validateCustomHeaders(params.customHeaders) ?? {})) {
    entries.set(key.toLowerCase(), [key, value]);
  }
  return Object.fromEntries(entries.values());
}

// fetch 只在跨源重定向时清理 Authorization；x-api-key、x-goog-api-key 与自定义头不在清理名单内，
// 必须拒绝跟随重定向，否则凭证可能被带到攻击者可控的 Location 目标。
export function providerRedirectMode(authMode: ProviderAuthMode, customHeaders?: Record<string, string>): RequestInit['redirect'] {
  return authMode !== 'bearer' || Object.keys(customHeaders ?? {}).length > 0 ? 'error' : undefined;
}

interface SseFrame {
  event: string | null;
  data: string;
}

export function sseFirstFrameTimeoutMs(thinkingMode?: string, reasoningEffort?: string | null): number {
  return thinkingMode === 'enabled' || /^(?:high|xhigh|max)$/i.test(reasoningEffort ?? '') ? 240_000 : 120_000;
}

export async function raceWithAbort<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return operation();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // race 为落败的 promise 保留拒绝处理器，迟到失败不会成为未处理异常。
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    });
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  firstFrameTimeoutMs = 120_000,
): AsyncIterable<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let currentEvent: string | null = null;
  let dataLines: string[] = [];

  const watchdog = new AbortController();
  const cancelReader = () => { void reader.cancel(watchdog.signal.reason).catch(() => undefined); };
  const onAbort = () => watchdog.abort(signal.reason);
  watchdog.signal.addEventListener('abort', cancelReader, { once: true });
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  const timeout = (message: string, displayMessage: () => string) => watchdog.abort(new CoreError('PROVIDER_ERROR', message, {
    displayMessage, recoverable: true, detail: 'stream_idle_timeout',
  }));
  const firstTimer = setTimeout(() => timeout('等待模型首块响应超时', () => t('errors.coreExt.provider.firstFrameTimeout')), firstFrameTimeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let receivedFrame = false;
  const refreshIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => timeout('模型流长时间没有响应', () => t('errors.coreExt.provider.idleTimeout')), 60_000);
  };

  const flushFrame = (): SseFrame | null => {
    if (dataLines.length === 0) {
      currentEvent = null;
      return null;
    }
    receivedFrame = true;
    clearTimeout(firstTimer);
    refreshIdle();
    const frame: SseFrame = {
      event: currentEvent,
      data: dataLines.join('\n'),
    };
    currentEvent = null;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      if (signal.aborted) return;
      watchdog.signal.throwIfAborted();
      const { value, done } = await raceWithAbort(() => reader.read(), watchdog.signal);
      if (signal.aborted) return;
      watchdog.signal.throwIfAborted();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

        if (line === '') {
          const frame = flushFrame();
          if (frame) {
            yield frame;
          }
        } else if (line.startsWith(':')) {
          if (receivedFrame) refreshIdle();
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim() || null;
        } else if (line.startsWith('data:')) {
          const content = line.slice(5);
          dataLines.push(content.startsWith(' ') ? content.slice(1) : content);
        }

        newlineIdx = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const remainingLines = buffer.split(/\r?\n/);
      for (const line of remainingLines) {
        if (line === '') {
          const frame = flushFrame();
          if (frame) {
            yield frame;
          }
        } else if (line.startsWith(':')) {
          if (receivedFrame) refreshIdle();
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim() || null;
        } else if (line.startsWith('data:')) {
          const content = line.slice(5);
          dataLines.push(content.startsWith(' ') ? content.slice(1) : content);
        }
      }
    }

    const tailFrame = flushFrame();
    if (tailFrame) {
      yield tailFrame;
    }
  } catch (error) {
    if (signal.aborted) return;
    watchdog.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(idleTimer);
    signal.removeEventListener('abort', onAbort);
    watchdog.abort();
    reader.releaseLock();
  }
}

export function parseHttpErrorMessage(responseText: string, status: number): string {
  let msg = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(responseText) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      msg = parsed.error.trim();
    } else if (
      typeof parsed?.error === 'object' &&
      parsed.error !== null &&
      typeof parsed.error.message === 'string' &&
      parsed.error.message.trim()
    ) {
      msg = parsed.error.message.trim();
    } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
      msg = parsed.message.trim();
    }
  } catch {
    if (responseText.trim().length > 0 && responseText.trim().length <= 300) {
      msg = responseText.trim();
    }
  }
  return msg;
}

export function readPositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.floor(value);
}

function readStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
  return items.length > 0 ? items : null;
}

/** 思考档位兼容两种上报形态：字符串数组，或 `{ effort }` 对象数组。 */
function readEffortList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.flatMap((entry) => {
    if (typeof entry === 'string') return [entry.trim()];
    if (typeof entry === 'object' && entry !== null) {
      const effort = (entry as Record<string, unknown>).effort;
      if (typeof effort === 'string') return [effort.trim()];
    }
    return [];
  });
  const filtered = items.filter((item) => item.length > 0);
  return filtered.length > 0 ? filtered : null;
}

function readApiPricing(value: unknown): ModelMetadata['pricing'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  const currency = typeof fields.currency === 'string' ? fields.currency.trim().toUpperCase() : undefined;
  if (currency !== undefined && currency !== 'USD' && currency !== 'CNY') return null;
  const rate = (perMillion: unknown, perToken: unknown): number | null => {
    const value = perMillion ?? perToken;
    const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < 0) return null;
    const normalized = perMillion == null ? parsed * 1_000_000 : parsed;
    return Number.isFinite(normalized) ? normalized : null;
  };
  const inputPerMillion = rate(fields.inputPerMillion ?? fields.input_per_million, fields.prompt);
  const cacheHitInputPerMillion = rate(fields.cacheHitInputPerMillion ?? fields.cache_hit_input_per_million, fields.input_cache_read);
  const outputPerMillion = rate(fields.outputPerMillion ?? fields.output_per_million, fields.completion);
  if ([inputPerMillion, cacheHitInputPerMillion, outputPerMillion].every((price) => price === null)) return null;
  return { currency: currency ?? 'USD', inputPerMillion, cacheHitInputPerMillion, outputPerMillion, sourceNote: null };
}

export function parseGenericModelsPayload(
  providerId: string,
  json: unknown,
): ModelMetadata[] {
  let rawItems: unknown[];
  if (Array.isArray(json)) {
    rawItems = json;
  } else if (typeof json === 'object' && json !== null) {
    const obj = json as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      rawItems = obj.data;
    } else if (Array.isArray(obj.models)) {
      rawItems = obj.models;
    } else {
      throw new CoreError('PROVIDER_ERROR', t('errors.coreExt.catalog.missingModelsArray'), {
        recoverable: false,
      });
    }
  } else {
    throw new CoreError('PROVIDER_ERROR', t('errors.coreExt.catalog.invalidModelsShape'), {
      recoverable: false,
    });
  }

  const results: ModelMetadata[] = [];
  const seen = new Set<string>();

  for (const entry of rawItems) {
    if (typeof entry === 'string') {
      const id = entry.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        results.push({
          providerId,
          modelId: id,
          displayName: id,
          contextWindowTokens: null,
          reasoningEfforts: null,
          defaultReasoningEffort: null,
          supportsStreaming: true,
          supportsReasoning: null,
          supportsToolCalling: null,
          notes: null,
        });
      }
      continue;
    }
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const m = entry as Record<string, unknown>;
    if (Array.isArray(m.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) {
      continue;
    }
    const rawId = (
      typeof m.id === 'string'
        ? m.id.trim()
        : typeof m.name === 'string'
          ? m.name.trim()
          : '').replace(/^models\//, '');
    if (!rawId || seen.has(rawId)) {
      continue;
    }
    seen.add(rawId);

    const displayName =
      typeof m.displayName === 'string' && m.displayName.trim()
        ? m.displayName.trim()
        : typeof m.display_name === 'string' && m.display_name.trim()
        ? m.display_name.trim()
        : typeof m.name === 'string' && m.name.trim()
          ? m.name.trim()
          : rawId;

    const contextWindowTokens =
      readPositiveInt(m.context_window) ??
      readPositiveInt(m.context_length) ??
      readPositiveInt(m.max_context_length) ??
      readPositiveInt(m.input_token_limit) ??
      readPositiveInt(m.inputTokenLimit) ??
      readPositiveInt(m.max_input_tokens);

    const effortObj =
      typeof m.effort === 'object' && m.effort !== null
        ? (m.effort as Record<string, unknown>)
        : null;
    const supportedLevels = readStringList(effortObj?.supported_levels);
    // 网关类端点（如 magpie）用 reasoning_levels / supported_reasoning_levels 上报档位。
    const extendedLevels =
      readStringList(m.reasoning_levels) ?? readEffortList(m.supported_reasoning_levels);
    const effectiveLevels = supportedLevels ?? extendedLevels;

    const caps =
      typeof m.api_capabilities === 'object' && m.api_capabilities !== null
        ? (m.api_capabilities as Record<string, unknown>)
        : null;

    const supportedParameters = readStringList(m.supported_parameters) ?? [];
    const supportsReasoning =
      typeof caps?.reasoning === 'boolean'
        ? caps.reasoning
        : typeof m.reasoning === 'boolean'
          ? m.reasoning
          : null;
    const supportsToolCalling =
      typeof caps?.tool_calling === 'boolean'
        ? caps.tool_calling
        : typeof caps?.tools === 'boolean'
          ? caps.tools
          : typeof m.tool_call === 'boolean'
            ? m.tool_call
            : supportedParameters.some((param) => param.toLowerCase() === 'tools')
              ? true
              : null;

    const maxOutputTokens =
      readPositiveInt(m.max_output_tokens) ?? readPositiveInt(m.max_tokens) ??
      readPositiveInt(m.output_token_limit) ?? readPositiveInt(m.outputTokenLimit);
    const notes = maxOutputTokens !== null ? `最大输出 ${maxOutputTokens} tokens` : null;

    // 输入模态：OpenAI 风格用 modalities.input，OpenRouter/Anthropic 风格用
    // architecture.input_modalities。未声明就是 null（未知），界面按「允许但提示」处理。
    const modalitiesObj =
      typeof m.modalities === 'object' && m.modalities !== null
        ? (m.modalities as Record<string, unknown>)
        : null;
    const architectureObj =
      typeof m.architecture === 'object' && m.architecture !== null
        ? (m.architecture as Record<string, unknown>)
        : null;
    const declaredModalities =
      readStringList(modalitiesObj?.input) ??
      readStringList(architectureObj?.input_modalities) ??
      readStringList(m.input_modalities);
    const pricing = readApiPricing(m.pricing);

    results.push({
      providerId,
      modelId: rawId,
      displayName,
      contextWindowTokens,
      reasoningEfforts:
        effectiveLevels && effectiveLevels.length > 0 ? effectiveLevels : null,
      defaultReasoningEffort:
        typeof effortObj?.default_level === 'string'
          ? effortObj.default_level
          : null,
      supportsStreaming: true,
      supportsReasoning,
      supportsToolCalling,
      inputModalities:
        declaredModalities && declaredModalities.length > 0
          ? declaredModalities.map((item) => item.toLowerCase())
          : null,
      notes,
      ...(pricing ? { pricing } : {}),
    });
  }

  return results;
}

const MAX_TRANSPORT_RETRIES = 4;

const MAX_RETRY_AFTER_MS = 60_000;

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) {
      return Number.isSafeInteger(Math.round(sec * 1000)) ? Math.round(sec * 1000) : null;
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.round(dateMs - nowMs));
  }
  return null;
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(resolve, ms);
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    signal?.throwIfAborted();
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

export function isRetryableProviderStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 ||
    status === 503 || status === 504 || status === 529;
}

export function isTransientProviderTransportError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  if (error instanceof CoreError && error.code !== 'PROVIDER_ERROR') return false;
  return [error, ...(error instanceof Error ? [error.cause] : [])].some((cause) => {
    const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
    const text = cause instanceof Error ? `${cause.name} ${cause.message}` : String(cause ?? '');
    return /\b(?:EOF|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|fetch failed)\b/i.test(`${code} ${text}`);
  });
}

export async function fetchWithRateLimitRetry(
  fetchImpl: typeof globalThis.fetch,
  endpoint: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  nowMsFn: () => number,
  routeFallback = false,
  onResponse?: (response: Response, nowMs: number) => void,
): Promise<Response> {
  const limit = routeFallback ? 1 : MAX_TRANSPORT_RETRIES;
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = await fetchImpl(endpoint, init);
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= limit || !isTransientProviderTransportError(error)) throw error;
      await sleepWithAbort(Math.floor(Math.random() * Math.min(MAX_RETRY_AFTER_MS, 1000 * 2 ** attempt)), signal);
      continue;
    }
    onResponse?.(response, nowMsFn());
    if (signal?.aborted) {
      void response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
    }
    if (attempt >= limit || !isRetryableProviderStatus(response.status)) return response;
    const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'), nowMsFn());
    // 路由组只在短等待内重试，长 Retry-After 交给路由组冷却。
    if (routeFallback && retryAfter !== null && retryAfter > 1000) return response;
    void response.body?.cancel().catch(() => undefined);
    const delay = retryAfter ?? Math.floor(Math.random() * Math.min(MAX_RETRY_AFTER_MS, 1000 * 2 ** attempt));
    await sleepWithAbort(Math.min(MAX_RETRY_AFTER_MS, delay), signal);
  }
}
