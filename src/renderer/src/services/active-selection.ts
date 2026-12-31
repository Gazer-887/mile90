const ACTIVE_SESSION_STORAGE_KEY = 'jiushililu.active-session-id';
const ACTIVE_PROJECT_STORAGE_KEY = 'jiushililu.active-project-id';
const ACTIVE_PROJECT_EXPLICIT_NONE = '__global__';
let liveActiveSessionIdSnapshot: string | null | undefined = undefined;
let liveActiveProjectIdSnapshot: string | null | undefined = undefined;

export function loadInitialActiveSessionId(): string | null {
  if (liveActiveSessionIdSnapshot !== undefined) {
    return liveActiveSessionIdSnapshot;
  }
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function persistActiveSessionId(sessionId: string | null): void {
  const normalized = sessionId && sessionId.trim().length > 0 ? sessionId.trim() : null;
  liveActiveSessionIdSnapshot = normalized;
  try {
    if (normalized) {
      window.sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, normalized);
    } else {
      window.sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    }
  } catch {
    // 会话存储不可用时仅保留内存态。
  }
}

export function hasPersistedActiveProjectSelection(): boolean {
  if (liveActiveProjectIdSnapshot !== undefined) {
    return true;
  }
  try {
    return window.sessionStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadInitialActiveProjectId(): string | null {
  if (liveActiveProjectIdSnapshot !== undefined) {
    return liveActiveProjectIdSnapshot;
  }
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
    if (!raw || raw === ACTIVE_PROJECT_EXPLICIT_NONE) return null;
    return raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function persistActiveProjectId(projectId: string | null): void {
  const normalized = projectId && projectId.trim().length > 0 ? projectId.trim() : null;
  liveActiveProjectIdSnapshot = normalized;
  try {
    window.sessionStorage.setItem(
      ACTIVE_PROJECT_STORAGE_KEY,
      normalized ?? ACTIVE_PROJECT_EXPLICIT_NONE,
    );
  } catch {
    // 会话存储不可用时仅保留内存态。
  }
}

export function resolveInitActiveProjectId(
  currentProjectId: string | null,
  projects: ReadonlyArray<{ id: string }>,
  hostActiveProjectId: string | null,
  hasExplicitSelection: boolean,
): string | null {
  if (currentProjectId && projects.some((p) => p.id === currentProjectId)) {
    return currentProjectId;
  }
  if (hasExplicitSelection && currentProjectId === null) {
    return null;
  }
  return hostActiveProjectId;
}
