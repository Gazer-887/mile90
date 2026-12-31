import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useCallback, useMemo, useState } from 'react';
import { Check, Clock, ShieldAlert, X } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { formatRelativeTime } from '@renderer/utils/format';
import { TeamBadge } from './team-badge';
import { deriveMemberDisplayState, TEAM_BADGE_SIZES } from './team-view-model';
import {
  APPROVAL_ACTION_LABELS,
  approvalActionNote,
  approvalRiskNote,
  respondMemberApproval,
  type MemberPendingApproval,
} from './team-approvals';
import type { BoardMessage, TeamMember } from '@shared/contracts';

/**
 * 成员审批清单（看板抽屉）。
 *
 * 为什么是抽屉而不是横幅：一条横幅只能显示一条审批，而成员可能同时卡三条；
 * 抽屉能列出全部、按危险度排序、逐条处置，也不会把主会话正文挤窄。
 *
 * 文案纪律：不出现 `timedOut` / `crossWorkspace` / `default` 这类内部词；
 * 每个动作都说清「会做什么、有什么后果」，用户不该靠猜。
 *
 * 结果态（P0-2）：已批准/已拒绝/已超时的卡片不凭空蒸发——转成结果态停留几秒，
 * 让用户看见「我刚才那一下真的生效了」。结果态不可再操作（按钮换成结论）。
 */
export interface ApprovalDrawerProps {
  approvals: readonly MemberPendingApproval[];
  members: readonly TeamMember[];
  messages: readonly BoardMessage[];
  onRefresh: () => void;
  /** 定位到该成员的留言（复用「只看它的留言」）。 */
  onShowMember?: (memberName: string) => void;
}

function isSettled(item: MemberPendingApproval): boolean {
  return item.state === 'resolved' || item.state === 'timedOut';
}

/** 结果态的人话结论（不甩英文枚举）。 */
function settledLabel(item: MemberPendingApproval): string {
  if (item.state === 'timedOut') return t('team.approvalExpired');
  if (item.decision === 'approved') return t('team.approvalApproved');
  if (item.decision === 'denied') return t('team.approvalDenied');
  return t('team.approvalHandled');
}

