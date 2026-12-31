/**
 * 桌面会话工作区布局恢复（标签页、分栏会话与分栏比例）。
 *
 * 纯渲染层 UI 偏好，存于 localStorage，零 SQLite Schema 改动；
 * 启动水合拿到真实会话列表后由 reconcilePersistedSessionWorkspace 对账，
 * 自动剔除已删除、已归档或已拆到独立窗的会话，不产生幽灵页签或空白分栏。
 */

export const SESSION_WORKSPACE_STORAGE_KEY = 'jiushililu.ui-prefs/session-workspace-v1';
const MAX_RESTORED_TABS = 30;
const MIN_SPLIT_RATIO = 0.2;
const MAX_SPLIT_RATIO = 0.8;
const DEFAULT_SPLIT_RATIO = 0.5;

export interface PersistedSecondaryPane {
  id: string;
  edge: 'left' | 'right';
}

export interface PersistedSessionWorkspace {
  sessionTabs: string[];
  secondaryPane: PersistedSecondaryPane | null;
  splitRatio: number;
}

export const EMPTY_SESSION_WORKSPACE: PersistedSessionWorkspace = {
  sessionTabs: [],
  secondaryPane: null,
  splitRatio: DEFAULT_SPLIT_RATIO,
};

function clampSplitRatio(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, raw));
}

function normalizeSecondaryPane(raw: unknown): PersistedSecondaryPane | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const edge = record.edge === 'left' || record.edge === 'right' ? record.edge : null;
  if (!id || !edge) return null;
  return { id, edge };
}

function normalizeSessionTabs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tabs: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tabs.push(id);
    if (tabs.length >= MAX_RESTORED_TABS) break;
  }
  return tabs;
}

export function loadPersistedSessionWorkspace(
  storage?: Pick<Storage, 'getItem'> | null,
): PersistedSessionWorkspace {
  try {
    const target = storage === undefined ? globalThis.window?.localStorage : storage;
    const raw = target?.getItem(SESSION_WORKSPACE_STORAGE_KEY);
    if (!raw) return { ...EMPTY_SESSION_WORKSPACE, sessionTabs: [] };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...EMPTY_SESSION_WORKSPACE, sessionTabs: [] };
    }
    const record = parsed as Record<string, unknown>;
    return {
      sessionTabs: normalizeSessionTabs(record.sessionTabs),
      secondaryPane: normalizeSecondaryPane(record.secondaryPane),
      splitRatio: clampSplitRatio(record.splitRatio),
    };
  } catch {
    return { ...EMPTY_SESSION_WORKSPACE, sessionTabs: [] };
  }
}

export function persistSessionWorkspace(
  state: PersistedSessionWorkspace,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const target = storage === undefined ? globalThis.window?.localStorage : storage;
    if (!target) return;
    const normalized: PersistedSessionWorkspace = {
      sessionTabs: normalizeSessionTabs(state.sessionTabs),
      secondaryPane: normalizeSecondaryPane(state.secondaryPane),
      splitRatio: clampSplitRatio(state.splitRatio),
    };
    target.setItem(SESSION_WORKSPACE_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // 浏览器存储受限时静默忽略，不阻断当前会话操作。
  }
}

export function reconcilePersistedSessionWorkspace(
  state: PersistedSessionWorkspace,
  validSessionIds: ReadonlySet<string>,
  activeSessionId: string | null,
  detachedSessionIds?: ReadonlySet<string>,
): PersistedSessionWorkspace {
  const sessionTabs = normalizeSessionTabs(state.sessionTabs).filter(
    (id) => validSessionIds.has(id) && !detachedSessionIds?.has(id),
  );
  const secondaryCandidate = normalizeSecondaryPane(state.secondaryPane);
  const secondaryPane =
    secondaryCandidate &&
    validSessionIds.has(secondaryCandidate.id) &&
    secondaryCandidate.id !== activeSessionId &&
    !detachedSessionIds?.has(secondaryCandidate.id)
      ? secondaryCandidate
      : null;
  return {
    sessionTabs,
    secondaryPane,
    splitRatio: clampSplitRatio(state.splitRatio),
  };
}
