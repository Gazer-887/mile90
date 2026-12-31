import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import type { LinkedArtifact, MemoryImpact, ProjectOverride } from '@shared/contracts';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArchiveRestore,
  Brain,
  ChevronDown,
  GitMerge,
  History,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  DreamRunResult,
  HandoffState,
  MemoryEntry,
  MemoryJournalEntry,
  MemoryLayer,
  MemoryScope,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  Project,
  ReflectRunStatus,
  SessionHandoff,
} from '@shared/contracts';
import {
  getBridgeOrNull,
  hasMemoryHost,
  memoryCancelDream,
  memoryCreateHandoff,
  memoryDismissHandoff,
  memoryGetConfig,
  memoryGetStatus,
  memoryListEntries,
  memoryListHandoffs,
  memoryListJournal,
  memoryGovernance,
  memoryRestoreEntry,
  memoryRevokeEntry,
  memoryRunDream,
  memorySaveEntry,
  memorySubscribe,
  memoryUpdateConfig,
  memoryUpdateEntry,
} from '@renderer/services/host-bridge';
import { PaneSwitch } from './PaneSwitch';
import { MemoryImportCard } from './MemoryImportCard';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import {
  DropdownGroupLabel,
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
} from '@renderer/components/ui/DropdownMenu';
import { formatCompactCount, formatRelativeTime } from '@renderer/utils/format';
import {
  PaginationBar,
  buildPaginationModel,
} from '@renderer/components/settings/PersonalProfileSettingsPane';
import {
  ProjectScopePicker,
  type ProjectScopeSelection,
} from '@renderer/components/settings/ProjectScopePicker';
import { MemoryPromotionPanel } from '@renderer/components/settings/MemoryPromotionPanel';
import { MasterDetailLayout } from './MasterDetailLayout';
import type { SettingsSectionId } from '@renderer/components/settings/SettingsOverlay';

export { PaginationBar, buildPaginationModel };

const ISLAND_CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
const FIELD_INPUT =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none';
const FIELD_TEXTAREA =
  'w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] leading-[var(--lh-base)] focus:border-[var(--focus-ring)] focus:outline-none thin-scrollbar';
const BADGE_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';
const SECTION_TITLE = 'text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]';

export const MEMORY_PAGE_SIZE = 6;

export type MemorySubTabId = 'facts' | 'episodes' | 'handoffs' | 'dream' | 'revoked';
export type MemoryFactLayerFilter = 'facts_and_experience' | 'fact' | 'playbook' | 'negative';
export type MemoryScopeFilter = MemoryScope | 'all';

export type MemorySectionTab = 'facts' | 'experience' | 'strategy' | 'trash';

const MEMORY_SECTION_TABS: ReadonlyArray<{
  id: MemorySectionTab;
  label: 'settings.c.memory.tab.facts' | 'settings.c.memory.tab.experience' | 'settings.c.memory.tab.strategy' | 'settings.c.memory.tab.trash';
}> = [
  { id: 'facts', label: 'settings.c.memory.tab.facts' },
  { id: 'experience', label: 'settings.c.memory.tab.experience' },
  { id: 'strategy', label: 'settings.c.memory.tab.strategy' },
  { id: 'trash', label: 'settings.c.memory.tab.trash' },
];

export const MEMORY_FACT_FILTERS: ReadonlyArray<{
  id: MemoryFactLayerFilter;
  label: string;
}> = [
  { id: 'facts_and_experience', get label() { return translateSetting('settings.b.memorySettingsPane.all'); } },
  { id: 'fact', get label() { return translateSetting('settings.b.memorySettingsPane.facts'); } },
  { id: 'playbook', get label() { return translateSetting('settings.b.memorySettingsPane.playbooks'); } },
  { id: 'negative', get label() { return translateSetting('settings.b.memorySettingsPane.pitfalls'); } },
];

export const MEMORY_LAYER_LABELS: Record<MemoryLayer, string> = {
  get fact() { return translateSetting('settings.b.memorySettingsPane.facts'); },
  get playbook() { return translateSetting('settings.b.memorySettingsPane.playbooks'); },
  get negative() { return translateSetting('settings.b.memorySettingsPane.pitfalls'); },
  get episodic() { return translateSetting('settings.b.memorySettingsPane.emotionsAndExperiences'); },
  get episode() { return translateSetting('settings.b.memorySettingsPane.emotionsAndExperiences'); },
};

export const HANDOFF_STATE_LABELS: Record<HandoffState, string> = {
  get open() { return translateSetting('settings.b.memorySettingsPane.open'); },
  get accepted() { return translateSetting('settings.b.memorySettingsPane.claimed'); },
  get dismissed() { return translateSetting('settings.b.memorySettingsPane.dismissed'); },
};

export const REFLECT_STATUS_LABELS: Record<ReflectRunStatus, string> = {
  get succeeded() { return translateSetting('settings.b.memorySettingsPane.succeeded'); },
  get skipped() { return translateSetting('settings.b.memorySettingsPane.noAdditions'); },
  get failed() { return translateSetting('settings.b.memorySettingsPane.failed'); },
};

export const DREAM_STATUS_LABELS: Record<'succeeded' | 'skipped' | 'aborted' | 'failed', string> = {
  get succeeded() { return translateSetting('settings.b.memorySettingsPane.succeeded'); },
  get skipped() { return translateSetting('settings.b.memorySettingsPane.noAdditions'); },
  get aborted() { return translateSetting('settings.b.memorySettingsPane.aborted'); },
  get failed() { return translateSetting('settings.b.memorySettingsPane.failed'); },
};

export const DEFAULT_MEMORY_CONFIG: MemorySystemConfig = {
  dreamEnabled: false,
  dreamIdleMinutes: 15,
  autoExtractProfileEnabled: true,
  autoReflectEnabled: true,
  lastReflectAt: null,
  lastReflectStatus: null,
  lastReflectReason: null,
  lastDreamAt: null,
  lastDreamStatus: null,
  lastDreamSummary: null,
  updatedAt: '',
};

export function formatReflectReasonText(raw: string | null | undefined): string {
  const reason = raw?.trim();
  if (!reason) return translateSetting('settings.b.memorySettingsPane.finishedTheLatestReview');
  if (reason === 'NO_ENTRY') return translateSetting('settings.b.memorySettingsPane.thisTurnYieldedNoReusableLessons');
  if (reason === 'non_main_session') return translateSetting('settings.b.memorySettingsPane.onlyMainSessionsAreReviewedForReusable');
  if (reason === 'revoked_during_flight') return translateSetting('settings.b.memorySettingsPane.theSourceTurnWasWithdrawnSoNo');
  if (reason === 'service_disposed') return translateSetting('settings.b.memorySettingsPane.theBackgroundReviewWasStoppedWhenThe');
  const distilledMatch = /^distilled_(\d+)$/.exec(reason);
  if (distilledMatch) {
    return translateSetting('settings.b.memorySettingsPane.extractedReusableLessonsThisTurn', { p1: distilledMatch[1] });
  }
  if (/^[a-z0-9_.-]+$/i.test(reason)) {
    return translateSetting('settings.b.memorySettingsPane.finishedTheLatestReview');
  }
  return reason;
}

export function formatRevokeReasonText(raw: string | null | undefined): string | null {
  const reason = raw?.trim();
  if (!reason) return null;
  if (reason === 'maintenance_undo') return translateSetting('team.memoryGov.undone');
  if (reason === 'user_revoked') return translateSetting('settings.b.memorySettingsPane.withdrawnManually');
  if (reason === 'agent_revoked') return translateSetting('settings.b.memorySettingsPane.withdrawnByRequestInAConversation');
  if (reason === 'cascade_upstream_revoked') return translateSetting('settings.b.memorySettingsPane.theSourceWasWithdrawnSoDerivedMemories');
  if (reason === 'dream_restore') return translateSetting('settings.b.memorySettingsPane.restoredTheVersionBeforeMerging');
  if (reason === 'batch_clear' || reason === '按来源会话批量清理') return translateSetting('settings.b.memorySettingsPane.cleanUpBySourceSession');
  return reason;
}

export function formatReflectSummary(
  config: Pick<MemorySystemConfig, 'lastReflectStatus' | 'lastReflectAt' | 'lastReflectReason'>,
): { label: string; detail: string } {
  if (!config.lastReflectStatus) {
    return { label: translateSetting('settings.b.memorySettingsPane.noHistory'), detail: translateSetting('settings.b.memorySettingsPane.noReviewHasRunYet') };
  }
  const label = REFLECT_STATUS_LABELS[config.lastReflectStatus];
  const timeText = config.lastReflectAt ? formatRelativeTime(config.lastReflectAt) : '';
  const reasonText = formatReflectReasonText(config.lastReflectReason);
  return {
    label,
    detail: timeText ? `${timeText} · ${reasonText}` : reasonText,
  };
}

export function formatDreamSummary(
  config: Pick<MemorySystemConfig, 'lastDreamStatus' | 'lastDreamAt' | 'lastDreamSummary'>,
): { label: string; detail: string } {
  if (!config.lastDreamStatus) {
    return { label: translateSetting('settings.b.memorySettingsPane.noHistory'), detail: translateSetting('settings.b.memorySettingsPane.noMemoryConsolidationHasRunYet') };
  }
  const label = DREAM_STATUS_LABELS[config.lastDreamStatus];
  const timeText = config.lastDreamAt ? formatRelativeTime(config.lastDreamAt) : '';
  const summaryText = config.lastDreamSummary?.trim() || translateSetting('settings.b.memorySettingsPane.finishedTheLatestMemoryConsolidation');
  return {
    label,
    detail: timeText ? `${timeText} · ${summaryText}` : summaryText,
  };
}

