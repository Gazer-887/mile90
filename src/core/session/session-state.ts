import type { McpResourceReadPort } from './mention-context.js';
import crypto from 'node:crypto';
import type {
  ApprovalDecision, ApprovalRequest, PermissionMode, RunEvent, SendMessageInput,
  SendMessageResult, Session, SessionGoal, UserQuestionRequest,
} from '../../shared/contracts.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../shared/desktop.js';
import type { RuleRegistry } from '../skills/rule-registry.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import type { HookEngine } from '../hooks/hook-engine.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import type { CoreError } from '../errors.js';
import { ModelRouter } from '../provider/model-router.js';
import {
  FailClosedApprovalPort, UnsupportedCredentialPort, UnsupportedProviderPort,
  UnsupportedWorkbenchPort, type ApprovalPort, type CredentialPort, type ProviderPort,
  type RoutedToolOutcome, type StoragePort, type WorkbenchPort,
} from '../ports.js';
import type { PathPolicyConfig } from '../security/path-guard.js';
import type {
  TeamTurnHooks, SubagentTurnHooks, MemoryTurnHooks, SessionServiceOptions,
} from './session-types.js';
import type { SessionService } from '../session-service.js';
import type { OrchestratedTurn } from './orchestrator.js';

export function newId(prefix: string): string {  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export interface QueuedStart {
  messageId: string;
  stopped: boolean;
  turnId?: string;
}

export interface GoalAttempt {
  goal: SessionGoal;
  lastTurnId: string | undefined;
  turnId?: string;
  retry: number;
  recovering: boolean;
  startingController?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  completedTools: Map<string, RoutedToolOutcome>;
  interruptedTools: Set<string>;
}

export type ReclaimOwner = number | object;

export interface ActiveRunState {
  turnId: string;
  leaseToken: string;
  controller: AbortController;
  leaseLostError: CoreError | null;
  orchestration?: OrchestratedTurn;
}

export interface CompactShadow {
  baseCompactedBeforeSeq: number;
  throughSeq: number;
  summary: string;
  baselineTokens: number;
  baselineTurns: number;
  addedTokens: number;
  addedTurns: number;
  /** 草拟时的主会话目标；模型或路由切换后旧摘要不得继续显示为就绪。 */
  target: { providerId: string; modelId: string };
  windowTokens: number;
}

export interface BackgroundCompactPreflight {
  controller: AbortController;
  target: { providerId: string; modelId: string };
  grantKey: string;
  mainTarget: { providerId: string; modelId: string };
}

export interface BackgroundCompactTask {
  controller: AbortController;
  promise: Promise<void>;
  baseCompactedBeforeSeq: number;
  throughSeq: number;
  baselineTokens: number;
  baselineTurns: number;
  /** 实际补全目标，可能是 compressionModelOverride。 */
  target: { providerId: string; modelId: string };
  /** 启动时采用的主会话目标与窗口，用于设置变化后的重验。 */
  mainTarget: { providerId: string; modelId: string };
  windowTokens: number;
}

export const MAX_PRESERVED_COMPACT_SUMMARY_CHARS = 1_600;

/** 所有压缩摘要都给早期历史留固定预算；超限先裁新正文，不挤掉 previous。 */
export function preserveCompactSummary(
  nextSummary: string,
  previousSummary: string | null | undefined,
  focusSection = '',
  maxChars = 4_000,
): string {
  const previous = (previousSummary?.trim() ?? '').slice(0, MAX_PRESERVED_COMPACT_SUMMARY_CHARS);
  const marker = '\n### 早期压缩摘要（延续保留）\n';
  const suffix = `${focusSection.slice(0, 800)}${previous ? `${marker}${previous}` : ''}`.slice(0, maxChars);
  const available = Math.max(0, maxChars - suffix.length);
  if (!nextSummary.trim()) return suffix.slice(0, maxChars);
  return `${nextSummary.slice(0, available)}${suffix}`.slice(0, maxChars);
}

export function compactionSessionIds(state: SessionRuntimeState): Set<string> {
  return new Set([
    ...state.backgroundCompactPreflights.keys(),
    ...state.backgroundCompactTasks.keys(),
    ...state.activeCompactions.keys(),
    ...state.compactShadows.keys(),
    ...state.manualCompactControllers.keys(),
  ]);
}

/** 手动压缩、停止或删除会话时，内存预备摘要与在途请求一起作废。 */
export function invalidateShadow(state: SessionRuntimeState, sessionId: string): void {
  abortManualCompact(state, sessionId);
  const task = state.backgroundCompactTasks.get(sessionId);
  if (task && !task.controller.signal.aborted) task.controller.abort();
  const preflight = state.backgroundCompactPreflights.get(sessionId);
  if (preflight && !preflight.controller.signal.aborted) preflight.controller.abort();
  if (state.backgroundCompactPreflights.get(sessionId) === preflight) {
    state.backgroundCompactPreflights.delete(sessionId);
  }
  state.manualCompactControllers.delete(sessionId);
  state.backgroundCompactTasks.delete(sessionId);
  state.compactShadows.delete(sessionId);
}

export function abortManualCompact(state: SessionRuntimeState, sessionId: string): void {
  const controller = state.manualCompactControllers.get(sessionId);
  if (controller && !controller.signal.aborted) controller.abort();
  state.manualCompactControllers.delete(sessionId);
}

/** 选择模型、路由或编排变化后，旧内存摘要与在途请求一并作废。 */
export function invalidateShadowsForModelChange(
  state: SessionRuntimeState,
  changedSessionId?: string,
): void {
  const sessionIds = changedSessionId
    ? [changedSessionId]
    : new Set([
        ...state.backgroundCompactPreflights.keys(),
        ...state.backgroundCompactTasks.keys(),
        ...state.compactShadows.keys(),
        ...state.manualCompactControllers.keys(),
      ]);
  for (const sessionId of sessionIds) invalidateShadow(state, sessionId);
}

interface PendingInteractiveApproval {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  cleanup: () => void;
}

interface PendingQuestion {
  request: UserQuestionRequest;
  resolve: (answers: Record<string, string>) => void;
  cancel: () => void;
}

export class SessionRuntimeState {
  readonly storage: StoragePort;
  readonly readSettings: () => AppSettings;
  readonly modelRouter: ModelRouter;
  readonly providerPort: ProviderPort;
  readonly approvalPort: ApprovalPort;
  readonly credentialPort: CredentialPort;
  readonly workbenchPort: WorkbenchPort;
  readonly onProviderConfigDeleted?: (providerId: string) => void | Promise<void>;
  readonly onMainPermissionModeChanged?: (mode: PermissionMode, session: Session) => void;
  readonly processId: string;
  readonly leaseTtlMs: number;
  readonly leaseHeartbeatIntervalMs: number;
  readonly partialFlushIntervalMs: number;
  readonly clock: ClockPort;
  readonly attachmentPolicy?: PathPolicyConfig;
  teamHooks: TeamTurnHooks | null;
  /**
   * 主会话定时唤醒服务（M12-1）。缺省 null = 不暴露 `schedule_wakeup`，
   * 也不消费收尾标记——没接服务时轮次行为与本包之前逐字节一致。
   */
  sessionTimers: {
    getPending?(sessionId: string): unknown;
    consumeParkRequest(sessionId: string): boolean;
    cancelByCondition(sessionId: string, senderId: string | null): unknown[];
  } | null;
  subagentHooks: SubagentTurnHooks | null;
  memoryHooks: MemoryTurnHooks | null;
  mcpResourcePort: McpResourceReadPort | null = null;
  skillRegistry: SkillRegistry | null;
  ruleRegistry: RuleRegistry | null;
  hookEngine: HookEngine | null;
  readonly prepareTurnTools?: SessionServiceOptions['prepareTurnTools'];
  readonly describeTurnTools?: SessionServiceOptions['describeTurnTools'];

  readonly subscribers = new Map<string, Set<(event: RunEvent) => void>>();
  readonly allSubscribers = new Set<(event: RunEvent) => void>();
  readonly activeRuns = new Map<string, ActiveRunState>();
  readonly goalAttempts = new Map<string, GoalAttempt>();
  readonly goalVerifications = new Map<string, AbortController>();
  goalRecoveryDisposed = false;
  /**
   * 队列暂停标记（P0，2026-11-19）。
   *
   * 为什么需要：旧实现在 `finally` 里无条件 `scheduleNextQueued`，注释还写着
   * 「无论完成、失败还是被停止，队列都该继续」。但用户主动停止或本轮出错时继续自动发，
   * 会让排在后面的消息连环失败——统一口径是「队列已暂停（内容未丢失）」并给「继续」入口。
   *
   * 存储选择：进程内 Map 而非落库。暂停是「此刻要不要自动发」的运行时意图，
   * 重启后队列本就不自动续跑（要用户发消息触发），语义一致，且不引入迁移。
   */
  readonly pausedQueues = new Set<string>();
  /** 暂停原因（界面文案要区分「你中断了」和「出错了」）。 */
  readonly pausedQueueReasons = new Map<string, 'stopped' | 'error'>();
  /** 窗口确认输入台可接收期间，认领的条目仍留在数据库。 */
  readonly reclaimingMessages = new Map<string, { sessionId: string; owner: ReclaimOwner }>();
  readonly queuesWaitingForReclaim = new Set<string>();
  /** 附件预检期间保留队列行，等建轮事务一并消费。 */
  readonly immediateQueuedMessages = new Map<string, string>();
  readonly startingQueuedMessages = new Map<string, QueuedStart>();
  readonly pendingInteractiveApprovals = new Map<string, PendingInteractiveApproval>();
  /** 按 sessionId 串行化交互审批弹窗，避免同轮并发多个工具调用时后续项在排队期间空烧倒计时。 */
  readonly sessionApprovalQueues = new Map<string, Promise<void>>();
  /** 模型提问的等待表：与审批分开，避免问答污染审批审计。 */
  readonly pendingQuestions = new Map<string, PendingQuestion>();
  /**
   * 每个会话最近一次实际使用的模型：续行与完成度验证都要沿用同一模型，
   * 不能靠调用方再传一遍（续行是运行时自己发起的）。
   */
  readonly lastModelBySession = new Map<
    string,
    { providerId: string; modelId: string }
  >();
  /** 在途润色请求控制器表（UX-17）：用户取消或切换会话时可立即中止底层网络请求。 */
  readonly activePolishControllers = new Map<string, AbortController>();
  /** Tier 3 的摘要与任务只驻留内存；切点仍由持久 compact 状态与消息序号决定。 */
  readonly activeCompactions = new Map<string, { trigger: 'auto' | 'manual'; startedAt: string }>();
  readonly compactShadows = new Map<string, CompactShadow>();
  readonly backgroundCompactTasks = new Map<string, BackgroundCompactTask>();
  /** 异步预检尚未获准发起模型调用，不计入 pending，也不广播“正在准备”。 */
  readonly backgroundCompactPreflights = new Map<string, BackgroundCompactPreflight>();
  /** 手动 /compact 的模型调用也按会话登记，停止、删除或关库时必须中止。 */
  readonly manualCompactControllers = new Map<string, AbortController>();
  backgroundCompactionsDisposed = false;
  /**
   * 忙碌会话的待唤醒槽（M12-1）：会话正忙时到点的定时器写进这里，
   * 由轮次 `finally` 在队列与 Goal 续行**之前**优先消费。
   *
   * 为什么需要槽而不是直接发：直接发会撞 `LEASE_CONFLICT`（本轮还持着租约）；
   * 丢掉则等于闹钟白定。存槽让「不丢也不撞」成为一条可断言的路径。
   */
  readonly pendingWakeups = new Map<string, { prompt: string; timerId: string }>();

  constructor(
    options: SessionServiceOptions,
    readonly service: SessionService,
    readonly runTurn: (input: SendMessageInput, acceptance?: QueuedStart, goalAttempt?: GoalAttempt) => Promise<{ result: SendMessageResult; recoveredStaleRun: boolean }>,
  ) {
    this.storage = options.storage;
    this.readSettings = options.readSettings ?? (() => DEFAULT_HOST_APP_SETTINGS);
    this.clock = options.clock ?? systemClock;
    this.modelRouter = new ModelRouter(this.readSettings, () => this.clock.nowMs());
    this.processId =
      options.processId ?? `proc_${process.pid}_${crypto.randomUUID().slice(0, 8)}`;
    this.leaseTtlMs = options.leaseTtlMs ?? 15_000;
    this.leaseHeartbeatIntervalMs = options.leaseHeartbeatIntervalMs ?? 5_000;
    // 默认 1200ms 低频节流快照写盘：兼顾崩溃恢复与极低磁盘写放大（UX-15）。
    this.partialFlushIntervalMs = Math.max(0, options.partialFlushIntervalMs ?? 1200);
    this.providerPort = options.providerPort ?? new UnsupportedProviderPort();
    this.approvalPort =
      options.approvalPort ?? new FailClosedApprovalPort(this.processId, this.clock);
    this.credentialPort = options.credentialPort ?? new UnsupportedCredentialPort();
    this.workbenchPort = options.workbenchPort ?? new UnsupportedWorkbenchPort();
    this.onProviderConfigDeleted = options.onProviderConfigDeleted;
    this.onMainPermissionModeChanged = options.onMainPermissionModeChanged;
    this.attachmentPolicy = options.attachmentPolicy;
    this.teamHooks = options.team ?? null;
    this.sessionTimers = options.sessionTimers ?? null;
    this.subagentHooks = options.subagent ?? null;
    this.memoryHooks = options.memory ?? null;
    this.skillRegistry = options.skillRegistry ?? null;
    this.ruleRegistry = options.ruleRegistry ?? null;
    this.hookEngine = options.hookEngine ?? null;
    this.prepareTurnTools = options.prepareTurnTools;
    this.describeTurnTools = options.describeTurnTools;
  }
}
