import type { DesktopVaultActions } from './vault.js';
import type { IpcTargetWebContents } from './registration.js';
import type { PathPolicyConfig } from '../../core/security/index.js';
import type { HostAppRuntime } from '../app-runtime.js';
import type {
  ApprovalRequest,
  ArchiveTeamTemplateInput,
  BoardMessage,
  CollaborationCatalog,
  CollaborationCatalogInput,
  CollaborationModelChoice,
  CollaborationRunInput,
  CollaborationRunResult,
  CollaborationStartInput,
  CollaborationStartResult,
  CreateTeamInput,
  DeleteSubagentProfileInput,
  PersonalScheduleOverview,
  PersonalScheduleRun,
  PersonalScheduleTask,
  SavePersonalScheduleInput,
  SaveSubagentProfileInput,
  SaveTeamTemplateInput,
  SubagentEvent,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  SubagentUsageItem,
  Team,
  TeamAddMemberInput,
  TeamChannel,
  TeamDisbandInput,
  TeamEvent,
  TeamKillMemberInput,
  TeamKillMemberResult,
  TeamMember,
  TeamMemberPromoteDraft,
  TeamMemberPromoteResult,
  TeamMergeBranchInput,
  TeamPendingApproval,
  TeamPostMessageInput,
  TeamReadBoardInput,
  TeamSetMemberModelInput,
  TeamSetReadonlyInput,
  TeamStatus,
  TeamStopMemberInput,
  TeamTemplate,
  TeamView,
  UsageTotals,
  VoiceEngineStatus,
} from '../../shared/contracts.js';
import type {
  JsllPackExportResult,
  JsllPackInspection,
  JsllPackInstallResult,
  LocalMarketOverview,
  LocalMarketSource,
  OfficialPluginCatalogItem,
  PluginConfigSnapshot,
  PluginInvokeInput,
  PluginListResult,
  PluginPickFileResult,
  PluginSigningStatus,
  PluginSummary,
} from '../../shared/plugin.js';
import type { WorkbenchFileRename } from '../../shared/workbench-window.js';
import type { DesktopDataActions } from './data.js';
import type { DesktopAppActions } from './desktop-app.js';
import type { WindowControlsHostActions } from './window-controls.js';
import type {
  DesktopMemoryEntryActions,
  DesktopMemoryHandoffActions,
  DesktopMemoryProfileActions,
  DesktopMemoryPromotionActions,
  DesktopMemoryRunActions,
  DesktopMemoryStatusActions,
} from './memory.js';
import type { ProviderModelHostActions } from './provider.js';
import type { DesktopProjectActions } from './project.js';
import type { DesktopSettingsActions } from './settings.js';
import type { DesktopShellActions } from './terminal.js';
import type { DesktopUpdaterActions } from './updater.js';
import type { WorkbenchDragHostActions } from './workbench-files.js';
import type { WorkbenchLayoutActions } from './workbench-layout.js';
import type { WorkbenchHtmlPreviewHostActions } from './workbench-preview.js';

