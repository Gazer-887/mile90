import { t } from '../../shared/i18n/index.js';
import os from 'node:os';
import path from 'node:path';
import type {
  ProviderAuthMode,
  ProviderFacePublic,
  ProviderNetworkSettings,
  ProviderProtocol,
  ProviderRequestIdentity,
} from '../../shared/contracts.js';
import { normalizeBaseURL } from '../../shared/provider-presets.js';
import { isAllowedProviderEndpointUrl } from '../../shared/provider-identity.js';
import { CoreError } from '../errors.js';
import type { StoredProviderConfig } from './types.js';
import { resolveProviderNetwork, type ProviderNetworkRoute } from './network-proxy.js';

export interface ValidatedGenericProviderConfig {
  providerId: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModelId: string;
  authMode: ProviderAuthMode;
  requestIdentity: ProviderRequestIdentity;
  modelsUrl?: string;
  customHeaders?: Record<string, string>;
  /** 端点拼接方式：versioned（默认补 /v1）或 as-is（原样拼后缀）。 */
  pathMode: 'versioned' | 'as-is';
  network: ProviderNetworkRoute;
}

export function providerFaceNetwork(
  config?: ProviderNetworkSettings | null, face?: ProviderNetworkSettings | null,
): ProviderNetworkSettings {
  return resolveProviderNetwork({
    networkMode: face?.networkMode ?? config?.networkMode,
    proxyUrl: face?.proxyUrl === undefined ? config?.proxyUrl : face.proxyUrl,
  });
}

const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade',
  'proxy-authorization', 'te', 'trailer', 'authorization', 'x-api-key', 'x-goog-api-key',
]);

export function validateCustomHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new CoreError('VALIDATION_ERROR', '自定义请求头必须是名称到字符串的映射');
  }
  const entries = Object.entries(headers);
  if (entries.length > 20) throw new CoreError('VALIDATION_ERROR', '自定义请求头最多 20 项');
  const validated = new Map<string, [string, string]>();
  for (const [rawName, value] of entries) {
    const name = rawName.trim();
    if (name.length > 128 || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw new CoreError('VALIDATION_ERROR', '自定义请求头名称无效，须为 1 到 128 个 HTTP 标记字符');
    }
    const normalized = name.toLowerCase();
    if (FORBIDDEN_CUSTOM_HEADERS.has(normalized)) {
      throw new CoreError('VALIDATION_ERROR', `自定义请求头禁止设置 ${name}，认证头由供应商配置生成，传输头由 HTTP 层管理`);
    }
    if (typeof value !== 'string' || value.length > 4096 || /[\r\n]/.test(value) || value.includes('\0')) {
      throw new CoreError('VALIDATION_ERROR', '自定义请求头的值须为最多 4096 字符且不含 CR、LF 或 NUL 的字符串');
    }
    validated.set(normalized, [name, value]);
  }
  return Object.fromEntries(validated.values());
}

/** 本机回环端点：常见于自建代理与本地模型服务，通常不需要 API Key。 */
export function isLocalLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isSafeGenericProviderUrl(raw: string): boolean {
  return isAllowedProviderEndpointUrl(raw);
}

