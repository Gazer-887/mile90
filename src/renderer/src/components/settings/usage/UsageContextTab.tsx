import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, Copy, Scissors } from 'lucide-react';
import type {
  ContextXrayLayer,
  ContextXraySettingsSection,
  ContextXraySnapshot,
} from '@shared/contracts';
import type { ContextHealthItem, ContextHealthLayer } from '@shared/usage-analytics';
import { ContextXrayView } from '@renderer/components/chat/ContextXrayPanel';
import { maskSessionTitle } from './privacy-mask';

const XRAY_LAYERS = new Set<string>([
  'system', 'environment', 'instructions', 'skills', 'rules', 'memory', 'team',
  'subagents', 'plan', 'history', 'hooks', 'tools', 'mcp', 'input',
]);

export function contextSeverityScore(item: ContextHealthItem): number {
  return (item.cacheBreak ? 4 : 0)
    + (item.highPressure ? 3 : 0)
    + Math.min(2, item.duplicateCount > 0 ? 1 : 0)
    + Math.min(1, item.prunedToolCount > 0 ? 1 : 0);
}

function toXrayLayer(layer: string): ContextXrayLayer {
  return XRAY_LAYERS.has(layer) ? (layer as ContextXrayLayer) : 'history';
}

function toXrayItem(layer: ContextHealthLayer) {
  return {
    key: layer.key,
    layer: toXrayLayer(layer.layer),
    label: layer.label,
    detail: null,
    tokens: layer.tokens,
    blockable: false,
    blocked: false,
    injected: true,
    lockedReason: null,
    settingsSection: null,
    duplicateOf: layer.duplicateOf,
    affectsPrefixCache: layer.affectsPrefixCache,
  };
}

export function contextHealthToSnapshot(item: ContextHealthItem): ContextXraySnapshot {
  return {
    sessionId: item.sessionId,
    turnId: null,
    recordedAt: null,
    estimated: true,
    prunedToolCount: item.prunedToolCount,
    totalTokens: item.totalTokens,
    items: item.layers.map(toXrayItem),
    emptyLayers: [],
    blockedKeys: [],
  };
}

export interface UsageContextTabProps {
  items: readonly ContextHealthItem[];
  loading?: boolean;
  privacyMaskEnabled: boolean;
  onOpenSettings?: (section: 'agents-behavior' | 'agents-skills' | 'agents-memory') => void;
  onJumpToSession?: (sessionId: string) => void;
}

