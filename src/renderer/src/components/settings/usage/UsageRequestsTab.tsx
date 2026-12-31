import { useI18n } from '@renderer/i18n';
import React, { useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Crosshair } from 'lucide-react';
import type { UsageRequestItem, UsageRequestsResult } from '@shared/usage-analytics';
import { Button } from '@renderer/components/ui/Button';
import { formatCompactCnTokens } from './LegacyUsageStatsView';
import { maskMoney, maskSessionTitle } from './privacy-mask';
import { formatUsageCost } from './UsageOverviewTab';

export function formatUsageDateTime(iso: string | null | undefined, locale: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatDurationMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

export interface UsageRequestsTabProps {
  result: UsageRequestsResult | null;
  page: number;
  pageSize: number;
  loading?: boolean;
  privacyMaskEnabled: boolean;
  onPageChange: (page: number) => void;
  onJumpToTurn?: (sessionId: string, turnId: string) => void;
}

export const UsageRequestsTab: React.FC<UsageRequestsTabProps> = ({
  result,
  page,
  pageSize,
  loading = false,
  privacyMaskEnabled,
  onPageChange,
  onJumpToTurn,
}) => {
  const { t, locale } = useI18n();
  const est = t('settings.a.usageV2.est');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const items = result?.items ?? [];
  const total = result?.total ?? 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
            {t('settings.a.usageV2.requests.title')}
          </div>
          <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('settings.a.usageV2.requests.zeroRawNote')}
          </p>
        </div>
        <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('settings.a.usageV2.requests.count', { total: total.toLocaleString(locale) })}
        </span>
      </div>

      {items.length === 0 ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
          {loading ? t('settings.a.usageV2.loading') : t('settings.a.usageV2.requests.empty')}
        </div>
      ) : (
        <div className="overflow-x-auto no-scrollbar-x">
          <div className="min-w-[560px] space-y-1">
            <div className="grid grid-cols-[104px_minmax(0,1.5fr)_56px_64px_76px_84px_76px] gap-2 px-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span>{t('settings.a.usageV2.requests.time')}</span>
              <span>{t('settings.a.usageV2.requests.model')}</span>
              <span>{t('settings.a.usageV2.requests.role')}</span>
              <span>{t('settings.a.usageV2.requests.status')}</span>
              <span className="text-right">{t('settings.a.usageV2.requests.tokens')}</span>
              <span className="text-right">{t('settings.a.usageV2.requests.cost')}</span>
              <span className="text-right">{t('settings.a.usageV2.requests.duration')}</span>
            </div>

            {items.map((item) => {
              const threshold = item.thresholdTokens ?? 200_000;
              const expanded = expandedId === item.id;
              const ratio = item.contextInputTokens != null && item.contextWindowTokens != null
                && item.contextWindowTokens > 0
                ? Math.max(0, Math.min(999, (item.contextInputTokens / item.contextWindowTokens) * 100))
                : null;
              return (
                <div key={item.id} className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-island)]">
                  <button
                    type="button"
                    data-testid="usage-request-row"
                    aria-expanded={expanded}
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    className="grid w-full grid-cols-[104px_minmax(0,1.5fr)_56px_64px_76px_84px_76px] items-center gap-2 px-2 py-1.5 text-left text-[length:var(--fs-xs)] hover:bg-[var(--bg-hover)] cursor-pointer rounded-[var(--radius-tag)]"
                  >
                    <span className="truncate font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {formatUsageDateTime(item.createdAt, locale)}
                    </span>
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                        {item.providerId}/{item.modelId}
                      </span>
                      {item.sessionTitle ? (
                        <span className="min-w-0 max-w-[40%] truncate text-[var(--text-muted)]">
                          {maskSessionTitle(item.sessionTitle, privacyMaskEnabled)}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-[var(--text-secondary)]">
                      {item.role === 'main'
                        ? t('settings.a.usageV2.role.main')
                        : item.role === 'auxiliary'
                          ? t('settings.a.usageV2.role.auxiliary')
                          : item.role}
                    </span>
                    <span className={item.status === 'failed' ? 'text-[var(--status-danger)]' : 'text-[var(--text-secondary)]'}>
                      {item.status === 'completed'
                        ? t('settings.a.usageV2.status.completed')
                        : item.status === 'failed'
                          ? t('settings.a.usageV2.status.failed')
                          : item.status === 'stopped'
                            ? t('settings.a.usageV2.status.stopped')
                            : item.status}
                    </span>
                    <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {formatCompactCnTokens(item.totalTokens, locale)}
                    </span>
                    <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {item.billingStatus === 'subscription-included' ? t('settings.catalog.included')
                        : item.billingStatus === 'unknown' ? t('settings.catalog.unpriced')
                        : <>{est} {maskMoney(formatUsageCost(item.estimatedCostUsd, item.estimatedCostCny, locale), privacyMaskEnabled)}</>}
                    </span>
                    <span className="flex items-center justify-end gap-1 font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                      {formatDurationMs(item.totalDurationMs)}
                      {expanded
                        ? <ChevronUp className="icon-12 shrink-0" aria-hidden="true" />
                        : <ChevronDown className="icon-12 shrink-0" aria-hidden="true" />}
                    </span>
                  </button>

                  {expanded ? (
                    <div
                      data-testid="usage-request-detail"
                      className="space-y-2 border-t border-[var(--border-hairline)] px-3 py-2.5 text-[length:var(--fs-xs)]"
                    >
                      {item.billingStatus !== 'unknown' && item.billingStatus !== 'subscription-included' &&
                        (item.appliedLongContextTier || item.appliedOffPeakDiscount) && (
                        <div className="flex flex-wrap gap-2 text-[var(--text-secondary)]">
                          {item.appliedLongContextTier && <span>{t('settings.catalog.tier', {
                            limit: threshold % 1000 === 0 ? threshold / 1000 + 'k' : String(threshold),
                          })}</span>}
                          {item.appliedOffPeakDiscount && <span>{t('settings.catalog.discount', {
                            rate: new Intl.NumberFormat(locale, { maximumSignificantDigits: 6 })
                              .format((item.discountMultiplier ?? 0.5) * (locale === 'zh-CN' ? 10 : 100)),
                          })}</span>}
                        </div>
                      )}
                      <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
                        <DetailRow label={t('settings.a.usageV2.requests.inputTokens')} value={formatCompactCnTokens(item.inputTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.uncachedInput')} value={formatCompactCnTokens(item.uncachedInputTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.outputTokens')} value={formatCompactCnTokens(item.outputTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.cacheRead')} value={formatCompactCnTokens(item.cacheReadTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.cacheWrite')} value={formatCompactCnTokens(item.cacheWriteTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.reasoning')} value={formatCompactCnTokens(item.reasoningTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.total')} value={formatCompactCnTokens(item.totalTokens, locale)} />
                        <DetailRow label={t('settings.a.usageV2.requests.outputDuration')} value={formatDurationMs(item.outputDurationMs)} />
                        <DetailRow label={t('settings.a.usageV2.requests.totalDuration')} value={formatDurationMs(item.totalDurationMs)} />
                        <DetailRow
                          label={t('settings.a.usageV2.requests.contextRatio')}
                          value={ratio != null ? `${ratio.toFixed(1)}%` : '—'}
                        />
                      </div>
                      {(item.redactedCount ?? 0) > 0 ? (
                        <div className="text-[var(--text-secondary)]">
                          {t('settings.a.usageV2.requests.redacted', { count: item.redactedCount ?? 0 })}
                        </div>
                      ) : null}
                      {item.errorSummary ? (
                        <div className="rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-2 py-1 text-[var(--status-danger)] break-words">
                          <span className="text-[var(--text-muted)]">
                            {t('settings.a.usageV2.requests.errorSummary')}{' '}
                          </span>
                          {item.errorSummary}
                        </div>
                      ) : null}
                      {item.sessionId && item.turnId && onJumpToTurn ? (
                        <div className="pt-0.5">
                          <Button
                            size="sm"
                            variant="secondary"
                            data-testid="usage-jump-turn"
                            leftIcon={<Crosshair className="icon-14" aria-hidden="true" />}
                            onClick={() => onJumpToTurn(item.sessionId!, item.turnId!)}
                          >
                            {t('settings.a.usageV2.requests.jumpTurn')}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <UsagePagination total={total} page={page} pageSize={pageSize} loading={loading} onPageChange={onPageChange} />
    </div>
  );
};

export function UsagePagination({ total, page, pageSize, loading, onPageChange }: {
  total: number;
  page: number;
  pageSize: number;
  loading: boolean;
  onPageChange: (page: number) => void;
}) {
  const { t, locale } = useI18n();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('settings.a.usageV2.requests.page', {
            page: Math.min(page + 1, pages),
            pages,
            total: total.toLocaleString(locale),
          })}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={page <= 0 || loading}
            onClick={() => onPageChange(Math.max(0, page - 1))}
            leftIcon={<ChevronLeft className="icon-14" aria-hidden="true" />}
          >
            {t('settings.a.usageV2.requests.prev')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={page + 1 >= pages || loading}
            onClick={() => onPageChange(Math.min(pages - 1, page + 1))}
            rightIcon={<ChevronRight className="icon-14" aria-hidden="true" />}
          >
            {t('settings.a.usageV2.requests.next')}
          </Button>
        </div>
      </div>
  );
}

const DetailRow: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="flex items-center justify-between gap-2">
    <span className="text-[var(--text-muted)]">{label}</span>
    <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">{value}</span>
  </div>
);

export function formatUsageRequestRow(item: UsageRequestItem): string {
  return `${item.providerId}/${item.modelId}`;
}
