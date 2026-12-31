import React, { useEffect, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { listModelPricing, saveModelPricing } from '@renderer/services/host-bridge';
import type { ModelMetadata } from '@renderer/types/bridge';
import { MODEL_PRICING_EFFECTIVE_DATE, type PricingCatalogSnapshot, MODEL_REFERENCE_PRICING, resolveModelPricing, type ModelPricingOverride, type PricingSnapshot } from '@shared/model-pricing';

const RATES = [
  { field: 'inputPerMillion', label: 'settings.modelPricing.input' },
  { field: 'cacheHitInputPerMillion', label: 'settings.modelPricing.cacheHit' },
  { field: 'cacheWriteInputPerMillion', label: 'settings.modelPricing.cacheWrite' },
  { field: 'outputPerMillion', label: 'settings.modelPricing.output' },
] as const;

const bundledIds = Object.keys(MODEL_REFERENCE_PRICING);
const CURRENCIES = [{ value: 'USD', label: 'USD' }, { value: 'CNY', label: 'CNY' }];
const INPUT = 'h-8 min-w-0 w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] placeholder:text-[var(--text-muted)] focus:border-[var(--focus-ring)] focus:outline-none';

export function apiModelPricing(meta: ModelMetadata | null | undefined): PricingSnapshot | null {
  const price = meta?.pricing;
  const currency = price?.currency.toUpperCase();
  return price && (currency === 'USD' || currency === 'CNY') ? { ...price, currency } : null;
}

// 同一设置页可能同时展示多个模型，复用一次目录读取；末个订阅者卸载即释放缓存。
let currentCatalog: PricingCatalogSnapshot | null = null;
let inflightCatalog: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publishCatalog(next: PricingCatalogSnapshot | null) {
  if (currentCatalog === next) return;
  currentCatalog = next;
  for (const listener of listeners) listener();
}

function loadCatalog(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  inflightCatalog ??= listModelPricing()
    .then(({ catalogSnapshot }) => publishCatalog(catalogSnapshot ?? null), () => publishCatalog(null))
    .finally(() => { inflightCatalog = null; });
  return inflightCatalog;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== 'undefined') {
    void loadCatalog();
    window.addEventListener?.('pricing-catalog-changed', loadCatalog);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      if (typeof window !== 'undefined') window.removeEventListener?.('pricing-catalog-changed', loadCatalog);
      currentCatalog = null;
    }
  };
}

function getCatalogSnapshot() {
  return currentCatalog;
}

function getServerCatalogSnapshot(): PricingCatalogSnapshot | null {
  return null;
}

function useCatalog() {
  return React.useSyncExternalStore(subscribe, getCatalogSnapshot, getServerCatalogSnapshot);
}

export function useModelPricing() {
  const [overrides, setOverrides] = useState<Record<string, ModelPricingOverride>>({});
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void listModelPricing().then(({ overrides, catalogSnapshot }) => {
      if (!active) return;
      publishCatalog(catalogSnapshot ?? null);
      setOverrides(overrides);
      setStatus('ready');
    }).catch(() => {
      if (!active) return;
      publishCatalog(null);
      setStatus('error');
    });
    return () => { active = false; };
  }, [attempt]);

  return {
    status,
    overrideFor: (providerId: string, modelId: string): ModelPricingOverride | null =>
      overrides[providerId + '::' + modelId] ?? null,
    retry: () => {
      setStatus('loading');
      setAttempt(previous => previous + 1);
    },
    save: async (providerId: string, modelId: string, override: ModelPricingOverride | null) => {
      await saveModelPricing({ providerId, modelId, override });
      const key = providerId + '::' + modelId;
      setOverrides(previous => {
        const next = { ...previous };
        if (override) next[key] = override;
        else delete next[key];
        return next;
      });
    },
  };
}

export function hasPricingOverrideContent(override: ModelPricingOverride | null | undefined): boolean {
  return Boolean(override && (
    override.catalogAlias ||
    override.billingMode ||
    override.inputPerMillion != null ||
    override.cacheHitInputPerMillion != null ||
    override.cacheWriteInputPerMillion != null ||
    override.outputPerMillion != null
  ));
}

export function isValidPricingOverride(override: ModelPricingOverride | null): boolean {
  return !override || (
    (override.currency === 'USD' || override.currency === 'CNY') &&
    (override.billingMode == null || override.billingMode === 'pay-as-you-go' || override.billingMode === 'subscription-included') &&
    RATES.every(({ field }) => override[field] == null ||
      (Number.isFinite(override[field]) && override[field] >= 0))
  );
}

export const ModelPricingHint: React.FC<{ pricing: PricingSnapshot; reference?: boolean }> = ({ pricing, reference }) => {
  const { locale, t } = useI18n();
  const catalog = useCatalog();
  const custom = pricing.catalogId ? catalog?.entries[pricing.catalogId] : undefined;
  const displayed = custom ?? pricing;
  const format = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8 });
  const rates = RATES.flatMap(({ field, label }) => {
    const price = displayed[field];
    return price == null ? [] : [t(label) + ' ' + format.format(price)];
  });
  return (
    <span className="text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
      {reference ? t('settings.modelPricing.reference') + ' · ' : null}
      {t('settings.modelPricing.estimate', { currency: displayed.currency })} · {rates.join(' · ')}
      {pricing.catalogId ? ' · ' + t('settings.catalog.date', {
        date: custom && catalog ? catalog.effectiveDate : MODEL_PRICING_EFFECTIVE_DATE,
      }) : null}
    </span>
  );
};

