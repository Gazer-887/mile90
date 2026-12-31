import type { ProviderAccountUsageEvent } from '../../core/provider/types.js';
import type { ProviderAccountPool } from '../../core/provider/account-pool.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { isCoreError, validationError } from '../../core/errors.js';
import type { CredentialPort, StoragePort } from '../../core/ports.js';
import type {
  DeleteProviderAccountInput, ProviderAccountPublic, SaveProviderAccountInput, SetProviderAccountKeyInput,
} from '../../shared/contracts.js';
import { validateProviderIdForPath } from '../credential-desktop.js';
import { WIN32_CREDMAN_FAILURE_DETAIL } from '../credential-win32.js';

export type HealthOverlay = ProviderAccountPool['status'];
const USAGE = 'provider_account_usage_v1';
const usageSchema = z.record(z.string(), z.object({
  calls: z.number(), completedCalls: z.number(), failedCalls: z.number(),
  totalTokens: z.number(), lastUsedAt: z.string().datetime(),
}));

const STATE = 'provider_accounts_v1';
const storedAccount = z.object({
  id: z.string().regex(/^(default|acct_[a-f0-9]{8})$/),
  label: z.string().min(1).max(64),
  enabled: z.boolean(),
  priority: z.number().int().min(0).max(999),
  usesLegacySlot: z.boolean(),
  keyFingerprint: z.string().regex(/^••••(?:[\s\S]{4})?$/).nullable(),
  updatedAt: z.string(),
}).strict();
const stateSchema = z.object({
  version: z.literal(1),
  pools: z.record(z.string(), z.object({
    legacyRetired: z.boolean(),
    accounts: z.array(storedAccount),
  }).strict()),
}).strict();
type StoredProviderAccount = z.infer<typeof storedAccount>;
type ProviderAccountPoolRecord = z.infer<typeof stateSchema>['pools'][string];
type AccountStorage = Required<Pick<StoragePort, 'getAppState' | 'setAppState' | 'getProviderConfig'>>;

const normalize = (id: string) => id.trim().toLowerCase();

// 池键与专用槽位按小写归一；裸槽位沿用历史精确大小写（SafeStorage envelope 校验 providerId），只做 trim。
function bareSlotId(id: string): string {
  return validateProviderIdForPath(id);
}

function poolKey(id: string): string {
  const key = normalize(validateProviderIdForPath(id));
  if (/^(plg_|plgsig_|firecrawl_api_key$|web_firecrawl$)/.test(key)) {
    throw validationError('Reserved provider ID');
  }
  return key;
}

export function accountCredentialSlotId(providerId: string, accountId: string): string {
  const digest = crypto.createHash('sha256')
    .update(`${normalize(providerId)}\0${normalize(accountId)}`, 'utf8')
    .digest('hex').slice(0, 40);
  return `plg_provider_acct_${digest}`;
}

export function computeKeyFingerprint(apiKey: string): string {
  const key = apiKey.trim();
  return key.length >= 16 ? '••••' + key.slice(-4) : '••••';
}

function defaultAccount(usesLegacySlot: boolean): StoredProviderAccount {
  return {
    id: 'default', label: '默认账号', enabled: true, priority: 0, usesLegacySlot,
    keyFingerprint: null, updatedAt: new Date().toISOString(),
  };
}

function legacyAllowed(pool: ProviderAccountPoolRecord, account: StoredProviderAccount): boolean {
  return account.id === 'default' && account.usesLegacySlot && !pool.legacyRetired;
}

type RankedAccount = Pick<StoredProviderAccount, 'priority' | 'id'>;

function byPriority(a: RankedAccount, b: RankedAccount): number {
  return a.priority - b.priority || a.id.localeCompare(b.id);
}

