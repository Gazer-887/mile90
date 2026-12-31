import { useScopedBackgroundTasks } from '@renderer/hooks/useScopedBackgroundTasks';
import { dedupePendingAttentionItems } from '@renderer/utils/attention-state';
import type { AppSettings } from '@shared/desktop.js';
import type { OpenChatFile } from '@renderer/hooks/useWorkbenchActions';
import type { VaultCredentialRequest } from '@shared/vault';
import { VaultRequestCard } from '@renderer/components/chat/VaultRequestCard';
import { useI18n } from '@renderer/i18n';
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CornerDownLeft, GripVertical, Loader2, MessagesSquare, Plus, RefreshCw, ShieldAlert, X } from 'lucide-react';
import type {
  ApprovalRequest,
  AttachmentInput,
  BtwHandbackProposal,
  ResolveBtwHandbackInput,
  FileChange,
  PermissionMode,
  ProviderConfigPublic,
  Session,
  SessionDetail,
  ContextXraySettingsSection,
  SubagentRunRecord,
  SlashCommandEntry,
  SubmitApprovalInput,
  UserQuestionRequest,
} from '@shared/contracts';
import type { AnnotationChipItem } from '@shared/composer-chips';
import type { ReasoningSliderEffect } from '@shared/desktop';
import { decodeComposerDraft, encodeComposerDraft, extractAnnotationsBlock, buildQuoteChipLabel, extractUserMessageMeta, packMessageForSend, unwrapAllComposerChips, type QuoteChipInput } from '@shared/composer-chips';
import type { ModelRouteGroup } from '@shared/contracts';
import type { ModelReference } from '@shared/model-config/types';
import type { ModelMetadata } from '@renderer/types/bridge';
import {
  createProviderPreflightError,
  fetchPendingApprovals,
  getBridgeOrNull,
  retryCommandDirect,
} from '@renderer/services/host-bridge';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { commandListOverview } from '@renderer/services/command-host';
import { applyComposerModeControl, composerModeIntent, readComposerModeControl, readComposerSlashIntent } from '@renderer/services/composer-slash-intent';
import { executeCollaborationCommand, prepareCollaborationTeam } from '@renderer/services/collaboration-command';
import { createAutomaticTeamSelection } from '@renderer/services/auto-team';
import { createDirectSendRequestId } from '@renderer/services/initial-send-recovery';
import { workbenchTabTitle } from '@shared/workbench-window';
import { useSessionConcurrencyNotice } from '@renderer/services/session-concurrency';
import { useWorkbenchLayout } from '@renderer/hooks/useWorkbenchLayout';
import { resolveSupportedEfforts } from '@renderer/services/model-efforts';
import { applyRunEventToDetail, describeQueueFailure, isQueueSnapshotEvent } from '@renderer/utils/events';
import { toolDisplayName } from '@renderer/utils/tool-display-name';
import { collectApprovalNotices, partitionApprovals } from '@renderer/utils/approval';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import {
  DEFAULT_WINDOW_FRAME_HEIGHT,
  readWindowFrameHeight,
} from '@renderer/components/common/WindowFrame';
import { IconButton } from '@renderer/components/ui/IconButton';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { useToast } from '@renderer/components/ui/Toast';
import { ApprovalPager } from '@renderer/components/chat/ApprovalBanner';
import { SessionGrantsCapsule } from '@renderer/components/chat/SessionGrantsCapsule';
import { FindBar, type FindTarget } from '@renderer/components/chat/FindBar';
import { restoreFocusSafely, shouldYieldEscapeForLayer, shouldYieldTabForLayer } from '@renderer/services/overlay-escape';
import { QuestionCard, questionVoiceEnabled } from '@renderer/components/chat/QuestionCard';
import { SESSION_PANEL_SHORTCUT_EVENT } from '@renderer/services/shortcut-engine';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';
import { notifySessionPathGrantsChanged, useSessionPathGrants } from '@renderer/hooks/useSessionPathGrants';
import { Composer, markComposerSendErrorSurfaced, type ComposerHandle } from '@renderer/components/chat/Composer';
import { TurnRecoveryBar } from '@renderer/components/chat/GoalRecoveryBar';
import { buildSlashCommandToneMap } from '@renderer/components/chat/composer-slash';
import { useTurnContinuation } from '@renderer/hooks/useTurnContinuation';
import type { TodoScratchpad } from './ComposerWorkBar';
import { interruptedTurnId, TimelineJumpButton, TimelineList, type TimelinePreview } from '@renderer/components/chat/TimelineList';
import { AttachmentPreview } from './AttachmentPreview';
import { HardwareStatusChip } from './HardwareStatusChip';
import { collectUsedSkillSlugs } from './composer-twin-rail';
import { useTwinRailPopoverController } from './TwinRailPopover';
import { SubagentSessionTabView } from './SubagentSessionTabView';
import { buildCreateTeamInput, TeamBoardView } from '@renderer/components/team/TeamBoardView';
import { useMemberPendingApprovals } from '@renderer/components/team/team-approvals';
import { memberDisplayName } from '@renderer/components/team/team-view-model';
import { useWorkspaceExtensions } from '@renderer/hooks/useWorkspaceExtensions';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID, HARDWARE_DIAGNOSTICS_SLOT_ID } from '@shared/plugin';
import { UsageBar } from '@renderer/components/chat/UsageBar';
import { mergeSubagentsToTeam, respondSubagentApproval, stopSubagentRun, useSubagentSessionState } from './subagent-store';
import { createTeam, disbandTeam, refreshTeam, resumeTeamAll, setTeamReadonly, stopTeamAll, useTeamSnapshot } from '@renderer/components/team/team-store';
import { ComposerTwinRailTeam } from '@renderer/components/chat/ComposerTwinRailTeam';

/**
 * 应用内浮层承载侧边对话（Design.md §104）：
 * - 独立 session：从主会话的完成历史派生，后续消息、草稿、权限和用量独立保存；
 * - 会话由当前窗口控制，不拖出 OS 窗口；
 * - 关闭时先说明草稿与运行状态：草稿落盘保留，运行中的回复按用户确认停止。
 */

const PANEL_MARGIN = 8;
const isBranchRunning = (status?: Session['status']) => status === 'running' || status === 'waitingApproval';

function trackPanelDrag(apply: (event: MouseEvent) => void, finish: () => void): () => void {
  let frame: number | undefined;
  let latest: MouseEvent | undefined;
  const flush = () => {
    frame = undefined;
    if (latest) apply(latest);
    latest = undefined;
  };
  const onMove = (event: MouseEvent) => {
    latest = event;
    if (frame === undefined) frame = window.requestAnimationFrame(flush);
  };
  const onUp = () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    flush();
    finish();
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  return () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
}

export const COMPOSER_SETTINGS_CHANNEL = 'jsll:composer-settings';

const MIN_PANEL_WIDTH = 320;
const DEFAULT_PANEL_WIDTH = 420;
/** 窄窗阈值：与主壳「窄窗用覆盖式侧栏」同一口径，窄于此浮层占满可用宽度。 */
const NARROW_VIEWPORT = 760;
const PANEL_TOP = `calc(var(--topbar-h) + ${PANEL_MARGIN}px)`;
export { DEFAULT_WINDOW_FRAME_HEIGHT, readWindowFrameHeight };

export function clampFloatingPanelOffset(params: {
  baseLeft: number;
  baseTop: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  /** 单层顶栏的实际高度。 */
  frameHeight: number;
  nextX: number;
  nextY: number;
  margin?: number;
}): { x: number; y: number } {
  const margin = params.margin ?? PANEL_MARGIN;
  const minTop = Math.max(0, params.frameHeight) + margin;
  const maxX = Math.max(0, params.baseLeft + params.width - (params.viewportWidth - margin));
  const minX = -params.baseLeft + margin;
  const maxY = Math.max(0, params.viewportHeight - margin - (params.baseTop + params.height));
  const minY = Math.min(maxY, minTop - params.baseTop);
  return {
    x: Math.min(maxX, Math.max(minX, params.nextX)),
    y: Math.min(maxY, Math.max(minY, params.nextY)),
  };
}

export interface SideConversationPanelProps {
  onOpenWorkspaceFile?: OpenChatFile;
  onFileRefError?: (err: unknown) => void;
  parentSession: Session;
  pathPolicyVersion?: string;
  request?: { sessionId?: string } | null;
  onInsertToMain?: (quote: QuoteChipInput) => void | boolean | Promise<void | boolean>;
  onHandbackInserted?: (proposal: BtwHandbackProposal) => void | Promise<void>;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  routeGroups?: readonly ModelRouteGroup[];
  modelReference: ModelReference | null;
  /** 创建时继承主会话当前选中的模型；侧边切换不影响主会话。 */
  initialProviderId: string | null;
  initialModelId: string | null;
  initialReasoningEffort: string | null;
  reasoningSliderEffect: ReasoningSliderEffect;
  reducedMotion: boolean;
  workingStatusStyle?: AppSettings['workingStatusStyle'];
  showTodoCardInTimeline?: boolean;
  outputMotion?: AppSettings['outputMotion'];
  stepDisplayLevel?: AppSettings['stepDisplayLevel'];
  stepAutoCollapse?: AppSettings['stepAutoCollapse'];
  collapsedReplyRetention?: AppSettings['collapsedReplyRetention'];
  viewportWidth: number;
  onOpenProviderSettings: () => void;
  onOpenComposerSettings?: (section: ContextXraySettingsSection | 'agents-plugins') => void;
  showHardwareStatusBar?: boolean;
  hardwareActionInFlight?: React.RefObject<boolean>;
  /** 打开文件更改：由外层收起浮层后在工作台打开，避免把侧边更改误归到主会话。 */
  onOpenSubagentSession?: (run: SubagentRunRecord) => void;
  onOpenFileDiff: (change: FileChange) => void;
  onOpenWorkbenchPreview?: (preview: TimelinePreview, sessionId: string) => void;
  onOpenScratchpad?: () => void;
  approvalKeyboard?: boolean;
  onCreateScratchpadNote?: TodoScratchpad['create'];
  onRequestClose: () => void;
  initialNewBranchDraft?: string;
  onNewBranchDraftChange?: (draft: string) => void;
  /**
   * 内嵌在工作台页签里：取消浮层的固定定位、拖拽与焦点陷阱，
   * 其余行为（独立 session、模型、草稿、审批、用量）完全不变。
   */
  embedded?: boolean;
  reserveWindowControls?: boolean;
  windowId?: string;
  mainConversation?: boolean;
  closeLabel?: string;
}

export interface SideConversationPanelHandle {
  openFind?: () => void;
  focusComposer?: () => void;
  openModelPicker?: () => void;
  toggleVoice?: () => void;
  /** 外层按钮触发收起：走同一套草稿/运行确认流程，而不是直接卸载。 */
  requestClose: () => void;
  flushDraft?: () => Promise<boolean>;
}

export const SideConversationPanel = forwardRef<
  SideConversationPanelHandle,
  SideConversationPanelProps
