import type { ProviderAccountPool, ProviderAccountRef } from './account-pool.js';
import type { ProviderAccountResolver, ProviderAccountUsageEvent } from './types.js';
import { t } from '../../shared/i18n/index.js';
import type {
ModelMetadata,
ProbeProviderProtocolsResult,
TestProviderConnectionResult,
} from '../../shared/desktop.js';
import { resolveModelOptionInjection,type ModelOptionInjection } from '../../shared/model-config/index.js';
import { systemClock,type ClockPort } from '../clock.js';
import { CoreError } from '../errors.js';
import type {
CompleteOnceRequest,
CompleteOnceResult,
CredentialPort,
ProviderContentPart,
ProviderPort,
ProviderStreamChunk,
StoragePort,
} from '../ports.js';
import { isLocalLoopbackUrl,redactSecrets,sanitizeProviderError,validateGenericProviderConfig } from './config.js';
import {
normalizeToolExecutor,
resolveToolDefinitions,
type BuildToolSetOptions,
type ToolLoopExecutionState,
} from './tools.js';
import {
DEEPSEEK_DEFAULT_MAX_TOOL_OUTPUT_CHARS,
type LoopTurnRequest,
type DeepSeekToolEvent,
type DeepSeekToolSchemaDefinition,
type NetworkAuthorizer,
type ProviderResponseObserver,
type StoredProviderConfig,
type ToolExecutorFn,
type ToolExecutorInput,
} from './types.js';
import { buildProviderRequestHeaders, parseHttpErrorMessage, parseRetryAfterMs, providerRedirectMode, resolveProviderCompletionEndpoint } from './protocol-http.js';
import { toOpenAIContent,toResponsesContent,toAnthropicContent,toGeminiParts,extractCompletionDetails } from './message-mappers.js';
import {
type GenericListModelsOptions,
type GenericProbeProtocolsInput,
type GenericTestConnectionInput,
type ModelCatalogSource,
listModels,
probeProtocols,
testConnection,
resolveContextWindowTokens,
} from './model-catalog.js';
import { observeProviderResponse, type ProtocolLoopInput } from './protocol-loop.js';
import { executeToolCallBatch } from './tool-batch-executor.js';
import { runOpenAICompatibleLoop } from './loop-openai-compatible.js';
import { runOpenAIResponsesLoop } from './loop-openai-responses.js';
import { runAnthropicLoop } from './loop-anthropic.js';
import { runGeminiLoop } from './loop-gemini.js';
import { createCliProxyFetch, type ProxyAwareFetch } from './network-proxy.js';

const defaultRoutes = createCliProxyFetch({ mode: 'system' }, process.env);

export type { GenericListModelsOptions, GenericTestConnectionInput } from './model-catalog.js';
export { buildProviderRequestHeaders } from './protocol-http.js';
export { extractCompletionText, extractCompletionDetails } from './message-mappers.js';

export interface CreateGenericProviderOptions {
  accountPool?: ProviderAccountPool;
  accountResolver?: ProviderAccountResolver;
  storage: StoragePort;
  getProviderConfig?: (providerId: string) => Promise<StoredProviderConfig | null>;
  credentials: CredentialPort;
  authorizeNetwork: NetworkAuthorizer;
  tools?: ToolExecutorInput;
  onToolEvent?: (event: DeepSeekToolEvent) => void | Promise<void>;
  onResponse?: ProviderResponseObserver;
  clock?: ClockPort;
  fetch?: ProxyAwareFetch;
  maxToolSteps?: number;
  maxToolOutputChars?: number;
  spillDir?: string;
}

export const MODEL_METADATA_CACHE_APP_STATE_KEY = 'model_metadata_cache_v1';

export class GenericMultiProtocolProvider implements ProviderPort {
  private sessionSecretsProvider?: (sessionId?: string) => readonly string[];
  setSessionSecretsProvider(fn: (sessionId?: string) => readonly string[]) {
    this.sessionSecretsProvider = fn;
  }
  readonly name = 'multi-protocol';

