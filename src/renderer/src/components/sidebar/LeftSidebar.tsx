import { useI18n } from '@renderer/i18n';
import { unwrapComposerSearchSnippet } from '@shared/composer-chips';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Copy,
  Layers,
  ListChecks,
  MoreHorizontal,
  Palette,
  Puzzle,
  Search,
  SquarePen,
  StickyNote,
  PanelLeftClose,
  Plus,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BatchSetSessionArchivedResult,
  BatchSoftDeleteSessionsResult,
  Project,
  SearchMessageHit,
  Session,
  SessionSection,
} from '@shared/contracts';
import { BrandIcon } from '@renderer/components/common/BrandIcon';
import { ShortcutKeycaps } from '@renderer/components/common/ShortcutKeycaps';
import { Tooltip, TooltipProvider } from '@renderer/components/ui/Tooltip';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { Chip } from '@renderer/components/ui/Chip';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuTrigger,
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
  DropdownSub,
} from '@renderer/components/ui/DropdownMenu';
import { getBridgeOrNull, pickProjectDirectory } from '@renderer/services/host-bridge';
import type { MainStage } from '@renderer/hooks/useThemeAndWindowSync';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';
import { SessionRow, resolveSourceLabel } from './SessionRow';
import {
  collectQuickArchiveIds,
  collectSelectableIds,
  computeShiftRangeSelection,
  isSessionArchiveBlocked,
} from './session-bulk-archive';
import { moveSession, orderSessions, sessionContainer, type SessionCanvasDrop } from './session-order';
import { useSessionDrag } from './use-session-drag';

/**
 * 会话组织动作（迁移 v14）。
 *
 * 全部由 App 注入而不是侧栏直接调 bridge：确认卡片、Toast、错误处理和
 * 「删掉的正是当前会话」的切换都发生在 App 一层，侧栏只做展示与触发。
 */
export interface SidebarOrgActions {
  renameSession(sessionId: string, title: string): Promise<void>;
  setPinned(sessionId: string, pinned: boolean): Promise<void>;
  setStarred(sessionId: string, starred: boolean): Promise<void>;
  setArchived(sessionId: string, archived: boolean): Promise<void>;
  batchSetArchived?(sessionIds: string[], archived: boolean, skipPinned?: boolean): Promise<BatchSetSessionArchivedResult | null>;
  batchSoftDelete?(sessionIds: string[]): Promise<BatchSoftDeleteSessionsResult | null>;
  moveToSection(sessionId: string, sectionId: string | null): Promise<void>;
  /** 打开删除确认卡片（软删 / 永久删由卡片决定）。 */
  requestDelete(session: Session): void;
  restoreSession(sessionId: string): Promise<void>;
  listArchived(): Promise<Session[]>;
  listDeleted(): Promise<Session[]>;
  /** 全局自建分组（App 持有并随写操作刷新）。 */
  sections: SessionSection[];
  createSection(name: string): Promise<void>;
  renameSection(sectionId: string, name: string): Promise<void>;
  requestDeleteSection(section: SessionSection): void;
  renameProject(projectId: string, name: string): Promise<void>;
  requestRemoveProject(project: Project): void;
  /** 复制文本并给一次性反馈（Toast）。 */
  copy(text: string, label: string): Promise<void>;
}

export interface LeftSidebarProps {
  projects: Project[];
  activeProjectId: string | null;
  sessions: Session[];
  activeSessionId: string | null;
  pendingCountBySession?: ReadonlyMap<string, number>;
  unreadSessionIds?: ReadonlySet<string>;
  mainStage?: MainStage;
  onSelectProject: (projectId: string | null) => void;
  onCreateProject: (name: string, rootPath: string) => Promise<void>;
  onSelectSession: (sessionId: string) => void;
  onNewSession: (projectId?: string | null) => void;
  onCollapse: () => void;
  onOpenSettings: () => void;
  onOpenSchedules?: () => void;
  onOpenPluginMarket?: () => void;
  onOpenScratchpad?: () => void;
  /** 跨会话消息正文搜索（E-13）：命中后切会话并跳到那条消息。 */
  onSearchMessages?: (query: string) => Promise<readonly SearchMessageHit[]>;
  /** 跳到命中的消息（调用方负责切会话与设置跳转目标）。 */
  onJumpToSearchHit?: (hit: SearchMessageHit) => void;
  commandPaletteKey?: string | null;
  onOpenCommandPalette?: (origin: HTMLElement) => void;
  dataDirHint?: string | null;
  isTestMode?: boolean;
  /** 会话组织动作（v14）。 */
  org: SidebarOrgActions;
  /**
   * 独立 Worktree 新建入口（B3-2）：只有异步探测为 Git 仓库的项目才出现。
   * 弹窗只定分支名，副本与会话在首条消息提交时才建。
   */
  gitProjectIds?: readonly string[];
  onNewWorktreeSession?: (project: Project) => void;
  onSessionCanvasDrop?: (sessionId: string, drop: SessionCanvasDrop, point?: { x: number; y: number }) => void;
}

const SESSION_ORDER_KEY = 'jiushililu.ui-prefs/sidebar-session-order';

function readSessionOrder(): Record<string, string[]> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SESSION_ORDER_KEY) ?? '{}');
    if (typeof value !== 'object' || !value) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, ids]) =>
      /^(pinned$|unassigned$|project:|section:)/.test(key) &&
      Array.isArray(ids) && ids.every(id => typeof id === 'string'),
    ));
  } catch {
    return {};
  }
}

const GROUP_LABEL_CLASS =
  'px-1.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)] select-none';

/**
 * 项目与分组的可选花信彩墨小点。
 *
 * 纯装饰、零 Schema：按 `project:<id>` / `section:<id>` 存在 localStorage，
 * 显式清空即删除键。色值刻意压低饱和度，避免在左栏抢走会话标题的注意力。
 */
const SIDEBAR_ACCENTS = [
  { id: 'indigo', hex: '#6f8798', labelKey: 'workbench.sidebarAccentIndigo' },
  { id: 'moss', hex: '#7d9483', labelKey: 'workbench.sidebarAccentMoss' },
  { id: 'rose', hex: '#b08a94', labelKey: 'workbench.sidebarAccentRose' },
  { id: 'amber', hex: '#b39a72', labelKey: 'workbench.sidebarAccentAmber' },
  { id: 'violet', hex: '#9389a8', labelKey: 'workbench.sidebarAccentViolet' },
  { id: 'celadon', hex: '#789a97', labelKey: 'workbench.sidebarAccentCeladon' },
  { id: 'clay', hex: '#a98c7e', labelKey: 'workbench.sidebarAccentClay' },
  { id: 'slate', hex: '#8b8b93', labelKey: 'workbench.sidebarAccentSlate' },
] as const;

type SidebarAccentId = (typeof SIDEBAR_ACCENTS)[number]['id'];
type SidebarAccentScope = 'project' | 'section';

const SIDEBAR_ACCENT_STORAGE_KEY = ['jiushililu', 'sidebar', 'accents', 'v1'].join('.');
const SIDEBAR_ACCENT_IDS = new Set<string>(SIDEBAR_ACCENTS.map((accent) => accent.id));

function sidebarAccentKey(scope: SidebarAccentScope, id: string): string {
  return `${scope}:${id}`;
}

function readSidebarAccents(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(SIDEBAR_ACCENT_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const accents: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && SIDEBAR_ACCENT_IDS.has(value)) accents[key] = value;
    }
    return accents;
  } catch {
    return {};
  }
}

function persistSidebarAccents(accents: Record<string, string>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_ACCENT_STORAGE_KEY, JSON.stringify(accents));
  } catch {
    // 存储不可用时仅当前窗口生效，不阻断列表操作。
  }
}

/** 分区标题行。 */
const SectionHeader: React.FC<{
  label: string;
  count?: number;
  children?: React.ReactNode;
}> = ({ label, count, children }) => {
  return (
    <div className="flex items-center justify-between gap-1 h-[26px] rounded-[var(--radius-tag)] px-1">
      <div className="flex items-baseline gap-1.5 min-w-0">
        <span className={`${GROUP_LABEL_CLASS} min-w-0 truncate`} title={label}>{label}</span>
        {typeof count === 'number' && count > 0 ? (
          <span className="text-[length:var(--fs-count)] text-[var(--text-faint)]">{count}</span>
        ) : null}
      </div>
      {children ? <div className="flex items-center gap-0.5 shrink-0">{children}</div> : null}
    </div>
  );
};

