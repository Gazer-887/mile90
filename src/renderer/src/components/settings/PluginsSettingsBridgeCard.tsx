import { getOfficialPluginDisplayName } from '@renderer/services/host-bridge';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React from 'react';
import { ArrowRight } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { PaneSwitch } from './PaneSwitch';
import { usePluginInventory, type OpenPluginMarket } from './PluginsPane';
import { ISLAND_CARD } from './utils/settings-prefs';

export interface PluginsSettingsBridgeCardProps {
  workspaceRoot?: string | null;
  onOpenPluginMarket?: OpenPluginMarket;
}

export const PluginsSettingsBridgeCard: React.FC<PluginsSettingsBridgeCardProps> = ({
  workspaceRoot,
  onOpenPluginMarket,
}) => {
  useI18n();
  const { result, loading, readError, toggleError, togglingId, refresh, toggleBlockReason, toggle } = usePluginInventory(workspaceRoot);

  return (
    <section className="space-y-4">
      <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.plugins.plugins')}</h2>
      <div className={`${ISLAND_CARD} space-y-4`}>
        {readError ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert" className="m-0 text-[length:var(--fs-sm)] text-[var(--status-danger)]">{readError}</p>
            <Button size="sm" onClick={() => void refresh()}>{t('settings.c.plugins.retry')}</Button>
          </div>
        ) : result ? (
          <p role="status" className="m-0 text-[length:var(--fs-sm)] tabular-nums text-[var(--text-secondary)]">
            {t('settings.c.plugins.inventoryCount', {
              installed: result.plugins.length,
              enabled: result.plugins.filter((plugin) => plugin.enabled).length,
            })}
          </p>
        ) : (
          <p role="status" className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">{t('settings.c.plugins.loadingPlugins')}</p>
        )}

        {toggleError ? (
          <p role="alert" className="m-0 text-[length:var(--fs-sm)] text-[var(--status-danger)] [overflow-wrap:anywhere]">{toggleError}</p>
        ) : null}

        {result?.plugins.length ? (
          <ul aria-label={t('settings.c.plugins.installedPlugins')} aria-busy={loading || Boolean(togglingId)} className="m-0 list-none space-y-1 p-0">
            {result.plugins.map((plugin) => {
              const name = plugin.scope === 'builtin'
                ? getOfficialPluginDisplayName(plugin.manifest.id, plugin.manifest.name)
                : plugin.manifest.name || t('settings.c.plugins.unnamedPlugin');
              const reason = toggleBlockReason(plugin);
              const changing = togglingId === plugin.manifest.id;
              const detail = changing ? (plugin.enabled ? t('settings.c.plugins.disabling') : t('settings.c.plugins.enabling')) : reason;
              return (
                <li key={plugin.manifest.id} className="flex min-h-10 items-center justify-between gap-3 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-3 py-2">
                  <div className="min-w-0">
                    <p title={name} className="m-0 truncate text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{name}</p>
                    {detail ? (
                      <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{detail}</p>
                    ) : null}
                  </div>
                  <PaneSwitch
                    label={t('settings.c.plugins.enable', { name })}
                    checked={plugin.enabled}
                    disabled={loading || Boolean(togglingId || reason)}
                    onToggle={() => void toggle(plugin)}
                  />
                </li>
              );
            })}
          </ul>
        ) : null}

        {onOpenPluginMarket ? (
          <Button
            variant="primary"
            size="lg"
            className="max-w-full"
            rightIcon={<ArrowRight className="icon-16 shrink-0" aria-hidden="true" />}
            onClick={() => onOpenPluginMarket('market', 'official')}
          >
            {t('settings.c.plugins.openThePluginMarketInThe')}
          </Button>
        ) : null}
      </div>
    </section>
  );
};
