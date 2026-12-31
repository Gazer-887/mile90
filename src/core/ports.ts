import type { StuckDetector } from './provider/stuck-detector.js';
import type {
  ApprovalAuditRecord,
  ApprovalDecision,
  ApprovalDecisionValue,
  ApprovalRequest,
  CacheInclusionMode,
  CreateProjectInput,
  CreateSessionInput,
  ErrorInfo,
  EventOwner,
  FileChange,
  Message,
  MessageAttachment,
  MessageRole,
  PermissionMode,
  Project,
  ProviderConfigPublic,
  QueuedMessageRecord,
  RawProviderUsageInput,
  RunEvent,
  RunEventPayloadMap,
  RunEventType,
  SaveProviderConfigInput,
  Session,
  SessionSection,
  SessionDraft,
  SessionGoal,
  SessionStatus,
  TodoItem,
  Turn,
  TurnStatus,
  UsageRecord,
  WorkMode,
  WorkbenchDiffInput,
  WorkbenchFileContent,
  WorkbenchPtyCreateInput,
  WorkbenchPtyEvent,
  WorkbenchPtySessionInfo,
  WorkbenchReadFileInput,
  WorkbenchReadFileRawInput,
  WorkbenchReadTreeInput,
  WorkbenchTreeNode,
  WorkbenchWriteFileInput,
} from '../shared/contracts.js';
import type { ModelMetadata } from '../shared/desktop.js';
import type { ClockPort } from './clock.js';
import { systemClock } from './clock.js';
import { unsupported } from './errors.js';

export interface StorageMeta {
  dataDir: string;
  dbPath: string;
  schemaVersion: number;
  journalMode: string;
  busyTimeoutMs: number;
}

export interface SessionLeaseRecord {
  sessionId: string;
  holderProcessId: string;
  leaseToken: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface AcquireLeaseInput {
  sessionId: string;
  holderProcessId: string;
  leaseToken: string;
  ttlMs: number;
}

export type LeaseAcquireResult =
  | {
      acquired: true;
      lease: SessionLeaseRecord;
      recoveredStaleRun: boolean;
    }
  | {
      acquired: false;
      conflict: SessionLeaseRecord;
    };

export interface HeartbeatLeaseInput {
  sessionId: string;
  leaseToken: string;
  ttlMs: number;
}

export interface ReleaseLeaseInput {
  sessionId: string;
  leaseToken: string;
}

export interface CreateTurnRecordInput {
  id: string;
  sessionId: string;
  providerId: string | null;
  modelId: string | null;
}

export interface UpdateTurnRecordInput {
  status: TurnStatus;
  endedAt?: string | null;
  error?: ErrorInfo | null;
}

export interface UpsertMessageRecordInput {
  id: string;
  sessionId: string;
  turnId: string;
  seq?: number;
  role: MessageRole;
  content: string;
  reasoning?: string | null;
  reasoningVisible?: boolean;
  toolCallId?: string | null;
  toolName?: string | null;
  status: TurnStatus;
  /** 用户消息附件（只引用原路径）。 */
  attachments?: MessageAttachment[];
  /** 可见性：缺省可见；`internal` 表示界面合成的内部输入。 */
  visibility?: 'internal';
  /**
   * 调用方的首发请求标识（只用于用户消息）。
   *
   * 有它就能在重试时认回「其实已经受理」的那一条，不会把同一条需求发两遍；
   * 普通发送不带，行为与之前完全一致。
   */
  requestId?: string;
}

export interface AppendRunEventInput<K extends RunEventType = RunEventType> {
  id: string;
  sessionId: string;
  turnId: string | null;
  callId: string | null;
  owner: EventOwner;
  type: K;
  payload: RunEventPayloadMap[K];
  createdAt?: string;
}

export interface UpdateApprovalAuditInput {
  approvalId: string;
  decision: ApprovalDecisionValue;
  decidedByProcessId: string;
  reason: string | null;
  decidedAt: string;
}

export interface StoragePort {
  close(): void;
  getStorageMeta(): StorageMeta;

  listProjects(): Project[];
  createProject(input: CreateProjectInput): Project;
  getProject(projectId: string): Project | null;
  getActiveProjectId(): string | null;
  setActiveProjectId(projectId: string | null): void;