export interface DesktopHostActions
  extends DesktopAppActions,
    ProviderModelHostActions,
    DesktopDataActions,
    DesktopProjectActions,
    DesktopSettingsActions,
    DesktopShellActions,
    WorkbenchHtmlPreviewHostActions,
    WorkbenchDragHostActions,
    WindowControlsHostActions {
  resolveWorkbenchDragSourcePath?(stagedPath: string): string | null;
  vault?: DesktopVaultActions;
  backgroundTasks?: Pick<HostAppRuntime, 'listScopedBackgroundTasks' | 'getBackgroundTaskTail' | 'subscribeBackgroundTasks'>;
  timeTravel?: Pick<HostAppRuntime, 'previewTimeTravel' | 'applyTimeTravel'> & Partial<Pick<HostAppRuntime, 'rewriteSessionMessage'>>;
  /**
   * 会话独立 Worktree（B3-2）。宿主未提供时相关通道报 UNSUPPORTED——
   * 渲染层据此不显示入口，而不是显示一个点了必炸的按钮。
   */
  sessionWorktree?: Pick<
    HostAppRuntime,
    'inspectProjectGit' | 'createSessionInWorktree' | 'cleanupSessionWorktree' | 'getSessionWorktree'
  >;
  /** 记忆导入读取（R-07）；缺省时报 UNSUPPORTED。 */
  pickMemoryImportFile?: (sender: IpcTargetWebContents) => Promise<Awaited<ReturnType<HostAppRuntime['readMemoryImportFile']>> | null>;
  /** 跨会话全文搜索（E-13）；缺省时报 UNSUPPORTED，界面隐藏搜索入口。 */
  search?: Pick<HostAppRuntime, 'searchMessages'>;
  /** 便签纸条墙（M12-2）；缺省时三个通道报 UNSUPPORTED。 */
  scratchpad?: Pick<
    HostAppRuntime,
    'listScratchpadNotes' | 'saveScratchpadNote' | 'deleteScratchpadNote'
  >;
  /** 主会话定时唤醒（M12-1）；缺省时三个通道报 UNSUPPORTED、界面整条隐藏。 */
  sessionTimers?: Pick<
    HostAppRuntime,
    'listSessionTimers' | 'cancelSessionTimer' | 'wakeSessionNow'
  >;
  sessionPathPermissions?: Pick<HostAppRuntime, 'respondApproval' | 'listSessionGrants' | 'grantSessionPath'
    | 'revokeSessionGrant' | 'clearSessionGrants' | 'inspectExternalPaths'>;
  getPendingApprovals(
    sessionId: string,
  ): Promise<ApprovalRequest[]> | ApprovalRequest[];
  /**
   * 语音引擎状态。本批不内置引擎，实现应如实返回 installed=false 与配置指引；
   * 不得返回「已可用」的假状态。
   */
  getVoiceEngineStatus?(): Promise<VoiceEngineStatus> | VoiceEngineStatus;
  /** 本地插件：列表与启停。宿主未提供时渲染层显示「当前宿主未提供插件能力」。 */
  listPlugins?(input?: {
    workspaceRoot?: string | null;
  }): Promise<PluginListResult> | PluginListResult;
  setPluginEnabled?(input: {
    pluginId: string;
    enabled: boolean;
    expectedScope: 'builtin' | 'global' | 'project';
    expectedWorkspaceRoot?: string | null;
    expectedDir: string;
  }): Promise<PluginSummary> | PluginSummary;
  /** 调用已启用插件的具名导出函数（语音安装/转写等）。 */
  invokePlugin?(input: PluginInvokeInput): Promise<unknown> | unknown;
  setPluginTrust?(input: {
    pluginId: string;
    contentSha256: string;
    trusted: boolean;
  }): Promise<PluginSummary> | PluginSummary;
  getPluginConfig?(input: {
    pluginId: string;
  }): Promise<PluginConfigSnapshot> | PluginConfigSnapshot;
  savePluginConfig?(input: {
    pluginId: string;
    values: Record<string, unknown>;
  }): Promise<PluginConfigSnapshot> | PluginConfigSnapshot;
  setPluginRevoked?(input: {
    sha256: string;
    pluginId?: string;
    scope?: 'version' | 'plugin';
    reason?: string;
    revoked: boolean;
  }): Promise<{ revoked: boolean }> | { revoked: boolean };
  exportPluginPack?(input: {
    pluginId: string;
    outputPath: string;
    sign?: boolean;
  }): Promise<JsllPackExportResult> | JsllPackExportResult;
  inspectPluginPack?(input: {
    packPath: string;
  }): Promise<JsllPackInspection> | JsllPackInspection;
  installPluginPack?(input: {
    packPath?: string;
    previewToken: string;
    trustCapability?: boolean;
    trustBundleHooksMcp?: boolean;
    enableAfterInstall?: boolean;
  }): Promise<JsllPackInstallResult> | JsllPackInstallResult;
  uninstallPlugin?(input: {
    pluginId: string;
    removeData?: boolean;
  }): Promise<{ uninstalled: boolean; preservedDataDir: boolean }> | {
    uninstalled: boolean;
    preservedDataDir: boolean;
  };
  getPluginSigningStatus?(): Promise<PluginSigningStatus> | PluginSigningStatus;
  generatePluginSigningKeypair?(): Promise<PluginSigningStatus> | PluginSigningStatus;
  trustPluginSigner?(input: {
    publicKeyPem?: string;
    keyId?: string;
    label?: string;
    trusted: boolean;
  }): Promise<PluginSigningStatus> | PluginSigningStatus;
  listPluginMarket?(): Promise<LocalMarketOverview> | LocalMarketOverview;
  addPluginMarketSource?(input: {
    dirPath: string;
    name?: string;
  }): Promise<LocalMarketSource> | LocalMarketSource;
  removePluginMarketSource?(input: {
    sourceId: string;
  }): Promise<{ removed: boolean }> | { removed: boolean };
  pickPluginPackFile?(): Promise<PluginPickFileResult> | PluginPickFileResult;
  pickPluginExportPath?(input?: {
    defaultFileName?: string;
  }): Promise<PluginPickFileResult> | PluginPickFileResult;
  listOfficialPlugins?(): Promise<OfficialPluginCatalogItem[]> | OfficialPluginCatalogItem[];
  installOfficialPlugin?(input: {
    pluginId: string;
  }): Promise<JsllPackInstallResult> | JsllPackInstallResult;
  uninstallOfficialPlugin?(input: {
    pluginId: string;
    removeData?: boolean;
  }): Promise<{ uninstalled: boolean; preservedDataDir: boolean }> | {
    uninstalled: boolean;
    preservedDataDir: boolean;
  };
  resolveStickerMedia?(input: {
    pluginId: string;
    stickerId: string;
  }): Promise<{ url: string | null; label?: string | null }> | {
    url: string | null;
    label?: string | null;
  };
  scheduleList?(): Promise<PersonalScheduleOverview> | PersonalScheduleOverview;
  scheduleSave?(input: SavePersonalScheduleInput): Promise<PersonalScheduleTask> | PersonalScheduleTask;
  scheduleDelete?(input: { id: string }): Promise<{ deleted: boolean }> | { deleted: boolean };
  scheduleToggle?(input: {
    id: string;
    enabled: boolean;
  }): Promise<PersonalScheduleTask> | PersonalScheduleTask;
  scheduleRunNow?(input: { id: string }): Promise<PersonalScheduleRun> | PersonalScheduleRun;
  /** 多窗：工作台布局读写（主进程唯一状态源）。未提供时相关 IPC 返回 UNSUPPORTED。 */
  workbenchLayout?: WorkbenchLayoutActions;
  onWorkbenchFileRenamed?: (rename: WorkbenchFileRename) => void;
  /** 工作区路径安全策略（用于工作台文件操作守卫）。 */
  pathPolicy?: PathPolicyConfig;
  getPathPolicy?(): PathPolicyConfig;
  /** 将工作区内的目标路径移入操作系统回收站（Electron shell.trashItem）。 */
  trashPath?: (absPath: string) => Promise<void> | void;
  /** 用系统默认程序打开目标路径（Electron shell.openPath）。 */
  openExternalPath?: (absPath: string) => Promise<string | void> | string | void;
  /** 为受控本地媒体文件签发流式协议地址（`jiushililu-media://file/<token>`）。 */
  registerMediaFile?: (absPath: string, authorizedRoot?: string) => string;
  /** 为正文工作区生图签发经魔数校验与路径保护的流式地址。 */
  registerInlineMediaFile?: (absPath: string, authorizedRoot?: string) => string;
  /** 应用更新宿主。 */
  updater?: DesktopUpdaterActions;
  /**
   * 额外可访问目录（设置页「可访问目录范围」，M4-7）。
   *
   * **为什么是函数**：设置是热变更的，构造期快照会让「改了目录范围但这一轮还按旧范围判定」
   * 一直持续到重启。每次求值现读，保存即生效。
   *
   * **语义：可读范围**（额外目录默认只授权读取）。
   * - 命中白名单 → path-guard 返回 `isCrossWorkspace=false` → 资源管理器的**读取/预览/导入源**
   *   不再升级跨区判定；
   * - **写入仍限当前会话工作区**：`authorizeWorkbenchWrite` 走 Win32 句柄守卫做防 TOCTOU 的
   *   祖先逐链核对，根是 `session.workspaceRoot`，外部目录的祖先天然不在 root 内。
   *   这是**安全守卫逼出来的产品边界**，不是遗漏——A 案明确不为了「能写」去改那道防线
   *   （多根会让「祖先逃逸」语义要重定义，且 Windows 专属会造成平台行为分裂）。
   * - 受保护路径（vault/凭证/数据目录）**绝对优先**：即便在白名单内也一律拒。
   */
  getExtraRoots?: () => readonly string[];
}

