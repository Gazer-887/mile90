import { useI18n } from '@renderer/i18n';
import React, { useEffect, useState } from 'react';
import { TimerReset } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';

export interface RateLimitInfo {
  kind?: 'rate_limit' | 'route_group_cooling';
  rateLimited: boolean;
  retryAfterMs: number | null;
  providerId: string | null;
  modelId: string | null;
}

/** 同时支持结构化 HTTP 状态与旧版供应商限流报错。 */
export function extractRateLimit(error: unknown): RateLimitInfo {
  const source = (error && typeof error === 'object' ? error : {}) as {
    message?: unknown;
    code?: unknown;
    detail?: unknown;
    retryAfterMs?: unknown;
    providerId?: unknown;
    modelId?: unknown;
  };
  const message = typeof source.message === 'string' ? source.message : '';
  const detail = typeof source.detail === 'string' ? source.detail : '';
  const cooling = detail === 'route_group_cooling';
  const rateLimited = cooling || detail === 'http_429'
    || (!/^http_[0-9]{3}$/.test(detail)
      && (source.code === undefined || source.code === 'PROVIDER_ERROR')
      && /\b429\b|rate.?limit|too many requests/i.test(message));
  const retryAfterMs = rateLimited && typeof source.retryAfterMs === 'number' && Number.isFinite(source.retryAfterMs)
    ? Math.max(0, source.retryAfterMs)
    : null;
  return {
    ...(cooling ? { kind: 'route_group_cooling' as const } : {}),
    rateLimited,
    retryAfterMs,
    providerId: typeof source.providerId === 'string' ? source.providerId : null,
    modelId: typeof source.modelId === 'string' ? source.modelId : null,
  };
}

export function isRateLimitError(error: unknown): boolean {
  return extractRateLimit(error).rateLimited;
}

/** `01:30` / `1:01:30`；倒计时归零后返回 `0:00`。 */
export function formatCountdown(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export interface RateLimitActionBarProps {
  error: unknown;
  occurredAt?: string | null;
  onSwitchModel?: () => void;
  className?: string;
}

export const RateLimitActionBar: React.FC<RateLimitActionBarProps> = ({
  error,
  occurredAt,
  onSwitchModel,
  className = '',
}) => {
  const { t } = useI18n();
  const info = extractRateLimit(error);
  const [remaining, setRemaining] = useState<number | null>(null);
  const retryAfterMs = info.retryAfterMs;

  useEffect(() => {
    if (retryAfterMs === null) {
      setRemaining(null);
      return undefined;
    }
    const startedAt = Date.parse(occurredAt ?? '');
    const deadline = (Number.isFinite(startedAt) ? startedAt : Date.now()) + retryAfterMs;
    const left = () => Math.max(0, deadline - Date.now());
    setRemaining(left());
    if (left() === 0) return undefined;
    const timer = globalThis.setInterval(() => {
      const next = left();
      setRemaining(next);
      if (next === 0) globalThis.clearInterval(timer);
    }, 1000);
    return () => globalThis.clearInterval(timer);
  }, [error, occurredAt, retryAfterMs]);

  if (!info.rateLimited) return null;
  const countdown = formatCountdown(remaining);

  return (
    <div
      role="status"
      data-testid="rate-limit-action-bar"
      className={[
        'flex flex-wrap items-center gap-2 rounded-[var(--radius-tag)] border border-[var(--status-warning)]/45 bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)]',
        className,
      ].join(' ')}
    >
      <TimerReset className="icon-14 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
      <span className="font-medium text-[var(--text-primary)]">{t(info.kind === 'route_group_cooling' ? 'chat.routeGroupCoolingTitle' : 'chat.rateLimitTitle')}</span>
      {countdown && remaining !== 0 ? (
        <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
          {t('chat.rateLimitCountdown', { time: countdown })}
        </span>
      ) : remaining === 0 ? (
        <span className="text-[var(--text-secondary)]">{t('chat.rateLimitNow')}</span>
      ) : null}
      {info.providerId ? (
        <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
          {info.providerId}{info.modelId ? `/${info.modelId}` : ''}
        </span>
      ) : null}
      {onSwitchModel ? (
        <Button
          size="sm"
          variant="secondary"
          className="ml-auto"
          data-testid="rate-limit-switch-model"
          onClick={onSwitchModel}
        >
          {t('chat.switchModel')}
        </Button>
      ) : null}
    </div>
  );
};