  /** 主会话列表（kind='main'）；侧边对话不进主列表。 */
  listSessions(projectId?: string | null): Session[];
  /** 全部会话（含侧边对话），供启动巡检与关闭收尾这类需要覆盖所有会话的场景。 */
  listAllSessions(): Session[];
  /** 某主会话下的侧边对话，按 updated_at 升序。 */
  listSideSessions(parentSessionId: string): Session[];
  createSession(input: CreateSessionInput): Session;
  getSession(sessionId: string): Session | null;
  updateSessionStatus(
    sessionId: string,
    status: SessionStatus,
    activeTurnId: string | null,
  ): Session;
  setPermissionMode(sessionId: string, mode: PermissionMode): Session;
  /** 切换会话工作模式（对话/计划/目标）；与权限档位正交。 */
  setWorkMode(sessionId: string, mode: WorkMode): Session;
  /** 记住会话当前选中的模型（侧边对话可单独切换，不影响父会话）。 */
  setSessionModel(
    sessionId: string,
    input: { providerId: string | null; modelId: string | null },
  ): Session;
  saveDraft(sessionId: string, text: string): SessionDraft;

  // ---------------------------------------------------- 会话组织（v14）
  /** 重命名会话标题（不动 updated_at 排序）。 */
  renameSession(sessionId: string, title: string): Session;
  /** 归档/取消归档。 */
  setSessionArchived(sessionId: string, archived: boolean): Session;
  /** 置顶/取消置顶。 */
  setSessionPinned(sessionId: string, pinned: boolean): Session;
  /** 星标/取消星标。 */
  setSessionStarred(sessionId: string, starred: boolean): Session;
  /** 移入分组；sectionId=null 移出。 */
  moveSessionToSection(sessionId: string, sectionId: string | null): Session;
  /** 删除会话：默认软删；permanent 才级联删子表。 */
  deleteSession(sessionId: string, permanent?: boolean): { deleted: boolean; permanent: boolean };
  /** 恢复软删的会话。 */
  restoreSession(sessionId: string): Session;
  /** 可选：读取交接单用于永久删除会话时清理孤儿交接状态（SqliteStorage 已实现，无需改冻结存储文件）。 */
  listSessionHandoffs?(input?: {
    projectId?: string | null;
    state?: 'open' | 'accepted' | 'dismissed' | 'all';
  }): Array<{
    id: string;
    sourceSessionId: string | null;
    acceptedSessionId: string | null;
    state: 'open' | 'accepted' | 'dismissed';
  }>;
  dismissSessionHandoff?(id: string, nowIso: string): unknown;
  /** 已归档会话列表。 */
  listArchivedSessions(projectId?: string | null): Session[];
  /** 已软删会话列表（「已删除」找回入口，按删除时间从新到旧）。 */
  listDeletedSessions(projectId?: string | null): Session[];
  /** 自建分组列表。 */
  listSessionSections(projectId?: string | null): SessionSection[];
  createSessionSection(name: string, projectId: string | null): SessionSection;
  renameSessionSection(sectionId: string, name: string): SessionSection;
  /** 删除分组：组内会话移出，不删会话。 */
  deleteSessionSection(sectionId: string): { deleted: boolean };
  /** 重命名项目。 */
  renameProject(projectId: string, name: string): Project;
  /** 移除项目：只解除归属，会话与文件保留。 */
  removeProject(projectId: string): { removed: boolean };

  /** 结构化待办：整表替换，顺序即数组顺序。 */
  replaceTodos(sessionId: string, todos: readonly TodoItem[]): TodoItem[];
  listTodos(sessionId: string): TodoItem[];
  /** 助手消息反馈：null 表示撤销。 */
  setMessageFeedback(input: {
    sessionId: string;
    messageId: string;
    feedback: 'like' | 'dislike' | null;
  }): void;
  listMessageFeedback(sessionId: string): Record<string, 'like' | 'dislike'>;
  /** 会话目标：objective=null 表示清除。 */
  setSessionGoal(
    sessionId: string,
    goal: {
      objective: string | null;
      status?: SessionGoal['status'];
      continuation?: boolean;
      rounds?: number;
      maxRounds?: number;
      blockedReason?: string | null;
      verification?: SessionGoal['verification'];
    },
  ): SessionGoal | null;
  getSessionGoal(sessionId: string): SessionGoal | null;
  /** 从某条消息分叉出新会话（复制到该消息为止的内容）。 */
  forkSession(input: { sessionId: string; atMessageId: string }): Session;
  /** 消息队列：运行中发送的消息先入队，本轮结束后依次发出。 */
  enqueueMessage(input: {
    sessionId: string;
    text: string;
    attachments?: unknown;
    mode?: 'queue' | 'inject';
    /** 置顶：失败自动恢复时使用。 */
    front?: boolean;
  }): QueuedMessageRecord;
  listQueuedMessages(sessionId: string): QueuedMessageRecord[];
  dequeueMessage(sessionId: string): QueuedMessageRecord | null;
  removeQueuedMessage(sessionId: string, messageId: string): boolean;
  /** GenUI 面板状态：只存开/关与交互态，内容由消息重放重建。 */
  getGenuiPanels(sessionId: string): Array<{
    panelId: string;
    open: boolean;
    interaction: unknown;
  }>;
  saveGenuiPanel(input: {
    sessionId: string;
    panelId: string;
    open: boolean;
    interaction: unknown;
  }): void;

