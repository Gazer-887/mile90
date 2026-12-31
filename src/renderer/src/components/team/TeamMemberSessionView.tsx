import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePenLine,
  FileText,
  RotateCcw,
  Search,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  FileChange,
  MemberUsage,
  Message,
  RunEvent,
  SessionDetail,
  TeamMember,
  TurnStatus,
} from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { applyRunEventToDetail } from '@renderer/utils/events';
import { toolDisplayName } from '@renderer/utils/tool-display-name';
import { formatCompactCount, formatRelativeTime } from '@renderer/utils/format';
import { TeamBadge } from './team-badge';
import {
  APPROVAL_ACTION_LABELS,
  approvalActionNote,
  approvalRiskNote,
  respondMemberApproval,
  type MemberPendingApproval,
} from './team-approvals';
import {
  memberDisplayName,
  TEAM_BADGE_SIZES,
  TEAM_DANGER_BUTTON_STYLE,
  TEAM_ROLE_LABELS,
  type TeamDisplayState,
} from './team-view-model';

export interface TeamMemberSessionViewProps {
  member: TeamMember;
  displayState: TeamDisplayState;
  memberUsage: MemberUsage | null;
  approvals: readonly MemberPendingApproval[];
  onRefreshApprovals: () => void;
  onBack: () => void;
  onStopMember: (member: TeamMember) => void;
  stopBusy?: boolean;
  hideBackButton?: boolean;
  roleLabelOverride?: string;
  headerExtra?: React.ReactNode;
}

const SESSION_REFRESH_THROTTLE_MS = 1200;

/**
 * 仅在结构性/终态事件到来时低频回拉完整会话快照。
 * 高频 `message.delta` 已由 `applyRunEventToDetail` 直接在内存增量投影，
 * 不再触发每 250ms 一次的全量 `getSession()` IPC 与 SQLite 读压。
 *
 * `usage.recorded` 与 `turn.model_switched` 同样必须回拉：它们不在内存投影里，
 * 不回拉的话头部 token 数与模型标签会整轮冻结到下一个终态事件。
 */
export function shouldRefreshMemberSessionOnEvent(event: RunEvent): boolean {
  switch (event.type) {
    case 'turn.completed':
    case 'turn.stopped':
    case 'turn.failed':
    case 'file.changed':
    case 'approval.requested':
    case 'approval.resolved':
    case 'session.compaction_changed':
    case 'message.completed':
    case 'usage.recorded':
    case 'turn.model_switched':
      return true;
    default:
      return false;
  }
}

function memberStatusLabel(state: TeamDisplayState, hasPendingApproval: boolean): string {
  if (hasPendingApproval || state === 'needs-you') return t('team.memberAwaitingApproval');
  switch (state) {
    case 'working':
      return t('team.memberWorking');
    case 'waiting-peer':
      return t('team.stateWaitingPeer');
    case 'done':
      return t('team.stateDone');
    case 'stopped':
      return t('team.stateStopped');
    case 'failed':
      return t('team.stateFailed');
    case 'archived':
      return t('team.stateArchived');
    case 'parked':
    case 'idle':
    default:
      return t('team.idle');
  }
}

function turnStatusLabel(status: TurnStatus): string {
  switch (status) {
    case 'running':
      return t('team.memberExecuting');
    case 'waitingApproval':
      return t('team.memberAwaitingApproval');
    case 'completed':
      return t('team.completed');
    case 'failed':
      return t('team.failed');
    case 'stopped':
      return t('team.stateStopped');
    default:
      return t('team.completed');
  }
}

function renderToolIcon(toolName: string | null | undefined): React.ReactNode {
  switch (toolName) {
    case 'read_file':
      return <FileText className="icon-14 shrink-0 text-[var(--status-readonly)]" aria-hidden="true" />;
    case 'write_file':
    case 'edit_file':
      return <FilePenLine className="icon-14 shrink-0 text-[var(--status-auto)]" aria-hidden="true" />;
    case 'search_code':
      return <Search className="icon-14 shrink-0 text-[var(--status-ask)]" aria-hidden="true" />;
    case 'run_command':
      return <Terminal className="icon-14 shrink-0 text-[var(--status-danger)]" aria-hidden="true" />;
    default:
      return <Wrench className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />;
  }
}