>(function SideConversationPanel(
  {
    parentSession, request, onInsertToMain, onHandbackInserted, pathPolicyVersion,
    providers,
    modelMetadata,
    modelReference,
    routeGroups,
    initialProviderId,
    initialModelId,
    initialReasoningEffort,
    reasoningSliderEffect,
    reducedMotion,
    workingStatusStyle, showTodoCardInTimeline, outputMotion,
    stepDisplayLevel, stepAutoCollapse, collapsedReplyRetention,
    viewportWidth,
    onOpenWorkspaceFile,
    onFileRefError,
    onOpenProviderSettings,
    onOpenComposerSettings,
    showHardwareStatusBar = false,
    hardwareActionInFlight,
    onOpenSubagentSession,
    onOpenFileDiff,
    onOpenWorkbenchPreview,
    onOpenScratchpad,
    onCreateScratchpadNote,
    onRequestClose,
    initialNewBranchDraft = '',
    onNewBranchDraftChange,
    embedded = false,
    reserveWindowControls = false,
    windowId = 'main',
    mainConversation = false,
    approvalKeyboard = true,
    closeLabel,
  },
  ref,
) {
  const titleId = useId();
  const { t } = useI18n();
  const privacy = usePrivacyMask();
  const toast = useToast();
  const concurrentPeer = useSessionConcurrencyNotice(mainConversation ? parentSession : null, useWorkbenchLayout());
  const dialogRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // 取回排队消息要落进本面板自己的输入台，不能借用主窗的 ref。
  const sideComposerRef = useRef<ComposerHandle | null>(null);

  const [sideSessionId, setSideSessionId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const ownerId = detail?.session.id;
  const openOwnedFile = useCallback((path: string, line?: number, column?: number, endLine?: number) => {
    if (ownerId) onOpenWorkspaceFile?.(path, line, column, endLine, ownerId);
  }, [onOpenWorkspaceFile, ownerId]);
  const subagentSnapshot = useSubagentSessionState(sideSessionId);
  const { backgroundTasks, loadTail } = useScopedBackgroundTasks(sideSessionId, () =>
    toast?.show({ tone: 'error', message: t('chat.backgroundFailure') }));
  const teamSnapshot = useTeamSnapshot(sideSessionId);
  const railController = useTwinRailPopoverController();
  const closeRail = railController.setOpen;
  const [assetPreview, setAssetPreview] = useState<{ path: string; sha256: string | null } | null>(null);
  const [teamBoardOpen, setTeamBoardOpen] = useState(false);
  const [openedSubagent, setOpenedSubagent] = useState<SubagentRunRecord | null>(null);
  useEffect(() => {
    closeRail(null);
    setAssetPreview(null);
    setTeamBoardOpen(false);
    setOpenedSubagent(null);
  }, [sideSessionId, closeRail]);
  const memberApprovals = useMemberPendingApprovals(teamSnapshot, memberDisplayName);
  const team = teamSnapshot.team;
  const extensions = useWorkspaceExtensions({ settingsOpen: false }, { activeWorkspaceRoot: parentSession.workspaceRoot });
  const localHardwareAction = useRef(false);
  const teamUsage = teamSnapshot.team && teamSnapshot.status ? {
    title: teamSnapshot.team.title,
    memberUsage: teamSnapshot.status.memberUsage,
    totalUsage: teamSnapshot.status.totalUsage,
  } : null;

  const continuationDetail = detail?.session.id === parentSession.id ? detail : null;
  const turnContinuation = useTurnContinuation(mainConversation ? parentSession.id : null, {
    sessionStatus: continuationDetail?.session.status ?? parentSession.status,
    latestTurnId: continuationDetail?.turns.findLast((turn) => !turn.id.startsWith('manual_'))?.id ?? null,
  });
  const { pauseForTyping } = turnContinuation;
  const resumeStoppedTurn = detail?.session.id === sideSessionId && detail && !detail.queuePaused &&
    (turnContinuation.state?.kind === 'empty' || !turnContinuation.suppressLegacyGoalRecovery)
    ? interruptedTurnId(detail.session.status, detail.turns, detail.messages)
    : null;
  const [vaultRows, setVaultRows] = useState<VaultCredentialRequest[]>([]);
  const liveVault = vaultRows.filter(r => mainConversation && r.sessionId === sideSessionId && r.windowId === windowId);
  const [pendingQuestions, setPendingQuestions] = useState<UserQuestionRequest[]>([]);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findJumpId, setFindJumpId] = useState<string | null>(null);
  const [findTarget, setFindTarget] = useState<FindTarget | null>(null);
  useEffect(() => {
    setFindTarget(null);
    setFindQuery('');
    setFindJumpId(null);
  }, [detail?.session.id]);
  const [slashCommands, setSlashCommands] = useState<SlashCommandEntry[]>([]);
  const slashCommandTones = useMemo(() => buildSlashCommandToneMap(slashCommands), [slashCommands]);
  useEffect(() => {
    if (!mainConversation) return;
    let active = true;
    void commandListOverview(parentSession.workspaceRoot).then(result => {
      if (active) setSlashCommands(result.data?.commands ?? []);
    });
    return () => { active = false; };
  }, [mainConversation, parentSession.workspaceRoot]);
  const openPanelFind = useCallback(() => {
    setFindOpen(true);
    dialogRef.current?.querySelector?.<HTMLInputElement>('[data-find-bar="true"] input')?.focus();
  }, []);
  useEffect(() => {
    const panel = dialogRef.current;
    if (!panel) return;
    const shortcut = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      if (action === 'session.toggleVoice') sideComposerRef.current?.toggleVoice?.();
      if (action === 'session.find') openPanelFind();
      if (!mainConversation) return;
      if (action === 'session.focusComposer') sideComposerRef.current?.focus();
      if (action === 'session.openModelPicker') sideComposerRef.current?.openModelPicker?.();
    };
    panel.addEventListener(SESSION_PANEL_SHORTCUT_EVENT, shortcut);
    return () => panel.removeEventListener(SESSION_PANEL_SHORTCUT_EVENT, shortcut);
  }, [mainConversation, openPanelFind]);
  const pathGrants = useSessionPathGrants(
    detail?.session.id === sideSessionId && (mainConversation || detail.btwPrefixTurnSeq !== undefined) ? sideSessionId : null,
    pathPolicyVersion,
  );
  const [branches, setBranches] = useState<Session[]>([]);
  const [closedBranches, setClosedBranches] = useState<ReadonlySet<string>>(() => new Set());
  const closedBranchesRef = useRef(closedBranches);
  closedBranchesRef.current = closedBranches;
  const visibleBranches = branches.filter(branch => !closedBranches.has(branch.id));
  const [closeBranchId, setCloseBranchId] = useState<string | null>(null);
  const [handbacks, setHandbacks] = useState<Record<string, BtwHandbackProposal>>({});
  const [handbackBusy, setHandbackBusy] = useState<string | null>(null);
  const handbackInFlight = useRef(false);
  const [syncSessions, setSyncSessions] = useState<ReadonlySet<string>>(() => new Set());
  const syncedRefs = useRef(new Set<string>());
  const [writeHintId, setWriteHintId] = useState<string | null>(null);
  const branchTabsRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ id?: string | null }>({
    id: request?.sessionId !== undefined ? request.sessionId : initialNewBranchDraft ? null : undefined,
  });
  const lastRequest = useRef(request);
  const initialModel = useRef({ providerId: initialProviderId, modelId: initialModelId, routeGroupId: parentSession.routeGroupId });
  initialModel.current = { providerId: initialProviderId, modelId: initialModelId, routeGroupId: parentSession.routeGroupId };
  const newBranchDraft = useRef(initialNewBranchDraft);
  const selectionSequence = useRef(0);
  const creating = useRef(false);
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  const [draft, setDraft] = useState(initialNewBranchDraft);
  const [draftSaveFailed, setDraftSaveFailed] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const [resizing, setResizing] = useState(false);
  // 宽窗下浮岛可用头部把手拖动位置（transform 位移，不改布局尺寸）；窄窗固定占满。
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragStateRef = useRef<{
    pointerX: number;
    pointerY: number;
    offsetX: number;
    offsetY: number;
    baseLeft: number;
    baseTop: number;
    width: number;
    height: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  // 侧边会话独立模型选择：初值继承主会话，切换只作用于本浮层。
  const [sideRouteGroupId, setSideRouteGroupId] = useState<string | null>(parentSession.routeGroupId ?? null);
  const routeSavePending = useRef(false);
  const [sideProviderId, setSideProviderId] = useState<string | null>(initialProviderId);
  const [sideModelId, setSideModelId] = useState<string | null>(initialModelId);
  const [sideReasoningEffort, setSideReasoningEffort] = useState<string | null>(
    initialReasoningEffort,
  );

  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = sideSessionId;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftTimerRef = useRef<number | null>(null);
  const savedDraftRef = useRef(initialNewBranchDraft);
  const draftWriteRef = useRef<Promise<boolean> | null>(null);
  const attachmentWriteRef = useRef<Promise<boolean> | null>(null);
  // 收起浮层后要接续的动作（例如打开文件）：确认流程走完再执行。
  const afterCloseRef = useRef<(() => void) | null>(null);

  const running = isBranchRunning(detail?.session.status);
  const hasDraft = draft.trim().length > 0;
  const legacy = !mainConversation && detail !== null && detail.btwPrefixTurnSeq === undefined;
  const inheritedTurnIds = new Set(detail?.turns.filter(turn => turn.seq <= (detail.btwPrefixTurnSeq ?? 0)).map(turn => turn.id));

  // 内嵌在页签里时宽度由工作台决定，不再走浮层的窄窗规则。
  const narrow = !embedded && viewportWidth <= NARROW_VIEWPORT;
  const maxPanelWidth = Math.max(MIN_PANEL_WIDTH, viewportWidth - PANEL_MARGIN * 3);
  const effectiveWidth = Math.min(panelWidth, maxPanelWidth);


  // 打开即把焦点放进浮层（模态交互要求），加载完成后由下方逻辑转到输入框。
  useEffect(() => {
    const root = dialogRef.current;
    if (!root) return;
    const first = root.querySelector<HTMLElement>(
      'button:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (!mainConversation) first?.focus();
  }, [mainConversation]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPendingApprovals([]);
    setPendingQuestions([]);
    void (async () => {
      const bridge = getBridgeOrNull();
      if (!bridge?.getSession || (!mainConversation && !bridge.listSideSessions)) throw new Error(t('chat.sideUnavailable'));
      const existing = mainConversation ? [] : await bridge.listSideSessions!(parentSession.id);
      const target = mainConversation ? parentSession
        : selection.id === undefined ? existing.findLast(session => !closedBranchesRef.current.has(session.id)) : existing.find(session => session.id === selection.id);
      const loaded = target ? await bridge.getSession(target.id) : null;
      if (target && !loaded) throw new Error(t('chat.sideLoadFailed'));
      if (cancelled) return;
      setBranches(existing);
      sessionIdRef.current = loaded?.session.id ?? null;
      setSideSessionId(sessionIdRef.current);
      setDetail(loaded);
      setSideRouteGroupId(loaded ? loaded.session.routeGroupId ?? null : initialModel.current.routeGroupId ?? null);
      const saved = loaded?.session.draftText ?? newBranchDraft.current;
      savedDraftRef.current = saved;
      draftRef.current = saved;
      setDraft(saved);
      setDraftSaveFailed(false);
      const last = loaded?.turns.at(-1);
      setSideProviderId(loaded?.session.providerId ?? last?.providerId ?? initialModel.current.providerId);
      setSideModelId(loaded?.session.modelId ?? last?.modelId ?? initialModel.current.modelId);
      setLoading(false);
      window.setTimeout(() => {
        if (!cancelled && !mainConversation) {
          if (sideComposerRef.current) sideComposerRef.current.focus();
          else textareaRef.current?.focus();
        }
      }, 30);
      if (loaded?.approvalAudits.some(audit => audit.decision === 'pending')) {
        const approvals = await fetchPendingApprovals(loaded.session.id).catch(() => null);
        if (!cancelled && approvals) setPendingApprovals(approvals.supported ? approvals.requests : []);
      }
      if (mainConversation && loaded) {
        const questions = await bridge.getPendingQuestions?.(loaded.session.id).catch(() => []);
        if (!cancelled && questions) setPendingQuestions(questions);
      }
    })().catch((err: unknown) => {
      if (!cancelled) { setError(err); setLoading(false); }
    });
    return () => { cancelled = true; };
  }, [parentSession.id, selection, attempt, mainConversation]);

  const detailRefreshSeqRef = useRef(0);
  const modeGoalSeqRef = useRef(0);
  const refreshDetail = useCallback(async (sessionId: string, queueOnly = false) => {
    const seq = ++detailRefreshSeqRef.current;
    const goalSeqAtStart = modeGoalSeqRef.current;
    try {
      const bridge = getBridgeOrNull();
      const latest = queueOnly ? null : await bridge?.getSession?.(sessionId);
      const snapshot = queueOnly ? await (bridge?.getQueueSnapshot?.(sessionId) ?? bridge?.getSession?.(sessionId)) : latest;
      if (!snapshot || sessionIdRef.current !== sessionId || detailRefreshSeqRef.current !== seq) return;
      setDetail((prev) => {
        if (latest) {
          if (prev && prev.session.id === sessionId && modeGoalSeqRef.current !== goalSeqAtStart) {
            return {
              ...latest,
              goal: prev.goal,
              session: { ...latest.session, workMode: prev.session.workMode },
            };
          }
          return latest;
        }
        return prev && {
          ...prev,
          queuedMessages: snapshot.queuedMessages,
          queuePaused: snapshot.queuePaused,
          draftAttachments: snapshot.draftAttachments,
        };
      });
    } catch {
      // 读取失败保留当前会话状态。
    }
  }, []);

  const branchSubscriptionKey = Array.from(new Set([
    ...visibleBranches.map(branch => branch.id),
    ...(request?.sessionId && !closedBranches.has(request.sessionId) ? [request.sessionId] : []),
  ])).join('\n');
  useEffect(() => {
    const subscribe = getBridgeOrNull()?.subscribe;
    if (!subscribe || !branchSubscriptionKey) return;
    const off = branchSubscriptionKey.split('\n').map(id => subscribe(id, event => {
      if (event.type === 'session.status') {
        const { status } = event.payload;
        setBranches(current => current.map(branch => branch.id === id ? { ...branch, status } : branch));
      } else if (event.type === 'btw.handback_proposed' && event.payload.parentSessionId === parentSession.id) {
        const proposal = event.payload;
        setHandbacks(current => ({ ...current, [id]: proposal }));
      }
    }));
    return () => off.forEach(unsubscribe => unsubscribe());
  }, [branchSubscriptionKey, parentSession.id]);

  useEffect(() => {
    branchTabsRef.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [sideSessionId, branchSubscriptionKey]);

  // 订阅侧边会话事件：与主会话同一套 ensure/subscribe 通道，按 sideSessionId 独立累积。
  useEffect(() => {
    if (!sideSessionId) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.subscribe) return;
    const targetId = sideSessionId;
    let cancelled = false;

    let vaultChanged = false;
    if (mainConversation) void bridge.vaultListPendingRequests?.(targetId).then(rows => {
      if (!cancelled && !vaultChanged) setVaultRows(rows);
    }).catch(setError);
    const unsubscribe = bridge.subscribe(targetId, (event) => {
      if (mainConversation && event.sessionId === targetId) {
        if (event.type === 'vault.requested' && event.payload.request.windowId === windowId) {
          vaultChanged = true;
          setVaultRows(prev => [...prev.filter(r => r.id !== event.payload.request.id), event.payload.request]);
        } else if (event.type === 'vault.resolved') {
          vaultChanged = true;
          setVaultRows(prev => prev.filter(r => r.id !== event.payload.requestId));
        }
      }
      if (event.type === 'session.goal_changed' || event.type === 'session.orchestrator_changed') {
        modeGoalSeqRef.current += 1;
      }
      if (event.type === 'approval.requested') {
        const request = event.payload.request;
        setPendingApprovals((prev) =>
          prev.some((r) => r.id === request.id) ? prev : [...prev, request],
        );
      } else if (event.type === 'approval.resolved') {
        const resolvedId = event.payload.audit.approvalId;
        setPendingApprovals((prev) => prev.filter((r) => r.id !== resolvedId));
      } else if (mainConversation && event.type === 'question.requested') {
        const request = event.payload.request;
        setPendingQuestions(previous => previous.some(item => item.id === request.id) ? previous : [...previous, request]);
      } else if (mainConversation && event.type === 'question.resolved') {
        setPendingQuestions(previous => previous.filter(request => request.id !== event.payload.requestId));
      }

      setDetail((prev) =>
        prev && prev.session.id === targetId ? applyRunEventToDetail(prev, event) : prev,
      );

      if (isQueueSnapshotEvent(event)) void refreshDetail(targetId, true);
      if (event.type === 'queue.failed') setError(new Error(describeQueueFailure(event.payload)));

      if (
        mainConversation &&
        bridge.getSession &&
        (
          event.type === 'turn.completed' ||
          event.type === 'turn.stopped' ||
          event.type === 'turn.failed'
        )
      ) {
        const seqAtStart = modeGoalSeqRef.current;
        void bridge
          .getSession(targetId)
          .then((latest) => {
            if (cancelled || !latest) return;
            setDetail((prev) =>
              prev && prev.session.id === targetId
                ? {
                  ...prev,
                  todos: latest.todos,
                  turns: latest.turns,
                  ...(modeGoalSeqRef.current === seqAtStart
                    ? {
                      goal: latest.goal,
                      session: { ...prev.session, workMode: latest.session.workMode },
                    }
                    : {}),
                }
                : prev,
            );
          })
          .catch(() => {
            // 详情刷新失败保留实时事件累积状态。
          });
      }

      if (
        event.type === 'usage.recorded' ||
        event.type === 'turn.completed' ||
        event.type === 'turn.stopped' ||
        event.type === 'turn.failed'
      ) {
        if (!bridge.getUsage) return;
        void bridge
          .getUsage(targetId)
          .then((usage) => {
            setDetail((prev) =>
              prev && prev.session.id === targetId ? { ...prev, usage } : prev,
            );
          })
          .catch(() => {
            // 瞬时用量刷新失败保留现有读数。
          });
      }
    });
    if (mainConversation) void bridge.ensureSessionEvents?.(targetId).catch(setError);

    return () => {
      cancelled = true;
      detailRefreshSeqRef.current += 1;
      unsubscribe();
    };
  }, [mainConversation, refreshDetail, sideSessionId, windowId]);

  // 草稿独立保存：按侧边 sessionId 走同一 saveDraft 通道，防抖 300ms。
  const saveDraftNow = useCallback((force = false) => {
    const id = sessionIdRef.current;
    const snapshot = draftRef.current;
    const previous = draftWriteRef.current;
    if (!id) return Promise.resolve(true);
    const write = (async () => {
      await previous;
      if (sessionIdRef.current !== id) return false;
      if (!force && savedDraftRef.current === snapshot) return true;
      const bridge = getBridgeOrNull();
      try {
        if (!bridge?.saveDraft) throw new Error();
        await bridge.saveDraft({ sessionId: id, text: snapshot });
        if (sessionIdRef.current === id) {
          savedDraftRef.current = snapshot;
          if (draftRef.current === snapshot) setDraftSaveFailed(false);
        }
        return true;
      } catch {
        if (sessionIdRef.current === id) setDraftSaveFailed(true);
        return false;
      }
    })();
    draftWriteRef.current = write;
    void write.then(() => { if (draftWriteRef.current === write) draftWriteRef.current = null; });
    return write;
  }, []);

  const flushDraftIfPending = useCallback(async () => {
    const pendingTimer = draftTimerRef.current;
    if (pendingTimer !== null) {
      window.clearTimeout(pendingTimer);
      draftTimerRef.current = null;
    }
    if (!sessionIdRef.current) return true;
    const snapshot = draftRef.current;
    const composerAttachmentsSaved = await sideComposerRef.current?.flushDraftAttachments?.();
    const attachmentWrite = attachmentWriteRef.current;
    const [textSaved, attachmentsSaved] = await Promise.all([
      saveDraftNow(pendingTimer !== null), attachmentWrite ?? true,
    ]);
    if (composerAttachmentsSaved === false) return false;
    return textSaved && attachmentsSaved && snapshot === draftRef.current &&
      (attachmentWriteRef.current === null || attachmentWriteRef.current === attachmentWrite);
  }, [saveDraftNow]);

  const selectBranch = useCallback((id: string | null) => {
    const sequence = ++selectionSequence.current;
    void flushDraftIfPending().then(saved => {
      if (!saved || sequence !== selectionSequence.current) return;
      if (id) setClosedBranches(current => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      setSelection({ id });
    });
  }, [flushDraftIfPending]);

  useEffect(() => {
    if (!request || request === lastRequest.current) return;
    lastRequest.current = request;
    if (request.sessionId) selectBranch(request.sessionId);
    else selectBranch(null);
  }, [request, selectBranch]);

  const handleDraftChange = useCallback((next: string) => {
    pauseForTyping();
    draftRef.current = next;
    if (!sessionIdRef.current) {
      newBranchDraft.current = next;
      onNewBranchDraftChange?.(next);
    }
    setDraft(next);
    setDraftSaveFailed(false);
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
    }
    draftTimerRef.current = window.setTimeout(() => {
      draftTimerRef.current = null;
      void saveDraftNow(true);
    }, 300);
  }, [onNewBranchDraftChange, pauseForTyping, saveDraftNow]);

  const annotations = useMemo(() => decodeComposerDraft(draft).annotations, [draft]);
  const updateAnnotations = (update: (current: AnnotationChipItem[]) => AnnotationChipItem[]) => {
    const current = decodeComposerDraft(draftRef.current);
    handleDraftChange(encodeComposerDraft({
      ...current,
      annotations: update(current.annotations).map((item, index) => ({ ...item, index: index + 1 })),
    }));
  };
  const onUpdateAnnotation = (id: string, comment: string) => {
    updateAnnotations(items => items.map(item => item.id === id ? { ...item, comment } : item));
  };
  const onDeleteAnnotation = (id: string) => {
    updateAnnotations(items => items.filter(item => item.id !== id));
  };

  // 卸载时兜底落盘：主会话切换、设置覆盖层等非确认路径也不丢草稿。
  // 空草稿同样写入：用户清空后关闭，下次打开不应再冒出旧文本。
  useEffect(
    () => () => {
      if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
      const id = sessionIdRef.current;
      const text = draftRef.current;
      if (!id || (savedDraftRef.current === text && !draftWriteRef.current)) return;
      void Promise.resolve(draftWriteRef.current).then(() => {
        if (savedDraftRef.current !== text) return getBridgeOrNull()?.saveDraft?.({ sessionId: id, text });
      }).catch(() => {
        // 卸载路径无 UI 可提示，交由下次打开时读取到的内容为准。
      });
    },
    [],
  );

  const selectedRoute = routeGroups?.find(group => group.id === sideRouteGroupId);
  const resolveSelection = useCallback(() => {
    if (selectedRoute) {
      const available = selectedRoute.members.find(member => providers.some(provider =>
        provider.id === member.providerId && (provider.hasApiKey || isLocalEndpoint(provider.baseUrl))));
      return { providerId: available?.providerId, modelId: available?.modelId, routeGroupId: selectedRoute.id,
        hasKey: Boolean(available), reasoningEffort: available?.reasoningEffort ?? null };
    }
    const prov =
      providers.find((p) => p.id === sideProviderId) ??
      providers.find((p) => p.hasApiKey) ??
      providers[0] ??
      null;
    const modelId = sideModelId ?? prov?.defaultModelId ?? undefined;
    const meta = modelId
      ? modelMetadata.find(
          (m) => m.modelId === modelId && (!prov || m.providerId === prov.id),
        )
      : undefined;
    const supported = resolveSupportedEfforts({
      provider: prov,
      modelId: modelId ?? null,
      reference: modelReference,
      meta: meta ?? null,
    });
    return {
      providerId: prov?.id,
      modelId,
      routeGroupId: undefined,
      hasKey: Boolean(prov?.hasApiKey) || Boolean(prov && isLocalEndpoint(prov.baseUrl)),
      reasoningEffort:
        sideReasoningEffort && supported?.includes(sideReasoningEffort)
          ? sideReasoningEffort
          : null,
    };
  }, [
    providers,
    sideProviderId,
    sideModelId,
    selectedRoute,
    sideReasoningEffort,
    modelMetadata,
    modelReference,
  ]);

  const handleSend = useCallback(
    async (
      text: string,
      attachments?: AttachmentInput[],
      options?: { sendMode?: 'queue' | 'inject'; internal?: boolean; preserveDraft?: boolean },
    ) => {
      let id = sessionIdRef.current;
      const first = id === null;
      if (legacy || (first && (mainConversation || creating.current))) throw new Error(t('chat.sideSendUnavailable'));
      setError(null);
      const bridge = getBridgeOrNull();
      if (!bridge?.send) {
        const failure = new Error(t('chat.sideSendUnavailable'));
        setError(failure);
        throw failure;
      }
      const { providerId, modelId, routeGroupId, hasKey, reasoningEffort } = resolveSelection();

      try {
        const message = extractUserMessageMeta(text);
        const intent = mainConversation && !options?.internal
          ? await readComposerSlashIntent(message.body, parentSession.workspaceRoot)
          : null;
        const openTeam = intent?.action === 'open_team';
        if (openTeam && !intent.text.trim()) {
          if (attachments?.length) throw new Error(t('errors.hookTeamTaskForAttachments'));
          if (intent.goal || intent.forcedSkillSlugs.length) throw new Error(t('chat.slashNeedsTask'));
          if (!id || !bridge.workbenchLayoutAddTab) throw new Error(t('errors.hookTeamSetupUnavailable'));
          await bridge.workbenchLayoutAddTab({ kind: 'team', pane: 'primary', title: workbenchTabTitle('team'), sessionId: id, reuse: 'kind' });
          return;
        }
        const modeControl = intent && readComposerModeControl(intent);
        if (modeControl && id) {
          if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
          const current = await bridge.getSession?.(id);
          if (current?.session.id !== id) throw new Error(t('chat.slashSessionChanged'));
          await applyComposerModeControl(bridge, current, modeControl);
          if (!options?.preserveDraft && sessionIdRef.current === id && draftRef.current === text) {
            draftRef.current = '';
            setDraft('');
          }
          return;
        }
        if (intent?.action !== 'open_external_cli' && (!providerId || !hasKey)) {
          throw createProviderPreflightError(t('chat.sideModelRequired'));
        }
        if (intent?.action && ['open_btw', 'open_external_cli'].includes(intent.action)) {
          const commandSessionId = parentSession.id;
          const commandWorkspaceRoot = parentSession.workspaceRoot;
          if (attachments?.length) throw new Error(t('errors.hookLocalActionAttachments'));
          if (intent.action !== 'open_external_cli' && !modelId) throw new Error(t('chat.sideModelRequired'));
          // 回调期间即使主栏切换会话，也固定使用发起输入的会话与目录。
          await bridge.ensureSessionEvents?.(commandSessionId);
          await executeCollaborationCommand(intent.action, {
            sessionId: commandSessionId, workspaceRoot: commandWorkspaceRoot, text: intent.text,
            model: { providerId: providerId ?? '', modelId: modelId ?? '', ...(routeGroupId ? { routeGroupId } : {}), reasoningEffort },
          }, {
            keepOriginVisible: true,
            onBtwCreated: (parentId, sideId) => {
              window.dispatchEvent(new CustomEvent('jsll:open-btw-command', { detail: { parentSessionId: parentId, sessionId: sideId } }));
            },
          });
          return;
        }
        if (intent?.action && !openTeam) throw new Error(t('chat.slashOpenInMainPane'));
        if (!providerId) throw createProviderPreflightError(t('chat.sideModelRequired'));
        if (intent && !intent.text.trim() && (intent.planForTurn || intent.goal)) {
          throw new Error(t('chat.slashNeedsTask'));
        }
        let modeIntent = intent ? composerModeIntent(intent) : undefined;
        const outgoing = intent ? packMessageForSend({
          text: intent.text,
          annotations: extractAnnotationsBlock(message.body).annotations,
          topLongTexts: [],
          userMeta: { ...message.meta, command: intent.commands.join(' ') },
        }) : text;
        if (!id) {
          if (!bridge.createSideSession || !text.trim()) throw new Error(t('chat.sideMessageRequired'));
          creating.current = true;
          setCreatingBranch(true);
          const side = await bridge.createSideSession({ parentSessionId: parentSession.id, question: text, providerId, modelId, ...(routeGroupId ? { routeGroupId } : {}) });
          id = side.id;
          newBranchDraft.current = '';
          onNewBranchDraftChange?.('');
          savedDraftRef.current = side.draftText ?? '';
          sessionIdRef.current = id;
          setSideSessionId(id);
          setBranches(items => items.some(item => item.id === id) ? items : [...items, side]);
          // 首问已经创建了这条支线，原位装入详情，让输入台在订阅和发送期间保持挂载。
          await refreshDetail(id);
        }
        await bridge.ensureSessionEvents?.(id);
        let stagedTeam = false;
        if (openTeam) {
          if (!modelId) throw new Error(t('chat.sideModelRequired'));
          const draft = { requestId: crypto.randomUUID(), selection: createAutomaticTeamSelection(), coordinatorModel: { providerId, modelId } };
          const current = await bridge.getSession?.(id);
          if (current?.session.workMode === 'plan') {
            if (!bridge.setPendingPlanTeam) throw new Error(t('errors.hookPlannedTeamUnavailable'));
            await bridge.setPendingPlanTeam({ sessionId: id, draft });
            if (modeIntent?.mode === 'goal') modeIntent = { ...modeIntent, mode: 'plan' };
            stagedTeam = true;
          } else {
            await prepareCollaborationTeam({ sessionId: id, ...draft });
          }
        }
        const includeProgress = !options?.internal && !options?.sendMode && syncedRefs.current.has(id);
        const sendMode = openTeam && options?.sendMode ? 'queue' : options?.sendMode;
        await bridge.send({
          sessionId: id,
          text: outgoing,
          providerId,
          modelId,
          ...(routeGroupId ? { routeGroupId } : {}),
          clearDraft: !options?.preserveDraft,
          reasoningEffort,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(sendMode ? { sendMode } : {}),
          ...(openTeam && !sendMode ? { requestId: createDirectSendRequestId() } : {}),
          ...(options?.internal ? { internal: true } : {}),
          ...(modeIntent ? { modeIntent } : {}),
          ...(intent?.forcedSkillSlugs.length ? { forcedSkillSlugs: intent.forcedSkillSlugs } : {}),
          ...(includeProgress ? { includeBtwParentProgress: true } : {}),
        });
        if (openTeam && !stagedTeam && sessionIdRef.current === id) {
          const sentSessionId = id;
          void bridge.workbenchLayoutAddTab?.({ kind: 'team', pane: 'primary', title: workbenchTabTitle('team'), sessionId: sentSessionId, reuse: 'kind', open: false }).catch((err) => {
            if (sessionIdRef.current === sentSessionId) setError(err);
          });
        }
        if (includeProgress) {
          syncedRefs.current.delete(id);
          setSyncSessions(new Set(syncedRefs.current));
        }
        if (!options?.preserveDraft && sessionIdRef.current === id && draftRef.current === text) {
          draftRef.current = '';
          setDraft('');
        }
      } catch (err) {
        // 发送失败保留用户原文与已落盘草稿，可直接重试；同时向上抛，让输入台
        // 知道「未受理」而保留附件（T-22）。
        if (sessionIdRef.current === id) {
          setError(err);
          markComposerSendErrorSurfaced(err);
        }
        throw err;
      } finally {
        if (first) { creating.current = false; setCreatingBranch(false); }
        if (id && sessionIdRef.current === id) await refreshDetail(id);
      }
    },
    [legacy, mainConversation, onNewBranchDraftChange, parentSession.id, parentSession.workspaceRoot, refreshDetail, resolveSelection, t],
  );

  const handleStop = useCallback(async () => {
    const id = sessionIdRef.current;
    if (!id) return;
    try {
      await getBridgeOrNull()?.stop?.(id);
    } catch (err) {
      setError(err);
    } finally {
      await refreshDetail(id);
    }
  }, [refreshDetail]);

  /** 撤销一条排队消息（丢弃）。与主窗同构：核心删行后重读详情。 */
  const handleSendQueuedNow = async (messageId: string) => {
    const sessionId = detail?.session.id;
    const bridge = getBridgeOrNull();
    if (!sessionId || sessionIdRef.current !== sessionId || !bridge?.sendQueuedMessageNow) return;
    try {
      const { accepted } = await bridge.sendQueuedMessageNow({ sessionId, messageId });
      if (!accepted && sessionIdRef.current === sessionId) setError(new Error(t('errors.hookQueuedMessageBusy')));
    } catch (error) {
      if (sessionIdRef.current === sessionId) setError(error);
    } finally {
      await refreshDetail(sessionId, true);
    }
  };

  const handleRemoveQueued = useCallback(async (messageId: string) => {
    const id = sessionIdRef.current;
    if (!id) return;
    try {
      const result = await getBridgeOrNull()?.removeQueuedMessage?.({ sessionId: id, messageId });
      if (result?.removed === false) setError(new Error(t('chat.sideQueueRemoveUnavailable')));
    } catch (err) {
      setError(err);
    } finally {
      await refreshDetail(id);
    }
  }, [refreshDetail]);

  const handleReclaimQueued = useCallback(async (messageId: string) => {
    const sessionId = sessionIdRef.current;
    const composer = sideComposerRef.current;
    const bridge = getBridgeOrNull();
    if (!sessionId || !composer?.restoreDraft || !bridge) return;
    const origin = composer.getInstanceToken?.();
    const isCurrentComposer = () => sessionIdRef.current === sessionId &&
      origin !== undefined && sideComposerRef.current?.getInstanceToken?.() === origin;
    const blocked = t('chat.sideQueueDraftBlocked');
    if (!composer.canRestoreDraft?.()) {
      setError(new Error(blocked));
      return;
    }
    const input = { sessionId, messageId };
    let claimed = false;
    try {
      const peeked = await bridge.peekQueuedMessage?.({ ...input, claim: true });
      if (!peeked) return;
      claimed = peeked.claimed;
      if (!isCurrentComposer()) return;
      if (!claimed) {
        throw new Error(peeked.found ? t('chat.sideQueueReclaimBusy') : t('chat.sideQueueMessageGone'));
      }
      const accepted = await composer.restoreDraft(peeked.text, peeked.attachments, async () => {
        if (!await flushDraftIfPending() || !isCurrentComposer()) return false;
        const result = await bridge.reclaimQueuedMessage?.(input);
        if (!result?.reclaimed) throw new Error(t('chat.sideQueueMessageGone'));
        return true;
      });
      if (isCurrentComposer()) setError(accepted ? null : new Error(blocked));
    } catch (err) {
      if (isCurrentComposer()) setError(err);
    } finally {
      if (claimed) await bridge.releaseQueuedReclaim?.(input).catch(() => undefined);
      if (sideComposerRef.current) await refreshDetail(sessionId);
    }
  }, [flushDraftIfPending, refreshDetail]);

  /** 恢复队列自动发送（用户点「继续」）。 */
  const handleResumeQueue = useCallback(async () => {
    const id = sessionIdRef.current;
    if (!id) return;
    setError(null);
    try {
      await getBridgeOrNull()?.resumeQueue?.({ sessionId: id });
    } catch (err) {
      setError(err);
    } finally {
      await refreshDetail(id);
    }
  }, [refreshDetail]);

  const handlePermissionModeChange = useCallback(
    async (mode: PermissionMode) => {
      const id = sessionIdRef.current;
      if (!id) return;
      if (mode === 'readOnly') setWriteHintId(null);
      try {
        const bridge = getBridgeOrNull();
        if (!bridge?.setPermissionMode) return;
        const wasReadOnly = detail?.session.permissionMode === 'readOnly';

        const updated = await bridge.setPermissionMode(id, mode);
        if (wasReadOnly && mode !== 'readOnly' && sessionIdRef.current === id) setWriteHintId(id);
        setDetail((prev) =>
          prev && prev.session.id === id ? { ...prev, session: { ...prev.session, ...updated } } : prev,
        );
      } catch (err) {
        setError(err);
      }
    },
    [detail?.session.permissionMode],
  );

  const saveSideRoute = useCallback(async (routeGroupId: string | null, providerId: string | null, modelId: string | null) => {
    if (routeSavePending.current) return false;
    const sessionId = sessionIdRef.current;
    try {
      routeSavePending.current = true;
      if (sessionId) {
        const updated = await getBridgeOrNull()?.setSessionModel?.({ sessionId, providerId, modelId, routeGroupId });
        if (!updated || sessionIdRef.current !== sessionId) return false;
        setDetail(prev => prev?.session.id === sessionId ? { ...prev, session: { ...prev.session, ...updated } } : prev);
      }
      setSideRouteGroupId(routeGroupId);
      return true;
    } catch (error) {
      if (sessionIdRef.current === sessionId) setError(error);
      return false;
    } finally {
      routeSavePending.current = false;
    }
  }, []);

  const handleSelectModel = useCallback(
    async (providerId: string, modelId: string) => {
      if (selectedRoute && !await saveSideRoute(null, providerId, modelId)) return;
      setSideProviderId(providerId);
      setSideModelId(modelId);
      const meta = modelMetadata.find(
        (m) => m.providerId === providerId && m.modelId === modelId,
      );
      setSideReasoningEffort(
        meta?.defaultReasoningEffort &&
          meta.reasoningEfforts?.includes(meta.defaultReasoningEffort)
          ? meta.defaultReasoningEffort
          : null,
      );
      // 写回会话级模型选择：只切模型、没发消息就关掉，下次打开也能记住。
      // 尽力而为——失败不打断切换，本次仍按当前选择发送。
      const id = sessionIdRef.current;
      if (id && !selectedRoute) {
        void getBridgeOrNull()
          ?.setSessionModel?.({ sessionId: id, providerId, modelId })
          .catch(() => {
            /* 写回失败不打扰用户 */
          });
      }
    },
    [modelMetadata, selectedRoute, saveSideRoute],
  );

  const approvalsInFlight = useRef(new Set<string>());
  const handleRespondApproval = useCallback(
    async (sessionId: string, approvalId: string, decision: 'approved' | 'denied', reason?: string | null, grantScope?: SubmitApprovalInput['grantScope']) => {
      const bridge = getBridgeOrNull();
      if (!bridge?.respondApproval || sessionIdRef.current !== sessionId || approvalsInFlight.current.has(approvalId)) {
        throw new Error(t('chat.sideApprovalUnavailable'));
      }
      approvalsInFlight.current.add(approvalId);
      try {
        await bridge.respondApproval({ sessionId, approvalId, decision,
          ...(reason ? { reason } : {}), ...(grantScope ? { grantScope } : {}),
        });
        if (grantScope === 'session' || grantScope === 'permanent') notifySessionPathGrantsChanged();
        if (sessionIdRef.current !== sessionId) return;
        setPendingApprovals((prev) => prev.filter((r) => r.id !== approvalId));
        await refreshDetail(sessionId);
      } finally {
        approvalsInFlight.current.delete(approvalId);
      }
    },
    [refreshDetail],
  );

  // GenUI 组件动作回传：作为内部输入触发侧边会话新一轮（不进用户气泡）。
  const handleGenuiAction = useCallback(
    (action: string, payload: Record<string, unknown>) => {
      const text = `[genui-action] ${action}。用户刚刚在界面中触发了动作 "${action}"，请根据组件数据执行相应操作，并用 dsh-ui 输出更新后的界面。 组件数据: ${JSON.stringify(payload)}`;
      void handleSend(text, undefined, { internal: true }).catch(() => undefined);
    },
    [handleSend],
  );

  /**
   * 收起前确认：草稿会落盘保留，运行中的回复会停止。
   * 两者都不存在时直接收起，不打扰。
   */
  const finalizeClose = useCallback(async () => {
    const id = sessionIdRef.current;
    if (!await flushDraftIfPending()) return;
    if (id && running && !mainConversation) {
      try {
        await getBridgeOrNull()?.stop?.(id);
      } catch (failure) {
        setError(failure);
        return;
      }
    }
    const after = afterCloseRef.current;
    afterCloseRef.current = null;
    onRequestClose();
    // 收起后要接续的动作（如打开某个文件差异）在浮层卸载后再执行。
    after?.();
  }, [flushDraftIfPending, mainConversation, onRequestClose, running]);

  const requestClose = useCallback(
    (after?: () => void) => {
      setCloseBranchId(null);
      afterCloseRef.current = after ?? null;
      if (loading && !hasDraft && !running) {
        afterCloseRef.current = null;
        onRequestClose();
        return;
      }
      if (!mainConversation && (hasDraft || running)) {
        setConfirmOpen(true);
        return;
      }
      void finalizeClose();
    },
    [finalizeClose, hasDraft, loading, mainConversation, onRequestClose, running],
  );
  useImperativeHandle(ref, () => ({
    requestClose: () => requestClose(), flushDraft: flushDraftIfPending,
    openFind: openPanelFind,
    focusComposer: () => sideComposerRef.current?.focus(),
    openModelPicker: () => sideComposerRef.current?.openModelPicker?.(),
    toggleVoice: () => sideComposerRef.current?.toggleVoice?.(),
  }), [flushDraftIfPending, openPanelFind, requestClose]);

  // 点击浮层外部收起（Design.md：点击外部或按 Esc 收起）。
  // 用文档级 mousedown 判定而不是铺一层透明拦截层：拦截层会随顶栏高度变化
  // 盖住头部按钮（大字号下顶栏增高），也会让主会话整体失去点击。
  // Radix 门户弹层（模型/权限/用量）与确认框不视为「外部」。
  //
  // 嵌入态（承载在工作台页签里，T-12）**不挂**这套监听：它不是浮层，
  // 点页签条或主会话区不该把用户的侧边对话关掉。顶栏触发按钮已随 U-01 移除，
  // 保留的 [data-side-conversation-trigger] 豁免只对将来可能的入口生效。
  useEffect(() => {
    if (embedded) return;
    const handlePointerDown = (event: MouseEvent) => {
      // 确认框打开时由它自己接管：点它的遮罩是「取消」，不能再触发一次收起询问。
      if (confirmOpen) return;
      const root = dialogRef.current;
      const target = event.target as Element | null;
      if (!root || !target) return;
      if (root.contains(target)) return;
      if (target.closest('[data-side-conversation-trigger]')) return;
      if (target.closest('[data-radix-popper-content-wrapper]')) return;
      if (target.closest('[role="dialog"]')) return;
      requestClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [confirmOpen, embedded, requestClose]);


  // Esc 关闭与 Tab 焦点闭环：嵌套对话框（确认框、模型选择弹层）打开时让位给它们。
  //
  // 嵌入态（承载在工作台页签里，T-12）**不挂全局 Tab 闭环与 Esc 关闭**：
  // 它是常驻页签不是浮层，若继续劫持 window 级 Tab，用户在应用任何位置按 Tab
  // 都会被拽回侧边对话、无法离开面板（键盘用户被完全困住）。
  // 嵌入态的 Esc 只交给内部弹层自行处理。
  useEffect(() => {
    if (embedded) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const root = dialogRef.current;
      if (!root) return;
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      if (event.key === 'Tab' && shouldYieldTabForLayer(event, root)) return;
      if (event.key === 'Escape') {
        if (shouldYieldEscapeForLayer(event, 'overlay', root)) return;
        // 焦点明确在面板外的输入/查找/审批控件上时，Esc 属于外部局部控件，不隔空关掉侧聊浮岛。
        const active = document.activeElement as HTMLElement | null;
        if (active && active !== document.body && active !== document.documentElement && !root.contains(active) &&
            active.closest?.('[data-find-bar="true"], input, textarea, [contenteditable="true"], [data-approval-pager]')) return;
        event.preventDefault();
        event.stopPropagation();
        requestClose();
        return;
      }

      if (event.key === 'Tab') {
        const active = document.activeElement as HTMLElement | null;
        // 输入台里的模型/权限弹层、用量浮层由 Radix 门户渲染在面板 DOM 之外。
        // 它们的键盘操作（方向键、搜索框、滑条）自管，不能被这里抢回面板首尾。
        if (active?.closest('[data-radix-popper-content-wrapper]')) return;
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (!active || !root.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [embedded, requestClose]);

  // 宽度拖拽：浮层左侧竖条，与主壳分隔条同一手感；键盘左右方向键可微调。
  useEffect(() => {
    if (!resizing) return;
    const onMove = (event: MouseEvent) => {
      const next = viewportWidth - event.clientX - PANEL_MARGIN;
      setPanelWidth(Math.min(maxPanelWidth, Math.max(MIN_PANEL_WIDTH, next)));
      // 改宽度后原位移可能越界，直接归零保证仍完整可见。
      setOffset({ x: 0, y: 0 });
    };
    return trackPanelDrag(onMove, () => setResizing(false));
  }, [resizing, viewportWidth, maxPanelWidth]);

  // 位置拖拽：按住头部把手移动浮岛，位移夹在「不越出视口」范围内。
  // 窗口尺寸变化时归零，避免浮岛停在视口外找不回来。
  useEffect(() => {
    const onResize = () => setOffset({ x: 0, y: 0 });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: MouseEvent) => {
      const start = dragStateRef.current;
      const root = dialogRef.current;
      if (!start || !root) return;
      const nextX = start.offsetX + (event.clientX - start.pointerX);
      const nextY = start.offsetY + (event.clientY - start.pointerY);
      setOffset(
        clampFloatingPanelOffset({
          baseLeft: start.baseLeft,
          baseTop: start.baseTop,
          width: start.width,
          height: start.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          frameHeight: readWindowFrameHeight(),
          nextX,
          nextY,
        }),
      );
    };
    return trackPanelDrag(onMove, () => {
      dragStateRef.current = null;
      setDragging(false);
    });
  }, [dragging]);

  const closeTab = async (id: string) => {
    const sequence = ++selectionSequence.current;
    if (id === sessionIdRef.current && !await flushDraftIfPending()) return;
    if (sequence !== selectionSequence.current) return;
    const branch = branches.find(item => item.id === id);
    if (isBranchRunning(id === sessionIdRef.current ? detail?.session.status : branch?.status)) {
      try {
        const bridge = getBridgeOrNull();
        if (!bridge?.stop) throw new Error(t('chat.sideUnavailable'));
        await bridge.stop(id);
      } catch (failure) {
        setError(failure);
        return;
      }
    }
    if (sequence !== selectionSequence.current) return;
    setClosedBranches(current => new Set([...current, id]));
    if (sessionIdRef.current === id) {
      const index = visibleBranches.findIndex(item => item.id === id);
      setSelection({ id: (visibleBranches[index + 1] ?? visibleBranches[index - 1])?.id ?? null });
    }
  };

  const requestCloseTab = (id: string) => {
    const branch = branches.find(item => item.id === id);
    if (isBranchRunning(id === sideSessionId ? detail?.session.status : branch?.status)) {
      setCloseBranchId(id);
      setConfirmOpen(true);
    } else {
      void closeTab(id);
    }
  };

  const notifyHandback = (text?: string) => {
    window.dispatchEvent(new CustomEvent('jsll:composer-handback', { detail: { sessionId: parentSession.id, text } }));
    toast?.show({ tone: 'success', message: t('chat.sideHandbackInserted') });
  };

  const sendResultToMain = async (message: SessionDetail['messages'][number]) => {
    if (!detail || !onInsertToMain) return;
    const excerpt = unwrapAllComposerChips(message.content).trim();
    if (!excerpt) return;
    const question = detail.messages.find(item => item.turnId === message.turnId && item.role === 'user' && item.visibility !== 'internal')?.content;
    try {
      const inserted = await onInsertToMain({ sourceMessageId: message.id, excerpt,
        label: `${buildQuoteChipLabel(detail.session.title, 20)} · ${buildQuoteChipLabel(excerpt)}`,
        side: { title: detail.session.title, question: question ? unwrapAllComposerChips(question) : undefined },
      });
      if (inserted === false) throw new Error(t('chat.sideHandbackUnavailable'));
    } catch (failure) {
      setError(failure);
    }
  };

  const resolveHandback = async (proposal: BtwHandbackProposal, decision: ResolveBtwHandbackInput['decision']) => {
    const id = sessionIdRef.current;
    const bridge = getBridgeOrNull();
    if (!id || handbackInFlight.current || !bridge?.resolveBtwHandback) return;
    handbackInFlight.current = true;
    setHandbackBusy(proposal.id);
    try {
      await bridge.resolveBtwHandback({ sessionId: id, proposalId: proposal.id, decision });
      setHandbacks(current => {
        if (current[id]?.id !== proposal.id) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
      if (decision === 'insert_draft') {
        if (onHandbackInserted) await onHandbackInserted(proposal);
        else notifyHandback([proposal.title, proposal.summary, proposal.nextStep].filter(Boolean).join('\n\n'));
      }
    } catch (failure) {
      if (sessionIdRef.current === id) setError(failure);
    } finally {
      handbackInFlight.current = false;
      setHandbackBusy(null);
    }
  };

  const [approvalClockMs, setApprovalClockMs] = useState(() => Date.now());
  useEffect(() => {
    if (pendingApprovals.length === 0) return;
    setApprovalClockMs(Date.now());
    const timer = window.setInterval(() => setApprovalClockMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [pendingApprovals.length]);

  const { active: activeApprovals, expired: expiredApprovals } = partitionApprovals(
    pendingApprovals,
    approvalClockMs,
  );
  const activeApprovalIds = new Set(activeApprovals.map((r) => r.id));
  const approvalNotices = collectApprovalNotices(
    expiredApprovals,
    detail?.approvalAudits ?? [],
    activeApprovalIds,
  );

  const handback = sideSessionId ? handbacks[sideSessionId] : undefined;
  const latestReply = detail?.messages.findLast(message =>
    message.role === 'assistant' && message.status === 'completed' &&
    message.visibility !== 'internal' && !inheritedTurnIds.has(message.turnId) && message.content.trim());
  const syncPending = !!sideSessionId && syncSessions.has(sideSessionId);
  const toggleParentSync = () => {
    if (!sideSessionId) return;
    if (syncedRefs.current.has(sideSessionId)) syncedRefs.current.delete(sideSessionId);
    else syncedRefs.current.add(sideSessionId);
    setSyncSessions(new Set(syncedRefs.current));
  };

  const confirmDescription = [
    closeBranchId || running ? t('chat.sideCloseStopsReply') : null,
    hasDraft && (!closeBranchId || closeBranchId === sideSessionId) ? t('chat.sideCloseKeepsDraft') : null,
    t('chat.sideCloseKeepsHistory'),
  ]
    .filter(Boolean)
    .join('');

  return (
    <>
      <section
        ref={dialogRef}
        role={embedded ? 'region' : 'dialog'}
        {...(embedded ? {} : { 'aria-modal': true })}
        aria-label={embedded ? mainConversation ? privacy.title(parentSession.title) : t('chat.sideTitle') : undefined}
        data-secondary-session={mainConversation ? parentSession.id : undefined}
        data-side-find=""
        data-voice-composer-panel=""
        aria-labelledby={embedded ? undefined : titleId}
        style={
          embedded
            ? undefined
            : narrow
              ? {
                  left: PANEL_MARGIN,
                  right: PANEL_MARGIN,
                  top: PANEL_TOP,
                  bottom: PANEL_MARGIN,
                }
              : {
                  width: effectiveWidth,
                  right: PANEL_MARGIN,
                  top: PANEL_TOP,
                  bottom: PANEL_MARGIN,
                  transform: `translate(${offset.x}px, ${offset.y}px)`,
                }
        }
        className={[
          embedded
            ? 'flex flex-col overflow-hidden h-full w-full bg-[var(--bg-island)]'
            : 'island-surface fixed z-40 flex flex-col overflow-hidden shadow-[var(--shadow-popover)]',
          // 拖拽中禁用文本选择，避免拖动时把正文选中成一片蓝。
          !embedded && dragging ? 'select-none' : '',
        ].join(' ')}
      >
        {!embedded && !narrow ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('chat.sideResize')}
            aria-valuenow={Math.round(effectiveWidth)}
            aria-valuemin={MIN_PANEL_WIDTH}
            aria-valuemax={Math.round(maxPanelWidth)}
            tabIndex={0}
            onMouseDown={(event) => {
              event.preventDefault();
              setResizing(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') {
                event.preventDefault();
                setPanelWidth((prev) => Math.min(maxPanelWidth, prev + 24));
              } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                setPanelWidth((prev) => Math.max(MIN_PANEL_WIDTH, prev - 24));
              }
            }}
            className="absolute left-0 top-0 bottom-0 z-10 w-1.5 cursor-col-resize rounded-full hover:bg-[var(--focus-ring)] transition-colors"
          />
        ) : null}

        {!embedded ? (
          <header className="flex items-center justify-between gap-3 pl-4 pr-2 border-b border-[var(--border-hairline)] shrink-0 min-h-[var(--topbar-h)]">
            <div className="flex items-center gap-2 min-w-0">
              {!narrow ? (
                // 拖拽把手：宽窗下按住头部左侧把手移动浮岛；方向键可微调。
                // 窄窗占满可用宽度，不提供移动（否则会滑出视口）。
                <span
                  role="button"
                  tabIndex={0}
                  data-panel-drag-handle=""
                  aria-label={t('chat.sideMove')}
                  title={t('chat.sideMoveTooltip')}
                  onMouseDown={(event) => {
                    const root = dialogRef.current;
                    if (!root) return;
                    event.preventDefault();
                    const rect = root.getBoundingClientRect();
                    dragStateRef.current = {
                      pointerX: event.clientX,
                      pointerY: event.clientY,
                      offsetX: offset.x,
                      offsetY: offset.y,
                      baseLeft: rect.left - offset.x,
                      baseTop: rect.top - offset.y,
                      width: rect.width,
                      height: rect.height,
                    };
                    setDragging(true);
                  }}
                  onKeyDown={(event) => {
                    const step = event.shiftKey ? 64 : 16;
                    const delta =
                      event.key === 'ArrowLeft'
                        ? { x: -step, y: 0 }
                        : event.key === 'ArrowRight'
                          ? { x: step, y: 0 }
                          : event.key === 'ArrowUp'
                            ? { x: 0, y: -step }
                            : event.key === 'ArrowDown'
                              ? { x: 0, y: step }
                              : null;
                    if (!delta) return;
                    event.preventDefault();
                    const root = dialogRef.current;
                    if (!root) return;
                    const rect = root.getBoundingClientRect();
                    const baseLeft = rect.left - offset.x;
                    const baseTop = rect.top - offset.y;
                    setOffset(
                      clampFloatingPanelOffset({
                        baseLeft,
                        baseTop,
                        width: rect.width,
                        height: rect.height,
                        viewportWidth: window.innerWidth,
                        viewportHeight: window.innerHeight,
                        frameHeight: readWindowFrameHeight(),
                        nextX: offset.x + delta.x,
                        nextY: offset.y + delta.y,
                      }),
                    );
                  }}
                  className={[
                    'shrink-0 -ml-1 p-1 rounded-[var(--radius-tag)] text-[var(--text-muted)]',
                    'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    dragging ? 'cursor-grabbing' : 'cursor-grab',
                  ].join(' ')}
                >
                  <GripVertical className="icon-16" aria-hidden="true" />
                </span>
              ) : (
                <MessagesSquare
                  className="icon-18 text-[var(--text-secondary)] shrink-0"
                  aria-hidden="true"
                />
              )}
              <div className="min-w-0">
                <h2
                  id={titleId}
                  className="m-0 text-[length:var(--fs-base)] font-semibold text-[var(--text-primary)] truncate leading-[var(--lh-tight)]"
                >
                  {t('chat.sideTitle')}
                </h2>
                <div
                  className="text-[length:var(--fs-xs)] text-[var(--text-muted)] truncate"
                  title={t('chat.sideParentTooltip', { title: parentSession.title || t('chat.sideParentFallback') })}
                >
                  {t('chat.sideParentSummary', { title: parentSession.title || t('chat.sideParentFallback') })}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {/* 旧顶栏大胶囊已退休（P30-2A）：目标/待办/变更/团队全部移到输入台上栏双轨，
                  浮层头部只留标题与关闭，窄窗不再被胶囊压掉标题。 */}
              <IconButton label={t('chat.sideClose')} size="sm" onClick={() => requestClose()}>
                <X className="icon-16" aria-hidden="true" />
              </IconButton>
            </div>
          </header>
        ) : null}
        {mainConversation ? (
          <div data-window-controls={reserveWindowControls ? '' : undefined}
            className={[reserveWindowControls ? 'window-topbar' : 'chat-sub-header', 'flex shrink-0 min-w-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3'].join(' ')}>
            <h2 className="min-w-0 truncate text-[length:var(--fs-sm)] font-medium">{privacy.title(parentSession.title || t('workbench.sessionUntitled'))}</h2>
            <div className="flex shrink-0 items-center gap-1">
              {pathGrants.sessionId ? <SessionGrantsCapsule key={pathGrants.sessionId} controller={pathGrants} compact /> : null}
              <Button size="sm" variant="ghost" onClick={() => requestClose()}>{closeLabel ?? t('chat.sideClose')}</Button>
            </div>
          </div>
        ) : (
        <div className="flex shrink-0 min-w-0 items-center gap-1.5 border-b border-[var(--border-hairline)] px-2 py-1.5">
          <div
            ref={branchTabsRef}
            role="group"
            aria-label={t('chat.sideSwitchBranch')}
            onWheel={handleHorizontalWheel}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar-x"
          >
            {visibleBranches.map(branch => {
              const active = branch.id === sideSessionId;
              const inProgress = isBranchRunning(active ? detail?.session.status : branch.status);
              return (
                <div key={branch.id} className={`inline-flex max-w-[11rem] shrink-0 items-center rounded-[var(--radius-control)] border text-[length:var(--fs-xs)] ${active ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]' : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}`}>
                  <button
                    type="button"
                    title={branch.title}
                    aria-pressed={active}
                    disabled={loading || creatingBranch}
                    onClick={() => { if (!active) selectBranch(branch.id); }}
                    className="inline-flex min-w-0 items-center gap-1.5 py-1 pl-2 cursor-pointer"
                  >
                    {inProgress ? <span role="img" aria-label={t('chat.sideBranchRunning')} className={`h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ink-amber)] ${reducedMotion ? '' : 'motion-safe:animate-pulse'}`} /> : null}
                    <span className="truncate">{branch.title}</span>
                  </button>
                  <IconButton label={t('chat.sideCloseBranch', { title: branch.title })} size="sm" className="h-6 w-6" disabled={loading || creatingBranch} onClick={() => requestCloseTab(branch.id)}>
                    <X className="icon-12" aria-hidden="true" />
                  </IconButton>
                </div>
              );
            })}
            {sideSessionId === null ? (
              <span className="shrink-0 rounded-[var(--radius-control)] bg-[var(--bg-active)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {t('chat.sideNewBranch')}
              </span>
            ) : null}
            <IconButton label={t('chat.sideCreateBranch')} size="sm" disabled={loading || creatingBranch} onClick={() => {
              if (sideSessionId) selectBranch(null);
              else sideComposerRef.current?.focus();
            }}>
              <Plus className="icon-16" aria-hidden="true" />
            </IconButton>
          </div>
          {pathGrants.sessionId && !legacy ? <SessionGrantsCapsule key={pathGrants.sessionId} controller={pathGrants} compact /> : null}
          {sideSessionId && !legacy ? (
            <Button size="sm" variant={syncPending ? 'secondary' : 'ghost'} className="shrink-0 whitespace-nowrap"
              aria-pressed={syncPending} title={t('chat.sideSyncParentHint')} onClick={toggleParentSync}>
              <RefreshCw className="icon-12" aria-hidden="true" />
              {t(syncPending ? 'chat.sideSyncParentPending' : 'chat.sideSyncParent')}
            </Button>
          ) : null}
        </div>
        )}

        {mainConversation ? <TurnRecoveryBar {...turnContinuation} /> : null}
        {concurrentPeer ? (
          <div role="status" data-session-concurrency={concurrentPeer.id} className="shrink-0 border-b border-[var(--border-hairline)] px-3 py-1 text-[length:var(--fs-xs)] text-[var(--ink-amber)]">
            {t('workbench.sessionConcurrentDirectory')}
          </div>
        ) : null}
        {error ? (
          <div className="px-4 pt-2.5">
            <ErrorBanner
              error={error}
              onDismiss={() => setError(null)}
              actionLabel={!loading && !detail && !draft ? t('team.retry') : undefined}
              onAction={!loading && !detail && !draft ? () => setAttempt(prev => prev + 1) : undefined}
            />
          </div>
        ) : null}

        {findOpen && detail ? (
          <FindBar key={detail.session.id} messages={detail.messages.filter(message => !inheritedTurnIds.has(message.turnId))}
            fileChanges={detail.fileChanges} onJumpToMessage={() => undefined}
            onJumpToMatch={(target) => { setFindTarget(target); setFindJumpId(null); }}
            onQueryChange={query => { setFindQuery(query); setFindTarget(null); setFindJumpId(null); }}
            onOpenFileDiff={onOpenFileDiff}
            onClose={() => {
              setFindOpen(false);
              setFindTarget(null);
              setFindQuery('');
              setFindJumpId(null);
              sideComposerRef.current?.focus();
              restoreFocusSafely(document.activeElement as HTMLElement, undefined, dialogRef.current?.querySelector('[data-find-bar]'));
            }} />
        ) : null}

        {loading ? (
          <div
            role="status"
            className="flex-1 flex items-center justify-center gap-2 text-[length:var(--fs-sm)] text-[var(--text-muted)]"
          >
            <Loader2 className="icon-16 animate-spin" aria-hidden="true" />
            {t('chat.sideLoading')}
          </div>
        ) : detail ? (
          <TimelineList
            compaction={detail.compaction}
            outputMotion={outputMotion}
            stepDisplayLevel={stepDisplayLevel}
            stepAutoCollapse={stepAutoCollapse}
            collapsedReplyRetention={collapsedReplyRetention}
            workingStatusStyle={workingStatusStyle}
            showTodoCardInTimeline={showTodoCardInTimeline}
            reducedMotion={reducedMotion}
            onOpenWorkspaceFile={onOpenWorkspaceFile ? openOwnedFile : undefined}
            onFileRefError={onFileRefError ?? setError}
            onOpenWorkbenchPreview={onOpenWorkbenchPreview && sideSessionId
              ? preview => onOpenWorkbenchPreview(preview, sideSessionId)
              : undefined}
            continueInterrupted={resumeStoppedTurn ? {
              turnId: resumeStoppedTurn,
              run: () => {
                if (sessionIdRef.current !== detail.session.id) return;
                return handleSend(t('chat.continueInterruptedPrompt'), undefined, { internal: true, preserveDraft: true });
              },
            } : undefined}
            recoverableTurnId={turnContinuation.state?.kind === 'ready' ? turnContinuation.state.checkpoint.turnId : undefined}
            liveVaultRequestIds={liveVault.map(r => r.id)}
            events={detail.events}
            sessionId={detail.session.id}
            slashCommandTones={slashCommandTones}
            findQuery={findQuery}
            findTarget={findTarget}
            findActive={findOpen}
            jumpToMessageId={findJumpId}
            jumpToSessionId={findJumpId ? detail.session.id : null}
            onJumpedToMessage={() => setFindJumpId(null)}
            turns={detail.turns.filter(turn => !inheritedTurnIds.has(turn.id))}
            messages={detail.messages.filter(message => !inheritedTurnIds.has(message.turnId))}
            fileChanges={detail.fileChanges}
            approvalAudits={detail.approvalAudits}
            onRetryCommandDirect={legacy || detail.session.permissionMode === 'readOnly' ? undefined : retryCommandDirect}
            onOpenFileDiff={(change) => requestClose(() => onOpenFileDiff(change))}
            onGenuiAction={legacy ? undefined : handleGenuiAction}
            onInsertBtwResult={!legacy && onInsertToMain ? message => void sendResultToMain(message) : undefined}
            onRetryFailedTurn={legacy ? undefined : (turnId) => {
              const lastUserMsg = detail.messages
                .filter((m) => m.turnId === turnId && m.role === 'user')
                .at(-1);
              if (!lastUserMsg) return;
              const retryAttachments =
                lastUserMsg.attachments?.map((a) => ({
                  id: a.id,
                  path: a.path,
                  kind: a.kind,
                  name: a.name,
                  sha256: a.sha256,
                })) ?? [];
              if (!lastUserMsg.content && retryAttachments.length === 0) return;
              void handleSend(lastUserMsg.content, retryAttachments).catch(
                () => undefined,
              );
            }}
            renderJumpButton={(visible, jump, meta) => visible ? (
              <div className="flex justify-center pb-2">
                <TimelineJumpButton onJump={jump} direction={meta?.direction ?? 'down'} label={meta?.label ?? t('chat.sideJumpBottom')} />
              </div>
            ) : null}
            genuiPanels={detail.genuiPanels}
            annotations={annotations}
            onCreateAnnotation={(item) => updateAnnotations(items => [
              ...items, { ...item, id: crypto.randomUUID(), index: items.length + 1 },
            ])}
            onUpdateAnnotation={onUpdateAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            subagentRuns={subagentSnapshot.runs}
            onOpenSubagentSession={onOpenSubagentSession ?? setOpenedSubagent}
            onStopSubagentRun={(runId) => {
              void stopSubagentRun(runId).then((result) => {
                if (!result.ok) setError(new Error(result.message));
                subagentSnapshot.refresh();
              });
            }}
            onSubagentPromoted={subagentSnapshot.refresh}
            onSwitchModel={() => sideComposerRef.current?.openModelPicker?.()}
          />
        ) : (
          <div className="flex flex-1 min-h-0 items-center justify-center px-4 text-[length:var(--fs-sm)] text-[var(--text-muted)]">
            {t('chat.sideEmpty')}
          </div>
        )}
        {legacy ? <p className="px-4 py-3 text-[length:var(--fs-sm)] text-[var(--text-muted)]">{t('chat.sideLegacy')}</p> : null}
        {!loading && !legacy ? (
          <div className="px-3 pb-2.5 pt-1 shrink-0">
            <div className="mx-auto w-full max-w-[680px] space-y-2">
              <ApprovalPager requests={activeApprovals} onRespond={handleRespondApproval} keyboard={approvalKeyboard && !findOpen} />

              {liveVault.map(request => <VaultRequestCard key={request.id} request={request}
                onRespond={getBridgeOrNull()?.vaultRespondRequest} />)}
              {pendingQuestions.map(request => (
                <QuestionCard voiceEnabled={questionVoiceEnabled(extensions.plugins)} key={request.id} request={request} onRespond={async (requestId, answers, cancelled) => {
                  const sessionId = sessionIdRef.current;
                  const bridge = getBridgeOrNull();
                  if (!sessionId || !bridge?.respondQuestion) throw new Error(t('team.questionSubmitFailed'));
                  await bridge.respondQuestion({ sessionId, requestId, answers, ...(cancelled ? { cancelled: true } : {}) });
                  setPendingQuestions(previous => previous.filter(item => item.id !== requestId));
                }} />
              ))}
              {approvalNotices.map((notice) => (
                <div
                  key={notice.key}
                  role="status"
                  className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
                >
                  <ShieldAlert
                    className="icon-16 text-[var(--text-muted)] mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div className="font-medium text-[var(--text-primary)]">
                      {notice.reason === 'expired'
                        ? t('chat.sideApprovalExpired')
                        : t('chat.sideApprovalInvalid')}
                    </div>
                    <div className="max-h-[12dvh] overflow-y-auto thin-scrollbar [overflow-wrap:anywhere]">
                      {t('chat.sideApprovalDetail', { tool: toolDisplayName(notice.toolName), summary: notice.summary })}
                    </div>
                  </div>
                </div>
              ))}

              {handback ? (
                <div className="space-y-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-xs)]">
                  <p className="font-medium text-[var(--ink-pine)]">{handback.title}</p>
                  <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words">{handback.summary}</p>
                  {handback.nextStep ? <p className="whitespace-pre-wrap break-words text-[var(--text-secondary)]">{handback.nextStep}</p> : null}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button size="sm" className="text-[var(--ink-pine)]" disabled={handbackBusy !== null}
                      onClick={() => void resolveHandback(handback, 'insert_draft')}>
                      <CornerDownLeft className="icon-14" aria-hidden="true" /> {t('chat.sideHandback')}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={handbackBusy !== null}
                      onClick={() => void resolveHandback(handback, 'dismiss')}>{t('chat.composerCancel')}</Button>
                  </div>
                </div>
              ) : latestReply && onInsertToMain ? (
                <Button size="sm" variant="ghost" className="text-[var(--ink-pine)]" onClick={() => void sendResultToMain(latestReply)}>
                  <CornerDownLeft className="icon-14" aria-hidden="true" /> {t('chat.sideHandback')}
                </Button>
              ) : null}

              {writeHintId && writeHintId === sideSessionId ? (
                <div role="status" className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)] text-[var(--ink-amber)]">
                  {t('chat.sideWriteConcurrencyHint')}
                  <IconButton size="sm" label={t('chat.sideDismissWriteHint')} onClick={() => setWriteHintId(null)}>
                    <X className="icon-12" aria-hidden="true" />
                  </IconButton>
                </div>
              ) : null}

              <Composer
                railController={railController}
                plugins={extensions.plugins}
                textareaRef={textareaRef}
                sessionId={detail?.session.id ?? null}
                todoScratchpad={detail ? { source: detail.session, create: onCreateScratchpadNote, open: onOpenScratchpad } : undefined}
                sessionStatus={detail?.session.status}
                turnCount={detail?.turns.length}
                latestTurn={detail?.turns.at(-1)}
                railSubagentRuns={subagentSnapshot.runs}
                usedSkills={collectUsedSkillSlugs(detail?.messages ?? [])}
                onOpenAttachment={(path, sha256) => setAssetPreview({ path, sha256 })}
                fileChanges={detail?.fileChanges}
                messages={detail?.messages}
                approvalAudits={detail?.approvalAudits}
                teamMembers={teamSnapshot.status?.members.filter((member) => member.state !== 'killed').length ?? 0}
                subagentRuns={subagentSnapshot.runs.length}
                pendingApprovals={dedupePendingAttentionItems({
                  memberApprovals: memberApprovals.approvals, subagentApprovals: subagentSnapshot.approvals,
                }).pendingCount}
                backgroundTasks={backgroundTasks}
                onLoadBackgroundTaskTail={loadTail}
                teamPanel={
                  <ComposerTwinRailTeam
                    team={teamSnapshot}
                    permissionMode={detail?.session.permissionMode}
                    subagentRuns={subagentSnapshot.runs}
                    subagentApprovals={subagentSnapshot.approvals}
                    onOpenTeamBoard={sideSessionId && (team || mainConversation) ? () => {
                      closeRail(null);
                      setTeamBoardOpen(true);
                    } : undefined}
                    onCreateTeam={mainConversation && sideSessionId ? (input) => createTeam(sideSessionId, { ...buildCreateTeamInput({ titleDraft: '', selectedTemplateId: null, templates: [] }), ...input }) : undefined}
                    onStopAllTeam={team && sideSessionId ? () => stopTeamAll(sideSessionId, team.id) : undefined}
                    onResumeAllTeam={team && sideSessionId ? () => resumeTeamAll(sideSessionId, team.id) : undefined}
                    onSetTeamReadonly={team && sideSessionId ? (next) => setTeamReadonly(sideSessionId, team.id, next) : undefined}
                    onDisbandTeam={team && sideSessionId ? () => disbandTeam(sideSessionId, team.id) : undefined}
                    onOpenSubagentSession={(run) => {
                      closeRail(null);
                      if (onOpenSubagentSession) onOpenSubagentSession(run);
                      else setOpenedSubagent(run);
                    }}
                    onStopSubagentRun={async (runId) => {
                      const result = await stopSubagentRun(runId);
                      subagentSnapshot.refresh();
                      return result;
                    }}
                    onMergeSubagentsToTeam={mainConversation && sideSessionId ? async () => {
                      const result = await mergeSubagentsToTeam(sideSessionId);
                      subagentSnapshot.refresh();
                      void refreshTeam(sideSessionId);
                      return result;
                    } : undefined}
                    onRespondSubagentApproval={async (approval, decision) => {
                      const result = await respondSubagentApproval({
                        sessionId: approval.sessionId, approvalId: approval.approvalId, decision,
                      });
                      subagentSnapshot.refresh();
                      return result;
                    }}
                    onSubagentPromoted={subagentSnapshot.refresh}
                  />
                }
                onOpenFileDiff={(change: FileChange) => requestClose(() => onOpenFileDiff(change))}
                pathGrants={pathGrants}
                // 附件预检需要工作区（U-07 契约必填）；侧边会话与父会话共享同一工作区。
                workspaceRoot={parentSession.workspaceRoot}
                slashCommands={mainConversation ? slashCommands : undefined}
                workMode={detail?.session.workMode}
                onWorkModeChange={mainConversation && detail ? (mode) => {
                  const sid = detail.session.id;
                  const bridge = getBridgeOrNull();
                  if (!bridge?.setWorkMode) return;
                  const hasActiveGoal = detail.goal?.status === 'active' && detail.goal?.continuation === true;
                  const resolvedMode = mode === 'plan' ? 'plan' : hasActiveGoal ? 'goal' : mode;
                  void bridge.setWorkMode({ sessionId: sid, mode: resolvedMode })
                    .then(() => refreshDetail(sid), (err) => setError(err));
                } : undefined}
                goal={detail?.goal}
                todos={detail?.todos}
                hasPendingPlanApproval={activeApprovals.some((req) => req.action.toolName === 'exit_plan_mode')}
                onToggleGoalContinuation={mainConversation && detail ? (next) => {
                  const sid = detail.session.id;
                  const bridge = getBridgeOrNull();
                  if (!bridge || !detail.goal) return;
                  void applyComposerModeControl(bridge, detail, next ? 'resume' : 'pause')
                    .then(() => refreshDetail(sid))
                    .catch((err) => { if (sessionIdRef.current === sid) setError(err); });
                } : undefined}
                onClearGoal={mainConversation && detail ? () => {
                  const sid = detail.session.id;
                  const bridge = getBridgeOrNull();
                  if (!bridge) return;
                  void applyComposerModeControl(bridge, detail, 'clear')
                    .then(() => refreshDetail(sid))
                    .catch((err) => { if (sessionIdRef.current === sid) setError(err); });
                } : undefined}
                draft={draft}
                onDraftChange={handleDraftChange}
                annotations={annotations}
                onUpdateAnnotation={onUpdateAnnotation}
                onDeleteAnnotation={onDeleteAnnotation}
                onClearAnnotations={() => updateAnnotations(() => [])}
                draftAttachments={detail?.draftAttachments}
                onDraftAttachmentsChange={(attachments) => {
                  const sessionId = detail?.session.id;
                  if (!sessionId) return Promise.resolve(false);
                  const previous = attachmentWriteRef.current;
                  const save = getBridgeOrNull()?.saveDraft;
                  if (!save) return Promise.resolve(false);
                  const write = Promise.resolve(previous)
                    .then(() => save({ sessionId, attachments }))
                    .then(() => true, failure => {
                      setError(failure);
                      return false;
                    });
                  attachmentWriteRef.current = write;
                  void write.then(saved => {
                    if (saved && attachmentWriteRef.current === write) attachmentWriteRef.current = null;
                  });
                  // 返回给输入台：关闭/拆窗前必须等这次附件落盘真正结束。
                  return write;
                }}
                onSend={handleSend}
                onSendAttachments={(text, attachments, mode) =>
                  handleSend(text, attachments, { sendMode: mode })
                }
                onStop={() => void handleStop()}
                ref={sideComposerRef}
                queuedMessages={detail?.queuedMessages}
                onSendQueuedNow={getBridgeOrNull()?.sendQueuedMessageNow ? handleSendQueuedNow : undefined}
                queuePaused={detail?.queuePaused}
                onRemoveQueuedMessage={(messageId) => void handleRemoveQueued(messageId)}
                onReclaimQueuedMessage={(messageId) => void handleReclaimQueued(messageId)}
                onResumeQueue={() => void handleResumeQueue()}
                isRunning={Boolean(running)}
                permissionMode={detail?.session.permissionMode ?? 'readOnly'}
                permissionLocked={!detail || running}
                allowReadOnlyPermission
                sendDisabled={creatingBranch}
                placeholder={t('chat.sidePlaceholder')}
                ariaLabel={t('chat.sideComposerLabel')}
                onPermissionModeChange={(mode) => void handlePermissionModeChange(mode)}
                providers={providers}
                modelMetadata={modelMetadata}
                selectedProviderId={sideProviderId}
                selectedModelId={sideModelId}
                onSelectModel={handleSelectModel}
                routePicker={routeGroups ? { groups: routeGroups, selectedId: selectedRoute?.id ?? null, onSelect: id => void saveSideRoute(id, null, null) } : undefined}
                reasoningEffort={sideReasoningEffort}
                onReasoningEffortChange={setSideReasoningEffort}
                reasoningSliderEffect={reasoningSliderEffect}
                reducedMotion={reducedMotion}
                onOpenProviderSettings={onOpenProviderSettings}
              />

              {draftSaveFailed ? (
                <div role="status" className="text-center text-[length:var(--fs-count)] text-[var(--status-danger)]">
                  {t('chat.sideDraftFailed')}
                </div>
              ) : null}

              {detail ? (
                <UsageBar
                  usage={detail.usage}
                  subagents={subagentSnapshot.usage}
                  team={teamUsage}
                  // 上下文透视与剪枝详情此前在支线缺失（3.0-SWM-8）：补上会话 id 与压缩状态，
                  // 圆环浮层里就能看到「本轮注入了什么」和「剪枝了多少工具输出」。
                  sessionId={detail.session.id}
                  compaction={detail.compaction}
                  railController={railController}
                  streaming={detail.session.status === 'running'}
                  onOpenSettings={onOpenComposerSettings}
                  hardwareSlot={showHardwareStatusBar ? (
                    <HardwareStatusChip
                      plugins={extensions.plugins}
                      pluginsReady={extensions.pluginsReady}
                      refreshPlugins={extensions.refreshPlugins}
                      actionInFlight={hardwareActionInFlight ?? localHardwareAction}
                      onManagePlugins={onOpenComposerSettings ? () => onOpenComposerSettings('agents-plugins') : undefined}
                      onOpenDiagnostics={(title) => {
                        const bridge = getBridgeOrNull();
                        void bridge?.workbenchLayoutAddTab?.({
                          kind: 'plugin', pane: 'primary', title, sessionId: detail.session.id,
                          selectedPluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID, selectedSlotId: HARDWARE_DIAGNOSTICS_SLOT_ID, reuse: null,
                        }).then(() => bridge.workbenchLayoutFocusMain?.()).catch(setError);
                      }}
                    />
                  ) : null}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {detail && assetPreview ? (() => {
        const item = detail.messages.flatMap((message) => message.attachments ?? []).find((attachment) => attachment.path === assetPreview.path && (attachment.sha256 ?? null) === assetPreview.sha256);
        return item ? (
          <AttachmentPreview
            label={t('workbench.shellAssetPreview', { name: item.name })}
            sessionId={detail.session.id}
            imageSrc={item.previewDataUrl}
            textContent={item.previewText}
            fileName={item.name}
            filePath={item.path}
            fileSizeBytes={item.sizeBytes}
            mimeType={item.mimeType}
            onClose={() => setAssetPreview(null)}
          />
        ) : null;
      })() : null}
      {sideSessionId && teamBoardOpen ? (
        <ModalDialog open onOpenChange={setTeamBoardOpen} title={t('team.board')} maxWidthClass="max-w-4xl">
          <TeamBoardView sessionId={sideSessionId} snapshot={teamSnapshot} modelOptions={[]}
            permissionMode={detail?.session.permissionMode}
            onCreateTeam={mainConversation ? (input) => createTeam(sideSessionId, { ...buildCreateTeamInput({ titleDraft: '', selectedTemplateId: null, templates: [] }), ...input }) : undefined} />
        </ModalDialog>
      ) : null}
      {openedSubagent ? (
        <ModalDialog open onOpenChange={(next) => { if (!next) setOpenedSubagent(null); }}
          title={openedSubagent.agentName} maxWidthClass="max-w-4xl">
          <SubagentSessionTabView
            run={subagentSnapshot.runs.find((run) => run.id === openedSubagent.id) ?? openedSubagent}
            fallbackSessionId={openedSubagent.childSessionId}
            workspaceRoot={parentSession.workspaceRoot}
            approvals={subagentSnapshot.approvals}
            onRefreshApprovals={subagentSnapshot.refresh}
            onStopRun={(runId) => void stopSubagentRun(runId).then(subagentSnapshot.refresh)}
            onPromoted={subagentSnapshot.refresh}
          />
        </ModalDialog>
      ) : null}

      <ModalDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next) {
            afterCloseRef.current = null;
            setConfirmOpen(false);
          }
        }}
        title={t('chat.sideCloseConfirm')}
        description={confirmDescription}
        children={null}
        maxWidthClass="max-w-[440px]"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                afterCloseRef.current = null;
                setConfirmOpen(false);
              }}
            >
              {t('chat.sideKeepOpen')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setConfirmOpen(false);
                if (closeBranchId) void closeTab(closeBranchId);
                else void finalizeClose();
              }}
            >
              {t('chat.sideConfirmClose')}
            </Button>
          </>
        }
      />
    </>
  );
});
