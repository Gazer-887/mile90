import { registerAttachmentTarget } from '@renderer/services/conversation-attachments';
import type { ScopedBackgroundTaskDetail, ScopedBackgroundTaskSummary } from '@shared/contracts';
import '@renderer/styles/scratchpad.css';
import { useI18n } from '@renderer/i18n';
import type { TranslationKey } from '@shared/i18n/index.js';
import { AUTOMATIC_TEAM_TITLE } from '@shared/contracts';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  Eye,
  FileText,
  Globe,
  GitBranch,
  Hand,
  Lightbulb,
  ListPlus,
  Loader2,
  MessageSquareText,
  Paperclip,
  Plus,
  Puzzle,
  RotateCcw,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Target,
  Terminal,
  TriangleAlert,
  Wand2,
  X,
} from 'lucide-react';
import type {
  ApprovalAuditRecord,
  AttachmentInput,
  BuiltinCommandActionId,
  CollaborationComposerOptions,
  FileChange,
  Message,
  PermissionMode,
  PolishAction,
  ProviderConfigPublic,
  QueuedMessageRecord,
  SessionGoal,
  SlashCommandEntry,
  SubagentProfile,
  TodoItem,
  Turn,
  SubagentRunRecord,
  WorkMode,
} from '@shared/contracts';
import { PERMISSION_MODES } from '@shared/contracts';
import type { ReasoningSliderEffect } from '@shared/desktop';
import type { PluginSummary } from '@shared/plugin';
import { loadReference } from '@shared/model-config/reference';
import type { ModelReference } from '@shared/model-config/types';
import type { ModelMetadata } from '@renderer/types/bridge';
import {
  resolveDefaultEffort,
  resolveSupportedEfforts,
} from '@renderer/services/model-efforts';
import {
  buildLongTextChipLabel,
  canExpandLongTextInline,
  unwrapLongTextChips,
  type LongTextChipData,
} from '@shared/long-text-chip';
import {
  decodeComposerDraft,
  extractUserMessageMeta,
  type UserMessageMeta,
  encodeComposerDraft,
  encodeQuoteChip,
  packMessageForSend,
  type AnnotationChipItem,
  type QuoteChipInput,
  type TopLongTextItem,
} from '@shared/composer-chips';
import { Popover } from '@renderer/components/ui/Popover';
import { LongTextTooltip } from '@renderer/components/ui/LongTextTooltip';
import {
  PluginSlotRenderer,
  type PluginComposerInsertPayload,
} from '@renderer/components/plugins/PluginSlotRenderer';
import { copyTextToClipboard, getBridgeOrNull } from '@renderer/services/host-bridge';
import { isFileLikeDrag, isWorkbenchFileDrag, readWorkbenchFileDrag } from '@renderer/components/workbench/file-drag';
import {
  cancelPolish as requestCancelPolish,
  fetchVoiceEngineStatus,
  inspectAttachment,
  makeImageThumbnail,
  pickAttachmentFiles,
  polishText as requestPolish,
  resolveDroppedFilePath,
  savePastedImage,
  fileToDataUrl,
} from '@renderer/services/composer-host';
import {
  DropdownGroupLabel,
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
} from '@renderer/components/ui/DropdownMenu';
import { IconButton } from '@renderer/components/ui/IconButton';
import { GoalCountdownBar } from './GoalRecoveryBar';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { InlineMarkdownInput } from '@renderer/components/chat/InlineMarkdownInput';
import { predictLocalInput } from '@renderer/utils/local-input-predictor';
import {
  buildComposerMentionOptions,
  flattenFileTreeForMention,
  type MentionExtras,
  handleMentionKey,
  type AtMentionRange,
  type ComposerMentionOption,
} from '@renderer/components/chat/composer-mention';
import {
  buildSlashCommandMenu,
  buildSlashCommandToneMap,
  isChatSlashCommand,
  resolveSlashCommandTone,
  resolveSlashSelectBehavior,
  stepSlashIndex,
  type SlashCommandTone,
  type SlashMenuGroup,
  type SlashTriggerRange,
} from '@renderer/components/chat/composer-slash';
import { ModelPicker, type OrchestratorPickerProps, type RoutePickerProps } from './ModelPicker';
import { CollaborationPicker } from '@renderer/components/chat/CollaborationPicker';
import { VoicePanel } from '@renderer/components/chat/VoicePanel';
import { ComposerVoiceButton } from '@renderer/components/chat/ComposerVoiceButton';
import { ComposerQueueTray } from '@renderer/components/chat/ComposerQueueTray';
import type { TwinRailPopoverController } from './TwinRailPopover';
import { shouldEnableQueueSend } from './composer-twin-rail';
import { ComposerAttachments } from '@renderer/components/chat/ComposerAttachments';
import { ComposerModeDashboard, type TodoScratchpad } from '@renderer/components/chat/ComposerWorkBar';
import { ExternalPathChips } from '@renderer/components/chat/ExternalPathChips';
import type { SessionPathGrants } from '@renderer/hooks/useSessionPathGrants';
import {
  COMPOSER_ATTACHMENT_MAX,
  COMPOSER_ATTACHMENT_MAX_TOTAL_BYTES,
  POLISH_ACTION_LABEL_KEYS,
  appendFilePathToDraft,
  applyPolishResult,
  canSendComposer,
  createLocalId,
  describeBlockingAttachments,
  guessAttachmentKind,
  isComposerGoalActive,
  isSupportedImageFile,
  markRewrittenReclaimedAttachments,
  renderComposerFeedback,
  resolveComposerEnterText,
  resolveComposerModeDashboardState,
  sendableAttachments,
  toAttachmentInputs,
  type ComposerAttachment,
  type ComposerFeedback,
  type PolishUiState,
} from '@renderer/components/chat/composer-model';

const composerSendErrorAcceptance = new WeakMap<object, boolean>();
/** 3.0-SWM-4：这条错误已经由外层（顶栏红条）呈现过，输入台不要再渲染第二条同文红条。 */
const composerSendErrorSurfaced = new WeakMap<object, true>();

export function markComposerSendErrorAcceptance(err: unknown, accepted: boolean): void {
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    composerSendErrorAcceptance.set(err, accepted);
  }
}

export function getComposerSendErrorAcceptance(err: unknown): boolean | undefined {
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    return composerSendErrorAcceptance.get(err);
  }
  return undefined;
}

export function markComposerSendErrorSurfaced(err: unknown): void {
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    composerSendErrorSurfaced.set(err, true);
  }
}

export function getComposerSendErrorSurfaced(err: unknown): boolean {
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    return composerSendErrorSurfaced.get(err) === true;
  }
  return false;
}

export interface ComposerAttachmentPayload {
  /** 发送时的附件声明（已通过核心校验）。 */
  attachments: ReturnType<typeof toAttachmentInputs>;
  /** 发送成功后清空输入台附件区的回调。 */
  reset: () => void;
}

export interface ComposerProps {
  collaboration?: CollaborationComposerOptions;
  draft: string;
  onDraftChange: (next: string) => void;
  /**
   * 纯文本发送。**不支持附件**：带附件时请提供 `onSendAttachments`。
   * 这样保留旧调用方签名，同时不会让附件被静默丢弃（见 triggerSend）。
   */
  onSend: (text: string) => Promise<void> | void;
  /**
   * 带附件的发送入口。未提供时，一旦本轮有附件，输入台会明确提示
   * 「当前入口尚未接入附件发送」并阻止发送，而不是悄悄只发文字。
   */
  onSendAttachments?: (
    text: string,
    attachments: ReturnType<typeof toAttachmentInputs>,
    /**
     * 'queue'：本轮结束后自动发出；'inject'：插进当前轮的工具步之间。
     */
    mode?: 'queue' | 'inject',
  ) => Promise<void> | void;
  onStop?: () => void;
  isRunning?: boolean;
  disabled?: boolean;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  permissionLocked?: boolean;
  allowReadOnlyPermission?: boolean;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  selectedProviderId: string | null;
  selectedModelId: string | null;
  onSelectModel: (providerId: string, modelId: string) => void;
  routePicker?: RoutePickerProps;
  orchestratorPicker?: OrchestratorPickerProps;
  reasoningEffort: string | null;
  onReasoningEffortChange: (effort: string) => void;
  reasoningSliderEffect: ReasoningSliderEffect;
  reducedMotion: boolean;
  onOpenProviderSettings: () => void;
  /** 模型选择器迷你余量条直达「设置 → 模型用量」。 */
  onOpenUsage?: () => void;
  placeholder?: string;
  /** 可访问名称；缺省「消息输入框」。侧栏传「支线输入框」以免同屏同名。 */
  ariaLabel?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** 会话 id，用于附件校验和润色。新建会话页传 null。 */
  sessionId?: string | null;
  pathGrants?: SessionPathGrants;
  /**
   * 工作区根路径：草稿态附件预检按它走路径守卫（U-07）。
   * 有会话时主进程会用会话自身的工作区，这里的值只用于草稿态。
   */
  workspaceRoot?: string | null;
  workMode?: WorkMode;
  onWorkModeChange?: (mode: WorkMode) => void;
  /** 是否开启「持续推进 / Goal」护航开关，支持新建会话页与已有会话独立开关。 */
  goalContinuationEnabled?: boolean;
  onGoalContinuationEnabledChange?: (next: boolean) => void;
  goal?: SessionGoal | null;
  todos?: readonly TodoItem[];
  todoScratchpad?: TodoScratchpad;
  hasPendingPlanApproval?: boolean;
  planExitDisabled?: boolean;
  onClearGoal?: () => void;
  /** 切换目标自动续行（开启后才会有 Round 计数）。 */
  onToggleGoalContinuation?: (next: boolean) => void;
  /**
   * 排队中的待发消息。渲染层只负责「看得见、撤得掉」，
   * 内容与调度都在核心；不传时不渲染队列区。
   */
  queuedMessages?: QueuedMessageRecord[];
  onRemoveQueuedMessage?: (messageId: string) => void;
  /** 取回/立即发送共用同一套 claim/reclaim 防丢链路（回调由外层注入）。 */
  /**
   * 取回一条待发消息到输入台（正文与附件原样交还，重新编辑后再发）。
   * 与「移除」并列：移除是丢弃，取回是还给用户。附件失效导致发送失败时靠它免于重打。
   */
  onReclaimQueuedMessage?: (messageId: string) => void;
  /**
   * 队列暂停态（P0）：停止或本轮出错后不再自动发，条目保留。
   * 有值时在队列区展示原因与「继续」入口。
   */
  queuePaused?: { reason: 'stopped' | 'error'; pendingCount: number } | null;
  onResumeQueue?: () => void;
  onOpenSkills?: () => void;
  onOpenMcp?: () => void;
  /** 可用于 `@` 显式选单的 Tier 2 持久化子智能体列表。 */
  subagentProfiles?: readonly SubagentProfile[];
  /** 点击选单「新建子智能体…」时跳转到设置 → 子智能体。 */
  onOpenSubagentsSettings?: () => void;
  /** 可用于 `/` 斜杠命令浮层的命令与启用技能条目列表。 */
  slashCommands?: readonly SlashCommandEntry[];
  /** 执行内置动作类斜杠命令（返回 true 表示已由外层处理）。 */
  onExecuteSlashAction?: (
    actionId: BuiltinCommandActionId,
    args: string,
  ) => Promise<boolean | void> | boolean | void;
  /** 点击「管理命令…」或 `+ → 命令` 时跳转到设置 → 命令。 */
  onOpenCommandsSettings?: () => void;
  plugins?: readonly PluginSummary[];
  onAskAi?: (diagnostics: string) => void;
  /** Plan 18 #7：从附件预览跳转在工作台打开文件。 */
  onOpenWorkspaceFile?: (filePath: string, line?: number, column?: number) => void;
  /** Plan 18 #7：受控批注列表与增删改回调（可选，未传时与 TimelineList 经事件桥同步）。 */
  annotations?: readonly AnnotationChipItem[];
  onUpdateAnnotation?: (id: string, comment: string) => void;
  onDeleteAnnotation?: (id: string) => void;
  onClearAnnotations?: () => void;
  onAttachmentsCountChange?: (count: number) => void;
  onAttachmentPathsChange?: (paths: string[]) => void;
  draftAttachments?: readonly AttachmentInput[];
  /** 返回 Promise 时，输入台会等这次附件落盘结束再放行关闭/拆窗。 */
  onDraftAttachmentsChange?: (attachments: AttachmentInput[]) => void | Promise<unknown>;
  sendDisabled?: boolean;
  shouldBlockSend?: (text: string, hasAttachments: boolean) => boolean;
  /** `↑ 立即发送`：中断当前阻塞轮并把这条排队消息作为新的一轮发出。 */
  onSendQueuedNow?: (messageId: string) => Promise<void> | void;
  /* ---- 双轨上栏与三等分底栏所需的会话侧真实数据 ---- */
  railController?: TwinRailPopoverController;
  turnCount?: number;
  latestTurn?: Turn | null;
  hasExplicitActionBar?: boolean;
  vaultRequest?: boolean;
  railSubagentRuns?: readonly SubagentRunRecord[];
  sessionStatus?: 'idle' | 'running' | 'waitingApproval' | 'stopped' | 'failed' | 'completed';
  fileChanges?: readonly FileChange[];
  messages?: readonly Message[];
  usedSkills?: readonly string[];
  approvalAudits?: readonly ApprovalAuditRecord[];
  teamMembers?: number;
  subagentRuns?: number;
  pendingApprovals?: number;
  backgroundTasks?: readonly ScopedBackgroundTaskSummary[];
  onLoadBackgroundTaskTail?: (taskId: string) => Promise<ScopedBackgroundTaskDetail>;
  teamPanel?: React.ReactNode;
  teamFooter?: React.ReactNode;
  onOpenFileDiff?: (change: FileChange) => void;
  onOpenAttachment?: (path: string, sha256: string | null) => void;
}

const PERMISSION_META = {
  ask: {
    label: 'chat.composerPermissionAsk',
    shortLabel: 'chat.composerPermissionAskShort',
    description: 'chat.composerPermissionAskDetail',
    colorClass: 'text-[var(--status-ask)]',
  },
  autoEdit: {
    label: 'chat.composerPermissionAuto',
    shortLabel: 'chat.composerPermissionAutoEditShort',
    description: 'chat.composerPermissionAutoDetail',
    colorClass: 'text-[var(--status-auto)]',
  },
  smart: {
    label: 'chat.composerPermissionSmart',
    shortLabel: 'chat.composerPermissionSmartShort',
    description: 'chat.composerPermissionSmartDetail',
    colorClass: 'text-[color-mix(in_srgb,var(--ink-indigo),var(--ink-rose)_36%)]',
  },
  full: {
    label: 'chat.composerPermissionFast',
    shortLabel: 'chat.composerPermissionFast',
    description: 'chat.composerPermissionFastDetail',
    colorClass: 'text-[var(--status-danger)]',
  },
  readOnly: {
    label: 'chat.composerPermissionReadOnly',
    shortLabel: 'chat.composerPermissionReadOnly',
    description: 'chat.composerPermissionReadOnlyDetail',
    colorClass: 'text-[var(--status-readonly)]',
  },
} as const satisfies Record<PermissionMode, {
  label: TranslationKey;
  shortLabel: TranslationKey;
  description: TranslationKey;
  colorClass: string;
}>;

function renderPermissionIcon(mode: PermissionMode) {
  const cls = `icon-16 ${PERMISSION_META[mode].colorClass}`;
  switch (mode) {
    case 'ask':
      return <Hand className={cls} aria-hidden="true" />;
    case 'autoEdit':
      return <ShieldCheck className={cls} aria-hidden="true" />;
    case 'smart':
      return <Sparkles className={cls} aria-hidden="true" />;
    case 'full':
      return <ShieldAlert className={cls} aria-hidden="true" />;
    case 'readOnly':
      return <Eye className={cls} aria-hidden="true" />;
  }
}

/** 供外层程序化注入附件与聚焦输入区（浏览器截图、选区引用/批注等）。 */
export interface ComposerHandle {
  addAttachmentPaths(paths: readonly string[]): Promise<boolean>;
  openTeamPicker?(): void;
  openModelPicker?(): void;
  focus(): void;
  flashHandback?(): void;
  toggleVoice?(): void;
  /**
   * 把一条已成形消息放回输入台（取回排队消息用）。
   * 附件走同一条 addPaths 重新校验，失效的照常标红引导重选。
   * 当前已有正文或附件时不覆盖用户正在写的内容，返回 false 让调用方如实提示——
   * 静默吞掉用户草稿比取回失败更糟。
   */
  restoreDraft?(
    text: string,
    attachmentRefs: readonly AttachmentInput[],
    commit?: () => Promise<boolean>,
  ): Promise<boolean>;
  /** 输入台是否空着（可接收取回的排队消息）。占着时调用方应保留队列条目不动。 */
  canRestoreDraft?(): boolean;
  insertQuoteChip?(quote: QuoteChipInput): void;
  insertFromPlugin?(payload: PluginComposerInsertPayload): void;
  isSubmitting?(): boolean;
  hasAttachments?(): boolean;
  getAttachmentPaths?(): string[];
  /** 视图卸载前保存当前附件引用；Promise 返回false时保持原视图供用户重试。 */
  flushDraftAttachments?(): Promise<boolean>;
  /** 给关闭/拆窗事务固定当前内容，不让保存中的续写被旧快照覆盖。 */
  prepareForDraftFlush?(): void;
  /** 关闭/拆窗事务读取输入台此刻的真实正文，避免用过期详情覆盖用户续写。 */
  getDraftText?(): string;
  /** 同上：读取当前附件引用，用于正文+附件的一次性原子保存。 */
  getDraftAttachments?(): AttachmentInput[];
  /** 附件版本号：保存期间新增/移除附件时变化，调用方据此放弃关闭。 */
  getDraftAttachmentsRevision?(): number;
  getInstanceToken?(): object;
  canAcceptAttachments?(): boolean;
}

