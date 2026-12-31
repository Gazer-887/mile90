import type { ApprovalAuditRecord, ApprovalRequest } from '@shared/contracts';

export function isApprovalExpired(
  request: Pick<ApprovalRequest, 'expiresAt'>,
  nowMs: number,
): boolean {
  const expiresMs = Date.parse(request.expiresAt);
  if (!Number.isFinite(expiresMs)) return true;
  return nowMs >= expiresMs;
}

export interface PartitionedApprovals {
  active: ApprovalRequest[];
  expired: ApprovalRequest[];
}

export function partitionApprovals(
  requests: ApprovalRequest[],
  nowMs: number,
): PartitionedApprovals {
  const active: ApprovalRequest[] = [];
  const expired: ApprovalRequest[] = [];
  for (const request of requests) {
    if (isApprovalExpired(request, nowMs)) {
      expired.push(request);
    } else {
      active.push(request);
    }
  }
  return { active, expired };
}

export interface ApprovalNotice {
  key: string;
  approvalId: string;
  toolName: string;
  summary: string;
  reason: 'expired' | 'unconfirmed';
}

export function collectApprovalNotices(
  expiredRequests: ApprovalRequest[],
  audits: ApprovalAuditRecord[],
  activeIds: ReadonlySet<string>,
): ApprovalNotice[] {
  const notices: ApprovalNotice[] = [];
  const seen = new Set<string>();

  for (const request of expiredRequests) {
    if (activeIds.has(request.id) || seen.has(request.id)) continue;
    seen.add(request.id);
    notices.push({
      key: `expired-${request.id}`,
      approvalId: request.id,
      toolName: request.action.toolName,
      summary: request.summary,
      reason: 'expired',
    });
  }

  for (const audit of audits) {
    if (audit.decision !== 'pending') continue;
    if (activeIds.has(audit.approvalId) || seen.has(audit.approvalId)) continue;
    seen.add(audit.approvalId);
    notices.push({
      key: `stale-${audit.id}`,
      approvalId: audit.approvalId,
      toolName: audit.toolName,
      summary: audit.summary,
      reason: 'unconfirmed',
    });
  }

  return notices;
}
