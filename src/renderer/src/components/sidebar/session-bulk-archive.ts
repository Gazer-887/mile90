import type { Session } from '@shared/contracts';

/**
 * 批量归档的前端纯函数守卫（宿主侧 `SessionService.batchSetSessionArchived` 同步做权威兜底）。
 */

/** 运行中或等待审批的会话禁止被归档，避免打断正在推进的任务。 */
export function isSessionArchiveBlocked(session: Pick<Session, 'status' | 'archiveLeaseExpiresAt'>): boolean {
  return session.status === 'running' || session.status === 'waitingApproval' ||
    (session.archiveLeaseExpiresAt !== undefined && Date.parse(session.archiveLeaseExpiresAt) > Date.now());
}

/**
 * 项目 / 自建分组右键「一键归档空闲会话」候选收集：
 * - 跳过运行中 / 等待审批会话；
 * - 默认跳过置顶会话（置顶代表用户刻意钉在顶部，批量多选里可手动勾选，但一键清理不误伤）。
 */
export function collectQuickArchiveIds(sessions: readonly Session[]): string[] {
  const result: string[] = [];
  for (const session of sessions) {
    if (session.pinnedAt !== null) continue;
    if (isSessionArchiveBlocked(session)) continue;
    result.push(session.id);
  }
  return result;
}

/** 当前批量模式下允许勾选的会话 id 列表。 */
export function collectSelectableIds(
  sessions: readonly Session[],
  mode: 'active' | 'archived',
): string[] {
  if (mode === 'archived') return sessions.map((session) => session.id);
  return sessions.filter((session) => !isSessionArchiveBlocked(session)).map((session) => session.id);
}

/**
 * Shift 区间连选：按侧栏当前可见顺序从 `anchorId` 到 `targetId` 批量选中或取消选中，
 * 自动跳过被保护（运行中 / 等待审批）的条目。
 */
export function computeShiftRangeSelection(
  orderedVisibleIds: readonly string[],
  blockedIds: ReadonlySet<string>,
  anchorId: string | null,
  targetId: string,
  currentSelected: ReadonlySet<string>,
): Set<string> {
  const next = new Set(currentSelected);
  if (blockedIds.has(targetId)) return next;

  const targetIndex = orderedVisibleIds.indexOf(targetId);
  const anchorIndex = anchorId ? orderedVisibleIds.indexOf(anchorId) : -1;
  const shouldSelect = !currentSelected.has(targetId);

  if (targetIndex < 0 || anchorIndex < 0) {
    if (shouldSelect) next.add(targetId);
    else next.delete(targetId);
    return next;
  }

  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  for (let idx = start; idx <= end; idx += 1) {
    const id = orderedVisibleIds[idx];
    if (!id || blockedIds.has(id)) continue;
    if (shouldSelect) next.add(id);
    else next.delete(id);
  }
  return next;
}