export function filterFactEntriesClientSide(
  items: readonly MemoryEntry[],
  opts: {
    layer: MemoryFactLayerFilter;
    scope: MemoryScopeFilter;
    projectId: string | null;
    query: string;
    page: number;
    pageSize?: number;
  },
): PagedResult<MemoryEntry> {
  const q = opts.query.trim().toLowerCase();
  const filtered = items.filter((entry) => {
    if (entry.status !== 'active') return false;
    if (opts.layer === 'facts_and_experience') {
      if (entry.layer !== 'fact' && entry.layer !== 'playbook' && entry.layer !== 'negative') {
        return false;
      }
    } else if (entry.layer !== opts.layer) {
      return false;
    }
    if (opts.scope === 'global' && entry.scope !== 'global') return false;
    if (opts.scope === 'project') {
      if (entry.scope !== 'project') return false;
      if (opts.projectId && entry.projectId !== opts.projectId) return false;
    }
    if (q) {
      const hay = [
        entry.title,
        entry.summary,
        entry.triggerCondition ?? '',
        entry.tags.join(' '),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const pageSize = opts.pageSize ?? MEMORY_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, opts.page));
  const start = (page - 1) * pageSize;
  return {
    items: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page,
    pageSize,
  };
}

export function parseHandoffListInput(raw: string): string[] {
  return raw
    .split(/[\n,;，；]/)
    .map((s) => s.trim())
    .filter(Boolean);
}


export interface MemorySettingsPaneProps {
  activeProjectId?: string | null;
  activeSessionId?: string | null;
  projects?: Project[];
  initialSubTab?: MemorySubTabId;
  initialEntries?: PagedResult<MemoryEntry>;
  initialConfig?: MemorySystemConfig;
  initialHandoffs?: SessionHandoff[];
  onNavigateSection?: (section: SettingsSectionId) => void;
}

function ArtifactChoices({ items, selected, setSelected, restore = false }: {
  items: LinkedArtifact[]; selected: string[]; setSelected: (ids: string[]) => void; restore?: boolean;
}) {
  const { t } = useI18n();
  return <div className="space-y-1">
    {items.map(a => <label key={a.artifactId || a.memoryId} className="flex items-center gap-2 break-words">
      <input type="checkbox" disabled={a.status === 'missing' || a.enabled === restore}
        checked={selected.includes(a.artifactId)} onChange={e => setSelected(e.target.checked
          ? [...selected, a.artifactId] : selected.filter(id => id !== a.artifactId))} />
      {t(restore ? 'team.memoryGov.on' : 'team.memoryGov.off')} {a.name} · {t(`team.memoryGov.${a.status}`)}
    </label>)}
  </div>;
}

function RestoreAction({ id, busy, restore }: { id: string; busy: boolean; restore: (ids: string[]) => Promise<void> }) {
  const { t } = useI18n();
  const [items, setItems] = useState<LinkedArtifact[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    void Promise.resolve().then(() => memoryGovernance('memoryListRestoreLinkedArtifacts')({ id }))
      .then(rows => { if (current) setItems(rows); }).catch(() => { if (current) setItems([]); });
    return () => { current = false; };
  }, [id]);
  return <div>
    <ArtifactChoices items={items} selected={selected} setSelected={setSelected} restore />
    <Button size="sm" variant="secondary" disabled={busy} leftIcon={<ArchiveRestore className="icon-14" aria-hidden="true" />}
      onClick={() => void restore(selected)}>{t('settings.b.memorySettingsPane.restore')}</Button>
  </div>;
}

interface OverrideEdit {
  draft?: string;
  base?: string | null;
  saving?: boolean;
  failure?: 'save' | 'clear' | 'disable';
  failureVersion?: string | null;
}

function overrideVersion(row?: ProjectOverride) {
  return row?.revision ?? row?.updatedAt ?? null;
}

// 草稿只在记忆页内存中保留。切换条目或项目后，迟到的回执仍只更新原条目。
function useOverrideEdits() {
  const [edits, setEdits] = useState(() => new Map<string, OverrideEdit>());
  return (projectId: string | null, entryId: string) => {
    const key = JSON.stringify([projectId, entryId]);
    return {
      key,
      edit: edits.get(key) ?? {},
      update: (change: (current: OverrideEdit) => OverrideEdit) => setEdits(previous => {
        const next = new Map(previous);
        const value = change(previous.get(key) ?? {});
        if (value.draft === undefined && !value.saving && !value.failure) next.delete(key);
        else next.set(key, value);
        return next;
      }),
    };
  };
}

function EntryActions({ entry, projectId, local, localState, onLocal, busy, revoke, editor }: {
  entry: MemoryEntry; projectId: string | null; local?: ProjectOverride; busy: boolean;
  localState: 'loading' | 'error' | 'ready';
  editor: ReturnType<ReturnType<typeof useOverrideEdits>>;
  onLocal: () => void; revoke: (ids: string[]) => Promise<void>;
}) {
  const { t } = useI18n();
  const [impact, setImpact] = useState<MemoryImpact>();
  const [selected, setSelected] = useState<string[]>([]);
  const { edit, update } = editor;
  const { draft, saving, failure, failureVersion } = edit;
  const version = overrideVersion(local);
  const changed = edit.base !== version;
  const conflict = draft !== undefined && changed && localState === 'ready' && !saving;
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = async (action: () => Promise<void>) => {
    setPending(true);
    setFailed(false);
    try { await action(); }
    catch { setFailed(true); }
    finally { setPending(false); }
  };
  const locked = busy || pending || saving === true;
  const change = async (mode?: ProjectOverride['mode']) => {
    if (!projectId || localState !== 'ready' || locked) return;
    const key = { projectId, entryId: entry.id, expectedVersion: version };
    update(prev => ({ ...prev, saving: true, failure: undefined, failureVersion: undefined }));
    try {
      if (mode) {
        const saved = await memoryGovernance('memorySetProjectOverride')({
          ...key, mode, summary: mode === 'override' ? draft?.trim() : undefined,
        });
        // 提交后仍可输入。只清掉确实提交的内容，新输入沿用刚写入的版本。
        update(prev => prev.draft === draft ? {} : { draft: prev.draft, base: overrideVersion(saved) });
      } else if (version !== null) {
        await memoryGovernance('memoryClearProjectOverride')({ ...key, expectedVersion: version });
        update(prev => ({ draft: prev.draft, base: null }));
      }
    } catch {
      update(prev => ({ ...prev, base: prev.draft === undefined ? version : prev.base,
        saving: false, failure: mode === 'disabled' ? 'disable' : mode ? 'save' : 'clear', failureVersion: version }));
    } finally { onLocal(); }
  };
  const preview = () => run(async () => {
    const result = await memoryGovernance('memoryPreviewRevokeMemory')({ id: entry.id });
    if (!result.cascadedIds.length && !result.linkedArtifacts.length) return revoke([]);
    setSelected(result.linkedArtifacts.filter(a => a.enabled && a.status === 'unmodified').map(a => a.artifactId));
    setImpact(result);
  });
  // 写入结果以本笔请求发出的版本核对：版本未变说明目标仍在原值，写失败提示不能被草稿冲突或重读成功掩盖。
  const showFailure = localState === 'ready' && Boolean(failure) && version === failureVersion;
  return <div className="contents">
    {projectId && entry.scope === 'global' && localState === 'ready' && local ? (
      <span className={`${BADGE_TAG} max-w-full [overflow-wrap:anywhere]`} title={local.summary || undefined}>{t('team.memoryGov.local')} · {local.mode === 'override' ? t('team.memoryGov.edit') : t('team.memoryGov.disable')}</span>
    ) : null}
    {projectId && entry.scope === 'global' && localState === 'ready' && local ? (
      <Button size="sm" variant="ghost" disabled={locked} onClick={() => void change()}>{t('team.memoryGov.clear')}</Button>
    ) : null}
    {projectId && entry.scope === 'global' && localState === 'ready' && local && local.mode === 'override' && local.summary ? (
      <p className="w-full text-[length:var(--fs-xs)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{local.summary}</p>
    ) : null}
    {projectId && entry.scope === 'global' && draft !== undefined ? (
      <>
        <input aria-label={t('team.memoryGov.edit')} value={draft} maxLength={4000}
          className="min-w-0 max-w-full flex-auto rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-transparent px-2 py-1"
          onChange={e => {
            const value = e.target.value;
            update(prev => ({ ...prev, draft: value }));
          }} />
        <Button size="sm" disabled={locked || localState !== 'ready' || !draft.trim()} onClick={() => void change('override')}>
          {conflict && local ? t('team.memoryGov.replaceCurrent') : t('team.memoryGov.save')}
        </Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => update(() => ({}))}>{t('team.replyMemory.cancel')}</Button>
        {conflict && !showFailure ? <span role="alert" className="w-full text-[length:var(--fs-xs)] text-[var(--status-warning)] [overflow-wrap:anywhere]">{t('team.memoryGov.overrideConflict')}</span> : null}
        {!conflict && !showFailure && !saving && localState === 'ready' && local
          ? <span role="status" className="w-full text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('team.memoryGov.unsaved')}</span> : null}
      </>
    ) : null}
    {projectId && entry.scope === 'global' && localState === 'ready' && !local && draft === undefined ? (
      <>
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => void change('disabled')}>{t('team.memoryGov.disable')}</Button>
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => update(() => ({ draft: entry.summary, base: version }))}>{t('team.memoryGov.edit')}</Button>
      </>
    ) : null}
    {impact ? <div className="w-full space-y-1 pt-1">
      {!!impact.cascadedIds.length && <p>{t('team.memoryGov.cascade', { count: impact.cascadedIds.length })}</p>}
      <ArtifactChoices items={impact.linkedArtifacts} selected={selected} setSelected={setSelected} />
      <Button size="sm" disabled={locked} onClick={() => void run(async () => { await revoke(selected); setImpact(undefined); })}>
        {t('team.memoryGov.confirm')}</Button>
      <Button size="sm" variant="ghost" disabled={locked} onClick={() => setImpact(undefined)}>{t('team.replyMemory.cancel')}</Button>
    </div> : <Button size="sm" variant="ghost" disabled={locked} leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
      onClick={() => void preview()}>{t('settings.b.memorySettingsPane.withdraw')}</Button>}
    {showFailure && <span role="alert" className="w-full text-[length:var(--fs-xs)] text-[var(--status-danger)] [overflow-wrap:anywhere]">{failure === 'clear' ? t('team.memoryGov.clearFailed') : failure === 'disable' ? t('team.memoryGov.disableFailed') : t('team.memoryGov.saveFailed')}</span>}
    {!showFailure && failure && changed && draft === undefined && localState === 'ready' && <span role="status" className="w-full text-[length:var(--fs-xs)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{t('team.memoryGov.updatedElsewhere')}</span>}
    {failed && <span role="alert" className="w-full text-[length:var(--fs-xs)] text-[var(--status-danger)] [overflow-wrap:anywhere]">{t('team.replyMemory.failed')}</span>}
  </div>;
}

