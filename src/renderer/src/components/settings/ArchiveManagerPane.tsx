import { useI18n } from '@renderer/i18n';
import { t, translate } from '@shared/i18n/index.js';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArchiveRestore, ExternalLink, RefreshCw, RotateCcw, Search, Trash2 } from 'lucide-react';
import type { Project, Session } from '@shared/contracts';
import type { DesktopBridge } from '@shared/desktop';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { formatRelativeTime } from '@renderer/utils/format';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';

export type ArchiveTabId = 'archived' | 'deleted';

export interface ArchiveManagerPaneProps {
  projects?: Project[];
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onSessionsChanged?: () => void | Promise<void>;
  /** 以下 props 仅用于 SSR / 单测预注入状态；生产环境默认由宿主桥接实时加载。 */
  initialTab?: ArchiveTabId;
  initialArchivedSessions?: Session[];
  initialDeletedSessions?: Session[];
  initialProjectFilter?: string | null;
  initialQuery?: string;
  initialPermanentDeleteTarget?: Session | null;
  initialConfirmEmptyTrash?: boolean;
  initialError?: unknown;
}

export function filterArchiveSessions(
  sessions: Session[],
  query: string,
  projectFilter: string | null,
): Session[] {
  const q = query.trim().toLowerCase();
  return sessions.filter((session) => {
    if (projectFilter !== null && session.projectId !== projectFilter) {
      return false;
    }
    if (!q) return true;
    if (session.title) return session.title.toLowerCase().includes(q);
    return (['zh-CN', 'en-US'] as const).some((locale) =>
      translate(locale, 'settings.a.archive.untitled').toLowerCase().includes(q),
    );
  });
}

export async function unarchiveSessionEntry(
  bridge: Partial<Pick<DesktopBridge, 'setSessionArchived'>>,
  sessionId: string,
  onSessionsChanged?: () => void | Promise<void>,
): Promise<Session> {
  if (!bridge.setSessionArchived) {
    throw new Error(t('settings.a.archive.unarchiveUnsupported'));
  }
  const updated = await bridge.setSessionArchived({ sessionId, archived: false });
  await onSessionsChanged?.();
  return updated;
}

export async function softDeleteSessionEntry(
  bridge: Partial<Pick<DesktopBridge, 'deleteSession'>>,
  sessionId: string,
  onSessionsChanged?: () => void | Promise<void>,
): Promise<{ deleted: boolean; permanent: boolean }> {
  if (!bridge.deleteSession) {
    throw new Error(t('settings.a.archive.deleteUnsupported'));
  }
  const res = await bridge.deleteSession({ sessionId, permanent: false });
  await onSessionsChanged?.();
  return res;
}

export async function restoreDeletedSessionEntry(
  bridge: Partial<Pick<DesktopBridge, 'restoreSession'>>,
  sessionId: string,
  onSessionsChanged?: () => void | Promise<void>,
): Promise<Session> {
  if (!bridge.restoreSession) {
    throw new Error(t('settings.a.archive.restoreUnsupported'));
  }
  const updated = await bridge.restoreSession({ sessionId });
  await onSessionsChanged?.();
  return updated;
}

export async function permanentlyDeleteSessionEntry(
  bridge: Partial<Pick<DesktopBridge, 'deleteSession'>>,
  sessionId: string,
  onSessionsChanged?: () => void | Promise<void>,
): Promise<{ deleted: boolean; permanent: boolean }> {
  if (!bridge.deleteSession) {
    throw new Error(t('settings.a.archive.permanentDeleteUnsupported'));
  }
  const res = await bridge.deleteSession({ sessionId, permanent: true });
  await onSessionsChanged?.();
  return res;
}

export async function emptyDeletedSessions(
  bridge: Partial<Pick<DesktopBridge, 'batchPurgeSessions'>>,
  deletedSessions: Session[],
  onSessionsChanged?: () => void | Promise<void>,
): Promise<number> {
  if (!bridge.batchPurgeSessions) {
    throw new Error(t('settings.a.archive.emptyTrashUnsupported'));
  }
  const ids = deletedSessions.map((session) => session.id);
  const removed = await batchPurgeDeletedSessions(bridge, ids, onSessionsChanged);
  return removed.length;
}