const ROLE_ORDER: Record<Message['role'], number> = {
  user: 0,
  tool: 1,
  assistant: 2,
  system: 3,
};

function compareMessageTime(a: Message, b: Message): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return ta - tb;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  return a.seq - b.seq;
}

/**
 * 按同一轮次 turnId 分组，并将单轮内消息重排为实际发生时间顺序：
 * `user -> tool（按 createdAt 升序）-> assistant -> system`。
 * 解决旧逻辑按消息最终完成时间戳把 tool 倒挂在最终回答下面的问题。
 */
export function orderMemberSessionMessages(messages: readonly Message[]): Message[] {
  if (messages.length <= 1) return [...messages];
  const groups = new Map<string, Array<{ msg: Message; index: number }>>();
  const turnOrder: string[] = [];

  messages.forEach((msg, index) => {
    const key = msg.turnId || msg.id;
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
      turnOrder.push(key);
    }
    bucket.push({ msg, index });
  });

  const ordered: Message[] = [];
  for (const key of turnOrder) {
    const bucket = groups.get(key)!;
    bucket.sort((a, b) => {
      const roleDiff = (ROLE_ORDER[a.msg.role] ?? 99) - (ROLE_ORDER[b.msg.role] ?? 99);
      if (roleDiff !== 0) return roleDiff;
      const timeDiff = compareMessageTime(a.msg, b.msg);
      if (timeDiff !== 0) return timeDiff;
      return a.index - b.index;
    });
    for (const item of bucket) {
      ordered.push(item.msg);
    }
  }
  return ordered;
}

const TOOL_SUMMARY_KEYS = [
  'command',
  'cmd',
  'path',
  'filePath',
  'file_path',
  'target',
  'query',
  'pattern',
  'action',
  'url',
  'name',
  'title',
] as const;

function summarizeObjectFields(obj: Record<string, unknown>): string {
  for (const key of TOOL_SUMMARY_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return String(val);
    }
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'ok' || key === 'status') continue;
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return `${key}: ${String(val)}`;
    }
  }
  return '';
}

export function formatToolInputSummary(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const inputObj =
        record.input && typeof record.input === 'object' && !Array.isArray(record.input)
          ? (record.input as Record<string, unknown>)
          : null;
      const summary =
        (inputObj ? summarizeObjectFields(inputObj) : '') || summarizeObjectFields(record);
      if (summary) {
        return summary.length > 80 ? `${summary.slice(0, 77)}…` : summary;
      }
    }
  } catch {
    // 非 JSON 时回退到首行摘要
  }
  const firstLine = trimmed.split('\n').find((line) => line.trim().length > 0)?.trim() ?? '';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
}

export function formatToolDetailContent(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return content;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // 非 JSON 或流式半截文本原样展示
  }
  return content;
}

const ToolCallRow: React.FC<{ message: Message }> = ({ message }) => {
  const [expanded, setExpanded] = useState(message.status === 'running');
  const inputSummary = useMemo(
    () => formatToolInputSummary(message.content ?? ''),
    [message.content],
  );
  const formattedDetail = useMemo(
    () => formatToolDetailContent(message.content ?? ''),
    [message.content],
  );
  const statusTone =
    message.status === 'failed'
      ? 'text-[var(--status-danger)]'
      : message.status === 'running'
        ? 'text-[var(--status-readonly)]'
        : 'text-[var(--text-muted)]';

  return (
    <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[length:var(--fs-xs)] hover:bg-[var(--bg-hover)]"
      >
        {expanded ? (
          <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        ) : (
          <ChevronRight className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        )}
        {renderToolIcon(message.toolName)}
        <span className="shrink-0 font-[family-name:var(--font-mono)] font-medium text-[var(--text-primary)]">
          {toolDisplayName(message.toolName)}
        </span>
        <span className={`shrink-0 text-[length:var(--fs-count)] ${statusTone}`}>
          {turnStatusLabel(message.status)}
        </span>
        {!expanded && inputSummary ? (
          <span
            data-tool-input-summary={message.id}
            className="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[var(--text-muted)]"
          >
            {inputSummary}
          </span>
        ) : null}
      </button>
      {expanded && formattedDetail ? (
        <pre
          data-tool-detail-json={message.id}
          className="thin-scrollbar m-0 max-h-64 overflow-y-auto border-t border-[var(--border-hairline)] px-3 py-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] leading-[var(--lh-base)] whitespace-pre-wrap break-words text-[var(--text-secondary)]"
        >
          {formattedDetail}
        </pre>
      ) : null}
    </div>
  );
};

