import { t } from '../../shared/i18n/index.js';
import { plainObject } from '../../shared/model-config/json-safety.js';
import type { ProviderAuthMode,ProviderFacePublic,ProviderProtocol,ProviderRequestIdentity } from '../../shared/contracts.js';
import type {
ModelMetadata,
ProbeProviderProtocolsInput,
ProbeProviderProtocolsResult,
TestProviderConnectionResult,
} from '../../shared/desktop.js';
import {
hasOverride,
loadReference,
protocolToModelApiFormat,
resolveModelConfig,
type ModelOptionConfig,
} from '../../shared/model-config/index.js';
import { getProviderPreset,resolveModelsEndpointUrl,type AuthDefault } from '../../shared/provider-presets.js';
import { CoreError,isCoreError,validationError } from '../errors.js';
import type { CredentialPort } from '../ports.js';
import { isLocalLoopbackUrl,providerFaceNetwork,redactSecrets,sanitizeProviderError,validateCustomHeaders,validateGenericProviderConfig } from './config.js';
import type { ProxyAwareFetch } from './network-proxy.js';
import type { ProviderNetworkSettings } from '../../shared/contracts/provider.js';
import { minimalCompletionBody,probeProviderProtocols,type ProbeFaceCandidate } from './probe.js';
import { DEEPSEEK_DEFAULT_LIST_MODELS_TIMEOUT_MS,type NetworkAuthorizer,type StoredProviderConfig } from './types.js';
import {
buildProviderRequestHeaders,
parseHttpErrorMessage,
readPositiveInt,
parseGenericModelsPayload,
providerRedirectMode,
resolveProviderCompletionEndpoint,
} from './protocol-http.js';

