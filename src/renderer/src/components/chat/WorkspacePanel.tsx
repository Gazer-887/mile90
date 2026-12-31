import { classifySubagentRecovery } from '@renderer/utils/recovery-semantics';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isApprovalDeniedTurn } from '@renderer/components/chat/TimelineList';
import { StatusCapsuleSections } from '@renderer/components/chat/StatusCapsuleSections';
import {
  Activity,
  Bot,
  Check,
  Circle,
  Clock,
  Eye,
  FolderOpen,
  LayoutGrid,
  Loader2,
  MoreHorizontal,
  Play,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Sparkles,
  Square,
  Users,
  X,
} from 'lucide-react';
import type {
  ApprovalAuditRecord,
  FileChange,
  Message,
  PermissionMode,
  Session,
  SessionGoal,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentRunRecord,
  Team,
  TeamStatus,
  TodoItem,
  Turn,
} from '@shared/contracts';
import { Popover } from '@renderer/components/ui/Popover';
import { IconButton } from '@renderer/components/ui/IconButton';
import { Button } from '@renderer/components/ui/Button';
import {
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
} from '@renderer/components/ui/DropdownMenu';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { toolDisplayName } from '@renderer/utils/tool-display-name';
import { formatCompactCount } from '@renderer/utils/format';
import { TeamBadgeRow } from '@renderer/components/team/team-badge';
import {
  TEAM_BADGE_SIZES,
  TEAM_CAPSULE_WIDTH,
  TEAM_NARROW_CONTAINER_PX,
  TEAM_DANGER_BUTTON_STYLE,
  TEAM_PERMISSION_MODE_BADGES,
  isSystemMemberRole,
  memberDisplayName,
  mostUrgentState,
  planCapsule,
  resolveTeamStopResumeState,
  teamTotalTokens,
  type TeamDisplayState,
} from '@renderer/components/team/team-view-model';
import type { TeamSnapshot } from '@renderer/components/team/team-store';
import { EMPTY_TEAM_SNAPSHOT } from '@renderer/components/team/team-store';
import {
  respondMemberApproval,
  useMemberPendingApprovals,
  type MemberPendingApproval,
} from '@renderer/components/team/team-approvals';
import { ApprovalInlineRow } from '@renderer/components/team/TeamApprovalDrawer';
import { SubagentPromoteDraftCard } from '@renderer/components/chat/SubagentPromoteDraftCard';
import {
  fromSubagentPendingApproval,
  subagentRunStatusLabel,
  subagentTierLabel,
} from '@renderer/components/chat/subagent-store';

/**
 * 稳定的空待办/子代理数组。
 * 默认参数写成 `= []` 会每次渲染新建数组——依赖它的 effect 会成环（K-013）。
 */
const EMPTY_TODOS: TodoItem[] = [];
const EMPTY_SUBAGENT_RUNS: SubagentRunRecord[] = [];
const EMPTY_SUBAGENT_APPROVALS: SubagentPendingApproval[] = [];

const TEAM_STATE_KEY = {
  working: 'team.stateWorking',
  'needs-you': 'team.stateNeedsYou',
  'waiting-peer': 'team.stateWaitingPeer',
  parked: 'team.stateParked',
  done: 'team.stateDone',
  stopped: 'team.stateStopped',
  failed: 'team.stateFailed',
  archived: 'team.stateArchived',
  idle: 'team.idle',
} as const satisfies Record<TeamDisplayState, string>;

const PERMISSION_MODE_KEY = {
  full: 'team.permissionFull',
  autoEdit: 'team.permissionAutoEdit',
  smart: 'team.permissionSmart',
  ask: 'team.permissionAsk',
  readOnly: 'team.permissionReadOnly',
} as const satisfies Record<PermissionMode, string>;

function getStatusMeta(status: Session['status']): {
  text: string;
  toneClass: string;
  dotClass: string;
} {
  switch (status) {
    case 'running':
      return {
        text: t('team.inProgress'),
        toneClass: 'text-[var(--status-readonly)]',
        dotClass: 'bg-[var(--status-readonly)] animate-pulse-subtle',
      };
    case 'waitingApproval':
      return {
        text: t('team.waitingApproval'),
        toneClass: 'text-[var(--status-ask)]',
        dotClass: 'bg-[var(--status-ask)] animate-pulse-subtle',
      };
    case 'stopped':
      return {
        text: t('team.stopped'),
        toneClass: 'text-[var(--status-warning)]',
        dotClass: 'bg-[var(--status-warning)]',
      };
    case 'failed':
      return {
        text: t('team.sessionFailed'),
        toneClass: 'text-[var(--status-danger)]',
        dotClass: 'bg-[var(--status-danger)]',
      };
    case 'completed':
      return {
        text: t('team.completed'),
        toneClass: 'text-[var(--status-success)]',
        dotClass: 'bg-[var(--status-success)]',
      };
    default:
      return {
        text: t('team.idle'),
        toneClass: 'text-[var(--text-muted)]',
        dotClass: 'bg-[var(--text-muted)]',
      };
  }
}

export type CapsuleVisualState = 'attention' | 'running' | 'danger' | 'idle';

export function summarizeLiveSubagentRuns(
  runs: readonly SubagentRunRecord[],
  latestTurn?: Pick<Turn, 'startedAt' | 'status'> | null,
): { runningCount: number; failedCount: number } {
  const latestByIdentity = new Map<string, { run: SubagentRunRecord; index: number }>();
  runs.forEach((run, index) => {
    const key = run.childSessionId || run.id;
    const prev = latestByIdentity.get(key);
    if (!prev) {
      latestByIdentity.set(key, { run, index });
      return;
    }
    const prevStamp = prev.run.updatedAt || prev.run.createdAt || '';
    const nextStamp = run.updatedAt || run.createdAt || '';
    if (nextStamp > prevStamp || (nextStamp === prevStamp && index >= prev.index)) {
      latestByIdentity.set(key, { run, index });
    }
  });

  const turnFloor = latestTurn?.startedAt ?? null;
  let runningCount = 0;
  let failedCount = 0;
  for (const { run } of latestByIdentity.values()) {
    if (run.status === 'running') {
      runningCount += 1;
    } else if (run.status === 'failed') {
      const stamp = run.updatedAt || run.createdAt || '';
      if (!turnFloor || !stamp || stamp >= turnFloor) {
        failedCount += 1;
      }
    }
  }
  return { runningCount, failedCount };
}

