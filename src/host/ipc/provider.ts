import type { ZodType } from 'zod';
import type { HealthOverlay, ProviderAccountStore } from '../runtime/provider-account-store.js';
import { t } from '../../shared/i18n/index.js';
import { unsupported, validationError } from '../../core/errors.js';
import type { SessionService } from '../../core/session-service.js';
import type { ProviderConfigPublic } from '../../shared/contracts.js';
import type {
  ModelMetadata,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
  VerifyProviderModelsInput,
  VerifyProviderModelsResult,
} from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  providerAccountListInputSchema,
  saveProviderAccountInputSchema,
  setProviderAccountKeyInputSchema,
  deleteProviderAccountInputSchema,
  resetProviderAccountCooldownInputSchema,
  fetchProviderFaviconInputSchema,
  listModelPricingInputSchema,
  pricingCatalogEmptyInputSchema,
  refreshPricingCatalogInputSchema,
  optionalProviderIdInputSchema,
  probeProviderProtocolsInputSchema,
  providerIdInputSchema,
  saveProviderConfigInputSchema,
  saveModelPricingInputSchema,
  setProviderKeyInputSchema,
  testProviderConnectionInputSchema,
  verifyProviderModelsInputSchema,
} from '../ipc-schemas.js';
import { pricingCatalogModelIds, refreshPricingCatalogFromUrl } from '../runtime/pricing-catalog-refresh.js';
import { fetchProviderFavicon, type ProviderExtrasStore } from '../runtime/provider-extras-store.js';
import { validateProviderIdForPath } from '../credential-desktop.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

export interface ProviderModelHostActions {
  listModelMetadata(providerId?: string): Promise<ModelMetadata[]>;
  refreshProviderModels(
    providerId: string,
  ): Promise<{ ok: boolean; models: ModelMetadata[]; message: string }>;
  testProviderConnection(
    input: TestProviderConnectionInput,
  ): Promise<TestProviderConnectionResult>;
  probeProviderProtocols(
    input: ProbeProviderProtocolsInput,
  ): Promise<ProbeProviderProtocolsResult>;
}

type ProviderConfigService = Pick<SessionService,
  | 'listProviderConfigs'
  | 'saveProviderConfig'
  | 'deleteProviderConfig'
  | 'hasProviderKey'
  | 'setProviderKey'
  | 'deleteProviderKey'
>;

interface ProviderIpcExtras {
  accountStore?: ProviderAccountStore;
  healthOverlay?: HealthOverlay;
  resetAccountCooldown?: (providerId: string, accountId?: string) => void;
  store: ProviderExtrasStore;
  verifyProviderModels(input: VerifyProviderModelsInput): Promise<VerifyProviderModelsResult>;
}

const attachedExtras = new WeakMap<ProviderConfigService, ProviderIpcExtras>();

export function attachProviderExtrasIpc(service: ProviderConfigService, extras: ProviderIpcExtras): void {
  attachedExtras.set(service, extras);
}

export function registerProviderModelHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: ProviderModelHostActions,
  service: ProviderConfigService,
): void {
  const extras = () => {
    const actions = attachedExtras.get(service);
    if (!actions) throw unsupported('Provider extras are unavailable');
    return actions;
  };
  registerHandler(IPC_CHANNELS.PROVIDER_LIST_MODELS, (_wc, raw) => {
    const parsed = parseWithSchema(optionalProviderIdInputSchema, raw);
    return hostActions.listModelMetadata(parsed?.providerId);
  });
  registerHandler(IPC_CHANNELS.PROVIDER_REFRESH_MODELS, (_wc, raw) => {
    const parsed = parseWithSchema(providerIdInputSchema, raw);
    return hostActions.refreshProviderModels(parsed.providerId);
  });
  registerHandler(IPC_CHANNELS.PROVIDER_TEST_CONNECTION, (_wc, raw) => {
    const parsed = parseWithSchema(testProviderConnectionInputSchema, raw);
    return hostActions.testProviderConnection(parsed);
  });
  registerHandler(IPC_CHANNELS.PROVIDER_PROBE_PROTOCOLS, (_wc, raw) => {
    const parsed = parseWithSchema(probeProviderProtocolsInputSchema, raw);
    return hostActions.probeProviderProtocols(parsed);
  });
  registerHandler(IPC_CHANNELS.PROVIDER_VERIFY_MODELS, (_wc, raw) => {
    const input = parseWithSchema(verifyProviderModelsInputSchema, raw);
    return extras().verifyProviderModels(input);
  });
  registerHandler(IPC_CHANNELS.PROVIDER_FETCH_FAVICON, (_wc, raw) => {
    const input = parseWithSchema(fetchProviderFaviconInputSchema, raw);
    return fetchProviderFavicon(input.baseUrl);
  });
  registerHandler(IPC_CHANNELS.MODEL_PRICING_CATALOG_STATUS, (_wc, raw) => {
    parseWithSchema(pricingCatalogEmptyInputSchema, raw);
    return extras().store.getPricingCatalogStatus(pricingCatalogModelIds());
  });
  registerHandler(IPC_CHANNELS.MODEL_PRICING_CATALOG_RESET, (_wc, raw) => {
    parseWithSchema(pricingCatalogEmptyInputSchema, raw);
    const { store } = extras();
    store.resetPricingCatalog();
    return store.getPricingCatalogStatus(pricingCatalogModelIds());
  });
  registerHandler(IPC_CHANNELS.MODEL_PRICING_CATALOG_REFRESH, (_wc, raw) => {
    const input = parseWithSchema(refreshPricingCatalogInputSchema, raw);
    return refreshPricingCatalogFromUrl(input.url, extras().store);
  });
  registerHandler(IPC_CHANNELS.MODEL_PRICING_LIST, (_wc, raw) => {
    parseWithSchema(listModelPricingInputSchema, raw);
    const { store } = extras();
    const catalogSnapshot = store.getPricingCatalogSnapshot();
    return { overrides: store.listModelPricingOverrides(), ...(catalogSnapshot && { catalogSnapshot }) };
  });
  registerHandler(IPC_CHANNELS.MODEL_PRICING_SAVE, (_wc, raw) => {
    const { providerId, modelId, override } = parseWithSchema(saveModelPricingInputSchema, raw);
    if (override) extras().store.saveModelPricingOverride(providerId, modelId, override);
    else extras().store.deleteModelPricingOverride(providerId, modelId);
    return null;
  });
}

