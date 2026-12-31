import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useId, useState } from 'react';
import { ChevronDown, Workflow } from 'lucide-react';
import type { OrchestratorSettings, ProviderConfigPublic } from '@shared/contracts';
import { loadReference } from '@shared/model-config/reference';
import type { ModelReference } from '@shared/model-config/types';
import type { AppSettings, ModelMetadata } from '@renderer/types/bridge';
import { DropdownGroupLabel, DropdownItem, DropdownMenu, DropdownSeparator } from '@renderer/components/ui/DropdownMenu';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { resolveSupportedEfforts } from '@renderer/services/model-efforts';
import { buildMemberModelRows } from './ProviderDraft';
import { FIELD_INPUT, ISLAND_CARD, SECTION_LABEL } from './utils/settings-prefs';

export type OrchestratorSettingsPatch = Partial<Pick<OrchestratorSettings,
  'planner' | 'executor' | 'maxConsecutiveExecutorFailures'
>>;

const SLOTS = [
  ['planner', 'settings.b.orchestratorSettingsCard.planningModelA'],
  ['executor', 'settings.b.orchestratorSettingsCard.executionModelB'],
] as const;
const ROW = 'flex flex-wrap items-center gap-x-3 gap-y-1';
const ROW_LABEL = `${SECTION_LABEL} w-36 max-w-full`;
const EFFORT_NAMES: Record<string, string> = {
  get none() { return translateSetting('settings.b.orchestratorSettingsCard.noReasoning'); }, get disabled() { return translateSetting('settings.b.orchestratorSettingsCard.noReasoning'); }, get off() { return translateSetting('settings.b.orchestratorSettingsCard.off'); }, get minimal() { return translateSetting('settings.b.orchestratorSettingsCard.minimal'); }, get low() { return translateSetting('settings.b.orchestratorSettingsCard.low'); },
  get medium() { return translateSetting('settings.b.orchestratorSettingsCard.medium'); }, get high() { return translateSetting('settings.b.orchestratorSettingsCard.high'); }, get xhigh() { return translateSetting('settings.b.orchestratorSettingsCard.veryHigh'); }, get max() { return translateSetting('settings.b.orchestratorSettingsCard.maximum'); }, get auto() { return translateSetting('settings.b.orchestratorSettingsCard.auto'); }, get enabled() { return translateSetting('settings.b.orchestratorSettingsCard.on'); },
};

function modelEffortLevels(provider: ProviderConfigPublic, modelId: string, meta: ModelMetadata | null, reference: ModelReference | null) {
  const declared = provider.modelOptions?.[modelId]?.overrides.reasoningLevels ?? meta?.reasoningEfforts;
  // 下拉可列出唯一一档。滑条的解析入口会收起只有一档的情况。
  const single = meta?.supportsReasoning !== false && declared?.length === 1 ? declared : [];
  const levels = resolveSupportedEfforts({ provider, modelId, meta, reference }) ?? single;
  return [...new Set(levels.map(level => level.trim()).filter(level => level && level.length <= 64))];
}

