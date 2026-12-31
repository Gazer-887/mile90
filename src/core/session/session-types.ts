import type {
  ApprovalAuditRecord, ApprovalDecision, ApprovalRequest, CollaborationStartInput, EventOwner, FileChange,
  PermissionMode, Session, Turn, TurnStatus,
} from '../../shared/contracts.js';
import type { AppSettings } from '../../shared/desktop.js';
import type { CreateApprovalActionInput } from '../approval.js';
import type { RuleRegistry } from '../skills/rule-registry.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import type { HookEngine } from '../hooks/hook-engine.js';
import type { ClockPort } from '../clock.js';
import type {
  ApprovalPort, CredentialPort, ProviderPort, StoragePort, WorkbenchPort,
} from '../ports.js';
import type { PathPolicyConfig } from '../security/path-guard.js';

export interface TeamTurnHooks {
  /** 成员身份系统提示；非团队成员返回 null（普通会话完全不受影响）。 */
  describeMemberContext(sessionId: string): string | null;
  /**
   * 消费「本轮到此收尾」请求（`team_wait` 落的标记）。
   *
   * 照 `exit_plan_mode`「工具改变轮次走向」的先例：工具层不碰轮次状态机，
   * 由运行器在工具步边界问一次、拿到 true 就优雅收尾（下一轮开头照常是全新一轮）。
   */
  consumeParkRequest(sessionId: string): boolean;
  assemblePlanTeam?(input: CollaborationStartInput & { sessionId: string }, assertCurrent: () => void): Promise<void>;
  /** 会话作为协调员名下是否有未归档且存在 working 成员的活跃团队（软删保护用）。 */
  hasActiveMembersForSession?(sessionId: string): boolean;
  /** 会话软删时归档名下空闲团队并返回被归档的团队 id（供 8 秒撤销还原）。 */
  onSessionSoftDeleted?(sessionId: string): string[];
  /** 8 秒软删撤销时按原记录取消归档这些团队。 */
  onSessionUndoRestore?(teamIds: readonly string[]): void;
}

export interface SubagentTurnHooks {
  /** 独立子代理子会话（kind === 'subagent'）系统提示；非子代理返回 null。 */
  describeSubagentContext(sessionId: string): string | null;
  /** 主会话（kind === 'main'）可用的 Tier 2 子智能体目录与路由纪律。 */
  describeMainGuidance(session: Session): string | null;
}

export interface MemoryTurnHooks {
  /** 用户发消息活动信号：立即中止进行中的空闲梦境并重置计时器。 */
  notifyUserActivity?(sessionId: string): void;
  /** 主会话（kind === 'main'）静态前缀快照：画像与稳定基线。 */
  buildStaticPrefix(session: Session): string | null;
  /** 主会话（kind === 'main'）动态尾块：按相关性与预算召回经验、门控情感与已认领交接单。 */
  buildDynamicTail(input: {
    turnId?: string;
    session: Session;
    userText: string;
    isFirstTurn: boolean;
  }): string | null;
  /** 轮次正常完成后非阻塞触发提取与深度复盘。 */
  onTurnCompleted?(input: {
    session: Session;
    turn: Turn;
    userText: string;
    hadToolCalls: boolean;
    hadErrorRecovery: boolean;
  }): void | Promise<void>;
}

/** 透视镜用的工具定义描述：内置工具归一组，外部服务器工具按服务器分组。 */
export interface TurnToolDescription {
  name: string;
  description: string;
  parameters: unknown;
  serverName: string | null;
}

export interface SessionServiceOptions {
  readSettings?: () => AppSettings;
  storage: StoragePort;
  providerPort?: ProviderPort;
  approvalPort?: ApprovalPort;
  credentialPort?: CredentialPort;
  workbenchPort?: WorkbenchPort;
  onProviderConfigDeleted?: (providerId: string) => void | Promise<void>;
  processId?: string;
  leaseTtlMs?: number;
  leaseHeartbeatIntervalMs?: number;
  partialFlushIntervalMs?: number;
  clock?: ClockPort;
  /** 附件路径守卫策略（Vault/受保护/应用私有目录）；缺省不额外保护。 */
  attachmentPolicy?: PathPolicyConfig;
  /** 团队运行期钩子（M4 切片 2）；缺省=纯单会话，团队相关分支全部退化为无操作。 */
  team?: TeamTurnHooks;
  /**
   * 主会话定时唤醒钩子（M12-1）；缺省=不暴露 `schedule_wakeup`，轮次行为与本包之前一致。
   *
   * 只声明运行期真正需要的两件事：消费「本轮到此收尾」标记、按来源取消定时器。
   * 完整服务（落库、句柄、扫描）由宿主装配后传入。
   */
  sessionTimers?: {
    consumeParkRequest(sessionId: string): boolean;
    cancelByCondition(sessionId: string, senderId: string | null): unknown[];
  } | null;
  /** 子代理运行期钩子（G4）；缺省=跳过主会话目录注入，kind='subagent' 仍跳过 GENUI_TEACHING_TEXT。 */
  subagent?: SubagentTurnHooks;
  /** 记忆运行期钩子（M5）；缺省=纯单会话，无记忆注入与复盘。 */
  memory?: MemoryTurnHooks;
  /** 技能与条件规则注册表（M6-1）；缺省安全降级不注入。 */
  skillRegistry?: SkillRegistry | null;
  ruleRegistry?: RuleRegistry | null;
  /** 生命周期钩子引擎（M6-3）；缺省无操作。 */
  hookEngine?: HookEngine | null;
  prepareTurnTools?: (sessionId: string, signal: AbortSignal) => Promise<void>;
  /**
   * 透视镜（M6-5）：本轮将发给模型的工具定义（与供应商取工具清单同一口径）。缺省则透视镜不列工具层。
   * 只用于估算 token，不改变发出的清单。
   */
  describeTurnTools?: (sessionId: string) => readonly TurnToolDescription[];
  /** 主会话切换权限模式时通知宿主（如同步 lastPermissionMode）。 */
  onMainPermissionModeChanged?: (mode: PermissionMode, session: Session) => void;
}

export interface RegisterInteractiveApprovalOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RequestApprovalInput {
  sessionId: string;
  turnId: string;
  callId: string;
  action: Omit<CreateApprovalActionInput, 'sessionId' | 'turnId' | 'callId'>;
  summary: string;
  consequence: string;
  isProtectedPath?: boolean;
  isCrossWorkspace?: boolean;
  sendsToModel?: boolean;
  requireUserApproval?: boolean;
  ttlMs?: number;
  signal?: AbortSignal;
  /** 权限体系 V2 审批卡元数据（仅展示与按钮裁剪；授权落档由宿主二次复验决定）。 */
  pathTier?: 'L0' | 'L1' | 'L2' | 'L3';
  grantScopeRoot?: string | null;
  grantAccess?: 'ro' | 'rw';
  allowPermanentGrant?: boolean;
  commandGrant?: ApprovalRequest['commandGrant'];
  fullModeBoundary?: ApprovalRequest['fullModeBoundary'];
  permissionGrant?: ApprovalRequest['permissionGrant'];
}

export interface RequestApprovalOutcome {
  request: ApprovalRequest;
  decision: ApprovalDecision;
  audit: ApprovalAuditRecord;
}

export interface RecordToolMessageInput {
  id?: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  content: string;
  status: TurnStatus;
  owner?: EventOwner;
  fileChange?: Omit<FileChange, 'id' | 'sessionId' | 'turnId' | 'callId' | 'createdAt'> & {
    id?: string;
    createdAt?: string;
  };
}
