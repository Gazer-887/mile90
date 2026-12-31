import { getLocale, subscribeLocale } from '@shared/i18n/index.js';
import { te } from '@shared/i18n/external-cli.js';
import {
  DEFAULT_EXTERNAL_CLI_SETTINGS,
  type AppSettings,
  type ExternalCliAgentProfile,
  type ExternalCliRolePreset,
  type ExternalCliScanItem,
  type ExternalCliSettings,
} from '@shared/desktop';
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  Download,
  Plus,
  Radar,
  Save,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { PaneSwitch } from '../PaneSwitch';
import {
  FIELD_INPUT,
  ISLAND_CARD,
  SECTION_LABEL,
  type SettingsUpdater,
} from '../utils/settings-prefs';

/**
 * 「外援 / 外部官方 CLI」设置专页（`agents-external-cli`）。
 *
 * 只登记、不改写第三方 CLI：官方预设只在本机**确实装过**时才置顶，扫描只查
 * PATH × PATHEXT 的文件存在性，绝不执行被扫描的二进制；JSON 只导入导出注册表，
 * 不携带任何环境变量值或密钥。额度/余额在这里也没有入口——那是用户自己 CLI 的事。
 */

export interface ExternalCliSettingsPaneProps {
  settings: AppSettings;
  onUpdateSettings: SettingsUpdater;
}

interface PresetMeta {
  id: string;
  name: string;
  executable: string;
  supportsResume: boolean;
}

/**
 * 官方预设的展示元数据。参数模板以宿主 `external-cli-service` 的登记为准，
 * 这里只管设置页展示名称、默认可执行名与是否支持 resume。
 */
export const OFFICIAL_PRESET_META: readonly PresetMeta[] = [
  { id: 'codex', name: 'Codex CLI', executable: 'codex', supportsResume: true },
  { id: 'claude', name: 'Claude Code', executable: 'claude', supportsResume: true },
  { id: 'gemini', name: 'Gemini CLI', executable: 'gemini', supportsResume: true },
  { id: 'kimi', name: 'Kimi CLI', executable: 'kimi', supportsResume: true },
  { id: 'minimax', name: 'MiniMax CLI', executable: 'minimax', supportsResume: false },
  { id: 'zcode', name: 'ZCode', executable: 'zcode', supportsResume: false },
  { id: 'opencode', name: 'OpenCode', executable: 'opencode', supportsResume: true },
];

const ROLE_PRESETS: readonly ExternalCliRolePreset[] = ['reviewer', 'builder', 'researcher', 'custom'];

function useExternalCliLocale(): void {
  useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

export function createPresetProfile(meta: PresetMeta, detected: boolean): ExternalCliAgentProfile {
  return {
    id: `preset_${meta.id}`,
    name: meta.name,
    executable: meta.executable,
    presetId: meta.id,
    extraArgs: [],
    supportsResume: meta.supportsResume,
    envAllowlist: [],
    enabled: true,
    detected,
  };
}

function stringArray(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, max);
}

/**
 * 导入校验：只接受形状正确的档案，错误一律抛给界面显示，不静默丢弃字段。
 * `id` 缺失时按名字派生，便于用户手写 JSON。
 */