  private redactTurnMessages(messages: LoopTurnRequest['messages'], vaultSecrets: readonly string[]): LoopTurnRequest['messages'] {
    if (vaultSecrets.length === 0) return messages;
    return messages.map((message) => ({
      ...message,
      content: typeof message.content === 'string'
        ? redactSecrets(message.content, vaultSecrets)
        : message.content.map((part) => part.type === 'text' ? { ...part, text: redactSecrets(part.text, vaultSecrets) } : part),
    }));
  }

  private readonly accountPool?: ProviderAccountPool;
  private readonly accountResolver?: ProviderAccountResolver;
  private readonly storage: StoragePort;
  private readonly getProviderConfig: NonNullable<CreateGenericProviderOptions['getProviderConfig']>;
  private readonly credentials: CredentialPort;
  private readonly authorizeNetwork: NetworkAuthorizer;
  private readonly toolExecutor: ToolExecutorFn | null;
  private readonly toolDefinitions: readonly DeepSeekToolSchemaDefinition[];
  /**
   * 工具来源。浏览器工具按「当前是否有打开的页签」动态暴露，因此每轮都要重新解析
   * （见 `resolveToolDefinitionsForTurn`），不能只用构造时的快照。
   */
  private readonly toolSource?: ToolExecutorInput;
  private readonly onToolEvent?: (event: DeepSeekToolEvent) => void | Promise<void>;
  private readonly onResponse?: ProviderResponseObserver;
  private readonly clock: ClockPort;
  private readonly fetchImpl: ProxyAwareFetch;
  private readonly maxToolSteps: number;
  private readonly maxToolOutputChars: number;
  private readonly spillDir?: string;
  private readonly modelCacheByProvider = new Map<string, Map<string, ModelMetadata>>();

  private get catalogSource(): ModelCatalogSource {
    return {
      getProviderConfig: this.getProviderConfig,
      credentials: this.credentials,
      authorizeNetwork: (intent, signal) => this.authorizeNetwork(intent, signal),
      fetchImpl: (url, init, network) => this.fetchImpl(url, init, network),
    };
  }

  constructor(options: CreateGenericProviderOptions) {
    this.storage = options.storage;
    this.accountPool = options.accountPool;
    this.accountResolver = options.accountResolver;
    this.getProviderConfig = options.getProviderConfig ?? (async (id) => this.storage.getProviderConfig(id));
    this.credentials = options.credentials;
    this.authorizeNetwork = options.authorizeNetwork;
    this.toolExecutor = options.tools ? normalizeToolExecutor(options.tools) : null;
    this.toolSource = options.tools;
    this.toolDefinitions = resolveToolDefinitions(options.tools);
    this.onToolEvent = options.onToolEvent;
    this.onResponse = options.onResponse;
    this.clock = options.clock ?? systemClock;
    this.fetchImpl = options.fetch ?? defaultRoutes.fetch;
    this.maxToolSteps = options.maxToolSteps !== undefined && Number.isSafeInteger(options.maxToolSteps)
      ? Math.max(0, options.maxToolSteps) : 0;
    this.maxToolOutputChars =
      options.maxToolOutputChars ?? DEEPSEEK_DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    this.spillDir = options.spillDir;
    this.hydrateModelCacheFromStorage();
  }

