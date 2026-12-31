import type { DesktopAutomationHandbackContinueEvent, DesktopAutomationRunState, EcosystemDoctorReport, HarnessUiActionEvent } from '../shared/desktop.js';
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS } from '../host/ipc-channels.js';
import { parseDesktopSessionAction, type DesktopSessionAction } from '../shared/desktop-session-action.js';
import { setActiveLocale, t, type Locale } from '../shared/i18n/index.js';
import { subscribeBackgroundTasks, invokeIpc, memorySubscribe, onSubagentEvent, onTeamEvent, reviewSubscribe, subscribeHardware } from './ipc-events.js';
import type {
  ArchiveTeamTemplateInput,
  CreateProjectInput,
  CreateSessionInput,
  CreateSideSessionInput,
  CreateTeamInput,
  DeleteHookInput,
  DeleteSkillInput,
  DeleteSubagentProfileInput,
  ExternalPathCandidate,
  ExternalPathsInput,
  InspectAttachmentInput,
  ListTodosInput,
  PermissionMode,
  PickAttachmentFilesInput,
  PolishTextInput,
  ResolveSlashCommandInput,
  ResumeSessionInput,
  RunEvent,
  SessionAttentionEvent,
  SaveCommandInput,
  SaveDraftInput,
  SaveHookInput,
  SavePastedImageInput,
  SavePersonalScheduleInput,
  SaveProviderConfigInput,
  SaveSkillInput,
  SaveSubagentProfileInput,
  SaveTeamTemplateInput,
  SetHookProjectTrustInput,
  SetPendingPlanTeamInput,
  SetProviderKeyInput,
  SetSessionGoalInput,
  GoalCheckpoint,
  GoalCountdownInput,
  TurnContinuationCheckpoint,
  BtwParentProgress,
  ResolveBtwHandbackInput,
  RewriteSessionMessageInput,
  RewriteSessionMessageResult,
  CreateSessionWorktreeInput,
  CreateSessionWorktreeResult,
  ProjectGitInfo,
  SessionWorktreeInfo,
  SessionTimerSnapshot,
  ScratchpadNote,
  SaveScratchpadNoteInput,
  SearchMessagesInput,
  SearchMessagesResult,
  ConfirmMultiFacetTimeTravelInput,
  MultiFacetTimeTravelInput,
  TimeTravelPreview,
  TimeTravelResult,
  SetSessionModelInput,
  SetWorkModeInput,
  SetSessionOrchestratorInput,
  SubagentPromoteDraft,
  SessionPathGrant,
  SessionPathGrantInput,
  SessionPathRevokeInput,
  SubmitApprovalInput,
  SubmitUserQuestionInput,
  TeamAddMemberInput,
  TeamDisbandInput,
  TeamKillMemberInput,
  TeamMergeBranchInput,
  TeamPostMessageInput,
  TeamReadBoardInput,
  TeamSetMemberModelInput,
  TeamSetReadonlyInput,
  TeamStopMemberInput,
  TestHookInput,
  McpConfigInput,
  McpServerActionInput,
  McpSetEnabledInput,
  McpSetTrustInput,
  WorkbenchArchiveCompressInput,
  WorkbenchArchiveExtractInput,
  WorkbenchCreateDirInput,
  WorkbenchCreateFileInput,
  WorkbenchDiffInput,
  WorkbenchImportPathsInput,
  WorkbenchImportProgress,
  WorkbenchImportResult,
  WorkbenchPtyCreateInput,
  WorkbenchPtyEvent,
  WorkbenchReadFileInput,
  WorkbenchReadFileRawInput,
  WorkbenchReadTreeInput,
  WorkbenchRenamePathInput,
  WorkbenchSqlitePreviewInput,
  WorkbenchTargetPathInput,
  WorkbenchWriteFileInput,
  WorkbenchPasteMarkdownImageInput,
  ClaimHandoffInput,
  CompactSessionInput,
  CreateHandoffInput,
  DeleteCommandInput,
  HandoffState,
  ListMemoryEntriesInput,
  ListUserProfilesInput,
  RestoreMemoryInput,
  RevokeMemoryInput,
  RollbackUserProfileInput,
  SaveMemoryEntryInput,
  SaveUserProfileInput,
  SetContextBlockInput,
  ToggleUserProfileInput,
  UpdateCommandsConfigInput,
  UpdateHooksConfigInput,
  UpdateMemoryConfigInput,
  UpdateMemoryEntryInput,
  UpdateSkillsConfigInput,
} from '../shared/contracts.js';
import type {
  AppSettingsPatch,
  AppUpdateStatus,
  DesktopBridge,
  DesktopSendMessageInput,
  PickDirectoryInput,
  ProbeProviderProtocolsInput,
  RelaunchAppInput,
  RelaunchAppResult,
  VerifyProviderModelsInput,
  FetchProviderFaviconInput,
  SaveModelPricingInput,
  TestProviderConnectionInput,
} from '../shared/desktop.js';
import type {
  WorkbenchAddTabInput,
  WorkbenchFileRename,
  WorkbenchLayoutSnapshot,
  WorkbenchMainPatch,
  WorkbenchPane,
  WorkbenchStartDragInput,
  WindowBounds,
} from '../shared/workbench-window.js';
import type {
  ContextHealthItem, LocalQuotaRulesInput, QuotaWindowQuery, QuotaWindowsResult,
  UsageContextHealthInput, UsageCsvExportResult, UsageOverviewResult, UsagePageQueryInput,
  UsageQueryInput, UsageRequestsResult, UsageRetentionResult, UsageSessionsResult,
} from '../shared/usage-analytics.js';
import {
  BROWSER_IPC_CHANNELS,
  type BrowserAnnotation,
  type BrowserBounds,
  type BrowserBridge,
  type BrowserCaptureDraft,
  type BrowserHostEvent,
  type BrowserPageSummary,
  type BrowserTakeoverSummary,
} from '../shared/browser.js';

function getPathForFile(file: File): string | null {
  try {
    const resolved = webUtils.getPathForFile(file);
    return resolved && resolved.trim() ? resolved : null;
  } catch {
    return null;
  }
}

const sessionListeners = new Map<string, Set<(event: RunEvent) => void>>();
/**
 * 3.0-SWM-2：批量事件通道。宿主按帧合批后一次 `send`，渲染端一次拿到整批，
 * 取代高速流式下每秒上百条逐条 IPC 轰炸。逐条 `subscribe` 通道保留兼容。
 */
const sessionBatchListeners = new Map<string, Set<(events: RunEvent[]) => void>>();
let ptySubSeq = 0;
const ptyActiveSubIds = new Map<string, string>();
const ptyListeners = new Map<string, Set<(event: WorkbenchPtyEvent) => void>>();
const layoutListeners = new Set<Parameters<DesktopBridge['onWorkbenchLayout']>[0]>();
/** 桌面通知被点击：主进程请渲染层切到对应会话（M6-5）。 */
const desktopSessionListeners = new Set<(action: DesktopSessionAction) => void>();
let queuedDesktopSessionAction: DesktopSessionAction | null = null;
const updaterStatusListeners = new Set<(status: AppUpdateStatus) => void>();
const sessionSubscribeReady = new Map<string, Promise<void>>();
const browserEventListeners = new Set<(event: BrowserHostEvent) => void>();
type ExternalCliEventListener = Parameters<NonNullable<DesktopBridge['onExternalCliEvent']>>[0];
type ExternalCliEventPayload = Parameters<ExternalCliEventListener>[0];
const externalCliEventListeners = new Set<ExternalCliEventListener>();
const desktopAutomationEventListeners = new Set<(state: DesktopAutomationRunState) => void>();
const desktopHandbackContinueListeners = new Set<(event: DesktopAutomationHandbackContinueEvent) => void>();
let queuedHandbackContinue: DesktopAutomationHandbackContinueEvent[] = [];

ipcRenderer.on(
  IPC_CHANNELS.DESKTOP_AUTOMATION_HANDBACK_CONTINUE,
  (_event: IpcRendererEvent, payload: unknown) => {
    if (
      !payload ||
      typeof payload !== 'object' ||
      typeof (payload as DesktopAutomationHandbackContinueEvent).token !== 'string' ||
      (payload as DesktopAutomationHandbackContinueEvent).token.length === 0 ||
      typeof (payload as DesktopAutomationHandbackContinueEvent).sessionId !== 'string' ||
      (payload as DesktopAutomationHandbackContinueEvent).sessionId.length === 0
    ) {
      return;
    }
    const event = payload as DesktopAutomationHandbackContinueEvent;
    if (desktopHandbackContinueListeners.size === 0) {
      queuedHandbackContinue.push(event);
      if (queuedHandbackContinue.length > 32) queuedHandbackContinue = queuedHandbackContinue.slice(-32);
      return;
    }
    for (const listener of [...desktopHandbackContinueListeners]) {
      try {
        listener(event);
      } catch {
        // 单个监听器报错不影响后续事件投递
      }
    }
  },
);

ipcRenderer.on(
  IPC_CHANNELS.EXTERNAL_CLI_EVENT,
  (_event: IpcRendererEvent, payload: ExternalCliEventPayload | undefined) => {
    if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
      return;
    }
    for (const listener of externalCliEventListeners) {
      try {
        listener(payload);
      } catch {
        // 单个监听器报错不影响后续事件投递
      }
    }
  },
);

ipcRenderer.on(
  IPC_CHANNELS.DESKTOP_AUTOMATION_EVENT,
  (_event: IpcRendererEvent, payload: DesktopAutomationRunState | undefined) => {
    if (!payload || typeof payload !== 'object' || typeof payload.updatedAt !== 'string') {
      return;
    }
    for (const listener of desktopAutomationEventListeners) {
      try {
        listener(payload);
      } catch {
        // 单个监听器报错不影响后续事件投递
      }
    }
  },
);

// 浏览器宿主事件：页面状态、下载拦截、Agent 动作回执。
ipcRenderer.on(
  BROWSER_IPC_CHANNELS.EVENT,
  (_event: IpcRendererEvent, payload: BrowserHostEvent | undefined) => {
    if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
      return;
    }
    for (const listener of browserEventListeners) {
      try {
        listener(payload);
      } catch {
        // 单个监听器报错不影响后续事件投递
      }
    }
  },
);

