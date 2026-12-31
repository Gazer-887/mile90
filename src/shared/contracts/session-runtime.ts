/**
 * 会话运行时契约：发送/续跑/停止的输入输出、附件选择与校验、润色、语音状态与工作模式/目标/待办输入。
 * 与 contracts/session.ts（会话域静态契约）分开：前者是「一次调用长什么样」，
 * 后者是「会话实体与事件长什么样」。两者单向引用，本模块不回指总入口 contracts.ts。
 */
import type { PendingPlanTeam } from './agent.js';
import type {
  CommandShell,
  AttachmentInput,
  Message,
  MessageAttachment,
  PermissionMode,
  Session,
  SessionDetail,
  SessionGoal,
  SessionUsageSummary,
  TodoItem,
  Turn,
  WorkMode,
} from './session.js';

export interface SendMessageInput {
  sessionId: string;
  /** 有附件时允许为空串（图片/文本附件本身就是内容）。 */
  text: string;
  /**
   * 首发请求标识（可选）。组队并发送首条消息时，两件事共用同一个标识：
   * 发送已受理但回执丢失时重试，会认回原消息而不是再发一遍。
   * 不传时行为不变。
   */
  requestId?: string;
  routeGroupId?: string | null;
  providerId?: string;
  modelId?: string;
  thinkingMode?: 'enabled' | 'disabled';
  reasoningEffort?: string | null;
  maxOutputTokens?: number | null;
  clearDraft?: boolean;
  /**
   * 发送模式：
   * - `queue`：会话运行中先入队，本轮结束后自动发出；
   * - `inject`：插进**当前轮**——模型下一步调工具时把它喂进去（单步长文本生成中途无法注入）；
   * - 缺省：直接发送（会话空闲时的正常路径）。
   */
  sendMode?: 'queue' | 'inject';
  /** 只给本轮加计划限制，审批通过后才可执行。 */
  planForTurn?: true;
  /** 仅随本轮规划传入，用户批准计划后才开启目标续行。 */
  goalAfterPlan?: true;
  /** 切换持续态，随消息受理落库，排队期间无副作用。 */
  modeIntent?: { mode: 'plan'; objective?: string } | { mode: 'goal'; objective: string };
  /**
   * 内部输入标记：界面动作合成的内容（如 GenUI 按钮回传）。
   * 模型必须看到它，但界面不把它呈现为用户自己发的消息。
   */
  internal?: boolean;
  /** 支线用户明确要求同步时，把最新主线进展附在本轮尾部。 */
  includeBtwParentProgress?: boolean;
  /** 附件声明：核心重新校验路径、哈希与大小，不信任渲染端元数据。 */
  attachments?: AttachmentInput[];
  /**
   * 用户通过 `/skill` 斜杠命令显式强制激活的技能 slug 列表，由内核在 `trailingMessages` 注入完整指南，不破坏静态前缀缓存。
   */
  forcedSkillSlugs?: string[];
  /**
   * 接管交还摘要：人工接管终端期间的命令与输出尾部（已脱敏、去控制字符）。
   * 由渲染层在交还时附上，服务端把它作为本轮上下文前缀注入，不写进用户消息正文。
   */
  takeoverSummary?: {
    startedAt: string;
    endedAt: string;
    inputs: string[];
    outputTail: string;
  } | null;
}

export type GoalCountdownInput = { sessionId: string; countdownId: string } & (
  | { action: 'cancel' | 'continue_now' }
  | { action: 'set_typing'; typing: boolean }
);

export interface BtwParentProgress {
  parentSessionId: string;
  status: Session['status'];
  activeTurnId: string | null;
  todos: TodoItem[];
  messages: Array<Pick<Message, 'role' | 'content' | 'status' | 'toolName'>>;
}

export interface ResolveBtwHandbackInput {
  sessionId: string;
  proposalId: string;
  decision: 'insert_draft' | 'dismiss';
}

export interface RewriteSessionMessageInput {
  sessionId: string;
  messageId: string;
  text?: string;
  resend?: boolean;
}

export interface RewriteSessionMessageResult {
  session: Session;
  archivedSessionId: string;
  sent: SendMessageResult | null;
}

export interface SendMessageResult {
  turn: Turn;
  userMessage: Message;
  assistantMessage: Message | null;
  usage: SessionUsageSummary;
  /** 排队模式下返回：消息已入队，本轮结束后自动发出。 */
  queued?: { id: string; seq: number };
  /**
   * 这次没有真的发送，而是按请求标识认回了此前已受理的那一轮。
   *
   * 必须与首次受理可区分：否则「重试没重复发」和「重试被静默吞掉」在调用方看来一模一样，
   * 界面也没法告诉用户「这条早就发出去了」。缺省（undefined）= 本次是新受理。
   */
  replayed?: boolean;
}

