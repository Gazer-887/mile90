import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Bot,
  Braces,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Folder,
  GitBranch,
  LayoutGrid,
  MessageSquare,
  MoreHorizontal,
  Network,
  PanelRight,
  Play,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  BoardMessage,
  MemberUsage,
  PermissionMode,
  Team,
  TeamChannel,
  TeamMember,
  TeamMemberPromoteDraft,
  ProviderConfigPublic,
  TeamStatus,
  TeamTemplate,
  TeamView,
} from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { DropdownItem, DropdownMenu, DropdownSeparator } from '@renderer/components/ui/DropdownMenu';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import { Tabs, type TabsItem } from '@renderer/components/ui/Tabs';
import {
  formatCompactCount,
  formatCount,
  formatRelativeTime,
} from '@renderer/utils/format';
import { TeamBadge } from './team-badge';
import { useMemberPendingApprovals } from './team-approvals';
import { ApprovalBannerButton, ApprovalDrawer } from './TeamApprovalDrawer';
import { TeamMemberSessionView } from './TeamMemberSessionView';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { TeamCollaborationActions } from './TeamCollaborationActions';
import { useElementWidth } from './use-element-width';
import {
  buildChannelTabs,
  DEFAULT_TEAM_TITLE,
  buildMentionGraph,
  buildSandboxDocument,
  countUnread,
  deriveMemberDisplayState,
  detectMentionTargets,
  edgeStrokeWidth,
  fallbackNarratorSummary,
  filterMessages,
  formatNarratorPhase,
  formatWorkspaceMode,
  isSystemMemberRole,
  layoutMentionGraph,
  measureViewHtml,
  memberDisplayName,
  teamDisplayTitle,
  normalizeBoardDraft,
  parseNarratorView,
  replayGraphAt,
  resolveTeamStopResumeState,
  TEAM_BADGE_SIZES,
  TEAM_DANGER_BUTTON_STYLE,
  TEAM_NARROW_CONTAINER_PX,
  TEAM_PERMISSION_MODE_BADGES,
  TEAM_ROLE_LABELS,
  TEAM_VIEW_LOAD_TIMEOUT_MS,
  type ChannelTab,
  type NarratorTask,
  type TeamDisplayState,
} from './team-view-model';
import {
  copyToClipboard,
  disbandTeam,
  fetchMemberPromoteDraft,
  killTeamMember,
  listTeamTemplates,
  markTeamSeen,
  mergeMemberBranch,
  missingTeamHostMethods,
  postTeamMessage,
  promoteTeamMember,
  releaseMemberWorkspace,
  resumeTeamAll,
  revealPath,
  setMemberModel,
  setTeamReadonly,
  stopTeamAll,
  stopTeamMember,
  type TeamActionResult,
  type TeamSnapshot,
} from './team-store';

/**
 * 团队看板 v3（平级水平标签导航架构）。
 *
 * 顶栏 + 下划线水平标签：概览 / 留言板 / 成员 / 关系图（以及有待批时的「待你批准」与按需「原始数据」）。
 * 点击成员或「看会话」可进入成员独立子会话旁观视图。
 */

export type TeamTab = 'overview' | 'feed' | 'members' | 'graph' | 'approvals' | 'raw';

export interface TeamBoardViewProps {
  sessionId: string;
  snapshot: TeamSnapshot;
  /** 成员模型清单（换模型菜单用）；空数组 = 宿主没给元数据。 */
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  onOpenSettings?: () => void;
  /** 组建团队（空态按钮；支持可选队名与模板 ID）。 */
  onCreateTeam?: (input?: {
    title?: string;
    templateId?: string | null;
  }) => Promise<TeamActionResult> | void;
  /** 可选预置模板列表（未传时在空态自动向宿主读取未归档模板）。 */
  initialTemplates?: readonly TeamTemplate[];
  /** 系统成员开关（宿主接了就画开关，没接就只显示状态）。 */
  onToggleSystemMember?: (role: 'narrator' | 'monitor', enabled: boolean) => void;
  systemSwitches?: { narrator: boolean; monitor: boolean } | null;
  /** 初始激活的标签页（默认留言板，方便一眼看到协作动态；也供测试与外部直达）。 */
  initialTab?: TeamTab;
  /** 当前协调会话生效的权限档位（用于在顶栏展示团队权限徽标）。 */
  permissionMode?: PermissionMode;
}

export interface CreateTeamFormInput {
  titleDraft: string;
  selectedTemplateId: string | null;
  templates: readonly TeamTemplate[];
}

/** 构造建队参数：留空优先沿用所选模板名，均无则回落「团队」。 */
export function buildCreateTeamInput(input: CreateTeamFormInput): {
  title: string;
  templateId: string | null;
} {
  const selected = input.selectedTemplateId
    ? input.templates.find((tpl) => tpl.id === input.selectedTemplateId) ?? null
    : null;
  const trimmed = input.titleDraft.trim();
  const title = trimmed.length > 0 ? trimmed : selected?.name.trim() || DEFAULT_TEAM_TITLE;
  return {
    title,
    templateId: selected ? selected.id : null,
  };
}

// ---------------------------------------------------------------- 小工具

function teamTemplateDisplayName(template: TeamTemplate): string {
  if (!template.builtin) return template.name;
  switch (template.id) {
    case 'builtin:engineering': return t('settings.c.team.preset.engineering.name');
    case 'builtin:diagnosis': return t('settings.c.team.preset.diagnosis.name');
    case 'builtin:creative': return t('settings.c.team.preset.creative.name');
    default: return template.name;
  }
}

function messageKindLabel(message: BoardMessage): string | null {
  if (message.kind === 'system') return t('team.system');
  if (message.kind === 'dm') return message.dmTo ? `→ ${senderName(message.dmTo)}` : t('team.directMessages');
  return null;
}

function senderName(sender: string): string {
  if (sender === 'user') return t('team.you');
  if (sender === 'coordinator') return t('team.coordinator');
  if (sender === 'system') return t('team.system');
  return sender;
}

function memberStatusBadgeText(state: TeamDisplayState, awaitingApproval: boolean): string {
  if (awaitingApproval || state === 'needs-you') return t('team.memberAwaitingApproval');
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

function isWorkingBucketState(state: TeamDisplayState, awaitingApproval: boolean): boolean {
  return (
    awaitingApproval ||
    state === 'working' ||
    state === 'needs-you' ||
    state === 'waiting-peer'
  );
}

function isLongMessage(text: string): boolean {
  if (text.length > 160) return true;
  let breaks = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      breaks += 1;
      if (breaks >= 3) return true;
    }
  }
  return false;
}

function findMemberSummaryPost(
  member: TeamMember,
  messages: readonly BoardMessage[],
): { seq: number | null; text: string } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.sender === member.name && msg.kind !== 'system') {
      return { seq: msg.seq, text: msg.text };
    }
  }
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.kind === 'system') continue;
    const hit =
      msg.dmTo === member.name ||
      msg.mentions.some(
        (mention) => mention === member.name || member.name.startsWith(`${mention}-`),
      );
    if (hit) {
      return { seq: null, text: msg.text };
    }
  }
  return { seq: null, text: t('team.memberHasNotPosted') };
}

