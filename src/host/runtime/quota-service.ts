/**
 * Host-side quota service: merges passively sniffed response headers, live
 * adapter results and local rule estimates, then persists a bounded cache in
 * `app_state['provider_quota_cache_v1']`.
 */
import {
  evaluateLocalQuotaRules,
  parseQuotaHeaders,
  type ProviderQuotaAdapter,
  type QuotaHeaderInput,
  type QuotaProviderRef,
  type QuotaUsageSample,
} from '../../core/provider/quota-tracker.js';
import type { AppSettings } from '../../shared/desktop.js';
import type { QuotaWindow } from '../../shared/usage-analytics.js';

const QUOTA_CACHE_KEY = 'provider_quota_cache_v1';
const MAX_CACHED_WINDOWS = 400;

export interface QuotaStateStore {
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;
}

export interface QuotaServiceOptions {
  storage: QuotaStateStore;
  getSettings?: () => Pick<AppSettings, 'localQuotaRules'> | null;
  now?: () => number;
}

export interface ProviderHttpResponseInfo {
  accountId?: string | null;
  providerId: string;
  modelId: string;
  status: number;
  headers: QuotaHeaderInput;
  nowMs: number;
}

interface QuotaCacheFile {
  windows: QuotaWindow[];
  updatedAt: string;
}

function isQuotaWindow(value: unknown): value is QuotaWindow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && record.id.length > 0 &&
    typeof record.providerId === 'string' && record.providerId.length > 0 &&
    (record.modelId == null || typeof record.modelId === 'string') &&
    typeof record.label === 'string' &&
    ['subscription', 'wallet', 'local'].some((kind) => kind === record.kind) &&
    ['requests', 'tokens', 'credits', 'USD', 'CNY', 'percent'].some((unit) => unit === record.unit) &&
    ['live-api', 'response-header', 'gateway-sync', 'local-estimate'].some((source) => source === record.source) &&
    typeof record.updatedAt === 'string' && Number.isFinite(Date.parse(record.updatedAt)) &&
    (record.resetsAt == null || (typeof record.resetsAt === 'string' && Number.isFinite(Date.parse(record.resetsAt)))) &&
    [record.used, record.limit, record.remaining, record.burnRatePerHour]
      .every((amount) => amount == null || (typeof amount === 'number' && Number.isFinite(amount)));
}

export class QuotaService {
  private readonly adapters: ProviderQuotaAdapter[] = [];
  private readonly storage: QuotaStateStore;
  private readonly getSettings?: QuotaServiceOptions['getSettings'];
  private readonly now: () => number;
  private windows: QuotaWindow[] = [];
  private loaded = false;

  constructor(options: QuotaServiceOptions) {
    this.storage = options.storage;
    this.getSettings = options.getSettings;
    this.now = options.now ?? (() => Date.now());
  }

  /** 注册宿主提供的配额查询适配器，同一 ID 只保留首次注册。 */
  registerAdapter(adapter: ProviderQuotaAdapter): void {
    if (!adapter || typeof adapter.id !== 'string' || !adapter.id) return;
    if (this.adapters.some((existing) => existing.id === adapter.id)) return;
    this.adapters.push(adapter);
  }

  listAdapters(): readonly ProviderQuotaAdapter[] {
    return [...this.adapters];
  }

  /**
   * Passive sniffing entry point wired into provider `onResponse`.
   * Never throws: quota telemetry must not break a model call.
   */
  observeHttpResponse(info: ProviderHttpResponseInfo): void {
    try {
      const windows = parseQuotaHeaders(
        info.providerId,
        info.modelId,
        info.headers,
        info.nowMs,
        info.status,
        info.accountId,
      );
      this.ensureLoaded();
      if (info.status >= 200 && info.status < 300) {
        const account = info.accountId?.trim() || null;
        const active = this.windows.filter((window) => !(
          window.source === 'response-header' && window.id.endsWith(':retry-after')
          && (window.accountId ?? null) === account
          && window.providerId === info.providerId && window.modelId === info.modelId
        ));
        if (active.length !== this.windows.length) {
          this.windows = active;
          this.mergeWindows(windows);
          return;
        }
      }
      if (windows.length === 0) return;
      this.mergeWindows(windows);
    } catch {
      // Ignore malformed headers; the next response can refresh the cache.
    }
  }

  listWindows(filter: { accountId?: string | null; providerId?: string | null; modelId?: string | null } = {}): QuotaWindow[] {
    this.ensureLoaded();
    const now = this.now();
    const account = filter.accountId?.trim() || null;
    return this.windows.filter((window) => {
      if (account && window.accountId !== account) return false;
      if (filter.providerId && window.providerId !== filter.providerId) return false;
      if (filter.modelId && window.modelId && window.modelId !== filter.modelId) return false;
      if (window.source === 'response-header' && window.resetsAt && Date.parse(window.resetsAt) <= now) return false;
      return true;
    });
  }

  async fetchQuota(provider: QuotaProviderRef): Promise<QuotaWindow[]> {
    const nowMs = this.now();
    const collected: QuotaWindow[] = [];
    for (const adapter of this.adapters) {
      try {
        if (!adapter.supports(provider)) continue;
        const windows = await adapter.fetchQuota(provider, { nowMs });
        for (const window of windows) {
          if (isQuotaWindow(window) && window.providerId === provider.providerId) collected.push(window);
        }
      } catch {
        // One adapter failing must not hide windows from the others.
      }
    }
    if (collected.length > 0) this.mergeWindows(collected);
    return collected;
  }

  /**
   * Recompute local rule windows from recorded usage samples. Local estimates
   * replace previous local estimates but leave header/live windows intact.
   */
  refreshLocalEstimates(
    samples: readonly QuotaUsageSample[],
    nowMs: number = this.now(),
  ): QuotaWindow[] {
    const rules = this.getSettings?.()?.localQuotaRules ?? [];
    const windows = evaluateLocalQuotaRules(rules, samples, nowMs);
    this.mergeWindows(windows, { replaceSource: 'local-estimate' });
    return windows;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = this.storage.getAppState?.(QUOTA_CACHE_KEY);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
      const cached = (raw as Partial<QuotaCacheFile>).windows;
      if (Array.isArray(cached)) {
        this.windows = cached.filter(isQuotaWindow).slice(0, MAX_CACHED_WINDOWS);
      }
    } catch {
      this.windows = [];
    }
  }

  private mergeWindows(
    incoming: readonly QuotaWindow[],
    options: { replaceSource?: QuotaWindow['source'] } = {},
  ): void {
    this.ensureLoaded();
    const merged = new Map<string, QuotaWindow>();
    for (const window of this.windows) {
      if (options.replaceSource && window.source === options.replaceSource) continue;
      merged.set(window.id, window);
    }
    for (const window of incoming) merged.set(window.id, window);
    this.windows = Array.from(merged.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_CACHED_WINDOWS);
    try {
      const cache: QuotaCacheFile = {
        windows: this.windows,
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.storage.setAppState?.(QUOTA_CACHE_KEY, cache);
    } catch {
      // Cache persistence is best-effort; the in-memory view stays usable.
    }
  }
}
