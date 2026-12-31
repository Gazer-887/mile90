import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useState } from 'react';
import { Mic, Minimize2, ShieldCheck } from 'lucide-react';
import type { AppSettings, ModelMetadata } from '@renderer/types/bridge';
import type { ProviderConfigPublic } from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { DropdownItem, DropdownMenu, DropdownSeparator } from '@renderer/components/ui/DropdownMenu';
import { ProviderGroupHeader } from '@renderer/components/settings/BrandLogo';
import { OrchestratorSettingsCard, type OrchestratorSettingsPatch } from './OrchestratorSettingsCard';
import { usePluginInventory, type OpenPluginMarket } from './PluginsPane';

export interface ToolModelSettingsPaneProps {
  settings: AppSettings;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  onSaveOrchestrator: (patch: OrchestratorSettingsPatch) => Promise<boolean>;
  onUpdateSettings: (next: AppSettings) => Promise<boolean>;
  workspaceRoot?: string | null;
  onOpenPluginMarket?: OpenPluginMarket;
}

interface RoleCard {
  id: 'approval' | 'compression';
  title: string;
  description: string;
  icon: React.ReactNode;
}

/** 只列已经接通的角色；未接入的角色不进设置页，避免占格死卡。 */
const ROLE_CARDS: RoleCard[] = [
  {
    id: 'approval',
    get title() { return translateSetting('settings.b.toolModelSettingsPane.approvalModel'); },
    get description() { return translateSetting('settings.b.toolModelSettingsPane.assessesOperationalRiskUsesTheCurrentSession'); },
    icon: <ShieldCheck className="icon-16 text-[var(--status-auto)]" aria-hidden="true" />,
  },
  {
    id: 'compression',
    get title() { return translateSetting('settings.b.toolModelSettingsPane.compactionModel'); },
    get description() { return translateSetting('settings.b.toolModelSettingsPane.summarizesOnlyDuringAutomaticCompactionFallsBack'); },
    icon: <Minimize2 className="icon-16 text-[var(--text-secondary)]" aria-hidden="true" />,
  },
];

