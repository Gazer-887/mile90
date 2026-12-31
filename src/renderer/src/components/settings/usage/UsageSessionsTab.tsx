import { useI18n } from '@renderer/i18n';
import React from 'react';
import { ExternalLink } from 'lucide-react';
import type { UsageSessionsResult } from '@shared/usage-analytics';
import { IconButton } from '@renderer/components/ui/IconButton';
import { formatCompactCnTokens } from './LegacyUsageStatsView';
import { maskMoney, maskSessionTitle } from './privacy-mask';
import { formatUsageCost } from './UsageOverviewTab';
import { formatUsageDateTime } from './UsageRequestsTab';

export interface UsageSessionsTabProps {
  result: UsageSessionsResult | null;
  loading?: boolean;
  privacyMaskEnabled: boolean;
  onJumpToSession?: (sessionId: string) => void;
}

export const UsageSessionsTab: React.FC<UsageSessionsTabProps> = ({
  result,
  loading = false,
  privacyMaskEnabled,
  onJumpToSession,
}) => {
  const { t, locale } = useI18n();
  const est = t('settings.a.usageV2.est');
  const items = result?.items ?? [];

  if (items.length === 0) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
        {loading ? t('settings.a.usageV2.loading') : t('settings.a.usageV2.sessions.empty')}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
          {t('settings.a.usageV2.sessions.title')}
        </div>
        <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('settings.a.usageV2.requests.count', { total: (result?.total ?? 0).toLocaleString(locale) })}
        </span>
      </div>

      {/* D#52：跳转操作放在横向滚动区之外，窄窗（~900px）也始终看得到、点得到。 */}
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2 px-2">
          <div className="min-w-0 flex-1 overflow-x-auto no-scrollbar-x">
            <div className="grid min-w-[520px] grid-cols-[minmax(0,1.8fr)_52px_52px_84px_96px_64px_100px] gap-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span>{t('settings.a.usageV2.sessions.session')}</span>
              <span className="text-right">{t('settings.a.usageV2.sessions.calls')}</span>
              <span className="text-right">{t('settings.a.usageV2.sessions.failed')}</span>
              <span className="text-right">{t('settings.a.usageV2.sessions.tokens')}</span>
              <span className="text-right">{t('settings.a.usageV2.sessions.cost')}</span>
              <span className="text-right">{t('settings.a.usageV2.sessions.maxContext')}</span>
              <span>{t('settings.a.usageV2.sessions.lastActive')}</span>
            </div>
          </div>
          <span className="w-7 shrink-0" aria-hidden="true" />
        </div>
        {items.map((item) => (
          <div
            key={item.sessionId}
            data-testid="usage-session-row"
            className="flex min-w-0 items-center gap-2 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2 py-1.5 text-[length:var(--fs-xs)]"
          >
            <div className="min-w-0 flex-1 overflow-x-auto no-scrollbar-x">
              <div className="grid min-w-[520px] grid-cols-[minmax(0,1.8fr)_52px_52px_84px_96px_64px_100px] items-center gap-2">
                <span className="min-w-0 truncate text-[var(--text-primary)]" title={maskSessionTitle(item.title, privacyMaskEnabled) || undefined}>
                  {maskSessionTitle(item.title, privacyMaskEnabled) || t('settings.a.usageV2.sessions.untitled')}
                </span>
                <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                  {item.calls.toLocaleString(locale)}
                </span>
                <span className={item.failedCalls > 0
                  ? 'text-right font-[family-name:var(--font-mono)] text-[var(--status-danger)]'
                  : 'text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]'}
                >
                  {item.failedCalls.toLocaleString(locale)}
                </span>
                <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                  {formatCompactCnTokens(item.totalTokens, locale)}
                </span>
                <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                  {est} {maskMoney(formatUsageCost(item.estimatedCostUsd, item.estimatedCostCny, locale), privacyMaskEnabled)}
                </span>
                <span className="text-right font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                  {(item.maxContextRatio * 100).toFixed(0)}%
                </span>
                <span className="truncate font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                  {formatUsageDateTime(item.lastActiveAt, locale)}
                </span>
              </div>
            </div>
            <IconButton
              label={t('settings.a.usageV2.sessions.jump')}
              size="sm"
              className="shrink-0"
              disabled={!onJumpToSession}
              onClick={() => onJumpToSession?.(item.sessionId)}
            >
              <ExternalLink className="icon-14" aria-hidden="true" />
            </IconButton>
          </div>
        ))}
      </div>
    </div>
  );
};