ipcRenderer.on(
  IPC_CHANNELS.UPDATER_STATUS_EVENT,
  (_event: IpcRendererEvent, status: AppUpdateStatus | undefined) => {
    if (!status || typeof status !== 'object' || typeof status.state !== 'string') return;
    for (const listener of updaterStatusListeners) {
      try {
        listener(status);
      } catch {
        // 单个监听器报错不影响后续分发
      }
    }
  },
);

function ensureSessionEvents(sessionId: string): Promise<void> {
  const existing = sessionSubscribeReady.get(sessionId);
  if (existing) {
    return existing;
  }
  const pending: Promise<void> = invokeIpc(IPC_CHANNELS.SESSION_SUBSCRIBE, { sessionId }).then(
    () => undefined,
    (err) => {
      if (sessionSubscribeReady.get(sessionId) === pending) {
        sessionSubscribeReady.delete(sessionId);
      }
      throw err;
    },
  );
  sessionSubscribeReady.set(sessionId, pending);
  return pending;
}

ipcRenderer.on(
  IPC_CHANNELS.SESSION_EVENT,
  (
    _event: IpcRendererEvent,
    payload: { sessionId?: string; event?: RunEvent; events?: RunEvent[] } | undefined,
  ) => {
    if (!payload?.sessionId) {
      return;
    }
    // 合批与逐条两种投递都接：老宿主/老渲染端继续走 `event`，新链路走 `events`。
    const batch = Array.isArray(payload.events)
      ? payload.events.filter((item) => item && item.sessionId === payload.sessionId)
      : payload.event && payload.event.sessionId === payload.sessionId
        ? [payload.event]
        : [];
    if (batch.length === 0) {
      return;
    }
    const batchListeners = sessionBatchListeners.get(payload.sessionId);
    if (batchListeners && batchListeners.size > 0) {
      for (const listener of batchListeners) {
        try {
          listener(batch);
        } catch {
          // 单个监听器报错不影响后续事件投递
        }
      }
    }
    const listeners = sessionListeners.get(payload.sessionId);
    if (!listeners) {
      return;
    }
    for (const event of batch) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // 单个监听器报错不影响后续事件投递
        }
      }
    }
  },
);

ipcRenderer.on(
  IPC_CHANNELS.PTY_EVENT,
  (
    _event: IpcRendererEvent,
    payload: { ptyId?: string; subscriptionId?: string; event?: WorkbenchPtyEvent } | undefined,
  ) => {
    if (!payload?.ptyId || !payload.event) {
      return;
    }
    if (payload.event.ptyId !== payload.ptyId) {
      return;
    }
    if (typeof payload.subscriptionId === 'string' &&
        ptyActiveSubIds.get(payload.ptyId) !== payload.subscriptionId) return;
    const listeners = ptyListeners.get(payload.ptyId);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(payload.event);
      } catch {
        // ignore listener failure
      }
    }
  },
);

ipcRenderer.on(
  IPC_CHANNELS.APP_SESSION_ACTION_EVENT,
  (_event: IpcRendererEvent, payload: unknown) => {
    const action = parseDesktopSessionAction(payload);
    if (!action) return;
    if (desktopSessionListeners.size === 0) queuedDesktopSessionAction = action;
    for (const listener of desktopSessionListeners) {
      try {
        listener(action);
      } catch {
        // ignore listener failure
      }
    }
  },
);

// 布局快照由主进程广播给所有受控窗口；渲染层不缓存旧版本，按 revision 丢弃乱序。
let lastLayoutRevision = -1;
ipcRenderer.on(
  IPC_CHANNELS.WORKBENCH_LAYOUT_EVENT,
  (_event: IpcRendererEvent, payload: { snapshot?: WorkbenchLayoutSnapshot; rename?: WorkbenchFileRename } | undefined) => {
    const snapshot = payload?.snapshot;
    if (!snapshot || typeof snapshot.revision !== 'number') {
      return;
    }
    if (snapshot.revision < lastLayoutRevision) {
      return;
    }
    lastLayoutRevision = snapshot.revision;
    for (const listener of layoutListeners) {
      try {
        listener(snapshot, payload?.rename);
      } catch {
        // ignore listener failure
      }
    }
  },
);

function parseDesktopLocale(value: unknown): Locale | undefined {
  return value === 'zh-CN' || value === 'en-US' ? value : undefined;
}

const preloadWindow = globalThis as typeof globalThis & { location?: { search: string } };
const initialLocale = parseDesktopLocale(new URLSearchParams(preloadWindow.location?.search).get('locale'));
if (initialLocale) setActiveLocale(initialLocale);
ipcRenderer.on(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, (_event, value: unknown) => {
  const locale = parseDesktopLocale(value);
  if (locale) setActiveLocale(locale);
});

