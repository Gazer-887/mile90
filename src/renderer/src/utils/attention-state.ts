import type { ScopedBackgroundTaskSummary, SessionStatus } from '@shared/contracts';

type PendingKind = 'approval' | 'question' | 'vault' | 'member_approval' | 'subagent_approval';
type PendingSource = {
  id?: string; requestId?: string; approvalId?: string; request?: { id: string };
  state?: string; resolved?: boolean; timedOut?: boolean;
};

export function canonicalPendingKey(kind: PendingKind, requestId: string) {
  return (kind.endsWith('approval') ? 'approval' : kind) + ':' + requestId;
}

export function dedupePendingAttentionItems(input: {
  approvals?: readonly PendingSource[];
  questions?: readonly PendingSource[];
  vaultRequests?: readonly PendingSource[];
  memberApprovals?: readonly PendingSource[];
  subagentApprovals?: readonly PendingSource[];
}) {
  const seen = new Set<string>();
  const items: { key: string; kind: PendingKind; requestId: string }[] = [];
  function add(kind: PendingKind, rows: readonly PendingSource[] = []) {
    for (const row of rows) {
      if (row.resolved || row.timedOut || row.state === 'resolved' || row.state === 'timedOut') continue;
      const requestId = row.requestId || row.request?.id || row.approvalId || row.id;
      if (!requestId) continue;
      const key = canonicalPendingKey(kind, requestId);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ key, kind, requestId });
    }
  }
  add('approval', input.approvals);
  add('question', input.questions);
  add('vault', input.vaultRequests);
  add('member_approval', input.memberApprovals);
  add('subagent_approval', input.subagentApprovals);
  return { items, pendingCount: items.length };
}

export function computeSessionAttention(input: {
  pendingCount: number; isUnread: boolean; runningBgCount: number; sessionStatus?: SessionStatus;
}) {
  return {
    pending_user: input.pendingCount,
    unread: input.isUnread,
    running_bg: input.runningBgCount,
    settled: input.sessionStatus === 'completed' || input.sessionStatus === 'failed' || input.sessionStatus === 'stopped',
  };
}

export function buildBatchedPendingNotice(newCount: number, labels: string[] = []) {
  return { count: newCount, labels: labels.slice(0, 3) };
}

export function classifyBackgroundTaskTone(task: Pick<ScopedBackgroundTaskSummary, 'status' | 'exitCode'>) {
  if (task.status === 'running' || task.status === 'killed') return task.status;
  return task.exitCode === 0 ? 'settled' : 'failed';
}
