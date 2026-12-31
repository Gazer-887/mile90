import { useI18n } from '@renderer/i18n';
import { providerPresetDisplayName } from '@shared/provider-presets.js';
import React, { useMemo, useState } from 'react';
import { Box, ChevronRight, ExternalLink, Search } from 'lucide-react';
import {
  PRESET_GROUP_SECTIONS,
  listProviderPresets,
  type ProviderPreset,
} from '@shared/provider-presets';
import { BrandLogo, catalogBrandOfPreset } from '@renderer/components/settings/BrandLogo';
import { PROTOCOL_LABEL } from '@renderer/components/settings/ProviderDraft';
import { ProviderAccessNotice } from '@renderer/components/settings/ProviderAccessNotice';

export interface ModelCatalogGridProps {
  /** 已保存供应商按 presetId 建索引，用于「已添加」计数与查看已有入口；兼容单字符串值。 */
  existingByPreset: ReadonlyMap<string, readonly string[] | string>;
  onPickPreset: (preset: ProviderPreset) => void;
  onOpenExisting: (providerId: string) => void;
  onPickCustom: () => void;
}

const CUSTOM_SECTION = PRESET_GROUP_SECTIONS.find((section) => section.key === 'custom');

const shortProtocols = (preset: ProviderPreset): string =>
  Array.from(new Set(preset.faces.map((face) => PROTOCOL_LABEL[face.protocol]))).join(' · ');

const CARD_CONTAINER_CLASS = [
  'relative flex flex-col overflow-hidden rounded-[var(--radius-panel)]',
  'border border-[var(--border-hairline)] bg-[var(--bg-island)]',
  'transition-[background-color,border-color] duration-[var(--duration-micro)]',
  'hover:border-[var(--border-strong)]',
].join(' ');

const CARD_CLASS = [
  'group flex w-full flex-1 items-center gap-3 min-h-[72px] px-3.5 py-3 text-left cursor-pointer',
  'transition-[background-color] duration-[var(--duration-micro)] hover:bg-[var(--bg-hover)]',
].join(' ');