const desktopBridge: DesktopBridge = {
  ensureSessionEvents: (sessionId: string) => ensureSessionEvents(sessionId),
  runEcosystemDoctor: (sessionId?: string) =>
    invokeIpc<EcosystemDoctorReport>(IPC_CHANNELS.APP_ECOSYSTEM_DOCTOR, sessionId === undefined ? undefined : { sessionId }),
  getAppInfo: () => invokeIpc(IPC_CHANNELS.APP_GET_INFO),
  pickDirectory: (input?: PickDirectoryInput) =>
    invokeIpc(IPC_CHANNELS.APP_PICK_DIRECTORY, input),
  pickWallpaperVideo: () => invokeIpc(IPC_CHANNELS.APP_PICK_WALLPAPER_VIDEO),
  copyText: (text: string) =>
    invokeIpc(IPC_CHANNELS.APP_COPY_TEXT, { text }),
  copyImage: (input: { path: string }) =>
    invokeIpc(IPC_CHANNELS.APP_COPY_IMAGE, input),
  openExternal: (url: string) =>
    invokeIpc(IPC_CHANNELS.APP_OPEN_EXTERNAL, { url }),
  pickAttachmentFiles: (input?: PickAttachmentFilesInput) =>
    invokeIpc(IPC_CHANNELS.APP_PICK_FILES, input),
  savePastedImage: (input: SavePastedImageInput) =>
    invokeIpc(IPC_CHANNELS.APP_SAVE_PASTED_IMAGE, input),
  /**
   * 拖拽文件的真实路径。Electron 32 起渲染层的 `File.path` 已被移除，
   * 必须在 preload 用 webUtils 从 File 对象取路径；这里同步返回，失败返回 null。
   */
  getPathForFile,
  minimizeWindow: () => invokeIpc(IPC_CHANNELS.APP_WINDOW_MINIMIZE),
  toggleMaximizeWindow: () => invokeIpc(IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE),
  closeWindow: () => invokeIpc(IPC_CHANNELS.APP_WINDOW_CLOSE),
  isWindowMaximized: () => invokeIpc(IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED),
  setTitleBarOverlayColors: (input) =>
    invokeIpc(IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, input),
  getSettings: () => invokeIpc(IPC_CHANNELS.SETTINGS_GET),
  getProxyStatus: () => invokeIpc(IPC_CHANNELS.SETTINGS_PROXY_STATUS),
  testProxyConnection: () => invokeIpc(IPC_CHANNELS.SETTINGS_PROXY_TEST),
  getHardwareSnapshot: () => invokeIpc(IPC_CHANNELS.HARDWARE_GET_SNAPSHOT),
  subscribeHardware,
  hasFirecrawlKey: () => invokeIpc<boolean>(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_STATUS),
  setFirecrawlKey: (key) => invokeIpc<boolean>(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_SET, key),
  updateSettings: (patch: AppSettingsPatch) =>
    invokeIpc(IPC_CHANNELS.SETTINGS_UPDATE, patch),
  onThemeSettingsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, value: unknown) => listener(parseDesktopLocale(value));
    ipcRenderer.on(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.SETTINGS_THEME_CHANGED_EVENT, handler); };
  },
  onHarnessUiAction: (listener: (event: HarnessUiActionEvent) => void) => {
    const handler = (_event: IpcRendererEvent, value: unknown) => {
      if (value && typeof value === 'object' && 'kind' in value) {
        listener(value as HarnessUiActionEvent);
      }
    };
    ipcRenderer.on(IPC_CHANNELS.HARNESS_UI_ACTION_EVENT, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.HARNESS_UI_ACTION_EVENT, handler); };
  },
  listAvailableShells: () => invokeIpc(IPC_CHANNELS.SHELLS_LIST),
  listModelMetadata: (providerId?: string) =>
    invokeIpc(
      IPC_CHANNELS.PROVIDER_LIST_MODELS,
      providerId !== undefined ? { providerId } : undefined,
    ),
  refreshProviderModels: (providerId: string) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_REFRESH_MODELS, { providerId }),
  testProviderConnection: (input: TestProviderConnectionInput | string) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_TEST_CONNECTION, input),
  probeProviderProtocols: (input: ProbeProviderProtocolsInput) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_PROBE_PROTOCOLS, input),
  verifyProviderModels: (input: VerifyProviderModelsInput) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_VERIFY_MODELS, input),
  fetchProviderFavicon: (input: FetchProviderFaviconInput) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_FETCH_FAVICON, input),
  getModelPricingCatalogStatus: () => invokeIpc(IPC_CHANNELS.MODEL_PRICING_CATALOG_STATUS),
  refreshModelPricingCatalog: (input: { url: string }) => invokeIpc(IPC_CHANNELS.MODEL_PRICING_CATALOG_REFRESH, input),
  resetModelPricingCatalog: () => invokeIpc(IPC_CHANNELS.MODEL_PRICING_CATALOG_RESET),
  listModelPricing: () => invokeIpc(IPC_CHANNELS.MODEL_PRICING_LIST),
  saveModelPricing: (input: SaveModelPricingInput) => invokeIpc(IPC_CHANNELS.MODEL_PRICING_SAVE, input),

  listProjects: () => invokeIpc(IPC_CHANNELS.PROJECT_LIST),
  createProject: (input: CreateProjectInput) =>
    invokeIpc(IPC_CHANNELS.PROJECT_CREATE, input),
  selectProject: (projectId: string | null) =>
    invokeIpc(IPC_CHANNELS.PROJECT_SELECT, { projectId }),
  getActiveProject: () => invokeIpc(IPC_CHANNELS.PROJECT_GET_ACTIVE),
  getProjectSessionCounts: () => invokeIpc(IPC_CHANNELS.PROJECT_GET_COUNTS),
  revealProjectFolder: (input: { projectId: string }) =>
    invokeIpc(IPC_CHANNELS.PROJECT_REVEAL_FOLDER, input),
  getUsageStatsOverview: (input?: { rangeDays?: 7 | 30 }) =>
    invokeIpc(IPC_CHANNELS.USAGE_GET_OVERVIEW, input),
  queryUsageOverview: (input?: UsageQueryInput) =>
    invokeIpc<UsageOverviewResult>(IPC_CHANNELS.USAGE_QUERY_OVERVIEW, input),
  queryUsageRequests: (input?: UsagePageQueryInput) =>
    invokeIpc<UsageRequestsResult>(IPC_CHANNELS.USAGE_QUERY_REQUESTS, input),
  queryUsageSessions: (input?: UsagePageQueryInput) =>
    invokeIpc<UsageSessionsResult>(IPC_CHANNELS.USAGE_QUERY_SESSIONS, input),
  queryContextHealth: (input?: UsageContextHealthInput) =>
    invokeIpc<ContextHealthItem[]>(IPC_CHANNELS.USAGE_QUERY_CONTEXT_HEALTH, input),
  exportUsageCsv: (input?: UsageQueryInput) =>
    invokeIpc<UsageCsvExportResult>(IPC_CHANNELS.USAGE_EXPORT_CSV, input),
  clearUsageData: () =>
    invokeIpc<UsageRetentionResult>(IPC_CHANNELS.USAGE_CLEAR_DATA),
  pruneUsageRetention: (input?: { retentionDays?: 30 | 90 | 365 }) =>
    invokeIpc<UsageRetentionResult>(IPC_CHANNELS.USAGE_PRUNE_RETENTION, input),
  quotaGetSnapshot: (input?: QuotaWindowQuery) =>
    invokeIpc<QuotaWindowsResult>(IPC_CHANNELS.QUOTA_GET_SNAPSHOT, input),
  quotaRefresh: (input?: QuotaWindowQuery) =>
    invokeIpc<QuotaWindowsResult>(IPC_CHANNELS.QUOTA_REFRESH, input),
  quotaSaveLocalRules: (input: LocalQuotaRulesInput) =>
    invokeIpc<QuotaWindowsResult>(IPC_CHANNELS.QUOTA_SAVE_LOCAL_RULES, input),
  getNewSessionDraft: () => invokeIpc(IPC_CHANNELS.APP_GET_NEW_SESSION_DRAFT),
  saveNewSessionDraft: (text: string) =>
    invokeIpc(IPC_CHANNELS.APP_SAVE_NEW_SESSION_DRAFT, { text }),
  previewDataDirMigration: (input: { targetDir: string }) =>
    invokeIpc(IPC_CHANNELS.APP_PREVIEW_DATA_DIR_MIGRATION, input),
  migrateDataDir: (
    input: { targetDir: string; newSessionDraft?: string } | string,
    newSessionDraft?: string,
  ) => {
    const payload =
      typeof input === 'string'
        ? {
            targetDir: input,
            ...(typeof newSessionDraft === 'string' ? { newSessionDraft } : {}),
          }
        : {
            targetDir: input.targetDir,
            ...(typeof input.newSessionDraft === 'string'
              ? { newSessionDraft: input.newSessionDraft }
              : {}),
          };
    return invokeIpc(IPC_CHANNELS.APP_MIGRATE_DATA_DIR, payload);
  },
  relaunchApp: (input?: RelaunchAppInput) =>
    invokeIpc<RelaunchAppResult>(IPC_CHANNELS.APP_RELAUNCH, input),

  onSessionAttention: listener => {
    const handler = (_: IpcRendererEvent, event: SessionAttentionEvent) => listener(event);
    ipcRenderer.on(IPC_CHANNELS.SESSION_ATTENTION_EVENT, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.SESSION_ATTENTION_EVENT, handler); };
  },
  listSessionAttention: () => invokeIpc<Record<string, string[]>>(IPC_CHANNELS.SESSION_ATTENTION_SNAPSHOT),
  onSessionListChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.SESSION_LIST_CHANGED_EVENT, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.SESSION_LIST_CHANGED_EVENT, handler); };
  },
  listSessions: (projectId?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.SESSION_LIST,
      projectId !== undefined ? { projectId } : undefined,
    ),
  // ---------------------------------------------------------- 会话组织（v14）
  renameSession: (input: { sessionId: string; title: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_RENAME, input),
  setSessionArchived: (input: { sessionId: string; archived: boolean }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_ARCHIVED, input),
  batchSetSessionArchived: (input: { sessionIds: string[]; archived: boolean }) =>
    invokeIpc(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, input),
  setSessionPinned: (input: { sessionId: string; pinned: boolean }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_PINNED, input),
  setSessionStarred: (input: { sessionId: string; starred: boolean }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_STARRED, input),
  moveSessionToSection: (input: { sessionId: string; sectionId: string | null }) =>
    invokeIpc(IPC_CHANNELS.SESSION_MOVE_TO_SECTION, input),
  deleteSession: (input: { sessionId: string; permanent?: boolean }) =>
    invokeIpc(IPC_CHANNELS.SESSION_DELETE, input),
  batchSoftDeleteSessions: (input: { sessionIds: string[] }) =>
    invokeIpc(IPC_CHANNELS.SESSION_BATCH_SOFT_DELETE, input),
  batchRestoreSessions: (input: { sessionIds: string[]; undoToken?: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_BATCH_RESTORE, input),
  batchPurgeSessions: (input: { sessionIds: string[] }) =>
    invokeIpc(IPC_CHANNELS.SESSION_BATCH_PURGE, input),
  restoreSession: (input: { sessionId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_RESTORE, input),
  listArchivedSessions: (projectId?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.SESSION_LIST_ARCHIVED,
      projectId !== undefined ? { projectId } : undefined,
    ),
  listDeletedSessions: (projectId?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.SESSION_LIST_DELETED,
      projectId !== undefined ? { projectId } : undefined,
    ),
  listSessionSections: (projectId?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.SESSION_SECTION_LIST,
      projectId !== undefined ? { projectId } : undefined,
    ),
  createSessionSection: (input: { name: string; projectId?: string | null }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SECTION_CREATE, input),
  renameSessionSection: (input: { sectionId: string; name: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SECTION_RENAME, input),
  deleteSessionSection: (input: { sectionId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SECTION_DELETE, input),
  renameProject: (input: { projectId: string; name: string }) =>
    invokeIpc(IPC_CHANNELS.PROJECT_RENAME, input),
  removeProject: (input: { projectId: string }) =>
    invokeIpc(IPC_CHANNELS.PROJECT_REMOVE, input),
  listSideSessions: (parentSessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_LIST_SIDE, { parentSessionId }),
  createSession: (input: CreateSessionInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_CREATE, input),
  createSideSession: (input: CreateSideSessionInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_CREATE_SIDE, input),
  getSession: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_GET, { sessionId }),
  saveDraft: (input: SaveDraftInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SAVE_DRAFT, input),
  setPermissionMode: (sessionId: string, mode: PermissionMode) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_PERMISSION_MODE, { sessionId, mode }),
  setSessionModel: (input: SetSessionModelInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_MODEL, input),
  getModelRouteStatus: (input: { groupId: string; reset?: boolean }) =>
    invokeIpc(IPC_CHANNELS.MODEL_ROUTE_STATUS, input),
  setSessionOrchestrator: (input: SetSessionOrchestratorInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_ORCHESTRATOR, input),
  setWorkMode: (input: SetWorkModeInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_WORK_MODE, input),
  setPendingPlanTeam: (input: SetPendingPlanTeamInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, input),
  setSessionGoal: (input: SetSessionGoalInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_GOAL, input),
  listInterruptedGoals: () => invokeIpc<GoalCheckpoint[]>(IPC_CHANNELS.SESSION_LIST_INTERRUPTED_GOALS),
  listTurnContinuations: () =>
    invokeIpc<TurnContinuationCheckpoint[]>(IPC_CHANNELS.SESSION_LIST_TURN_CONTINUATIONS),
  resumeTurnContinuation: (sessionId: string) =>
    invokeIpc<TurnContinuationCheckpoint | null>(IPC_CHANNELS.SESSION_RESUME_TURN_CONTINUATION, { sessionId }),
  dismissTurnContinuation: (sessionId: string) =>
    invokeIpc<void>(IPC_CHANNELS.SESSION_DISMISS_TURN_CONTINUATION, { sessionId }),
  controlGoalCountdown: (input: GoalCountdownInput) => invokeIpc<boolean>(IPC_CHANNELS.SESSION_CONTROL_GOAL_COUNTDOWN, input),
  readBtwParentProgress: (sessionId: string) =>
    invokeIpc<BtwParentProgress>(IPC_CHANNELS.SESSION_READ_BTW_PARENT_PROGRESS, { sessionId }),
  resolveBtwHandback: (input: ResolveBtwHandbackInput) =>
    invokeIpc<void>(IPC_CHANNELS.SESSION_RESOLVE_BTW_HANDBACK, input),
  resumeGoalCheckpoint: (sessionId: string) =>
    invokeIpc<GoalCheckpoint | null>(IPC_CHANNELS.SESSION_RESUME_GOAL_CHECKPOINT, { sessionId }),
  dismissGoalCheckpoint: async (sessionId: string) => {
    await invokeIpc(IPC_CHANNELS.SESSION_DISMISS_GOAL_CHECKPOINT, { sessionId });
  },
  cancelGoalRetry: (sessionId: string) =>
    invokeIpc<boolean>(IPC_CHANNELS.SESSION_CANCEL_GOAL_RETRY, { sessionId }),
  saveGenuiPanel: (input: {
    sessionId: string;
    panelId: string;
    open: boolean;
    interaction?: unknown;
  }) => invokeIpc(IPC_CHANNELS.SESSION_SAVE_GENUI_PANEL, input),
  getQueueSnapshot: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_GET_QUEUE_SNAPSHOT, { sessionId }),
  resumeQueue: (input: { sessionId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_RESUME_QUEUE, input),
  removeQueuedMessage: (input: { sessionId: string; messageId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_REMOVE_QUEUED_MESSAGE, input),
  reclaimQueuedMessage: (input: { sessionId: string; messageId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_RECLAIM_QUEUED_MESSAGE, input),
  peekQueuedMessage: (input: { sessionId: string; messageId: string; claim?: boolean }) =>
    invokeIpc(IPC_CHANNELS.SESSION_PEEK_QUEUED_MESSAGE, input),
  releaseQueuedReclaim: (input: { sessionId: string; messageId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_RELEASE_QUEUED_RECLAIM, input),
  listTodos: (input: ListTodosInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_LIST_TODOS, input),
  clearTodos: (input: ListTodosInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_CLEAR_TODOS, input),
  inspectAttachment: (input: InspectAttachmentInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_INSPECT_ATTACHMENT, input),
  polishText: (input: PolishTextInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_POLISH_TEXT, input),
  cancelPolish: (input: { requestId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_CANCEL_POLISH, input),
  getVoiceEngineStatus: () => invokeIpc(IPC_CHANNELS.APP_VOICE_ENGINE_STATUS),
  listPlugins: (workspaceRoot?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.PLUGIN_LIST,
      workspaceRoot !== undefined ? { workspaceRoot } : undefined,
    ),
  setPluginEnabled: (input: {
    pluginId: string;
    enabled: boolean;
    expectedScope: 'builtin' | 'global' | 'project';
    expectedWorkspaceRoot?: string | null;
    expectedDir: string;
  }) => invokeIpc(IPC_CHANNELS.PLUGIN_SET_ENABLED, input),
  invokePlugin: (input: { pluginId: string; method: string; args?: unknown }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_INVOKE, input),
  pluginSetTrust: (input: { pluginId: string; contentSha256: string; trusted: boolean }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_SET_TRUST, input),
  pluginGetConfig: (input: { pluginId: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_GET_CONFIG, input),
  pluginSaveConfig: (input: { pluginId: string; values: Record<string, unknown> }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_SAVE_CONFIG, input),
  pluginSetRevoked: (input: { sha256: string; pluginId?: string; scope?: 'version' | 'plugin'; reason?: string; revoked: boolean }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_SET_REVOKED, input),
  pluginPackExport: (input: { pluginId: string; outputPath: string; sign?: boolean }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_PACK_EXPORT, input),
  pluginPackInspect: (input: { packPath: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_PACK_INSPECT, input),
  pluginPackInstall: (input: {
    packPath?: string;
    previewToken: string;
    trustCapability?: boolean;
    trustBundleHooksMcp?: boolean;
    enableAfterInstall?: boolean;
  }) => invokeIpc(IPC_CHANNELS.PLUGIN_PACK_INSTALL, input),
  pluginUninstall: (input: { pluginId: string; removeData?: boolean }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_UNINSTALL, input),
  pluginOfficialList: () => invokeIpc(IPC_CHANNELS.PLUGIN_OFFICIAL_LIST),
  pluginOfficialInstall: (input: { pluginId: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_OFFICIAL_INSTALL, input),
  pluginOfficialUninstall: (input: { pluginId: string; removeData?: boolean }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_OFFICIAL_UNINSTALL, input),
  pluginResolveStickerMedia: (input: { pluginId: string; stickerId: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_RESOLVE_STICKER_MEDIA, input),
  workbenchResolveInlineMedia: (input: { sessionId: string; path: string }) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA, input),
  scheduleList: () => invokeIpc(IPC_CHANNELS.SCHEDULE_LIST),
  scheduleSave: (input: SavePersonalScheduleInput) =>
    invokeIpc(IPC_CHANNELS.SCHEDULE_SAVE, input),
  scheduleDelete: (input: { id: string }) =>
    invokeIpc(IPC_CHANNELS.SCHEDULE_DELETE, input),
  scheduleToggle: (input: { id: string; enabled: boolean }) =>
    invokeIpc(IPC_CHANNELS.SCHEDULE_TOGGLE, input),
  scheduleRunNow: (input: { id: string }) =>
    invokeIpc(IPC_CHANNELS.SCHEDULE_RUN_NOW, input),
  pluginSigningStatus: () => invokeIpc(IPC_CHANNELS.PLUGIN_SIGNING_STATUS),
  pluginSigningGenerate: () => invokeIpc(IPC_CHANNELS.PLUGIN_SIGNING_GENERATE),
  pluginSigningTrustSigner: (input: {
    publicKeyPem?: string;
    keyId?: string;
    label?: string;
    trusted: boolean;
  }) => invokeIpc(IPC_CHANNELS.PLUGIN_SIGNING_TRUST_SIGNER, input),
  pluginMarketList: () => invokeIpc(IPC_CHANNELS.PLUGIN_MARKET_LIST),
  pluginMarketAddSource: (input: { dirPath: string; name?: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_MARKET_ADD_SOURCE, input),
  pluginMarketRemoveSource: (input: { sourceId: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_MARKET_REMOVE_SOURCE, input),
  pluginPickPackFile: () => invokeIpc(IPC_CHANNELS.PLUGIN_PICK_PACK_FILE),
  pluginPickExportPath: (input?: { defaultFileName?: string }) =>
    invokeIpc(IPC_CHANNELS.PLUGIN_PICK_EXPORT_PATH, input),
  grantMicrophone: () => invokeIpc(IPC_CHANNELS.APP_GRANT_MICROPHONE),
  revokeMicrophone: () => invokeIpc(IPC_CHANNELS.APP_REVOKE_MICROPHONE),
  send: (input: DesktopSendMessageInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SEND, input),
  sendQueuedMessageNow: (input: { sessionId: string; messageId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_SEND_QUEUED_NOW, input),
  stop: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_STOP, { sessionId }),
  retryCommandDirect: (input) => invokeIpc(IPC_CHANNELS.SESSION_RETRY_COMMAND_DIRECT, input),
  resume: (input: ResumeSessionInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_RESUME, input),
  subscribe: (sessionId: string, listener: (event: RunEvent) => void) => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error(t('errors.preloadSessionIdRequired'));
    }
    let set = sessionListeners.get(sessionId);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      sessionListeners.set(sessionId, set);
    }
    set.add(listener);

    if (isFirst) {
      void ensureSessionEvents(sessionId).catch(() => {
        // 订阅注册异常在发送/查询路径可观测
      });
    }

    return () => {
      const current = sessionListeners.get(sessionId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        sessionListeners.delete(sessionId);
        releaseSessionEvents(sessionId);
      }
    };
  },
  respondApproval: (input: SubmitApprovalInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_RESPOND_APPROVAL, input),
  extendApprovalTimeout: (approvalId, extraMs) =>
    invokeIpc(IPC_CHANNELS.SESSION_EXTEND_APPROVAL_TIMEOUT, { approvalId, extraMs }),
  listSessionGrants: (sessionId: string) =>
    invokeIpc<SessionPathGrant[]>(IPC_CHANNELS.SESSION_LIST_GRANTS, { sessionId }),
  grantSessionPath: (input: SessionPathGrantInput) =>
    invokeIpc<SessionPathGrant[]>(IPC_CHANNELS.SESSION_GRANT_PATH, input),
  revokeSessionGrant: (input: SessionPathRevokeInput) =>
    invokeIpc<SessionPathGrant[]>(IPC_CHANNELS.SESSION_REVOKE_GRANT, input),
  clearSessionGrants: (sessionId: string) =>
    invokeIpc<SessionPathGrant[]>(IPC_CHANNELS.SESSION_CLEAR_GRANTS, { sessionId }),
  inspectExternalPaths: (input: ExternalPathsInput) =>
    invokeIpc<ExternalPathCandidate[]>(IPC_CHANNELS.SESSION_INSPECT_EXTERNAL_PATHS, input),
  getUsage: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_GET_USAGE, { sessionId }),
  getContextXray: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_CONTEXT_XRAY, { sessionId }),
  setContextBlock: (input: SetContextBlockInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_SET_CONTEXT_BLOCK, input),
  getPendingApprovals: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_PENDING_APPROVALS, { sessionId }),
  respondQuestion: (input: SubmitUserQuestionInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_RESPOND_QUESTION, input),
  getPendingQuestions: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.SESSION_PENDING_QUESTIONS, { sessionId }),
  previewTimeTravel: (input: MultiFacetTimeTravelInput) =>
    invokeIpc<TimeTravelPreview>(IPC_CHANNELS.SESSION_PREVIEW_TIME_TRAVEL, input),
  applyTimeTravel: (input: ConfirmMultiFacetTimeTravelInput) =>
    invokeIpc<TimeTravelResult>(IPC_CHANNELS.SESSION_APPLY_TIME_TRAVEL, input),
  rewriteSessionMessage: (input: RewriteSessionMessageInput) =>
    invokeIpc<RewriteSessionMessageResult>(IPC_CHANNELS.SESSION_REWRITE_MESSAGE, input),
  inspectProjectGit: (projectId: string) =>
    invokeIpc<ProjectGitInfo>(IPC_CHANNELS.PROJECT_INSPECT_GIT, { projectId }),
  createSessionInWorktree: (input: CreateSessionWorktreeInput) =>
    invokeIpc<CreateSessionWorktreeResult>(IPC_CHANNELS.SESSION_CREATE_IN_WORKTREE, input),
  cleanupSessionWorktree: (input: { sessionId: string; force: boolean }) =>
    invokeIpc<SessionWorktreeInfo | null>(IPC_CHANNELS.SESSION_CLEANUP_WORKTREE, input),
  getSessionWorktree: (sessionId: string) =>
    invokeIpc<SessionWorktreeInfo | null>(IPC_CHANNELS.SESSION_GET_WORKTREE, { sessionId }),
  subscribeBackgroundTasks,
  listBackgroundTasks: sessionId => invokeIpc(IPC_CHANNELS.BACKGROUND_TASKS_LIST, { sessionId }),
  getBackgroundTaskTail: input => invokeIpc(IPC_CHANNELS.BACKGROUND_TASKS_TAIL, input),
  listSessionTimers: (sessionId: string) =>
    invokeIpc<SessionTimerSnapshot[]>(IPC_CHANNELS.SESSION_LIST_TIMERS, { sessionId }),
  cancelSessionTimer: (timerId: string) =>
    invokeIpc<boolean>(IPC_CHANNELS.SESSION_CANCEL_TIMER, { timerId }),
  wakeSessionNow: (timerId: string) =>
    invokeIpc<boolean>(IPC_CHANNELS.SESSION_WAKE_NOW, { timerId }),
  listScratchpadNotes: (archived: boolean) =>
    invokeIpc<ScratchpadNote[]>(IPC_CHANNELS.SCRATCHPAD_LIST, { archived }),
  saveScratchpadNote: (input: SaveScratchpadNoteInput) =>
    invokeIpc<ScratchpadNote>(IPC_CHANNELS.SCRATCHPAD_SAVE, input),
  deleteScratchpadNote: (noteId: string) =>
    invokeIpc<boolean>(IPC_CHANNELS.SCRATCHPAD_DELETE, { noteId }),
  searchMessages: (input: SearchMessagesInput) =>
    invokeIpc<SearchMessagesResult>(IPC_CHANNELS.SEARCH_MESSAGES, input),
  memoryImportPick: () => invokeIpc<Awaited<ReturnType<NonNullable<DesktopBridge['memoryImportPick']>>>>(IPC_CHANNELS.MEMORY_IMPORT_PICK),
  memoryClassifyImport: (input: { items: ReadonlyArray<{ key: string; title: string; summary: string }> }) =>
    invokeIpc<Awaited<ReturnType<NonNullable<DesktopBridge['memoryClassifyImport']>>>>(IPC_CHANNELS.MEMORY_CLASSIFY_IMPORT, input),
  forkSession: (input: { sessionId: string; atMessageId: string }) =>
    invokeIpc(IPC_CHANNELS.SESSION_FORK, input),
  sessionCompact: (input: CompactSessionInput) =>
    invokeIpc(IPC_CHANNELS.SESSION_COMPACT, input),

  // ---------------------------------------------------------- 独立代码审查（M17）
  reviewStart: (input) => invokeIpc(IPC_CHANNELS.REVIEW_START, input),
  reviewCancel: (input) => invokeIpc(IPC_CHANNELS.REVIEW_CANCEL, input),
  reviewGetReports: (input) => invokeIpc(IPC_CHANNELS.REVIEW_GET_REPORTS, input),
  reviewUpdateFindingStatus: (input) => invokeIpc(IPC_CHANNELS.REVIEW_UPDATE_FINDING_STATUS, input),
  reviewGetGitContext: (input) => invokeIpc(IPC_CHANNELS.REVIEW_GET_GIT_CONTEXT, input),
  reviewSubscribe,
  setMessageFeedback: (input: {
    sessionId: string;
    messageId: string;
    feedback: 'like' | 'dislike' | null;
  }) => invokeIpc(IPC_CHANNELS.SESSION_SET_MESSAGE_FEEDBACK, input),

  listProviderAccounts: (providerId) => invokeIpc(IPC_CHANNELS.PROVIDER_ACCOUNT_LIST, { providerId }),
  saveProviderAccount: (input) => invokeIpc(IPC_CHANNELS.PROVIDER_ACCOUNT_SAVE, input),
  setProviderAccountKey: (input) => invokeIpc(IPC_CHANNELS.PROVIDER_ACCOUNT_SET_KEY, input),
  deleteProviderAccountKey: (input) => invokeIpc(IPC_CHANNELS.PROVIDER_ACCOUNT_DELETE_KEY, input),
  deleteProviderAccount: (input) => invokeIpc(IPC_CHANNELS.PROVIDER_ACCOUNT_DELETE, input),
  resetProviderAccountCooldown: (input) => invokeIpc(IPC_CHANNELS.PROVIDER_ACCOUNT_RESET_COOLDOWN, input),
  listProviderConfigs: () => invokeIpc(IPC_CHANNELS.PROVIDER_CONFIG_LIST),
  saveProviderConfig: (input: SaveProviderConfigInput) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_CONFIG_SAVE, input),
  deleteProviderConfig: (providerId: string) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_CONFIG_DELETE, { providerId }),
  hasProviderKey: (providerId: string) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_KEY_HAS, { providerId }),
  setProviderKey: (input: SetProviderKeyInput) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_KEY_SET, input),
  deleteProviderKey: (providerId: string) =>
    invokeIpc(IPC_CHANNELS.PROVIDER_KEY_DELETE, { providerId }),

  workbenchReadFile: (input: WorkbenchReadFileInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_READ_FILE, input),
  workbenchReadFileRaw: (input: WorkbenchReadFileRawInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, input),
  workbenchPasteMarkdownImage: (input: WorkbenchPasteMarkdownImageInput) =>
    invokeIpc<string>(IPC_CHANNELS.WORKBENCH_PASTE_MARKDOWN_IMAGE, input),
  workbenchWriteFile: (input: WorkbenchWriteFileInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_WRITE_FILE, input),
  workbenchReadTree: (input: WorkbenchReadTreeInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_READ_TREE, input),
  workbenchGetDiff: (input: WorkbenchDiffInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_GET_DIFF, input),
  workbenchRestoreChange: (input: { sessionId: string; changeId: string }) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, input),
  workbenchCreateFile: (input: WorkbenchCreateFileInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_CREATE_FILE, input),
  workbenchCreateDir: (input: WorkbenchCreateDirInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_CREATE_DIR, input),
  workbenchRenamePath: (input: WorkbenchRenamePathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_RENAME_PATH, input),
  workbenchTrashPath: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_TRASH_PATH, input),
  workbenchResolveFile: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_RESOLVE_FILE, input),
  workbenchRevealInFolder: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER, input),
  workbenchOpenExternalPath: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH, input),
  workbenchReadMediaPreview: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, input),
  workbenchPreviewOffice: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_PREVIEW_OFFICE, input),
  workbenchPreviewSqlite: (input: WorkbenchSqlitePreviewInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_PREVIEW_SQLITE, input),
  workbenchListArchive: (input: WorkbenchTargetPathInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, input),
  workbenchExtractArchive: (input: WorkbenchArchiveExtractInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_EXTRACT_ARCHIVE, input),
  workbenchCompressArchive: (input: WorkbenchArchiveCompressInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_COMPRESS_ARCHIVE, input),
  workbenchServeHtmlForBrowser: (input: WorkbenchTargetPathInput & { tabId?: string }) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_SERVE_HTML_FOR_BROWSER, input),
  ...(process.platform === 'win32' ? {
    workbenchStartDrag: (input: WorkbenchStartDragInput) => invokeIpc<void>(IPC_CHANNELS.WORKBENCH_START_DRAG, input),
  } : {}),
  workbenchImportFiles: async (input: Omit<WorkbenchImportPathsInput, 'sourcePaths'>, files: File[]) => {
    const sourcePaths: string[] = [];
    const skipped: WorkbenchImportResult['skipped'] = [];
    for (const file of files) {
      const sourcePath = getPathForFile(file);
      if (sourcePath) sourcePaths.push(sourcePath);
      else skipped.push({ name: file.name, reason: t('errors.preloadDropPathUnavailable') });
    }
    const result = sourcePaths.length > 0
      ? await invokeIpc<WorkbenchImportResult>(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, { ...input, sourcePaths })
      : { imported: [], changed: false, canceled: false, partialNames: [], skipped: [], skippedCount: 0 };
    return {
      ...result,
      skipped: [...result.skipped, ...skipped].slice(0, 50),
      skippedCount: result.skippedCount + skipped.length,
    };
  },
  workbenchCancelImport: (requestId: string) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_IMPORT_CANCEL, { requestId }),
  workbenchSubscribeImportProgress: (listener: (progress: WorkbenchImportProgress) => void) => {
    const handler = (_event: IpcRendererEvent, progress: WorkbenchImportProgress) => listener(progress);
    ipcRenderer.on(IPC_CHANNELS.WORKBENCH_IMPORT_PROGRESS, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.WORKBENCH_IMPORT_PROGRESS, handler); };
  },
  workbenchPtyCreate: (input: WorkbenchPtyCreateInput) =>
    invokeIpc(IPC_CHANNELS.PTY_CREATE, input),
  workbenchPtyWrite: (ptyId: string, data: string) =>
    invokeIpc(IPC_CHANNELS.PTY_WRITE, { ptyId, data }),
  workbenchPtyResize: (ptyId: string, cols: number, rows: number) =>
    invokeIpc(IPC_CHANNELS.PTY_RESIZE, { ptyId, cols, rows }),
  workbenchPtyClose: (ptyId: string) =>
    invokeIpc(IPC_CHANNELS.PTY_CLOSE, { ptyId }),
  workbenchPtySubscribe: (
    ptyId: string,
    listener: (event: WorkbenchPtyEvent) => void,
  ) => {
    if (typeof ptyId !== 'string' || !ptyId.trim()) {
      throw new Error(t('errors.preloadPtyIdRequired'));
    }
    let set = ptyListeners.get(ptyId);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      ptyListeners.set(ptyId, set);
    }
    set.add(listener);

    if (isFirst) {
      const subId = `pty_sub_${++ptySubSeq}`;
      ptyActiveSubIds.set(ptyId, subId);
      void invokeIpc(IPC_CHANNELS.PTY_SUBSCRIBE, { ptyId, subscriptionId: subId }).catch(() => {});
    }

    return () => {
      const current = ptyListeners.get(ptyId);
      if (!current || current !== set) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        const leavingSubId = ptyActiveSubIds.get(ptyId);
        ptyActiveSubIds.delete(ptyId);
        ptyListeners.delete(ptyId);
        void invokeIpc(IPC_CHANNELS.PTY_UNSUBSCRIBE,
          leavingSubId ? { ptyId, subscriptionId: leavingSubId } : { ptyId }).catch(() => {});
      }
    };
  },
  workbenchPtyTakeoverStart: (input: { ptyId: string }) =>
    invokeIpc(IPC_CHANNELS.PTY_TAKEOVER_START, input),
  workbenchPtyTakeoverEnd: (input: { ptyId: string }) =>
    invokeIpc(IPC_CHANNELS.PTY_TAKEOVER_END, input),

  // 工作台多窗：布局只在主进程，渲染层读写同一份快照。
  workbenchLayoutGet: () => invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_GET),
  workbenchLayoutGetWindowInfo: () =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO),
  workbenchLayoutPatchMain: (patch: WorkbenchMainPatch) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_PATCH_MAIN, patch),
  workbenchLayoutAddTab: (input: WorkbenchAddTabInput) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, input),
  workbenchLayoutCloseTab: (tabId: string) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_CLOSE_TAB, { tabId }),
  workbenchLayoutSelectTab: (tabId: string, pane: WorkbenchPane) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_SELECT_TAB, { tabId, pane }),
  workbenchLayoutSetTabDirty: (tabId: string, dirty: boolean) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_DIRTY, { tabId, dirty }),
  workbenchLayoutSetTabPty: (tabId: string, ptyId: string | null) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_PTY, { tabId, ptyId }),
  workbenchLayoutSetTabFile: (input: {
    tabId: string;
    filePath: string | null;
    title?: string | null;
  }) => invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_FILE, input),
  updaterGetStatus: () => invokeIpc(IPC_CHANNELS.UPDATER_GET_STATUS),
  updaterCheck: () => invokeIpc(IPC_CHANNELS.UPDATER_CHECK),
  updaterDownload: () => invokeIpc(IPC_CHANNELS.UPDATER_DOWNLOAD),
  updaterCancelDownload: () => invokeIpc(IPC_CHANNELS.UPDATER_CANCEL_DOWNLOAD),
  updaterApply: (input?: { force?: boolean }) => invokeIpc(IPC_CHANNELS.UPDATER_APPLY, input),
  onUpdaterStatus: (listener: (status: AppUpdateStatus) => void) => {
    updaterStatusListeners.add(listener);
    return () => {
      updaterStatusListeners.delete(listener);
    };
  },
  workbenchLayoutDetachTab: (input: {
    tabId: string;
    sessionId: string;
    bounds?: WindowBounds | null;
  }) => invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, input),
  workbenchDetachConversation: (input: { sessionId: string; bounds?: WindowBounds | null }) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_CONVERSATION, input),
  workbenchLayoutReattach: (windowId: string, closeOnly?: true) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_REATTACH, { windowId, ...(closeOnly ? { closeOnly } : {}) }),
  onConversationWindowCloseRequested: (listener: (reattach: boolean) => void) => {
    const handler = (_event: IpcRendererEvent, value: unknown) => {
      if (typeof value === 'boolean') listener(value);
    };
    ipcRenderer.on(IPC_CHANNELS.WORKBENCH_CONVERSATION_CLOSE_REQUESTED, handler);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.WORKBENCH_CONVERSATION_CLOSE_REQUESTED, handler); };
  },
  workbenchLayoutFocusWindow: (windowId: string) =>
    invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_WINDOW, { windowId }),
  workbenchLayoutFocusMain: () => invokeIpc(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_MAIN),
  onDesktopSessionAction: (listener: (action: DesktopSessionAction) => void) => {
    desktopSessionListeners.add(listener);
    if (queuedDesktopSessionAction) {
      const action = queuedDesktopSessionAction;
      queuedDesktopSessionAction = null;
      listener(action);
    }
    return () => {
      desktopSessionListeners.delete(listener);
    };
  },
  onWorkbenchLayout: (listener) => {
    layoutListeners.add(listener);
    return () => {
      layoutListeners.delete(listener);
    };
  },

  // ---------------------------------------------------------- 团队（M4）
  teamCreate: (input: CreateTeamInput) => invokeIpc(IPC_CHANNELS.TEAM_CREATE, input),
  /** 历史团队列表（含已归档）：设置页回溯一次调用拿全。 */
  teamList: (input?: { includeArchived?: boolean; actorSessionId?: string }) =>
    invokeIpc(IPC_CHANNELS.TEAM_LIST, input),
  teamGetBySession: (sessionId: string) =>
    invokeIpc(IPC_CHANNELS.TEAM_GET_BY_SESSION, { sessionId }),
  teamStatus: (teamId: string) => invokeIpc(IPC_CHANNELS.TEAM_STATUS, { teamId }),
  teamAddMember: (input: TeamAddMemberInput) => invokeIpc(IPC_CHANNELS.TEAM_ADD_MEMBER, input),
  teamSetMemberModel: (input: TeamSetMemberModelInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_SET_MEMBER_MODEL, input),
  teamKillMember: (input: TeamKillMemberInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_KILL_MEMBER, input),
  /** kill 确认缝后半段：用户确认放弃未提交改动后显式清理副本（force 必填）。 */
  teamReleaseWorkspace: (input: {
    teamId: string;
    memberId: string;
    force: boolean;
    actorSessionId?: string;
  }) => invokeIpc(IPC_CHANNELS.TEAM_RELEASE_WORKSPACE, input),
  teamStopMember: (input: TeamStopMemberInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_STOP_MEMBER, input),
  teamStopAll: (teamId: string) => invokeIpc(IPC_CHANNELS.TEAM_STOP_ALL, { teamId }),
  teamResumeAll: (teamId: string) => invokeIpc(IPC_CHANNELS.TEAM_RESUME_ALL, { teamId }),
  teamSetReadonly: (input: TeamSetReadonlyInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_SET_READONLY, input),
  /** 系统成员开关（叙述者/监哨）：`role` 决定改哪一个，值落 app_state 跨重启保留。 */
  teamSetSystemMember: (input: {
    teamId: string;
    role: 'narrator' | 'monitor';
    enabled: boolean;
    actorSessionId?: string;
  }) => invokeIpc(IPC_CHANNELS.TEAM_SET_SYSTEM_MEMBER, input),
  teamDisband: (input: TeamDisbandInput) => invokeIpc(IPC_CHANNELS.TEAM_DISBAND, input),
  teamMergeBranch: (input: TeamMergeBranchInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_MERGE_BRANCH, input),
  teamPost: (input: TeamPostMessageInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_POST, { ...input, sender: input.sender ?? 'coordinator' }),
  teamRead: (input: TeamReadBoardInput) => invokeIpc(IPC_CHANNELS.TEAM_READ, input),
  teamCreateChannel: (input: { teamId: string; name: string; members?: string[] }) =>
    invokeIpc(IPC_CHANNELS.TEAM_CREATE_CHANNEL, input),
  teamListChannels: (teamId: string) =>
    invokeIpc(IPC_CHANNELS.TEAM_LIST_CHANNELS, { teamId }),
  teamGetView: (teamId: string) => invokeIpc(IPC_CHANNELS.TEAM_GET_VIEW, { teamId }),
  /** 团队成员待决审批（审批上浮）：一次拿全队，界面据此亮「有成员等你批准」。 */
  teamListPendingApprovals: (input: { teamId: string; actorSessionId?: string }) =>
    invokeIpc(IPC_CHANNELS.TEAM_LIST_PENDING_APPROVALS, input),
  teamTemplateList: (includeArchived?: boolean) =>
    invokeIpc(
      IPC_CHANNELS.TEAM_TEMPLATE_LIST,
      includeArchived !== undefined ? { includeArchived } : undefined,
    ),
  teamTemplateSave: (input: SaveTeamTemplateInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, input),
  collaborationCatalog: (input) => invokeIpc(IPC_CHANNELS.COLLABORATION_CATALOG, input),
  collaborationStart: (input) => invokeIpc(IPC_CHANNELS.COLLABORATION_START, input),
  collaborationRun: (input) => invokeIpc(IPC_CHANNELS.COLLABORATION_RUN, input),
  collaborationSetSubagentModel: (input) => invokeIpc(IPC_CHANNELS.COLLABORATION_SUBAGENT_MODEL, input),
  teamRosterDraft: (teamId, actorSessionId) =>
    invokeIpc(IPC_CHANNELS.TEAM_ROSTER_DRAFT, {
      teamId,
      ...(actorSessionId ? { actorSessionId } : {}),
    }),
  teamMemberPromoteDraft: (memberId, actorSessionId) =>
    invokeIpc(IPC_CHANNELS.TEAM_MEMBER_PROMOTE_DRAFT, {
      memberId,
      ...(actorSessionId ? { actorSessionId } : {}),
    }),
  teamMemberPromote: (input, actorSessionId) =>
    invokeIpc(IPC_CHANNELS.TEAM_MEMBER_PROMOTE, {
      ...input,
      ...(actorSessionId ? { actorSessionId } : {}),
    }),
  teamTemplateDelete: (templateId, actorSessionId) =>
    invokeIpc(IPC_CHANNELS.TEAM_TEMPLATE_DELETE, {
      templateId,
      ...(actorSessionId ? { actorSessionId } : {}),
    }),
  teamTemplateArchive: (input: ArchiveTeamTemplateInput) =>
    invokeIpc(IPC_CHANNELS.TEAM_TEMPLATE_ARCHIVE, input),
  onTeamEvent,

  // ---------------------------------------------------------- Subagents（G4）
  subagentListProfiles: (workspaceRoot?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.SUBAGENT_LIST_PROFILES,
      workspaceRoot !== undefined ? { workspaceRoot } : undefined,
    ),
  subagentSaveProfile: (input: SaveSubagentProfileInput) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_SAVE_PROFILE, input),
  subagentDeleteProfile: (input: DeleteSubagentProfileInput) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_DELETE_PROFILE, input),
  subagentListRuns: (parentSessionId: string) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_LIST_RUNS, { parentSessionId }),
  subagentStopRun: (runId: string) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_STOP_RUN, { runId }),
  subagentBuildPromoteDraft: (runId: string) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_BUILD_PROMOTE_DRAFT, { runId }),
  subagentPromoteRun: (input: SubagentPromoteDraft) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_PROMOTE_RUN, input),
  subagentMergeToTeam: (parentSessionId: string, title?: string) =>
    invokeIpc(
      IPC_CHANNELS.SUBAGENT_MERGE_TO_TEAM,
      title !== undefined ? { parentSessionId, title } : { parentSessionId },
    ),
  subagentListUsage: (parentSessionId: string) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_LIST_USAGE, { parentSessionId }),
  subagentListPendingApprovals: (parentSessionId: string) =>
    invokeIpc(IPC_CHANNELS.SUBAGENT_LIST_PENDING_APPROVALS, { parentSessionId }),
  onSubagentEvent,

  // ---------------------------------------------------------- Memory（M5）
  memoryGetStatus: (input?: { projectId?: string | null }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_GET_STATUS, input),
  memoryGetConfig: () => invokeIpc(IPC_CHANNELS.MEMORY_GET_CONFIG),
  memoryUpdateConfig: (patch: UpdateMemoryConfigInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_UPDATE_CONFIG, patch),
  memoryListProfiles: (input?: ListUserProfilesInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_LIST_PROFILES, input),
  memorySaveProfile: (input: SaveUserProfileInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_SAVE_PROFILE, input),
  memoryToggleProfile: (input: ToggleUserProfileInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_TOGGLE_PROFILE, input),
  memoryRollbackProfile: (input: RollbackUserProfileInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_ROLLBACK_PROFILE, input),
  memoryDeleteProfile: (input: { id: string }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_DELETE_PROFILE, input),
  memoryListEntries: (input?: ListMemoryEntriesInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_LIST_ENTRIES, input),
  memorySaveEntry: (input: SaveMemoryEntryInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_SAVE_ENTRY, input),
  memoryGetTurnActivity: (input: { sessionId: string }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_GET_TURN_ACTIVITY, input),
  memoryMarkTurnActivityRead: (input: { sessionId: string; turnId: string; seenSavedIds?: string[] }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_MARK_TURN_ACTIVITY_READ, input),
  memoryUpdateEntry: (input: UpdateMemoryEntryInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_UPDATE_ENTRY, input),
  memoryPreviewMaintenance: (input) => invokeIpc(IPC_CHANNELS.MEMORY_PREVIEW_MAINTENANCE, input),
  memoryApplyMaintenanceBatch: (input) => invokeIpc(IPC_CHANNELS.MEMORY_APPLY_MAINTENANCE_BATCH, input),
  memoryUndoMaintenanceBatch: (input) => invokeIpc(IPC_CHANNELS.MEMORY_UNDO_MAINTENANCE_BATCH, input),
  memoryListProjectOverrides: (input) => invokeIpc(IPC_CHANNELS.MEMORY_LIST_PROJECT_OVERRIDES, input),
  memorySetProjectOverride: (input) => invokeIpc(IPC_CHANNELS.MEMORY_SET_PROJECT_OVERRIDE, input),
  memoryClearProjectOverride: (input) => invokeIpc(IPC_CHANNELS.MEMORY_CLEAR_PROJECT_OVERRIDE, input),
  memoryPreviewRevokeMemory: (input) => invokeIpc(IPC_CHANNELS.MEMORY_PREVIEW_REVOKE_MEMORY, input),
  memoryListRestoreLinkedArtifacts: (input) => invokeIpc(IPC_CHANNELS.MEMORY_LIST_RESTORE_LINKED_ARTIFACTS, input),
  memoryRevokeEntry: (input: RevokeMemoryInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_REVOKE_ENTRY, input),
  memoryRestoreEntry: (input: RestoreMemoryInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_RESTORE_ENTRY, input),
  memoryListJournal: (input?: { projectId?: string | null; limit?: number }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_LIST_JOURNAL, input),
  memoryDistillTurn: (input: { sessionId: string; turnId?: string | null }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_DISTILL_TURN, input),
  memoryRunDream: (input?: { projectId?: string | null }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_RUN_DREAM, input),
  memoryCancelDream: () => invokeIpc(IPC_CHANNELS.MEMORY_CANCEL_DREAM),
  memoryListPromotionCandidates: (input?: { projectId?: string | null }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_LIST_PROMOTIONS, input),
  memoryPromote: (input: { memoryId: string; kind: 'skill' | 'rule' | 'hook' }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_PROMOTE, input),
  memoryDismissPromotion: (input: { memoryId: string }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_DISMISS_PROMOTION, input),
  memoryTakePromotionNotice: (input?: { projectId?: string | null }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_TAKE_PROMOTION_NOTICE, input),
  memoryListHandoffs: (input?: { projectId?: string | null; state?: HandoffState | 'all' }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_LIST_HANDOFFS, input),
  memoryCreateHandoff: (input: CreateHandoffInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_CREATE_HANDOFF, input),
  memoryPeekHandoff: (input: { id: string }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_PEEK_HANDOFF, input),
  memoryClaimHandoff: (input: ClaimHandoffInput) =>
    invokeIpc(IPC_CHANNELS.MEMORY_CLAIM_HANDOFF, input),
  memoryDismissHandoff: (input: { id: string }) =>
    invokeIpc(IPC_CHANNELS.MEMORY_DISMISS_HANDOFF, input),
  memorySubscribe,

  // ---------------------------------------------------------- Skills（M6-1）
  skillListOverview: (workspaceRoot?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.SKILL_LIST_OVERVIEW,
      workspaceRoot !== undefined ? { workspaceRoot } : undefined,
    ),
  skillReadContent: (input: { skillId: string; workspaceRoot?: string | null }) =>
    invokeIpc(IPC_CHANNELS.SKILL_READ_CONTENT, input),
  skillSave: (input: SaveSkillInput) =>
    invokeIpc(IPC_CHANNELS.SKILL_SAVE, input),
  skillDelete: (input: DeleteSkillInput) =>
    invokeIpc(IPC_CHANNELS.SKILL_DELETE, input),
  skillUpdateConfig: (patch: UpdateSkillsConfigInput & { workspaceRoot?: string | null }) =>
    invokeIpc(IPC_CHANNELS.SKILL_UPDATE_CONFIG, patch),

  // ---------------------------------------------------------- Commands（M6-2）
  commandListOverview: (workspaceRoot?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.COMMAND_LIST_OVERVIEW,
      workspaceRoot !== undefined ? { workspaceRoot } : undefined,
    ),
  commandReadContent: (input: { commandId: string; workspaceRoot?: string | null }) =>
    invokeIpc(IPC_CHANNELS.COMMAND_READ_CONTENT, input),
  commandSave: (input: SaveCommandInput) =>
    invokeIpc(IPC_CHANNELS.COMMAND_SAVE, input),
  commandDelete: (input: DeleteCommandInput) =>
    invokeIpc(IPC_CHANNELS.COMMAND_DELETE, input),
  commandUpdateConfig: (patch: UpdateCommandsConfigInput & { workspaceRoot?: string | null }) =>
    invokeIpc(IPC_CHANNELS.COMMAND_UPDATE_CONFIG, patch),
  commandResolve: (input: ResolveSlashCommandInput) =>
    invokeIpc(IPC_CHANNELS.COMMAND_RESOLVE, input),

  mcpListResources: (workspaceRoot?: string | null) =>
    invokeIpc(IPC_CHANNELS.MCP_LIST_RESOURCES, { workspaceRoot }),
  mcpListOverview: (workspaceRoot?: string | null) =>
    invokeIpc(IPC_CHANNELS.MCP_LIST_OVERVIEW, { workspaceRoot }),
  mcpPreviewConfig: (input: McpConfigInput) => invokeIpc(IPC_CHANNELS.MCP_PREVIEW_CONFIG, input),
  mcpSaveConfig: (input: McpConfigInput) => invokeIpc(IPC_CHANNELS.MCP_SAVE_CONFIG, input),
  mcpSetEnabled: (input: McpSetEnabledInput) => invokeIpc(IPC_CHANNELS.MCP_SET_ENABLED, input),
  mcpDeleteServer: (input: McpServerActionInput) => invokeIpc(IPC_CHANNELS.MCP_DELETE_SERVER, input),
  mcpSetProjectTrust: (input: McpSetTrustInput) => invokeIpc(IPC_CHANNELS.MCP_SET_PROJECT_TRUST, input),
  mcpProbe: (input: McpServerActionInput) => invokeIpc(IPC_CHANNELS.MCP_PROBE, input),

  // ---------------------------------------------------------- Hooks（M6-3）
  hookListOverview: (workspaceRoot?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.HOOK_LIST_OVERVIEW,
      workspaceRoot !== undefined ? { workspaceRoot } : undefined,
    ),
  hookSave: (input: SaveHookInput) =>
    invokeIpc(IPC_CHANNELS.HOOK_SAVE, input),
  hookDelete: (input: DeleteHookInput) =>
    invokeIpc(IPC_CHANNELS.HOOK_DELETE, input),
  hookUpdateConfig: (patch: UpdateHooksConfigInput) =>
    invokeIpc(IPC_CHANNELS.HOOK_UPDATE_CONFIG, patch),
  hookSetProjectTrust: (input: SetHookProjectTrustInput) =>
    invokeIpc(IPC_CHANNELS.HOOK_SET_TRUST, input),
  hookTest: (input: TestHookInput) =>
    invokeIpc(IPC_CHANNELS.HOOK_TEST, input),
  hookClearLogs: (workspaceRoot?: string | null) =>
    invokeIpc(
      IPC_CHANNELS.HOOK_CLEAR_LOGS,
      workspaceRoot !== undefined ? { workspaceRoot } : undefined,
    ),

  // ---------------------------------------------------------- 外部官方 CLI 协同（Wave 4 P4-B）
  externalCliScanInstalled: () => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_SCAN_INSTALLED),
  externalCliListTasks: () => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_LIST_TASKS),
  externalCliGetTaskOutput: (taskId: string) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_GET_TASK_OUTPUT, taskId),
  externalCliDispatch: (input) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_DISPATCH, input),
  externalCliStop: (taskId: string) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_STOP, taskId),
  externalCliFollowUp: (input) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_FOLLOW_UP, input),
  externalCliGetDiff: (taskId: string) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_GET_DIFF, taskId),
  externalCliApplyDiff: (input) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_APPLY_DIFF, input),
  externalCliTogglePty: (input) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_TOGGLE_PTY, input),
  externalCliWritePty: (input) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_WRITE_PTY, input),
  externalCliResizePty: (input) => invokeIpc(IPC_CHANNELS.EXTERNAL_CLI_RESIZE_PTY, input),
  onExternalCliEvent: (listener) => {
    externalCliEventListeners.add(listener);
    return () => {
      externalCliEventListeners.delete(listener);
    };
  },
  // ---------------------------------------------------------- 原生后台电脑操作（Wave 4 P4-A）
  vaultListForPage: pageId => invokeIpc(IPC_CHANNELS.VAULT_LIST_FOR_PAGE, { pageId }),
  vaultQuickFill: input => invokeIpc(IPC_CHANNELS.VAULT_QUICK_FILL, input),
  vaultGetStatus: () => invokeIpc(IPC_CHANNELS.VAULT_GET_STATUS),
  vaultListPendingRequests: sessionId => invokeIpc(IPC_CHANNELS.VAULT_LIST_PENDING_REQUESTS, { sessionId }),
  vaultRespondRequest: input => invokeIpc(IPC_CHANNELS.VAULT_RESPOND_REQUEST, input),
  vaultList: () => invokeIpc(IPC_CHANNELS.VAULT_LIST),
  vaultAddViaPrompt: () => invokeIpc(IPC_CHANNELS.VAULT_ADD_VIA_PROMPT),
  vaultReplaceViaPrompt: id => invokeIpc(IPC_CHANNELS.VAULT_REPLACE_VIA_PROMPT, { id }),
  vaultUpdateMeta: (id, patch) => invokeIpc(IPC_CHANNELS.VAULT_UPDATE_META, { id, patch }),
  vaultDelete: id => invokeIpc(IPC_CHANNELS.VAULT_DELETE, { id }),
  vaultRevokeGrants: id => invokeIpc(IPC_CHANNELS.VAULT_REVOKE_GRANTS, { id }),
  desktopAutomationGetDriverStatus: () => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_GET_DRIVER_STATUS),
  desktopAutomationInstallDriver: (options) => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_INSTALL_DRIVER, options),
  desktopAutomationCancelDriverInstall: () => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_CANCEL_DRIVER_INSTALL),
  desktopAutomationUninstallDriver: () => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_UNINSTALL_DRIVER),
  desktopAutomationSelfCheck: () => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_SELF_CHECK),
  desktopAutomationListWindows: (sessionId?: string | null) =>
    invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_LIST_WINDOWS, sessionId ? { sessionId } : undefined),
  desktopAutomationGetStatus: () => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_GET_STATUS),
  desktopAutomationAuthorizeWindow: (input) =>
    invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_AUTHORIZE_WINDOW, input),
  desktopAutomationRevokeWindow: (idOrProcessName) =>
    invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_REVOKE_WINDOW, idOrProcessName),
  desktopAutomationTakeover: (sessionId) =>
    invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_TAKEOVER, sessionId ? { sessionId } : undefined),
  desktopAutomationHandback: (options) => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_HANDBACK, options),
  desktopAutomationSetPipDetached: (detached) => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_SET_PIP_DETACHED, detached),
  onDesktopAutomationHandbackContinue: (listener) => {
    desktopHandbackContinueListeners.add(listener);
    if (queuedHandbackContinue.length > 0) {
      const pending = queuedHandbackContinue;
      queuedHandbackContinue = [];
      for (const item of pending) {
        try {
          listener(item);
        } catch {
          // 单个补投事件失败不影响其余补投
        }
      }
    }
    return () => {
      desktopHandbackContinueListeners.delete(listener);
    };
  },
  desktopAutomationEmergencyStop: () => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_EMERGENCY_STOP),
  desktopAutomationTestHotkey: (hotkey) => invokeIpc(IPC_CHANNELS.DESKTOP_AUTOMATION_TEST_HOTKEY, hotkey),
  onDesktopAutomationEvent: (listener) => {
    desktopAutomationEventListeners.add(listener);
    return () => {
      desktopAutomationEventListeners.delete(listener);
    };
  },
};