export const UsageContextTab: React.FC<UsageContextTabProps> = ({
  items,
  loading = false,
  privacyMaskEnabled,
  onOpenSettings,
  onJumpToSession,
}) => {
  const { t } = useI18n();
  const sorted = useMemo(
    () => [...items].sort((left, right) => {
      const severity = contextSeverityScore(right) - contextSeverityScore(left);
      return severity !== 0 ? severity : right.ratio - left.ratio;
    }),
    [items],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    if (sorted.length === 0) return;
    if (!selectedId || !sorted.some((item) => item.sessionId === selectedId)) {
      setSelectedId(sorted[0].sessionId);
    }
  }, [sorted, selectedId]);
  const selected = sorted.find((item) => item.sessionId === selectedId) ?? sorted[0] ?? null;
  const snapshot = useMemo(() => (selected ? contextHealthToSnapshot(selected) : null), [selected]);

  if (items.length === 0) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-6 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
        {loading ? t('settings.a.usageV2.loading') : t('settings.a.usageV2.context.empty')}
      </div>
    );
  }

  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.4fr)]">
      <section className="space-y-1.5" aria-label={t('settings.a.usageV2.context.title')}>
        {sorted.map((item) => {
          const active = item.sessionId === selected?.sessionId;
          const ratio = Math.max(0, item.ratio * 100);
          return (
            <button
              key={item.sessionId}
              type="button"
              data-testid="usage-context-session"
              aria-pressed={active}
              onClick={() => setSelectedId(item.sessionId)}
              className={[
                'w-full space-y-1 rounded-[var(--radius-tag)] border px-2.5 py-2 text-left transition-colors cursor-pointer',
                active
                  ? 'border-[var(--border-strong)] bg-[var(--bg-active)]'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-island)] hover:bg-[var(--bg-hover)]',
              ].join(' ')}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                  {maskSessionTitle(item.title, privacyMaskEnabled)}
                </span>
                <span className={[
                  'shrink-0 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)]',
                  ratio > 75 ? 'text-[var(--status-warning)]' : 'text-[var(--text-secondary)]',
                ].join(' ')}>
                  {ratio.toFixed(0)}%
                </span>
              </span>
              <span className="flex flex-wrap items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {item.cacheBreak ? (
                  <span className="inline-flex items-center gap-0.5 text-[var(--status-danger)]">
                    <AlertTriangle className="icon-12" aria-hidden="true" />
                    {t('settings.a.usageV2.context.cacheBreak')}
                  </span>
                ) : null}
                {item.duplicateCount > 0 ? (
                  <span className="inline-flex items-center gap-0.5">
                    <Copy className="icon-12" aria-hidden="true" />
                    {t('settings.a.usageV2.context.duplicates', { count: item.duplicateCount })}
                  </span>
                ) : null}
                {item.prunedToolCount > 0 ? (
                  <span className="inline-flex items-center gap-0.5">
                    <Scissors className="icon-12" aria-hidden="true" />
                    {t('settings.a.usageV2.context.prunedShort', { count: item.prunedToolCount })}
                  </span>
                ) : null}
              </span>
              <span aria-hidden="true" className="block h-1 w-full overflow-hidden rounded-full bg-[var(--bg-active)]">
                <span
                  className="block h-full rounded-full"
                  style={{
                    width: `${Math.min(100, ratio)}%`,
                    backgroundColor: ratio > 75 ? 'var(--status-warning)' : 'var(--accent)',
                  }}
                />
              </span>
            </button>
          );
        })}
      </section>

      <section className="min-w-0 space-y-2">
        {selected ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-[length:var(--fs-base)] font-medium text-[var(--text-primary)]">
                  {maskSessionTitle(selected.title, privacyMaskEnabled)}
                </div>
                <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.usageV2.context.sourceHint')}
                </div>
              </div>
              {onJumpToSession ? (
                <button
                  type="button"
                  onClick={() => onJumpToSession(selected.sessionId)}
                  className="inline-flex items-center gap-1 rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {t('settings.a.usageV2.sessions.jump')}
                  <ArrowRight className="icon-12" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3">
              <ContextXrayView
                snapshot={snapshot}
                onOpenSettings={(section: ContextXraySettingsSection) => {
                  const fallback = section === 'agents-memory'
                    || section === 'agents-skills'
                    || section === 'agents-hooks'
                    || section === 'agents-mcp'
                    || section === 'agents-subagents'
                    || section === 'tools'
                    ? section
                    : 'agents-memory';
                  if (fallback === 'tools') onOpenSettings?.('agents-behavior');
                  else if (fallback === 'agents-hooks' || fallback === 'agents-mcp' || fallback === 'agents-subagents') onOpenSettings?.('agents-memory');
                  else onOpenSettings?.(fallback);
                }}
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--fs-xs)]">
              <span className="text-[var(--text-muted)]">{t('settings.a.usageV2.context.quickTitle')}</span>
              {([
                ['agents-behavior', 'settings.a.usageV2.context.quick.compaction'],
                ['agents-skills', 'settings.a.usageV2.context.quick.skills'],
                ['agents-memory', 'settings.a.usageV2.context.quick.rules'],
              ] as const).map(([section, labelKey]) => (
                <button
                  key={section}
                  type="button"
                  onClick={() => onOpenSettings?.(section)}
                  className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
};