  createTurn(input: CreateTurnRecordInput): Turn;
  updateTurn(turnId: string, patch: UpdateTurnRecordInput): Turn;
  getTurn(turnId: string): Turn | null;
  listTurns(sessionId: string): Turn[];

  upsertMessage(input: UpsertMessageRecordInput): Message;
  listMessages(sessionId: string, turnId?: string): Message[];

  /** 按首发请求标识认回已受理的用户消息（幂等发送用）；没有则 null。 */
  findMessageByRequestId?(requestId: string): Message | null;

  appendRunEvent<K extends RunEventType>(input: AppendRunEventInput<K>): RunEvent<K>;
  listRunEvents(sessionId: string, afterSeq?: number): RunEvent[];

  upsertUsageRecord(record: UsageRecord): UsageRecord;
  listUsageRecords(sessionId: string): UsageRecord[];
  /** 全局无会话归属的辅助用量记录（如新建会话页润色）。 */
  listGlobalUsageRecords?(): UsageRecord[];
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;

  recordApprovalAudit(record: ApprovalAuditRecord): ApprovalAuditRecord;
  updateApprovalAuditDecision(input: UpdateApprovalAuditInput): ApprovalAuditRecord;
  listApprovalAudits(sessionId: string): ApprovalAuditRecord[];

  recordFileChange(change: FileChange): FileChange;
  listFileChanges(sessionId: string, turnId?: string): FileChange[];
  /** 记录某次改动的内容快照引用（回滚用）；不支持的实现可省略。 */
  recordFileSnapshot?(input: {
    changeId: string;
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  }): void;
  getFileSnapshot?(changeId: string): {
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  } | null;

  acquireSessionLease(input: AcquireLeaseInput): LeaseAcquireResult;
  heartbeatSessionLease(input: HeartbeatLeaseInput): boolean;
  releaseSessionLease(input: ReleaseLeaseInput): boolean;
  getSessionLease(sessionId: string): SessionLeaseRecord | null;
  recoverStaleSessionRuns(sessionId: string): boolean;
  withSessionLease<T>(sessionId: string, leaseToken: string, fn: () => T): T;
  withUncontestedTurnWrite<T>(sessionId: string, turnId: string | null, fn: () => T): T;

  listProviderConfigs(): Array<Omit<ProviderConfigPublic, 'hasApiKey'>>;
  saveProviderConfig(
    input: SaveProviderConfigInput,
  ): Omit<ProviderConfigPublic, 'hasApiKey'>;
  getProviderConfig(
    providerId: string,
  ): Omit<ProviderConfigPublic, 'hasApiKey'> | null;
  deleteProviderConfig(providerId: string): boolean;
}

export interface RoutedToolOutcome {
  contentText: string;
  isError: boolean;
  errorCode?: string | null;
}

export interface ProviderTurnRequest {
  sessionId: string;
  turnId: string;
  callId: string;
  providerId: string;
  modelId: string;
  /** 当前模型是否声明支持图片输入。缺省按模型族推断。 */
  supportsVision?: boolean;
  thinkingMode?: 'enabled' | 'disabled';
  reasoningEffort?: string | null;
  /** 用户显式选择的输出上限；未选择为 null/undefined，不自动取能力上限。 */
  maxOutputTokens?: number | null;
  messages: Array<{
    role: MessageRole;
    content: string | ProviderContentPart[];
    /** 工具消息的工具名：跨轮回放时用它标注「这是哪个工具的记录」。 */
    toolName?: string | null;
  }>;
  /** 本轮动态上下文和当前输入在 messages 中的起始下标。 */
  turnTailStart?: number;
  /** 阶段交接已经登记，现有工具结果送达后应结束当前轮次。 */
  endToolBatch?: () => boolean;
  /** 有备模时只给同一请求一次短重试，再交给路由组。 */
  routeFallback?: boolean;
  stuckDetector?: StuckDetector;
  routeTools?: {
    completed: Map<string, RoutedToolOutcome>;
    replay: ReadonlyMap<string, RoutedToolOutcome>;
    namespaceCalls?: boolean;
    inFlight?: Map<string, string>;
    interrupted?: ReadonlySet<string>;
  };
  workspaceRoot: string;
  /**
   * 插话钩子（可选）：provider 在**每个工具步结束时**调用一次，
   * 返回的内容作为 user 消息插入本轮，让用户在模型连续调工具期间补充一句。
   *
   * 不传时行为与之前完全一致（零分支变化）。只在工具步之间生效——
   * 模型单步长文本生成中途无法打断（要打断只能 abort 整个流）。
   */
  takePendingInjections?: () =>
    | Array<{ role: 'user'; content: string }>
    | Promise<Array<{ role: 'user'; content: string }>>;
}

/**
 * 多模态内容片段：纯文本与内联图片。
 * 图片以 base64 承载（不引用本地路径），由各协议适配器转成自己的形状；
 * 核心层只描述语义，不描述某个供应商的字段名。
 */
export type ProviderContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; dataBase64: string };