export const ModelCatalogGrid: React.FC<ModelCatalogGridProps> = ({
  existingByPreset,
  onPickPreset,
  onOpenExisting,
  onPickCustom,
}) => {
  const { locale, t } = useI18n();
  const presets = useMemo(
    () =>
      listProviderPresets().filter(
        (preset) =>
          preset.category === 'regular-api' ||
          preset.category === 'subscription' ||
          preset.category === 'local-gateway',
      ),
    [],
  );
  const [query, setQuery] = useState('');

  const normalizedQuery = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(normalizedQuery);
  const visiblePresets = useMemo(() => {
    if (!normalizedQuery) return presets;
    return presets.filter(
      (preset) =>
        matches(preset.displayName) ||
        matches(providerPresetDisplayName(preset)) ||
        matches(preset.id) ||
        preset.faces.some((face) => matches(PROTOCOL_LABEL[face.protocol])),
    );
  }, [presets, normalizedQuery, locale]);
  const customVisible = !normalizedQuery || matches(t('settings.b.modelCatalogGrid.customProvider')) || matches('custom');

  return (
    <div className="space-y-4">
      <div className="relative max-w-[360px]">
        <Search
          className="icon-14 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          aria-hidden="true"
        />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('settings.b.modelCatalogGrid.searchProviders')}
          aria-label={t('settings.b.modelCatalogGrid.searchProviders')}
          autoComplete="off"
          className="w-full min-h-[36px] pl-8 pr-2.5 py-1 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus:outline-none"
        />
      </div>

      {PRESET_GROUP_SECTIONS.filter((section) => section.key !== 'custom').map((group) => {
        const items = visiblePresets.filter((preset) =>
          group.categories.includes(preset.category),
        );
        if (items.length === 0) return null;
        return (
          <section key={group.key} className="space-y-2">
            <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)]">
              {group.title}
            </div>
            <div className="grid grid-cols-1 min-[521px]:grid-cols-2 gap-2.5">
              {items.map((preset) => {
                const rawIds = existingByPreset.get(preset.id);
                const ids: string[] = Array.isArray(rawIds)
                  ? rawIds.filter((id) => typeof id === 'string' && id.length > 0)
                  : typeof rawIds === 'string' && rawIds.length > 0
                    ? [rawIds]
                    : [];
                const brand = catalogBrandOfPreset(preset.id, preset.faces[0]?.baseUrlTemplate);
                return (
                  <div key={preset.id} className={CARD_CONTAINER_CLASS}>
                    <button
                      type="button"
                      onClick={() => onPickPreset(preset)}
                      className={CARD_CLASS + (preset.helpUrl ? ' pr-10' : '')}
                    >
                      <BrandLogo brand={brand} mode="catalog" size={18} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
                          {providerPresetDisplayName(preset)}
                        </span>
                        <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)] truncate">
                          {shortProtocols(preset)}
                        </span>
                        {preset.notes && preset.notes.length > 0 ? (
                          <span
                            className="mt-0.5 block line-clamp-2 text-[length:var(--fs-count)] leading-4 text-[var(--status-warning)]"
                            title={preset.notes.join('；')}
                          >
                            {preset.notes[0]}
                          </span>
                        ) : null}
                      </span>
                      {ids.length > 0 ? (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent-soft)] text-[length:var(--fs-count)] text-[var(--text-primary)]">
                          {ids.length === 1 ? t('settings.b.modelCatalogGrid.added')
                            : t('settings.providerExtras.addedCount', { count: ids.length })}
                        </span>
                      ) : (
                        <ChevronRight
                          className="icon-16 text-[var(--text-muted)] shrink-0"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                    {ids.length > 0 ? (
                      <div className="flex items-center gap-2 border-t border-[var(--border-hairline)] px-3.5 py-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenExisting(ids[0])}
                          aria-label={t('settings.providerExtras.viewExisting') + ' · ' + providerPresetDisplayName(preset)}
                          className="min-h-[28px] text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer"
                        >
                          {t('settings.providerExtras.viewExisting')}
                        </button>
                      </div>
                    ) : null}
                    {preset.helpUrl ? (
                      <a
                        href={preset.helpUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        aria-label={t('settings.b.modelCatalogGrid.officialDocumentation', { p1: providerPresetDisplayName(preset) })}
                        title={t('settings.b.modelCatalogGrid.officialDocumentation', { p1: providerPresetDisplayName(preset) })}
                        className="absolute right-2 top-2 inline-flex items-center justify-center size-6 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <ExternalLink className="icon-14" aria-hidden="true" />
                      </a>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      {customVisible ? (
        <section className="space-y-2">
          <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)]">
            {CUSTOM_SECTION?.title ?? t('settings.b.modelCatalogGrid.custom')}
          </div>
          <div className="grid grid-cols-1 min-[521px]:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={onPickCustom}
              className={[
                'flex w-full items-center gap-3 min-h-[72px] px-3.5 py-3 rounded-[var(--radius-panel)] text-left cursor-pointer',
                'border border-dashed border-[var(--border-strong)] bg-transparent',
                'transition-[background-color,border-color] duration-[var(--duration-micro)]',
                'hover:bg-[var(--bg-hover)]',
              ].join(' ')}
            >
              <Box className="icon-18 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
                  {t('settings.b.modelCatalogGrid.customProvider')}
                </span>
                <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)] truncate">
                  {PROTOCOL_LABEL['openai-compatible']} / {PROTOCOL_LABEL['openai-responses']} /{' '}
                  {PROTOCOL_LABEL.anthropic} / {PROTOCOL_LABEL.gemini}
                </span>
              </span>
              <ChevronRight className="icon-16 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
            </button>
          </div>
        </section>
      ) : null}

      {visiblePresets.length === 0 && !customVisible ? (
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.b.modelCatalogGrid.noMatchingProviders')}
        </p>
      ) : null}

      <ProviderAccessNotice />
    </div>
  );
};
