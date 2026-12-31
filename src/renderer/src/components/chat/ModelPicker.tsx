import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Check, ChevronDown, Route, Search, Settings2, Workflow } from 'lucide-react';
import { Popover as RadixPopover } from 'radix-ui';
import type { ModelRouteGroup, ProviderConfigPublic } from '@shared/contracts';
import type { ReasoningSliderEffect } from '@shared/desktop';
import { quotaRemainingPercent, type QuotaWindow } from '@shared/usage-analytics';
import type { ModelMetadata } from '@renderer/types/bridge';
import { quotaGetSnapshot } from '@renderer/services/host-bridge';
import { PortalContainerContext } from '@renderer/components/ui/PortalContainerContext';
import {
  REASONING_EFFECT_PALETTE,
  ReasoningEffortSlider,
} from '@renderer/components/chat/ReasoningEffortSlider';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { ProviderGroupHeader } from '@renderer/components/settings/BrandLogo';
import { Button } from '@renderer/components/ui/Button';
import { OrchestratorChoice, OrchestratorPhaseActions, type OrchestratorPickerProps } from './ComposerOrchestrator';
export type { OrchestratorPickerProps } from './ComposerOrchestrator';

export interface RoutePickerProps {
  groups: readonly ModelRouteGroup[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export interface ModelPickerProps {
  orchestratorPicker?: OrchestratorPickerProps;
  routePicker?: RoutePickerProps;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  activeProvider: ProviderConfigPublic | null;
  activeModelId: string | null;
  onSelectModel: (providerId: string, modelId: string) => void;
  efforts: string[] | null;
  effortValue: string | null;
  onEffortChange: (effort: string) => void;
  effect: ReasoningSliderEffect;
  reducedMotion: boolean;
  onOpenProviderSettings: () => void;
  /** 点击迷你余量条直达「设置 → 模型用量」。 */
  onOpenUsage?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  initialQuery?: string;
}

export const ModelPicker: React.FC<ModelPickerProps> = ({
  providers,
  modelMetadata,
  activeProvider,
  activeModelId,
  onSelectModel,
  routePicker,
  orchestratorPicker,
  efforts: selectedEfforts,
  effortValue,
  onEffortChange,
  effect,
  reducedMotion,
  onOpenProviderSettings,
  onOpenUsage,
  open: controlledOpen,
  onOpenChange,
  initialQuery,
}) => {
  const { t } = useI18n();
  const portalContainer = React.useContext(PortalContainerContext);
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );
  const [query, setQuery] = useState('');
  const [quotaWindows, setQuotaWindows] = useState<QuotaWindow[]>([]);
  useEffect(() => {
    if (open) {
      setQuery(initialQuery ?? '');
    }
  }, [open, initialQuery]);
  useEffect(() => {
    if (!open) return undefined;
    let dead = false;
    setQuotaWindows([]);
    void quotaGetSnapshot()
      .then((result) => { if (!dead && result) setQuotaWindows(result.windows); })
      .catch(() => undefined);
    return () => { dead = true; };
  }, [open]);
  const quotaFor = (providerId: string, modelId: string): { window: QuotaWindow; percent: number } | null => {
    let tightest: { window: QuotaWindow; percent: number } | null = null;
    for (const window of quotaWindows) {
      if (window.providerId !== providerId || (window.modelId && window.modelId !== modelId)) continue;
      const percent = quotaRemainingPercent(window);
      if (percent !== null && (!tightest || percent < tightest.percent)) tightest = { window, percent };
    }
    return tightest;
  };
  const palette = REASONING_EFFECT_PALETTE[effect];

  const normalizedQuery = query.trim().toLowerCase();
  const groups = useMemo(() => {
    return providers
      .map((provider) => {
        const ids = new Set<string>();
        if (provider.defaultModelId) ids.add(provider.defaultModelId);
        // 只列已加入（provider.models）的模型；同步缓存里的清单只用于显示名与能力，不当可用模型。
        for (const id of provider.models ?? []) {
          if (id && id.trim()) ids.add(id.trim());
        }
        const items = Array.from(ids)
          .map((modelId) => ({
            modelId,
            displayName:
              modelMetadata.find(
                (meta) => meta.providerId === provider.id && meta.modelId === modelId,
              )?.displayName ?? modelId,
          }))
          .filter(
            (item) =>
              !normalizedQuery ||
              item.modelId.toLowerCase().includes(normalizedQuery) ||
              item.displayName.toLowerCase().includes(normalizedQuery) ||
              provider.name.toLowerCase().includes(normalizedQuery),
          );
        return { provider, items };
      })
      .filter((group) => group.items.length > 0);
  }, [providers, modelMetadata, normalizedQuery]);

  const providerUsable = (provider: ProviderConfigPublic) =>
    provider.hasApiKey || isLocalEndpoint(provider.baseUrl);
  const hasAvailableProvider = providers.some(providerUsable);
  const orchestrating = orchestratorPicker?.active === true;
  const activeGroup = orchestrating ? undefined : routePicker?.groups.find(group => group.id === routePicker.selectedId);
  const phaseLabel = orchestratorPicker?.phase === 'execute' ? t('chat.modelExecute') : t('chat.modelPlan');
  const routed = routePicker?.groups.filter(group => group.name.toLowerCase().includes(normalizedQuery)) ?? [];
  const efforts = activeGroup || orchestrating ? null : selectedEfforts;
  const activeDisplayName = orchestrating ? t('chat.modelOrchestratorPhase', { phase: phaseLabel }) : activeGroup?.name ??
    modelMetadata.find(
      (meta) =>
        meta.modelId === activeModelId &&
        (!activeProvider || meta.providerId === activeProvider.id),
    )?.displayName ??
    activeModelId;
  const neutralEffort =
    !effortValue ||
    effortValue === 'disabled' ||
    effortValue === 'off' ||
    effortValue === 'none';
  const effortColor = neutralEffort ? 'var(--text-muted)' : palette.text;

  return (
    <RadixPopover.Root open={open} onOpenChange={setOpen}>
      <RadixPopover.Trigger asChild>
        <button
          type="button"
          data-composer-model-picker
          aria-label={t('chat.modelSelectWithEffort', {
            model: activeDisplayName ?? t('chat.modelNoneSelected'),
            effort: efforts && efforts.length >= 2 ? t('chat.modelEffortSuffix', { effort: effortValue ?? t('chat.modelDefault') }) : '',
          })}
          title={
            orchestrating ? t('chat.modelOrchestratorPhase', { phase: phaseLabel }) : activeGroup ? t('chat.modelRouteGroupName', { name: activeGroup.name }) : activeProvider && activeModelId
              ? `${activeProvider.name} · ${activeModelId}`
              : t('chat.modelUnconfigured')
          }
          className="inline-flex items-center gap-1.5 h-7 max-w-[176px] px-2 rounded-[var(--radius-control)] text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
        >
          {orchestrating ? <Workflow className="icon-16 shrink-0" aria-hidden="true" /> : activeGroup ? <Route className="icon-16 shrink-0" aria-hidden="true" /> : <Box className="icon-16 shrink-0" aria-hidden="true" />}
          {/* 窄输入台：模型名与箭头收起，只留模型图标 + 一条档位色条；名称与档位仍在可访问名与提示里。 */}
          <span className="composer-wide-only items-center gap-1.5 min-w-0">
            <span className="truncate">
              {activeDisplayName
                ? activeDisplayName
                : hasAvailableProvider
                  ? t('chat.modelSelect')
                  : t('chat.modelMissingApiKey')}
            </span>
            {efforts && efforts.length >= 2 ? (
              <span className="shrink-0 font-medium" style={{ color: effortColor }}>
                {effortValue ?? t('chat.modelDefault')}
              </span>
            ) : null}
            <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          </span>
          {efforts && efforts.length >= 2 ? (
            <span
              className="composer-compact-only w-[3px] h-4 rounded-full shrink-0"
              style={{ background: effortColor }}
              aria-hidden="true"
            />
          ) : null}
        </button>
      </RadixPopover.Trigger>
      <RadixPopover.Portal container={portalContainer}>
        <RadixPopover.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="overlay-anim z-[60] w-[320px] max-w-[calc(100vw-24px)] bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-hairline)] rounded-[var(--radius-panel)] shadow-[var(--shadow-popover)] overflow-hidden focus:outline-none"
        >
          {orchestratorPicker && orchestrating ? <OrchestratorPhaseActions picker={orchestratorPicker} onClose={() => setOpen(false)} /> : null}
          <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-[var(--border-hairline)]">
            <Search className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('chat.modelSearch')}
              aria-label={t('chat.modelSearch')}
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent text-[length:var(--fs-sm)] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
            />
          </div>

          <div className="max-h-[220px] overflow-y-auto thin-scrollbar px-1 py-1">
            {orchestratorPicker && (!normalizedQuery || ['编排器', 'orchestrator'].some((keyword) => keyword.includes(normalizedQuery))) ? (
              <OrchestratorChoice picker={orchestratorPicker} onClose={() => setOpen(false)} />
            ) : null}
            {routed.length ? (
              <div aria-label={t('chat.modelRouteGroups')} className="mb-1.5">
                <div className="px-1.5 py-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('chat.modelRouteGroups')}</div>
                {routed.map(group => (
                  <button key={group.id} type="button" aria-pressed={group.id === activeGroup?.id} disabled={orchestratorPicker?.busy}
                    onClick={() => { routePicker?.onSelect(group.id); setOpen(false); }}
                    className="w-full flex items-center gap-2 px-1.5 py-1 rounded-[var(--radius-tag)] text-left hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)]">
                    <Route className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)]">{group.name}</span>
                    {group.id === activeGroup?.id && <Check className="icon-14 shrink-0" aria-hidden="true" />}
                  </button>
                ))}
              </div>
            ) : null}
            {providers.length === 0 && routed.length === 0 ? (
              <div className="px-2.5 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('chat.modelNoProviders')}
              </div>
            ) : groups.length === 0 && routed.length === 0 ? (
              <div className="px-2.5 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('chat.modelNoMatches')}
              </div>
            ) : (
              groups.map((group) => (
                <div
                  key={group.provider.id}
                  className="mb-1.5 pt-1.5 border-t border-[var(--border-hairline)] first:pt-0 first:border-t-0 last:mb-0"
                >
                  <ProviderGroupHeader
                    provider={group.provider}
                    customIcon={group.provider.customIcon}
                    trailing={providerUsable(group.provider) ? undefined : t('chat.modelKeyNotSet')}
                  />
                  {group.items.map((item) => {
                    const selected =
                      !orchestrating && !activeGroup && activeProvider?.id === group.provider.id &&
                      activeModelId === item.modelId;
                    const quota = quotaFor(group.provider.id, item.modelId);
                    const quotaLow = Boolean(quota && quota.percent < 20);
                    const QuotaControl = onOpenUsage ? 'button' : 'span';
                    return (
                      <div key={item.modelId} className="flex min-w-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={!providerUsable(group.provider) || orchestratorPicker?.busy}
                          aria-pressed={selected}
                          onClick={() => onSelectModel(group.provider.id, item.modelId)}
                          className={[
                            'min-w-0 flex flex-1 items-center gap-2 px-1.5 py-1 rounded-[var(--radius-tag)] text-left transition-[background-color]',
                            selected
                              ? 'bg-[var(--bg-active)]'
                              : 'hover:bg-[var(--bg-hover)]',
                            providerUsable(group.provider)
                              ? 'cursor-pointer'
                              : 'opacity-60 cursor-not-allowed',
                          ].join(' ')}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                              {item.displayName}
                            </span>
                            {item.displayName !== item.modelId ? (
                              <span className="block truncate text-[length:var(--fs-xs)] text-[var(--text-muted)] font-[family-name:var(--font-mono)]">
                                {item.modelId}
                              </span>
                            ) : null}
                          </span>
                          {selected ? (
                            <Check className="icon-14 shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
                          ) : null}
                        </button>
                        {quota ? (
                          <QuotaControl
                            type={onOpenUsage ? 'button' : undefined}
                            data-quota-window={quota.window.id}
                            data-quota-low={quotaLow ? 'true' : undefined}
                            aria-label={t('chat.quotaMiniLabel', { percent: Math.round(quota.percent) })}
                            title={`${t(quotaLow ? 'chat.quotaMiniLow' : 'chat.quotaMiniOpen')} · ${t(`settings.a.usageV2.quota.source.${quota.window.source}`)}`}
                            onClick={onOpenUsage ? () => {
                              setOpen(false);
                              onOpenUsage();
                            } : undefined}
                            className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-badge)] px-1 py-0.5"
                          >
                            <span className="block h-1 w-9 overflow-hidden rounded-full bg-[var(--bg-active)]" aria-hidden="true">
                              <span
                                className="block h-full rounded-full"
                                style={{
                                  width: `${Math.max(2, Math.round(quota.percent))}%`,
                                  backgroundColor: quotaLow ? 'var(--status-warning)' : 'var(--accent)',
                                }}
                              />
                            </span>
                            <span className={[
                              'font-[family-name:var(--font-mono)] text-[length:var(--fs-count)]',
                              quotaLow ? 'text-[var(--status-warning)]' : 'text-[var(--text-muted)]',
                            ].join(' ')}>
                              {Math.round(quota.percent)}%
                            </span>
                          </QuotaControl>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          {efforts && efforts.length >= 2 ? (
            <div className="border-t border-[var(--border-hairline)] px-2.5 py-2 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[length:var(--fs-sm)]">
                <span className="font-medium text-[var(--text-primary)]">{t('chat.modelReasoningLevel')}</span>
                <span className="font-medium" style={{ color: effortColor }}>
                  {effortValue ?? t('chat.modelDefault')}
                </span>
              </div>
              <ReasoningEffortSlider
                levels={efforts}
                value={effortValue}
                effect={effect}
                reducedMotion={reducedMotion}
                onChange={onEffortChange}
              />
            </div>
          ) : null}

          <div className="border-t border-[var(--border-hairline)] p-1">
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start"
              leftIcon={<Settings2 className="icon-14" aria-hidden="true" />}
              onClick={() => {
                setOpen(false);
                onOpenProviderSettings();
              }}
            >
              {t('chat.modelSettings')}
            </Button>
          </div>
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
};