/** 抓取失败/体积超限的沙箱页：给一句话 + 可点击的重试，不白屏。 */
const SandboxFallback: React.FC<{
  reason: string;
  onRetry: () => void;
  onOpenRaw: () => void;
}> = ({ reason, onRetry, onOpenRaw }) => (
  <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-4 text-[length:var(--fs-xs)]">
    <div className="flex items-start gap-2 text-[var(--text-secondary)]">
      <AlertTriangle
        className="icon-14 mt-0.5 shrink-0 text-[var(--status-warning)]"
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">{reason}</span>
    </div>
    <div className="mt-2.5 flex items-center gap-2">
      <Button
        size="sm"
        leftIcon={<Play className="icon-12" aria-hidden="true" />}
        onClick={onRetry}
      >
        {t('team.retry')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        leftIcon={<Braces className="icon-12" aria-hidden="true" />}
        onClick={onOpenRaw}
      >
        {t('team.seeRawData')}
      </Button>
    </div>
  </div>
);

// ---------------------------------------------------------------- 概览页

const NarratorTaskCard: React.FC<{
  task: NarratorTask;
  canFeedback: boolean;
  onFeedback: (task: NarratorTask) => void;
}> = ({ task, canFeedback, onFeedback }) => {
  const tone =
    task.state === 'done'
      ? 'var(--status-success)'
      : task.state === 'run'
        ? 'var(--status-readonly)'
        : 'var(--status-ask)';
  const label = task.state === 'done' ? t('team.completed') : task.state === 'run' ? t('team.inProgress') : t('team.taskToDo');
  return (
    <div className="relative rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-2.5">
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 truncate text-[length:var(--fs-xs)] font-semibold text-[var(--text-primary)]">
          {task.title}
        </span>
        <span
          className="ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[length:var(--fs-count)]"
          style={{ color: tone, background: `color-mix(in srgb, ${tone} 14%, transparent)` }}
        >
          {label}
        </span>
        {canFeedback ? (
          <button
            type="button"
            onClick={() => onFeedback(task)}
            className="shrink-0 cursor-pointer rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            title={t('team.taskFeedbackPlaceholder', { task: task.title })}
            aria-label={t('team.taskFeedbackLabel', { task: task.title })}
          >
            {t('team.feedback')}
          </button>
        ) : null}
      </div>
      {task.body ? (
        <div className="mt-1.5 break-words text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-secondary)]">
          {task.body}
        </div>
      ) : null}
    </div>
  );
};

type NarratorPageError = 'team.narratorPageTimedOut' | 'team.narratorPageLoadFailed';

const NarratorPageSandbox: React.FC<{
  html: string;
  onFallback: (reason: NarratorPageError) => void;
}> = ({ html, onFallback }) => {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const doc = useMemo(() => buildSandboxDocument(html), [html]);

  useEffect(() => {
    timeoutRef.current = setTimeout(
      () => onFallback('team.narratorPageTimedOut'),
      TEAM_VIEW_LOAD_TIMEOUT_MS,
    );
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [doc, onFallback]);

  return (
    <iframe
      ref={frameRef}
      title={t('team.narratorPage')}
      className="team-sandbox-frame"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={doc}
      onLoad={() => {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
      }}
      onError={() => onFallback('team.narratorPageLoadFailed')}
    />
  );
};

const OverviewTab: React.FC<{
  team: Team;
  view: TeamView | null;
  members: readonly TeamMember[];
  messages: readonly BoardMessage[];
  onOpenRaw: () => void;
  onFeedback: (text: string) => Promise<void>;
  onToggleSystemMember?: (role: 'narrator' | 'monitor', enabled: boolean) => void;
  systemSwitches?: { narrator: boolean; monitor: boolean } | null;
}> = ({
  team,
  view,
  members,
  messages,
  onOpenRaw,
  onFeedback,
  onToggleSystemMember,
  systemSwitches = null,
}) => {
  const { locale } = useI18n();
  const parsed = useMemo(
    () => parseNarratorView(view, fallbackNarratorSummary(team, members, messages)),
    [view, team, members, messages, locale],
  );
  const [pageState, setPageState] = useState<'idle' | 'broken'>('idle');
  const [fallbackReason, setFallbackReason] = useState<NarratorPageError | null>(null);
  const [feedbackDraft, setFeedbackDraft] = useState<string | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState(false);

  const htmlMeasure = view?.viewHtml ? measureViewHtml(view.viewHtml) : null;
  const narrator = members.find((member) => member.role === 'narrator' && member.state !== 'killed') ?? null;
  const narratorAvailable = narrator !== null;
  const narratorState = narrator
    ? deriveMemberDisplayState(narrator, { messages })
    : ('idle' as TeamDisplayState);
  const phaseLabel = formatNarratorPhase(parsed.phase);

  const submitFeedback = useCallback(
    async (text: string) => {
      const normalized = normalizeBoardDraft(text);
      if (!normalized) return;
      setFeedbackBusy(true);
      try {
        await onFeedback(normalized);
        setFeedbackDraft(null);
      } finally {
        setFeedbackBusy(false);
      }
    },
    [onFeedback],
  );

  return (
    <div className="space-y-3">
      {/* 概要头卡 */}
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3.5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {narrator ? (
            <TeamBadge
              role="narrator"
              state={narratorState}
              size={22}
              name={memberDisplayName(narrator)}
            />
          ) : (
            <LayoutGrid className="icon-16 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 break-words text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
            {parsed.headline}
          </span>
          <span className="shrink-0 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2 py-0.5 text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)]">
            {phaseLabel}
          </span>
          <span className="shrink-0 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
            #{parsed.asOfSeq}
          </span>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5">
          {narratorAvailable ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<PanelRight className="icon-12" aria-hidden="true" />}
              onClick={() => setFeedbackDraft('')}
            >
              {t('team.giveNarratorFeedback')}
            </Button>
          ) : onToggleSystemMember && systemSwitches ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Bot className="icon-12" aria-hidden="true" />}
              onClick={() => onToggleSystemMember('narrator', !systemSwitches.narrator)}
            >
              {systemSwitches.narrator ? t('team.narratorEnabling') : t('team.enableNarrator')}
            </Button>
          ) : null}
          <span className="ml-auto text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {parsed.fromNarrator ? t('team.narratorSummary') : t('team.basicSummary')}
          </span>
        </div>
      </div>

      {/* 反馈输入（仅叙述者就位时可展开） */}
      {narratorAvailable && feedbackDraft !== null ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3">
          <div className="mb-1.5 text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)]">
            {t('team.narratorFeedback')}
          </div>
          <textarea
            value={feedbackDraft}
            onChange={(event) => setFeedbackDraft(event.target.value)}
            rows={2}
            className="w-full resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
            aria-label={t('team.narratorFeedback')}
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setFeedbackDraft(null)}>
              {t('team.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={feedbackBusy}
              onClick={() => void submitFeedback(feedbackDraft)}
            >
              {t('team.send')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* 任务卡网格 */}
      {parsed.tasks.length > 0 ? (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {parsed.tasks.map((task) => (
            <NarratorTaskCard
              key={`${task.title}-${task.state}`}
              task={task}
              canFeedback={narratorAvailable}
              onFeedback={() => setFeedbackDraft(`关于「${task.title}」：`)}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-6 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('team.noProgressYet')}
        </div>
      )}

      {/* 风险提醒 */}
      {parsed.risks.length > 0 ? (
        <div className="space-y-1.5 rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--status-warning)_35%,var(--border-hairline))] bg-[color-mix(in_srgb,var(--status-warning)_6%,var(--bg-island))] px-3 py-2.5">
          {parsed.risks.map((risk) => (
            <div
              key={risk}
              className="flex items-start gap-2 text-[length:var(--fs-xs)] text-[var(--status-warning)]"
            >
              <AlertTriangle className="icon-14 mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{risk}</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 叙述者自定义沙箱页 */}
      {view?.viewHtml && htmlMeasure ? (
        htmlMeasure.tooLarge ? (
          <SandboxFallback
            reason={t('team.narratorPageTooLarge', { size: (htmlMeasure.bytes / 1024).toFixed(1) })}
            onRetry={onOpenRaw}
            onOpenRaw={onOpenRaw}
          />
        ) : pageState === 'broken' ? (
          <SandboxFallback
            reason={t(fallbackReason ?? 'team.narratorPageUnavailable')}
            onRetry={() => {
              setPageState('idle');
              setFallbackReason(null);
            }}
            onOpenRaw={onOpenRaw}
          />
        ) : (
          <NarratorPageSandbox
            html={view.viewHtml}
            onFallback={(reason) => {
              setPageState('broken');
              setFallbackReason(reason);
            }}
          />
        )
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------- 留言板页

const MessageRow: React.FC<{
  message: BoardMessage;
  member: TeamMember | null;
  unread: boolean;
  onFilterSender: (sender: string) => void;
  onInspectMember: (member: TeamMember) => void;
}> = ({ message, member, unread, onFilterSender, onInspectMember }) => {
  const [expanded, setExpanded] = useState(false);

  if (message.kind === 'system') {
    return (
      <div className="px-2.5 py-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
        <span className="font-[family-name:var(--font-mono)]">#{message.seq}</span> · {message.text}
      </div>
    );
  }

  const state = member
    ? deriveMemberDisplayState(member, { messages: [] })
    : ('idle' as TeamDisplayState);
  const long = isLongMessage(message.text);

  return (
    <div
      className={[
        'grid grid-cols-[26px_minmax(0,1fr)] gap-2.5 rounded-[var(--radius-control)] px-2.5 py-2 transition-colors',
        unread ? 'bg-[color-mix(in_srgb,var(--status-readonly)_7%,transparent)]' : '',
        'hover:bg-[var(--bg-hover)]',
      ].join(' ')}
    >
      {member ? (
        <button
          type="button"
          onClick={() => onInspectMember(member)}
          title={t('team.viewNamedMemberSession', { name: memberDisplayName(member) })}
          aria-label={t('team.viewNamedMemberSession', { name: memberDisplayName(member) })}
          className="mt-0.5 inline-flex h-[22px] w-[22px] cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent p-0"
        >
          <TeamBadge
            role={member.role}
            state={state}
            size={TEAM_BADGE_SIZES.capsule}
            name={memberDisplayName(member)}
          />
        </button>
      ) : (
        <span className="mt-0.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-[5px] border border-[var(--border-hairline)] text-[var(--text-muted)]">
          <Bot className="icon-12" aria-hidden="true" />
        </span>
      )}

      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--fs-count)]">
          <button
            type="button"
            onClick={() => onFilterSender(message.sender)}
            className="cursor-pointer rounded-[var(--radius-tag)] border border-transparent px-1 py-0.5 font-semibold text-[var(--text-primary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-elevated)]"
            title={t('team.filterBySender', { name: senderName(message.sender) })}
          >
            {senderName(message.sender)}
          </button>
          {messageKindLabel(message) ? (
            <span className="text-[var(--status-readonly)]">{messageKindLabel(message)}</span>
          ) : null}
          {message.channel !== 'main' && message.kind !== 'dm' ? (
            <span className="text-[var(--text-muted)]">#{message.channel}</span>
          ) : null}
          {member ? (
            <button
              type="button"
              onClick={() => onInspectMember(member)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <MessageSquare className="icon-12" aria-hidden="true" />
              {t('team.viewSession')}
            </button>
          ) : null}
          <span className="ml-auto shrink-0 font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
            #{message.seq} · {formatRelativeTime(message.createdAt)}
          </span>
        </div>

        <div
          className={[
            'mt-1 whitespace-pre-wrap break-words text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-secondary)]',
            long && !expanded ? 'team-msg-body--clamped' : '',
          ].join(' ')}
        >
          {message.text}
        </div>

        {long ? (
          <div className="mt-1">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              {expanded ? (
                <>
                  <ChevronUp className="icon-12" aria-hidden="true" />
                  {t('team.collapse')}
                </>
              ) : (
                <>
                  <ChevronDown className="icon-12" aria-hidden="true" />
                  {t('team.expandFullText')}
                </>
              )}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- 成员页

const MemberRow: React.FC<{
  member: TeamMember;
  state: TeamDisplayState;
  usage: MemberUsage | null;
  summaryPost: { seq: number | null; text: string };
  onInspect: () => void;
  onStop: () => void;
  onSetModel: (modelId: string | null, providerId?: string | null) => void;
  onShowMessages: () => void;
  onRevealWorkspace: () => void;
  onPromote?: () => void;
  onKill: () => void;
  onMerge: () => void;
  modelOptions: ReadonlyArray<{ id: string; label: string; providerId?: string }>;
  awaitingApproval?: boolean;
  onOpenApprovals?: () => void;
  systemSwitch?: {
    enabled: boolean;
    onChange: (enabled: boolean) => void;
  } | null;
}> = ({
  member,
  state,
  usage,
  summaryPost,
  onInspect,
  onStop,
  onSetModel,
  onShowMessages,
  onRevealWorkspace,
  onPromote,
  onKill,
  onMerge,
  modelOptions,
  awaitingApproval = false,
  onOpenApprovals,
  systemSwitch = null,
}) => {
  const statusLabel = memberStatusBadgeText(state, awaitingApproval);
  const statusToneClass =
    awaitingApproval || state === 'needs-you'
      ? 'bg-[color-mix(in_srgb,var(--status-ask)_14%,transparent)] text-[var(--status-ask)]'
      : state === 'working'
        ? 'bg-[color-mix(in_srgb,var(--status-readonly)_14%,transparent)] text-[var(--status-readonly)]'
        : state === 'failed'
          ? 'bg-[color-mix(in_srgb,var(--status-danger)_14%,transparent)] text-[var(--status-danger)]'
          : state === 'done'
            ? 'bg-[color-mix(in_srgb,var(--status-success)_14%,transparent)] text-[var(--status-success)]'
            : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]';

  return (
    <div
      data-member-row={member.id}
      className={[
        'grid grid-cols-[30px_minmax(0,1fr)_auto] items-start gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-2.5 transition-colors hover:bg-[var(--bg-hover)]',
        member.state === 'killed' ? 'opacity-65' : '',
      ].join(' ')}
    >
      <div className="pt-0.5">
        <TeamBadge
          role={member.role}
          state={awaitingApproval ? 'needs-you' : state}
          size={TEAM_BADGE_SIZES.large}
          name={memberDisplayName(member)}
          animate={member.state !== 'killed'}
        />
      </div>

      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <button
            type="button"
            onClick={onInspect}
            className="cursor-pointer truncate rounded-[var(--radius-tag)] border border-transparent px-1 py-0.5 text-left text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)] hover:border-[var(--border-hairline)] hover:bg-[var(--bg-subtle)]"
          >
            @{memberDisplayName(member)}
          </button>

          {awaitingApproval && onOpenApprovals ? (
            <button
              type="button"
              onClick={onOpenApprovals}
              title={t('team.viewApprovalRequests')}
              className="shrink-0 cursor-pointer rounded-full border border-[color-mix(in_srgb,var(--status-ask)_40%,transparent)] bg-[color-mix(in_srgb,var(--status-ask)_14%,transparent)] px-2 py-0.5 text-[length:var(--fs-count)] font-medium text-[var(--status-ask)] hover:border-[var(--status-ask)]"
            >
              {statusLabel}
            </button>
          ) : (
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[length:var(--fs-count)] font-medium ${statusToneClass}`}
            >
              {statusLabel}
            </span>
          )}

          <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {TEAM_ROLE_LABELS[member.role]}
          </span>

          <span
            className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-1.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]"
            title={
              usage
                ? t('team.memberUsageDetails', { input: formatCount(usage.inputTokens), output: formatCount(usage.outputTokens), calls: formatCount(usage.callCount) })
                : undefined
            }
          >
            <span className="min-w-0 max-w-full truncate" title={member.effectiveModel?.modelId ?? member.modelId ?? undefined}>{member.effectiveModel ? t('team.currentModel', { model: member.effectiveModel.modelId }) : member.modelId || t('team.inheritCoordinatorSession')}</span>
            {member.pendingModel ? (
              <span className="min-w-0 max-w-full truncate" title={member.pendingModel.modelId}>
                {t('team.pendingModel', { model: member.pendingModel.modelId })}
              </span>
            ) : member.model && 'preference' in member.model ? (
              <span className="min-w-0 max-w-full truncate">
                {t('team.automaticModelPending')}
              </span>
            ) : null}
            {summaryPost.seq !== null ? <span>· #{summaryPost.seq}</span> : null}
            <span>· {usage ? `${formatCompactCount(usage.totalTokens)} tokens` : '—'}</span>
          </span>
        </div>

        <div className="team-member-brief mt-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {summaryPost.text}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        {systemSwitch ? (
          <label className="mr-1 inline-flex cursor-pointer items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={systemSwitch.enabled}
              onChange={(event) => systemSwitch.onChange(event.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
              aria-label={t('team.systemMemberSwitch', { name: memberDisplayName(member) })}
            />
            <span>{systemSwitch.enabled ? t('team.on') : t('team.off')}</span>
          </label>
        ) : null}

        <Button
          size="sm"
          variant="secondary"
          leftIcon={<MessageSquare className="icon-12" aria-hidden="true" />}
          onClick={onInspect}
        >
          {t('team.viewSession')}
        </Button>

        <DropdownMenu
          align="end"
          trigger={
            <IconButton
              label={t('team.memberMoreActions', { name: memberDisplayName(member) })}
              size="sm"
              variant="secondary"
              className="h-[30px] w-[30px]"
            >
              <MoreHorizontal className="icon-14" aria-hidden="true" />
            </IconButton>
          }
        >
          <DropdownItem
            title={t('team.inheritCoordinatorModel')}
            selected={member.modelId === null && !(member.model && 'preference' in member.model)}
            onSelect={() => onSetModel(null)}
          />
          {modelOptions.slice(0, 8).map((option) => (
            <DropdownItem
              key={`${option.providerId ?? ''}:${option.id}`}
              title={option.label}
              subtitle={t('team.useModelNextTurns')}
              selected={member.modelId === option.id && member.providerId === option.providerId}
              onSelect={() => onSetModel(option.id, option.providerId)}
            />
          ))}
          <DropdownSeparator />
          <DropdownItem
            icon={<MessageSquare className="icon-14" aria-hidden="true" />}
            title={t('team.filterMemberMessages')}
            onSelect={onShowMessages}
          />
          <DropdownItem
            icon={<Folder className="icon-14" aria-hidden="true" />}
            title={t('team.openMemberWorkingDirectory')}
            subtitle={formatWorkspaceMode(member.workspaceMode)}
            onSelect={onRevealWorkspace}
          />
          {/* 只有临时席位才需要「升格」：协调员由会话担任，已引用档案的席位再存一次是重复。 */}
          {onPromote ? (
            <DropdownItem
              icon={<UserPlus className="icon-14" aria-hidden="true" />}
              title={t('team.saveAsAgent')}
              subtitle={t('team.mentionAgentLater')}
              onSelect={onPromote}
            />
          ) : null}
          {member.workspaceMode !== 'inherit' ? (
            <DropdownItem
              icon={<GitBranch className="icon-14" aria-hidden="true" />}
              title={t('team.mergeMemberChanges')}
              onSelect={onMerge}
            />
          ) : null}
          <DropdownSeparator />
          {/* 全队只读只拦写文件，绝不禁用急停与终止！ */}
          <DropdownItem
            icon={<Square className="icon-14" aria-hidden="true" />}
            title={t('team.stopMember')}
            subtitle={t('team.messageCanResumeMember')}
            disabled={member.role === 'coordinator' || member.state !== 'working'}
            onSelect={onStop}
          />
          <DropdownItem
            icon={<X className="icon-14" aria-hidden="true" />}
            title={t('team.terminateAndClean')}
            subtitle={t('team.cannotBeUndone')}
            disabled={member.role === 'coordinator' || member.state === 'killed'}
            onSelect={onKill}
          />
        </DropdownMenu>
      </div>
    </div>
  );
};

const MembersTab: React.FC<{
  members: readonly TeamMember[];
  messages: readonly BoardMessage[];
  memberUsage: readonly MemberUsage[];
  modelOptions: ReadonlyArray<{ id: string; label: string; providerId?: string }>;
  onInspectMember: (member: TeamMember) => void;
  onStopMember: (member: TeamMember) => void;
  onKillMember: (member: TeamMember) => void;
  onMergeMember: (member: TeamMember) => void;
  onSetMemberModel: (member: TeamMember, modelId: string | null, providerId?: string | null) => void;
  onShowMessages: (member: TeamMember) => void;
  onRevealWorkspace: (member: TeamMember) => void;
  onPromoteMember: (member: TeamMember) => void;
  onToggleSystemMember?: (role: 'narrator' | 'monitor', enabled: boolean) => void;
  systemSwitches?: { narrator: boolean; monitor: boolean } | null;
  pendingApprovalMemberIds?: ReadonlySet<string>;
  onOpenApprovals?: () => void;
}> = ({
  members,
  messages,
  memberUsage,
  modelOptions,
  onInspectMember,
  onStopMember,
  onKillMember,
  onMergeMember,
  onSetMemberModel,
  onShowMessages,
  onRevealWorkspace,
  onPromoteMember,
  onToggleSystemMember,
  systemSwitches = null,
  pendingApprovalMemberIds,
  onOpenApprovals,
}) => {
  const [memberSearch, setMemberSearch] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);

  const usageByMember = useMemo(() => {
    const map = new Map<string, MemberUsage>();
    for (const usage of memberUsage) map.set(usage.memberId, usage);
    return map;
  }, [memberUsage]);

  const { locale } = useI18n();
  const enriched = useMemo(() => {
    return members.map((member) => {
      const displayState = deriveMemberDisplayState(member, {
        messages,
        pendingApprovalMemberIds,
      });
      const awaitingApproval = pendingApprovalMemberIds?.has(member.id) ?? false;
      const summaryPost = findMemberSummaryPost(member, messages);
      return {
        member,
        displayState,
        awaitingApproval,
        summaryPost,
        usage: usageByMember.get(member.id) ?? null,
      };
    });
  }, [members, messages, pendingApprovalMemberIds, usageByMember, locale]);

  const filtered = useMemo(() => {
    const needle = memberSearch.trim().toLowerCase();
    if (!needle) return enriched;
    return enriched.filter(({ member, displayState, awaitingApproval, summaryPost }) => {
      const haystack = [
        member.name,
        memberDisplayName(member),
        TEAM_ROLE_LABELS[member.role],
        member.modelId || t('team.inheritCoordinatorSession'),
        memberStatusBadgeText(displayState, awaitingApproval),
        summaryPost.text,
      ]
        .join('\n')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [enriched, memberSearch, locale]);

  const { coordinator, workingGroup, standbyGroup, systemGroup, archivedGroup } = useMemo(() => {
    let coord: (typeof filtered)[number] | null = null;
    const working: typeof filtered = [];
    const standby: typeof filtered = [];
    const system: typeof filtered = [];
    const archived: typeof filtered = [];

    for (const item of filtered) {
      if (item.member.state === 'killed') {
        archived.push(item);
      } else if (item.member.role === 'coordinator') {
        coord = item;
      } else if (isSystemMemberRole(item.member.role)) {
        system.push(item);
      } else if (isWorkingBucketState(item.displayState, item.awaitingApproval)) {
        working.push(item);
      } else {
        standby.push(item);
      }
    }
    return {
      coordinator: coord,
      workingGroup: working,
      standbyGroup: standby,
      systemGroup: system,
      archivedGroup: archived,
    };
  }, [filtered]);

  const renderItem = (item: (typeof filtered)[number]) => {
    const { member, displayState, awaitingApproval, summaryPost, usage } = item;
    const systemSwitch =
      isSystemMemberRole(member.role) && onToggleSystemMember && systemSwitches
        ? {
            enabled:
              member.role === 'narrator' ? systemSwitches.narrator : systemSwitches.monitor,
            onChange: (enabled: boolean) =>
              onToggleSystemMember(member.role as 'narrator' | 'monitor', enabled),
          }
        : null;

    return (
      <MemberRow
        key={member.id}
        member={member}
        state={displayState}
        usage={usage}
        summaryPost={summaryPost}
        onInspect={() => onInspectMember(member)}
        onStop={() => onStopMember(member)}
        onSetModel={(modelId, providerId) => onSetMemberModel(member, modelId, providerId)}
        onShowMessages={() => onShowMessages(member)}
        onRevealWorkspace={() => onRevealWorkspace(member)}
        onPromote={member.profileId || member.role === 'coordinator' ? undefined : () => onPromoteMember(member)}
        onKill={() => onKillMember(member)}
        onMerge={() => onMergeMember(member)}
        modelOptions={modelOptions}
        awaitingApproval={awaitingApproval}
        onOpenApprovals={onOpenApprovals}
        systemSwitch={systemSwitch}
      />
    );
  };

  return (
    <div className="space-y-3">
      {/* 顶部搜索框 */}
      <div className="relative">
        <Search
          className="icon-14 pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
          aria-hidden="true"
        />
        <input
          type="search"
          value={memberSearch}
          onChange={(event) => setMemberSearch(event.target.value)}
          placeholder={t('team.memberSearchPlaceholder')}
          aria-label={t('team.searchMembers')}
          className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] py-1.5 pl-8 pr-3 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
        />
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-6 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('team.noMatchingMembers')}
        </div>
      ) : null}

      {/* 协调员独立置顶区块 */}
      {coordinator ? (
        <section aria-label={t('team.coordinator')} className="border-b border-[var(--border-hairline)] pb-3">
          <div className="mb-1.5 flex items-center gap-1.5 text-[length:var(--fs-count)] font-semibold text-[var(--text-muted)]">
            <span>{t('team.coordinator')}</span>
          </div>
          {renderItem(coordinator)}
        </section>
      ) : null}

      {/* 工作中 N */}
      {workingGroup.length > 0 ? (
        <section aria-label={t('team.workingMembersGroup')} className="space-y-2">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-count)] font-semibold text-[var(--text-muted)]">
            <span>{t('team.memberWorking')}</span>
            <span className="font-[family-name:var(--font-mono)]">{workingGroup.length}</span>
          </div>
          <div className="space-y-2">{workingGroup.map(renderItem)}</div>
        </section>
      ) : null}

      {/* 待命 N */}
      {standbyGroup.length > 0 ? (
        <section aria-label={t('team.standbyMembersGroup')} className="space-y-2">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-count)] font-semibold text-[var(--text-muted)]">
            <span>{t('team.idle')}</span>
            <span className="font-[family-name:var(--font-mono)]">{standbyGroup.length}</span>
          </div>
          <div className="space-y-2">{standbyGroup.map(renderItem)}</div>
        </section>
      ) : null}

      {/* 系统成员（不占编制） */}
      {systemGroup.length > 0 ? (
        <section aria-label={t('team.systemMembersGroup')} className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-count)] font-semibold text-[var(--text-muted)]">
            <span>{t('team.systemMembersDoNotCount')}</span>
            <span className="font-[family-name:var(--font-mono)]">{systemGroup.length}</span>
          </div>
          <div className="space-y-2">{systemGroup.map(renderItem)}</div>
        </section>
      ) : null}

      {/* 已归档 N（默认折叠） */}
      {archivedGroup.length > 0 ? (
        <section aria-label={t('team.archivedMembersGroup')} className="border-t border-[var(--border-hairline)] pt-3">
          <button
            type="button"
            onClick={() => setArchivedOpen((prev) => !prev)}
            aria-expanded={archivedOpen}
            className="flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[length:var(--fs-count)] font-semibold text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown
              className={['icon-12 transition-transform', archivedOpen ? 'rotate-180' : ''].join(' ')}
              aria-hidden="true"
            />
            <span>{t('team.stateArchived')}</span>
            <span className="font-[family-name:var(--font-mono)]">{archivedGroup.length}</span>
          </button>
          {archivedOpen ? <div className="mt-2 space-y-2">{archivedGroup.map(renderItem)}</div> : null}
        </section>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------- 关系图页

const GraphTab: React.FC<{
  members: readonly TeamMember[];
  messages: readonly BoardMessage[];
  width: number;
  onInspectMember: (member: TeamMember) => void;
}> = ({ members, messages, width, onInspectMember }) => {
  const graph = useMemo(() => buildMentionGraph(members, messages), [members, messages]);
  const memberByName = useMemo(
    () => new Map(members.map((member) => [member.name, member])),
    [members],
  );
  const [hideInactive, setHideInactive] = useState(false);
  const [replayOpen, setReplayOpen] = useState(false);
  const [cursor, setCursor] = useState(graph.maxSeq);
  const rangeFrameRef = useRef<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const height = 260;
  const layoutWidth = Math.max(280, Math.min(720, width - 32));

  useEffect(() => {
    setCursor(graph.maxSeq);
  }, [graph.maxSeq]);

  useEffect(() => () => {
    if (rangeFrameRef.current !== null) window.cancelAnimationFrame(rangeFrameRef.current);
  }, []);

  useEffect(() => {
    if (!playing) return undefined;
    if (cursor >= graph.maxSeq) {
      setPlaying(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setCursor((prev) => Math.min(graph.maxSeq, prev + 1));
    }, Math.round(800 / speed));
    return () => clearTimeout(timer);
  }, [playing, cursor, graph.maxSeq, speed]);

  const shown = replayOpen ? replayGraphAt(graph, cursor) : graph;
  const nodes = hideInactive ? shown.nodes.filter((node) => node.active) : shown.nodes;
  const points = layoutMentionGraph(nodes, layoutWidth, height);
  const pointOf = new Map(points.map((point) => [point.name, point]));

  if (members.length === 0) {
    return (
      <div className="px-3 py-6 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('team.noMembersYet')}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3.5">
      <svg
        className="team-graph-svg"
        viewBox={`0 0 ${layoutWidth} ${height}`}
        role="img"
        aria-label={t('team.mentionGraphLabel', { members: nodes.length, edges: shown.edges.length })}
      >
        <defs>
          <marker id="team-arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
            <path d="M0 0 L7 3 L0 6 z" fill="var(--text-muted)" />
          </marker>
        </defs>
        {shown.edges.map((edge) => {
          const from = pointOf.get(edge.from);
          const to = pointOf.get(edge.to);
          if (!from || !to) return null;
          const isAll = edge.kind === 'all';
          return (
            <line
              key={`${edge.kind}-${edge.from}-${edge.to}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke="var(--text-muted)"
              strokeOpacity={isAll ? 0.3 : 0.55}
              strokeWidth={edgeStrokeWidth(edge.count)}
              strokeDasharray={isAll ? '4 4' : undefined}
              markerEnd="url(#team-arrow)"
            />
          );
        })}
        {nodes.map((node) => {
          const point = pointOf.get(node.name);
          if (!point) return null;
          const targetMember = memberByName.get(node.name) ?? null;
          const displayLabel = targetMember ? memberDisplayName(targetMember) : node.name;
          const box = node.role === 'coordinator' ? 36 : 32;
          const tone =
            node.role === 'coordinator'
              ? 'var(--status-readonly)'
              : node.role === 'executor'
                ? 'var(--status-success)'
                : node.role === 'verifier'
                  ? 'var(--status-ask)'
                  : 'var(--text-muted)';
          return (
            <g
              key={node.name}
              opacity={node.state === 'parked' ? 0.55 : 1}
              role={targetMember ? 'button' : undefined}
              tabIndex={targetMember ? 0 : undefined}
              aria-label={targetMember ? t('team.viewNamedMemberSession', { name: displayLabel }) : undefined}
              className={targetMember ? 'cursor-pointer' : undefined}
              onClick={() => {
                if (targetMember) onInspectMember(targetMember);
              }}
              onKeyDown={(event) => {
                if (targetMember && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault();
                  onInspectMember(targetMember);
                }
              }}
            >
              <rect
                x={point.x - box / 2}
                y={point.y - box / 2}
                width={box}
                height={box}
                rx={7}
                fill="var(--bg-elevated)"
                stroke={tone}
                strokeWidth={2}
              />
              <foreignObject
                x={point.x - box / 2}
                y={point.y - box / 2}
                width={box}
                height={box}
              >
                <div className="flex h-full w-full items-center justify-center" style={{ color: tone }}>
                  <Bot style={{ width: box * 0.52, height: box * 0.52 }} strokeWidth={2} />
                </div>
              </foreignObject>
              <text
                x={point.x}
                y={point.y + box / 2 + 12}
                textAnchor="middle"
                fontSize={11}
                fill="var(--text-secondary)"
              >
                {displayLabel}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
        <span>{t('team.mentionLineWeight')}</span>
        <span>{t('team.mentionEveryoneLine')}</span>
        <span>{t('team.openMemberFromGraph')}</span>
        <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={hideInactive}
            onChange={(event) => setHideInactive(event.target.checked)}
          />
          {t('team.hideInactiveMembers')}
        </label>
      </div>

      <div className="flex items-center gap-2">
        <Button
          size="sm"
          leftIcon={<Play className="icon-12" aria-hidden="true" />}
          onClick={() => {
            setReplayOpen((prev) => {
              const next = !prev;
              if (next) setCursor(graph.minSeq);
              return next;
            });
          }}
        >
          {t('team.replayCollaboration')}
        </Button>
      </div>

      {replayOpen ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2.5 py-2">
          <IconButton
            label={playing ? t('team.pauseReplay') : t('team.playReplay')}
            size="sm"
            className="h-6 w-6"
            onClick={() => {
              if (cursor >= graph.maxSeq) setCursor(graph.minSeq);
              setPlaying((prev) => !prev);
            }}
          >
            {playing ? (
              <Square className="icon-12" aria-hidden="true" />
            ) : (
              <Play className="icon-12" aria-hidden="true" />
            )}
          </IconButton>
          <input
            type="range"
            min={graph.minSeq}
            max={Math.max(graph.minSeq, graph.maxSeq)}
            value={cursor}
            onChange={(event) => {
              // 拖动回放条会连发几十次 change：用 rAF 合并到一帧，避免拖尾卡顿（R25D）。
              const next = Number(event.target.value);
              rangeFrameRef.current ??= window.requestAnimationFrame(() => {
                rangeFrameRef.current = null;
                setPlaying(false);
                setCursor(next);
              });
            }}
            aria-label={t('team.replayProgress')}
            className="min-w-[90px] flex-1 accent-[var(--accent)]"
          />
          <span className="font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
            #{cursor}
          </span>
          <SelectMenu
            ariaLabel={t('team.replaySpeed')}
            // 回放条是行内紧凑控件：共享触发器默认 w-full（表单字段档），这里必须按内容取宽，否则会被挤成整行。
            className="w-auto!"
            value={String(speed)}
            onValueChange={(next) => setSpeed(Number(next))}
            options={[0.5, 1, 2, 4, 8].map((rate) => ({ value: String(rate), label: `${rate}×` }))}
          />
        </div>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------- 原始数据页

type RawTab = 'members' | 'board' | 'view';

const RAW_TAB_LABELS: Record<RawTab, string> = {
  get members() { return t('team.members'); },
  get board() { return t('team.messageBoard'); },
  get view() { return t('team.rawOverview'); },
};

const RawDataTab: React.FC<{
  status: TeamStatus | null;
  view: TeamView | null;
  messages: readonly BoardMessage[];
  onBack: () => void;
}> = ({ status, view, messages, onBack }) => {
  const [tab, setTab] = useState<RawTab>('members');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const payload = useMemo(() => {
    if (tab === 'members') {
      return JSON.stringify(
        (status?.members ?? []).map((member) => ({
          name: member.name,
          role: member.role,
          state: member.state,
          model: member.modelId,
          workspace: member.workspaceMode,
          workspace_path: member.workspacePath,
          tokens_total:
            status?.memberUsage.find((usage) => usage.memberId === member.id)?.totalTokens ?? 0,
        })),
        null,
        2,
      );
    }
    if (tab === 'board') {
      return JSON.stringify(
        messages.map((message) => ({
          seq: message.seq,
          sender: message.sender,
          kind: message.kind,
          channel: message.channel,
          mentions: message.mentions,
          text: message.text,
        })),
        null,
        2,
      );
    }
    if (!view?.viewJson) return t('team.noOverviewYet');
    try {
      return JSON.stringify(JSON.parse(view.viewJson), null, 2);
    } catch {
      return view.viewJson;
    }
  }, [tab, status, messages, view]);

  const copy = useCallback(async () => {
    const done = await copyToClipboard(payload);
    setCopied(done);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
  }, [payload]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<ArrowLeft className="icon-12" aria-hidden="true" />}
          onClick={onBack}
        >
          {t('team.back')}
        </Button>
        <div className="flex items-center gap-1">
          {(['members', 'board', 'view'] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              aria-pressed={tab === key}
              className={[
                'cursor-pointer rounded-[var(--radius-control)] border px-2.5 py-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)]',
                tab === key
                  ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]',
              ].join(' ')}
            >
              {RAW_TAB_LABELS[key]}
            </button>
          ))}
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          leftIcon={
            copied ? (
              <Check className="icon-12" aria-hidden="true" />
            ) : (
              <Copy className="icon-12" aria-hidden="true" />
            )
          }
          onClick={() => void copy()}
        >
          {copied ? t('team.messageCopied') : t('team.copy')}
        </Button>
      </div>
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3">
        <pre className="m-0 whitespace-pre-wrap break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] leading-[var(--lh-base)] text-[var(--text-secondary)]">
          {payload}
        </pre>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------- 主视图

export const TeamBoardView: React.FC<TeamBoardViewProps> = ({
  sessionId,
  snapshot,
  modelOptions,
  onCreateTeam,
  initialTemplates,
  onToggleSystemMember,
  systemSwitches = null,
  initialTab = 'feed',
  permissionMode,
}) => {
  const { team, status, messages, view, phase, error } = snapshot;
  const [providers, setProviders] = useState<ProviderConfigPublic[]>([]);
  useEffect(() => {
    let alive = true;
    void getBridgeOrNull()?.listProviderConfigs?.().then((items) => { if (alive) setProviders(items); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const pairedModelOptions = useMemo(() => providers
    .filter((provider) => provider.hasApiKey || isLocalEndpoint(provider.baseUrl))
    .flatMap((provider) =>
      Array.from(new Set([provider.defaultModelId, ...(provider.models ?? [])].filter(Boolean))).map((id) => ({
        id, providerId: provider.id, label: `${provider.name} · ${id}`,
      }))), [providers]);
  const [activeTab, setActiveTab] = useState<TeamTab>(initialTab);
  const [previousTab, setPreviousTab] = useState<TeamTab>('feed');
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [createTitleDraft, setCreateTitleDraft] = useState('');
  const [templates, setTemplates] = useState<readonly TeamTemplate[]>(() =>
    (initialTemplates ?? []).filter((tpl) => tpl.archivedAt === null),
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [channelTab, setChannelTab] = useState<string>('__all__');
  const [search, setSearch] = useState('');
  const [senderFilter, setSenderFilter] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDisband, setConfirmDisband] = useState(false);
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [confirmKill, setConfirmKill] = useState<TeamMember | null>(null);
  /** 队内临时席位 → 专员：草稿非空即弹编辑框；落地后关闭并刷新。 */
  const [promoteDraft, setPromoteDraft] = useState<TeamMemberPromoteDraft | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promoteBusy, setPromoteBusy] = useState(false);

  const openMemberPromote = useCallback(
    async (member: TeamMember) => {
      setNotice(null);
      setPromoteError(null);
      try {
        const draft = await fetchMemberPromoteDraft(sessionId, member.id);
        setPromoteDraft(draft);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [sessionId],
  );

  const commitPromote = useCallback(async () => {
    const draft = promoteDraft;
    if (!draft) return;
    setPromoteBusy(true);
    setPromoteError(null);
    try {
      const result = await promoteTeamMember(sessionId, draft);
      if (!result.ok) {
        setPromoteError(result.message);
        return;
      }
      setPromoteDraft(null);
      if (result.message) setNotice(result.message);
    } finally {
      setPromoteBusy(false);
    }
  }, [promoteDraft, sessionId]);
  const [killRetained, setKillRetained] = useState<{
    member: TeamMember;
    warning: string;
    count: number;
  } | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const [dmTarget, setDmTarget] = useState<string | null>(null);
  const bodyWidthRef = useRef<HTMLDivElement | null>(null);
  const [bodyWidth, setBodyWidth] = useState(720);
  /**
   * 顶栏动作行按自身容器宽度判窄（不看视口）：窄窗把主操作收进更多菜单，
   * 宽窗保持原样的行内主操作。量的是动作行自己所在的整行容器，不是按钮组，避免自引用永远判窄。
   */
  const [headerRowEl, setHeaderRowEl] = useState<HTMLDivElement | null>(null);
  const headerRowWidth = useElementWidth(headerRowEl);
  const narrowHeader = headerRowWidth > 0 && headerRowWidth < TEAM_NARROW_CONTAINER_PX;

  const members = status?.members ?? [];
  const channels: TeamChannel[] = status?.channels ?? [];
  const memberUsage = status?.memberUsage ?? [];
  const { locale } = useI18n();
  const tabs = useMemo(() => buildChannelTabs(channels), [channels, locale]);
  const activeChannelTab: ChannelTab = tabs.find((tab) => tab.key === channelTab) ?? tabs[0]!;
  const memberByName = useMemo(
    () => new Map(members.map((member) => [member.name, member])),
    [members],
  );
  const memberById = useMemo(
    () => new Map(members.map((member) => [member.id, member])),
    [members],
  );
  const selectedMember = selectedMemberId ? memberById.get(selectedMemberId) ?? null : null;
  const unread = countUnread(messages, snapshot.lastSeenSeq);
  const mentionTargets = useMemo(
    () => detectMentionTargets(draft, members.map((member) => member.name)),
    [draft, members],
  );

  const filteredMessages = useMemo(
    () =>
      filterMessages(messages, {
        tab: activeChannelTab,
        search,
        sender: senderFilter,
      }),
    [messages, activeChannelTab, search, senderFilter],
  );

  // notice 自动消散（4500ms）
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => {
      setNotice(null);
    }, 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const el = bodyWidthRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setBodyWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 只有真的在看留言流时才标已读：停在「成员」等页签时不该把新消息吃掉（R46 B#35）。
  useEffect(() => {
    if (messages.length > 0 && activeTab === 'feed' && !selectedMember) {
      markTeamSeen(sessionId);
    }
  }, [sessionId, messages.length, activeTab, selectedMember]);

  // 用户滚上去读旧留言时不再强拉到最新；只有本来就贴着底部才跟随新消息。
  const nearBottomRef = useRef(true);
  const trackNearBottom = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }, []);

  const scrollToLatest = useCallback(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
  }, []);

  useEffect(() => {
    if (activeTab === 'feed' && !selectedMember && nearBottomRef.current) scrollToLatest();
  }, [filteredMessages.length, activeTab, selectedMember, scrollToLatest]);

  const switchTab = useCallback(
    (next: TeamTab) => {
      setSelectedMemberId(null);
      if (next !== 'raw' && activeTab !== 'raw') {
        setPreviousTab(activeTab);
      } else if (next === 'raw' && activeTab !== 'raw') {
        setPreviousTab(activeTab);
      }
      setActiveTab(next);
    },
    [activeTab],
  );

  const inspectMember = useCallback((member: TeamMember) => {
    setSelectedMemberId(member.id);
  }, []);

  const runAction = useCallback(
    async (key: string, action: () => Promise<{ ok: boolean; message: string }>) => {
      setBusyAction(key);
      setNotice(null);
      try {
        const result = await action();
        if (result.message) setNotice(result.message);
      } finally {
        setBusyAction(null);
      }
    },
    [],
  );

  const sendingRef = useRef(false);
  const submit = useCallback(async () => {
    if (!team || sendingRef.current) return;
    // 发送中再按 Enter 不重复提交（R46 B#34）。
    const text = normalizeBoardDraft(draft);
    if (!text) return;
    sendingRef.current = true;
    const submittedRaw = draft;
    setSending(true);
    setNotice(null);
    try {
      const result = await postTeamMessage(sessionId, {
        teamId: team.id,
        text,
        ...(dmTarget ? { dmTo: dmTarget } : {}),
        ...(activeChannelTab.channel ? { channel: activeChannelTab.channel } : {}),
      });
      if (!result.ok) {
        setNotice(result.message);
        return;
      }
      // 等待回执期间用户可能又写了新草稿：只有内容没变才清空，避免吞掉后续输入。
      setDraft((current) => (current === submittedRaw ? '' : current));
      setDmTarget(null);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [team, draft, sessionId, dmTarget, activeChannelTab.channel]);

  const activeMemberCount = useMemo(
    () =>
      members.filter((member) => member.state !== 'killed' && !isSystemMemberRole(member.role))
        .length,
    [members],
  );

  useEffect(() => {
    setSelectedMemberId(null);
  }, [sessionId]);

  const approvalWatch = useMemberPendingApprovals(snapshot, memberDisplayName);
  const approvalCount = team
    ? approvalWatch.approvals.filter(
        (item) => item.state !== 'resolved' && item.state !== 'timedOut',
      ).length
    : 0;
  const hasMemberApproval = approvalCount > 0;

  const needsYou = members.some(
    (member) =>
      deriveMemberDisplayState(member, {
        messages,
        pendingApprovalMemberIds: approvalWatch.pendingMemberIds,
      }) === 'needs-you',
  );

  const unsupportedDetail = useMemo(
    () => phase === 'unsupported' ? new Intl.ListFormat(locale).format(missingTeamHostMethods()) : '',
    [phase, locale],
  );

  useEffect(() => {
    if (initialTemplates !== undefined) {
      setTemplates(initialTemplates.filter((tpl) => tpl.archivedAt === null));
      return undefined;
    }
    if ((phase !== 'empty' && team) || !onCreateTeam) return undefined;
    let alive = true;
    void listTeamTemplates().then((list) => {
      if (alive) setTemplates(list);
    });
    return () => {
      alive = false;
    };
  }, [initialTemplates, phase, team, onCreateTeam]);

  const selectedTemplate = useMemo(
    () =>
      selectedTemplateId
        ? templates.find((tpl) => tpl.id === selectedTemplateId) ?? null
        : null,
    [templates, selectedTemplateId],
  );

  const submitCreateTeam = useCallback(async () => {
    if (!onCreateTeam) return;
    const payload = buildCreateTeamInput({
      titleDraft: createTitleDraft,
      selectedTemplateId,
      templates,
    });
    setCreatingTeam(true);
    setCreateError(null);
    try {
      const result = await onCreateTeam(payload);
      if (result && typeof result === 'object' && 'ok' in result && !result.ok) {
        setCreateError(result.message || t('team.teamCreateFailed'));
      }
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t('team.teamCreateFailed'));
    } finally {
      setCreatingTeam(false);
    }
  }, [onCreateTeam, createTitleDraft, selectedTemplateId, templates]);

  const nonReadyHeader = (
    <header className="sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] py-2.5">
      <div className="team-board-col flex items-center gap-2">
        <Users className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <span className="truncate text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
          {teamDisplayTitle(team?.title)}
        </span>
      </div>
    </header>
  );

  // ---- 非就绪态

  if (phase === 'unsupported') {
    return (
      <div className="flex h-full flex-col bg-[var(--bg-island)]">
        {nonReadyHeader}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <Bot className="icon-32 text-[var(--text-muted)]" aria-hidden="true" />
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {t('team.teamUnavailable')}
          </div>
          <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('team.retryInDesktopApp')}
          </p>
          {unsupportedDetail ? (
            <details className="max-w-[380px] text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              <summary className="cursor-pointer">{t('team.technicalDetails')}</summary>
              <p className="m-0 break-all">{t('team.missingTeamInterfaces', { interfaces: unsupportedDetail })}</p>
            </details>
          ) : null}
        </div>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="flex h-full flex-col bg-[var(--bg-island)]">
        {nonReadyHeader}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <AlertTriangle className="icon-32 text-[var(--status-danger)]" aria-hidden="true" />
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {t('team.teamLoadFailed')}
          </div>
          <div className="max-w-[420px] break-words text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {error}
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'loading') {
    return (
      <div className="flex h-full flex-col bg-[var(--bg-island)]">
        {nonReadyHeader}
        <div className="team-board-col flex-1 space-y-2.5 py-4">
          {[0, 1, 2, 3].map((index) => (
            <div
              key={index}
              className="h-10 animate-pulse rounded-[var(--radius-control)] bg-[var(--bg-subtle)]"
              style={{ animationDelay: `${index * 90}ms` }}
            />
          ))}
        </div>
      </div>
    );
  }

  if (phase === 'empty' || !team) {
    return (
      <div className="flex h-full flex-col bg-[var(--bg-island)]">
        {nonReadyHeader}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <Bot className="icon-40 text-[var(--text-faint)]" aria-hidden="true" />
          <div className="text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
            {t('team.noTeamYet')}
          </div>
          {onCreateTeam ? (
            <div className="w-full max-w-[320px] space-y-2.5 text-left">
              <input
                type="text"
                value={createTitleDraft}
                onChange={(event) => setCreateTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && !creatingTeam) {
                    event.preventDefault();
                    void submitCreateTeam();
                  }
                }}
                placeholder={selectedTemplate ? teamTemplateDisplayName(selectedTemplate) : t('team.optionalTeamName')}
                aria-label={t('team.teamName')}
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
              />
              {templates.length > 0 ? (
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="group"
                  aria-label={t('team.teamTemplate')}
                >
                  <button
                    type="button"
                    aria-pressed={selectedTemplate === null}
                    onClick={() => setSelectedTemplateId(null)}
                    className={[
                      'inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border px-2 py-1 text-[length:var(--fs-xs)]',
                      selectedTemplate === null
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                    ].join(' ')}
                  >
                    {selectedTemplate === null ? (
                      <Check className="icon-12" aria-hidden="true" />
                    ) : null}
                    {t('team.emptyTeam')}
                  </button>
                  {templates.map((tpl) => {
                    const active = selectedTemplate?.id === tpl.id;
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setSelectedTemplateId(tpl.id)}
                        title={t('team.teamTemplateMemberCount', { name: teamTemplateDisplayName(tpl), count: tpl.members.length })}
                        className={[
                          'inline-flex max-w-full cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border px-2 py-1 text-[length:var(--fs-xs)]',
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                            : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                        ].join(' ')}
                      >
                        {active ? (
                          <Check className="icon-12 shrink-0" aria-hidden="true" />
                        ) : null}
                        <span className="truncate">{teamTemplateDisplayName(tpl)}</span>
                        <span className="shrink-0 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] opacity-75">
                          {tpl.members.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {createError ? (
                <div role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                  {createError}
                </div>
              ) : null}
              <div className="flex justify-center">
                <Button
                  variant="primary"
                  size="sm"
                  loading={creatingTeam}
                  leftIcon={<Users className="icon-14" aria-hidden="true" />}
                  onClick={() => void submitCreateTeam()}
                >
                  {t('team.createTeam')}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // ---- 就绪态

  const showApprovalsTab = approvalCount > 0 || activeTab === 'approvals';
  const showRawTab = activeTab === 'raw';
  const filteredSenderMember = senderFilter ? memberByName.get(senderFilter) ?? null : null;
  const stopResume = resolveTeamStopResumeState(members);
  const permBadge = permissionMode ? TEAM_PERMISSION_MODE_BADGES[permissionMode] : null;

  const viewTabs: TabsItem[] = [
    { value: 'overview', label: t('team.overview'), icon: <LayoutGrid className="icon-14" /> },
    { value: 'feed', label: t('team.messageBoard'), suffix: <span className="tabular-nums text-[var(--text-muted)]">{messages.length}</span> },
    {
      value: 'members', label: t('team.members'),
      suffix: <>
        <span className="tabular-nums text-[var(--text-muted)]">{activeMemberCount}</span>
        {needsYou || hasMemberApproval ? (
          <span className="size-1.5 rounded-full bg-[var(--status-ask)]" aria-label={t('team.memberNeedsDecisionHint')} />
        ) : null}
      </>,
    },
    { value: 'graph', label: t('team.relationshipGraph'), icon: <Network className="icon-14" /> },
  ];
  if (showApprovalsTab) viewTabs.push({
    value: 'approvals', label: t('team.awaitingYourApproval'),
    suffix: <span className="tabular-nums text-[var(--status-ask)]">{approvalCount}</span>,
  });
  if (showRawTab) viewTabs.push({ value: 'raw', label: t('team.rawData') });

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-island)]">
      <header className="sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] pt-3">
        <div className="team-board-col">
          <div
            ref={setHeaderRowEl}
            className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 min-w-0"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <h2 className="m-0 min-w-[80px] flex-1 truncate text-[length:var(--fs-base)] font-semibold text-[var(--text-primary)]">
                {teamDisplayTitle(team.title)}
              </h2>

              <span
                className="inline-flex shrink-0 items-center gap-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]"
                title={t('team.teamLiveHint')}
              >
                <span className="team-live-dot" aria-hidden="true" />
                {t('team.live')}
              </span>

              {permBadge ? (
                <span
                  data-testid="team-board-permission-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                >
                  <span className={`inline-block h-1.5 w-1.5 rounded-full ${permBadge.dotClass}`} aria-hidden="true" />
                  {permBadge.label}
                </span>
              ) : null}

              {team.teamReadonly ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--status-readonly)]">
                  <ShieldCheck className="icon-12" aria-hidden="true" />
                  {t('team.teamReadonly')}
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {narrowHeader ? null : (
                <>
                  <ApprovalBannerButton
                    count={approvalCount}
                    onClick={() => switchTab('approvals')}
                  />

                  {stopResume.action === 'stop' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      style={TEAM_DANGER_BUTTON_STYLE}
                      loading={busyAction === 'stop-all'}
                      leftIcon={<Square className="icon-12" aria-hidden="true" />}
                      onClick={() => setConfirmStopAll(true)}
                    >
                      {t('team.stopAllMembers')}
                    </Button>
                  ) : stopResume.action === 'resume' ? (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={busyAction === 'resume-all'}
                      leftIcon={<Play className="icon-12" aria-hidden="true" />}
                      onClick={() =>
                        void runAction('resume-all', () => resumeTeamAll(sessionId, team.id))
                      }
                    >
                      {t('team.resume')}
                    </Button>
                  ) : null}
                </>
              )}

              <TeamCollaborationActions
                team={team}
                sessionId={sessionId}
                providers={providers}
                onNotice={setNotice}
                compact={narrowHeader}
                getReturnFocus={() => headerRowEl?.querySelector('button[data-team-board-more-actions]') ?? null}
                renderMenu={(rosterActions) => (
                  <DropdownMenu
                    align="end"
                    trigger={
                      <IconButton data-team-board-more-actions label={t('team.boardMoreActions')} size="sm" variant="secondary" className="h-[30px] w-[30px]">
                        <MoreHorizontal className="icon-14" aria-hidden="true" />
                      </IconButton>
                    }
                  >
                    {narrowHeader ? (
                      <>
                        {approvalCount > 0 ? (
                          <DropdownItem
                            icon={<ShieldAlert className="icon-14 text-[var(--status-ask)]" aria-hidden="true" />}
                            title={t('team.pendingApprovalCount', { count: approvalCount })}
                            onSelect={() => switchTab('approvals')}
                          />
                        ) : null}
                        {stopResume.action === 'stop' ? (
                          <DropdownItem
                            icon={<Square className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />}
                            title={t('team.stopAllMembers')}
                            disabled={busyAction === 'stop-all'}
                            onSelect={() => setConfirmStopAll(true)}
                          />
                        ) : stopResume.action === 'resume' ? (
                          <DropdownItem
                            icon={<Play className="icon-14" aria-hidden="true" />}
                            title={t('team.resume')}
                            disabled={busyAction === 'resume-all'}
                            onSelect={() =>
                              void runAction('resume-all', () => resumeTeamAll(sessionId, team.id))
                            }
                          />
                        ) : null}
                        {approvalCount > 0 || stopResume.action !== 'hidden' ? (
                          <DropdownSeparator />
                        ) : null}
                      </>
                    ) : null}
                    {rosterActions}
                    {onToggleSystemMember ? (
                      <>
                        <DropdownItem
                          title={t('team.narrator')}
                          selected={systemSwitches?.narrator ?? true}
                          rightText={(systemSwitches?.narrator ?? true) ? t('team.on') : t('team.off')}
                          onSelect={() => onToggleSystemMember('narrator', !(systemSwitches?.narrator ?? true))}
                        />
                        <DropdownItem
                          title={t('team.monitor')}
                          selected={systemSwitches?.monitor ?? false}
                          rightText={systemSwitches?.monitor ? t('team.on') : t('team.off')}
                          onSelect={() => onToggleSystemMember('monitor', !systemSwitches?.monitor)}
                        />
                        <DropdownSeparator />
                      </>
                    ) : null}
                    <DropdownItem
                      icon={<ShieldCheck className="icon-14" aria-hidden="true" />}
                      title={t('team.teamReadonly')}
                      selected={team.teamReadonly}
                      rightText={team.teamReadonly ? t('team.on') : t('team.off')}
                      onSelect={() =>
                        void runAction('readonly', () =>
                          setTeamReadonly(sessionId, team.id, !team.teamReadonly),
                        )
                      }
                    />
                    <DropdownItem
                      icon={<Braces className="icon-14" aria-hidden="true" />}
                      title={t('team.viewRawData')}
                      onSelect={() => switchTab('raw')}
                    />
                    <DropdownSeparator />
                    <DropdownItem
                      icon={<X className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />}
                      title={t('team.disbandTeam')}
                      onSelect={() => setConfirmDisband(true)}
                    />
                  </DropdownMenu>
                )}
              />
            </div>
          </div>

          <Tabs
            className="my-2 p-0.5"
            ariaLabel={t('team.teamBoardViews')}
            items={viewTabs}
            value={selectedMember ? '' : activeTab}
            onValueChange={(value) => switchTab(value as TeamTab)}
          />
        </div>
      </header>

      {/* 操作提示（4500ms 自动消散） */}
      {notice ? (
        <div className="team-board-col pt-2.5">
          <div
            role="status"
            className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
          >
            <span className="min-w-0 flex-1 break-words">{notice}</span>
            <IconButton label={t('team.collapseNotice')} size="sm" className="h-5 w-5" onClick={() => setNotice(null)}>
              <X className="icon-12" aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      ) : null}

      {/* 主体区：若选中了某成员，切入独立子会话旁观视图；否则渲染当前水平标签页 */}
      <div ref={bodyWidthRef} className="min-h-0 flex-1 overflow-hidden">
        {selectedMember ? (
          <TeamMemberSessionView
            member={selectedMember}
            displayState={deriveMemberDisplayState(selectedMember, {
              messages,
              pendingApprovalMemberIds: approvalWatch.pendingMemberIds,
            })}
            memberUsage={memberUsage.find((u) => u.memberId === selectedMember.id) ?? null}
            approvals={approvalWatch.approvals}
            onRefreshApprovals={approvalWatch.refresh}
            stopBusy={busyAction === `stop:${selectedMember.id}`}
            onStopMember={(member) =>
              void runAction(`stop:${member.id}`, () =>
                stopTeamMember(sessionId, team.id, member.id),
              )
            }
            onBack={() => {
              setSelectedMemberId(null);
              setActiveTab('members');
            }}
          />
        ) : activeTab === 'feed' ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="team-board-col flex min-h-0 flex-1 flex-col gap-2.5 py-3">
              {/* 搜索 + 频道条 */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[140px] flex-1">
                  <Search
                    className="icon-14 pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                    aria-hidden="true"
                  />
                  <input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t('team.messageSearchPlaceholder')}
                    aria-label={t('team.searchMessages')}
                    className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] py-1.5 pl-8 pr-2.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
                  />
                </div>
                <div
                  className="team-channel-strip no-scrollbar-x flex max-w-full items-center gap-1 overflow-x-auto"
                  onWheel={handleHorizontalWheel}
                >
                  {tabs.map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setChannelTab(tab.key)}
                      aria-pressed={channelTab === tab.key}
                      className={[
                        'shrink-0 cursor-pointer rounded-full border px-2.5 py-0.5 text-[length:var(--fs-count)]',
                        channelTab === tab.key
                          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                      ].join(' ')}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {senderFilter || search ? (
                <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  <span>
                    {t('team.senderFilter', { sender: senderFilter ? senderName(senderFilter) : '' })}
                    {senderFilter && search ? ' · ' : ''}
                    {search ? `“${search}”` : ''}
                  </span>
                  {filteredSenderMember ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<MessageSquare className="icon-12" aria-hidden="true" />}
                      onClick={() => inspectMember(filteredSenderMember)}
                    >
                      {t('team.viewSession')}
                    </Button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      setSenderFilter(null);
                      setSearch('');
                    }}
                    className="cursor-pointer rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {t('team.clearFilter')}
                  </button>
                </div>
              ) : null}

              {/* 留言流 */}
              <div
                ref={feedRef}
                onScroll={trackNearBottom}
                className="thin-scrollbar min-h-0 flex-1 space-y-1 overflow-y-auto rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1.5"
                role="log"
                aria-label={t('team.teamMessageFeed')}
              >
                {filteredMessages.length === 0 ? (
                  <div className="px-3 py-8 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {messages.length === 0 ? t('team.noMessagesYet') : t('team.noMatchingMessages')}
                  </div>
                ) : (
                  filteredMessages.map((message) => (
                    <MessageRow
                      key={message.seq}
                      message={message}
                      member={memberByName.get(message.sender) ?? null}
                      unread={message.seq > snapshot.lastSeenSeq}
                      onFilterSender={(sender) => {
                        setSenderFilter(sender);
                        setChannelTab('__all__');
                      }}
                      onInspectMember={inspectMember}
                    />
                  ))
                )}
              </div>

              {unread > 0 ? (
                <div className="flex justify-center">
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<ArrowDown className="icon-12" aria-hidden="true" />}
                    onClick={() => {
                      scrollToLatest();
                      markTeamSeen(sessionId);
                    }}
                  >
                    {t('team.jumpToNewMessages', { count: unread })}
                  </Button>
                </div>
              ) : null}

              {/* 发帖区（彻底去注释化，不写「Enter 发送 · Shift+Enter 换行」碎碎念） */}
              <div className="border-t border-[var(--border-hairline)] pt-2.5">
                <div className="flex items-end gap-2">
                  <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void submit();
                      }
                    }}
                    rows={2}
                    placeholder={t('team.writeMessage')}
                    aria-label={t('team.postToMessageBoard')}
                    className="min-h-[52px] flex-1 resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    loading={sending}
                    disabled={normalizeBoardDraft(draft) === null}
                    leftIcon={<Send className="icon-12" aria-hidden="true" />}
                    onClick={() => void submit()}
                  >
                    {t('team.send')}
                  </Button>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {mentionTargets.broadcast ? (
                    <span className="text-[var(--status-readonly)]">{t('team.wakeEntireTeam')}</span>
                  ) : mentionTargets.members.length > 0 ? (
                    <span className="text-[var(--status-readonly)]">
                      {t('team.wakeNamedMembers', { names: new Intl.ListFormat(locale).format(mentionTargets.members.map(senderName)) })}
                    </span>
                  ) : null}
                  {dmTarget ? (
                    <span className="text-[var(--status-readonly)]">{t('team.directMessageVisibility', { name: senderName(dmTarget) })}</span>
                  ) : null}
                  <span className="ml-auto flex items-center gap-1.5">
                    <span>{t('team.sendTo')}</span>
                    <SelectMenu
                      ariaLabel={t('team.selectDirectMessageRecipient')}
                      // 行内紧凑控件：共享触发器默认 w-full，这里按内容取宽，避免把「发给」这一行撑成整行。
                      className="w-auto!"
                      value={dmTarget ?? ''}
                      onValueChange={(next) => setDmTarget(next || null)}
                      options={[
                        { value: '', label: t('team.entireTeam') },
                        // 私聊按成员名寻址，名重复时两条选项的取值与文字完全相同；
                        // 原生 <select> 也会渲染两条一模一样的项，这里按取值去重，避免菜单出现重复键。
                        ...Array.from(
                          new Map(
                            members
                              .filter((member) => member.state !== 'killed' && member.role !== 'coordinator')
                              .map((member) => [member.name, memberDisplayName(member)] as const),
                          ),
                          ([value, label]) => ({ value, label }),
                        ),
                      ]}
                    />
                    {activeChannelTab.channel ? (
                      <span className="font-[family-name:var(--font-mono)]">
                        #{activeChannelTab.channel}
                      </span>
                    ) : null}
                  </span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="thin-scrollbar h-full overflow-y-auto py-3">
            <div className="team-board-col">
              {activeTab === 'overview' ? (
                <OverviewTab
                  team={team}
                  view={view}
                  members={members}
                  messages={messages}
                  onOpenRaw={() => switchTab('raw')}
                  onToggleSystemMember={onToggleSystemMember}
                  systemSwitches={systemSwitches}
                  onFeedback={async (text) => {
                    const result = await postTeamMessage(sessionId, {
                      teamId: team.id,
                      text: `@narrator ${text}`,
                    });
                    if (!result.ok) setNotice(result.message);
                  }}
                />
              ) : activeTab === 'members' ? (
                <MembersTab
                  members={members}
                  messages={messages}
                  memberUsage={memberUsage}
                  modelOptions={pairedModelOptions.length ? pairedModelOptions : modelOptions.map((item) => ({ ...item }))}
                  onInspectMember={inspectMember}
                  onStopMember={(member) =>
                    void runAction(`stop:${member.id}`, () =>
                      stopTeamMember(sessionId, team.id, member.id),
                    )
                  }
                  onKillMember={(member) => setConfirmKill(member)}
                  onMergeMember={(member) =>
                    void runAction(`merge:${member.id}`, () =>
                      mergeMemberBranch(sessionId, team.id, member.id),
                    )
                  }
                  onSetMemberModel={(member, modelId, providerId) =>
                    void runAction(`model:${member.id}`, () =>
                      setMemberModel(sessionId, team.id, member.id, modelId, providerId),
                    )
                  }
                  onShowMessages={(member) => {
                    setSenderFilter(member.name);
                    setChannelTab('__all__');
                    switchTab('feed');
                  }}
                  onRevealWorkspace={(member) =>
                    void runAction(`reveal:${member.id}`, () =>
                      revealPath(sessionId, member.workspacePath),
                    )
                  }
                  onPromoteMember={(member) => void openMemberPromote(member)}
                  onToggleSystemMember={onToggleSystemMember}
                  systemSwitches={systemSwitches}
                  pendingApprovalMemberIds={approvalWatch.pendingMemberIds}
                  onOpenApprovals={() => switchTab('approvals')}
                />
              ) : activeTab === 'graph' ? (
                <GraphTab
                  members={members}
                  messages={messages}
                  width={bodyWidth}
                  onInspectMember={inspectMember}
                />
              ) : activeTab === 'approvals' ? (
                <ApprovalDrawer
                  approvals={approvalWatch.approvals}
                  members={members}
                  messages={messages}
                  onRefresh={approvalWatch.refresh}
                  onShowMember={(memberName) => {
                    setSenderFilter(memberName);
                    setChannelTab('__all__');
                    switchTab('feed');
                  }}
                />
              ) : activeTab === 'raw' ? (
                <RawDataTab
                  status={status}
                  view={view}
                  messages={messages}
                  onBack={() => switchTab(previousTab === 'raw' ? 'feed' : previousTab)}
                />
              ) : null}
            </div>
          </div>
        )}
      </div>

      {/* 弹窗：停下全队 */}
      <ModalDialog
        open={confirmStopAll}
        onOpenChange={setConfirmStopAll}
        title={t('team.confirmStopTeam')}
        description={t('team.stopTeamModalDescription')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmStopAll(false)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busyAction === 'stop-all'}
              onClick={() => {
                setConfirmStopAll(false);
                void runAction('stop-all', () => stopTeamAll(sessionId, team.id));
              }}
            >
              {t('team.stopAllMembers')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.runningMembers', { count: members.filter((member) => member.state === 'working').length })}
        </div>
      </ModalDialog>

      {/* 弹窗：把队内临时席位保存为子智能体（升格） */}
      <ModalDialog
        open={promoteDraft !== null}
        onOpenChange={(next) => {
          if (!next) {
            setPromoteDraft(null);
            setPromoteError(null);
          }
        }}
        title={promoteDraft ? t('team.saveNamedAgent', { name: promoteDraft.name }) : t('team.saveAsAgent')}
        description={t('team.saveAgentDescription')}
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setPromoteDraft(null);
                setPromoteError(null);
              }}
            >
              {t('team.cancel')}
            </Button>
            <Button variant="primary" size="sm" loading={promoteBusy} onClick={() => void commitPromote()}>
              {t('team.save')}
            </Button>
          </>
        }
      >
        {promoteDraft ? (
          <div className="space-y-2.5 text-[length:var(--fs-xs)]">
            <label className="block space-y-1">
              <span className="text-[var(--text-secondary)]">{t('team.name')}</span>
              <input
                aria-label={t('team.agentName')}
                value={promoteDraft.name}
                onChange={(event) => setPromoteDraft({ ...promoteDraft, name: event.target.value })}
                className="min-h-[28px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[var(--text-secondary)]">{t('team.oneLineDuty')}</span>
              <input
                aria-label={t('team.oneLineDuty')}
                placeholder={t('team.longTermDutyPlaceholder')}
                value={promoteDraft.description}
                onChange={(event) => setPromoteDraft({ ...promoteDraft, description: event.target.value })}
                className="min-h-[28px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[var(--text-secondary)]">{t('team.longTermInstructions')}</span>
              <textarea
                aria-label={t('team.longTermInstructions')}
                rows={4}
                value={promoteDraft.systemPrompt}
                onChange={(event) => setPromoteDraft({ ...promoteDraft, systemPrompt: event.target.value })}
                className="w-full resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1.5 text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none"
              />
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={promoteDraft.enableWrite ? 'primary' : 'secondary'}
                aria-pressed={promoteDraft.enableWrite}
                onClick={() => setPromoteDraft({ ...promoteDraft, enableWrite: !promoteDraft.enableWrite })}
              >
                {promoteDraft.enableWrite ? t('team.canWriteFiles') : t('team.readonly')}
              </Button>
              <Button
                size="sm"
                variant={promoteDraft.autoMatch ? 'primary' : 'secondary'}
                aria-pressed={promoteDraft.autoMatch}
                onClick={() => setPromoteDraft({ ...promoteDraft, autoMatch: !promoteDraft.autoMatch })}
              >
                {promoteDraft.autoMatch ? t('team.autoMatch') : t('team.mentionOnly')}
              </Button>
              {/* 没有项目根就没有「项目级」可选：全局级是唯一能落地的范围。 */}
              {promoteDraft.workspaceRoot ? (
                <Button
                  size="sm"
                  variant={promoteDraft.scope === 'project' ? 'primary' : 'secondary'}
                  aria-pressed={promoteDraft.scope === 'project'}
                  onClick={() =>
                    setPromoteDraft({
                      ...promoteDraft,
                      scope: promoteDraft.scope === 'project' ? 'global' : 'project',
                    })
                  }
                >
                  {promoteDraft.scope === 'project' ? t('team.projectScope') : t('team.globalScope')}
                </Button>
              ) : null}
            </div>
            {promoteError ? (
              <div className="text-[var(--status-danger)]">{promoteError}</div>
            ) : null}
          </div>
        ) : null}
      </ModalDialog>

      {/* 弹窗：永久终止成员 */}
      <ModalDialog
        open={confirmKill !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmKill(null);
        }}
        title={confirmKill ? t('team.confirmTerminateNamed', { name: confirmKill.name }) : t('team.confirmTerminateMember')}
        description={t('team.terminateMemberDescription')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmKill(null)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busyAction === 'kill'}
              onClick={() => {
                const member = confirmKill;
                setConfirmKill(null);
                if (!member) return;
                void (async () => {
                  setBusyAction('kill');
                  setNotice(null);
                  try {
                    const result = await killTeamMember(sessionId, team.id, member.id);
                    if (!result.ok) {
                      setNotice(result.message);
                      return;
                    }
                    if (result.workspaceWarning) {
                      setKillRetained({
                        member,
                        warning: result.workspaceWarning,
                        count: result.uncommittedCount,
                      });
                    } else if (result.message) {
                      setNotice(result.message);
                    }
                  } finally {
                    setBusyAction(null);
                  }
                })();
              }}
            >
              {t('team.terminatePermanently')}
            </Button>
          </>
        }
      >
        <div className="space-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <div>{t('team.workspacePrefix')}{confirmKill ? formatWorkspaceMode(confirmKill.workspaceMode) : ''}</div>
          <div className="break-all font-[family-name:var(--font-mono)]">
            {confirmKill?.workspacePath ?? ''}
          </div>
        </div>
      </ModalDialog>

      {/* kill 确认缝（#231 P1-a）：副本有未提交改动被保留时，弹二次确认 */}
      <ModalDialog
        open={killRetained !== null}
        onOpenChange={(next) => {
          if (!next) setKillRetained(null);
        }}
        title={killRetained ? t('team.namedWorktreeRetained', { name: killRetained.member.name }) : t('team.worktreeRetained')}
        description={t('team.worktreeRetainedDescription')}
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Folder className="icon-12" aria-hidden="true" />}
              onClick={() => {
                const retained = killRetained;
                setKillRetained(null);
                if (retained) {
                  void runAction(`reveal:${retained.member.id}`, () =>
                    revealPath(sessionId, retained.member.workspacePath),
                  );
                }
              }}
            >
              {t('team.keepWorktreeAndOpen')}
            </Button>
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busyAction === 'release'}
              leftIcon={<X className="icon-12" aria-hidden="true" />}
              onClick={() => {
                const retained = killRetained;
                setKillRetained(null);
                if (retained) {
                  void runAction('release', () =>
                    releaseMemberWorkspace(sessionId, team.id, retained.member.id, true),
                  );
                }
              }}
            >
              {t('team.discardAndCleanWorktree')}
            </Button>
          </>
        }
      >
        <div className="space-y-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <div className="flex items-start gap-1.5 text-[var(--status-warning)]">
            <AlertTriangle className="icon-14 mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">
              {t('team.uncommittedChanges', { count: killRetained?.count ?? 0 })}
            </span>
          </div>
          <div className="break-words">{killRetained?.warning ?? ''}</div>
          <div className="break-all font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
            {killRetained?.member.workspacePath ?? ''}
          </div>
        </div>
      </ModalDialog>

      {/* 弹窗：解散团队 */}
      <ModalDialog
        open={confirmDisband}
        onOpenChange={setConfirmDisband}
        title={t('team.confirmDisbandTeam')}
        description={t('team.disbandTeamModalDescription')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDisband(false)}>
              {t('team.cancel')}
            </Button>
            <Button
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              size="sm"
              loading={busyAction === 'disband'}
              onClick={() => {
                setConfirmDisband(false);
                void runAction('disband', () => disbandTeam(sessionId, team.id));
              }}
            >
              {t('team.disbandAndArchive')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.remainingMembers', { count: members.filter((member) => member.state === 'working').length })}
        </div>
      </ModalDialog>

      <TeamScreenReaderHint
        members={members}
        messages={messages}
        pendingApprovalMemberIds={approvalWatch.pendingMemberIds}
      />
    </div>
  );
};

const TeamScreenReaderHint: React.FC<{
  members: readonly TeamMember[];
  messages: readonly BoardMessage[];
  pendingApprovalMemberIds?: ReadonlySet<string>;
}> = ({ members, messages, pendingApprovalMemberIds }) => {
  const { locale } = useI18n();
  const waiting = members.filter(
    (member) =>
      member.state !== 'killed' &&
      deriveMemberDisplayState(member, { messages, pendingApprovalMemberIds }) === 'needs-you',
  );
  if (waiting.length === 0) return null;
  return (
    <div role="status" aria-live="polite" className="sr-only">
      {t('team.teamNeedsDecision', { names: new Intl.ListFormat(locale).format(waiting.map(memberDisplayName)) })}
    </div>
  );
};

/** 供外层（页签）判断是否要渲染看板：团队能力可用 + 有队。 */
export function teamBoardUsable(snapshot: TeamSnapshot): boolean {
  return snapshot.phase === 'ready' && snapshot.team !== null;
}
