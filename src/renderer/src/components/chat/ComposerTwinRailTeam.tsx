import React, { useCallback, useEffect, useState } from 'react';
import { LayoutGrid, ShieldAlert, ShieldCheck, Square } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import type {
  PermissionMode,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentRunRecord,
} from '@shared/contracts';
import type { TeamSnapshot } from '@renderer/components/team/team-store';
import { EMPTY_TEAM_SNAPSHOT } from '@renderer/components/team/team-store';
import {
  respondMemberApproval,
  useMemberPendingApprovals,
  type MemberPendingApproval,
} from '@renderer/components/team/team-approvals';
import { ApprovalInlineRow } from '@renderer/components/team/TeamApprovalDrawer';
import { fromSubagentPendingApproval } from './subagent-store';
import { memberDisplayName, resolveTeamStopResumeState, TEAM_DANGER_BUTTON_STYLE } from '@renderer/components/team/team-view-model';
import {
  SubagentCapsuleSection,
  TeamCard,
  TeamEmptyCard,
} from '@renderer/components/chat/WorkspacePanel';

/**
 * 输入台上栏「团队 / 子代理」浮层的真实内容（P30-2A · 11 项旧胶囊功能之一）。
 *
 * 为什么复用 WorkspacePanel 的 TeamCard / SubagentCapsuleSection：
 * 顶栏大胶囊退休后，团队卡、成员审批、子代理升格/停止/合入必须**还是同一份实现**——
 * 另抄一遍就会分叉成「胶囊里能停、输入台里停不了」。
 * 这里只补底栏的真实动作（打开看板 / 只读 / 急停 / 恢复 / 解散）与二次确认。
 */
export interface ComposerTwinRailTeamProps {
  team?: TeamSnapshot | null;
  permissionMode?: PermissionMode;
  onOpenTeamBoard?: () => void;
  onCreateTeam?: (input?: { title?: string; templateId?: string | null }) => Promise<{ ok: boolean; message: string }> | void;
  onStopAllTeam?: () => Promise<{ ok: boolean; message: string }>;
  onResumeAllTeam?: () => Promise<{ ok: boolean; message: string }>;
  onSetTeamReadonly?: (readonly: boolean) => Promise<{ ok: boolean; message: string }>;
  onDisbandTeam?: () => Promise<{ ok: boolean; message: string }>;
  subagentRuns?: readonly SubagentRunRecord[];
  subagentApprovals?: readonly SubagentPendingApproval[];
  onOpenSubagentSession?: (run: SubagentRunRecord) => void;
  onStopSubagentRun?: (runId: string) => Promise<{ ok: boolean; message: string }> | void;
  onMergeSubagentsToTeam?: () => Promise<{ ok: boolean; message: string }> | void;
  onRespondSubagentApproval?: (
    approval: SubagentPendingApproval,
    decision: 'approved' | 'denied',
  ) => Promise<{ ok: boolean; message: string }> | void;
  onSubagentPromoted?: (result: { profile: SubagentProfile; run: SubagentRunRecord }) => void;
}

const EMPTY_RUNS: readonly SubagentRunRecord[] = [];
const EMPTY_APPROVALS: readonly SubagentPendingApproval[] = [];