  private async accountSource(providerId: string) {
    const resolver = this.accountResolver;
    const pool = this.accountPool;
    const accounts = resolver && pool ? await resolver.listActiveAccounts(providerId) : [];
    const legacyKey = resolver && pool ? '' : (await this.credentials.getKey(providerId))?.trim() ?? '';
    return {
      configured: !!legacyKey || accounts.length > 0,
      start: (knownSecrets: string[], signal: AbortSignal) => {
        signal.throwIfAborted();
        const attempt = accounts.length ? pool!.start(providerId, accounts) : undefined;
        const resolve = async (target: ProviderAccountRef | null) => {
          while (target && attempt && resolver) {
            const apiKey = (await resolver.getAccountKey(providerId, target.id))?.trim();
            signal.throwIfAborted();
            if (apiKey) {
              knownSecrets.push(apiKey);
              return { account: target, apiKey };
            }
            target = attempt.skipMissing(target);
          }
          return null;
        };
        return {
          attempt,
          first: async () => {
            if (!attempt) return { account: undefined, apiKey: legacyKey };
            const first = await resolve(attempt.first);
            if (!first) throw new CoreError('VALIDATION_ERROR', '未配置供应商 API Key', {
              displayMessage: () => t('errors.coreExt.provider.missingRequestKey', { provider: providerId }),
              recoverable: true,
            });
            return first;
          },
          next: (account: ProviderAccountRef, error: unknown) =>
            resolve(attempt?.fallback(account, error)?.to ?? null),
          usage: (account: ProviderAccountRef | undefined, status: ProviderAccountUsageEvent['status'],
            totalTokens?: number | null, createdAt?: string) => {
            if (!account) return;
            try {
              resolver?.onAccountUsage?.({ providerId, accountId: account.id, status, totalTokens: totalTokens ?? 0, createdAt: createdAt ?? this.clock.nowIso() });
            } catch {
              // 用量观察失败不能触发模型重试。
            }
          },
        };
      },
      legacyKey,
    };
  }

