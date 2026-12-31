import type { BackgroundTaskChangeEvent, ScopedBackgroundTaskSummary, ScopedBackgroundTaskDetail, SessionAttentionEvent } from './session-runtime.js';
import type { ImportedMemoryCandidate, ImportTargetCategory } from '../memory/import-parser.js';
/**
 * 渲染层桥接契约（RendererBridge）：界面可调用的宿主能力面。
 * 只声明方法形状，不含实现；实现分别在 src/core（会话域）与 src/host（工作台/插件域）。
 */
import type { PluginInvokeInput, PluginListResult, PluginSummary } from '../plugin.js';
import type {
  ProviderConfigPublic,
  ProviderKeyStatus,
  SaveProviderConfigInput,
  SetProviderKeyInput,
} from './provider.js';
import type {
  AttachmentInput,
  BatchSetSessionArchivedInput,
  BatchSetSessionArchivedResult,
  BatchSoftDeleteSessionsInput,
  BatchSoftDeleteSessionsResult,
  BatchRestoreSessionsInput,
  BatchRestoreSessionsResult,
  BatchPurgeSessionsInput,
  BatchPurgeSessionsResult,
  CreateProjectInput,
  CreateSessionInput,
  CreateSessionSectionInput,
  CreateSideSessionInput,
  DeleteSessionInput,
  DeleteSessionSectionInput,
  ExternalPathCandidate,
  ExternalPathsInput,
  FileChange,
  MoveSessionToSectionInput,
  PermissionMode,
  Project,
  QueuedMessageRecord,
  RemoveProjectInput,
  RenameProjectInput,
  RenameSessionInput,
  RenameSessionSectionInput,
  RunEvent,
  SaveDraftInput,
  Session,
  SessionDetail,
  SessionDraft,
  SessionGoal,
  SessionPathGrant,
  SessionPathGrantInput,
  SessionPathRevokeInput,
  SessionQueueSnapshot,
  SessionSection,
  SessionUsageSummary,
  SetSessionArchivedInput,
  SetSessionModelInput,
  SetSessionPinnedInput,
  SetSessionStarredInput,
  SubmitApprovalInput,
  TodoItem,
} from './session.js';
import type {
  CreateSessionWorktreeInput,
  CreateSessionWorktreeResult,
  GoalCheckpoint,
  GoalCountdownInput,
  BtwParentProgress,
  ResolveBtwHandbackInput,
  RewriteSessionMessageInput,
  RewriteSessionMessageResult,
  ConfirmMultiFacetTimeTravelInput,
  MultiFacetTimeTravelInput,
  TimeTravelPreview,
  TimeTravelResult,
  TurnContinuationCheckpoint,
  InspectAttachmentInput,
  InspectAttachmentResult,
  ListTodosInput,
  PolishTextInput,
  PolishTextResult,
  ProjectGitInfo,
  ResumeSessionInput,
  ResumeSessionResult,
  SendMessageInput,
  SendMessageResult,
  SessionWorktreeInfo,
  SessionTimerSnapshot,
  ScratchpadNote,
  SaveScratchpadNoteInput,
  SearchMessagesInput,
  SearchMessagesResult,
  SetSessionGoalInput,
  SetWorkModeInput,
  StopSessionResult,
  VoiceEngineStatus,
} from './session-runtime.js';
import type { ContextXraySnapshot, SetContextBlockInput } from './ecosystem.js';
import type {
  WorkbenchArchiveCompressInput,
  WorkbenchArchiveCompressResult,
  WorkbenchArchiveExtractInput,
  WorkbenchArchiveExtractResult,
  WorkbenchArchiveListResult,
  WorkbenchCreateDirInput,
  WorkbenchCreateFileInput,
  WorkbenchDiffInput,
  WorkbenchFileContent,
  WorkbenchMediaPreview,
  WorkbenchOfficePreviewResult,
  WorkbenchPtyCreateInput,
  WorkbenchPtyEvent,
  WorkbenchPtySessionInfo,
  WorkbenchReadFileInput,
  WorkbenchReadFileRawInput,
  WorkbenchReadTreeInput,
  WorkbenchRenamePathInput,
  WorkbenchServeHtmlResult,
  WorkbenchSqlitePreviewInput,
  WorkbenchSqlitePreviewResult,
  WorkbenchTargetPathInput,
  WorkbenchTreeNode,
  WorkbenchWriteFileInput,
  WorkbenchPasteMarkdownImageInput,
} from './workbench.js';

