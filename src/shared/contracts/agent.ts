/**
 * Agent 域共享类型：团队（Team）、协作缝（Collaboration）与子智能体（Subagent）。
 * 类型与枚举常量实现见本文件；既有导入路径由 src/shared/contracts.ts 原样转出。
 */
import type { ApprovalActionType, CreateSessionInput, Session, UsageTotals } from './session.js';

// 命名铁令：产品对外一律叫 Team／团队，界面文案不出现「Swarm」；内部类型与表统一 team 前缀。
// 本模块是团队契约的唯一真源：zod（ipc-schemas）、核心（team-service）、渲染层都从这里派生。

export const TEAM_MEMBER_ROLES = [
  'coordinator',
  'executor',
  'verifier',
  'narrator',
  'monitor',
] as const;

export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

/**
 * 成员持久化状态（team_members.state）。
 * waiting=睡下待唤醒（零租约零消耗）；working=运行中；stopped=停止（留言可复活）；killed=永久终止。
 * 界面六态徽章（parked/needs-you/waiting-peer/done/failed 等）由 UI 依据运行事件派生，不入库。
 */
export const TEAM_MEMBER_STATES = ['waiting', 'working', 'stopped', 'killed'] as const;

export type TeamMemberState = (typeof TEAM_MEMBER_STATES)[number];

/** 工作区隔离模式：inherit=共用协调会话工作区；share=git worktree 副本；branch=git clone 独立副本。 */
export const TEAM_WORKSPACE_MODES = ['inherit', 'share', 'branch'] as const;

export type TeamWorkspaceMode = (typeof TEAM_WORKSPACE_MODES)[number];

/** 留言类别：post=公开留言；system=系统行（加入/离开/状态变更）；dm=私聊（dmTo 必填）。 */
export const TEAM_MESSAGE_KINDS = ['post', 'system', 'dm'] as const;

export type TeamMessageKind = (typeof TEAM_MESSAGE_KINDS)[number];

/** 默认频道名：所有成员默认可见。 */
export const TEAM_DEFAULT_CHANNEL = 'main';

/** 留言正文上限（字符）。 */
export const TEAM_MESSAGE_TEXT_MAX = 32_000;

/** 叙述者总览 JSON / 自定义页 HTML 的体积上限（字节，UTF-8 计）。超限拒写，保留最后完好版。 */
export const TEAM_VIEW_MAX_BYTES = 64 * 1024;

/** 团队本体（teams 表）。archivedAt 非空即已解散归档（留痕不删）。 */
export interface Team {
  id: string;
  /** 协调会话：团队挂靠的用户主会话（成员会话的 parentSessionId 指向它）。 */
  coordinatorSessionId: string;
  title: string;
  /** 全队只读一键开关：开启后所有成员写/命令被执行闸双重拒绝。 */
  teamReadonly: boolean;
  createdAt: string;
  archivedAt: string | null;
}

/** 团队成员（team_members 表）。name 队内唯一；id 是应用生成的稳定标识。 */
export interface TeamMember {
  id: string;
  teamId: string;
  /** 队内唯一的花名册名（@mention 寻址用）。 */
  name: string;
  role: TeamMemberRole;
  /** 成员子会话 id（sessions.kind='member'）；协调员成员即协调会话本身。 */
  sessionId: string;
  /** null = 继承协调会话/应用默认模型。 */
  modelId: string | null;
  providerId?: string | null;
  profileId?: string | null;
  duty?: string | null;
  model?: CollaborationModelChoice | null;
  effectiveModel?: ModelTarget | null;
  pendingModel?: ModelTarget | null;
  /** 三开关：写文件 / MCP / 自拉帮手。 */
  enableWrite: boolean;
  enableMcp: boolean;
  enableSubagent: boolean;
  workspaceMode: TeamWorkspaceMode;
  /** 实际工作区路径：inherit=协调会话工作区；share/branch=dataDir 之外的副本路径。 */
  workspacePath: string;
  /** 谁拉起的（成员自拉帮手场景）；null=协调员直接创建。 */
  spawnedByMemberId: string | null;
  state: TeamMemberState;
  createdAt: string;
}

