import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import type { ClockPort } from '../../core/clock.js';
import { isCoreError, notFound, unsupported } from '../../core/errors.js';
import type { CredentialPort, ProviderPort } from '../../core/ports.js';
import { isLocalLoopbackUrl, redactSecrets } from '../../core/provider/config.js';
import { verifyProviderModels as verifyModels } from '../../core/provider/model-catalog.js';
import type { NetworkAuthorizer, StoredProviderConfig } from '../../core/provider/types.js';
import { resolveModelsEndpointUrl } from '../../shared/provider-presets.js';
import type { GenericMultiProtocolProvider } from '../../core/provider/index.js';
import type { ProviderAuthMode, ProviderFacePublic } from '../../shared/contracts.js';
import type {
  ModelMetadata,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
  VerifyProviderModelsInput,
  VerifyProviderModelsResult,
} from '../../shared/desktop.js';
import { redactSensitiveText } from '../ipc-schemas.js';
import type { ProviderHostCapabilities } from './runtime-options.js';
import type { HostAppRuntime } from '../app-runtime.js';

export class ProviderCatalogService {
  private readonly modelCachePath: string;
  private readonly syncedModelCache = new Map<string, { syncedAt: string; source: string; models: ModelMetadata[] }>();

  static async verifyProviderModels(input: VerifyProviderModelsInput, deps: {
    getProviderConfig(providerId: string): Promise<StoredProviderConfig | null>;
    credentials: Pick<CredentialPort, 'getKey'>;
    authorizeNetwork: NetworkAuthorizer;
    fetchImpl?: typeof globalThis.fetch;
  }): Promise<VerifyProviderModelsResult> {
    const { draft, modelIds } = input;
    const providerId = input.providerId ?? 'draft';
    let provider: StoredProviderConfig | null;
    let apiKey: string | null | undefined;
    if (draft) {
      const { apiKey: draftKey, requestIdentity, faces, modelProtocols, customHeaders, ...face } = draft;
      provider = {
        ...face, id: providerId, name: providerId, updatedAt: '', defaultModelId: modelIds[0],
        requestIdentity, faces: faces ?? [face], modelProtocols, customHeaders,
      };
      apiKey = draftKey;
    } else {
      provider = await deps.getProviderConfig(providerId);
      if (!provider) throw notFound('Provider', providerId);
      apiKey = await deps.credentials.getKey(providerId);
    }

    // 同一协议面上的多模型共用一次联网授权。
    const approvals = new Map<string, Promise<void>>();
    const authorizeNetwork: NetworkAuthorizer = (request, signal) => {
      const target = request.faceBaseUrl ?? request.endpoint;
      let approval = approvals.get(target);
      if (!approval) {
        approval = deps.authorizeNetwork(request, signal);
        approvals.set(target, approval);
      }
      return approval;
    };
    return verifyModels({ provider, modelIds, apiKey: apiKey ?? undefined, fetchImpl: deps.fetchImpl, authorizeNetwork });
  }

  constructor(
    private readonly host: HostAppRuntime,
    private readonly genericProvider: GenericMultiProtocolProvider | null,
    private readonly providerPort: ProviderPort,
    private readonly providerCapabilities: ProviderHostCapabilities | undefined,
    private readonly clock: ClockPort,
    private readonly isDisposed: () => boolean,
  ) {
    this.modelCachePath = path.join(host.layout.storageDir, 'model-cache.json');
    this.loadPersistedModelCache();
    this.syncModelCacheToProvider();
    this.scheduleModelCacheWarmup();
  }