export function resolveCapsuleVisualState(input: {
  sessionStatus: Session['status'];
  isDeniedStatus?: boolean;
  teamUrgent?: TeamDisplayState | null;
  pendingCount?: number;
  subagentNeedsYou?: boolean;
  runningSubagentCount?: number;
  failedSubagentCount?: number;
}): CapsuleVisualState {
  if (
    input.teamUrgent === 'needs-you' ||
    (input.pendingCount ?? 0) > 0 ||
    input.subagentNeedsYou ||
    input.sessionStatus === 'waitingApproval'
  ) {
    return 'attention';
  }
  if (input.teamUrgent === 'failed') {
    return 'danger';
  }
  if (
    input.teamUrgent === 'working' ||
    input.sessionStatus === 'running' ||
    (input.runningSubagentCount ?? 0) > 0
  ) {
    return 'running';
  }
  if (
    (!input.isDeniedStatus && input.sessionStatus === 'failed') ||
    (input.failedSubagentCount ?? 0) > 0
  ) {
    return 'danger';
  }
  return 'idle';
}

function renderAuditIcon(decision: ApprovalAuditRecord['decision']) {
  switch (decision) {
    case 'approved':
      return (
        <ShieldCheck
          className="icon-14 text-[var(--status-success)] shrink-0"
          aria-hidden="true"
        />
      );
    case 'denied':
      return (
        <ShieldX className="icon-14 text-[var(--status-warning)] shrink-0" aria-hidden="true" />
      );
    default:
      return <Clock className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />;
  }
}

function auditDecisionLabel(decision: ApprovalAuditRecord['decision']): string {
  switch (decision) {
    case 'approved':
      return t('team.approvalApproved');
    case 'denied':
      return t('team.approvalDenied');
    case 'pending':
      return t('team.approvalPending');
    case 'timedOut':
      return t('team.approvalTimedOut');
    case 'aborted':
      return t('team.approvalCancelled');
    default:
      return decision;
  }
}

/** 全队最紧急态 → 状态点颜色（没有队时不画）。 */
function teamDotClass(state: TeamDisplayState | null): string {
  switch (state) {
    case 'needs-you':
      return 'bg-[var(--status-ask)] animate-pulse-subtle';
    case 'failed':
      return 'bg-[var(--status-danger)]';
    case 'working':
      return 'bg-[var(--status-success)] animate-pulse-subtle';
    case 'waiting-peer':
      return 'bg-[var(--status-readonly)]';
    case 'done':
      return 'bg-[var(--status-success)]';
    default:
      return 'bg-[var(--text-muted)]';
  }
}

/** 团队胶囊左上圆点与外环同优先级对齐：避免外环已呈等待/失败告警而圆点仍显示运行中绿灯。 */
export function resolveTeamCapsuleDotClass(
  capsuleVisualState: CapsuleVisualState,
  teamUrgent: TeamDisplayState | null,
): string {
  switch (capsuleVisualState) {
    case 'attention':
      return 'bg-[var(--status-ask)] animate-pulse-subtle';
    case 'danger':
      return 'bg-[var(--status-danger)]';
    case 'running':
      return 'bg-[var(--status-success)] animate-pulse-subtle';
    default:
      return teamDotClass(teamUrgent);
  }
}

// ---------------------------------------------------------------- 团队卡（浮层顶部两行）

export interface TeamCardProps {
  team: Team;
  status: TeamStatus | null;
  messages: TeamSnapshot['messages'];
  busy: string | null;
  permissionMode?: PermissionMode;
  pendingApprovalMemberIds?: ReadonlySet<string>;
  onOpenBoard?: () => void;
  onStopAll?: () => void;
  onResumeAll?: () => void;
  onToggleReadonly?: (next: boolean) => void;
  onDisband?: () => void;
  /** 成员待决审批（P0-2）：有则在团队卡下方列出紧凑批准/拒绝行。 */
  approvals?: readonly MemberPendingApproval[];
  /** 答复一条成员审批（外层负责带成员 sessionId 提交 + 刷新）。 */
  onRespondApproval?: (
    approval: MemberPendingApproval,
    decision: 'approved' | 'denied',
  ) => void;
  /** 正在答复的审批 id（按钮 loading）。 */
  approvalBusyId?: string | null;
}

/**
 * 浮层最上方的团队卡，压成两行（既定裁决）。
 *
 * 导出理由：它需要被**真渲染**核验（截图与几何审计都调这一份）。
 * Radix Popover 的内容只在打开时挂载，SSR 里拿不到——内联在浮层里就只能靠手写替身截图，
 * 那等于自己画给自己看，不是证据。
 *
 * 第一行：队名 + `N 人 · M 干活 · token 合计`；第二行：徽章排 + 主按键 + ⋯菜单。
 * 为什么必须压成两行：浮层下面还有目标/待办、状态/路径、文件更改、授权记录四节
 * （既定结构不动），团队再占四五行情，用户真正要读的目标就被挤出屏幕了。
 *
 * ⋯菜单只放**真能用的**动作：宿主没给的开关（叙述者/监哨）不做假按钮——
 * 摆一个点了没反应的开关，比没有更糟。
 */