const EMPTY_SUBAGENT_PROFILES: readonly SubagentProfile[] = [];
const EMPTY_SLASH_COMMANDS: readonly SlashCommandEntry[] = [];

export interface ComposerSlashMenuProps {
  id?: string;
  groups: readonly SlashMenuGroup[];
  flatOptions: readonly SlashCommandEntry[];
  activeIndex: number;
  onHighlight?: (index: number) => void;
  onSelect: (entry: SlashCommandEntry, triggerKey: 'click') => void;
  onOpenCommandsSettings?: () => void;
}

/**
 * 输入台 `/` 斜杠命令浮层：按「内置命令 / 自定义命令 / 启用技能」分区展示，
 * 纯语义令牌实现，支持键盘上下/Tab/Enter/Esc 与鼠标点选。
 */
const SLASH_GROUP_KEYS = {
  mode: 'chat.slashGroupMode',
  builtin: 'chat.slashGroupBuiltin',
  custom: 'chat.slashGroupCustom',
  skill: 'chat.slashGroupSkill',
  mcp: 'chat.slashGroupMcp',
  plugin: 'chat.slashGroupPlugin',
} as const;

const CUSTOM_SLASH_SOURCE_KEYS = {
  project: 'chat.slashSourceProject',
  'project-external': 'chat.slashSourceProjectExternal',
  global: 'chat.slashSourceGlobal',
} as const;

const SLASH_TONE_BADGE_KEYS: Readonly<Record<SlashCommandTone, Extract<TranslationKey, `chat.slashCategory${string}`>>> = {
  plan: 'chat.slashCategoryPlan',
  goal: 'chat.slashCategoryGoal',
  builtin: 'chat.slashCategoryBuiltin',
  skill: 'chat.slashCategorySkill',
  mcp: 'chat.slashCategoryMcp',
  plugin: 'chat.slashCategoryPlugin',
  custom: 'chat.slashCategoryCustom',
};

const BUILTIN_SLASH_ICONS: Readonly<Record<string, typeof Terminal | undefined>> = {
  plan: Lightbulb, goal: Target, btw: GitBranch, team: MessageSquareText,
};
const SLASH_GROUP_ICONS = {
  mode: Lightbulb,
  builtin: Terminal,
  custom: FileText,
  skill: Sparkles,
  mcp: Globe,
  plugin: Puzzle,
} as const;

function useComposerMenuNavigation(activeIndex: number, activeId: string | undefined, onHighlight?: (index: number) => void) {
  const list = useRef<HTMLDivElement>(null);
  const pointerPosition = useRef<{ x: number; y: number }>(null);
  const pointerIndex = useRef<number | null>(null);
  useEffect(() => {
    if (pointerIndex.current !== activeIndex) {
      list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
    }
    pointerIndex.current = null;
  }, [activeIndex, activeId]);
  const highlightFromPointer = (event: React.PointerEvent, index: number) => {
    const position = { x: event.clientX, y: event.clientY };
    if (pointerPosition.current?.x === position.x && pointerPosition.current.y === position.y) return;
    pointerPosition.current = position;
    if (index !== activeIndex) {
      pointerIndex.current = index;
      onHighlight?.(index);
    }
  };
  return { list, highlightFromPointer };
}

const BUILTIN_SLASH_DISPLAY: Readonly<Record<string, {
  title: Extract<TranslationKey, `chat.slashTitle${string}`>;
  description?: Extract<TranslationKey, `chat.slashDescription${string}`>;
  argumentHint?: Extract<TranslationKey, `chat.slashArgument${string}`>;
}>> = {
  btw: {
    title: 'chat.slashTitleBtw',
    description: 'chat.slashDescriptionBtw',
    argumentHint: 'chat.slashArgumentBtw',
  },
  plan: {
    title: 'chat.slashTitlePlan',
    description: 'chat.slashDescriptionPlan',
    argumentHint: 'chat.slashArgumentPlan',
  },
  goal: {
    title: 'chat.slashTitleGoal',
    description: 'chat.slashDescriptionGoal',
    argumentHint: 'chat.slashArgumentGoal',
  },
  compact: {
    title: 'chat.slashTitleCompact',
    description: 'chat.slashDescriptionCompact',
    argumentHint: 'chat.slashArgumentCompact',
  },
  team: {
    title: 'chat.slashTitleTeam',
    description: 'chat.slashDescriptionTeam',
    argumentHint: 'chat.slashArgumentTeam',
  },
  ext: {
    title: 'chat.slashTitleExt',
  },
  model: {
    title: 'chat.slashTitleModel',
    description: 'chat.slashDescriptionModel',
    argumentHint: 'chat.slashArgumentModel',
  },
  clear: {
    title: 'chat.slashTitleClear',
    description: 'chat.slashDescriptionClear',
  },
  skills: {
    title: 'chat.slashTitleSkills',
    description: 'chat.slashDescriptionSkills',
  },
  mcp: {
    title: 'chat.slashTitleMcp',
    description: 'chat.slashDescriptionMcp',
  },
  commands: {
    title: 'chat.slashTitleCommands',
    description: 'chat.slashDescriptionCommands',
  },
};

function resolveCompactSlashSummary(
  entry: SlashCommandEntry,
  title: string,
  description: string,
): string {
  const cleanTitle = title.trim();
  if (cleanTitle && cleanTitle.toLowerCase() !== entry.command.toLowerCase()) {
    return cleanTitle;
  }
  return description.replace(/\s+/g, ' ').trim();
}