export const MemorySettingsPane: React.FC<MemorySettingsPaneProps> = ({
  activeProjectId = null,
  activeSessionId = null,
  projects = [],
  initialSubTab = 'facts',
  initialEntries,
  initialConfig,
  initialHandoffs,
  onNavigateSection,
}) => {
  const { t } = useI18n();
  // 顶部全局范围与搜索
  const [scopeSelection, setScopeSelection] = useState<ProjectScopeSelection>({
    scope: 'all',
    projectId: null,
  });
  const [searchQuery, setSearchQuery] = useState('');

  // 共享反馈状态
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // 节 1：后台整理与策略
  const [config, setConfig] = useState<MemorySystemConfig>(
    () => initialConfig ?? DEFAULT_MEMORY_CONFIG,
  );
  const [idleInput, setIdleInput] = useState<number>(
    () => initialConfig?.dreamIdleMinutes ?? DEFAULT_MEMORY_CONFIG.dreamIdleMinutes,
  );
  const [statusSnapshot, setStatusSnapshot] = useState<MemorySystemStatusSnapshot | null>(null);
  const [lastDreamResult, setLastDreamResult] = useState<DreamRunResult | null>(null);
  const [dreamRunning, setDreamRunning] = useState(false);

  // 节 2：会话交接单
  const [handoffFilter, setHandoffFilter] = useState<HandoffState | 'all'>('open');
  const [handoffs, setHandoffs] = useState<SessionHandoff[]>(() => initialHandoffs ?? []);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [createHandoffOpen, setCreateHandoffOpen] = useState(false);
  const [handoffDraftTitle, setHandoffDraftTitle] = useState('');
  const [handoffDraftSummary, setHandoffDraftSummary] = useState('');
  const [handoffDraftBaseline, setHandoffDraftBaseline] = useState('');
  const [handoffDraftNextSteps, setHandoffDraftNextSteps] = useState('');
  const [handoffDraftPitfalls, setHandoffDraftPitfalls] = useState('');
  const [handoffDraftFiles, setHandoffDraftFiles] = useState('');
  const [handoffDraftBlockers, setHandoffDraftBlockers] = useState('');
  const [creatingHandoff, setCreatingHandoff] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  // 节 3：事实与经验
  /**
   * 顶部子 Tab（R47#2）：只改「看哪一组」，不改任何查询与保存口径。
   * 分组刻意保持轻量——记忆页字段本身就是线性长列表，套左栏会变成三栏打架。
   */
  const [sectionTab, setSectionTab] = useState<MemorySectionTab>(
    initialSubTab === 'revoked' || initialSubTab === 'dream' ? 'trash'
      : initialSubTab === 'episodes' || initialSubTab === 'handoffs' ? 'experience'
        : 'facts',
  );
  const [factLayer, setFactLayer] = useState<MemoryFactLayerFilter>('facts_and_experience');
  const [factPage, setFactPage] = useState(1);
  const [factResult, setFactResult] = useState<PagedResult<MemoryEntry>>(() =>
    initialEntries && initialSubTab === 'facts'
      ? initialEntries
      : { items: [], total: 0, page: 1, pageSize: MEMORY_PAGE_SIZE },
  );
  const [factLoading, setFactLoading] = useState(!(initialEntries && initialSubTab === 'facts'));

  // 节 4：情感与共同经历
  const [episodePage, setEpisodePage] = useState(1);
  const [episodeResult, setEpisodeResult] = useState<PagedResult<MemoryEntry>>(() =>
    initialEntries && initialSubTab === 'episodes'
      ? initialEntries
      : { items: [], total: 0, page: 1, pageSize: MEMORY_PAGE_SIZE },
  );
  const [episodeLoading, setEpisodeLoading] = useState(false);

  // 展开与行内编辑（事实与经验 & 情感与经历 & 交接单共用）
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingField, setEditingField] = useState<'summary' | 'triggerCondition' | 'emotion'>('summary');
  const [editingText, setEditingText] = useState('');

  // R47#2：事实与经历条目区改走 Master-Detail；左列表选中项与右详情分开持有。
  const [selectedFactId, setSelectedFactId] = useState<string | null>(() =>
    initialEntries && initialSubTab === 'facts' ? initialEntries.items[0]?.id ?? null : null,
  );
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | null>(() =>
    initialEntries && initialSubTab === 'episodes' ? initialEntries.items[0]?.id ?? null : null,
  );
  const [batchSelectedIds, setBatchSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [batchRevokeConfirmOpen, setBatchRevokeConfirmOpen] = useState(false);
  const [entryEditor, setEntryEditor] = useState<{
    mode: 'create' | 'edit';
    id?: string;
    layer: MemoryLayer;
    title: string;
    tags: string;
    body: string;
  } | null>(null);
  const [entrySaving, setEntrySaving] = useState(false);
  const [entryError, setEntryError] = useState<string | null>(null);

  // 节 5：已撤回与归并历史（默认折叠回收站）
  const [trashExpanded, setTrashExpanded] = useState(
    () => initialSubTab === 'revoked' || initialSubTab === 'dream',
  );
  const [mergePage, setMergePage] = useState(1);
  const [supersededResult, setSupersededResult] = useState<PagedResult<MemoryEntry>>({
    items: [],
    total: 0,
    page: 1,
    pageSize: MEMORY_PAGE_SIZE,
  });
  const [dreamJournal, setDreamJournal] = useState<MemoryJournalEntry[]>([]);
  const [revokedQuery, setRevokedQuery] = useState('');
  const [revokedPage, setRevokedPage] = useState(1);
  const [revokedResult, setRevokedResult] = useState<PagedResult<MemoryEntry>>(() =>
    initialEntries && initialSubTab === 'revoked'
      ? initialEntries
      : { items: [], total: 0, page: 1, pageSize: MEMORY_PAGE_SIZE },
  );
  const [trashLoading, setTrashLoading] = useState(false);
  const [restoreBlocks, setRestoreBlocks] = useState<Record<string, string>>({});
  const [batchSessionId, setBatchSessionId] = useState('');
  const [batchRevoking, setBatchRevoking] = useState(false);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [sessionTitles, setSessionTitles] = useState<Record<string, string>>({});

  // 查询序号：快速切范围/搜索词时，旧请求的迟到回执不得覆盖新结果（R46 B#31）。
  const queryEpoch = React.useRef({
    facts: 0,
    episodes: 0,
    handoffs: 0,
    trash: 0,
    config: 0,
    status: 0,
  });

  const hasFixture = Boolean(initialEntries || initialConfig || initialHandoffs);
  const hostAvailable = hasFixture ? true : hasMemoryHost();

  const scopeFilter: MemoryScopeFilter = scopeSelection.scope;
  const effectiveProjectId =
    scopeSelection.scope === 'project' ? (scopeSelection.projectId ?? activeProjectId) : null;

  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const showTransientNote = (msg: string) => {
    setStatusNote(msg);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => setStatusNote(null), 3000);
    }
  };

  useEffect(() => {
    setSelectedFactId((prev) => (
      prev && factResult.items.some((entry) => entry.id === prev)
        ? prev
        : factResult.items[0]?.id ?? null
    ));
  }, [factResult.items]);

  useEffect(() => {
    setSelectedEpisodeId((prev) => (
      prev && episodeResult.items.some((entry) => entry.id === prev)
        ? prev
        : episodeResult.items[0]?.id ?? null
    ));
  }, [episodeResult.items]);

  const visibleEntryIds = useMemo(
    () => new Set((sectionTab === 'experience' ? episodeResult.items : factResult.items).map((item) => item.id)),
    [sectionTab, episodeResult.items, factResult.items],
  );
  const visibleBatchSelectedIds = useMemo(
    () => [...batchSelectedIds].filter((id) => visibleEntryIds.has(id)),
    [batchSelectedIds, visibleEntryIds],
  );

  useEffect(() => {
    // 换页签/换项目/改筛选/改检索词后旧的勾选不再可见，批量撤回集合与确认框同步清零。
    setBatchSelectedIds(new Set());
    setBatchRevokeConfirmOpen(false);
  }, [sectionTab, factPage, episodePage, factLayer, scopeFilter, effectiveProjectId, searchQuery]);

  const refreshStatus = useCallback(async () => {
    if (initialConfig || !hasMemoryHost()) return;
    const request = ++queryEpoch.current.status;
    const statusRes = await memoryGetStatus();
    if (request !== queryEpoch.current.status) return;
    if (statusRes.ok && statusRes.data) {
      setStatusSnapshot(statusRes.data);
      setDreamRunning(statusRes.data.dreamRunning);
    }
  }, [initialConfig]);

  const refreshConfigAndStatus = useCallback(async () => {
    if (initialConfig || !hasMemoryHost()) return;
    const request = ++queryEpoch.current.config;
    const [cfgRes] = await Promise.all([memoryGetConfig(), refreshStatus()]);
    if (request !== queryEpoch.current.config) return;
    if (cfgRes.ok && cfgRes.data) {
      setConfig(cfgRes.data);
      setIdleInput(cfgRes.data.dreamIdleMinutes);
    }
  }, [initialConfig, refreshStatus]);

  const refreshHandoffs = useCallback(async () => {
    if (initialHandoffs) return;
    if (!hasMemoryHost()) return;
    setHandoffLoading(true);
    const request = ++queryEpoch.current.handoffs;
    const baseQuery = buildMemoryHandoffsQuery({ handoffFilter });
    const res = await memoryListHandoffs(
      scopeFilter === 'project' && effectiveProjectId
        ? { ...baseQuery, projectId: effectiveProjectId }
        : baseQuery,
    );
    if (request !== queryEpoch.current.handoffs) return;
    if (res.ok) {
      const items =
        scopeFilter === 'global'
          ? res.items.filter((h) => !h.projectId)
          : scopeFilter === 'project' && effectiveProjectId
            ? res.items.filter((h) => h.projectId === effectiveProjectId)
            : res.items;
      setHandoffs(items);
    } else if (res.message) {
      setErrorMessage(res.message);
    }
    setHandoffLoading(false);
  }, [initialHandoffs, handoffFilter, scopeFilter, effectiveProjectId]);

  const [localRevision, setLocalRevision] = useState(0);
  const [localRead, setLocalRead] = useState<{
    projectId: string; revision: number; rows: ProjectOverride[] | null;
  } | null>(null);
  const editorFor = useOverrideEdits();
  const updateLocal = useCallback(() => setLocalRevision(n => n + 1), []);
  const locals = localRead && localRead.projectId === effectiveProjectId && localRead.revision === localRevision
    ? localRead.rows : undefined;
  const localState = locals === undefined ? 'loading' : locals === null ? 'error' : 'ready';
  const localFor = (id: string) => locals?.find(item => item.projectId === effectiveProjectId && item.entryId === id);
  useEffect(() => {
    let current = true;
    if (!effectiveProjectId) {
      setLocalRead(null);
      return;
    }
    const complete = (rows: ProjectOverride[] | null) => {
      if (!current) return;
      setLocalRead({ projectId: effectiveProjectId, revision: localRevision, rows });
      if (!rows) void refreshStatus();
    };
    void Promise.resolve()
      .then(() => memoryGovernance('memoryListProjectOverrides')({ projectId: effectiveProjectId }))
      .then(rows => complete(rows), () => complete(null));
    return () => { current = false; };
  }, [effectiveProjectId, localRevision, refreshStatus]);

  const refreshFacts = useCallback(async () => {
    if (initialEntries && initialSubTab === 'facts') return;
    if (!hasMemoryHost()) {
      setFactLoading(false);
      return;
    }
    setFactLoading(true);
    const request = ++queryEpoch.current.facts;
    const res = await memoryListEntries(
      { ...buildMemoryFactsQuery({
        factLayer,
        factScope: scopeFilter,
        activeProjectId: effectiveProjectId,
        factQuery: searchQuery,
        factPage,
      }), ...(effectiveProjectId ? { scope: 'all' as const } : {}) },
    );
    if (request !== queryEpoch.current.facts) return;
    if (res.ok) {
      const totalPages = Math.max(1, Math.ceil(res.data.total / (res.data.pageSize || MEMORY_PAGE_SIZE)));
      const safePage = Math.min(totalPages, Math.max(1, res.data.page));
      if (res.data.total > 0 && res.data.items.length === 0 && factPage > safePage) {
        setFactPage(safePage);
        setFactLoading(false);
        return;
      }
      setFactResult(
        safePage === res.data.page
          ? res.data
          : {
            ...res.data,
            items: res.data.items,
            page: safePage,
          },
      );
    } else if (res.message) {
      setErrorMessage(res.message);
    }
    setFactLoading(false);
  }, [initialEntries, initialSubTab, factLayer, scopeFilter, effectiveProjectId, searchQuery, factPage]);

  const refreshEpisodes = useCallback(async () => {
    if (initialEntries && initialSubTab === 'episodes') return;
    if (!hasMemoryHost()) {
      setEpisodeLoading(false);
      return;
    }
    setEpisodeLoading(true);
    const request = ++queryEpoch.current.episodes;
    // R39#4：这里曾把 `episode` 与同义层 `episodic` 各查一遍再合并，并把 pageSize 写死 100，
    // 结果第 101 条起永远消失、分页总数也不可信。现在只走真实后端分页（宿主按同一集合查询）。
    const epRes = await memoryListEntries(
      { ...buildMemoryEpisodesQuery({
        episodeScope: scopeFilter,
        activeProjectId: effectiveProjectId,
        episodeQuery: searchQuery,
        episodePage,
      }), ...(effectiveProjectId ? { scope: 'all' as const } : {}) },
    );
    if (request !== queryEpoch.current.episodes) return;
    if (epRes.ok) {
      const totalPages = Math.max(1, Math.ceil(epRes.data.total / (epRes.data.pageSize || MEMORY_PAGE_SIZE)));
      const safePage = Math.min(totalPages, Math.max(1, epRes.data.page));
      if (epRes.data.total > 0 && epRes.data.items.length === 0 && episodePage > safePage) {
        setEpisodePage(safePage);
        setEpisodeLoading(false);
        return;
      }
      setEpisodeResult(
        safePage === epRes.data.page
          ? epRes.data
          : {
            ...epRes.data,
            items: epRes.data.items,
            page: safePage,
          },
      );
    } else if (epRes.message) {
      setErrorMessage(epRes.message);
    }
    setEpisodeLoading(false);
  }, [initialEntries, initialSubTab, scopeFilter, effectiveProjectId, searchQuery, episodePage]);

  const refreshTrash = useCallback(async () => {
    if (!hasMemoryHost()) return;
    setTrashLoading(true);
    const request = ++queryEpoch.current.trash;
    const skipRevoked = Boolean(initialEntries && initialSubTab === 'revoked');
    const [revRes, supRes, journalRes] = await Promise.all([
      skipRevoked
        ? Promise.resolve(null)
        : memoryListEntries(buildMemoryRevokedQuery({ revokedQuery, revokedPage })),
      memoryListEntries(buildMemorySupersededQuery({ mergePage })),
      memoryListJournal({ limit: 30 }),
    ]);
    if (request !== queryEpoch.current.trash) return;
    if (revRes) {
      if (revRes.ok) {
        setRevokedResult(revRes.data);
      } else if (revRes.message) {
        setErrorMessage(revRes.message);
      }
    }
    if (supRes.ok) {
      setSupersededResult(supRes.data);
    }
    if (journalRes.ok) {
      setDreamJournal(
        journalRes.items.filter((j) => j.action === 'dream_merge' || j.action === 'dream_restore'),
      );
    }
    setTrashLoading(false);
  }, [initialEntries, initialSubTab, revokedQuery, revokedPage, mergePage]);

  const refreshAll = useCallback(async () => {
    setErrorMessage(null);
    await Promise.all([
      refreshConfigAndStatus(),
      refreshHandoffs(),
      refreshFacts(),
      refreshEpisodes(),
      refreshTrash(),
    ]);
  }, [refreshConfigAndStatus, refreshHandoffs, refreshFacts, refreshEpisodes, refreshTrash]);

  useEffect(() => {
    void refreshConfigAndStatus();
  }, [refreshConfigAndStatus]);

  useEffect(() => {
    void refreshHandoffs();
  }, [refreshHandoffs]);

  useEffect(() => {
    void refreshFacts();
  }, [refreshFacts]);

  useEffect(() => {
    void refreshEpisodes();
  }, [refreshEpisodes]);

  useEffect(() => {
    void refreshTrash();
  }, [refreshTrash]);

  useEffect(() => {
    if (hasFixture) return undefined;
    return memorySubscribe((event) => {
      if (event.type === 'entry.changed') updateLocal();
      if (
        event.type === 'entry.changed' ||
        event.type === 'handoff.changed' ||
        event.type === 'dream.progress' ||
        event.type === 'config.changed'
      ) {
        void refreshAll();
      }
    });
  }, [hasFixture, refreshAll, updateLocal]);

  useEffect(() => {
    if (hasFixture) return undefined;
    const bridge = getBridgeOrNull();
    if (!bridge) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const [activeList, archivedList] = await Promise.all([
          typeof bridge.listSessions === 'function' ? bridge.listSessions(null) : Promise.resolve([]),
          typeof bridge.listArchivedSessions === 'function'
            ? bridge.listArchivedSessions(null)
            : Promise.resolve([]),
        ]);
        if (cancelled) return;
        const titles: Record<string, string> = {};
        for (const session of [...activeList, ...archivedList]) {
          if (session?.id && session.title?.trim()) titles[session.id] = session.title.trim();
        }
        setSessionTitles(titles);
      } catch {
        // 标题只用于可读展示；读取失败时回落短 ID，撤回本身不受影响。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasFixture]);

  const handleToggleConfigFlag = async (
    field: 'autoExtractProfileEnabled' | 'autoReflectEnabled',
    label: string,
  ) => {
    const next = !config[field];
    setConfig((prev) => ({ ...prev, [field]: next }));
    setErrorMessage(null);
    const res = await memoryUpdateConfig({ [field]: next });
    if (!res.ok || !res.data) {
      setConfig((prev) => ({ ...prev, [field]: !next }));
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotSaveTheSetting', { p1: label }));
      return;
    }
    setConfig(res.data);
    showTransientNote(next ? t('settings.b.memorySettingsPane.enabled', { p1: label }) : t('settings.b.memorySettingsPane.disabled', { p1: label }));
  };

  const handleToggleDream = async () => {
    const next = !config.dreamEnabled;
    setConfig((prev) => ({ ...prev, dreamEnabled: next }));
    setErrorMessage(null);
    const res = await memoryUpdateConfig({ dreamEnabled: next });
    if (!res.ok || !res.data) {
      setConfig((prev) => ({ ...prev, dreamEnabled: !next }));
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotSaveTheConsolidationSetting'));
      return;
    }
    setConfig(res.data);
    showTransientNote(next ? t('settings.b.memorySettingsPane.idleMemoryConsolidationEnabled') : t('settings.b.memorySettingsPane.idleMemoryConsolidationDisabled'));
  };

  const handleSaveIdleMinutes = async () => {
    const clamped = Math.min(240, Math.max(1, Math.round(Number(idleInput) || 15)));
    setIdleInput(clamped);
    setErrorMessage(null);
    const res = await memoryUpdateConfig({ dreamIdleMinutes: clamped });
    if (!res.ok || !res.data) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotSaveTheIdleThreshold'));
      return;
    }
    setConfig(res.data);
    showTransientNote(t('settings.b.memorySettingsPane.idleThresholdSetToMin', { p1: clamped }));
  };

  const handleRunDream = async () => {
    setDreamRunning(true);
    setErrorMessage(null);
    const res = await memoryRunDream();
    setDreamRunning(false);
    if (res.data) {
      setLastDreamResult(res.data);
    }
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.memoryConsolidationFailed'));
    } else if (res.data) {
      showTransientNote(res.data.message || t('settings.b.memorySettingsPane.memoryConsolidationFinished'));
    }
    await Promise.all([refreshConfigAndStatus(), refreshFacts(), refreshEpisodes(), refreshTrash()]);
  };

  const handleCancelDream = async () => {
    setErrorMessage(null);
    const res = await memoryCancelDream();
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotStopMemoryConsolidation'));
      return;
    }
    setDreamRunning(false);
    showTransientNote(t('settings.b.memorySettingsPane.requestedAStopForMemoryConsolidation'));
    await refreshConfigAndStatus();
  };

  const startEditField = (
    entry: MemoryEntry,
    field: 'summary' | 'triggerCondition' | 'emotion',
  ) => {
    setEditingEntryId(entry.id);
    setEditingField(field);
    if (field === 'summary') setEditingText(entry.summary);
    else if (field === 'triggerCondition') setEditingText(entry.triggerCondition ?? '');
    else setEditingText(entry.emotion ?? '');
    setErrorMessage(null);
  };

  const commitEditField = async (entry: MemoryEntry) => {
    const trimmed = editingText.trim();
    if (editingField === 'summary' && !trimmed) {
      setErrorMessage(t('settings.b.memorySettingsPane.enterASummary'));
      return;
    }
    setBusyId(entry.id);
    setErrorMessage(null);
    const patch =
      editingField === 'summary'
        ? { id: entry.id, summary: trimmed }
        : editingField === 'triggerCondition'
          ? { id: entry.id, triggerCondition: trimmed || null }
          : { id: entry.id, emotion: trimmed || null };
    const res = await memoryUpdateEntry(patch);
    setBusyId(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotUpdateTheMemory'));
      return;
    }
    setEditingEntryId(null);
    showTransientNote(t('settings.b.memorySettingsPane.memoryUpdated'));
    await Promise.all([refreshFacts(), refreshEpisodes()]);
  };

  const handleUpdateIntensity = async (entry: MemoryEntry, nextIntensity: number) => {
    setBusyId(entry.id);
    setErrorMessage(null);
    const res = await memoryUpdateEntry({ id: entry.id, intensity: nextIntensity });
    setBusyId(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotUpdateEmotionIntensity'));
      return;
    }
    showTransientNote(t('settings.b.memorySettingsPane.emotionIntensityUpdated'));
    await refreshEpisodes();
  };

  const handleRevokeSingle = async (entry: MemoryEntry, disableArtifactIds: string[]) => {
    setBusyId(entry.id);
    setErrorMessage(null);
    const res = await memoryRevokeEntry({ id: entry.id, actor: 'user', disableArtifactIds });
    setBusyId(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotWithdrawTheMemory'));
      return;
    }
    showTransientNote(t('settings.b.memorySettingsPane.memoryWithdrawnYouCanRestoreItFrom'));
    await Promise.all([refreshFacts(), refreshEpisodes(), refreshTrash(), refreshConfigAndStatus()]);
  };

  const handleRestoreEntry = async (entry: MemoryEntry, isPreMerge = false, enableArtifactIds: string[] = []) => {
    setBusyId(entry.id);
    setErrorMessage(null);
    setRestoreBlocks((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    const res = await memoryRestoreEntry({ id: entry.id, actor: 'user', enableArtifactIds });
    if (!res.ok) {
      setBusyId(null);
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotRestore'));
      return;
    }
    if (res.data.blockedByUpstreamIds.length > 0) {
      setBusyId(null);
      const blockText =
        res.data.message ||
        t('settings.b.memorySettingsPane.cannotRestoreBecauseSourceEntriesAreStill', { p1: res.data.blockedByUpstreamIds.length });
      setRestoreBlocks((prev) => ({ ...prev, [entry.id]: blockText }));
      return;
    }
    // 后端 memory-service.ts 的 restoreEntry 已在事务内原子撤回衍生合并条（derivedId），前端无需重复调用。
    setBusyId(null);
    showTransientNote(isPreMerge ? t('settings.b.memorySettingsPane.restoredTheVersionBeforeMerging2') : t('settings.b.memorySettingsPane.memoryRestored'));
    await Promise.all([refreshFacts(), refreshEpisodes(), refreshTrash(), refreshConfigAndStatus()]);
  };

  const requestBatchRevoke = () => {
    if (!batchSessionId.trim()) {
      setBatchError(t('settings.b.memorySettingsPane.chooseASourceSessionFirst'));
      return;
    }
    setBatchError(null);
    setBatchConfirmOpen(true);
  };

  const handleBatchRevokeBySession = async () => {
    const sid = batchSessionId.trim();
    if (!sid) {
      setBatchError(t('settings.b.memorySettingsPane.chooseASourceSessionFirst'));
      return;
    }
    setBatchRevoking(true);
    setBatchError(null);
    const res = await memoryRevokeEntry({
      sessionId: sid,
      reason: 'batch_clear',
      actor: 'user',
    });
    setBatchRevoking(false);
    if (!res.ok) {
      setBatchError(res.message ?? t('settings.b.memorySettingsPane.couldNotWithdrawTheMemories'));
      return;
    }
    const count = res.data.revokedIds.length + res.data.cascadedIds.length;
    setBatchConfirmOpen(false);
    setBatchSessionId('');
    showTransientNote(t('settings.b.memorySettingsPane.withdrewMemoriesFromThisSession', { p1: count }));
    await Promise.all([refreshFacts(), refreshEpisodes(), refreshTrash(), refreshConfigAndStatus()]);
  };

  const toggleBatchSelection = (id: string) => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const startEntryCreate = (layer: MemoryLayer) => {
    setEntryEditor({ mode: 'create', layer, title: '', tags: '', body: '' });
    setEntryError(null);
    if (layer === 'episodic') setSelectedEpisodeId(null);
    else setSelectedFactId(null);
  };

  const startEntryEdit = (entry: MemoryEntry) => {
    setEntryEditor({
      mode: 'edit',
      id: entry.id,
      layer: entry.layer,
      title: entry.title,
      tags: entry.tags.join(', '),
      body: entry.body ?? '',
    });
    setEntryError(null);
  };

  const parseTagsInput = (raw: string): string[] =>
    [...new Set(raw.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))].slice(0, 24);

  const saveEntryEditor = async () => {
    if (!entryEditor) return;
    const title = entryEditor.title.trim();
    if (!title) {
      setEntryError(t('settings.b.memorySettingsPane.enterAMemoryTitle'));
      return;
    }
    const tags = parseTagsInput(entryEditor.tags);
    const body = entryEditor.body.trim();
    setEntrySaving(true);
    setEntryError(null);
    try {
      if (entryEditor.mode === 'edit' && entryEditor.id) {
        const res = await memoryUpdateEntry({ id: entryEditor.id, title, tags, body });
        if (!res.ok) {
          setEntryError(res.message ?? t('settings.b.memorySettingsPane.couldNotUpdateTheMemory'));
          return;
        }
      } else {
        const targetProjectId = scopeSelection.scope === 'project'
          ? (scopeSelection.projectId ?? activeProjectId)
          : null;
        const res = await memorySaveEntry({
          layer: entryEditor.layer,
          title,
          summary: body.slice(0, 160) || title,
          body,
          tags,
          scope: targetProjectId ? 'project' : 'global',
          projectId: targetProjectId,
        });
        if (!res.ok || !res.data) {
          setEntryError(res.message ?? t('settings.b.memorySettingsPane.couldNotSaveTheMemory'));
          return;
        }
        if (entryEditor.layer === 'episodic') setSelectedEpisodeId(res.data.id);
        else setSelectedFactId(res.data.id);
      }
      setEntryEditor(null);
      showTransientNote(t('settings.b.memorySettingsPane.memorySaved'));
      await Promise.all([refreshFacts(), refreshEpisodes()]);
    } finally {
      setEntrySaving(false);
    }
  };

  const handleBatchRevokeSelected = async () => {
    const ids = visibleBatchSelectedIds;
    if (ids.length === 0) {
      setBatchSelectedIds(new Set());
      setBatchRevokeConfirmOpen(false);
      return;
    }
    setBatchRevoking(true);
    setErrorMessage(null);
    let revoked = 0;
    let failed = 0;
    for (const id of ids) {
      const res = await memoryRevokeEntry({ id, actor: 'user' });
      if (res.ok) revoked += 1;
      else failed += 1;
    }
    setBatchRevoking(false);
    setBatchRevokeConfirmOpen(false);
    setBatchSelectedIds(new Set());
    if (failed > 0) {
      setErrorMessage(t('settings.b.memorySettingsPane.batchRevokePartial', { p1: revoked, p2: failed }));
    } else {
      showTransientNote(t('settings.b.memorySettingsPane.batchRevokeDone', { p1: revoked }));
    }
    await Promise.all([refreshFacts(), refreshEpisodes(), refreshTrash(), refreshConfigAndStatus()]);
  };

  const handleCreateHandoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSessionId) {
      setHandoffError(t('settings.b.memorySettingsPane.openASessionBeforeCreatingAHandoff'));
      return;
    }
    if (!handoffDraftTitle.trim() || !handoffDraftSummary.trim()) {
      setHandoffError(t('settings.b.memorySettingsPane.enterAHandoffTitleAndCompletedWork'));
      return;
    }
    setCreatingHandoff(true);
    setHandoffError(null);
    const targetProjectId =
      scopeSelection.scope === 'project' && scopeSelection.projectId
        ? scopeSelection.projectId
        : scopeSelection.scope === 'global'
          ? null
          : activeProjectId;
    const res = await memoryCreateHandoff({
      projectId: targetProjectId,
      title: handoffDraftTitle.trim(),
      completedSummary: handoffDraftSummary.trim(),
      commitBaseline: handoffDraftBaseline.trim() || null,
      nextSteps: parseHandoffListInput(handoffDraftNextSteps),
      verifiedPitfalls: parseHandoffListInput(handoffDraftPitfalls),
      touchedFiles: parseHandoffListInput(handoffDraftFiles),
      blockers: parseHandoffListInput(handoffDraftBlockers),
      sourceSessionId: activeSessionId,
    });
    setCreatingHandoff(false);
    if (!res.ok) {
      setHandoffError(res.message ?? t('settings.b.memorySettingsPane.couldNotCreateTheHandoff'));
      return;
    }
    setCreateHandoffOpen(false);
    setHandoffError(null);
    setHandoffDraftTitle('');
    setHandoffDraftSummary('');
    setHandoffDraftBaseline('');
    setHandoffDraftNextSteps('');
    setHandoffDraftPitfalls('');
    setHandoffDraftFiles('');
    setHandoffDraftBlockers('');
    showTransientNote(t('settings.b.memorySettingsPane.sessionHandoffCreated'));
    await refreshHandoffs();
  };

  const handleDismissHandoff = async (id: string) => {
    setBusyId(id);
    setErrorMessage(null);
    const res = await memoryDismissHandoff({ id });
    setBusyId(null);
    if (!res.ok) {
      setErrorMessage(res.message ?? t('settings.b.memorySettingsPane.couldNotDismissTheHandoff'));
      return;
    }
    showTransientNote(t('settings.b.memorySettingsPane.handoffDismissed'));
    await refreshHandoffs();
  };

  const scopeLabelOf = (entry: MemoryEntry): string =>
    entry.scope === 'global'
      ? t('settings.b.memorySettingsPane.global')
      : (entry.projectId && projectMap.get(entry.projectId)) || t('settings.b.memorySettingsPane.currentProject');

  const reflectInfo = formatReflectSummary(config);
  const dreamInfo = formatDreamSummary(config);

  const sessionCandidates = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    if (activeSessionId) {
      seen.add(activeSessionId);
      list.push(activeSessionId);
    }
    for (const item of [...factResult.items, ...episodeResult.items, ...revokedResult.items]) {
      if (item.sourceSessionId && !seen.has(item.sourceSessionId)) {
        seen.add(item.sourceSessionId);
        list.push(item.sourceSessionId);
      }
    }
    return list;
  }, [activeSessionId, factResult.items, episodeResult.items, revokedResult.items]);

  const shortSessionId = (sessionId: string): string =>
    sessionId.length > 8 ? sessionId.slice(0, 8) : sessionId;

  const sessionOptionOf = (sessionId: string): { title: string; subtitle: string } => {
    const knownTitle = sessionTitles[sessionId]?.trim();
    if (knownTitle) return { title: knownTitle, subtitle: t('settings.b.memorySettingsPane.session', { p1: shortSessionId(sessionId) }) };
    return {
      title: t('settings.b.memorySettingsPane.session', { p1: shortSessionId(sessionId) }),
      subtitle: t('settings.b.memorySettingsPane.theOriginalSessionTitleIsUnavailableIt'),
    };
  };

