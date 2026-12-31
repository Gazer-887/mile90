import type { ProviderAccountHealthState } from '../../shared/contracts/provider.js';
import { CoreError } from '../errors.js';
import { isProviderNetworkFailure } from './config.js';
import { isTransientProviderTransportError } from './protocol-http.js';

export interface ProviderAccountRef {
  id: string;
  label?: string;
  priority?: number;
}

export interface ProviderAccountHealthSnapshot {
  healthState: ProviderAccountHealthState;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  lastFailureReason: string | null;
}

export interface ProviderAccountAttempt {
  first: ProviderAccountRef;
  hasAlternate(): boolean;
  succeed(account: ProviderAccountRef): void;
  cancel(account?: ProviderAccountRef): void;
  skipMissing(account: ProviderAccountRef): ProviderAccountRef | null;
  fallback(account: ProviderAccountRef, error: unknown): { to: ProviderAccountRef; reason: string } | null;
  recordFailure(account: ProviderAccountRef, error: unknown): void;
}

interface Health {
  generation: number;
  probeLeaseId: number | null;
  probeUntil: number;
  until: number;
  failures: number;
  reason: string | null;
}

const normalize = (id: string) => id.trim().toLowerCase();

function classify(error: unknown) {
  if (!error || typeof error !== 'object') return null;
  const e = error as Partial<CoreError> & { status?: number; statusCode?: number };
  if (e.name === 'AbortError' || e.code === 'VALIDATION_ERROR' || e.code === 'APPROVAL_DENIED'
    || e.code === 'ABORTED' || e.detail === 'stuck_loop_detected') return null;
  const http = Number(/^http_(\d+)$/.exec(e.detail ?? '')?.[1] ?? e.statusCode ?? e.status);
  const retry = Number.isFinite(e.retryAfterMs) ? e.retryAfterMs ?? 0 : 0;
  const rule = (base: number, cap: number, reason: string) => ({ base, cap, reason, retry });
  if ([401, 402, 403].includes(http)) return rule(300_000, 3_600_000, 'HTTP ' + http);
  if (http === 429) return rule(60_000, 900_000, 'HTTP 429');
  if ([500, 502, 503, 504, 529].includes(http)) return rule(30_000, 300_000, 'HTTP ' + http);
  if (Number.isFinite(http)) return null;
  if (['network', 'stream_disconnected', 'stream_idle_timeout'].includes(e.detail ?? '')
    || isTransientProviderTransportError(error) || isProviderNetworkFailure(error)
    || (error instanceof Error && /timeout|timed out|超时/i.test(error.name + ' ' + error.message))) {
    return rule(30_000, 300_000, '连接中断或超时');
  }
  return null;
}

export class ProviderAccountPool {
  private readonly pools = new Map<string, Map<string, Health>>();
  private serial = 0;

  constructor(private readonly nowMs: () => number, private readonly probeTimeoutMs = 120_000) {}

  reset(providerId: string, accountId?: string): void {
    if (accountId === undefined) this.clearProvider(providerId);
    else this.pools.get(normalize(providerId))?.delete(normalize(accountId));
  }

  clearProvider(providerId: string): void {
    this.pools.delete(normalize(providerId));
  }

  private state(entry: Health | undefined, now: number) {
    if (!entry?.failures) return 'ready';
    if (entry.until > now) return 'cooling';
    return entry.probeUntil > now ? 'probing' : 'half_open';
  }

  status(providerId: string, accounts: readonly ProviderAccountRef[]): Map<string, ProviderAccountHealthSnapshot> {
    const pool = this.pools.get(normalize(providerId));
    const now = this.nowMs();
    return new Map(accounts.map(account => {
      const id = normalize(account.id);
      const entry = pool?.get(id);
      const state = this.state(entry, now);
      return [id, {
        healthState: state === 'half_open' ? 'ready' : state,
        cooldownUntil: state === 'cooling' ? entry!.until : null,
        consecutiveFailures: entry?.failures ?? 0,
        lastFailureReason: entry?.reason ?? null,
      }];
    }));
  }