/** 行内文本编辑（分组名 / 项目名共用）：Enter 提交、Esc 取消、失焦提交。 */
const InlineRename: React.FC<{
  value: string;
  maxLength?: number;
  ariaLabel: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
  className?: string;
}> = ({ value, maxLength = 40, ariaLabel, onCommit, onCancel, className = '' }) => {
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const committedRef = useRef(false);
  const finish = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const next = draft.trim();
    if (!next || next === value) onCancel();
    else onCommit(next);
  };
  return (
    <input
      ref={ref}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        // 中文输入法选词时的 Enter/Esc 属于 IME，不是提交/取消。
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          finish();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          committedRef.current = true;
          onCancel();
        }
      }}
      onBlur={finish}
      onClick={(e) => e.stopPropagation()}
      aria-label={ariaLabel}
      maxLength={maxLength}
      className={[
        'min-w-0 px-1 py-0 text-[length:var(--fs-sm)] bg-[var(--bg-elevated)]',
        'border border-[var(--border-strong)] rounded-[var(--radius-tag)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]',
        className,
      ].join(' ')}
    />
  );
};

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  projects,
  activeProjectId,
  sessions,
  activeSessionId, pendingCountBySession, unreadSessionIds,
  mainStage = 'workspace',
  onSelectProject,
  onCreateProject,
  onSelectSession,
  onNewSession,
  onCollapse,
  onOpenSettings,
  onOpenSchedules,
  onOpenPluginMarket,
  onOpenScratchpad,
  onSearchMessages,
  onJumpToSearchHit,
  commandPaletteKey,
  onOpenCommandPalette,
  dataDirHint,
  isTestMode,
  org,
  gitProjectIds,
  onNewWorktreeSession,
  onSessionCanvasDrop,
}) => {
  const { t } = useI18n();
  const privacy = usePrivacyMask();
  const [query, setQuery] = useState('');
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [creatingSection, setCreatingSection] = useState(false);
  const [renamingSectionId, setRenamingSectionId] = useState<string | null>(null);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [sectionMenuOpenId, setSectionMenuOpenId] = useState<string | null>(null);
  const [sidebarAccents, setSidebarAccents] = useState<Record<string, string>>(readSidebarAccents);

  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectPath, setNewProjectPath] = useState('');
  const [projectError, setProjectError] = useState<string | {
    key: 'workbench.sidebarProjectNameRequired' | 'workbench.sidebarProjectPathRequired';
  } | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [pickingDir, setPickingDir] = useState(false);

  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivedSessions, setArchivedSessions] = useState<Session[]>([]);
  const [deletedSessions, setDeletedSessions] = useState<Session[]>([]);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [archiveLoading, setArchiveLoading] = useState(false);

  const [bulkMode, setBulkMode] = useState<'active' | 'archived' | null>(null);
  const [selectedBulkIds, setSelectedBulkIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [shortPickFailed, setShortPickFailed] = useState(false);
  const bulkAnchorIdRef = useRef<string | null>(null);

  const [sessionOrder, setSessionOrder] = useState(readSessionOrder);

  const searchActive = query.trim().length > 0;

  useEffect(() => {
    try { localStorage.setItem(SESSION_ORDER_KEY, JSON.stringify(sessionOrder)); } catch { /* 此次排序仍可在当前窗口使用。 */ }
  }, [sessionOrder]);

  const resetSessionOrder = (container: string) => {
    setSessionOrder(previous => {
      if (!Object.hasOwn(previous, container)) return previous;
      const next = { ...previous };
      delete next[container];
      return next;
    });
  };

  const { drag, start, consumeClick } = useSessionDrag((container, id, target, side) => {
    setSessionOrder(previous => {
      const candidates = sessions.filter(session => sessionContainer(session) === container);
      const order = orderSessions(candidates, previous[container]).map(session => session.id);
      const next = moveSession(order, id, target, side);
      return next ? { ...previous, [container]: next } : previous;
    });
  }, onSessionCanvasDrop);

  const accentIdFor = (scope: SidebarAccentScope, id: string): SidebarAccentId | null => {
    const value = sidebarAccents[sidebarAccentKey(scope, id)];
    return value && SIDEBAR_ACCENT_IDS.has(value) ? value as SidebarAccentId : null;
  };

  const accentHexFor = (scope: SidebarAccentScope, id: string): string | null => {
    const accentId = accentIdFor(scope, id);
    return SIDEBAR_ACCENTS.find((accent) => accent.id === accentId)?.hex ?? null;
  };

  const setAccent = (scope: SidebarAccentScope, id: string, accentId: SidebarAccentId | null) => {
    setSidebarAccents((prev) => {
      const key = sidebarAccentKey(scope, id);
      const next = { ...prev };
      if (accentId) next[key] = accentId;
      else delete next[key];
      persistSidebarAccents(next);
      return next;
    });
  };

  // ---------------------------------------------------------------- 派生分组

  const pinnedSessions = useMemo(
    () => orderSessions(sessions.filter((s) => s.pinnedAt !== null), sessionOrder.pinned),
    [sessions, sessionOrder],
  );

  const sectionGroups = useMemo(() => {
    const bySection = new Map<string, Session[]>();
    for (const s of sessions) {
      if (s.pinnedAt !== null || s.sectionId === null) continue;
      const list = bySection.get(s.sectionId) ?? [];
      list.push(s);
      bySection.set(s.sectionId, list);
    }
    return org.sections.map((section) => ({
      section,
      sessions: orderSessions(bySection.get(section.id) ?? [], sessionOrder[`section:${section.id}`]),
    }));
  }, [sessions, org.sections, sessionOrder]);

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, Session[]>();
    const unassigned: Session[] = [];
    for (const s of sessions) {
      if (s.pinnedAt !== null || s.sectionId !== null) continue;
      if (s.projectId) {
        const list = map.get(s.projectId) ?? [];
        list.push(s);
        map.set(s.projectId, list);
      } else {
        unassigned.push(s);
      }
    }
    for (const [projectId, projectSessions] of map) {
      map.set(projectId, orderSessions(projectSessions, sessionOrder[`project:${projectId}`]));
    }
    return { map, unassigned: orderSessions(unassigned, sessionOrder.unassigned) };
  }, [sessions, sessionOrder]);

  /**
   * 跨会话消息正文搜索（E-13）：与上面的标题过滤并列，单独成段。
   *
   * 为什么不能并进 `searchResults`：那条是本地同步过滤（只看标题与工作区路径），
   * 而正文命中要打库。两者混在一起会让「标题没命中」看起来像「全文也没命中」。
   */
  const [messageHits, setMessageHits] = useState<readonly SearchMessageHit[]>([]);
  const [messageHitsQuery, setMessageHitsQuery] = useState('');
  const [messageSearchLoading, setMessageSearchLoading] = useState(false);
  const [messageSearchFailed, setMessageSearchFailed] = useState(false);
  const searchSeq = useRef(0);
  const trimmedQuery = query.trim();

  useEffect(() => {
    const seq = ++searchSeq.current;
    if (trimmedQuery.length === 0 || !onSearchMessages) {
      setMessageHits([]);
      setMessageHitsQuery('');
      setMessageSearchLoading(false);
      setMessageSearchFailed(false);
      return;
    }
    // 查询词一变就清掉旧命中：防抖窗口里那些结果属于上一个词，
    // 留在屏幕上既误导又可点击，等于把过期正文当成当前搜索结果。
    setMessageHits([]);
    setMessageHitsQuery(trimmedQuery);
    setMessageSearchLoading(true);
    setMessageSearchFailed(false);
    const timer = window.setTimeout(() => {
      void onSearchMessages(trimmedQuery).then(
        (hits: readonly SearchMessageHit[]) => {
          if (seq !== searchSeq.current) return;
          setMessageHits(hits);
          setMessageSearchLoading(false);
          setMessageSearchFailed(false);
        },
        () => {
          if (seq !== searchSeq.current) return;
          setMessageHits([]);
          setMessageSearchLoading(false);
          setMessageSearchFailed(true);
        },
      );
    }, 200);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery, onSearchMessages]);

  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return sessions.filter(
      (s) =>
        (s.title || '').toLowerCase().includes(q) ||
        s.workspaceRoot.toLowerCase().includes(q),
    );
  }, [sessions, query]);

  const messageSearchPending = trimmedQuery.length > 0 && (messageSearchLoading || messageHitsQuery !== trimmedQuery);

  // ---------------------------------------------------------------- 批量选择与一键归档

  const exitBulkMode = useCallback(() => {
    setBulkMode(null);
    setSelectedBulkIds(new Set());
    bulkAnchorIdRef.current = null;
  }, []);

  useEffect(() => {
    if (searchActive && bulkMode === 'archived') exitBulkMode();
  }, [searchActive, bulkMode, exitBulkMode]);

  const bulkScopeSessions = useMemo<readonly Session[]>(() => {
    if (bulkMode === 'archived') return archivedSessions;
    if (bulkMode === 'active') return searchActive ? searchResults : sessions;
    return [];
  }, [bulkMode, archivedSessions, searchActive, searchResults, sessions]);

  const orderedVisibleBulkIds = useMemo<string[]>(() => {
    if (bulkMode === 'archived') return archivedSessions.map((s) => s.id);
    if (bulkMode !== 'active') return [];
    if (searchActive) return searchResults.map((s) => s.id);
    const ordered: string[] = [];
    for (const s of pinnedSessions) ordered.push(s.id);
    for (const { section, sessions: groupSessions } of sectionGroups) {
      if (collapsedSections[section.id]) continue;
      for (const s of groupSessions) ordered.push(s.id);
    }
    for (const proj of projects) {
      if (!(expandedProjects[proj.id] ?? true)) continue;
      for (const s of sessionsByProject.map.get(proj.id) ?? []) ordered.push(s.id);
    }
    for (const s of sessionsByProject.unassigned) ordered.push(s.id);
    return ordered;
  }, [
    bulkMode,
    archivedSessions,
    searchActive,
    searchResults,
    pinnedSessions,
    sectionGroups,
    collapsedSections,
    projects,
    expandedProjects,
    sessionsByProject,
  ]);

  const bulkBlockedIds = useMemo<Set<string>>(() => {
    if (bulkMode !== 'active') return new Set();
    return new Set(sessions.filter(isSessionArchiveBlocked).map((s) => s.id));
  }, [bulkMode, sessions]);

  const allSelectableBulkIds = useMemo<string[]>(() => {
    if (!bulkMode) return [];
    return collectSelectableIds(bulkScopeSessions, bulkMode);
  }, [bulkMode, bulkScopeSessions]);
  const allBulkSelected = allSelectableBulkIds.length > 0
    && allSelectableBulkIds.every((id) => selectedBulkIds.has(id));

  const isShortCandidate = (session: Session) =>
    !isSessionArchiveBlocked(session) && !session.activeTurnId && !session.pinnedAt &&
    !session.archivedAt && !session.deletedAt;
  const latestShortCandidates = useRef(new Set<string>());
  const visibleBulkIds = new Set(orderedVisibleBulkIds);
  latestShortCandidates.current = new Set(bulkMode === 'active'
    ? bulkScopeSessions.filter(session => visibleBulkIds.has(session.id) && isShortCandidate(session)).map(session => session.id)
    : []);
  const selectShortSessions = async () => {
    const read = getBridgeOrNull()?.getSession;
    if (bulkBusy) return;
    if (!read) {
      setShortPickFailed(true);
      return;
    }
    const candidates = [...latestShortCandidates.current];
    const selected = new Set<string>();
    setBulkBusy(true);
    setShortPickFailed(false);
    try {
      for (let offset = 0; offset < candidates.length; offset += 6) {
        const details = await Promise.all(candidates.slice(offset, offset + 6).map(id => read(id)));
        for (const detail of details) {
          if (!detail || !isShortCandidate(detail.session)) continue;
          if (detail.turns.filter(turn => !turn.id.startsWith('manual_')).length <= 1) selected.add(detail.session.id);
        }
      }
      setSelectedBulkIds(new Set([...selected].filter(id => latestShortCandidates.current.has(id))));
    } catch {
      setShortPickFailed(true);
    } finally {
      setBulkBusy(false);
    }
  };

  // 列表刷新或运行状态变化时同步裁剪勾选集合，防止已删或刚进入运行中的会话残留勾选。
  useEffect(() => {
    if (!bulkMode) return;
    const allowed = new Set(allSelectableBulkIds);
    setSelectedBulkIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (allowed.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [bulkMode, allSelectableBulkIds]);

  useEffect(() => {
    if (!bulkMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (projectModalOpen || creatingSection || renamingSectionId || renamingProjectId) return;
      event.preventDefault();
      exitBulkMode();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bulkMode, projectModalOpen, creatingSection, renamingSectionId, renamingProjectId, exitBulkMode]);

  const enterBulkMode = useCallback((mode: 'active' | 'archived', initialId?: string) => {
    if (mode === 'archived') setArchiveOpen(true);
    setBulkMode(mode);
    const next = new Set<string>();
    if (initialId) {
      const targetSession = (mode === 'archived' ? archivedSessions : sessions).find((s) => s.id === initialId);
      const blocked = mode === 'active' && targetSession ? isSessionArchiveBlocked(targetSession) : false;
      if (targetSession && !blocked) {
        next.add(initialId);
        bulkAnchorIdRef.current = initialId;
      } else {
        bulkAnchorIdRef.current = null;
      }
    } else {
      bulkAnchorIdRef.current = null;
    }
    setSelectedBulkIds(next);
  }, [archivedSessions, sessions]);

  const handleBulkToggle = useCallback((sessionId: string, shiftKey: boolean) => {
    if (!bulkMode) return;
    if (bulkBlockedIds.has(sessionId)) return;
    const anchorId = bulkAnchorIdRef.current;
    if (shiftKey && anchorId) {
      setSelectedBulkIds((prev) =>
        computeShiftRangeSelection(orderedVisibleBulkIds, bulkBlockedIds, anchorId, sessionId, prev),
      );
      bulkAnchorIdRef.current = sessionId;
      return;
    }
    setSelectedBulkIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
    bulkAnchorIdRef.current = sessionId;
  }, [bulkMode, bulkBlockedIds, orderedVisibleBulkIds]);

  const toggleGroupBulkSelection = useCallback((groupSessions: readonly Session[]) => {
    if (bulkMode !== 'active') return;
    const selectable = collectSelectableIds(groupSessions, 'active');
    if (selectable.length === 0) return;
    setSelectedBulkIds((prev) => {
      const allSelected = selectable.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of selectable) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, [bulkMode]);

  const renderGroupBulkButton = (groupSessions: readonly Session[]) => {
    if (bulkMode !== 'active') return null;
    const selectable = collectSelectableIds(groupSessions, 'active');
    if (selectable.length === 0) return null;
    const allSelected = selectable.every((id) => selectedBulkIds.has(id));
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          toggleGroupBulkSelection(groupSessions);
        }}
        className="shrink-0 rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        {allSelected ? t('workbench.sidebarBulkGroupClear') : t('workbench.sidebarBulkGroupSelectAll')}
      </button>
    );
  };

  // ---------------------------------------------------------------- 归档区

  // org 由 App 每次渲染新建；用 ref 取最新值，避免归档区因依赖抖动而重复请求。
  const orgRef = useRef(org);
  useEffect(() => {
    orgRef.current = org;
  }, [org]);

  const reloadArchive = useCallback(async () => {
    setArchiveLoading(true);
    setArchiveError(null);
    try {
      const [archived, deleted] = await Promise.all([
        orgRef.current.listArchived(),
        orgRef.current.listDeleted(),
      ]);
      setArchivedSessions(archived);
      setDeletedSessions(deleted);
    } catch (err) {
      setArchiveError(err instanceof Error ? err.message : String(err));
    } finally {
      setArchiveLoading(false);
    }
  }, []);

  useEffect(() => {
    // 收起状态也要读：标题行要在折叠时显示归档/废纸篓计数徽标。
    // 展开时再读一次，避免另一窗口在收起期间改变归档状态后计数过期。
    void reloadArchive();
    // sessions 引用变化 = 列表被刷新（归档/删除/恢复后都会），归档区跟随重读。
  }, [archiveOpen, reloadArchive, sessions]);

  // ---------------------------------------------------------------- 项目 / 分组动作

  const toggleProjectExpand = (projectId: string) => {
    setExpandedProjects((prev) => ({
      ...prev,
      [projectId]: !(prev[projectId] ?? true),
    }));
  };

  const toggleSectionCollapse = (sectionId: string) => {
    setCollapsedSections((prev) => ({ ...prev, [sectionId]: !(prev[sectionId] ?? false) }));
  };

  const handleOpenProjectModal = () => {
    setNewProjectName('');
    setNewProjectPath('');
    setProjectError(null);
    setProjectModalOpen(true);
  };

  const handlePickDir = async () => {
    setPickingDir(true);
    setProjectError(null);
    try {
      const res = await pickProjectDirectory();
      if (res.error) {
        setProjectError(res.error);
      } else if (!res.canceled && res.path) {
        setNewProjectPath(res.path);
        if (!newProjectName.trim()) {
          const base = res.path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '';
          if (base) setNewProjectName(base);
        }
      }
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingDir(false);
    }
  };

  const handleSubmitProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newProjectName.trim();
    const trimmedPath = newProjectPath.trim();
    if (!trimmedName) {
      setProjectError({ key: 'workbench.sidebarProjectNameRequired' });
      return;
    }
    if (!trimmedPath) {
      setProjectError({ key: 'workbench.sidebarProjectPathRequired' });
      return;
    }
    setCreatingProject(true);
    setProjectError(null);
    try {
      await onCreateProject(trimmedName, trimmedPath);
      setProjectModalOpen(false);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingProject(false);
    }
  };

  const handleCreateSection = async (name: string) => {
    setCreatingSection(false);
    await org.createSection(name);
  };

  const rowActions = {
    onSelect: onSelectSession,
    onRename: org.renameSession,
    onSetPinned: org.setPinned,
    onSetStarred: org.setStarred,
    onSetArchived: org.setArchived,
    onMoveToSection: (sessionId: string, sectionId: string | null) =>
      org.moveToSection(sessionId, sectionId),
    onRequestDelete: org.requestDelete,
    onRestore: org.restoreSession,
    onCopy: org.copy,
    onOpenTab: onSessionCanvasDrop ? (id: string) => onSessionCanvasDrop(id, 'tab') : undefined,
    onOpenSplit: onSessionCanvasDrop ? (id: string) => onSessionCanvasDrop(id, 'right') : undefined,
    onOpenWindow: onSessionCanvasDrop ? (id: string) => onSessionCanvasDrop(id, 'window') : undefined,
  };

  const handleRunBatchArchive = useCallback(async (ids: string[], archived: boolean, skipPinned?: boolean) => {
    if (ids.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const result = await orgRef.current.batchSetArchived?.(ids, archived, skipPinned);
      if (!result) return;
      exitBulkMode();
      await reloadArchive();
    } finally {
      setBulkBusy(false);
    }
  }, [bulkBusy, exitBulkMode, reloadArchive]);

  const handleRunBatchSoftDelete = useCallback(async (ids: string[]) => {
    if (ids.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const result = await orgRef.current.batchSoftDelete?.(ids);
      if (!result) return;
      exitBulkMode();
      await reloadArchive();
    } finally {
      setBulkBusy(false);
    }
  }, [bulkBusy, exitBulkMode, reloadArchive]);

  const renderSession = (
    session: Session,
    variant: 'default' | 'archived' | 'deleted' = 'default',
  ) => {
    const bulkSelectable =
      (bulkMode === 'active' && variant === 'default') ||
      (bulkMode === 'archived' && variant === 'archived');
    const bulkDisabled = bulkMode === 'active' && variant === 'default' && isSessionArchiveBlocked(session);
    return (
      <SessionRow
        pendingCount={pendingCountBySession?.get(session.id)}
        unread={unreadSessionIds?.has(session.id)}
        key={session.id}
        session={session}
        selected={mainStage === 'workspace' && activeSessionId === session.id}
        actions={rowActions}
        variant={variant}
        sections={org.sections}
        sourceLabel={
          searchActive ? resolveSourceLabel(session, projects, org.sections) : undefined
        }
        query={searchActive ? query : undefined}
        container={variant === 'default' && !searchActive ? sessionContainer(session) : undefined}
        onSessionPointerDown={(event, title) => start(event, session.id, sessionContainer(session), title)}
        wasDragged={() => consumeClick(session.id)}
        bulkSelectable={bulkSelectable}
        bulkChecked={bulkSelectable && selectedBulkIds.has(session.id)}
        bulkDisabled={bulkDisabled}
        onBulkToggle={handleBulkToggle}
        onStartBulkSelect={
          variant === 'deleted'
            ? undefined
            : (sessionId, rowVariant) => enterBulkMode(rowVariant === 'archived' ? 'archived' : 'active', sessionId)
        }
      />
    );
  };


  const nothingToShow = projects.length === 0 && sessions.length === 0;
  /**
   * 主舞台入口彩墨边界（#115 克制彩墨）：静止图标统一中性 --text-secondary；
   * 选中态保留小面积彩墨图标与 2px 竖条作为既有识别细节，并叠加滑动选中块与加粗文字。
   */
  const stageEntries = [
    { id: 'new-session', label: t('workbench.sidebarNewSession'), icon: SquarePen, tone: 'var(--text-secondary)', activeTone: 'var(--ink-pine)', active: mainStage === 'workspace' && activeSessionId === null, select: () => onNewSession(activeProjectId) },
    { id: 'schedules', label: t('workbench.sidebarSchedules'), icon: Clock, tone: 'var(--text-secondary)', activeTone: 'var(--ink-amber)', active: mainStage === 'schedules', select: onOpenSchedules },
    { id: 'scratchpad', label: t('workbench.sidebarScratchpad'), icon: StickyNote, tone: 'var(--text-secondary)', activeTone: 'var(--ink-rose)', active: mainStage === 'scratchpad', select: onOpenScratchpad },
    { id: 'plugin-market', label: t('workbench.sidebarPluginMarket'), icon: Puzzle, tone: 'var(--text-secondary)', activeTone: 'var(--ink-indigo)', active: mainStage === 'plugins', select: onOpenPluginMarket },
  ];

  return (
    <aside
      aria-label={t('workbench.sidebarProjectsAndSessions')}
      className="shell-pane-sidebar h-full flex flex-col overflow-hidden select-none"
    >
      <div className="window-topbar-left flex items-center justify-between gap-2 px-3 border-b border-[var(--border-hairline)]">
        <span data-brand-mark="" role="img" aria-label={t('common.brandName')} className="inline-flex rounded-[var(--radius-tag)]">
          <BrandIcon size={24} />
        </span>
        <div className="flex items-center gap-1 shrink-0">
          {sessions.length > 0 || archivedSessions.length > 0 ? (
            <IconButton
              data-testid="sidebar-bulk-select-toggle"
              label={bulkMode ? t('workbench.sidebarBulkExit') : t('workbench.sidebarBulkSelectToggle')}
              size="sm"
              active={bulkMode !== null}
              onClick={() => {
                if (bulkMode) exitBulkMode();
                else enterBulkMode(sessions.length > 0 ? 'active' : 'archived');
              }}
            >
              <ListChecks className="icon-16" aria-hidden="true" />
            </IconButton>
          ) : null}
          <IconButton label={t('workbench.sidebarCollapse')} size="sm" onClick={onCollapse}>
            <PanelLeftClose className="icon-18" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div className="shrink-0 px-2 pt-2.5 space-y-2.5">
        <nav aria-label={t('workbench.sidebarMainStage')} className="relative isolate flex flex-col gap-0.5 pb-1.5 border-b border-[var(--border-hairline)]">
          <SlidingIndicator className="forced-colors:hidden" />
          {stageEntries.map(({ id, label, icon: Icon, tone, activeTone, active, select }) => (
            <button
              key={id}
              type="button"
              data-sidebar-entry={id}
              aria-current={active ? 'page' : undefined}
              data-sliding-active={active ? 'true' : undefined}
              data-sidebar-tone={id}
              onClick={() => select?.()}
              className={[
                'relative z-10 w-full min-w-0 flex items-center gap-2.5 px-2.5 h-8 rounded-[var(--radius-control)]',
                'text-[length:var(--fs-sm)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]',
                active
                  ? 'text-[var(--text-primary)] font-medium forced-colors:not-focus-visible:[outline:1px_solid_Highlight] forced-colors:-outline-offset-1'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
              ].join(' ')}
            >
              {/* 选中态左侧强调竖条：与滑动选中块同层，只加一道 2px 高亮，不叠第二个色块。 */}
              {active ? <span className="sidebar-entry-bar" style={{ backgroundColor: activeTone }} aria-hidden="true" /> : null}
              <Icon className="icon-16 shrink-0" style={{ color: active ? activeTone : tone, opacity: active ? 1 : 0.82 }} aria-hidden="true" />
              <span className="min-w-0 truncate" title={label}>{label}</span>
            </button>
          ))}
        </nav>

        {/* 搜索：本地实时过滤，命中高亮 */}
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1 min-w-0">
            <Search
              className="icon-14 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setQuery('');
                }
              }}
              placeholder={t('workbench.sidebarSearchSessions')}
              aria-label={t('workbench.sidebarSearchSessions')}
              className="w-full h-[30px] pl-7 pr-7 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] placeholder:text-[var(--text-faint)] focus:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] [&::-webkit-search-cancel-button]:hidden"
            />
            {searchActive ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label={t('workbench.sidebarClearSearch')}
                className="absolute right-1 top-1/2 -translate-y-1/2 w-[24px] h-[24px] flex items-center justify-center rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <X className="icon-12" aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {/* 命令面板入口与输入框并排，不压进输入框里抢宽度。 */}
          {!searchActive && onOpenCommandPalette ? (
            <TooltipProvider>
              <Tooltip content={t('workbench.sidebarOpenPalette')} side="bottom" className="px-2 py-1 text-[length:var(--fs-xs)]">
                <button type="button" data-command-palette-trigger aria-label={t('workbench.sidebarOpenPalette')} aria-keyshortcuts={commandPaletteKey ?? undefined}
                  onClick={event => onOpenCommandPalette(event.currentTarget)}
                  className="h-[30px] shrink-0 overflow-hidden text-ellipsis whitespace-nowrap rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-1.5 text-[10px] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]">
                  {commandPaletteKey ? <ShortcutKeycaps binding={commandPaletteKey} compact /> : t('workbench.sidebarCommand')}
                </button>
              </Tooltip>
            </TooltipProvider>
          ) : null}
        </div>

      </div>

      <div className="flex-1 min-h-0 overflow-y-auto thin-scrollbar scroll-edge-feather px-2 py-4 space-y-2.5">
        {nothingToShow ? (
          <div className="px-2 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-relaxed">
            {t('workbench.sidebarNoProjects')}
          </div>
        ) : null}

        {searchActive ? (
          <div className="space-y-2">
            {/* 第一段：会话标题（本地同步过滤） */}
            <div className="space-y-1">
              <SectionHeader label={t('workbench.sidebarSessionTitles')} count={searchResults.length} />
              {searchResults.length === 0 ? (
                <div className="px-2 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-relaxed">
                  {t('workbench.sidebarNoMatchingSessions')}
                </div>
              ) : (
                <div className="space-y-0.5">{searchResults.map((s) => renderSession(s))}</div>
              )}
            </div>

            {/* 第二段：消息正文（跨会话打库） */}
            {onSearchMessages ? (
              <div className="space-y-1">
                <SectionHeader
                  label={t('workbench.sidebarMessageBody')}
                  count={messageSearchPending ? undefined : messageHits.length}
                />
                {messageSearchPending ? (
                  <div
                    role="status"
                    className="px-2 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-relaxed"
                  >
                    {t('workbench.sidebarSearching')}
                  </div>
                ) : messageSearchFailed ? (
                  <div className="px-2 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-relaxed">
                    {t('workbench.sidebarSearchFailed')}
                  </div>
                ) : messageHits.length === 0 ? (
                  <div className="px-2 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-relaxed">
                    {t('workbench.sidebarNoMatchingMessages')}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {messageHits.map((hit) => (
                      <button
                        key={hit.messageId}
                        type="button"
                        onClick={() => onJumpToSearchHit?.(hit)}
                        className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
                      >
                        <span className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                          {hit.sessionTitle || t('workbench.sidebarUntitledSession')}
                        </span>
                        <span className="line-clamp-2 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                          {unwrapComposerSearchSnippet(hit.snippet, { stripTruncatedMeta: true }) || t('workbench.sidebarEmptyMessage')}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        ) : (
          <>
            {/* 置顶区 */}
            {pinnedSessions.length > 0 ? (
              <div className="space-y-0.5">
                <SectionHeader
                  label={t('workbench.sidebarPin')}
                  count={pinnedSessions.length}
                >
                  {renderGroupBulkButton(pinnedSessions)}
                  {sessionOrder.pinned ? <IconButton size="sm" label={t('workbench.sessionOrderReset')}
                    onClick={() => resetSessionOrder('pinned')}><Layers className="icon-14" aria-hidden="true" /></IconButton> : null}
                </SectionHeader>
                {pinnedSessions.map((s) => renderSession(s))}
              </div>
            ) : null}

            {/* 自建分组区 */}
            <div className="space-y-1">
              <SectionHeader label={t('workbench.sidebarGroups')}>
                <IconButton
                  label={t('workbench.sidebarNewGroup')}
                  size="sm"
                  className="w-6 h-6"
                  onClick={() => setCreatingSection(true)}
                >
                  <Plus className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                </IconButton>
              </SectionHeader>

              {creatingSection ? (
                <div className="flex items-center gap-1.5 px-1.5 h-[30px]">
                  <Layers className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <InlineRename
                    value=""
                    ariaLabel={t('workbench.sidebarGroupName')}
                    onCommit={(name) => void handleCreateSection(name)}
                    onCancel={() => setCreatingSection(false)}
                    className="flex-1"
                  />
                </div>
              ) : null}

              {sectionGroups.map(({ section, sessions: groupSessions }) => {
                const collapsed = collapsedSections[section.id] ?? false;
                const collapsedPendingCount = collapsed
                  ? groupSessions.reduce((sum, s) => sum + (pendingCountBySession?.get(s.id) ?? 0), 0) : 0;
                const sectionAccent = accentHexFor('section', section.id);
                const sectionMenuOpen = sectionMenuOpenId === section.id;
                const sectionQuickArchiveIds = collectQuickArchiveIds(groupSessions);
                return (
                  <div key={section.id} className="space-y-0.5">
                    <ContextMenuRoot>
                      <ContextMenuTrigger>
                        <div
                          className="group/sec flex items-center gap-1.5 px-1.5 h-[28px] rounded-[var(--radius-control)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] transition-[background-color] duration-[var(--duration-micro)]"
                        >
                          <button
                            type="button"
                            aria-label={
                              collapsed ? t('workbench.sidebarExpandGroup', { name: section.name }) : t('workbench.sidebarCollapseGroup', { name: section.name })
                            }
                            onClick={() => toggleSectionCollapse(section.id)}
                            className="p-0.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                          >
                            {collapsed ? (
                              <ChevronRight className="icon-14" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="icon-14" aria-hidden="true" />
                            )}
                          </button>
                          <Layers
                            className="icon-14 shrink-0 text-[var(--text-secondary)]"
                            aria-hidden="true"
                          />
                          {sectionAccent ? (
                            <span
                              className="h-2 w-2 shrink-0 rounded-full border border-[var(--border-hairline)]"
                              style={{ backgroundColor: sectionAccent }}
                              aria-hidden="true"
                            />
                          ) : null}
                          {renamingSectionId === section.id ? (
                            <InlineRename
                              value={section.name}
                              ariaLabel={t('workbench.sidebarRenameGroup')}
                              onCommit={(name) => {
                                setRenamingSectionId(null);
                                void org.renameSection(section.id, name);
                              }}
                              onCancel={() => setRenamingSectionId(null)}
                              className="flex-1"
                            />
                          ) : (
                            <button
                              type="button"
                              aria-expanded={!collapsed}
                              onClick={() => toggleSectionCollapse(section.id)}
                              className="flex-1 min-w-0 text-left cursor-pointer"
                            >
                              <span className="truncate block text-[length:var(--fs-sm)] font-medium">
                                {section.name}
                              </span>
                            </button>
                          )}
                          {collapsed && collapsedPendingCount > 0 ? (
                            <span data-group-pending-count={collapsedPendingCount} className="shrink-0 rounded-full px-1 text-[length:var(--fs-count)] font-semibold text-[var(--status-ask)]">{collapsedPendingCount}</span>
                          ) : null}
                          {renderGroupBulkButton(groupSessions)}
                          <div className={[
                            'transition-opacity duration-[var(--duration-micro)] shrink-0',
                            sectionMenuOpen
                              ? 'opacity-100'
                              : 'opacity-0 group-hover/sec:opacity-100 group-focus-within/sec:opacity-100',
                          ].join(' ')}>
                            <DropdownMenu
                              align="end"
                              open={sectionMenuOpen}
                              onOpenChange={(open) => setSectionMenuOpenId(open ? section.id : null)}
                              trigger={
                                <IconButton
                                  label={t('workbench.sidebarGroupActions', { name: section.name })}
                                  size="sm"
                                  className="w-[30px] h-[30px]"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <MoreHorizontal className="icon-14" aria-hidden="true" />
                                </IconButton>
                              }
                            >
                              <DropdownItem
                                title={t('workbench.sidebarRenameGroup')}
                                onSelect={() => setRenamingSectionId(section.id)}
                              />
                              <DropdownItem
                                title={t('workbench.sessionOrderReset')}
                                disabled={!sessionOrder[`section:${section.id}`]}
                                onSelect={() => resetSessionOrder(`section:${section.id}`)}
                              />
                              <DropdownItem
                                icon={<Archive className="icon-14" aria-hidden="true" />}
                                title={t('workbench.sidebarBulkArchiveIdle', { count: sectionQuickArchiveIds.length })}
                                disabled={sectionQuickArchiveIds.length === 0}
                                onSelect={() => void handleRunBatchArchive(sectionQuickArchiveIds, true, true)}
                              />
                              <DropdownSeparator />
                              <DropdownSub
                                title={t('workbench.sidebarAccent')}
                                icon={<Palette className="icon-14" aria-hidden="true" />}
                              >
                                {SIDEBAR_ACCENTS.map((accent) => (
                                  <DropdownItem
                                    key={accent.id}
                                    title={t(accent.labelKey)}
                                    checked={accentIdFor('section', section.id) === accent.id}
                                    icon={(
                                      <span
                                        className="h-2.5 w-2.5 rounded-full border border-[var(--border-strong)]"
                                        style={{ backgroundColor: accent.hex }}
                                        aria-hidden="true"
                                      />
                                    )}
                                    onSelect={() => setAccent('section', section.id, accent.id)}
                                  />
                                ))}
                                <DropdownSeparator />
                                <DropdownItem
                                  title={t('workbench.sidebarAccentClear')}
                                  disabled={accentIdFor('section', section.id) === null}
                                  onSelect={() => setAccent('section', section.id, null)}
                                />
                              </DropdownSub>
                              <DropdownSeparator />
                              <DropdownItem
                                title={t('workbench.sidebarDeleteGroup')}
                                icon={<Trash2 className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />}
                                onSelect={() => org.requestDeleteSection(section)}
                              />
                            </DropdownMenu>
                          </div>
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuLabel>{t('workbench.sidebarGroupLabel', { name: section.name })}</ContextMenuLabel>
                        <ContextMenuItem
                          title={t('workbench.sidebarRenameGroup')}
                          onSelect={() => setRenamingSectionId(section.id)}
                        />
                        <ContextMenuItem
                          title={t('workbench.sessionOrderReset')}
                          disabled={!sessionOrder[`section:${section.id}`]}
                          onSelect={() => resetSessionOrder(`section:${section.id}`)}
                        />
                        <ContextMenuItem
                          icon={<Archive className="icon-14" aria-hidden="true" />}
                          title={t('workbench.sidebarBulkArchiveIdle', { count: sectionQuickArchiveIds.length })}
                          disabled={sectionQuickArchiveIds.length === 0}
                          onSelect={() => void handleRunBatchArchive(sectionQuickArchiveIds, true, true)}
                        />
                        <ContextMenuSeparator />
                        <ContextMenuSub
                          title={t('workbench.sidebarAccent')}
                          icon={<Palette className="icon-14" aria-hidden="true" />}
                        >
                          {SIDEBAR_ACCENTS.map((accent) => (
                            <ContextMenuItem
                              key={accent.id}
                              title={t(accent.labelKey)}
                              rightText={accentIdFor('section', section.id) === accent.id ? t('workbench.sidebarAccentCurrent') : undefined}
                              icon={(
                                <span
                                  className="h-2.5 w-2.5 rounded-full border border-[var(--border-strong)]"
                                  style={{ backgroundColor: accent.hex }}
                                  aria-hidden="true"
                                />
                              )}
                              onSelect={() => setAccent('section', section.id, accent.id)}
                            />
                          ))}
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            title={t('workbench.sidebarAccentClear')}
                            disabled={accentIdFor('section', section.id) === null}
                            onSelect={() => setAccent('section', section.id, null)}
                          />
                        </ContextMenuSub>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          tone="danger"
                          icon={<Trash2 className="icon-14" aria-hidden="true" />}
                          title={t('workbench.sidebarDeleteGroup')}
                          onSelect={() => org.requestDeleteSection(section)}
                        />
                      </ContextMenuContent>
                    </ContextMenuRoot>
                    {!collapsed ? (
                      groupSessions.length === 0 ? (
                        <div className="pl-5 py-1 text-[length:var(--fs-xs)] text-[var(--text-faint)]">
                          {t('workbench.sidebarDropSession')}
                        </div>
                      ) : (
                        <div className="pl-3.5 space-y-0.5">
                          {groupSessions.map((s) => renderSession(s))}
                        </div>
                      )
                    ) : null}
                  </div>
                );
              })}
            </div>

            {/* 项目区 */}
            <div className="space-y-1">
              <SectionHeader label={t('workbench.sidebarProjects')}>
                <IconButton
                  label={t('workbench.sidebarAddProjectFolder')}
                  size="sm"
                  className="w-6 h-6"
                  onClick={handleOpenProjectModal}
                >
                  <FolderPlus className="icon-14" aria-hidden="true" />
                </IconButton>
              </SectionHeader>

              <div className="space-y-1">
                {projects.map((proj) => {
                  const projSessions = sessionsByProject.map.get(proj.id) ?? [];
                  const isExpanded = expandedProjects[proj.id] ?? true;
                  const collapsedProjectPendingCount = isExpanded
                    ? 0 : projSessions.reduce((sum, s) => sum + (pendingCountBySession?.get(s.id) ?? 0), 0);
                  const isProjectActive = activeProjectId === proj.id;
                  const projectAccent = accentHexFor('project', proj.id);
                  const projectQuickArchiveIds = collectQuickArchiveIds(projSessions);

                  return (
                    <div key={proj.id} className="space-y-0.5">
                      <ContextMenuRoot>
                        <ContextMenuTrigger>
                          <div
                            className={[
                              'group flex items-center gap-1.5 px-1.5 h-[30px] rounded-[var(--radius-control)]',
                              'transition-[background-color] duration-[var(--duration-micro)]',
                              isProjectActive && !activeSessionId
                                ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                : 'hover:bg-[var(--bg-hover)] text-[var(--text-primary)]',
                            ].join(' ')}
                          >
                            <button
                              type="button"
                              aria-label={isExpanded ? t('workbench.sidebarCollapseProject', { name: proj.name }) : t('workbench.sidebarExpandProject', { name: proj.name })}
                              onClick={() => toggleProjectExpand(proj.id)}
                              className="p-0.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                            >
                              {isExpanded ? (
                                <ChevronDown className="icon-14" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="icon-14" aria-hidden="true" />
                              )}
                            </button>
                            {isExpanded ? (
                              <FolderOpen
                                className="icon-16 shrink-0 text-[var(--text-secondary)]"
                                aria-hidden="true"
                              />
                            ) : (
                              <Folder
                                className="icon-16 shrink-0 text-[var(--text-secondary)]"
                                aria-hidden="true"
                              />
                            )}
                            {projectAccent ? (
                              <span
                                className="h-2 w-2 shrink-0 rounded-full border border-[var(--border-hairline)]"
                                style={{ backgroundColor: projectAccent }}
                                aria-hidden="true"
                              />
                            ) : null}
                            {renamingProjectId === proj.id ? (
                              <InlineRename
                                value={proj.name}
                                ariaLabel={t('workbench.sidebarRenameProject')}
                                onCommit={(name) => {
                                  setRenamingProjectId(null);
                                  void org.renameProject(proj.id, name);
                                }}
                                onCancel={() => setRenamingProjectId(null)}
                                className="flex-1"
                              />
                            ) : (
                              <button
                                type="button"
                                title={privacy.enabled ? t('workbench.usageV2MaskedPath') : proj.rootPath}
                                onClick={() => onSelectProject(proj.id)}
                                onDoubleClick={(e) => {
                                  e.preventDefault();
                                  setRenamingProjectId(proj.id);
                                }}
                                className="flex-1 min-w-0 text-left cursor-pointer"
                              >
                                <span className="truncate block text-[length:var(--fs-sm)] font-medium">
                                  {privacy.title(proj.name)}
                                </span>
                              </button>
                            )}
                            {!isExpanded && collapsedProjectPendingCount > 0 ? (
                              <span data-group-pending-count={collapsedProjectPendingCount} className="shrink-0 rounded-full px-1 text-[length:var(--fs-count)] font-semibold text-[var(--status-ask)]">{collapsedProjectPendingCount}</span>
                            ) : null}
                            {renderGroupBulkButton(projSessions)}
                            <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-[var(--duration-micro)]">
                              <IconButton
                                label={t('workbench.sidebarNewProjectSession', { name: proj.name })}
                                size="sm"
                                className="w-[30px] h-[30px]"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onNewSession(proj.id);
                                }}
                              >
                                <Plus className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
                              </IconButton>
                            </div>
                          </div>
                        </ContextMenuTrigger>
                        <ContextMenuContent>
                          <ContextMenuLabel>{t('workbench.sidebarProjectLabel', { name: proj.name })}</ContextMenuLabel>
                          <ContextMenuItem
                            title={t('workbench.sidebarOpenInNewSession')}
                            onSelect={() => onNewSession(proj.id)}
                          />
                          {onNewWorktreeSession && gitProjectIds?.includes(proj.id) ? (
                            <ContextMenuItem
                              icon={<GitBranch className="icon-14" aria-hidden="true" />}
                              title={t('workbench.sidebarNewInWorktree')}
                              onSelect={() => onNewWorktreeSession(proj)}
                            />
                          ) : null}
                          <ContextMenuItem
                            title={t('workbench.sidebarRenameProject')}
                            onSelect={() => setRenamingProjectId(proj.id)}
                          />
                          <ContextMenuItem
                            title={t('workbench.sessionOrderReset')}
                            disabled={!sessionOrder[`project:${proj.id}`]}
                            onSelect={() => resetSessionOrder(`project:${proj.id}`)}
                          />
                          <ContextMenuItem
                            icon={<Archive className="icon-14" aria-hidden="true" />}
                            title={t('workbench.sidebarBulkArchiveIdle', { count: projectQuickArchiveIds.length })}
                            disabled={projectQuickArchiveIds.length === 0}
                            onSelect={() => void handleRunBatchArchive(projectQuickArchiveIds, true, true)}
                          />
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            icon={<Copy className="icon-14" aria-hidden="true" />}
                            title={t('workbench.sidebarCopyProjectPath')}
                            onSelect={() => void org.copy(proj.rootPath, t('workbench.sidebarProjectPathCopied'))}
                          />
                          <ContextMenuSeparator />
                          <ContextMenuSub
                            title={t('workbench.sidebarAccent')}
                            icon={<Palette className="icon-14" aria-hidden="true" />}
                          >
                            {SIDEBAR_ACCENTS.map((accent) => (
                              <ContextMenuItem
                                key={accent.id}
                                title={t(accent.labelKey)}
                                rightText={accentIdFor('project', proj.id) === accent.id ? t('workbench.sidebarAccentCurrent') : undefined}
                                icon={(
                                  <span
                                    className="h-2.5 w-2.5 rounded-full border border-[var(--border-strong)]"
                                    style={{ backgroundColor: accent.hex }}
                                    aria-hidden="true"
                                  />
                                )}
                                onSelect={() => setAccent('project', proj.id, accent.id)}
                              />
                            ))}
                            <ContextMenuSeparator />
                            <ContextMenuItem
                              title={t('workbench.sidebarAccentClear')}
                              disabled={accentIdFor('project', proj.id) === null}
                              onSelect={() => setAccent('project', proj.id, null)}
                            />
                          </ContextMenuSub>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            tone="danger"
                            icon={<Trash2 className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />}
                            title={t('workbench.sidebarRemoveProject')}
                            subtitle={t('workbench.sidebarKeepLocalData')}
                            onSelect={() => org.requestRemoveProject(proj)}
                          />
                        </ContextMenuContent>
                      </ContextMenuRoot>

                      {isExpanded && projSessions.length > 0 ? (
                        <div className="pl-5 space-y-0.5">
                          {projSessions.map((sess) => renderSession(sess))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {sessionsByProject.unassigned.length > 0 ? (
                <div className="space-y-0.5 pt-1">
                  <SectionHeader
                    label={t('workbench.sidebarDefaultWorkspace')}
                    count={sessionsByProject.unassigned.length}
                  >
                    {renderGroupBulkButton(sessionsByProject.unassigned)}
                    {sessionOrder.unassigned ? <IconButton size="sm" label={t('workbench.sessionOrderReset')}
                      onClick={() => resetSessionOrder('unassigned')}><Layers className="icon-14" aria-hidden="true" /></IconButton> : null}
                  </SectionHeader>
                  <div className="space-y-0.5">
                    {sessionsByProject.unassigned.map((sess) => renderSession(sess))}
                  </div>
                </div>
              ) : null}
            </div>
          </>
        )}

        {/* 归档与删除：折叠 + 懒加载 */}
        {!searchActive ? (
          <div className="pt-1 border-t border-[var(--border-hairline)]">
            <button
              type="button"
              aria-expanded={archiveOpen}
              onClick={() => {
                if (bulkMode === 'archived') exitBulkMode();
                setArchiveOpen((v) => !v);
              }}
              className="flex w-full items-center gap-1.5 px-1.5 h-[28px] rounded-[var(--radius-control)] text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-colors duration-[var(--duration-micro)]"
            >
              {archiveOpen ? (
                <ChevronDown className="icon-14 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="icon-14 shrink-0" aria-hidden="true" />
              )}
              <Archive className="icon-14 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-left" title={t('workbench.sidebarArchiveAndTrash')}>{t('workbench.sidebarArchiveAndTrash')}</span>
              {archivedSessions.length > 0 ? (
                <span
                  title={t('workbench.sidebarArchivedCount', { count: archivedSessions.length })}
                  aria-label={t('workbench.sidebarArchivedCount', { count: archivedSessions.length })}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--bg-subtle)] px-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]"
                >
                  <Archive className="icon-12" aria-hidden="true" />
                  {archivedSessions.length}
                </span>
              ) : null}
              {deletedSessions.length > 0 ? (
                <span
                  title={t('workbench.sidebarDeletedCount', { count: deletedSessions.length })}
                  aria-label={t('workbench.sidebarDeletedCount', { count: deletedSessions.length })}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--bg-subtle)] px-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]"
                >
                  <Trash2 className="icon-12" aria-hidden="true" />
                  {deletedSessions.length}
                </span>
              ) : null}
            </button>

            {archiveOpen ? (
              <div className="space-y-1 pt-1">
                {archiveError ? <ErrorBanner error={archiveError} /> : null}
                {archiveLoading && archivedSessions.length === 0 && deletedSessions.length === 0 ? (
                  <div className="px-2 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {t('workbench.sidebarLoading')}
                  </div>
                ) : null}
                {!archiveError && !archiveLoading && archivedSessions.length === 0 && deletedSessions.length === 0 ? (
                  <div className="px-2 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-relaxed">
                    {t('workbench.sidebarNoRecords')}
                  </div>
                ) : null}
                {archivedSessions.length > 0 ? (
                  <div className="space-y-0.5">
                    <SectionHeader label={t('workbench.sidebarArchived')} count={archivedSessions.length}>
                      <button
                        type="button"
                        data-testid="sidebar-archived-bulk-toggle"
                        onClick={() => {
                          if (bulkMode === 'archived') exitBulkMode();
                          else enterBulkMode('archived');
                        }}
                        className="rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {bulkMode === 'archived' ? t('workbench.shellCancel') : t('workbench.sidebarBulkManageArchived')}
                      </button>
                    </SectionHeader>
                    {archivedSessions.map((s) => renderSession(s, 'archived'))}
                  </div>
                ) : null}
                {deletedSessions.length > 0 ? (
                  <div className="space-y-0.5">
                    <SectionHeader label={t('workbench.sidebarDeleted')} count={deletedSessions.length} />
                    {deletedSessions.map((s) => renderSession(s, 'deleted'))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {bulkMode ? (
        <div
          data-testid="sidebar-bulk-action-bar"
          className="shrink-0 border-t border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-2"
        >
          <div data-testid="sidebar-bulk-control-layer" className="space-y-1.5">
            <div className="grid grid-cols-2 items-stretch gap-1.5 text-[length:var(--fs-xs)]">
              <span className={`self-center font-medium text-[var(--text-primary)] ${bulkMode === 'archived' ? 'col-span-2' : ''}`}
                data-testid="sidebar-bulk-count">
                {t('workbench.sidebarBulkSelectedCount', { count: selectedBulkIds.size })}
              </span>
              <Button
                size="sm"
                variant="ghost"
                data-testid="sidebar-bulk-cancel"
                disabled={bulkBusy}
                onClick={exitBulkMode}
                className={bulkMode === 'active' ? 'justify-self-end' : ''}
              >
                {t('workbench.shellCancel')}
              </Button>
              <Chip
                data-testid="sidebar-bulk-select-all"
                selected={allBulkSelected}
                disabled={allSelectableBulkIds.length === 0 || bulkBusy}
                onClick={() => setSelectedBulkIds(allBulkSelected ? new Set() : new Set(allSelectableBulkIds))}
              >
                {allBulkSelected
                  ? t('workbench.sidebarBulkClearSelection')
                  : t('workbench.sidebarBulkSelectAll')}
              </Chip>
              {bulkMode === 'active' ? (
                <Chip
                  data-testid="sidebar-bulk-select-short"
                  disabled={bulkBusy || latestShortCandidates.current.size === 0}
                  className="text-center [overflow-wrap:anywhere]"
                  onClick={() => void selectShortSessions()}
                >
                  {t('workbench.sidebarBulkSelectShort')}
                </Chip>
              ) : null}
            </div>
            {shortPickFailed ? (
              <span role="alert" className="block text-[length:var(--fs-count)] text-[var(--status-danger)]">
                {t('workbench.sidebarBulkSelectShortFailed')}
              </span>
            ) : null}
          </div>

          <div
            data-testid="sidebar-bulk-action-layer"
            className={`mt-2 grid gap-1.5 [&_button>span]:min-w-0 [&_button>span]:whitespace-normal [&_button>span]:[overflow-wrap:anywhere] ${org.batchSoftDelete ? 'grid-cols-2' : 'grid-cols-1'}`}
          >
            <Button
              variant="info"
              size="sm"
              data-testid="sidebar-bulk-confirm"
              loading={bulkBusy}
              disabled={selectedBulkIds.size === 0 || bulkBusy}
              onClick={() => void handleRunBatchArchive(Array.from(selectedBulkIds), bulkMode === 'active')}
              className="w-full justify-center"
            >
              {bulkMode === 'active'
                ? t('workbench.sidebarBulkArchiveConfirm', { count: selectedBulkIds.size })
                : t('workbench.sidebarBulkUnarchiveConfirm', { count: selectedBulkIds.size })}
            </Button>
            {org.batchSoftDelete ? (
              <Button
                variant="danger"
                size="sm"
                data-testid="sidebar-bulk-delete"
                title={t('workbench.sidebarBulkDeleteTitle')}
                disabled={selectedBulkIds.size === 0 || bulkBusy}
                onClick={() => void handleRunBatchSoftDelete(Array.from(selectedBulkIds))}
                className="w-full justify-center"
              >
                {t('workbench.sidebarBulkDeleteConfirm', { count: selectedBulkIds.size })}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="border-t border-[var(--border-hairline)] px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex-1 min-w-0 flex items-center gap-2.5 px-2.5 py-1.5 rounded-[var(--radius-control)] text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
          >
            <Settings className="icon-16 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <span className="min-w-0 truncate" title={t('workbench.sidebarSettings')}>{t('workbench.sidebarSettings')}</span>
          </button>
          {isTestMode ? (
            <span
              title={dataDirHint ? t('workbench.sidebarTestDataDirectory', { path: dataDirHint }) : t('workbench.sidebarTestMode')}
              className="shrink-0 px-2 py-0.5 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-count)] text-[var(--text-muted)]"
            >
              {t('workbench.sidebarIsolation')}
            </span>
          ) : null}
        </div>
      </div>

      {drag ? createPortal(
        <>
          {drag.drop.kind === 'order' ? (
            <div aria-hidden="true" className="pointer-events-none fixed z-[80] h-[2px] bg-[var(--accent)]"
              style={{ left: drag.drop.left, top: drag.drop.top, width: drag.drop.width }} />
          ) : null}
          {'rect' in drag.drop && drag.drop.rect && drag.drop.kind !== 'tab' && drag.drop.kind !== 'replace' ? (
            <div aria-hidden="true" className="pointer-events-none fixed z-[70] grid place-items-center rounded-[var(--radius-control)] border border-[var(--accent)] bg-[var(--accent)]/15 text-[var(--text-primary)]"
              style={{ top: drag.drop.rect.top, height: drag.drop.rect.height, width: drag.drop.rect.width / 2,
                left: drag.drop.rect.left + (drag.drop.kind === 'right' ? drag.drop.rect.width / 2 : 0) }}>
              {t(drag.drop.kind === 'right' ? 'workbench.sessionDropRight' : 'workbench.sessionDropLeft')}
            </div>
          ) : null}
          <div aria-hidden="true" className="pointer-events-none fixed z-[90] max-w-64 truncate rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-island)] px-2.5 py-1.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] shadow-sm"
            style={{ left: Math.max(8, Math.min(drag.x + 14, window.innerWidth - 260)), top: Math.max(8, Math.min(drag.y + 14, window.innerHeight - 40)) }}>
            {drag.title}
            {drag.drop.kind === 'window' ? <div>{t('workbench.sessionDropWindow')}</div> : null}
            {drag.drop.kind === 'replace' ? <div>{t('workbench.sessionDropNarrow')}</div> : null}
            {drag.drop.kind === 'tab' ? <div>{t('workbench.sessionDropTab')}</div> : null}
          </div>
        </>, document.body,
      ) : null}

      <ModalDialog
        open={projectModalOpen}
        onOpenChange={setProjectModalOpen}
        title={t('workbench.sidebarAddProjectFolder')}
        description={t('workbench.sidebarProjectPermissions')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setProjectModalOpen(false)}>
              {t('workbench.shellCancel')}
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="create-project-form"
              loading={creatingProject}
            >
              {t('workbench.sidebarSave')}
            </Button>
          </>
        }
      >
        <form id="create-project-form" onSubmit={handleSubmitProject} className="space-y-3.5">
          {projectError ? <ErrorBanner error={typeof projectError === 'string' ? projectError : t(projectError.key)} /> : null}
          <div className="space-y-1.5">
            <label
              htmlFor="proj-path-input"
              className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]"
            >
              {t('workbench.sidebarProjectPath')}
            </label>
            <div className="flex items-center gap-2">
              <input
                id="proj-path-input"
                type="text"
                value={newProjectPath}
                onChange={(e) => setNewProjectPath(e.target.value)}
                placeholder={t('workbench.sidebarProjectPathExample')}
                className="flex-1 min-w-0 px-3 py-2 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
              />
              <Button
                variant="secondary"
                loading={pickingDir}
                leftIcon={<Folder className="icon-16" aria-hidden="true" />}
                onClick={handlePickDir}
              >
                {t('workbench.sidebarChooseFolder')}
              </Button>
            </div>
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="proj-name-input"
              className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]"
            >
              {t('workbench.sidebarProjectName')}
            </label>
            <input
              id="proj-name-input"
              type="text"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              placeholder={t('workbench.sidebarProjectNamePlaceholder')}
              className="w-full px-3 py-2 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
            />
          </div>
        </form>
      </ModalDialog>
    </aside>
  );
};