export type ProviderStreamChunk =
  | {
      type: 'text-delta';
      delta: string;
    }
  | {
      type: 'reasoning-delta';
      delta: string;
    }
  | {
      type: 'usage';
      usage: Omit<RawProviderUsageInput, 'sessionId' | 'turnId' | 'createdAt'> & {
        createdAt?: string;
      };
    }
  | {
      type: 'finish';
      finishReason: string;
    };

export interface CompleteOnceRequest {
  providerId: string;
  modelId: string;
  system: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
  signal: AbortSignal;
  /** 本次单次补全的用途，用于网络授权与报错归属（默认 judge）。 */
  operation?:
    | 'judge'
    | 'polish'
    | 'verify'
    | 'memory_reflect'
    | 'memory_dream'
    | 'memory_handoff'
    | 'compact_summary';
  sessionId?: string | null;
  /** 可选多模态图片输入（如表情包视觉识图打标）。 */
  images?: readonly { mimeType: string; dataBase64: string }[];
  /** 调用方已按持久授权边界预检；宿主只放行当前仍有效的授权，严禁弹确认框。 */
  networkPreauthorized?: boolean;
}

export interface CompleteOnceUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  cacheInclusion: CacheInclusionMode | null;
  totalDurationMs: number;
}

export interface CompleteOnceResult {
  text: string;
  usage: CompleteOnceUsage | null;
  truncated: boolean;
  finishReason: string | null;
}

export interface ProviderPort {
  readonly name: string;
  /** 自动交接建轮前核对目标配置与凭据，仅在本地检查。 */
  preflightTurn?(providerId: string, modelId: string): Promise<void>;
  streamTurn(
    request: ProviderTurnRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderStreamChunk>;
  /**
   * 单次非流式补全：不带工具循环、不写会话历史，供审批判官、润色、验收等内部调用使用。
   * 未实现时调用方按不可用处理。
   */
  completeOnce?(request: CompleteOnceRequest): Promise<string>;
  /** 带用量与截断状态的单次非流式补全（供润色入账与截断提示使用）。 */
  completeOnceDetailed?(request: CompleteOnceRequest): Promise<CompleteOnceResult>;
  /**
   * 已缓存的模型元数据（含定价）。供「按价格挑模型」这类需要可比较依据的决策使用。
   *
   * 为什么必须是**同步**读取：调用点在成员唤醒的同步选模路径上，异步化会把
   * `resolveCollaborationModel` 的签名一起拖成 Promise，破坏既有调用方与测试。
   * 未实现时按「无元数据」处理——调用方据此如实报错，不猜价格。
   */
  getCachedModelMetadata?(providerId: string, modelId: string): ModelMetadata | null;
}

export class UnsupportedProviderPort implements ProviderPort {
  readonly name = 'unsupported';

  // eslint-disable-next-line require-yield
  async *streamTurn(
    _request: ProviderTurnRequest,
    _signal: AbortSignal,
  ): AsyncIterable<ProviderStreamChunk> {
    throw unsupported(
      '模型流式推理（ProviderPort 尚未接入真实供应商适配器）',
    );
  }
}

export interface ApprovalPort {
  requestApproval(
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalDecision>;
}

export class FailClosedApprovalPort implements ApprovalPort {
  private readonly processId: string;
  private readonly clock: ClockPort;

  constructor(processId: string, clock: ClockPort = systemClock) {
    this.processId = processId;
    this.clock = clock;
  }