export const ComposerSlashMenu: React.FC<ComposerSlashMenuProps> = ({
  id,
  groups,
  flatOptions,
  activeIndex,
  onHighlight,
  onSelect,
  onOpenCommandsSettings,
}) => {
  const { t } = useI18n();
  const navigation = useComposerMenuNavigation(activeIndex, flatOptions[activeIndex]?.id, onHighlight);
  if (flatOptions.length === 0) return null;

  const activeEntry = flatOptions[activeIndex] ?? flatOptions[0];
  const activeBuiltin = activeEntry && activeEntry.source === 'builtin' && Object.hasOwn(BUILTIN_SLASH_DISPLAY, activeEntry.command)
    ? BUILTIN_SLASH_DISPLAY[activeEntry.command]
    : undefined;
  const activeArgumentHint = activeEntry
    ? (activeBuiltin?.argumentHint ? t(activeBuiltin.argumentHint) : activeEntry.argumentHint)
    : null;

  let runningIndex = 0;

  return (
    <div
      id={id}
      ref={navigation.list}
      role="listbox"
      aria-label={t('chat.composerSlashMenu')}
      data-state="open"
      className="overlay-anim [--overlay-origin:left_bottom] absolute bottom-full left-0 right-0 mb-1.5 w-full z-[60] rounded-[var(--radius-panel)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[var(--shadow-popover)] overflow-hidden"
    >
      <div className="max-h-[264px] overflow-y-auto thin-scrollbar p-1 space-y-1">
        {groups.map((group) => (
          <div key={group.id} className="space-y-0.5">
            <div className="flex h-[22px] items-center px-2.5 text-[length:var(--fs-count)] font-medium text-[var(--text-muted)]">
              {t(SLASH_GROUP_KEYS[group.id])}
            </div>
            {group.items.map((entry) => {
              const index = runningIndex;
              runningIndex += 1;
              const builtin = entry.source === 'builtin' && Object.hasOwn(BUILTIN_SLASH_DISPLAY, entry.command)
                ? BUILTIN_SLASH_DISPLAY[entry.command]
                : undefined;
              const title = builtin ? t(builtin.title) : entry.title;
              const description = builtin?.description ? t(builtin.description) : entry.description;
              const summary = resolveCompactSlashSummary(entry, title, description);
              const tone = resolveSlashCommandTone(entry);
              const active = index === activeIndex;
              const Icon = builtin && Object.hasOwn(BUILTIN_SLASH_ICONS, entry.command)
                ? BUILTIN_SLASH_ICONS[entry.command] ?? Terminal
                : SLASH_GROUP_ICONS[group.id];
              const customSource = tone === 'custom' && (entry.source === 'project' || entry.source === 'project-external' || entry.source === 'global')
                ? CUSTOM_SLASH_SOURCE_KEYS[entry.source]
                : null;
              const categoryLabel = customSource ? t(customSource) : t(SLASH_TONE_BADGE_KEYS[tone]);
              const baseCls =
                'w-full h-[34px] text-left flex items-center gap-2 px-2.5 py-0 rounded-[var(--radius-control)] cursor-pointer border-0 transition-[background-color,color] duration-[var(--duration-micro)]';
              const stateCls = active
                ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'bg-transparent text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';

              return (
                <button
                  id={id ? `${id}-${index}` : undefined}
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-slash-tone={tone}
                  onPointerMove={(event) => navigation.highlightFromPointer(event, index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelect(entry, 'click')}
                  className={`slash-tone-${tone} ${baseCls} ${stateCls}`}
                >
                  <Icon className="icon-14 shrink-0 text-[var(--slash-ink)]" aria-hidden="true" />
                  <span className="min-w-0 max-w-[56%] truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)] font-medium text-[var(--slash-ink)]">
                    /{entry.command}
                  </span>
                  {summary ? (
                    <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                      {summary}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1" />
                  )}
                  <span className="slash-category-pill shrink-0 rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[length:var(--fs-count)] leading-none">
                    {categoryLabel}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <div className="flex h-[30px] items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5">
        {activeEntry && activeArgumentHint ? (
          <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
            /{activeEntry.command} {activeArgumentHint}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {t('chat.composerSlashKeys')}
          </span>
        )}
        <button
          type="button"
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => onOpenCommandsSettings?.()}
          className="inline-flex items-center gap-1 shrink-0 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[length:var(--fs-xs)] font-medium text-[var(--accent)] hover:bg-[var(--bg-hover)] bg-transparent border-0 cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
        >
          <Settings2 className="icon-12" aria-hidden="true" />
          <span>{t('chat.composerManageCommands')}</span>
        </button>
      </div>
    </div>
  );
};

export interface ComposerMentionMenuProps {
  id?: string;
  options: readonly ComposerMentionOption[];
  activeIndex: number;
  onHighlight?: (index: number) => void;
  onSelect: (option: ComposerMentionOption) => void;
}

/**
 * 输入台 `@` 显式选单：按文件、资源、子智能体分组。
 * 纯语义令牌实现，支持键盘与鼠标操作。
 */
function mentionGroup(kind: ComposerMentionOption['kind']) {
  if (kind === 'file' || kind === 'folder') return 'chat.mentionGroupFiles';
  return kind === 'mcp_resource' ? 'chat.mentionGroupMcpResources' : 'chat.mentionGroupSubagents';
}

export const ComposerMentionMenu: React.FC<ComposerMentionMenuProps> = ({
  id,
  options,
  activeIndex,
  onHighlight,
  onSelect,
}) => {
  const { t } = useI18n();
  const navigation = useComposerMenuNavigation(activeIndex, options[activeIndex]?.id, onHighlight);
  if (options.length === 0) return null;
  return (
    <div
      id={id}
      ref={navigation.list}
      role="listbox"
      aria-label={t('chat.composerMentionMenu')}
      data-state="open"
      className="overlay-anim [--overlay-origin:left_bottom] absolute bottom-full left-0 mb-3 w-full max-w-[420px] z-[60] rounded-[var(--radius-panel)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[var(--shadow-popover)] overflow-hidden"
    >
      <div className="max-h-[264px] overflow-y-auto thin-scrollbar p-1 space-y-0.5">
      {options.map((option, index) => {
        const active = index === activeIndex;
        const optionId = id ? `${id}-${index}` : undefined;
        const baseCls =
          'w-full h-[34px] text-left flex items-center justify-between gap-2 px-2.5 py-0 rounded-[var(--radius-control)] cursor-pointer border-0 transition-[background-color,color] duration-[var(--duration-micro)]';
        const stateCls = active
          ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]'
          : 'bg-transparent text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';

        if (option.kind === 'file' || option.kind === 'folder' || option.kind === 'mcp_resource') {
          return (
            <button
              id={optionId}
              key={option.id}
              type="button"
              role="option"
              aria-selected={active}
              onPointerMove={(event) => navigation.highlightFromPointer(event, index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(option)}
              className={`${baseCls} ${stateCls}`}
            >
              <span className="truncate text-[length:var(--fs-sm)]">{option.label}</span>
              {option.description && option.description !== option.label ? (
                <span className="flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">{option.description}</span>
              ) : (
                <span className="flex-1" />
              )}
              <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                {option.kind === 'file' ? t('chat.mentionFileBadge') :
                  option.kind === 'folder' ? t('chat.mentionFolderBadge') : t('chat.mentionMcpBadge')}
              </span>
            </button>
          );
        }

        if (option.kind === 'profile') {
          return (
            <button
              id={optionId}
              key={option.id}
              type="button"
              role="option"
              aria-selected={active}
              onPointerMove={(event) => navigation.highlightFromPointer(event, index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(option)}
              className={`${baseCls} ${stateCls}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
                  {option.name}
                </span>
                <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  @{option.slug}
                </span>
                {option.description ? (
                  <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                    {option.description}
                  </span>
                ) : null}
              </div>
              <span className="shrink-0 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] leading-none text-[var(--text-secondary)]">
                {option.scope === 'project' ? t('chat.composerProjectScope') : t('chat.composerGlobalScope')}
              </span>
            </button>
          );
        }

        if (option.kind === 'ephemeral') {
          return (
            <button
              id={optionId}
              key={option.id}
              type="button"
              role="option"
              aria-selected={active}
              onPointerMove={(event) => navigation.highlightFromPointer(event, index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(option)}
              className={`${baseCls} ${stateCls}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] shrink-0">
                  {t('chat.slashMentionTemporary')}
                </span>
                <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {t('chat.slashMentionTemporaryDetail')}
                </span>
              </div>
              <span className="shrink-0 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] leading-none text-[var(--text-muted)]">
                {t('chat.composerTemporary')}
              </span>
            </button>
          );
        }

        return (
          <div key={option.id} className="mt-1 border-t border-[var(--border-hairline)] pt-1">
            <button
              id={optionId}
              type="button"
              role="option"
              aria-selected={active}
              onPointerMove={(event) => navigation.highlightFromPointer(event, index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(option)}
              className={`${baseCls} ${stateCls}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[length:var(--fs-sm)] font-medium text-[var(--accent)]">
                <Plus className="icon-14 shrink-0" aria-hidden="true" />
                <span className="truncate">{t('chat.slashMentionCreate')}</span>
              </div>
            </button>
          </div>
        );
      }).flatMap((button, index) => {
        const group = mentionGroup(options[index]!.kind);
        if (index && group === mentionGroup(options[index - 1]!.kind)) return [button];
        return [
          <div key={group} role="presentation" className="px-2.5 py-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t(group)}
          </div>,
          button,
        ];
      })}
      </div>
    </div>
  );
};

export const Composer = React.forwardRef<ComposerHandle, ComposerProps>(function Composer({
  draft,
  onDraftChange,
  onSend,
  onSendAttachments,
  onStop,
  isRunning = false,
  disabled = false,
  permissionMode,
  onPermissionModeChange,
  permissionLocked = false,
  allowReadOnlyPermission = false,
  providers,
  modelMetadata,
  selectedProviderId,
  selectedModelId,
  onSelectModel,
  routePicker,
  orchestratorPicker,
  reasoningEffort,
  onReasoningEffortChange,
  reasoningSliderEffect,
  reducedMotion,
  onOpenProviderSettings,
  onOpenUsage,
  placeholder,
  ariaLabel,
  textareaRef: externalRef,
  sessionId = null,
  pathGrants,
  workspaceRoot = null,
  workMode = 'chat',
  onWorkModeChange,
  goalContinuationEnabled,
  onGoalContinuationEnabledChange,
  goal = null,
  todoScratchpad,
  todos,
  hasPendingPlanApproval = false,
  planExitDisabled = false,
  onClearGoal,
  onToggleGoalContinuation,
  queuedMessages = [],
  onRemoveQueuedMessage,
  onReclaimQueuedMessage,
  onSendQueuedNow,
  queuePaused = null,
  onResumeQueue,
  onOpenSkills,
  onOpenMcp,
  subagentProfiles = EMPTY_SUBAGENT_PROFILES,
  onOpenSubagentsSettings,
  slashCommands = EMPTY_SLASH_COMMANDS,
  onExecuteSlashAction,
  sendDisabled = false,
  shouldBlockSend,
  sessionStatus,
  turnCount,
  latestTurn,
  hasExplicitActionBar,
  vaultRequest,
  railSubagentRuns,
  railController,
  fileChanges,
  messages,
  usedSkills,
  approvalAudits,
  teamMembers = 0,
  subagentRuns = 0,
  pendingApprovals = 0,
  backgroundTasks, onLoadBackgroundTaskTail,
  teamPanel = null,
  teamFooter = null,
  onOpenFileDiff,
  onOpenAttachment,
  onOpenCommandsSettings,
  collaboration,
  plugins,
  onAskAi,
  onOpenWorkspaceFile,
  annotations: annotationsProp,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onClearAnnotations,
  onAttachmentsCountChange,
  onAttachmentPathsChange,
  draftAttachments,
  onDraftAttachmentsChange,
}, ref) {
  const { locale, t } = useI18n();
  const [collaborationKind, setCollaborationKind] = useState<'subagent' | 'team' | null>(null);
  const hasCollaboration = Boolean(collaboration);
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const _textareaRef = externalRef ?? internalRef;
  // 输入法组合态由就地渲染编辑器自己监听，Enter 判断直接读原生事件的
  // isComposing；这里不再维护独立标记（曾因没人重置它导致 Enter 永远发不出去）。
  /** 就地渲染编辑器的聚焦/清空/局部替换句柄（发送受理后立即清正文并聚焦，U-09）。 */
  const inlineFocusRef = useRef<{
    focus: () => void;
    clear: () => void;
    replaceRange?: (from: number, to: number, text: string) => void;
    insertQuoteChip?: (quote: QuoteChipInput) => void;
  } | null>(null);

  const decodedDraft = useMemo(() => decodeComposerDraft(draft), [draft]);
  const bodyDraft = decodedDraft.text;
  const [localTopLongTexts, setLocalTopLongTexts] = useState<TopLongTextItem[]>(
    () => decodedDraft.topLongTexts,
  );
  const [localAnnotations, setLocalAnnotations] = useState<AnnotationChipItem[]>(
    () => decodedDraft.annotations,
  );
  const [annotationsPopoverOpen, setAnnotationsPopoverOpen] = useState(false);

  const activeTopLongTexts =
    decodedDraft.topLongTexts.length > 0 ? decodedDraft.topLongTexts : localTopLongTexts;
  const activeAnnotations =
    annotationsProp ??
    (decodedDraft.annotations.length > 0 ? decodedDraft.annotations : localAnnotations);
  const hasAnnotations = activeAnnotations.length > 0;

  useEffect(() => {
    setAnnotationsPopoverOpen(false);
  }, [sessionId, hasAnnotations]);

  const bodyDraftRef = useRef(bodyDraft);
  bodyDraftRef.current = bodyDraft;
  /** 一旦输入台自己发过结构化草稿，就以输入台现状为准，不再回退到 props 里的旧结构。 */
  const structuredDraftDirtyRef = useRef(false);
  const topLongTextsRef = useRef(activeTopLongTexts);
  topLongTextsRef.current = activeTopLongTexts;
  const annotationsRef = useRef(activeAnnotations);
  annotationsRef.current = activeAnnotations;

  useEffect(() => {
    setLocalTopLongTexts(decodedDraft.topLongTexts);
    if (annotationsProp === undefined) {
      setLocalAnnotations(decodedDraft.annotations);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!draft) {
      setLocalTopLongTexts([]);
      if (annotationsProp === undefined) {
        setLocalAnnotations([]);
      }
      return;
    }
    if (decodedDraft.topLongTexts.length > 0) {
      setLocalTopLongTexts(decodedDraft.topLongTexts);
    }
    if (annotationsProp === undefined && decodedDraft.annotations.length > 0) {
      setLocalAnnotations(decodedDraft.annotations);
    }
  }, [draft, decodedDraft, annotationsProp]);

  const emitStructuredDraft = useCallback(
    (
      nextBody: string,
      nextAnnotations: readonly AnnotationChipItem[] = annotationsRef.current,
      nextTopLongTexts: readonly TopLongTextItem[] = topLongTextsRef.current,
    ) => {
      bodyDraftRef.current = nextBody;
      topLongTextsRef.current = [...nextTopLongTexts];
      annotationsRef.current = [...nextAnnotations];
      structuredDraftDirtyRef.current = true;
      onDraftChange(
        encodeComposerDraft({
          text: nextBody,
          annotations: nextAnnotations,
          topLongTexts: nextTopLongTexts,
        }),
      );
    },
    [onDraftChange],
  );

  const broadcastAnnotationsSync = useCallback(
    (next: AnnotationChipItem[], source: 'composer' | 'timeline' = 'composer') => {
      if (typeof window === 'undefined') return;
      window.dispatchEvent(
        new CustomEvent('jsll:annotations-sync', {
          detail: { sessionId, annotations: next, source },
        }),
      );
    },
    [sessionId],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onQuoteEvent = (event: Event) => {
      const custom = event as CustomEvent<{
        sessionId?: string | null;
        sourceMessageId?: string | null;
        excerpt?: string;
      }>;
      const detail = custom.detail;
      if (!detail || !detail.excerpt) return;
      if (detail.sessionId && sessionId && detail.sessionId !== sessionId) return;
      event.preventDefault();
      if (inlineFocusRef.current?.insertQuoteChip) {
        inlineFocusRef.current.insertQuoteChip({
          sourceMessageId: detail.sourceMessageId ?? null,
          excerpt: detail.excerpt,
        });
      } else {
        const chipStr = encodeQuoteChip({
          sourceMessageId: detail.sourceMessageId ?? null,
          excerpt: detail.excerpt,
        });
        const currentBody = bodyDraftRef.current;
        const nextBody = currentBody.trim() ? `${currentBody} ${chipStr}` : chipStr;
        emitStructuredDraft(nextBody);
        window.requestAnimationFrame(() => inlineFocusRef.current?.focus());
      }
    };
    const onAnnotationsSync = (event: Event) => {
      const detail = (event as CustomEvent<{
        sessionId?: string | null;
        annotations?: AnnotationChipItem[];
        source?: 'composer' | 'timeline';
      }>).detail;
      if (!detail || (detail.sessionId ?? null) !== (sessionId ?? null)) return;
      // U02：忽略自己发出的同步广播，避免 clearForSubmit 后被旧闭包回写成非空草稿。
      if (detail.source === 'composer') return;
      if (Array.isArray(detail.annotations)) {
        setLocalAnnotations(detail.annotations);
        emitStructuredDraft(
          bodyDraftRef.current,
          detail.annotations,
          topLongTextsRef.current,
        );
      }
    };
    window.addEventListener('jsll:composer-quote', onQuoteEvent);
    window.addEventListener('jsll:annotations-sync', onAnnotationsSync);
    return () => {
      window.removeEventListener('jsll:composer-quote', onQuoteEvent);
      window.removeEventListener('jsll:annotations-sync', onAnnotationsSync);
    };
  }, [sessionId, emitStructuredDraft]);
  /** 选区读取（润色只润选中的片段）。 */
  const inlineSelectionRef = useRef<{
    text: string;
    start: number;
    end: number;
    replace: (text: string, range?: { start: number; end: number }) => void;
    liveText: () => string;
    getSelection?: () => { text: string; start: number; end: number } | null;
    isCaretAtEnd?: () => boolean;
  } | null>(null);
  const [handbackGlow, setHandbackGlow] = useState(false);
  const handbackTimer = useRef<number | undefined>(undefined);
  const flashHandback = useCallback(() => {
    window.clearTimeout(handbackTimer.current);
    setHandbackGlow(true);
    handbackTimer.current = window.setTimeout(() => setHandbackGlow(false), 1600);
    inlineFocusRef.current?.focus();
  }, []);
  useEffect(() => {
    const receiveHandback = (event: Event) => {
      const { detail } = event as CustomEvent<{ sessionId: string; text?: string }>;
      if (!sessionId || detail?.sessionId !== sessionId) return;
      if (detail.text) {
        const current = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current;
        const suffix = `\n\n${detail.text}`;
        if (current !== detail.text && !current.endsWith(suffix)) {
          emitStructuredDraft(current.trim() ? current + suffix : detail.text);
        }
      }
      flashHandback();
    };
    window.addEventListener('jsll:composer-handback', receiveHandback);
    return () => window.removeEventListener('jsll:composer-handback', receiveHandback);
  }, [sessionId, emitStructuredDraft, flashHandback]);
  useEffect(() => () => window.clearTimeout(handbackTimer.current), [sessionId]);
  const [typing, setTyping] = useState(false);
  const typingTimer = useRef<number | undefined>(undefined);
  const updateTyping = (next: string) => {
    window.clearTimeout(typingTimer.current);
    setTyping(next.trim().length > 0);
    if (next.trim()) typingTimer.current = window.setTimeout(() => setTyping(false), 900);
  };
  useEffect(() => () => window.clearTimeout(typingTimer.current), []);
  useEffect(() => { if (!bodyDraft.trim()) setTyping(false); }, [bodyDraft]);

  const [sending, setSending] = useState(false);
  const [queueing, setQueueing] = useState(false);

  // ---- `/` 斜杠命令浮层与受控模型选择器 ----
  const [slashRange, setSlashRange] = useState<SlashTriggerRange | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelPickerInitialQuery, setModelPickerInitialQuery] = useState<string | undefined>(undefined);

  const chatSlashCommands = useMemo(() => slashCommands.filter(isChatSlashCommand), [slashCommands]);
  const inlineSlashCommands = useMemo(() => buildSlashCommandToneMap(chatSlashCommands), [chatSlashCommands]);
  const slashMenu = useMemo(() => {
    if (!slashRange) return { groups: [], flatOptions: [] };
    return buildSlashCommandMenu(chatSlashCommands, slashRange.query);
  }, [slashRange, chatSlashCommands]);
  const safeSlashIndex =
    slashMenu.flatOptions.length > 0 && slashIndex < slashMenu.flatOptions.length ? slashIndex : 0;

  const handleSlashCommandChange = useCallback((nextRange: SlashTriggerRange | null) => {
    setSlashRange(nextRange);
    setSlashIndex(0);
  }, []);

  const isPlanActive = workMode === 'plan';
  const isGoalActive = isComposerGoalActive({ workMode, goal, goalContinuationEnabled });
  const dashboardMode = resolveComposerModeDashboardState({ workMode, goal, goalContinuationEnabled });

  const executeSlashActionInComposer = useCallback(
    async (actionId: BuiltinCommandActionId, args: string) => {
      if (actionId === 'open_model_picker') {
        setModelPickerInitialQuery(args);
        setModelPickerOpen(true);
        return;
      }
      if (actionId === 'open_team') {
        const handled = await onExecuteSlashAction?.('open_team', args);
        if (handled !== true) {
          setCollaborationKind('team');
        }
        return;
      }
      if (actionId === 'open_commands') {
        if (onExecuteSlashAction) {
          await onExecuteSlashAction('open_commands', args);
        } else {
          onOpenCommandsSettings?.();
        }
        return;
      }
      await onExecuteSlashAction?.(actionId, args);
    },
    [onExecuteSlashAction, onOpenCommandsSettings],
  );

  const selectSlashOption = useCallback(
    (entry: SlashCommandEntry, triggerKey: 'enter' | 'tab' | 'click') => {
      const range = slashRange;
      setSlashRange(null);
      setSlashIndex(0);
      const { insertText } = resolveSlashSelectBehavior(entry, triggerKey);
      if (range && inlineFocusRef.current?.replaceRange) {
        inlineFocusRef.current.replaceRange(range.from, range.to, insertText);
        inlineFocusRef.current.focus();
      } else {
        onDraftChange(insertText);
      }
    },
    [slashRange, onDraftChange],
  );

  // ---- `@` 显式选单 ----
  const [mentionRange, setMentionRange] = useState<AtMentionRange | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionOpen = mentionRange !== null;
  const [extras, setExtras] = useState<MentionExtras>({});
  useEffect(() => {
    if (!mentionOpen) return;
    let current = true;
    setExtras({});
    const bridge = getBridgeOrNull();
    if (sessionId) {
      void Promise.resolve().then(() => bridge?.workbenchReadTree?.({ sessionId, maxDepth: 4 })).then((tree) => {
        if (!current || !tree) return;
        const files = flattenFileTreeForMention(tree, workspaceRoot);
        setExtras((prev) => ({ ...prev, files }));
      }).catch(() => {});
    }
    void Promise.resolve().then(() => bridge?.mcpListResources?.(workspaceRoot)).then((resources) => {
      if (current && resources) setExtras((prev) => ({ ...prev, resources }));
    }).catch(() => {});
    return () => { current = false; };
  }, [mentionOpen, sessionId, workspaceRoot]);
  const mentionOptions = useMemo(() => {
    if (!mentionRange) return [];
    return buildComposerMentionOptions(subagentProfiles, mentionRange.query, extras);
  }, [mentionRange, subagentProfiles, extras]);
  const safeMentionIndex = mentionOptions.length > 0 && mentionIndex < mentionOptions.length ? mentionIndex : 0;
  const suggestionsId = React.useId();
  const suggestionListId = slashMenu.flatOptions.length > 0 ? `${suggestionsId}-slash` :
    mentionOptions.length > 0 ? `${suggestionsId}-mention` : undefined;
  const suggestionActiveId = suggestionListId
    ? `${suggestionListId}-${slashMenu.flatOptions.length > 0 ? safeSlashIndex : safeMentionIndex}` : undefined;

  const handleAtMentionChange = useCallback((nextRange: AtMentionRange | null) => {
    setMentionRange(nextRange);
    setMentionIndex(0);
  }, []);

  const selectMentionOption = useCallback(
    (option: ComposerMentionOption) => {
      const range = mentionRange;
      setMentionRange(null);
      setMentionIndex(0);
      if (option.kind === 'create') {
        if (range && inlineFocusRef.current?.replaceRange) {
          inlineFocusRef.current.replaceRange(range.from, range.to, '');
        }
        onOpenSubagentsSettings?.();
        return;
      }
      if (range && inlineFocusRef.current?.replaceRange) {
        inlineFocusRef.current.replaceRange(range.from, range.to, option.insertText);
        inlineFocusRef.current.focus();
      } else {
        const suffix = draft && !draft.endsWith(' ') && !draft.endsWith('\n') ? ' ' : '';
        onDraftChange(`${draft}${suffix}${option.insertText}`);
      }
    },
    [mentionRange, onOpenSubagentsSettings, draft, onDraftChange],
  );
  const mountedRef = useRef(true);
  const attachmentEpochRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attachmentEpochRef.current += 1;
    };
  }, []);
  const turnStartedDuringSendRef = useRef(false);
  useEffect(() => {
    if (isRunning && sending) {
      turnStartedDuringSendRef.current = true;
    }
  }, [isRunning, sending]);

  // ---- 附件 ----
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [reclaimingDraft, setReclaimingDraft] = useState(false);
  const reclaimingDraftRef = useRef(false);
  const hydratedDraftAttachmentsRef = useRef(false);
  const shouldSaveDraftAttachmentsRef = useRef(false);
  const instanceTokenRef = useRef<object>({});
  const submittingRef = useRef(false);
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  const attachmentRevisionRef = useRef(0);
  const onAttachmentPathsChangeRef = useRef(onAttachmentPathsChange);
  onAttachmentPathsChangeRef.current = onAttachmentPathsChange;
  const onDraftAttachmentsChangeRef = useRef(onDraftAttachmentsChange);
  onDraftAttachmentsChangeRef.current = onDraftAttachmentsChange;
  const attachmentWriteRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const pendingAttachmentDraftRef = useRef<{ draft: AttachmentInput[]; save: ComposerProps['onDraftAttachmentsChange'] } | null>(null);
  const persistAttachmentDraft = useCallback((draft: AttachmentInput[], save = onDraftAttachmentsChangeRef.current) => {
    const pending = { draft, save };
    pendingAttachmentDraftRef.current = pending;
    const write = attachmentWriteRef.current.then(() => save?.(draft))
      .then(result => result !== false, () => false);
    attachmentWriteRef.current = write;
    void write.then(saved => {
      if (saved && pendingAttachmentDraftRef.current === pending) pendingAttachmentDraftRef.current = null;
    });
    return write;
  }, []);
  const updateAttachments = useCallback(
    (
      updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[]),
      save = true,
    ) => {
      if (!mountedRef.current) {
        return;
      }
      const next =
        typeof updater === 'function' ? updater(attachmentsRef.current) : updater;
      if (next === attachmentsRef.current) {
        return;
      }
      attachmentsRef.current = next;
      attachmentRevisionRef.current += 1;
      setAttachments(next);
      onAttachmentPathsChangeRef.current?.(next.map((item) => item.path).filter(Boolean));
      if (save && shouldSaveDraftAttachmentsRef.current) {
        void persistAttachmentDraft(next.filter((item) => item.path).map((item) => item.draftReference ?? {
          path: item.path,
          kind: item.kind,
          name: item.name,
          sha256: item.attachment?.sha256,
        }));
      }
    },
    [persistAttachmentDraft],
  );
  useEffect(() => {
    onAttachmentsCountChange?.(attachments.length);
  }, [attachments.length, onAttachmentsCountChange]);
  const [attachmentError, setAttachmentError] = useState<ComposerFeedback | null>(null);
  /** 非阻断提示（如模型未声明图片能力）：与错误分开配色，避免把「可能失败」说成「已经失败」。 */
  const [attachmentWarning, setAttachmentWarning] = useState<ComposerFeedback | null>(null);
  const attachmentScopeRef = useRef({ sessionId, workspaceRoot });
  useEffect(() => {
    const prev = attachmentScopeRef.current;
    if (prev.sessionId === sessionId && prev.workspaceRoot === workspaceRoot) return;
    attachmentScopeRef.current = { sessionId, workspaceRoot };
    attachmentEpochRef.current += 1;
    if (prev.sessionId !== sessionId) {
      // 已排队的写入保留原保存函数，新会话从自己的草稿重新载入。
      pendingAttachmentDraftRef.current = null;
      hydratedDraftAttachmentsRef.current = false;
      shouldSaveDraftAttachmentsRef.current = false;
      if (attachmentsRef.current.length) updateAttachments([], false);
    }
    setAttachmentError(null);
    setAttachmentWarning(null);
  }, [sessionId, workspaceRoot, updateAttachments]);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);

  // ---- 编辑 / 预览 ----

  // ---- 润色 ----
  const [polish, setPolish] = useState<PolishUiState>({ kind: 'idle' });
  const polishSource = useRef<{ draft: string; body: string; revision: number } | null>(null);
  const documentRevision = useRef(0);
  const [polishRange, setPolishRange] = useState<{ start: number; end: number } | null>(null);
  const polishRequestIdRef = useRef<string | null>(null);

  // ---- 长文本只读预览弹窗（> 1000 行胶囊点击时打开，UX-11） ----
  const [longTextPreview, setLongTextPreview] = useState<LongTextChipData | null>(null);
  const [longTextCopyState, setLongTextCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const longTextCopyTimerRef = useRef<number | null>(null);
  const longTextCopyRequestRef = useRef(0);
  const resetLongTextCopy = () => {
    longTextCopyRequestRef.current += 1;
    if (longTextCopyTimerRef.current !== null) {
      window.clearTimeout(longTextCopyTimerRef.current);
      longTextCopyTimerRef.current = null;
    }
    setLongTextCopyState('idle');
  };
  useEffect(
    () => () => {
      longTextCopyRequestRef.current += 1;
      if (longTextCopyTimerRef.current !== null) {
        window.clearTimeout(longTextCopyTimerRef.current);
      }
    },
    [],
  );

  // 切换会话或卸载时自动中止在途润色请求并复位状态，防止结果串台覆盖其他会话草稿（UX-17）。
  useEffect(() => {
    const prevReqId = polishRequestIdRef.current;
    polishRequestIdRef.current = null;
    if (prevReqId) {
      void requestCancelPolish(prevReqId);
    }
    setPolish({ kind: 'idle' });
    setPolishRange(null);
    return () => {
      const activeReqId = polishRequestIdRef.current;
      polishRequestIdRef.current = null;
      if (activeReqId) {
        void requestCancelPolish(activeReqId);
      }
    };
  }, [sessionId]);

  // ---- 语音 ----
  const [sendingQueuedId, setSendingQueuedId] = useState<string | null>(null);
  const immediateSendInFlight = useRef(false);
  const handleSendQueuedNow = async (messageId: string) => {
    if (!onSendQueuedNow || immediateSendInFlight.current) return;
    immediateSendInFlight.current = true;
    setSendingQueuedId(messageId);
    try {
      await onSendQueuedNow(messageId);
    } finally {
      immediateSendInFlight.current = false;
      setSendingQueuedId(null);
    }
  };
  const voiceButtonRef = useRef<HTMLButtonElement>(null);
  const voicePluginActive = useMemo(
    () =>
      (plugins ?? []).some(
        (p) => p.manifest.id === 'voice-input' && p.enabled && !p.loadError && p.trustState !== 'revoked',
      ),
    [plugins],
  );
  const [voiceNoticeOpen, setVoiceNoticeOpen] = useState(false);
  useEffect(() => {
    if (!voicePluginActive) setVoiceNoticeOpen(false);
  }, [voicePluginActive]);

  const requestPermissionMode = (mode: PermissionMode) => {
    onPermissionModeChange(mode);
  };

  const activeProvider = useMemo(
    () =>
      providers.find((p) => p.id === selectedProviderId) ??
      providers.find((p) => p.hasApiKey) ??
      providers[0] ??
      null,
    [providers, selectedProviderId],
  );

  const activeModelId = selectedModelId ?? activeProvider?.defaultModelId ?? null;

  const activeModelMeta = useMemo(() => {
    if (!activeModelId) return null;
    return (
      modelMetadata.find(
        (m) =>
          m.modelId === activeModelId &&
          (!activeProvider || m.providerId === activeProvider.id),
      ) ?? null
    );
  }, [modelMetadata, activeModelId, activeProvider]);

  // 公开参考数据随包懒加载：只用于档位推荐，失败时静默回退到端点元数据。
  const [modelReference, setModelReference] = useState<ModelReference | null>(null);
  useEffect(() => {
    let alive = true;
    loadReference()
      .then((ref) => {
        if (alive) setModelReference(ref);
      })
      .catch(() => {
        // 参考数据不可用时回退端点元数据，不阻断输入。
      });
    return () => {
      alive = false;
    };
  }, []);

  const supportedEfforts = useMemo(
    () =>
      resolveSupportedEfforts({
        provider: activeProvider,
        modelId: activeModelId,
        reference: modelReference,
        meta: activeModelMeta,
      }),
    [activeProvider, activeModelId, modelReference, activeModelMeta],
  );

  const defaultEffort = useMemo(
    () => resolveDefaultEffort(activeModelMeta, supportedEfforts),
    [activeModelMeta, supportedEfforts],
  );

  // 选中档位跌出生效列表（如覆盖变更）时回退默认，与发送闸门保持一致。
  const effectiveEffortLabel =
    reasoningEffort && supportedEfforts?.includes(reasoningEffort)
      ? reasoningEffort
      : defaultEffort;

  // ---- 附件操作 ----

  type FileReceipt =
    | { state: 'added' }
    | { state: 'duplicate' }
    | { state: 'fallback'; path: string; reason: 'too_large' | 'unsupported_binary' }
    | { state: 'rejected'; message: ComposerFeedback | null };

  const addPaths = useCallback(
    async (
      paths: readonly string[],
      replaceLocalId?: string,
      semanticMeta?: { semanticLabel?: string | null; semanticTags?: string[] },
      recovered?: ReadonlyMap<string, AttachmentInput>,
      droppedVideos?: ReadonlyMap<string, File>,
      pickedMediaUrls?: Record<string, string>,
      report?: (receipt: FileReceipt) => void,
      deferSave = false,
    ): Promise<boolean> => {
      const startEpoch = attachmentEpochRef.current;
      if (!mountedRef.current || (reclaimingDraftRef.current && !recovered)) {
        return false;
      }
      // 草稿态（新会话页）没有 sessionId：按工作区走同一套路径守卫预检（U-07），
      // 不再直接拒绝——那正是「贴张截图让 Agent 看」被堵死的原因。
      if (!sessionId && !workspaceRoot) {
        setAttachmentError({ resolve: () => t('chat.composerWorkspaceRequired') });
        return false;
      }
      if (!report) setAttachmentError(null);
      const currentAttachments = attachmentsRef.current;
      const seenPaths = new Set(currentAttachments.map((a) => a.path.toLowerCase()));
      const fresh: string[] = [];
      for (const rawPath of paths) {
        const trimmed = rawPath.trim();
        if (!trimmed) continue;
        if (replaceLocalId) {
          fresh.push(trimmed);
          break;
        }
        const key = trimmed.toLowerCase();
        if (seenPaths.has(key)) continue;
        seenPaths.add(key);
        fresh.push(trimmed);
      }
      if (fresh.length === 0) {
        return true;
      }
      if (!replaceLocalId && currentAttachments.length + fresh.length > COMPOSER_ATTACHMENT_MAX) {
        setAttachmentError({ resolve: () => t('chat.composerAttachmentLimit', { count: COMPOSER_ATTACHMENT_MAX }) });
        return false;
      }

      const pendingEntries: ComposerAttachment[] = fresh.map((filePath, idx) => {
        const localId = replaceLocalId && idx === 0 ? replaceLocalId : createLocalId();
        const name = filePath.replace(/\\/g, '/').split('/').at(-1) ?? filePath;
        const kind = guessAttachmentKind(name);
        return {
          localId,
          path: filePath,
          name,
          kind,
          state: 'checking',
          attachment: null,
          previewDataUrl: null,
          message: null,
          draftReference: recovered?.get(filePath),
          ...(semanticMeta?.semanticLabel ? { semanticLabel: semanticMeta.semanticLabel } : {}),
          ...(semanticMeta?.semanticTags?.length ? { semanticTags: semanticMeta.semanticTags } : {}),
        };
      });

      updateAttachments((prev) =>
        replaceLocalId
          ? prev.map((item) => (item.localId === replaceLocalId ? pendingEntries[0]! : item))
          : [...prev, ...pendingEntries],
        !recovered && !deferSave,
      );

      const fallbackSummary: Array<{ name: string; reason: 'too_large' | 'unsupported_binary' }> = [];
      let runningBody = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current ?? '';
      const pendingIds = new Set(pendingEntries.map((item) => item.localId));
      const removePendingPlaceholders = () => {
        updateAttachments(
          (prev) => prev.some((item) => pendingIds.has(item.localId))
            ? prev.filter((item) => !pendingIds.has(item.localId))
            : prev,
          false,
        );
      };

      for (const pending of pendingEntries) {
        if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
          removePendingPlaceholders();
          return false;
        }
        if (!attachmentsRef.current.some((item) => item.localId === pending.localId)) {
          continue;
        }

        let result: Awaited<ReturnType<typeof inspectAttachment>>;
        try {
          result = await inspectAttachment({
            sessionId,
            workspaceRoot: workspaceRoot ?? '',
            path: pending.path,
          });
        } catch (error) {
          result = {
            state: 'rejected',
            attachment: null,
            message: error instanceof Error ? error.message : String(error),
          };
        }
        if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
          removePendingPlaceholders();
          return false;
        }

        if (!attachmentsRef.current.some((item) => item.localId === pending.localId)) {
          continue;
        }
        let fallbackReason: 'too_large' | 'unsupported_binary' | null = null;
        let fallbackPath: string | null = null;
        if (!recovered) {
          if (
            result.state === 'rejected' &&
            (result.fallbackReason === 'too_large' || result.fallbackReason === 'unsupported_binary') &&
            result.fallbackPath
          ) {
            fallbackReason = result.fallbackReason;
            fallbackPath = result.fallbackPath;
          } else if (result.state === 'ok' && result.attachment) {
            const otherValidBytes = attachmentsRef.current.reduce(
              (sum, item) =>
                item.localId !== pending.localId && item.state === 'ok' && item.attachment
                  ? sum + item.attachment.sizeBytes
                  : sum,
              0,
            );
            if (otherValidBytes + result.attachment.sizeBytes > COMPOSER_ATTACHMENT_MAX_TOTAL_BYTES) {
              fallbackReason = 'too_large';
              fallbackPath = result.attachment.path;
            }
          }
        }
        if (fallbackReason && fallbackPath) {
          updateAttachments(
            (prev) => prev.filter((item) => item.localId !== pending.localId),
            !deferSave,
          );
          if (report) {
            report({ state: 'fallback', path: fallbackPath, reason: fallbackReason });
            continue;
          }
          runningBody = appendFilePathToDraft(runningBody, fallbackPath);
          emitStructuredDraft(runningBody);
          window.requestAnimationFrame(() => inlineFocusRef.current?.focus());
          fallbackSummary.push({ name: pending.name, reason: fallbackReason });
          continue;
        }

        const previewDataUrl = result.state === 'ok' && result.attachment?.kind === 'image' && result.imageDataUrl
          ? await makeImageThumbnail(result.imageDataUrl)
          : null;
        if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
          removePendingPlaceholders();
          return false;
        }
        if (!attachmentsRef.current.some((item) => item.localId === pending.localId)) {
          continue;
        }
        if (report && (result.state !== 'ok' || !result.attachment)) {
          updateAttachments((prev) => prev.filter((item) => item.localId !== pending.localId), !deferSave);
          report({ state: 'rejected', message: result.message });
          continue;
        }
        const resolvedPath = result.attachment?.path;
        const duplicateEntry =
          resolvedPath &&
          attachmentsRef.current.find(
            (item) =>
              item.localId !== pending.localId &&
              item.path.toLowerCase() === resolvedPath!.toLowerCase(),
          );
        if (duplicateEntry && !pending.draftReference) {
          updateAttachments((prev) => prev.filter((item) => item.localId !== pending.localId), !recovered && !deferSave);
          report?.(duplicateEntry.state === 'ok' && duplicateEntry.attachment
            ? { state: 'duplicate' }
            : { state: 'rejected', message: duplicateEntry.message });
          continue;
        }
        updateAttachments((prev) => {
          if (!prev.some((item) => item.localId === pending.localId)) {
            return prev;
          }
          return markRewrittenReclaimedAttachments(prev.map((item) =>
            item.localId === pending.localId
              ? {
                  ...item,
                  path: resolvedPath ?? item.path,
                  name: result.attachment?.name ?? item.name,
                  kind: result.attachment?.kind ?? item.kind,
                  state: result.state,
                  attachment: result.attachment,
                  message: result.message,
                  previewDataUrl: previewDataUrl ?? item.previewDataUrl,
                  previewOriginalDataUrl: result.imageDataUrl ?? item.previewOriginalDataUrl,
                  localVideo: result.state === 'ok' && result.attachment?.kind === 'video' ? droppedVideos?.get(pending.path) : undefined,
                  videoPreviewUrl: result.state === 'ok' && result.attachment?.kind === 'video' ? pickedMediaUrls?.[pending.path] : undefined,
                }
              : item,
          ));
        }, !recovered && !deferSave);
        report?.({ state: 'added' });
      }
      if (fallbackSummary.length === 1) {
        const only = fallbackSummary[0]!;
        setAttachmentWarning(
          { resolve: () => only.reason === 'too_large'
            ? t('chat.composerAttachmentLarge', { name: only.name })
            : t('chat.composerAttachmentUnsupported', { name: only.name }) },
        );
      } else if (fallbackSummary.length > 1) {
        setAttachmentWarning(
          { resolve: () => t('chat.composerAttachmentsFallback', { count: fallbackSummary.length }) },
        );
      }
      return mountedRef.current && attachmentEpochRef.current === startEpoch;
    },
    [emitStructuredDraft, sessionId, updateAttachments, workspaceRoot],
  );

  const loadDraftAttachments = useCallback((refs: readonly AttachmentInput[]) => {
    const byPath = new Map(refs.map((item) => [item.path.trim(), item]));
    return addPaths([...byPath.keys()], undefined, undefined, byPath);
  }, [addPaths]);

  useEffect(() => {
    if (!draftAttachments?.length || hydratedDraftAttachmentsRef.current || reclaimingDraftRef.current) return;
    hydratedDraftAttachmentsRef.current = true;
    shouldSaveDraftAttachmentsRef.current = true;
    void loadDraftAttachments(draftAttachments);
  }, [draftAttachments, loadDraftAttachments, sessionId]);

  const handlePickFiles = useCallback(async () => {
    const res = await pickAttachmentFiles();
    if (res.error) {
      setAttachmentError(res.error);
      return;
    }
    if (res.canceled || res.paths.length === 0) return;
    await addPaths(res.paths, undefined, undefined, undefined, undefined, res.mediaUrls);
  }, [addPaths]);

  const handlePluginComposerInsertRef = useRef<(payload: PluginComposerInsertPayload) => void>(
    () => undefined,
  );

  // 外层程序化注入附件（浏览器截图、插件回填）：与用户拖入走同一条 addPaths，
  // 校验/去重/上限/缩略图全部复用，不另开一条旁路。
  React.useImperativeHandle(
    ref,
    () => ({
      addAttachmentPaths: async (paths: readonly string[]) => addPaths(paths),
      openTeamPicker: hasCollaboration ? () => setCollaborationKind('team') : undefined,
      openModelPicker: () => { setModelPickerInitialQuery(''); setModelPickerOpen(true); },
      flashHandback,
      toggleVoice: () => voiceButtonRef.current?.click(),
      restoreDraft: async (
        packedText: string,
        attachmentRefs: readonly AttachmentInput[],
        commit?: () => Promise<boolean>,
      ) => {
        const { body: text } = extractUserMessageMeta(packedText);
        const liveText = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current;
        if (!mountedRef.current || reclaimingDraftRef.current || submittingRef.current ||
          liveText.trim().length > 0 || attachmentsRef.current.length > 0) return false;
        attachmentEpochRef.current += 1;
        reclaimingDraftRef.current = true;
        setReclaimingDraft(true);
        try {
          if (commit && !await commit()) return false;
          if (!mountedRef.current) return true;
          if (text.trim().length > 0) {
            bodyDraftRef.current = text;
            onDraftChange(text);
            if (!inlineSelectionRef.current?.liveText?.()) {
              inlineFocusRef.current?.replaceRange?.(1, 1, text);
            }
          }
          if (attachmentRefs.length > 0) {
            hydratedDraftAttachmentsRef.current = true;
            shouldSaveDraftAttachmentsRef.current = true;
            await loadDraftAttachments(attachmentRefs);
          }
          inlineFocusRef.current?.focus();
          return true;
        } finally {
          reclaimingDraftRef.current = false;
          if (mountedRef.current) setReclaimingDraft(false);
        }
      },
      canRestoreDraft: () => {
        const liveText = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current;
        return !reclaimingDraftRef.current && !submittingRef.current &&
          liveText.trim().length === 0 && attachmentsRef.current.length === 0;
      },
      focus: () => {
        inlineFocusRef.current?.focus();
      },
      insertQuoteChip: (quote) => {
        if (inlineFocusRef.current?.insertQuoteChip) {
          inlineFocusRef.current.insertQuoteChip(quote);
        } else {
          const chipStr = encodeQuoteChip(quote);
          const nextBody = bodyDraft.trim() ? `${bodyDraft} ${chipStr}` : chipStr;
          emitStructuredDraft(nextBody);
        }
      },
      insertFromPlugin: (payload: PluginComposerInsertPayload) => {
        handlePluginComposerInsertRef.current(payload);
      },
      isSubmitting: () => submittingRef.current,
      hasAttachments: () => attachmentsRef.current.length > 0,
      getAttachmentPaths: () => attachmentsRef.current.map((item) => item.path).filter(Boolean),
      flushDraftAttachments: async () => {
        if (await attachmentWriteRef.current) return true;
        const pending = pendingAttachmentDraftRef.current;
        if (!pending?.save) return false;
        return persistAttachmentDraft(pending.draft, pending.save);
      },
      prepareForDraftFlush: () => { documentRevision.current += 1; },
      // 关闭/拆窗前要落的是完整结构化草稿：只取纯正文会把批注与顶部长文本一起丢掉。
      getDraftText: () => encodeComposerDraft({
        text: inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current,
        annotations: structuredDraftDirtyRef.current ? annotationsRef.current : decodedDraft.annotations,
        topLongTexts: structuredDraftDirtyRef.current ? topLongTextsRef.current : decodedDraft.topLongTexts,
      }),
      getDraftAttachments: () => attachmentsRef.current.filter((item) => item.path).map((item) => item.draftReference ?? {
        path: item.path,
        kind: item.kind,
        name: item.name,
        sha256: item.attachment?.sha256,
      }),
      getDraftAttachmentsRevision: () => attachmentRevisionRef.current,
      getInstanceToken: () => instanceTokenRef.current,
      canAcceptAttachments: () => Boolean(sessionId || workspaceRoot),
    }),
    [addPaths, bodyDraft, emitStructuredDraft, hasCollaboration, loadDraftAttachments, onDraftChange, persistAttachmentDraft, sessionId, workspaceRoot],
  );

  useEffect(() => {
    if (!sessionId) return;
    return registerAttachmentTarget(sessionId, async path => {
      const save = onDraftAttachmentsChangeRef.current;
      if (!save || attachmentScopeRef.current.sessionId !== sessionId) return 'unavailable';
      const epoch = attachmentEpochRef.current;
      // 与 updateAttachments 正常保存同一序列化口径：missing / rejected 等失效附件必须留在原草稿。
      const draftRows = () => attachmentsRef.current.filter(item => item.path)
        .map(item => item.draftReference ?? {
          path: item.path, kind: item.kind, name: item.name, sha256: item.attachment?.sha256,
        });
      const existing = attachmentsRef.current.find(item => item.path.toLowerCase() === path.toLowerCase());
      if (existing && (existing.state !== 'ok' || !existing.attachment)) return 'rejected';
      if (existing && !pendingAttachmentDraftRef.current) return 'saved';
      if (!existing) {
        let added = false, duplicate = false;
        const fallbacks: Array<{ path: string; reason: 'too_large' | 'unsupported_binary'; name: string }> = [];
        const rejected: string[] = [];
        const ok = await addPaths([path], undefined, undefined, undefined, undefined, undefined, receipt => {
          if (receipt.state === 'added') added = true;
          else if (receipt.state === 'duplicate') duplicate = true;
          else if (receipt.state === 'fallback') {
            fallbacks.push({
              path: receipt.path, reason: receipt.reason,
              name: receipt.path.replace(/\\/g, '/').split('/').at(-1) ?? receipt.path,
            });
          } else {
            rejected.push(receipt.message ? renderComposerFeedback(receipt.message) : t('chat.composerDropItemRejected'));
          }
        }, true);
        if (!mountedRef.current || attachmentEpochRef.current !== epoch) return 'unavailable';
        // report 模式下 addPaths 把降级正文插入、警告与失败摘要交给调用方处理（与 handlePasteFiles 同一约定）。
        if (!ok) return 'rejected';
        if (rejected.length) {
          setAttachmentError({ resolve: () => rejected.slice(0, 3).join('\n') });
          return 'rejected';
        }
        if (fallbacks.length) {
          const body = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current ?? '';
          emitStructuredDraft(fallbacks.reduce((text, f) => appendFilePathToDraft(text, f.path), body));
          window.requestAnimationFrame(() => inlineFocusRef.current?.focus());
          setAttachmentWarning({
            resolve: () => fallbacks.slice(0, 3)
              .map(f => t(f.reason === 'too_large' ? 'chat.composerAttachmentLarge' : 'chat.composerAttachmentUnsupported', { name: f.name }))
              .join('\n'),
          });
          if (!added) return 'path-inserted';
        } else if (!added && !duplicate) {
          return 'unavailable';
        }
      }
      if (!mountedRef.current || attachmentEpochRef.current !== epoch) return 'unavailable';
      shouldSaveDraftAttachmentsRef.current = true;
      hydratedDraftAttachmentsRef.current = true;
      const saved = await persistAttachmentDraft(draftRows(), save);
      return saved ? 'saved' : 'rejected';
    });
  }, [addPaths, emitStructuredDraft, persistAttachmentDraft, sessionId, t]);

  const handleRemoveAttachment = useCallback(
    (localId: string) => {
      updateAttachments((prev) => prev.filter((item) => item.localId !== localId));
      setAttachmentError(null);
    },
    [updateAttachments],
  );

  const handleReplaceAttachment = useCallback(
    async (localId: string) => {
      const res = await pickAttachmentFiles();
      if (res.canceled || res.paths.length === 0) return;
      const first = res.paths[0];
      if (!first) return;
      await addPaths([first], localId);
    },
    [addPaths],
  );

  // 图片粘贴 / 拖拽：图片没有真实路径，先落盘再走统一校验。
  const addImageFile = useCallback(
    async (
      file: File,
      semanticMeta?: { semanticLabel?: string | null; semanticTags?: string[] },
      batch = false,
    ): Promise<FileReceipt | undefined> => {
      const startEpoch = attachmentEpochRef.current;
      if (!mountedRef.current || reclaimingDraftRef.current) {
        return;
      }
      if (!sessionId && !workspaceRoot) {
        const message = { resolve: () => t('chat.composerWorkspaceRequired') };
        if (!batch) setAttachmentError(message);
        return { state: 'rejected', message };
      }
      // 数量上限：与 addPaths 同一口径，否则粘贴能突破上限、发送时才被核心整轮拒绝。
      if (attachmentsRef.current.length >= COMPOSER_ATTACHMENT_MAX) {
        const message = { resolve: () => t('chat.composerAttachmentLimit', { count: COMPOSER_ATTACHMENT_MAX }) };
        if (!batch) setAttachmentError(message);
        return { state: 'rejected', message };
      }
      if (!isSupportedImageFile(file)) {
        const message = { resolve: () => t('chat.composerImageTypes') };
        if (!batch) setAttachmentError(message);
        return { state: 'rejected', message };
      }
      if (!batch) setAttachmentError(null);
      const localId = createLocalId();
      const name = file.name || 'pasted.png';
      updateAttachments((prev) => [
        ...prev,
        {
          localId,
          path: '',
          name,
          kind: 'image',
          state: 'checking',
          attachment: null,
          previewDataUrl: null,
          message: null,
          ...(semanticMeta?.semanticLabel ? { semanticLabel: semanticMeta.semanticLabel } : {}),
          ...(semanticMeta?.semanticTags?.length ? { semanticTags: semanticMeta.semanticTags } : {}),
        },
      ], false);
      const reject = (message: ComposerFeedback | null): FileReceipt | undefined => {
        if (batch && !attachmentsRef.current.some((item) => item.localId === localId)) return undefined;
        updateAttachments((prev) => batch
          ? prev.filter((item) => item.localId !== localId)
          : prev.map((item) => item.localId === localId ? { ...item, state: 'rejected', message } : item),
          false,
        );
        return { state: 'rejected', message };
      };
      const abortStale = () => {
        updateAttachments(
          (prev) => prev.some((item) => item.localId === localId)
            ? prev.filter((item) => item.localId !== localId)
            : prev,
          false,
        );
      };
      const preview = await makeImageThumbnail(file);
      if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
        abortStale();
        return;
      }

      let dataUrl: string;
      try {
        dataUrl = await fileToDataUrl(file);
      } catch (err) {
        if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
          abortStale();
          return;
        }
        return reject(err instanceof Error ? err.message : { resolve: () => t('chat.composerImageReadFailed') });
      }
      if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
        abortStale();
        return;
      }
      const saved = await savePastedImage(dataUrl, name.replace(/\.[^.]+$/, ''));
      if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
        abortStale();
        return;
      }
      if (!saved.path) {
        return reject(saved.error ?? { resolve: () => t('chat.composerImageSaveFailed') });
      }
      const result = await inspectAttachment({
        sessionId,
        workspaceRoot: workspaceRoot ?? '',
        path: saved.path,
      });
      if (!mountedRef.current || attachmentEpochRef.current !== startEpoch) {
        abortStale();
        return;
      }
      if (batch && result.state !== 'ok') return reject(result.message);
      if (batch && !attachmentsRef.current.some((item) => item.localId === localId)) return undefined;
      updateAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? {
                ...item,
                path: saved.path!,
                name: result.attachment?.name ?? name,
                state: result.state,
                attachment: result.attachment,
                message: result.message,
                previewDataUrl: preview,
                previewOriginalDataUrl: dataUrl,
              }
            : item,
        ),
      );
      return result.state === 'ok' ? { state: 'added' } : { state: 'rejected', message: result.message };
    },
    [sessionId, workspaceRoot, updateAttachments],
  );

  const handlePluginComposerInsert = useCallback(
    (payload: PluginComposerInsertPayload) => {
      const hasImagePayload =
        typeof payload.imageDataUrl === 'string' &&
        /^data:image\/[a-zA-Z0-9.+-]+;base64,/u.test(payload.imageDataUrl);
      const hasFilePath = typeof payload.filePath === 'string' && payload.filePath.trim().length > 0;
      const mode: 'text' | 'attach' =
        payload.mode ??
        (typeof payload.text === 'string' && payload.text.trim().length > 0 && !hasImagePayload && !hasFilePath
          ? 'text'
          : 'attach');

      // U10：名称(markdown)模式与附件(attach)模式严格互斥。
      if (mode === 'text') {
        if (typeof payload.text === 'string' && payload.text.trim().length > 0) {
          const currentBody = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current ?? '';
          const nextBody = currentBody.trim()
            ? currentBody.endsWith('\n')
              ? `${currentBody}\n${payload.text}`
              : `${currentBody}\n\n${payload.text}`
            : payload.text;
          emitStructuredDraft(nextBody);
          window.requestAnimationFrame(() => {
            inlineFocusRef.current?.focus();
          });
        }
        return;
      }

      const mergedTags = Array.from(
        new Set(
          [...(payload.tags ?? []), ...(payload.aiTags ?? [])]
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      );
      const semanticMeta =
        payload.label || mergedTags.length > 0
          ? {
              ...(payload.label ? { semanticLabel: payload.label } : {}),
              ...(mergedTags.length > 0 ? { semanticTags: mergedTags } : {}),
            }
          : undefined;

      if (hasImagePayload && payload.imageDataUrl) {
        const commaIdx = payload.imageDataUrl.indexOf(',');
        const header = payload.imageDataUrl.slice(0, commaIdx);
        const base64 = payload.imageDataUrl.slice(commaIdx + 1);
        const mimeMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64$/u.exec(header);
        const mimeType = payload.mimeType || mimeMatch?.[1] || 'image/png';
        const binary = window.atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const file = new File([bytes], payload.fileName || 'sticker.png', {
          type: mimeType,
        });
        void addImageFile(file, semanticMeta);
        return;
      }
      if (hasFilePath && payload.filePath) {
        void addPaths([payload.filePath.trim()], undefined, semanticMeta);
      }
    },
    [emitStructuredDraft, addImageFile, addPaths],
  );
  handlePluginComposerInsertRef.current = handlePluginComposerInsert;

  const fileQueue = useRef(Promise.resolve());
  const handlePasteFiles = useCallback((files: File[]) => {
    const epoch = attachmentEpochRef.current;
    const active = () =>
      mountedRef.current && attachmentEpochRef.current === epoch && !reclaimingDraftRef.current;
    if (!sessionId && !workspaceRoot) {
      setAttachmentError({ resolve: () => t('chat.composerWorkspaceRequired') });
      return;
    }
    // 在事件内取路径，串行分配名额，避免连续粘贴时后批先完成。
    const items = files.map((file) => ({ file, path: resolveDroppedFilePath(file)?.trim() }));
    fileQueue.current = fileQueue.current.then(async () => {
      if (!active()) return;
      const seen = new Set(
        attachmentsRef.current.map((item) => item.path.trim().toLowerCase()).filter(Boolean),
      );
      let remainingSlots = Math.max(0, COMPOSER_ATTACHMENT_MAX - attachmentsRef.current.length);
      const failures: Array<() => string> = [];
      const warnings: Array<() => string> = [];
      const fallbackPaths: string[] = [];
      const fallbackSeen = new Set<string>();
      for (const { file, path } of items) {
        if (!active()) return;
        const name = () => file.name || t('chat.composerUnnamedFile');
        const detail = (reason: string) => t('chat.composerDropItemDetail', { name: name(), reason });
        if (path) {
          if (seen.has(path.toLowerCase())) continue;
          seen.add(path.toLowerCase());
        } else if (!isSupportedImageFile(file)) {
          failures.push(() => detail(t('chat.composerDropItemUnresolved')));
          continue;
        }
        if (remainingSlots <= 0 || attachmentsRef.current.length >= COMPOSER_ATTACHMENT_MAX) {
          failures.push(() => detail(t('chat.composerDropItemLimit')));
          continue;
        }
        let receipt: FileReceipt | undefined;
        try {
          if (path) {
            const video = file.type.startsWith('video/') || /\.(mp4|webm|m4v|mov|ogv)$/i.test(file.name);
            await addPaths(
              [path], undefined, undefined, undefined,
              video ? new Map([[path, file]]) : undefined, undefined,
              (next) => { receipt = next; },
            );
          } else {
            receipt = await addImageFile(file, undefined, true);
          }
        } catch (error) {
          if (!active()) return;
          receipt = {
            state: 'rejected',
            message: error instanceof Error ? error.message : String(error),
          };
        }
        if (!active()) return;
        if (!receipt) continue;
        if (receipt.state === 'added') {
          remainingSlots = Math.max(0, remainingSlots - 1);
        } else if (receipt.state === 'rejected') {
          const receiptMessage = receipt.message;
          failures.push(() => detail(receiptMessage
            ? renderComposerFeedback(receiptMessage) : t('chat.composerDropItemRejected')));
        } else if (receipt.state === 'fallback') {
          const fallbackKey = receipt.path.trim().toLowerCase();
          if (
            fallbackKey &&
            !fallbackSeen.has(fallbackKey) &&
            !attachmentsRef.current.some((item) => item.path.trim().toLowerCase() === fallbackKey)
          ) {
            fallbackSeen.add(fallbackKey);
            fallbackPaths.push(receipt.path);
          }
          const fallbackReason = receipt.reason;
          warnings.push(() => fallbackReason === 'too_large'
            ? t('chat.composerAttachmentLarge', { name: name() })
            : t('chat.composerAttachmentUnsupported', { name: name() }));
        }
      }
      if (!active()) return;
      if (fallbackPaths.length) {
        const body = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current ?? '';
        emitStructuredDraft(fallbackPaths.reduce(appendFilePathToDraft, body));
        window.requestAnimationFrame(() => { if (active()) inlineFocusRef.current?.focus(); });
      }
      const summary = (entries: Array<() => string>) => ({
        resolve: () => {
          const lines = entries.slice(0, 3).map((format) => format());
          if (entries.length > 3) lines.push(t('chat.composerDropMoreItems', { count: entries.length - 3 }));
          return lines.join('\n');
        },
      });
      // 空汇总不写 null：保留前一批尚未看完的回执与本批期间产生的其他错误提示。
      if (failures.length) setAttachmentError(summary(failures));
      if (warnings.length) setAttachmentWarning(summary(warnings));
    }).catch((error: unknown) => {
      if (active()) setAttachmentError(error instanceof Error ? error.message : String(error));
    });
  }, [addImageFile, addPaths, emitStructuredDraft, sessionId, workspaceRoot]);
  const handlePasteImages = handlePasteFiles;

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (isWorkbenchFileDrag(event.dataTransfer)) {
        const path = readWorkbenchFileDrag(event.dataTransfer);
        if (path?.trim()) void addPaths([path]);
        else setAttachmentError({ resolve: () => t('chat.composerDropItemUnresolved') });
        return;
      }
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) handlePasteFiles(files);
    },
    [handlePasteFiles, addPaths],
  );

  // ---- 发送 ----

  /**
   * 清空输入台（U-09）。**在提交那一刻调用**，不等宿主返回：
   *
   * 为什么不等 await：`send()` 要等整轮模型输出跑完才 resolve，把它当「受理信号」会让
   * 输入框在整轮期间一直滞留原文（正是用户投诉的症状）；更糟的是轮次结束时无条件清空，
   * 会把用户在等待期间新打的字一起抹掉。
   *
   * 做法：提交即清（用户立刻可以打下一句），失败时由调用方用 `restoreDraft` 把快照写回。
   */
  const clearForSubmit = () => {
    updateTyping('');
    attachmentEpochRef.current += 1;
    bodyDraftRef.current = '';
    topLongTextsRef.current = [];
    annotationsRef.current = [];
    onDraftChange('');
    inlineFocusRef.current?.clear();
    setLocalTopLongTexts([]);
    setLocalAnnotations([]);
    setAnnotationsPopoverOpen(false);
    broadcastAnnotationsSync([], 'composer');
    updateAttachments([], false);
    setAttachmentError(null);
    setAttachmentWarning(null);
    setPolish({ kind: 'idle' });
    setPolishRange(null);
  };

  /** 发送失败时把用户刚才的输入（草稿、附件与焦点）原样写回，不让一次受理前失败吃掉内容。 */
  const restoreDraft = (text: string, savedAttachments?: ComposerAttachment[]) => {
    if (!text && (!savedAttachments || savedAttachments.length === 0)) return;
    const hasUserEditedText =
      bodyDraftRef.current.length > 0 && bodyDraftRef.current !== text;
    const hasCurrentAttachments = attachmentsRef.current.length > 0;
    if (hasUserEditedText || hasCurrentAttachments) {
      return;
    }
    if (text) {
      const decoded = decodeComposerDraft(text);
      bodyDraftRef.current = decoded.text;
      setLocalTopLongTexts(decoded.topLongTexts);
      setLocalAnnotations(decoded.annotations);
      broadcastAnnotationsSync(decoded.annotations);
      onDraftChange(text);
      window.requestAnimationFrame(() => {
        const live = inlineSelectionRef.current?.liveText?.();
        if (typeof live === 'string' && live.length === 0 && bodyDraftRef.current === decoded.text) {
          inlineFocusRef.current?.replaceRange?.(1, 1, decoded.text);
        }
        inlineFocusRef.current?.focus();
      });
    }
    if (savedAttachments && savedAttachments.length > 0) {
      updateAttachments((curr) => (curr.length === 0 ? savedAttachments : curr));
    }
  };

  const resolvePackedSubmitText = (
    rawText: string,
    sendable: readonly ComposerAttachment[],
  ): string => {
    const stickers = sendable.flatMap(({ name, semanticLabel, semanticTags }) =>
      semanticLabel || semanticTags?.length
        ? [{ name, label: semanticLabel ?? undefined, tags: semanticTags }]
        : [],
    );
    const badges: NonNullable<UserMessageMeta['badges']> = [];
    if (isPlanActive) badges.push('plan');
    if (isGoalActive) badges.push('goal');
    const hasBody = rawText.trim() || activeAnnotations.length || activeTopLongTexts.length || sendable.length;
    return packMessageForSend({
      text: rawText,
      annotations: activeAnnotations,
      topLongTexts: activeTopLongTexts,
      userMeta: hasBody ? { badges, stickers } : null,
    });
  };

  const isSubmitBlockedByGuard = (packedText: string, hasAttachments: boolean): boolean =>
    sendDisabled || Boolean(shouldBlockSend?.(extractUserMessageMeta(packedText).body, hasAttachments));

  const openBtwFromInput = (rawText: string): boolean => {
    const match = /^\s*\/btw(?:\s+([\s\S]*))?$/i.exec(rawText.trim());
    if (!match || !sessionId || !onExecuteSlashAction) return false;
    const question = match[1]?.trim() ?? '';
    const resolved = slashCommands.find(entry =>
      entry.enabled && entry.shadowedBy === null && entry.command.toLowerCase() === 'btw');
    if (resolved && resolved.actionId !== 'open_btw') return false;
    if (disabled || sendDisabled || submittingRef.current || reclaimingDraftRef.current) return true;
    if (attachmentsRef.current.length || activeTopLongTexts.length || activeAnnotations.length) {
      setAttachmentError({ resolve: () => t('chat.sideQuestionTextOnly') });
      return true;
    }
    const snapshot = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current;
    const revision = documentRevision.current;
    submittingRef.current = true;
    setSending(true);
    void Promise.resolve().then(() => onExecuteSlashAction('open_btw', question))
      .then((handled) => {
        if (handled !== false && mountedRef.current && documentRevision.current === revision &&
            !attachmentsRef.current.length && !annotationsRef.current.length && !topLongTextsRef.current.length &&
            (inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current) === snapshot) {
          clearForSubmit();
        }
      })
      .catch((error: unknown) => {
        if (mountedRef.current) setAttachmentError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        submittingRef.current = false;
        if (mountedRef.current) setSending(false);
      });
    return true;
  };

  const triggerSend = async (overrideText?: string) => {
    if (reclaimingDraftRef.current) return;
    const blocking = describeBlockingAttachments(attachments);
    if (blocking) {
      setAttachmentError({ resolve: () => describeBlockingAttachments(attachments) ?? blocking });
      return;
    }
    const sendable = sendableAttachments(attachments);
    const liveText = overrideText ?? inlineSelectionRef.current?.liveText?.() ?? null;
    const rawText = resolveComposerEnterText(liveText, bodyDraft);
    if (openBtwFromInput(rawText)) return;
    const text = resolvePackedSubmitText(rawText, sendable);
    setSlashRange(null);
    const ready =
      !isSubmitBlockedByGuard(text, attachmentsRef.current.length > 0) &&
      canSendComposer({
        text,
        attachments,
        isRunning,
        disabled,
        sending,
      });
    if (!ready) return;

    // 图片闸门：端点明确声明不支持 image 时直接拦住；未声明时允许但提示，不伪造能力。
    setAttachmentWarning(null);
    if (sendable.some((item) => item.kind === 'image')) {
      const modalities = activeModelMeta?.inputModalities;
      if (Array.isArray(modalities) && !modalities.includes('image')) {
        setAttachmentError(
          { resolve: () => t('chat.composerImageUnsupported', { model: activeModelMeta?.displayName ?? activeModelId ?? t('chat.composerUnknownModel') }) },
        );
        return;
      }
      if (!Array.isArray(modalities)) {
        setAttachmentWarning(
          { resolve: () => t('chat.composerImageUnverified') },
        );
      }
    }

    // Enter 路径的 overrideText 是编辑器实时文本（props.draft 可能滞后一帧）：
    // 两条通道的正文必须一致，不能发旧草稿。
    const body = text.trim();
    const commandText = rawText.trim();

    // 输入台内直连 `/model [关键字]` 与 `/team`：不发出空消息，直接打开对应浮层或看板。
    const modelMatch = /^\/model(?:\s+(.*))?$/i.exec(commandText);
    if (modelMatch && attachments.length === 0) {
      const modelAllowed =
        slashCommands.length === 0 ||
        slashCommands.some(
          (item) =>
            item.enabled &&
            item.shadowedBy === null &&
            item.command.toLowerCase() === 'model' &&
            item.executionKind === 'action' &&
            item.actionId === 'open_model_picker',
        );
      if (modelAllowed) {
        clearForSubmit();
        await executeSlashActionInComposer('open_model_picker', (modelMatch[1] ?? '').trim());
        return;
      }
    }
    const draftSnapshot = encodeComposerDraft({ text: rawText, annotations: activeAnnotations, topLongTexts: activeTopLongTexts });
    const attachmentSnapshot = attachments;
    const attachmentInputs = toAttachmentInputs(sendable);
    if (attachmentInputs.length > 0 && !onSendAttachments) {
      // 有附件但没有附件通道：宁可拦住也不静默丢附件。
      setAttachmentError({ resolve: () => t('chat.composerCannotSendAttachmentsHelp') });
      return;
    }

    // 提交即清：立刻把输入台交给用户打下一句。
    turnStartedDuringSendRef.current = false;
    submittingRef.current = true;
    setSending(true);
    clearForSubmit();
    try {
      if (attachmentInputs.length > 0) {
        await onSendAttachments!(body, attachmentInputs);
      } else {
        await onSend(body);
      }
    } catch (err) {
      // 优先使用外层按本次发送 requestId 核对后的明确受理结论；
      // 未绑定明确标记的简化调用方回退到 turnStartedDuringSendRef（组件仍在挂且未开启本轮时恢复快照）。
      const explicitAccepted = getComposerSendErrorAcceptance(err);
      const turnAccepted =
        explicitAccepted !== undefined ? explicitAccepted : turnStartedDuringSendRef.current;
      if (mountedRef.current && !turnAccepted) {
        restoreDraft(draftSnapshot, attachmentSnapshot);
        // 3.0-SWM-4：同一条错误只呈一处。外层已弹顶栏红条时，这里不再重复渲染同文红条。
        if (!getComposerSendErrorSurfaced(err)) {
          setAttachmentError({ resolve: () => err instanceof Error ? err.message : String(err) });
        }
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  /**
   * 运行中统一引导式发送：不打断当前响应；若模型后续仍有工具调用则在工具步间隙自动融入引导，
   * 若本轮已进入纯文本收尾则在结束后紧接着自动发出。
   */
  const triggerQueued = async (mode: 'queue' | 'inject' = 'inject', overrideText?: string) => {
    if (disabled || queueing || reclaimingDraftRef.current) return;
    const blocking = describeBlockingAttachments(attachments);
    if (blocking) {
      setAttachmentError({ resolve: () => describeBlockingAttachments(attachments) ?? blocking });
      return;
    }
    const sendable = sendableAttachments(attachments);
    const liveText = overrideText ?? inlineSelectionRef.current?.liveText?.() ?? null;
    const resolvedBody = resolveComposerEnterText(liveText, bodyDraft).trim();
    setSlashRange(null);
    if (openBtwFromInput(resolvedBody)) return;
    const body = resolvePackedSubmitText(resolvedBody, sendable);
    const draftSnapshot = encodeComposerDraft({ text: resolvedBody, annotations: activeAnnotations, topLongTexts: activeTopLongTexts });
    if (isSubmitBlockedByGuard(body, attachmentsRef.current.length > 0)) {
      return;
    }
    if (!body && sendable.length === 0) return;
    if (!onSendAttachments) {
      setAttachmentError({ resolve: () => t('chat.composerCannotSendAttachments') });
      return;
    }
    const attachmentSnapshot = attachments;
    const attachmentInputs = toAttachmentInputs(sendable);
    setQueueing(true);
    clearForSubmit();
    try {
      await onSendAttachments(body, attachmentInputs, mode);
    } catch {
      // 未受理：把快照写回，错误由宿主展示。
      if (mountedRef.current) {
        restoreDraft(draftSnapshot, attachmentSnapshot);
      }
    } finally {
      if (mountedRef.current) {
        setQueueing(false);
      }
    }
  };

  const [dismissedKeys, setDismissedKeys] = useState(() => new Set<string>());
  const [imeActive, setImeActive] = useState(false);
  useEffect(() => {
    setImeActive(false);
  }, [sessionId]);
  const [atEnd, setAtEnd] = useState(false);
  const syncCaret = useCallback(() => {
    setAtEnd(inlineSelectionRef.current?.isCaretAtEnd?.() === true);
  }, []);
  useEffect(syncCaret, [syncCaret, sessionId, bodyDraft]);
  useEffect(() => {
    // 等编辑器处理完同一次原生选区变化，再读取文档选区。
    const afterSelection = () => queueMicrotask(syncCaret);
    document.addEventListener('selectionchange', afterSelection);
    return () => document.removeEventListener('selectionchange', afterSelection);
  }, [syncCaret]);

  const [voiceActive, setVoiceActive] = useState(false);
  const voiceBusy = () => {
    const button = voiceButtonRef.current;
    const state = button?.parentElement?.dataset.voiceState;
    return button?.ariaPressed === 'true' || Boolean(state && state !== 'idle');
  };
  useEffect(() => {
    const slot = voiceButtonRef.current?.parentElement;
    const update = () => setVoiceActive(voiceBusy());
    update();
    if (!slot || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(update);
    observer.observe(slot, { attributes: true, attributeFilter: ['data-voice-state'] });
    return () => observer.disconnect();
  }, [voicePluginActive, sessionId]);

  const clues = useMemo(() => {
    if (!latestTurn || latestTurn.sessionId !== sessionId || isRunning) return {};
    const { id, status } = latestTurn;
    if (status === 'running' || status === 'waitingApproval') return {};
    return {
      turnId: id,
      lastTurnStatus: status,
      lastAssistantText: messages?.findLast(m =>
        m.sessionId === sessionId && m.turnId === id && m.role === 'assistant')?.content.slice(-2000),
      recentFiles: fileChanges?.filter(f => f.sessionId === sessionId && f.turnId === id)
        .slice(-20).map(f => f.path),
    };
  }, [latestTurn, sessionId, isRunning, messages, fileChanges]);
  const prediction = predictLocalInput({
    ...clues, sessionId, draft: bodyDraft, dismissedKeys,
    hasExplicitActionBar: hasExplicitActionBar || hasPendingPlanApproval,
    isRunning, disabled: disabled || reclaimingDraft || sending,
    slashMenuOpen: slashRange !== null, mentionMenuOpen: mentionOpen,
    voiceActive, isComposing: imeActive, isSensitive: vaultRequest,
    caretAtEnd: atEnd, hasSelection: !atEnd && bodyDraft.length > 0,
  }, locale);

  const acceptPrediction = () => {
    const editor = inlineSelectionRef.current;
    if (!prediction || !editor?.isCaretAtEnd?.() || editor.liveText() !== bodyDraft ||
        voiceBusy() || submittingRef.current || reclaimingDraftRef.current) return false;
    emitStructuredDraft(prediction.layer === 'empty' ? prediction.insertText : bodyDraft + prediction.insertText);
    inlineFocusRef.current?.focus();
    return true;
  };

  /**
   * 回车发送、Shift+Enter 换行。
   * 就地渲染编辑器传的是原生 KeyboardEvent（返回 true = 已处理）；
   * 这里统一按原生事件处理，不再依赖 React 合成事件。
   */
  const handleKeyDown = (native: KeyboardEvent): boolean => {
    // 只信原生事件的组合态信号：ref 没有可靠的复位点，用它会漏判成「永远在输入」。
    if (native.isComposing || native.keyCode === 229) {
      return false;
    }
    if (slashRange !== null && slashMenu.flatOptions.length > 0) {
      if (native.key === 'ArrowDown') {
        native.preventDefault();
        setSlashIndex((prev) => stepSlashIndex(prev, 1, slashMenu.flatOptions.length));
        return true;
      }
      if (native.key === 'ArrowUp') {
        native.preventDefault();
        setSlashIndex((prev) => stepSlashIndex(prev, -1, slashMenu.flatOptions.length));
        return true;
      }
      if (native.key === 'Tab') {
        native.preventDefault();
        const chosen = slashMenu.flatOptions[safeSlashIndex] ?? slashMenu.flatOptions[0];
        if (chosen) {
          void selectSlashOption(chosen, 'tab');
        }
        return true;
      }
      if (
        native.key === 'Enter' &&
        !native.shiftKey &&
        !native.ctrlKey &&
        !native.metaKey &&
        !native.altKey
      ) {
        native.preventDefault();
        const chosen = slashMenu.flatOptions[safeSlashIndex] ?? slashMenu.flatOptions[0];
        if (chosen) {
          void selectSlashOption(chosen, 'enter');
        }
        return true;
      }
      if (native.key === 'Escape') {
        native.preventDefault();
        native.stopPropagation();
        setSlashRange(null);
        return true;
      }
    }
    if (mentionRange && handleMentionKey(native, mentionOptions, safeMentionIndex,
      setMentionIndex, selectMentionOption, () => setMentionRange(null))) return true;
    if (prediction && !voiceBusy() && !native.shiftKey && !native.ctrlKey && !native.altKey && !native.metaKey) {
      if (native.key === 'Escape') {
        native.preventDefault();
        native.stopPropagation();
        setDismissedKeys(keys => new Set(keys).add(prediction.key));
        return true;
      }
      if ((native.key === 'Tab' || (native.key === 'ArrowRight' && prediction.layer === 'suffix')) &&
          acceptPrediction()) {
        native.preventDefault();
        return true;
      }
    }
    if (native.key === 'Enter' && !native.shiftKey) {
      // 用编辑器里的实时文本，不用 props.draft：后者是异步 state，
      // 按键那一刻可能还没更新（实测 draftLen=0 却已经有内容）。
      const liveText = inlineSelectionRef.current?.liveText?.() ?? null;
      const rawEnterText = resolveComposerEnterText(liveText, bodyDraft);
      if (openBtwFromInput(rawEnterText)) {
        native.preventDefault();
        setSlashRange(null);
        return true;
      }
      const sendable = sendableAttachments(attachments);
      const packedEnterText = resolvePackedSubmitText(rawEnterText, sendable);
      const hasAttachments = attachmentsRef.current.length > 0;
      // 首发待受理锁命中时消费普通 Enter，阻止编辑器默认换行递增修订号解锁而导致连按两次 Enter 重复提交。
      if (isSubmitBlockedByGuard(packedEnterText, hasAttachments)) {
        native.preventDefault();
        return true;
      }
      if (!isRunning) {
        // 发不出去时绝不 preventDefault：让 Enter 走默认换行（D1）。
        const enterSendable = canSendComposer({
          text: packedEnterText,
          attachments,
          isRunning,
          disabled,
          sending,
        });
        if (!enterSendable) return false;
        native.preventDefault();
        void triggerSend(rawEnterText);
        return true;
      }
      // 运行中按 Enter 直接走统一的引导式发送，与底栏引导按钮一致。
      const hasPayload = packedEnterText.trim().length > 0 || sendable.length > 0;
      if (disabled || queueing || Boolean(describeBlockingAttachments(attachments)) || !hasPayload) {
        return false;
      }
      native.preventDefault();
      void triggerQueued('inject', rawEnterText);
      return true;
    }
    return false;
  };

  // ---- 润色 ----

  const handleCancelPolish = () => {
    const reqId = polishRequestIdRef.current;
    polishRequestIdRef.current = null;
    if (reqId) {
      void requestCancelPolish(reqId);
    }
    setPolish({ kind: 'idle' });
    setPolishRange(null);
  };

  const startPolish = async (action: PolishAction) => {
    const selection = inlineSelectionRef.current?.getSelection?.() ?? inlineSelectionRef.current;
    const hasSelection = Boolean(
      selection && selection.end > selection.start && selection.text.trim().length > 0,
    );
    const liveFull = inlineSelectionRef.current?.liveText?.() ?? '';
    const fullText = liveFull.trim().length > 0 ? liveFull : draft;
    const target = hasSelection ? selection!.text : fullText;
    if (!target.trim()) {
      setPolish({ kind: 'error', message: { resolve: () => t('chat.composerNothingToPolish') } });
      return;
    }
    const prevReqId = polishRequestIdRef.current;
    if (prevReqId) {
      void requestCancelPolish(prevReqId);
    }
    const requestId = createLocalId();
    polishRequestIdRef.current = requestId;
    polishSource.current = { draft, body: inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current, revision: documentRevision.current };
    setPolishRange(hasSelection ? { start: selection!.start, end: selection!.end } : null);
    setPolish({ kind: 'running' });
    const result = await requestPolish({
      sessionId: sessionId ?? null,
      text: target,
      action,
      requestId,
      ...(activeProvider?.id ? { providerId: activeProvider.id } : {}),
      ...(activeModelId ? { modelId: activeModelId } : {}),
    });
    if (polishRequestIdRef.current !== requestId) {
      return;
    }
    polishRequestIdRef.current = null;
    if (result.canceled) {
      setPolish({ kind: 'idle' });
      setPolishRange(null);
      return;
    }
    if (!result.ok) {
      setPolish({ kind: 'error', message: result.message ?? { resolve: () => t('chat.composerPolishFailed') } });
      return;
    }
    setPolish({
      kind: 'ready',
      // 「原文」折叠区给人看：展开长文本胶囊内部标记，避免露出编码串。
      original: unwrapLongTextChips(target),
      result: result.text,
      action,
      ...(result.truncated ? { truncated: true } : {}),
    });
  };

  const acceptPolish = () => {
    if (polish.kind !== 'ready') return;
    const source = polishSource.current;
    if (!source || source.draft !== draft || source.revision !== documentRevision.current ||
        source.body !== (inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current)) {
      setPolish({ kind: 'error', message: { resolve: () => t('chat.composerPolishConflict') } });
      setPolishRange(null);
      return;
    }
    if (polishRange && inlineSelectionRef.current) {
      // ProseMirror 选区起止为文档位置，按文档范围直接替换可避免与纯文本切片相差节点偏移。
      inlineSelectionRef.current.replace(polish.result, polishRange);
    } else {
      const next = applyPolishResult(bodyDraftRef.current, null, polish.result);
      emitStructuredDraft(next.text);
    }
    setPolish({ kind: 'idle' });
    setPolishRange(null);
    // 把焦点还给输入区，方便继续改。
    window.requestAnimationFrame(() => {
      inlineFocusRef.current?.focus();
    });
  };

  // ---- 语音 ----

  const hasTopTierContent =
    attachments.length > 0 || activeTopLongTexts.length > 0 || activeAnnotations.length > 0;

  const handlePasteLongText = useCallback(
    (pastedText: string) => {
      const nextItem: TopLongTextItem = {
        id: createLocalId(),
        label: buildLongTextChipLabel(pastedText),
        fullText: pastedText,
        charCount: pastedText.length,
      };
      const nextList = [...activeTopLongTexts, nextItem];
      setLocalTopLongTexts(nextList);
      emitStructuredDraft(bodyDraft, activeAnnotations, nextList);
    },
    [activeTopLongTexts, activeAnnotations, bodyDraft, emitStructuredDraft],
  );

  const handleExpandTopLongText = useCallback(
    (item: TopLongTextItem) => {
      if (!canExpandLongTextInline(item.fullText)) {
        resetLongTextCopy();
        setLongTextPreview(item);
        return;
      }
      const nextList = activeTopLongTexts.filter((t) => t.id !== item.id);
      setLocalTopLongTexts(nextList);
      const nextBody = bodyDraft.trim()
        ? bodyDraft.endsWith('\n')
          ? `${bodyDraft}${item.fullText}`
          : `${bodyDraft}\n\n${item.fullText}`
        : item.fullText;
      emitStructuredDraft(nextBody, activeAnnotations, nextList);
      window.requestAnimationFrame(() => inlineFocusRef.current?.focus());
    },
    [activeTopLongTexts, activeAnnotations, bodyDraft, emitStructuredDraft],
  );

  const handleRemoveTopLongText = useCallback(
    (id: string) => {
      const nextList = activeTopLongTexts.filter((t) => t.id !== id);
      setLocalTopLongTexts(nextList);
      emitStructuredDraft(bodyDraft, activeAnnotations, nextList);
    },
    [activeTopLongTexts, activeAnnotations, bodyDraft, emitStructuredDraft],
  );

  const handleComposerUpdateAnnotation = useCallback(
    (id: string, comment: string) => {
      if (onUpdateAnnotation) {
        onUpdateAnnotation(id, comment);
        return;
      }
      const next = activeAnnotations.map((a) => (a.id === id ? { ...a, comment } : a));
      setLocalAnnotations(next);
      emitStructuredDraft(bodyDraft, next, activeTopLongTexts);
      broadcastAnnotationsSync(next);
    },
    [
      onUpdateAnnotation,
      activeAnnotations,
      bodyDraft,
      activeTopLongTexts,
      emitStructuredDraft,
      broadcastAnnotationsSync,
    ],
  );

  const handleComposerDeleteAnnotation = useCallback(
    (id: string) => {
      if (onDeleteAnnotation) {
        onDeleteAnnotation(id);
        return;
      }
      const next = activeAnnotations
        .filter((a) => a.id !== id)
        .map((a, idx) => ({ ...a, index: idx + 1 }));
      setLocalAnnotations(next);
      emitStructuredDraft(bodyDraft, next, activeTopLongTexts);
      broadcastAnnotationsSync(next);
    },
    [
      onDeleteAnnotation,
      activeAnnotations,
      bodyDraft,
      activeTopLongTexts,
      emitStructuredDraft,
      broadcastAnnotationsSync,
    ],
  );

  const handleComposerClearAnnotations = useCallback(() => {
    setAnnotationsPopoverOpen(false);
    if (onClearAnnotations) {
      onClearAnnotations();
    } else {
      setLocalAnnotations([]);
      emitStructuredDraft(bodyDraftRef.current, []);
      broadcastAnnotationsSync([]);
    }
    window.requestAnimationFrame(() => inlineFocusRef.current?.focus());
  }, [onClearAnnotations, emitStructuredDraft, broadcastAnnotationsSync]);

  const blockingReason = describeBlockingAttachments(attachments);
  const packedForSendCheck = resolvePackedSubmitText(bodyDraft, sendableAttachments(attachments));
  const submitBlockedByGuard = isSubmitBlockedByGuard(
    packedForSendCheck,
    attachments.length > 0,
  );
  const canSend =
    !submitBlockedByGuard &&
    canSendComposer({
      text: packedForSendCheck,
      attachments,
      isRunning,
      disabled,
      sending,
    });
  // 运行中排队：不要求「非运行」，且不被首轮/次轮长流式 send() 的 sending 阻塞，只受自身 queueing 节流与提交前守卫约束。
  const canQueue =
    !submitBlockedByGuard &&
    !disabled &&
    !queueing &&
    !describeBlockingAttachments(attachments) &&
    (shouldEnableQueueSend({
      text: bodyDraft,
      isRunning,
      slashMenuOpen: slashRange !== null && slashMenu.flatOptions.length > 0,
    }) || (bodyDraft.trim() === '' &&
      (packedForSendCheck.trim() !== '' || sendableAttachments(attachments).length > 0)));

  const collaborationSelection = collaboration?.selection;
  let collaborationLabel = '';
  if (collaborationSelection?.kind === 'team') {
    const teamTitle = collaborationSelection.mode === 'auto' && collaborationSelection.title === AUTOMATIC_TEAM_TITLE
      ? t('chat.collaborationAutomaticTitle')
      : collaborationSelection.title;
    collaborationLabel = isPlanActive ? t('chat.composerPlanCollaboration', { team: teamTitle }) : teamTitle;
  } else if (collaborationSelection?.kind === 'subagent') {
    const profileId = collaborationSelection.profileId;
    const selectedProfile = subagentProfiles.find((profile) => (profile.assetId ?? profile.slug) === profileId)
      ?? subagentProfiles.find((profile) => profile.slug === profileId);
    collaborationLabel = selectedProfile?.name ?? (profileId ? t('chat.composerSubagent') : t('chat.composerTempAgent'));
  }

  const modeBorderToken =
    dashboardMode === 'plan' || handbackGlow
      ? '--ink-pine'
      : dashboardMode === 'goal-active' || dashboardMode === 'goal-paused'
        ? '--ink-amber'
        : null;

  return (
    <div
      // data-composer-input 是「真正的输入台」唯一锚点：审批卡与提问卡也复用
      // .composer-surface 皮肤且排在输入台之前，靠类名取首个会量错元素（Toast 避让曾因此测到卡片）。
      // 仪表盘与输入台同属此锚点，Toast 避让和切换动效自动覆盖仪表盘高度。
      data-composer-input=""
      data-composer-mode={dashboardMode ?? 'chat'}
      className="composer-assembly flex flex-col gap-1.5 relative"
    >
      <ComposerModeDashboard
        todoScratchpad={todoScratchpad}
        workMode={workMode}
        goal={goal}
        goalContinuationEnabled={goalContinuationEnabled}
        todos={todos}
        isRunning={isRunning}
        hasPendingPlanApproval={hasPendingPlanApproval}
        planExitDisabled={planExitDisabled}
        onExitPlan={onWorkModeChange ? () => onWorkModeChange('chat') : undefined}
        onToggleGoalActive={onToggleGoalContinuation ?? onGoalContinuationEnabledChange}
        onClearGoal={onClearGoal}
        sessionStatus={sessionStatus}
        turnCount={turnCount}
        latestTurn={latestTurn}
        railSubagentRuns={railSubagentRuns}
        fileChanges={fileChanges}
        messages={messages}
        usedSkills={usedSkills}
        approvalAudits={approvalAudits}
        teamMembers={teamMembers}
        subagentRuns={subagentRuns}
        pendingApprovals={pendingApprovals}
        backgroundTasks={backgroundTasks}
        onLoadBackgroundTaskTail={onLoadBackgroundTaskTail}
        teamPanel={teamPanel}
        teamFooter={teamFooter}
        modelName={activeModelId}
        workspaceRoot={workspaceRoot}
        onOpenFileDiff={onOpenFileDiff}
        onOpenAttachment={onOpenAttachment}
        onCopyWorkspaceRoot={copyTextToClipboard}
        popoverController={railController}
      />
      {/* 排队托盘在输入台壳体之外：发完追问后输入框立刻清空恢复可打字态。 */}
      <ComposerQueueTray
        queuedMessages={queuedMessages}
        queuePaused={queuePaused}
        onSendQueuedNow={onSendQueuedNow ? (id) => void handleSendQueuedNow(id) : undefined}
        onReclaimQueuedMessage={onReclaimQueuedMessage}
        onRemoveQueuedMessage={onRemoveQueuedMessage}
        onResumeQueue={onResumeQueue}
        sendingId={sendingQueuedId}
      />
      <div
        className="composer-surface px-3 py-2.5 flex flex-col gap-2 relative"
        onFocus={syncCaret}
        onKeyUp={syncCaret}
        onMouseUp={syncCaret}
        style={modeBorderToken ? {
          borderColor: `var(${modeBorderToken})`,
          boxShadow: `0 0 0 2px color-mix(in srgb, var(${modeBorderToken}) 16%, transparent)`,
        } : undefined}
        onDragEnter={(event) => {
        if (!isFileLikeDrag(event.dataTransfer)) return;
        event.preventDefault();
        dragDepthRef.current += 1;
        setDragActive(true);
      }}
      onDragOver={(event) => {
        if (!isFileLikeDrag(event.dataTransfer)) return;
        event.preventDefault();
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragActive(false);
      }}
      onDrop={handleDrop}
      onCompositionStart={() => {
        window.clearTimeout(typingTimer.current);
        setTyping(true);
      }}
      onCompositionEnd={() => updateTyping(inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current)}
    >
      {sessionId ? <GoalCountdownBar key={sessionId} sessionId={sessionId} typing={typing} /> : null}
      {dragActive ? (
        <div className="absolute inset-0 z-10 flex items-center justify-center rounded-[var(--radius-island)] border-2 border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)] pointer-events-none">
          <div className="flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
            <Paperclip className="icon-16" aria-hidden="true" />
            <span>{t('chat.composerDropHere')}</span>
          </div>
        </div>
      ) : null}

      {sessionId && pathGrants?.sessionId === sessionId && pathGrants.inspect && pathGrants.grant ? (
        <ExternalPathChips key={sessionId} draft={bodyDraft} controller={pathGrants}
          permissionMode={permissionMode} workMode={workMode} disabled={disabled} />
      ) : null}

      {/* 两层结构上栏：附件 + 顶栏长文本胶囊 + 编号注释摘要胶囊（无厚重边框，仅微弱发丝线分隔）。 */}
      {hasTopTierContent ? (
        <div
          data-composer-tier="top"
          className="flex flex-col gap-2 pb-2 border-b border-[var(--border-hairline)]"
        >
          <ComposerAttachments
            items={attachments}
            onRemove={handleRemoveAttachment}
            onReplace={(localId) => void handleReplaceAttachment(localId)}
            maxCount={COMPOSER_ATTACHMENT_MAX}
            sessionId={sessionId}
            onOpenWorkspaceFile={
              onOpenWorkspaceFile ? (filePath) => onOpenWorkspaceFile(filePath) : undefined
            }
          />
          {activeTopLongTexts.length > 0 || activeAnnotations.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {activeTopLongTexts.map((item) => (
                <div
                  key={item.id}
                  className="inline-flex items-center gap-1.5 max-w-[240px] rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)]"
                >
                  <LongTextTooltip text={item.fullText} label={item.label}>
                    <button
                      type="button"
                      onClick={() => handleExpandTopLongText(item)}
                      className="inline-flex items-center gap-1.5 min-w-0 flex-1 bg-transparent border-0 p-0 text-left text-inherit cursor-pointer hover:text-[var(--accent)]"
                    >
                      {item.noteColor ? (
                        <span className={`size-2.5 shrink-0 rounded-full border border-[var(--border-hairline)] note-swatch-${item.noteColor}`} aria-hidden="true" />
                      ) : (
                        <FileText className="icon-12 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
                      )}
                      <span className="truncate font-medium">{item.label}</span>
                      <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
                        {t('chat.composerChars', { count: item.charCount.toLocaleString(locale) })}
                      </span>
                    </button>
                  </LongTextTooltip>
                  <button
                    type="button"
                    aria-label={t('chat.composerRemoveLongText', { name: item.label })}
                    onClick={() => handleRemoveTopLongText(item.id)}
                    className="inline-flex items-center justify-center shrink-0 w-4 h-4 rounded-full bg-transparent border-0 p-0 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="icon-12" aria-hidden="true" />
                  </button>
                </div>
              ))}

              {hasAnnotations ? (
                <span className="inline-flex items-stretch overflow-hidden rounded-[var(--radius-tag)] border border-[var(--annotation-border)] bg-[var(--annotation-soft)]">
                  <Popover
                    open={annotationsPopoverOpen}
                    onOpenChange={setAnnotationsPopoverOpen}
                    ariaLabel={t('chat.composerAnnotationList')}
                    className="w-[340px]"
                    trigger={
                      <button
                        type="button"
                        data-testid="composer-annotations-pill"
                        className="inline-flex items-center gap-1.5 px-2 py-1 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] hover:bg-[var(--annotation-soft-hover)] focus-visible:outline-offset-[-2px] cursor-pointer transition-colors duration-[var(--duration-micro)]"
                      >
                        <MessageSquareText className="icon-12 text-[var(--accent)]" aria-hidden="true" />
                        <span>{t('chat.composerAnnotationCount', { count: activeAnnotations.length })}</span>
                      </button>
                    }
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-1.5">
                        <span className="text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
                          {t('chat.composerAnnotationsAttached', { count: activeAnnotations.length })}
                        </span>
                        <button
                          type="button"
                          onClick={handleComposerClearAnnotations}
                          className="bg-transparent border-0 p-0 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--status-danger)] cursor-pointer"
                        >
                          {t('chat.composerClearAll')}
                        </button>
                      </div>
                      <div className="max-h-[240px] overflow-y-auto thin-scrollbar space-y-2">
                        {activeAnnotations.map((ann) => (
                          <div
                            key={ann.id}
                            className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2 space-y-1.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="inline-flex items-center justify-center shrink-0 min-w-[16px] h-4 px-1 rounded-full bg-[var(--annotation)] text-[var(--annotation-fg)] text-[10px] font-semibold leading-none">
                                  {ann.index}
                                </span>
                                <LongTextTooltip text={ann.excerpt} label={t('chat.composerAnnotationName', { index: ann.index })}>
                                  <span className="truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">
                                    {ann.excerpt}
                                  </span>
                                </LongTextTooltip>
                              </div>
                              <button
                                type="button"
                                aria-label={t('chat.composerDeleteAnnotation', { index: ann.index })}
                                onClick={() => handleComposerDeleteAnnotation(ann.id)}
                                className="shrink-0 bg-transparent border-0 p-0 text-[var(--text-muted)] hover:text-[var(--status-danger)] cursor-pointer"
                              >
                                <X className="icon-12" aria-hidden="true" />
                              </button>
                            </div>
                            <input
                              type="text"
                              value={ann.comment}
                              onChange={(e) => handleComposerUpdateAnnotation(ann.id, e.target.value)}
                              aria-label={t('chat.composerEditAnnotation', { index: ann.index })}
                              className="w-full rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  </Popover>
                  <button
                    type="button"
                    data-testid="composer-annotations-clear"
                    aria-label={t('chat.composerClearAnnotationsCount', { count: activeAnnotations.length })}
                    title={t('chat.composerClearAnnotations')}
                    onClick={handleComposerClearAnnotations}
                    className="inline-flex items-center justify-center border-l border-[var(--annotation-border)] px-1.5 text-[var(--text-secondary)] hover:text-[var(--status-danger)] focus-visible:outline-offset-[-2px] cursor-pointer transition-colors duration-[var(--duration-micro)]"
                  >
                    <X className="icon-12" aria-hidden="true" />
                  </button>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {attachmentError ? (
        <div
          role="status"
          className="flex items-start gap-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]"
        >
          <ShieldAlert className="icon-14 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="min-w-0 break-words whitespace-pre-line select-text">{renderComposerFeedback(attachmentError)}</span>
          <button
            type="button"
            onClick={() => setAttachmentError(null)}
            aria-label={t('chat.composerDismissAttachmentNotice')}
            className="select-none shrink-0 bg-transparent border-0 p-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="icon-12" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {attachmentWarning ? (
        <div
          role="status"
          className="flex items-start gap-1.5 text-[length:var(--fs-xs)] text-[var(--status-warning)]"
        >
          <TriangleAlert className="icon-14 shrink-0 mt-0.5" aria-hidden="true" />
          <span className="min-w-0 break-words whitespace-pre-line select-text">{renderComposerFeedback(attachmentWarning)}</span>
          <button
            type="button"
            onClick={() => setAttachmentWarning(null)}
            aria-label={t('chat.composerDismissNotice')}
            className="select-none shrink-0 bg-transparent border-0 p-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="icon-12" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* 润色按钮在滚动容器外，右侧留出独立的点击区域。 */}
      <div className="relative pr-9">
        {bodyDraft.trim().length > 0 ? (
          <div className="absolute top-1 right-0 z-10">
            <DropdownMenu
              side="top"
              align="end"
              trigger={
                <IconButton
                  label={t('chat.composerPolishInput')}
                  size="sm"
                  disabled={disabled || polish.kind === 'running'}
                >
                  <Wand2 className="icon-16" aria-hidden="true" />
                </IconButton>
              }
            >
              <DropdownGroupLabel>{t('chat.composerPolish')}</DropdownGroupLabel>
              {(['proofread', 'rewrite', 'prompt'] as PolishAction[]).map((action) => (
                <DropdownItem
                  key={action}
                  title={t(POLISH_ACTION_LABEL_KEYS[action])}
                  onSelect={() => void startPolish(action)}
                />
              ))}
            </DropdownMenu>
          </div>
        ) : null}

        <InlineMarkdownInput
          value={bodyDraft}
          sessionKey={sessionId}
          placeholder={prediction?.layer === 'empty' ? '' : placeholder ?? t('chat.composerPlaceholder')}
          predictionSuffix={prediction?.layer === 'suffix' ? prediction.displayText : undefined}
          ariaLabel={ariaLabel}
          suggestionListId={suggestionListId}
          suggestionActiveId={suggestionActiveId}
          disabled={disabled || reclaimingDraft}
          onChange={(nextText) => {
            syncCaret();
            documentRevision.current += 1;
            updateTyping(nextText);
            emitStructuredDraft(nextText);
          }}
          onKeyDown={handleKeyDown}
          onCompositionChange={setImeActive}
          onPasteFiles={handlePasteFiles}
          onPasteImages={handlePasteImages}
          onPasteLongText={handlePasteLongText}
          onOpenLongTextPreview={(chip) => {
            resetLongTextCopy();
            setLongTextPreview(chip);
          }}
          onAtMentionChange={handleAtMentionChange}
          onSlashCommandChange={handleSlashCommandChange}
          slashCommands={inlineSlashCommands}
          focusRef={inlineFocusRef}
          selectionRef={inlineSelectionRef}
        />
        {prediction?.layer === 'suffix' && (
          <div className="sr-only" role="status" data-prediction-announcement="suffix">
            {prediction.displayText} · Tab · {t('chat.predictionAccept')}
          </div>
        )}
        {prediction?.layer === 'empty' && (
          <button
            type="button"
            className="composer-prediction"
            data-local-prediction={prediction.layer}
            title={t('chat.predictionAccept')}
            onMouseDown={event => event.preventDefault()}
            onClick={acceptPrediction}
          >
            <span>{prediction.displayText}</span>
            <kbd>Tab</kbd>
          </button>
        )}
        {slashRange !== null && slashMenu.flatOptions.length > 0 ? (
          <ComposerSlashMenu
            id={`${suggestionsId}-slash`}
            groups={slashMenu.groups}
            flatOptions={slashMenu.flatOptions}
            activeIndex={safeSlashIndex}
            onHighlight={setSlashIndex}
            onSelect={(entry, triggerKey) => {
              void selectSlashOption(entry, triggerKey);
            }}
            onOpenCommandsSettings={() => {
              setSlashRange(null);
              if (onExecuteSlashAction) {
                void onExecuteSlashAction('open_commands', '');
              } else {
                onOpenCommandsSettings?.();
              }
            }}
          />
        ) : null}
        {mentionRange !== null && mentionOptions.length > 0 ? (
          <ComposerMentionMenu
            id={`${suggestionsId}-mention`}
            options={mentionOptions}
            activeIndex={safeMentionIndex}
            onHighlight={setMentionIndex}
            onSelect={selectMentionOption}
          />
        ) : null}
      </div>

      {polish.kind !== 'idle' ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2 space-y-1.5">
          {polish.kind === 'running' ? (
            <div className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <div className="inline-flex items-center gap-2">
                <Loader2 className="icon-14 animate-spin" aria-hidden="true" />
                <span>{t('chat.composerPolishing')}</span>
              </div>
              <button
                type="button"
                onClick={handleCancelPolish}
                className="shrink-0 bg-transparent border-0 p-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)] underline underline-offset-2"
              >
                {t('chat.composerCancel')}
              </button>
            </div>
          ) : polish.kind === 'error' ? (
            <div className="flex items-start gap-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              <span className="min-w-0 flex-1 break-words">{renderComposerFeedback(polish.message)}</span>
              <button
                type="button"
                onClick={() => setPolish({ kind: 'idle' })}
                className="shrink-0 bg-transparent border-0 p-0 cursor-pointer text-[var(--text-muted)] underline underline-offset-2"
              >
                {t('chat.composerClose')}
              </button>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[length:var(--fs-count)] text-[var(--text-muted)] truncate">
                    {t('chat.composerPolishResult', { action: t(POLISH_ACTION_LABEL_KEYS[polish.action]) })}
                  </span>
                  {polish.truncated ? (
                    <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--status-warning)]">
                      {t('chat.composerPolishTruncated')}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    leftIcon={<RotateCcw className="icon-12" aria-hidden="true" />}
                    onClick={() => {
                      setPolish({ kind: 'idle' });
                      setPolishRange(null);
                    }}
                  >
                    {t('chat.composerUndo')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<Check className="icon-12" aria-hidden="true" />}
                    onClick={acceptPolish}
                  >
                    {t('chat.composerAccept')}
                  </Button>
                </div>
              </div>
              <div className="max-h-[160px] overflow-y-auto thin-scrollbar text-[length:var(--fs-xs)] text-[var(--text-primary)] whitespace-pre-wrap break-words">
                {polish.result}
              </div>
              <details className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                <summary className="cursor-pointer select-none">{t('chat.composerOriginal')}</summary>
                <div className="mt-1 whitespace-pre-wrap break-words">{polish.original}</div>
              </details>
            </>
          )}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {/* 「+」：唯一内容与能力入口 */}
          <DropdownMenu
            side="top"
            align="start"
            size="wide"
            trigger={
              <button
                type="button"
                data-composer-add-capabilities
                aria-label={t('chat.composerAddCapabilities')}
                title={t('chat.composerAddCapabilities')}
                className="inline-flex shrink-0 items-center justify-center h-7 w-7 rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
              >
                <Plus className="icon-16" aria-hidden="true" />
              </button>
            }
          >
            <DropdownGroupLabel>{t('chat.composerContent')}</DropdownGroupLabel>
            <DropdownItem
              icon={<Paperclip className="icon-14" aria-hidden="true" />}
              title={t('chat.composerAttachments')}
              subtitle={t('chat.composerAttachmentLimits')}
              onSelect={() => void handlePickFiles()}
            />
            <DropdownSeparator />
            <DropdownGroupLabel>{t('chat.composerCapabilities')}</DropdownGroupLabel>
            <DropdownItem
              icon={<Sparkles className="icon-14" aria-hidden="true" />}
              title={t('chat.composerSkills')}
              subtitle={!onOpenSkills ? t('chat.composerSkillsPlanned') : undefined}
              disabled={!onOpenSkills}
              onSelect={() => onOpenSkills?.()}
            />
            <DropdownItem
              icon={<Globe className="icon-14" aria-hidden="true" />}
              title={t('chat.composerMcp')}
              subtitle={!onOpenMcp ? t('chat.composerMcpPlanned') : undefined}
              disabled={!onOpenMcp}
              onSelect={() => onOpenMcp?.()}
            />
            <DropdownItem
              icon={<Terminal className="icon-14" aria-hidden="true" />}
              title={t('chat.composerCommands')}
              subtitle={!onOpenCommandsSettings ? t('chat.composerCommandsPlanned') : undefined}
              disabled={!onOpenCommandsSettings}
              onSelect={() => onOpenCommandsSettings?.()}
            />
            <DropdownSeparator />
            <DropdownGroupLabel>{t('chat.composerCollaboration')}</DropdownGroupLabel>
            {collaboration ? <>
              <DropdownItem title={t('chat.composerSubagent')} onSelect={() => setCollaborationKind('subagent')} />
              <DropdownItem title={t('chat.composerTeam')} onSelect={() => setCollaborationKind('team')} />
            </> : null}
            <DropdownSeparator />
            <DropdownItem
              icon={<X className="icon-14" aria-hidden="true" />}
              title={t('chat.composerClearInput')}
              disabled={
                bodyDraft.length === 0 &&
                attachments.length === 0 &&
                activeTopLongTexts.length === 0 &&
                activeAnnotations.length === 0
              }
              onSelect={() => {
                attachmentEpochRef.current += 1;
                bodyDraftRef.current = '';
                onDraftChange('');
                setLocalTopLongTexts([]);
                setLocalAnnotations([]);
                broadcastAnnotationsSync([]);
                updateAttachments([]);
                setAttachmentError(null);
                setAttachmentWarning(null);
                setPolish({ kind: 'idle' });
              }}
            />
          </DropdownMenu>

          {collaboration?.selection ? (
            <span
              title={collaborationLabel}
              className="inline-flex h-7 min-w-0 max-w-[10rem] items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] pl-2 text-[length:var(--fs-xs)]"
            >
              <Sparkles className="icon-12 shrink-0" aria-hidden="true" />
              <span className={`composer-secondary-label truncate${isPlanActive && collaborationSelection?.kind === 'team' ? ' text-[var(--status-readonly)]' : ''}`}>
                {collaborationLabel}
              </span>
              <button
                type="button"
                aria-label={t('chat.composerClearCollaboration')}
                title={t('chat.composerClearCollaboration')}
                onClick={() => collaboration.onSelect(null)}
                className="inline-flex h-full w-7 shrink-0 items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <X className="icon-14" aria-hidden="true" />
              </button>
            </span>
          ) : null}
          {collaboration ? <CollaborationPicker kind={collaborationKind} collaboration={collaboration} providers={providers}
            currentProviderId={selectedProviderId} currentModelId={selectedModelId} onClose={() => setCollaborationKind(null)} /> : null}

          <DropdownMenu
            side="top"
            align="start"
            trigger={
              <button
                type="button"
                disabled={permissionLocked}
                aria-label={t('chat.composerPermissionMode', { mode: t(PERMISSION_META[permissionMode].label) })}
                title={permissionLocked ? t('chat.composerPermissionLocked') : `${t(PERMISSION_META[permissionMode].label)} — ${t(PERMISSION_META[permissionMode].description)}`}
                className="inline-flex shrink-0 items-center gap-1.5 h-7 px-2 rounded-[var(--radius-control)] text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color] duration-[var(--duration-micro)]"
              >
                {renderPermissionIcon(permissionMode)}
                {/* 窄化时只留模式图标：文字由容器的宽度查询收起，可访问名称与提示仍是全文。 */}
                <span className={`composer-short-label whitespace-nowrap ${PERMISSION_META[permissionMode].colorClass}`}>
                  {t(PERMISSION_META[permissionMode].shortLabel)}
                </span>
                <ChevronDown className="composer-secondary-label icon-14 text-[var(--text-muted)]" aria-hidden="true" />
              </button>
            }
          >
            <DropdownGroupLabel>{t('chat.composerCurrentPermission')}</DropdownGroupLabel>
            {PERMISSION_MODES.filter(
              (mode) => mode !== 'readOnly' || allowReadOnlyPermission || permissionMode === 'readOnly',
            ).map((mode) => (
              <DropdownItem
                key={mode}
                selected={permissionMode === mode}
                icon={renderPermissionIcon(mode)}
                title={t(PERMISSION_META[mode].label)}
                subtitle={t(PERMISSION_META[mode].description)}
                onSelect={() => requestPermissionMode(mode)}
              />
            ))}
          </DropdownMenu>

          <PluginSlotRenderer
            slot="composer.toolbar"
            compactIconOnly
            className="flex min-w-0 items-center gap-1.5 overflow-x-auto no-scrollbar-x [&>*]:shrink-0 [&_*:focus-visible]:outline-offset-[-2px]"
            plugins={plugins ?? []}
            onAskAi={onAskAi}
            onComposerInsert={handlePluginComposerInsert}
          />

        </div>

        <div className="flex min-w-0 items-center gap-1.5">
          <ModelPicker
            providers={providers}
            modelMetadata={modelMetadata}
            activeProvider={activeProvider}
            activeModelId={activeModelId}
            onSelectModel={onSelectModel}
            routePicker={routePicker}
            orchestratorPicker={orchestratorPicker}
            efforts={supportedEfforts}
            effortValue={effectiveEffortLabel}
            onEffortChange={onReasoningEffortChange}
            effect={reasoningSliderEffect}
            reducedMotion={reducedMotion}
            onOpenProviderSettings={onOpenProviderSettings}
            onOpenUsage={onOpenUsage}
            open={modelPickerOpen}
            onOpenChange={(next) => {
              setModelPickerOpen(next);
              if (!next) setModelPickerInitialQuery(undefined);
            }}
            initialQuery={modelPickerInitialQuery}
          />
          {voicePluginActive ? (
            <ComposerVoiceButton
              buttonRef={voiceButtonRef}
              key={sessionId ?? undefined}
              checkInstalled={async () => {
                const status = await fetchVoiceEngineStatus();
                return status.installed;
              }}
              onRequestInstall={() => setVoiceNoticeOpen(true)}
              onSegments={(texts) => {
                const current = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current;
                const joined = texts.join('\n');
                emitStructuredDraft(current.trim() ? `${current}\n${joined}` : joined);
              }}
              disabled={disabled}
            />
          ) : null}
          {isRunning ? (
            <IconButton
              label={t('chat.composerStop')}
              variant="secondary"
              size={canQueue ? 'sm' : 'md'}
              onClick={onStop}
              disabled={!onStop}
            >
              <Square className={`${canQueue ? 'icon-12' : 'icon-16'} fill-current`} aria-hidden="true" />
            </IconButton>
          ) : null}
          {isRunning && canQueue ? (
            <IconButton
              label={t('chat.composerSendSteer')}
              variant="secondary"
              size="md"
              onClick={() => void triggerQueued('inject')}
            >
              <ListPlus className="icon-18" aria-hidden="true" />
            </IconButton>
          ) : null}
          {!isRunning ? (
            <IconButton
              label={blockingReason ?? t('chat.composerSend')}
              variant={canSend ? 'primary' : 'secondary'}
              size="md"
              disabled={!canSend}
              onClick={() => void triggerSend()}
            >
              <ArrowUp className="icon-18" aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      </div>

      <ModalDialog
        open={voiceNoticeOpen}
        onOpenChange={setVoiceNoticeOpen}
        title={t('chat.composerVoice')}
        maxWidthClass="max-w-[520px]"
        footer={
          <Button size="sm" variant="secondary" onClick={() => setVoiceNoticeOpen(false)}>
            {t('chat.composerClose')}
          </Button>
        }
      >
        <VoicePanel
          onInsertText={(text) => {
            // 读编辑器实时正文：React 的 draft 是异步 state，可能落后于刚输入/粘贴的内容。
            const current = inlineSelectionRef.current?.liveText?.() ?? bodyDraftRef.current ?? '';
            const next = current.trim() ? `${current}\n${text}` : text;
            emitStructuredDraft(next);
          }}
          onClose={() => setVoiceNoticeOpen(false)}
        />
      </ModalDialog>

      <ModalDialog
        open={longTextPreview !== null}
        onOpenChange={(open) => {
          if (!open) {
            setLongTextPreview(null);
            resetLongTextCopy();
          }
        }}
        title={longTextPreview?.label ?? t('chat.composerLongText')}
        description={
          longTextPreview
            ? t('chat.composerLongTextCount', { count: longTextPreview.charCount.toLocaleString(locale) })
            : undefined
        }
        maxWidthClass="max-w-[680px]"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              leftIcon={
                longTextCopyState === 'copied' ? (
                  <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
                ) : (
                  <Copy className="icon-12" aria-hidden="true" />
                )
              }
              onClick={() => {
                if (!longTextPreview) return;
                const text = longTextPreview.fullText;
                const requestId = ++longTextCopyRequestRef.current;
                if (longTextCopyTimerRef.current !== null) {
                  window.clearTimeout(longTextCopyTimerRef.current);
                  longTextCopyTimerRef.current = null;
                }
                void copyTextToClipboard(text).then((ok) => Boolean(ok), () => false).then((ok) => {
                  if (requestId !== longTextCopyRequestRef.current) return;
                  setLongTextCopyState(ok ? 'copied' : 'failed');
                  longTextCopyTimerRef.current = window.setTimeout(() => {
                    longTextCopyTimerRef.current = null;
                    setLongTextCopyState('idle');
                  }, ok ? 1600 : 2400);
                });
              }}
            >
              {longTextCopyState === 'copied'
                ? t('chat.composerCopied')
                : longTextCopyState === 'failed'
                  ? t('chat.composerCopyFailed')
                  : t('chat.composerCopyText')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setLongTextPreview(null);
                resetLongTextCopy();
              }}
            >
              {t('chat.composerClose')}
            </Button>
          </>
        }
      >
        <pre className="m-0 max-h-[60vh] overflow-y-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-[family-name:var(--font-sans)] text-[length:var(--fs-sm)] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words">
          {longTextPreview?.fullText ?? ''}
        </pre>
      </ModalDialog>
      </div>
    </div>
  );
});
