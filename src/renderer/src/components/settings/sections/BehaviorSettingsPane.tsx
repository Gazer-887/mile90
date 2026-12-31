import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useState } from 'react';
import { ChevronDown, FolderOpen, ListChecks, RotateCcw, Trash2 } from 'lucide-react';
import type { PermissionMode, Project } from '@shared/contracts';
import { TOOL_CAPABILITIES, defaultToolCapabilityPrefs, type ToolCapabilityPrefs } from '@shared/tool-capabilities';
import type { AppSettings } from '@renderer/types/bridge';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { DropdownItem, DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { QuickAddProjectRootButton } from '@renderer/components/settings/ProjectScopePicker';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { WebSearchSettingsCard } from './WebSearchSettingsCard';
import { DEVELOPMENT_TOOLCHAINS } from '@shared/desktop';
import {
  type PermanentExternalRoot,
  sameSettingsDirectory,
  upsertPermanentExternalRoot,
  type SmartApprovalTuning,
  SMART_APPROVAL_RULES,
  readToolCapabilityPrefs,
  patchToolCapabilityPrefs,
  readSmartApprovalTuning,
  patchSmartApprovalTuning,
  ISLAND_CARD,
  SECTION_LABEL,
  FIELD_INPUT,
  PLANNED_TAG,
  type SettingsUpdater,
} from '../utils/settings-prefs';

// 保存失败的文案只写一处，避免同页三种说法。
const SAVE_FAILED_NOTE = 'settings.b.behaviorSettingsPane.couldNotSaveSettingsSeeTheError';

type PermissionSetting = 'permanentExternalRoots' | 'sensitivePaths' | 'deniedPaths' | 'strictExternalReadApproval';

const RESTRICTED_DIRECTORY_GROUPS = [
  { field: 'sensitivePaths', variant: 'warning', get label() { return translateSetting('settings.b.behaviorSettingsPane.sensitiveDirectories'); }, get description() { return translateSetting('settings.b.behaviorSettingsPane.accessAlwaysRequiresApproval'); } },
  { field: 'deniedPaths', variant: 'danger', get label() { return translateSetting('settings.b.behaviorSettingsPane.blockedDirectories'); }, get description() { return translateSetting('settings.b.behaviorSettingsPane.accessIsBlockedWithoutAnApprovalPrompt'); } },
] as const;

const DIRECTORY_ACCESS_OPTIONS = [
  { value: 'ro', get label() { return translateSetting('settings.b.behaviorSettingsPane.readOnly'); } },
  { value: 'rw', get label() { return translateSetting('settings.b.behaviorSettingsPane.readAndWrite'); } },
] as const;

export const DEFAULT_PERMISSION_OPTIONS: ReadonlyArray<{
  mode: PermissionMode;
  label: string;
  desc: string;
}> = [
  {
    mode: 'full',
    get label() { return translateSetting('settings.b.behaviorSettingsPane.fullSpeed'); },
    get desc() { return translateSetting('settings.b.behaviorSettingsPane.automaticallyRunsWorkspaceReadsWritesAndCommands'); },
  },
  {
    mode: 'autoEdit',
    get label() { return translateSetting('settings.b.behaviorSettingsPane.autoEdit'); },
    get desc() { return translateSetting('settings.b.behaviorSettingsPane.automaticallyEditsUnprotectedProjectFilesCommandsAnd'); },
  },
  {
    mode: 'smart',
    get label() { return translateSetting('settings.b.behaviorSettingsPane.smartApproval'); },
    get desc() { return translateSetting('settings.b.behaviorSettingsPane.automaticallyAllowsSourceCodeDocumentsAndRead'); },
  },
  {
    mode: 'ask',
    get label() { return translateSetting('settings.b.behaviorSettingsPane.askEveryTime'); },
    get desc() { return translateSetting('settings.b.behaviorSettingsPane.asksBeforeWritesDeletionsAndCommands'); },
  },
  {
    mode: 'readOnly',
    get label() { return translateSetting('settings.b.behaviorSettingsPane.readOnly'); },
    get desc() { return translateSetting('settings.b.behaviorSettingsPane.allowsReadingAndSearchingBlocksWritesDeletions'); },
  },
];

/**
 * 顶部三枚轻分组页签（R47#2）。不套娃左栏：本页字段是连续配置流，
 * 分页签只降低首屏噪点，不改变任何字段的保存口径。
 */
type BehaviorTabId = 'permissions' | 'tools' | 'context';

const BEHAVIOR_TABS: ReadonlyArray<{ id: BehaviorTabId; label: 'settings.c.behavior.tab.permissions' | 'settings.c.behavior.tab.tools' | 'settings.c.behavior.tab.context' }> = [
  { id: 'permissions', label: 'settings.c.behavior.tab.permissions' },
  { id: 'tools', label: 'settings.c.behavior.tab.tools' },
  { id: 'context', label: 'settings.c.behavior.tab.context' },
];

/** 审批等待时长档位；`never` 落到 `approvalTimeoutMs = null`（一直等到用户点）。 */
const APPROVAL_TIMEOUT_OPTIONS: ReadonlyArray<{
  value: 'never' | '120000' | '300000' | '900000' | '1800000';
  minutes: 0 | 2 | 5 | 15 | 30;
}> = [
  { value: '120000', minutes: 2 },
  { value: '300000', minutes: 5 },
  { value: '900000', minutes: 15 },
  { value: '1800000', minutes: 30 },
  { value: 'never', minutes: 0 },
];

/**
 * 设置 → 行为与工具。审批模型在「工具模型」页配置。
 */
function DirectoryPathEntry({ label, onAdd }: { label: string; onAdd: (path: string) => Promise<void> }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (!draft.trim() || busy) return;
      setBusy(true);
      void onAdd(draft.trim()).finally(() => setBusy(false));
    }}>
      <input aria-label={label} value={draft} onChange={(event) => setDraft(event.target.value)}
        placeholder={t('settings.b.behaviorSettingsPane.pasteADirectoryPath')} className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-1 text-[length:var(--fs-sm)]" />
      <Button size="sm" type="submit" disabled={!draft.trim()} loading={busy}>{t('settings.b.behaviorSettingsPane.addPath')}</Button>
    </form>
  );
}