const factItems = factResult.items.map((entry) => ({
    id: entry.id,
    label: entry.title,
    description: entry.summary,
    badge: <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entry.layer]}</span>,
    keywords: `${entry.title} ${entry.summary} ${entry.tags.join(' ')} ${entry.body} ${entry.triggerCondition ?? ''}`,
    trailing: (
      <input
        type="checkbox"
        checked={batchSelectedIds.has(entry.id)}
        onChange={() => toggleBatchSelection(entry.id)}
        aria-label={t('settings.b.memorySettingsPane.selectMemoryEntry', { title: entry.title })}
        className="mr-1"
      />
    ),
  }));

  const episodeItems = episodeResult.items.map((entry) => ({
    id: entry.id,
    label: entry.title,
    description: entry.summary,
    badge: <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entry.layer]}</span>,
    keywords: `${entry.title} ${entry.summary} ${entry.tags.join(' ')} ${entry.emotion ?? ''} ${entry.quoteAnchor ?? ''}`,
    trailing: (
      <input
        type="checkbox"
        checked={batchSelectedIds.has(entry.id)}
        onChange={() => toggleBatchSelection(entry.id)}
        aria-label={t('settings.b.memorySettingsPane.selectMemoryEntry', { title: entry.title })}
        className="mr-1"
      />
    ),
  }));

  const renderEntryEditor = () => {
    if (!entryEditor) return null;
    return (
      <div className={`${ISLAND_CARD} space-y-2.5`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {entryEditor.mode === 'create'
              ? t('settings.b.memorySettingsPane.createMemory')
              : t('settings.b.memorySettingsPane.editMemory')}
          </span>
          <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entryEditor.layer]}</span>
        </div>
        <label className="block space-y-1">
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.b.memorySettingsPane.title')}
          </span>
          <input
            type="text"
            autoFocus
            value={entryEditor.title}
            onChange={(event) => setEntryEditor((prev) => (prev ? { ...prev, title: event.target.value } : prev))}
            aria-label={t('settings.b.memorySettingsPane.title')}
            className={FIELD_INPUT}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.b.memorySettingsPane.tags')}
          </span>
          <input
            type="text"
            value={entryEditor.tags}
            onChange={(event) => setEntryEditor((prev) => (prev ? { ...prev, tags: event.target.value } : prev))}
            placeholder={t('settings.b.memorySettingsPane.tagsPlaceholder')}
            aria-label={t('settings.b.memorySettingsPane.tags')}
            className={FIELD_INPUT}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.b.memorySettingsPane.body')}
          </span>
          <textarea
            rows={6}
            value={entryEditor.body}
            onChange={(event) => setEntryEditor((prev) => (prev ? { ...prev, body: event.target.value } : prev))}
            aria-label={t('settings.b.memorySettingsPane.body')}
            className={FIELD_TEXTAREA}
          />
        </label>
        {entryError ? (
          <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">{entryError}</p>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={entrySaving} onClick={() => setEntryEditor(null)}>
            {t('settings.b.memorySettingsPane.cancel')}
          </Button>
          <Button size="sm" variant="primary" loading={entrySaving} onClick={() => void saveEntryEditor()}>
            {t('settings.b.memorySettingsPane.save')}
          </Button>
        </div>
      </div>
    );
  };

  const renderBatchHeader = () => (visibleBatchSelectedIds.length > 0 ? (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
      <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
        {t('settings.b.memorySettingsPane.batchSelectedCount', { count: visibleBatchSelectedIds.length })}
      </span>
      <Button
        size="sm"
        variant="danger"
        disabled={batchRevoking}
        onClick={() => setBatchRevokeConfirmOpen(true)}
      >
        {t('settings.b.memorySettingsPane.batchRevokeSelected')}
      </Button>
    </div>
  ) : null);

  const renderFactDetail = (entry: MemoryEntry) => {
    const busy = busyId === entry.id;
    const editingSummary = editingEntryId === entry.id && editingField === 'summary';
    const editingTrigger = editingEntryId === entry.id && editingField === 'triggerCondition';
    return (
      <div className="min-w-0 space-y-3">
        {entryEditor?.mode === 'edit' && entryEditor.id === entry.id ? renderEntryEditor() : null}
        <div className={ISLAND_CARD}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 grow basis-56 space-y-1 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{entry.title}</span>
                <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entry.layer]}</span>
                <span className={BADGE_TAG}>{scopeLabelOf(entry)}</span>
                <span className={`${BADGE_TAG} tabular-nums`}>
                  {t('settings.b.memorySettingsPane.usedCount', { count: entry.hitCount })}
                </span>
              </div>
              {editingSummary ? (
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="text"
                    autoFocus
                    data-settings-inline-edit="true"
                    value={editingText}
                    aria-label={t('settings.b.memorySettingsPane.editSummaryFor', { p1: entry.title })}
                    onChange={(e) => setEditingText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitEditField(entry);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingEntryId(null);
                      }
                    }}
                    className={FIELD_INPUT}
                  />
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void commitEditField(entry)}>
                    {t('settings.b.memorySettingsPane.save')}
                  </Button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => startEditField(entry, 'summary')}
                  title={t('settings.b.memorySettingsPane.clickToEditTheSummaryEnterTo')}
                  className="block w-full cursor-text break-words rounded-[var(--radius-tag)] px-1 py-0.5 text-left text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {entry.summary}
                </button>
              )}
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
                onClick={() => startEntryEdit(entry)}
              >
                {t('settings.b.memorySettingsPane.editEntry')}
              </Button>
              <EntryActions key={JSON.stringify([effectiveProjectId, entry.id])} entry={entry} projectId={effectiveProjectId}
                editor={editorFor(effectiveProjectId, entry.id)}
                local={localFor(entry.id)} localState={localState}
                onLocal={updateLocal} busy={busy} revoke={ids => handleRevokeSingle(entry, ids)} />
            </div>
          </div>

          <div className="mt-2.5 space-y-2 border-t border-[var(--border-hairline)] pt-2.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <div>
              <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.whenItApplies')}</span>
              {editingTrigger ? (
                <span className="mt-1 inline-flex w-full items-center gap-1.5">
                  <input
                    type="text"
                    autoFocus
                    data-settings-inline-edit="true"
                    value={editingText}
                    aria-label={t('settings.b.memorySettingsPane.editApplicability')}
                    onChange={(e) => setEditingText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitEditField(entry);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingEntryId(null);
                      }
                    }}
                    className={FIELD_INPUT}
                  />
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void commitEditField(entry)}>
                    {t('settings.b.memorySettingsPane.save')}
                  </Button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => startEditField(entry, 'triggerCondition')}
                  className="ml-1 inline-flex items-center gap-1 rounded-[var(--radius-tag)] px-1 py-0.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-text"
                >
                  <span>{entry.triggerCondition || t('settings.b.memorySettingsPane.appliesGenerallyClickToAddACondition')}</span>
                  <Pencil className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />
                </button>
              )}
            </div>

            {entry.body && entry.body !== entry.summary ? (
              <div className="whitespace-pre-wrap break-words rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2.5 py-2">
                {entry.body}
              </div>
            ) : null}

            {entry.tags.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.tags')}</span>
                {entry.tags.map((tag) => (
                  <span key={tag} className={BADGE_TAG}>#{tag}</span>
                ))}
              </div>
            ) : null}

            {entry.sourceMissing ? (
              <div className="text-[var(--status-warning)]">{t('settings.b.memorySettingsPane.originalSessionUnavailable')}</div>
            ) : entry.sourceSnippet ? (
              <div>
                <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.sourceExcerpt')}</span>
                <span className="break-words">{entry.sourceSnippet}</span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-3 text-[var(--text-muted)] tabular-nums">
              <span>{entry.sourceSessionId ? t('settings.b.memorySettingsPane.extractedFromAConversation') : t('settings.b.memorySettingsPane.enteredManually')}</span>
              <span>{t('settings.b.memorySettingsPane.created')} {formatRelativeTime(entry.createdAt)}</span>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderEpisodeDetail = (entry: MemoryEntry) => {
    const busy = busyId === entry.id;
    const editingSummary = editingEntryId === entry.id && editingField === 'summary';
    const editingEmotion = editingEntryId === entry.id && editingField === 'emotion';
    const intensity = entry.intensity ?? 3;
    return (
      <div className="min-w-0 space-y-3">
        {entryEditor?.mode === 'edit' && entryEditor.id === entry.id ? renderEntryEditor() : null}
        <div className={ISLAND_CARD}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 grow basis-56 space-y-1.5 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{entry.title}</span>
                <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entry.layer]}</span>
                <span className={BADGE_TAG}>{scopeLabelOf(entry)}</span>
                {entry.occurredOn ? <span className={`${BADGE_TAG} tabular-nums`}>{entry.occurredOn}</span> : null}
                <span className={BADGE_TAG}>
                  {entry.emotion ? t('settings.b.memorySettingsPane.emotion', { p1: entry.emotion }) : t('settings.b.memorySettingsPane.noEmotionListed')}
                </span>
                <span className={`${BADGE_TAG} tabular-nums`}>
                  {t('settings.b.memorySettingsPane.intensity')} {intensity}/5
                </span>
              </div>
              {editingSummary ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    autoFocus
                    data-settings-inline-edit="true"
                    value={editingText}
                    aria-label={t('settings.b.memorySettingsPane.edit', { p1: entry.title })}
                    onChange={(e) => setEditingText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitEditField(entry);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingEntryId(null);
                      }
                    }}
                    className={FIELD_INPUT}
                  />
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void commitEditField(entry)}>
                    {t('settings.b.memorySettingsPane.save')}
                  </Button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => startEditField(entry, 'summary')}
                  title={t('settings.b.memorySettingsPane.clickToEditEnterToSaveEsc')}
                  className="block w-full cursor-text break-words rounded-[var(--radius-tag)] px-1 py-0.5 text-left text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {entry.summary}
                </button>
              )}
              {entry.quoteAnchor ? (
                <div className="border-l-2 border-[var(--border-strong)] pl-2 text-[length:var(--fs-xs)] text-[var(--text-muted)] break-words">
                  “{entry.quoteAnchor}”
                </div>
              ) : null}
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
                onClick={() => startEntryEdit(entry)}
              >
                {t('settings.b.memorySettingsPane.editEntry')}
              </Button>
              <EntryActions key={JSON.stringify([effectiveProjectId, entry.id])} entry={entry} projectId={effectiveProjectId}
                editor={editorFor(effectiveProjectId, entry.id)}
                local={localFor(entry.id)} localState={localState}
                onLocal={updateLocal} busy={busy} revoke={ids => handleRevokeSingle(entry, ids)} />
            </div>
          </div>

          <div className="mt-2.5 space-y-2.5 border-t border-[var(--border-hairline)] pt-2.5 text-[length:var(--fs-xs)]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.emotion2')}</span>
                {editingEmotion ? (
                  <span className="inline-flex items-center gap-1.5">
                    <input
                      type="text"
                      autoFocus
                      data-settings-inline-edit="true"
                      value={editingText}
                      aria-label={t('settings.b.memorySettingsPane.editEmotion')}
                      onChange={(e) => setEditingText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitEditField(entry);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingEntryId(null);
                        }
                      }}
                      className="min-h-[28px] w-[140px] rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[length:var(--fs-xs)]"
                    />
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void commitEditField(entry)}>
                      {t('settings.b.memorySettingsPane.save')}
                    </Button>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => startEditField(entry, 'emotion')}
                    className="inline-flex items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[var(--text-primary)] cursor-pointer hover:border-[var(--border-strong)]"
                  >
                    <span>{entry.emotion || t('settings.b.memorySettingsPane.clickToAdd')}</span>
                    <Pencil className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5" role="group" aria-label={t('settings.b.memorySettingsPane.emotionIntensity')}>
                <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.intensity2')}</span>
                {[1, 2, 3, 4, 5].map((lv) => (
                  <Button
                    key={lv}
                    size="sm"
                    variant={intensity === lv ? 'primary' : 'secondary'}
                    disabled={busy}
                    onClick={() => void handleUpdateIntensity(entry, lv)}
                  >
                    {lv}
                  </Button>
                ))}
              </div>
            </div>

            {entry.tags.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.tags')}</span>
                {entry.tags.map((tag) => (
                  <span key={tag} className={BADGE_TAG}>#{tag}</span>
                ))}
              </div>
            ) : null}

            {entry.sourceMissing ? (
              <div className="text-[var(--status-warning)]">{t('settings.b.memorySettingsPane.originalSessionUnavailable')}</div>
            ) : entry.sourceSnippet ? (
              <div className="text-[var(--text-secondary)]">
                <span className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.sourceExcerpt')}</span>
                {entry.sourceSnippet}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  const batchRevokeDialog = (
    <ModalDialog
      open={batchRevokeConfirmOpen}
      onOpenChange={(open) => { if (!open && !batchRevoking) setBatchRevokeConfirmOpen(false); }}
      title={t('settings.b.memorySettingsPane.batchRevokeTitle', { count: visibleBatchSelectedIds.length })}
      description={t('settings.b.memorySettingsPane.batchRevokeDescription')}
      footer={
        <>
          <Button size="sm" variant="ghost" disabled={batchRevoking} onClick={() => setBatchRevokeConfirmOpen(false)}>
            {t('settings.b.memorySettingsPane.cancel')}
          </Button>
          <Button size="sm" variant="danger" loading={batchRevoking} onClick={() => void handleBatchRevokeSelected()}>
            {t('settings.b.memorySettingsPane.batchRevokeConfirm')}
          </Button>
        </>
      }
    >
      {null}
    </ModalDialog>
  );

  const revokedCount = statusSnapshot?.revokedCount ?? revokedResult.total;
  const mergedCount = statusSnapshot?.supersededCount ?? supersededResult.total;

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.b.memorySettingsPane.memory')}</h2>
      </div>

      {(statusSnapshot?.memoryProtectionUnavailable || locals === null) && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-base)] text-[var(--text-primary)]">
          <span className="min-w-0 flex-1 basis-64">{statusSnapshot?.memoryProtectionUnavailable
            ? t('settings.b.memorySettingsPane.protectionUnavailable')
            : t('settings.b.memorySettingsPane.overrideReadFailed')}</span>
          <Button size="sm" variant="secondary" onClick={() => {
            updateLocal();
            void refreshStatus();
          }}>{t('settings.b.memorySettingsPane.reloadProtection')}</Button>
        </div>
      )}

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]"
        >
          {errorMessage}
        </div>
      ) : null}

      {statusNote ? (
        <div role="status" className="text-[length:var(--fs-xs)] text-[var(--status-success)]">
          {statusNote}
        </div>
      ) : null}

      {!hostAvailable ? (
        <div className={ISLAND_CARD}>
          <div className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {t('settings.b.memorySettingsPane.memorySettingsAreUnavailableInThisVersion')}
          </div>
        </div>
      ) : null}

      {hostAvailable ? (
        <>
          <div
            role="tablist"
            aria-label={t('settings.c.memory.tabs')}
            className="inline-flex flex-wrap items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5"
          >
            {MEMORY_SECTION_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={sectionTab === tab.id}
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

          {/* 范围筛选条收敛至列表型 Tab 内容顶栏（策略与导入页不显示，保证 Tab 栏本身 0px 跳动）。 */}
          <div className="flex flex-wrap items-center gap-2" hidden={sectionTab === 'strategy'}>
            <ProjectScopePicker
              value={scopeSelection}
              onChange={(next) => {
                setScopeSelection(next);
                setFactPage(1);
                setEpisodePage(1);
              }}
              projects={projects}
              activeProjectId={activeProjectId}
              ariaLabel={t('settings.b.memorySettingsPane.filterMemoryByScopeAndProject')}
            />
          </div>

          {/* ============================================================ 从其他 AI 搬家（归入「策略与导入」Tab 内部） */}
          <div hidden={sectionTab !== 'strategy'}>
            <MemoryImportCard
              projects={projects}
              activeProjectId={activeProjectId}
              onImported={() => void refreshAll()}
            />
          </div>

          {/* ============================================================ 复盘自生长（M6-5）：达到门槛的经验建议升格 */}
          <div hidden={sectionTab !== 'strategy'}>
            <MemoryPromotionPanel
              projectId={
                scopeSelection.scope === 'global'
                  ? null
                  : scopeSelection.scope === 'project'
                    ? (scopeSelection.projectId ?? undefined)
                    : undefined
              }
              onOpenHooksSettings={onNavigateSection ? () => onNavigateSection('agents-hooks') : undefined}
            />
          </div>

          {/* ============================================================ 节 1：后台整理与策略 */}
          <div className="space-y-2.5" hidden={sectionTab !== 'strategy'}>
            <div className={SECTION_TITLE}>{t('settings.b.memorySettingsPane.backgroundProcessingAndPolicy')}</div>

            <div className={ISLAND_CARD}>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    {t('settings.b.memorySettingsPane.extractProfilePreferencesAutomatically')}
                  </div>
                  <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {t('settings.b.memorySettingsPane.saveFormsOfAddressPreferencesAndBoundaries')}
                  </div>
                </div>
                <PaneSwitch
                  checked={config.autoExtractProfileEnabled}
                  label={t('settings.b.memorySettingsPane.enableAutomaticProfileExtraction')}
                  onToggle={() =>
                    void handleToggleConfigFlag('autoExtractProfileEnabled', t('settings.b.memorySettingsPane.extractProfilePreferencesAutomatically'))
                  }
                />
              </div>
            </div>

            <div className={ISLAND_CARD}>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                      {t('settings.b.memorySettingsPane.reviewForReusableLessonsAutomatically')}
                    </span>
                    <span className={BADGE_TAG}>{reflectInfo.label}</span>
                  </div>
                  <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] break-words">
                    {reflectInfo.detail}
                  </div>
                </div>
                <PaneSwitch
                  checked={config.autoReflectEnabled}
                  label={t('settings.b.memorySettingsPane.enableAutomaticReviewForReusableLessons')}
                  onToggle={() =>
                    void handleToggleConfigFlag('autoReflectEnabled', t('settings.b.memorySettingsPane.reviewForReusableLessonsAutomatically'))
                  }
                />
              </div>
            </div>

            <div className={ISLAND_CARD}>
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Sparkles className="icon-14 text-[var(--status-ask)] shrink-0" aria-hidden="true" />
                    <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                      {t('settings.b.memorySettingsPane.consolidateMemoriesWhileIdle')}
                    </span>
                    <span className={BADGE_TAG}>{dreamInfo.label}</span>
                  </div>
                  <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {t('settings.b.memorySettingsPane.usesTheModelOnlyWhileIdleAnd')}
                  </div>
                  <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] break-words">
                    {dreamInfo.detail}
                  </div>
                </div>
                <PaneSwitch
                  checked={config.dreamEnabled}
                  label={t('settings.b.memorySettingsPane.enableIdleMemoryConsolidation')}
                  onToggle={() => void handleToggleDream()}
                />
              </div>

              <div className="mt-3 pt-3 border-t border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  <span>{t('settings.b.memorySettingsPane.idleThresholdMinutes')}</span>
                  <input
                    type="number"
                    min={1}
                    max={240}
                    step={5}
                    value={idleInput}
                    aria-label={t('settings.b.memorySettingsPane.idleThresholdForMemoryConsolidationInMinutes')}
                    onChange={(e) => setIdleInput(Number(e.target.value))}
                    onBlur={() => void handleSaveIdleMinutes()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSaveIdleMinutes();
                      }
                    }}
                    className="min-h-[30px] w-[84px] rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[length:var(--fs-xs)] text-[var(--text-primary)] tabular-nums focus:border-[var(--focus-ring)] focus:outline-none"
                  />
                  <Button size="sm" variant="secondary" onClick={() => void handleSaveIdleMinutes()}>
                    {t('settings.b.memorySettingsPane.applyThreshold')}
                  </Button>
                </label>

                <div className="flex items-center gap-2">
                  {dreamRunning ? (
                    <Button
                      size="sm"
                      variant="danger"
                      leftIcon={<Square className="icon-14" aria-hidden="true" />}
                      onClick={() => void handleCancelDream()}
                    >
                      {t('settings.b.memorySettingsPane.stop')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      leftIcon={<Play className="icon-14" aria-hidden="true" />}
                      onClick={() => void handleRunDream()}
                    >
                      {t('settings.b.memorySettingsPane.consolidateNow')}
                    </Button>
                  )}
                </div>
              </div>

              {lastDreamResult ? (
                <div className="mt-2.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)] tabular-nums">
                  {t('settings.b.memorySettingsPane.dreamResult', { status: DREAM_STATUS_LABELS[lastDreamResult.status], count: lastDreamResult.mergedGroups, tokens: formatCompactCount(lastDreamResult.tokensUsed) })}
                </div>
              ) : null}
            </div>
          </div>

          {/* ============================================================ 节 2：会话交接单 */}
          <div className="space-y-2.5" hidden={sectionTab !== 'experience'}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className={SECTION_TITLE}>{t('settings.b.memorySettingsPane.sessionHandoffs')}</div>
              <div className="flex flex-wrap items-center gap-2">
                <div
                  role="group"
                  aria-label={t('settings.b.memorySettingsPane.filterHandoffsByStatus')}
                  className="inline-flex items-center p-0.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)]"
                >
                  {(
                    [
                      { id: 'open', label: t('settings.b.memorySettingsPane.open') },
                      { id: 'all', label: t('settings.b.memorySettingsPane.all') },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={handoffFilter === opt.id}
                      onClick={() => setHandoffFilter(opt.id)}
                      className={[
                        'px-2.5 py-0.5 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] cursor-pointer transition-[background-color,color]',
                        handoffFilter === opt.id
                          ? 'bg-[var(--bg-island)] text-[var(--text-primary)] font-medium shadow-xs'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      ].join(' ')}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!activeSessionId}
                  leftIcon={<Plus className="icon-14" aria-hidden="true" />}
                  onClick={() => {
                    setHandoffError(null);
                    setCreateHandoffOpen(true);
                  }}
                >
                  {t('settings.b.memorySettingsPane.createAHandoffForThisSession')}
                </Button>
              </div>
            </div>

            <ModalDialog
              open={createHandoffOpen}
              onOpenChange={(open) => {
                setCreateHandoffOpen(open);
                if (!open) setHandoffError(null);
              }}
              title={t('settings.b.memorySettingsPane.createAHandoffForThisSession')}
              maxWidthClass="max-w-[560px]"
              footer={
                <>
                  <Button size="sm" variant="ghost" onClick={() => setCreateHandoffOpen(false)}>
                    {t('settings.b.memorySettingsPane.cancel')}
                  </Button>
                  <Button
                    type="submit"
                    form="memory-handoff-form"
                    size="sm"
                    variant="primary"
                    loading={creatingHandoff}
                  >
                    {t('settings.b.memorySettingsPane.createHandoff')}
                  </Button>
                </>
              }
            >
              <form
                id="memory-handoff-form"
                onSubmit={(e) => void handleCreateHandoff(e)}
                className="space-y-2.5"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={handoffDraftTitle}
                    onChange={(e) => setHandoffDraftTitle(e.target.value)}
                    placeholder={t('settings.b.memorySettingsPane.handoffTitleEGFinishLoginState')}
                    aria-label={t('settings.b.memorySettingsPane.handoffTitle')}
                    className={FIELD_INPUT}
                  />
                  <input
                    type="text"
                    value={handoffDraftBaseline}
                    onChange={(e) => setHandoffDraftBaseline(e.target.value)}
                    placeholder={t('settings.b.memorySettingsPane.baselineOptionalEGCommitHashOr')}
                    aria-label={t('settings.b.memorySettingsPane.baseline')}
                    className={FIELD_INPUT}
                  />
                </div>
                <textarea
                  rows={2}
                  value={handoffDraftSummary}
                  onChange={(e) => setHandoffDraftSummary(e.target.value)}
                  placeholder={t('settings.b.memorySettingsPane.summarizeCompletedWorkAndTheCurrentBaseline')}
                  aria-label={t('settings.b.memorySettingsPane.completedWorkSummary')}
                  className={FIELD_TEXTAREA}
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <textarea
                    rows={2}
                    value={handoffDraftNextSteps}
                    onChange={(e) => setHandoffDraftNextSteps(e.target.value)}
                    placeholder={t('settings.b.memorySettingsPane.nextStepsOnePerLineOrComma')}
                    aria-label={t('settings.b.memorySettingsPane.nextSteps')}
                    className={FIELD_TEXTAREA}
                  />
                  <textarea
                    rows={2}
                    value={handoffDraftPitfalls}
                    onChange={(e) => setHandoffDraftPitfalls(e.target.value)}
                    placeholder={t('settings.b.memorySettingsPane.pitfallsOnePerLineOrCommaSeparated')}
                    aria-label={t('settings.b.memorySettingsPane.pitfalls')}
                    className={FIELD_TEXTAREA}
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={handoffDraftFiles}
                    onChange={(e) => setHandoffDraftFiles(e.target.value)}
                    placeholder={t('settings.b.memorySettingsPane.relatedFilesCommaSeparated')}
                    aria-label={t('settings.b.memorySettingsPane.relatedFiles')}
                    className={FIELD_INPUT}
                  />
                  <input
                    type="text"
                    value={handoffDraftBlockers}
                    onChange={(e) => setHandoffDraftBlockers(e.target.value)}
                    placeholder={t('settings.b.memorySettingsPane.blockersOptionalCommaSeparated')}
                    aria-label={t('settings.b.memorySettingsPane.blockers')}
                    className={FIELD_INPUT}
                  />
                </div>
                {handoffError ? (
                  <div
                    role="alert"
                    className="rounded-[var(--radius-control)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]"
                  >
                    {handoffError}
                  </div>
                ) : null}
              </form>
            </ModalDialog>

            {handoffLoading ? (
              <div className={ISLAND_CARD}>
                <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.b.memorySettingsPane.loadingHandoffs')}
                </div>
              </div>
            ) : handoffs.length === 0 ? (
              <div className={ISLAND_CARD}>
                <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {handoffFilter === 'open' ? t('settings.b.memorySettingsPane.noOpenHandoffs') : t('settings.b.memorySettingsPane.noHandoffs')}
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                {handoffs.map((h) => {
                  const expanded = Boolean(expandedIds[h.id]);
                  const busy = busyId === h.id;
                  return (
                    <div key={h.id} className={ISLAND_CARD}>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] break-words">
                              {h.title}
                            </span>
                            <span className={BADGE_TAG}>{HANDOFF_STATE_LABELS[h.state]}</span>
                            {h.projectId && projectMap.get(h.projectId) ? (
                              <span className={BADGE_TAG}>{projectMap.get(h.projectId)}</span>
                            ) : null}
                            {h.commitBaseline ? (
                              <span
                                title={h.commitBaseline}
                                className={`${BADGE_TAG} min-w-0 max-w-full truncate font-[family-name:var(--font-mono)]`}
                              >
                                {h.commitBaseline}
                              </span>
                            ) : null}
                            <span className={BADGE_TAG}>{formatRelativeTime(h.createdAt)}</span>
                          </div>
                          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-words">
                            {h.completedSummary}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-expanded={expanded}
                            leftIcon={
                              <ChevronDown
                                className={[
                                  'icon-14 transition-transform',
                                  expanded ? 'rotate-180' : '',
                                ].join(' ')}
                                aria-hidden="true"
                              />
                            }
                            onClick={() =>
                              setExpandedIds((prev) => ({ ...prev, [h.id]: !prev[h.id] }))
                            }
                          >
                            {t('settings.b.memorySettingsPane.handoffDetails')}
                          </Button>
                          {h.state === 'open' ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void handleDismissHandoff(h.id)}
                            >
                              {t('settings.b.memorySettingsPane.dismiss')}
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {expanded ? (
                        <div className="mt-3 pt-2.5 border-t border-[var(--border-hairline)] space-y-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                          <div>
                            <div className="font-medium text-[var(--text-primary)]">{t('settings.b.memorySettingsPane.completedWorkAndBaseline')}</div>
                            <div className="mt-0.5 break-words">
                              {h.completedSummary}
                              {h.commitBaseline ? t('settings.b.memorySettingsPane.baseline2', { p1: h.commitBaseline }) : ''}
                            </div>
                          </div>
                          <div>
                            <div className="font-medium text-[var(--text-primary)]">{t('settings.b.memorySettingsPane.nextSteps')}</div>
                            {h.nextSteps.length === 0 ? (
                              <div className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.none')}</div>
                            ) : (
                              <ul className="m-0 pl-4 list-disc space-y-0.5">
                                {h.nextSteps.map((step, i) => (
                                  <li key={`${h.id}-next-${i}`}>{step}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                          <div>
                            <div className="font-medium text-[var(--text-primary)]">{t('settings.b.memorySettingsPane.pitfalls')}</div>
                            {h.verifiedPitfalls.length === 0 ? (
                              <div className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.none')}</div>
                            ) : (
                              <ul className="m-0 pl-4 list-disc space-y-0.5">
                                {h.verifiedPitfalls.map((pit, i) => (
                                  <li key={`${h.id}-pit-${i}`}>{pit}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                          <div>
                            <div className="font-medium text-[var(--text-primary)]">{t('settings.b.memorySettingsPane.relatedFiles')}</div>
                            {h.touchedFiles.length === 0 ? (
                              <div className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.none')}</div>
                            ) : (
                              <div className="mt-0.5 flex flex-wrap gap-1">
                                {h.touchedFiles.map((file) => (
                                  <span
                                    key={file}
                                    className={`${BADGE_TAG} font-[family-name:var(--font-mono)]`}
                                  >
                                    {file}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                          <div>
                            <div className="font-medium text-[var(--text-primary)]">{t('settings.b.memorySettingsPane.blockers')}</div>
                            {h.blockers.length === 0 ? (
                              <div className="text-[var(--text-muted)]">{t('settings.b.memorySettingsPane.noCurrentBlockers')}</div>
                            ) : (
                              <ul className="m-0 pl-4 list-disc space-y-0.5 text-[var(--status-warning)]">
                                {h.blockers.map((b, i) => (
                                  <li key={`${h.id}-blk-${i}`}>{b}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

{/* ============================================================ 节 3：事实与经验 */}
          <div className="space-y-2.5" hidden={sectionTab !== 'facts'}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2">
                <span className={SECTION_TITLE}>{t('settings.b.memorySettingsPane.factsAndLessons')}</span>
                {factResult.total > 0 ? (
                  <span className={`${BADGE_TAG} tabular-nums`}>{factResult.total}</span>
                ) : null}
              </div>
            </div>

            <MasterDetailLayout
              listLabel={t('settings.b.memorySettingsPane.factsAndLessons')}
              searchPlaceholder={t('settings.b.memorySettingsPane.searchMemoryEntries')}
              query={searchQuery}
              remoteSearch
              loading={factLoading}
              loadingLabel={t('settings.b.memorySettingsPane.loadingMemoryEntries')}
              detailOpen={entryEditor?.mode === 'create' && entryEditor.layer !== 'episodic'}
              onDetailClose={() => {
                if (entryEditor?.mode === 'create') setEntryEditor(null);
              }}
              onQueryChange={(query) => {
                setSearchQuery(query);
                setFactPage(1);
              }}
              items={factItems}
              selectedId={selectedFactId}
              onSelect={(id) => {
                setSelectedFactId(id);
                if (entryEditor?.mode === 'create') setEntryEditor(null);
              }}
              listWidthClassName="min-[880px]:w-[280px]"
              listHeader={
                <div
                  role="group"
                  aria-label={t('settings.b.memorySettingsPane.filterByMemoryType')}
                  className="flex flex-wrap items-center gap-1 px-1"
                >
                  {MEMORY_FACT_FILTERS.map((opt) => {
                    const active = factLayer === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setFactLayer(opt.id);
                          setFactPage(1);
                        }}
                        className={[
                          'rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[length:var(--fs-count)] cursor-pointer transition-[background-color,color]',
                          active
                            ? 'bg-[var(--bg-island)] font-medium text-[var(--text-primary)] shadow-xs'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        ].join(' ')}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              }
              createAction={{
                label: t('settings.b.memorySettingsPane.newMemoryEntry'),
                onClick: () => startEntryCreate(
                  factLayer === 'playbook'
                    ? 'playbook'
                    : factLayer === 'negative'
                      ? 'negative'
                      : 'fact',
                ),
              }}
              detailHeader={
                <>
                  {renderBatchHeader()}
                  {entryEditor?.mode === 'create' ? renderEntryEditor() : null}
                </>
              }
              renderDetail={(id) => {
                const entry = factResult.items.find((item) => item.id === id);
                return entry ? renderFactDetail(entry) : null;
              }}
              emptyDetail={
                <div className={ISLAND_CARD}>
                  <div className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    <Brain className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
                    <span>{t('settings.b.memorySettingsPane.noMemories')}</span>
                  </div>
                </div>
              }
            />
            <PaginationBar
              model={buildPaginationModel(
                factResult.total,
                factResult.page,
                factResult.pageSize,
              )}
              disabled={factLoading}
              onPageChange={(next) => setFactPage(next)}
            />
          </div>

{/* ============================================================ 节 4：情感与共同经历 */}
          <div className="space-y-2.5" hidden={sectionTab !== 'experience'}>
            <div className="inline-flex items-center gap-2">
              <span className={SECTION_TITLE}>{t('settings.b.memorySettingsPane.emotionsAndSharedExperiences')}</span>
              {episodeResult.total > 0 ? (
                <span className={`${BADGE_TAG} tabular-nums`}>{episodeResult.total}</span>
              ) : null}
            </div>
            <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.memorySettingsPane.usedSparinglyInCasualConversationOrWhen')}
            </div>

            <MasterDetailLayout
              listLabel={t('settings.b.memorySettingsPane.emotionsAndSharedExperiences')}
              searchPlaceholder={t('settings.b.memorySettingsPane.searchMemoryEntries')}
              query={searchQuery}
              remoteSearch
              loading={episodeLoading}
              loadingLabel={t('settings.b.memorySettingsPane.loadingExperiences')}
              detailOpen={entryEditor?.mode === 'create' && entryEditor.layer === 'episodic'}
              onDetailClose={() => {
                if (entryEditor?.mode === 'create') setEntryEditor(null);
              }}
              onQueryChange={(query) => {
                setSearchQuery(query);
                setEpisodePage(1);
              }}
              items={episodeItems}
              selectedId={selectedEpisodeId}
              onSelect={(id) => {
                setSelectedEpisodeId(id);
                if (entryEditor?.mode === 'create') setEntryEditor(null);
              }}
              listWidthClassName="min-[880px]:w-[280px]"
              createAction={{
                label: t('settings.b.memorySettingsPane.newMemoryEntry'),
                onClick: () => startEntryCreate('episodic'),
              }}
              detailHeader={
                <>
                  {renderBatchHeader()}
                  {entryEditor?.mode === 'create' ? renderEntryEditor() : null}
                </>
              }
              renderDetail={(id) => {
                const entry = episodeResult.items.find((item) => item.id === id);
                return entry ? renderEpisodeDetail(entry) : null;
              }}
              emptyDetail={
                <div className={ISLAND_CARD}>
                  <div className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                    {t('settings.b.memorySettingsPane.noExperiences')}
                  </div>
                </div>
              }
            />
            <PaginationBar
              model={buildPaginationModel(
                episodeResult.total,
                episodeResult.page,
                episodeResult.pageSize,
              )}
              disabled={episodeLoading}
              onPageChange={(next) => setEpisodePage(next)}
            />
          </div>

          {/* ============================================================ 节 5：已撤回与归并历史（默认折叠回收站） */}
          <div className="space-y-2.5" hidden={sectionTab !== 'trash'}>
            <button
              type="button"
              aria-expanded={trashExpanded}
              onClick={() => setTrashExpanded((v) => !v)}
              className={`${ISLAND_CARD} w-full flex items-center justify-between gap-3 text-left cursor-pointer hover:border-[var(--border-strong)]`}
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <History className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                  {t('settings.b.memorySettingsPane.withdrawalAndMergeHistory')}
                </span>
                <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)] tabular-nums">
                  {t('settings.b.memorySettingsPane.historyCounts', { revoked: revokedCount, merged: mergedCount })}
                </span>
              </div>
              <ChevronDown
                className={[
                  'icon-14 text-[var(--text-muted)] shrink-0 transition-transform',
                  trashExpanded ? 'rotate-180' : '',
                ].join(' ')}
                aria-hidden="true"
              />
            </button>

            {trashExpanded ? (
              <div className="space-y-4 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 min-w-[180px]">
                    <Search
                      className="icon-14 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      value={revokedQuery}
                      onChange={(e) => {
                        setRevokedQuery(e.target.value);
                        setRevokedPage(1);
                      }}
                      placeholder={t('settings.b.memorySettingsPane.searchWithdrawnEntries')}
                      aria-label={t('settings.b.memorySettingsPane.searchWithdrawnEntries2')}
                      className={`${FIELD_INPUT} pl-8`}
                    />
                  </div>
                </div>

                <div className={`${ISLAND_CARD} flex flex-wrap items-center gap-2`}>
                  <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
                    {t('settings.b.memorySettingsPane.withdrawAllFromASourceSession')}
                  </span>
                  <DropdownMenu
                    align="start"
                    trigger={
                      <button
                        type="button"
                        aria-label={t('settings.b.memorySettingsPane.withdrawMemoriesBySourceSession')}
                        className="inline-flex items-center justify-between gap-2 min-w-[200px] max-w-[320px] min-h-[30px] px-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer hover:border-[var(--border-strong)] focus:border-[var(--focus-ring)] focus:outline-none"
                      >
                        <span className="truncate">
                          {batchSessionId ? sessionOptionOf(batchSessionId).title : t('settings.b.memorySettingsPane.chooseSourceSession')}
                        </span>
                        <ChevronDown
                          className="icon-14 shrink-0 text-[var(--text-muted)]"
                          aria-hidden="true"
                        />
                      </button>
                    }
                  >
                    <DropdownGroupLabel>{t('settings.b.memorySettingsPane.sourceSession')}</DropdownGroupLabel>
                    {sessionCandidates.length === 0 ? (
                      <DropdownItem title={t('settings.b.memorySettingsPane.noSourceSessionsAvailable')} disabled onSelect={() => undefined} />
                    ) : (
                      sessionCandidates.map((sid) => {
                        const option = sessionOptionOf(sid);
                        return (
                          <DropdownItem
                            key={sid}
                            title={option.title}
                            subtitle={option.subtitle}
                            selected={batchSessionId === sid}
                            onSelect={() => {
                              setBatchSessionId(sid);
                              setBatchError(null);
                            }}
                          />
                        );
                      })
                    )}
                    <DropdownSeparator />
                    <DropdownItem
                      title={t('settings.b.memorySettingsPane.clearSelection')}
                      disabled={!batchSessionId}
                      onSelect={() => {
                        setBatchSessionId('');
                        setBatchError(null);
                      }}
                    />
                  </DropdownMenu>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={!batchSessionId}
                    leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                    onClick={requestBatchRevoke}
                  >
                    {t('settings.b.memorySettingsPane.withdrawAll')}
                  </Button>
                </div>

                <ModalDialog
                  open={batchConfirmOpen}
                  onOpenChange={(open) => {
                    setBatchConfirmOpen(open);
                    if (!open) setBatchError(null);
                  }}
                  title={t('settings.b.memorySettingsPane.confirmWithdrawalBySourceSession')}
                  footer={
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setBatchConfirmOpen(false)}
                      >
                        {t('settings.b.memorySettingsPane.cancel')}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        loading={batchRevoking}
                        onClick={() => void handleBatchRevokeBySession()}
                      >
                        {t('settings.b.memorySettingsPane.confirmWithdrawal')}
                      </Button>
                    </>
                  }
                >
                  <div className="space-y-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                    {batchSessionId ? (
                      <>
                        <p className="m-0">
                          {t('settings.b.memorySettingsPane.withdrawSessionDescription', { session: sessionOptionOf(batchSessionId).title })}
                        </p>
                        <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                          {sessionOptionOf(batchSessionId).subtitle}
                        </p>
                      </>
                    ) : null}
                    {batchError ? (
                      <div
                        role="alert"
                        className="rounded-[var(--radius-control)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]"
                      >
                        {batchError}
                      </div>
                    ) : null}
                  </div>
                </ModalDialog>

                <div className="space-y-2.5">
                  <div className={SECTION_TITLE}>{t('settings.b.memorySettingsPane.withdrawnEntries')}</div>
                  {trashLoading && revokedResult.items.length === 0 ? (
                    <div className={ISLAND_CARD}>
                      <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                        {t('settings.b.memorySettingsPane.loadingWithdrawnEntries')}
                      </div>
                    </div>
                  ) : revokedResult.items.length === 0 ? (
                    <div className={ISLAND_CARD}>
                      <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                        {t('settings.b.memorySettingsPane.noWithdrawnEntries')}
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {revokedResult.items.map((entry) => {
                        const busy = busyId === entry.id;
                        const blockReason = restoreBlocks[entry.id];
                        return (
                          <div key={entry.id} className={ISLAND_CARD}>
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                                    {entry.title}
                                  </span>
                                  <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entry.layer]}</span>
                                  {entry.revokedAt ? (
                                    <span className={BADGE_TAG}>
                                      {t('settings.b.memorySettingsPane.withdrawn2')} {formatRelativeTime(entry.revokedAt)}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-words">
                                  {entry.summary}
                                </div>
                                {formatRevokeReasonText(entry.revokedReason) ? (
                                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                                    {t('settings.b.memorySettingsPane.reason')}{formatRevokeReasonText(entry.revokedReason)}
                                  </div>
                                ) : null}
                                {blockReason ? (
                                  <div
                                    role="alert"
                                    className="mt-1 rounded-[var(--radius-control)] border border-[var(--status-warning)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--status-warning)]"
                                  >
                                    {blockReason}
                                  </div>
                                ) : null}
                              </div>

                              <RestoreAction key={entry.id} id={entry.id} busy={busy}
                                restore={ids => handleRestoreEntry(entry, false, ids)} />
                            </div>
                          </div>
                        );
                      })}

                      <PaginationBar
                        model={buildPaginationModel(
                          revokedResult.total,
                          revokedResult.page,
                          revokedResult.pageSize,
                        )}
                        disabled={trashLoading}
                        onPageChange={(next) => setRevokedPage(next)}
                      />
                    </div>
                  )}
                </div>

                <div className="space-y-2.5">
                  <div className="inline-flex items-center gap-1.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                    <GitMerge className="icon-14" aria-hidden="true" />
                    <span>{t('settings.b.memorySettingsPane.mergeHistoryAndRestoration')}</span>
                  </div>

                  {supersededResult.items.length === 0 ? (
                    <div className={ISLAND_CARD}>
                      <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                        {t('settings.b.memorySettingsPane.noMerges')}
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {supersededResult.items.map((entry) => {
                        const busy = busyId === entry.id;
                        const relatedJournal = dreamJournal.find(
                          (j) =>
                            j.relatedIds.includes(entry.id) ||
                            j.targetIds.includes(entry.supersededById ?? ''),
                        );
                        return (
                          <div key={entry.id} className={ISLAND_CARD}>
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                                    {entry.title}
                                  </span>
                                  <span className={BADGE_TAG}>{MEMORY_LAYER_LABELS[entry.layer]}</span>
                                  <span className={BADGE_TAG}>{t('settings.b.memorySettingsPane.replacedByAMerge')}</span>
                                  {entry.supersededById ? (
                                    <span className={BADGE_TAG}>{t('settings.b.memorySettingsPane.mergedIntoANewerEntry')}</span>
                                  ) : null}
                                </div>
                                <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-words">
                                  {entry.summary}
                                </div>
                                {relatedJournal ? (
                                  <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                                    {relatedJournal.summary} · {formatRelativeTime(relatedJournal.createdAt)}
                                  </div>
                                ) : null}
                              </div>

                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                                onClick={() => void handleRestoreEntry(entry, true)}
                              >
                                {t('settings.b.memorySettingsPane.restoreVersionBeforeMerge')}
                              </Button>
                            </div>
                          </div>
                        );
                      })}

                      <PaginationBar
                        model={buildPaginationModel(
                          supersededResult.total,
                          supersededResult.page,
                          supersededResult.pageSize,
                        )}
                        disabled={trashLoading}
                        onPageChange={(next) => setMergePage(next)}
                      />
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {batchRevokeDialog}
    </section>
  );
};

/** 事实与经验分页查询：仅「当前项目」筛选才传 projectId，「全部范围」不传 null。 */
export function buildMemoryFactsQuery(opts: {
  factLayer: MemoryFactLayerFilter;
  factScope: MemoryScopeFilter;
  activeProjectId: string | null;
  factQuery: string;
  factPage: number;
}): {
  layer: MemoryFactLayerFilter;
  status: 'active';
  scope: MemoryScopeFilter;
  projectId?: string | null;
  query?: string;
  page: number;
  pageSize: number;
} {
  return {
    layer: opts.factLayer,
    status: 'active',
    scope: opts.factScope,
    ...(opts.factScope === 'project' ? { projectId: opts.activeProjectId } : {}),
    query: opts.factQuery.trim() || undefined,
    page: opts.factPage,
    pageSize: MEMORY_PAGE_SIZE,
  };
}

/** 情感与经历分页查询：仅「当前项目」筛选才传 projectId。 */
export function buildMemoryEpisodesQuery(opts: {
  episodeScope: MemoryScopeFilter;
  activeProjectId: string | null;
  episodeQuery: string;
  episodePage: number;
}): {
  layer: 'episode';
  status: 'active';
  scope: MemoryScopeFilter;
  projectId?: string | null;
  query?: string;
  page: number;
  pageSize: number;
} {
  return {
    layer: 'episode',
    status: 'active',
    scope: opts.episodeScope,
    ...(opts.episodeScope === 'project' ? { projectId: opts.activeProjectId } : {}),
    query: opts.episodeQuery.trim() || undefined,
    page: opts.episodePage,
    pageSize: MEMORY_PAGE_SIZE,
  };
}

/** 设置页交接单查询：展示全工作区交接单，不按 activeProjectId=null 拦截项目交接单。 */
export function buildMemoryHandoffsQuery(opts: {
  handoffFilter: HandoffState | 'all';
}): { state: HandoffState | 'all' } {
  return { state: opts.handoffFilter };
}

/** 设置页梦境归并记录查询：跨全局与项目展示被取代版本链。 */
export function buildMemorySupersededQuery(opts: {
  mergePage: number;
}): {
  status: 'superseded';
  page: number;
  pageSize: number;
} {
  return {
    status: 'superseded',
    page: opts.mergePage,
    pageSize: MEMORY_PAGE_SIZE,
  };
}

/** 设置页回收站查询：跨全局与项目展示所有已撤回记忆条目。 */
export function buildMemoryRevokedQuery(opts: {
  revokedQuery: string;
  revokedPage: number;
}): {
  status: 'revoked';
  query?: string;
  page: number;
  pageSize: number;
} {
  return {
    status: 'revoked',
    query: opts.revokedQuery.trim() || undefined,
    page: opts.revokedPage,
    pageSize: MEMORY_PAGE_SIZE,
  };
}