export interface StopSessionResult {
  sessionId: string;
  stopped: boolean;
  activeTurnId: string | null;
}

export interface ResumeSessionInput {
  sessionId: string;
  text?: string;
  providerId?: string;
  modelId?: string;
  thinkingMode?: 'enabled' | 'disabled';
  reasoningEffort?: string | null;
  maxOutputTokens?: number | null;
}

export interface ResumeSessionResult {
  detail: SessionDetail;
  recoveredStaleRun: boolean;
  continuedTurn: SendMessageResult | null;
}

/** 附件校验状态：ok 可直接发送；missing/changed 需要用户重选。 */
export type AttachmentState = 'ok' | 'missing' | 'changed' | 'rejected';

export interface PickAttachmentFilesInput {
  title?: string;
  defaultPath?: string;
}

export interface PickAttachmentFilesResult {
  canceled: boolean;
  /** 选中文件的绝对路径（只引用，不复制）。 */
  paths: string[];
  mediaUrls?: Record<string, string>;
  error?: string | null;
}

export interface SavePastedImageInput {
  /** 只允许 png/jpeg/webp/gif 的 base64 data URL。 */
  dataUrl: string;
  suggestedName?: string;
}

export interface SavePastedImageResult {
  /** 落盘后的绝对路径；失败为 null。 */
  path: string | null;
  error?: string | null;
}

export interface InspectAttachmentInput {
  /** 已建立会话的输入台传会话 id；新会话页 draft 态传 null（U-07）。 */
  sessionId: string | null;
  /**
   * 草稿态预检的工作区：sessionId 为 null 时必填，按该工作区路径守卫预检。
   * 发送首条消息时仍由 resolveAttachments 按真实会话工作区复核，失败整轮拒绝。
   */
  workspaceRoot: string;
  path: string;
}

export interface InspectAttachmentResult {
  state: AttachmentState;
  /** 校验通过时的真实元数据（哈希与大小以磁盘为准）。 */
  attachment: MessageAttachment | null;
  /** 失败原因（可读中文），成功时为 null。 */
  message: string | null;
  /**
   * 图片附件的原始字节（base64 dataURL），仅供渲染层生成缩略图预览。
   *
   * 为什么由核心回传：沙箱下渲染层拿不到本地文件字节（没有 file:// 通道），
   * 而核心在 inspect 时**已经读过这份字节**（resolveAttachment 内部 safeReadFileWithHandle），
   * 顺手回传即可，不必新开预览协议、不必引图像库。非图片或读取失败时为 null。
   * 上限受 ATTACHMENT_MAX_IMAGE_BYTES 约束（10 MiB），不会无限膨胀。
   */
  imageDataUrl?: string | null;
  /** 超限或暂不支持作为附件的合法文件可降级为纯文本路径插入输入框下栏。 */
  fallbackReason?: 'too_large' | 'unsupported_binary' | null;
  /** 供前端降级插入输入框的规范化文件路径（仅在通过路径安全守卫后回传）。 */
  fallbackPath?: string | null;
}

/** 润色动作：修错、优化表达、口语转结构化提示词。 */
export const POLISH_ACTIONS = ['proofread', 'rewrite', 'prompt'] as const;

export type PolishAction = (typeof POLISH_ACTIONS)[number];

export interface PolishTextInput {
  /** 已建立会话传 sessionId；新建会话页未建会话时传 null 或省略。 */
  sessionId?: string | null;
  text: string;
  action: PolishAction;
  providerId?: string;
  modelId?: string;
  /** 调用方生成的请求标识，用于 cancelPolish 精准中止在途请求。 */
  requestId?: string;
}

export interface PolishTextResult {
  /** 润色后的文本；失败或取消时为空串并给出 message。 */
  text: string;
  ok: boolean;
  message: string | null;
  /** 实际使用的模型，供界面如实展示。 */
  providerId: string | null;
  modelId: string | null;
  /** 输出是否因触达上限而被截断。 */
  truncated?: boolean;
  /** 是否被用户主动取消。 */
  canceled?: boolean;
}

/** 语音插件状态：本批不内置引擎，如实报告「未安装」。 */
export interface VoiceEngineStatus {
  installed: boolean;
  engineId: string | null;
  engineLabel: string | null;
  /** 引擎未安装时的说明与配置指引。 */
  message: string;
}

export interface SetWorkModeInput {
  sessionId: string;
  mode: WorkMode;
}

