import { classifySubagentRecovery } from '@renderer/utils/recovery-semantics';
import { resolveOutputMotion, type OutputMotionSettings } from '@shared/desktop';
import { resolveStepAutoCollapse, type StepDisplayLevel, type StepAutoCollapse, type CollapsedReplyRetention } from '@shared/desktop';
import { classifyTurnReplies, groupAdjacentToolMessages, shouldAutoCollapseTurn, type ToolGroupKind } from './step-display';
import { useStillness } from '@renderer/hooks/useWorkspaceMotion';
import { canShowToolPayload, getToolFindSource, splitTrailingAttachmentPaths, visibleUserMessage, type FindTarget } from './FindBar';
import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import type { VaultCredentialResolution } from '@shared/vault';
import { VaultRequestCard } from '@renderer/components/chat/VaultRequestCard';
import type { CompactionStatus, TurnMemoryActivityRecord } from '@shared/contracts';
import { CompactionHistoryCard, CompactionRunningCard, mapCompactionHistorySlots } from './CompactionHistoryCard';
import { TurnDeliveryCard } from './TurnDeliveryCard';
import { t, translate } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import {
  inlineSlashTokens,
  resolveSlashCommandToneByName,
  slashTokenClassName,
  type SlashCommandTone,
} from './composer-slash';
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { History,
  KeyRound,
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Circle,
  Clock,
  Copy,
  Eye,
  FileDiff,
  FileImage,
  Pause,
  FilePenLine,
  FileText,
  Loader2,
  RotateCcw,
  Search,
  ShieldCheck,
  ShieldX,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  RunEvent,
  ApprovalAuditRecord,
  FileChange,
  Message,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  TodoItem,
  Turn,
} from '@shared/contracts';
import { classifyApprovalAuditOrigin, TURN_CONTINUATION_REQUEST_PREFIX } from '@shared/contracts';
import type { DesktopBridge } from '@shared/desktop';
import {
  buildLongTextChipDisplayLabel,
  buildLongTextChipLabel,
  unwrapLongTextChips,
  type LongTextChipData,
} from '@shared/long-text-chip';
import {
  buildQuoteChipDisplayLabel,
  buildQuoteChipLabel,
  extractAnnotationsBlock,
  parseQuoteSegments,
  type AnnotationChipItem,
} from '@shared/composer-chips';
import { SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { readWindowFrameHeight } from '@renderer/components/common/WindowFrame';
import { FileTypeIcon } from '@renderer/components/common/file-icons';
import { ReplyMemoryActions } from '@renderer/components/chat/ReplyMemoryPopover';
import { MessageActions } from '@renderer/components/chat/MessageActions';
import { MessageSelectionPopover, type MessageSelectionAnchor } from '@renderer/components/chat/MessageSelectionPopover';
import { UserMessageActions, type UserMessageEdit } from '@renderer/components/chat/UserMessageActions';
import { AttachmentPreview } from '@renderer/components/chat/AttachmentPreview';
import { SandboxCommandRetry } from '@renderer/components/chat/SandboxCommandRetry';
import { GenuiPanelHost } from '@renderer/components/genui/GenuiPanelHost';
import { copyTextToClipboard, getBridgeOrNull, formatErrorMessage } from '@renderer/services/host-bridge';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { LongTextTooltip } from '@renderer/components/ui/LongTextTooltip';
import {
  enqueueGenuiAction,
  foldGenuiActions,
  isSessionRunning,
  type QueuedGenuiAction,
} from '@shared/genui-state/action-queue';
import { useToast } from '@renderer/components/ui/Toast';
import { Button } from '@renderer/components/ui/Button';
import { CollapsibleSection } from '@renderer/components/ui/CollapsibleSection';
import { IconButton } from '@renderer/components/ui/IconButton';
import { Popover } from '@renderer/components/ui/Popover';
import { PortalContainerContext } from '@renderer/components/ui/PortalContainerContext';
import { isRateLimitError, RateLimitActionBar } from '@renderer/components/common/RateLimitActionBar';
import {
  computeRailPreviewPosition,
  formatTimelinePreviewText,
  resolveActiveNavMessageId,
  resolveTickIndexFromPointerY,
} from '@renderer/components/chat/timeline-rail-model';
import { toolDisplayName } from '@renderer/utils/tool-display-name';
import { extractBaseName, extractDirPath, formatBytes } from '@renderer/utils/format';
import { SubagentPromoteDraftCard } from '@renderer/components/chat/SubagentPromoteDraftCard';
import {
  parseSubagentToolResult,
  subagentRunDisplayName,
  subagentRunStatusLabel,
  subagentTierLabel,
} from '@renderer/components/chat/subagent-store';
import { TEAM_DANGER_BUTTON_STYLE } from '@renderer/components/team/team-view-model';
import {
  WorkingStatusTicker,
  type WorkingPhase,
  type WorkingStatusStyle,
} from '@renderer/components/chat/WorkingStatusTicker';


/** 稳定空引用：无批注的消息每帧拿到同一个数组，避免击穿下游 memo。 */
const EMPTY_ANNOTATIONS: readonly AnnotationChipItem[] = Object.freeze([]);

function formatTurnFailure(error: Turn['error']): string {
  if (!error?.message) return t('team.turnFailed');
  // 旧轮次保存的是供应商原始错误，渲染时只翻译可识别的固定模板。
  if (error.code === 'PROVIDER_ERROR' && error.detail) {
    const rejected = /^(.+) 请求被拒绝（HTTP (400|404|422)）：([\s\S]*)$/.exec(error.message);
    if (rejected && error.detail === `http_${rejected[2]}`) {
      const [, provider, status, detail] = rejected;
      return t('errors.coreExt.provider.requestRejectedDetail', { provider, status, detail });
    }
  }
  return error.message;
}

const MODEL_ROUTE_REASON_KEYS = [
  'errors.coreExt.routing.rateLimited',
  'errors.coreExt.routing.unreachable',
  'errors.coreExt.routing.disconnected',
  'errors.coreExt.routing.streamTimeout',
  'errors.coreExt.routing.timeout',
  'errors.coreExt.routing.quota',
] as const;

function formatModelRouteReason(reason: string): string {
  for (const key of MODEL_ROUTE_REASON_KEYS) {
    if (reason === translate('zh-CN', key)) return t(key);
  }
  const status = /HTTP (\d{3})/.exec(reason)?.[1];
  if (status) {
    for (const key of ['errors.coreExt.routing.providerRestricted', 'errors.coreExt.routing.unavailable'] as const) {
      if (reason === translate('zh-CN', key, { status })) return t(key, { status });
    }
  }
  return reason;
}

/**
 * 审批被拒导致本轮停止：这是用户（或钩子、权限档位）的决定，不是执行故障。
 * 时间线按「已拒绝，未执行」中性呈现，不再标红「执行失败 (APPROVAL_DENIED)」（2026-11-24）。
 */
export function isApprovalDeniedTurn(turn: { status: string; error?: { code?: string } | null }): boolean {
  return turn.status === 'failed' && turn.error?.code === 'APPROVAL_DENIED';
}

export type TimelinePreview = { kind: 'html' | 'web'; target: string; staticHtml?: true };

export function interruptedTurnId(
  status: string, turns: readonly Turn[], messages: readonly Message[],
): string | null {
  if (status !== 'idle') return null;
  const turn = turns.findLast(item => !item.id.startsWith('manual_'));
  if (turn?.status !== 'stopped') return null;
  return messages.some(message => message.turnId === turn.id &&
    (message.role === 'assistant' || (message.role === 'tool' && message.status === 'completed')) &&
    message.content.trim()) ? turn.id : null;
}

export interface TimelineListProps {
  extraMemoryTurnId?: string;
  extraMemorySections?: React.ReactNode;
  hasExtraMemoryUnread?: boolean;
  onReadExtraMemory?: () => void;
  turnMemoryActivity?: ReadonlyMap<string, TurnMemoryActivityRecord>;
  onMarkTurnMemoryRead?: (turnId: string) => void;
  onRefreshTurnMemory?: () => void;
  onOpenMemorySettings?: () => void;
  compaction?: CompactionStatus;
  liveVaultRequestIds?: readonly string[];
  onOpenWorkbenchPreview?: (preview: TimelinePreview) => void;
  continueInterrupted?: { turnId: string; run: () => Promise<unknown> | void };
  onInsertBtwResult?: (message: Message) => void;
  slashCommandTones?: ReadonlyMap<string, SlashCommandTone>;
  sessionId: string;
  turns: Turn[];
  events?: readonly RunEvent[];
  messages: Message[];
  fileChanges: FileChange[];
  approvalAudits: ApprovalAuditRecord[];
  onOpenFileDiff: (change: FileChange) => void;
  onRetryFailedTurn?: (turnId: string) => void;
  recoverableTurnId?: string;
  onRetryCommandDirect?: DesktopBridge['retryCommandDirect'];
  /** 429/限流失败卡的快捷切模入口（打开模型选择器）。 */
  onSwitchModel?: () => void;
  renderJumpButton?: (visible: boolean, onJump: () => void, meta?: JumpMeta) => React.ReactNode;
  onGenuiAction?: (action: string, payload: Record<string, unknown>) => void;
  /** 已持久化的 GenUI 面板状态（开/关 + 交互态）；内容仍由消息重放重建。 */
  genuiPanels?: Array<{ panelId: string; open: boolean; interaction: unknown }>;
  /** 助手消息反馈（消息 id → like/dislike）。 */
  messageFeedback?: Record<string, 'like' | 'dislike'>;
  onMessageFeedback?: (messageId: string, next: 'like' | 'dislike' | null) => void;
  /** 以某条助手消息为锚点分叉出新会话。 */
  onForkFromMessage?: (messageId: string) => void;
  /** 查看该锚点之后的文件历史并分叉。 */
  onTimeTravelFromMessage?: (messageId: string) => void;
  timeTravelDisabled?: boolean;
  timeTravelDisabledReason?: string;
  forkingMessageId?: string | null;
  /** 减弱动效：刻度跳转改为瞬时定位，不播平滑滚动。 */
  reducedMotion?: boolean;
  /** 运行态文案风格（3.0-R1-3）：lively = 花信书卷轻俏皮话，minimal = 只留阶段名。 */
  workingStatusStyle?: WorkingStatusStyle;
  outputMotion?: Partial<OutputMotionSettings>;
  stepDisplayLevel?: StepDisplayLevel;
  stepAutoCollapse?: StepAutoCollapse;
  collapsedReplyRetention?: CollapsedReplyRetention;
  revealFirstMessage?: boolean;
  /** 编辑用户消息：把原文填回输入台，发送作为新消息。 */
  onEditUserMessage?: (content: string, edit?: UserMessageEdit) => void | Promise<void>;
  /** 编辑被禁用的原因（如会话运行中）；有值时编辑按钮禁用并提示。 */
  editUserMessageBlockedReason?: string | null;
  /**
   * 外部请求跳到某条消息（B-5 会话内搜索用）。
   * 只传 messageId，滚动逻辑留在组件内部——不把 messageRefs 暴露出去。
   */
  jumpToMessageId?: string | null;
  findQuery?: string;
  findTarget?: FindTarget | null;
  findActive?: boolean;
  /** 命中消息所属的会话 id（E-13 跨会话跳转）：与会话不对齐时先不跳。 */
  jumpToSessionId?: string | null;
  /** 跳转完成回调（清空外层状态，避免重复触发）。 */
  onJumpedToMessage?: () => void;
  /**
   * 会话详情是否还在加载（E-13）。
   *
   * 跨会话跳转时必须等它为 false：搜索命中的是**别的会话**里的消息，
   * 切会话后时间线要重新渲染，ref 才会登记；早消费只会扑空并把跳转请求白白丢掉。
   */
  sessionLoading?: boolean;
  /** G4 子代理运行态与联动操作。 */
  subagentRuns?: readonly SubagentRunRecord[];
  onOpenSubagentSession?: (run: SubagentRunRecord) => void;
  onStopSubagentRun?: (runId: string) => void;
  onSubagentPromoted?: (result: { profile: SubagentProfile; run: SubagentRunRecord }) => void;
  /** 是否在消息流中展示每轮最新待办卡片（默认 true）。 */
  showTodoCardInTimeline?: boolean;
  /** C-4：选中消息正文后点击「引用追问」。 */
  onQuoteSelection?: (selectedText: string) => void;
  /** C-4：选中消息正文后点击「批注」。 */
  onAnnotateSelection?: (selectedText: string) => void;
  /** Plan 18 #7：受控批注列表与增删改回调（未传时内部维护并经事件桥同步输入台）。 */
  annotations?: readonly AnnotationChipItem[];
  onCreateAnnotation?: (item: Omit<AnnotationChipItem, 'id' | 'index'>) => void;
  onUpdateAnnotation?: (id: string, comment: string) => void;
  onDeleteAnnotation?: (id: string) => void;
  onQuoteChipSelection?: (quote: { sourceMessageId?: string | null; excerpt: string }) => void;
  onOpenWorkspaceFile?: (filePath: string, line?: number, column?: number, endLine?: number) => void;
  onFileRefError?: (err: unknown) => void;
}

// 折叠开合按对象 id 记住（同一会话内切走再回来仍保留）。
const persistedOpenState = new Map<string, boolean>();

/**
 * 稳定的空反馈表。
 * 默认参数写 `= {}` 会每次渲染新建对象，依赖它的 effect 会成环（K-013）。
 */
const EMPTY_FEEDBACK: Record<string, 'like' | 'dislike'> = {};
const EMPTY_SUBAGENT_RUNS: SubagentRunRecord[] = [];

/**
 * 折叠态预览行剥离常见 Markdown 标记，避免直接暴露 `##`、`---`、`**` 等生硬符号。
 */
function longTextDisplayLabel(chip: LongTextChipData): string {
  return chip.label === buildLongTextChipLabel(chip.fullText)
    ? buildLongTextChipDisplayLabel(chip.fullText)
    : chip.label;
}

function stripMarkdownForPreview(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/^\s{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/gm, '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)\*(?=\S)|(?<=\S)\*(?=\s|$)/g, '$1')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export interface SubagentToolResultCardProps {
  message: Message;
  liveRun?: SubagentRunRecord | null;
  onOpenSession?: (run: SubagentRunRecord) => void;
  onStopRun?: (runId: string) => void;
  onPromoted?: (result: { profile: SubagentProfile; run: SubagentRunRecord }) => void;
  initialPromoteDraft?: SubagentPromoteDraft | null;
}

/**
 * 主对话内 `subagent` 工具调用结果卡：
 * - 任一 Tier 1 结果条提供安静的「升格为子智能体」按键；
 * - 当结果带 `suggestPromote === true` 且首轮完成后自动展开原位三行升格草稿。
 */
export const SubagentToolResultCard: React.FC<SubagentToolResultCardProps> = ({
  message,
  liveRun = null,
  onOpenSession,
  onStopRun,
  onPromoted,
  initialPromoteDraft = null,
}) => {
  const parsed = useMemo(() => parseSubagentToolResult(message.content), [message.content]);
  const runId = liveRun?.id ?? parsed?.runId ?? null;
  const childSessionId = liveRun?.childSessionId ?? parsed?.childSessionId ?? null;
  const rawAgentName = liveRun?.agentName ?? parsed?.agentName ?? t('team.subagent');
  const rawTier = liveRun?.tier ?? parsed?.tier ?? 'ephemeral';
  const agentName = subagentRunDisplayName({
    tier: rawTier,
    agentSlug: liveRun?.agentSlug ?? parsed?.agentSlug ?? null,
    agentName: rawAgentName,
  });
  const effectivePromotedSlug = liveRun?.promotedSlug ?? null;
  const effectiveTier = effectivePromotedSlug
    ? 'persistent'
    : (liveRun?.tier ?? parsed?.tier ?? 'ephemeral');
  const effectiveStatus =
    liveRun?.status ??
    parsed?.status ??
    (message.status === 'running'
      ? 'running'
      : message.status === 'failed'
        ? 'failed'
        : message.status === 'stopped'
          ? 'stopped'
          : 'done');
  const isCompleted = message.status !== 'running' && effectiveStatus !== 'running';
  const autoSuggest = Boolean((liveRun?.suggestPromote ?? parsed?.suggestPromote) && isCompleted);
  const canPromote = Boolean(runId) && effectiveTier === 'ephemeral' && !effectivePromotedSlug && isCompleted;

  const [manualPromote, setManualPromote] = useState<boolean | null>(null);
  const [dismissedAuto, setDismissedAuto] = useState(false);
  const [promotedLocalSlug, setPromotedLocalSlug] = useState<string | null>(null);
  const [outputOpen, setOutputOpen] = useState(false);

  const alreadyPromotedSlug = promotedLocalSlug ?? effectivePromotedSlug;
  const promoteVisible =
    Boolean(runId) &&
    !alreadyPromotedSlug &&
    canPromote &&
    (manualPromote !== null ? manualPromote : autoSuggest && !dismissedAuto);

  const syntheticRun: SubagentRunRecord | null = useMemo(() => {
    if (liveRun) return liveRun;
    if (!runId && !childSessionId) return null;
    return {
      id: runId ?? childSessionId!,
      parentSessionId: message.sessionId,
      childSessionId: childSessionId ?? runId!,
      tier: effectiveTier,
      agentSlug: parsed?.agentSlug ?? null,
      agentName,
      taskSummary: parsed?.output.slice(0, 120) ?? '',
      status: effectiveStatus,
      suggestPromote: autoSuggest,
      promotedSlug: alreadyPromotedSlug,
      errorMessage: parsed?.errorMessage ?? null,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
    };
  }, [
    liveRun,
    runId,
    childSessionId,
    message.sessionId,
    message.createdAt,
    message.updatedAt,
    effectiveTier,
    parsed,
    agentName,
    effectiveStatus,
    autoSuggest,
    alreadyPromotedSlug,
  ]);

  const recovery = syntheticRun && classifySubagentRecovery(syntheticRun);
  const outputText = parsed?.output || (!parsed ? message.content : '');

  return (
    <div
      data-subagent-result-card={runId ?? message.id}
      className="my-2 space-y-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Bot className="icon-14 shrink-0 text-[var(--status-ask)]" aria-hidden="true" />
          <span className="shrink-0 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
            {subagentTierLabel(alreadyPromotedSlug ? 'persistent' : effectiveTier)}
          </span>
          <span className="truncate font-medium text-[var(--text-primary)]">{agentName}</span>
          <span
            className={[
              'shrink-0 text-[length:var(--fs-count)]',
              effectiveStatus === 'running'
                ? 'text-[var(--status-readonly)]'
                : effectiveStatus === 'failed'
                  ? 'text-[var(--status-danger)]'
                  : 'text-[var(--text-muted)]',
            ].join(' ')}
          >
            {subagentRunStatusLabel(effectiveStatus)}
          </span>
          {alreadyPromotedSlug ? (
            <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-island)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-success)]">
              {t('team.promotedAs', { name: alreadyPromotedSlug })}
            </span>
          ) : null}
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          {effectiveStatus === 'running' && runId && onStopRun ? (
            <Button
              size="sm"
              variant="secondary"
              style={TEAM_DANGER_BUTTON_STYLE}
              leftIcon={<Square className="icon-12" aria-hidden="true" />}
              onClick={() => onStopRun(runId)}
            >
              {t('team.stop')}
            </Button>
          ) : null}
          {recovery?.riskLabelKey && (
            <span className="min-w-0 break-words">
              {t(recovery.riskLabelKey)}
              {!onOpenSession && recovery.labelKey && ` · ${t(recovery.labelKey)} · ${t('team.subagentConfirm')}`}
            </span>
          )}
          {syntheticRun && onOpenSession ? (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Eye className="icon-12" aria-hidden="true" />}
              data-subagent-recovery-action={recovery?.action}
              onClick={() => onOpenSession(syntheticRun)}
            >
              {t('team.viewSession')}{recovery?.labelKey && ` · ${t(recovery.labelKey)}`}
            </Button>
          ) : null}
          {canPromote && !alreadyPromotedSlug ? (
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<Sparkles className="icon-12" aria-hidden="true" />}
              onClick={() => {
                setDismissedAuto(false);
                setManualPromote((prev) => (prev === null ? !promoteVisible : !prev));
              }}
            >
              {t('team.promoteSubagent')}
            </Button>
          ) : null}
        </div>
      </div>

      {outputText ? (
        <div className="space-y-1">
          {outputOpen ? (
            <div className="text-[var(--text-secondary)] break-words leading-[var(--lh-base)]">
              <SafeTextRenderer text={outputText} />
            </div>
          ) : (
            <div className="text-[var(--text-secondary)] whitespace-pre-wrap break-words leading-[var(--lh-base)] line-clamp-3">
              {stripMarkdownForPreview(outputText) || outputText}
            </div>
          )}
          {outputText.length > 160 || outputText.includes('\n') ? (
            <Button
              size="sm"
              variant="ghost"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setOutputOpen((prev) => !prev)}
            >
              {outputOpen ? t('team.collapseOutput') : t('team.expandOutput')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {parsed?.errorMessage ? (
        <div className="text-[var(--status-danger)] break-words">{parsed.errorMessage}</div>
      ) : null}

      {promoteVisible && runId ? (
        <SubagentPromoteDraftCard
          runId={runId}
          initialDraft={initialPromoteDraft}
          onPromoted={(res) => {
            setPromotedLocalSlug(res.profile.slug);
            setManualPromote(false);
            onPromoted?.(res);
          }}
          onCancel={() => {
            setManualPromote(false);
            setDismissedAuto(true);
          }}
        />
      ) : null}
    </div>
  );
};

function usePersistedOpen(
  key: string,
  fallback: boolean,
): [boolean, (next: boolean) => void] {
  const [manual, setManual] = useState<boolean | null>(
    () => persistedOpenState.get(key) ?? null,
  );
  const open = manual ?? fallback;
  const setOpen = useCallback((next: boolean) => {
    persistedOpenState.set(key, next);
    setManual(next);
  }, [key]);
  return [open, setOpen];
}

function durationBetween(startIso: string, endIso?: string | null): number | null {
  const start = Date.parse(startIso);
  const end = endIso ? Date.parse(endIso) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return t('team.seconds', { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? t('team.minutesAndSeconds', { minutes: minutes, seconds: seconds }) : t('team.minutes', { minutes: minutes });
}

interface ReasoningFoldProps {
  forceRevealSeq?: number;
  messageId: string;
  reasoning: string;
  isStreaming: boolean;
  durationMs?: number | null;
}

function isLongPreview(text: string): boolean {
  return text.length > PAYLOAD_PREVIEW_CHARS || text.split('\n').length > 10;
}

const ReasoningFold: React.FC<ReasoningFoldProps> = ({
  forceRevealSeq,
  messageId,
  reasoning,
  isStreaming,
  durationMs,
}) => {
  const contentId = useId();
  // 手动开合优先；流式结束只改变默认值，不覆盖用户刚做出的选择。
  const [isOpen, setOpen] = usePersistedOpen(messageId, isStreaming);
  /** 展开全文：保留的那层思考限高预览区可一键摊平。 */
  const [fullText, setFullText] = useState(false);
  const [reasoningCopyState, copyReasoning] = useTemporaryCopy();
  useLayoutEffect(() => {
    if (forceRevealSeq === undefined) return;
    setOpen(true);
    setFullText(true);
  }, [forceRevealSeq, setOpen]);
  if (!reasoning.trim() || (forceRevealSeq === undefined && durationMs != null && durationMs < 1000)) return null;
  const label = isStreaming
    ? t('team.thinking')
    : durationMs !== null && durationMs !== undefined
      ? t('team.thoughtDuration', { duration: formatDuration(durationMs) })
      : t('team.reasoning');

  return (
    <div className="mb-2" data-reasoning-id={messageId}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={contentId}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen(!isOpen)}
        className="inline-flex items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
      >
        <ChevronRight
          className={`icon-14 transition-transform duration-[var(--duration-micro)] ease-[var(--ease-standard)]${isOpen ? ' rotate-90' : ''}`}
          aria-hidden="true"
        />
        {isStreaming ? (
          <Loader2
            className="icon-14 animate-spin text-[var(--status-readonly)]"
            aria-hidden="true"
          />
        ) : null}
        <span>{label}</span>
      </button>

      <CollapsibleSection open={isOpen} id={contentId}>
        <div
          data-find-body=""
          className={
            fullText
              ? 'mt-1 pl-3 border-l border-[var(--border-hairline)] text-[length:var(--fs-sm)] text-[var(--text-secondary)]'
              : 'fold-scroll fold-scroll--thinking mt-1 pl-3 border-l border-[var(--border-hairline)] text-[length:var(--fs-sm)] text-[var(--text-secondary)]'
          }
        >
          <SafeTextRenderer text={reasoning} plainPreWrap />
        </div>
        {isLongPreview(reasoning) ? (
          <div className="mt-1 ml-3 flex items-center gap-3">
            <button
              type="button"
              onClick={() => setFullText(!fullText)}
              className="bg-transparent border-0 p-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-primary)] cursor-pointer"
            >
              {fullText ? t('team.collapseFullText') : t('team.expandFullText')}
            </button>
            <button
              type="button"
              onClick={() => void copyReasoning(() => copyTextToClipboard(reasoning))}
              className="bg-transparent border-0 p-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-primary)] cursor-pointer"
            >
              {reasoningCopyState === 'failed' ? (
                <span role="status" className="text-[var(--status-danger)]" title={t('team.retryCopy')}>
                  {t('team.messageCopyFailed')}
                </span>
              ) : reasoningCopyState === 'copied' ? t('team.copiedFullText') : t('team.copyFullText')}
            </button>
          </div>
        ) : null}
      </CollapsibleSection>
    </div>
  );
};

type ToolReveal = Pick<FindTarget, 'messageId' | 'seq'>;
interface ToolRowProps {
  defaultRowOpen?: boolean;
  onManualToggle?: () => void;
  findRevealTool?: ToolReveal | null;
  message: Message;
  sandboxBlocked: boolean;
  onRetryCommandDirect?: TimelineListProps['onRetryCommandDirect'];
  onPreviewAttachment?: (attachment: ChatAttachment) => void;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickFirstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return '';
}

function firstNonEmptyLine(content: string | null | undefined): string {
  return (content ?? '').split('\n').find((line) => line.trim().length > 0)?.trim() ?? '';
}

function formatMemoryToolSummary(
  input: Record<string, unknown> | null,
  errorMsg: string,
): string {
  const action = pickFirstText(input?.action);
  let base: string;
  switch (action) {
    case 'status':
      base = t('team.memoryStatus');
      break;
    case 'query':
      base = t('team.memoryQuery');
      break;
    case 'save_profile': {
      const target = pickFirstText(input?.label, input?.key, input?.category);
      base = target ? t('team.profileSaveTarget', { target: target }) : t('team.profileSave');
      break;
    }
    case 'toggle_profile':
      base = t('team.profileToggle');
      break;
    case 'rollback_profile':
      base = t('team.profileRestore');
      break;
    case 'delete_profile':
      base = t('team.profileDelete');
      break;
    case 'save_memory': {
      const target = pickFirstText(input?.title, input?.layer);
      base = target ? t('team.memorySaveTarget', { target: target }) : t('team.memorySave');
      break;
    }
    case 'revoke_memory':
      base = t('team.memoryWithdraw');
      break;
    case 'restore_memory':
      base = t('team.memoryRestore');
      break;
    case 'distill_turn':
      base = t('team.memoryDistill');
      break;
    case 'run_dream':
      base = t('team.memoryConsolidate');
      break;
    case 'configure_system':
      base = t('team.memoryPolicy');
      break;
    case 'create_handoff': {
      const title = pickFirstText(input?.title);
      base = title ? t('team.handoffCreateNamed', { title: title }) : t('team.handoffCreate');
      break;
    }
    case 'claim_handoff':
      base = t('team.handoffClaimTool');
      break;
    case 'dismiss_handoff':
      base = t('team.handoffDismissTool');
      break;
    default:
      base = action ? t('team.memoryActionNamed', { action: action }) : t('team.memoryAction');
      break;
  }
  return errorMsg ? `${base}（${errorMsg}）` : base;
}

function formatInspectAppSummary(
  input: Record<string, unknown> | null,
  errorMsg: string,
): string {
  const section = pickFirstText(input?.section);
  let base: string;
  switch (section) {
    case 'memory':
      base = t('team.inspectMemory');
      break;
    case 'workspace':
      base = t('team.inspectWorkspace');
      break;
    case 'tools':
      base = t('team.inspectTools');
      break;
    case 'team':
      base = t('team.inspectTeam');
      break;
    case 'capabilities':
      base = t('team.inspectCapabilities');
      break;
    default:
      base = section ? t('team.inspectAppSection', { section: section }) : t('team.inspectApp');
      break;
  }
  return errorMsg ? `${base}（${errorMsg}）` : base;
}

const VAULT_TOOL_SUMMARY_VALUES = new Set([
  'fill', 'login', 'ok', 'approved', 'cancelled', 'denied', 'expired', 'failed', 'busy', 'timeout',
  'filled', 'submitted', 'submitted_unverified', 'manual_reentry_required', 'saved', 'success', 'unavailable',
  'user_cancelled', 'aborted', 'window_changed', 'window_closed', 'page_navigated', 'page_closed',
  'session_invalidated', 'vault_unavailable', 'prompt_failed', 'prompt_busy', 'taken_over', 'cannot_reopen_safely',
]);

/**
 * 将工具调用消息的原始内容格式化为一行可读摘要（去除原始 JSON envelope）。
 */
export function formatToolRowSummary(
  toolName: string | null | undefined,
  content: string | null | undefined,
): string {
  if (!content) return '';
  const credential = toolName === 'vault_list' || toolName === 'vault_request_credential' || toolName === 'browser_fill_secret';
  if (!credential && content.includes('vault_ref_')) return '[REDACTED]';
  const trimmed = content.trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('{')) {
    try {
      const parsed = asPlainRecord(JSON.parse(trimmed));
      if (parsed) {
        const resolvedTool = credential ? toolName : pickFirstText(parsed.toolName, toolName);
        const input = asPlainRecord(parsed.input);
        const output = parseTodoPayloadRecord(parsed.output);
        const errorObj = asPlainRecord(parsed.error);
        const phase = pickFirstText(parsed.phase);
        const errorMsg = pickFirstText(
          errorObj?.message,
          typeof parsed.error === 'string' ? parsed.error : '',
          output?.ok === false ? output.message : '',
          phase === 'error' ? output?.message : '',
        );

        if (resolvedTool === 'memory') {
          return formatMemoryToolSummary(input, errorMsg);
        }
        if (resolvedTool === 'inspect_app') {
          return formatInspectAppSummary(input, errorMsg);
        }
        if (resolvedTool === 'vault_list' || resolvedTool === 'vault_request_credential' || resolvedTool === 'browser_fill_secret') {
          const rawOrigin = pickFirstText(input?.origin, output?.origin);
          let origin = '';
          try { const u = new URL(rawOrigin); if (u.protocol === 'https:') origin = u.origin; } catch { origin = ''; }
          const status = [output?.status, output?.state, input?.action, output?.outcome, output?.reason]
            .map((value) => pickFirstText(value))
            .find((value) => VAULT_TOOL_SUMMARY_VALUES.has(value)) ?? '';
          return [toolDisplayName(resolvedTool), origin, status].filter(Boolean).join(' · ');
        }

        const primary = pickFirstText(
          input?.path,
          input?.file_path,
          input?.command,
          input?.query,
          input?.pattern,
          input?.url,
          input?.action,
          output?.summary,
          output?.message,
          errorMsg,
        );
        if (primary) {
          return errorMsg && primary !== errorMsg ? `${primary}（${errorMsg}）` : primary;
        }
        if (phase || 'stepIndex' in parsed || 'toolName' in parsed) {
          if (phase === 'start') return t('team.executing');
          if (phase === 'error') return t('team.executionFailed');
          return t('team.completed');
        }
      }
    } catch {
      // 非合法 JSON，退回首条非空行
    }
  }

  if (toolName === 'vault_list' || toolName === 'vault_request_credential' || toolName === 'browser_fill_secret') {
    const plainStatus = /^[{[]/.test(trimmed) ? '' : firstNonEmptyLine(content).trim();
    return [toolDisplayName(toolName), VAULT_TOOL_SUMMARY_VALUES.has(plainStatus) ? plainStatus : '']
      .filter(Boolean).join(' · ');
  }
  const looksLikeIncompleteJson = trimmed.startsWith('{') ||
    /^\[\s*(?:["{[]|(?:-?\d+(?:\.\d+)?|true|false|null)\s*(?:,|\]|$))/.test(trimmed);
  return looksLikeIncompleteJson ? t('team.toolDetailsUnavailable') : firstNonEmptyLine(content);
}

function previewValue(value: string, full: boolean): string {
  if (value.includes('vault_ref_')) return '[REDACTED]';
  if (/^[{[]/.test(value.trimStart())) {
    try {
      value = JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      // 带时间戳的日志也可能以方括号开头。
    }
  }
  if (value.includes('vault_ref_')) return '[REDACTED]';
  return full || value.length <= 2000 ? value : value.slice(0, 1997) + '...';
}

function toolDetailFields(content: string, full: boolean, running: boolean): Array<{ label: string; value: string }> {
  const fallback = (raw: unknown) => [{
    label: t('team.toolResultField'),
    value: previewValue(typeof raw === 'string' ? raw : JSON.stringify(raw), full),
  }];
  let record: Record<string, unknown> | null;
  try {
    record = asPlainRecord(JSON.parse(content));
  } catch {
    return fallback(content);
  }
  if (!record) return fallback(content);
  const input = asPlainRecord(record.input) ?? record;
  const output = parseTodoPayloadRecord(record.output) ?? parseTodoPayloadRecord(record.result) ?? record;
  const values = [
    [t('team.toolCommandField'), pickFirstText(input.command)],
    [t('team.toolPathField'), pickFirstText(input.path, input.file_path, output.path)],
    [t('team.toolQueryField'), pickFirstText(input.query, input.pattern, input.url)],
    [t('team.toolResultField'), pickFirstText(output.summary, output.message, output.content, record.output, record.result)],
    [t('team.toolStdoutField'), pickFirstText(output.stdout)],
    [t('team.toolStderrField'), pickFirstText(output.stderr)],
    [t('team.toolErrorField'), pickFirstText(asPlainRecord(record.error)?.message, record.error)],
    [t('team.toolExitField'), !running && typeof output.exitCode === 'number' ? String(output.exitCode) : ''],
  ] as const;
  const fields = values.filter(([, value]) => value)
    .map(([label, value]) => ({ label, value: previewValue(value, full) }));
  const result = record.output ?? record.result;
  if (result != null && !fields.some(field => field.label === t('team.toolResultField')) &&
      !output.stdout && !output.stderr && !('exitCode' in output)) fields.push(...fallback(result));
  if (fields.length || result != null || 'input' in record || 'phase' in record || 'toolName' in record || 'exitCode' in record) return fields;
  return fallback(content);
}

function parseBrowserScreenshotAttachment(message: Message): ChatAttachment | null {
  try {
    const raw = JSON.parse(message.content) as {
      attachment?: {
        id?: unknown;
        name?: unknown;
        path?: unknown;
        sizeBytes?: unknown;
        mimeType?: unknown;
        sha256?: unknown;
        createdAt?: unknown;
      };
    };
    const att = raw.attachment;
    if (!att || att.mimeType !== 'image/png' || typeof att.path !== 'string' || !att.path) {
      return null;
    }
    return {
      id: typeof att.id === 'string' && att.id ? att.id : message.id,
      kind: 'image',
      name: typeof att.name === 'string' && att.name ? att.name : 'browser-screenshot.png',
      path: att.path,
      sizeBytes: typeof att.sizeBytes === 'number' && Number.isFinite(att.sizeBytes) ? att.sizeBytes : 0,
      mimeType: 'image/png',
      sha256: typeof att.sha256 === 'string' ? att.sha256 : '',
      createdAt: typeof att.createdAt === 'string' && att.createdAt ? att.createdAt : message.createdAt,
    };
  } catch {
    return null;
  }
}

const BrowserScreenshotThumbnail: React.FC<{
  message: Message;
  onPreviewAttachment?: (attachment: ChatAttachment) => void;
}> = ({ message, onPreviewAttachment }) => {
  const [src, setSrc] = useState<string | null>(null);
  const attachment = useMemo(() => parseBrowserScreenshotAttachment(message), [message]);
  useEffect(() => {
    if (!attachment) {
      setSrc(null);
      return;
    }
    let alive = true;
    void loadAttachedImage(message.sessionId, attachment).then((resolved) => {
      if (alive && resolved) setSrc(resolved);
    });
    return () => { alive = false; };
  }, [message.sessionId, attachment]);
  if (!src || !attachment) return null;
  return (
    <button
      type="button"
      className="mt-2 block overflow-hidden rounded-[var(--radius-control)] border border-[var(--border-hairline)] cursor-zoom-in"
      onClick={() => {
        if (onPreviewAttachment) onPreviewAttachment({ ...attachment, previewDataUrl: src });
        else window.open(src, '_blank', 'noopener,noreferrer');
      }}
      aria-label={t('chat.previewBrowserScreenshot')}
    >
      <img src={src} alt={t('chat.browserScreenshotAlt')} className="max-h-40 max-w-xs object-contain" />
    </button>
  );
};

/** 单条工具调用：一行摘要，展开后载荷在固定高度内滚动。 */
const ToolRow: React.FC<ToolRowProps> = ({ defaultRowOpen = false, onManualToggle, message, findRevealTool, sandboxBlocked, onRetryCommandDirect, onPreviewAttachment }) => {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  /** 展开全文：唯一保留的那层限高预览区可一键摊平，不再吞滚轮。 */
  const [payloadExpanded, setPayloadExpanded] = useState(false);
  const revealSeq = findRevealTool?.messageId === message.id ? findRevealTool.seq : undefined;
  useLayoutEffect(() => {
    if (revealSeq === undefined) return;
    setManualOpen(true);
    setPayloadExpanded(true);
  }, [revealSeq]);
  const contentId = useId();
  const [payloadCopyState, copyPayload] = useTemporaryCopy();
  const isOpen = manualOpen ?? defaultRowOpen;
  // 结构化摘要会省略字段、重排内容，定位时切到与 FindBar 扫描完全同源的单一文本容器。
  const showSource = revealSeq !== undefined && canShowToolPayload(message);
  const allowRawPayloadCopy = canShowToolPayload(message);
  const fields = isOpen && allowRawPayloadCopy
    ? toolDetailFields(message.content, payloadExpanded, message.status === 'running') : [];
  const todos = message.toolName === 'todo_write' ? extractLatestTurnTodos([message]) : null;
  const summary = formatToolRowSummary(message.toolName, message.content);
  if (isOpen && !allowRawPayloadCopy) {
    // 凭证工具只展示白名单 summary（经 previewValue 二次脱敏），不输出其他字段与原始复制入口。
    const safe = pickFirstText(parseTodoPayloadRecord(parseTodoPayloadRecord(message.content)?.output)?.summary);
    if (safe) fields.push({ label: t('team.toolResultField'), value: previewValue(safe, false) });
    else if (message.content.includes('vault_ref_')) {
      fields.push({ label: t('team.toolResultField'), value: '[REDACTED]' });
    }
  }

  return (
    <div data-tool-message-id={message.id}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={contentId}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { onManualToggle?.(); setManualOpen(!isOpen); }}
        className="w-full flex items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-[var(--radius-tag)] text-left text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
      >
        <ChevronRight
          className={`icon-14 shrink-0 transition-transform duration-[var(--duration-micro)] ease-[var(--ease-standard)]${isOpen ? ' rotate-90' : ''}`}
          aria-hidden="true"
        />
        {renderToolIcon(message.toolName)}
        <span className="font-[family-name:var(--font-mono)] shrink-0">
          {toolDisplayName(message.toolName)}
        </span>
        {sandboxBlocked ? (
          <span className="shrink-0 whitespace-nowrap text-[var(--status-warning)]">{t('chat.sandbox.blocked')}</span>
        ) : isToolMessageApprovalDenied(message) ? (
          <span className="text-[var(--status-warning)] shrink-0">{t('team.approvalDenied')}</span>
        ) : message.status === 'failed' ? (
          <span className="status-underline-failed text-[var(--status-danger)] shrink-0">{t('team.failed')}</span>
        ) : message.status === 'running' ? (
          <span className="shrink-0 text-[var(--text-secondary)]">{t('team.executing')}</span>
        ) : null}
        {!isOpen && summary ? (
          <span className="min-w-0 truncate text-[var(--text-muted)]">{summary}</span>
        ) : null}
      </button>
      <CollapsibleSection open={isOpen} id={contentId}>
        {isOpen && (message.content || showSource) ? (
          <div
            data-find-body=""
            className={
              payloadExpanded
                ? 'mt-1 ml-5 space-y-1 whitespace-pre-wrap break-words'
                : 'fold-tool-payload mt-1 ml-5 max-h-64 space-y-1 overflow-y-auto overscroll-y-auto thin-scrollbar whitespace-pre-wrap break-words'
            }
          >
            {showSource ? (
              <div>{getToolFindSource(message)}</div>
            ) : (
              <>
                {fields.length ? (
                  <dl className="m-0 space-y-1">
                    {fields.map(({ label, value }) => (
                      <div key={label}>
                        <dt data-annotation-ignore="true" className="font-normal text-[var(--text-muted)]">{label}</dt>
                        <dd className="m-0 text-[var(--text-primary)]">{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
                {todos?.length ? (
                  <ul className="m-0 space-y-1 pl-4 text-[var(--text-muted)]">
                    {todos.map((todo) => (
                      <li key={todo.id}>{todo.content} · {t(TURN_TODO_STATUS_KEY[todo.status])}</li>
                    ))}
                  </ul>
                ) : !fields.length ? <p className="text-[var(--text-muted)]">{summary || t('team.toolDetailsUnavailable')}</p> : null}
                {message.toolName === 'browser_screenshot' || message.toolName === 'browser_full_screenshot' ? (
                  <BrowserScreenshotThumbnail message={message} onPreviewAttachment={onPreviewAttachment} />
                ) : null}
              </>
            )}
          </div>
        ) : null}
        {allowRawPayloadCopy && (isLongPreview(message.content) || fields.some(field => field.value.endsWith('...')) || payloadExpanded) ? (
          <div className="mt-1 ml-5 flex items-center gap-3">
            <button
              type="button"
              onClick={() => setPayloadExpanded(!payloadExpanded)}
              className="bg-transparent border-0 p-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-primary)] cursor-pointer"
            >
              {payloadExpanded ? t('team.collapseFullText') : t('team.expandFullText')}
            </button>
            {allowRawPayloadCopy ? (
              <button
                type="button"
                onClick={() => void copyPayload(() => copyTextToClipboard(message.content))}
                className="bg-transparent border-0 p-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-primary)] cursor-pointer"
              >
                {payloadCopyState === 'failed' ? (
                  <span role="status" className="text-[var(--status-danger)]" title={t('team.retryCopy')}>
                    {t('team.messageCopyFailed')}
                  </span>
                ) : payloadCopyState === 'copied' ? t('team.copiedFullText') : t('team.copyFullText')}
              </button>
            ) : null}
          </div>
        ) : null}
      </CollapsibleSection>
      {sandboxBlocked ? (
        <SandboxCommandRetry sessionId={message.sessionId} messageId={message.id} onRetry={onRetryCommandDirect} />
      ) : null}
    </div>
  );
};

interface TurnProcessSummaryProps {
  hidePreviews?: boolean;
  stepDisplayLevel?: StepDisplayLevel;
  stepAutoCollapse?: StepAutoCollapse;
  wasAtBottomRef?: React.RefObject<boolean>;
  hasRunningSubagents?: boolean;
  hasFailedSubagents?: boolean;
  readyEntries?: ReadonlySet<string>;
  findRevealTool?: ToolReveal | null;
  onOpenWorkbenchPreview?: TimelineListProps['onOpenWorkbenchPreview'];
  turn: Turn;
  toolMessages: Message[];
  asides?: Message[];
  fileChanges: FileChange[];
  approvalAudits: ApprovalAuditRecord[];
  onOpenFileDiff: (change: FileChange) => void;
  onRetryCommandDirect?: TimelineListProps['onRetryCommandDirect'];
  onPreviewAttachment?: (attachment: ChatAttachment) => void;
}

function renderToolIcon(toolName: string | null | undefined) {
  switch (toolName) {
    case 'vault_list':
    case 'vault_request_credential':
    case 'browser_fill_secret':
      return <KeyRound className="icon-14 text-[var(--status-ask)] shrink-0" aria-hidden="true" />;
    case 'read_file':
      return (
        <FileText className="icon-14 text-[var(--status-readonly)] shrink-0" aria-hidden="true" />
      );
    case 'write_file':
    case 'edit_file':
      return (
        <FilePenLine className="icon-14 text-[var(--status-auto)] shrink-0" aria-hidden="true" />
      );
    case 'search_code':
      return <Search className="icon-14 text-[var(--status-ask)] shrink-0" aria-hidden="true" />;
    case 'run_command':
      return <Terminal className="icon-14 text-[var(--status-danger)] shrink-0" aria-hidden="true" />;
    case 'memory':
      return <Brain className="icon-14 text-[var(--status-readonly)] shrink-0" aria-hidden="true" />;
    case 'inspect_app':
      return <Eye className="icon-14 text-[var(--status-readonly)] shrink-0" aria-hidden="true" />;
    default:
      return <Wrench className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />;
  }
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
      // 拒绝是用户（或钩子）的决定而非故障：用警示色，不用危险红（2026-11-24 与「已拒绝，未执行」同一口径）。
      return (
        <ShieldX className="icon-14 text-[var(--status-warning)] shrink-0" aria-hidden="true" />
      );
    default:
      return <Clock className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />;
  }
}



interface ToolGroup {
  key: string;
  kind: ToolGroupKind;
  items: Message[];
}

function toolGroupKind(toolName: string | null | undefined): ToolGroupKind {
  switch (toolName) {
    case 'read_file':
    case 'search_code':
      return 'explore';
    case 'run_command':
      return 'run';
    case 'write_file':
    case 'edit_file':
      return 'change';
    default:
      return 'other';
  }
}

function groupToolMessages(messages: Message[]): ToolGroup[] {
  return groupAdjacentToolMessages(messages, toolGroupKind);
}

function formatFileChangesSummary(
  fileChanges: readonly FileChange[],
  fallbackCount: number,
): string {
  if (fileChanges.length === 0) {
    return t('team.filesChanged', { count: fallbackCount });
  }
  const uniquePaths = new Set(fileChanges.map((c) => c.path));
  return uniquePaths.size === fileChanges.length
    ? t('team.filesChanged', { count: uniquePaths.size })
    : t('team.filesChangedWithEdits', { files: uniquePaths.size, edits: fileChanges.length });
}

function toolGroupLabel(group: ToolGroup, fileChanges: readonly FileChange[] = []): string {
  const count = group.items.length;
  switch (group.kind) {
    case 'explore':
      return t('team.reviewedItems', { count: count });
    case 'run':
      return t('team.commandsRun', { count: count });
    case 'change':
      return formatFileChangesSummary(fileChanges, count);
    default:
      return t('team.toolCalls', { count: count });
  }
}

export function isToolMessageApprovalDenied(message: Message): boolean {
  const content = message.content ?? '';
  if (content.trimStart().startsWith('{')) {
    try {
      const parsed = asPlainRecord(JSON.parse(content));
      const output = asPlainRecord(parsed?.output);
      const code = pickFirstText(
        asPlainRecord(parsed?.error)?.code,
        parsed?.code,
        asPlainRecord(output?.error)?.code,
        output?.code,
      );
      if (code) return code === 'APPROVAL_DENIED';
    } catch {
      // 旧记录可能是纯文本或不完整的工具信封。
    }
  }
  return content.includes('APPROVAL_DENIED') || content.includes('审批未通过 (denied)');
}

function isToolMessageFailed(message: Message): boolean {
  if (isToolMessageApprovalDenied(message)) return false;
  const rawStatus = message.status as string;
  if (rawStatus === 'failed' || rawStatus === 'error') return true;
  const trimmed = message.content?.trim();
  if (!trimmed || !trimmed.startsWith('{')) return false;
  try {
    const parsed = asPlainRecord(JSON.parse(trimmed));
    if (!parsed) return false;
    const output = asPlainRecord(parsed.output);
    const errorObj = asPlainRecord(parsed.error);
    return (
      parsed.phase === 'error' ||
      parsed.status === 'error' ||
      parsed.status === 'failed' ||
      output?.ok === false ||
      (typeof parsed.error === 'string' && parsed.error.trim().length > 0) ||
      Boolean(errorObj?.message)
    );
  } catch {
    return false;
  }
}

function countToolGroupFailures(items: readonly Message[]): number {
  return items.reduce((acc, item) => (isToolMessageFailed(item) ? acc + 1 : acc), 0);
}

function countToolGroupDenied(items: readonly Message[]): number {
  return items.reduce((acc, item) => (isToolMessageApprovalDenied(item) ? acc + 1 : acc), 0);
}

function isSandboxBlockedCommand(message: Message): boolean {
  if (message.toolName !== 'run_command') return false;
  try {
    return asPlainRecord(asPlainRecord(JSON.parse(message.content))?.output)?.sandboxBlocked === true;
  } catch {
    return false;
  }
}

export const ToolGroupSection: React.FC<{
  defaultRowOpen?: boolean;
  onManualToggle?: () => void;
  findRevealTool?: ToolReveal | null;
  group: ToolGroup;
  fileChanges: readonly FileChange[];
  open: boolean;
  onToggle: () => void;
  contentId: string;
  sandboxBlockedIds?: ReadonlySet<string>;
  onRetryCommandDirect?: TimelineListProps['onRetryCommandDirect'];
  onPreviewAttachment?: (attachment: ChatAttachment) => void;
}> = ({ defaultRowOpen, onManualToggle, group, findRevealTool, fileChanges, open, onToggle, contentId, sandboxBlockedIds, onRetryCommandDirect, onPreviewAttachment }) => {
  const failedCount = countToolGroupFailures(group.items);
  const deniedCount = countToolGroupDenied(group.items);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onToggle}
        className="inline-flex items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
      >
        <ChevronRight
          className={`icon-14 transition-transform duration-[var(--duration-micro)] ease-[var(--ease-standard)]${open ? ' rotate-90' : ''}`}
          aria-hidden="true"
        />
        <span>{toolGroupLabel(group, fileChanges)}</span>
        {failedCount > 0 ? (
          <span className="text-[var(--status-danger)]">{`· ${t('team.failedCount', { count: failedCount })}`}</span>
        ) : null}
        {deniedCount > 0 ? (
          <span className="text-[var(--status-warning)]">{`· ${t('team.deniedCount', { count: deniedCount })}`}</span>
        ) : null}
      </button>
      <CollapsibleSection open={open} id={contentId} lazyUnmount>
        <div className="mt-1 ml-5 pl-3 border-l border-[var(--border-hairline)] space-y-1">
          {group.items.map((item) => (
            <ToolRow key={item.id} message={item} sandboxBlocked={sandboxBlockedIds?.has(item.id) ?? false}
              defaultRowOpen={defaultRowOpen} onManualToggle={onManualToggle}
              findRevealTool={findRevealTool}
              onRetryCommandDirect={onRetryCommandDirect} onPreviewAttachment={onPreviewAttachment} />
          ))}
        </div>
      </CollapsibleSection>
    </div>
  );
};

export const TurnProcessSummary = React.memo(function TurnProcessSummary({
  stepDisplayLevel = 'standard',
  stepAutoCollapse = resolveStepAutoCollapse(stepDisplayLevel, undefined),
  wasAtBottomRef, hasRunningSubagents, hasFailedSubagents,
  hidePreviews,
  readyEntries = NO_ENTRIES,
  turn,
  findRevealTool,
  toolMessages,
  asides = [],
  fileChanges,
  approvalAudits,
  onOpenFileDiff,
  onOpenWorkbenchPreview,
  onRetryCommandDirect,
  onPreviewAttachment,
}: TurnProcessSummaryProps) {
  useI18n();
  const isTurnActive = turn.status === 'running' || turn.status === 'waitingApproval';
  const hasItems = toolMessages.length > 0 || asides.length > 0 || fileChanges.length > 0 || approvalAudits.length > 0;
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const sandboxBlockedIds = useMemo(() => new Set(toolMessages.filter(isSandboxBlockedCommand).map(({ id }) => id)), [toolMessages]);
  const rootRef = useRef<HTMLDivElement>(null);
  const wasActive = useRef(isTurnActive);
  const [collapsedAt, setCollapsedAt] = useState<StepDisplayLevel | null>(null);
  const defaultExpanded = stepDisplayLevel === 'detailed' || stepDisplayLevel === 'expanded';
  const expanded = manualExpanded ?? (defaultExpanded && collapsedAt !== stepDisplayLevel);
  const failures = countToolGroupFailures(toolMessages);
  const denied = countToolGroupDenied(toolMessages) > 0 || isApprovalDeniedTurn(turn) ||
    approvalAudits.some(audit => audit.decision === 'denied');
  const hasFailedOrDenied = Boolean(failures || denied || hasFailedSubagents);
  const hasRunningTools = toolMessages.some(m => m.status === 'running');
  useLayoutEffect(() => {
    const finished = wasActive.current && turn.status === 'completed';
    wasActive.current = isTurnActive;
    if (isTurnActive || collapsedAt !== stepDisplayLevel) setCollapsedAt(null);
    if (!finished || hasRunningTools) return;
    const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
    const userSelectingText = Boolean(selection?.toString() && selection.anchorNode &&
      rootRef.current?.closest?.('section')?.contains(selection.anchorNode));
    if (shouldAutoCollapseTurn({
      stepDisplayLevel, stepAutoCollapse, turnStatus: turn.status, hasRunningSubagents,
      hasFailedOrDenied, hasSandboxBlocked: sandboxBlockedIds.size > 0,
      userManuallyToggled: manualExpanded !== null, userSelectingText,
      userScrolledUp: wasAtBottomRef?.current === false,
    })) setCollapsedAt(stepDisplayLevel);
  }, [isTurnActive, turn.status, collapsedAt, stepDisplayLevel, stepAutoCollapse, hasRunningSubagents,
    hasFailedOrDenied, hasRunningTools, sandboxBlockedIds, manualExpanded, wasAtBottomRef]);
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>({});
  const contentId = useId();
  const groups = useMemo(() => groupToolMessages(toolMessages), [toolMessages]);
  const revealGroup = findRevealTool && groups.find(group => group.items.some(item => item.id === findRevealTool.messageId))?.key;
  useLayoutEffect(() => {
    if (!revealGroup) return;
    setManualExpanded(true);
    setGroupOverrides(prev => ({ ...prev, [revealGroup]: true }));
  }, [revealGroup, findRevealTool?.seq]);
  const groupDefaultOpen = defaultExpanded;
  const isGroupOpen = (group: ToolGroup) => groupOverrides[group.key] ??
    (groupDefaultOpen || group.items.some(({ id }) => sandboxBlockedIds.has(id)));
  const allGroupsOpen = groups.length > 0 && groups.every(isGroupOpen);

  if (!hasItems) return null;

  // auditOnly 恒为 true（表示「审计记录不能当授权用」），不能拿来区分人工与自动；按推导出的决定来源分组。
  // 未带来源的记录（如刚发出、尚未落库回写的待审批）按同一规则现场推导。
  const originOf = (audit: ApprovalAuditRecord) => audit.origin ?? classifyApprovalAuditOrigin(audit);
  const manualAudits = approvalAudits.filter((audit) => originOf(audit) === 'manual');
  // 规则放行与钩子代决都不是用户本人的决定，同列在过程区下方，但分开计数、分开标注（钩子也可能是拒绝）。
  const autoAudits = approvalAudits.filter((audit) => originOf(audit) !== 'manual');
  const ruleAuditCount = autoAudits.filter((audit) => originOf(audit) === 'auto').length;
  const hookAuditCount = autoAudits.length - ruleAuditCount;

  const commands = toolMessages.filter((message) => toolGroupKind(message.toolName) === 'run').length;
  const uniqueFiles = new Set(fileChanges.map(({ path }) => path)).size;

  const turnDurationMs = durationBetween(turn.startedAt, turn.endedAt);
  const activity = isTurnActive ? t('team.turnWorking') : t('team.turnProcess');
  const pills: Array<{ id: string; label: string; ink: string; ready?: boolean }> = [
    { id: 'activity', label: activity, ink: 'neutral' },
    ...(denied ? [{ id: 'denied', label: t('team.approvalDenied'), ink: 'amber' }] : []),
    ...(turn.status === 'waitingApproval' ? [{ id: 'pending', label: t('team.waitingApproval'), ink: 'amber' }] : []),
    ...((turn.status === 'failed' || hasFailedSubagents) && !denied && !failures
      ? [{ id: 'failed', label: t('team.failed'), ink: 'rose' }] : []),
    ...(hasRunningSubagents || hasRunningTools
      ? [{ id: 'running', label: t('team.executing'), ink: 'neutral' }] : []),
    ...(turnDurationMs !== null
      ? [{ id: 'duration', label: t('team.workedDuration', { duration: formatDuration(turnDurationMs) }), ink: 'neutral' }]
      : []),
    ...(commands ? [{ id: 'commands', label: t('team.commandsRun', { count: commands }), ink: 'indigo' }] : []),
    ...(uniqueFiles
      ? [{
          id: 'files',
          label: t('team.filesChanged', { count: uniqueFiles }),
          ink: 'pine',
          ready: fileChanges.some(fc => readyEntries.has('file:' + fc.id)),
        }]
      : []),
    ...(failures ? [{ id: 'failures', label: t('team.failedCount', { count: failures }), ink: 'rose' }] : []),
    ...(approvalAudits.length
      ? [{ id: 'approvals', label: t('team.approvalCount', { count: approvalAudits.length }), ink: 'amber' }]
      : []),
  ];
  const steps = [...toolMessages, ...asides].sort((a, b) => a.seq - b.seq);
  const recentSteps = isTurnActive && stepDisplayLevel !== 'concise' ? steps.slice(-3) : [];
  const previews = !hidePreviews && onOpenWorkbenchPreview ? collectTimelinePreviews(toolMessages, fileChanges) : [];

  return (
    <div ref={rootRef} data-step-level={stepDisplayLevel} data-step-auto-collapse={stepAutoCollapse}
      className="my-2 text-[length:var(--fs-xs)]">
      <div className="flex items-center gap-x-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setManualExpanded(!expanded)}
          className="inline-flex min-w-0 items-center gap-1.5 py-1 px-1.5 -ml-1.5 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
        >
          <ChevronRight
            className={`icon-14 transition-transform duration-[var(--duration-micro)] ease-[var(--ease-standard)]${expanded ? ' rotate-90' : ''}`}
            aria-hidden="true"
          />
          {isTurnActive ? (
            <Loader2
              className="icon-14 animate-spin text-[var(--status-readonly)]"
              aria-hidden="true"
            />
          ) : (
            <Activity
              className={[
                'icon-14 shrink-0',
                isApprovalDeniedTurn(turn)
                  ? 'text-[var(--status-warning)]'
                  : turn.status === 'failed'
                    ? 'text-[var(--status-danger)]'
                    : 'text-[var(--status-readonly)]',
              ].join(' ')}
              aria-hidden="true"
            />
          )}
          <span className="flex min-w-0 items-center gap-1.5 overflow-x-auto whitespace-nowrap">
            {pills.map((pill, index) => (
              <span key={pill.id} data-ink={pill.ink} style={{ color: 'var(--ink-' + pill.ink + ')' }}
                className={'shrink-0 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5' +
                  (index === 0 && turn.status === 'failed' && !isApprovalDeniedTurn(turn) ? ' status-underline-failed' : '') +
                  (pill.ready ? ' output-artifact-ready' : '')}>
                {pill.label}
              </span>
            ))}
          </span>
          {sandboxBlockedIds.size > 0 && <span className="shrink-0 whitespace-nowrap text-[var(--status-warning)]">{t('chat.sandbox.blocked')}</span>}
        </button>
        {expanded && groups.length > 0 ? (
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setManualExpanded(true);
              setGroupOverrides(
                Object.fromEntries(groups.map((group) => [group.key, !allGroupsOpen])),
              );
            }}
            aria-label={allGroupsOpen ? t('team.collapseAll') : t('team.expandAll')}
            title={allGroupsOpen ? t('team.collapseAll') : t('team.expandAll')}
            className="inline-flex items-center justify-center size-6 rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
          >
            {allGroupsOpen ? (
              <ChevronsUp className="icon-14" aria-hidden="true" />
            ) : (
              <ChevronsDown className="icon-14" aria-hidden="true" />
            )}
          </button>
        ) : null}
      </div>

      {!expanded && recentSteps.length ? (
        <ul className="m-0 mt-1 list-none space-y-1 pl-3 text-[var(--text-muted)]">
          {recentSteps.map((step) => (
            <li key={step.id} className="truncate">
              {step.role === 'tool' ? (
                <>
                  <span className="mr-1.5 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[var(--ink-indigo)]">
                    {toolDisplayName(step.toolName)}
                  </span>
                  {formatToolRowSummary(step.toolName, step.content)}
                </>
              ) : formatTimelinePreviewText(step.content, 220)}
            </li>
          ))}
        </ul>
      ) : null}
      <CollapsibleSection open={expanded} id={contentId} lazyUnmount>
        <div className="mt-1 pl-3 border-l border-[var(--border-hairline)] space-y-1.5">
          {asides.map((aside) => (
            <SafeTextRenderer key={aside.id} text={aside.content} className="text-[var(--text-muted)]" />
          ))}
          {manualAudits.length > 0 && autoAudits.length > 0 ? (
            <div className="text-[var(--text-muted)]">{t('team.approvalCount', { count: manualAudits.length })}</div>
          ) : null}
          {manualAudits.map((audit) => (
            <div
              key={audit.id}
              className="flex items-center justify-between gap-2 py-0.5 text-[var(--text-secondary)]"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {renderAuditIcon(audit.decision)}
                <span className="truncate">
                  {toolDisplayName(audit.toolName)} · {audit.summary}
                </span>
              </div>
              <span
                className={[
                  'shrink-0',
                  audit.decision === 'denied'
                    ? 'text-[var(--status-warning)]'
                    : audit.decision === 'timedOut' || audit.decision === 'aborted'
                      ? 'status-underline-failed text-[var(--status-danger)]'
                      : 'text-[var(--text-muted)]',
                ].join(' ')}
              >
                {audit.decision === 'approved'
                  ? t('team.approvalApproved')
                  : audit.decision === 'denied'
                    ? t('team.approvalDenied')
                    : audit.decision === 'pending'
                      ? t('team.approvalPending')
                      : audit.decision === 'timedOut'
                        ? t('team.approvalTimedOut')
                        : audit.decision === 'aborted'
                          ? t('team.approvalCancelled')
                          : audit.decision}
              </span>
            </div>
          ))}

          {groups.map((group, index) => (
            <ToolGroupSection
              findRevealTool={findRevealTool}
              key={group.key}
              defaultRowOpen={stepDisplayLevel === 'expanded'}
              onManualToggle={() => setManualExpanded(true)}
              group={group}
              fileChanges={fileChanges}
              open={isGroupOpen(group)}
              onToggle={() => {
                setManualExpanded(true);
                setGroupOverrides(prev => ({ ...prev, [group.key]: !isGroupOpen(group) }));
              }}
              contentId={`${contentId}-group-${index}`}
              sandboxBlockedIds={sandboxBlockedIds}
              onRetryCommandDirect={onRetryCommandDirect}
              onPreviewAttachment={onPreviewAttachment}
            />
          ))}

          {autoAudits.length > 0 ? (
            <div className="pt-1 space-y-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <div>
                {[
                  ruleAuditCount ? t('team.autoApprovalCount', { count: ruleAuditCount }) : '',
                  hookAuditCount ? t('team.hookDecisionCount', { count: hookAuditCount }) : '',
                ].filter(Boolean).join(' · ')}
              </div>
              {autoAudits.map((audit) => (
                <div
                  key={audit.id}
                  data-audit-only="true"
                  className="flex items-center justify-between gap-2 py-0.5 opacity-80"
                >
                  <span className="truncate">
                    {toolDisplayName(audit.toolName)} · {audit.summary}
                  </span>
                  <span
                    className={`shrink-0 ${
                      originOf(audit) === 'hook' && audit.decision === 'denied'
                        ? 'text-[var(--status-warning)]'
                        : 'text-[var(--text-faint)]'
                    }`}
                  >
                    {originOf(audit) === 'hook'
                      ? audit.decision === 'denied' ? t('team.hookDenied') : t('team.hookApproved')
                      : t('team.autoApproved')}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {fileChanges.map((fc) => (
            <button
              key={fc.id}
              type="button"
              onClick={() => onOpenFileDiff(fc)}
              className={'w-full flex items-center justify-between gap-2 py-0.5 px-1.5 -ml-1.5 rounded-[var(--radius-tag)] hover:bg-[var(--bg-hover)] text-left cursor-pointer' +
                (readyEntries.has('file:' + fc.id) ? ' output-artifact-ready' : '')}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <FileDiff
                  className="icon-14 text-[var(--status-readonly)] shrink-0"
                  aria-hidden="true"
                />
                <span className="text-[var(--text-primary)] truncate">
                  {extractBaseName(fc.path)}
                </span>
                <span className="text-[var(--text-faint)] truncate">{extractDirPath(fc.path)}</span>
              </div>
              <span className="font-[family-name:var(--font-mono)] shrink-0">
                <span className="text-[var(--diff-add)]">
                  {fc.addedLines === null ? '+—' : `+${fc.addedLines}`}
                </span>{' '}
                <span className="text-[var(--diff-del)]">
                  {fc.removedLines === null ? '-—' : `-${fc.removedLines}`}
                </span>
              </span>
            </button>
          ))}
        </div>
      </CollapsibleSection>
      {onOpenWorkbenchPreview && previews.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {previews.map(preview => (
            <Button key={preview.target} size="sm" variant="ghost"
              className={readyEntries.has(turn.id + ':preview:' + preview.target) ? 'output-artifact-ready' : undefined}
              title={preview.target} onClick={() => onOpenWorkbenchPreview(preview)}>
              {t('chat.openPreviewInWorkbench')}
              <span className="ml-1 max-w-40 truncate text-[var(--text-muted)]">{extractBaseName(preview.target)}</span>
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}, (a, b) => a.hidePreviews === b.hidePreviews && a.readyEntries === b.readyEntries && a.turn === b.turn && sameItems(a.toolMessages, b.toolMessages) &&
  a.findRevealTool === b.findRevealTool &&
  a.stepDisplayLevel === b.stepDisplayLevel && a.stepAutoCollapse === b.stepAutoCollapse &&
  a.hasRunningSubagents === b.hasRunningSubagents && a.hasFailedSubagents === b.hasFailedSubagents &&
  a.wasAtBottomRef === b.wasAtBottomRef &&
  sameItems(a.asides, b.asides) && sameItems(a.fileChanges, b.fileChanges) && sameItems(a.approvalAudits, b.approvalAudits) &&
  a.onOpenFileDiff === b.onOpenFileDiff && a.onRetryCommandDirect === b.onRetryCommandDirect &&
  a.onPreviewAttachment === b.onPreviewAttachment &&
  a.onOpenWorkbenchPreview === b.onOpenWorkbenchPreview);

export function collectTimelinePreviews(
  tools: readonly Message[], changes: readonly FileChange[],
): TimelinePreview[] {
  const previews = new Map<string, TimelinePreview>();
  const add = (kind: TimelinePreview['kind'], target: unknown, staticHtml = false) => {
    if (typeof target !== 'string') return;
    if (kind === 'html') {
      if (!/\.html?$/i.test(target) || /^(?![a-z]:[\\/])[a-z][\w+.-]*:/i.test(target)) return;
    } else {
      if (!/^https?:\/\//i.test(target)) return;
      const url = URL.parse(target);
      if (!url || url.username || url.password) return;
    }
    previews.set(target, { kind, target, ...(staticHtml ? { staticHtml: true } : {}) });
  };
  for (const change of changes) {
    if (change.operation !== 'delete') add('html', change.path);
  }
  for (const message of tools) {
    if (message.status !== 'completed' || !['workbench_show', 'browser_navigate'].includes(message.toolName ?? '')) continue;
    try {
      const data = asPlainRecord(JSON.parse(message.content));
      const result = asPlainRecord(data?.output) ?? data;
      if (data?.ok === false || result?.ok === false) continue;
      if (message.toolName === 'workbench_show' && result?.action === 'preview_html') {
        add('html', result.path, result.mode === 'static');
      }
      if (message.toolName === 'browser_navigate') add('web', result?.url);
    } catch {
      // 未保存结构化预览结果的旧消息无需显示入口。
    }
  }
  return [...previews.values()];
}

const VALID_TODO_STATUSES = new Set<TodoItem['status']>(['pending', 'in_progress', 'completed']);

const TURN_TODO_STATUS_KEY = {
  pending: 'team.todoPending',
  in_progress: 'team.inProgress',
  completed: 'team.completed',
} as const satisfies Record<TodoItem['status'], string>;

function parseTodoPayloadRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      return asPlainRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asPlainRecord(raw);
}

function sanitizeTodoItems(rawTodos: unknown): TodoItem[] {
  if (!Array.isArray(rawTodos)) return [];
  const valid: TodoItem[] = [];
  for (const item of rawTodos) {
    const record = asPlainRecord(item);
    if (!record) continue;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const content = typeof record.content === 'string' ? record.content.trim() : '';
    const status = record.status as TodoItem['status'];
    if (!id || !content || !VALID_TODO_STATUSES.has(status)) continue;
    valid.push({ id, content, status });
  }
  return valid;
}

/**
 * 从单轮工具消息中提取最后一次成功写入 `todo_write` 的待办快照。
 * 兼容运行时信封 `{ phase: 'result', output: { ok: true, todos } }` 与直接结果 `{ ok: true, todos }`（含 JSON 字符串形态）。
 */
export function extractLatestTurnTodos(toolMessages: readonly Message[]): TodoItem[] | null {
  let latest: TodoItem[] | null = null;

  for (const message of toolMessages) {
    const parsed = parseTodoPayloadRecord(message.content);
    if (!parsed) continue;

    const resolvedTool = pickFirstText(parsed.toolName, message.toolName);
    if (resolvedTool !== 'todo_write') continue;

    const phase = pickFirstText(parsed.phase);
    if (phase && phase !== 'result') continue;

    const resultRecord =
      phase === 'result' || 'output' in parsed ? parseTodoPayloadRecord(parsed.output) : parsed;
    if (!resultRecord || resultRecord.ok !== true || !Array.isArray(resultRecord.todos)) {
      continue;
    }

    const todos = sanitizeTodoItems(resultRecord.todos);
    latest = todos.length > 0 ? todos : null;
  }

  return latest;
}

function TurnTodoStatusIcon({ status }: { status: TodoItem['status'] }) {
  if (status === 'completed') {
    return <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />;
  }
  if (status === 'in_progress') {
    return (
      <Loader2 className="icon-12 animate-spin text-[var(--status-readonly)]" aria-hidden="true" />
    );
  }
  return <Circle className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />;
}

export interface TurnTodoCardProps {
  todos: readonly TodoItem[];
}

/**
 * 紧接在过程摘要下方的每轮最新待办浮岛卡片：只呈现本轮最后一次成功写入的待办快照。
 */
export const TurnTodoCard: React.FC<TurnTodoCardProps> = ({ todos }) => {
  const [manualExpanded, setExpanded] = useState<boolean | null>(null);
  const expanded = manualExpanded ?? todos.length <= 5;
  const listId = useId();
  if (todos.length === 0) return null;

  const completedCount = todos.filter((item) => item.status === 'completed').length;
  const current = todos.findIndex((item) => item.status === 'in_progress');
  const next = todos.findIndex((item) => item.status === 'pending');
  const focus = current < 0 ? (next < 0 ? todos.length - 1 : next) : current;
  const visibleTodos = expanded ? todos : todos.slice(Math.max(0, focus - 1), focus + 2);

  return (
    <section
      aria-label={t('team.turnTodoLabel')}
      data-testid="turn-todo-card"
      className="my-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-2 [[data-has-wallpaper=true]_&]:border-[var(--border-strong)] [[data-has-wallpaper=true]_&]:bg-[var(--bg-elevated)]"
    >
      <progress aria-label={t('team.turnTodoLabel')} value={completedCount} max={todos.length}
        className="mb-1 block h-0.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)] [&::-webkit-progress-bar]:bg-[var(--bg-subtle)] [&::-webkit-progress-value]:bg-[var(--ink-pine)]" />
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setExpanded(!expanded)}
          className="inline-flex items-center gap-1.5 py-0.5 px-1 -ml-1 rounded-[var(--radius-tag)] bg-transparent border-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
        >
          {expanded ? (
            <ChevronDown className="icon-14 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="icon-14 shrink-0" aria-hidden="true" />
          )}
          <span className="font-medium text-[var(--text-primary)]">{t('team.todoTitle')}</span>
          <span className="text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
            {`${completedCount}/${todos.length}`}
          </span>
        </button>
      </div>

      <ul id={listId} className="m-0 mt-1.5 p-0 list-none space-y-1">
          {visibleTodos.map((todo) => (
            <li
              key={todo.id}
              data-todo-status={todo.status}
              className="flex items-start gap-2"
            >
              <span className="shrink-0 mt-0.5">
                <TurnTodoStatusIcon status={todo.status} />
              </span>
              <span
                className={[
                  'min-w-0 flex-1 text-[length:var(--fs-xs)] break-words',
                  todo.status === 'completed'
                    ? 'text-[var(--ink-pine)] line-through'
                    : todo.status === 'in_progress'
                      ? 'text-[var(--ink-indigo)] font-medium'
                      : 'text-[var(--ink-neutral)]',
                ].join(' ')}
              >
                {todo.content}
              </span>
              <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t(TURN_TODO_STATUS_KEY[todo.status])}
              </span>
            </li>
          ))}
      </ul>
    </section>
  );
};

function internalInputKind(message: Message) {
  const content = message.content.trimStart();
  if (content.startsWith('[goal-continuation]')) return 'goal';
  if (message.visibility !== 'internal') return null;
  if (/^\[\u7f16\u6392\u4ea4\u63a5\]/u.test(content)) return 'handoff';
  if (/^\[\u7cfb\u7edf\u63a5\u7eed\]/u.test(content)) return 'continuation';
  if (content.startsWith('[timer-wakeup]')) return 'timer';
  return 'internal';
}

type ChatAttachment = NonNullable<Message['attachments']>[number];
const imageLoads = new Map<string, Promise<string | null>>();

function safePreviewSrc(value: string | null | undefined): string | null {
  return value && /^(?:data:image\/[\w.+-]+;base64,|jiushililu-media:\/\/file\/)/i.test(value) ? value : null;
}

function loadAttachedImage(sessionId: string, attachment: ChatAttachment) {
  const key = [sessionId, attachment.path, attachment.sha256].join('\0');
  const cached = imageLoads.get(key);
  if (cached) return cached;
  const bridge = getBridgeOrNull();
  const load = (async () => {
    const inspected = await bridge?.inspectAttachment?.({ path: attachment.path, sessionId, workspaceRoot: '' })
      .catch(() => null);
    if (inspected?.state === 'ok') {
      if (attachment.sha256 && inspected.attachment?.sha256 !== attachment.sha256) return null;
      const src = safePreviewSrc(inspected.imageDataUrl);
      if (src) return src;
    }
    const media = await bridge?.workbenchReadMediaPreview?.({ sessionId, targetPath: attachment.path })
      .catch(() => null);
    return media?.kind === 'image' ? safePreviewSrc(media.mediaUrl ?? media.dataUrl) : null;
  })();
  if (imageLoads.size >= 20) imageLoads.delete(imageLoads.keys().next().value!);
  imageLoads.set(key, load);
  void load.then((src) => {
    if (!src && imageLoads.get(key) === load) imageLoads.delete(key);
  });
  return load;
}

function MessageAttachmentTile({ attachment, sessionId, sticker, semantics, onPreview }: {
  attachment: ChatAttachment;
  sessionId: string;
  sticker: boolean;
  semantics: string;
  onPreview: (attachment: ChatAttachment) => void;
}) {
  const image = attachment.kind === 'image' || sticker;
  const animated = /(?:\.(?:gif|webp|apng)$|image\/(?:gif|webp|apng)$)/i.test(attachment.name) ||
    /image\/(?:gif|webp|apng)$/i.test(attachment.mimeType ?? '');
  const cachedSrc = safePreviewSrc(attachment.previewDataUrl);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const shouldLoad = image && (!cachedSrc || (sticker && animated));
  useEffect(() => {
    if (!shouldLoad) return;
    let active = true;
    void loadAttachedImage(sessionId, attachment).then((src) => {
      if (!active) return;
      setLoadedSrc(src);
      setFailed(!src && !cachedSrc);
    });
    return () => { active = false; };
  }, [attachment, sessionId, shouldLoad, cachedSrc]);
  const src = loadedSrc ?? cachedSrc;
  const label = image ? t('team.zoomPreview', { name: attachment.name }) : t('team.previewAttachment', { name: attachment.name });
  return (
    <button
      type="button"
      aria-label={label}
      title={semantics || attachment.name}
      onClick={() => {
        if (image && src && !failed) {
          onPreview({ ...attachment, kind: 'image', previewDataUrl: src });
        } else {
          onPreview(attachment);
        }
      }}
      className={image
        ? (sticker ? 'relative grid size-[144px] max-w-full place-items-center overflow-hidden rounded-[var(--radius-panel)] cursor-zoom-in'
          : 'relative grid size-20 place-items-center overflow-hidden rounded-[var(--radius-panel)] bg-[var(--bg-subtle)] cursor-zoom-in')
        : 'inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer'}
    >
      {image ? src && !failed ? (
        <img src={src} alt={semantics || attachment.name} className="size-full object-contain"
          onError={() => setFailed(true)} />
      ) : (
        <span className="flex min-w-0 flex-col items-center gap-1 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          <FileImage className="icon-14" aria-hidden="true" />
          {failed ? t('genui.mediaImageLoadFailure') : t('team.attachmentLoading')}
        </span>
      ) : (
        <>
          <FileTypeIcon fileName={attachment.name} size={16} />
          <span className="max-w-[180px] truncate">{attachment.name}</span>
          <span className="shrink-0 tabular-nums">{formatBytes(attachment.sizeBytes)}</span>
        </>
      )}
    </button>
  );
}

interface ScrollState {
  scrollTop: number;
  atBottom: boolean;
  /** 记录该坐标时的已挂载轮数窗口，切回会话恢复非贴底位置时先扩回对应窗口。 */
  visibleCount?: number;
}

interface AnnotationEditorDraft {
  id?: string;
  messageId: string;
  excerpt: string;
  comment: string;
  startOffset?: number;
  endOffset?: number;
  anchor: MessageSelectionAnchor;
}

interface AnnotationEditorOrigin {
  key: number;
  sessionId: string;
  trigger: HTMLButtonElement | null;
  restoreFocus: boolean;
}

function isAnnotationAnchorVisible(anchor: MessageSelectionAnchor, viewport: HTMLDivElement): boolean {
  const element = anchor instanceof Element ? anchor : anchor.contextElement;
  if (!element?.isConnected || !viewport.contains(element)) return false;
  const rect = anchor.getBoundingClientRect();
  const bounds = viewport.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 &&
    rect.bottom > Math.max(bounds.top, readWindowFrameHeight()) &&
    rect.top < Math.min(bounds.bottom, window.innerHeight) &&
    rect.right > Math.max(bounds.left, 0) &&
    rect.left < Math.min(bounds.right, window.innerWidth);
}

const BOTTOM_THRESHOLD_PX = 24;
export const INITIAL_VISIBLE_TURNS = 40;
export const LOAD_EARLIER_TURN_STEP = 40;
const segmentButton = 'select-none rounded-[var(--radius-control)] px-2 py-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';
/** 「回到底部」只在明确远离底部时出现，避免贴边压住正文（3.0-R2-1）。 */
const JUMP_BUTTON_GAP_PX = 160;

type JumpDirection = 'up' | 'down';
interface JumpMeta {
  direction: JumpDirection;
  label: string;
}

interface JumpState {
  direction: JumpDirection;
  accumDelta: number;
  scrollTop: number;
}

const initialJump: JumpState = { direction: 'down', accumDelta: 0, scrollTop: 0 };

function stepJump(
  state: JumpState,
  delta: number,
  { scrollTop, scrollHeight, clientHeight }: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
) {
  const bottomGap = scrollHeight - clientHeight - scrollTop;
  if (clientHeight <= 0 || scrollHeight < clientHeight * 1.5) {
    return { ...initialJump, scrollTop, visible: false };
  }
  if (scrollTop <= 48) {
    return { ...initialJump, scrollTop, visible: bottomGap > JUMP_BUTTON_GAP_PX };
  }
  const total = (delta * state.accumDelta < 0 ? 0 : state.accumDelta) + delta;
  const flip = Math.abs(total) >= 36;
  const direction: JumpDirection = flip ? (total < 0 ? 'up' : 'down') : state.direction;
  return {
    direction,
    scrollTop,
    accumDelta: flip ? 0 : total,
    visible: direction === 'up' || bottomGap > JUMP_BUTTON_GAP_PX,
  };
}

export function nextJumpDirection(
  state: JumpState,
  metrics: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
) {
  return stepJump(state, metrics.scrollTop - state.scrollTop, metrics);
}

export function nextWheelJumpDirection(
  state: JumpState,
  wheelDelta: number,
  metrics: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
) {
  return stepJump(state, wheelDelta, metrics);
}

export function findPreviousUserMessageOffset(
  anchors: ReadonlyArray<{ top: number }>,
  viewportTop: number,
): number | null {
  for (let i = anchors.length - 1; i >= 0; i--) {
    const top = anchors[i]!.top;
    if (top < viewportTop - 12) return top;
  }
  return null;
}

export function scrollTimeline(
  container: Pick<HTMLElement, 'scrollTo'>, top: number, reducedMotion: boolean,
) {
  container.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
}

export function TimelineJumpButton({ direction, label, onJump }: JumpMeta & { onJump: () => void }) {
  const Arrow = direction === 'up' ? ArrowUp : ArrowDown;
  return (
    <button
      type="button" aria-label={label} title={label} onClick={onJump}
      className="pointer-events-auto inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-control)] hover:bg-[var(--bg-hover)] hover:border-[var(--control-outline)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] cursor-pointer"
    >
      <Arrow className="icon-16" aria-hidden="true" />
    </button>
  );
}

/** 单条工具载荷超过这个长度才给「展开全文 / 复制全文」，短载荷不添乱。 */
const PAYLOAD_PREVIEW_CHARS = 400;

/**
 * 运行态阶段推导（3.0-R1-3）：只看本轮最近一条仍在跑的工具或正文。
 * 纯函数、无副作用——轮换本身封闭在 WorkingStatusTicker 内，这里只负责挑池子。
 */
export function deriveWorkingPhase(
  toolMessages: readonly Message[],
  assistantMessages: readonly Message[],
): WorkingPhase {
  const runningTool = toolMessages.findLast((message) => message.status === 'running');
  if (runningTool) {
    const name = runningTool.toolName ?? '';
    if (name === 'run_command') return 'command';
    if (name === 'ask_user_question') return 'reply';
    if (name.startsWith('browser_') || name === 'web_search' || name === 'fetch_url') return 'web';
    if (['read_file', 'write_file', 'edit_file', 'delete_file', 'search_code', 'list_dir',
      'find_files', 'read_tool_output', 'file_history'].includes(name)) return 'files';
    return 'working';
  }
  const streaming = assistantMessages.findLast(
    (message) => message.status === 'running' && message.content.trim().length > 0,
  );
  return streaming ? 'reply' : 'thinking';
}

/** 最近一次新增量的时间戳：取本轮消息里最新的 updatedAt，缺省回落到轮次开始时间。 */
export function resolveLastActivityAt(turn: Turn, messages: readonly Message[]): number {
  let latest = Date.parse(turn.startedAt);
  if (!Number.isFinite(latest)) latest = 0;
  for (const message of messages) {
    const updated = Date.parse(message.updatedAt ?? message.createdAt);
    if (Number.isFinite(updated) && updated > latest) latest = updated;
  }
  return latest > 0 ? latest : Date.now();
}

/** 本轮流式增量签名：即使 message.delta 未刷新 updatedAt，只要吐字或工具状态推进就会变化。 */
export function computeWorkingActivitySignature(
  toolMessages: readonly Message[],
  assistantMessages: readonly Message[],
): string {
  let runningTools = 0;
  let toolChars = 0;
  for (const message of toolMessages) {
    if (message.status === 'running') runningTools += 1;
    toolChars += message.content.length;
  }
  let textChars = 0;
  let reasoningChars = 0;
  for (const message of assistantMessages) {
    textChars += message.content.length;
    reasoningChars += message.reasoning?.length ?? 0;
  }
  return `${toolMessages.length}:${runningTools}:${toolChars}:${assistantMessages.length}:${textChars}:${reasoningChars}`;
}

function UserMessageBody({ id, reveal, revealSeq, children }: {
  id: string;
  reveal: boolean;
  revealSeq?: number;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const bodyId = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [atEnd, setAtEnd] = useState(true);

  const measure = useCallback(() => {
    const scroller = viewport.current;
    const text = content.current;
    if (!scroller || !text) return;
    setOverflow(text.getBoundingClientRect().height > 221);
    setAtEnd(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1);
  }, []);

  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver !== 'function' || !content.current || !viewport.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(content.current);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [measure]);

  useLayoutEffect(() => {
    if (reveal) setExpanded(true);
  }, [reveal, revealSeq]);

  return (
    <div className="relative w-fit min-w-0 max-w-full overflow-hidden rounded-[var(--radius-island)] bg-[var(--bg-subtle)]">
      <div className="relative">
        <div
          ref={viewport}
          id={bodyId}
          data-user-bubble
          data-message-selectable="true"
          data-message-id={id}
          onScroll={measure}
          className={`message-enter overflow-y-auto overscroll-y-auto thin-scrollbar text-[length:var(--fs-base)] leading-[1.7] text-[var(--text-primary)] ${expanded ? '' : 'max-h-[220px]'}`}
        >
          <div ref={content} className="px-3.5 py-2.5">{children}</div>
        </div>
        {overflow && !expanded && !atEnd ? (
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-[var(--bg-subtle)] to-transparent" />
        ) : null}
      </div>
      {overflow ? (
        <button type="button" data-annotation-ignore="true" aria-expanded={expanded} aria-controls={bodyId}
          className="cursor-pointer px-3.5 pb-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          onClick={() => {
            if (expanded && viewport.current) viewport.current.scrollTop = 0;
            setExpanded(!expanded);
          }}
        >
          {t(expanded ? 'team.collapse' : 'team.expandFullText')}
        </button>
      ) : null}
    </div>
  );
}

export function findTextOccurrenceRange(root: HTMLElement, query: string, occurrence: number): Range | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: { node: Node; start: number; end: number }[] = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent || node.parentElement?.closest('[data-annotation-ignore="true"], button, .sr-only')) continue;
    const start = text.length;
    text += node.textContent;
    parts.push({ node, start, end: text.length });
  }
  const normalized = text.toLowerCase();
  const first = normalized.indexOf(needle);
  if (first < 0) return null;
  let start = first;
  for (let i = 0; i < occurrence; i++) {
    start = normalized.indexOf(needle, start + needle.length);
    if (start < 0) { start = first; break; }
  }
  const end = start + needle.length;
  const from = parts.find(part => part.end > start);
  const to = parts.find(part => part.end >= end);
  if (!from || !to) return null;
  const range = doc.createRange();
  range.setStart(from.node, start - from.start);
  range.setEnd(to.node, end - to.start);
  return range;
}

type TimelineTurnGroup = {
  turn: Turn;
  userMessages: Message[];
  toolMessages: Message[];
  assistantMessages: Message[];
  fileChanges: FileChange[];
  audits: ApprovalAuditRecord[];
  modelSwitches: Array<Extract<RunEvent, { type: 'turn.model_switched' }>>;
};

function sameItems<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  return a === b || Boolean(a && b && a.length === b.length && a.every((item, index) => item === b[index]));
}

const TimelineTurn = React.memo(function TimelineTurn({ group, index, render, turnFindTarget }: {
  turnFindTarget: FindTarget | null;
  group: TimelineTurnGroup;
  index: number;
  render: (group: TimelineTurnGroup, index: number, turnFindTarget: FindTarget | null) => React.ReactNode;
}) {
  return render(group, index, turnFindTarget);
}, (prev, next) => {
  if (prev.render !== next.render || prev.index !== next.index || prev.turnFindTarget !== next.turnFindTarget) return false;
  const a = prev.group;
  const b = next.group;
  return a.turn === b.turn &&
    sameItems(a.userMessages, b.userMessages) && sameItems(a.toolMessages, b.toolMessages) &&
    sameItems(a.assistantMessages, b.assistantMessages) && sameItems(a.fileChanges, b.fileChanges) &&
    sameItems(a.audits, b.audits) && sameItems(a.modelSwitches, b.modelSwitches);
});

const hasInteractiveContent = (message: Message) => /(?:\x60{3}|~{3})[ \t]*dsh-ui\b|<dsh-ui>/i.test(message.content);

const NO_ENTRIES: ReadonlySet<string> = new Set();

// 只在提交后登记，避免并发渲染被丢弃时提前消耗入场机会。空列表后的首批数据可能是异步回填。
function useOutputEntries(
  sessionId: string, messages: Message[], changes: FileChange[], turns: Turn[],
  grow: boolean, glow: boolean, revealFirstMessage: boolean,
) {
  const seenMessageIds = useRef(new Set<string>());
  const seenArtifactKeysRef = useRef(new Set<string>());
  const previous = useRef<{ sessionId: string; since: number; tail?: string } | null>(null);
  const [entries, setEntries] = useState<ReadonlySet<string>>(NO_ENTRIES);
  useLayoutEffect(() => setEntries(NO_ENTRIES), [grow, glow]);
  useLayoutEffect(() => {
    const prior = previous.current;
    const reset = !prior || prior.sessionId !== sessionId;
    const since = reset ? Date.now() : prior.since;
    const seen = seenMessageIds.current;
    const artifacts = seenArtifactKeysRef.current;
    if (reset) {
      seen.clear();
      artifacts.clear();
    }
    const tail = prior?.tail ? messages.findLastIndex(m => m.id === prior.tail) : -1;
    const firstUser = revealFirstMessage ? messages.find(m => m.role === 'user' && !internalInputKind(m))?.id : undefined;
    // 上一轮有尾部锚点但本轮找不到（重连重载/列表被替换）时视为基线重播种，绝不把整屏历史当新到达。
    const live = !reset && (prior?.tail ? tail >= 0 : true);
    const newest = turns.findLast(turn => !turn.id.startsWith('manual_'))?.id;
    const fresh = new Set<string>();
    const ready = (key: string, eligible: boolean) => {
      if (!artifacts.has(key) && glow && live && eligible) fresh.add(key);
      artifacts.add(key);
    };
    for (const [index, message] of messages.entries()) {
      if (message.sessionId !== sessionId) continue;
      const known = seen.has(message.id);
      const appended = !known && index > tail && Date.parse(message.createdAt) >= since;
      const current = message.turnId === newest;
      if (current && live && appended && grow && message.id !== firstUser && message.role === 'user' &&
          !internalInputKind(message)) {
        fresh.add('bubble:' + message.id);
      }
      seen.add(message.id);
      if (message.status !== 'completed' || message.role === 'user' || artifacts.has('done:' + message.id)) continue;
      artifacts.add('done:' + message.id);
      if (message.role === 'assistant' && hasInteractiveContent(message)) {
        ready('genui:' + message.id, current && (known || appended));
      }
      if (message.role === 'tool') {
        for (const preview of collectTimelinePreviews([message], [])) {
          ready(message.turnId + ':preview:' + preview.target, current && (known || appended));
        }
      }
    }
    for (const change of changes) {
      if (change.sessionId !== sessionId || artifacts.has('file:' + change.id)) continue;
      // 用户自己在编辑器 Ctrl+S 的手动保存不是 Agent 交付成果，不触发成果轻亮。
      const manual = change.turnId.startsWith('manual_') || (change.callId ?? '').startsWith('manual:');
      if (manual) {
        artifacts.add('file:' + change.id);
        continue;
      }
      const current = change.turnId === newest && Date.parse(change.createdAt) >= since;
      ready('file:' + change.id, current);
      for (const preview of collectTimelinePreviews([], [change])) {
        ready(change.turnId + ':preview:' + preview.target, current);
      }
    }
    // 空列表帧保留旧锚点，避免「先清空再恢复」时把锚点丢成 undefined。
    const lastId = messages.findLast(m => m.sessionId === sessionId)?.id;
    previous.current = { sessionId, since, tail: lastId ?? (reset ? undefined : prior?.tail) };
    if (!live || (!grow && !glow)) setEntries(NO_ENTRIES);
    else if (fresh.size) setEntries(old => new Set([...old, ...fresh]));
  }, [sessionId, messages, changes, turns, grow, glow, revealFirstMessage]);

  useEffect(() => {
    if (!entries.size) return;
    const timer = window.setTimeout(() => setEntries(NO_ENTRIES), 460);
    return () => window.clearTimeout(timer);
  }, [entries]);
  return entries;
}

function GovernanceReplyActions({ activity, onMarkRead, onRefresh, onOpenMemorySettings, extraSections, hasExtraUnread, onReadExtra,
  ...actions }: React.ComponentProps<typeof ReplyMemoryActions> & { onReadExtra?: () => void }) {
  useI18n();
  const [open, setOpen] = useState(false);
  if (!extraSections) {
    return <ReplyMemoryActions {...actions} activity={activity} onMarkRead={onMarkRead} onRefresh={onRefresh}
      onOpenMemorySettings={onOpenMemorySettings} extraSections={extraSections} hasExtraUnread={hasExtraUnread} />;
  }
  if (activity?.recalled.length || activity?.saved.length) {
    return <ReplyMemoryActions {...actions} activity={activity} onMarkRead={() => { onMarkRead?.(); onReadExtra?.(); }}
      onRefresh={onRefresh} onOpenMemorySettings={onOpenMemorySettings} extraSections={extraSections} hasExtraUnread={hasExtraUnread} />;
  }
  // 无普通记忆时 ReplyMemoryPopover 会把「已读」等同于「不渲染」，这里单独维持治理入口且不亮假未读点。
  return <MessageActions {...actions} memorySlot={
    <Popover open={open} onOpenChange={next => { setOpen(next); if (next) { onMarkRead?.(); onReadExtra?.(); } }}
      ariaLabel={t('team.replyMemory.label')} side="bottom" align="start" sideOffset={8} collisionPadding={16}
      className="twin-rail-popover w-80 !p-0 !overflow-hidden text-[length:var(--fs-sm)]"
      trigger={<IconButton label={t(hasExtraUnread ? 'team.replyMemory.unread' : 'team.replyMemory.label')}
        data-memory-trigger size="sm" className="w-7 h-7 relative">
        <Brain className="icon-14" aria-hidden="true" />
        {hasExtraUnread && <span data-memory-unread-dot aria-hidden="true"
          className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
      </IconButton>}>
      <div className="twin-rail-popover-layout flex flex-col"
        style={{ maxHeight: 'min(62vh, 420px, var(--radix-popover-content-available-height, 420px))' }}>
        <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar p-3">{extraSections}</div>
      </div>
    </Popover>} />;
}

export const TimelineList: React.FC<TimelineListProps> = ({
  extraMemoryTurnId, extraMemorySections, hasExtraMemoryUnread, onReadExtraMemory,
  turnMemoryActivity, onMarkTurnMemoryRead, onRefreshTurnMemory, onOpenMemorySettings,
  liveVaultRequestIds, events,
  sessionId,
  compaction,
  turns,
  messages,
  fileChanges,
  approvalAudits,
  onOpenFileDiff,
  onRetryFailedTurn,
  recoverableTurnId,
  onRetryCommandDirect,
  onSwitchModel,
  renderJumpButton,
  onGenuiAction,
  genuiPanels,
  messageFeedback = EMPTY_FEEDBACK,
  onMessageFeedback,
  onForkFromMessage,
  onTimeTravelFromMessage,
  timeTravelDisabled = false,
  timeTravelDisabledReason = t('team.conversationRunning'),
  onInsertBtwResult,
  slashCommandTones,
  forkingMessageId = null,
  reducedMotion = false,
  workingStatusStyle = 'lively',
  outputMotion,
  stepDisplayLevel = 'standard', stepAutoCollapse, collapsedReplyRetention = 'conclusions',
  revealFirstMessage = false,
  onEditUserMessage,
  editUserMessageBlockedReason = null,
  jumpToMessageId = null,
  findQuery = '',
  findTarget = null,
  findActive = false,
  jumpToSessionId = null,
  sessionLoading = false,
  onJumpedToMessage,
  subagentRuns = EMPTY_SUBAGENT_RUNS,
  onOpenSubagentSession,
  onStopSubagentRun,
  onSubagentPromoted,
  showTodoCardInTimeline = true,
  onQuoteSelection,
  onAnnotateSelection,
  annotations: annotationsProp,
  onCreateAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onQuoteChipSelection,
  onOpenWorkspaceFile,
  onFileRefError,
  onOpenWorkbenchPreview,
  continueInterrupted,
}) => {
  const { locale } = useI18n();
  const toast = useToast();
  const [timerPrompts, setTimerPrompts] = useState<{ sessionId: string; prompts: Set<string> } | null>(null);
  const still = useStillness(reducedMotion);
  const resolvedMotion = useMemo(() => resolveOutputMotion(outputMotion), [outputMotion]);
  const grow = !still && resolvedMotion.bubbleEnter === 'grow';
  const glow = !still && resolvedMotion.artifactReady === 'glow';
  const entries = useOutputEntries(sessionId, messages, fileChanges, turns, grow, glow, revealFirstMessage);
  const hasUnlabeledInternal = messages.some((message) => message.role === 'user' &&
    internalInputKind(message) === 'internal' && !message.content.startsWith('[genui-action]'));
  const newestUser = messages.findLast((message) => message.role === 'user');
  const anyTurnActive = turns.some(({ status }) => status === 'running' || status === 'waitingApproval');
  useEffect(() => {
    if (!hasUnlabeledInternal) return;
    let active = true;
    const bridge = getBridgeOrNull();
    void bridge?.listSessionTimers?.(sessionId).then((timers) => {
      if (active) setTimerPrompts({ sessionId, prompts: new Set(timers
        .filter((timer) => timer.status === 'fired').map((timer) => timer.prompt.trim())) });
    }).catch(() => {});
    return () => { active = false; };
  }, [sessionId, hasUnlabeledInternal, newestUser?.id]);

  const pauseInternalInput = useCallback(async (kind: NonNullable<ReturnType<typeof internalInputKind>>, turn: Turn) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    try {
      if (kind === 'goal') {
        const goal = (await bridge.getSession?.(sessionId))?.goal;
        if (goal?.status === 'active') {
          await bridge.setSessionGoal?.({ sessionId, objective: goal.objective, continuation: false, status: 'paused' });
        }
      }
      if (turn.status === 'running' || turn.status === 'waitingApproval') await bridge.stop?.(sessionId);
    } catch (error) {
      toast?.show({ tone: 'error', message: formatErrorMessage(error).message });
    }
  }, [sessionId, toast]);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const timelineContentRef = useRef<HTMLDivElement | null>(null);
  // 用 HTMLElement：用户/助手消息是 div，轮次是 section（E-13 三处都要登记）。
  const messageRefs = useRef<Map<string, HTMLElement>>(new Map());
  const scrollStatesRef = useRef<Map<string, ScrollState>>(new Map());
  const visibleTurnCountRef = useRef(INITIAL_VISIBLE_TURNS);
  const setScrollState = useCallback((sid: string, state: ScrollState) => {
    scrollStatesRef.current.set(sid, { ...state, visibleCount: visibleTurnCountRef.current });
  }, []);
  const [localAnnotations, setLocalAnnotations] = useState<AnnotationChipItem[]>([]);
  const [annotationEditor, setAnnotationEditor] = useState<(AnnotationEditorDraft & { origin: AnnotationEditorOrigin }) | null>(null);
  const annotationInputRef = useRef<HTMLInputElement>(null);
  const latestAnnotationOrigin = useRef<AnnotationEditorOrigin | null>(null);
  const annotationOpenCount = useRef(0);
  const activeSessionRef = useRef(sessionId);
  const effectiveAnnotations = annotationsProp ?? localAnnotations;
  /**
   * 3.0-DIV-3：按消息 id 预分组批注。
   *
   * 旧实现每条消息渲染时都 `effectiveAnnotations.filter(...)` 新建一个数组，每帧都换引用，
   * 直接击穿 SafeTextRenderer 的 ctx memo 与「已闭合前序块冻结」。这里按 id 建一次索引，
   * 无批注的消息拿到同一个稳定空数组。
   */
  const annotationsByMessageId = useMemo(() => {
    const byId = new Map<string, AnnotationChipItem[]>();
    const legacy: AnnotationChipItem[] = [];
    for (const annotation of effectiveAnnotations) {
      if (annotation.messageId) {
        const list = byId.get(annotation.messageId);
        if (list) list.push(annotation);
        else byId.set(annotation.messageId, [annotation]);
      } else {
        legacy.push(annotation);
      }
    }
    return { byId, legacy };
  }, [effectiveAnnotations]);
  const resolveMessageAnnotations = useCallback(
    (messageId: string, body: string | null | undefined): readonly AnnotationChipItem[] => {
      const pinned = annotationsByMessageId.byId.get(messageId) ?? EMPTY_ANNOTATIONS;
      if (annotationsByMessageId.legacy.length === 0) return pinned;
      const text = body ?? '';
      const extra = annotationsByMessageId.legacy.filter((annotation) => text.includes(annotation.excerpt));
      return extra.length === 0 ? pinned : [...pinned, ...extra];
    },
    [annotationsByMessageId],
  );
  const editingAnnotation = annotationEditor?.origin.sessionId === sessionId &&
    (!annotationEditor.id || effectiveAnnotations.some(({ id }) => id === annotationEditor.id))
    ? annotationEditor
    : null;
  const origin = editingAnnotation?.origin;
  const annotationAnchor = useMemo(() => ({ current: editingAnnotation?.anchor ?? null }), [editingAnnotation?.anchor]);
  const annotationEditorTitle = editingAnnotation?.id ? t('team.editAnnotation') : t('team.addAnnotation');

  const closeAnnotationEditor = useCallback((target: AnnotationEditorOrigin) => {
    setAnnotationEditor((current) => current?.origin === target ? null : current);
  }, []);

  const beginAnnotationEdit = useCallback((draft: AnnotationEditorDraft, trigger: HTMLButtonElement | null) => {
    const target = { key: ++annotationOpenCount.current, sessionId, trigger, restoreFocus: true };
    latestAnnotationOrigin.current = target;
    setAnnotationEditor({ ...draft, origin: target });
  }, [sessionId]);

  const openAnnotationFromBadge = useCallback((annotation: AnnotationChipItem, trigger: HTMLButtonElement) => {
    if (origin?.trigger === trigger) {
      closeAnnotationEditor(origin);
      return;
    }
    beginAnnotationEdit({ ...annotation, anchor: trigger }, trigger);
  }, [beginAnnotationEdit, closeAnnotationEditor, origin]);

  useEffect(() => {
    // 受控模式由外层按会话草稿真源维护批注，切会话不清空外层受控列表（U03）。
    if (!annotationsProp) {
      setLocalAnnotations([]);
    }
    setAnnotationEditor(null);
  }, [sessionId, Boolean(annotationsProp)]);

  useEffect(() => {
    if (annotationEditor && !editingAnnotation) closeAnnotationEditor(annotationEditor.origin);
  }, [annotationEditor, closeAnnotationEditor, editingAnnotation]);

  useEffect(() => {
    const anchor = annotationAnchor.current;
    const viewport = containerRef.current;
    if (!origin || !anchor || !viewport) return;
    const closeIfDetached = () => {
      if (!isAnnotationAnchorVisible(anchor, viewport)) closeAnnotationEditor(origin);
    };
    closeIfDetached();
    window.addEventListener('scroll', closeIfDetached, { capture: true, passive: true });
    window.addEventListener('resize', closeIfDetached);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(closeIfDetached);
    observer?.observe(viewport);
    if (timelineContentRef.current) observer?.observe(timelineContentRef.current);
    return () => {
      observer?.disconnect();
      window.removeEventListener('scroll', closeIfDetached, true);
      window.removeEventListener('resize', closeIfDetached);
    };
  }, [annotationAnchor, closeAnnotationEditor, origin]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{
        sessionId?: string | null;
        annotations?: AnnotationChipItem[];
        source?: 'composer' | 'timeline';
      }>).detail;
      if (!detail || (detail.sessionId ?? null) !== (sessionId ?? null)) return;
      if (detail.source === 'timeline') return;
      if (Array.isArray(detail.annotations)) {
        setLocalAnnotations(detail.annotations);
      }
    };
    window.addEventListener('jsll:annotations-sync', handler);
    return () => window.removeEventListener('jsll:annotations-sync', handler);
  }, [sessionId]);

  const broadcastAnnotations = useCallback(
    (next: AnnotationChipItem[]) => {
      if (typeof window === 'undefined') return;
      window.dispatchEvent(
        new CustomEvent('jsll:annotations-sync', {
          detail: { sessionId, annotations: next, source: 'timeline' },
        }),
      );
    },
    [sessionId],
  );

  const handleSaveAnnotation = useCallback(() => {
    if (!editingAnnotation || latestAnnotationOrigin.current !== editingAnnotation.origin) return;
    const trimmedComment = editingAnnotation.comment.trim();
    if (!trimmedComment) return;
    if (editingAnnotation.id) {
      if (onUpdateAnnotation) {
        onUpdateAnnotation(editingAnnotation.id, trimmedComment);
      } else {
        const next = localAnnotations.map((item) =>
          item.id === editingAnnotation.id ? { ...item, comment: trimmedComment } : item,
        );
        setLocalAnnotations(next);
        broadcastAnnotations(next);
      }
    } else {
      const offsetFields =
        typeof editingAnnotation.startOffset === 'number' &&
        typeof editingAnnotation.endOffset === 'number' &&
        editingAnnotation.endOffset > editingAnnotation.startOffset
          ? {
              startOffset: editingAnnotation.startOffset,
              endOffset: editingAnnotation.endOffset,
            }
          : {};
      if (onCreateAnnotation) {
        onCreateAnnotation({
          messageId: editingAnnotation.messageId,
          excerpt: editingAnnotation.excerpt,
          comment: trimmedComment,
          ...offsetFields,
        });
      } else {
        const nextIndex =
          localAnnotations.reduce((max, item) => Math.max(max, item.index), 0) + 1;
        const created: AnnotationChipItem = {
          id: `ann_${Date.now().toString(36)}_${nextIndex}`,
          index: nextIndex,
          messageId: editingAnnotation.messageId,
          excerpt: editingAnnotation.excerpt,
          comment: trimmedComment,
          ...offsetFields,
        };
        const next = [...localAnnotations, created];
        setLocalAnnotations(next);
        broadcastAnnotations(next);
      }
    }
    closeAnnotationEditor(editingAnnotation.origin);
  }, [
    closeAnnotationEditor,
    editingAnnotation,
    localAnnotations,
    onCreateAnnotation,
    onUpdateAnnotation,
    broadcastAnnotations,
  ]);

  const handleDeleteAnnotationItem = useCallback(
    (id: string) => {
      if (!origin || latestAnnotationOrigin.current !== origin) return;
      if (onDeleteAnnotation) {
        onDeleteAnnotation(id);
      } else {
        const filtered = localAnnotations
          .filter((item) => item.id !== id)
          .map((item, idx) => ({ ...item, index: idx + 1 }));
        setLocalAnnotations(filtered);
        broadcastAnnotations(filtered);
      }
      closeAnnotationEditor(origin);
    },
    [closeAnnotationEditor, origin, localAnnotations, onDeleteAnnotation, broadcastAnnotations],
  );

  /** 距底像素：既决定「是否贴底」（自动跟底），也决定「回到底部」是否出现。 */
  const [jump, setJump] = useState({ ...initialJump, visible: false });
  const wheelAccumRef = useRef(0);
  const syncJump = useCallback((el: HTMLElement, reset = false) => {
    if (reset) wheelAccumRef.current = 0;
    const { scrollTop, scrollHeight, clientHeight } = el;
    setJump(previous => {
      const next = nextJumpDirection(
        reset ? { ...initialJump, scrollTop } : previous,
        { scrollTop, scrollHeight, clientHeight },
      );
      return next.scrollTop === previous.scrollTop && next.direction === previous.direction &&
        next.visible === previous.visible && next.accumDelta === previous.accumDelta ? previous : next;
    });
  }, []);

  /**
   * GenUI 操作队列（G3「下一轮自动续跑」）。
   *
   * 底层能力说明（如实）：模型正在生成时无法向同一轮注入用户消息，
   * 因此本轮运行期间产生的界面操作排进队列，本轮结束后作为下一轮自动带上。
   * 未运行时直接发送，不做多余等待。
   */
  const [genuiQueue, setGenuiQueue] = useState<QueuedGenuiAction[]>([]);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const queueRef = useRef<QueuedGenuiAction[]>([]);
  queueRef.current = genuiQueue;
  const sessionRunning = isSessionRunning(turns.map((turn) => turn.status));
  const runningRef = useRef(sessionRunning);
  runningRef.current = sessionRunning;
  /**
   * 「原本贴底」判定（3.0-R2-1）：只有流式进行中、且用户本来就贴底时，
   * 内容高度变化才允许把滚动位置拽回底部；手动展开工具列表绝不强拽。
   */
  const wasAtBottomRef = useRef(true);
  const onGenuiActionRef = useRef(onGenuiAction);
  onGenuiActionRef.current = onGenuiAction;

  const flushGenuiQueue = useCallback(() => {
    const send = onGenuiActionRef.current;
    // 没有回传通道时保留队列：静默丢掉用户操作比不发送更糟。
    if (!send) return;
    const folded = foldGenuiActions(queueRef.current);
    if (folded === null) return;
    setGenuiQueue([]);
    queueRef.current = [];
    setQueueNotice(null);
    send(folded.action, folded.payload);
  }, []);

  // 本轮结束（运行中 → 非运行）时自动续跑；用户不需要手动重发。
  const wasRunningRef = useRef(sessionRunning);
  useEffect(() => {
    if (wasRunningRef.current && !sessionRunning) flushGenuiQueue();
    wasRunningRef.current = sessionRunning;
  }, [sessionRunning, flushGenuiQueue]);

  // 切会话：队列属于上一个会话的操作，清空并说明（不静默丢弃）。
  const queueSessionRef = useRef(sessionId);
  if (queueSessionRef.current !== sessionId) {
    queueSessionRef.current = sessionId;
    if (genuiQueue.length > 0) {
      setGenuiQueue([]);
      setQueueNotice(t('team.queueCleared'));
    }
  }

  const handleGenuiAction = useCallback(
    (action: string, payload: Record<string, unknown>) => {
      const send = onGenuiActionRef.current;
      if (!send) return;
      if (!runningRef.current) {
        send(action, payload);
        return;
      }
      const entry: QueuedGenuiAction = {
        action,
        payload,
        queuedAt: new Date().toISOString(),
      };
      const { queue, dropped } = enqueueGenuiAction(queueRef.current, entry);
      queueRef.current = queue;
      setGenuiQueue(queue);
      setQueueNotice(
        dropped > 0
          ? t('team.queueDropped', { count: queue.length, dropped: dropped })
          : t('team.queueWorking', { count: queue.length }),
      );
    },
    [],
  );

  const measureBottomGap = useCallback(
    (el: HTMLElement) => Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
    [],
  );
  useLayoutEffect(() => {
    activeSessionRef.current = sessionId;
    const el = containerRef.current;
    if (!el) return;

    const saved = scrollStatesRef.current.get(sessionId);
    if (saved && !saved.atBottom) {
      el.scrollTop = saved.scrollTop;
    } else {
      el.scrollTop = el.scrollHeight;
      setScrollState(sessionId, { scrollTop: el.scrollTop, atBottom: true });
    }
    const gap = measureBottomGap(el);
    syncJump(el, true);
    wasAtBottomRef.current = gap <= BOTTOM_THRESHOLD_PX;
  }, [sessionId, measureBottomGap, syncJump]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const saved = scrollStatesRef.current.get(sessionId);
    if (!saved || saved.atBottom) {
      el.scrollTop = el.scrollHeight;
      setScrollState(sessionId, { scrollTop: el.scrollTop, atBottom: true });
    }
    const gap = measureBottomGap(el);
    syncJump(el);
    wasAtBottomRef.current = gap <= BOTTOM_THRESHOLD_PX;
  }, [sessionId, messages, turns, measureBottomGap, syncJump]);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const gap = measureBottomGap(el);
    const atBottom = gap <= BOTTOM_THRESHOLD_PX;
    syncJump(el);
    wasAtBottomRef.current = atBottom;
    setScrollState(activeSessionRef.current, { scrollTop: el.scrollTop, atBottom });
  }, [measureBottomGap, syncJump]);

  // 触控板/平滑滚动下 wheel 先到而 scroll 可能滞后或被合并：独立累计同向滚轮量，满 36px 即翻转快跳方向。
  const handleWheel = useCallback((event: React.WheelEvent<HTMLElement>) => {
    const el = containerRef.current;
    if (!el || event.deltaY === 0) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1;
    const delta = event.deltaY * unit;
    const total = (delta * wheelAccumRef.current < 0 ? 0 : wheelAccumRef.current) + delta;
    if (Math.abs(total) < 36) {
      wheelAccumRef.current = total;
      return;
    }
    wheelAccumRef.current = 0;
    setJump(previous => {
      const next = nextWheelJumpDirection(previous, total, el);
      return next.scrollTop === previous.scrollTop && next.direction === previous.direction &&
        next.visible === previous.visible && next.accumDelta === previous.accumDelta ? previous : next;
    });
  }, []);

  const groupedTurns = useMemo(() => {
    const turnMap = new Map<string, TimelineTurnGroup>();

    for (const t of turns) {
      // 手工编辑的承载轮次（manual_ 前缀）不是真实对话轮次，不进入时间线与轮次计数。
      if (t.id.startsWith('manual_')) continue;
      turnMap.set(t.id, {
        turn: t,
        userMessages: [],
        toolMessages: [],
        assistantMessages: [],
        fileChanges: [],
        audits: [],
        modelSwitches: [],
      });
    }

    for (const msg of messages) {
      const bucket = turnMap.get(msg.turnId);
      if (!bucket) continue;
      if (msg.role === 'user') {
        // 内部输入（界面动作合成）模型可见，但不呈现为用户气泡（T-11）。
        bucket.userMessages.push(msg);
      } else if (msg.role === 'tool') bucket.toolMessages.push(msg);
      else bucket.assistantMessages.push(msg);
    }

    for (const fc of fileChanges) {
      const bucket = turnMap.get(fc.turnId);
      // 手工编辑挂在 manual_ 轮次上：该轮次不进时间线，改动改由末尾的「手工编辑」分组呈现。
      if (bucket) bucket.fileChanges.push(fc);
    }

    for (const a of approvalAudits) {
      const bucket = turnMap.get(a.turnId);
      if (bucket) bucket.audits.push(a);
    }

    for (const event of events ?? []) {
      if (event.type === 'turn.model_switched' && event.turnId) turnMap.get(event.turnId)?.modelSwitches.push(event);
    }
    return Array.from(turnMap.values());
  }, [turns, messages, fileChanges, approvalAudits, events]);

  const recoveredTurnIds = useMemo(() => {
    const sourceByTurn = new Map<string, string>();
    for (const event of events ?? []) {
      if (event.type === 'turn.started' && event.turnId &&
        event.payload.requestId?.startsWith(TURN_CONTINUATION_REQUEST_PREFIX)) {
        sourceByTurn.set(event.turnId, event.payload.requestId.slice(TURN_CONTINUATION_REQUEST_PREFIX.length));
      }
    }
    const recovered = new Set<string>();
    for (const turn of turns.toReversed()) {
      if (turn.status !== 'completed' && !recovered.has(turn.id)) continue;
      const sourceTurnId = sourceByTurn.get(turn.id);
      if (sourceTurnId) recovered.add(sourceTurnId);
    }
    return recovered;
  }, [events, turns]);

  // 手工编辑改动：编辑器保存产生的记录，不属于任何对话轮次。
  const manualEdits = useMemo(
    () =>
      fileChanges.filter(
        (change) =>
          (change.callId ?? '').startsWith('manual:') ||
          change.turnId.startsWith('manual_'),
      ),
    [fileChanges],
  );

  // 编辑器内保存的记录默认收起：它不是对话轮次，常驻展开会挤占阅读区。
  const [manualEditsOpen, setManualEditsOpen] = useState(false);
  const manualEditsId = useId();

  const navItems = useMemo(
    () =>
      groupedTurns.flatMap((group) =>
        group.userMessages.filter((message) => !internalInputKind(message)).map((message) => {
          const assistantText = group.assistantMessages
            .map((item) => item.content)
            .filter((text): text is string => Boolean(text && text.trim()))
            .join('\n');
          const cleanAssistant = assistantText
            ? formatTimelinePreviewText(assistantText, 160, { emptyGenuiFallback: t('team.interactiveView') })
            : '';
          return {
            messageId: message.id,
            userPreview:
              formatTimelinePreviewText(unwrapLongTextChips(visibleUserMessage(message.content).text), 80) || t('team.userInput'),
            assistantPreview:
              cleanAssistant ||
              (group.turn.status === 'running' ? t('team.assistantWorking') : t('team.noAssistantText')),
            hasAssistantText: Boolean(cleanAssistant),
            isRunning: group.turn.status === 'running',
            failed: group.turn.status === 'failed' && !isApprovalDeniedTurn(group.turn),
          };
        }),
      ),
    [groupedTurns, locale],
  );

  const portalContainer = React.useContext(PortalContainerContext);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  /**
   * 刻度焦点项（U-03）：指针焦点与键盘焦点分开维护，单一浮卡与唯一焦点索引同步，
   * 绝不让多实例 Tooltip 的安全三角区锁死上一根刻度的预览卡。
   */
  const [hoverIndex, setHoverIndex] = useState(-1);
  const [keyboardFocusIndex, setKeyboardFocusIndex] = useState(-1);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPos, setPreviewPos] = useState<{ left: number; top: number } | null>(null);
  const railHostRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const tickButtonRefs = useRef(new Map<number, HTMLButtonElement>());
  const previewCardRef = useRef<HTMLDivElement>(null);
  const railOpenTimerRef = useRef<number | null>(null);
  const previewOpenRef = useRef(previewOpen);
  previewOpenRef.current = previewOpen;
  const railFocusIndex = hoverIndex >= 0 ? hoverIndex : keyboardFocusIndex;

  const clearRailOpenTimer = useCallback(() => {
    if (railOpenTimerRef.current !== null) {
      window.clearTimeout(railOpenTimerRef.current);
      railOpenTimerRef.current = null;
    }
  }, []);

  const resetRailFocus = useCallback(() => {
    clearRailOpenTimer();
    setHoverIndex(-1);
    setKeyboardFocusIndex(-1);
    setPreviewOpen(false);
    setPreviewPos(null);
  }, [clearRailOpenTimer]);

  useEffect(() => () => clearRailOpenTimer(), [clearRailOpenTimer]);

  useEffect(() => {
    resetRailFocus();
  }, [sessionId, resetRailFocus]);

  useEffect(() => {
    if (navItems.length < 2) {
      resetRailFocus();
    } else {
      setHoverIndex((prev) => (prev >= navItems.length ? navItems.length - 1 : prev));
      setKeyboardFocusIndex((prev) => (prev >= navItems.length ? -1 : prev));
    }
  }, [navItems.length, resetRailFocus]);

  const updatePreviewPosRef = useRef<() => void>(() => {});
  const updateActiveMessageRef = useRef<() => void>(() => {});

  useEffect(() => {
    const host = railHostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? host.clientWidth;
      if (width < 864) {
        resetRailFocus();
      } else {
        updatePreviewPosRef.current();
        updateActiveMessageRef.current();
      }
    });
    ro.observe(host);
    return () => ro.disconnect();
  }, [resetRailFocus]);

  useEffect(() => {
    if (keyboardFocusIndex >= 0) {
      clearRailOpenTimer();
      setPreviewOpen(true);
      return;
    }
    if (hoverIndex < 0) {
      clearRailOpenTimer();
      setPreviewOpen(false);
      return;
    }
    if (!previewOpenRef.current && railOpenTimerRef.current === null) {
      railOpenTimerRef.current = window.setTimeout(() => {
        railOpenTimerRef.current = null;
        setPreviewOpen(true);
      }, 80);
    }
  }, [hoverIndex, keyboardFocusIndex, clearRailOpenTimer]);

  const updatePreviewCardPosition = useCallback(() => {
    if (!previewOpen || railFocusIndex < 0) return;
    const cardEl = previewCardRef.current;
    const tickEl = tickButtonRefs.current.get(railFocusIndex);
    const railEl = railRef.current;
    if (!cardEl || !tickEl || !railEl) return;
    const cardRect = cardEl.getBoundingClientRect();
    if (cardRect.width === 0 || cardRect.height === 0) return;
    const tickRect = tickEl.getBoundingClientRect();
    const railRect = railEl.getBoundingClientRect();
    const nextPos = computeRailPreviewPosition({
      tickTop: tickRect.top,
      tickBottom: tickRect.bottom,
      railLeft: railRect.left,
      cardWidth: cardRect.width,
      cardHeight: cardRect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPreviewPos((prev) =>
      prev && prev.left === nextPos.left && prev.top === nextPos.top ? prev : nextPos,
    );
  }, [previewOpen, railFocusIndex]);
  updatePreviewPosRef.current = updatePreviewCardPosition;

  useLayoutEffect(() => {
    if (!previewOpen || railFocusIndex < 0) {
      setPreviewPos(null);
      return;
    }
    updatePreviewCardPosition();
  }, [previewOpen, railFocusIndex, navItems, updatePreviewCardPosition]);

  const updateHoverFromPointer = useCallback(
    (clientY: number) => {
      const railRect = railRef.current?.getBoundingClientRect();
      const rects: Array<{ top: number; bottom: number } | null> = [];
      for (let i = 0; i < navItems.length; i += 1) {
        const btn = tickButtonRefs.current.get(i);
        if (!btn) {
          rects.push(null);
          continue;
        }
        const r = btn.getBoundingClientRect();
        if (railRect && (r.bottom <= railRect.top || r.top >= railRect.bottom)) {
          rects.push(null);
        } else {
          rects.push({
            top: railRect ? Math.max(r.top, railRect.top) : r.top,
            bottom: railRect ? Math.min(r.bottom, railRect.bottom) : r.bottom,
          });
        }
      }
      const hit = resolveTickIndexFromPointerY(clientY, rects);
      setHoverIndex((prev) => (prev === hit ? prev : hit));
    },
    [navItems.length],
  );

  const [segment, setSegment] = useState({ sessionId, count: INITIAL_VISIBLE_TURNS });
  const pendingTick = useRef<{ sessionId: string; messageId: string } | null>(null);
  const scrollToTick = useCallback(
    (messageId: string) => {
      const container = containerRef.current;
      const targetEl = messageRefs.current.get(messageId);
      if (!container) return;
      if (!targetEl) {
        const index = groupedTurns.findIndex(group => group.userMessages.some(m => m.id === messageId));
        if (index >= 0 && index < groupedTurns.length - segment.count) {
          pendingTick.current = { sessionId, messageId };
          setSegment({ sessionId, count: groupedTurns.length - index });
        }
        return;
      }
      const topOffset = Math.max(
        0,
        container.scrollTop +
          (targetEl.getBoundingClientRect().top - container.getBoundingClientRect().top) -
          20,
      );
      setScrollState(activeSessionRef.current, {
        scrollTop: topOffset,
        atBottom: false,
      });
      container.scrollTo({
        top: topOffset,
        behavior: reducedMotion ? 'auto' : 'smooth',
      });
      setActiveMessageId(messageId);
    },
    [reducedMotion, groupedTurns, segment.count, sessionId],
  );
  useLayoutEffect(() => {
    const tick = pendingTick.current;
    pendingTick.current = null;
    if (tick?.sessionId === sessionId) scrollToTick(tick.messageId);
  }, [sessionId, scrollToTick]);
  /** 会话正文里点开的附件预览（A-2：时间线缩略图此前点不动）。 */
  const [previewAttachment, setPreviewAttachment] = useState<Message['attachments'] extends
    | (infer T)[]
    | undefined
    ? T | null
    : never>(null);
  /** 已发送用户消息内的只读长文本胶囊预览弹窗（UX-11）。 */
  const [previewLongText, setPreviewLongText] = useState<LongTextChipData | null>(null);
  const [previewLongTextCopyState, setPreviewLongTextCopyState] = useState<
    'idle' | 'copied' | 'failed'
  >('idle');
  const previewLongTextTimerRef = useRef<number | null>(null);
  const previewLongTextCopyRequestRef = useRef(0);
  const resetPreviewLongTextCopy = useCallback(() => {
    previewLongTextCopyRequestRef.current += 1;
    if (previewLongTextTimerRef.current !== null) {
      window.clearTimeout(previewLongTextTimerRef.current);
      previewLongTextTimerRef.current = null;
    }
    setPreviewLongTextCopyState('idle');
  }, []);
  useEffect(
    () => () => {
      previewLongTextCopyRequestRef.current += 1;
      if (previewLongTextTimerRef.current !== null) {
        window.clearTimeout(previewLongTextTimerRef.current);
      }
    },
    [],
  );

  /**
   * 外部请求跳转（B-5）：搜索栏点「下一个」时滚到对应消息并给一次短暂高亮。
   * 用 offsetTop 相对滚动容器定位，不依赖 scrollIntoView（它会连带滚外层）。
   */
  const findFlash = useRef<{ timer: number; target: HTMLElement; highlight?: Highlight } | null>(null);
  const clearFindFlash = useCallback(() => {
    if (!findFlash.current) return;
    window.clearTimeout(findFlash.current.timer);
    findFlash.current.target.classList.remove('find-hit-flash');
    if (findFlash.current.highlight && typeof CSS !== 'undefined' && CSS.highlights?.get('user-find-hit') === findFlash.current.highlight) {
      CSS.highlights.delete('user-find-hit');
    }
    findFlash.current = null;
  }, []);
  useEffect(() => clearFindFlash, [sessionId, clearFindFlash]);

  const preFindScrollAnchorRef = useRef<(ScrollState & {
    sessionId: string; scrollHeight: number; visibleCount: number;
  }) | null>(null);
  const previousFind = useRef({ active: false, turns: turns.length });
  useLayoutEffect(() => {
    const el = containerRef.current;
    const previous = previousFind.current;
    previousFind.current = { active: findActive, turns: turns.length };
    if (!previous.active && findActive && el) {
      preFindScrollAnchorRef.current = {
        sessionId, scrollTop: el.scrollTop, atBottom: measureBottomGap(el) <= BOTTOM_THRESHOLD_PX,
        scrollHeight: el.scrollHeight, visibleCount: segment.count,
      };
    }
    if (previous.active && (turns.length !== previous.turns || preFindScrollAnchorRef.current?.sessionId !== sessionId)) {
      preFindScrollAnchorRef.current = null;
    }
    if (previous.active && !findActive) {
      clearFindFlash();
      const anchor = preFindScrollAnchorRef.current;
      if (el && anchor?.sessionId === sessionId) {
        const prepended = segment.count > anchor.visibleCount ? el.scrollHeight - anchor.scrollHeight : 0;
        el.scrollTop = anchor.atBottom ? el.scrollHeight : anchor.scrollTop + prepended;
        const atBottom = anchor.atBottom || measureBottomGap(el) <= BOTTOM_THRESHOLD_PX;
        setScrollState(sessionId, { scrollTop: el.scrollTop, atBottom });
        wasAtBottomRef.current = atBottom;
        syncJump(el);
      }
      preFindScrollAnchorRef.current = null;
    }
  }, [findActive, sessionId, turns.length, segment.count, measureBottomGap, syncJump, clearFindFlash]);

  // 外部消息级跳转与 FindBar 精确目标在调用方互斥写入；消费只清 jumpToMessageId，不会回跳旧目标。
  const externalJumpRef = useRef({ id: jumpToMessageId, seq: 0 });
  if (externalJumpRef.current.id !== jumpToMessageId) {
    externalJumpRef.current = { id: jumpToMessageId, seq: externalJumpRef.current.seq + 1 };
  }
  const targetRequest = useMemo<FindTarget | null>(() => {
    if (jumpToSessionId && jumpToSessionId !== sessionId) return null;
    if (findTarget) return findTarget;
    if (jumpToMessageId) {
      return { messageId: jumpToMessageId, area: 'content', occurrence: 0, seq: externalJumpRef.current.seq };
    }
    return null;
  }, [jumpToMessageId, jumpToSessionId, sessionId, findTarget]);
  const targetMessage = targetRequest && messages.find(message => message.id === targetRequest.messageId);
  // 先派生可见范围，使查找、跨会话跳转在同一次提交里就能取得目标节点。
  const targetTurnIndex = targetMessage ? groupedTurns.findIndex(group => group.turn.id === targetMessage.turnId) : -1;
  const savedSessionScroll = segment.sessionId === sessionId ? undefined : scrollStatesRef.current.get(sessionId);
  const sessionWindowCount = savedSessionScroll && !savedSessionScroll.atBottom
    ? Math.max(INITIAL_VISIBLE_TURNS, savedSessionScroll.visibleCount ?? INITIAL_VISIBLE_TURNS)
    : INITIAL_VISIBLE_TURNS;
  const visibleTurnCount = Math.max(
    segment.sessionId === sessionId ? segment.count : sessionWindowCount,
    targetTurnIndex < 0 ? 0 : groupedTurns.length - targetTurnIndex,
  );
  visibleTurnCountRef.current = visibleTurnCount;
  const hiddenTurnCount = Math.max(0, groupedTurns.length - visibleTurnCount);
  const visibleTurns = useMemo(() => hiddenTurnCount ? groupedTurns.slice(hiddenTurnCount) : groupedTurns,
    [groupedTurns, hiddenTurnCount]);
  const slots = useMemo(() => mapCompactionHistorySlots(
    visibleTurns.map(group => group.turn), messages, compaction?.history ?? [],
  ), [visibleTurns, messages, compaction?.history]);
  const step = Math.min(LOAD_EARLIER_TURN_STEP, hiddenTurnCount);
  const prependAnchor = useRef<{ sessionId: string; scrollHeight: number; scrollTop: number } | null>(null);
  const loadEarlier = (count: number) => {
    const el = containerRef.current;
    if (el) {
      prependAnchor.current = { sessionId, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
      wasAtBottomRef.current = false;
      setScrollState(sessionId, { scrollTop: el.scrollTop, atBottom: false });
    }
    setSegment({ sessionId, count: visibleTurnCount + count });
  };
  useLayoutEffect(() => {
    if (segment.sessionId !== sessionId || segment.count !== visibleTurnCount) {
      setSegment({ sessionId, count: visibleTurnCount });
    }
    const anchor = prependAnchor.current;
    prependAnchor.current = null;
    const el = containerRef.current;
    if (!el || !anchor || anchor.sessionId !== sessionId) return;
    el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.scrollHeight);
    syncJump(el);
    setScrollState(sessionId, { scrollTop: el.scrollTop, atBottom: false });
  }, [sessionId, segment, visibleTurnCount, groupedTurns.length, syncJump]);
  const jumped = useRef<FindTarget | null>(null);
  const previousFindTargetRef = useRef<FindTarget | null>(findTarget);
  const jumpedCallback = useRef(onJumpedToMessage);
  jumpedCallback.current = onJumpedToMessage;
  useEffect(() => {
    const hadFindTarget = previousFindTargetRef.current !== null;
    previousFindTargetRef.current = findTarget;
    if (!targetRequest) {
      jumped.current = null;
      // 仅 FindBar 目标被主动清空（改词/关搜索）时清高亮；onJumpedToMessage 清 jumpToMessageId 后须保留刚打的高亮自然过期。
      if (hadFindTarget && !findTarget) clearFindFlash();
      return;
    }
    if (jumped.current === targetRequest) return;
    /**
     * 延迟消费（E-13）：跨会话跳转时 ref 还没登记，等条件齐了再跳。
     *
     * 三个条件缺一不可：
     * ① `!sessionLoading`：详情还在读，时间线没渲染完；
     * ② 目标 ref 存在：命中的是**别的会话**里的消息，切会话后要重新登记；
     * ③ 会话 id 对齐：搜索结果带着来源会话 id，切过去之前不该动当前滚动位置。
     *
     * 不满足就**原样留着**请求等下一轮渲染——直接 return 会把跳转丢掉，
     * 用户看到的是「点了没反应」。
     */
    if (sessionLoading) return;
    if (jumpToSessionId && jumpToSessionId !== activeSessionRef.current) return;
    const container = containerRef.current;
    const { messageId, area, occurrence } = targetRequest;
    const target = messageRefs.current.get(messageId) ?? (targetMessage && messageRefs.current.get(targetMessage.turnId));
    if (!container || !target) return;
    const attr = area === 'tool' ? 'data-tool-message-id' : area === 'reasoning' ? 'data-reasoning-id' : 'data-message-id';
    let frame = 0;
    let attempts = 0;
    const locate = () => {
      const region = Array.from(target.querySelectorAll<HTMLElement>('[' + attr + ']'))
        .find(node => node.getAttribute(attr) === messageId);
      const body = region?.querySelector<HTMLElement>('[data-find-body]') ?? region;
      const word = body && findTextOccurrenceRange(body, findQuery, occurrence);
      // 过程区与分组按需挂载，先等 DOM 挂载并脱离 inert；节点就绪后文本同步可查，无匹配时直接回退区域定位不空转。
      if (attempts++ < 6 && (!region || body?.closest('[inert]'))) {
        frame = window.requestAnimationFrame(locate);
        return;
      }
      const element = region ?? target;
      const rect = word?.getBoundingClientRect() ?? element.getBoundingClientRect();
      const top = Math.max(0, container.scrollTop + rect.top - container.getBoundingClientRect().top - 24);
      setScrollState(sessionId, { scrollTop: top, atBottom: false });
      wasAtBottomRef.current = false;
      container.scrollTo({ top, behavior: reducedMotion || findTarget ? 'auto' : 'smooth' });
      clearFindFlash();
      const highlight = word && typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function'
        ? new Highlight(word) : undefined;
      if (highlight) CSS.highlights.set('user-find-hit', highlight);
      element.classList.add('find-hit-flash');
      const timer = window.setTimeout(clearFindFlash, 1200);
      findFlash.current = { timer, target: element, highlight };
      jumped.current = targetRequest;
      jumpedCallback.current?.();
    };
    locate();
    return () => { if (frame) window.cancelAnimationFrame(frame); };
  }, [targetRequest, targetMessage, findActive, jumpToSessionId, sessionLoading, reducedMotion, sessionId, findTarget, findQuery, clearFindFlash]);

  const updateActiveMessage = useCallback(() => {
    const container = containerRef.current;
    if (!container || navItems.length === 0) {
      setActiveMessageId(null);
      return;
    }
    const itemTops = new Map<string, number>();
    for (const item of navItems) {
      const el = messageRefs.current.get(item.messageId);
      if (el) itemTops.set(item.messageId, el.getBoundingClientRect().top);
    }
    setActiveMessageId(
      resolveActiveNavMessageId({
        navMessageIds: navItems.map((item) => item.messageId),
        itemTops,
        containerTop: container.getBoundingClientRect().top,
        containerClientHeight: container.clientHeight,
        scrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
      }),
    );
  }, [navItems]);
  updateActiveMessageRef.current = updateActiveMessage;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handler = () => updateActiveMessage();
    container.addEventListener('scroll', handler, { passive: true });
    handler();
    return () => container.removeEventListener('scroll', handler);
  }, [updateActiveMessage]);

  // 字体异步加载或富媒体排版撑开内容高度时：原本贴底则保持贴底，同步重算当前高亮刻度
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const contentEl = timelineContentRef.current;
    const containerEl = containerRef.current;
    if (!contentEl && !containerEl) return undefined;
    let frame: number | null = null;
    const followResize = () => {
      frame = null;
      const el = containerRef.current;
      if (!el) return;
      const sid = activeSessionRef.current;
      const saved = scrollStatesRef.current.get(sid);
      // 只有「流式进行中 + 用户原本贴底」才跟底；手动展开工具列表绝不强拽回底。
      if (runningRef.current && wasAtBottomRef.current && (!saved || saved.atBottom)) {
        el.scrollTop = el.scrollHeight;
        syncJump(el);
        setScrollState(sid, { scrollTop: el.scrollTop, atBottom: true });
      } else {
        const gap = measureBottomGap(el);
        const atBottom = gap <= BOTTOM_THRESHOLD_PX;
        syncJump(el);
        wasAtBottomRef.current = atBottom;
        setScrollState(sid, { scrollTop: el.scrollTop, atBottom });
      }
      updateActiveMessageRef.current();
    };
    const ro = new ResizeObserver(() => {
      if (frame === null) frame = window.requestAnimationFrame(followResize);
    });
    if (contentEl) ro.observe(contentEl);
    if (containerEl) ro.observe(containerEl);
    return () => {
      ro.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [measureBottomGap, syncJump]);

  const lastNavigationMessageId = navItems.at(-1)?.messageId;
  const vaultHistory = useMemo(() => {
    const cards = new Map<string, React.ReactNode[]>();
    const results = new Map<string, VaultCredentialResolution>();
    for (const e of events ?? []) if (e.type === 'vault.resolved' && e.sessionId === sessionId)
      results.set(e.payload.requestId, e.payload);
    for (const e of events ?? []) {
      if (e.type !== 'vault.requested' || e.sessionId !== sessionId) continue;
      const { request } = e.payload;
      if (request.sessionId !== sessionId || liveVaultRequestIds?.includes(request.id)) continue;
      const rows = cards.get(request.turnId) ?? [];
      rows.push(<VaultRequestCard key={request.id} readOnly request={request} resolution={results.get(request.id)} />);
      cards.set(request.turnId, rows);
    }
    return cards;
  }, [events, liveVaultRequestIds, sessionId]);

  const renderTurn = useCallback((group: TimelineTurnGroup, index: number, turnFindTarget: FindTarget | null) => {
    const {
      turn,
      userMessages,
      toolMessages,
      assistantMessages,
      fileChanges: fcList,
      audits,
    } = group;
    const active = turn.status === 'running' || turn.status === 'waitingApproval';
    const settledPreviews = !active && onOpenWorkbenchPreview ? collectTimelinePreviews(toolMessages, fcList) : [];
    const showDeliveryCard = !active && (fcList.length > 0 || (Boolean(onOpenWorkbenchPreview) && settledPreviews.length > 0));
    const assistantText = assistantMessages.filter((message) => message.role === 'assistant');
    const { visibleReplies, asideMessages: asides } = classifyTurnReplies({
      assistantMessages: assistantText, retention: collapsedReplyRetention, turnStatus: turn.status,
      findTargetMessageId: turnFindTarget?.messageId, hasInteractiveContent,
    });
    const memoryReply = visibleReplies.filter(reply => reply.status !== 'running' && reply.content).at(-1);
    const interruptedTool = !active && !visibleReplies.length ? toolMessages.at(-1) : null;
    const liveReasoning = active ? assistantText.at(-1) : null;
    return (
      <section
        key={turn.id}
        aria-label={t('team.conversationTurn', { number: index + 1 })}
        className="space-y-3"
        style={active ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 240px' }}
        ref={(el) => {
          // 轮次也登记：命中工具消息时滚到所属轮次（工具行本身在折叠块里，
          // 直接定位会落在折叠头上）。
          if (el) messageRefs.current.set(turn.id, el);
          else messageRefs.current.delete(turn.id);
        }}
      >
        {group.modelSwitches.map(({ id, payload }) => {
          const sameModel = payload.from.providerId === payload.to.providerId && payload.from.modelId === payload.to.modelId;
          const label = sameModel && payload.mode === 'resume' ? t('team.resumeSameModel') : payload.mode === 'resume' ? t('team.resumeWriting') : t('team.retry');
          const model = sameModel ? payload.to.modelId : `${payload.from.modelId} → ${payload.to.modelId}`;
          const reason = formatModelRouteReason(payload.reason);
          const text = `${label} · ${model} · ${reason}`;
          const title = `${payload.from.providerId} / ${payload.from.modelId} → ${payload.to.providerId} / ${payload.to.modelId} · ${reason}`;
          return <span key={id} data-model-switch={payload.mode} title={title}
            className="block w-fit max-w-full truncate rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{text}</span>;
        })}
        {userMessages.map((um) => {
          const kind = internalInputKind(um);
          if (kind) {
            const timer = timerPrompts?.sessionId === sessionId && timerPrompts.prompts.has(um.content.trim());
            const label = kind === 'goal' ? 'team.internalGoal'
              : kind === 'handoff' ? 'team.internalHandoff'
              : kind === 'continuation' ? 'team.internalContinuation'
              : kind === 'timer' || timer ? 'team.internalTimer'
              : 'team.internalActivity';
            const canPause = newestUser?.id === um.id &&
              (kind === 'goal' || turn.status === 'running' || turn.status === 'waitingApproval');
            return (
              <div key={um.id} data-internal-input={kind}
                className="flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)] before:h-px before:flex-1 before:bg-[var(--border-hairline)] after:h-px after:flex-1 after:bg-[var(--border-hairline)]">
                {t(label)}
                {canPause ? (
                  <IconButton label={t('team.pauseInternalActivity')} size="sm" onClick={() => void pauseInternalInput(kind, turn)}>
                    <Pause className="icon-12" aria-hidden="true" />
                  </IconButton>
                ) : null}
              </div>
            );
          }
          const { meta, text, legacyStickers } = visibleUserMessage(um.content ?? '');
          const commandText = meta?.command?.trim() ?? '';
          const inlineCommands = commandText
            ? inlineSlashTokens(commandText.startsWith('/') ? commandText : `/${commandText}`).map(token => `/${token.command}`)
            : [];
          const extracted = extractAnnotationsBlock(text);
          const { body: userBody, paths: attachmentPaths } = splitTrailingAttachmentPaths(extracted.body);
          const segments = parseQuoteSegments(userBody);
          const attachmentChips = segments.filter((segment) => segment.type === 'long_text');
          const body = segments.filter((segment) => segment.type !== 'long_text')
            .filter((segment) => segment.type !== 'text' || segment.text.trim());
          const msgAnnotations = resolveMessageAnnotations(um.id, text);
          const latest = lastNavigationMessageId === um.id;
          const edit = onEditUserMessage;
          const rewrite = edit && getBridgeOrNull()?.rewriteSessionMessage
            ? (next: string) => edit(next, { message: um, action: latest ? 'resend' : 'reopen' })
            : undefined;
          return (
            <div key={um.id}
              ref={(el) => {
                if (el) messageRefs.current.set(um.id, el);
                else messageRefs.current.delete(um.id);
              }}
              data-first-user-message={navItems[0]?.messageId === um.id || undefined}
              className={'group/user ml-auto flex w-fit min-w-0 max-w-[85%] flex-col items-end gap-1' +
                (grow && entries.has('bubble:' + um.id) ? ' output-bubble-enter' : '')}
            >
              <div data-user-attachments className="flex max-w-full flex-wrap justify-end gap-1.5 empty:hidden">
                {um.attachments?.map((attachment) => {
                  const match = meta?.stickers?.find(({ name }) => name.toLowerCase() === attachment.name.toLowerCase());
                  const legacy = legacyStickers.get(attachment.name);
                  const isSticker = !!(match || legacy || (attachment as ChatAttachment & { isSticker?: boolean }).isSticker);
                  const semantics = [...new Set([match?.label, ...(match?.tags ?? []), legacy].filter(Boolean))].join(' · ');
                  return <MessageAttachmentTile key={attachment.id} attachment={attachment} sessionId={sessionId}
                    sticker={isSticker} semantics={semantics} onPreview={setPreviewAttachment} />;
                })}
                {attachmentPaths.map((path, index) => (
                  <button key={index} type="button" title={path}
                    data-annotation-ignore="true"
                    onClick={() => onOpenWorkspaceFile?.(path)}
                    className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">
                    <FileTypeIcon fileName={path} size={16} />
                    <span className="max-w-[180px] truncate">{extractBaseName(path)}</span>
                  </button>
                ))}
                {attachmentChips.map((seg, segIdx) => (
                      <button
                        key={segIdx}
                        type="button"
                        data-annotation-ignore="true"
                        onClick={() => {
                          resetPreviewLongTextCopy();
                          setPreviewLongText(seg.chip);
                        }}
                        title={t('team.viewFullText', { count: seg.chip.charCount.toLocaleString(locale) })}
                        className="inline-flex items-center gap-1.5 max-w-full rounded-[var(--radius-tag)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-left text-[length:var(--fs-xs)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color] duration-[var(--duration-micro)]"
                      >
                        <FileText className="icon-14 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
                        <span className="truncate font-medium">{longTextDisplayLabel(seg.chip)}</span>
                        <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
                          {t('team.characters', { count: seg.chip.charCount.toLocaleString(locale) })}
                        </span>
                      </button>
                ))}
              {extracted.annotations.length > 0 ? (
                <div className="flex min-w-0 max-w-full flex-wrap justify-end gap-1">
                  {extracted.annotations.map((ann) => {
                    const text = ann.comment && ann.excerpt
                      ? `${ann.comment}\n\n${t('team.annotationExcerpt', { excerpt: ann.excerpt })}`
                      : ann.comment || ann.excerpt;
                    return (
                      <LongTextTooltip key={ann.id} text={text} label={t('team.annotationNumber', { number: ann.index })} boundary={containerRef}>
                        <span className="inline-flex min-w-0 items-center gap-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--annotation-soft)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                          <span className="inline-flex items-center justify-center min-w-[14px] h-[14px] px-1 rounded-full bg-[var(--annotation)] text-[var(--annotation-fg)] text-[10px] font-semibold leading-none">
                            {ann.index}
                          </span>
                          <span className="truncate max-w-[200px]">
                            {ann.comment || ann.excerpt}
                          </span>
                        </span>
                      </LongTextTooltip>
                    );
                  })}
                </div>
              ) : null}
              </div>
              {meta?.badges?.some(badge => !inlineCommands.includes(`/${badge}`)) || (!body.length && inlineCommands.length) ? (
                <div className="flex flex-wrap justify-end gap-1.5">
                  {meta?.badges?.filter(badge => !inlineCommands.includes(`/${badge}`)).map((badge) => (
                    <span key={badge} className={badge === 'plan'
                      ? 'composer-slash-token composer-slash-token--plan px-2 py-0.5 text-[length:var(--fs-xs)]'
                      : 'composer-slash-token composer-slash-token--goal px-2 py-0.5 text-[length:var(--fs-xs)]'}>
                      {t(badge === 'plan' ? 'team.userPlanBadge' : 'team.userGoalBadge')}
                    </span>
                  ))}
                  {body.length === 0 ? inlineCommands.map(command => (
                    <span key={command} className={`${slashTokenClassName(resolveSlashCommandToneByName(command, slashCommandTones))} px-1.5 py-0.5`}>{command}</span>
                  )) : null}
                </div>
              ) : null}
              {body.length ? (
                <UserMessageBody id={um.id} reveal={turnFindTarget?.messageId === um.id}
                  revealSeq={turnFindTarget?.messageId === um.id ? turnFindTarget.seq : undefined}>
                  {inlineCommands.map(command => (
                    <span key={command} data-annotation-ignore="true" className={`${slashTokenClassName(resolveSlashCommandToneByName(command, slashCommandTones))} mr-1.5 px-1.5 py-0.5`}>{command}</span>
                  ))}
                  {body.map((seg, segIdx) =>
                    seg.type === 'quote' ? (
                      <LongTextTooltip key={`quote-${segIdx}`} text={seg.quote.excerpt} label={t('team.quotedText')} boundary={containerRef}>
                        <span
                          data-annotation-ignore="true"
                          className="inline-flex items-center gap-1 max-w-full rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
                        >
                          <span className="font-serif font-semibold text-[var(--accent)]" aria-hidden="true">“</span>
                          <span className="truncate">{seg.quote.label === buildQuoteChipLabel(seg.quote.excerpt)
                            ? buildQuoteChipDisplayLabel(seg.quote.excerpt)
                            : seg.quote.label}</span>
                        </span>
                      </LongTextTooltip>
                    ) : seg.text.trim() ? (
                      <SafeTextRenderer
                        key={`text-${segIdx}`}
                        text={seg.text}
                        sessionId={sessionId}
                        onOpenWorkspaceFile={onOpenWorkspaceFile}
                        onFileRefError={onFileRefError}
                        annotations={msgAnnotations}
                        onAnnotationClick={openAnnotationFromBadge}
                      />
                    ) : null,
                  )}
                </UserMessageBody>
              ) : null}
              <UserMessageActions content={text} editContent={extracted.body} createdAt={um.createdAt}
                onEdit={edit ? () => edit(text, { message: um, action: 'copy' }) : undefined}
                editDisabledReason={editUserMessageBlockedReason}
                onRewrite={rewrite} latest={latest} running={anyTurnActive}
                hasAttachments={Boolean(um.attachments?.length)} />
            </div>
          );
        })}

        {(() => {
          const regularToolMessages: Message[] = [];
          const subagents: Array<{ message: Message; run: SubagentRunRecord | null }> = [];
          for (const message of toolMessages) {
            const parsed = message.toolName === 'subagent' ? parseSubagentToolResult(message.content) : null;
            if (!parsed) {
              regularToolMessages.push(message);
              continue;
            }
            const run = subagentRuns.find(candidate => parsed.runId
              ? candidate.id === parsed.runId : candidate.childSessionId === parsed.childSessionId);
            subagents.push({ message, run: run ?? null });
          }
          const latestTurnTodos =
            showTodoCardInTimeline !== false
              ? extractLatestTurnTodos(toolMessages)
              : null;
          return (
            <>
              <TurnProcessSummary
                hidePreviews={showDeliveryCard}
                readyEntries={glow ? entries : NO_ENTRIES}
                findRevealTool={turnFindTarget?.area === 'tool' ? turnFindTarget : null}
                stepDisplayLevel={stepDisplayLevel} stepAutoCollapse={stepAutoCollapse}
                wasAtBottomRef={wasAtBottomRef}
                hasRunningSubagents={subagents.some(({ run }) => run?.status === 'running') ||
                  toolMessages.some(m => m.toolName === 'subagent' && m.status === 'running')}
                hasFailedSubagents={subagents.some(({ run, message }) =>
                  run?.status === 'failed' || isToolMessageFailed(message) || isToolMessageApprovalDenied(message))}
                turn={turn}
                toolMessages={regularToolMessages}
                asides={asides}
                fileChanges={fcList}
                approvalAudits={audits}
                onOpenFileDiff={onOpenFileDiff}
                onOpenWorkbenchPreview={onOpenWorkbenchPreview}
                onRetryCommandDirect={onRetryCommandDirect}
                onPreviewAttachment={setPreviewAttachment}
              />
              {latestTurnTodos && latestTurnTodos.length > 0 ? (
                <TurnTodoCard todos={latestTurnTodos} />
              ) : null}
              {subagents.map(({ message: sm, run: matchedRun }) => {
                return (
                  <SubagentToolResultCard
                    key={sm.id}
                    message={sm}
                    liveRun={matchedRun}
                    onOpenSession={onOpenSubagentSession}
                    onStopRun={onStopSubagentRun}
                    onPromoted={onSubagentPromoted}
                  />
                );
              })}
            </>
          );
        })()}

        {liveReasoning?.reasoning?.trim() && !visibleReplies.includes(liveReasoning) ? (
          <ReasoningFold messageId={liveReasoning.id} reasoning={liveReasoning.reasoning}
            isStreaming={liveReasoning.status === 'running'}
            durationMs={durationBetween(liveReasoning.createdAt, liveReasoning.updatedAt)} />
        ) : null}
        {active && turn.status !== 'running' && !visibleReplies.length && !asides.length && !toolMessages.length ? (
          <p className="text-[length:var(--fs-sm)] text-[var(--text-muted)]">{t('team.generatingReply')}</p>
        ) : null}
        {interruptedTool ? (
          <p className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {formatToolRowSummary(interruptedTool.toolName, interruptedTool.content) || toolDisplayName(interruptedTool.toolName)}
          </p>
        ) : null}
        {visibleReplies.map((am) => {
          const isStreaming = am.status === 'running';
          const msgAnnotations = resolveMessageAnnotations(am.id, am.content);
          return (
            <div
              key={am.id}
              className="space-y-1"
              ref={(el) => {
                // 助手消息也要登记 ref：跨会话搜索命中的正文多数在助手回复里，
                // 只登记用户消息会让「搜到但跳不过去」。
                if (el) messageRefs.current.set(am.id, el);
                else messageRefs.current.delete(am.id);
              }}
            >
              {am.reasoning ? (
                <ReasoningFold
                  forceRevealSeq={turnFindTarget?.area === 'reasoning' && turnFindTarget.messageId === am.id ? turnFindTarget.seq : undefined}
                  messageId={am.id}
                  reasoning={am.reasoning}
                  isStreaming={isStreaming && !am.content}
                  durationMs={durationBetween(am.createdAt, am.updatedAt)}
                />
              ) : null}

              {am.content ? (
                <div
                  data-message-selectable="true"
                  data-message-id={am.id}
                  className="text-[length:var(--fs-base)] leading-[1.7] text-[var(--text-primary)]"
                >
                  <SafeTextRenderer
                    text={am.content}
                    streamFadeActive={isStreaming && !still && resolvedMotion.streamTextFade === 'soft'}
                    artifactGlow={glow && entries.has('genui:' + am.id)}
                    sessionId={sessionId}
                    onOpenWorkspaceFile={onOpenWorkspaceFile}
                    onFileRefError={onFileRefError}
                    annotations={msgAnnotations}
                    onAnnotationClick={openAnnotationFromBadge}
                    genui={{
                      settled: !isStreaming,
                      messageId: am.id,
                      onAction: handleGenuiAction,
                    }}
                  />
                </div>
              ) : isStreaming && turn.status !== 'running' && !am.reasoning ? (
                <div className="inline-flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                  <Loader2
                    className="icon-14 animate-spin text-[var(--status-readonly)]"
                    aria-hidden="true"
                  />
                  <span>{t('team.generatingReply')}</span>
                </div>
              ) : null}

              {/* 操作条只在回复完成后出现：流式中复制/分叉都拿到半截内容。 */}
              {!isStreaming && am.content ? (
                <GovernanceReplyActions
                  extraSections={am === memoryReply && (!extraMemoryTurnId || turn.id === extraMemoryTurnId) ? extraMemorySections : undefined}
                  hasExtraUnread={am === memoryReply && (!extraMemoryTurnId || turn.id === extraMemoryTurnId) && hasExtraMemoryUnread}
                  onReadExtra={am === memoryReply && (!extraMemoryTurnId || turn.id === extraMemoryTurnId) ? onReadExtraMemory : undefined}
                  activity={am === memoryReply ? turnMemoryActivity?.get(turn.id) : undefined}
                  onMarkRead={() => onMarkTurnMemoryRead?.(turn.id)}
                  onRefresh={onRefreshTurnMemory}
                  onOpenMemorySettings={onOpenMemorySettings}
                  content={am.content}
                  createdAt={am.createdAt}
                  feedback={messageFeedback[am.id] ?? null}
                  onFeedback={(next) => onMessageFeedback?.(am.id, next)}
                  onFork={
                    onForkFromMessage
                      ? () => onForkFromMessage(am.id)
                      : undefined
                  }
                  onRegenerate={onRetryFailedTurn && !anyTurnActive && turn.status === 'completed' &&
                    am.status === 'completed' && am.id === visibleReplies.at(-1)?.id &&
                    userMessages.some((message) => !internalInputKind(message))
                    ? () => onRetryFailedTurn(turn.id) : undefined}
                  onInsertToMain={onInsertBtwResult && turn.status === 'completed' &&
                    am.status === 'completed' && group.assistantMessages.at(-1)?.id === am.id
                    ? () => onInsertBtwResult(am) : undefined}
                  forking={forkingMessageId === am.id}
                  onTimeTravel={
                    onTimeTravelFromMessage && am.status === 'completed'
                      ? () => onTimeTravelFromMessage(am.id)
                      : undefined
                  }
                  timeTravelDisabled={timeTravelDisabled}
                  timeTravelDisabledReason={timeTravelDisabledReason}
                />
              ) : null}
            </div>
          );
        })}

        {turn.status === 'stopped' ? (
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('team.replyStopped')}
          </div>
        ) : null}

        {/*
          空回复兜底（A-3）：轮次结束（completed/failed）但既无助手正文、
          也无工具调用时，正文区此前完全空白——用户不知道是没生成还是坏了。
          与右侧刻度 tooltip 的「暂无助手正文」同口径。
        */}
        {turn.status !== 'running' &&
        turn.status !== 'stopped' &&
        !group.assistantMessages.some((m) => m.content && m.content.trim()) &&
        group.toolMessages.length === 0 ? (
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('team.noReply')}
          </div>
        ) : null}

        {/* 已结束但没有助手正文的轮次：锚定这一轮最后一条用户消息，补一个回溯入口。 */}
        {turn.status !== 'running' && turn.status !== 'stopped' && onTimeTravelFromMessage &&
        !group.assistantMessages.some((m) => m.content && m.content.trim()) &&
        userMessages.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={timeTravelDisabled}
            leftIcon={<History className="icon-14" aria-hidden="true" />}
            onClick={() => onTimeTravelFromMessage(userMessages[userMessages.length - 1]!.id)}
          >
            {timeTravelDisabled ? timeTravelDisabledReason : t('team.reviewTurnHistory')}
          </Button>
        ) : null}

        {isApprovalDeniedTurn(turn) ? (
          <div
            role="status"
            className="flex items-start justify-between gap-3 py-2 pl-3 border-l-2 border-[var(--status-warning)] text-[length:var(--fs-sm)]"
          >
            <div className="flex items-start gap-2 min-w-0">
              <ShieldX
                className="icon-16 text-[var(--status-warning)] mt-0.5 shrink-0"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium text-[var(--text-primary)]">{t('team.deniedNotRun')}</div>
                <div className="text-[var(--text-secondary)] break-words">
                  {turn.error?.message || t('team.deniedReason')}
                </div>
              </div>
            </div>
            {onRetryFailedTurn ? (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                onClick={() => onRetryFailedTurn(turn.id)}
              >
                {t('team.retryDenied')}
              </Button>
            ) : null}
          </div>
        ) : (turn.status === 'failed' && turn.error?.detail === 'CRASH_RECOVERY') ||
            (turn.status === 'stopped' && turn.error?.detail === 'SHUTDOWN_RECOVERY') ? (
          (() => {
            const recoveredByLaterTurn = recoveredTurnIds.has(turn.id);
            return (
              <div
                role="status"
                data-testid="turn-crash-recovery-notice"
                className="flex items-start justify-between gap-3 py-2 pl-3 border-l-2 border-[var(--border-strong)] text-[length:var(--fs-sm)]"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <Clock
                    className="icon-16 text-[var(--text-muted)] mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium text-[var(--text-secondary)]">
                      {t(recoveredByLaterTurn ? 'team.interruptedResumedTitle' : 'team.interruptedPausedTitle')}
                    </div>
                    <div className="text-[var(--text-muted)] break-words">
                      {t(recoveredByLaterTurn ? 'team.interruptedResumedBody' : 'team.interruptedPausedBody')}
                    </div>
                  </div>
                </div>
                {!recoveredByLaterTurn && onRetryFailedTurn && turn.id !== recoverableTurnId &&
                  turn.status === 'failed' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                    onClick={() => onRetryFailedTurn(turn.id)}
                  >
                    {t('team.retry')}
                  </Button>
                ) : null}
              </div>
            );
          })()
        ) : turn.status === 'failed' ? (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 py-2 pl-3 border-l-2 border-[var(--status-danger)] text-[length:var(--fs-sm)]"
          >
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle
                className="icon-16 text-[var(--status-danger)] mt-0.5 shrink-0"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium text-[var(--status-danger)] status-underline-failed">
                  {t('team.executionFailed')}{turn.error?.code ? ` (${turn.error.code})` : ''}
                </div>
                <div className="text-[var(--text-secondary)] break-words">
                  {formatTurnFailure(turn.error)}
                </div>
                {isRateLimitError(turn.error) ? (
                  <div className="pt-1">
                    <RateLimitActionBar error={turn.error} occurredAt={turn.endedAt} onSwitchModel={onSwitchModel} />
                  </div>
                ) : null}
              </div>
            </div>
            {onRetryFailedTurn ? (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                onClick={() => onRetryFailedTurn(turn.id)}
              >
                {t('team.retry')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {showDeliveryCard ? (
          <TurnDeliveryCard turnId={turn.id} fileChanges={fcList} previews={settledPreviews}
            readyEntries={glow ? entries : NO_ENTRIES} onOpenFileDiff={onOpenFileDiff}
            onOpenWorkbenchPreview={onOpenWorkbenchPreview} />
        ) : null}
        {/*
          活跃前沿（3.0-R1-2 / R1-3）：只要本轮仍在 running，即使已经吐出半截正文，
          底端也常驻轻量心跳行；轮换与定时器全部封闭在 WorkingStatusTicker 内。
        */}
        {turn.status === 'running' ? (
          <WorkingStatusTicker
            phase={deriveWorkingPhase(toolMessages, assistantMessages)}
            lastActivityAt={resolveLastActivityAt(turn, [...toolMessages, ...assistantMessages])}
            activitySignature={computeWorkingActivitySignature(toolMessages, assistantMessages)}
            active
            style={workingStatusStyle}
            waitingIndicator={resolvedMotion.waitingIndicator}
            hasFirstChunk={assistantText.some(message => message.content.length > 0)}
            reducedMotion={reducedMotion}
          />
        ) : null}
        {vaultHistory.get(turn.id)}
      </section>
    );
  }, [
    extraMemoryTurnId, extraMemorySections, hasExtraMemoryUnread, onReadExtraMemory,
    turnMemoryActivity, onMarkTurnMemoryRead, onRefreshTurnMemory, onOpenMemorySettings,
    vaultHistory, anyTurnActive, editUserMessageBlockedReason, forkingMessageId, handleGenuiAction,
    onFileRefError, onOpenWorkspaceFile, lastNavigationMessageId, locale,
    messageFeedback, newestUser, onEditUserMessage, onForkFromMessage, onInsertBtwResult, onMessageFeedback,
    onOpenFileDiff, onOpenWorkbenchPreview, onOpenSubagentSession, onRetryCommandDirect, onRetryFailedTurn, onStopSubagentRun,
    onSubagentPromoted, onSwitchModel, onTimeTravelFromMessage, openAnnotationFromBadge, pauseInternalInput,
    recoverableTurnId, recoveredTurnIds, resetPreviewLongTextCopy, resolveMessageAnnotations, sessionId,
    showTodoCardInTimeline, slashCommandTones, subagentRuns, timeTravelDisabled, timeTravelDisabledReason, timerPrompts,
    reducedMotion, workingStatusStyle, entries, grow, glow, still, resolvedMotion,
    stepDisplayLevel, stepAutoCollapse, collapsedReplyRetention,
  ]);

  const jumpMeta: JumpMeta = {
    direction: jump.direction,
    label: jump.direction === 'up' ? t('team.jumpPrevious') : t('team.jumpBottom'),
  };
  const applyJumpState = (el: HTMLElement, targetTop: number, direction: JumpDirection) => {
    wheelAccumRef.current = 0;
    el.scrollTop = targetTop;
    setJump(nextWheelJumpDirection(
      { direction, accumDelta: 0, scrollTop: targetTop },
      0,
      { scrollTop: targetTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
    ));
  };
  const onJump = () => {
    const el = containerRef.current;
    if (!el) return;
    if (jump.direction === 'down') {
      scrollTimeline(el, el.scrollHeight, reducedMotion);
      if (reducedMotion) applyJumpState(el, Math.max(0, el.scrollHeight - el.clientHeight), 'down');
      return;
    }
    const origin = el.getBoundingClientRect().top - el.scrollTop;
    const anchors = navItems.flatMap(({ messageId }) => {
      const node = messageRefs.current.get(messageId);
      return node ? [{ top: node.getBoundingClientRect().top - origin }] : [];
    });
    const previous = findPreviousUserMessageOffset(anchors, el.scrollTop);
    if (previous !== null) {
      scrollTimeline(el, previous, reducedMotion);
      if (reducedMotion) applyJumpState(el, previous, 'up');
      return;
    }
    const firstMountedIdx = navItems.findIndex(item => messageRefs.current.has(item.messageId));
    if (firstMountedIdx > 0 && visibleTurnCount < groupedTurns.length) {
      // 首个已挂载提问之前的轮次尚未挂载，沿用刻度导航的分段加载和定位。
      scrollToTick(navItems[firstMountedIdx - 1]!.messageId);
      return;
    }
    scrollTimeline(el, 0, reducedMotion);
    if (reducedMotion) applyJumpState(el, 0, 'down');
  };
  const jumpBtnNode = renderJumpButton ? (
    renderJumpButton(jump.visible, onJump, jumpMeta)
  ) : jump.visible ? (
    <div className="flex justify-center py-1 pointer-events-none">
      <TimelineJumpButton {...jumpMeta} onJump={onJump} />
    </div>
  ) : null;

  const activeIndex = navItems.findIndex((item) => item.messageId === activeMessageId);

  // 面板停靠区只包住阅读区：输入台与审批条留在停靠区之外（见 GenuiPanelHost.footer）。
  // 否则窄容器下面板转覆盖式时会把输入台一起盖住，用户开着面板就没法继续打字。
  const [continuingTurnId, setContinuingTurnId] = useState<string | null>(null);
  const continuingRef = useRef<string | null>(null);
  const panelFooter = (
    <>
      {continueInterrupted ? (
        <div className="mx-auto w-full max-w-[920px] px-4 pb-1">
          <Button size="sm" variant="secondary" data-testid="timeline-continue-interrupted"
            className="border-[var(--border-strong)] enabled:hover:bg-[var(--bg-hover)]"
            disabled={continuingTurnId === continueInterrupted.turnId}
            onClick={async () => {
              const { turnId, run } = continueInterrupted;
              if (continuingRef.current === turnId) return;
              continuingRef.current = turnId;
              setContinuingTurnId(turnId);
              try {
                await run();
              } catch {
                // 发送入口负责展示错误。
              } finally {
                if (continuingRef.current === turnId) {
                  continuingRef.current = null;
                  setContinuingTurnId(null);
                }
              }
            }}>
            {t('chat.continueInterrupted')}
          </Button>
        </div>
      ) : null}
      {genuiQueue.length > 0 || queueNotice !== null ? (
        <div className="shrink-0 px-4 sm:px-6">
          <div className="mx-auto w-full max-w-[920px]">
            <div
              role="status"
              className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
            >
              <span className="min-w-0 truncate">
                {queueNotice ?? t('team.queueNextTurn', { count: genuiQueue.length })}
              </span>
              {genuiQueue.length > 0 ? (
                <button
                  type="button"
                  className="ml-auto shrink-0 rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  onClick={flushGenuiQueue}
                >
                  {t('team.queueSendNow')}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {jumpBtnNode}
    </>
  );

  return (
    <GenuiPanelHost
      sessionId={sessionId}
      onAction={handleGenuiAction}
      footer={panelFooter}
      initialPanels={genuiPanels}
    >
      {/* 刻度显隐按**容器宽度**判定（U-03 规格：≥864px 才显示），不看视口——
          右工作台、侧边对话都会压缩阅读区，同一窗口可能宽窄并存。
          container-type: inline-size 只做行内轴 containment，不影响 flex 高度；
          刻度与正文都在本容器内，单一浮卡 Portal 到工作区根，不受包含块影响。 */}
      <div ref={railHostRef} className="conversation-rail-host relative flex-1 min-h-0 flex flex-col">
        <div
          ref={containerRef}
          onScroll={handleScroll}
          onWheel={handleWheel}
          tabIndex={0}
          aria-label={t('team.timeline')}
          className="flex-1 min-h-0 overflow-y-auto timeline-scroll scroll-edge-feather px-4 sm:px-6 py-5 focus:outline-none"
        >
          <div
            ref={timelineContentRef}
            onClickCapture={(event) => {
              const target = event.target as HTMLElement | null;
              if (!target?.closest?.('[aria-expanded="false"]')) return;
              // 用户主动展开折叠区（如 30+ 工具列表）时立即退出自动跟底，避免下一帧被拽离刚打开的区域。
              wasAtBottomRef.current = false;
              const el = containerRef.current;
              if (el) {
                setScrollState(activeSessionRef.current, { scrollTop: el.scrollTop, atBottom: false });
              }
            }}
            className="mx-auto w-full max-w-[920px] space-y-6 pb-4"
          >
            {hiddenTurnCount > 0 && (
              <div data-timeline-segmented-bar="" className="flex flex-wrap items-center justify-between gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                <button type="button" className={segmentButton} onClick={() => loadEarlier(step)}>
                  {t('team.timelineLoadEarlier', { step, hidden: hiddenTurnCount })}
                </button>
                <button type="button" className={segmentButton} onClick={() => loadEarlier(hiddenTurnCount)}>
                  {t('team.timelineShowAll')}
                </button>
              </div>
            )}
            {slots.beforeFirst.map(record => <CompactionHistoryCard key={`${sessionId}:${record.id}`} record={record} />)}
            {groupedTurns.length === 0 ? (
              <div className="py-12 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
                {t('team.noConversation')}
              </div>
            ) : (
              visibleTurns.map((group, index) => (
                <React.Fragment key={group.turn.id}>
                  <TimelineTurn group={group} index={hiddenTurnCount + index} render={renderTurn}
                    turnFindTarget={targetMessage?.turnId === group.turn.id ? targetRequest : null} />
                  {slots.afterTurnIndex.get(index)?.map(record => <CompactionHistoryCard key={`${sessionId}:${record.id}`} record={record} />)}
                </React.Fragment>
              ))
            )}

            {manualEdits.length > 0 ? (
              <section aria-label={t('team.editorSaves')} className="space-y-2">
                {/* 这不是对话轮次，默认收起：常驻展开会挤占阅读区。 */}
                <button
                  type="button"
                  onClick={() => setManualEditsOpen((open) => !open)}
                  aria-expanded={manualEditsOpen}
                  aria-controls={manualEditsId}
                  className="flex items-center gap-1.5 cursor-pointer text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors duration-[var(--duration-micro)]"
                >
                  <ChevronDown
                    className={[
                      'icon-14 text-[var(--text-muted)] transition-transform duration-[var(--duration-micro)]',
                      manualEditsOpen ? '' : '-rotate-90',
                    ].join(' ')}
                    aria-hidden="true"
                  />
                  {t('team.editorSaveCount', { count: manualEdits.length })}
                </button>
                {manualEditsOpen ? (
                <ul
                  id={manualEditsId}
                  className="m-0 p-0 list-none rounded-[var(--radius-panel)] border border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]"
                >
                  {manualEdits.map((change) => (
                    <li key={change.id} className="flex items-center gap-2 px-3 py-2">
                      <FilePenLine
                        className="icon-14 shrink-0 text-[var(--status-auto)]"
                        aria-hidden="true"
                      />
                      <button
                        type="button"
                        onClick={() => onOpenFileDiff(change)}
                        className="min-w-0 flex-1 truncate text-left text-[length:var(--fs-xs)] font-[family-name:var(--font-mono)] text-[var(--text-primary)] cursor-pointer hover:underline"
                        title={change.path}
                      >
                        {extractBaseName(change.path)}
                        {change.previousPath ? (
                          <span className="ml-1 text-[var(--text-muted)]">
                            {t('team.previousFileName', { name: extractBaseName(change.previousPath) })}
                          </span>
                        ) : null}
                      </button>
                      {typeof change.addedLines === 'number' || typeof change.removedLines === 'number' ? (
                        <span className="shrink-0 tabular-nums text-[length:var(--fs-count)]">
                          {typeof change.addedLines === 'number' ? (
                            <span className="text-[var(--status-success)]">+{change.addedLines}</span>
                          ) : null}
                          {typeof change.removedLines === 'number' ? (
                            <span className="ml-1 text-[var(--status-danger)]">
                              -{change.removedLines}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                      <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                        {t('team.editorSaved')}
                      </span>
                    </li>
                  ))}
                </ul>
                ) : null}
              </section>
            ) : null}
            {compaction?.compacting ? <CompactionRunningCard compacting={compaction.compacting} /> : null}
          </div>
        </div>

        {navItems.length >= 2 ? (
          <nav
            ref={railRef}
            aria-label={t('team.conversationRail')}
            onPointerEnter={(e) => updateHoverFromPointer(e.clientY)}
            onPointerMove={(e) => updateHoverFromPointer(e.clientY)}
            onPointerLeave={() => {
              clearRailOpenTimer();
              setHoverIndex(-1);
              if (keyboardFocusIndex < 0) setPreviewOpen(false);
            }}
            onScroll={() => updatePreviewCardPosition()}
            onClick={(e) => {
              if (e.target === e.currentTarget && hoverIndex >= 0 && navItems[hoverIndex]) {
                scrollToTick(navItems[hoverIndex]!.messageId);
              }
            }}
            className="conversation-rail timeline-scroll flex-col gap-0 absolute right-0 top-1/2 -translate-y-1/2 z-10 py-[4px] w-[48px] max-h-[calc(100%-6rem)] overflow-y-auto"
          >
            {navItems.map((item, idx) => {
              const distance = activeIndex < 0 ? Number.POSITIVE_INFINITY : Math.abs(idx - activeIndex);
              // U-03 规格：焦点按**分段**四档放大（2.6 / 1.7 / 1.25 / 1），不用连续包络。
              // 焦点项取统一 railFocusIndex（悬停或键盘焦点）；无焦点时退回滚动位置项。
              const focusIndex = railFocusIndex >= 0 ? railFocusIndex : activeIndex;
              const focusDistance =
                focusIndex < 0 ? Number.POSITIVE_INFINITY : Math.abs(idx - focusIndex);
              const segmentScale =
                focusDistance === 0 ? 2.6 : focusDistance === 1 ? 1.7 : focusDistance === 2 ? 1.25 : 1;
              const segmentOpacity =
                focusDistance === 0 ? 1 : focusDistance === 1 ? 0.86 : focusDistance === 2 ? 0.72 : 0.58;
              const isActive = distance === 0;
              // 当前项（滚动位置）固定 2 倍宽 + 主色 0.9；峰值让给指针焦点。
              const scaleX = isActive ? Math.max(segmentScale, 2) : segmentScale;
              const opacity = Math.max(segmentOpacity, item.isRunning ? 0.72 : 0, isActive ? 0.9 : 0);
              const color = item.failed
                ? 'var(--status-danger)'
                : item.isRunning
                  ? 'var(--status-readonly)'
                  : focusDistance === 0 || isActive
                    ? 'var(--text-primary)'
                    : 'var(--text-muted)';
              return (
                <button
                  key={item.messageId}
                  ref={(el) => {
                    if (el) tickButtonRefs.current.set(idx, el);
                    else tickButtonRefs.current.delete(idx);
                  }}
                  type="button"
                  data-tick-index={idx}
                  aria-label={t('team.jumpToQuestion', { number: idx + 1, preview: item.userPreview })}
                  aria-current={isActive ? 'location' : undefined}
                  aria-posinset={idx + 1}
                  aria-setsize={navItems.length}
                  onClick={(e) => {
                    e.stopPropagation();
                    setKeyboardFocusIndex(-1);
                    scrollToTick(item.messageId);
                  }}
                  onFocus={(e) => {
                    try {
                      setKeyboardFocusIndex(e.currentTarget.matches(':focus-visible') ? idx : -1);
                    } catch {
                      setKeyboardFocusIndex(idx);
                    }
                  }}
                  onBlur={(e) => {
                    const nextFocus = e.relatedTarget as Node | null;
                    if (!nextFocus || !railRef.current?.contains(nextFocus)) {
                      setKeyboardFocusIndex(-1);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      resetRailFocus();
                    }
                  }}
                  className="flex items-center justify-end w-[48px] h-[10px] pr-[6px] shrink-0 cursor-pointer focus:outline-none"
                >
                  {/* 短横线 2×12px 全圆角，origin-right 向左侧展开（固定 px 避免随根字号缩放失真） */}
                  <span
                    aria-hidden="true"
                    className="block w-[12px] h-[2px] rounded-full origin-right transition-[transform,opacity,background-color] duration-150 ease-out motion-reduce:transition-none will-change-transform"
                    style={{
                      backgroundColor: color,
                      opacity,
                      transform: `scaleX(${scaleX})`,
                    }}
                  />
                </button>
              );
            })}
          </nav>
        ) : null}
        {previewOpen && railFocusIndex >= 0 && navItems[railFocusIndex] && typeof document !== 'undefined'
          ? createPortal(
              <div
                ref={previewCardRef}
                role="tooltip"
                data-rail-preview-index={railFocusIndex}
                style={{
                  left: previewPos ? `${previewPos.left}px` : '0px',
                  top: previewPos ? `${previewPos.top}px` : '0px',
                  visibility: previewPos ? 'visible' : 'hidden',
                }}
                className="pointer-events-none fixed z-[70] w-80 max-w-[calc(100vw-24px)] bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-hairline)] rounded-[var(--radius-panel)] shadow-[var(--shadow-popover)] p-3"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <p className="m-0 min-w-0 flex-1 line-clamp-1 whitespace-pre-line text-[length:var(--fs-sm)] font-medium leading-5 text-[var(--text-primary)]">
                      {navItems[railFocusIndex]!.userPreview}
                    </p>
                    <span className="shrink-0 tabular-nums text-[length:var(--fs-count)] leading-5 text-[var(--text-muted)]">
                      {railFocusIndex + 1} / {navItems.length}
                    </span>
                  </div>
                  <p
                    className={[
                      'm-0 line-clamp-3 whitespace-pre-line text-[length:var(--fs-sm)] leading-5',
                      navItems[railFocusIndex]!.hasAssistantText
                        ? 'text-[var(--text-secondary)]'
                        : 'text-[var(--text-muted)]',
                    ].join(' ')}
                  >
                    {navItems[railFocusIndex]!.assistantPreview}
                  </p>
                </div>
              </div>,
              portalContainer ?? document.body,
            )
          : null}
      </div>

      {/* 会话正文附件预览（A-2 / U05）：与输入台共用同一个共享组件，支持媒体流、工作台打开、归档树与系统默认打开。 */}
      {previewAttachment ? (
        <AttachmentPreview
          onClose={() => setPreviewAttachment(null)}
          label={t('team.attachmentPreviewTitle', { name: previewAttachment.name })}
          sessionId={sessionId}
          imageSrc={
            previewAttachment.kind === 'image' ? previewAttachment.previewDataUrl : null
          }
          textContent={
            previewAttachment.kind === 'text' || previewAttachment.kind === 'pdf'
              ? previewAttachment.previewText
              : null
          }
          note={previewAttachment.kind === 'video'
            ? previewAttachment.readNote ?? t('team.videoUnread')
            : previewAttachment.kind === 'pdf'
              ? previewAttachment.readNote ?? t('team.noPdfPreview')
              : previewAttachment.readNote ?? null}
          fileName={previewAttachment.name}
          filePath={previewAttachment.path}
          fileSizeBytes={previewAttachment.sizeBytes}
          mimeType={previewAttachment.mimeType}
          fileInfo={
            [previewAttachment.mimeType, formatBytes(previewAttachment.sizeBytes)]
              .filter(Boolean)
              .join(' · ') || null
          }
          textTruncatedNote={
            previewAttachment.previewText && (previewAttachment.kind === 'text' || previewAttachment.kind === 'pdf')
              ? t('team.previewLimit')
              : null
          }
          onOpenInWorkbench={
            previewAttachment.path
              ? () => {
                  const target = previewAttachment.path;
                  setPreviewAttachment(null);
                  onOpenWorkspaceFile?.(target);
                }
              : undefined
          }
          onOpenArchiveTree={
            previewAttachment.path
              ? () => {
                  const target = previewAttachment.path;
                  setPreviewAttachment(null);
                  onOpenWorkspaceFile?.(target);
                }
              : undefined
          }
        />
      ) : null}
      <ModalDialog
        open={previewLongText !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPreviewLongText(null);
            resetPreviewLongTextCopy();
          }
        }}
        title={previewLongText ? longTextDisplayLabel(previewLongText) : t('team.longText')}
        description={
          previewLongText
            ? t('team.characterTotal', { count: previewLongText.charCount.toLocaleString(locale) })
            : undefined
        }
        maxWidthClass="max-w-[680px]"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={
                previewLongTextCopyState === 'copied' ? (
                  <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
                ) : (
                  <Copy className="icon-12" aria-hidden="true" />
                )
              }
              onClick={() => {
                if (!previewLongText) return;
                const text = previewLongText.fullText;
                const requestId = ++previewLongTextCopyRequestRef.current;
                if (previewLongTextTimerRef.current !== null) {
                  window.clearTimeout(previewLongTextTimerRef.current);
                  previewLongTextTimerRef.current = null;
                }
                void copyTextToClipboard(text).then((ok) => Boolean(ok), () => false).then((ok) => {
                  if (requestId !== previewLongTextCopyRequestRef.current) return;
                  setPreviewLongTextCopyState(ok ? 'copied' : 'failed');
                  previewLongTextTimerRef.current = window.setTimeout(() => {
                    previewLongTextTimerRef.current = null;
                    setPreviewLongTextCopyState('idle');
                  }, ok ? 1600 : 2400);
                });
              }}
            >
              {previewLongTextCopyState === 'copied'
                ? t('team.messageCopied')
                : previewLongTextCopyState === 'failed'
                  ? t('team.retryCopy')
                  : t('team.copyFullText')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setPreviewLongText(null);
                resetPreviewLongTextCopy();
              }}
            >
              {t('team.close')}
            </Button>
          </>
        }
      >
        <pre className="m-0 max-h-[60vh] overflow-y-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-[family-name:var(--font-sans)] text-[length:var(--fs-sm)] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words">
          {previewLongText?.fullText ?? ''}
        </pre>
      </ModalDialog>
      {editingAnnotation && origin && <Popover
        key={origin.key}
        open
        onOpenChange={(open) => {
          if (!open) closeAnnotationEditor(origin);
        }}
        virtualAnchor={annotationAnchor}
        side="top"
        align="start"
        collisionPadding={{ top: readWindowFrameHeight() + 12, right: 12, bottom: 12, left: 12 }}
        ariaLabel={annotationEditorTitle}
        onOpenAutoFocus={() => annotationInputRef.current?.focus({ preventScroll: true })}
        onInteractOutside={(event) => {
          const outsideEvent = event.detail.originalEvent;
          if (outsideEvent.type === 'pointerdown' && (outsideEvent as PointerEvent).button === 0 &&
            event.target instanceof Node && origin.trigger?.contains(event.target)) {
            event.preventDefault();
            return;
          }
          origin.restoreFocus = false;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // Radix 延迟归还焦点。切卡、切会话或用户已转移焦点时，旧卡不得抢占。
          if (latestAnnotationOrigin.current !== origin) return;
          latestAnnotationOrigin.current = null;
          const viewport = containerRef.current;
          if (!viewport || !origin.restoreFocus || origin.sessionId !== activeSessionRef.current) return;
          const { activeElement, body } = viewport.ownerDocument;
          if (activeElement && activeElement !== body) return;
          const target = origin.trigger && isAnnotationAnchorVisible(origin.trigger, viewport) ? origin.trigger : viewport;
          target.focus({ preventScroll: true });
        }}
        className="w-[min(360px,calc(100vw-24px))] space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[length:var(--fs-sm)] font-semibold">{annotationEditorTitle}</h3>
          <IconButton label={t('team.closeAnnotation')} size="sm" onClick={() => closeAnnotationEditor(origin)}>
            <X className="icon-14" aria-hidden="true" />
          </IconButton>
        </div>
        <div className="max-h-[120px] overflow-y-auto thin-scrollbar rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--annotation-soft)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {editingAnnotation?.excerpt ?? ''}
        </div>
        <input
          ref={annotationInputRef}
          type="text"
          value={editingAnnotation?.comment ?? ''}
          onChange={(event) => {
            const comment = event.currentTarget.value;
            setAnnotationEditor((draft) => draft?.origin === origin ? { ...draft, comment } : draft);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            handleSaveAnnotation();
          }}
          placeholder={t('team.annotationPlaceholder')}
          aria-label={t('team.annotationContent')}
          className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--focus-ring)] focus:outline-none"
        />
        <div className="flex flex-wrap items-center justify-end gap-2">
          {editingAnnotation?.id ? (
            <Button size="sm" variant="ghost" onClick={() => handleDeleteAnnotationItem(editingAnnotation.id!)}>
              {t('team.deleteAnnotation')}
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => closeAnnotationEditor(origin)}>{t('team.cancel')}</Button>
          <Button size="sm" variant="primary" disabled={!editingAnnotation?.comment.trim()} onClick={handleSaveAnnotation}>
            {t('team.saveAnnotation')}
          </Button>
        </div>
      </Popover>}
      {onQuoteSelection || onAnnotateSelection || onQuoteChipSelection || onCreateAnnotation ? (
        <MessageSelectionPopover
          key={sessionId}
          containerRef={timelineContentRef}
          onQuoteFollowUp={(text, meta) => {
            if (onQuoteChipSelection) {
              onQuoteChipSelection({
                sourceMessageId: meta?.messageId ?? null,
                excerpt: text,
              });
              return;
            }
            if (typeof window !== 'undefined') {
              const ev = new CustomEvent('jsll:composer-quote', {
                cancelable: true,
                detail: {
                  sessionId,
                  sourceMessageId: meta?.messageId ?? null,
                  excerpt: text,
                },
              });
              window.dispatchEvent(ev);
              if (ev.defaultPrevented) {
                return;
              }
            }
            onQuoteSelection?.(text);
          }}
          onAnnotate={(text, meta, anchor) => {
            const trimmed = text.trim();
            if (!trimmed) return;
            beginAnnotationEdit({
              messageId: meta?.messageId ?? '',
              excerpt: trimmed,
              comment: '',
              anchor,
              ...(typeof meta?.startOffset === 'number' && typeof meta?.endOffset === 'number'
                ? { startOffset: meta.startOffset, endOffset: meta.endOffset }
                : {}),
            }, null);
          }}
        />
      ) : null}
    </GenuiPanelHost>
  );
};