/**
 * 3.0-SWM-2：`onEventBatch` 批量订阅。
 *
 * `DesktopBridge` 契约文件不在本次写域内，这里以扩展字段挂到同一桥对象上，
 * 渲染端按能力探测使用（宿主或桥未升级时仍退回逐条 `subscribe`，不会断流）。
 */
type SessionEventBatchListener = (events: RunEvent[]) => void;
const desktopBridgeWithBatch = desktopBridge as DesktopBridge & {
  onEventBatch: (sessionId: string, listener: SessionEventBatchListener) => () => void;
};
desktopBridgeWithBatch.onEventBatch = (sessionId: string, listener: SessionEventBatchListener) => {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error(t('errors.preloadSessionIdRequired'));
  }
  let set = sessionBatchListeners.get(sessionId);
  const isFirst = !set || set.size === 0;
  if (!set) {
    set = new Set();
    sessionBatchListeners.set(sessionId, set);
  }
  set.add(listener);

  if (isFirst) {
    void ensureSessionEvents(sessionId).catch(() => {
      // 订阅注册异常在发送/查询路径可观测
    });
  }

  return () => {
    const current = sessionBatchListeners.get(sessionId);
    if (!current?.delete(listener) || current.size > 0) return;
    sessionBatchListeners.delete(sessionId);
    releaseSessionEvents(sessionId);
  };
};