/** 语音状态与设置内的插件列表同源，安装入口交给主工作区统一处理。 */
const SpeechStatusCard: React.FC<Pick<ToolModelSettingsPaneProps, 'workspaceRoot' | 'onOpenPluginMarket'>> = ({
  workspaceRoot,
  onOpenPluginMarket,
}) => {
  const { t } = useI18n();
  const { result, readError, refresh } = usePluginInventory(workspaceRoot);
  const plugin = result?.plugins.find((item) => item.manifest.id === 'voice-input');
  const enabled = plugin?.enabled === true;
  const statusText = result
    ? enabled ? t('settings.b.toolModelSettingsPane.enabled') : plugin ? t('settings.b.toolModelSettingsPane.installedButDisabled') : t('settings.b.toolModelSettingsPane.voiceInputPluginIsMissing')
    : readError ? t('settings.b.toolModelSettingsPane.statusUnavailable') : t('settings.b.toolModelSettingsPane.loading');

  return (
    <div className={CARD}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="mt-0.5 shrink-0">
            <Mic className="icon-16 text-[var(--status-ask)]" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.b.toolModelSettingsPane.voiceInput')}
            </div>
            <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.toolModelSettingsPane.offlineSpeechRecognition')}
            </div>
          </div>
        </div>
        <span
          className={[
            'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] text-[length:var(--fs-count)]',
            enabled
              ? 'bg-[var(--bg-subtle)] text-[var(--status-success)]'
              : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]',
          ].join(' ')}
        >
          {statusText}
        </span>
      </div>
      {readError ? (
        <Button size="sm" className="mt-2" onClick={() => void refresh()}>{t('settings.b.toolModelSettingsPane.refreshVoiceInputStatus')}</Button>
      ) : result && !enabled ? (
        <div className="mt-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {plugin ? (
            <span>{t('settings.b.toolModelSettingsPane.enableItInPluginsSettings')}</span>
          ) : onOpenPluginMarket ? (
            <Button size="sm" onClick={() => onOpenPluginMarket('market', 'official')}>
              {t('settings.b.toolModelSettingsPane.installVoiceInputFromThePluginMarketplace')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

const CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';

/**
 * 工具模型：按角色统一管理「非主对话」的模型接入。
 * 审批和压缩各用独立的配置项。
 */
export const ToolModelSettingsPane: React.FC<ToolModelSettingsPaneProps> = ({
  settings,
  providers,
  modelMetadata,
  onSaveOrchestrator,
  onUpdateSettings,
  workspaceRoot,
  onOpenPluginMarket,
}) => {
  const { t } = useI18n();
  const [saveError, setSaveError] = useState<string | null>(null);

  const usableProviders = providers.filter((p) => (p.models?.length ?? 0) > 0);

  const setOverride = (field: 'approvalModelOverride' | 'compressionModelOverride', next: AppSettings['approvalModelOverride']) => {
    setSaveError(null);
    void onUpdateSettings({ ...settings, [field]: next })
      .then(ok => { if (!ok) setSaveError(t('settings.b.toolModelSettingsPane.couldNotSaveModelSettingsTryAgain')); })
      .catch(() => setSaveError(t('settings.b.toolModelSettingsPane.couldNotSaveModelSettingsTryAgain')));
  };

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.b.toolModelSettingsPane.toolModels')}</h2>
      </div>
      {saveError ? (
        <div
          role="alert"
          className="text-[length:var(--fs-xs)] text-[var(--status-danger)]"
        >
          {saveError}
        </div>
      ) : null}

      <OrchestratorSettingsCard settings={settings} providers={providers} modelMetadata={modelMetadata} onSave={onSaveOrchestrator} />

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.b.toolModelSettingsPane.approvalAndCompaction')}
        </div>

        {ROLE_CARDS.map((card) => {
          const field = card.id === 'compression' ? 'compressionModelOverride' : 'approvalModelOverride';
          const override = settings[field];
          const defaultLabel = card.id === 'compression' ? t('settings.b.toolModelSettingsPane.ruleBasedSummaryDefault') : t('settings.b.toolModelSettingsPane.followCurrentSessionDefault');
          return (
          <div key={card.id} className={CARD}>
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-2.5 min-w-0">
                <span className="mt-0.5 shrink-0">{card.icon}</span>
                <div className="min-w-0">
                  <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    {card.title}
                  </div>
                  <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {card.description}
                  </div>
                </div>
              </div>

              <div className="shrink-0">
                {usableProviders.length === 0 ? (
                  <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {t('settings.b.toolModelSettingsPane.addAProviderFirst')}
                  </span>
                ) : (
                  <DropdownMenu
                    align="end"
                    trigger={
                      <button
                        type="button"
                        className="inline-flex items-center gap-1.5 min-w-[150px] max-w-[260px] min-h-[32px] px-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer hover:border-[var(--border-strong)]"
                      >
                        <span className="truncate">
                          {override
                            ? `${providers.find((p) => p.id === override.providerId)?.name ?? override.providerId} · ${override.modelId}`
                            : defaultLabel}
                        </span>
                      </button>
                    }
                  >
                    <DropdownItem
                      selected={override === null}
                      title={defaultLabel}
                      subtitle={card.id === 'compression' ? t('settings.b.toolModelSettingsPane.summarizeLocally') : t('settings.b.toolModelSettingsPane.useTheModelSelectedForTheCurrent')}
                      onSelect={() => setOverride(field, null)}
                    />
                    {usableProviders.map((provider) => (
                      <React.Fragment key={provider.id}>
                        <DropdownSeparator />
                        <ProviderGroupHeader provider={provider} customIcon={provider.customIcon} className="mt-0.5" />
                        {(provider.models ?? []).map((modelId) => (
                          <DropdownItem
                            key={`${provider.id}:${modelId}`}
                            selected={
                              override?.providerId === provider.id &&
                              override?.modelId === modelId
                            }
                            title={modelId}
                            onSelect={() =>
                              setOverride(field, { providerId: provider.id, modelId })
                            }
                          />
                        ))}
                      </React.Fragment>
                    ))}
                  </DropdownMenu>
                )}
              </div>
            </div>
          </div>
          );
        })}
      </div>

      <div className="space-y-2.5">
        <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.b.toolModelSettingsPane.voice')}
        </div>
        <SpeechStatusCard workspaceRoot={workspaceRoot} onOpenPluginMarket={onOpenPluginMarket} />
      </div>
    </section>
  );
};