export function validateGenericProviderConfig(
  config: StoredProviderConfig | null,
  requestedProviderId: string,
  overrides: {
    protocol?: ProviderProtocol;
    /** 指定生效协议面（优先于 protocol/模型归属）。 */
    faceProtocol?: ProviderProtocol;
    baseUrl?: string;
    authMode?: ProviderAuthMode | null;
    requestIdentity?: ProviderRequestIdentity | null;
    modelsUrl?: string;
    modelId?: string;
    customHeaders?: Record<string, string>;
  } & ProviderNetworkSettings = {},
): ValidatedGenericProviderConfig {
  const providerId = requestedProviderId.trim();
  const providerNotFound = () => new CoreError('NOT_FOUND', `未找到 ProviderConfig：${providerId}`, {
    displayMessage: () => t('errors.coreExt.provider.notConfigured', { provider: providerId }),
  });
  if (!providerId) {
    throw new CoreError('VALIDATION_ERROR', 'providerId 不能为空', {
      displayMessage: () => t('errors.coreExt.provider.requiredId'),
      recoverable: true,
    });
  }

  const defaultFace: ProviderFacePublic | null = config
    ? (config.faces?.[0] ?? {
        protocol: config.protocol,
        baseUrl: config.baseUrl,
        ...(config.authMode ? { authMode: config.authMode } : {}),
      })
    : null;

  // 目标协议：显式 faceProtocol/protocol（表单探测与测试）> 模型协议归属 > 默认面。
  const modelAssignment =
    config && overrides.modelId ? config.modelProtocols?.[overrides.modelId] : undefined;
  const desiredProtocol =
    overrides.faceProtocol ??
    overrides.protocol ??
    modelAssignment?.defaultProtocol ??
    config?.protocol ??
    defaultFace?.protocol;

  if (!desiredProtocol) {
    throw providerNotFound();
  }
  if (
    desiredProtocol !== 'openai-compatible' &&
    desiredProtocol !== 'openai-responses' &&
    desiredProtocol !== 'anthropic' &&
    desiredProtocol !== 'gemini'
  ) {
    throw new CoreError('UNSUPPORTED', `当前版本或运行时不支持：不支持的供应商协议：${String(desiredProtocol)}`, {
      displayMessage: () => t('errors.coreExt.provider.unsupportedProtocol', { protocol: String(desiredProtocol) }),
    });
  }

  // 兼供面是说明性声明：一样必须已声明，否则报错（避免界面提示不可用的面）。
  if (modelAssignment?.alsoProtocols && modelAssignment.alsoProtocols.length > 0) {
    for (const also of modelAssignment.alsoProtocols) {
      if (!config?.faces?.some((f) => f.protocol === also)) {
        throw new CoreError('VALIDATION_ERROR', `模型 ${overrides.modelId} 声明的兼供面 ${also} 未在供应商 ${providerId} 的 faces 中声明`, {
          displayMessage: () => t('errors.coreExt.provider.undeclaredAlternateFace', { model: String(overrides.modelId), protocol: also, provider: providerId }),
          recoverable: true,
        });
      }
    }
  }

  // 生效面：显式 baseUrl（表单探测/测试）优先；否则在已声明面里找目标协议面。
  let face: ProviderFacePublic;
  if (overrides.baseUrl !== undefined) {
    face = { protocol: desiredProtocol, baseUrl: overrides.baseUrl };
  } else {
    const declared = config?.faces?.find((f) => f.protocol === desiredProtocol);
    if (declared) {
      face = declared;
    } else if (defaultFace && defaultFace.protocol === desiredProtocol) {
      face = defaultFace;
    } else if (config && (modelAssignment !== undefined || (config.faces?.length ?? 0) > 0)) {
      // 模型需要该协议，但供应商没有声明这个面：硬报错并引导补面（绝不静默换面）。
      throw new CoreError(
        'VALIDATION_ERROR',
        `供应商 ${providerId} 未声明 ${desiredProtocol} 协议面` +
          (overrides.modelId ? `（模型 ${overrides.modelId} 需要它）` : '') +
          '；请先在供应商设置中补上该协议面',
        {
          recoverable: true,
          displayMessage: () => {
            const params = { provider: providerId, protocol: desiredProtocol };
            return overrides.modelId
              ? t('errors.coreExt.provider.undeclaredModelFace', { ...params, model: overrides.modelId })
              : t('errors.coreExt.provider.undeclaredFace', params);
          },
        },
      );
    } else if (defaultFace) {
      face = defaultFace;
    } else {
      throw providerNotFound();
    }
  }

  const rawBaseUrl = (face.baseUrl ?? '').trim();
  if (!rawBaseUrl) {
    throw new CoreError('VALIDATION_ERROR', `供应商 ${providerId} 尚未填写接口地址（baseUrl）`, {
      displayMessage: () => t('errors.coreExt.provider.missingBaseUrl', { provider: providerId }),
      recoverable: true,
    });
  }
  if (/\{[^}]*\}/.test(rawBaseUrl)) {
    throw new CoreError('VALIDATION_ERROR', '接口地址含未替换占位符，请填入真实值', {
      displayMessage: () => t('errors.coreExt.provider.baseUrlPlaceholder'),
      recoverable: true,
    });
  }
  if (!isSafeGenericProviderUrl(rawBaseUrl)) {
    throw new CoreError('VALIDATION_ERROR', '接口地址仅允许 https:// 远程端点或本机回环 http://127.0.0.1 / localhost / [::1]（禁止向远程明文 HTTP 发送凭证）', {
      displayMessage: () => t('errors.coreExt.provider.baseUrlHttps'),
      recoverable: true,
    });
  }

  const rawModelsUrl = (overrides.modelsUrl ?? face.modelsUrl ?? '').trim();
  if (rawModelsUrl && !isSafeGenericProviderUrl(rawModelsUrl)) {
    throw new CoreError('VALIDATION_ERROR', 'modelsUrl 仅允许 https:// 远程端点或本机回环 http://127.0.0.1 / localhost / [::1]', {
      displayMessage: () => t('errors.coreExt.provider.modelsUrlHttps'),
      recoverable: true,
    });
  }

  const inheritedAuthMode = defaultFace?.protocol === desiredProtocol ||
    (desiredProtocol === 'anthropic' && config?.authMode === 'bearer') ? config?.authMode : null;
  const rawAuthMode =
    overrides.authMode !== undefined
      ? overrides.authMode
      : (face.authMode ?? inheritedAuthMode ?? null);

  let authMode: ProviderAuthMode;
  if (desiredProtocol === 'openai-compatible' || desiredProtocol === 'openai-responses') {
    if (rawAuthMode !== null && rawAuthMode !== 'bearer') {
      throw new CoreError('VALIDATION_ERROR', `${desiredProtocol} 协议仅支持 Bearer 认证`, {
        displayMessage: () => t('errors.coreExt.provider.bearerRequired', { protocol: desiredProtocol }),
        recoverable: true,
      });
    }
    authMode = 'bearer';
  } else if (desiredProtocol === 'gemini') {
    if (rawAuthMode !== null && rawAuthMode !== 'x-goog-api-key' && rawAuthMode !== 'bearer') {
      throw new CoreError('VALIDATION_ERROR', 'Gemini 仅支持 x-goog-api-key 或 Bearer 认证', { recoverable: true });
    }
    authMode = rawAuthMode ?? 'x-goog-api-key';
  } else {
    if (rawAuthMode !== null && rawAuthMode !== 'x-api-key' && rawAuthMode !== 'bearer') {
      throw new CoreError('VALIDATION_ERROR', 'Anthropic 仅支持 x-api-key 或 Bearer 认证', { recoverable: true });
    }
    authMode = rawAuthMode ?? 'x-api-key';
  }

  const requestIdentity: ProviderRequestIdentity =
    (overrides.requestIdentity !== undefined
      ? overrides.requestIdentity
      : config?.requestIdentity) ?? 'default';

  const defaultModelId =
    overrides.modelId?.trim() || config?.defaultModelId?.trim() || '';
  const customHeaders = validateCustomHeaders(overrides.customHeaders ?? config?.customHeaders);

  return {
    providerId,
    protocol: desiredProtocol,
    baseUrl: normalizeBaseURL(rawBaseUrl),
    defaultModelId,
    authMode,
    requestIdentity,
    ...(rawModelsUrl ? { modelsUrl: rawModelsUrl } : {}),
    ...(customHeaders ? { customHeaders } : {}),
    pathMode: face.pathMode === 'as-is' ? 'as-is' : 'versioned',
    network: { ...providerFaceNetwork(providerFaceNetwork(config, face), overrides), providerId, protocol: desiredProtocol },
  };
}