export const ModelPricingFields: React.FC<{
  providerId: string;
  presetId?: string | null;
  modelId: string;
  apiPricing: PricingSnapshot | null;
  value: ModelPricingOverride | null;
  savedOverride: ModelPricingOverride | null;
  status: ReturnType<typeof useModelPricing>['status'];
  saving: boolean;
  onChange: (value: ModelPricingOverride | null) => void;
  onRetry: () => void;
}> = ({ providerId, presetId, modelId, apiPricing, value, savedOverride, status, saving, onChange, onRetry }) => {
  const { t } = useI18n();
  const catalogSnapshot = useCatalog();
  const { effective, reference, source } = resolveModelPricing(providerId, modelId, {
    apiPricing, override: value, catalogSnapshot, presetId,
  });
  const draft = value ?? {
    currency: effective?.currency ?? 'USD',
    inputPerMillion: null, cacheHitInputPerMillion: null, outputPerMillion: null,
    cacheWriteInputPerMillion: null, billingMode: null, catalogAlias: null, updatedAt: '',
  };
  const alias = draft.catalogAlias;
  const catalogOptions = React.useMemo(() =>
    [...new Set([...bundledIds, ...Object.keys(catalogSnapshot?.entries ?? {})])].sort().map(id => ({ value: id, label: id })),
  [catalogSnapshot]);
  const valid = isValidPricingOverride(value);

  return (
    <details className="border-t border-[var(--border-hairline)] pt-2">
      <summary className="cursor-pointer py-1 text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">
        {t('settings.modelPricing.title')}
      </summary>
      {status === 'loading' ? (
        <p role="status" className="mt-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.modelPricing.loading')}</p>
      ) : status === 'error' ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('settings.modelPricing.loadFailed')}</span>
          <Button size="sm" onClick={onRetry}>{t('settings.modelPricing.retry')}</Button>
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.modelPricing.mode')}
            <SelectMenu
              ariaLabel={t('settings.modelPricing.mode')}
              value={draft.billingMode ?? ''}
              disabled={saving}
              options={[
                { value: '', label: t('settings.modelPricing.auto') },
                { value: 'pay-as-you-go', label: t('settings.modelPricing.metered') },
                { value: 'subscription-included', label: t('settings.catalog.included') },
              ]}
              onValueChange={mode => onChange({
                ...draft, billingMode: mode === 'pay-as-you-go' || mode === 'subscription-included' ? mode : null,
              })}
            />
          </div>
          <div className="grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-2">
            <div className="space-y-1">
              <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.modelPricing.currency')}</div>
              <SelectMenu
                ariaLabel={t('settings.modelPricing.currency')}
                value={draft.currency}
                options={CURRENCIES}
                disabled={saving}
                onValueChange={currency => onChange({ ...draft, currency: currency === 'CNY' ? 'CNY' : 'USD' })}
              />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.modelPricing.alias')}</div>
              <SelectMenu
                ariaLabel={t('settings.modelPricing.alias')}
                value={alias ?? ''}
                options={[
                  { value: '', label: t('settings.modelPricing.aliasAuto') },
                  ...(alias && !catalogOptions.some(option => option.value === alias) ? [{ value: alias, label: alias }] : []),
                  ...catalogOptions,
                ]}
                disabled={saving}
                onValueChange={catalogAlias => onChange({ ...draft, catalogAlias: catalogAlias || null })}
              />
            </div>
          </div>
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.modelPricing.perMillion')}</div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
            {RATES.map(({ field, label }) => (
              <label key={field} className="block min-w-0 space-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                <span>{t(label)}</span>
                <input
                  className={INPUT}
                  type="number"
                  min={0}
                  step="any"
                  disabled={saving}
                  value={Number.isNaN(draft[field]) ? '' : draft[field] ?? ''}
                  placeholder={reference?.currency === draft.currency && reference[field] != null ? String(reference[field]) : undefined}
                  aria-invalid={draft[field] != null && (!Number.isFinite(draft[field]) || draft[field] < 0) ? true : undefined}
                  onChange={event => onChange({
                    ...draft,
                    [field]: event.target.value === '' && !event.target.validity.badInput ? null : event.target.valueAsNumber,
                  })}
                />
              </label>
            ))}
          </div>
          {!valid ? <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('settings.modelPricing.invalid')}</p> : null}
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            {valid && source === 'subscription-included' ? (
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.catalog.included')}</span>
            ) : (
              <>
                {valid && effective ? <ModelPricingHint pricing={effective} /> : null}
                {reference && reference.currency !== draft.currency ? <ModelPricingHint pricing={reference} reference /> : null}
              </>
            )}
            {value || savedOverride ? (
              <Button size="sm" variant="ghost" disabled={saving || value === null} onClick={() => onChange(null)}>
                {t('settings.modelPricing.clear')}
              </Button>
            ) : null}
          </div>
        </div>
      )}
    </details>
  );
};