export class ProviderAccountStore {
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: AccountStorage, private readonly credentials: CredentialPort) {}

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.pending.then(action);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private state() {
    const raw = this.storage.getAppState(STATE);
    const parsed = stateSchema.safeParse(raw ?? { version: 1, pools: {} });
    if (!parsed.success) throw validationError('Invalid provider account state');
    return parsed.data;
  }

  private pool(id: string): ProviderAccountPoolRecord {
    const key = poolKey(id);
    const { pools } = this.state();
    return Object.hasOwn(pools, key) ? pools[key]! : { legacyRetired: false, accounts: [defaultAccount(true)] };
  }

  private persist(id: string, pool?: ProviderAccountPoolRecord): void {
    const key = poolKey(id);
    const state = this.state();
    if (pool) state.pools[key] = pool;
    else delete state.pools[key];
    this.storage.setAppState(STATE, stateSchema.parse(state));
  }

  isLegacyRetired(id: string): boolean {
    return this.pool(id).legacyRetired;
  }

  snapshotPool(id: string): ProviderAccountPoolRecord | undefined {
    const key = poolKey(id);
    const { pools } = this.state();
    return Object.hasOwn(pools, key) ? pools[key] : undefined;
  }

  initializeNewProviderPool(id: string): Promise<void> {
    const key = poolKey(id);
    return this.enqueue(async () => {
      const pool = this.pool(key);
      pool.legacyRetired = true;
      if (!pool.accounts.some(a => a.id === 'default')) pool.accounts.unshift(defaultAccount(false));
      for (const account of pool.accounts) account.usesLegacySlot = false;
      this.persist(key, pool);
    });
  }

  rollbackNewProviderPool(id: string, previous?: ProviderAccountPoolRecord): Promise<void> {
    const key = poolKey(id);
    const bareId = bareSlotId(id);
    return this.enqueue(async () => {
      // 写库后的 hasKey 和二次列表查询都可能失败，直接核实配置行再撤销。
      if (this.storage.getProviderConfig(bareId)) return;
      this.persist(key, previous);
    });
  }

  private async describe(bareId: string, pool: ProviderAccountPoolRecord, account: StoredProviderAccount) {
    const hasApiKey = await this.credentials.hasKey(accountCredentialSlotId(bareId, account.id))
      || (legacyAllowed(pool, account) && await this.credentials.hasKey(bareId));
    return { ...account, hasApiKey };
  }

  private usage() {
    return usageSchema.parse(this.storage.getAppState(USAGE) ?? {});
  }

  recordAccountUsage(event: ProviderAccountUsageEvent): void {
    try {
      const id = normalize(event.accountId);
      if (!this.pool(event.providerId).accounts.some(a => a.id === id)) return;
      const key = poolKey(event.providerId) + ':' + id;
      const usage = this.usage();
      const previous = usage[key];
      const tokens = Number.isSafeInteger(event.totalTokens) ? Math.max(0, event.totalTokens) : 0;
      delete usage[key];
      usage[key] = {
        calls: (previous?.calls ?? 0) + 1,
        completedCalls: (previous?.completedCalls ?? 0) + Number(event.status === 'completed'),
        failedCalls: (previous?.failedCalls ?? 0) + Number(event.status === 'failed'),
        totalTokens: (previous?.totalTokens ?? 0) + tokens,
        lastUsedAt: new Date(event.createdAt).toISOString(),
      };
      this.storage.setAppState(USAGE, Object.fromEntries(Object.entries(usage).slice(-2048)));
    } catch {
      // 统计失败不影响推理结果。
    }
  }

  private clearUsage(providerId: string, accountId?: string) {
    try {
      const prefix = poolKey(providerId) + ':';
      const usage = this.usage();
      const keys = Object.keys(usage).filter(key => accountId ? key === prefix + normalize(accountId) : key.startsWith(prefix));
      for (const key of keys) delete usage[key];
      if (keys.length) this.storage.setAppState(USAGE, usage);
    } catch {
      // 统计清理失败不能反转已落库的账号与凭据删除结果。
    }
  }

  withStats(id: string, accounts: ProviderAccountPublic[], overlay?: HealthOverlay) {
    let usage: z.infer<typeof usageSchema> = {};
    try {
      usage = this.usage();
    } catch {
      // 统计不可读时仍允许查看和使用账号，禁止用空统计覆盖原记录。
    }
    const health = overlay?.(id, accounts);
    return accounts.map(account => {
      const summary = usage[poolKey(id) + ':' + normalize(account.id)];
      return { ...account, ...health?.get(normalize(account.id)), ...(summary ? { usage: summary } : {}) };
    });
  }

  async listAccounts(id: string, overlay?: HealthOverlay): Promise<ProviderAccountPublic[]> {
    const bareId = bareSlotId(id);
    const pool = this.pool(bareId);
    const accounts = await Promise.all(pool.accounts.map(account => this.describe(bareId, pool, account)));
    return this.withStats(id, accounts, overlay);
  }

  async listActiveAccounts(id: string): Promise<ProviderAccountPublic[]> {
    return (await this.listAccounts(id)).filter(a => a.enabled && a.hasApiKey).sort(byPriority);
  }

  async hasAnyKey(id: string): Promise<boolean> {
    const bareId = bareSlotId(id);
    const pool = this.pool(bareId);
    for (const account of pool.accounts) {
      if ((await this.describe(bareId, pool, account)).hasApiKey) return true;
    }
    return false;
  }

  private async readAccountKey(bareId: string, pool: ProviderAccountPoolRecord, account: StoredProviderAccount): Promise<string | null> {
    const key = await this.credentials.getKey(accountCredentialSlotId(bareId, account.id));
    if (key?.trim()) return key;
    return legacyAllowed(pool, account) ? this.credentials.getKey(bareId) : null;
  }

  async getAccountKey(id: string, accountId: string, activeOnly = false): Promise<string | null> {
    const bareId = bareSlotId(id);
    const pool = this.pool(bareId);
    const account = pool.accounts.find(a => a.id === normalize(accountId));
    if (!account || (activeOnly && !account.enabled)) return null;
    const value = await this.readAccountKey(bareId, pool, account);
    // 等待系统凭据期间账号可能被停用或删除。
    if (activeOnly && !this.pool(bareId).accounts.some(a => a.id === account.id && a.enabled)) return null;
    return value;
  }

  async getPrimaryKey(id: string): Promise<string | null> {
    const bareId = bareSlotId(id);
    const pool = this.pool(bareId);
    for (const account of pool.accounts.filter(a => a.enabled).sort(byPriority)) {
      const key = await this.readAccountKey(bareId, pool, account);
      if (key?.trim()) return key;
    }
    return null;
  }

  private async removeSlot(slot: string): Promise<void> {
    try {
      await this.credentials.deleteKey(slot);
    } catch (error) {
      // Win32 CredMan 实际删除失败沿用 UNSUPPORTED 错误码，但必须抛出，不能当作平台不支持吞掉。
      if (!(isCoreError(error) && error.code === 'UNSUPPORTED' && error.detail !== WIN32_CREDMAN_FAILURE_DETAIL)) throw error;
    }
  }

  private async writeKey(bareId: string, pool: ProviderAccountPoolRecord, account: StoredProviderAccount, value: string) {
    const key = value.trim();
    if (!key) throw validationError('Empty provider key');
    await this.credentials.setKey(accountCredentialSlotId(bareId, account.id), key);
    account.keyFingerprint = computeKeyFingerprint(key);
    if (account.id === 'default' && !pool.legacyRetired) {
      // 清理失败时新键仍优先，保留旧槽位归属供重试。
      try {
        await this.removeSlot(bareId);
      } catch (error) {
        try {
          this.persist(bareId, pool);
        } catch {
          // 持久化指纹失败不能覆盖原始清理错误。
        }
        throw error;
      }
      pool.legacyRetired = true;
    }
    account.usesLegacySlot = false;
  }

  private save(input: SaveProviderAccountInput | SetProviderAccountKeyInput, restoreDefault = false) {
    return this.enqueue(async () => {
      const bareId = bareSlotId(input.providerId);
      const pool = this.pool(bareId);
      let account = pool.accounts.find(a => input.accountId !== undefined && a.id === normalize(input.accountId));
      if (!account) {
        if (restoreDefault) {
          account = defaultAccount(false);
        } else {
          if (input.accountId !== undefined) throw validationError('Unknown provider account');
          let newId: string;
          do {
            newId = 'acct_' + crypto.randomBytes(4).toString('hex');
          } while (pool.accounts.some(a => a.id === newId));
          account = { ...defaultAccount(false), id: newId, priority: 1 };
        }
        pool.accounts.push(account);
      }
      if ('label' in input) {
        account.label = input.label.trim();
        account.enabled = input.enabled ?? account.enabled;
        account.priority = input.priority ?? account.priority;
      }
      account.updatedAt = new Date().toISOString();
      storedAccount.parse(account);
      if (input.apiKey !== undefined) await this.writeKey(bareId, pool, account, input.apiKey);
      this.persist(bareId, pool);
      return input.apiKey !== undefined ? { ...account, hasApiKey: true } : this.describe(bareId, pool, account);
    });
  }

  saveAccount(input: SaveProviderAccountInput): Promise<ProviderAccountPublic> {
    return this.save(input);
  }

  setAccountKey(input: SetProviderAccountKeyInput): Promise<ProviderAccountPublic> {
    return this.save(input);
  }

  async setDefaultAccountKey(providerId: string, apiKey: string): Promise<void> {
    await this.save({ providerId, accountId: 'default', apiKey }, true);
  }

  private async clear(bareId: string, pool: ProviderAccountPoolRecord, account: StoredProviderAccount) {
    if (account.id === 'default' && !pool.legacyRetired) {
      // 先清裸槽位再持久化退役，失败时不能撤走仍在遮蔽旧键的专用凭据。
      await this.removeSlot(bareId);
      pool.legacyRetired = true;
      this.persist(bareId, pool);
    }
    await this.removeSlot(accountCredentialSlotId(bareId, account.id));
    account.keyFingerprint = null;
    account.updatedAt = new Date().toISOString();
  }

  deleteAccountKey({ providerId, accountId }: DeleteProviderAccountInput): Promise<ProviderAccountPublic> {
    return this.enqueue(async () => {
      const bareId = bareSlotId(providerId);
      const pool = this.pool(bareId);
      const account = pool.accounts.find(a => a.id === normalize(accountId));
      if (!account) throw validationError('Unknown provider account');
      await this.clear(bareId, pool, account);
      this.persist(bareId, pool);
      return { ...account, hasApiKey: false };
    });
  }

  deleteDefaultAccountKey(id: string): Promise<void> {
    return this.enqueue(async () => {
      const bareId = bareSlotId(id);
      const pool = this.pool(bareId);
      const account = pool.accounts.find(a => a.id === 'default') ?? defaultAccount(false);
      await this.clear(bareId, pool, account);
      this.persist(bareId, pool);
    });
  }

  deleteAccount({ providerId, accountId }: DeleteProviderAccountInput): Promise<{ deleted: boolean }> {
    return this.enqueue(async () => {
      const bareId = bareSlotId(providerId);
      const pool = this.pool(bareId);
      const account = pool.accounts.find(a => a.id === normalize(accountId));
      if (!account) {
        this.clearUsage(bareId, accountId);
        return { deleted: false };
      }
      await this.clear(bareId, pool, account);
      pool.accounts = pool.accounts.filter(a => a !== account);
      this.persist(bareId, pool);
      this.clearUsage(bareId, account.id);
      return { deleted: true };
    });
  }

  deleteProviderAccounts(id: string): Promise<void> {
    const bareId = bareSlotId(id);
    const key = poolKey(bareId);
    return this.enqueue(async () => {
      const existing = this.pool(bareId);
      const record: ProviderAccountPoolRecord = {
        legacyRetired: true,
        accounts: existing.accounts.map(a => ({ ...a })),
      };
      // 先落退役墓碑并保留记录，后续槽位删除失败或外部重注裸键都不会复活。
      this.persist(key, record);
      // 整个实例已删除：清掉本 ID 裸槽位残留；裸槽位未清掉时保留全部专用凭据供重试。
      await this.removeSlot(bareId);
      const remaining: StoredProviderAccount[] = [];
      let firstError: unknown;
      for (const account of record.accounts) {
        try {
          await this.removeSlot(accountCredentialSlotId(bareId, account.id));
        } catch (error) {
          firstError ??= error;
          remaining.push(account);
        }
      }
      record.accounts = remaining;
      this.clearUsage(key);
      this.persist(key, record);
      if (firstError !== undefined) throw firstError;
    });
  }

  async hydrateProvidersWithAccounts<T extends { id: string }>(providers: readonly T[], overlay?: HealthOverlay) {
    return Promise.all(providers.map(async provider => ({
      ...provider, accounts: await this.listAccounts(provider.id, overlay),
    })));
  }
}