export function normalizeImportedProfiles(raw: unknown): ExternalCliAgentProfile[] {
  const root = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
  const nested = root?.externalCli && typeof root.externalCli === 'object'
    ? (root.externalCli as Record<string, unknown>)
    : null;
  const candidate = Array.isArray(raw)
    ? raw
    : Array.isArray(root?.profiles)
      ? root.profiles
      : Array.isArray(nested?.profiles)
        ? nested.profiles
        : null;
  if (!candidate) throw new Error(te('jsonImportInvalid'));

  const profiles: ExternalCliAgentProfile[] = [];
  for (const item of candidate) {
    if (!item || typeof item !== 'object') throw new Error(te('jsonImportInvalid'));
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const executable = typeof record.executable === 'string' ? record.executable.trim() : '';
    if (!name || !executable) throw new Error(te('jsonImportInvalid'));
    const rolePreset = ROLE_PRESETS.includes(record.rolePreset as ExternalCliRolePreset)
      ? (record.rolePreset as ExternalCliRolePreset)
      : undefined;
    const notes = typeof record.notes === 'string' && record.notes.trim()
      ? record.notes.trim().slice(0, 1000)
      : undefined;
    const id = typeof record.id === 'string' && record.id.trim()
      ? record.id.trim()
      : `custom_${name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 32)}_${profiles.length}`;
    profiles.push({
      id: id.slice(0, 64),
      name: name.slice(0, 128),
      executable: executable.slice(0, 1024),
      presetId: typeof record.presetId === 'string' && record.presetId.trim()
        ? record.presetId.trim().slice(0, 64)
        : null,
      ...(rolePreset ? { rolePreset } : {}),
      ...(notes ? { notes } : {}),
      extraArgs: stringArray(record.extraArgs, 32),
      supportsResume: record.supportsResume === true,
      envAllowlist: stringArray(record.envAllowlist, 32),
      enabled: record.enabled !== false,
    });
    if (profiles.length >= 64) break;
  }
  if (profiles.length === 0) throw new Error(te('jsonImportInvalid'));
  return profiles;
}

/**
 * 导出前的最后一道擦洗。
 *
 * 渲染层拿不到主进程的 `redactor`（core 不进渲染包），这里只保留「一眼能认出的
 * 密钥形状」：CLI 参数里的 `--token=…`、`Bearer …`、`sk-…` 与网址口令。宁可多遮，
 * 不可把用户误贴的密钥随注册表带出去。
 */
const EXPORT_SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/(--?[\w-]*(?:token|secret|api[-_]?key|password|passwd|auth)[\w-]*\s*[=:]\s*)(?:"([^"]*)"|(\S+))/gi, '$1"[REDACTED]"'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]'],
  [/([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{1,256}:)([^\s@/]{1,512})(@)/gi, '$1[REDACTED]$3'],
];

export function scrubExportText(text: string): string {
  let output = text;
  for (const [pattern, replacement] of EXPORT_SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

/**
 * 导出注册表：只含档案本身，绝不带环境变量值。整段仍再过一次擦洗，
 * 防止用户把密钥误贴进 `extraArgs` 后被原样导出。
 */
export function serializeExternalCliRegistry(profiles: readonly ExternalCliAgentProfile[]): string {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    profiles: profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      executable: profile.executable,
      presetId: profile.presetId ?? null,
      ...(profile.rolePreset ? { rolePreset: profile.rolePreset } : {}),
      ...(profile.notes ? { notes: profile.notes } : {}),
      extraArgs: profile.extraArgs,
      supportsResume: profile.supportsResume,
      envAllowlist: profile.envAllowlist,
      enabled: profile.enabled,
    })),
  };
  return scrubExportText(JSON.stringify(payload, null, 2));
}