export const ApprovalDrawer: React.FC<ApprovalDrawerProps> = ({
  approvals,
  members,
  messages,
  onRefresh,
  onShowMember,
}) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reasonFor, setReasonFor] = useState<string | null>(null);
  const [reasonText, setReasonText] = useState('');

  useI18n();
  const memberById = useMemo(
    () => new Map(members.map((member) => [member.id, member])),
    [members],
  );
  const pendingCount = approvals.filter((item) => !isSettled(item)).length;

  const respond = useCallback(
    async (item: MemberPendingApproval, decision: 'approved' | 'denied', reason?: string) => {
      setBusyId(item.request.id);
      setNotice(null);
      try {
        const result = await respondMemberApproval({
          sessionId: item.sessionId,
          approvalId: item.request.id,
          decision,
          reason: reason ?? null,
        });
        setNotice(result.message);
        onRefresh();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : t('team.approvalSubmitFailed'));
      } finally {
        setBusyId(null);
        setReasonFor(null);
        setReasonText('');
      }
    },
    [onRefresh],
  );

  if (approvals.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
        <Check className="icon-24 text-[var(--status-success)]" aria-hidden="true" />
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          {t('team.noPendingApprovalRequests')}
        </div>
        <div className="max-w-[300px] text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('team.pendingApprovalVisibility')}
        </div>
      </div>
    );
  }

  return (
    <div className="thin-scrollbar h-full overflow-y-auto px-3 py-2.5">
      <div className="mb-2 flex items-center gap-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
        <ShieldAlert className="icon-12 text-[var(--status-ask)]" aria-hidden="true" />
        {pendingCount > 0 ? t('team.pendingApprovalOrder', { count: pendingCount }) : t('team.allApprovalRequestsHandled')}
      </div>

      {notice ? (
        <div
          role="status"
          className="mb-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
        >
          {notice}
        </div>
      ) : null}

      <div className="space-y-2">
        {approvals.map((item) => {
          const member = memberById.get(item.memberId) ?? null;
          // 用真实留言窗口派生成员态（不是 messages:[]）：正卡审批的成员往往刚 @ 了协调员，
          // 空窗口会把它画成「睡下」，与「等你批准」的语义自相矛盾（verifier-2 #287 视觉小疵）。
          const state = member
            ? deriveMemberDisplayState(member, { messages })
            : ('waiting-peer' as const);
          const risk = approvalRiskNote(item.request);
          const actionLabel = APPROVAL_ACTION_LABELS[item.request.action.actionType] ?? t('team.approvalRequired');
          const waiting = busyId === item.request.id;
          const showReason = reasonFor === item.request.id;
          const settled = isSettled(item);

          return (
            <div
              key={item.request.id}
              className={`rounded-[var(--radius-panel)] border px-2.5 py-2 ${
                settled
                  ? 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] opacity-80'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-island)]'
              }`}
            >
              <div className="flex items-center gap-2">
                {member ? (
                  <TeamBadge
                    role={member.role}
                    state={state}
                    size={TEAM_BADGE_SIZES.row}
                    name={item.memberName}
                    animate={false}
                  />
                ) : null}
                <span className="min-w-0 truncate text-[length:var(--fs-xs)] font-semibold text-[var(--text-primary)]">
                  {item.memberName}
                </span>
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--status-ask)_14%,transparent)] px-1.5 text-[length:var(--fs-count)] text-[var(--status-ask)]">
                  {actionLabel}
                </span>
                <span className="ml-auto shrink-0 inline-flex items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  <Clock className="icon-12" aria-hidden="true" />
                  {formatRelativeTime(item.request.requestedAt)}
                </span>
              </div>

              <div className="mt-1 break-words text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-secondary)]">
                {item.request.summary}
              </div>
              {item.request.consequence ? (
                <div className="mt-0.5 line-clamp-2 break-words text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {item.request.consequence}
                </div>
              ) : null}
              {!settled ? (
                <div className="mt-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {approvalActionNote(item.request)}
                </div>
              ) : null}
              {risk && !settled ? (
                <div className="mt-1 flex items-start gap-1 text-[length:var(--fs-count)] text-[var(--status-warning)]">
                  <ShieldAlert className="icon-12 mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0">{risk}</span>
                </div>
              ) : null}

              {settled ? (
                <div
                  role="status"
                  className={`mt-2 inline-flex items-center gap-1.5 rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--fs-xs)] ${
                    item.state === 'timedOut' || item.decision === 'denied'
                      ? 'bg-[color-mix(in_srgb,var(--status-danger)_12%,transparent)] text-[var(--status-danger)]'
                      : 'bg-[color-mix(in_srgb,var(--status-success)_12%,transparent)] text-[var(--status-success)]'
                  }`}
                >
                  {item.decision === 'approved' ? (
                    <Check className="icon-12" aria-hidden="true" />
                  ) : (
                    <X className="icon-12" aria-hidden="true" />
                  )}
                  {settledLabel(item)}
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="primary"
                    size="sm"
                    loading={waiting}
                    leftIcon={<Check className="icon-12" aria-hidden="true" />}
                    onClick={() => void respond(item, 'approved')}
                  >
                    {t('team.approve')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={waiting}
                    leftIcon={<X className="icon-12" aria-hidden="true" />}
                    onClick={() => {
                      setReasonFor(showReason ? null : item.request.id);
                      setReasonText('');
                    }}
                  >
                    {t('team.deny')}
                  </Button>
                  {onShowMember && member ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      leftIcon={<Clock className="icon-12" aria-hidden="true" />}
                      onClick={() => onShowMember(item.memberName)}
                    >
                      {t('team.viewMemberMessages')}
                    </Button>
                  ) : null}
                  <span className="ml-auto font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {item.request.expiresAt
                      ? t('team.approvalExpiresIn', { seconds: Math.max(0, Math.round((Date.parse(item.request.expiresAt) - Date.now()) / 1000)) })
                      : ''}
                  </span>
                </div>
              )}

              {showReason && !settled ? (
                <div className="mt-1.5">
                  <input
                    value={reasonText}
                    onChange={(event) => setReasonText(event.target.value)}
                    placeholder={t('team.approvalChangeSuggestion')}
                    aria-label={t('team.denyWithSuggestion', { name: item.memberName })}
                    className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
                  />
                  <div className="mt-1 flex justify-end gap-1.5">
                    <Button variant="ghost" size="sm" onClick={() => setReasonFor(null)}>
                      {t('team.cancel')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={waiting}
                      onClick={() => void respond(item, 'denied', reasonText)}
                    >
                      {t('team.confirmDenial')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
};

/** 顶部「有成员等你批准」提示条（图标 + 计数，点了进审批抽屉）。 */
export const ApprovalBannerButton: React.FC<{
  count: number;
  onClick: () => void;
}> = ({ count, onClick }) => {
  if (count <= 0) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[color-mix(in_srgb,var(--status-ask)_45%,transparent)] bg-[color-mix(in_srgb,var(--status-ask)_12%,transparent)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--status-ask)] hover:border-[var(--status-ask)]"
      title={t('team.pendingApprovalsCount', { count })}
    >
      <ShieldAlert className="icon-12" aria-hidden="true" />
      {t('team.pendingApprovalCount', { count })}
    </button>
  );
};

/** 单个审批的紧凑行（胶囊浮层 / 常驻面板里用）：一眼看清谁在等什么，一键批准/拒绝。 */
export const ApprovalInlineRow: React.FC<{
  approval: MemberPendingApproval;
  onRespond: (decision: 'approved' | 'denied') => void;
  busy?: boolean;
}> = ({ approval, onRespond, busy = false }) => {
  const settled = approval.state === 'resolved' || approval.state === 'timedOut';
  if (settled) {
    return (
      <div className="flex items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-1 opacity-80">
        <Check className="icon-12 shrink-0 text-[var(--status-success)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {approval.memberName} · {settledLabel(approval)}
        </span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-1 hover:bg-[var(--bg-hover)]">
      <ShieldAlert className="icon-12 shrink-0 text-[var(--status-ask)]" aria-hidden="true" />
      <span
        className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-primary)]"
        title={approval.request.summary}
      >
        {approval.memberName} · {APPROVAL_ACTION_LABELS[approval.request.action.actionType]}
      </span>
      <Button
        size="sm"
        variant="primary"
        className="min-h-[24px] px-1.5"
        loading={busy}
        leftIcon={<Check className="icon-12" aria-hidden="true" />}
        onClick={() => onRespond('approved')}
      >
        {t('team.approve')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="min-h-[24px] px-1.5"
        disabled={busy}
        leftIcon={<X className="icon-12" aria-hidden="true" />}
        onClick={() => onRespond('denied')}
      >
        {t('team.deny')}
      </Button>
    </div>
  );
};