function releaseSessionEvents(sessionId: string): void {
  if (sessionListeners.has(sessionId) || sessionBatchListeners.has(sessionId)) return;
  sessionSubscribeReady.delete(sessionId);
  void invokeIpc(IPC_CHANNELS.SESSION_UNSUBSCRIBE, { sessionId }).catch(() => {});
}

contextBridge.exposeInMainWorld('jiushililu', desktopBridgeWithBatch);

/**
 * 浏览器桥单独挂一个命名空间：`window.jiushililu.browser`。
 *
 * 为什么单独挂而不是并进 desktopBridge：浏览器通道只服务工作台面板，
 * 混进主桥会让 DesktopBridge 的契约面继续膨胀，也不利于后续整体替换实现。
 */
const browserBridge: BrowserBridge = {
  listPages: () => invokeIpc(BROWSER_IPC_CHANNELS.PAGE_LIST),
  createPage: (url, owner) =>
    invokeIpc<BrowserPageSummary>(BROWSER_IPC_CHANNELS.PAGE_CREATE, { url, ...owner }),
  closePage: (pageId: string) =>
    invokeIpc<void>(BROWSER_IPC_CHANNELS.PAGE_CLOSE, { pageId }),
  activatePage: (pageId: string) =>
    invokeIpc<BrowserPageSummary>(BROWSER_IPC_CHANNELS.PAGE_ACTIVATE, { pageId }),
  releasePage: (pageId: string, delayMs?: number) =>
    invokeIpc<void>(BROWSER_IPC_CHANNELS.PAGE_RELEASE, { pageId, delayMs }),
  navigate: (pageId: string, url: string) =>
    invokeIpc(BROWSER_IPC_CHANNELS.NAVIGATE, { pageId, url }),
  goBack: (pageId: string) => invokeIpc(BROWSER_IPC_CHANNELS.GO_BACK, { pageId }),
  goForward: (pageId: string) => invokeIpc(BROWSER_IPC_CHANNELS.GO_FORWARD, { pageId }),
  reload: (pageId: string) => invokeIpc(BROWSER_IPC_CHANNELS.RELOAD, { pageId }),
  reloadIgnoringCache: (pageId: string) =>
    invokeIpc(BROWSER_IPC_CHANNELS.RELOAD_IGNORING_CACHE, { pageId }),
  setZoom: (pageId: string, level: number) =>
    invokeIpc(BROWSER_IPC_CHANNELS.SET_ZOOM, { pageId, level }),
  getZoom: (pageId: string) => invokeIpc(BROWSER_IPC_CHANNELS.GET_ZOOM, { pageId }),
  clearCache: (pageId: string) => invokeIpc(BROWSER_IPC_CHANNELS.CLEAR_CACHE, { pageId }),
  clearData: (scope) => invokeIpc(BROWSER_IPC_CHANNELS.CLEAR_DATA, { scope }),
  openDevTools: (pageId) => invokeIpc(BROWSER_IPC_CHANNELS.OPEN_DEV_TOOLS, { pageId }),
  setViewport: (pageId, viewport) => invokeIpc(BROWSER_IPC_CHANNELS.SET_VIEWPORT, { pageId, viewport }),
  openExternal: (pageId: string) => invokeIpc(BROWSER_IPC_CHANNELS.OPEN_EXTERNAL, { pageId }),
  setBounds: (pageId: string, bounds: BrowserBounds) =>
    invokeIpc<void>(BROWSER_IPC_CHANNELS.SET_BOUNDS, { pageId, bounds }),
  setVisible: (pageId: string, visible: boolean) =>
    invokeIpc<void>(BROWSER_IPC_CHANNELS.SET_VISIBLE, { pageId, visible }),
  captureDraft: (pageId: string) =>
    invokeIpc<BrowserCaptureDraft>(BROWSER_IPC_CHANNELS.CAPTURE_DRAFT, { pageId }),
  commitCapture: (input: {
    pageId: string;
    captureId: string;
    crop: BrowserBounds | null;
    annotations: BrowserAnnotation[];
  }) => invokeIpc(BROWSER_IPC_CHANNELS.CAPTURE_COMMIT, input),
  discardCapture: (captureId: string) =>
    invokeIpc<void>(BROWSER_IPC_CHANNELS.CAPTURE_DISCARD, { captureId }),
  pickElement: (pageId, mode) =>
    invokeIpc(BROWSER_IPC_CHANNELS.PICK_ELEMENT, { pageId, mode }),
  cancelPickElement: (pageId: string) =>
    invokeIpc(BROWSER_IPC_CHANNELS.CANCEL_PICK_ELEMENT, { pageId }),
  setTakeover: (pageId: string, active: boolean) =>
    invokeIpc<BrowserTakeoverSummary | null>(BROWSER_IPC_CHANNELS.SET_TAKEOVER, {
      pageId,
      active,
    }),
  revokeGrants: (sessionId: string) =>
    invokeIpc<void>(BROWSER_IPC_CHANNELS.REVOKE_GRANTS, { sessionId }),
  subscribe: (listener: (event: BrowserHostEvent) => void) => {
    browserEventListeners.add(listener);
    return () => {
      browserEventListeners.delete(listener);
    };
  },
};

contextBridge.exposeInMainWorld('jiushililuBrowser', browserBridge);