export const BehaviorSettingsPane: React.FC<{
  updateSettingsLatest: SettingsUpdater;
  settings: AppSettings;
  settingsError?: unknown;
  projects?: Project[];
}> = ({ updateSettingsLatest, settings, settingsError, projects = [] }) => {
  const { t } = useI18n();
  // 初值直接从 settings 读；settings 变化（别处改、外部刷新）时跟着同步，
  // 但**不做回写**——回写会把「读」变成「写」，一进页面就产生一次保存请求。
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<PermissionMode>(
    () => settings.defaultPermissionMode ?? 'full',
  );
  const [rememberPermissionMode, setRememberPermissionMode] = useState<boolean>(() =>
    Boolean(settings.rememberPermissionMode),
  );
  const [capPrefs, setCapPrefs] = useState<ToolCapabilityPrefs>(() =>
    readToolCapabilityPrefs(settings),
  );
  const [tuning, setTuning] = useState<SmartApprovalTuning>(() => readSmartApprovalTuning(settings));
  const [sectionTab, setSectionTab] = useState<BehaviorTabId>('permissions');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [tuningError, setTuningError] = useState<string | null>(null);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [permissionError, setPermissionError] = useState<{
    field: PermissionSetting;
    message?: string;
  } | null>(null);

  useEffect(() => {
    setDefaultPermissionMode(settings.defaultPermissionMode ?? 'full');
    setRememberPermissionMode(Boolean(settings.rememberPermissionMode));
    setCapPrefs(readToolCapabilityPrefs(settings));
    setTuning(readSmartApprovalTuning(settings));
  }, [settings]);

  /**
   * 保存统一走外层序列化队列 `updateSettingsLatest`：回调里拿到的是队列维护的**最新设置**，
   * 连点两处也以最新值为底打补丁，不会用旧底把前一次刚存的值抹回去。
   * 失败时回滚本页的乐观值并给出短提示。
   */
  const persist = async (
    updater: (current: AppSettings) => AppSettings,
    rollback: () => void,
  ): Promise<void> => {
    setSaveError(null);
    const ok = await updateSettingsLatest(updater).catch(() => false);
    if (!ok) {
      rollback();
      setSaveError(t(SAVE_FAILED_NOTE));
    }
  };

  const toggleCapability = (capId: string) => {
    const previous = capPrefs;
    const next = { ...capPrefs, [capId]: capPrefs[capId] === false };
    setCapPrefs(next);
    void persist((current) => patchToolCapabilityPrefs(current, next), () => setCapPrefs(previous));
  };

  const savePermission = async (
    field: PermissionSetting,
    updater: Parameters<SettingsUpdater>[0],
  ) => {
    setPermissionError(null);
    try {
      if (!(await updateSettingsLatest(updater))) setPermissionError({ field });
    } catch (error) {
      setPermissionError({ field, message: formatErrorMessage(error).message });
    }
  };

  const permissionErrorFor = (field: PermissionSetting) => permissionError?.field === field ? (
    <p className="m-0 break-words text-[length:var(--fs-xs)] text-[var(--status-danger)]" role="alert">
      {permissionError.message ?? (settingsError
        ? formatErrorMessage(settingsError).message
        : t('settings.b.behaviorSettingsPane.couldNotSavePermissionSettingsTryAgain'))}
    </p>
  ) : null;

  const pickPermissionDirectory = async (
    field: Exclude<PermissionSetting, 'strictExternalReadApproval'>,
    title: string,
    add: (path: string) => Promise<void>,
  ) => {
    setPermissionError(null);
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory) {
      setPermissionError({ field, message: t('settings.b.behaviorSettingsPane.directorySelectionIsUnavailableInThisVersion') });
      return;
    }
    setPickingDirectory(true);
    try {
      const picked = await bridge.pickDirectory({ title });
      if (picked.error) setPermissionError({ field, message: picked.error });
      else if (!picked.canceled && picked.path) await add(picked.path);
    } catch (error) {
      setPermissionError({ field, message: formatErrorMessage(error).message });
    } finally {
      setPickingDirectory(false);
    }
  };

  const addRoot = (path: string) => savePermission(
    'permanentExternalRoots', (current) => upsertPermanentExternalRoot(current, path),
  );

  const changeRoot = (path: string, access: PermanentExternalRoot['access'] | null) => {
    void savePermission('permanentExternalRoots', (current) => ({
      ...current,
      permanentExternalRoots: current.permanentExternalRoots.flatMap((root) => {
        if (!sameSettingsDirectory(root.path, path)) return [root];
        return access ? [{ ...root, access }] : [];
      }),
    }));
  };

  const changeRestrictedDirectory = (
    field: 'sensitivePaths' | 'deniedPaths', path: string, add: boolean,
  ) => savePermission(field, (current) => {
    const paths = current[field];
    if (add && paths.some((entry) => sameSettingsDirectory(entry, path))) return current;
    return {
      ...current,
      [field]: add ? [...paths, path] : paths.filter((entry) => !sameSettingsDirectory(entry, path)),
    };
  });

  const removeDirectoryButton = (path: string, label: string, remove: () => void) => (
    <Button
      size="sm"
      variant="ghost-danger"
      className="shrink-0 whitespace-nowrap"
      leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
      aria-label={t('settings.b.behaviorSettingsPane.remove', { p1: label, p2: path })}
      onClick={remove}
    >
      {t('settings.b.behaviorSettingsPane.remove2')}
    </Button>
  );

  const directoryPath = (path: string) => (
    <span className="min-w-0 flex-[1_1_10rem] break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)]">
      {path}
    </span>
  );

  const directoryRowClass = 'flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-2.5 py-1.5';

  const selectDefaultPermissionMode = (mode: PermissionMode) => {
    const previous = defaultPermissionMode;
    setDefaultPermissionMode(mode);
    void persist(
      (current) => ({ ...current, defaultPermissionMode: mode }),
      () => setDefaultPermissionMode(previous),
    );
  };

  const toggleRememberPermissionMode = () => {
    const previous = rememberPermissionMode;
    const next = !previous;
    setRememberPermissionMode(next);
    void persist(
      (current) => ({ ...current, rememberPermissionMode: next }),
      () => setRememberPermissionMode(previous),
    );
  };

  const activePermissionMeta =
    DEFAULT_PERMISSION_OPTIONS.find((opt) => opt.mode === defaultPermissionMode) ??
    DEFAULT_PERMISSION_OPTIONS[0]!;

  const { autoCompact } = settings;
  const [cap, setCap] = useState(autoCompact.softTokenCap?.toString() ?? '');
  useEffect(() => setCap(autoCompact.softTokenCap?.toString() ?? ''), [autoCompact.softTokenCap]);
  const saveCompact = (patch: Partial<AppSettings['autoCompact']>) => {
    void persist(
      (current) => ({ ...current, autoCompact: { ...current.autoCompact, ...patch } }),
      () => setCap(autoCompact.softTokenCap?.toString() ?? ''),
    );
  };
  const commitCap = () => {
    const n = cap.trim() ? Number(cap) : null;
    if (n !== null && (!Number.isSafeInteger(n) || n < 4000)) {
      setCompactError(t('settings.b.behaviorSettingsPane.enterAtLeast4000OrLeave'));
      return;
    }
    setCompactError(null);
    if (n !== autoCompact.softTokenCap) saveCompact({ softTokenCap: n });
  };

  // 尺度输入先落在本地草稿里，失焦或回车才提交：非法值不写存档。
  // 草稿只在**存档数值本身**变化时同步；别的设置刷新（开关、目录）不动正在输入的框。
  const [fileMiBDraft, setFileMiBDraft] = useState(() => String(tuning.maxFileMiB));
  const [editsDraft, setEditsDraft] = useState(() => String(tuning.maxEditsPerTurn));
  useEffect(() => {
    setFileMiBDraft(String(tuning.maxFileMiB));
  }, [tuning.maxFileMiB]);
  useEffect(() => {
    setEditsDraft(String(tuning.maxEditsPerTurn));
  }, [tuning.maxEditsPerTurn]);

  const commitTuning = (
    field: 'maxFileMiB' | 'maxEditsPerTurn',
    raw: string,
    min: number,
    max: number,
  ) => {
    const text = raw.trim();
    const value = Number(text);
    if (!text || !/^\d+$/.test(text) || value < min || value > max) {
      setTuningError(t('settings.b.behaviorSettingsPane.enterAWholeNumberFromTo', { p1: min, p2: max }));
      return;
    }
    setTuningError(null);
    if (value === tuning[field]) {
      // 合法但没变（如手输 "08"）：把输入框收回规范写法，不产生一次多余保存。
      if (field === 'maxFileMiB') setFileMiBDraft(String(value));
      else setEditsDraft(String(value));
      return;
    }
    const previous = tuning;
    setTuning({ ...previous, [field]: value });
    void persist(
      (current) => patchSmartApprovalTuning(current, {
        ...readSmartApprovalTuning(current),
        [field]: value,
      }),
      () => setTuning(previous),
    );
  };

  const approvalTimeoutValue = settings.approvalTimeoutMs === null
    ? 'never'
    : String(settings.approvalTimeoutMs);

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.b.behaviorSettingsPane.behaviorAndTools')}</h2>
      </div>

      {saveError ? (
        <div
          className="text-[length:var(--fs-xs)] text-[var(--status-danger)]"
          role="status"
        >
          {saveError}
        </div>
      ) : null}

      <div
        role="tablist"
        aria-label={t('settings.c.behavior.tabs')}
        className="inline-flex flex-wrap items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5"
      >
        {BEHAVIOR_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`behavior-tab-${tab.id}`}
            aria-selected={sectionTab === tab.id}
            aria-controls={`behavior-panel-${tab.id}`}
            onClick={() => setSectionTab(tab.id)}
            className={[
              'px-2.5 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium cursor-pointer transition-colors',
              sectionTab === tab.id
                ? 'bg-[var(--bg-island)] text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            ].join(' ')}
          >
            {t(tab.label)}
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        id="behavior-panel-permissions"
        aria-label={t('settings.c.behavior.tab.permissions')}
        hidden={sectionTab !== 'permissions'}
        className="space-y-5"
      >
      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.b.behaviorSettingsPane.defaultPermissions')}</div>
        <div className={ISLAND_CARD}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('settings.b.behaviorSettingsPane.defaultPermissionsForNewSessions')}
              </div>
              <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {activePermissionMeta.desc}
              </div>
            </div>
            <div className="shrink-0">
              <DropdownMenu
                align="end"
                trigger={
                  <button
                    type="button"
                    aria-label={t('settings.b.behaviorSettingsPane.defaultPermissionsForNewSessions')}
                    className="inline-flex items-center justify-between gap-2 min-w-[136px] min-h-[32px] px-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer hover:border-[var(--border-strong)]"
                  >
                    <span>{activePermissionMeta.label}</span>
                    <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  </button>
                }
              >
                {DEFAULT_PERMISSION_OPTIONS.map((opt) => (
                  <DropdownItem
                    key={opt.mode}
                    selected={defaultPermissionMode === opt.mode}
                    title={opt.label}
                    subtitle={opt.desc}
                    onSelect={() => selectDefaultPermissionMode(opt.mode)}
                  />
                ))}
              </DropdownMenu>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.b.behaviorSettingsPane.rememberLastPermissionChoice')}
            </div>
            <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.behaviorSettingsPane.newSessionsUseThePermissionLevelYou')}
            </div>
          </div>
          <PaneSwitch
            checked={rememberPermissionMode}
            label={t('settings.b.behaviorSettingsPane.rememberLastPermissionChoice')}
            onToggle={toggleRememberPermissionMode}
          />
        </div>
      </div>


      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.c.behavior.approvalTimeout')}</div>
        <div className={`${ISLAND_CARD} flex flex-wrap items-center justify-between gap-3`}>
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.c.behavior.approvalTimeout')}</div>
            <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.c.behavior.approvalTimeoutHint')}
            </p>
          </div>
          <SelectMenu
            ariaLabel={t('settings.c.behavior.approvalTimeout')}
            className="min-w-[9.5rem]"
            value={approvalTimeoutValue}
            options={APPROVAL_TIMEOUT_OPTIONS.map(({ value, minutes }) => ({
              value,
              label: minutes === 0
                ? t('settings.c.behavior.approvalNever')
                : t('settings.c.behavior.approvalMinutes', { minutes }),
            }))}
            onValueChange={(value) => {
              const next = value === 'never' ? null : Number(value);
              void persist(
                (current) => ({ ...current, approvalTimeoutMs: next }),
                () => undefined,
              );
            }}
          />
        </div>
      </div>
      <div className="space-y-2.5">
        <h3 className={`${SECTION_LABEL} m-0`}>{t('settings.b.behaviorSettingsPane.alwaysAllowedDirectories')}</h3>
        <div className={`${ISLAND_CARD} space-y-2`}>
          {settings.permanentExternalRoots.map(({ path, access }) => (
            <div key={path} className={directoryRowClass}>
              {directoryPath(path)}
              <div className="flex shrink-0 items-center gap-2">
                <SelectMenu
                  ariaLabel={t('settings.b.behaviorSettingsPane.permissionsFor', { p1: path })}
                  value={access}
                  className="min-w-[5.5rem]"
                  options={DIRECTORY_ACCESS_OPTIONS}
                  onValueChange={(value) => changeRoot(path, value === 'rw' ? 'rw' : 'ro')}
                />
                {removeDirectoryButton(path, t('settings.b.behaviorSettingsPane.directory'), () => changeRoot(path, null))}
              </div>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="success"
              disabled={pickingDirectory}
              leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
              onClick={() => void pickPermissionDirectory('permanentExternalRoots', t('settings.b.behaviorSettingsPane.chooseAnAlwaysAllowedDirectory'), addRoot)}
            >
              {t('settings.b.behaviorSettingsPane.addDirectory')}
            </Button>
            <QuickAddProjectRootButton
              projects={projects}
              existingPaths={settings.permanentExternalRoots.map((root) => root.path)}
              onSelectProject={(project) => void addRoot(project.rootPath)}
            />
          </div>
          <DirectoryPathEntry label={t('settings.b.behaviorSettingsPane.alwaysAllowedDirectoryPath')} onAdd={addRoot} />
          {permissionErrorFor('permanentExternalRoots')}
        </div>

        <div className={`${ISLAND_CARD} space-y-2`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-[1_1_10rem]">
              <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.behaviorSettingsPane.requireApprovalForExternalReads')}</div>
              <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.b.behaviorSettingsPane.askBeforeReadingDirectoriesOutsideTheWorkspace')}
              </p>
            </div>
            <PaneSwitch
              label={t('settings.b.behaviorSettingsPane.requireApprovalForExternalReads')}
              checked={settings.strictExternalReadApproval}
              onToggle={() => void savePermission('strictExternalReadApproval', (current) => ({
                ...current,
                strictExternalReadApproval: !current.strictExternalReadApproval,
              }))}
            />
          </div>
          {permissionErrorFor('strictExternalReadApproval')}
        </div>

        {RESTRICTED_DIRECTORY_GROUPS.map(({ field, label, description, variant }) => (
          <div key={field} className={`${ISLAND_CARD} space-y-2`}>
            <div>
              <div className="text-[length:var(--fs-sm)] font-medium">{label}</div>
              <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{description}</p>
            </div>
            {settings[field].map((path) => (
              <div key={path} className={directoryRowClass}>
                {directoryPath(path)}
                {removeDirectoryButton(path, label, () => void changeRestrictedDirectory(field, path, false))}
              </div>
            ))}
            <Button
              size="sm"
              variant={variant}
              disabled={pickingDirectory}
              leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
              onClick={() => void pickPermissionDirectory(field, t('settings.b.behaviorSettingsPane.choose', { p1: label }), (path) =>
                changeRestrictedDirectory(field, path, true))}
            >
              {t('settings.b.behaviorSettingsPane.add')}{label}
            </Button>
            <DirectoryPathEntry label={t('settings.b.behaviorSettingsPane.pathFor', { p1: label })} onAdd={(path) => changeRestrictedDirectory(field, path, true)} />
            {permissionErrorFor(field)}
          </div>
        ))}
      </div>

      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.b.behaviorSettingsPane.smartApproval')}</div>

        <div className={ISLAND_CARD}>
          <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            <ListChecks className="icon-16 text-[var(--status-readonly)]" aria-hidden="true" />
            {t('settings.b.behaviorSettingsPane.currentRules')}
          </div>
          <div className="mt-2 space-y-1.5">
            {SMART_APPROVAL_RULES.map((rule) => (
              <div key={rule.title} className="flex items-start gap-2">
                <span className="mt-1.5 w-1 h-1 shrink-0 rounded-full bg-[var(--text-muted)]" />
                <div className="min-w-0">
                  <div className="text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                    {rule.title}
                  </div>
                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{rule.desc}</div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className={ISLAND_CARD}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {t('settings.b.behaviorSettingsPane.automaticApprovalLimits')}
            </span>
          </div>
          <div className="mt-2 grid grid-cols-1 gap-2.5 min-[560px]:grid-cols-2">
            <label className="block space-y-1">
              <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('settings.b.behaviorSettingsPane.maximumSizeOfOneAutomaticallyEditedFile')}
              </span>
              <input
                type="number"
                min={1}
                max={64}
                step={1}
                value={fileMiBDraft}
                onChange={(e) => { setTuningError(null); setFileMiBDraft(e.target.value); }}
                onBlur={() => commitTuning('maxFileMiB', fileMiBDraft, 1, 64)}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                aria-label={t('settings.b.behaviorSettingsPane.maximumSizeOfOneAutomaticallyEditedFile2')}
                className={FIELD_INPUT}
              />
            </label>
            <label className="block space-y-1">
              <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('settings.b.behaviorSettingsPane.maximumAutomaticallyApprovedEditsPerTurn')}
              </span>
              <input
                type="number"
                min={1}
                max={200}
                step={1}
                value={editsDraft}
                onChange={(e) => { setTuningError(null); setEditsDraft(e.target.value); }}
                onBlur={() => commitTuning('maxEditsPerTurn', editsDraft, 1, 200)}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                aria-label={t('settings.b.behaviorSettingsPane.maximumAutomaticallyApprovedEditsPerTurn')}
                className={FIELD_INPUT}
              />
            </label>
          </div>
          {tuningError ? (
            <div className="mt-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]" role="status">
              {tuningError}
            </div>
          ) : null}
          {/* 尺度是真设置字段：execution-gate 装配时读同名两项（miB→字节换算在宿主侧做）。 */}
        </div>
      </div>

      </div>

      <div
        role="tabpanel"
        id="behavior-panel-tools"
        aria-label={t('settings.c.behavior.tab.tools')}
        hidden={sectionTab !== 'tools'}
        className="space-y-5"
      >
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className={SECTION_LABEL}>{t('settings.b.behaviorSettingsPane.toolAllowlist')}</div>
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
            onClick={() => {
              const previous = capPrefs;
              const next = defaultToolCapabilityPrefs();
              setCapPrefs(next);
              void persist(
                (current) => patchToolCapabilityPrefs(current, next),
                () => setCapPrefs(previous),
              );
            }}
          >
            {t('settings.b.behaviorSettingsPane.reEnableAll')}
          </Button>
        </div>
        <div className="space-y-2.5">
          {TOOL_CAPABILITIES.map((cap) => (
            <div
              key={cap.id}
              className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                  {cap.label}
                  {capPrefs[cap.id] === false ? <span className={PLANNED_TAG}>{t('settings.b.behaviorSettingsPane.disabled')}</span> : null}
                </div>
                <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {cap.desc}
                </div>
              </div>
              <PaneSwitch
                checked={capPrefs[cap.id] !== false}
                label={t('settings.b.behaviorSettingsPane.enable', { p1: cap.label })}
                onToggle={() => toggleCapability(cap.id)}
              />
            </div>
          ))}
        </div>
        {/* 白名单是真设置字段：关掉即从模型工具表消失（宿主装配处消费）。
            这里不再写「还没生效」——那句话已随切片 6 接线撤销。 */}
      </div>

      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.b.behaviorSettingsPane.commandShell')}</div>
        <div className={`${ISLAND_CARD} flex flex-wrap items-center justify-between gap-3`}>
          <div className="text-[length:var(--fs-sm)] font-medium">{t('chat.sandbox.setting')}</div>
          <SelectMenu ariaLabel={t('chat.sandbox.setting')} value={settings.commandSandboxMode}
            options={[
              { value: 'workspace', label: t('chat.sandbox.workspace') },
              { value: 'direct', label: t('chat.sandbox.direct') },
            ]}
            onValueChange={(value) => {
              const commandSandboxMode = value === 'direct' ? 'direct' : 'workspace';
              void persist((current) => ({ ...current, commandSandboxMode }), () => undefined);
            }} />
        </div>
        <div className={`${ISLAND_CARD} flex items-center justify-between gap-4`}>
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.behaviorSettingsPane.persistentShell')}</div>
            <p className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.behaviorSettingsPane.foregroundCommandsInTheSameSessionRetain')}
            </p>
          </div>
          <PaneSwitch label={t('settings.b.behaviorSettingsPane.persistentShell')} checked={settings.persistentShell}
            onToggle={() => {
              void persist(
                (current) => ({ ...current, persistentShell: !current.persistentShell }),
                () => undefined,
              );
            }} />
        </div>
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.behaviorSettingsPane.detectDevelopmentEnvironment')}</div>
              <p className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.b.behaviorSettingsPane.makesInstalledToolchainsAvailableToCommandsMcp')}
              </p>
            </div>
            <PaneSwitch label={t('settings.b.behaviorSettingsPane.detectDevelopmentEnvironment')} checked={settings.developmentEnvironment.enabled}
              onToggle={() => {
                void persist(
                  (current) => ({
                    ...current,
                    developmentEnvironment: {
                      ...current.developmentEnvironment,
                      enabled: !current.developmentEnvironment.enabled,
                    },
                  }),
                  () => undefined,
                );
              }} />
          </div>
          <div className="grid grid-cols-1 gap-x-5 gap-y-3 min-[540px]:grid-cols-2">
            {DEVELOPMENT_TOOLCHAINS.map(toolchain => (
              <div key={toolchain} className="flex items-center justify-between gap-2 text-[length:var(--fs-sm)]">
                <span>{toolchain}</span>
                <PaneSwitch label={t('settings.b.behaviorSettingsPane.detect', { p1: toolchain })} checked={settings.developmentEnvironment[toolchain]}
                  disabled={!settings.developmentEnvironment.enabled} disabledClassName="opacity-50 cursor-not-allowed"
                  onToggle={() => {
                    void persist(
                      (current) => ({
                        ...current,
                        developmentEnvironment: {
                          ...current.developmentEnvironment,
                          [toolchain]: !current.developmentEnvironment[toolchain],
                        },
                      }),
                      () => undefined,
                    );
                  }} />
              </div>
            ))}
          </div>
        </div>
      </div>

      <WebSearchSettingsCard />


      </div>

      <div
        role="tabpanel"
        id="behavior-panel-context"
        aria-label={t('settings.c.behavior.tab.context')}
        hidden={sectionTab !== 'context'}
        className="space-y-5"
      >
      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.b.behaviorSettingsPane.context')}</div>
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.behaviorSettingsPane.automaticContextCompaction')}</div>
            </div>
            <PaneSwitch label={t('settings.b.behaviorSettingsPane.automaticContextCompaction')} checked={autoCompact.enabled} onToggle={() => saveCompact({ enabled: !autoCompact.enabled })} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.behaviorSettingsPane.pruneOldToolOutputs')}</div>
            <PaneSwitch
              label={t('settings.b.behaviorSettingsPane.pruneOldToolOutputs')}
              checked={autoCompact.prune}
              disabled={!autoCompact.enabled}
              onToggle={() => saveCompact({ prune: !autoCompact.prune })}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.behaviorSettingsPane.prepareCompactionInBackground')}</div>
            <PaneSwitch
              label={t('settings.b.behaviorSettingsPane.prepareCompactionInBackground')}
              checked={autoCompact.background}
              disabled={!autoCompact.enabled}
              onToggle={() => saveCompact({ background: !autoCompact.background })}
            />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1 text-[length:var(--fs-xs)]">{t('settings.b.behaviorSettingsPane.contextWindowUsage')}
              <SelectMenu ariaLabel={t('settings.b.behaviorSettingsPane.contextWindowUsageForAutomaticCompaction')} disabled={!autoCompact.enabled}
                value={String(autoCompact.thresholdRatio)}
                options={[...new Set([0.6, 0.75, 0.8, 0.9, autoCompact.thresholdRatio])].sort().map(ratio => ({
                  value: String(ratio),
                  label: `${Math.round(ratio * 100)}%`,
                }))}
                onValueChange={value => saveCompact({ thresholdRatio: Number(value) })} />
            </label>
            <label className="space-y-1 text-[length:var(--fs-xs)]">{t('settings.b.behaviorSettingsPane.softTokenLimit')}
              <input className={`${FIELD_INPUT} block`} aria-label={t('settings.b.behaviorSettingsPane.softTokenLimitForAutomaticCompaction')} type="number" min={4000} step={1}
                placeholder={t('settings.b.behaviorSettingsPane.leaveBlankForNoLimit')} disabled={!autoCompact.enabled} value={cap}
                onChange={e => { setCompactError(null); setCap(e.target.value); }}
                onBlur={commitCap} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
              {compactError ? (
                <span className="block text-[var(--status-danger)]">{compactError}</span>
              ) : null}
            </label>
          </div>
        </div>
      </div>


      </div>

    </section>
  );
};