export interface SetPendingPlanTeamInput {
  sessionId: string;
  draft: PendingPlanTeam | null;
}

export interface TimeTravelInput {
  sessionId: string;
  messageId: string;
}

export type TimeTravelMode = 'files_only' | 'files_and_branch' | 'branch_only';
export type MultiFacetTimeTravelInput = TimeTravelInput & { mode?: TimeTravelMode };
export type ConfirmMultiFacetTimeTravelInput = ConfirmTimeTravelInput & { mode?: TimeTravelMode };

export interface TimeTravelEntry {
  path: string;
  action: 'restore' | 'trash';
  status: 'ready' | 'conflict' | 'missingSnapshot' | 'blocked';
}

export interface TimeTravelPreview {
  blockedReason?: string;
  entries: TimeTravelEntry[];
  revision: string;
  mode?: TimeTravelMode;
  commandSideEffectNotice?: string;
}

export interface ConfirmTimeTravelInput extends TimeTravelInput {
  revision: string;
}

export type TimeTravelOutcomeStatus =
  | 'restored'
  | 'trashed'
  | 'unchanged'
  | 'skippedConflict'
  | 'skippedMissingSnapshot'
  | 'skippedBlocked';

export interface TimeTravelOutcomeEntry {
  path: string;
  action: 'restore' | 'trash';
  outcome: TimeTravelOutcomeStatus;
}

export interface TimeTravelResult {
  session: Session;
  entries: TimeTravelEntry[];
  /** 逐文件真实执行结果（已恢复 / 已移入回收站 / 锚点本已不存在 / 各类跳过）。 */
  outcomes?: TimeTravelOutcomeEntry[];
  /** 是否新建了分叉会话（files_only 为 false，branch_only / files_and_branch 为 true）。 */
  branched?: boolean;
  mode?: TimeTravelMode;
}

export interface GoalCheckpoint {
  sessionId: string;
  objective: string;
  rounds: number;
  lastTurnId: string | null;
  touchedFiles: string[];
  summary: string;
  interrupted: boolean;
  updatedAt: string;
}

export type TurnContinuationReason = 'explicit_restart' | 'shutdown' | 'crash';
export const TURN_CONTINUATION_REQUEST_PREFIX = 'turn-continuation:';