  private loadPersistedModelCache(): void {
    try {
      if (!fs.existsSync(this.modelCachePath)) {
        return;
      }
      const raw = fs.readFileSync(this.modelCachePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        version?: number;
        providers?: Record<
          string,
          { syncedAt?: unknown; source?: unknown; models?: unknown }
        >;
      };
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        parsed.version !== 1 ||
        typeof parsed.providers !== 'object' ||
        parsed.providers === null
      ) {
        return;
      }
      for (const [providerId, entry] of Object.entries(parsed.providers)) {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          !Array.isArray(entry.models)
        ) {
          continue;
        }
        const validItems: ModelMetadata[] = [];
        for (const item of entry.models) {
          if (
            typeof item === 'object' &&
            item !== null &&
            typeof (item as ModelMetadata).modelId === 'string' &&
            typeof (item as ModelMetadata).providerId === 'string'
          ) {
            validItems.push(item as ModelMetadata);
          }
        }
        if (validItems.length > 0) {
          this.syncedModelCache.set(providerId, {
            syncedAt:
              typeof entry.syncedAt === 'string'
                ? entry.syncedAt
                : this.clock.nowIso(),
            source:
              typeof entry.source === 'string'
                ? entry.source
                : `${providerId}:/models`,
            models: validItems,
          });
        }
      }
    } catch {
      // 忽略损坏的非敏感缓存文件，保持空数组
    }
  }

  private persistModelCacheToDisk(): void {
    try {
      const providersObj: Record<
        string,
        { syncedAt: string; source: string; models: ModelMetadata[] }
      > = {};
      for (const [k, v] of this.syncedModelCache.entries()) {
        providersObj[k] = v;
      }
      const tmp = `${this.modelCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 1, providers: providersObj }, null, 2),
        'utf8',
      );
      fs.renameSync(tmp, this.modelCachePath);
    } catch {
      // 缓存写入失败不影响主功能
    }
  }

  /**
   * 模型元数据单一真源是供应商侧的 `app_state['model_metadata_cache_v1']`（每次 /models 成功即写）。
   * `model-cache.json` 是旧版/界面同步清单：只给供应商侧**还没有**缓存的条目回填一次并持久化，
   * 绝不拿旧文件覆盖更新过的数据（否则重启后上下文窗口会退回旧值）。
   */
  private syncModelCacheToProvider(): void {
    if (!this.genericProvider) return;
    let backfilled = false;
    for (const [providerId, entry] of this.syncedModelCache.entries()) {
      if (this.genericProvider.hasModelCache(providerId)) continue;
      this.genericProvider.hydrateModelCache(providerId, entry.models, false);
      backfilled = true;
    }
    if (backfilled) {
      this.genericProvider.persistModelCache();
    }
  }

  /**
   * 后台预热模型元数据（UX-14）：桌面正式环境启动后，对「有 Key（或本地回环）却还没有任何
   * 模型缓存」的供应商静默拉一次 /models，让上下文窗口尽量显示真实上限而不是「—」。
   * 不阻塞启动、失败静默；联网需逐次询问时不做（避免开机就弹授权框）；测试模式不做。
   */
  private scheduleModelCacheWarmup(): void {
    if (this.host.kind !== 'desktop' || this.host.layout.isTestMode || !this.genericProvider) return;
    const timer = setTimeout(() => {
      void this.warmModelCache().catch(() => {
        // 预热是尽力而为：任何失败都不影响主流程
      });
    }, 3000);
    timer.unref?.();
  }

  private async warmModelCache(): Promise<void> {
    if (this.isDisposed() || !this.genericProvider) return;
    if (this.host.settingsStore.load().networkAutoApprove === false) return;
    for (const cfg of this.host.storage.listProviderConfigs()) {
      if (this.isDisposed()) return;
      if (this.genericProvider.hasModelCache(cfg.id)) continue;
      if (!isLocalLoopbackUrl(cfg.baseUrl) && !(await this.host.credentialPort.hasKey(cfg.id))) {
        continue;
      }
      await this.host.refreshProviderModels(cfg.id).catch(() => null);
    }
  }

  saveSyncedModels(providerId: string, models: ModelMetadata[]): void {
    const syncedAt = this.clock.nowIso();
    this.syncedModelCache.set(providerId, {
      syncedAt,
      source: `${providerId}:/models`,
      models: [...models],
    });
    this.genericProvider?.hydrateModelCache(providerId, models, true);
    this.persistModelCacheToDisk();
  }

  clearSyncedModels(providerId: string): void {
    if (this.syncedModelCache.delete(providerId)) {
      this.genericProvider?.clearModelCache(providerId);
      this.persistModelCacheToDisk();
    }
  }

  async listModelMetadata(providerId?: string): Promise<ModelMetadata[]> {
    if (this.providerPort.name === 'unsupported') {
      throw unsupported(
        t('errors.provider.modelsUnsupported'),
      );
    }

    const targetId = providerId?.trim();
    if (targetId) {
      // 本地回环端点免 Key 也能读回已同步的元数据；否则配置过 Key 的才返回缓存。
      const localEndpoint = isLocalLoopbackUrl(
        this.host.storage.getProviderConfig(targetId)?.baseUrl ?? '',
      );
      const hasKey = await this.host.credentialPort.hasKey(targetId);
      if (!hasKey && !localEndpoint) {
        return [];
      }
      return [...(this.syncedModelCache.get(targetId)?.models ?? [])];
    }

    const result: ModelMetadata[] = [];
    for (const [pid, entry] of this.syncedModelCache.entries()) {
      const localEndpoint = isLocalLoopbackUrl(
        this.host.storage.getProviderConfig(pid)?.baseUrl ?? '',
      );
      const hasKey = await this.host.credentialPort.hasKey(pid);
      if (hasKey || localEndpoint) {
        result.push(...entry.models);
      }
    }
    return result;
  }

  async testProviderConnection(
    input: TestProviderConnectionInput,
  ): Promise<TestProviderConnectionResult> {
    if (
      this.providerPort.name === 'unsupported' ||
      !this.providerCapabilities
    ) {
      throw unsupported(
        t('errors.provider.probeUnsupported'),
      );
    }

    const providerId = input.providerId.trim();
    const cfg = this.host.storage.getProviderConfig(providerId);
    const tempApiKey = input.apiKey?.trim() || undefined;
    const knownSecrets = [tempApiKey, ...Object.values(input.customHeaders ?? {})];
    const shouldPersistCache = input.persistCache !== false;
    const modelId = input.modelId?.trim() || cfg?.defaultModelId?.trim() || null;
    const requestIdentity =
      input.requestIdentity !== undefined
        ? input.requestIdentity
        : (cfg?.requestIdentity ?? null);
    const hasStoredKey = tempApiKey
      ? true
      : await this.host.credentialPort.hasKey(providerId);

    const multiFaces: readonly ProviderFacePublic[] | null =
      input.faces && input.faces.length > 0
        ? input.faces.length > 1
          ? input.faces
          : null
        : !input.protocol && !input.baseUrl && cfg?.faces && cfg.faces.length > 1
          ? cfg.faces
          : null;

    if (multiFaces) {
      const primaryProtocol = input.protocol ?? multiFaces[0].protocol;
      const topAuthMode = input.authMode !== undefined
        ? input.authMode
        : (cfg?.protocol === primaryProtocol ? cfg.authMode ?? null : null);
      if (!hasStoredKey && !multiFaces.some((f) => isLocalLoopbackUrl(f.baseUrl))) {
        return {
          ok: false,
          status: 'failed',
          providerId,
          modelId,
          message: t('errors.provider.probeMissingKey', { provider: providerId }),
          latencyMs: null,
          checkedAt: this.clock.nowIso(),
        };
      }

      const startedAt = Date.now();
      const merged = new Map<string, ModelMetadata>();
      const faceErrors: string[] = [];
      const seenTargets = new Set<string>();
      let attemptedTargets = 0;
      let succeededFaces = 0;
      let unsupportedFaces = 0;

      for (const face of multiFaces) {
        const faceAuthMode = face.authMode ?? (face.protocol === primaryProtocol ? topAuthMode : null);
        const effectiveAuthMode: ProviderAuthMode =
          faceAuthMode ?? (face.protocol === 'gemini' ? 'x-goog-api-key' : face.protocol === 'anthropic' ? 'x-api-key' : 'bearer');
        const effectiveModelsUrl = face.modelsUrl ?? input.modelsUrl;
        const modelsEndpoint = resolveModelsEndpointUrl(
          face.baseUrl,
          face.protocol,
          effectiveModelsUrl,
        );
        const targetKey = `${modelsEndpoint}::${effectiveAuthMode}`;
        if (seenTargets.has(targetKey)) {
          continue;
        }
        seenTargets.add(targetKey);
        attemptedTargets += 1;

        if (!hasStoredKey && !isLocalLoopbackUrl(face.baseUrl)) {
          faceErrors.push(t('errors.provider.faceMissingKey', { protocol: face.protocol }));
          continue;
        }
        try {
          const res = await this.providerCapabilities.testConnection({
            providerId,
            protocol: face.protocol,
            baseUrl: face.baseUrl,
            modelId: modelId ?? undefined,
            authMode: faceAuthMode,
            requestIdentity,
            modelsUrl: effectiveModelsUrl,
            apiKey: tempApiKey,
            customHeaders: input.customHeaders,
            persistCache: false,
          });
          if (res.ok) {
            succeededFaces += 1;
            for (const m of res.models ?? []) {
              if (!merged.has(m.modelId)) {
                merged.set(m.modelId, m);
              }
            }
          } else {
            if (res.status === 'unsupported') {
              unsupportedFaces += 1;
            }
            faceErrors.push(
              `${face.protocol}: ${redactSensitiveText(redactSecrets(res.message, knownSecrets))}`,
            );
          }
        } catch (err) {
          if (isCoreError(err) && err.code === 'APPROVAL_DENIED') {
            // 用户明确拒绝联网：立即中止后续面探测，避免对同一操作连续弹窗。
            if (succeededFaces === 0) {
              return {
                ok: false,
                status: 'denied',
                providerId,
                modelId,
                message: redactSensitiveText(
                  redactSecrets(err.message, knownSecrets),
                ),
                latencyMs: null,
                checkedAt: this.clock.nowIso(),
              };
            }
            faceErrors.push(
              `${face.protocol}: ${redactSensitiveText(redactSecrets(err.message, knownSecrets))}`,
            );
            break;
          }
          faceErrors.push(
            `${face.protocol}: ${redactSensitiveText(
              redactSecrets(
                err instanceof Error ? err.message : String(err),
                knownSecrets,
              ),
            )}`,
          );
        }
      }

      const latencyMs = Math.max(0, Date.now() - startedAt);
      const allModels = Array.from(merged.values());
      if (succeededFaces > 0) {
        if (shouldPersistCache) {
          this.host.saveSyncedModels(providerId, allModels);
        }
        const errorSuffix =
          faceErrors.length > 0 ? t('errors.provider.failedFaces', { detail: faceErrors.join('；') }) : '';
        const message =
          allModels.length === 0
            ? t('errors.provider.probeNoModels', { suffix: errorSuffix })
            : modelId && !allModels.some((m) => m.modelId === modelId)
              ? t('errors.provider.probeMissingModel', { count: allModels.length, model: modelId, suffix: errorSuffix })
              : t('errors.provider.probeConnected', { count: allModels.length, suffix: errorSuffix });
        return {
          ok: true,
          status: 'connected',
          providerId,
          modelId,
          message,
          latencyMs,
          checkedAt: this.clock.nowIso(),
          models: allModels,
        };
      }
      if (attemptedTargets > 0 && unsupportedFaces === attemptedTargets) {
        return {
          ok: false,
          status: 'unsupported',
          providerId,
          modelId,
          message: faceErrors.join('；'),
          latencyMs,
          checkedAt: this.clock.nowIso(),
        };
      }
      return {
        ok: false,
        status: 'failed',
        providerId,
        modelId,
        message: faceErrors.join('；') || t('errors.provider.probeFailed'),
        latencyMs,
        checkedAt: this.clock.nowIso(),
      };
    }

    const singleFace =
      input.faces && input.faces.length === 1 ? input.faces[0] : null;
    const protocol = input.protocol ?? singleFace?.protocol ?? cfg?.protocol;
    const baseUrl = input.baseUrl ?? singleFace?.baseUrl ?? cfg?.baseUrl ?? null;
    const authMode =
      input.authMode !== undefined
        ? input.authMode
        : (singleFace?.authMode ?? (protocol === cfg?.protocol ? cfg?.authMode : null) ?? null);
    const modelsUrl = input.modelsUrl ?? singleFace?.modelsUrl ?? undefined;

    // 本地回环端点免 Key（与 listModels/streamTurn 及界面「本地端点免 Key」口径一致）。
    if (!hasStoredKey && !(baseUrl && isLocalLoopbackUrl(baseUrl))) {
      return {
        ok: false,
        status: 'failed',
        providerId,
        modelId,
        message: t('errors.provider.probeMissingKey', { provider: providerId }),
        latencyMs: null,
        checkedAt: this.clock.nowIso(),
      };
    }

    try {
      const res = await this.providerCapabilities.testConnection({
        providerId,
        protocol,
        modelId: modelId ?? undefined,
        baseUrl: baseUrl ?? undefined,
        authMode,
        requestIdentity,
        modelsUrl,
        apiKey: tempApiKey,
        customHeaders: input.customHeaders,
        persistCache: shouldPersistCache,
      });

      if (shouldPersistCache && res.ok && Array.isArray(res.models)) {
        this.host.saveSyncedModels(providerId, res.models);
      }

      return {
        ok: res.ok,
        status: res.status ?? (res.ok ? 'connected' : 'failed'),
        providerId,
        modelId,
        message: redactSensitiveText(redactSecrets(res.message, knownSecrets)),
        latencyMs: res.latencyMs,
        checkedAt: this.clock.nowIso(),
        models: res.models,
      };
    } catch (err) {
      if (isCoreError(err) && err.code === 'APPROVAL_DENIED') {
        return {
          ok: false,
          status: 'denied',
          providerId,
          modelId,
          message: redactSensitiveText(redactSecrets(err.message, knownSecrets)),
          latencyMs: null,
          checkedAt: this.clock.nowIso(),
        };
      }
      return {
        ok: false,
        status: 'failed',
        providerId,
        modelId,
        message: redactSensitiveText(
          redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets),
        ),
        latencyMs: null,
        checkedAt: this.clock.nowIso(),
      };
    }
  }

  /**
   * 协议探测：对候选协议面各发一次最小请求，结果只回显不写库。
   * 用户确认后再由保存接口落成 faces。
   */
  async probeProviderProtocols(
    input: ProbeProviderProtocolsInput,
  ): Promise<ProbeProviderProtocolsResult> {
    if (this.providerPort.name === 'unsupported' || !this.providerCapabilities) {
      return {
        ok: false,
        message: t('errors.provider.protocolDetectionUnsupported'),
        faces: [],
      };
    }
    try {
      return await this.providerCapabilities.probeProtocols(input);
    } catch (err) {
      if (isCoreError(err) && err.code === 'APPROVAL_DENIED') {
        return {
          ok: false,
          message: t('errors.provider.protocolDetectionDenied', { detail: redactSensitiveText(err.message) }),
          faces: [],
        };
      }
      return {
        ok: false,
        message: redactSensitiveText(
          err instanceof Error ? err.message : String(err),
        ),
        faces: [],
      };
    }
  }

  /**
   * 主动刷新某供应商的模型清单并落盘缓存。
   * 与 testProviderConnection 的区别：这里只拉目录，不改连接状态，也不要求默认模型已填。
   * 失败时如实返回 ok:false 与原因，调用方据此保留原有配置。
   */
  async refreshProviderModels(
    providerId: string,
  ): Promise<{ ok: boolean; models: ModelMetadata[]; message: string }> {
    if (this.providerPort.name === 'unsupported' || !this.providerCapabilities) {
      return {
        ok: false,
        models: [],
        message: t('errors.provider.refreshUnsupported'),
      };
    }
    const targetId = providerId.trim();
    if (!targetId) {
      return { ok: false, models: [], message: t('errors.provider.refreshRequiredProvider') };
    }
    const cfg = this.host.storage.getProviderConfig(targetId);
    if (!cfg) {
      return {
        ok: false,
        models: [],
        message: t('errors.provider.refreshProviderNotFound', { provider: targetId }),
      };
    }
    // 本地回环端点常无鉴权，有 Key 与否都允许尝试；远程端点没有 Key 直接给出可读原因。
    const isLocal = isLocalLoopbackUrl(cfg.baseUrl);
    if (!isLocal) {
      const hasKey = await this.host.credentialPort.hasKey(targetId);
      if (!hasKey) {
        return {
          ok: false,
          models: [],
          message: t('errors.provider.refreshMissingKey', { provider: targetId }),
        };
      }
    }

    try {
      // 逐面拉取并合并去重：某面失败不阻塞其他面，失败原因按面如实回报。
      const faces =
        cfg.faces && cfg.faces.length > 0
          ? cfg.faces
          : [{ protocol: cfg.protocol, baseUrl: cfg.baseUrl, modelsUrl: null, authMode: null }];
      const merged = new Map<string, ModelMetadata>();
      const faceErrors: string[] = [];
      for (const face of faces) {
        try {
          const models = await this.providerCapabilities.listModels(targetId, {
            protocol: face.protocol,
            baseUrl: face.baseUrl,
            ...(face.modelsUrl ? { modelsUrl: face.modelsUrl } : {}),
            authMode: face.authMode ?? (face.protocol === cfg.protocol ? cfg.authMode : null) ?? null,
          });
          for (const model of models) {
            merged.set(model.modelId, model);
          }
        } catch (err) {
          faceErrors.push(
            `${face.protocol}: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`,
          );
        }
      }
      const allModels = Array.from(merged.values());
      if (allModels.length > 0) {
        this.host.saveSyncedModels(targetId, allModels);
        const suffix =
          faceErrors.length > 0 ? t('errors.provider.failedFaces', { detail: faceErrors.join('；') }) : '';
        return {
          ok: true,
          models: allModels,
          message: t('errors.provider.refreshSuccess', { count: allModels.length, suffix: suffix }),
        };
      }
      if (faceErrors.length > 0) {
        return { ok: false, models: [], message: t('errors.provider.refreshFailed', { detail: faceErrors.join('；') }) };
      }
      // 端点可用但未返回目录：保留旧缓存，明确告知需要手动添加。
      const cached = this.syncedModelCache.get(targetId)?.models ?? [];
      return {
        ok: true,
        models: cached,
        message:
          cached.length > 0
            ? t('errors.provider.refreshCachedModels', { count: cached.length })
            : t('errors.provider.refreshManualModels'),
      };
    } catch (err) {
      return {
        ok: false,
        models: [],
        message: redactSensitiveText(
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
  }
}
