import { useI18n } from '@renderer/i18n';
import React from 'react';
import { Download, Eye, EyeOff, RefreshCw, SlidersHorizontal } from 'lucide-react';
import type { Project, ProviderConfigPublic } from '@shared/contracts';
import type { UsageQueryFilter, UsageRange } from '@shared/usage-analytics';
import type { TranslationKey } from '@shared/i18n';
import { Button } from '@renderer/components/ui/Button';
import { FIELD_INPUT } from '@renderer/components/settings/utils/settings-prefs';
import { maskSessionTitle } from './privacy-mask';

const RANGE_OPTIONS = [
  ['today', 'settings.a.usageV2.range.today'],
  ['7d', 'settings.a.usageV2.range.7d'],
  ['30d', 'settings.a.usageV2.range.30d'],
  ['90d', 'settings.a.usageV2.range.90d'],
  ['all', 'settings.a.usageV2.range.all'],
] as const satisfies ReadonlyArray<readonly [UsageRange, TranslationKey]>;

export interface UsageFilterBarProps {
  filter: UsageQueryFilter;
  onChange: (next: UsageQueryFilter) => void;
  projects: readonly Project[];
  providers: readonly ProviderConfigPublic[];
  privacyMaskEnabled: boolean;
  onTogglePrivacy: () => void;
  onExport: () => void;
  exporting?: boolean;
  onRefresh: () => void;
  loading?: boolean;
  onOpenQuotaRules?: () => void;
}

export const UsageFilterBar: React.FC<UsageFilterBarProps> = ({
  filter,
  onChange,
  projects,
  providers,
  privacyMaskEnabled,
  onTogglePrivacy,
  onExport,
  exporting = false,
  onRefresh,
  loading = false,
  onOpenQuotaRules,
}) => {
  const { t } = useI18n();

  const modelOptions = providers
    .filter((provider) => !filter.providerId || provider.id === filter.providerId)
    .flatMap((provider) => {
      const ids = new Set<string>();
      if (provider.defaultModelId) ids.add(provider.defaultModelId);
      for (const id of provider.models ?? []) if (id.trim()) ids.add(id.trim());
      return Array.from(ids).map((modelId) => ({
        value: JSON.stringify([provider.id, modelId]),
        modelId,
        providerId: provider.id,
      }));
    });
  const selectedModel = filter.providerId && filter.modelId
    ? JSON.stringify([filter.providerId, filter.modelId])
    : '';

  const setRange = (range: UsageRange) => {
    onChange({ ...filter, range });
  };
  const setProject = (value: string) => {
    onChange({ ...filter, projectId: value || null });
  };
  const setProvider = (value: string) => {
    onChange({
      ...filter,
      providerId: value || null,
      modelId: filter.providerId === (value || null) ? filter.modelId : null,
    });
  };
  const setModel = (value: string) => {
    if (!value) {
      onChange({ ...filter, modelId: null });
      return;
    }
    const model = modelOptions.find((option) => option.value === value);
    if (model) onChange({ ...filter, providerId: model.providerId, modelId: model.modelId });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex flex-wrap items-center p-0.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]"
          role="group"
          aria-label={t('settings.a.usageV2.filter.range')}
        >
          {RANGE_OPTIONS.map(([range, labelKey]) => {
            const active = filter.range === range;
            return (
              <button
                key={range}
                type="button"
                data-testid={`usage-range-${range}`}
                aria-pressed={active}
                onClick={() => setRange(range)}
                className={[
                  'px-2.5 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium border-0 cursor-pointer transition-colors',
                  active
                    ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                    : 'bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                ].join(' ')}
              >
                {t(labelKey)}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant={privacyMaskEnabled ? 'primary' : 'secondary'}
            data-testid="usage-privacy-toggle"
            aria-pressed={privacyMaskEnabled}
            title={t('settings.a.usageV2.privacy.hint')}
            leftIcon={privacyMaskEnabled
              ? <EyeOff className="icon-14" aria-hidden="true" />
              : <Eye className="icon-14" aria-hidden="true" />}
            onClick={onTogglePrivacy}
          >
            {t('settings.a.usageV2.privacy.toggle')}
          </Button>
          {onOpenQuotaRules ? (
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<SlidersHorizontal className="icon-14" aria-hidden="true" />}
              onClick={onOpenQuotaRules}
            >
              {t('settings.a.usageV2.quota.configure')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            data-testid="usage-export-csv"
            loading={exporting}
            leftIcon={<Download className="icon-14" aria-hidden="true" />}
            onClick={onExport}
          >
            {t('settings.a.usageV2.export')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid="usage-refresh"
            loading={loading}
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={onRefresh}
            aria-label={t('settings.a.usageV2.refresh')}
          >
            {t('settings.a.refresh')}
          </Button>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        <label className="min-w-0 space-y-1">
          <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.usageV2.filter.project')}
          </span>
          <select
            data-testid="usage-filter-project"
            className={FIELD_INPUT}
            value={filter.projectId ?? ''}
            onChange={(event) => setProject(event.target.value)}
          >
            <option value="">{t('settings.a.usageV2.filter.allProjects')}</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {maskSessionTitle(project.name, privacyMaskEnabled)}
              </option>
            ))}
          </select>
        </label>

        <label className="min-w-0 space-y-1">
          <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.usageV2.filter.provider')}
          </span>
          <select
            data-testid="usage-filter-provider"
            className={FIELD_INPUT}
            value={filter.providerId ?? ''}
            onChange={(event) => setProvider(event.target.value)}
          >
            <option value="">{t('settings.a.usageV2.filter.allProviders')}</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>{provider.name}</option>
            ))}
          </select>
        </label>

        <label className="min-w-0 space-y-1">
          <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.usageV2.filter.model')}
          </span>
          <select
            data-testid="usage-filter-model"
            className={FIELD_INPUT}
            value={selectedModel}
            onChange={(event) => setModel(event.target.value)}
          >
            <option value="">{t('settings.a.usageV2.filter.allModels')}</option>
            {modelOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.modelId}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
};
