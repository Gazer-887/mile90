import { getLocale, t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tabs } from 'radix-ui';
import {
  ChevronRight,
  Copy,
  Download,
  FileArchive,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Plug,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Store,
  Tag,
  Trash2,
  TriangleAlert,
  Upload,
} from 'lucide-react';
import type {
  JsllPackExportResult,
  JsllPackInspection,
  LocalMarketOverview,
  LocalMarketPackageItem,
  OfficialPluginCatalogItem,
  PluginListResult,
  PluginProvidesSummary,
  PluginScope,
  PluginSigningStatus,
  PluginSummary,
  PluginTrustState,
  PluginTrustTier,
} from '@shared/plugin';
import { formatErrorMessage, getBridgeOrNull, getOfficialPluginDisplayName } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';
import { PluginConfigForm } from '@renderer/components/plugins/PluginConfigForm';
import { PaneSwitch } from './PaneSwitch';
import { MasterDetailLayout } from './MasterDetailLayout';
import { PluginIconBadge } from '@renderer/components/plugins/PluginIconBadge';
import {
  collectActivePluginUiSlots,
  PluginSlotRenderer,
  notifyPluginConfigSaved,
  subscribePluginConfigSaved,
} from '@renderer/components/plugins/PluginSlotRenderer';
import { PLUGIN_PANEL_OPEN_EVENT } from '@renderer/components/plugins/PluginActionChecklistPanel';

export type PluginsPaneTab = 'installed' | 'market' | 'import';
export type OpenPluginMarket = (tab?: PluginsPaneTab, focusSection?: 'official' | 'local' | null) => void;

export interface PluginsPaneProps {
  hideTitle?: boolean;
  workspaceRoot?: string | null;
  onAskAi?: (diagnostics: string) => void;
  initialTab?: PluginsPaneTab;
  initialFocusSection?: 'official' | 'local' | null;
  surface?: 'stage' | 'embedded';
  onOpenPluginMarket?: OpenPluginMarket;
  onOpenPluginSettings?: () => void;
}

const EMBEDDED_TAB_ITEMS: ReadonlyArray<{ id: PluginsPaneTab; label: string }> = [
  { id: 'installed', get label() { return t('settings.c.plugins.installed'); } },
  { id: 'import', get label() { return t('settings.c.plugins.importAndSigning'); } },
];

const SCOPE_LABELS: Record<PluginScope, string> = {
  get builtin() { return t('settings.c.plugins.builtIn'); },
  get global() { return t('settings.c.plugins.global'); },
  get project() { return t('settings.c.plugins.project'); },
};

const KIND_LABELS: Record<'bundle' | 'capability', string> = {
  get bundle() { return t('settings.c.plugins.bundle'); },
  get capability() { return t('settings.c.plugins.codePlugin'); },
};

const TRUST_BADGE_META: Partial<
  Record<PluginTrustState, { label: string; className: string }>
> = {
  builtin: {
    get label() { return t('settings.c.plugins.trustedBuiltIn'); },
    className: 'bg-[var(--bg-subtle)] text-[var(--status-auto)]',
  },
  trusted: {
    get label() { return t('settings.c.plugins.trusted'); },
    className: 'bg-[var(--bg-subtle)] text-[var(--status-auto)]',
  },
  untrusted: {
    get label() { return t('settings.c.plugins.untrusted'); },
    className:
      'border border-[var(--status-ask)]/40 bg-[var(--status-ask)]/10 text-[var(--status-ask)]',
  },
  'hash-changed': {
    get label() { return t('settings.c.plugins.contentChanged'); },
    className:
      'border border-[var(--status-ask)]/40 bg-[var(--status-ask)]/10 text-[var(--status-ask)]',
  },
  revoked: {
    get label() { return t('settings.c.plugins.revoked'); },
    className:
      'border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 text-[var(--status-danger)]',
  },
};

export interface TrustTierBadgeMeta {
  label: string;
  className: string;
  tone: PluginTrustTier;
}

export function trustTierBadgeMeta(
  tier: PluginTrustTier,
  revoked = false,
): TrustTierBadgeMeta {
  if (revoked || tier === 'red') {
    return {
      label: revoked ? t('settings.c.plugins.revoked') : t('settings.c.plugins.verificationError'),
      tone: 'red',
      className:
        'border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 text-[var(--status-danger)]',
    };
  }
  if (tier === 'green') {
    return {
      label: t('settings.c.plugins.trustedSignature'),
      tone: 'green',
      className:
        'border border-[var(--status-auto)]/35 bg-[var(--status-auto)]/10 text-[var(--status-auto)]',
    };
  }
  return {
    label: t('settings.c.plugins.unsigned'),
    tone: 'yellow',
    className:
      'border border-[var(--status-ask)]/40 bg-[var(--status-ask)]/10 text-[var(--status-ask)]',
  };
}

export function filterMarketPackages(
  items: readonly LocalMarketPackageItem[],
  query: string,
): LocalMarketPackageItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter((item) => {
    const haystack = [item.name, item.id, item.description, item.sourceName]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

const PROVIDES_LABELS: ReadonlyArray<{ key: keyof PluginProvidesSummary; label: string }> = [
  { key: 'skills', get label() { return t('settings.c.plugins.skills'); } },
  { key: 'rules', get label() { return t('settings.c.plugins.rules'); } },
  { key: 'commands', get label() { return t('settings.c.plugins.commands'); } },
  { key: 'hooks', get label() { return t('settings.c.plugins.hooks'); } },
  { key: 'agents', get label() { return t('settings.c.plugins.specialists'); } },
  { key: 'mcp', label: 'MCP' },
];

export function formatProvidesTags(summary?: PluginProvidesSummary | null): string[] {
  if (!summary) return [];
  return PROVIDES_LABELS.filter((entry) => Boolean(summary[entry.key])).map(
    (entry) => entry.label,
  );
}

export function formatShortSha256(sha256?: string | null): string {
  if (!sha256) return '';
  const trimmed = sha256.trim();
  return trimmed.length > 12 ? trimmed.slice(0, 12) : trimmed;
}

const PLUGINS_CHANGED_EVENT = 'jsll:plugins-changed';

function notifyPluginsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  }
}

interface PluginInventorySnapshot {
  workspaceRoot?: string | null;
  result?: PluginListResult;
  loading: boolean;
  error?: string;
}

/** 市场、设置开关与语音状态从同一宿主列表读取，插件变动后重新核对。 */
export function usePluginInventory(workspaceRoot?: string | null) {
  const [snapshot, setSnapshot] = useState<PluginInventorySnapshot>();
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<{ workspaceRoot?: string | null; message: string }>();
  const requestId = useRef(0);
  const toggleInFlight = useRef(false);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    setSnapshot((previous) => ({
      workspaceRoot,
      result: previous?.workspaceRoot === workspaceRoot ? previous?.result : undefined,
      loading: true,
    }));
    const bridge = getBridgeOrNull();
    if (!bridge?.listPlugins) {
      setSnapshot({ workspaceRoot, loading: false, error: t('settings.c.plugins.thePluginListIsUnavailableTry') });
      return;
    }
    try {
      const result = await bridge.listPlugins(workspaceRoot);
      if (!Array.isArray(result.plugins)) throw new Error(t('settings.c.plugins.pluginListUnavailable'));
      if (id === requestId.current) setSnapshot({ workspaceRoot, result, loading: false });
    } catch {
      if (id === requestId.current) setSnapshot({ workspaceRoot, loading: false, error: t('settings.c.plugins.couldNotLoadPluginsTryAgain') });
    }
  }, [workspaceRoot]);

  useEffect(() => {
    const onChange = () => void refresh();
    window.addEventListener(PLUGINS_CHANGED_EVENT, onChange);
    onChange();
    return () => {
      requestId.current += 1;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, onChange);
    };
  }, [refresh]);

  const current = snapshot?.workspaceRoot === workspaceRoot ? snapshot : undefined;
  const loading = current?.loading ?? true;
  const bridge = getBridgeOrNull();

  const toggleBlockReason = (plugin: PluginSummary): string | null => {
    if (plugin.trustState === 'revoked') return t('settings.c.plugins.revoked');
    if (
      !plugin.enabled && plugin.manifest.kind === 'capability' && plugin.scope === 'global' &&
      (plugin.trustState === 'untrusted' || plugin.trustState === 'hash-changed')
    ) {
      return t('settings.c.plugins.trustTheCurrentVersionUnderInstalled');
    }
    if (plugin.loadError !== null) return t('settings.c.plugins.couldNotLoadThePluginOpen');
    if (!plugin.scope || !plugin.dir?.trim() || (plugin.scope === 'project' && !workspaceRoot?.trim())) {
      return t('settings.c.plugins.pluginInformationIsIncompleteOpenInstalled');
    }
    if (!bridge?.setPluginEnabled) return t('settings.c.plugins.couldNotChangePluginStatus');
    return null;
  };

  const toggle = async (plugin: PluginSummary) => {
    if (loading || toggleInFlight.current || !plugin.scope || !bridge?.setPluginEnabled || toggleBlockReason(plugin)) return;
    toggleInFlight.current = true;
    setTogglingId(plugin.manifest.id);
    setToggleError(undefined);
    try {
      const enabled = !plugin.enabled;
      const result = await bridge.setPluginEnabled({
        pluginId: plugin.manifest.id,
        enabled,
        expectedScope: plugin.scope,
        expectedWorkspaceRoot: plugin.scope === 'project' ? workspaceRoot : undefined,
        expectedDir: plugin.dir,
      });
      if (result.enabled !== enabled) throw new Error(t('settings.c.plugins.thePluginDidNotChangeTo'));
    } catch {
      const name = plugin.manifest.name || t('settings.c.plugins.thisPlugin');
      setToggleError({ workspaceRoot, message: t('settings.c.plugins.couldNotChangeTheStatusOf', { name }) });
    } finally {
      notifyPluginsChanged();
      toggleInFlight.current = false;
      setTogglingId(null);
    }
  };

  return {
    result: current?.result,
    loading,
    readError: current?.error,
    toggleError: toggleError?.workspaceRoot === workspaceRoot ? toggleError?.message : undefined,
    togglingId,
    refresh,
    toggleBlockReason,
    toggle,
  };
}