  async requestApproval(
    request: ApprovalRequest,
    _signal: AbortSignal,
  ): Promise<ApprovalDecision> {
    return {
      approvalId: request.id,
      sessionId: request.sessionId,
      actionDigest: request.action.actionDigest,
      decision: 'denied',
      decidedByProcessId: this.processId,
      reason: '未配置交互式审批应答器，按 fail-closed 原则默认拒绝',
      decidedAt: this.clock.nowIso(),
    };
  }
}

export interface CredentialPort {
  hasKey(providerId: string): Promise<boolean>;
  setKey(providerId: string, apiKey: string): Promise<void>;
  getKey(providerId: string): Promise<string | null>;
  deleteKey(providerId: string): Promise<void>;
}

export class UnsupportedCredentialPort implements CredentialPort {
  async hasKey(_providerId: string): Promise<boolean> {
    throw unsupported('凭证存储（CredentialPort 尚未接入宿主密钥库）');
  }

  async setKey(_providerId: string, _apiKey: string): Promise<void> {
    throw unsupported('凭证存储（CredentialPort 尚未接入宿主密钥库）');
  }

  async getKey(_providerId: string): Promise<string | null> {
    throw unsupported('凭证存储（CredentialPort 尚未接入宿主密钥库）');
  }

  async deleteKey(_providerId: string): Promise<void> {
    throw unsupported('凭证存储（CredentialPort 尚未接入宿主密钥库）');
  }
}

export interface WorkbenchPort {
  readFile(input: WorkbenchReadFileInput): Promise<WorkbenchFileContent>;
  readFileRaw(input: WorkbenchReadFileRawInput): Promise<WorkbenchFileContent>;
  writeFile(input: WorkbenchWriteFileInput): Promise<FileChange>;
  readTree(input: WorkbenchReadTreeInput): Promise<WorkbenchTreeNode[]>;
  getDiff(input: WorkbenchDiffInput): Promise<FileChange[]>;
  /** 从内容快照恢复某次文件改动（回滚）；等同一次写入，走审批与哈希校验。 */
  restoreFileChange?(input: { sessionId: string; changeId: string }): Promise<FileChange>;
  ptyCreate(input: WorkbenchPtyCreateInput): Promise<WorkbenchPtySessionInfo>;
  ptyWrite(ptyId: string, data: string): Promise<void>;
  ptyResize(ptyId: string, cols: number, rows: number): Promise<void>;
  ptyClose(ptyId: string): Promise<void>;
  ptySubscribe(
    ptyId: string,
    listener: (event: WorkbenchPtyEvent) => void,
  ): () => void;
  /** 开始人工接管：期间输入与输出尾部进有界环，用于交还摘要。 */
  ptyStartTakeover?(ptyId: string): { startedAt: string };
  /** 交还：返回期间摘要（命令与输出尾部，已去控制字符）；未接管返回 null。 */
  ptyEndTakeover?(ptyId: string): {
    startedAt: string;
    endedAt: string;
    inputs: string[];
    outputTail: string;
  } | null;
}

export class UnsupportedWorkbenchPort implements WorkbenchPort {
  async readFile(_input: WorkbenchReadFileInput): Promise<WorkbenchFileContent> {
    throw unsupported('工作台文件读取适配器（尚未接入宿主文件服务）');
  }

  async readFileRaw(_input: WorkbenchReadFileRawInput): Promise<WorkbenchFileContent> {
    throw unsupported('工作台原文读取适配器（尚未接入宿主文件服务）');
  }

  async writeFile(_input: WorkbenchWriteFileInput): Promise<FileChange> {
    throw unsupported('工作台文件保存适配器（尚未接入宿主文件服务）');
  }

  async readTree(_input: WorkbenchReadTreeInput): Promise<WorkbenchTreeNode[]> {
    throw unsupported('工作台目录树适配器（尚未接入宿主文件服务）');
  }

  async getDiff(_input: WorkbenchDiffInput): Promise<FileChange[]> {
    throw unsupported('工作台差异查看适配器（尚未接入差异服务）');
  }

  async ptyCreate(_input: WorkbenchPtyCreateInput): Promise<WorkbenchPtySessionInfo> {
    throw unsupported('工作台内置终端 PTY（尚未接入 node-pty 宿主）');
  }

  async ptyWrite(_ptyId: string, _data: string): Promise<void> {
    throw unsupported('工作台内置终端 PTY（尚未接入 node-pty 宿主）');
  }

  async ptyResize(_ptyId: string, _cols: number, _rows: number): Promise<void> {
    throw unsupported('工作台内置终端 PTY（尚未接入 node-pty 宿主）');
  }

  async ptyClose(_ptyId: string): Promise<void> {
    throw unsupported('工作台内置终端 PTY（尚未接入 node-pty 宿主）');
  }

  ptySubscribe(
    _ptyId: string,
    _listener: (event: WorkbenchPtyEvent) => void,
  ): () => void {
    throw unsupported('工作台内置终端 PTY 事件订阅（尚未接入 node-pty 宿主）');
  }
}