/**
 * kill 确认缝：终止成员后副本可能被安全闸保留
 * （有未提交的活，或无法确认干净）。返回体必须把「为什么保留、有多少活」带出来，
 * 界面据此弹「有 N 处未提交改动，清理后将无法恢复」的确认框；用户确认放弃后
 * 走 `teamReleaseWorkspace(force=true)` 显式清理。绝不静默蒸发。
 */
export interface TeamKillMemberResult {
  /** 终止后的花名册行（state='killed'）。 */
  member: TeamMember;
  /** 副本被保留的原因（人话，可直接进确认文案）；null = 已清理或本来就没有副本。 */
  workspaceWarning: string | null;
  /** 未提交改动条数（workspaceWarning 非空时有意义），供确认弹窗计数。 */
  uncommittedCount: number;
}

/** 留言板一条留言（team_messages 表）。seq 全队单调递增（AUTOINCREMENT），是增量读取游标。 */
export interface BoardMessage {
  seq: number;
  teamId: string;
  /** 发帖者：成员名 / 'coordinator' / 'system' / 'user'。 */
  sender: string;
  text: string;
  /** 解析出的 @mention 名单（含 '@all'）；无提及为空数组。 */
  mentions: string[];
  channel: string;
  kind: TeamMessageKind;
  /** kind='dm' 时的收件成员名；其余为 null。 */
  dmTo: string | null;
  createdAt: string;
}

/** 频道（team_channels 表）。members 为可见成员名单；空数组=全队可见。 */
export interface TeamChannel {
  teamId: string;
  name: string;
  members: string[];
  createdBy: string;
  createdAt: string;
}

/** 叙述者总览真源（team_views 表）：由宿主代码代写入库，不走模型工具写盘。 */
export interface TeamView {
  teamId: string;
  /** 结构化总览（任务卡/阶段/风险）；null=尚无总览。坏 JSON 拒写，保留最后完好版。 */
  viewJson: string | null;
  /** 「叙述者的页面」自定义 HTML（沙箱 iframe 渲染，≤64KB）。 */
  viewHtml: string | null;
  /** 偏好沉淀（反馈按钮改写的 markdown 备忘）。 */
  prefsMd: string | null;
  /** 总览基于哪条留言 seq 生成（增量重写的游标）。 */
  asOfSeq: number;
  updatedAt: string;
}

/** 定时唤醒（team_timers 表）：重启巡检按 nextFireAt 恢复。 */
export const TEAM_TIMER_KINDS = ['once', 'cron'] as const;

export type TeamTimerKind = (typeof TEAM_TIMER_KINDS)[number];

export interface TeamTimer {
  id: string;
  teamId: string;
  /**
   * 到点唤醒谁：**存的是成员名（队内唯一），不是数据库 id**，按名字匹配。
   * `team_timers.target_member_id` 沿用现有列名，按队内成员名查找。
   * 名字不设外键——成员被 kill 后定时器不级联删，由服务层巡检收敛。null=唤醒协调员汇总。
   */
  targetMemberId: string | null;
  kind: TeamTimerKind;
  /** once：等待秒数。 */
  durationSeconds: number | null;
  /** cron：标准 5 段表达式。 */
  cronExpr: string | null;
  /** cron：最多触发次数；null=不限。 */
  maxIterations: number | null;
  /**
   * 预留团队解散或任务收口后的续排策略。当前没有收口事件源，字段尚未生效。
   * cron 按表达式触发，由 maxIterations 决定何时终结（null 表示不限）。
   */
  isDaemon: boolean;
  /**
   * cron：已生效——true = 不抖动、按准确墙钟准点触发（零延迟偏移）；
   * false = 允许抖动以摊平负载尖峰（默认 false）。
   * 抖动口径：once 定时器恒准点、不叠加抖动；只有 cron 在 false 时加 0..999ms 确定性抖动。
   */
  exactTiming: boolean;
  /** once：提前取消条件（'never'/'any'/发送者 id）。 */
  timerCondition: string | null;
  /** 下次触发时间（ISO）；null=已终结。 */
  nextFireAt: string | null;
  firedCount: number;
  createdAt: string;
}