export const ExternalCliSettingsPane: React.FC<ExternalCliSettingsPaneProps> = ({
  settings,
  onUpdateSettings,
}) => {
  useExternalCliLocale();
  const current: ExternalCliSettings = settings.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS;
  const host = useMemo(() => getBridgeOrNull(), []);
  const [scan, setScan] = useState<ExternalCliScanItem[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<ExternalCliAgentProfile | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [exportText, setExportText] = useState('');

  const patch = useCallback(async (next: Partial<ExternalCliSettings>) => {
    setError(null);
    try {
      const ok = await onUpdateSettings((prev) => ({
        ...prev,
        externalCli: {
          ...(prev.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS),
          ...next,
        },
      }));
      if (!ok) setError(new Error(te('saveFailed')));
      return ok;
    } catch (err) {
      setError(err instanceof Error ? err : new Error(te('saveFailed')));
      return false;
    }
  }, [onUpdateSettings]);

  const runScan = useCallback(async () => {
    // 桥可能在挂载后才就绪：扫描时重新取一次，而不是死守首帧的 null。
    const current = getBridgeOrNull();
    if (!current?.externalCliScanInstalled) {
      setError(new Error(te('bridgeUnavailable')));
      return;
    }
    setScanning(true);
    setError(null);
    try {
      setScan(await current.externalCliScanInstalled());
    } catch (err) {
      setError(err);
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    if (scan || !host?.externalCliScanInstalled) return;
    void runScan();
  }, [host, runScan, scan]);

  const detectedIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of scan ?? []) {
      if (item.detected) set.add(item.id);
    }
    return set;
  }, [scan]);

  const presetRows = useMemo(() => {
    return OFFICIAL_PRESET_META.map((meta) => {
      const scanned = (scan ?? []).find((item) => item.id === meta.id && item.official);
      const profile = current.profiles.find((item) => item.presetId === meta.id)
        ?? current.profiles.find((item) => item.id === `preset_${meta.id}`);
      return {
        meta,
        detected: scanned?.detected ?? false,
        resolvedPath: scanned?.resolvedPath ?? null,
        added: Boolean(profile),
      };
    }).sort((a, b) => Number(b.detected) - Number(a.detected));
  }, [current.profiles, scan]);

  const customProfiles = useMemo(
    () => current.profiles.filter((profile) => !profile.presetId && !profile.id.startsWith('preset_')),
    [current.profiles],
  );

  const addPreset = useCallback(async (meta: PresetMeta) => {
    if (current.profiles.some((profile) => profile.presetId === meta.id)) return;
    const next = [...current.profiles, createPresetProfile(meta, detectedIds.has(meta.id))];
    await patch({ profiles: next });
  }, [current.profiles, detectedIds, patch]);

  const removeProfile = useCallback(async (profile: ExternalCliAgentProfile) => {
    await patch({ profiles: current.profiles.filter((item) => item.id !== profile.id) });
  }, [current.profiles, patch]);

  const saveProfile = useCallback(async (profile: ExternalCliAgentProfile) => {
    const exists = current.profiles.some((item) => item.id === profile.id);
    const next = exists
      ? current.profiles.map((item) => (item.id === profile.id ? profile : item))
      : [...current.profiles, profile];
    const ok = await patch({ profiles: next });
    if (ok) {
      setEditing(null);
      setNotice(te('profileSaved'));
    }
  }, [current.profiles, patch]);

  const openExport = useCallback(() => {
    setExportText(serializeExternalCliRegistry(current.profiles));
    setExportOpen(true);
  }, [current.profiles]);

  const copyExport = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(exportText);
      setNotice(te('jsonCopied'));
    } catch {
      setNotice(te('jsonCopyManual'));
    }
  }, [exportText]);

  const applyImport = useCallback(async () => {
    try {
      const parsed = JSON.parse(importText) as unknown;
      const profiles = normalizeImportedProfiles(parsed);
      const ok = await patch({ profiles });
      if (ok) {
        setImportOpen(false);
        setImportText('');
        setNotice(te('jsonImportDone', { count: profiles.length }));
      }
    } catch (err) {
      setError(err instanceof Error ? err : new Error(te('jsonImportInvalid')));
    }
  }, [importText, patch]);

  const updateDraft = (updater: (draft: ExternalCliAgentProfile) => ExternalCliAgentProfile) => {
    setEditing((draft) => (draft ? updater({ ...draft }) : draft));
  };

  return (
    <div className="flex flex-col gap-4" data-testid="external-cli-settings">
      <header className="flex flex-col gap-1">
        <h2 className="text-[length:var(--fs-base)] font-semibold text-[var(--text-primary)]">{te('settingsTitle')}</h2>
        <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('settingsDescription')}</p>
      </header>

      {error ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--status-danger)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error instanceof Error ? error.message : String(error)}
          <button type="button" className="ml-2 underline" onClick={() => setError(null)}>{te('dismiss')}</button>
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-success)]">
          {notice}
          <button type="button" className="ml-2 underline" onClick={() => setNotice(null)}>{te('dismiss')}</button>
        </div>
      ) : null}

      <section className={ISLAND_CARD}>
        <div className="flex items-start gap-3">
          <ShieldCheck className="icon-16 mt-0.5 shrink-0 text-[var(--status-success)]" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span className={SECTION_LABEL}>{te('securityTitle')}</span>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('quotaNote')}</p>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('nativeStatusHint')}</p>
          </div>
        </div>
        <div className="mt-3 flex flex-col gap-2">
          <label className="flex items-start justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-[length:var(--fs-sm)] text-[var(--text-primary)]">{te('stripHostCredentials')}</span>
              <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('stripHostCredentialsHint')}</span>
            </span>
            <PaneSwitch
              checked={current.stripHostCredentials}
              onToggle={() => void patch({ stripHostCredentials: !current.stripHostCredentials })}
              label={te('stripHostCredentials')}
            />
          </label>
          <label className="flex items-start justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-[length:var(--fs-sm)] text-[var(--text-primary)]">{te('outboundRedaction')}</span>
              <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('outboundRedactionHint')}</span>
            </span>
            <PaneSwitch
              checked={current.outboundRedaction}
              onToggle={() => void patch({ outboundRedaction: !current.outboundRedaction })}
              label={te('outboundRedaction')}
            />
          </label>
        </div>
      </section>

      <section className={ISLAND_CARD}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <span className="block text-[length:var(--fs-sm)] text-[var(--text-primary)]">{te('settingsEnabled')}</span>
              <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('settingsEnabledHint')}</span>
            </div>
            <PaneSwitch
              checked={current.enabled}
              onToggle={() => void patch({ enabled: !current.enabled })}
              label={te('settingsEnabled')}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-[180px]">
              <span className="mb-1 block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('defaultModeLabel')}</span>
              <div className="flex gap-1">
                {(['read_only', 'worktree'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={current.defaultMode === mode}
                    onClick={() => void patch({ defaultMode: mode })}
                    className={[
                      'rounded-[var(--radius-control)] border px-2 py-1 text-[length:var(--fs-xs)]',
                      current.defaultMode === mode
                        ? 'border-[var(--accent)] bg-[var(--bg-hover)] text-[var(--text-primary)]'
                        : 'border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                    ].join(' ')}
                  >
                    {mode === 'read_only' ? te('modeReadOnly') : te('modeWorktree')}
                  </button>
                ))}
              </div>
            </div>
            <label className="flex min-w-[180px] flex-col gap-1">
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('maxConcurrentLabel')}</span>
              <input
                type="number"
                min={1}
                max={6}
                value={current.maxConcurrentTasks}
                onChange={(event) => {
                  const value = Number(event.target.value);
                  if (!Number.isFinite(value)) return;
                  void patch({ maxConcurrentTasks: Math.min(6, Math.max(1, Math.round(value))) });
                }}
                className={`${FIELD_INPUT} max-w-[120px]`}
              />
            </label>
          </div>
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('maxConcurrentHint')}</p>
        </div>
      </section>

      <section className={ISLAND_CARD}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className={SECTION_LABEL}>{te('registryTitle')}</span>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('registryHint')}</p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            loading={scanning}
            leftIcon={<Radar className="icon-14" aria-hidden="true" />}
            onClick={() => void runScan()}
          >
            {scanning ? te('scanning') : te('scanButton')}
          </Button>
        </div>
        <ul className="divide-y divide-[var(--border-hairline)]">
          {presetRows.map((row) => (
            <li key={row.meta.id} className="flex items-center gap-2 py-2">
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-[length:var(--fs-sm)] text-[var(--text-primary)]">{row.meta.name}</span>
                  <span
                    className={[
                      'shrink-0 rounded-[var(--radius-badge)] px-1.5 py-0.5 text-[length:var(--fs-count)]',
                      row.detected ? 'text-[var(--status-success)]' : 'text-[var(--text-muted)]',
                    ].join(' ')}
                  >
                    {row.detected ? te('detected') : te('notDetected')}
                  </span>
                </span>
                <span className="block truncate font-mono text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {row.resolvedPath ?? row.meta.executable}
                </span>
              </span>
              {row.added ? (
                <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--status-success)]">{te('presetAdded')}</span>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  leftIcon={<Plus className="icon-12" aria-hidden="true" />}
                  onClick={() => void addPreset(row.meta)}
                >
                  {te('addPreset')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {scan === null && !scanning ? (
          <p className="mt-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('scanNotRun')}</p>
        ) : null}
      </section>

      <section className={ISLAND_CARD}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className={SECTION_LABEL}>{te('profilesTitle')}</span>
            <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('profilesHint')}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="ghost" leftIcon={<Upload className="icon-12" aria-hidden="true" />} onClick={() => setImportOpen(true)}>
              {te('jsonImport')}
            </Button>
            <Button size="sm" variant="ghost" leftIcon={<Download className="icon-12" aria-hidden="true" />} onClick={openExport}>
              {te('jsonExport')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Plus className="icon-12" aria-hidden="true" />}
              onClick={() => {
                setIsNew(true);
                setEditing({
                  id: `custom_${Date.now().toString(36)}`,
                  name: '',
                  executable: '',
                  presetId: null,
                  notes: '',
                  extraArgs: [],
                  supportsResume: false,
                  envAllowlist: [],
                  enabled: true,
                });
              }}
            >
              {te('profileAdd')}
            </Button>
          </div>
        </div>
        {customProfiles.length === 0 ? (
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('profilesEmpty')}</p>
        ) : (
          <ul className="divide-y divide-[var(--border-hairline)]">
            {customProfiles.map((profile) => (
              <li key={profile.id} className="flex items-center gap-2 py-2">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[length:var(--fs-sm)] text-[var(--text-primary)]">{profile.name}</span>
                    {!profile.enabled ? (
                      <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">{te('profileDisabledBadge')}</span>
                    ) : null}
                  </span>
                  <span className="block truncate font-mono text-[length:var(--fs-count)] text-[var(--text-muted)]">{profile.executable}</span>
                  {profile.notes ? (
                    <span className="block truncate text-[length:var(--fs-count)] text-[var(--text-secondary)]">{profile.notes}</span>
                  ) : null}
                </span>
                <Button size="sm" variant="ghost" onClick={() => { setIsNew(false); setEditing({ ...profile, extraArgs: [...profile.extraArgs], envAllowlist: [...profile.envAllowlist] }); }}>
                  {te('profileEdit')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  leftIcon={<Trash2 className="icon-12" aria-hidden="true" />}
                  onClick={() => void removeProfile(profile)}
                >
                  {te('profileDelete')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ModalDialog
        open={editing !== null}
        onOpenChange={(open) => { if (!open) setEditing(null); }}
        title={isNew ? te('profileAdd') : te('profileEdit')}
        maxWidthClass="max-w-[560px]"
        footer={(
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>{te('cancel')}</Button>
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Save className="icon-12" aria-hidden="true" />}
              disabled={!editing || !editing.name.trim() || !editing.executable.trim()}
              onClick={() => {
                if (!editing) return;
                const trimmedNotes = editing.notes?.trim();
                const nextProfile: ExternalCliAgentProfile = {
                  ...editing,
                  name: editing.name.trim(),
                  executable: editing.executable.trim(),
                };
                if (trimmedNotes) nextProfile.notes = trimmedNotes;
                else delete nextProfile.notes;
                void saveProfile(nextProfile);
              }}
            >
              {te('profileSave')}
            </Button>
          </div>
        )}
      >
        {editing ? (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('profileName')}</span>
              <input
                value={editing.name}
                onChange={(event) => updateDraft((draft) => ({ ...draft, name: event.target.value }))}
                className={FIELD_INPUT}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('profileExecutable')}</span>
              <input
                value={editing.executable}
                onChange={(event) => updateDraft((draft) => ({ ...draft, executable: event.target.value }))}
                placeholder="my-cli"
                className={FIELD_INPUT}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('profileNotes')}</span>
              <textarea
                rows={2}
                value={editing.notes ?? ''}
                onChange={(event) => updateDraft((draft) => ({ ...draft, notes: event.target.value }))}
                placeholder={te('profileNotesPlaceholder')}
                className={FIELD_INPUT}
              />
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('profileArgs')}</span>
              {editing.extraArgs.map((arg, index) => (
                <div key={`arg-${index}`} className="flex items-center gap-1">
                  <input
                    value={arg}
                    onChange={(event) => updateDraft((draft) => ({
                      ...draft,
                      extraArgs: draft.extraArgs.map((item, itemIndex) => (itemIndex === index ? event.target.value : item)),
                    }))}
                    className={FIELD_INPUT}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    leftIcon={<X className="icon-12" aria-hidden="true" />}
                    onClick={() => updateDraft((draft) => ({ ...draft, extraArgs: draft.extraArgs.filter((_, itemIndex) => itemIndex !== index) }))}
                  >
                    {te('removeArg')}
                  </Button>
                </div>
              ))}
              <Button
                size="sm"
                variant="ghost"
                leftIcon={<Plus className="icon-12" aria-hidden="true" />}
                disabled={editing.extraArgs.length >= 32}
                onClick={() => updateDraft((draft) => ({ ...draft, extraArgs: [...draft.extraArgs, ''] }))}
              >
                {te('addArg')}
              </Button>
            </div>
            <label className="flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={editing.supportsResume}
                onChange={(event) => updateDraft((draft) => ({ ...draft, supportsResume: event.target.checked }))}
              />
              {te('profileSupportsResume')}
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{te('profileEnvAllowlist')}</span>
              <p className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{te('profileEnvHint')}</p>
              {editing.envAllowlist.map((key, index) => (
                <div key={`env-${index}`} className="flex items-center gap-1">
                  <input
                    value={key}
                    onChange={(event) => updateDraft((draft) => ({
                      ...draft,
                      envAllowlist: draft.envAllowlist.map((item, itemIndex) => (itemIndex === index ? event.target.value : item)),
                    }))}
                    className={FIELD_INPUT}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    leftIcon={<X className="icon-12" aria-hidden="true" />}
                    onClick={() => updateDraft((draft) => ({ ...draft, envAllowlist: draft.envAllowlist.filter((_, itemIndex) => itemIndex !== index) }))}
                  >
                    {te('removeArg')}
                  </Button>
                </div>
              ))}
              <Button
                size="sm"
                variant="ghost"
                leftIcon={<Plus className="icon-12" aria-hidden="true" />}
                disabled={editing.envAllowlist.length >= 32}
                onClick={() => updateDraft((draft) => ({ ...draft, envAllowlist: [...draft.envAllowlist, ''] }))}
              >
                {te('addEnv')}
              </Button>
            </div>
            <label className="flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={editing.enabled}
                onChange={(event) => updateDraft((draft) => ({ ...draft, enabled: event.target.checked }))}
              />
              {te('profileEnabled')}
            </label>
          </div>
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        title={te('jsonImport')}
        footer={(
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setImportOpen(false)}>{te('cancel')}</Button>
            <Button size="sm" variant="primary" disabled={!importText.trim()} onClick={() => void applyImport()}>
              {te('jsonImportApply')}
            </Button>
          </div>
        )}
      >
        <p className="mb-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('jsonImportHint')}</p>
        <textarea
          value={importText}
          onChange={(event) => setImportText(event.target.value)}
          rows={10}
          className={`${FIELD_INPUT} font-mono`}
          placeholder="{ &quot;profiles&quot;: [] }"
        />
      </ModalDialog>

      <ModalDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        title={te('jsonExport')}
        footer={(
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setExportOpen(false)}>{te('close')}</Button>
            <Button size="sm" variant="primary" onClick={() => void copyExport()}>{te('jsonCopy')}</Button>
          </div>
        )}
      >
        <p className="mb-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('jsonExportHint')}</p>
        <textarea
          readOnly
          value={exportText}
          rows={10}
          className={`${FIELD_INPUT} font-mono`}
        />
      </ModalDialog>
    </div>
  );
};