export function OrchestratorSettingsCard({ settings, providers, modelMetadata, onSave }: {
  settings: AppSettings;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  onSave: (patch: OrchestratorSettingsPatch) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const config = settings.orchestrator;
  const id = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [reference, setReference] = useState<ModelReference | null>(null);

  useEffect(() => {
    let active = true;
    void loadReference().then(value => { if (active) setReference(value); }, () => {});
    return () => { active = false; };
  }, []);

  const modelGroups = providers.map(provider => ({ provider, models: buildMemberModelRows(provider, modelMetadata) }))
    .filter(({ models }) => models.length > 0);
  const save = async (patch: OrchestratorSettingsPatch) => {
    setSaving(true);
    setError(false);
    try { setError(!await onSave(patch)); }
    catch { setError(true); }
    finally { setSaving(false); }
  };

  return (
    <section aria-label={t('settings.b.orchestratorSettingsCard.dualModelOrchestration')} className={`${ISLAND_CARD} space-y-3`}>
      <div className="flex items-center gap-2.5">
        <Workflow className="icon-16 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
        <h3 className="m-0 text-[length:var(--fs-sm)] font-medium">{t('settings.b.orchestratorSettingsCard.dualModelOrchestration')}</h3>
      </div>
      <fieldset disabled={saving} className="min-w-0 space-y-3">
        {SLOTS.map(([slot, labelKey]) => {
          const label = t(labelKey);
          const selected = config[slot];
          const model = selected && 'providerId' in selected ? selected : null;
          const routeGroupId = selected && 'routeGroupId' in selected ? selected.routeGroupId : null;
          const routeGroup = settings.modelRouteGroups.find(group => group.id === routeGroupId);
          const modelGroup = modelGroups.find(({ provider }) => provider.id === model?.providerId);
          const modelRow = modelGroup?.models.find(({ modelId }) => modelId === model?.modelId);
          const routeAvailable = routeGroup?.members.some(member => providers.some(provider => provider.id === member.providerId));
          const pickedName = routeAvailable ? routeGroup?.name : modelRow?.meta?.displayName || modelRow?.modelId;
          const value = pickedName ?? (selected ? t('settings.b.orchestratorSettingsCard.previousSelectionUnavailable') : t('settings.b.orchestratorSettingsCard.notSelected'));
          const valueId = `${id}-${slot}`;
          const effort = model?.reasoningEffort ?? '';
          const levels = modelGroup && modelRow
            ? modelEffortLevels(modelGroup.provider, modelRow.modelId, modelRow.meta, reference)
            : [];

          return (
            <div key={slot} className={ROW}>
              <span className={ROW_LABEL}>{label}</span>
              <div className="flex min-w-0 flex-1 basis-48 flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1 basis-36">
                  <DropdownMenu trigger={(
                    <button type="button" aria-label={label} aria-describedby={valueId} title={value}
                      className={`${FIELD_INPUT} flex min-w-0 items-center justify-between gap-2 text-left`}>
                      <span id={valueId} className="min-w-0 truncate">{value}</span>
                      <ChevronDown className="icon-14 shrink-0" aria-hidden="true" />
                    </button>
                  )}>
                    <DropdownItem title={t('settings.b.orchestratorSettingsCard.clearSelection')} disabled={!selected} onSelect={() => void save({ [slot]: null })} />
                    {settings.modelRouteGroups.length > 0 && <>
                      <DropdownSeparator />
                      <DropdownGroupLabel>{t('settings.b.orchestratorSettingsCard.routingGroups')}</DropdownGroupLabel>
                      {settings.modelRouteGroups.map(group => <DropdownItem key={group.id} title={group.name}
                        selected={routeGroupId === group.id}
                        onSelect={() => { if (routeGroupId !== group.id) void save({ [slot]: { routeGroupId: group.id } }); }} />)}
                    </>}
                    {modelGroups.map(({ provider, models }) => (
                      <React.Fragment key={provider.id}>
                        <DropdownSeparator />
                        <DropdownGroupLabel>{provider.name}</DropdownGroupLabel>
                        {models.map(({ modelId, meta }) => {
                          const picked = model?.providerId === provider.id && model.modelId === modelId;
                          return <DropdownItem key={modelId} title={meta?.displayName || modelId} selected={picked}
                            onSelect={() => { if (!picked) void save({ [slot]: { providerId: provider.id, modelId } }); }} />;
                        })}
                      </React.Fragment>
                    ))}
                  </DropdownMenu>
                </div>
                {model && (levels.length > 0 || effort) && (
                  <label className={`${SECTION_LABEL} flex w-full max-w-40 items-center gap-2`}>
                    <span className="shrink-0">{t('settings.b.orchestratorSettingsCard.reasoningLevel')}</span>
                    <SelectMenu ariaLabel={t('settings.b.orchestratorSettingsCard.reasoningLevelFor', { p1: label })} className="min-w-0" value={effort}
                      onValueChange={next => void save({ [slot]: { ...model, reasoningEffort: next || null } })}
                      options={[
                        { value: '', label: t('settings.b.orchestratorSettingsCard.default') },
                        ...(effort && !levels.includes(effort)
                          ? [{ value: effort, label: t('settings.b.orchestratorSettingsCard.previousLevelUnavailable'), disabled: true }]
                          : []),
                        ...levels.map((level, index) => ({
                          value: level,
                          label: EFFORT_NAMES[level.toLowerCase()] ?? t('settings.b.orchestratorSettingsCard.level', { p1: index + 1 }),
                        })),
                      ]} />
                  </label>
                )}
              </div>
            </div>
          );
        })}
        <label className={ROW}>
          <span className={ROW_LABEL}>{t('settings.b.orchestratorSettingsCard.returnToPlanningAfterConsecutiveFailures')}</span>
          <span className="min-w-0 flex-1 basis-48">
            <SelectMenu ariaLabel={t('settings.b.orchestratorSettingsCard.returnToPlanningAfterConsecutiveFailures')} className="max-w-32" value={String(config.maxConsecutiveExecutorFailures)}
              placeholder={t('settings.b.orchestratorSettingsCard.selectALimit')}
              onValueChange={next => void save({ maxConsecutiveExecutorFailures: Number(next) })}
              options={Array.from({ length: 10 }, (_, index) => index + 1).map(count => ({ value: String(count), label: t('settings.b.orchestratorSettingsCard.attempts', { p1: count }) }))} />
          </span>
        </label>
      </fieldset>
      {error && <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('settings.b.orchestratorSettingsCard.couldNotSaveOrchestrationSettingsTryAgain')}</p>}
    </section>
  );
}