export const PackExportResultCard: React.FC<{ result: JsllPackExportResult }> = ({
  result,
}) => {
  useI18n();
  const uncheckedCount = result.redactedItems.filter((item) => item.includes('(unscanned-non-text:')).length;
  const redactedCount = result.redactedItems.length - uncheckedCount;

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3.5 py-3 text-[length:var(--fs-xs)] space-y-1.5">
      <div className="font-medium text-[var(--text-primary)]">
        {t('settings.c.plugins.exportedJsllpackPackage')}{' '} {result.fileCount} {' '}{t('settings.c.plugins.files')}
      </div>
      <div className="text-[var(--text-secondary)] break-all">
        {t('settings.c.plugins.exportPath')}<code className="font-mono">{result.outputPath}</code>
      </div>
      <div className="text-[var(--text-secondary)]">
        {result.signed ? t('settings.c.plugins.signedWithLocalKey') : t('settings.c.plugins.unsigned')}
      </div>
      {redactedCount > 0 ? (
        <div className="text-[var(--text-secondary)]">{t('settings.c.plugins.redactedSensitiveSettings', { count: redactedCount })}</div>
      ) : null}
      {uncheckedCount > 0 ? (
        <p className="m-0 text-[var(--status-warning)]">{t('settings.c.plugins.couldNotScanFilesReviewThem', { count: uncheckedCount })}</p>
      ) : null}
      <details className="text-[var(--text-secondary)]">
        <summary className="cursor-pointer">{t('settings.c.plugins.technicalDetails')}</summary>
        <div className="mt-1 break-all">
          SHA-256 <code className="font-mono">{result.sha256}</code>
        </div>
        {result.signerKeyId ? (
          <div className="break-all">
            {t('settings.c.plugins.signerFingerprint')}{' '} <code className="font-mono">{result.signerKeyId}</code>
          </div>
        ) : null}
        {result.redactedItems.length > 0 ? (
          <ul className="mt-1 mb-0 break-words pl-4">
            {result.redactedItems.map((item) => <li key={item}>{item}</li>)}
          </ul>
        ) : null}
      </details>
    </div>
  );
};

export const PackInspectionSummary: React.FC<{
  inspection: JsllPackInspection;
  actionSlot?: React.ReactNode;
}> = ({ inspection, actionSlot }) => {
  useI18n();
  const badge = trustTierBadgeMeta(inspection.trustTier, inspection.revoked);
  const providesTags = formatProvidesTags(inspection.providesSummary);
  const kindLabel = KIND_LABELS[inspection.manifest.kind] ?? inspection.manifest.kind;
  const signatureLabel = badge.tone === 'yellow' && inspection.signature.valid
    ? t('settings.c.plugins.signerIsUntrusted')
    : badge.label;

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {inspection.manifest.name || inspection.manifest.id}
            </span>
            <span className="select-text rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              v{inspection.manifest.version}
            </span>
            <span className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
              {kindLabel}
            </span>
            <span
              className={[
                'rounded-[var(--radius-badge)] px-1.5 py-0.5 text-[length:var(--fs-count)]',
                badge.className,
              ].join(' ')}
            >
              {signatureLabel}
            </span>
            {inspection.alreadyInstalled && inspection.installedVersion ? (
              <span className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('settings.c.plugins.installedV')}{inspection.installedVersion}
              </span>
            ) : null}
          </div>
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.c.plugins.id')}{' '} <code className="font-mono">{inspection.manifest.id}</code>
            {inspection.manifest.description ? ` · ${inspection.manifest.description}` : ''}
          </div>
        </div>
        {actionSlot ? <div className="shrink-0">{actionSlot}</div> : null}
      </div>

      <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
        {t('settings.c.plugins.packageFiles', { count: inspection.entryCount, size: Math.max(1, Math.round(inspection.totalBytes / 1024)) })}
      </div>
      <details className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
        <summary className="cursor-pointer">{t('settings.c.plugins.technicalDetails')}</summary>
        <div className="mt-1 break-all">
          SHA-256 <code className="font-mono">{inspection.contentSha256}</code>
        </div>
        <div className="break-words">{inspection.trustReason}</div>
      </details>

      {inspection.revoked || inspection.trustTier === 'red' ? (
        <div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          <ShieldAlert className="icon-14 mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            {inspection.revocationReason
              ? t('settings.c.plugins.installationBlocked', { reason: inspection.revocationReason })
              : t('settings.c.plugins.installationBlocked', { reason: inspection.trustReason })}
          </span>
        </div>
      ) : null}

      {providesTags.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--fs-xs)]">
          <span className="text-[var(--text-muted)]">{t('settings.c.plugins.includes')}</span>
          {providesTags.map((tag) => (
            <span
              key={tag}
              className="rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
            >
              {tag}
            </span>
          ))}
        </div>
      ) : null}

      {inspection.permissions.length > 0 ? (
        <div className="space-y-1 text-[length:var(--fs-xs)]">
          <div className="text-[var(--text-muted)]">{t('settings.c.plugins.declaredPermissions')}</div>
          <ul className="m-0 list-disc pl-5 space-y-0.5 text-[var(--text-secondary)]">
            {inspection.permissions.map((perm) => (
              <li key={perm}>{perm}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('settings.c.plugins.noAdditionalPermissionsDeclared')}
        </div>
      )}
    </div>
  );
};

export const InstallConfirmBody: React.FC<{
  inspection: JsllPackInspection;
  trustCapability: boolean;
  onTrustCapabilityChange: (next: boolean) => void;
  trustBundleHooksMcp: boolean;
  onTrustBundleHooksMcpChange: (next: boolean) => void;
}> = ({
  inspection,
  trustCapability,
  onTrustCapabilityChange,
  trustBundleHooksMcp,
  onTrustBundleHooksMcpChange,
}) => (
  <div className="space-y-3">
    <PackInspectionSummary inspection={inspection} />
    {inspection.manifest.kind === 'capability' ? (
      <label className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={trustCapability}
          onChange={(e) => onTrustCapabilityChange(e.target.checked)}
        />
        <span>{t('settings.c.plugins.trustAndEnableThisVersionTo')}</span>
      </label>
    ) : null}
    {inspection.hasHooksOrMcp ? (
      <label className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={trustBundleHooksMcp}
          onChange={(e) => onTrustBundleHooksMcpChange(e.target.checked)}
        />
        <span>{t('settings.c.plugins.trustTheIncludedHooksAndMcp')}</span>
      </label>
    ) : null}
  </div>
);

export const UninstallConfirmBody: React.FC<{
  plugin: PluginSummary;
  preserveData: boolean;
  onPreserveDataChange: (next: boolean) => void;
}> = ({ plugin, preserveData, onPreserveDataChange }) => (
  <div className="space-y-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
    <p className="m-0">
      {t('settings.c.plugins.uninstallGlobalQuestion', {
        name: plugin.manifest.name || plugin.manifest.id,
        id: plugin.manifest.id,
      })}
    </p>
    <label className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[var(--text-primary)] cursor-pointer">
      <input
        type="checkbox"
        className="mt-0.5"
        checked={preserveData}
        onChange={(e) => onPreserveDataChange(e.target.checked)}
      />
      <span>{t('settings.c.plugins.keepPluginSettingsAndData')}</span>
    </label>
    {!preserveData ? <p className="m-0 text-[var(--status-warning)]">{t('settings.c.plugins.uninstallingWillAlsoDeleteSettingsAnd')}</p> : null}
  </div>
);

export const MarketPackageCard: React.FC<{
  item: LocalMarketPackageItem;
  busy: boolean;
  onInstallClick: (item: LocalMarketPackageItem) => void;
}> = ({ item, busy, onInstallClick }) => {
  useI18n();
  const badge = trustTierBadgeMeta(item.trustTier, item.revoked);
  const blocked = item.revoked || item.trustTier === 'red';
  const kindLabel = KIND_LABELS[item.kind] ?? item.kind;
  const providesSummary = (
    item as LocalMarketPackageItem & { providesSummary?: PluginProvidesSummary }
  ).providesSummary;
  const providesTags = formatProvidesTags(providesSummary);

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 [overflow-wrap:anywhere] space-y-2.5">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 basis-56 grow items-start gap-3">
          <PluginIconBadge icon={item.icon} pluginId={item.id} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {item.name || item.id}
              </span>
              <span className="select-text max-w-full rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                v{item.version}
              </span>
              <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                {kindLabel}
              </span>
              <span
                className={[
                  'shrink-0 rounded-[var(--radius-badge)] px-1.5 py-0.5 text-[length:var(--fs-count)]',
                  badge.className,
                ].join(' ')}
              >
                {badge.label}
              </span>
              {item.updateAvailable ? (
                <span className="shrink-0 rounded-[var(--radius-badge)] border border-[var(--status-readonly)]/35 bg-[var(--status-readonly)]/10 px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-readonly)]">
                  {t('settings.c.plugins.updateAvailable')}
                </span>
              ) : null}
            </div>
            <div className="mt-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {item.description || item.id}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-3 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span>{t('settings.c.plugins.source')}{item.sourceName}</span>
              <span>
                {t('settings.c.plugins.id')}{' '} <code className="font-mono">{item.id}</code>
              </span>
              {item.installedVersion ? <span>{t('settings.c.plugins.installedV2')}{item.installedVersion}</span> : null}
            </div>
          </div>
        </div>
        <div className="ml-auto shrink-0">
          <Button
            size="sm"
            variant={item.updateAvailable ? 'primary' : 'secondary'}
            disabled={blocked || busy}
            loading={busy}
            onClick={() => onInstallClick(item)}
          >
            {item.updateAvailable ? t('settings.c.plugins.upgrade') : item.installedVersion ? t('settings.c.plugins.reinstall') : t('settings.c.plugins.install')}
          </Button>
        </div>
      </div>

      {providesTags.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {providesTags.map((tag) => (
            <span
              key={tag}
              className="rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
            >
              {tag}
            </span>
          ))}
        </div>
      ) : null}

      {item.permissions.length > 0 ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('settings.c.plugins.permissions')}{item.permissions.join(' · ')}
        </div>
      ) : null}

      {blocked ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {t('settings.c.plugins.revocationOrVerificationIssue')}{item.revocationReason || item.trustReason}
        </div>
      ) : null}
    </div>
  );
};