export const ComposerTwinRailTeam: React.FC<ComposerTwinRailTeamProps> = ({
  team = null,
  permissionMode,
  onOpenTeamBoard,
  onCreateTeam,
  onStopAllTeam,
  onResumeAllTeam,
  onSetTeamReadonly,
  onDisbandTeam,
  subagentRuns = EMPTY_RUNS,
  subagentApprovals = EMPTY_APPROVALS,
  onOpenSubagentSession,
  onStopSubagentRun,
  onMergeSubagentsToTeam,
  onRespondSubagentApproval,
  onSubagentPromoted,
}) => {
  const { t } = useI18n();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [confirmDisband, setConfirmDisband] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  const snapshot = team ?? EMPTY_TEAM_SNAPSHOT;
  const members = snapshot.status?.members ?? [];
  const messages = snapshot.messages;
  const approvalWatch = useMemberPendingApprovals(snapshot, memberDisplayName);
  const pendingApprovals = approvalWatch.approvals.filter(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );

  const runTeamAction = useCallback(
    async (key: string, action?: () => Promise<{ ok: boolean; message: string }> | void) => {
      if (!action) return;
      setBusy(key);
      setNotice(null);
      try {
        const result = await action();
        if (result && result.message) setNotice(result.message);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : t('team.actionFailed'));
      } finally {
        setBusy(null);
      }
    },
    [t],
  );

  const respondApproval = useCallback(
    (approval: MemberPendingApproval, decision: 'approved' | 'denied') => {
      setApprovalBusyId(approval.request.id);
      setNotice(null);
      void (async () => {
        try {
          const result = await respondMemberApproval({
            sessionId: approval.sessionId,
            approvalId: approval.request.id,
            decision,
          });
          if (result.ok) {
            const actionLabel = decision === 'approved' ? t('team.approvalApproved') : t('team.approvalDenied');
            setNotice(t('team.approvalRequestResult', { decision: actionLabel, name: approval.memberName }));
          } else if (result.message) {
            setNotice(result.message);
          }
          approvalWatch.refresh();
        } catch (err) {
          setNotice(err instanceof Error ? err.message : t('team.approvalSubmitFailed'));
        } finally {
          setApprovalBusyId(null);
        }
      })();
    },
    [approvalWatch, t],
  );

  const respondSubagentApproval = useCallback(
    (approval: SubagentPendingApproval, decision: 'approved' | 'denied') => {
      if (!onRespondSubagentApproval) return;
      setApprovalBusyId(approval.approvalId);
      setNotice(null);
      void Promise.resolve(onRespondSubagentApproval(approval, decision))
        .then((result) => {
          if (result && result.message) {
            setNotice(result.message);
          } else {
            const actionLabel = decision === 'approved' ? t('team.approvalApproved') : t('team.approvalDenied');
            setNotice(t('team.approvalRequestResult', { decision: actionLabel, name: approval.agentName }));
          }
        })
        .catch((err: unknown) => {
          setNotice(err instanceof Error ? err.message : t('team.actionFailed'));
        })
        .finally(() => setApprovalBusyId(null));
    },
    [onRespondSubagentApproval, t],
  );

  const pendingSubagents = subagentApprovals.filter(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );
  const teamReady = snapshot.team !== null;
  const { action: stopResume, workingCount } = resolveTeamStopResumeState(members);

  return (
    <div className="space-y-2">
      {pendingApprovals.length > 0 || pendingSubagents.length > 0 ? (
        <div data-twin-rail-pending-list className="space-y-1 rounded-[var(--radius-control)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] p-1.5">
          <div className="flex items-center gap-1 px-1 text-[var(--status-danger)]">
            <ShieldAlert className="icon-12" aria-hidden="true" />
            {t('chat.twinRailPending', { count: pendingApprovals.length + pendingSubagents.length })}
          </div>
          {pendingApprovals.map((approval) => (
            <ApprovalInlineRow key={approval.request.id} approval={approval}
              busy={approvalBusyId === approval.request.id}
              onRespond={(decision) => respondApproval(approval, decision)} />
          ))}
          {onRespondSubagentApproval ? pendingSubagents.map((approval) => (
            <ApprovalInlineRow key={approval.approvalId} approval={fromSubagentPendingApproval(approval)}
              busy={approvalBusyId === approval.approvalId}
              onRespond={(decision) => respondSubagentApproval(approval, decision)} />
          )) : null}
        </div>
      ) : null}
      {teamReady && snapshot.team ? (
        <TeamCard
          team={snapshot.team}
          status={snapshot.status}
          messages={messages}
          busy={busy}
          permissionMode={permissionMode}
          pendingApprovalMemberIds={approvalWatch.pendingMemberIds}
        />
      ) : snapshot.phase !== 'unsupported' && (onCreateTeam || onOpenTeamBoard) ? (
        <TeamEmptyCard
          busy={busy}
          onCreateTeam={
            onCreateTeam
              ? () => void runTeamAction('create-team', async () => {
                const res = await onCreateTeam();
                return res ?? { ok: true, message: '' };
              })
              : undefined
          }
          onOpenBoard={onOpenTeamBoard}
        />
      ) : (
        <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('team.noRecords')}</p>
      )}

      <SubagentCapsuleSection
        runs={subagentRuns}
        approvals={subagentApprovals}
        busy={busy}
        showApprovalRows={false}
        approvalBusyId={approvalBusyId}
        onOpenSession={onOpenSubagentSession}
        onStopRun={
          onStopSubagentRun
            ? (runId) => void runTeamAction(`stop-subagent:${runId}`, async () => {
              const res = await onStopSubagentRun(runId);
              return res ?? { ok: true, message: t('team.subagentStopRequested') };
            })
            : undefined
        }
        onMergeToTeam={
          onMergeSubagentsToTeam
            ? () => void runTeamAction('merge-subagents', async () => {
              const res = await onMergeSubagentsToTeam();
              return res ?? { ok: true, message: t('team.mergedIntoTeam') };
            })
            : undefined
        }
        onPromoted={(res) => {
          setNotice(t('team.promotedNamedAgent', { name: res.profile.name }));
          onSubagentPromoted?.(res);
        }}
      />

      {notice ? (
        <div role="status" className="rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2 py-1 text-[var(--text-secondary)]">
          {notice}
        </div>
      ) : null}

      {teamReady ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)] pt-2">
          {onOpenTeamBoard ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<LayoutGrid className="icon-12" aria-hidden="true" />}
              onClick={onOpenTeamBoard}
            >
              {t('team.board')}
            </Button>
          ) : null}
          {onSetTeamReadonly ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<ShieldCheck className="icon-12" aria-hidden="true" />}
              aria-pressed={snapshot.team?.teamReadonly ?? false}
              loading={busy === 'readonly'}
              onClick={() => void runTeamAction('readonly', () => onSetTeamReadonly(!(snapshot.team?.teamReadonly ?? false)))}
            >
              {t('team.teamReadonly')}
            </Button>
          ) : null}
          {stopResume === 'stop' && onStopAllTeam ? (
            <Button
              size="sm"
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              leftIcon={<Square className="icon-12" aria-hidden="true" />}
              loading={busy === 'stop-all'}
              onClick={() => setConfirmStopAll(true)}
            >
              {t('team.stopAll')}
            </Button>
          ) : stopResume === 'resume' && onResumeAllTeam ? (
            <Button
              size="sm"
              variant="secondary"
              loading={busy === 'resume-all'}
              onClick={() => void runTeamAction('resume-all', onResumeAllTeam)}
            >
              {t('team.resume')}
            </Button>
          ) : null}
          {onDisbandTeam ? (
            <IconButton
              size="sm"
              label={t('team.disbandTeam')}
              onClick={() => setConfirmDisband(true)}
            >
              <Square className="icon-12" aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      ) : null}

      <ModalDialog
        open={confirmStopAll}
        onOpenChange={setConfirmStopAll}
        title={t('team.confirmStopTeam')}
        description={t('team.stopTeamDescription')}
        footer={(
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmStopAll(false)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busy === 'stop-all'}
              onClick={() => {
                setConfirmStopAll(false);
                void runTeamAction('stop-all', onStopAllTeam);
              }}
            >
              {t('team.stopAll')}
            </Button>
          </>
        )}
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.runningMembers', { count: workingCount })}
        </div>
      </ModalDialog>

      <ModalDialog
        open={confirmDisband}
        onOpenChange={setConfirmDisband}
        title={t('team.confirmDisbandTeam')}
        description={t('team.disbandTeamDescription')}
        footer={(
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDisband(false)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busy === 'disband'}
              onClick={() => {
                setConfirmDisband(false);
                void runTeamAction('disband', onDisbandTeam);
              }}
            >
              {t('team.disbandAndArchive')}
            </Button>
          </>
        )}
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.remainingMembers', { count: workingCount })}
        </div>
      </ModalDialog>
    </div>
  );
};