/** 统一轮次中断接续断点（覆盖 Chat / Plan / Goal 全模式，存于 app_state，零 Schema 改动）。 */
export interface TurnContinuationCheckpoint {
  sessionId: string;
  turnId: string;
  workMode: WorkMode;
  userPrompt: string;
  assistantPartial: string;
  touchedFiles: string[];
  todosSummary: string[];
  goalObjective: string | null;
  reason: TurnContinuationReason;
  /** 仅用户显式触发「重启并接续」时为 true；普通退出或崩溃恒为 false（禁止自动续发）。 */
  autoResume: boolean;
  interrupted: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RelaunchAppInput {
  /** true = 将当前运行中的主会话标记为显式重启接续（重启后触发 3 秒可取消自动接续倒计时）。 */
  continueActiveRuns?: boolean;
}

export interface RelaunchAppResult {
  relaunched: boolean;
  message?: string;
}

export interface SetSessionGoalInput {
  sessionId: string;
  /** null = 清除目标。 */
  objective: string | null;
  status?: SessionGoal['status'];
  /** 是否开启自动续行（默认关闭）。 */
  continuation?: boolean;
  maxRounds?: number;
}

export interface ListTodosInput {
  sessionId: string;
}

// ---------------------------------------------------------------- 会话独立 Worktree（B3-2）

/**
 * 会话独立 Worktree 元数据在 `app_state` 里的键前缀：`session:worktree:<sessionId>`。
 *
 * 为什么放共享契约而不是宿主：内核（发送闸门、永久删除前的快照）与宿主（建/清理/微标）
 * 都要读同一份元数据，两处各写一遍键名必然漂移——漂移的后果是「副本已清理」的会话
 * 仍被放行写入，落到一个已经不存在的目录上。
 */
export const SESSION_WORKTREE_STATE_PREFIX = 'session:worktree:';

/** 元数据键：`<前缀><sessionId>`。 */
export function sessionWorktreeStateKey(sessionId: string): string {
  return `${SESSION_WORKTREE_STATE_PREFIX}${sessionId}`;
}

/**
 * 会话独立 Worktree 的登记信息。
 *
 * `cleanedAt` 非空 = 副本目录已被清理（会话仍在）：此后该会话禁发消息、禁工作台写入，
 * 避免把操作落到一个已经删掉的目录上（`workspace_root_unreachable` 悬空报错）。
 */
export interface SessionWorktreeInfo {
  sessionId: string;
  /**
   * 副本目录绝对路径：`<worktreeRoot>/sessions/<token>`，与分支名解耦。
   *
   * 为什么目录名不是会话 id：会话 id 由存储在插入时生成，而会话的 `workspace_root`
   * 写入后不可改；要让会话真的工作在副本里，副本必须先于会话存在，目录名因此由宿主先分配，
   * 会话与副本的对应关系由本元数据的 `sessionId` 绑定。
   */
  path: string;
  /** 分支名原样保留（`feat/foo` 的斜杠不篡改）。 */
  branch: string;
  /** 主仓工作树根（`git rev-parse --show-toplevel`）。 */
  mainRepo: string;
  createdAt: string;
  cleanedAt: string | null;
}

/** 项目目录的 git 探测结论（决定界面是否显示「在独立 Worktree 中新建」）。 */
export interface ProjectGitInfo {
  isGitRepo: boolean;
  /** git 仓库根；非 git 时原样回项目目录。 */
  rootPath: string;
}

export interface CreateSessionWorktreeInput {
  projectId: string;
  /** 目标分支名；走 `git check-ref-format --branch` 校验，斜杠原样保留。 */
  branch: string;
  title?: string;
  permissionMode?: PermissionMode;
  workMode?: WorkMode;
}

export interface CreateSessionWorktreeResult {
  session: Session;
  worktree: SessionWorktreeInfo;
}

/**
 * 解析 `app_state` 里的 Worktree 元数据。
 *
 * 口径：**形状不对一律当作「没有 Worktree」**（返回 null）。这份键只由本应用写入，
 * 解析不出来只可能是损坏或被手工改库；此时按普通会话放行优于把整个会话锁死——
 * 真正要防的「副本已清理」状态由 `cleanedAt` 明确表达，不会靠「解析失败」来兜。
 */
export function parseSessionWorktreeInfo(value: unknown): SessionWorktreeInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (key: keyof SessionWorktreeInfo): string | null => {
    const raw = record[key];
    return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
  };
  const sessionId = text('sessionId');
  const worktreePath = text('path');
  const branch = text('branch');
  const mainRepo = text('mainRepo');
  const createdAt = text('createdAt');
  if (!sessionId || !worktreePath || !branch || !mainRepo || !createdAt) return null;
  const cleanedAtRaw = record.cleanedAt;
  if (cleanedAtRaw !== null && (typeof cleanedAtRaw !== 'string' || cleanedAtRaw.trim().length === 0)) {
    return null;
  }
  return {
    sessionId,
    path: worktreePath,
    branch,
    mainRepo,
    createdAt,
    cleanedAt: typeof cleanedAtRaw === 'string' ? cleanedAtRaw : null,
  };
}

// ---------------------------------------------------------------- 主会话定时唤醒（M12-1）

/**
 * 主会话定时器的类型。
 *
 * `cron` 仅为**落表预留**：`schedule_wakeup` 只暴露一次性唤醒，故意不给 cron 参数——
 * 没实现的调度能力一旦暴露在工具参数里，模型就会用它，然后拿到一个不生效的承诺。
 */
export const SESSION_TIMER_KINDS = ['once', 'cron'] as const;
export type SessionTimerKind = (typeof SESSION_TIMER_KINDS)[number];

export const SESSION_TIMER_STATUSES = ['pending', 'fired', 'cancelled', 'expired'] as const;
export type SessionTimerStatus = (typeof SESSION_TIMER_STATUSES)[number];

/**
 * 提前取消条件。
 *
 * - `never`：只有到点才唤醒（默认）；
 * - `any`：用户主动发消息（含排队/插话）或非内部续跑时取消；
 * - 其它字符串：**唤醒方 id**（后台任务 id / 子代理 id），只由对应来源的回调精确取消。
 *
 * 为什么必须能精确到来源：`any` 会让「我自己定的闹钟被后台任务完成事件取消」这种
 * 误杀成为可能；带 id 的条件才让「谁吵醒我」这件事可判定。
 */
export type SessionTimerCondition = 'never' | 'any' | string;