/**
 * 团队 IPC 的宿主实现（M4 切片 6）。
 *
 * 为什么放在 `hostActions` 之外单独一个可选字段：团队是**整块可选能力**——CLI、测试与
 * 尚未接团队的内核都没有它，缺省时所有 TEAM_* 通道统一报 UNSUPPORTED（而不是让渲染层
 * 拿到一堆「不存在的方法」的模糊错误）。它也不属于「桌面外壳动作」，混进 hostActions 会让
 * 那组接口的意义（窗口/文件/剪贴板）继续被稀释。
 *
 * 身份口径（安全关键）：
 * - `actorSessionId` 是**唯一**的施动者来源；服务层据此反查花名册得到真实成员名。
 *   渲染层传不了 `sender` / `spawnedByMemberId`——自报身份等于没有身份。
 * - `getBySession` / `status` / `read` / `getView` 这类读取按调用方会话判定：
 *   团队之外的会话只能读自己协调的团队（或它的成员会话），否则拒绝。
 */
export interface DesktopTeamActions {
  create(input: CreateTeamInput): Team;
  collaborationCatalog?(input?: CollaborationCatalogInput): CollaborationCatalog;
  collaborationStart?(input: CollaborationStartInput): Promise<CollaborationStartResult>;
  rosterDraft?(teamId: string, actorSessionId?: string): SaveTeamTemplateInput;
  /** 队内临时席位 → 专员：先取草稿（纯读），再确认落地。 */
  memberPromoteDraft?(memberId: string, actorSessionId?: string): TeamMemberPromoteDraft;
  memberPromote?(draft: TeamMemberPromoteDraft, actorSessionId?: string): TeamMemberPromoteResult;
  templateDelete?(templateId: string, actorSessionId?: string): { deleted: boolean };
  assertReadyForSession?(sessionId: string): void;
  /**
   * 历史团队列表（含已归档）；成员会话调用会被拒（不给成员一份「系统里有哪些队」的地图）。
   * 入参对象式：与其余团队通道同形（teamId/actorSessionId 都是具名字段），将来加过滤项不用改签名。
   */
  list(input?: { includeArchived?: boolean; actorSessionId?: string }): Team[];
  getBySession(sessionId: string, actorSessionId?: string): Team | null;
  status(teamId: string, actorSessionId?: string): TeamStatus;
  /** 拉员：n/tasks 的展开在宿主侧做（IPC 只收一个形状，批量语义与工具层同源）。 */
  addMember(input: DesktopTeamAddMemberInput): Promise<TeamMember[]>;
  setMemberModel(input: TeamSetMemberModelInput, actorSessionId?: string): TeamMember;
  /**
   * 终止：必须按**施动会话**判所有权（`killMemberAs`），不能用无施动者的路径。
   * 返回体带 kill 确认缝：副本被保留时 workspaceWarning/uncommittedCount 非空。
   */
  killMember(input: TeamKillMemberInput, actorSessionId?: string): Promise<TeamKillMemberResult>;
  /**
   * kill 确认缝后半段：用户确认放弃未提交改动后显式清理副本。
   * force=true 无条件清理（用户已确认）；force=false 仍走防丢活护栏。
   */
  releaseWorkspace(
    input: { teamId: string; memberId: string; force: boolean },
    actorSessionId?: string,
  ): Promise<{ released: string | null; message: string }>;
  stopMember(input: TeamStopMemberInput, actorSessionId?: string): { stopped: boolean };
  stopAll(teamId: string, actorSessionId?: string): { stopped: number };
  resumeAll(teamId: string, actorSessionId?: string): { resumed: number };
  setReadonly(input: TeamSetReadonlyInput, actorSessionId?: string): Team;
  disband(input: TeamDisbandInput, actorSessionId?: string): Team;
  mergeBranch(input: TeamMergeBranchInput, actorSessionId?: string): Promise<{ merged: boolean; message: string }>;
  post(input: TeamPostActionInput): BoardMessage;
  read(input: TeamReadActionInput, actorSessionId?: string): BoardMessage[] | TeamStatus;
  createChannel(
    input: { teamId: string; name: string; members?: string[] },
    actorSessionId?: string,
  ): TeamChannel;
  listChannels(teamId: string, actorSessionId?: string): TeamChannel[];
  getView(teamId: string, actorSessionId?: string): TeamView | null;
  templateList(includeArchived?: boolean, actorSessionId?: string): TeamTemplate[];
  templateSave(input: SaveTeamTemplateInput, actorSessionId?: string): TeamTemplate;
  templateArchive(input: ArchiveTeamTemplateInput, actorSessionId?: string): TeamTemplate;
  /**
   * 系统成员开关（叙述者/监哨）：队级运行态开关，不占用户编制。
   *
   * `enabled=true` 时若内核缺对应 setter（如旧版 TeamService 没有 setNarratorEnabled），
   * 实现必须如实报 UNSUPPORTED 而不是假装成功——开关显示「开」但实际不生效是最坏的一种假。
   */
  setSystemMember(
    input: TeamSetSystemMemberActionInput,
    actorSessionId?: string,
  ): { role: 'narrator' | 'monitor'; enabled: boolean };
  /**
   * 团队成员待决审批（board #208 P0-2 审批上浮）。
   *
   * 为什么必须由宿主聚合：成员的审批登记在**成员会话**上，而界面订阅的是协调会话。
   * 这里一次返回全队待决项，渲染层不必按成员逐个轮询（那会让「有没有人等我」
   * 变成 N 次往返，而它是个需要实时判定的状态）。
   */
  listPendingApprovals(teamId: string, actorSessionId?: string): TeamPendingApproval[];
  /**
   * 团队事件订阅：返回退订函数。
   *
   * 广播口径（照 `message.delta` 先例）：只在**内存**里转发，不落库（团队事件不是历史，
   * 历史真源是 team_messages / team_members）。节流与「哪些窗口收」由 router 决定——
   * 宿主不该知道有几个窗口。
   */
  subscribe(listener: (event: TeamEvent) => void): () => void;
}