const ARCHIVE_BATCH_CHUNK_SIZE = 200;

export async function batchRestoreDeletedSessions(
  bridge: Partial<Pick<DesktopBridge, 'restoreSession' | 'batchRestoreSessions'>>,
  sessionIds: readonly string[],
  onSessionsChanged?: () => void | Promise<void>,
): Promise<string[]> {
  if (!bridge.batchRestoreSessions && !bridge.restoreSession) {
    throw new Error(t('settings.a.archive.restoreUnsupported'));
  }
  const uniqueIds = Array.from(new Set(sessionIds));
  const restoredIds: string[] = [];
  if (bridge.batchRestoreSessions) {
    for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_CHUNK_SIZE);
      const res = await bridge.batchRestoreSessions({ sessionIds: chunk });
      restoredIds.push(...res.updatedIds);
    }
  } else {
    for (const id of uniqueIds) {
      await bridge.restoreSession!({ sessionId: id });
      restoredIds.push(id);
    }
  }
  await onSessionsChanged?.();
  return restoredIds;
}

export async function batchPurgeDeletedSessions(
  bridge: Partial<Pick<DesktopBridge, 'deleteSession' | 'batchPurgeSessions'>>,
  sessionIds: readonly string[],
  onSessionsChanged?: () => void | Promise<void>,
): Promise<string[]> {
  if (!bridge.batchPurgeSessions) {
    throw new Error(t('settings.a.archive.permanentDeleteUnsupported'));
  }
  const uniqueIds = Array.from(new Set(sessionIds));
  const purgedIds: string[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_CHUNK_SIZE);
    const res = await bridge.batchPurgeSessions({ sessionIds: chunk });
    purgedIds.push(...res.updatedIds);
  }
  await onSessionsChanged?.();
  return purgedIds;
}

export async function batchUnarchiveSessions(
  bridge: Partial<Pick<DesktopBridge, 'setSessionArchived' | 'batchSetSessionArchived'>>,
  sessionIds: readonly string[],
  onSessionsChanged?: () => void | Promise<void>,
): Promise<string[]> {
  if (!bridge.batchSetSessionArchived && !bridge.setSessionArchived) {
    throw new Error(t('settings.a.archive.unarchiveUnsupported'));
  }
  const uniqueIds = Array.from(new Set(sessionIds));
  const updatedIds: string[] = [];
  if (bridge.batchSetSessionArchived) {
    for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_CHUNK_SIZE);
      const res = await bridge.batchSetSessionArchived({ sessionIds: chunk, archived: false });
      updatedIds.push(...res.updatedIds);
    }
  } else {
    for (const id of uniqueIds) {
      await bridge.setSessionArchived!({ sessionId: id, archived: false });
      updatedIds.push(id);
    }
  }
  await onSessionsChanged?.();
  return updatedIds;
}

export async function batchSoftDeleteArchivedSessions(
  bridge: Partial<Pick<DesktopBridge, 'deleteSession' | 'batchSoftDeleteSessions'>>,
  sessionIds: readonly string[],
  onSessionsChanged?: () => void | Promise<void>,
): Promise<string[]> {
  if (!bridge.batchSoftDeleteSessions && !bridge.deleteSession) {
    throw new Error(t('settings.a.archive.deleteUnsupported'));
  }
  const uniqueIds = Array.from(new Set(sessionIds));
  const deletedIds: string[] = [];
  if (bridge.batchSoftDeleteSessions) {
    for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_CHUNK_SIZE);
      const res = await bridge.batchSoftDeleteSessions({ sessionIds: chunk });
      deletedIds.push(...res.updatedIds);
    }
  } else {
    for (const id of uniqueIds) {
      const res = await bridge.deleteSession!({ sessionId: id, permanent: false });
      if (res.deleted) deletedIds.push(id);
    }
  }
  await onSessionsChanged?.();
  return deletedIds;
}

