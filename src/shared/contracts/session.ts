import type { VaultCredentialRequest, VaultCredentialResolution } from '../vault.js';
import type { PendingPlanTeam } from './agent.js';
import type { ModelSwitch, OrchestratorPhase, SessionOrchestratorState } from './routing.js';

/** 会话轮次、消息与附件的共享类型。 */
export type TurnStatus =
  | 'running'
  | 'waitingApproval'
  | 'stopped'
  | 'failed'
  | 'completed';

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

/**
 * 附件类型。
 * - image：多模态 content part（provider 侧转 image part）
 * - text：作为可折叠文本附件拼进上下文
 * - pdf：核心提取文字后按文本注入；提取失败则标注「内容不可读」
 * - video：只登记元数据（文件名/大小/容器），**内容不读**——不伪装多模态
 */
export type AttachmentKind = 'image' | 'text' | 'pdf' | 'video';

/**
 * 消息附件：只引用原路径，不复制文件。
 * 图片走多模态 content parts（provider 侧转成 image part），文本/代码作为可折叠文本附件。
 */
export interface MessageAttachment {
  id: string;
  kind: AttachmentKind;
  /** 原文件绝对路径（只引用，不复制）。 */
  path: string;
  /** 显示名（通常是文件名）。 */
  name: string;
  /** 附件建立时的内容哈希；文件被移动/修改时据此提示失效。 */
  sha256: string;
  sizeBytes: number;
  /** 图片的 MIME（image/png 等）；文本为 null。 */
  mimeType: string | null;
  /**
   * 图片缩略图（data URL，≤64KB）。只是预览缓存，不是内容真源；
   * 回放时直接显示它，不实时读盘。
   */
  previewDataUrl?: string | null;
  /** 文本 / PDF 提取内容的前 4000 字符预览；同样只是缓存。 */
  previewText?: string | null;
  /**
   * 内容可读性备注：PDF 提取失败、视频不解析时给模型与界面的一句说明。
   * null / undefined 表示无需说明。
   */
  readNote?: string | null;
  createdAt: string;
}

/** 渲染层提交的附件声明：核心会重新 stat/读文件校验，不信任这里的元数据。 */
export interface AttachmentInput {
  /** 渲染层生成的稳定 id（仅用于对齐回显，核心以路径为准）。 */
  id?: string;
  path: string;
  kind: AttachmentKind;
  /** 渲染端声明的显示名与哈希；核心会以磁盘真实值覆盖。 */
  name?: string;
  sha256?: string;
}