export function redactSecrets(
  text: string,
  knownSecrets: readonly (string | null | undefined)[] = [],
): string {
  const marker = '[REDACTED]';
  const secrets = new Set(knownSecrets.flatMap((secret) => {
    if (!secret) return [];
    const trimmed = secret.trim();
    return [secret, trimmed, JSON.stringify(secret).slice(1, -1), JSON.stringify(trimmed).slice(1, -1)].filter(Boolean);
  }));
  const knownPattern = [...secrets].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  const sanitized = text
    .replace(/(\b(?:x-goog-api-key|x-api-key|api[_-]?key|authorization)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer[ \t]+)?[^\s,;]+)/gi,
      (_match, name: string, value: string) => {
        if (value.startsWith('"') || value.startsWith("'")) return `${name}${value[0]}${marker}${value[0]}`;
        return `${name}${marker}`;
      })
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, marker)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, `Bearer ${marker}`);
  if (!knownPattern) return sanitized;
  return sanitized.replace(new RegExp(`${escapeRegExp(marker)}|${knownPattern}`, 'g'), marker);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PRESERVE_WORKSPACE_LITERAL_TOOLS = new Set([
  'read_file',
  'search_code',
  'read_tool_output',
]);

/**
 * 判断该工具输出是否必须保留工作区绝对路径字面值，避免模型读回源码后拿 `.` 或 `<USER_HOME>` 回写失败。
 * 凭证脱敏（knownSecrets / API Key）与非工作区用户目录路径脱敏不受此标志影响，始终生效。
 */