export interface StickerIndexEntry {
  id: string;
  pack: string;
  label: string;
  fileName: string;
  tags?: string[];
  aiTags?: string[];
  /** listIndexedStickers({ includePreview: true }) 返回的缩略预览。 */
  thumbnailDataUrl?: string;
}

const OFFICIAL_PLUGIN_DESCRIPTION_KEYS = {
  'hardware-diagnostics': 'settings.c.plugins.official.hardware-diagnostics.description',
  'sticker-pack': 'settings.c.plugins.official.sticker-pack.description',
  'voice-input': 'settings.c.plugins.official.voice-input.description',
  'disk-cleanup': 'settings.c.plugins.official.disk-cleanup.description',
} as const;

function getOfficialPluginDescription(id: string, description: string): string {
  const key = Object.hasOwn(OFFICIAL_PLUGIN_DESCRIPTION_KEYS, id)
    ? OFFICIAL_PLUGIN_DESCRIPTION_KEYS[id as keyof typeof OFFICIAL_PLUGIN_DESCRIPTION_KEYS]
    : undefined;
  return key ? t(key) : description;
}

export const OfficialPluginCard: React.FC<{
  item: OfficialPluginCatalogItem;
  installedPlugin?: PluginSummary | null;
  busy: boolean;
  onInstall: (pluginId: string) => void;
  onUninstall: (pluginId: string) => void;
}> = ({ item, installedPlugin, busy, onInstall, onUninstall }) => {
  useI18n();
  const kindLabel = KIND_LABELS[item.kind] ?? item.kind;
  const conflict = item.installConflict === true;
  const isEnabled = installedPlugin ? installedPlugin.enabled : item.installed;
  const statusLabel = conflict
    ? t('settings.c.plugins.conflictingId')
    : item.installed
      ? isEnabled ? t('settings.c.plugins.enabled2') : t('settings.c.plugins.disabled')
      : item.hasExistingData ? t('settings.c.plugins.dataKept') : t('settings.c.plugins.notInstalled');

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 [overflow-wrap:anywhere] space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 basis-56 grow items-start gap-3">
          <PluginIconBadge icon={item.icon} pluginId={item.id} />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {getOfficialPluginDisplayName(item.id, item.name)}
              </span>
              <span className="select-text rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                v{item.version}
              </span>
              <span className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                {kindLabel}
              </span>
              <span
                className={[
                  'rounded-[var(--radius-badge)] px-1.5 py-0.5 text-[length:var(--fs-count)]',
                  'bg-[var(--bg-subtle)]',
                  conflict ? 'text-[var(--status-warning)]'
                    : item.installed && isEnabled ? 'text-[var(--status-auto)]' : 'text-[var(--text-muted)]',
                ].join(' ')}
              >
                {statusLabel}
              </span>
              {!conflict && item.updateAvailable ? (
                <span className="rounded-[var(--radius-badge)] border border-[var(--status-readonly)]/35 bg-[var(--status-readonly)]/10 px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-readonly)]">
                  {t('settings.c.plugins.updateAvailable')}
                </span>
              ) : null}
            </div>
            <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {getOfficialPluginDescription(item.id, item.description)}
            </div>
            {item.permissions.length > 0 ? (
              <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('settings.c.plugins.permissions')}{item.permissions.join(' · ')}
              </div>
            ) : null}
          </div>
        </div>
        <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5">
          {conflict ? (
            <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.c.plugins.manageThisPluginUnderInstalled')}</span>
          ) : !item.installed ? (
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              disabled={busy}
              onClick={() => onInstall(item.id)}
            >
              {t('settings.c.plugins.install2')}
            </Button>
          ) : (
            <>
              {item.updateAvailable ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  disabled={busy}
                  onClick={() => onInstall(item.id)}
                >
                  {t('settings.c.plugins.update')}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                loading={busy}
                disabled={busy}
                onClick={() => onUninstall(item.id)}
              >
                {t('settings.c.plugins.uninstallKeepData')}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

interface StickerScanDiagnostics {
  matched?: number;
  skippedDepth?: number;
  skippedSize?: number;
  skippedFormat?: number;
  skippedVisited?: number;
  skippedUnavailable?: number;
  skippedHardlink?: number;
}

function formatSavedStickerSummary(count: number, diagnostics?: StickerScanDiagnostics): string {
  const skippedNotes: string[] = [];
  const { skippedDepth = 0, skippedSize = 0, skippedHardlink = 0, skippedUnavailable = 0 } = diagnostics ?? {};
  if (skippedDepth > 0) {
    skippedNotes.push(t('settings.c.plugins.directoriesTooDeeplyNested', { count: skippedDepth }));
  }
  if (skippedSize > 0) {
    skippedNotes.push(t('settings.c.plugins.oversizedFiles', { count: skippedSize }));
  }
  if (skippedHardlink > 0) {
    skippedNotes.push(t('settings.c.plugins.hardLinkedFiles', { count: skippedHardlink }));
  }
  if (skippedUnavailable > 0) {
    skippedNotes.push(t('settings.c.plugins.unavailableFilesExistingTagsKept', { count: skippedUnavailable }));
  }
  return skippedNotes.length > 0
    ? t('settings.c.plugins.settingsSavedFoundStickersSkipped', { count, items: new Intl.ListFormat(getLocale()).format(skippedNotes) })
    : t('settings.c.plugins.settingsSavedFoundStickers', { count });
}

/** 表情标签行默认只给摘要，展开才进编辑；摘要最多展示 4 个徽章，其余折成计数。 */
const STICKER_TAG_SUMMARY_LIMIT = 4;
/** 预览模式单次最多返回这么多条缩略图；超过时列表会被插件截断，需要另取完整索引。 */
const STICKER_PREVIEW_LIMIT = 40;

interface StickerIndexResponse {
  configured?: boolean;
  entries?: StickerIndexEntry[];
  directoryKey?: string;
  diagnostics?: StickerScanDiagnostics;
  previewTruncated?: boolean;
}

export const StickerManagementPanel: React.FC<{
  onStatusNote?: (msg: string) => void;
  onError?: (msg: string) => void;
}> = ({ onStatusNote, onError }) => {
  useI18n();
  const [entries, setEntries] = useState<StickerIndexEntry[]>([]);
  const [configured, setConfigured] = useState<boolean>(true);
  const [loading, setLoading] = useState(false);
  const [tagging, setTagging] = useState(false);
  const [tagResultMessage, setTagResultMessage] = useState<string | null>(null);
  const [tagDrafts, setTagDrafts] = useState<Record<string, string>>({});
  /** 识图打标默认只补未标注；勾选后连已标注的表情一起重打。 */
  const [retagAllStickers, setRetagAllStickers] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [savedScanSummary, setSavedScanSummary] = useState<string | null>(null);
  const [configRevision, setConfigRevision] = useState(0);
  const requestSeq = useRef(0);
  const reportedConfigRevision = useRef(0);
  const directoryKeyRef = useRef<string | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const loadStickers = useCallback(async (opts?: { manual?: boolean }) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) return;
    const seq = ++requestSeq.current;
    const afterSave = configRevision > reportedConfigRevision.current;
    if (afterSave) {
      reportedConfigRevision.current = configRevision;
      directoryKeyRef.current = null;
      setSavedScanSummary(null);
      setEntries([]);
      setTagDrafts({});
      setExpandedId(null);
    } else if (opts?.manual) {
      setSavedScanSummary(null);
    }
    setLoading(true);
    try {
      const invoke = bridge.invokePlugin;
      const fetchIndex = async (args: Record<string, unknown>): Promise<StickerIndexResponse | null> =>
        (await invoke({
          pluginId: 'sticker-pack',
          method: 'listIndexedStickers',
          args,
        })) as StickerIndexResponse | null;
      // 预览模式会按上限截断条目列表；一旦截断必须补一次完整索引，不能把表情列表缩短。
      let res = await fetchIndex({ includePreview: true, limit: STICKER_PREVIEW_LIMIT });
      if (res?.previewTruncated === true) {
        const thumbnails = new Map<string, string>();
        for (const entry of res.entries ?? []) {
          if (entry.thumbnailDataUrl) thumbnails.set(entry.id, entry.thumbnailDataUrl);
        }
        const full = await fetchIndex({});
        if (seq !== requestSeq.current) return;
        res = full
          ? {
              ...full,
              entries: (full.entries ?? []).map((entry) => {
                const thumbnail = thumbnails.get(entry.id);
                return thumbnail ? { ...entry, thumbnailDataUrl: thumbnail } : entry;
              }),
            }
          : null;
      }
      if (seq !== requestSeq.current) return;
      directoryKeyRef.current = typeof res?.directoryKey === 'string' ? res.directoryKey : null;
      setConfigured(Boolean(res?.configured));
      const list = Array.isArray(res?.entries) ? res.entries : [];
      setEntries(list);
      const nextDrafts: Record<string, string> = {};
      for (const entry of list) {
        nextDrafts[entry.id] = (entry.tags ?? []).join(' ');
      }
      setTagDrafts(nextDrafts);
      if (afterSave) {
        const matchedCount = typeof res?.diagnostics?.matched === 'number' ? res.diagnostics.matched : list.length;
        setSavedScanSummary(formatSavedStickerSummary(matchedCount, res?.diagnostics));
      }
    } catch (err) {
      if (seq === requestSeq.current) onErrorRef.current?.(formatErrorMessage(err).message);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [configRevision]);

  useEffect(() => {
    void loadStickers();
    return () => { requestSeq.current += 1; };
  }, [loadStickers]);
  useEffect(() => subscribePluginConfigSaved('sticker-pack', () => {
    setConfigRevision((revision) => revision + 1);
  }), []);

  const handleSaveTags = async (entryId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) return;
    if (!directoryKeyRef.current) {
      onError?.(t('settings.c.plugins.refreshTheStickerIndexBeforeSaving'));
      return;
    }
    const raw = tagDrafts[entryId] ?? '';
    const tags = raw
      .split(/[\s,，、]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setSavingId(entryId);
    try {
      await bridge.invokePlugin({
        pluginId: 'sticker-pack',
        method: 'updateStickerTags',
        args: {
          id: entryId,
          tags,
          expectedDirectoryKey: directoryKeyRef.current,
        },
      });
      onStatusNote?.(t('settings.c.plugins.updatedTagsForSticker', { name: entryId }));
      await loadStickers();
    } catch (err) {
      onError?.(formatErrorMessage(err).message);
    } finally {
      setSavingId(null);
    }
  };

  const handleAiTagging = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.invokePlugin) return;
    setTagging(true);
    setTagResultMessage(null);
    try {
      const res = (await bridge.invokePlugin({
        pluginId: 'sticker-pack',
        method: 'aiTagStickers',
        args: { onlyUntagged: !retagAllStickers },
      })) as { tagged?: number; skipped?: number; failed?: number; message?: string } | null;
      const msg =
        res?.message ??
        t('settings.c.plugins.imageTaggingFinishedTaggedSkippedFailed', { tagged: res?.tagged ?? 0, skipped: res?.skipped ?? 0, failed: res?.failed ?? 0 });
      setTagResultMessage(msg);
      onStatusNote?.(msg);
      await loadStickers();
    } catch (err) {
      onError?.(formatErrorMessage(err).message);
    } finally {
      setTagging(false);
    }
  };

  return (
    <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
          <Tag className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
          <span>{t('settings.c.plugins.stickerTagCount', { count: entries.length })}</span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            loading={loading}
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={() => void loadStickers({ manual: true })}
          >
            {t('settings.c.plugins.refreshIndex')}
          </Button>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              data-testid="sticker-retag-all"
              checked={retagAllStickers}
              disabled={!configured || tagging}
              onChange={(event) => setRetagAllStickers(event.target.checked)}
              className="h-3.5 w-3.5 rounded border border-[var(--border-strong)] accent-[var(--accent)]"
            />
            <span>{t('settings.c.plugins.retagAllStickers')}</span>
          </label>
          <Button
            size="sm"
            variant="secondary"
            loading={tagging}
            disabled={!configured || tagging}
            leftIcon={<Sparkles className="icon-14" aria-hidden="true" />}
            onClick={() => void handleAiTagging()}
          >
            {tagging ? t('settings.c.plugins.taggingImages') : t('settings.c.plugins.tagStickersWithAVisionModel')}
          </Button>
        </div>
      </div>

      {savedScanSummary ? (
        <div role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {savedScanSummary}
        </div>
      ) : null}

      {tagResultMessage ? (
        <div className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {tagResultMessage}
        </div>
      ) : null}

      {!configured ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {loading ? t('settings.c.plugins.scanningStickers') : t('settings.c.plugins.noDirectorySelected')}
        </div>
      ) : entries.length === 0 ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {loading ? t('settings.c.plugins.scanningStickers') : t('settings.c.plugins.noStickersYet')}
        </div>
      ) : (
        <div className="max-h-[260px] overflow-y-auto space-y-2 pr-1">
          {entries.map((entry) => {
            const displayName = entry.label || entry.fileName;
            const expanded = expandedId === entry.id;
            const summaryTags = Array.from(new Set([
              ...(entry.tags ?? []),
              ...(entry.aiTags ?? []),
            ]));
            const visibleTags = summaryTags.slice(0, STICKER_TAG_SUMMARY_LIMIT);
            const hiddenTagCount = summaryTags.length - visibleTags.length;
            const editPanelId = `sticker-tag-editor-${entry.id}`;
            return (
              <div
                key={entry.id}
                className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-island)]"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={expanded ? editPanelId : undefined}
                  aria-label={t('settings.c.plugins.editStickerTagsState', {
              action: expanded ? t('settings.c.plugins.collapse') : t('settings.c.plugins.expand'),
              name: displayName,
              status: summaryTags.length > 0 ? t('settings.c.plugins.tags', { count: summaryTags.length }) : t('settings.c.plugins.untagged'),
            })}
                  title={summaryTags.length > 0 ? new Intl.ListFormat(getLocale()).format(summaryTags) : undefined}
                  onClick={() => setExpandedId((prev) => (prev === entry.id ? null : entry.id))}
                  className="flex w-full min-w-0 cursor-pointer flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-[var(--radius-tag)] px-3 py-2 text-left text-[length:var(--fs-xs)] transition-colors duration-[var(--duration-micro)] hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span className="flex min-w-0 flex-1 basis-40 items-center gap-1.5">
                    <ChevronRight
                      className={`icon-14 shrink-0 text-[var(--text-muted)] transition-transform duration-[var(--duration-micro)] motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
                      aria-hidden="true"
                    />
                    {entry.thumbnailDataUrl ? (
                      <img
                        src={entry.thumbnailDataUrl}
                        alt=""
                        data-testid={`sticker-thumb-${entry.id}`}
                        className="h-6 w-6 shrink-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] object-cover"
                      />
                    ) : null}
                    <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                      {displayName}
                    </span>
                    <span className="shrink-0 text-[var(--text-muted)]">·</span>
                    <span className="min-w-0 truncate text-[var(--text-muted)]">{entry.pack}</span>
                  </span>
                  <span className="flex min-w-0 flex-wrap items-center gap-1">
                    {visibleTags.length > 0 ? (
                      <>
                        {visibleTags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                          >
                            {tag}
                          </span>
                        ))}
                        {hiddenTagCount > 0 ? (
                          <span className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                            {`+${hiddenTagCount}`}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                        {t('settings.c.plugins.untagged')}
                      </span>
                    )}
                  </span>
                </button>
                {expanded ? (
                  <div
                    id={editPanelId}
                    className="flex items-center gap-2 border-t border-[var(--border-hairline)] px-3 py-2"
                  >
                    <input
                      type="text"
                      autoFocus
                      value={tagDrafts[entry.id] ?? ''}
                      onChange={(e) =>
                        setTagDrafts((prev) => ({ ...prev, [entry.id]: e.target.value }))
                      }
                      placeholder={t('settings.c.plugins.enterCustomTagsSeparatedBySpaces')}
                      aria-label={t('settings.c.plugins.editTagsFor', { name: displayName })}
                      className="flex-1 min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--focus-ring)]"
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={savingId === entry.id}
                      onClick={() => void handleSaveTags(entry.id)}
                    >
                      {t('settings.c.plugins.saveTags')}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

/** 主舞台「插件市场」聚焦发现与安装；设置页「插件」聚焦已安装管理、配置、导入与签名。 */
export const PluginsPane: React.FC<PluginsPaneProps> = ({
  workspaceRoot,
  onAskAi,
  initialTab = 'installed',
  initialFocusSection = null,
  surface = 'stage',
  hideTitle = false,
  onOpenPluginMarket,
  onOpenPluginSettings,
}) => {
  useI18n();
  const stage = surface === 'stage';
  const resolvedInitialTab: PluginsPaneTab = stage
    ? 'market'
    : initialTab === 'market'
      ? 'installed'
      : initialTab;
  const [activeTab, setActiveTab] = useState<PluginsPaneTab>(resolvedInitialTab);
  const officialHeadingRef = useRef<HTMLHeadingElement>(null);
  const localHeadingRef = useRef<HTMLHeadingElement>(null);
  const pendingFocusSection = useRef(initialFocusSection);

  useEffect(() => {
    const nextTab: PluginsPaneTab = stage
      ? 'market'
      : initialTab === 'market'
        ? 'installed'
        : initialTab;
    pendingFocusSection.current = nextTab === 'market' ? initialFocusSection : null;
    setActiveTab(nextTab);
  }, [stage, initialTab, initialFocusSection]);

  const { result, loading, readError, toggleError, togglingId, refresh, toggleBlockReason, toggle } = usePluginInventory(workspaceRoot);
  const plugins = result?.plugins ?? [];
  const pluginsDir = result?.pluginsDir;
  const workspacePluginsDir = result?.workspacePluginsDir;
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [trustingId, setTrustingId] = useState<string | null>(null);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);

  // 插件清单刷新后保持选中合法：被卸载的插件自动让位给第一项。
  useEffect(() => {
    setSelectedPluginId((prev) => {
      if (prev && plugins.some((plugin) => plugin.manifest.id === prev)) return prev;
      return plugins[0]?.manifest.id ?? null;
    });
  }, [plugins]);

  // 导出状态
  const [exportTarget, setExportTarget] = useState<PluginSummary | null>(null);
  const [exportSign, setExportSign] = useState(true);
  const [exportBusy, setExportBusy] = useState(false);
  const [lastExportResult, setLastExportResult] = useState<JsllPackExportResult | null>(null);

  // 卸载状态
  const [uninstallTarget, setUninstallTarget] = useState<PluginSummary | null>(null);
  const [preserveDataOnUninstall, setPreserveDataOnUninstall] = useState(true);
  const [uninstallBusy, setUninstallBusy] = useState(false);

  // 本地市场状态
  const [marketOverview, setMarketOverview] = useState<LocalMarketOverview>({
    sources: [],
    items: [],
    errors: [],
  });
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketQuery, setMarketQuery] = useState('');
  const [marketBusyKey, setMarketBusyKey] = useState<string | null>(null);

  // 官方推荐（可选装）状态
  const [officialPlugins, setOfficialPlugins] = useState<OfficialPluginCatalogItem[]>([]);
  const [officialLoading, setOfficialLoading] = useState(false);
  const [officialBusyId, setOfficialBusyId] = useState<string | null>(null);
  const [officialUninstallTarget, setOfficialUninstallTarget] = useState<OfficialPluginCatalogItem | null>(null);
  const officialRequestSeq = useRef(0);

  // 安装确认弹窗（本地市场 & 导入共用）
  const [inspectDialogTarget, setInspectDialogTarget] = useState<JsllPackInspection | null>(null);
  const [trustCapabilityOnInstall, setTrustCapabilityOnInstall] = useState(false);
  const [trustHooksMcpOnInstall, setTrustHooksMcpOnInstall] = useState(false);
  const [installBusy, setInstallBusy] = useState(false);

  // 导入与签名状态
  const [manualPackPath, setManualPackPath] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [inspectingPack, setInspectingPack] = useState(false);
  const [importedInspection, setImportedInspection] = useState<JsllPackInspection | null>(null);
  const [signingStatus, setSigningStatus] = useState<PluginSigningStatus | null>(null);
  const [signingBusy, setSigningBusy] = useState(false);
  const [newSignerLabel, setNewSignerLabel] = useState('');
  const [newSignerPem, setNewSignerPem] = useState('');

  const refreshMarket = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginMarketList) return;
    setMarketLoading(true);
    try {
      const res = await bridge.pluginMarketList();
      setMarketOverview(res);
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setMarketLoading(false);
    }
  }, []);

  const refreshOfficial = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginOfficialList) return;
    const requestId = ++officialRequestSeq.current;
    setOfficialLoading(true);
    try {
      const res = await bridge.pluginOfficialList();
      if (requestId === officialRequestSeq.current) {
        setOfficialPlugins(Array.isArray(res) ? res : []);
      }
    } catch (err) {
      if (requestId === officialRequestSeq.current) setError(formatErrorMessage(err).message);
    } finally {
      if (requestId === officialRequestSeq.current) setOfficialLoading(false);
    }
  }, []);

  const refreshSigning = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginSigningStatus) return;
    try {
      const res = await bridge.pluginSigningStatus();
      setSigningStatus(res);
    } catch (err) {
      setError(formatErrorMessage(err).message);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'market') {
      void refreshOfficial();
      void refreshMarket();
    } else if (activeTab === 'import') {
      void refreshSigning();
    }
  }, [activeTab, refreshMarket, refreshOfficial, refreshSigning]);

  useEffect(() => {
    if (activeTab !== 'market' || !pendingFocusSection.current) return;
    const heading = pendingFocusSection.current === 'official'
      ? officialHeadingRef.current
      : localHeadingRef.current;
    if (!heading) return;
    pendingFocusSection.current = null;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'nearest' });
  }, [activeTab, initialTab, initialFocusSection]);

  const trustCurrentVersion = useCallback(
    async (plugin: PluginSummary) => {
      const bridge = getBridgeOrNull();
      if (!bridge?.pluginSetTrust) {
        setError(t('settings.c.plugins.thisVersionCannotTrustPlugins'));
        return;
      }
      if (!plugin.contentSha256) {
        setError(t('settings.c.plugins.couldNotVerifyThePluginThis'));
        return;
      }
      setTrustingId(plugin.manifest.id);
      setError(null);
      try {
        await bridge.pluginSetTrust({
          pluginId: plugin.manifest.id,
          contentSha256: plugin.contentSha256,
          trusted: true,
        });
        notifyPluginsChanged();
      } catch (err) {
        setError(formatErrorMessage(err).message);
      } finally {
        setTrustingId(null);
      }
    },
    [],
  );

  // 其他面板（硬件体检「清理此盘」）请求打开某个插件面板时，切回已安装页并选中该插件。
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onOpenPanel = (event: Event) => {
      const detail = (event as CustomEvent<{ pluginId?: unknown }>).detail;
      const pluginId = detail && typeof detail.pluginId === 'string' ? detail.pluginId.trim() : '';
      if (!pluginId) return;
      setActiveTab('installed');
      setSelectedPluginId(pluginId);
      window.setTimeout(() => {
        const node = typeof document === 'undefined'
          ? null
          : document.getElementById(`plugin-settings-${pluginId}`);
        if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
      }, 0);
    };
    window.addEventListener(PLUGIN_PANEL_OPEN_EVENT, onOpenPanel);
    return () => window.removeEventListener(PLUGIN_PANEL_OPEN_EVENT, onOpenPanel);
  }, []);

  const handleRunExport = useCallback(async () => {
    if (!exportTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginPickExportPath || !bridge?.pluginPackExport) {
      setError(t('settings.c.plugins.thisVersionCannotExportPlugins'));
      return;
    }
    setExportBusy(true);
    setError(null);
    try {
      const defaultFileName = `${exportTarget.manifest.id}-${exportTarget.manifest.version}.jsllpack`;
      const picked = await bridge.pluginPickExportPath({ defaultFileName });
      if (picked.error) {
        setError(picked.error);
        return;
      }
      if (picked.canceled || !picked.path) return;
      const result = await bridge.pluginPackExport({
        pluginId: exportTarget.manifest.id,
        outputPath: picked.path,
        sign: exportSign,
      });
      setLastExportResult(result);
      setExportTarget(null);
      setStatusNote(t('settings.c.plugins.exportedTo', { name: exportTarget.manifest.name || exportTarget.manifest.id, path: result.outputPath }));
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setExportBusy(false);
    }
  }, [exportSign, exportTarget]);

  const handleConfirmUninstall = useCallback(async () => {
    if (!uninstallTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginUninstall) {
      setError(t('settings.c.plugins.thisVersionCannotUninstallPlugins'));
      return;
    }
    setUninstallBusy(true);
    setError(null);
    try {
      await bridge.pluginUninstall({
        pluginId: uninstallTarget.manifest.id,
        removeData: !preserveDataOnUninstall,
      });
      setStatusNote(t('settings.c.plugins.uninstalled', { name: uninstallTarget.manifest.name || uninstallTarget.manifest.id }));
      setUninstallTarget(null);
      notifyPluginsChanged();
      await refreshOfficial();
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setUninstallBusy(false);
    }
  }, [preserveDataOnUninstall, refreshOfficial, uninstallTarget]);

  const openInstallConfirmFromPath = useCallback(async (packPath: string, busyKey?: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginPackInspect) {
      setError(t('settings.c.plugins.thisVersionCannotInspectPluginPackages'));
      return;
    }
    if (busyKey) setMarketBusyKey(busyKey);
    setError(null);
    try {
      const inspection = await bridge.pluginPackInspect({ packPath });
      setTrustCapabilityOnInstall(inspection.trustTier === 'green');
      setTrustHooksMcpOnInstall(inspection.trustTier === 'green');
      setInspectDialogTarget(inspection);
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      if (busyKey) setMarketBusyKey(null);
    }
  }, []);

  const handleConfirmInstall = useCallback(async () => {
    if (!inspectDialogTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginPackInstall) {
      setError(t('settings.c.plugins.thisVersionCannotInstallPluginPackages'));
      return;
    }
    setInstallBusy(true);
    setError(null);
    try {
      if (!inspectDialogTarget.previewToken) {
        setError(t('settings.c.plugins.thePreviewTokenIsMissingPreview'));
        return;
      }
      const isCapability = inspectDialogTarget.manifest.kind === 'capability';
      const res = await bridge.pluginPackInstall({
        packPath: inspectDialogTarget.packPath,
        previewToken: inspectDialogTarget.previewToken,
        trustCapability: isCapability ? trustCapabilityOnInstall : undefined,
        trustBundleHooksMcp: inspectDialogTarget.hasHooksOrMcp ? trustHooksMcpOnInstall : undefined,
        enableAfterInstall: !isCapability || trustCapabilityOnInstall,
      });
      setStatusNote(t('settings.c.plugins.installedV3', { name: res.plugin.manifest.name || res.plugin.manifest.id, version: res.plugin.manifest.version }));
      setInspectDialogTarget(null);
      notifyPluginsChanged();
      await refreshOfficial();
      if (activeTab === 'market') {
        await refreshMarket();
      }
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setInstallBusy(false);
    }
  }, [
    activeTab,
    inspectDialogTarget,
    refreshMarket,
    refreshOfficial,
    trustCapabilityOnInstall,
    trustHooksMcpOnInstall,
  ]);

  const handleAddMarketSource = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory || !bridge?.pluginMarketAddSource) {
      setError(t('settings.c.plugins.thisVersionCannotAddLocalDirectories'));
      return;
    }
    setError(null);
    try {
      const picked = await bridge.pickDirectory({ title: t('settings.c.plugins.chooseALocalPluginMarketDirectory') });
      if (picked.error) {
        setError(picked.error);
        return;
      }
      if (picked.canceled || !picked.path) return;
      await bridge.pluginMarketAddSource({ dirPath: picked.path });
      await refreshMarket();
    } catch (err) {
      setError(formatErrorMessage(err).message);
    }
  }, [refreshMarket]);

  const handleRemoveMarketSource = useCallback(
    async (sourceId: string) => {
      const bridge = getBridgeOrNull();
      if (!bridge?.pluginMarketRemoveSource) return;
      setError(null);
      try {
        await bridge.pluginMarketRemoveSource({ sourceId });
        await refreshMarket();
      } catch (err) {
        setError(formatErrorMessage(err).message);
      }
    },
    [refreshMarket],
  );

  const inspectImportedFile = useCallback(async (packPath: string) => {
    const trimmed = packPath.trim();
    if (!trimmed) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginPackInspect) {
      setError(t('settings.c.plugins.thisVersionCannotInspectPluginPackages'));
      return;
    }
    setInspectingPack(true);
    setError(null);
    try {
      const inspection = await bridge.pluginPackInspect({ packPath: trimmed });
      setImportedInspection(inspection);
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setInspectingPack(false);
    }
  }, []);

  const handlePickPackFile = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginPickPackFile) {
      setError(t('settings.c.plugins.thisVersionCannotChooseFiles'));
      return;
    }
    setError(null);
    try {
      const picked = await bridge.pluginPickPackFile();
      if (picked.error) {
        setError(picked.error);
        return;
      }
      if (picked.canceled || !picked.path) return;
      setManualPackPath(picked.path);
      await inspectImportedFile(picked.path);
    } catch (err) {
      setError(formatErrorMessage(err).message);
    }
  }, [inspectImportedFile]);

  const handleOfficialInstall = useCallback(
    async (pluginId: string) => {
      const bridge = getBridgeOrNull();
      if (!bridge?.pluginOfficialInstall) {
        setError(t('settings.c.plugins.thisVersionCannotInstallOfficialPlugins'));
        return;
      }
      setOfficialBusyId(pluginId);
      setError(null);
      try {
        const res = await bridge.pluginOfficialInstall({ pluginId });
        setStatusNote(
          t('settings.c.plugins.installedV3', { name: res.plugin.manifest.name || res.plugin.manifest.id, version: res.plugin.manifest.version }),
        );
        notifyPluginsChanged();
        await refreshOfficial();
      } catch (err) {
        notifyPluginsChanged();
        await refreshOfficial();
        setError(formatErrorMessage(err).message);
      } finally {
        setOfficialBusyId(null);
      }
    },
    [refreshOfficial],
  );

  const handleOfficialUninstall = useCallback(async () => {
    if (!officialUninstallTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginOfficialUninstall) {
      setOfficialUninstallTarget(null);
      setError(t('settings.c.plugins.couldNotUninstallTheOfficialPlugin'));
      return;
    }
    const { id, name } = officialUninstallTarget;
    setOfficialBusyId(id);
    setError(null);
    try {
      await bridge.pluginOfficialUninstall({ pluginId: id, removeData: false });
      setOfficialUninstallTarget(null);
      setStatusNote(t('settings.c.plugins.uninstalledSettingsModelsAndLocalIndexes', { name }));
      notifyPluginsChanged();
      await refreshOfficial();
    } catch {
      setOfficialUninstallTarget(null);
      notifyPluginsChanged();
      await refreshOfficial();
      setError(t('settings.c.plugins.couldNotUninstallCheckItsStatus', { name }));
    } finally {
      setOfficialBusyId(null);
    }
  }, [officialUninstallTarget, refreshOfficial]);

  const handleDropPack = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragActive(false);
      const file = event.dataTransfer.files?.[0] as (File & { path?: string }) | undefined;
      const bridge = getBridgeOrNull();
      const filePath = (file ? bridge?.getPathForFile?.(file) : null) ?? file?.path ?? null;
      if (!filePath) {
        setError(
          t('settings.c.plugins.couldNotReadTheDroppedFile'),
        );
        return;
      }
      setManualPackPath(filePath);
      void inspectImportedFile(filePath);
    },
    [inspectImportedFile],
  );

  const handleGenerateKeypair = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginSigningGenerate) {
      setError(t('settings.c.plugins.thisVersionCannotGenerateSigningKeys'));
      return;
    }
    setSigningBusy(true);
    setError(null);
    try {
      const status = await bridge.pluginSigningGenerate();
      setSigningStatus(status);
      setStatusNote(t('settings.c.plugins.localSigningKeyGenerated'));
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setSigningBusy(false);
    }
  }, []);

  const handleTrustSigner = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginSigningTrustSigner) return;
    const pem = newSignerPem.trim();
    if (!pem) {
      setError(t('settings.c.plugins.pasteTheSignerSPublicKey'));
      return;
    }
    setSigningBusy(true);
    setError(null);
    try {
      const status = await bridge.pluginSigningTrustSigner({
        publicKeyPem: pem,
        label: newSignerLabel.trim() || undefined,
        trusted: true,
      });
      setSigningStatus(status);
      setNewSignerPem('');
      setNewSignerLabel('');
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setSigningBusy(false);
    }
  }, [newSignerLabel, newSignerPem]);

  const handleUntrustSigner = useCallback(async (keyId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginSigningTrustSigner) return;
    setSigningBusy(true);
    setError(null);
    try {
      const status = await bridge.pluginSigningTrustSigner({ keyId, trusted: false });
      setSigningStatus(status);
    } catch (err) {
      setError(formatErrorMessage(err).message);
    } finally {
      setSigningBusy(false);
    }
  }, []);

  const filteredMarketItems = useMemo(
    () => filterMarketPackages(marketOverview.items, marketQuery),
    [marketOverview.items, marketQuery],
  );

  const displayedError = error ?? (activeTab === 'installed' ? toggleError : undefined);
  const installedPluginItems = plugins.map((plugin) => {
    const manifest = plugin.manifest;
    const broken = plugin.loadError !== null;
    const description = plugin.scope === 'builtin'
      ? getOfficialPluginDescription(manifest.id, manifest.description)
      : manifest.description;
    return {
      id: manifest.id,
      label: plugin.scope === 'builtin'
        ? getOfficialPluginDisplayName(manifest.id, manifest.name)
        : manifest.name || manifest.id,
      description,
      keywords: `${manifest.id} ${manifest.name} ${description ?? ''}`,
      icon: <PluginIconBadge icon={manifest.icon} pluginId={manifest.id} />,
      badge: broken ? (
        <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-danger)]">
          {t('settings.c.plugins.couldNotLoad')}
        </span>
      ) : undefined,
      trailing: (
        <PaneSwitch
          checked={Boolean(plugin.enabled)}
          label={t('settings.c.plugins.enableOrDisablePlugin', { name: manifest.name || manifest.id })}
          disabled={loading || Boolean(trustingId || togglingId) || Boolean(toggleBlockReason(plugin))}
          onToggle={() => {
            setError(null);
            void toggle(plugin);
          }}
        />
      ),
    };
  });
  const SectionHeading = stage ? 'h2' : 'h3';
  const content = (
    <section className={stage ? 'mx-auto w-full max-w-[1280px] space-y-6 px-6 pt-7 pb-12 sm:px-8 lg:px-12' : 'space-y-5'}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        {hideTitle ? null : stage ? (
          <h1 className="m-0 text-[length:var(--fs-hero)] leading-[var(--lh-tight)] font-semibold">{t('settings.c.plugins.pluginMarket')}</h1>
        ) : (
          <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.plugins.plugins')}</h2>
        )}
        {stage ? (
          onOpenPluginSettings ? (
            <Button variant="ghost" size="sm" onClick={onOpenPluginSettings}>
              {t('settings.c.plugins.manageInstalledPlugins')}
            </Button>
          ) : null
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Tabs.List
              aria-label={t('settings.c.plugins.pluginManagementView')}
              className="relative isolate inline-flex max-w-full flex-wrap items-center gap-1 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1"
            >
              <SlidingIndicator className="forced-colors:hidden" />
              {EMBEDDED_TAB_ITEMS.map((tab) => {
                const active = tab.id === activeTab;
                return (
                  <Tabs.Trigger
                    key={tab.id}
                    value={tab.id}
                    data-sliding-active={active ? 'true' : undefined}
                    className={[
                      'relative z-10 min-h-[34px] rounded-[var(--radius-control)] px-3 py-1 text-[length:var(--fs-sm)] font-medium cursor-pointer',
                      'transition-colors duration-[var(--duration-micro)] ease-[var(--ease-standard)]',
                      active
                        ? 'text-[var(--text-primary)] forced-colors:not-focus-visible:[outline:1px_solid_Highlight] forced-colors:-outline-offset-1'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    ].join(' ')}
                  >
                    {tab.label}
                  </Tabs.Trigger>
                );
              })}
            </Tabs.List>
            {onOpenPluginMarket ? (
              <Button variant="secondary" size="sm" onClick={() => onOpenPluginMarket('market')}>
                {t('settings.c.plugins.goToPluginMarket')}
              </Button>
            ) : null}
          </div>
        )}
      </header>

      {displayedError ? (
        <div role="alert" className="flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--status-danger)]/50 bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          <TriangleAlert className="icon-14 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{displayedError}</span>
        </div>
      ) : null}

      {statusNote ? (
        <div className="flex items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <span>{statusNote}</span>
          <button
            type="button"
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            onClick={() => setStatusNote(null)}
          >
            {t('settings.c.plugins.close')}
          </button>
        </div>
      ) : null}

{activeTab === 'installed' ? (
        <Tabs.Content value="installed" aria-busy={loading || Boolean(togglingId)} className="space-y-4">
          {lastExportResult ? <PackExportResultCard result={lastExportResult} /> : null}

          {readError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
              <p role="alert" className="m-0 text-[length:var(--fs-sm)] text-[var(--status-danger)]">{readError}</p>
              <Button variant="secondary" size="sm" onClick={() => void refresh()}>{t('settings.c.plugins.retry')}</Button>
            </div>
          ) : loading && !result ? (
            <div role="status" className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.c.plugins.loadingPlugins')}</div>
          ) : plugins.length === 0 ? (
            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
              <div className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                <Plug className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
                {t('settings.c.plugins.noPluginsYet')}
              </div>
              {pluginsDir ? (
                <div className="mt-2 flex items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  <FolderOpen className="icon-14 shrink-0" aria-hidden="true" />
                  <code className="break-all font-mono">{pluginsDir}</code>
                </div>
              ) : null}
              {workspacePluginsDir ? (
                <div className="mt-1.5 flex items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  <FolderOpen className="icon-14 shrink-0" aria-hidden="true" />
                  <code className="break-all font-mono">{workspacePluginsDir}</code>
                </div>
              ) : null}
            </div>
          ) : (
            <MasterDetailLayout
              listLabel={t('settings.c.plugins.installedPlugins')}
              searchPlaceholder={t('settings.c.plugins.searchInstalledPlugins')}
              items={installedPluginItems}
              selectedId={selectedPluginId}
              onSelect={setSelectedPluginId}
              listWidthClassName="min-[880px]:w-[260px]"
              listHeader={
                <div className="flex items-center gap-1.5 px-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  <Plug className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
                  <span>{t('settings.c.plugins.installedPlugins')}</span>
                  <span className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 tabular-nums">
                    {plugins.length}
                  </span>
                </div>
              }
              renderDetail={(pluginId) => {
                const plugin = plugins.find((item) => item.manifest.id === pluginId);
                if (!plugin) return null;
                const { manifest } = plugin;
                const broken = plugin.loadError !== null;
                const scopeLabel = plugin.scope ? SCOPE_LABELS[plugin.scope] : null;
                const kindLabel = KIND_LABELS[manifest.kind] ?? manifest.kind;
                const trustBadge = plugin.trustState
                  ? TRUST_BADGE_META[plugin.trustState]
                  : undefined;
                const needsTrust =
                  manifest.kind === 'capability' &&
                  (plugin.scope === 'global' || !plugin.scope) &&
                  (plugin.trustState === 'untrusted' || plugin.trustState === 'hash-changed');
                const configFields = Array.isArray(manifest.configSchema)
                  ? manifest.configSchema
                  : [];
                const hasConfig = Boolean(plugin.hasConfigSchema) || configFields.length > 0;
                const settingsSlots = collectActivePluginUiSlots([plugin], 'settings.page');
                const hasConfigFormSlot = settingsSlots.some(
                  (item) => item.declaration.uiKind === 'config-form',
                );
                const hasStickerPanel = manifest.id === 'sticker-pack' && plugin.enabled;
                const shortSha = formatShortSha256(plugin.contentSha256);
                const toggleBlocked = toggleBlockReason(plugin);

                return (
                  <div
                    id={`plugin-settings-${manifest.id}`}
                    data-plugin-settings-id={manifest.id}
                    className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                      <div className="flex min-w-0 basis-56 grow items-start gap-3">
                        <PluginIconBadge icon={manifest.icon} pluginId={manifest.id} />
                        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                              {plugin.scope === 'builtin' ? getOfficialPluginDisplayName(manifest.id, manifest.name) : manifest.name || manifest.id}
                            </span>
                            <span className="select-text max-w-full rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                              v{manifest.version}
                            </span>
                            {scopeLabel ? (
                              <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                                {scopeLabel}
                              </span>
                            ) : null}
                            <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                              {kindLabel}
                            </span>
                            {trustBadge ? (
                              <span
                                className={[
                                  'shrink-0 rounded-[var(--radius-badge)] px-1.5 py-0.5 text-[length:var(--fs-count)]',
                                  trustBadge.className,
                                ].join(' ')}
                              >
                                {trustBadge.label}
                              </span>
                            ) : null}
                            {broken ? (
                              <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-danger)]">
                                {t('settings.c.plugins.couldNotLoad')}
                              </span>
                            ) : null}
                          </div>
                          {manifest.description ? (
                            <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                              {plugin.scope === 'builtin' ? getOfficialPluginDescription(manifest.id, manifest.description) : manifest.description}
                            </div>
                          ) : null}
                          {shortSha ? (
                            <details className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                              <summary className="cursor-pointer">{t('settings.c.plugins.technicalDetails')}</summary>
                              <code className="font-mono" title={plugin.contentSha256 ?? undefined}>
                                SHA-256 {shortSha}
                              </code>
                            </details>
                          ) : null}
                          {plugin.trustState === 'revoked' && plugin.revocationReason ? (
                            <div className="mt-1 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                              {t('settings.c.plugins.revocationReason')}{plugin.revocationReason}
                            </div>
                          ) : null}
                          {broken ? (
                            <div className="mt-1 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                              {plugin.loadError}
                            </div>
                          ) : null}
                        </div>
                      </div>

                      <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5">
                        {needsTrust ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={loading || Boolean(trustingId || togglingId)}
                            loading={trustingId === manifest.id}
                            leftIcon={<ShieldCheck className="icon-14" aria-hidden="true" />}
                            onClick={() => void trustCurrentVersion(plugin)}
                          >
                            {t('settings.c.plugins.trustCurrentVersion')}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost"
                          leftIcon={<Download className="icon-14" aria-hidden="true" />}
                          onClick={() => {
                            setExportSign(true);
                            setExportTarget(plugin);
                          }}
                        >
                          {t('settings.c.plugins.exportJsllpack')}
                        </Button>
                        {plugin.scope === 'global' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                            onClick={() => {
                              setPreserveDataOnUninstall(true);
                              setUninstallTarget(plugin);
                            }}
                          >
                            {t('settings.c.plugins.uninstall')}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant={plugin.enabled ? 'secondary' : 'primary'}
                          loading={togglingId === manifest.id}
                          disabled={loading || Boolean(trustingId || togglingId || toggleBlocked)}
                          title={toggleBlocked ?? undefined}
                          onClick={() => {
                            setError(null);
                            void toggle(plugin);
                          }}
                        >
                          {togglingId === manifest.id ? t('settings.c.plugins.working') : plugin.enabled ? t('settings.c.plugins.disable') : t('settings.c.plugins.enable2')}
                        </Button>
                      </div>
                    </div>

                    {hasConfig || settingsSlots.length > 0 || hasStickerPanel ? (
                      <div className="mt-3 space-y-4 border-t border-[var(--border-hairline)] pt-3">
                        {hasConfig && !hasConfigFormSlot ? (
                          <PluginConfigForm
                            pluginId={manifest.id}
                            schema={configFields}
                            onSaved={() => notifyPluginConfigSaved(manifest.id)}
                          />
                        ) : null}
                        {settingsSlots.length > 0 ? (
                          <PluginSlotRenderer
                            slot="settings.page"
                            plugins={[plugin]}
                            onAskAi={onAskAi}
                            onConfigSaved={notifyPluginConfigSaved}
                          />
                        ) : null}
                        {hasStickerPanel ? (
                          <StickerManagementPanel
                            onStatusNote={setStatusNote}
                            onError={setError}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              }}
              emptyDetail={
                <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {t('settings.c.plugins.selectPluginToConfigure')}
                </div>
              }
            />
          )}
        </Tabs.Content>
      ) : null}

      {activeTab === 'market' ? (
        <Tabs.Content value="market" className="space-y-5">
          <div
            data-focus-section={initialFocusSection === 'official' ? 'official' : undefined}
            className="space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SectionHeading ref={officialHeadingRef} tabIndex={-1} className="m-0 text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
                {t('settings.c.plugins.officialRecommendations')}
              </SectionHeading>
              <Button
                size="sm"
                variant="ghost"
                loading={officialLoading}
                leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
                onClick={() => void refreshOfficial()}
              >
                {t('settings.c.plugins.refreshOfficialList')}
              </Button>
            </div>
            {officialLoading && officialPlugins.length === 0 ? (
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.plugins.loadingOfficialPlugins')}
              </div>
            ) : officialPlugins.length > 0 ? (
              <div className="space-y-2.5">
                {officialPlugins.map((item) => {
                  const installedPlugin =
                    plugins.find((p) => p.manifest.id === item.id) ?? null;
                  return (
                    <OfficialPluginCard
                      key={item.id}
                      item={item}
                      installedPlugin={installedPlugin}
                      busy={officialBusyId === item.id}
                      onInstall={(id) => void handleOfficialInstall(id)}
                      onUninstall={() => setOfficialUninstallTarget(item)}
                    />
                  );
                })}
              </div>
            ) : (
              <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.plugins.noRecommendationsYet')}
              </div>
            )}
          </div>

          <div
            data-focus-section={initialFocusSection === 'local' ? 'local' : undefined}
            className="border-t border-[var(--border-hairline)] pt-4 space-y-4"
          >
            <SectionHeading ref={localHeadingRef} tabIndex={-1} className="m-0 text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
              {t('settings.c.plugins.localMarket')}
            </SectionHeading>
            <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<FolderPlus className="icon-14" aria-hidden="true" />}
                onClick={() => void handleAddMarketSource()}
              >
                {t('settings.c.plugins.addLocalSourceDirectory')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={marketLoading}
                leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
                onClick={() => void refreshMarket()}
              >
                {t('settings.c.plugins.refresh')}
              </Button>
            </div>
            <div className="relative min-w-0 max-w-[320px] grow basis-56">
              <Search
                className="icon-14 pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={marketQuery}
                onChange={(e) => setMarketQuery(e.target.value)}
                placeholder={t('settings.c.plugins.filterByNameDescriptionOrId')}
                aria-label={t('settings.c.plugins.filterLocalMarketPlugins')}
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] py-1.5 pl-8 pr-3 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--focus-ring)]"
              />
            </div>
          </div>

          {marketOverview.sources.length > 0 ? (
            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3.5 py-2.5 space-y-1.5">
              <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                {t('settings.c.plugins.localSourceDirectoriesCount', { count: marketOverview.sources.length })}
              </div>
              <div className="space-y-1">
                {marketOverview.sources.map((src) => (
                  <div
                    key={src.id}
                    className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)]"
                  >
                    <div className="min-w-0 truncate text-[var(--text-secondary)]">
                      <span className="font-medium text-[var(--text-primary)]">{src.name}</span>
                      <span className="mx-1.5 text-[var(--text-muted)]">·</span>
                      <code className="font-mono text-[var(--text-muted)]">{src.dirPath}</code>
                    </div>
                    <button
                      type="button"
                      className="shrink-0 text-[var(--text-muted)] hover:text-[var(--status-danger)] cursor-pointer"
                      onClick={() => void handleRemoveMarketSource(src.id)}
                    >
                      {t('settings.c.plugins.remove')}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {marketOverview.errors.length > 0 ? (
            <div className="rounded-[var(--radius-panel)] border border-[var(--status-ask)]/40 bg-[var(--status-ask)]/10 px-3.5 py-2.5 text-[length:var(--fs-xs)] text-[var(--status-ask)] space-y-1">
              {marketOverview.errors.map((err) => (
                <div key={err.sourceId} className="select-text">
                  {t('settings.c.plugins.source2')}{err.sourceName}{t('settings.c.plugins.couldNotBeRead')}{err.message}
                </div>
              ))}
            </div>
          ) : null}

          {marketLoading && marketOverview.items.length === 0 ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.c.plugins.scanningTheLocalMarket')}
            </div>
          ) : filteredMarketItems.length === 0 ? (
            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-4">
              <div className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                <Store className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
                {marketOverview.sources.length === 0
                  ? t('settings.c.plugins.noDirectoriesYet')
                  : t('settings.c.plugins.noMatchingPlugins')}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredMarketItems.map((item) => {
                const key = `${item.sourceId}:${item.id}:${item.version}`;
                return (
                  <MarketPackageCard
                    key={key}
                    item={item}
                    busy={marketBusyKey === key}
                    onInstallClick={(target) =>
                      void openInstallConfirmFromPath(target.packPath, key)
                    }
                  />
                );
              })}
            </div>
          )}
          </div>
        </Tabs.Content>
      ) : null}

      {activeTab === 'import' ? (
        <Tabs.Content value="import" className="space-y-5">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDropPack}
            className={[
              'rounded-[var(--radius-panel)] border border-dashed px-4 py-5 space-y-3 transition-colors',
              dragActive
                ? 'border-[var(--focus-ring)] bg-[var(--bg-subtle)]'
                : 'border-[var(--border-strong)] bg-[var(--bg-island)]',
            ].join(' ')}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                <FileArchive className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
                {t('settings.c.plugins.importJsllpackPackage')}
              </div>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Upload className="icon-14" aria-hidden="true" />}
                onClick={() => void handlePickPackFile()}
              >
                {t('settings.c.plugins.chooseJsllpackFile')}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={manualPackPath}
                onChange={(e) => setManualPackPath(e.target.value)}
                placeholder={t('settings.c.plugins.enterOrPasteThePathTo')}
                aria-label={t('settings.c.plugins.localJsllpackFilePath')}
                className="min-w-0 grow basis-32 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--focus-ring)]"
              />
              <Button
                size="sm"
                variant="primary"
                loading={inspectingPack}
                disabled={!manualPackPath.trim()}
                onClick={() => void inspectImportedFile(manualPackPath)}
              >
                {t('settings.c.plugins.inspect')}
              </Button>
            </div>
          </div>

          {importedInspection ? (
            <PackInspectionSummary
              inspection={importedInspection}
              actionSlot={
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    importedInspection.revoked || importedInspection.trustTier === 'red'
                  }
                  onClick={() => {
                    setTrustCapabilityOnInstall(importedInspection.trustTier === 'green');
                    setTrustHooksMcpOnInstall(importedInspection.trustTier === 'green');
                    setInspectDialogTarget(importedInspection);
                  }}
                >
                  {t('settings.c.plugins.installPackage')}
                </Button>
              }
            />
          ) : null}

          <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                <KeyRound className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
                {t('settings.c.plugins.localSigningKey')}
              </div>
              {!signingStatus?.hasKeypair ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={signingBusy}
                  onClick={() => void handleGenerateKeypair()}
                >
                  {t('settings.c.plugins.generateSigningKey')}
                </Button>
              ) : null}
            </div>

            {signingStatus?.hasKeypair ? (
              <div className="rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-3 py-2.5 space-y-2 text-[length:var(--fs-xs)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-secondary)]">{t('settings.c.plugins.generated')}</span>
                  {signingStatus.publicKeyPem ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<Copy className="icon-14" aria-hidden="true" />}
                      onClick={() => {
                        // 先确认写入真的成功再报「已复制」：剪贴板失败却提示成功是假回执（R47#2）。
                        const pem = signingStatus.publicKeyPem ?? '';
                        const write = navigator.clipboard?.writeText?.(pem);
                        if (!write) {
                          setError(t('settings.c.plugins.copyPublicKeyFailed'));
                          return;
                        }
                        void write
                          .then(() => setStatusNote(t('settings.c.plugins.localPublicKeyCopied')))
                          .catch(() => setError(t('settings.c.plugins.copyPublicKeyFailed')));
                      }}
                    >
                      {t('settings.c.plugins.copyPublicKey')}
                    </Button>
                  ) : null}
                </div>
                <details className="text-[var(--text-secondary)]">
                  <summary className="cursor-pointer">{t('settings.c.plugins.technicalDetails')}</summary>
                  <div className="my-1 break-all">
                    {t('settings.c.plugins.publicKeyFingerprint')}{' '} <code className="font-mono">{signingStatus.keyId}</code>
                  </div>
                  {signingStatus.publicKeyPem ? (
                    <pre className="m-0 max-h-[110px] overflow-auto rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-2 font-mono text-[length:var(--fs-count)]">
                      {signingStatus.publicKeyPem}
                    </pre>
                  ) : null}
                </details>
              </div>
            ) : (
              <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('settings.c.plugins.noKeyYet')}
              </div>
            )}

            <div className="space-y-2">
              <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                {t('settings.c.plugins.trustedSignersCount', { count: signingStatus?.trustedSigners.length ?? 0 })}
              </div>
              {signingStatus?.trustedSigners.length ? (
                <div className="space-y-1.5">
                  {signingStatus.trustedSigners.map((signer) => (
                    <div
                      key={signer.keyId}
                      className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-[var(--text-primary)]">
                            {signer.label}
                          </span>
                          {signer.isLocalSelf ? (
                            <span className="rounded-[var(--radius-badge)] bg-[var(--bg-island)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                              {t('settings.c.plugins.localKey')}
                            </span>
                          ) : null}
                        </div>
                        <details className="text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                          <summary className="cursor-pointer">{t('settings.c.plugins.technicalDetails')}</summary>
                          <div className="select-text break-all font-mono">{signer.keyId}</div>
                        </details>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={signingBusy}
                        onClick={() => void handleUntrustSigner(signer.keyId)}
                      >
                        {t('settings.c.plugins.removeTrust')}
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.c.plugins.noTrustedSignersYet')}
                </div>
              )}
            </div>

            <div className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
              <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                {t('settings.c.plugins.addATrustedSignerSPublic')}
              </div>
              <input
                type="text"
                value={newSignerLabel}
                onChange={(e) => setNewSignerLabel(e.target.value)}
                placeholder={t('settings.c.plugins.signerNicknameOptional')}
                aria-label={t('settings.c.plugins.signerNickname')}
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--focus-ring)]"
              />
              <textarea
                rows={3}
                value={newSignerPem}
                onChange={(e) => setNewSignerPem(e.target.value)}
                placeholder="-----BEGIN PUBLIC KEY-----"
                aria-label={t('settings.c.plugins.signerSPublicKey')}
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--focus-ring)]"
              />
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={signingBusy}
                  disabled={!newSignerPem.trim()}
                  onClick={() => void handleTrustSigner()}
                >
                  {t('settings.c.plugins.addTrustedSigner')}
                </Button>
              </div>
            </div>
          </div>
        </Tabs.Content>
      ) : null}

      <ModalDialog
        open={Boolean(exportTarget)}
        onOpenChange={(open) => {
          if (!open) setExportTarget(null);
        }}
        title={t('settings.c.plugins.exportJsllpackPackage')}
        description={
          exportTarget
            ? t('settings.c.plugins.packageAsAShareableJsllpackFile', { name: exportTarget.manifest.name || exportTarget.manifest.id })
            : undefined
        }
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setExportTarget(null)}>
              {t('settings.c.plugins.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={exportBusy}
              onClick={() => void handleRunExport()}
            >
              {t('settings.c.plugins.chooseExportLocationAndSave')}
            </Button>
          </>
        }
      >
        <label className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={exportSign}
            onChange={(e) => setExportSign(e.target.checked)}
          />
          <span>{t('settings.c.plugins.signWithTheLocalKeyClear')}</span>
        </label>
      </ModalDialog>

      <ModalDialog
        open={Boolean(uninstallTarget)}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
        title={t('settings.c.plugins.uninstallGlobalPlugin2')}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setUninstallTarget(null)}>
              {t('settings.c.plugins.cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={uninstallBusy}
              onClick={() => void handleConfirmUninstall()}
            >
              {t('settings.c.plugins.confirmUninstall')}
            </Button>
          </>
        }
      >
        {uninstallTarget ? (
          <UninstallConfirmBody
            plugin={uninstallTarget}
            preserveData={preserveDataOnUninstall}
            onPreserveDataChange={setPreserveDataOnUninstall}
          />
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={Boolean(officialUninstallTarget)}
        onOpenChange={(open) => {
          if (!open && !officialBusyId) setOfficialUninstallTarget(null);
        }}
        title={t('settings.c.plugins.uninstallOfficialPlugin')}
        description={officialUninstallTarget ? t('settings.c.plugins.settingsModelsAndLocalIndexesWill', { name: officialUninstallTarget.name }) : undefined}
        children={null}
        footer={
          <>
            <Button size="sm" variant="ghost" disabled={Boolean(officialBusyId)} onClick={() => setOfficialUninstallTarget(null)}>
              {t('settings.c.plugins.cancel')}
            </Button>
            <Button size="sm" variant="danger" loading={Boolean(officialBusyId)} onClick={() => void handleOfficialUninstall()}>
              {t('settings.c.plugins.confirmUninstall')}
            </Button>
          </>
        }
      />

      <ModalDialog
        open={Boolean(inspectDialogTarget)}
        onOpenChange={(open) => {
          if (!open) setInspectDialogTarget(null);
        }}
        title={t('settings.c.plugins.confirmPermissionsAndTrust')}
        maxWidthClass="max-w-[560px]"
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setInspectDialogTarget(null)}>
              {t('settings.c.plugins.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={installBusy}
              disabled={
                !inspectDialogTarget ||
                inspectDialogTarget.revoked ||
                inspectDialogTarget.trustTier === 'red'
              }
              onClick={() => void handleConfirmInstall()}
            >
              {t('settings.c.plugins.confirmInstallation')}
            </Button>
          </>
        }
      >
        {inspectDialogTarget ? (
          <InstallConfirmBody
            inspection={inspectDialogTarget}
            trustCapability={trustCapabilityOnInstall}
            onTrustCapabilityChange={setTrustCapabilityOnInstall}
            trustBundleHooksMcp={trustHooksMcpOnInstall}
            onTrustBundleHooksMcpChange={setTrustHooksMcpOnInstall}
          />
        ) : null}
      </ModalDialog>
    </section>
  );

  const tabs = (
    <Tabs.Root asChild value={activeTab} onValueChange={(tab) => setActiveTab(tab as PluginsPaneTab)} activationMode="manual">
      {content}
    </Tabs.Root>
  );
  return stage ? (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto thin-scrollbar" data-plugins-pane="stage">
      {tabs}
    </div>
  ) : tabs;
};