  private hydrateModelCacheFromStorage(): void {
    try {
      const raw = this.storage.getAppState?.(MODEL_METADATA_CACHE_APP_STATE_KEY);
      if (typeof raw !== 'object' || raw === null) {
        return;
      }
      const providers = (raw as { providers?: unknown }).providers;
      if (typeof providers !== 'object' || providers === null) {
        return;
      }
      for (const [providerId, list] of Object.entries(providers as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        const valid: ModelMetadata[] = [];
        for (const item of list) {
          if (
            typeof item === 'object' &&
            item !== null &&
            typeof (item as ModelMetadata).modelId === 'string' &&
            typeof (item as ModelMetadata).providerId === 'string'
          ) {
            valid.push(item as ModelMetadata);
          }
        }
        if (valid.length > 0) {
          this.hydrateModelCache(providerId, valid, false);
        }
      }
    } catch {
      // 忽略损坏缓存，保持空表
    }
  }

  private persistModelCacheToStorage(): void {
    if (!this.storage.setAppState) {
      return;
    }
    try {
      const providers: Record<string, ModelMetadata[]> = {};
      for (const [providerId, modelMap] of this.modelCacheByProvider.entries()) {
        providers[providerId] = [...modelMap.values()];
      }
      this.storage.setAppState(MODEL_METADATA_CACHE_APP_STATE_KEY, {
        version: 1,
        providers,
      });
    } catch {
      // 缓存写入失败不影响主流程
    }
  }

  /** 将宿主已持久化的模型列表元数据水合到供应商内存缓存，跨重启恢复 contextWindowTokens。 */
  hydrateModelCache(
    providerId: string,
    models: readonly ModelMetadata[],
    persist = false,
  ): void {
    const pid = providerId.trim();
    if (!pid) return;
    const providerMap = new Map<string, ModelMetadata>();
    for (const m of models) {
      if (m.modelId) {
        providerMap.set(m.modelId, m);
      }
    }
    this.modelCacheByProvider.set(pid, providerMap);
    if (persist) {
      this.persistModelCacheToStorage();
    }
  }

  clearModelCache(providerId: string): void {
    if (this.modelCacheByProvider.delete(providerId.trim())) {
      this.persistModelCacheToStorage();
    }
  }

  getCachedModelMetadata(providerId: string, modelId: string): ModelMetadata | null {
    return this.modelCacheByProvider.get(providerId)?.get(modelId) ?? null;
  }

  /** 该供应商是否已有模型元数据缓存（宿主据此决定是否回填旧缓存、是否后台预热）。 */
  hasModelCache(providerId: string): boolean {
    return (this.modelCacheByProvider.get(providerId.trim())?.size ?? 0) > 0;
  }

  /** 把当前内存缓存整体写回 app_state（宿主批量回填旧缓存后调用一次）。 */
  persistModelCache(): void {
    this.persistModelCacheToStorage();
  }

  /**
   * 每轮重新解析工具清单。
   *
   * 两件事都必须逐轮求值，用构造时的快照都会出问题：
   * - 浏览器工具只在「宿主有浏览器且当前有页签」时出现（关掉页签后还留着入口＝假入口）；
   * - 团队工具按**本会话的成员角色**裁剪（协调员全量 / 复核员只读…），而执行器是全应用
   *   共享的同一个实例，角色只能由 sessionId 解析——所以 sessionId 必须一路透传下去。
   */
  private resolveToolDefinitionsForTurn(
    sessionId: string,
  ): readonly DeepSeekToolSchemaDefinition[] {
    if (!this.toolSource) {
      return this.toolDefinitions;
    }
    return resolveToolDefinitions(this.toolSource, sessionId);
  }

  /**
   * 单次非流式补全（完整返回：正文、用量与截断状态）：供审批判官、润色、目标验收等内部调用。
   * 不建会话轮次、不带工具、不写历史，也不发送提示词缓存字段；超时与取消由调用方传入的 signal 控制。
   */
  async completeOnceDetailed(request: CompleteOnceRequest): Promise<CompleteOnceResult> {
    const operation = request.operation ?? 'judge';
    const opLabelMap: Record<
      NonNullable<CompleteOnceRequest['operation']>,
      { name: string; displayName: () => string; failPrefix: string; displayFailure: () => string; summary: string; consequence: string }
    > = {
      polish: {
        name: '润色',
        displayName: () => t('errors.coreExt.approval.polishName'),
        failPrefix: '润色调用失败',
        displayFailure: () => t('errors.coreExt.approval.polishFailed'),
        get summary() { return t('errors.coreExt.approval.polishSummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.polishConsequence'); },
      },
      verify: {
        name: '目标验收',
        displayName: () => t('errors.coreExt.approval.verifyName'),
        failPrefix: '验收模型调用失败',
        displayFailure: () => t('errors.coreExt.approval.verifyFailed'),
        get summary() { return t('errors.coreExt.approval.verifySummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.verifyConsequence'); },
      },
      judge: {
        name: '审批判官',
        displayName: () => t('errors.coreExt.approval.judgeName'),
        failPrefix: '审批判官调用失败',
        displayFailure: () => t('errors.coreExt.approval.judgeFailed'),
        get summary() { return t('errors.coreExt.approval.judgeSummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.judgeConsequence'); },
      },
      memory_reflect: {
        name: '记忆复盘',
        displayName: () => t('errors.coreExt.approval.reflectName'),
        failPrefix: '记忆复盘调用失败',
        displayFailure: () => t('errors.coreExt.approval.reflectFailed'),
        get summary() { return t('errors.coreExt.approval.reflectSummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.reflectConsequence'); },
      },
      memory_dream: {
        name: '梦境整固',
        displayName: () => t('errors.coreExt.approval.consolidateName'),
        failPrefix: '梦境整固调用失败',
        displayFailure: () => t('errors.coreExt.approval.consolidateFailed'),
        get summary() { return t('errors.coreExt.approval.consolidateSummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.consolidateConsequence'); },
      },
      memory_handoff: {
        name: '生成会话交接单',
        displayName: () => t('errors.coreExt.approval.handoffName'),
        failPrefix: '会话交接单生成失败',
        displayFailure: () => t('errors.coreExt.approval.handoffFailed'),
        get summary() { return t('errors.coreExt.approval.handoffSummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.handoffConsequence'); },
      },
      compact_summary: {
        name: '上下文压缩',
        displayName: () => t('errors.coreExt.approval.compactName'),
        failPrefix: '上下文压缩模型调用失败',
        displayFailure: () => t('errors.coreExt.approval.compactFailed'),
        get summary() { return t('errors.coreExt.approval.compactSummary', { provider: request.providerId.trim(), model: request.modelId }); },
        get consequence() { return t('errors.coreExt.approval.compactConsequence'); },
      },
    };
    const opLabels = opLabelMap[operation];

    const providerId = request.providerId.trim();
    const storedConfig = await this.getProviderConfig(providerId);
    const validated = validateGenericProviderConfig(storedConfig, providerId, {
      modelId: request.modelId,
    });
    const source = await this.accountSource(providerId);
    if (!source.configured && !isLocalLoopbackUrl(validated.baseUrl)) {
      throw new CoreError('VALIDATION_ERROR', `未配置供应商 ${providerId} 的 API Key，无法执行${opLabels.name}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreExt.provider.missingOperationKey', { provider: providerId, operation: opLabels.displayName() }),
      });
    }

    const endpoint = resolveProviderCompletionEndpoint(validated, request.modelId);
    const vaultSecrets = this.sessionSecretsProvider?.(request.sessionId ?? undefined) ?? [];
    const knownSecrets = [source.legacyKey, ...Object.values(validated.customHeaders ?? {}), ...vaultSecrets];

    const timeoutSignal = AbortSignal.timeout(Math.max(1000, request.timeoutMs));
    const signal = AbortSignal.any([request.signal, timeoutSignal]);

    await this.authorizeNetwork(
      {
        sessionId: request.sessionId ?? null,
        turnId: null,
        callId: null,
        providerId,
        modelId: request.modelId,
        endpoint,
        faceBaseUrl: validated.baseUrl,
        operation,
        networkPreauthorized: request.networkPreauthorized === true,
        sendsExternalModelData: true,
        messageCount: 1,
        workspaceRoot: '',
        summary: opLabels.summary,
        consequence: opLabels.consequence,
      },
      signal,
    );

    const hasImages = Array.isArray(request.images) && request.images.length > 0;
    const safeSystem = vaultSecrets.length === 0 || request.system === undefined
      ? request.system
      : redactSecrets(request.system, vaultSecrets);
    const safePrompt = vaultSecrets.length === 0 ? request.prompt : redactSecrets(request.prompt, vaultSecrets);
    const userContentParts: ProviderContentPart[] | null = hasImages
      ? [
          ...(safePrompt ? [{ type: 'text' as const, text: safePrompt }] : []),
          ...request.images!.map((img) => ({
            type: 'image' as const,
            mimeType: img.mimeType,
            dataBase64: img.dataBase64,
          })),
        ]
      : null;

    const body =
      validated.protocol === 'gemini'
        ? {
            ...(safeSystem ? { systemInstruction: { parts: [{ text: safeSystem }] } } : {}),
            contents: [{ role: 'user', parts: toGeminiParts(userContentParts ?? safePrompt) }],
            generationConfig: { maxOutputTokens: request.maxOutputTokens },
          }
        : validated.protocol === 'anthropic'
        ? {
            model: request.modelId,
            max_tokens: request.maxOutputTokens,
            system: safeSystem,
            messages: [
              {
                role: 'user',
                content: userContentParts ? toAnthropicContent(userContentParts) : safePrompt,
              },
            ],
          }
        : validated.protocol === 'openai-responses'
          ? {
              model: request.modelId,
              instructions: safeSystem,
              input: userContentParts
                ? [
                    {
                      role: 'user',
                      content: toResponsesContent(userContentParts),
                    },
                  ]
                : safePrompt,
              max_output_tokens: request.maxOutputTokens,
              store: false,
            }
          : {
              model: request.modelId,
              max_tokens: request.maxOutputTokens,
              messages: [
                { role: 'system', content: safeSystem },
                {
                  role: 'user',
                  content: userContentParts ? toOpenAIContent(userContentParts) : safePrompt,
                },
              ],
            };

    const send = async (apiKey: string, accountId?: string) => {
      const headers = buildProviderRequestHeaders({
        protocol: validated.protocol,
        authMode: validated.authMode,
        requestIdentity: validated.requestIdentity,
        apiKey,
        sessionId: request.sessionId ?? null,
        accept: 'application/json',
        contentType: 'application/json',
        customHeaders: validated.customHeaders,
      });
      const startedAt = this.clock.nowMs();
      let response: Response;
      let text: string;
      try {
        response = await this.fetchImpl(endpoint, {
          method: 'POST', headers, body: JSON.stringify(body), signal,
          redirect: providerRedirectMode(validated.authMode, validated.customHeaders),
        }, validated.network);
        observeProviderResponse(this.onResponse, providerId, request.modelId, accountId)?.(response, this.clock.nowMs());
        text = await response.text();
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        throw sanitizeProviderError(err, knownSecrets, opLabels.failPrefix, providerId, opLabels.displayFailure, { providerId, modelId: request.modelId });
      }
      const durationMs = Math.max(0, this.clock.nowMs() - startedAt);
      if (!response.ok) {
        throw sanitizeProviderError(
          {
            statusCode: response.status,
            message: redactSecrets(parseHttpErrorMessage(text, response.status), knownSecrets).slice(0, 500),
            retryAfterMs: parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null, this.clock.nowMs()),
          },
          knownSecrets,
          opLabels.failPrefix,
          providerId,
          opLabels.displayFailure,
          { providerId, modelId: request.modelId },
        );
      }
      return extractCompletionDetails(validated.protocol, text, durationMs);
    };
    const run = source.start(knownSecrets, signal);
    try {
      let current = await run.first();
      for (;;) {
        const { account, apiKey } = current;
        try {
          const result = await send(apiKey, account?.id);
          signal.throwIfAborted();
          run.usage(account, 'completed', result.usage?.totalTokens);
          if (account) run.attempt?.succeed(account);
          return result;
        } catch (err) {
          const stopped = signal.aborted || (err instanceof CoreError && err.code === 'ABORTED');
          run.usage(account, stopped ? 'stopped' : 'failed');
          if (!account || stopped) throw err;
          const next = await run.next(account, err);
          if (!next) throw err;
          current = next;
        }
      }
    } finally {
      run.attempt?.cancel();
    }
  }

  async completeOnce(request: CompleteOnceRequest): Promise<string> {
    const detailed = await this.completeOnceDetailed(request);
    return detailed.text;
  }

  async listModels(options: GenericListModelsOptions): Promise<ModelMetadata[]> {
    return listModels(this.catalogSource, (id, models, persist) => this.hydrateModelCache(id, models, persist), options);
  }

  async probeProtocols(
    input: GenericProbeProtocolsInput,
  ): Promise<ProbeProviderProtocolsResult> {
    return probeProtocols(this.catalogSource, input);
  }

  async testConnection(
    input: GenericTestConnectionInput,
  ): Promise<Omit<TestProviderConnectionResult, 'providerId' | 'modelId' | 'checkedAt'>> {
    return testConnection((options) => this.listModels(options), input);
  }

  async preflightTurn(providerId: string, modelId: string): Promise<void> {
    await this.resolveTurnTarget(providerId, modelId);
  }

  private async resolveTurnTarget(requestedProviderId: string, requestedModelId: string) {
    const providerId = requestedProviderId.trim();
    if (!providerId) {
      throw new CoreError('VALIDATION_ERROR', 'providerId 不能为空', {
        displayMessage: () => t('errors.coreExt.provider.requiredId'),
        recoverable: true,
      });
    }

    const storedConfig = await this.getProviderConfig(providerId);
    const requestedModel = requestedModelId.trim();
    const resolvedModelId =
      requestedModel && requestedModel !== 'default'
        ? requestedModel
        : (storedConfig?.defaultModelId?.trim() ?? '');
    if (!resolvedModelId) {
      throw new CoreError('VALIDATION_ERROR', `供应商 ${providerId} 未指定模型 ID（modelId）`, {
        displayMessage: () => t('errors.coreExt.provider.missingModelId', { provider: providerId }),
        recoverable: true,
      });
    }
    // 先解析模型再校验配置：模型可声明自己的协议面（缺面硬报错，绝不静默换面）。
    const validated = validateGenericProviderConfig(storedConfig, providerId, {
      modelId: resolvedModelId,
    });

    const source = await this.accountSource(providerId);
    // 本地回环端点（自建代理、Ollama 兼容层等）通常不校验 Key；远程端点仍必须配置。
    if (!source.configured && !isLocalLoopbackUrl(validated.baseUrl)) {
      throw new CoreError('VALIDATION_ERROR', `未配置供应商 ${providerId} 的 API Key，无法发起模型请求`, {
        displayMessage: () => t('errors.coreExt.provider.missingRequestKey', { provider: providerId }),
        recoverable: true,
      });
    }

    return { providerId, storedConfig, resolvedModelId, validated, source };
  }

  async *streamTurn(
    request: LoopTurnRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderStreamChunk> {
    if (signal.aborted) return;
    const { providerId, storedConfig, resolvedModelId, validated, source } =
      await this.resolveTurnTarget(request.providerId, request.modelId);

    const session = this.storage.getSession(request.sessionId);
    if (!session) {
      throw new CoreError('NOT_FOUND', `未找到会话：${request.sessionId}`, {
        displayMessage: () => t('errors.coreExt.provider.sessionNotFound', { id: request.sessionId }),
        recoverable: false,
      });
    }

    const endpoint = resolveProviderCompletionEndpoint(validated, resolvedModelId, true);

    await this.authorizeNetwork(
      {
        sessionId: request.sessionId,
        turnId: request.turnId,
        callId: request.callId,
        providerId,
        modelId: resolvedModelId,
        endpoint,
        faceBaseUrl: validated.baseUrl,
        operation: 'streamTurn',
        sendsExternalModelData: true,
        messageCount: request.messages.length,
        workspaceRoot: request.workspaceRoot,
        summary: t('errors.coreExt.approval.sendModelRequest', { provider: providerId, model: resolvedModelId }),
        consequence:
          t('errors.coreExt.approval.sendModelTurnConsequence') +
          t('errors.coreExt.approval.declineModelConsequence') +
          t('errors.coreExt.approval.sendModelDetails', { endpoint, count: request.messages.length, mode: session.permissionMode }),
      },
      signal,
    );

    if (signal.aborted) {
      return;
    }

    const vaultSecrets = this.sessionSecretsProvider?.(request.sessionId) ?? [];
    const knownSecrets = [source.legacyKey, ...Object.values(validated.customHeaders ?? {}), ...vaultSecrets];
    const toolState: ToolLoopExecutionState = {
      currentStepIndex: 0,
      fatalToolError: null,
      recordedToolCallIds: new Set<string>(),
      toolAbortController: new AbortController(),
    };
    const onToolEvent = (event: DeepSeekToolEvent) => {
      if (!signal.aborted) return this.onToolEvent?.(event);
    };
    const executor = this.toolExecutor;
    const toolOptions: BuildToolSetOptions | null = executor
      ? {
          executor: async (...args) => {
            signal.throwIfAborted();
            try {
              const output = await executor(...args);
              signal.throwIfAborted();
              return output;
            } finally {
              for (const secret of this.sessionSecretsProvider?.(request.sessionId) ?? []) {
                if (!knownSecrets.includes(secret)) knownSecrets.push(secret);
              }
            }
          },
          definitions: this.resolveToolDefinitionsForTurn(request.sessionId),
          refreshDefinitions: () => this.resolveToolDefinitionsForTurn(request.sessionId),
          sessionId: request.sessionId,
          turnId: request.turnId,
          turnCallId: request.callId,
          workspaceRoot: request.workspaceRoot,
          turnSignal: signal,
          state: toolState,
          maxOutputChars: this.maxToolOutputChars,
          spillDir: this.spillDir,
          knownSecrets,
          onToolEvent,
        }
      : null;

    const contextWindowTokens = await resolveContextWindowTokens((id, model) => this.getCachedModelMetadata(id, model), {
      providerId,
      modelId: resolvedModelId,
      protocol: validated.protocol,
      baseUrl: validated.baseUrl,
      modelOptions: storedConfig?.modelOptions,
    });

    // 模型级推理参数注入：仅显式选择档位/输出值且存在生效映射时产出补丁；
    // 未知模型或未选择时为空，请求体与既有行为逐字段一致。映射非法直接报错。
    let injection: ModelOptionInjection;
    try {
      injection = await resolveModelOptionInjection({
        modelOptions: storedConfig?.modelOptions,
        protocol: validated.protocol,
        baseUrl: validated.baseUrl,
        modelId: resolvedModelId,
        reasoningEffort: request.reasoningEffort ?? null,
        maxOutputTokens: request.maxOutputTokens ?? null,
      });
    } catch (err) {
      throw new CoreError(
        'PROVIDER_ERROR',
        `模型 ${resolvedModelId} 的推理参数映射无效：${err instanceof Error ? err.message : String(err)}`,
        { displayMessage: () => t('errors.coreExt.provider.invalidReasoningMapping', { model: resolvedModelId, detail: err instanceof Error ? err.message : String(err) }), recoverable: false },
      );
    }

    const loop = validated.protocol === 'gemini' ? runGeminiLoop
      : validated.protocol === 'anthropic' ? runAnthropicLoop
        : validated.protocol === 'openai-responses' ? runOpenAIResponsesLoop : runOpenAICompatibleLoop;
    const run = source.start(knownSecrets, signal);
    const { attempt } = run;
    let emitted = false;
    const committed = () => emitted || toolState.recordedToolCallIds.size > 0 || toolState.currentStepIndex > 0;
    try {
      let current = await run.first();
      for (;;) {
        const { account, apiKey } = current;
        const loopInput: ProtocolLoopInput = {
          request: {
            ...request,
            messages: this.redactTurnMessages(request.messages, vaultSecrets),
            routeFallback: attempt?.hasAlternate() || request.routeFallback,
          },
          validated, endpoint, resolvedModelId, apiKey, knownSecrets,
          toolOptions, toolState, contextWindowTokens, injection, signal,
          clock: this.clock,
          fetchImpl: (url, init) => this.fetchImpl(url, init, validated.network),
          onResponse: account && this.onResponse
            ? info => this.onResponse?.({ ...info, accountId: account.id }) : this.onResponse,
          maxToolSteps: request.maxToolSteps ?? this.maxToolSteps,
          executeToolCallBatch: (batch) => executeToolCallBatch(batch, onToolEvent),
        };
        let buffered: ProviderStreamChunk | undefined;
        let stopped = false;
        let receivedUsage = false;
        try {
          for await (const chunk of loop(loopInput)) {
            if (chunk.type !== 'usage') emitted = true;
            else {
              const { status, totalTokens, createdAt } = chunk.usage;
              receivedUsage = true;
              run.usage(account, status, totalTokens, createdAt);
              stopped ||= status === 'stopped';
              // 仅最后一次尝试写入会话，避免轮换复用同一 callId。
              if (account && !committed() && status === 'failed') {
                buffered = chunk;
                continue;
              }
            }
            yield chunk;
          }
        } catch (err) {
          stopped ||= signal.aborted || (err instanceof CoreError && err.code === 'ABORTED')
            || (err instanceof Error && err.name === 'AbortError');
          if (!receivedUsage) run.usage(account, stopped ? 'stopped' : 'failed');
          if (account && !stopped) {
            if (committed()) attempt?.recordFailure(account, err);
            else {
              let next;
              try {
                next = await run.next(account, err);
              } catch (keyError) {
                if (buffered) yield buffered;
                throw keyError;
              }
              if (next) {
                current = next;
                continue;
              }
            }
          }
          if (buffered) yield buffered;
          throw err;
        }
        if (buffered) yield buffered;
        if (account && !signal.aborted && !stopped) attempt?.succeed(account);
        return;
      }
    } finally {
      attempt?.cancel();
    }
  }
}

export function createGenericMultiProtocolProvider(
  options: CreateGenericProviderOptions,
): GenericMultiProtocolProvider {
  return new GenericMultiProtocolProvider(options);
}