export const ArchiveManagerPane: React.FC<ArchiveManagerPaneProps> = ({
  projects: projectsProp,
  onOpenSession,
  onSessionsChanged,
  initialTab = 'archived',
  initialArchivedSessions,
  initialDeletedSessions,
  initialProjectFilter = null,
  initialQuery = '',
  initialPermanentDeleteTarget = null,
  initialConfirmEmptyTrash = false,
  initialError = null,
}) => {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<ArchiveTabId>(initialTab);
  const [projects, setProjects] = useState<Project[]>(projectsProp ?? []);
  const [archivedSessions, setArchivedSessions] = useState<Session[]>(
    initialArchivedSessions ?? [],
  );
  const [deletedSessions, setDeletedSessions] = useState<Session[]>(
    initialDeletedSessions ?? [],
  );
  const [projectFilter, setProjectFilter] = useState<string | null>(initialProjectFilter);
  const [query, setQuery] = useState<string>(initialQuery);
  const [loading, setLoading] = useState<boolean>(
    initialArchivedSessions === undefined || initialDeletedSessions === undefined,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState<boolean>(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmBatchPurge, setConfirmBatchPurge] = useState<boolean>(false);
  const [emptyingTrash, setEmptyingTrash] = useState<boolean>(false);
  const [permanentDeleteTarget, setPermanentDeleteTarget] = useState<Session | null>(
    initialPermanentDeleteTarget,
  );
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState<boolean>(initialConfirmEmptyTrash);
  const [error, setError] = useState<unknown>(initialError);

  useEffect(() => {
    if (projectsProp) {
      setProjects(projectsProp);
    }
  }, [projectsProp]);

  const loadData = useCallback(async (targetProjectId: string | null) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.listArchivedSessions || !bridge?.listDeletedSessions) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [archived, deleted, projectList] = await Promise.all([
        bridge.listArchivedSessions(targetProjectId),
        bridge.listDeletedSessions(targetProjectId),
        projectsProp
          ? Promise.resolve(projectsProp)
          : bridge.listProjects
            ? bridge.listProjects()
            : Promise.resolve([]),
      ]);
      setArchivedSessions(archived);
      setDeletedSessions(deleted);
      if (!projectsProp) {
        setProjects(projectList);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [projectsProp]);

  useEffect(() => {
    if (initialArchivedSessions !== undefined && initialDeletedSessions !== undefined) {
      return;
    }
    void loadData(projectFilter);
  }, [initialArchivedSessions, initialDeletedSessions, loadData, projectFilter]);

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const filteredArchived = useMemo(
    () => filterArchiveSessions(archivedSessions, query, projectFilter),
    [archivedSessions, query, projectFilter],
  );

  const filteredDeleted = useMemo(
    () => filterArchiveSessions(deletedSessions, query, projectFilter),
    [deletedSessions, query, projectFilter],
  );

  const handleUnarchive = async (sessionId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setBusyId(sessionId);
    setError(null);
    try {
      await unarchiveSessionEntry(bridge, sessionId, onSessionsChanged);
      setArchivedSessions((prev) => prev.filter((s) => s.id !== sessionId));
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleMoveToTrash = async (session: Session) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setBusyId(session.id);
    setError(null);
    try {
      await softDeleteSessionEntry(bridge, session.id, onSessionsChanged);
      setArchivedSessions((prev) => prev.filter((s) => s.id !== session.id));
      await loadData(projectFilter);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (sessionId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setBusyId(sessionId);
    setError(null);
    try {
      await restoreDeletedSessionEntry(bridge, sessionId, onSessionsChanged);
      setDeletedSessions((prev) => prev.filter((s) => s.id !== sessionId));
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmPermanentDelete = async () => {
    if (!permanentDeleteTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    const targetId = permanentDeleteTarget.id;
    setBusyId(targetId);
    setError(null);
    try {
      await permanentlyDeleteSessionEntry(bridge, targetId, onSessionsChanged);
      setDeletedSessions((prev) => prev.filter((s) => s.id !== targetId));
      setPermanentDeleteTarget(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmEmptyTrash = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setEmptyingTrash(true);
    setError(null);
    try {
      await emptyDeletedSessions(bridge, filteredDeleted, onSessionsChanged);
      const removedIds = new Set(filteredDeleted.map((s) => s.id));
      setDeletedSessions((prev) => prev.filter((s) => !removedIds.has(s.id)));
      setConfirmEmptyTrash(false);
    } catch (err) {
      setError(err);
    } finally {
      setEmptyingTrash(false);
    }
  };

  const resolveProjectLabel = (projectId: string | null) => {
    if (!projectId) return t('settings.a.archive.unassigned');
    return projectNameMap.get(projectId) ?? t('settings.a.archive.removedProject');
  };

  const errorMessage = error ? formatErrorMessage(error).message : null;
  const activeList = activeTab === 'archived' ? filteredArchived : filteredDeleted;
  const visibleIds = useMemo(() => activeList.map((s) => s.id), [activeList]);
  const selectedVisibleIds = useMemo(
    () => visibleIds.filter((id) => selectedIds.has(id)),
    [visibleIds, selectedIds],
  );
  const allVisibleSelected = visibleIds.length > 0 && selectedVisibleIds.length === visibleIds.length;

  useEffect(() => {
    setSelectedIds(new Set());
  }, [activeTab, projectFilter]);

  const toggleSelect = (sessionId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setSelectedIds(allVisibleSelected ? new Set() : new Set(visibleIds));
  };

  const handleBatchUnarchive = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge || selectedVisibleIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    try {
      const updated = await batchUnarchiveSessions(bridge, selectedVisibleIds, onSessionsChanged);
      const updatedSet = new Set(updated);
      setArchivedSessions((prev) => prev.filter((s) => !updatedSet.has(s.id)));
      setSelectedIds(new Set());
    } catch (err) {
      setError(err);
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBatchMoveToTrash = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge || selectedVisibleIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    try {
      await batchSoftDeleteArchivedSessions(bridge, selectedVisibleIds, onSessionsChanged);
      setSelectedIds(new Set());
      await loadData(projectFilter);
    } catch (err) {
      setError(err);
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBatchRestore = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge || selectedVisibleIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    try {
      const restored = await batchRestoreDeletedSessions(bridge, selectedVisibleIds, onSessionsChanged);
      const restoredSet = new Set(restored);
      setDeletedSessions((prev) => prev.filter((s) => !restoredSet.has(s.id)));
      setSelectedIds(new Set());
    } catch (err) {
      setError(err);
    } finally {
      setBulkBusy(false);
    }
  };

  const handleConfirmBatchPurge = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge || selectedVisibleIds.length === 0) return;
    setBulkBusy(true);
    setError(null);
    try {
      const purged = await batchPurgeDeletedSessions(bridge, selectedVisibleIds, onSessionsChanged);
      const purgedSet = new Set(purged);
      setDeletedSessions((prev) => prev.filter((s) => !purgedSet.has(s.id)));
      setSelectedIds(new Set());
      setConfirmBatchPurge(false);
    } catch (err) {
      setError(err);
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold text-[var(--text-primary)]">
            {t('settings.a.nav.data-archive')}
          </h2>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {activeTab === 'deleted' && filteredDeleted.length > 0 ? (
            <Button
              size="sm"
              variant="danger"
              leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
              onClick={() => setConfirmEmptyTrash(true)}
              disabled={loading || emptyingTrash}
            >
              {t('settings.a.archive.emptyTrash')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={() => void loadData(projectFilter)}
            disabled={loading}
          >
            {t('settings.a.refresh')}
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <ErrorBanner
          error={errorMessage}
          onDismiss={() => setError(null)}
        />
      ) : null}

      <div
        role="tablist"
        aria-label={t('settings.a.archive.tabs')}
        className="inline-flex p-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 gap-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'archived'}
          onClick={() => setActiveTab('archived')}
          className={[
            'px-3 py-1.5 rounded-[var(--radius-control)] text-[length:var(--fs-sm)] font-medium cursor-pointer transition-colors',
            activeTab === 'archived'
              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
          ].join(' ')}
        >
          {t('settings.a.archive.archivedCount', { count: filteredArchived.length })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'deleted'}
          onClick={() => setActiveTab('deleted')}
          className={[
            'px-3 py-1.5 rounded-[var(--radius-control)] text-[length:var(--fs-sm)] font-medium cursor-pointer transition-colors',
            activeTab === 'deleted'
              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
          ].join(' ')}
        >
          {t('settings.a.archive.trashCount', { count: filteredDeleted.length })}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <SelectMenu
          ariaLabel={t('settings.a.archive.filterProject')}
          className="min-w-[160px] w-auto!"
          value={projectFilter ?? ''}
          options={[
            { value: '', label: t('settings.a.archive.allProjects') },
            ...projects.map((p) => ({ value: p.id, label: p.name })),
          ]}
          onValueChange={(val) => {
            setProjectFilter(val === '' ? null : val);
          }}
        />

        <div className="relative flex-1 min-w-[200px]">
          <Search
            className="icon-14 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('settings.a.archive.searchPlaceholder')}
            aria-label={t('settings.a.archive.search')}
            className="w-full pl-9 pr-3 py-2 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>
      </div>

      {loading ? (
        <div className="p-6 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
          {t('settings.a.archive.loading')}
        </div>
      ) : activeList.length === 0 ? (
        <div className="p-6 rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)]/30 text-center space-y-1.5">
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">
            {query.trim() ? t('settings.a.archive.noMatches') : activeTab === 'archived' ? t('settings.a.archive.noArchived') : t('settings.a.archive.trashEmpty')}
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div
            data-testid="archive-bulk-toolbar"
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70"
          >
            <label className="inline-flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                data-testid="archive-bulk-select-all"
                checked={allVisibleSelected}
                disabled={bulkBusy || emptyingTrash}
                onChange={toggleSelectAllVisible}
                className="rounded accent-[var(--accent)] cursor-pointer"
              />
              <span>
                {allVisibleSelected
                  ? t('settings.a.archive.clearSelection')
                  : t('settings.a.archive.selectAll')}
              </span>
              {selectedVisibleIds.length > 0 ? (
                <span className="font-medium text-[var(--text-primary)]" data-testid="archive-bulk-count">
                  {t('settings.a.archive.selectedCount', { count: selectedVisibleIds.length })}
                </span>
              ) : null}
            </label>
            {selectedVisibleIds.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {activeTab === 'archived' ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="archive-bulk-unarchive"
                      leftIcon={<ArchiveRestore className="icon-14" aria-hidden="true" />}
                      loading={bulkBusy}
                      disabled={bulkBusy}
                      onClick={() => void handleBatchUnarchive()}
                    >
                      {t('settings.a.archive.batchUnarchive', { count: selectedVisibleIds.length })}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost-danger"
                      data-testid="archive-bulk-move-trash"
                      leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                      disabled={bulkBusy}
                      onClick={() => void handleBatchMoveToTrash()}
                    >
                      {t('settings.a.archive.batchMoveToTrash', { count: selectedVisibleIds.length })}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="archive-bulk-restore"
                      leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                      loading={bulkBusy}
                      disabled={bulkBusy || emptyingTrash}
                      onClick={() => void handleBatchRestore()}
                    >
                      {t('settings.a.archive.batchRestore', { count: selectedVisibleIds.length })}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost-danger"
                      data-testid="archive-bulk-purge"
                      leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                      disabled={bulkBusy || emptyingTrash}
                      onClick={() => setConfirmBatchPurge(true)}
                    >
                      {t('settings.a.archive.batchPermanentDelete', { count: selectedVisibleIds.length })}
                    </Button>
                  </>
                )}
              </div>
            ) : null}
          </div>

          <ul className="@container/archive-list m-0 p-0 list-none space-y-2">
          {activeList.map((session) => {
            const isBusy = busyId === session.id || bulkBusy;
            const isSelected = selectedIds.has(session.id);
            const title = session.title || t('settings.a.archive.untitled');
            const projectLabel = resolveProjectLabel(session.projectId);
            const timeLabel =
              activeTab === 'archived'
                ? t('settings.a.archive.archivedAt', { time: formatRelativeTime(session.archivedAt) })
                : t('settings.a.archive.deletedAt', { time: formatRelativeTime(session.deletedAt) });
            const rawTimestamp =
              activeTab === 'archived' ? session.archivedAt : session.deletedAt;

            return (
              <li
                key={session.id}
                className="grid min-w-0 grid-cols-1 items-center gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 p-3.5 @min-[36rem]/archive-list:grid-cols-[minmax(0,1fr)_22rem]"
              >
                <div className="min-w-0 flex-1 flex items-start gap-2.5">
                  <input
                    type="checkbox"
                    aria-label={t('settings.a.archive.selectSession', { title })}
                    data-testid={`archive-select-${session.id}`}
                    checked={isSelected}
                    disabled={isBusy}
                    onChange={() => toggleSelect(session.id)}
                    className="mt-1 shrink-0 rounded accent-[var(--accent)] cursor-pointer"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
                      {title}
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      <span className="px-1.5 py-0.5 rounded-[var(--radius-tag)] bg-[var(--bg-elevated)] border border-[var(--border-hairline)] text-[var(--text-secondary)]">
                        {projectLabel}
                      </span>
                      <span className="tabular-nums" title={rawTimestamp ?? undefined}>{timeLabel}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 @min-[36rem]/archive-list:grid @min-[36rem]/archive-list:grid-cols-[7.5rem_5rem_minmax(0,1fr)]">
                  {activeTab === 'archived' ? (
                    <>
                      <Button
                        size="sm"
                        variant="slate"
                        leftIcon={<ArchiveRestore className="icon-14" aria-hidden="true" />}
                        disabled={isBusy}
                        onClick={() => void handleUnarchive(session.id)}
                      >
                        {t('settings.a.archive.unarchive')}
                      </Button>
                      {onOpenSession ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                          disabled={isBusy}
                          onClick={() => void onOpenSession(session.id)}
                        >
                          {t('settings.a.archive.open')}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost-danger"
                        className="col-start-3 justify-self-start"
                        leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                        disabled={isBusy}
                        onClick={() => void handleMoveToTrash(session)}
                      >
                        {t('settings.a.archive.moveToTrash')}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant="slate"
                        leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                        disabled={isBusy}
                        onClick={() => void handleRestore(session.id)}
                      >
                        {t('settings.a.archive.restore')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-danger"
                        className="col-start-3 justify-self-start"
                        leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                        disabled={isBusy}
                        onClick={() => setPermanentDeleteTarget(session)}
                      >
                        {t('settings.a.archive.permanentDelete')}
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
          </ul>
        </div>
      )}

      <ModalDialog
        open={permanentDeleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPermanentDeleteTarget(null);
        }}
        title={
          permanentDeleteTarget
            ? t('settings.a.archive.deleteNamed', { title: permanentDeleteTarget.title || t('settings.a.archive.untitled') })
            : t('settings.a.archive.deleteTitle')
        }
        description={t('settings.a.archive.deleteDescription')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setPermanentDeleteTarget(null)}
              disabled={permanentDeleteTarget !== null && busyId === permanentDeleteTarget.id}
            >
              {t('settings.a.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleConfirmPermanentDelete()}
              loading={permanentDeleteTarget !== null && busyId === permanentDeleteTarget.id}
            >
              {t('settings.a.archive.deleteConfirm')}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.a.archive.deleteHint')}
        </p>
      </ModalDialog>

      <ModalDialog
        open={confirmEmptyTrash}
        onOpenChange={(open) => {
          if (!open) setConfirmEmptyTrash(false);
        }}
        title={t('settings.a.archive.emptyTrashTitle', { count: filteredDeleted.length })}
        description={t('settings.a.archive.emptyTrashDescription')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setConfirmEmptyTrash(false)}
              disabled={emptyingTrash}
            >
              {t('settings.a.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleConfirmEmptyTrash()}
              loading={emptyingTrash}
            >
              {t('settings.a.archive.emptyTrashConfirm')}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.a.archive.emptyTrashHint')}
        </p>
      </ModalDialog>
      <ModalDialog
        open={confirmBatchPurge}
        onOpenChange={(open) => {
          if (!open) setConfirmBatchPurge(false);
        }}
        title={t('settings.a.archive.batchPurgeTitle', { count: selectedVisibleIds.length })}
        description={t('settings.a.archive.batchPurgeDescription')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setConfirmBatchPurge(false)}
              disabled={bulkBusy}
            >
              {t('settings.a.cancel')}
            </Button>
            <Button
              variant="primary"
              data-testid="archive-bulk-purge-confirm"
              onClick={() => void handleConfirmBatchPurge()}
              loading={bulkBusy}
            >
              {t('settings.a.archive.batchPurgeConfirm', { count: selectedVisibleIds.length })}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.a.archive.batchPurgeHint')}
        </p>
      </ModalDialog>
    </section>
  );
};