const FileChangesStrip: React.FC<{ fileChanges: readonly FileChange[] }> = ({ fileChanges }) => {
  const [open, setOpen] = useState(false);
  if (fileChanges.length === 0) return null;
  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2 text-left text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]"
      >
        {open ? (
          <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        ) : (
          <ChevronRight className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        )}
        <span>{t('team.fileChanges')}</span>
        <span className="font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {t('team.itemCount', { count: fileChanges.length })}
        </span>
      </button>
      {open ? (
        <div className="mt-2 space-y-1 border-t border-[var(--border-hairline)] pt-2">
          {fileChanges.map((change) => (
            <div
              key={change.id}
              className="flex items-center gap-2 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
            >
              <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)]">
                {change.path}
              </span>
              <span className="shrink-0 font-[family-name:var(--font-mono)]">
                <span className="text-[var(--diff-add)]">+{change.addedLines ?? 0}</span>{' '}
                <span className="text-[var(--diff-del)]">-{change.removedLines ?? 0}</span>
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

const InlineApprovalCard: React.FC<{
  approval: MemberPendingApproval;
  busy: boolean;
  onRespond: (decision: 'approved' | 'denied', reason?: string) => void;
}> = ({ approval, busy, onRespond }) => {
  const [showReason, setShowReason] = useState(false);
  const [reasonText, setReasonText] = useState('');
  const settled = approval.state === 'resolved' || approval.state === 'timedOut';
  const actionLabel = APPROVAL_ACTION_LABELS[approval.request.action.actionType] ?? t('team.approvalRequired');
  const risk = approvalRiskNote(approval.request);

  return (
    <div className="rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--status-ask)_45%,transparent)] bg-[color-mix(in_srgb,var(--status-ask)_7%,var(--bg-island))] p-3">
      <div className="flex items-center gap-2">
        <ShieldAlert className="icon-14 shrink-0 text-[var(--status-ask)]" aria-hidden="true" />
        <span className="rounded-full bg-[color-mix(in_srgb,var(--status-ask)_16%,transparent)] px-2 py-0.5 text-[length:var(--fs-count)] font-medium text-[var(--status-ask)]">
          {actionLabel}
        </span>
        <span className="ml-auto inline-flex items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          <Clock className="icon-12" aria-hidden="true" />
          {formatRelativeTime(approval.request.requestedAt)}
        </span>
      </div>
      <div className="mt-1.5 break-words text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
        {approval.request.summary}
      </div>
      {approval.request.consequence ? (
        <div className="mt-0.5 break-words text-[length:var(--fs-count)] text-[var(--text-secondary)]">
          {approval.request.consequence}
        </div>
      ) : null}
      {!settled ? (
        <div className="mt-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {approvalActionNote(approval.request)}
        </div>
      ) : null}
      {risk && !settled ? (
        <div className="mt-1 text-[length:var(--fs-count)] text-[var(--status-warning)]">{risk}</div>
      ) : null}

      {settled ? (
        <div
          role="status"
          className="mt-2 inline-flex items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
        >
          {approval.decision === 'approved' ? (
            <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
          ) : (
            <X className="icon-12 text-[var(--status-danger)]" aria-hidden="true" />
          )}
          {approval.state === 'timedOut'
            ? t('team.approvalExpired')
            : approval.decision === 'approved'
              ? t('team.approvalApproved')
              : t('team.approvalDenied')}
        </div>
      ) : (
        <>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              leftIcon={<Check className="icon-12" aria-hidden="true" />}
              onClick={() => onRespond('approved')}
            >
              {t('team.approve')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              leftIcon={<X className="icon-12" aria-hidden="true" />}
              onClick={() => setShowReason((prev) => !prev)}
            >
              {t('team.deny')}
            </Button>
          </div>
          {showReason ? (
            <div className="mt-2 space-y-1.5">
              <input
                value={reasonText}
                onChange={(event) => setReasonText(event.target.value)}
                placeholder={t('team.memberDenialReasonPlaceholder')}
                aria-label={t('team.memberDenialReason', { name: approval.memberName })}
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
              />
              <div className="flex justify-end gap-1.5">
                <Button variant="ghost" size="sm" onClick={() => setShowReason(false)}>
                  {t('team.cancel')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={busy}
                  onClick={() => onRespond('denied', reasonText)}
                >
                  {t('team.confirmDenial')}
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
};

export const TeamMemberSessionView: React.FC<TeamMemberSessionViewProps> = ({
  member,
  displayState,
  memberUsage,
  approvals,
  onRefreshApprovals,
  onBack,
  onStopMember,
  stopBusy = false,
  hideBackButton = false,
  roleLabelOverride,
  headerExtra = null,
}) => {
  useI18n();
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setApprovalNotice(null);
    setApprovalBusyId(null);
  }, [member.sessionId]);

  useEffect(() => {
    if (!approvalNotice) return undefined;
    const timer = setTimeout(() => setApprovalNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [approvalNotice]);

  const memberApprovals = useMemo(
    () => approvals.filter((item) => item.memberId === member.id),
    [approvals, member.id],
  );
  const hasPendingApproval = memberApprovals.some(
    (item) => item.state !== 'resolved' && item.state !== 'timedOut',
  );

  const loadSession = useCallback(async (silent = false) => {
    const bridge = getBridgeOrNull();
    if (!bridge || typeof bridge.getSession !== 'function') {
      setError(t('team.memberSessionUnavailable'));
      setLoading(false);
      return;
    }
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const next = await bridge.getSession(member.sessionId);
      setDetail(next);
      setError(null);
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : t('team.memberSessionLoadFailed'));
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [member.sessionId]);

  useEffect(() => {
    let cancelled = false;
    const bridge = getBridgeOrNull();
    if (!bridge || typeof bridge.getSession !== 'function') {
      setDetail(null);
      setError(t('team.memberSessionUnavailable'));
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    setError(null);
    void bridge
      .getSession(member.sessionId)
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t('team.memberSessionLoadFailed'));
        setLoading(false);
      });

    const scheduleRefresh = () => {
      if (refreshTimerRef.current) return;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        if (!cancelled) void loadSession(true);
      }, SESSION_REFRESH_THROTTLE_MS);
    };

    const onEvent = (event: RunEvent) => {
      if (cancelled || event.sessionId !== member.sessionId) return;
      setDetail((prev) => (prev ? applyRunEventToDetail(prev, event) : prev));
      if (shouldRefreshMemberSessionOnEvent(event)) {
        scheduleRefresh();
      }
    };

    // 优先消费契约 `subscribe(sessionId, listener)`；若宿主另挂了 `onSessionEvent` 亦一并兼容。
    const bridgeAny = bridge as unknown as {
      onSessionEvent?: (sessionId: string, listener: (event: RunEvent) => void) => () => void;
    };
    const unsubscribe =
      typeof bridgeAny.onSessionEvent === 'function'
        ? bridgeAny.onSessionEvent(member.sessionId, onEvent)
        : typeof bridge.subscribe === 'function'
          ? bridge.subscribe(member.sessionId, onEvent)
          : undefined;

    return () => {
      cancelled = true;
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      unsubscribe?.();
    };
  }, [member.sessionId, reloadNonce, loadSession]);

  const handleRespondApproval = useCallback(
    (approval: MemberPendingApproval, decision: 'approved' | 'denied', reason?: string) => {
      setApprovalBusyId(approval.request.id);
      setApprovalNotice(null);
      void (async () => {
        try {
          const res = await respondMemberApproval({
            sessionId: approval.sessionId,
            approvalId: approval.request.id,
            decision,
            reason: reason ?? null,
          });
          setApprovalNotice(res.message);
          onRefreshApprovals();
          void loadSession(true);
        } catch (err) {
          setApprovalNotice(err instanceof Error ? err.message : t('team.approvalSubmitFailed'));
        } finally {
          setApprovalBusyId(null);
        }
      })();
    },
    [onRefreshApprovals, loadSession],
  );

  const totalTokens = detail?.usage.total.totalTokens ?? memberUsage?.totalTokens ?? null;
  const modelLabel = member.modelId || detail?.session.modelId || t('team.inheritCoordinatorSession');
  const canStop = member.role !== 'coordinator' && member.state === 'working';
  const visibleMessages = useMemo(
    () =>
      orderMemberSessionMessages(
        (detail?.messages ?? []).filter((msg) => msg.visibility !== 'internal'),
      ),
    [detail?.messages],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶部返回栏 */}
      <div className="border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] py-2.5">
        <div className="team-board-col flex flex-wrap items-center gap-2.5">
          {!hideBackButton ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<ArrowLeft className="icon-12" aria-hidden="true" />}
              onClick={onBack}
            >
              {t('team.backToMembers')}
            </Button>
          ) : null}
          <TeamBadge
            role={member.role}
            state={hasPendingApproval ? 'needs-you' : displayState}
            size={TEAM_BADGE_SIZES.row}
            name={memberDisplayName(member)}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
                {memberDisplayName(member)}
              </span>
              <span className="rounded-full bg-[var(--bg-island)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] border border-[var(--border-hairline)]">
                {roleLabelOverride ?? TEAM_ROLE_LABELS[member.role]}
              </span>
              <span
                className={[
                  'rounded-full px-1.5 py-0.5 text-[length:var(--fs-count)] font-medium',
                  hasPendingApproval
                    ? 'bg-[color-mix(in_srgb,var(--status-ask)_14%,transparent)] text-[var(--status-ask)]'
                    : displayState === 'working'
                      ? 'bg-[color-mix(in_srgb,var(--status-readonly)_14%,transparent)] text-[var(--status-readonly)]'
                      : displayState === 'failed'
                        ? 'bg-[color-mix(in_srgb,var(--status-danger)_14%,transparent)] text-[var(--status-danger)]'
                        : 'bg-[var(--bg-island)] text-[var(--text-muted)]',
                ].join(' ')}
              >
                {memberStatusLabel(displayState, hasPendingApproval)}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <span>{modelLabel}</span>
              <span>·</span>
              <span>
                {totalTokens !== null ? `${formatCompactCount(totalTokens)} tokens` : t('team.noUsageYet')}
              </span>
            </div>
          </div>
          {headerExtra}
          {canStop ? (
            <Button
              size="sm"
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              loading={stopBusy}
              leftIcon={<Square className="icon-12" aria-hidden="true" />}
              onClick={() => onStopMember(member)}
            >
              {t('team.stop')}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 主体：审批卡 + 只读时间线 */}
      <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto py-3">
        <div className="team-board-col space-y-3">
          {approvalNotice ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
            >
              <span className="min-w-0 flex-1 break-words">{approvalNotice}</span>
              <IconButton
                label={t('team.closeNotice')}
                size="sm"
                className="h-5 w-5"
                onClick={() => setApprovalNotice(null)}
              >
                <X className="icon-12" aria-hidden="true" />
              </IconButton>
            </div>
          ) : null}

          {memberApprovals.length > 0 ? (
            <div className="space-y-2">
              {memberApprovals.map((approval) => (
                <InlineApprovalCard
                  key={approval.request.id}
                  approval={approval}
                  busy={approvalBusyId === approval.request.id}
                  onRespond={(decision, reason) =>
                    handleRespondApproval(approval, decision, reason)
                  }
                />
              ))}
            </div>
          ) : null}

          {detail && detail.fileChanges.length > 0 ? (
            <FileChangesStrip fileChanges={detail.fileChanges} />
          ) : null}

          {loading ? (
            <div className="space-y-2.5" aria-busy="true">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-14 animate-pulse rounded-[var(--radius-panel)] bg-[var(--bg-subtle)] motion-reduce:animate-none [html[data-reduced-motion=true]_&]:animate-none"
                  style={{ animationDelay: `${idx * 80}ms` }}
                />
              ))}
            </div>
          ) : error ? (
            <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-5 text-center">
              <AlertTriangle
                className="icon-20 mx-auto text-[var(--status-danger)]"
                aria-hidden="true"
              />
              <div className="mt-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('team.memberSessionLoadFailed')}
              </div>
              <div className="mt-1 break-words text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {error}
              </div>
              <div className="mt-3 flex justify-center">
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<RotateCcw className="icon-12" aria-hidden="true" />}
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  {t('team.retry')}
                </Button>
              </div>
            </div>
          ) : !detail ? (
            <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-6 text-center">
              <Bot className="icon-24 mx-auto text-[var(--text-muted)]" aria-hidden="true" />
              <div className="mt-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('team.memberSessionMissing')}
              </div>
              <div className="mt-3 flex justify-center">
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<RotateCcw className="icon-12" aria-hidden="true" />}
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  {t('team.retry')}
                </Button>
              </div>
            </div>
          ) : visibleMessages.length === 0 ? (
            <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-8 text-center">
              <Bot className="icon-24 mx-auto text-[var(--text-muted)]" aria-hidden="true" />
              <div className="mt-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {t('team.emptyMemberSession')}
              </div>
              <div className="mt-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('team.memberSessionUpdatesHint')}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5" role="log" aria-label={t('team.memberSessionTimeline', { name: memberDisplayName(member) })}>
              {visibleMessages.map((msg) => {
                if (msg.role === 'tool') {
                  return <ToolCallRow key={msg.id} message={msg} />;
                }
                if (msg.role === 'system') {
                  return (
                    <div
                      key={msg.id}
                      className="px-2 py-1 text-[length:var(--fs-count)] text-[var(--text-muted)]"
                    >
                      {msg.content}
                    </div>
                  );
                }
                const isUser = msg.role === 'user';
                return (
                  <div
                    key={msg.id}
                    className={[
                      'rounded-[var(--radius-panel)] border px-3 py-2.5',
                      isUser
                        ? 'border-[color-mix(in_srgb,var(--status-readonly)_28%,var(--border-hairline))] bg-[var(--bg-subtle)]'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-island)]',
                    ].join(' ')}
                  >
                    <div className="mb-1 flex items-center gap-2 text-[length:var(--fs-count)]">
                      <span
                        className={[
                          'font-semibold',
                          isUser ? 'text-[var(--status-readonly)]' : 'text-[var(--text-primary)]',
                        ].join(' ')}
                      >
                        {isUser ? t('team.receivedTask') : t('team.assistantReply')}
                      </span>
                      <span className="ml-auto font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                        {formatRelativeTime(msg.createdAt)}
                      </span>
                    </div>
                    {msg.reasoning ? (
                      <details className="mb-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                        <summary className="cursor-pointer select-none font-medium text-[var(--text-muted)]">
                          {t('team.reasoning')}
                        </summary>
                        <div className="mt-1.5 whitespace-pre-wrap break-words leading-[var(--lh-base)]">
                          {msg.reasoning}
                        </div>
                      </details>
                    ) : null}
                    <div className="text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-primary)]">
                      {msg.content ? (
                        <SafeTextRenderer text={msg.content} />
                      ) : (
                        <span className="text-[var(--text-muted)]">
                          {msg.status === 'running' ? t('team.generatingContent') : t('team.emptyMessage')}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