/** 模板里的成员定义（members_json 数组项）：不含运行时字段（id/session/state）。 */
export interface TeamTemplateMember {
  name: string;
  role: TeamMemberRole;
  /** null = 跟随应用默认。 */
  modelId: string | null;
  providerId?: string | null;
  profileId?: string | null;
  duty?: string | null;
  enableWrite: boolean;
  enableMcp: boolean;
  enableSubagent: boolean;
  workspaceMode: TeamWorkspaceMode;
  /** 建队时的首条任务留言（brief）。 */
  brief: string | null;
  defaultSkills?: string[];
}

/** 持久团队模板（team_templates 表）：设置页「子智能体」的模板真源。 */
export interface TeamTemplate {
  id: string;
  name: string;
  members: TeamTemplateMember[];
  defaultReadonly: boolean;
  createdAt: string;
  archivedAt: string | null;
  scope?: CollaborationScope;
  builtin?: boolean;
  /** 整数修订号：保存时必须带「我看到的版本」，否则视为冲突。内置预设恒为 1。 */
  revision?: number;
}

export type CollaborationScope = { kind: 'global' } | { kind: 'projects'; projectIds: string[] };

export interface ModelTarget {
  providerId: string;
  modelId: string;
}

export type CollaborationModelChoice = ModelTarget | { preference: 'fast-affordable' };

export interface CollaborationCatalogInput {
  projectId?: string | null;
  all?: boolean;
}

export interface CollaborationCatalog {
  profiles: SubagentProfile[];
  teams: TeamTemplate[];
}

export const AUTOMATIC_TEAM_TITLE = '即时自动编队';

export type CollaborationSelection =
  | { kind: 'subagent'; profileId?: string; model?: CollaborationModelChoice }
  | { kind: 'team'; mode?: never; title: string; templateId?: string; members?: TeamTemplateMember[]; model?: CollaborationModelChoice }
  | { kind: 'team'; mode: 'auto'; title: typeof AUTOMATIC_TEAM_TITLE; templateId?: never; members?: never; model?: CollaborationModelChoice };

export interface PendingPlanTeam {
  requestId: string;
  selection: Extract<CollaborationSelection, { kind: 'team' }>;
  coordinatorModel?: ModelTarget;
}

export interface CollaborationComposerOptions {
  projectId: string | null;
  selection: CollaborationSelection | null;
  onSelect: (selection: CollaborationSelection | null) => void;
}

export interface CollaborationRunInput {
  parentSessionId: string;
  task: string;
  profileId?: string;
  model?: CollaborationModelChoice;
  coordinatorModel?: ModelTarget;
}

export interface CollaborationRunResult {
  ok: boolean;
  childSessionId: string;
  output: string;
}

/**
 * 成员用量按实际调用汇总 token 数，不包含金额、阈值或费用字段。
 * 由 usage_records 按 team_members.session_id join 聚合而来，不加新列。
 */