export function shouldPreserveWorkspacePaths(toolName?: string | null): boolean {
  return typeof toolName === 'string' && PRESERVE_WORKSPACE_LITERAL_TOOLS.has(toolName);
}

export function sanitizeOutboundText(
  text: string,
  options: {
    workspaceRoot?: string | null;
    knownSecrets?: readonly (string | null | undefined)[];
    preserveWorkspacePaths?: boolean;
  } = {},
): string {
  let sanitized = redactSecrets(text, options.knownSecrets ?? []);

  const root = options.workspaceRoot?.trim();
  const baseRootVariants = root
    ? [...new Set([
        root,
        path.resolve(root),
        path.resolve(root).replace(/\\/g, '/'),
        path.resolve(root).replace(/\//g, '\\'),
      ])]
        .map((variant) => variant.replace(/[\\/]+$/, ''))
        .filter(Boolean)
    : [];
  const rootVariants = [...new Set([
    ...baseRootVariants,
    // 兼容已 JSON.stringify 的历史工具输出（例如 "C:\\Users\\...\\repo"），避免双反斜杠漏保护后被 <USER_HOME> 误伤。
    ...baseRootVariants.map((variant) => variant.replace(/\\/g, '\\\\')),
  ])].sort((a, b) => b.length - a.length);

  const preservedWorkspaceMatches: string[] = [];
  let placeholderPrefix = '__JSLL_WS_LITERAL_';
  if (rootVariants.length > 0 && options.preserveWorkspacePaths) {
    while (sanitized.includes(placeholderPrefix)) {
      placeholderPrefix += 'X';
    }
  }
  if (rootVariants.length > 0) {
    if (options.preserveWorkspacePaths) {
      // 仅对命中当前工作区根（含严格路径边界）的片段做暂存，防止后续 home / <USER_HOME> 脱敏破坏工作区内真实字面路径。
      const pattern = rootVariants.map((variant) => escapeRegExp(variant)).join('|');
      const preserveRegex = new RegExp(`(?<![\\p{L}\\p{N}_.\\\\/])(?:${pattern})(?=$|[\\\\/"'\`\\r\\n])`, process.platform === 'win32' ? 'giu' : 'gu');
      sanitized = sanitized.replace(preserveRegex, (match, offset: number, source: string) => {
        const tail = source.slice(offset + match.length).split(/["'`\r\n]/, 1)[0];
        // 父目录段可能离开工作区，此时连同根路径一起脱敏。
        if (/[\\/]\.\.(?=$|[\\/\s])/.test(tail)) return match;
        const token = `${placeholderPrefix}${preservedWorkspaceMatches.length}__`;
        preservedWorkspaceMatches.push(match);
        return token;
      });
    } else {
      for (const clean of rootVariants) {
        const withSepRegex = new RegExp(`${escapeRegExp(clean)}[\\\\/]+`, 'gi');
        sanitized = sanitized.replace(withSepRegex, '');
        const bareRegex = new RegExp(escapeRegExp(clean), 'gi');
        sanitized = sanitized.replace(bareRegex, '.');
      }
    }
  }

  const home = os.homedir();
  if (home) {
    const homeVariants = new Set([
      home,
      home.replace(/\\/g, '/'),
      home.replace(/\//g, '\\'),
      JSON.stringify(home).slice(1, -1),
    ]);
    for (const hv of homeVariants) {
      const clean = hv.replace(/[\\/]+$/, '');
      if (!clean) continue;
      sanitized = sanitized.replace(new RegExp(escapeRegExp(clean), 'gi'), '~');
    }
  }

  sanitized = sanitized.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, '<USER_HOME>');
  sanitized = sanitized.replace(/\/(?:Users|home)\/[^/\s"']+/g, '<USER_HOME>');

  if (preservedWorkspaceMatches.length > 0) {
    const restoreRegex = new RegExp(`${escapeRegExp(placeholderPrefix)}(\\d+)__`, 'g');
    sanitized = sanitized.replace(restoreRegex, (_full, index) => {
      return preservedWorkspaceMatches[Number(index)] ?? '';
    });
  }
  return sanitized;
}

export function sanitizeOutboundValue(
  value: unknown,
  options: {
    workspaceRoot?: string | null;
    knownSecrets?: readonly (string | null | undefined)[];
    preserveWorkspacePaths?: boolean;
  } = {},
): unknown {
  if (typeof value === 'string') {
    return sanitizeOutboundText(value, options);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeOutboundValue(item, options));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeOutboundValue(v, options);
    }
    return out;
  }
  return value;
}

function extractHttpStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  const record = err as Record<string, unknown>;
  if (typeof record.statusCode === 'number' && Number.isInteger(record.statusCode)) {
    return record.statusCode;
  }
  if (typeof record.status === 'number' && Number.isInteger(record.status)) {
    return record.status;
  }
  return null;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name;
  }
  if (typeof err === 'object' && err !== null) {
    const record = err as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim().length > 0) {
      return record.message;
    }
    if (typeof record.error === 'string' && record.error.trim().length > 0) {
      return record.error;
    }
  }
  return String(err);
}