export interface RendererBridge {
  listProjects(): Promise<Project[]>;
  createProject(input: CreateProjectInput): Promise<Project>;
  selectProject(projectId: string | null): Promise<{ activeProject: Project | null }>;
  getActiveProject(): Promise<Project | null>;
  /** 重命名项目（v14）。 */
  renameProject(input: RenameProjectInput): Promise<Project>;
  /**
   * 移除项目（v14）：只解除项目归属，会话与磁盘文件全部保留
   * （sessions.project_id 是 ON DELETE SET NULL，语义天然成立）。
   */
  removeProject(input: RemoveProjectInput): Promise<{ removed: boolean }>;
  listSessions(projectId?: string | null): Promise<Session[]>;
  onSessionAttention?(listener: (event: SessionAttentionEvent) => void): () => void;
  listSessionAttention?(): Promise<Record<string, string[]>>;
  onSessionListChanged?(listener: () => void): () => void;
  /** 某主会话下的侧边对话，按 updated_at 升序；重启后按此恢复侧边面板。 */
  listSideSessions(parentSessionId: string): Promise<Session[]>;
  // ---------------------------------------------------------- 会话组织（v14）
  /** 重命名会话标题。 */
  renameSession(input: RenameSessionInput): Promise<Session>;
  /** 归档 / 取消归档。 */
  setSessionArchived(input: SetSessionArchivedInput): Promise<Session>;
  /** 批量归档 / 批量取消归档（宿主侧权威跳过运行中与等待审批会话）。 */
  batchSetSessionArchived?(
    input: BatchSetSessionArchivedInput,
  ): Promise<BatchSetSessionArchivedResult>;
  /** 置顶 / 取消置顶（列表按 pinnedAt 降序最前）。 */
  setSessionPinned(input: SetSessionPinnedInput): Promise<Session>;
  /** 星标 / 取消星标。 */
  setSessionStarred(input: SetSessionStarredInput): Promise<Session>;
  /** 移入自建分组；sectionId=null 移出。 */
  moveSessionToSection(input: MoveSessionToSectionInput): Promise<Session>;
  /**
   * 删除会话：默认软删（置 deletedAt，可恢复）；
   * permanent=true 才真删（级联子表，仅用户明确要求时）。
   */
  deleteSession(input: DeleteSessionInput): Promise<{ deleted: boolean; permanent: boolean }>;
  /** 批量软删（移入废纸篓，宿主权威跳过运行中/等待审批/有效租约会话，并返回撤销锚点）。 */
  batchSoftDeleteSessions?(
    input: BatchSoftDeleteSessionsInput,
  ): Promise<BatchSoftDeleteSessionsResult>;
  /** 批量从废纸篓恢复会话（可选 undoToken 校验）。 */
  batchRestoreSessions?(
    input: BatchRestoreSessionsInput,
  ): Promise<BatchRestoreSessionsResult>;
  /** 批量永久删除废纸篓内的会话（仅允许已在废纸篓中的会话，同时清理 /btw 子会话与交接单）。 */
  batchPurgeSessions?(
    input: BatchPurgeSessionsInput,
  ): Promise<BatchPurgeSessionsResult>;
  /** 恢复软删的会话（置 deletedAt=null）。 */
  restoreSession(input: { sessionId: string }): Promise<Session>;
  /** 已归档的会话列表（含置顶排序）。 */
  listArchivedSessions(projectId?: string | null): Promise<Session[]>;
  /** 已软件删除的会话列表（「已删除」找回入口，按删除时间倒序）。 */
  listDeletedSessions(projectId?: string | null): Promise<Session[]>;
  /** 自建分组列表。 */
  listSessionSections(projectId?: string | null): Promise<SessionSection[]>;
  createSessionSection(input: CreateSessionSectionInput): Promise<SessionSection>;
  renameSessionSection(input: RenameSessionSectionInput): Promise<SessionSection>;
  /** 删除分组：组内会话移出（sectionId 置空），不删会话。 */
  deleteSessionSection(input: DeleteSessionSectionInput): Promise<{ deleted: boolean }>;
  createSession(input: CreateSessionInput): Promise<Session>;
  createSideSession(input: CreateSideSessionInput): Promise<Session>;
  /**
   * 探测项目目录是不是 git 仓库（B3-2）：界面据此决定是否显示「在独立 Worktree 中新建」。
   * 旧宿主未提供时按「不是 git 仓库」处理（不显示入口），绝不假装有。
   */
  inspectProjectGit?(projectId: string): Promise<ProjectGitInfo>;
  /**
   * 新建会话并同时建它的独立 git Worktree。
   *
   * **原子**：任何一步失败（无 git、非 git 仓库、分支非法/已存在、路径超限、落点命中
   * L0/L1）都整体回滚——不留半残会话，也不留空壳副本，**绝不静默降级回主仓**。
   */
  createSessionInWorktree?(input: CreateSessionWorktreeInput): Promise<CreateSessionWorktreeResult>;
  /**
   * 清理会话的 Worktree 副本（会话保留）。
   *
   * 先关该会话的终端与命令 shell，再盘点未提交改动；`force=false` 且有改动时**报错要求确认**，
   * 一个字节都不删。成功后标记 `cleanedAt`，此后该会话禁发消息与工作台写入。
   */
  cleanupSessionWorktree?(input: {
    sessionId: string;
    force: boolean;
  }): Promise<SessionWorktreeInfo | null>;
  /** 读会话的 Worktree 元数据；没有或已随永久删除清掉时为 null。 */
  getSessionWorktree?(sessionId: string): Promise<SessionWorktreeInfo | null>;
  /** 读会话的定时唤醒（M12-1 倒计时条）。 */
  listBackgroundTasks?(sessionId: string): Promise<ScopedBackgroundTaskSummary[]>;
  getBackgroundTaskTail?(input: { sessionId: string; taskId: string; tailLines?: number }): Promise<ScopedBackgroundTaskDetail>;
  subscribeBackgroundTasks?(listener: (event: BackgroundTaskChangeEvent) => void): () => void;
  listSessionTimers?(sessionId: string): Promise<SessionTimerSnapshot[]>;
  /** 取消一个定时唤醒。 */
  cancelSessionTimer?(timerId: string): Promise<boolean>;
  /** 立即唤醒（不等定时器到点）：把提示词作为内部消息喂回本会话。 */
  wakeSessionNow?(timerId: string): Promise<boolean>;
  /** 便签纸条墙（M12-2）：archived=true 读归档箱，false 读桌面。 */
  listScratchpadNotes?(archived: boolean): Promise<ScratchpadNote[]>;
  saveScratchpadNote?(input: SaveScratchpadNoteInput): Promise<ScratchpadNote>;
  deleteScratchpadNote?(noteId: string): Promise<boolean>;
  /** 跨会话全文搜索（E-13）：消息正文 + 会话标题两段。 */
  searchMessages?(input: SearchMessagesInput): Promise<SearchMessagesResult>;
  /** 读入导入文件（R-07）：主进程限 2 MiB / UTF-8 / 白名单扩展名。 */
  memoryImportPick?(): Promise<{ fileName: string; candidates: ImportedMemoryCandidate[] } | null>;
  /** 显式触发辅助模型对导入记忆候选进行语义归类（消耗少量 Token，默认不自动调用）。 */
  memoryClassifyImport?(input: {
    items: ReadonlyArray<{ key: string; title: string; summary: string }>;
  }): Promise<{
    items: Array<{ key: string; category: ImportTargetCategory }>;
    usedModel: boolean;
    modelLabel: string | null;
  }>;
  getSession(sessionId: string): Promise<SessionDetail | null>;
  getQueueSnapshot?(sessionId: string): Promise<SessionQueueSnapshot>;
  saveDraft(input: SaveDraftInput): Promise<SessionDraft>;
  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<Session>;
  /** 记住会话当前选中的模型（侧边对话可单独切换）；传 null 回到跟随应用默认。 */
  setSessionModel(input: SetSessionModelInput): Promise<Session>;
  /** 切换会话工作模式（对话/计划/目标）；与权限档位正交。 */
  setWorkMode(input: SetWorkModeInput): Promise<Session>;
  /** 设置或清除会话目标；objective=null 表示清除。 */
  setSessionGoal(input: SetSessionGoalInput): Promise<SessionGoal | null>;
  previewTimeTravel?(input: MultiFacetTimeTravelInput): Promise<TimeTravelPreview>;
  applyTimeTravel?(input: ConfirmMultiFacetTimeTravelInput): Promise<TimeTravelResult>;
  rewriteSessionMessage?(input: RewriteSessionMessageInput): Promise<RewriteSessionMessageResult>;
  listInterruptedGoals?(): Promise<GoalCheckpoint[]>;
  listTurnContinuations?(): Promise<TurnContinuationCheckpoint[]>;
  resumeTurnContinuation?(sessionId: string): Promise<TurnContinuationCheckpoint | null>;
  dismissTurnContinuation?(sessionId: string): Promise<void>;
  controlGoalCountdown?(input: GoalCountdownInput): Promise<boolean>;
  readBtwParentProgress?(sessionId: string): Promise<BtwParentProgress>;
  resolveBtwHandback?(input: ResolveBtwHandbackInput): Promise<void>;
  resumeGoalCheckpoint?(sessionId: string): Promise<GoalCheckpoint | null>;
  dismissGoalCheckpoint?(sessionId: string): Promise<void>;
  cancelGoalRetry?(sessionId: string): Promise<boolean>;
  /** 写入 GenUI 面板状态（开/关 + 交互态）；内容由消息重放重建。 */
  saveGenuiPanel(input: {
    sessionId: string;
    panelId: string;
    open: boolean;
    interaction?: unknown;
  }): Promise<{ saved: boolean }>;
  listTodos(input: ListTodosInput): Promise<TodoItem[]>;
  /** 清空会话待办（用户手动清理，避免残留过期清单）。 */
  clearTodos(input: ListTodosInput): Promise<TodoItem[]>;
  /** 校验并登记附件（重新 stat/读文件，以磁盘真实值回填哈希与大小）。 */
  inspectAttachment(input: InspectAttachmentInput): Promise<InspectAttachmentResult>;
  /** 润色：复用当前模型做一次非流式补全，不写会话历史（支持无会话草稿）。 */
  polishText(input: PolishTextInput): Promise<PolishTextResult>;
  /** 取消在途润色请求（真中止底层网络请求）。 */
  cancelPolish?(input: { requestId: string }): Promise<{ canceled: boolean }>;
  /** 语音引擎状态：本批不内置引擎，如实报告「未安装」。 */
  getVoiceEngineStatus(): Promise<VoiceEngineStatus>;
  /** 本地插件列表（只含真实装了的插件；空列表时不虚构条目）。 */
  listPlugins(workspaceRoot?: string | null): Promise<PluginListResult>;
  /** 插件启停；宿主未提供插件能力时抛 UNSUPPORTED。 */
  setPluginEnabled(input: {
    pluginId: string;
    enabled: boolean;
    expectedScope: 'builtin' | 'global' | 'project';
    expectedWorkspaceRoot?: string | null;
    expectedDir: string;
  }): Promise<PluginSummary>;
  /** 调用已启用插件的具名导出函数（语音安装/转写等）。 */
  invokePlugin(input: PluginInvokeInput): Promise<unknown>;
  /** 撤销一条排队中的消息（本轮结束后不再发出）。 */
  /** 继续被暂停的队列（P0）：解除暂停并按序恢复自动发送。 */
  resumeQueue(input: { sessionId: string }): Promise<{
    resumed: boolean;
    pendingCount: number;
    /** 恢复后的剩余队列（界面就地刷新，不必再单独 list）。 */
    remaining: QueuedMessageRecord[];
  }>;
  removeQueuedMessage(input: {
    sessionId: string;
    messageId: string;
  }): Promise<{ removed: boolean; remaining: QueuedMessageRecord[] }>;
  /**
   * 取回一条待发消息到输入台（撤回排队，正文与附件原样交还）。
   * 与 `removeQueuedMessage` 的区别：那个是丢弃，这个是把内容还给用户重新编辑。
   * 附件按当前磁盘状态重新校验，失效的会标红引导重选。
   */
  reclaimQueuedMessage(input: {
    sessionId: string;
    messageId: string;
  }): Promise<{
    reclaimed: boolean;
    text: string;
    attachments: AttachmentInput[];
    remaining: QueuedMessageRecord[];
  }>;
  /**
   * 取回第一阶段：只读预读待发消息的正文与原始附件引用，**不删行**。
   * 确认输入台仍可接收后，调用 `reclaimQueuedMessage` 把草稿与出队一起落库。
   */
  peekQueuedMessage(input: {
    sessionId: string;
    messageId: string;
    /** `claim: true` 认领该条目：自动调度与插话消费立即跳过，防取回期间被抢先发出。 */
    claim?: boolean;
  }): Promise<{
    found: boolean;
    text: string;
    attachments: AttachmentInput[];
    /** 是否成功认领。已被别处认领（双窗同时取回）时为 false，调用方不得继续填草稿。 */
    claimed: boolean;
  }>;
  /** 释放取回认领（接收失败放弃时调用；成功出队由核心自动释放）。 */
  releaseQueuedReclaim(input: { sessionId: string; messageId: string }): Promise<{ released: boolean }>;
  /** 临时放行麦克风（只在用户主动点语音按钮时调用，60s 或撤销后失效）。 */
  grantMicrophone(): Promise<{ granted: boolean; expiresInMs: number }>;
  /** 撤销麦克风放行（录音结束立即调用）。 */
  revokeMicrophone(): Promise<{ revoked: boolean }>;
  send(input: SendMessageInput): Promise<SendMessageResult>;
  sendQueuedMessageNow(input: { sessionId: string; messageId: string }): Promise<{ accepted: boolean }>;
  stop(sessionId: string): Promise<StopSessionResult>;
  resume(input: ResumeSessionInput): Promise<ResumeSessionResult>;
  subscribe(sessionId: string, listener: (event: RunEvent) => void): () => void;
  respondApproval(input: SubmitApprovalInput): Promise<void>;
  listSessionGrants?(sessionId: string): Promise<SessionPathGrant[]>;
  grantSessionPath?(input: SessionPathGrantInput): Promise<SessionPathGrant[]>;
  revokeSessionGrant?(input: SessionPathRevokeInput): Promise<SessionPathGrant[]>;
  clearSessionGrants?(sessionId: string): Promise<SessionPathGrant[]>;
  inspectExternalPaths?(input: ExternalPathsInput): Promise<ExternalPathCandidate[]>;
  getUsage(sessionId: string): Promise<SessionUsageSummary>;
  /** 上下文透视镜（M6-5）：上一轮注入清单与本会话屏蔽开关。旧宿主可能未提供。 */
  getContextXray?(sessionId: string): Promise<ContextXraySnapshot>;
  setContextBlock?(input: SetContextBlockInput): Promise<ContextXraySnapshot>;
  listProviderConfigs(): Promise<ProviderConfigPublic[]>;
  saveProviderConfig(input: SaveProviderConfigInput): Promise<ProviderConfigPublic>;
  deleteProviderConfig?(providerId: string): Promise<{ deleted: boolean }>;
  hasProviderKey(providerId: string): Promise<ProviderKeyStatus>;
  setProviderKey(input: SetProviderKeyInput): Promise<ProviderKeyStatus>;
  deleteProviderKey(providerId: string): Promise<ProviderKeyStatus>;
  workbenchReadFile(input: WorkbenchReadFileInput): Promise<WorkbenchFileContent>;
  workbenchReadFileRaw(input: WorkbenchReadFileRawInput): Promise<WorkbenchFileContent>;
  workbenchWriteFile(input: WorkbenchWriteFileInput): Promise<FileChange>;
  workbenchPasteMarkdownImage?(input: WorkbenchPasteMarkdownImageInput): Promise<string>;
  workbenchReadTree(input: WorkbenchReadTreeInput): Promise<WorkbenchTreeNode[]>;
  workbenchGetDiff(input: WorkbenchDiffInput): Promise<FileChange[]>;
  /** 从内容快照恢复某次改动（回滚）；等同一次写入，走审批。 */
  workbenchRestoreChange(input: {
    sessionId: string;
    changeId: string;
  }): Promise<FileChange>;
  /** 在工作区指定目录下新建空 UTF-8 文件（受工作区路径守卫约束）。 */
  workbenchCreateFile?(input: WorkbenchCreateFileInput): Promise<{ path: string }>;
  /** 在工作区指定目录下新建文件夹（受工作区路径守卫约束）。 */
  workbenchCreateDir?(input: WorkbenchCreateDirInput): Promise<{ path: string }>;
  /** 在同一父目录内重命名文件或文件夹（受工作区路径守卫约束）。 */
  workbenchRenamePath?(input: WorkbenchRenamePathInput): Promise<{ path: string }>;
  /** 将文件或文件夹移入操作系统回收站（受工作区路径守卫约束，严禁直接硬删）。 */
  workbenchTrashPath?(
    input: WorkbenchTargetPathInput,
  ): Promise<{ trashed: boolean; path: string }>;
  /** 在系统文件资源管理器中定位并高亮目标路径。 */
  workbenchRevealInFolder?(
    input: WorkbenchTargetPathInput,
  ): Promise<{ revealed: boolean; path: string }>;
  /** 使用系统默认关联程序打开目标文件。 */
  workbenchOpenExternalPath?(
    input: WorkbenchTargetPathInput,
  ): Promise<{ opened: boolean; path: string }>;
  /** 读取图片/视频/音频/PDF/字体等预览信息（在上限内返回 base64 dataUrl 或受控流式 mediaUrl）。 */
  workbenchReadMediaPreview?(
    input: WorkbenchTargetPathInput,
  ): Promise<WorkbenchMediaPreview>;
  /** 只读预览 Office 文档（docx/xlsx/pptx 与 legacy 提示）。 */
  workbenchPreviewOffice?(
    input: WorkbenchTargetPathInput,
  ): Promise<WorkbenchOfficePreviewResult>;
  /** 只读分页浏览 SQLite 数据库表结构与脱敏行数据。 */
  workbenchPreviewSqlite?(
    input: WorkbenchSqlitePreviewInput,
  ): Promise<WorkbenchSqlitePreviewResult>;
  /** 读取 ZIP/JAR 归档文件列表与压缩统计。 */
  workbenchListArchive?(
    input: WorkbenchTargetPathInput,
  ): Promise<WorkbenchArchiveListResult>;
  /** 解压 ZIP 到当前文件夹或同名子目录。 */
  workbenchExtractArchive?(
    input: WorkbenchArchiveExtractInput,
  ): Promise<WorkbenchArchiveExtractResult>;
  /** 将工作区文件或目录压缩为 ZIP。 */
  workbenchCompressArchive?(
    input: WorkbenchArchiveCompressInput,
  ): Promise<WorkbenchArchiveCompressResult>;
  /** 将本地 HTML 及所属工作区挂载至 127.0.0.1 只读静态服务供内置浏览器打开。 */
  workbenchServeHtmlForBrowser?(
    input: WorkbenchTargetPathInput & { tabId?: string },
  ): Promise<WorkbenchServeHtmlResult>;
  workbenchPtyCreate(input: WorkbenchPtyCreateInput): Promise<WorkbenchPtySessionInfo>;
  workbenchPtyWrite(ptyId: string, data: string): Promise<void>;
  workbenchPtyResize(ptyId: string, cols: number, rows: number): Promise<void>;
  workbenchPtyClose(ptyId: string): Promise<void>;
  workbenchPtySubscribe(
    ptyId: string,
    listener: (event: WorkbenchPtyEvent) => void,
  ): () => void;
  /** 开始人工接管终端：期间输入与输出尾部进有界环。 */
  workbenchPtyTakeoverStart(input: { ptyId: string }): Promise<{ startedAt: string }>;
  /** 交还终端：返回期间摘要（命令与输出尾部）；未接管返回 null。 */
  workbenchPtyTakeoverEnd(input: { ptyId: string }): Promise<{
    startedAt: string;
    endedAt: string;
    inputs: string[];
    outputTail: string;
  } | null>;
}