export interface MemberUsage {
  memberId: string;
  memberName: string;
  role: TeamMemberRole;
  sessionId: string;
  callCount: number;
  inputTokens: number;
  /** 未命中缓存的输入 token（缓存命中 = inputTokens - uncachedInputTokens）。 */
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

/** 团队状态快照（status 工具 / TEAM_STATUS IPC / 胶囊团队卡共用）。 */
export interface TeamStatus {
  team: Team;
  /** 花名册含协调员：人数与用量同口径。killed 成员也在列，UI 收进「已归档」。 */
  members: TeamMember[];
  channels: TeamChannel[];
  /** 留言板最新 seq；空板为 0。 */
  boardHeadSeq: number;
  /** 按成员分列的真实 token 用量（含协调员与系统角色）。 */
  memberUsage: MemberUsage[];
  /** 团队合计（各成员求和）。 */
  totalUsage: UsageTotals;
}

// ---------------------------------------------------------------- Team 输入契约

export interface CreateTeamInput {
  /** 团队挂靠的协调会话（必须是主会话）。 */
  coordinatorSessionId: string;
  title: string;
  /** 建队即全队只读（默认 false）。 */
  teamReadonly?: boolean;
  /** 可选团队模板 ID：传入时按模板装配默认只读态与预设成员。 */
  templateId?: string | null;
}

/** 拉员参数：n/tasks 批量拉员（同名多副本 n 份 / 按 tasks 分片各带 brief）。 */
export interface TeamAddMemberInput {
  teamId: string;
  /** 花名册基础名：批量时派生 `<name>-1`..`<name>-k`。 */
  name: string;
  brief: string;
  role?: TeamMemberRole;
  /** null/缺省 = 继承协调会话模型。 */
  modelId?: string | null;
  providerId?: string | null;
  profileId?: string | null;
  duty?: string | null;
  model?: CollaborationModelChoice;
  /** 从某成员的会话历史分叉（血缘）。 */
  forkMemberId?: string | null;
  /**
   * 调用者血缘：谁拉起的这个帮手（协调员直接创建时留空）。
   * 工具层/IPC 必须如实传——服务层据此判「只能管自己拉的帮手」；
   * 漏传不会变成「谁都能杀」，而是「谁都管不了」（fail-closed）。
   */
  spawnedByMemberId?: string | null;
  workspaceMode?: TeamWorkspaceMode;
  enableWrite?: boolean;
  enableMcp?: boolean;
  enableSubagent?: boolean;
  /** 加入的频道（默认仅 main）。 */
  channels?: string[];
  /** 同名副本数（与 tasks 二选一）。 */
  n?: number;
  /** 分片任务清单：每项一名成员，各带自己的 brief。 */
  tasks?: string[];
}

export interface TeamPostMessageInput {
  teamId: string;
  /** 发帖成员名（IPC 场景由宿主按会话归属校验后填入）。 */
  sender: string;
  text: string;
  channel?: string;
  /** 私聊收件成员名；给了 dmTo 即 kind='dm'。 */
  dmTo?: string | null;
}

export interface TeamReadBoardInput {
  teamId: string;
  /** 只看该 seq 之后的留言（增量游标）。 */
  since?: number;
  /** 精确取这几条 seq（忽略 since/limit）。 */
  seqs?: number[];
  limit?: number;
  channel?: string;
  /** true = 返回花名册状态而非留言。 */
  status?: boolean;
}

export interface TeamSetMemberModelInput {
  teamId: string;
  memberId: string;
  /** null = 回到继承。 */
  modelId: string | null;
  providerId?: string | null;
  model?: CollaborationModelChoice;
}

export interface TeamKillMemberInput {
  teamId: string;
  memberId: string;
}

export interface TeamStopMemberInput {
  teamId: string;
  memberId: string;
}

export interface TeamSetReadonlyInput {
  teamId: string;
  readonly: boolean;
}

export interface TeamMergeBranchInput {
  teamId: string;
  memberId: string;
}

export interface TeamDisbandInput {
  teamId: string;
}

export interface SaveTeamTemplateInput {
  /** 给了 id 即更新既有模板。 */
  id?: string;
  name: string;
  members: TeamTemplateMember[];
  defaultReadonly?: boolean;
  scope?: CollaborationScope;
  /**
   * 更新时必填「我看到的修订号」。与库里不一致即拒绝保存（别人改过了），
   * 界面据此提示重新加载最新名单。新建时忽略。
   */
  expectedRevision?: number;
}

/**
 * 队内临时席位「保存为子智能体」的草稿。
 *
 * 为什么要有它：临时帮手跑完一轮想留下来，原本只能去设置页手工建档案再回来重绑，
 * 中间还要自己起 slug。这里把「从席位派生一份通用画像」的推演放在服务层，
 * 用户只确认名称、职责与权限，slug 由服务层按既有命名规则生成并去重。
 */
export interface TeamMemberPromoteDraft {
  memberId: string;
  teamId: string;
  slug: string;
  name: string;
  description: string;
  systemPrompt: string;
  scope: SubagentScope;
  /** scope='project' 时的项目根；全局级为 null。 */
  workspaceRoot: string | null;
  enableWrite: boolean;
  enableMcp: boolean;
  workspaceMode: TeamWorkspaceMode;
  autoMatch: boolean;
  tags: string[];
}

export interface TeamMemberPromoteResult {
  profile: SubagentProfile;
  member: TeamMember;
}

export interface ArchiveTeamTemplateInput {
  templateId: string;
  /** false = 取消归档。 */
  archived?: boolean;
}

/**
 * 团队成员待决审批（审批上浮）。
 *
 * 为什么需要它：成员的轮次由团队服务内部发起，ask 档下审批登记在**成员会话**上，
 * 而界面只订阅当前（协调会话）的事件——用户既看不到也答不了，只能等 120 秒超时失败。
 * 上浮口径：**不改存储**（approval_audits 已有 session_id），宿主在内存里把成员会话的
 * `approval.requested` / `approval.resolved` 转成下面的形状推给渲染层；
 * 作答时渲染层回传 `sessionId`（成员会话 id）+ `approvalId`，宿主原样转交
 * `submitApproval`——`SessionService.submitInteractiveApproval` 会校验 sessionId 与
 * approvalId 绑定，跨会话提交会被拒，所以成员会话 id 必须原样带着走。
 */
export interface TeamPendingApproval {
  teamId: string;
  /** 发起审批的成员（花名册行）。协调员自身不会产生团队侧审批。 */
  memberId: string;
  memberName: string;
  /** 成员会话 id：作答时必须原样回传（服务端按它校验归属）。 */
  sessionId: string;
  /** 审批 id（`respondApproval` 的主键）。 */
  approvalId: string;
  toolName: string;
  /**
   * 动作类型：界面按它自适应审批卡文案与风险排序
   * （write/exec/crossWorkspace/sensitiveRead/delete 各不同）。直取 request.action.actionType。
   */
  actionType: ApprovalActionType;
  /** 风险摘要（人类可读）：来自 ApprovalRequest.summary。 */
  summary: string;
  /** 后果说明：来自 ApprovalRequest.consequence。 */
  consequence: string;
  /** 高危标记（受保护路径/跨工作区/发送给模型），界面据此加重视觉。 */
  isProtectedPath: boolean;
  isCrossWorkspace: boolean;
  sendsToModel: boolean;
  requestedAt: string;
  expiresAt: string;
  /** 当前状态：pending=等作答；resolved=已作答；timedOut=超时自动失败。 */
  state: 'pending' | 'resolved' | 'timedOut';
  /** resolved 时的最终决定（approved/denied），其余为 null。 */
  decision: 'approved' | 'denied' | null;
}

/** TEAM_EVENT 订阅载荷：留言增量 / 成员状态变更 / 用量增量 / 总览更新 / 成员审批（照 message.delta 先例节流广播）。 */
export type TeamEvent =
  | { type: 'board.message'; teamId: string; message: BoardMessage }
  | { type: 'member.state'; teamId: string; member: TeamMember }
  | { type: 'member.usage'; teamId: string; usage: MemberUsage }
  | { type: 'team.readonly'; teamId: string; readonly: boolean }
  | { type: 'team.view'; teamId: string; view: TeamView }
  | { type: 'team.archived'; teamId: string }
  /**
   * 成员审批上浮：
   * - `pending` 到达 = 有成员在等用户拍板（界面必须亮提示；不亮就等于用户永远看不到）；
   * - `resolved` / `timedOut` 到达 = 该卡片应转为结果态或消失。
   * 只走内存事件，不落库（真源仍是 approval_audits）。
   */
  | { type: 'approval'; teamId: string; approval: TeamPendingApproval };

// ============================================================================
// 三层多智能体演进契约（1 临时子代理 / 2 持久化子智能体 / 3 团队协同）
// ============================================================================

export const SUBAGENT_TIERS = ['ephemeral', 'persistent'] as const;
export type SubagentTier = (typeof SUBAGENT_TIERS)[number];

export const SUBAGENT_SCOPES = ['project', 'global'] as const;
export type SubagentScope = (typeof SUBAGENT_SCOPES)[number];

export const SUBAGENT_RELATION_MODES = ['inherit', 'independent', 'team'] as const;
export type SubagentRelationMode = (typeof SUBAGENT_RELATION_MODES)[number];

export const SUBAGENT_DEFAULT_RELATIONS = ['independent', 'team'] as const;
export type SubagentDefaultRelation = (typeof SUBAGENT_DEFAULT_RELATIONS)[number];

export const SUBAGENT_RUN_STATUSES = ['running', 'done', 'stopped', 'failed'] as const;
export type SubagentRunStatus = (typeof SUBAGENT_RUN_STATUSES)[number];

/** Tier 2 持久化子智能体画像：落盘于全球 <dataDir>/agents/*.md 或项目 .jiushililu/agents/*.md。 */
export interface SubagentProfile {
  slug: string;
  name: string;
  description: string;
  systemPrompt: string;
  scope: SubagentScope;
  filePath: string;
  modelId: string | null;
  enableWrite: boolean;
  enableMcp: boolean;
  workspaceMode: TeamWorkspaceMode;
  autoMatch: boolean;
  relationMode: SubagentRelationMode;
  updatedAt: string;
  assetId?: string;
  assetScope?: CollaborationScope;
  providerId?: string | null;
  tags?: string[];
  builtin?: boolean;
  defaultSkills?: string[];
}

export interface SaveSubagentProfileInput {
  slug: string;
  name: string;
  description: string;
  systemPrompt: string;
  scope: SubagentScope;
  workspaceRoot?: string | null;
  modelId?: string | null;
  enableWrite?: boolean;
  enableMcp?: boolean;
  workspaceMode?: TeamWorkspaceMode;
  autoMatch?: boolean;
  relationMode?: SubagentRelationMode;
  assetId?: string;
  assetScope?: CollaborationScope;
  providerId?: string | null;
  tags?: string[];
  defaultSkills?: string[];
}

export interface DeleteSubagentProfileInput {
  slug: string;
  scope: SubagentScope;
  workspaceRoot?: string | null;
  assetId?: string;
}

/** 一次独立子代理执行记录（按主会话隔离，支持同主会话内续聊与 1→2 升格）。 */
export interface SubagentRunRecord {
  id: string;
  parentSessionId: string;
  childSessionId: string;
  tier: SubagentTier;
  agentSlug: string | null;
  agentName: string;
  taskSummary: string;
  status: SubagentRunStatus;
  suggestPromote: boolean;
  promotedSlug: string | null;
  errorMessage: string | null;
  /** 持久专员预设的「下一轮续聊」待用模型（从 app_state 回读，避免页签重载后界面与宿主行为脱节）。 */
  pendingModel?: CollaborationModelChoice | null;
  createdAt: string;
  updatedAt: string;
}

/** 1 → 2 升格草稿：由 AI 基于运行上下文与产出自动向上泛化抽象出的三行确认载荷。 */
export interface SubagentPromoteDraft {
  runId: string;
  slug: string;
  name: string;
  description: string;
  systemPrompt: string;
  scope: SubagentScope;
  enableWrite: boolean;
  enableMcp: boolean;
  autoMatch: boolean;
  relationMode: SubagentRelationMode;
}

/** 按子代理实例分列的真实 token 用量（只报 token，不含费用字段）。 */
export interface SubagentUsageItem {
  runId: string;
  childSessionId: string;
  agentName: string;
  tier: SubagentTier;
  agentSlug: string | null;
  status: SubagentRunStatus;
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

/** 独立子代理待决审批上浮（与 TeamPendingApproval 同源结构，复用就地审批交互）。 */
export interface SubagentPendingApproval {
  runId: string;
  parentSessionId: string;
  agentName: string;
  /** 子代理子会话 id：作答时必须原样回传。 */
  sessionId: string;
  approvalId: string;
  toolName: string;
  actionType: ApprovalActionType;
  summary: string;
  consequence: string;
  isProtectedPath: boolean;
  isCrossWorkspace: boolean;
  sendsToModel: boolean;
  requestedAt: string;
  expiresAt: string;
  state: 'pending' | 'resolved' | 'timedOut';
  decision: 'approved' | 'denied' | null;
}

export type SubagentEvent =
  | { type: 'run.created'; parentSessionId: string; run: SubagentRunRecord }
  | { type: 'run.updated'; parentSessionId: string; run: SubagentRunRecord }
  | { type: 'run.usage'; parentSessionId: string; usage: SubagentUsageItem }
  | { type: 'profile.changed'; scope: SubagentScope; slug: string }
  | { type: 'approval'; parentSessionId: string; approval: SubagentPendingApproval };

/**
 * 协作建队输入与结果：这两处形状跨到会话域（`createSession` 用 `CreateSessionInput`、
 * 结果带 `Session`），因此就地归属 Agent 域模块（类型单向引用会话契约，不反向回指）。
 */
export interface CollaborationStartInput {
  requestId: string;
  sessionId?: string;
  createSession?: CreateSessionInput;
  coordinatorModel?: ModelTarget;
  selection: Extract<CollaborationSelection, { kind: 'team' }>;
}

export interface CollaborationStartResult {
  session: Session;
  team: Team | null;
  status: 'ready' | 'failed';
  error?: string;
}