export function allocateUniqueProviderId(requestedId: string, existingIds: Iterable<string>): string {
  const clean = requestedId.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[-._]+/, '') || 'custom';
  // Win32 TargetName、NTFS 凭证文件名与请求头密文键均大小写不敏感，分配必须按小写避让。
  const used = new Set(Array.from(existingIds, id => id.toLowerCase()));
  if (clean.length <= 64 && !used.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n++) {
    const tag = '-' + n;
    const prefix = clean.slice(0, 64 - tag.length).replace(/[-._]+$/, '') || 'custom';
    const candidate = prefix + tag;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

export function registerProviderConfigHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: ProviderConfigService,
): void {
  const { store, accountStore, healthOverlay, resetAccountCooldown } = attachedExtras.get(service) ?? {};
  async function hydrate(providers: ProviderConfigPublic[]) {
    const configs = store ? await store.hydrateProvidersWithExtras(providers) : providers;
    return accountStore ? accountStore.hydrateProvidersWithAccounts(configs, healthOverlay) : configs;
  }
  async function hydrateSaved(saved: ProviderConfigPublic) {
    const [result] = await hydrate([saved]);
    if (result?.accounts) result.hasApiKey = result.accounts.some(a => a.hasApiKey);
    return result;
  }
  registerHandler(IPC_CHANNELS.PROVIDER_CONFIG_LIST, () => mutate(async () =>
    hydrate(await service.listProviderConfigs())));
  const assertAllowedProviderId = (providerId: string): void => {
    const norm = providerId.trim().toLowerCase();
    if (norm === 'web_firecrawl' || norm === 'firecrawl_api_key' || norm.startsWith('plg_') || norm.startsWith('plgsig_')) {
      throw validationError(t('errors.ipcHost.providerReservedPrefix'));
    }
  };
  let pendingMutation: Promise<unknown> = Promise.resolve();
  function mutate<T>(action: () => Promise<T>): Promise<T> {
    const next = pendingMutation.then(action);
    pendingMutation = next.catch(() => undefined);
    return next;
  }
  function accountHandler<T extends { providerId: string }, R>(
    channel: string, schema: ZodType<T>, action: (accounts: ProviderAccountStore, input: T) => Promise<R>,
  ) {
    registerHandler(channel, (_wc, raw) => mutate(async () => {
      const input = parseWithSchema(schema, raw);
      assertAllowedProviderId(input.providerId);
      validateProviderIdForPath(input.providerId);
      if (!accountStore) throw unsupported('Provider account store is unavailable');
      return action(accountStore, input);
    }));
  }
  accountHandler(IPC_CHANNELS.PROVIDER_ACCOUNT_LIST, providerAccountListInputSchema,
    (accounts, input) => accounts.listAccounts(input.providerId, healthOverlay));
  accountHandler(IPC_CHANNELS.PROVIDER_ACCOUNT_SAVE, saveProviderAccountInputSchema,
    async (accounts, input) => accounts.withStats(input.providerId, [await accounts.saveAccount(input)], healthOverlay)[0]!);
  accountHandler(IPC_CHANNELS.PROVIDER_ACCOUNT_SET_KEY, setProviderAccountKeyInputSchema,
    async (accounts, input) => accounts.withStats(input.providerId, [await accounts.setAccountKey(input)], healthOverlay)[0]!);
  accountHandler(IPC_CHANNELS.PROVIDER_ACCOUNT_DELETE_KEY, deleteProviderAccountInputSchema,
    async (accounts, input) => accounts.withStats(input.providerId, [await accounts.deleteAccountKey(input)], healthOverlay)[0]!);
  accountHandler(IPC_CHANNELS.PROVIDER_ACCOUNT_DELETE, deleteProviderAccountInputSchema,
    (accounts, input) => accounts.deleteAccount(input));
  accountHandler(IPC_CHANNELS.PROVIDER_ACCOUNT_RESET_COOLDOWN, resetProviderAccountCooldownInputSchema,
    (accounts, input) => {
      resetAccountCooldown?.(input.providerId, input.accountId);
      return accounts.listAccounts(input.providerId, healthOverlay);
    });
  registerHandler(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, (_wc, raw) => mutate(async () => {
    const { customHeaders, customIcon, createNew, ...input } = parseWithSchema(saveProviderConfigInputSchema, raw);
    assertAllowedProviderId(input.id);
    // service.saveProviderConfig 先写 SQLite 再读 hasKey，凭证路径非法 ID 必须在任何写入前拒绝。
    validateProviderIdForPath(input.id);
    if (createNew) {
      const existing = await service.listProviderConfigs();
      const targetId = allocateUniqueProviderId(input.id, existing.map(p => p.id));
      assertAllowedProviderId(targetId);
      validateProviderIdForPath(targetId);
      input.id = targetId;
    }
    const changesExtras = customHeaders !== undefined || customIcon !== undefined;
    if (!store && changesExtras) throw unsupported('Provider extras are unavailable');
    const [previous] = store && changesExtras && !createNew
      ? await store.hydrateProvidersWithExtras([{ id: input.id }])
      : [];
    const previousPool = createNew ? accountStore?.snapshotPool(input.id) : undefined;
    if (createNew && accountStore) await accountStore.initializeNewProviderPool(input.id);
    let saved;
    let extrasSaved = false;
    try {
      if (store && changesExtras) {
        await store.saveProviderExtras(input.id, { customHeaders, customIcon });
        extrasSaved = true;
      }
      saved = await service.saveProviderConfig(input);
    } catch (error) {
      if (createNew) {
        let persisted: ProviderConfigPublic | undefined;
        try {
          persisted = (await service.listProviderConfigs()).find(p => p.id === input.id);
        } catch {
          persisted = undefined;
        }
        // 写库后 hasKey 等环节瞬时失败时配置已存在：保留 extras 并返回已落库实例，避免重试重复新建。
        if (persisted) return hydrateSaved(persisted);
        if (accountStore) {
          try {
            await accountStore.rollbackNewProviderPool(input.id, previousPool);
          } catch {
            // 保留原始保存错误。
          }
        }
        if (store && extrasSaved) {
          try {
            await store.saveProviderExtras(input.id, { customHeaders: {}, customIcon: null });
          } catch {
            // 回滚失败不掩盖原始保存错误。
          }
        }
      } else if (store && previous && extrasSaved) {
        await store.saveProviderExtras(input.id, {
          customHeaders: customHeaders === undefined ? undefined : (previous.customHeaders ?? {}),
          customIcon: customIcon === undefined ? undefined : (previous.customIcon ?? null),
        });
      }
      throw error;
    }
    return hydrateSaved(saved);
  }));
  registerHandler(IPC_CHANNELS.PROVIDER_CONFIG_DELETE, (_wc, raw) => mutate(async () => {
    const input = parseWithSchema(providerIdInputSchema, raw);
    assertAllowedProviderId(input.providerId);
    validateProviderIdForPath(input.providerId);
    return service.deleteProviderConfig(input.providerId);
  }));
  registerHandler(IPC_CHANNELS.PROVIDER_KEY_HAS, (_wc, raw) => mutate(async () => {
    const input = parseWithSchema(providerIdInputSchema, raw);
    assertAllowedProviderId(input.providerId);
    validateProviderIdForPath(input.providerId);
    return service.hasProviderKey(input.providerId);
  }));
  registerHandler(IPC_CHANNELS.PROVIDER_KEY_SET, (_wc, raw) => mutate(async () => {
    const input = parseWithSchema(setProviderKeyInputSchema, raw);
    assertAllowedProviderId(input.providerId);
    validateProviderIdForPath(input.providerId);
    return service.setProviderKey(input);
  }));
  registerHandler(IPC_CHANNELS.PROVIDER_KEY_DELETE, (_wc, raw) => mutate(async () => {
    const input = parseWithSchema(providerIdInputSchema, raw);
    assertAllowedProviderId(input.providerId);
    validateProviderIdForPath(input.providerId);
    return service.deleteProviderKey(input.providerId);
  }));
}