export interface Message {
  id: string;
  sessionId: string;
  turnId: string;
  seq: number;
  role: MessageRole;
  content: string;
  reasoning: string | null;
  reasoningVisible: boolean;
  toolCallId: string | null;
  toolName: string | null;
  status: TurnStatus;
  /** 用户消息携带的附件；无附件时为空数组。 */
  attachments?: MessageAttachment[];
  /**
   * 可见性：缺省 = 用户可见；`internal` = 界面动作合成的内部输入
   * （如 GenUI 按钮回传）——模型看得到，界面不呈现为用户气泡。
   */
  visibility?: 'internal';
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------- 跨域零依赖叶子类型
// 审批动作类型与用量合计没有任何依赖，是多个领域（会话、审批、用量、Agent）共同引用的叶子类型。
// 收在这里（会话契约模块）是为了让各领域模块（含 contracts/agent.ts）能单向引用，
// 不回指总入口 contracts.ts；总入口按原名原样转出，公开导出不变。

/** 审批动作类型：工具动作的风险分类，界面据此自适应审批卡文案与风险排序。 */
export type ApprovalActionType =
  | 'read'
  | 'write'
  | 'edit'
  | 'delete'
  | 'exec'
  | 'network'
  | 'crossWorkspace'
  | 'sensitiveRead'
  | 'memory_mutation';

/** 用量合计：只报真实计数，没有金额/阈值/费用字段。 */
export interface UsageTotals {
  callCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
}

/**
 * 跨域零依赖叶子类型（续）：JSON 值域与命令执行 shell。
 * 与上面的审批动作类型、用量合计同类——被工具层、provider 层、渲染层共同引用，
 * 因此收在会话契约模块里，让各领域模块（含 contracts/agent.ts）能单向引用，
 * 不回指总入口 contracts.ts。
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export interface JsonObject {
  [key: string]: JsonValue;
}
export type JsonArray = JsonValue[];

/** 命令工具支持的执行 shell：cmd / powershell / bash（Windows 自动探测 Git Bash 或 WSL）。 */
export const COMMAND_SHELLS = ['cmd', 'powershell', 'bash'] as const;
export type CommandShell = (typeof COMMAND_SHELLS)[number];

export type CoreErrorCode =
  | 'UNSUPPORTED'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'STORAGE_ISOLATION_VIOLATION'
  | 'LEASE_CONFLICT'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_MISMATCH'
  | 'PROVIDER_ERROR'
  | 'ABORTED'
  /** 附件原文件在发送时已不存在（被移动或删除），需要用户重选。 */
  | 'ATTACHMENT_MISSING'
  /** 附件原文件在发送时内容已变化（哈希不一致），需要用户确认后重选。 */
  | 'ATTACHMENT_CHANGED'
  /**
   * 文件在这次改动之后又被外部修改过（用户手改、别的工具、另一进程）。
   * 恢复会覆盖那些修改，必须先停下来让用户确认。
   */
  | 'FILE_CHANGED_EXTERNALLY'
  /** 宿主装配缺陷（如未注入工具执行器），与模型工具调用失误（UNSUPPORTED）语义区分。 */
  | 'HOST_MISCONFIG'
  | 'INTERNAL_ERROR';

const errorCategories = [
  'auth', 'balance', 'rate_limit', 'sqlite_busy', 'disk_full', 'permission', 'network_proxy',
  'cancelled', 'timeout', 'validation', 'not_found', 'conflict', 'provider', 'internal',
] as const;

export type ErrorCategory = (typeof errorCategories)[number];

const errorKeywordPatterns: readonly [ErrorCategory, RegExp][] = [
  ['cancelled', /\b(?:ABORTED|ABORT_ERR|ERR_ABORTED|AbortError|canceled|cancelled)\b/i],
  ['sqlite_busy', /\bSQLITE_BUSY\b|database is locked/i],
  ['disk_full', /\bENOSPC\b|disk full|no space left/i],
  ['permission', /\b(?:EACCES|EPERM|APPROVAL_DENIED)\b|permission denied/i],
  ['rate_limit', /\brate[ _-]?limit(?:ed|ing)?\b|too many requests/i],
  ['timeout', /\b(?:ETIMEDOUT|ERR_TIMED_OUT|ESOCKETTIMEDOUT)\b|\b(?:timed out|timeout)\b/i],
  ['network_proxy', /\b(?:ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN)\b|fetch failed|\bnetwork\s+(?:error|failure|unreachable|connection|request)\b/i],
  ['validation', /\bVALIDATION_ERROR\b/],
  ['not_found', /\bNOT_FOUND\b/],
  ['conflict', /\b(?:LEASE_CONFLICT|FILE_CHANGED_EXTERNALLY)\b/],
];

const httpStatusPatterns: readonly RegExp[] = [
  /\bhttp_(401|403|402|429)\b/i,
  /\b(?:https?|status(?:\s*code)?|code)\s*[:=#]?\s*(401|403|402|429)\b/i,
  /\b(401\s+unauthorized|403\s+forbidden|402\s+payment\s+required|429\s+too\s+many\s+requests)\b/i,
  /^\s*(401|403|402|429)(?=\s|$)/,
];

function categoryForHttpStatus(status: string | number): ErrorCategory | null {
  const code = typeof status === 'number' ? status : /^\d{3}$/.test(status.trim()) ? Number(status.trim()) : null;
  if (code === 401 || code === 403) return 'auth';
  if (code === 402) return 'balance';
  if (code === 429) return 'rate_limit';
  return null;
}

function matchStatusText(text: string): ErrorCategory | null {
  for (const pattern of httpStatusPatterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const raw = match[1]!.slice(0, 3);
    const category = categoryForHttpStatus(raw);
    if (category) return category;
  }
  return null;
}

// 宿主与旧版桥接载荷共用同一套规则；HTTP 数字只认明确状态上下文，避免把路径/行号/ID 误判成鉴权或限流。
export function classifyError(error: unknown): ErrorCategory | null {
  try {
    const record: Record<string, unknown> = error !== null && (typeof error === 'object' || typeof error === 'function')
      ? error as Record<string, unknown>
      : { message: error };
    const explicit = errorCategories.find(category => category === record.category);
    if (explicit) return explicit;

    for (const field of ['statusCode', 'status'] as const) {
      const value = record[field];
      if (typeof value === 'number' || typeof value === 'string') {
        const category = categoryForHttpStatus(value);
        if (category) return category;
      }
    }

    for (const field of ['code', 'name', 'detail', 'message'] as const) {
      const value = record[field];
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const text = String(value);
      if (field === 'detail' && text.trim() === 'network') return 'network_proxy';
      if (field === 'message' && /\bENOENT\b/.test(text)) continue;
      const keyword = errorKeywordPatterns.find(([, pattern]) => pattern.test(text));
      if (keyword) return keyword[0];
      const statusCategory = matchStatusText(text);
      if (statusCategory) return statusCategory;
    }
    return null;
  } catch {
    return null;
  }
}

const SECRET_ASSIGNMENT_PATTERN = /(\b(?:[\w-]*(?:api[_-]?key|token|secret|pass(?:word|wd))|authorization)\b["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer[ \t]+)?[^\s,;&}]+)/gi;

export function redactErrorText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED:PRIVATE_KEY]')
    .replace(SECRET_ASSIGNMENT_PATTERN, (_full, prefix: string, rawValue: string) => {
      const quote = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : null;
      const value = quote ? rawValue.slice(1, -1) : rawValue;
      if (!value || value.includes('[REDACTED')) return `${prefix}${rawValue}`;
      if (!quote && /^\d+$/.test(value) && /token/i.test(prefix)) return `${prefix}${rawValue}`;
      if (quote) return `${prefix}${quote}[REDACTED]${quote}`;
      if (/^Bearer[ \t]+/i.test(value)) return `${prefix}Bearer [REDACTED]`;
      return `${prefix}[REDACTED]`;
    })
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]')
    .replace(/\bBearer[ \t]+(?!or\b|\/|\[)[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED:TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED:JWT]');
}

export interface ErrorInfo {
  /** 可选恢复类别，由共享分类规则或宿主显式投影给出。 */
  category?: ErrorCategory;
  /** 面向用户的可展示文案（本地化并脱敏）；message 保留脱敏技术原文供详情、日志与排查使用。 */
  displayMessage?: string | null;
  /** 面向用户的恢复建议动作（本地化并脱敏）。 */
  actionHint?: string | null;
  code: CoreErrorCode;
  message: string;
  recoverable: boolean;
  detail: string | null;
  /** 429/5xx hint: how long the caller should wait before retrying. */
  retryAfterMs?: number | null;
  /** Concrete provider/model that produced the failure (for quick switch cards). */
  providerId?: string | null;
  modelId?: string | null;
}

export type SessionStatus = 'idle' | TurnStatus;

/** 权限模式唯一真源：zod、CLI、渲染层都从这里派生，不再各自手写一份。 */
export const PERMISSION_MODES = ['ask', 'autoEdit', 'smart', 'full', 'readOnly'] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  name: string;
  rootPath: string;
}

export interface SessionDraft {
  sessionId: string;
  text: string;
  updatedAt: string;
}

export type SaveDraftInput = { sessionId: string } & (
  | { text: string; attachments?: AttachmentInput[] }
  | { text?: undefined; attachments: AttachmentInput[] }
);

/**
 * 会话种类：主会话进左栏列表；侧边对话挂在某个主会话下，不进主列表；
 * member = 团队成员子会话（v16），subagent = 1/2 级独立子代理子会话（v17），
 * 均挂在对应主会话下且不进主列表。
 */
export const SESSION_KINDS = ['main', 'side', 'member', 'subagent'] as const;

export type SessionKind = (typeof SESSION_KINDS)[number];

/**
 * 会话工作模式：与权限档位正交，不替代 `PermissionMode`。
 * chat = 普通对话；plan = 先探索与设计再动手；goal = 围绕一个持久目标推进。
 */
export const WORK_MODES = ['chat', 'plan', 'goal'] as const;

export type WorkMode = (typeof WORK_MODES)[number];

export const TODO_STATUSES = ['pending', 'in_progress', 'completed'] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];

export type GoalVerdict = 'done' | 'waiting_user' | 'continue';

export interface GoalCountdown {
  id: string;
  status: 'counting' | 'typing' | 'closed';
  deadlineAt: string | null;
}

export interface BtwHandbackProposal {
  id: string;
  parentSessionId: string;
  title: string;
  summary: string;
  nextStep: string | null;
}

/** 模型维护的结构化待办：同一时间最多一条 in_progress。 */
export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
}