export const TeamCard: React.FC<TeamCardProps> = ({
  team,
  status,
  messages,
  busy,
  permissionMode,
  pendingApprovalMemberIds,
  onOpenBoard,
  onStopAll,
  onResumeAll,
  onToggleReadonly,
  onDisband,
  approvals = [],
  onRespondApproval,
  approvalBusyId = null,
}) => {
  useI18n();
  const members = status?.members ?? [];
  const totalTokens = teamTotalTokens(status?.memberUsage ?? [], status?.totalUsage ?? null);
  const cardPlan = planCapsule({
    members,
    messages,
    // 浮层团队卡不做窄窗折叠：传宽幅并显式禁用窄窗收口，避免成员徽章被塌缩成 [+N]。
    containerWidth: 640,
    allowNarrowCollapse: false,
    hasDiff: false,
    maxBadges: 6,
    pendingApprovalMemberIds,
  });
  const urgent = mostUrgentState(members, messages, pendingApprovalMemberIds);
  const stopResume = resolveTeamStopResumeState(members);
  const [memberCount = '', workingCount = ''] = cardPlan.countChip.split('·');
  const permBadge = permissionMode ? TEAM_PERMISSION_MODE_BADGES[permissionMode] : null;
  // 溢出名单也用展示名，否则悬停提示里会蹦出英文 id。
  const overflowNames = members
    .filter((member) => member.state !== 'killed' && !isSystemMemberRole(member.role))
    .slice(cardPlan.badges.length)
    .map((member) => memberDisplayName(member));

  return (
    <div className="space-y-2 p-3">
      {/* 头部拆为两行：第一行完整展示队名与状态徽章，第二行克制展示成员统计与用量，避免标题被挤成单字 */}
      <div className="space-y-1">
        <div className="flex min-w-0 items-center gap-1.5" data-team-card-header="title-row">
          <Users className="icon-14 shrink-0 text-[var(--status-readonly)]" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
            {team.title}
          </span>
          {team.teamReadonly ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--border-hairline)] px-1 text-[length:var(--fs-count)] text-[var(--status-readonly)]">
              <ShieldCheck className="icon-12" aria-hidden="true" />
              {t('team.readonly')}
            </span>
          ) : null}
          {permBadge ? (
            <span
              data-testid="team-capsule-permission-badge"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
            >
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${permBadge.dotClass}`} aria-hidden="true" />
              {permissionMode ? t(PERMISSION_MODE_KEY[permissionMode]) : null}
            </span>
          ) : null}
        </div>
        <div
          data-team-card-header="stats-row"
          className="pl-5 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]"
        >
          {t('team.cardStats', { members: memberCount, working: workingCount, tokens: formatCompactCount(totalTokens) })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <TeamBadgeRow
          badges={cardPlan.badges}
          overflow={cardPlan.overflow}
          overflowNames={overflowNames}
          size={24}
        />
        {urgent ? (
          <span className="inline-flex items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            <span className={`inline-block h-1.5 w-1.5 rounded-full ${teamDotClass(urgent)}`} />
            {t(TEAM_STATE_KEY[urgent])}
          </span>
        ) : null}

        <span className="ml-auto inline-flex items-center gap-1.5">
          {onOpenBoard ? <Button
            variant="primary"
            size="sm"
            leftIcon={<LayoutGrid className="icon-12" aria-hidden="true" />}
            onClick={onOpenBoard}
          >
            {t('team.board')}
          </Button> : null}
          {stopResume.action === 'stop' && onStopAll ? (
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busy === 'stop-all'}
              leftIcon={<Square className="icon-12" aria-hidden="true" />}
              onClick={onStopAll}
            >
              {t('team.stop')}
            </Button>
          ) : stopResume.action === 'resume' && onResumeAll ? (
            <Button
              variant="secondary"
              size="sm"
              loading={busy === 'resume-all'}
              leftIcon={<Play className="icon-12" aria-hidden="true" />}
              onClick={onResumeAll}
            >
              {t('team.resume')}
            </Button>
          ) : null}
          {onToggleReadonly || onDisband ? <DropdownMenu
            align="end"
            trigger={
              <IconButton label={t('team.teamMoreActions')} size="sm">
                <MoreHorizontal className="icon-16" aria-hidden="true" />
              </IconButton>
            }
          >
            <DropdownItem
              icon={<ShieldCheck className="icon-14" aria-hidden="true" />}
              title={t('team.teamReadonly')}
              subtitle={team.teamReadonly ? t('team.currentlyEnabled') : t('team.currentlyWritable')}
              selected={team.teamReadonly}
              rightText={team.teamReadonly ? t('team.on') : t('team.off')}
              disabled={!onToggleReadonly}
              onSelect={() => onToggleReadonly?.(!team.teamReadonly)}
            />
            <DropdownSeparator />
            <DropdownItem
              icon={<X className="icon-14" aria-hidden="true" />}
              title={t('team.disbandTeam')}
              subtitle={t('team.disbandTeamHint')}
              disabled={!onDisband}
              onSelect={() => onDisband?.()}
            />
          </DropdownMenu> : null}
        </span>
      </div>

      {/* 成员审批直达（P0-2）：有成员卡在审批时，团队卡下方直接给批准/拒绝行。
          不点进看板也能答——这是「高危审批直达」在胶囊侧的落点。 */}
      {approvals.length > 0 ? (
        <div className="space-y-0.5 border-t border-[var(--border-hairline)] pt-1.5">
          <div className="flex items-center gap-1.5 px-1.5 text-[length:var(--fs-count)] text-[var(--status-ask)]">
            <ShieldAlert className="icon-12" aria-hidden="true" />
            {t('team.membersAwaitingApproval')}
          </div>
          {approvals.map((approval) => (
            <ApprovalInlineRow
              key={approval.request.id}
              approval={approval}
              busy={approvalBusyId === approval.request.id}
              onRespond={(decision) => onRespondApproval?.(approval, decision)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
};

export interface TeamEmptyCardProps {
  busy: string | null;
  onCreateTeam?: () => void;
  onOpenBoard?: () => void;
}

/**
 * 胶囊浮层无队态入口：简洁克制的实体按键行，放在四节结构上方，
 * 让用户不记快捷键也能一眼找到组建团队与打开看板入口。
 */
export const TeamEmptyCard: React.FC<TeamEmptyCardProps> = ({
  busy,
  onCreateTeam,
  onOpenBoard,
}) => {
  useI18n();
  if (!onCreateTeam && !onOpenBoard) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
        <Users className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <span className="truncate font-medium">{t('team.team')}</span>
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {onCreateTeam ? (
          <Button
            variant="secondary"
            size="sm"
            loading={busy === 'create-team'}
            leftIcon={<Users className="icon-12" aria-hidden="true" />}
            onClick={onCreateTeam}
          >
            {t('team.createTeam')}
          </Button>
        ) : null}
        {onOpenBoard ? (
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<LayoutGrid className="icon-12" aria-hidden="true" />}
            onClick={onOpenBoard}
          >
            {onCreateTeam ? t('team.board') : t('team.openTeamBoard')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

export interface SubagentCapsuleSectionProps {
  runs: readonly SubagentRunRecord[];
  approvals: readonly SubagentPendingApproval[];
  showApprovalRows?: boolean;
  busy: string | null;
  approvalBusyId: string | null;
  onOpenSession?: (run: SubagentRunRecord) => void;
  onStopRun?: (runId: string) => void;
  onMergeToTeam?: () => void;
  onRespondApproval?: (
    approval: SubagentPendingApproval,
    decision: 'approved' | 'denied',
  ) => void;
  onPromoted?: (result: { profile: SubagentProfile; run: SubagentRunRecord }) => void;
}

/**
 * 状态胶囊浮层内的子代理段（Tier 1 临时子代理 + Tier 2 独立专员）。
 * 单人看会话直接打开工作台轻量 `'subagent-session'` 页签，不打开 4 标签团队重看板。
 */
export const SubagentCapsuleSection: React.FC<SubagentCapsuleSectionProps> = ({
  runs,
  approvals,
  busy,
  approvalBusyId,
  onOpenSession,
  onStopRun,
  onMergeToTeam,
  showApprovalRows = true,
  onRespondApproval,
  onPromoted,
}) => {
  useI18n();
  const [promoteRunId, setPromoteRunId] = useState<string | null>(null);
  const pendingApprovals = approvals.filter(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );
  const pendingRunIds = new Set(pendingApprovals.map((item) => item.runId));

  if (runs.length === 0 && pendingApprovals.length === 0) return null;

  return (
    <div className="space-y-2 p-3" data-testid="subagent-capsule-section">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <Bot className="icon-14 text-[var(--status-ask)] shrink-0" aria-hidden="true" />
          <span>{t('team.subagentsCount', { count: runs.length })}</span>
        </span>
        {runs.length >= 2 && onMergeToTeam ? (
          <Button
            size="sm"
            variant="secondary"
            loading={busy === 'merge-subagents'}
            leftIcon={<Users className="icon-12" aria-hidden="true" />}
            onClick={onMergeToTeam}
          >
            {t('team.mergeIntoTeam')}
          </Button>
        ) : null}
      </div>

      {showApprovalRows && onRespondApproval && pendingApprovals.length > 0 ? (
        <div className="space-y-0.5 rounded-[var(--radius-control)] border border-[color-mix(in_srgb,var(--status-ask)_35%,var(--border-hairline))] bg-[var(--bg-subtle)] p-1.5">
          <div className="flex items-center gap-1.5 px-1 text-[length:var(--fs-count)] text-[var(--status-ask)]">
            <ShieldAlert className="icon-12" aria-hidden="true" />
            {t('team.subagentPendingCount', { count: pendingApprovals.length })}
          </div>
          {pendingApprovals.map((approval) => (
            <ApprovalInlineRow
              key={approval.approvalId}
              approval={fromSubagentPendingApproval(approval)}
              busy={approvalBusyId === approval.approvalId}
              onRespond={(decision) => onRespondApproval?.(approval, decision)}
            />
          ))}
        </div>
      ) : null}

      <div className="max-h-56 space-y-1.5 overflow-y-auto thin-scrollbar pr-0.5">
        {runs.map((run) => {
          const isPersistent = run.tier === 'persistent' || Boolean(run.promotedSlug);
          const hasPending = pendingRunIds.has(run.id)
            || pendingApprovals.some(item => item.sessionId === run.childSessionId);
          const recovery = classifySubagentRecovery(run, { hasPendingApproval: hasPending });
          const statusLabel = subagentRunStatusLabel(run.status, hasPending);
          const canPromote = run.tier === 'ephemeral' && !run.promotedSlug;
          const isPromoteOpen = promoteRunId === run.id;

          return (
            <div
              key={run.id}
              data-subagent-capsule-run={run.id}
              className="space-y-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="shrink-0 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-1 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {subagentTierLabel(isPersistent ? 'persistent' : 'ephemeral')}
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">
                  {run.agentName}
                </span>
                <span
                  className={[
                    'shrink-0 text-[length:var(--fs-count)]',
                    hasPending
                      ? 'text-[var(--status-ask)]'
                      : run.status === 'running'
                        ? 'text-[var(--status-readonly)]'
                        : run.status === 'failed'
                          ? 'text-[var(--status-danger)]'
                          : 'text-[var(--text-muted)]',
                  ].join(' ')}
                >
                  {statusLabel}
                </span>
              </div>

              {recovery.riskLabelKey && (
                <div className="break-words text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {t(recovery.riskLabelKey)}
                </div>
              )}
              {run.taskSummary ? (
                <div
                  className="truncate text-[length:var(--fs-count)] text-[var(--text-muted)]"
                  title={run.taskSummary}
                >
                  {run.taskSummary}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                {run.status === 'running' && onStopRun ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    style={TEAM_DANGER_BUTTON_STYLE}
                    loading={busy === `stop-subagent:${run.id}`}
                    leftIcon={<Square className="icon-12" aria-hidden="true" />}
                    onClick={() => onStopRun(run.id)}
                  >
                    {t('team.stop')}
                  </Button>
                ) : null}
                {onOpenSession ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<Eye className="icon-12" aria-hidden="true" />}
                    data-subagent-recovery-action={recovery.action}
                    onClick={() => onOpenSession(run)}
                  >
                    {t('team.viewSession')}{recovery.labelKey && ` · ${t(recovery.labelKey)}`}
                  </Button>
                ) : null}
                {canPromote ? (
                  <Button
                    size="sm"
                    variant={isPromoteOpen ? 'primary' : 'secondary'}
                    leftIcon={<Sparkles className="icon-12" aria-hidden="true" />}
                    onClick={() => setPromoteRunId(isPromoteOpen ? null : run.id)}
                  >
                    {t('team.promote')}
                  </Button>
                ) : run.promotedSlug ? (
                  <span className="rounded-[var(--radius-badge)] bg-[var(--bg-island)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-success)]">
                    {t('team.promoted')}
                  </span>
                ) : null}
              </div>

              {isPromoteOpen ? (
                <SubagentPromoteDraftCard
                  runId={run.id}
                  onPromoted={(res) => {
                    setPromoteRunId(null);
                    onPromoted?.(res);
                  }}
                  onCancel={() => setPromoteRunId(null)}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- 胶囊

export interface WorkspaceTeamProps {
  /** 团队快照：缺省/null 时胶囊行为与改造前完全一致（零回归）。 */
  team?: TeamSnapshot | null;
  /** 打开团队看板（外层负责开页签）。 */
  onOpenTeamBoard?: () => void;
  /** 无队时直接从胶囊触发建队（外层透传）。 */
  onCreateTeam?: (input?: { title?: string; templateId?: string | null }) => Promise<{ ok: boolean; message: string }> | void;
  onStopAllTeam?: () => Promise<{ ok: boolean; message: string }>;
  onResumeAllTeam?: () => Promise<{ ok: boolean; message: string }>;
  onSetTeamReadonly?: (readonly: boolean) => Promise<{ ok: boolean; message: string }>;
  onDisbandTeam?: () => Promise<{ ok: boolean; message: string }>;
  /**
   * 胶囊可用宽度（像素）的显式声明。
   *
   * 为什么需要：窄窗口径靠 `ResizeObserver` 量容器，但**没有布局引擎的环境**
   * （SSR 出图、离屏证据渲染、组件预览）永远量不到——那时会一直停在初始的宽档，
   * 于是「256px 容器里也画满徽章串、把摘要挤没」这种错在出图里看不出来。
   * 真机不传它（走测量）；出图/预览显式传，才是对真实窄窗的诚实还原。
   */
  containerWidthOverride?: number;
}

export interface WorkspaceStatusCapsuleProps extends WorkspaceTeamProps {
  session: Session;
  turns: Turn[];
  fileChanges: FileChange[];
  approvalAudits: ApprovalAuditRecord[];
  onOpenFileDiff: (change: FileChange) => void;
  goal?: SessionGoal | null;
  /** 模型维护的待办清单；摘要显示进度，浮层展开看全量。 */
  todos?: TodoItem[];
  /** G4 独立子代理（Tier 1 临时 + Tier 2 独立专员）。 */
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
  /** 本会话全部消息（E-13 资产箱：附件按 path+sha256 去重）。 */
  messages?: readonly Message[];
  /** 本会话用过的技能（`activate_skill` 与斜杠强制激活合并去重）。 */
  usedSkills?: readonly string[];
  /** 打开附件预览（先关 Popover 再开，避免 z-index 倒挂）。 */
  onOpenAttachment?: (path: string, sha256: string | null) => void;
}

const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_USED_SKILLS: readonly string[] = [];

export const WorkspaceStatusCapsule: React.FC<WorkspaceStatusCapsuleProps> = ({
  session,
  turns,
  fileChanges,
  approvalAudits,
  onOpenFileDiff,
  /** 目标：待办与目标进度已统一到输入台上栏，胶囊不再消费该字段（保留契约供调用方透传）。 */
  goal: _goal = null,
  todos = EMPTY_TODOS,
  team = null,
  onOpenTeamBoard,
  onCreateTeam,
  onStopAllTeam,
  onResumeAllTeam,
  onSetTeamReadonly,
  onDisbandTeam,
  containerWidthOverride,
  subagentRuns = EMPTY_SUBAGENT_RUNS,
  subagentApprovals = EMPTY_SUBAGENT_APPROVALS,
  onOpenSubagentSession,
  onStopSubagentRun,
  onMergeSubagentsToTeam,
  onRespondSubagentApproval,
  onSubagentPromoted,
  messages = EMPTY_MESSAGES,
  usedSkills = EMPTY_USED_SKILLS,
  onOpenAttachment,
}) => {
  useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [confirmDisband, setConfirmDisband] = useState(false);
  const hostRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [notice]);
  /**
   * 胶囊可用宽度。缺省给「宽档」的假定值（640），**不是** 300：
   * 300 低于 480 的窄容器阈值，首帧会先画成计数徽、测量完再翻成徽章串，
   * 用户看到一次可见的跳变（真机审计拿到的 w=99/max=240 就是它的后果）。
   * 先假定宽、量到窄再收敛，跳变方向只在真窄窗发生一次，而且那才是真实结果。
   */
  const [hostWidth, setHostWidth] = useState<number>(
    typeof containerWidthOverride === 'number' && containerWidthOverride > 0
      ? containerWidthOverride
      : 640,
  );

  // 胶囊宽度按**它所在的容器**判定（Design.md 口径：不看视口）。
  // 右栏一开、左栏一收，视口没变但胶囊可用宽度会差上百像素。
  //
  // 三个必须避开的坑：
  // ① 不能量胶囊自己：上限只有 300px、窄窗阈值 480px，量自己等于永远判窄；
  // ② 不能量直接父节点：那是 inline 包裹层，宽度等于胶囊本身（同样落入 ①）；
  // ③ 没有布局引擎时（SSR 出图/预览）测量根本不会触发——显式 override 直接生效。
  // 有 override 时不挂 observer：它的语义就是「这一帧按给定宽度呈现」。
  useEffect(() => {
    if (typeof containerWidthOverride === 'number' && containerWidthOverride > 0) {
      setHostWidth(containerWidthOverride);
      return undefined;
    }
    const el = hostRef.current;
    if (!el) return undefined;
    let target: HTMLElement | null = el.parentElement;
    while (target && target.getBoundingClientRect().width <= 0) {
      target = target.parentElement;
    }
    const container = target ?? el.parentElement ?? el;
    const measure = (width: number) => {
      if (width > 0) setHostWidth(width);
    };
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(container);
    measure(container.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, [containerWidthOverride]);

  const latestTurn = turns.at(-1) ?? null;
  const isDeniedStatus =
    session.status === 'failed' && latestTurn !== null && isApprovalDeniedTurn(latestTurn);
  const statusInfo = isDeniedStatus
    ? {
        text: t('team.approvalDenied'),
        toneClass: 'text-[var(--status-warning)]',
        dotClass: 'bg-[var(--status-warning)]',
      }
    : getStatusMeta(session.status);

  const hasUnknownLineCount = fileChanges.some(
    (c) => c.addedLines === null || c.removedLines === null,
  );
  const totalAdded = hasUnknownLineCount
    ? null
    : fileChanges.reduce((acc, c) => acc + (c.addedLines ?? 0), 0);
  const totalRemoved = hasUnknownLineCount
    ? null
    : fileChanges.reduce((acc, c) => acc + (c.removedLines ?? 0), 0);

  let capsuleSummary = statusInfo.text;
  if (session.status === 'running') {
    capsuleSummary = turns.length > 0 ? t('team.runningTurn', { count: turns.length }) : t('team.inProgress');
  } else if (session.status === 'waitingApproval') {
    capsuleSummary = t('team.waitingApproval');
  } else if (fileChanges.length > 0 && session.status === 'completed') {
    capsuleSummary = t('team.changedItems', { count: fileChanges.length });
  } else if (turns.length > 0 && session.status === 'completed') {
    capsuleSummary = t('team.completedTurn', { count: turns.length });
  }

  /**
   * 待办一律固定在输入台上栏右轨首位。
   *
   * 这里**不再**按 workMode 分裂、也不再往摘要里拼「待办 6/9」：
   * 旧行为会与 Goal 轮次拼成「0/10 6/9」双分数裸拼，且 Plan/Goal 模式下待办直接消失。
   * 顶栏胶囊保留状态与团队摘要，待办只由下方面板与输入台上栏呈现。
   */

  const teamReady = team?.team != null;
  const teamMembers = team?.status?.members ?? [];
  const teamMessages: TeamSnapshot['messages'] = team?.messages ?? [];

  /**
   * 成员审批上浮（P0-2）：胶囊与看板读同一套订阅逻辑（事件 + 聚合）。
   * 无团队时传稳定空快照（hook 内部判 phase/team，不会真查），保证 hook 调用顺序稳定。
   */
  const approvalWatch = useMemberPendingApprovals(team ?? EMPTY_TEAM_SNAPSHOT, memberDisplayName);
  const pendingApprovals = approvalWatch.approvals.filter(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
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
    [approvalWatch.refresh],
  );

  const pendingSubagentApprovals = subagentApprovals.filter(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );
  const { runningCount: runningSubagentCount, failedCount: failedSubagentCount } =
    summarizeLiveSubagentRuns(subagentRuns, latestTurn);
  const totalPendingCount = pendingApprovals.length + pendingSubagentApprovals.length;

  const respondSubagentApprovalInline = useCallback(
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
        .catch((err) => {
          setNotice(err instanceof Error ? err.message : t('team.actionFailed'));
        })
        .finally(() => {
          setApprovalBusyId(null);
        });
    },
    [onRespondSubagentApproval],
  );

  const capsulePlan = useMemo(
    () =>
      teamReady
        ? planCapsule({
            members: teamMembers,
            messages: teamMessages,
            containerWidth: hostWidth,
            hasDiff: fileChanges.length > 0,
            maxBadges: 3,
            pendingApprovalMemberIds: approvalWatch.pendingMemberIds,
          })
        : null,
    [teamReady, teamMembers, teamMessages, hostWidth, fileChanges.length, approvalWatch.pendingMemberIds],
  );
  // 正卡在审批上的成员按「等你拍板」算最紧急态：状态点与摘要都要冒头（P0-2）。
  const urgent = teamReady
    ? mostUrgentState(teamMembers, teamMessages, approvalWatch.pendingMemberIds)
    : null;

  /**
   * 摘要优先级（既定裁决：只在团队真的有事等你时让位）：
   * 目标 > 待办 > 团队/子代理「等你拍板」 > 运行中子代理 > 会话轮次。
   */
  const teamNeedsYou = urgent === 'needs-you';
  const subagentNeedsYou = pendingSubagentApprovals.length > 0;
  const summaryText = teamNeedsYou
    ? t('team.teamUrgent', { state: t(TEAM_STATE_KEY[urgent]) })
    : subagentNeedsYou
      ? t('team.subagentAwaitingApproval')
      : capsuleSummary;
  const standaloneSummary = subagentNeedsYou
    ? t('team.subagentAwaitingApproval')
    : session.status === 'waitingApproval' || session.status === 'running'
      ? capsuleSummary
      : runningSubagentCount > 0
        ? failedSubagentCount > 0
          ? t('team.subagentRunningFailed', { running: runningSubagentCount, failed: failedSubagentCount })
          : t('team.subagentRunning', { count: runningSubagentCount })
        : !isDeniedStatus && session.status === 'failed'
          ? capsuleSummary
          : failedSubagentCount > 0
            ? t('team.subagentFailed', { count: failedSubagentCount })
            : capsuleSummary;
  const standaloneDotClass =
    subagentNeedsYou || totalPendingCount > 0
      ? 'bg-[var(--status-ask)] animate-pulse-subtle'
      : session.status === 'waitingApproval' || session.status === 'running'
      ? statusInfo.dotClass
      : runningSubagentCount > 0
        ? 'bg-[var(--status-success)] animate-pulse-subtle'
        : !isDeniedStatus && session.status === 'failed'
          ? statusInfo.dotClass
          : failedSubagentCount > 0
            ? 'bg-[var(--status-danger)]'
            : statusInfo.dotClass;
  const accessibleSummary = teamReady && capsulePlan ? summaryText : standaloneSummary;

  const runTeamAction = useCallback(
    async (key: string, action?: () => Promise<{ ok: boolean; message: string }>) => {
      if (!action) return;
      setBusy(key);
      setNotice(null);
      try {
        const result = await action();
        if (result.message) setNotice(result.message);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : t('team.actionFailed'));
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  // 窄容器先缩宽度、再缩徽章：宽度是硬约束（会顶破 header），
  // 徽章与 diff 是可让位的软内容。
  //
  // 窄档上限固定 240；只有容器本身比 240 还窄时才跟着再收（否则会溢出）。
  // 宽档上限 300，下限 160（再窄摘要就没有意义了）。
  const capsuleMaxWidth = capsulePlan?.narrow
    ? Math.min(TEAM_CAPSULE_WIDTH.narrow, Math.max(80, hostWidth))
    : Math.min(TEAM_CAPSULE_WIDTH.wide, Math.max(160, hostWidth));

  const diffNode =
    fileChanges.length > 0 && hostWidth >= TEAM_NARROW_CONTAINER_PX ? (
      <span className="inline-flex items-center gap-1 font-[family-name:var(--font-mono)] shrink-0 pl-1.5 border-l border-[var(--border-hairline)]">
        <span className="text-[var(--diff-add)]">
          {totalAdded === null ? '+—' : `+${totalAdded}`}
        </span>
        <span className="text-[var(--diff-del)]">
          {totalRemoved === null ? '-—' : `-${totalRemoved}`}
        </span>
      </span>
    ) : null;

  const capsuleVisualState = resolveCapsuleVisualState({
    sessionStatus: session.status,
    isDeniedStatus,
    teamUrgent: urgent,
    pendingCount: totalPendingCount,
    subagentNeedsYou,
    runningSubagentCount,
    failedSubagentCount,
  });

  return (
    <>
      <span ref={hostRef} className="inline-flex min-w-0">
        <Popover
          open={open}
          onOpenChange={setOpen}
          side="bottom"
          align="end"
          sideOffset={6}
          ariaLabel={t('team.workspaceStatus')}
          className="w-[340px] max-w-[calc(100vw-24px)] p-0"
          trigger={
            <button
              type="button"
              data-capsule-state={capsuleVisualState}
              aria-label={t('team.workspaceStatusSummary', { summary: accessibleSummary })}
              title={t('team.workspaceStatusHint')}
              className={[
                'status-capsule inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full min-w-0',
                'border border-[var(--border-hairline)] bg-[var(--bg-subtle)]',
                'hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
                'text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer',
                'transition-[background-color,border-color,box-shadow] duration-[var(--duration-micro)]',
                open ? 'bg-[var(--bg-active)] border-[var(--border-strong)]' : '',
              ].join(' ')}
              // 240 → 300 的宽度预算：多出来的是那串徽章；窄容器回退 240 并缩成计数徽。
              style={{ maxWidth: capsuleMaxWidth }}
            >
              {teamReady && capsulePlan ? (
                <>
                  {/* 状态点与外环同优先级：避免主会话待审批/出错时点位仍呈绿灯。 */}
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${resolveTeamCapsuleDotClass(capsuleVisualState, urgent)}`}
                    aria-hidden="true"
                  />
                  {/* 有成员等批准时亮一枚盾牌计数（P0-2）：点开浮层即可直接批准/拒绝。 */}
                  {totalPendingCount > 0 ? (
                    <span
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[color-mix(in_srgb,var(--status-ask)_16%,transparent)] px-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--status-ask)]"
                      title={t('team.pendingApprovalsCount', { count: totalPendingCount })}
                    >
                      <ShieldAlert className="icon-12" aria-hidden="true" />
                      {totalPendingCount}
                    </span>
                  ) : null}
                  {capsulePlan.narrow ? (
                    // 截断优先级第二档：徽章串缩成计数徽（`N·M` = 人数·干活数）。
                    <span
                      className="shrink-0 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]"
                      title={t('team.teamWorkingCount', { members: capsulePlan.countChip.split('·')[0] ?? '', working: capsulePlan.countChip.split('·')[1] ?? '' })}
                    >
                      {capsulePlan.countChip}
                    </span>
                  ) : (
                    <TeamBadgeRow
                      badges={capsulePlan.badges}
                      overflow={capsulePlan.overflow}
                      size={TEAM_BADGE_SIZES.capsule}
                      className="shrink-0 pr-1.5 border-r border-[var(--border-hairline)]"
                    />
                  )}
                  {/* 截断优先级最后一档才是摘要——它是唯一不可被替代的信息。 */}
                  <span className="team-capsule-summary truncate font-medium">{summaryText}</span>
                  {capsulePlan.showDiff ? diffNode : null}
                </>
              ) : (
                <>
                  <Activity
                    className="icon-14 text-[var(--text-muted)] shrink-0"
                    aria-hidden="true"
                  />
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${standaloneDotClass}`} />
                  {pendingSubagentApprovals.length > 0 ? (
                    <span
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[color-mix(in_srgb,var(--status-ask)_16%,transparent)] px-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--status-ask)]"
                      title={t('team.subagentApprovalsCount', { count: pendingSubagentApprovals.length })}
                    >
                      <ShieldAlert className="icon-12" aria-hidden="true" />
                      {pendingSubagentApprovals.length}
                    </span>
                  ) : null}
                  {subagentRuns.length > 0 ? (
                    <span
                      className="shrink-0 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]"
                      title={t('team.independentSubagentCount', { count: subagentRuns.length })}
                    >
                      {subagentRuns.length}
                    </span>
                  ) : null}
                  <span className="team-capsule-summary truncate font-medium">
                    {standaloneSummary}
                  </span>
                  {diffNode}
                </>
              )}
            </button>
          }
        >
          <div className="divide-y divide-[var(--border-hairline)] text-[length:var(--fs-xs)]">
            {teamReady && team?.team ? (
              <TeamCard
                team={team.team}
                status={team.status}
                messages={teamMessages}
                busy={busy}
                permissionMode={session.permissionMode}
                pendingApprovalMemberIds={approvalWatch.pendingMemberIds}
                onOpenBoard={() => {
                  setOpen(false);
                  onOpenTeamBoard?.();
                }}
                onStopAll={() => {
                  setOpen(false);
                  setConfirmStopAll(true);
                }}
                onResumeAll={() =>
                  void runTeamAction('resume-all', () =>
                    onResumeAllTeam
                      ? onResumeAllTeam()
                      : Promise.resolve({
                          ok: false,
                          message: t('team.resumeUnavailable'),
                        }),
                  )
                }
                onToggleReadonly={(next) =>
                  void runTeamAction('readonly', () =>
                    onSetTeamReadonly
                      ? onSetTeamReadonly(next)
                      : Promise.resolve({
                          ok: false,
                          message: t('team.readonlyUnavailable'),
                        }),
                  )
                }
                onDisband={() => {
                  setOpen(false);
                  setConfirmDisband(true);
                }}
                approvals={approvalWatch.approvals}
                onRespondApproval={respondApproval}
                approvalBusyId={approvalBusyId}
              />
            ) : team?.phase !== 'unsupported' && (onCreateTeam || onOpenTeamBoard) ? (
              <TeamEmptyCard
                busy={busy}
                onCreateTeam={
                  onCreateTeam
                    ? () =>
                        void runTeamAction('create-team', async () => {
                          const res = await onCreateTeam();
                          if (!res || res.ok) setOpen(false);
                          return res ?? { ok: true, message: '' };
                        })
                    : undefined
                }
                onOpenBoard={
                  onOpenTeamBoard
                    ? () => {
                        setOpen(false);
                        onOpenTeamBoard();
                      }
                    : undefined
                }
              />
            ) : null}
            <SubagentCapsuleSection
              runs={subagentRuns}
              approvals={subagentApprovals}
              busy={busy}
              approvalBusyId={approvalBusyId}
              onOpenSession={
                onOpenSubagentSession
                  ? (run) => {
                      setOpen(false);
                      onOpenSubagentSession(run);
                    }
                  : undefined
              }
              onStopRun={
                onStopSubagentRun
                  ? (runId) =>
                      void runTeamAction(`stop-subagent:${runId}`, async () => {
                        const res = await onStopSubagentRun(runId);
                        return res ?? { ok: true, message: t('team.subagentStopRequested') };
                      })
                  : undefined
              }
              onMergeToTeam={
                onMergeSubagentsToTeam
                  ? () =>
                      void runTeamAction('merge-subagents', async () => {
                        const res = await onMergeSubagentsToTeam();
                        if (!res || res.ok) setOpen(false);
                        return res ?? { ok: true, message: t('team.mergedIntoTeam') };
                      })
                  : undefined
              }
              onRespondApproval={respondSubagentApprovalInline}
              onPromoted={(res) => {
                setNotice(t('team.promotedNamedAgent', { name: res.profile.name }));
                onSubagentPromoted?.(res);
              }}
            />
            {notice ? (
              <div role="status" className="px-3 py-2 text-[var(--text-secondary)]">
                {notice}
              </div>
            ) : null}

            {todos.length > 0 ? (
              <div className="p-3 space-y-2" data-capsule-todos="true">
                <div className="space-y-1">
                    <div className="font-medium text-[var(--text-secondary)]">
                      {t('team.todosProgress', {
                        completed: todos.filter((todo) => todo.status === 'completed').length,
                        total: todos.length,
                      })}
                    </div>
                    <div className="space-y-0.5 max-h-40 overflow-y-auto thin-scrollbar">
                      {todos.map((todo) => (
                        <div
                          key={todo.id}
                          className="flex items-start gap-1.5 py-0.5 text-[var(--text-primary)]"
                        >
                          <span className="mt-0.5 shrink-0">
                            {todo.status === 'completed' ? (
                              <Check
                                className="icon-12 text-[var(--status-success)]"
                                aria-hidden="true"
                              />
                            ) : todo.status === 'in_progress' ? (
                              <Loader2
                                className="icon-12 text-[var(--status-readonly)]"
                                aria-hidden="true"
                              />
                            ) : (
                              <Circle
                                className="icon-12 text-[var(--text-muted)]"
                                aria-hidden="true"
                              />
                            )}
                          </span>
                          <span
                            className={[
                              'min-w-0 break-words',
                              todo.status === 'completed'
                                ? 'text-[var(--text-muted)] line-through'
                                : '',
                            ].join(' ')}
                          >
                            {todo.content}
                          </span>
                        </div>
                      ))}
                    </div>
                </div>
              </div>
            ) : null}

            <div className="p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${statusInfo.dotClass}`} />
                  <span
                    className={`font-semibold text-[length:var(--fs-sm)] ${statusInfo.toneClass}`}
                  >
                    {statusInfo.text}
                  </span>
                </div>
                <span className="text-[var(--text-muted)] truncate">
                  {t('team.roundsTotal', { count: turns.length })}{latestTurn?.modelId ? ` · ${latestTurn.modelId}` : ''}
                </span>
              </div>

              <div
                className="flex items-center gap-1.5 px-2 py-1.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                title={session.workspaceRoot}
              >
                <FolderOpen
                  className="icon-14 text-[var(--text-muted)] shrink-0"
                  aria-hidden="true"
                />
                <span className="truncate font-[family-name:var(--font-mono)]">
                  {session.workspaceRoot}
                </span>
              </div>
            </div>

            <StatusCapsuleSections
              fileChanges={fileChanges}
              messages={messages}
              usedSkills={usedSkills}
              onOpenFileDiff={onOpenFileDiff}
              onOpenAttachment={onOpenAttachment}
              onBeforeOpenItem={() => setOpen(false)}
            />

            {approvalAudits.length > 0 ? (
              <div className="p-3 space-y-1.5">
                <div className="text-[var(--text-secondary)] font-medium">
                  {t('team.auditCount', { count: approvalAudits.length })}
                </div>
                <div className="space-y-1 max-h-32 overflow-y-auto thin-scrollbar">
                  {approvalAudits.map((a) => (
                    <div
                      key={a.id}
                      className="flex items-center justify-between gap-2 py-0.5 text-[var(--text-secondary)]"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {renderAuditIcon(a.decision)}
                        <span className="truncate" title={a.summary}>
                          {toolDisplayName(a.toolName)} · {a.summary}
                        </span>
                      </div>
                      <span
                        className={[
                          'shrink-0',
                          a.decision === 'denied' ||
                          a.decision === 'timedOut' ||
                          a.decision === 'aborted'
                            ? 'text-[var(--status-danger)]'
                            : 'text-[var(--text-muted)]',
                        ].join(' ')}
                      >
                        {auditDecisionLabel(a.decision)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {fileChanges.length === 0 &&
            approvalAudits.length === 0 &&
            usedSkills.length === 0 &&
            !messages.some((message) => (message.attachments?.length ?? 0) > 0) ? (
              <div className="px-3 py-2.5 text-[var(--text-muted)]">
                {t('team.noRecords')}
              </div>
            ) : null}
          </div>
        </Popover>
      </span>

      <ModalDialog
        open={confirmStopAll}
        onOpenChange={setConfirmStopAll}
        title={t('team.confirmStopTeam')}
        description={t('team.stopTeamDescription')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmStopAll(false)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary" style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busy === 'stop-all'}
              onClick={() => {
                setConfirmStopAll(false);
                void runTeamAction('stop-all', () =>
                  onStopAllTeam
                    ? onStopAllTeam()
                    : Promise.resolve({ ok: false, message: t('team.stopTeamUnavailable') }),
                );
              }}
            >
              {t('team.stopAll')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.runningMembers', { count: teamMembers.filter((member) => member.state === 'working').length })}
        </div>
      </ModalDialog>

      <ModalDialog
        open={confirmDisband}
        onOpenChange={setConfirmDisband}
        title={t('team.confirmDisbandTeam')}
        description={t('team.disbandTeamDescription')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDisband(false)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary" style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busy === 'disband'}
              onClick={() => {
                setConfirmDisband(false);
                void runTeamAction('disband', () =>
                  onDisbandTeam
                    ? onDisbandTeam()
                    : Promise.resolve({ ok: false, message: t('team.disbandUnavailable') }),
                );
              }}
            >
              {t('team.disbandAndArchive')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.remainingMembers', { count: teamMembers.filter((member) => member.state === 'working').length })}
        </div>
      </ModalDialog>
    </>
  );
};

