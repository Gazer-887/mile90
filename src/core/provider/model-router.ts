import { t } from '../../shared/i18n/index.js';
import type { ModelRouteGroup, ModelRouteHealthState, ModelRouteMember, ModelRouteMemberStatus } from '../../shared/contracts/routing.js';
import type { AppSettings } from '../../shared/desktop.js';
import { CoreError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { isProviderNetworkFailure } from './config.js';
import { isRetryableProviderStatus, isTransientProviderTransportError } from './protocol-http.js';

export const routeGroupKey = (sessionId: string): string => `session:routeGroup:${sessionId}`;

export function readRouteGroupId(storage: StoragePort, sessionId: string): string | null {
  const value = storage.getAppState?.(routeGroupKey(sessionId));
  return typeof value === 'string' ? value : null;
}

interface RouteFailure {
  reason: string;
  providerWide: boolean;
  retryAfterMs: number | null;
}

function classifyRouteFailure(error: unknown): RouteFailure | null {
  if (error instanceof Error && error.name === 'AbortError') return null;
  if (error instanceof CoreError && error.code !== 'PROVIDER_ERROR') return null;
  const detail = error instanceof CoreError ? error.detail : null;
  const http = /^http_(\d+)$/.exec(detail ?? '')?.[1];
  const retryAfterMs = error instanceof CoreError ? error.retryAfterMs : null;
  if (detail === 'provider_accounts_cooling') {
    return { reason: '供应商全部账号冷却中', providerWide: true, retryAfterMs };
  }
  if (http === '401' || http === '402' || http === '403') {
    return { reason: `供应商鉴权或额度受限（HTTP ${http}）`, providerWide: true, retryAfterMs };
  }
  if (http && isRetryableProviderStatus(Number(http))) {
    return { reason: http === '429' ? '模型限流（HTTP 429）' : `上游服务暂不可用（HTTP ${http}）`, providerWide: false, retryAfterMs };
  }
  if (detail === 'network' || (!http && (isProviderNetworkFailure(error) || isTransientProviderTransportError(error)))) {
    return { reason: '无法连接模型端点', providerWide: false, retryAfterMs };
  }
  const message = error instanceof Error ? `${error.name} ${error.message}` : '';
  const reason = detail === 'stream_disconnected' ? '模型流已中断'
    : detail === 'stream_idle_timeout' ? '模型流等待超时'
      : /timeout|timed out|超时/i.test(message) ? '模型请求超时'
      : /quota|rate.limit|限流|限额|额度不足/i.test(message) ? '模型额度受限' : null;
  return reason ? { reason, providerWide: false, retryAfterMs } : null;
}

export interface ModelRouteAttempt {
  first: ModelRouteMember;
  succeed(target: ModelRouteMember): void;
  cancel(target?: ModelRouteMember): void;
  fallback(target: ModelRouteMember, error: unknown): { to: ModelRouteMember; reason: string } | null;
}

interface TargetHealth {
  cooldownUntil: number | null;
  consecutiveFailures: number;
  lastFailureReason: string | null;
  probingSince: number | null;
  probeLeaseId: number | null;
  generation: number;
}

export class ModelRouter {
  private readonly health = new Map<string, TargetHealth>();
  private generation = 0;

  constructor(private readonly readSettings: () => AppSettings, private readonly nowMs: () => number,
    private readonly probeTimeoutMs = 120_000) {}

  getGroup(id: string | null): ModelRouteGroup | null {
    return id ? this.readSettings().modelRouteGroups.find(group => group.id === id) ?? null : null;
  }

  requireGroup(id: string): ModelRouteGroup {
    const group = this.getGroup(id);
    if (!group) throw new CoreError('NOT_FOUND', `未找到 模型路由组：${id}`, {
      displayMessage: () => t('errors.coreExt.routing.groupNotFound', { id }),
    });
    return group;
  }

  private memberKey(member: ModelRouteMember): string {
    return JSON.stringify([member.providerId, member.modelId]);
  }

  clearProviderCooldown(providerId: string): void {
    const id = providerId.trim().toLowerCase();
    const keys = new Set(this.health.keys());
    for (const group of this.readSettings().modelRouteGroups) {
      for (const member of group.members) keys.add(this.memberKey(member));
    }
    for (const key of keys) {
      const [provider] = JSON.parse(key) as [string, string];
      if (provider.trim().toLowerCase() === id) this.clear(key);
    }
  }

  private clear(key: string): void {
    this.health.set(key, {
      cooldownUntil: null, consecutiveFailures: 0, lastFailureReason: null,
      probingSince: null, probeLeaseId: null, generation: ++this.generation,
    });
  }

  private resolveState(entry: TargetHealth | undefined, now: number, readonly = false): ModelRouteHealthState {
    if (!entry) return 'ready';
    if (entry.probingSince !== null) {
      if (now - entry.probingSince < this.probeTimeoutMs) return 'probing';
      if (!readonly) this.release(entry);
      return 'half_open';
    }
    if (entry.cooldownUntil === null) return 'ready';
    return entry.cooldownUntil > now ? 'cooling' : 'half_open';
  }

  private release(entry: TargetHealth): void {
    entry.probingSince = entry.probeLeaseId = null;
    entry.generation = ++this.generation;
  }

  status(groupId: string, reset = false): ModelRouteMemberStatus[] {
    const now = this.nowMs();
    return this.requireGroup(groupId).members.map(member => {
      const key = this.memberKey(member);
      if (reset) this.clear(key);
      const entry = this.health.get(key);
      const state = this.resolveState(entry, now);
      return {
        ...member, state, cooldownUntil: state === 'cooling' ? entry!.cooldownUntil : null,
        consecutiveFailures: entry?.consecutiveFailures ?? 0,
        lastFailureReason: entry?.lastFailureReason ?? null, probingSince: entry?.probingSince ?? null,
      };
    });
  }

  private unavailable(group: ModelRouteGroup): never {
    const now = this.nowMs();
    let earliest = Infinity;
    for (const member of group.members) {
      const entry = this.health.get(this.memberKey(member));
      if (entry) earliest = Math.min(earliest, entry.probingSince === null
        ? entry.cooldownUntil ?? Infinity : entry.probingSince + this.probeTimeoutMs);
    }
    throw new CoreError('PROVIDER_ERROR', '路由组成员都在冷却中，可在模型设置中重置冷却。', {
      displayMessage: () => t('errors.coreExt.routing.allCoolingDown'),
      recoverable: true, detail: 'route_group_cooling',
      retryAfterMs: Number.isFinite(earliest) ? Math.max(0, earliest - now) : null,
    });
  }

  preview(group: ModelRouteGroup): ModelRouteMember {
    const now = this.nowMs();
    let candidate: ModelRouteMember | undefined;
    for (const member of group.members) {
      const state = this.resolveState(this.health.get(this.memberKey(member)), now, true);
      if (state === 'ready') return member;
      if (state === 'half_open') candidate ??= member;
    }
    return candidate ?? this.unavailable(group);
  }

  private fail(key: string, failure: RouteFailure, baseMs: number, now: number): void {
    const entry = this.health.get(key);
    const count = (entry?.consecutiveFailures ?? 0) + 1;
    const cap = Math.min(3_600_000, Math.max(baseMs * 8, 900_000));
    const backoff = baseMs * 2 ** Math.min(count - 1, 4);
    const delay = Math.min(cap, failure.retryAfterMs === null ? backoff
      : Math.max(failure.retryAfterMs, count === 1 ? 0 : backoff));
    this.health.set(key, {
      cooldownUntil: Math.max(entry?.cooldownUntil ?? 0, now + delay),
      consecutiveFailures: count, lastFailureReason: failure.reason,
      probingSince: null, probeLeaseId: null, generation: ++this.generation,
    });
  }

  start(group: ModelRouteGroup): ModelRouteAttempt {
    const pending = [...group.members];
    const excludedProviders = new Set<string>();
    // 每次只接管一个目标。全局序号同时界定同账号其他模型可被本次故障影响的范围。
    let active: { key: string; generation: number; lease: number | null; snapshot: number } | null = null;
    const take = () => {
      const now = this.nowMs();
      while (pending.length) {
        const member = pending.shift()!;
        if (excludedProviders.has(member.providerId)) continue;
        const key = this.memberKey(member);
        const entry = this.health.get(key);
        const state = this.resolveState(entry, now);
        if (state === 'cooling' || state === 'probing') continue;
        if (state === 'half_open' && entry) {
          entry.probingSince = now;
          entry.probeLeaseId = entry.generation = ++this.generation;
        }
        active = { key, generation: entry?.generation ?? 0, lease: entry?.probeLeaseId ?? null, snapshot: this.generation };
        return member;
      }
      return null;
    };
    const settle = (target?: ModelRouteMember) => {
      if (!active || (target && active.key !== this.memberKey(target))) return null;
      const current = active;
      active = null;
      const entry = this.health.get(current.key);
      const matches = (entry?.generation ?? 0) === current.generation && (entry?.probeLeaseId ?? null) === current.lease;
      const valid = matches && (current.lease === null || this.resolveState(entry, this.nowMs()) === 'probing');
      return { ...current, entry, valid };
    };
    const cancel = (target?: ModelRouteMember) => {
      const owned = settle(target);
      if (owned?.valid && owned.lease !== null && owned.entry) this.release(owned.entry);
    };
    return {
      first: take() ?? this.unavailable(group),
      cancel,
      succeed: target => {
        const owned = settle(target);
        if (!owned?.valid) return;
        // 健康 ready 并发请求的成功无需改写健康表；无条件 clear 会推进 generation 并吞掉并发请求随后的真实故障。
        if (owned.lease !== null || (owned.entry && (owned.entry.cooldownUntil !== null ||
            owned.entry.consecutiveFailures !== 0 || owned.entry.probingSince !== null))) {
          this.clear(owned.key);
        }
      },
      fallback: (target, error) => {
        const failure = classifyRouteFailure(error);
        if (!failure) {
          cancel(target);
          return null;
        }
        const owned = settle(target);
        if (!owned) return null;
        if (failure.providerWide) excludedProviders.add(target.providerId);
        if (owned.valid) {
          const keys = new Set([owned.key]);
          if (failure.providerWide) {
            for (const route of [group, ...this.readSettings().modelRouteGroups]) {
              for (const member of route.members) {
                if (member.providerId === target.providerId) keys.add(this.memberKey(member));
              }
            }
          }
          const now = this.nowMs();
          for (const key of keys) {
            if ((this.health.get(key)?.generation ?? 0) <= owned.snapshot) {
              this.fail(key, failure, group.cooldownSec * 1000, now);
            }
          }
        }
        const to = take();
        return to ? { to, reason: failure.reason } : null;
      },
    };
  }
}