export function isProviderNetworkFailure(error: unknown): boolean {
  const transport = /\b(?:fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_CONNECTION_(?:REFUSED|RESET|TIMED_OUT|CLOSED|FAILED)|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_CHANGED|ERR_TIMED_OUT|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED)\b|无法连接模型端点/i;
  return [error, error instanceof Error ? error.cause : null].some((item) => {
    const code = typeof item === 'object' && item !== null && 'code' in item ? item.code : null;
    return (typeof code === 'string' && transport.test(code)) || transport.test(extractErrorMessage(item));
  });
}

const DEFAULT_PROVIDER_FAILURE = '模型调用失败';

export function sanitizeProviderError(
  err: unknown,
  knownSecrets: readonly (string | null | undefined)[] = [],
  fallbackMessage = DEFAULT_PROVIDER_FAILURE,
  providerLabel = '',
  fallbackDisplayMessage?: () => string,
  identity?: { providerId?: string | null; modelId?: string | null },
): CoreError {
  const label = providerLabel.trim() || '当前模型供应商';
  const displayLabel = (sentenceStart = false): string => {
    const base = providerLabel.trim() || t('errors.coreExt.provider.genericName');
    return sentenceStart ? base.charAt(0).toUpperCase() + base.slice(1) : base;
  };
  const identityProviderId = identity?.providerId ?? null;
  const identityModelId = identity?.modelId ?? null;
  if (err instanceof CoreError) {
    const safeMsg = redactSecrets(err.message, knownSecrets);
    const safeDetail = err.detail !== null ? redactSecrets(err.detail, knownSecrets) : null;
    if (safeMsg === err.message && safeDetail === err.detail && !(err.displayMessage && knownSecrets.length)) {
      return err;
    }
    const displayMessage = err.displayMessage;
    return new CoreError(err.code, safeMsg, {
      cause: err.cause,
      recoverable: err.recoverable,
      detail: safeDetail,
      retryAfterMs: err.retryAfterMs,
      providerId: err.providerId ?? identityProviderId,
      modelId: err.modelId ?? identityModelId,
      ...(displayMessage ? { displayMessage: () => redactSecrets(displayMessage(), knownSecrets) } : {}),
    });
  }

  if (err instanceof Error && err.name === 'AbortError') {
    return new CoreError('ABORTED', '模型请求已中止', { displayMessage: () => t('errors.coreExt.provider.aborted') });
  }
  const statusCode = extractHttpStatus(err);
  const retryAfterMs = typeof err === 'object' && err !== null && 'retryAfterMs' in err && typeof err.retryAfterMs === 'number'
    ? err.retryAfterMs : null;
  const rawMessage = extractErrorMessage(err);
  const safeMessage = redactSecrets(rawMessage.trim() || fallbackMessage, knownSecrets).trim();
  const displayMessage = fallbackDisplayMessage ?? (fallbackMessage === DEFAULT_PROVIDER_FAILURE
    ? () => t('errors.coreExt.provider.requestFailed')
    : undefined);
  const displayDetail = () => rawMessage.trim() || !displayMessage
    ? safeMessage
    : redactSecrets(displayMessage(), knownSecrets).trim();

  if (statusCode === 401 || statusCode === 403) {
    return new CoreError(
      'PROVIDER_ERROR',
      `${label} 鉴权失败（HTTP ${statusCode}）：请检查 API Key 是否有效、Key 类型（按量/订阅）或认证方式（Bearer / x-api-key）是否匹配`,
      {
        displayMessage: () => t('errors.coreExt.provider.authFailedWithMode', { provider: displayLabel(), status: statusCode }),
        recoverable: false,
        detail: `http_${statusCode}`,
        retryAfterMs,
        providerId: identityProviderId,
        modelId: identityModelId,
      },
    );
  }

  if (statusCode === 400 || statusCode === 404 || statusCode === 422) {
    return new CoreError('PROVIDER_ERROR', `${label} 请求被拒绝（HTTP ${statusCode}）：${safeMessage}`, {
      displayMessage: () => t('errors.coreExt.provider.requestRejectedDetail', { provider: displayLabel(true), status: statusCode, detail: displayDetail() }),
      recoverable: false,
      detail: `http_${statusCode}`,
      providerId: identityProviderId,
      modelId: identityModelId,
    });
  }

  if (statusCode === 402) {
    return new CoreError('PROVIDER_ERROR', `${label} 账户余额不足（HTTP 402）`, {
      displayMessage: () => t('errors.coreExt.provider.insufficientBalance', { provider: displayLabel(true) }),
      recoverable: false,
      detail: 'http_402',
      retryAfterMs,
      providerId: identityProviderId,
      modelId: identityModelId,
    });
  }

  if (statusCode === 429 || (statusCode !== null && statusCode >= 500)) {
    return new CoreError('PROVIDER_ERROR', `${label} 上游服务暂时不可用（HTTP ${statusCode}）：${safeMessage}`, {
      displayMessage: () => t('errors.coreExt.provider.upstreamUnavailable', { provider: displayLabel(true), status: statusCode, detail: displayDetail() }),
      recoverable: true,
      retryAfterMs,
      detail: `http_${statusCode}`,
      providerId: identityProviderId,
      modelId: identityModelId,
    });
  }

  const network = isProviderNetworkFailure(err) || isProviderNetworkFailure(safeMessage);
  return new CoreError('PROVIDER_ERROR', safeMessage, {
    ...(displayMessage ? { displayMessage: displayDetail } : {}),
    recoverable: true,
    retryAfterMs,
    providerId: identityProviderId,
    modelId: identityModelId,
    detail: statusCode !== null ? `http_${statusCode}`
      : network ? 'network' : null,
  });
}