export interface SessionTimer {
  id: string;
  sessionId: string;
  kind: SessionTimerKind;
  status: SessionTimerStatus;
  /** 唤醒时喂给模型的提示词。 */
  prompt: string;
  /** 模型自己说明的定闹钟理由（给人看）。 */
  reason: string | null;
  /** 触发时间（ISO）。 */
  fireAt: string;
  /** 预留列：cron 表达式（本包不实现 cron 调度）。 */
  cronExpr: string | null;
  /** 预留列：cron 最多触发次数。 */
  maxIterations: number | null;
  /** 预留列：cron 是否准点触发。 */
  exactTiming: boolean;
  timerCondition: SessionTimerCondition;
  /** 唤醒来源标识（后台任务 id / 子代理 id）；`any` 与 `never` 时为 null。 */
  cancelToken: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSessionTimerInput {
  sessionId: string;
  prompt: string;
  reason?: string | null;
  /** 距现在的秒数；由服务层换算成 `fireAt`，避免内核与宿主各算一次时钟。 */
  durationSeconds: number;
  timerCondition?: SessionTimerCondition;
  /** 带 id 的取消条件对应的来源标识。 */
  cancelToken?: string | null;
}

/** 定时器的界面快照：给输入台上方的倒计时条用。 */
export interface SessionTimerSnapshot {
  id: string;
  sessionId: string;
  prompt: string;
  reason: string | null;
  fireAt: string;
  status: SessionTimerStatus;
}

// ---------------------------------------------------------------- 便签纸条墙（M12-2）

/**
 * 十二款柔和纸张色。
 *
 * 颜色是**语义无关**的纯装饰：用户按心情挑，不承担状态含义
 * （状态由「进行中 / 已归档」表达）。所以这里只有色名，不给每个色绑业务语义。
 * 前六款是 M12-2 的原始色板，后六款为 P2-D 扩充；浅/深两套主题分别校准可读对比。
 */
export const SCRATCHPAD_COLORS = [
  'butter',
  'sakura',
  'mint',
  'sky',
  'lavender',
  'ivory',
  'apricot',
  'mist',
  'moss',
  'coral',
  'clay',
  'stone',
] as const;
export type ScratchpadColor = (typeof SCRATCHPAD_COLORS)[number];

export const DEFAULT_SCRATCHPAD_COLOR: ScratchpadColor = 'butter';

export interface ScratchpadNote {
  id: string;
  content: string;
  color: ScratchpadColor;
  /** 置顶（图钉）：置顶的排在最前，其余按 sortOrder。 */
  pinned: boolean;
  /** 非空 = 已归档（从桌面收走，可「放回桌面」找回）。 */
  archivedAt: string | null;
  sortOrder: number;
  projectId: string | null;
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveScratchpadNoteInput {
  /** 带 id = 改既有；不带 = 新建。 */
  id?: string;
  content: string;
  color?: ScratchpadColor;
  pinned?: boolean;
  archived?: boolean;
  sortOrder?: number;
  projectId?: string | null;
  sessionId?: string | null;
}

// ---------------------------------------------------------------- 跨会话全文搜索（E-13）

export interface SearchMessagesInput {
  query: string;
  projectId?: string | null;
  /** 起始时间（含），ISO；null = 不限。 */
  since?: string | null;
  /** 结束时间（含），ISO；null = 不限。 */
  until?: string | null;
  limit?: number;
}

export interface SearchMessageHit {
  messageId: string;
  sessionId: string;
  sessionTitle: string;
  role: string;
  /** 命中词周围的片段，已脱敏。 */
  snippet: string;
  createdAt: string;
}

export interface SearchSessionHit {
  sessionId: string;
  title: string;
  projectId: string | null;
  updatedAt: string;
}

/** 消息正文与标题分两段：界面上「会话标题」与「消息正文」要分开呈现。 */
export interface SearchMessagesResult {
  messages: SearchMessageHit[];
  sessions: SearchSessionHit[];
}

export type BackgroundTaskStatus = 'running' | 'exited' | 'killed';
export type ScopedBackgroundTaskSourceKind = 'session' | 'subagent';
export interface BackgroundTaskChangeEvent {
  type: 'started' | 'finished';
  taskId: string;
  sessionId: string | null;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  command: string;
}

export interface ScopedBackgroundTaskSummary extends Omit<BackgroundTaskChangeEvent, 'type'> {
  ownerSessionId: string;
  sourceKind: ScopedBackgroundTaskSourceKind;
  sourceLabel: string | null;
  shell: CommandShell;
  stdoutLines: number;
  stderrLines: number;
}

export interface ScopedBackgroundTaskDetail extends ScopedBackgroundTaskSummary {
  stdoutTail: string;
  stderrTail: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/** 会话提醒信号：sessionId/type 标明触发来源，pending 携带主进程按规范请求键去重后的全量主会话待处理键快照。 */
export interface SessionAttentionEvent {
  sessionId: string;
  type: string;
  pending?: Record<string, string[]>;
}