  start(providerId: string, accounts: readonly ProviderAccountRef[]): ProviderAccountAttempt {
    if (!accounts.length) throw new CoreError('VALIDATION_ERROR', '没有可用账号');
    const provider = normalize(providerId);
    const pool = this.pools.get(provider) ?? new Map<string, Health>();
    this.pools.set(provider, pool);
    const pending = new Map<string, ProviderAccountRef>();
    for (const a of [...accounts].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))) {
      if (!pending.has(normalize(a.id))) pending.set(normalize(a.id), a);
    }
    let active: { id: string; generation: number; lease: number | null } | null = null;
    const available = (id: string, now: number) => {
      const state = this.state(pool.get(id), now);
      return state === 'ready' || state === 'half_open';
    };
    const take = () => {
      const now = this.nowMs();
      for (const [id, account] of pending) {
        if (!available(id, now)) continue;
        pending.delete(id);
        let entry = pool.get(id);
        if (!entry) {
          entry = { generation: ++this.serial, failures: 0, reason: null, until: 0, probeUntil: 0, probeLeaseId: null };
          pool.set(id, entry);
        }
        if (entry.failures) {
          entry.probeUntil = now + this.probeTimeoutMs;
          entry.probeLeaseId = entry.generation = ++this.serial;
        }
        active = { id, generation: entry.generation, lease: entry.probeLeaseId };
        return account;
      }
      return null;
    };
    const first = take();
    if (!first) {
      const earliest = Math.min(...Array.from(pending.keys(), id => {
        const entry = pool.get(id)!;
        return Math.max(entry.until, entry.probeUntil);
      }));
      throw new CoreError('PROVIDER_ERROR', '供应商全部账号冷却中', {
        detail: 'provider_accounts_cooling', retryAfterMs: Math.max(0, earliest - this.nowMs()), recoverable: true,
      });
    }

    // 每次只结算本次持有的账号。删除或重置后即使同名重建，旧请求也不能写回。
    const settle = (account?: ProviderAccountRef) => {
      if (!active || (account && normalize(account.id) !== active.id)) return null;
      const owned = active;
      active = null;
      const entry = pool.get(owned.id);
      if (this.pools.get(provider) !== pool || entry?.generation !== owned.generation
        || entry.probeLeaseId !== owned.lease) return null;
      if (owned.lease !== null) {
        const expired = entry.probeUntil <= this.nowMs();
        entry.probeLeaseId = null;
        entry.probeUntil = 0;
        entry.generation = ++this.serial;
        if (expired) return null;
      }
      return entry;
    };
    const fail = (account: ProviderAccountRef, error: unknown) => {
      if (!active || active.id !== normalize(account.id) || this.pools.get(provider) !== pool) return null;
      const entry = settle(account);
      const failure = classify(error);
      if (!failure) return null;
      // 同代并发失败只计一次，但各请求仍可继续尝试尚未使用的备号。
      if (!entry) return failure.reason;
      const delay = Math.min(failure.cap, failure.base * 2 ** Math.min(entry.failures, 4));
      entry.failures++;
      entry.until = this.nowMs() + Math.max(delay, failure.retry);
      entry.reason = failure.reason;
      entry.generation = ++this.serial;
      return failure.reason;
    };
    return {
      first,
      hasAlternate: () => [...pending.keys()].some(id => available(id, this.nowMs())),
      succeed: account => {
        const entry = settle(account);
        if (entry?.failures) pool.delete(normalize(account.id));
      },
      cancel: account => { settle(account); },
      skipMissing: account => settle(account) ? take() : null,
      recordFailure: (account, error) => { fail(account, error); },
      fallback: (account, error) => {
        const reason = fail(account, error);
        const to = reason && take();
        return to && reason ? { to, reason } : null;
      },
    };
  }
}