export interface DesktopSubagentActions {
  collaborationRun?(input: CollaborationRunInput): Promise<CollaborationRunResult>;
  collaborationSetModel?(runId: string, model: CollaborationModelChoice | null): void;
  listProfiles(workspaceRoot?: string | null): SubagentProfile[];
  saveProfile(input: SaveSubagentProfileInput): SubagentProfile;
  deleteProfile(input: DeleteSubagentProfileInput): { deleted: boolean };
  listRuns(parentSessionId: string): SubagentRunRecord[];
  stopRun(runId: string): { stopped: boolean };
  buildPromoteDraft(runId: string): SubagentPromoteDraft;
  promoteRun(input: SubagentPromoteDraft): { profile: SubagentProfile; run: SubagentRunRecord };
  mergeToTeam(parentSessionId: string, title?: string): Promise<Team>;
  listUsage(parentSessionId: string): { items: SubagentUsageItem[]; total: UsageTotals };
  listPendingApprovals(parentSessionId: string): SubagentPendingApproval[];
  subscribe(listener: (event: SubagentEvent) => void): () => void;
}

export interface DesktopMemoryActions
  extends DesktopMemoryProfileActions,
    DesktopMemoryEntryActions,
    DesktopMemoryRunActions,
    DesktopMemoryPromotionActions,
    DesktopMemoryHandoffActions,
    DesktopMemoryStatusActions {}

/**
 * 拉员入参（IPC 形状）：
 * 与 `TeamAddMemberInput` 的差别只有两处——`n`/`tasks` 是**渲染层的批量语法**，
 * 展开成逐名成员在宿主侧做（复用工具层的 `planAddMembers`，两处口径才一致）；
 * `actorSessionId` 是施动者身份（渲染层只能给会话 id，给不了成员名）。
 */
export interface DesktopTeamAddMemberInput extends Omit<TeamAddMemberInput, 'tasks'> {
  tasks?: string[];
  actorSessionId?: string;
}

/** 发帖入参（IPC 形状）：`sender` 是渲染层的声明，真实身份由宿主按 actorSessionId 校正。 */
export interface TeamPostActionInput extends Omit<TeamPostMessageInput, 'teamId'> {
  teamId: string;
  actorSessionId?: string;
}

/** 读板入参（IPC 形状）。 */
export interface TeamReadActionInput extends TeamReadBoardInput {
  teamId: string;
}

/** 系统成员开关入参（IPC 形状）：角色 + 开关 + 施动者。 */
export interface TeamSetSystemMemberActionInput {
  teamId: string;
  role: 'narrator' | 'monitor';
  enabled: boolean;
}