/** 会话级目标：本批只落目标与状态，Round 自动续行不在范围内。 */
export interface SessionGoal {
  objective: string;
  status: 'active' | 'paused' | 'done';
  /**
   * 自动续行：本轮完成后若目标仍 active 且未达上限，自动再跑一轮。
   * 默认关闭——续行会持续消耗模型调用，必须由用户显式开启。
   */
  continuation?: boolean;
  /** 已自动续跑的轮次。 */
  rounds?: number;
  /** 续行上限（默认 10），达到后自动暂停并写 blockedReason。 */
  maxRounds?: number;
  /** 暂停原因（达到上限、本轮失败、验证未通过等）；未暂停为 null。 */
  blockedReason?: string | null;
  /**
   * 最近一次完成度验证的结论。
   * 模型不能自己宣布完成——续行前由运行时跑一次验证，通过才把目标标 done。
   */
  verification?: {
    passed: boolean;
    reason: string;
    nextAction?: string | null;
    at: string;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  projectId: string | null;
  title: string;
  workspaceRoot: string;
  status: SessionStatus;
  permissionMode: PermissionMode;
  activeTurnId: string | null;
  /** 主会话列表所见的有效租约截止时间，用于显示归档禁选。 */
  archiveLeaseExpiresAt?: string;
  draftText: string;
  draftUpdatedAt: string | null;
  /** 主会话为 'main'；侧边对话为 'side'；团队成员会话为 'member'。缺省按 'main' 处理，存量数据同此口径。 */
  kind: SessionKind;
  /** 侧边对话指向的主会话 id / 成员会话指向的协调会话 id；主会话为 null。 */
  parentSessionId: string | null;
  /**
   * 会话当前选中的模型（缺省跟随应用默认）。
   * 侧边对话创建时继承父会话的值，之后可单独切换而不影响父会话。
   */
  providerId: string | null;
  modelId: string | null;
  /** 路由绑定存于会话附加状态。 */
  routeGroupId?: string | null;
  /** 会话工作模式（对话/计划/目标）；与权限档位正交。存量数据按 chat 处理。 */
  workMode: WorkMode;
  /**
   * 会话组织与软删字段（迁移 v14，2026-11-19）。
   * 全部为可空时间戳/标识：null 表示该状态不成立。
   * - archivedAt：非空即已归档（可取消）
   * - pinnedAt：非空即置顶（列表按它降序最前）
   * - starredAt：非空即星标
   * - sectionId：自建分组归属；删组时置空，不级联删会话
   * - deletedAt：软删标记；所有列表查询必须过滤非空
   */
  archivedAt: string | null;
  pinnedAt: string | null;
  starredAt: string | null;
  sectionId: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 自建会话分组（迁移 v14）。
 * projectId 为空表示全局分组（跨项目共用）。
 */
export interface SessionSection {
  id: string;
  projectId: string | null;
  name: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSessionInput {
  projectId?: string | null;
  title?: string;
  workspaceRoot: string;
  permissionMode?: PermissionMode;
  /**
   * 会话工作模式：新建会话页选中的计划/目标必须随创建一起落库。
   * 之前缺这个字段，新会话页选的模式会在首发送时被静默丢弃（D3）。
   */
  workMode?: WorkMode;
  kind?: SessionKind;
  parentSessionId?: string | null;
  routeGroupId?: string | null;
  /** 主会话的显式编排选择；缺省沿用历史默认。 */
  orchestratorEnabled?: boolean;
  /** 显式选择编排器时的初始阶段；缺省为规划。 */
  orchestratorPhase?: OrchestratorPhase;
  /** 会话当前模型；侧边会话不指定时继承父会话。 */
  providerId?: string | null;
  modelId?: string | null;
}

export interface SetSessionModelInput {
  sessionId: string;
  providerId: string | null;
  modelId: string | null;
  routeGroupId?: string | null;
  /** 选择单模型或路由组时，同步退出主会话的编排。 */
  disableOrchestration?: boolean;
}

// ---------------------------------------------------------------- 会话组织输入（v14）

export interface RenameSessionInput {
  sessionId: string;
  /** 新标题：去首尾空白后非空，长度上限 200。 */
  title: string;
}

export interface SetSessionArchivedInput {
  sessionId: string;
  /** true = 归档；false = 取消归档。 */
  archived: boolean;
}

export interface BatchSetSessionArchivedInput {
  /** 要批量归档或取消归档的会话 id 列表（宿主去重并跳过运行中/已删会话）。 */
  sessionIds: string[];
  /** true = 批量归档；false = 批量取消归档。 */
  archived: boolean;
  /** 一键清理在宿主重新核对置顶状态。 */
  skipPinned?: boolean;
  /** 撤销只影响仍属于原操作的会话。 */
  undoToken?: string;
}

export interface BatchSetSessionArchivedResult {
  archived: boolean;
  undoToken?: string;
  /** 本次实际变更归档状态的会话 id（用于撤销恢复，不重复计入原本已在目标态的会话）。 */
  updatedIds: string[];
  /** 因正在运行、等待审批或持有有效租约而被宿主跳过保护的会话 id。 */
  skippedRunningIds: string[];
  /** 不存在、已软删或非主会话而被跳过的 id。 */
  skippedMissingIds: string[];
  /** 执行失败的会话 id。 */
  failedIds: string[];
}

export interface SetSessionPinnedInput {
  sessionId: string;
  pinned: boolean;
}

export interface SetSessionStarredInput {
  sessionId: string;
  starred: boolean;
}

export interface MoveSessionToSectionInput {
  sessionId: string;
  /** null = 移出分组（回到未分组）。 */
  sectionId: string | null;
}

export interface DeleteSessionInput {
  sessionId: string;
  /**
   * 是否为永久删除。默认 false（软删，可在归档/回收处恢复）。
   * 只有用户明确要求「完全删除」时才传 true——那会级联抹掉子表数据。
   */
  permanent?: boolean;
}

export interface BatchSoftDeleteSessionsInput {
  /** 要批量软删（移入废纸篓）的会话 id 列表（单次最多 200 条，宿主去重并跳过运行中/已删会话）。 */
  sessionIds: string[];
}

export interface BatchSoftDeleteSessionsResult {
  /** 本次批量软删撤销锚点（仅本次实际移入废纸篓的会话可凭此撤销）。 */
  undoToken?: string;
  /** 本次实际移入废纸篓的会话 id。 */
  updatedIds: string[];
  /** 因正在运行、等待审批、持有有效租约或存在运行中团队成员而被跳过保护的会话 id。 */
  skippedRunningIds: string[];
  /** 不存在、已在废纸篓或非主会话而被跳过的 id。 */
  skippedMissingIds: string[];
  /** 执行失败的会话 id。 */
  failedIds: string[];
}

export interface BatchRestoreSessionsInput {
  /** 要从废纸篓批量恢复的会话 id 列表（单次最多 200 条）。 */
  sessionIds: string[];
  /** 撤销入口传入的锚点：仅恢复仍属于原软删批次的会话，避免误恢复再次删除的会话。 */
  undoToken?: string;
}

export interface BatchRestoreSessionsResult {
  /** 本次实际从废纸篓恢复的会话 id。 */
  updatedIds: string[];
  /** 不存在、不在废纸篓、撤销锚点不匹配或非主会话而被跳过的 id。 */
  skippedMissingIds: string[];
  /** 执行失败的会话 id。 */
  failedIds: string[];
}

export interface BatchPurgeSessionsInput {
  /** 要从废纸篓批量永久删除的会话 id 列表（单次最多 200 条，宿主强制校验已在废纸篓内）。 */
  sessionIds: string[];
}

export interface BatchPurgeSessionsResult {
  /** 本次实际永久删除的会话 id。 */
  updatedIds: string[];
  /** 因存在有效租约或运行态被跳过的会话 id。 */
  skippedRunningIds: string[];
  /** 不存在、未在废纸篓或非主会话而被跳过的 id。 */
  skippedMissingIds: string[];
  /** 执行失败的会话 id。 */
  failedIds: string[];
}

export interface CreateSessionSectionInput {
  name: string;
  /** null = 全局分组。 */
  projectId?: string | null;
}

export interface RenameSessionSectionInput {
  sectionId: string;
  name: string;
}

export interface DeleteSessionSectionInput {
  sectionId: string;
}

export interface RenameProjectInput {
  projectId: string;
  name: string;
}

export interface RemoveProjectInput {
  projectId: string;
}

/** 侧边对话只由主会话派生：工作区、项目与权限模式继承父会话，不单独指定。 */
export interface CreateSideSessionInput {
  atMessageId?: string;
  question?: string;
  parentSessionId: string;
  title?: string;
  routeGroupId?: string | null;
  /** 创建时的模型快照；省略则继承父会话当前模型。 */
  providerId?: string | null;
  modelId?: string | null;
}

export interface Turn {
  id: string;
  sessionId: string;
  seq: number;
  status: TurnStatus;
  providerId: string | null;
  modelId: string | null;
  startedAt: string;
  endedAt: string | null;
  error: ErrorInfo | null;
}

export type CacheInclusionMode = 'inclusive' | 'exclusive';

export type UsageCallRole = 'main' | 'auxiliary';

export interface RawProviderUsageInput {
  id?: string;
  callId: string;
  /** 主对话与会话内辅助调用传会话 id；新建会话页未建会话的辅助调用（如润色）传 null。 */
  sessionId: string | null;
  /** 主对话传轮次 id；与具体轮次无关的辅助调用（如润色）传 null。 */
  turnId: string | null;
  role: UsageCallRole;
  providerId: string;
  modelId: string;
  status: 'completed' | 'failed' | 'stopped';
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  cacheInclusion?: CacheInclusionMode | null;
  outputDurationMs?: number | null;
  totalDurationMs?: number | null;
  contextInputTokens?: number | null;
  contextWindowTokens?: number | null;
  createdAt: string;
}

export interface UsageRecord {
  id: string;
  callId: string;
  sessionId: string | null;
  turnId: string | null;
  role: UsageCallRole;
  providerId: string;
  modelId: string;
  status: 'completed' | 'failed' | 'stopped';
  inputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  cacheInclusion: CacheInclusionMode | null;
  outputDurationMs: number | null;
  totalDurationMs: number | null;
  contextInputTokens: number | null;
  contextWindowTokens: number | null;
  createdAt: string;
}

export interface ContextWindowSnapshot {
  modelId: string | null;
  providerId: string | null;
  usedTokens: number | null;
  maxTokens: number | null;
  utilizationRatio: number | null;
  cacheReadTokens: number | null;
  uncachedInputTokens: number | null;
}

export interface CompactHistoryRecord {
  id: string;
  trigger: 'auto' | 'manual';
  compactedBeforeSeq: number;
  compactedAt: string;
  summary: string;
  focus: string | null;
  droppedCount: number;
  keptCount: number;
}

export interface CompactionStatus {
  compacting?: { trigger: 'auto' | 'manual'; startedAt: string } | null;
  history?: CompactHistoryRecord[];
  sessionId: string;
  prunedToolCount: number;
  prunedTokens: number;
  shadowReady: boolean;
  shadowPending: boolean;
}

export interface SessionUsageSummary {
  sessionId: string;
  total: UsageTotals;
  main: UsageTotals;
  auxiliary: UsageTotals;
  latestMainTokensPerSecond: number | null;
  averageMainTokensPerSecond: number | null;
  contextWindow: ContextWindowSnapshot;
  byTurn: Record<string, UsageTotals>;
}

export interface ApprovalActionIdentity {
  sessionId: string;
  turnId: string;
  callId: string;
  toolName: string;
  actionType: ApprovalActionType;
  normalizedPath: string | null;
  cwd: string | null;
  command: string | null;
  args: string[];
  beforeContentHash: string | null;
  afterContentHash: string | null;
  envPolicy: string | null;
  actionDigest: string;
}

export interface SessionPathGrant {
  root: string;
  access: 'ro' | 'rw' | 'exec';
  commandPrefix?: 'git' | 'npm test';
  tier: 'L0' | 'L1' | 'L2' | 'L3';
  singleTarget: boolean;
  grantedAt: string;
  inheritedFrom: string | null;
}

export interface SessionPathGrantInput {
  sessionId: string;
  targetPath: string;
  access: 'ro' | 'rw';
}

export interface SessionPathRevokeInput {
  sessionId: string;
  root: string;
  inheritedFrom?: string | null;
  commandPrefix?: SessionPathGrant['commandPrefix'];
}

export interface ExternalPathsInput {
  sessionId: string;
  paths: string[];
}

export interface ExternalPathCandidate {
  targetPath: string;
  root: string;
  allowReadOnly: boolean;
}

export type PermissionGrantRequest = {
  scope: 'directory_access';
  duration: 'turn' | 'session';
  directory: string;
  access: 'ro' | 'rw' | 'exec';
} | {
  scope: 'command_prefix';
  duration: 'turn' | 'session';
  directory: string;
  prefix: string;
} | {
  scope: 'session_permission_mode';
  duration: 'turn' | 'session';
  mode: 'ask' | 'autoEdit' | 'full';
} | {
  scope: 'project_grant';
  duration: 'project';
  directory: string;
  access: 'ro' | 'rw' | 'exec';
};

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  turnId: string;
  callId: string;
  action: ApprovalActionIdentity;
  summary: string;
  consequence: string;
  isProtectedPath: boolean;
  isCrossWorkspace: boolean;
  sendsToModel: boolean;
  requestedAt: string;
  expiresAt: string;
  /** null 时无自动超时。旧卡片可能没有期限元数据。 */
  timeoutMs?: number | null;
  canExtendTimeout?: boolean;
  extendedByMs?: number;
  /**
   * 权限体系 V2 的审批卡元数据（全部可选，缺省时渲染层按 V1 口径渲染）。
   *
   * 只作**展示与按钮裁剪**依据：宿主在 `respondApproval(grantScope)` 时会重新跑
   * `classifyPathTier` + `isProhibitedGrantRoot` 复验，绝不信任这里透传的标志。
   */
  pathTier?: 'L0' | 'L1' | 'L2' | 'L3';
  /** 「本会话允许 <目录名>」锚定到的根；`L3` 为 null。 */
  grantScopeRoot?: string | null;
  /** 本次动作需要的权限档（读=ro，写/删=rw）。 */
  grantAccess?: 'ro' | 'rw';
  /** 是否允许「加入永久白名单」；L0/L1 与工作区内恒为 false。 */
  allowPermanentGrant?: boolean;
  commandGrant?: { directory: string | null; prefix: string | null };
  fullModeBoundary?: 'cross_workspace' | 'protected_path';
  permissionGrant?: PermissionGrantRequest;
}

export type ApprovalDecisionValue =
  | 'approved'
  | 'denied'
  | 'timedOut'
  | 'aborted';

export interface ApprovalDecision {
  approvalId: string;
  sessionId: string;
  actionDigest: string;
  decision: ApprovalDecisionValue;
  decidedByProcessId: string;
  reason: string | null;
  decidedAt: string;
}

export interface ApprovalAuditRecord {
  id: string;
  approvalId: string;
  sessionId: string;
  turnId: string;
  callId: string;
  actionDigest: string;
  toolName: string;
  actionType: ApprovalActionType;
  normalizedPath: string | null;
  summary: string;
  decision: ApprovalDecisionValue | 'pending';
  decidedByProcessId: string | null;
  reason: string | null;
  /** 恒为 true：审计记录只用于展示与追溯，永远不能当作执行授权（见 approval.ts）。不表示「自动放行」。 */
  auditOnly: true;
  /** 决定来源：人工审批 / 钩子代决 / 规则自动放行。由存储层按记录内容推导，不单独落列。 */
  origin?: ApprovalAuditOrigin;
  requestedAt: string;
  decidedAt: string | null;
}

export type ApprovalAuditOrigin = 'manual' | 'hook' | 'auto';

/**
 * 推导审计记录的决定来源（2026-11-24 修正时间线把人工审批标成「自动放行」）。
 * 新记录：规则放行的 approvalId 以 `auto_` 开头，钩子代决的 decidedByProcessId 以 `hook:` 开头。
 * 旧记录兼容：此前规则放行也用 `appr_`，它们一次写成「已批准」、请求与决定同一时刻且理由写明自动放行；
 * 旧版钩子代决的理由以「生命周期钩子」开头。
 */
export function classifyApprovalAuditOrigin(
  record: Pick<ApprovalAuditRecord, 'approvalId' | 'decidedByProcessId' | 'reason' | 'requestedAt' | 'decidedAt' | 'decision'>,
): ApprovalAuditOrigin {
  if (record.approvalId.startsWith('auto_')) return 'auto';
  if (record.decidedByProcessId?.startsWith('hook:')) return 'hook';
  const reason = record.reason ?? '';
  if (record.decision === 'approved' && record.requestedAt === record.decidedAt && reason.includes('自动放行')) {
    return 'auto';
  }
  if (reason.startsWith('生命周期钩子')) return 'hook';
  return 'manual';
}

export interface SubmitApprovalInput {
  sessionId: string;
  approvalId: string;
  decision: 'approved' | 'denied';
  reason?: string | null;
  /**
   * 权限体系 V2：本次批准要落成哪一档授权。
   * - `once`（缺省）：只放行这一次
   * - `session`：写入本会话 `sessionGrants`（L1 强制收窄为单目标）
   * - `permanent`：写入 `permanentExternalRoots`（L0/L1/盘符根/主目录根一律拒绝）
   *
   * 宿主收到后**必须**自己重跑 `classifyPathTier` + `isProhibitedGrantRoot` 复验。
   */
  grantScope?: 'once' | 'session' | 'permanent';
}

/** 单个提问选项：label 必填，description 与 preview 可选。 */
export interface UserQuestionOption {
  label: string;
  description?: string;
  /** 需要用户视觉对比时给的可选预览（markdown 纯文本渲染）。 */
  preview?: string;
}

export interface UserQuestion {
  /** 问题正文，也是答案回传的键。 */
  question: string;
  /** 12 字以内的短标签。 */
  header?: string;
  options: UserQuestionOption[];
  multiSelect?: boolean;
  /** 宿主确认卡只接受列出的选项，不提供自定义输入。 */
  choiceOnly?: boolean;
}

/** 模型向用户发起的提问请求（等待点选，不是审批）。 */
export interface UserQuestionRequest {
  id: string;
  sessionId: string;
  turnId: string;
  callId: string;
  questions: UserQuestion[];
  createdAt: string;
  expiresAt: string;
}

export interface SubmitUserQuestionInput {
  sessionId: string;
  requestId: string;
  /** 键为 question 原文，值为用户选择（多选用「、」连接）。 */
  answers: Record<string, string>;
  /** 用户主动跳过/取消。 */
  cancelled?: boolean;
}

export type FileChangeOperation = 'create' | 'modify' | 'delete' | 'rename';

export interface FileChange {
  id: string;
  sessionId: string;
  turnId: string;
  callId: string | null;
  path: string;
  previousPath: string | null;
  operation: FileChangeOperation;
  addedLines: number | null;
  removedLines: number | null;
  patch: string | null;
  beforeHash: string | null;
  afterHash: string | null;
  isBinary: boolean;
  createdAt: string;
}

export type EventOwnerKind = 'main' | 'subagent' | 'auxiliary' | 'system';

export interface EventOwner {
  kind: EventOwnerKind;
  id: string | null;
  label: string | null;
}

export interface RunEventPayloadMap {
  'session.status': {
    status: SessionStatus;
    reason: string | null;
  };
  'turn.started': {
    turn: Turn;
    requestId?: string;
  };
  'turn.model_switched': ModelSwitch;
  'session.orchestrator_changed': { orchestrator: SessionOrchestratorState | null; workMode: WorkMode };
  'session.goal_changed': { goal: SessionGoal | null; workMode: WorkMode };
  'session.orchestration_start_failed': { error: ErrorInfo };
  'session.plan_team_changed': { draft: PendingPlanTeam | null; error?: string };
  'session.compaction_changed': CompactionStatus;
  'goal.verified': { verdict: GoalVerdict; reason: string; nextAction: string | null };
  'goal.countdown': GoalCountdown;
  'btw.handback_proposed': BtwHandbackProposal;
  'btw.handback_resolved': { proposalId: string; decision: 'insert_draft' | 'dismiss' };
  'turn.completed': {
    turn: Turn;
  };
  'turn.stopped': {
    turn: Turn;
    reason: string | null;
  };
  'turn.failed': {
    turn: Turn;
    error: ErrorInfo;
  };
  'message.delta': {
    messageId: string;
    role: MessageRole;
    contentDelta: string | null;
    reasoningDelta: string | null;
  };
  'message.completed': {
    message: Message;
  };
  'approval.requested': {
    request: ApprovalRequest;
  };
  'approval.resolved': {
    audit: ApprovalAuditRecord;
  };
  'file.changed': {
    fileChange: FileChange;
  };
  'usage.recorded': {
    usage: UsageRecord;
  };
  'lease.conflict': {
    holderProcessId: string;
    expiresAt: string;
  };
  'queue.changed': Record<string, never>;
  /** 排队消息自动发送前的失败：已置顶恢复，界面必须让用户看见原因。 */
  'queue.failed': {
    textPreview: string;
    reason: string;
    requeued: boolean;
    /**
     * 本条消息是否已受理（已落轮次）。
     * `requeued:false` 有两种含义：已落失败轮（可从那条轮「重试」）与真的没能恢复队列。
     * 不区分的话界面只能一律提示「恢复失败，请重新发送」，把用户指向错误入口。
     */
    accepted?: boolean;
    /** 已受理时对应的轮次 id，供界面指向那条失败轮。 */
    turnId?: string | null;
  };
  /**
   * 队列自动发送已暂停（P0）：用户主动停止或本轮出错时不再自动发，
   * 条目原样保留。界面据此显示「队列已暂停」与「继续」入口。
   */
  'queue.paused': {
    reason: 'stopped' | 'error';
    pendingCount: number;
  };
  /** 用户点了「继续」：暂停解除，恢复按序自动发送。 */
  'queue.resumed': {
    pendingCount: number;
  };
  /** 模型提问：等待用户点选（不是审批，不写审批审计）。 */
  'vault.requested': { request: VaultCredentialRequest };
  'vault.resolved': VaultCredentialResolution;
  'question.requested': {
    request: UserQuestionRequest;
  };
  'question.resolved': {
    requestId: string;
    answers: Record<string, string>;
    cancelled: boolean;
  };
}

export type RunEventType = keyof RunEventPayloadMap;

export type RunEvent<K extends RunEventType = RunEventType> = {
  [T in K]: {
    id: string;
    seq: number;
    sessionId: string;
    turnId: string | null;
    callId: string | null;
    owner: EventOwner;
    type: T;
    payload: RunEventPayloadMap[T];
    createdAt: string;
  };
}[K];

export interface SessionDetail {
  orchestrator?: SessionOrchestratorState | null;
  /** 压缩观察状态：剪枝数来自持久水位，Shadow 就绪态只来自当前进程内存。 */
  compaction?: CompactionStatus;
  pendingPlanTeam?: PendingPlanTeam | null;
  /** /btw 继承的轮次边界。缺省的旧侧边会话仅供读取。 */
  btwPrefixTurnSeq?: number;
  session: Session;
  draftAttachments?: AttachmentInput[];
  turns: Turn[];
  messages: Message[];
  events: RunEvent[];
  fileChanges: FileChange[];
  approvalAudits: ApprovalAuditRecord[];
  usage: SessionUsageSummary;
  /** 模型维护的结构化待办（todo_write 工具写入）。 */
  todos: TodoItem[];
  /** 会话目标；未设置时为 null。 */
  goal: SessionGoal | null;
  /** GenUI 面板状态（开/关 + 交互态）；面板内容由消息重放重建，不在此处。 */
  genuiPanels: Array<{ panelId: string; open: boolean; interaction: unknown }>;
  /**
   * 本会话排队中的待发消息（运行中发送先入队）。
   * 必须随详情一起返回：否则用户排了队却看不到、也撤不掉，等于静默吞掉。
   */
  queuedMessages: QueuedMessageRecord[];
  /**
   * 队列是否因「停止/出错」而暂停（P0）。
   * 必须随详情返回：暂停标记只在进程内，若不带出来，用户切走再切回、
   * 或重开面板时暂停条就会消失，误以为恢复自动发送了。
   */
  queuePaused: { reason: 'stopped' | 'error'; pendingCount: number } | null;
  /** 助手消息反馈（消息 id → like/dislike）；没有反馈的消息不出现。 */
  messageFeedback: Record<string, 'like' | 'dislike'>;
}

export type SessionQueueSnapshot = Pick<SessionDetail, 'queuedMessages' | 'queuePaused' | 'draftAttachments'>;

/** 队列中的待发消息（运行中发送时先入队，本轮结束后依次发出）。 */
export interface QueuedMessageRecord {
  id: string;
  sessionId: string;
  seq: number;
  text: string;
  /** 内部携带的模型/参数/附件意图，渲染层不解析。 */
  attachments: unknown;
  createdAt: string;
  /**
   * 投递方式：`queue` 本轮结束后发出；`inject` 在工具步之间插进当前轮。
   * 两者必须分开——否则插话钩子会把用户排队的消息当插话吃掉。
   */
  mode?: 'queue' | 'inject';
  /** 附件数量：只给界面显示「+N 个附件」，不暴露内部结构。 */
  attachmentCount?: number;
}