export interface GenericListModelsOptions extends ProviderNetworkSettings {
  sessionId?: string | null;
  providerId: string;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  authMode?: ProviderAuthMode | null;
  requestIdentity?: ProviderRequestIdentity | null;
  modelsUrl?: string;
  /** 未保存草稿的临时 API Key（优先使用，不写入凭证库）。 */
  apiKey?: string;
  customHeaders?: Record<string, string>;
  /** 草稿拉取时传 false，跳过写入本地模型缓存。 */
  persistCache?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface GenericTestConnectionInput extends ProviderNetworkSettings {
  providerId: string;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  modelId?: string;
  authMode?: ProviderAuthMode | null;
  requestIdentity?: ProviderRequestIdentity | null;
  modelsUrl?: string;
  /** 未保存草稿的临时 API Key（优先使用，不写入凭证库）。 */
  apiKey?: string;
  customHeaders?: Record<string, string>;
  /** 草稿测试时传 false，跳过写入本地模型缓存。 */
  persistCache?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ModelCatalogSource {
  getProviderConfig(providerId: string): Promise<StoredProviderConfig | null>;
  credentials: CredentialPort;
  authorizeNetwork: NetworkAuthorizer;
  fetchImpl: ProxyAwareFetch;
}

export type GenericProbeProtocolsInput = ProbeProviderProtocolsInput & { signal?: AbortSignal };

export async function listModels(
  source: ModelCatalogSource,
  cache: (providerId: string, models: ModelMetadata[], persist: boolean) => void,
  options: GenericListModelsOptions,
): Promise<ModelMetadata[]> {
  const providerId = options.providerId.trim();
  const storedConfig = await source.getProviderConfig(providerId);
  const validated = validateGenericProviderConfig(storedConfig, providerId, {
    protocol: options.protocol,
    baseUrl: options.baseUrl,
    authMode: options.authMode,
    requestIdentity: options.requestIdentity,
    modelsUrl: options.modelsUrl,
    customHeaders: options.customHeaders,
    networkMode: options.networkMode,
    proxyUrl: options.proxyUrl,
  });

  const apiKey =
    options.apiKey?.trim() ||
    ((await source.credentials.getKey(providerId))?.trim() ?? '');
  const knownSecrets = [apiKey, ...Object.values(validated.customHeaders ?? {})];
  // 本地回环端点可以没有 Key；远程端点没有 Key 时直接给出可读原因。
  if (!apiKey && !isLocalLoopbackUrl(validated.baseUrl)) {
    throw validationError(t('errors.coreExt.catalog.missingKey', { provider: providerId }));
  }

  const modelsEndpoint = resolveModelsEndpointUrl(
    validated.baseUrl,
    validated.protocol,
    validated.modelsUrl,
  );

  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEEPSEEK_DEFAULT_LIST_MODELS_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  if (signal.aborted) {
    throw new CoreError('ABORTED', t('errors.coreExt.catalog.fetchCancelled'), { recoverable: true });
  }

  await source.authorizeNetwork(
    {
      sessionId: options.sessionId ?? null,
      turnId: null,
      callId: null,
      providerId,
      modelId: '',
      endpoint: modelsEndpoint,
      faceBaseUrl: validated.baseUrl,
      operation: 'listModels',
      sendsExternalModelData: false,
      messageCount: 0,
      workspaceRoot: '',
      summary: t('errors.coreExt.catalog.fetchApprovalSummary', { provider: providerId, endpoint: modelsEndpoint }),
      consequence:
        t('errors.coreExt.catalog.fetchApprovalConsequence'),
    },
    signal,
  );

  const headers = buildProviderRequestHeaders({
    protocol: validated.protocol,
    authMode: validated.authMode,
    requestIdentity: validated.requestIdentity,
    apiKey,
    sessionId: options.sessionId ?? null,
    accept: 'application/json',
    customHeaders: validated.customHeaders,
  });

  let response: Response;
  try {
    response = await source.fetchImpl(modelsEndpoint, {
      method: 'GET',
      headers,
      redirect: providerRedirectMode(validated.authMode, validated.customHeaders),
      signal,
    }, validated.network);
  } catch (err) {
    if (signal.aborted) {
      throw new CoreError('ABORTED', t('errors.coreExt.catalog.fetchCancelled'), { recoverable: true });
    }
    throw sanitizeProviderError(
      err,
      knownSecrets,
      t('errors.coreExt.catalog.endpointUnreachable', { endpoint: modelsEndpoint }),
      providerId,
    );
  }

  let responseText: string;
  try {
    responseText = await response.text();
  } catch (err) {
    if (signal.aborted) {
      throw new CoreError('ABORTED', t('errors.coreExt.catalog.fetchCancelled'), { recoverable: true });
    }
    throw sanitizeProviderError(
      err,
      knownSecrets,
      t('errors.coreExt.catalog.readFailed'),
      providerId,
    );
  }

  if (!response.ok) {
    const msg = redactSecrets(
      parseHttpErrorMessage(responseText, response.status),
      knownSecrets,
    );
    throw sanitizeProviderError(
      { statusCode: response.status, message: msg },
      knownSecrets,
      t('errors.coreExt.catalog.requestFailed', { status: response.status }),
      providerId,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(responseText);
  } catch {
    throw new CoreError('PROVIDER_ERROR', t('errors.coreExt.catalog.invalidJson'), {
      recoverable: true,
    });
  }

  const models = parseGenericModelsPayload(providerId, json);
  if (options.persistCache !== false) {
    cache(providerId, models, true);
  }
  return models;
}

/**
 * 协议探测：对候选协议面各发一次最小请求，按响应码与响应体判定可用性。
 * 候选优先尊重草稿已配置的逐面参数，再由预设或默认面派生补齐；结果只回显，不写库。
 */
export async function probeProtocols(
  source: ModelCatalogSource,
  input: GenericProbeProtocolsInput,
): Promise<ProbeProviderProtocolsResult> {
  const providerId = input.providerId?.trim() ?? '';
  const cfg = providerId ? await source.getProviderConfig(providerId) : null;
  const presetId =
    input.presetId !== undefined ? input.presetId : (cfg?.presetId ?? null);
  const preset = presetId ? getProviderPreset(presetId) : undefined;
  const fallbackBaseUrl = (input.baseUrl ?? cfg?.baseUrl ?? '').trim();

  const draftFaces: readonly ProviderFacePublic[] =
    input.faces && input.faces.length > 0 ? input.faces : (cfg?.faces ?? []);
  const draftByProtocol = new Map<ProviderProtocol, ProviderFacePublic>();
  for (const face of draftFaces) {
    if (!draftByProtocol.has(face.protocol)) {
      draftByProtocol.set(face.protocol, face);
    }
  }
  const primaryProtocol: ProviderProtocol | undefined =
    draftFaces[0]?.protocol ?? cfg?.protocol ?? preset?.faces[0]?.protocol;

  const resolveCandidateAuthMode = (
    protocol: ProviderProtocol,
    draftFace: ProviderFacePublic | undefined,
    presetAuth: AuthDefault | undefined,
  ): ProviderAuthMode => {
    if (protocol === 'openai-compatible' || protocol === 'openai-responses') {
      return 'bearer';
    }
    if (draftFace?.authMode) {
      return draftFace.authMode;
    }
    if (
      (!input.faces || input.faces.length === 0) &&
      primaryProtocol === protocol &&
      (input.authMode ?? cfg?.authMode)
    ) {
      return (input.authMode ?? cfg?.authMode)!;
    }
    if (presetAuth && presetAuth !== 'unknown') return presetAuth;
    return protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key';
  };

  const candidates: ProbeFaceCandidate[] = [];
  const addedProtocols = new Set<ProviderProtocol>();

  if (preset) {
    for (const df of draftFaces) {
      const pf = preset.faces.find((f) => f.protocol === df.protocol);
      const effBase = df.baseUrl.trim() || pf?.baseUrlTemplate || fallbackBaseUrl;
      if (!effBase) continue;
      addedProtocols.add(df.protocol);
      candidates.push({
        protocol: df.protocol,
        baseUrl: effBase,
        modelsUrl: df.modelsUrl !== undefined ? df.modelsUrl : (pf?.modelsUrl ?? null),
        authMode: resolveCandidateAuthMode(
          df.protocol,
          df,
          preset.authDefault[df.protocol],
        ),
        pathMode: df.pathMode ?? pf?.pathMode ?? null,
      });
    }
    for (const pf of preset.faces) {
      if (addedProtocols.has(pf.protocol)) continue;
      const useTopOverride =
        (!input.faces || input.faces.length === 0) && pf.protocol === primaryProtocol;
      const effBase =
        useTopOverride && input.baseUrl?.trim()
          ? input.baseUrl.trim()
          : pf.baseUrlTemplate || fallbackBaseUrl;
      if (!effBase) continue;
      addedProtocols.add(pf.protocol);
      candidates.push({
        protocol: pf.protocol,
        baseUrl: effBase,
        modelsUrl:
          useTopOverride && input.modelsUrl !== undefined
            ? input.modelsUrl
            : (pf.modelsUrl ?? null),
        authMode: resolveCandidateAuthMode(
          pf.protocol,
          undefined,
          preset.authDefault[pf.protocol],
        ),
        pathMode: pf.pathMode ?? null,
      });
    }
  } else {
    for (const df of draftFaces) {
      const effBase = df.baseUrl.trim();
      if (!effBase) continue;
      addedProtocols.add(df.protocol);
      candidates.push({
        protocol: df.protocol,
        baseUrl: effBase,
        modelsUrl: df.modelsUrl ?? null,
        authMode: resolveCandidateAuthMode(df.protocol, df, undefined),
        pathMode: df.pathMode ?? null,
      });
    }
    const deriveBase = fallbackBaseUrl || draftFaces[0]?.baseUrl?.trim() || '';
    if (deriveBase) {
      // 自定义供应商：已声明草稿面按实际配置探测，未声明的其余协议再按默认面地址派生候选。
      const stripped = deriveBase.replace(/\/v\d+[a-z0-9]*\/?$/i, '').replace(/\/+$/, '');
      for (const proto of [
        'openai-compatible',
        'openai-responses',
        'anthropic',
        'gemini',
      ] as const) {
        if (addedProtocols.has(proto)) continue;
        addedProtocols.add(proto);
        candidates.push({
          protocol: proto,
          baseUrl: proto === 'anthropic' ? stripped || deriveBase : deriveBase,
          modelsUrl:
            proto === primaryProtocol && input.modelsUrl !== undefined
              ? input.modelsUrl
              : null,
          authMode: resolveCandidateAuthMode(proto, undefined, undefined),
          pathMode: null,
        });
      }
    }
  }

  if (candidates.length === 0) {
    return { ok: false, message: t('errors.coreExt.catalog.probeAddressRequired'), faces: [] };
  }

  const apiKey =
    input.apiKey?.trim() ||
    (providerId ? ((await source.credentials.getKey(providerId))?.trim() ?? '') : '');
  const requestIdentity: ProviderRequestIdentity =
    input.requestIdentity ?? cfg?.requestIdentity ?? 'default';
  const customHeaders = validateCustomHeaders(input.customHeaders ?? cfg?.customHeaders);

  const timeoutSignal = AbortSignal.timeout(15_000);
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeoutSignal])
    : timeoutSignal;

  await source.authorizeNetwork(
    {
      sessionId: null,
      turnId: null,
      callId: null,
      providerId: providerId || preset?.id || 'probe',
      modelId: input.trialModelId?.trim() || input.modelId?.trim() || '',
      endpoint: candidates.map((candidate) => candidate.baseUrl).join(' , '),
      operation: 'probeProtocol',
      sendsExternalModelData: false,
      messageCount: 0,
      workspaceRoot: '',
      summary: t('errors.coreExt.catalog.probeApprovalSummary', { provider: providerId || preset?.id || t('errors.coreExt.catalog.newProvider'), protocols: candidates
        .map((candidate) => candidate.protocol)
        .join(' / ') }),
      consequence:
        t('errors.coreExt.catalog.probeApprovalConsequence'),
    },
    signal,
  );

  const faces = await probeProviderProtocols({
    candidates: candidates.map(candidate => ({
      ...candidate, network: {
        ...providerFaceNetwork(cfg, draftByProtocol.get(candidate.protocol)),
        providerId, protocol: candidate.protocol,
      },
    })),
    apiKey,
    requestIdentity,
    modelId: input.modelId,
    trialModelId: input.trialModelId,
    customHeaders,
    fetchImpl: source.fetchImpl,
    signal,
  });
  const verified = faces.filter((face) => face.confidence === 'verified').length;
  const routeHints = faces.filter((face) => face.confidence === 'route-hint').length;
  const summaryMessage =
    verified > 0 && routeHints > 0
      ? t('errors.coreExt.catalog.probeSummaryBoth', { verified, hints: routeHints })
      : verified > 0
        ? t('errors.coreExt.catalog.probeSummaryVerified', { verified })
        : routeHints > 0
          ? t('errors.coreExt.catalog.probeSummaryHints', { hints: routeHints })
          : t('errors.coreExt.catalog.probeSummaryZero');
  return { ok: true, message: summaryMessage, faces };
}

export async function testConnection(
  readModels: (options: GenericListModelsOptions) => Promise<ModelMetadata[]>,
  input: GenericTestConnectionInput,
): Promise<Omit<TestProviderConnectionResult, 'providerId' | 'modelId' | 'checkedAt'>> {
  const startedAt = Date.now();
  try {
    const models = await readModels({
      providerId: input.providerId,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      requestIdentity: input.requestIdentity,
      modelsUrl: input.modelsUrl,
      apiKey: input.apiKey,
      customHeaders: input.customHeaders,
      networkMode: input.networkMode,
      proxyUrl: input.proxyUrl,
      persistCache: input.persistCache,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const requestedModel = input.modelId?.trim();
    if (models.length === 0) {
      return {
        ok: true,
        status: 'connected',
        message: t('errors.coreExt.catalog.noModels'),
        latencyMs,
        models,
      };
    }
    if (requestedModel && !models.some((m) => m.modelId === requestedModel)) {
      return {
        ok: true,
        status: 'connected',
        message: t('errors.coreExt.catalog.modelNotListed', { count: models.length, model: requestedModel }),
        latencyMs,
        models,
      };
    }
    return {
      ok: true,
      status: 'connected',
      message: t('errors.coreExt.catalog.syncSucceeded', { count: models.length }),
      latencyMs,
      models,
    };
  } catch (err) {
    if (isCoreError(err) && err.code === 'APPROVAL_DENIED') {
      throw err;
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (
      isCoreError(err) &&
      (err.detail === 'http_404' || err.detail === 'http_405')
    ) {
      return {
        ok: false,
        status: 'unsupported',
        message:
          t('errors.coreExt.catalog.modelListUnsupported'),
        latencyMs,
      };
    }
    if (isCoreError(err) && err.detail === 'http_429') {
      return {
        ok: false,
        status: 'failed',
        message: t('errors.coreExt.catalog.modelListRateLimited'),
        latencyMs,
      };
    }
    return {
      ok: false,
      status: 'failed',
      message: err instanceof Error ? err.message : String(err),
      latencyMs,
    };
  }
}

export interface VerifyProviderModelsInput {
  provider: StoredProviderConfig;
  modelIds: string[];
  apiKey?: string;
  customHeaders?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: ProxyAwareFetch;
  authorizeNetwork?: NetworkAuthorizer;
}

export interface VerifyProviderModelResult {
  modelId: string;
  protocol: ProviderProtocol;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  errorMessage?: string;
}

function isCompletionPayload(protocol: ProviderProtocol, value: unknown): boolean {
  if (!plainObject(value) || value.error != null) return false;
  if (protocol === 'openai-responses') return typeof value.output_text === 'string' || Array.isArray(value.output);
  const items = protocol === 'gemini' ? value.candidates : protocol === 'anthropic' ? value.content : value.choices;
  return Array.isArray(items) && items.some(plainObject);
}

/** 调用方先完成网络授权，验活引擎按实际模型协议面发一次最小补全。 */
export async function verifyProviderModels(input: VerifyProviderModelsInput): Promise<{ results: VerifyProviderModelResult[] }> {
  const { provider, modelIds, signal: callerSignal, fetchImpl = globalThis.fetch } = input;
  const apiKey = input.apiKey?.trim() ?? '';
  const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
    ? Math.min(2_147_483_647, Math.max(1, Math.floor(input.timeoutMs))) : 12_000;
  const inputHeaders = input.customHeaders ?? provider.customHeaders;
  const results = new Array<VerifyProviderModelResult>(modelIds.length);
  let nextIndex = 0;

  async function checkModel(modelId: string): Promise<VerifyProviderModelResult> {
    const startedAt = performance.now();
    let protocol = provider.modelProtocols?.[modelId]?.defaultProtocol ?? provider.protocol;
    let status: number | null = null;
    const failed = (errorMessage: string): VerifyProviderModelResult => ({
      modelId, protocol, ok: false, status, latencyMs: Math.round(performance.now() - startedAt), errorMessage,
    });
    if (callerSignal?.aborted) return failed(t('errors.coreExt.catalog.fetchCancelled'));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    let knownSecrets = [apiKey];
    try {
      if (!modelId) throw validationError(t('errors.coreExt.provider.missingModelId', { provider: provider.id }));
      const face = validateGenericProviderConfig(provider, provider.id, { modelId, customHeaders: inputHeaders });
      protocol = face.protocol;
      knownSecrets = [apiKey, ...Object.values(face.customHeaders ?? {})];
      const endpoint = resolveProviderCompletionEndpoint(face, modelId);
      if (input.authorizeNetwork) {
        if (!apiKey && !isLocalLoopbackUrl(face.baseUrl)) {
          return failed(t('errors.coreExt.provider.missingRequestKey', { provider: provider.id }));
        }
        await input.authorizeNetwork({
          sessionId: null, turnId: null, callId: null, providerId: provider.id, modelId,
          endpoint, faceBaseUrl: face.baseUrl, operation: 'verify', sendsExternalModelData: false,
          messageCount: 0, workspaceRoot: '',
          summary: t('errors.coreExt.catalog.verifyApprovalSummary', { provider: provider.id, model: modelId }),
          consequence: t('errors.coreExt.catalog.verifyApprovalConsequence'),
        }, signal);
        signal.throwIfAborted();
      }
      const headers = buildProviderRequestHeaders({
        protocol, authMode: face.authMode, requestIdentity: face.requestIdentity,
        apiKey, sessionId: null, accept: 'application/json', contentType: 'application/json', customHeaders: face.customHeaders,
      });
      const response = await fetchImpl(endpoint, {
        method: 'POST', headers, body: JSON.stringify(minimalCompletionBody(protocol, modelId)), signal,
        redirect: providerRedirectMode(face.authMode, face.customHeaders),
      }, face.network);
      status = response.status;
      const raw = await response.text();
      signal.throwIfAborted();
      if (!response.ok) return failed(redactSecrets(parseHttpErrorMessage(raw, status), knownSecrets).slice(0, 500));
      let value: unknown;
      try { value = JSON.parse(raw); } catch { return failed(t('errors.coreExt.catalog.invalidJson')); }
      if (!isCompletionPayload(protocol, value)) return failed(t('errors.coreExt.catalog.verifyInvalidCompletion'));
      return { modelId, protocol, ok: true, status, latencyMs: Math.round(performance.now() - startedAt) };
    } catch (err) {
      if (callerSignal?.aborted) return failed(t('errors.coreExt.catalog.fetchCancelled'));
      if (timeout.aborted) return failed(t('errors.coreExt.catalog.verifyTimeout'));
      return failed(redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets).slice(0, 500));
    }
  }

  await Promise.all(Array.from({ length: Math.min(3, modelIds.length) }, async () => {
    while (nextIndex < modelIds.length) {
      const index = nextIndex++;
      results[index] = await checkModel(modelIds[index].trim());
    }
  }));
  return { results };
}

/**
 * 诚实解析模型上下文窗口上限（UX-14）：
 * 1. 用户在模型高级设置里显式覆盖的值（含显式清空为 null）；
 * 2. 已缓存的供应商 `/models` 上报值（持久化于本地，重启不丢）；
 * 3. 启用智能配置时命中的内置公开参考表；
 * 4. 以上均无时返回 null，绝不伪造数值。
 */
export async function resolveContextWindowTokens(
  getCached: (providerId: string, modelId: string) => ModelMetadata | null,
  params: {
  providerId: string;
  modelId: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  modelOptions?: Record<string, ModelOptionConfig>;
},
): Promise<number | null> {
  const modelConfig = params.modelOptions?.[params.modelId];
  if (modelConfig && hasOverride(modelConfig.overrides, 'contextWindow')) {
    return readPositiveInt(modelConfig.overrides.contextWindow);
  }
  const cached = getCached(params.providerId, params.modelId);
  const cachedWindow = readPositiveInt(cached?.contextWindowTokens);
  if (cachedWindow !== null) {
    return cachedWindow;
  }
  if (modelConfig?.smart !== false) {
    const apiFormat = protocolToModelApiFormat(params.protocol);
    if (apiFormat) {
      try {
        const reference = await loadReference();
        const rec = resolveModelConfig(reference, {
          modelId: params.modelId,
          baseUrl: params.baseUrl,
          apiFormat,
        });
        if (rec.matched) {
          return readPositiveInt(rec.contextWindow);
        }
      } catch {
        // 参考表加载失败时保持未知
      }
    }
  }
  return null;
}
