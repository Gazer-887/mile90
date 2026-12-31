import { DEFAULT_WORKBENCH_PINNED_CARDS, type WorkbenchStarterTabKind } from './workbench-window.js';
import type { VaultQuickFillListResult, VaultQuickFillInput, VaultQuickFillResult, VaultEntry, VaultPatch, VaultResult, VaultStatus, VaultCredentialRequest, RespondVaultRequestInput, RespondVaultRequestResult } from './vault.js';
import { z } from 'zod';
import type { WorkbenchTargetPathInput } from './contracts/workbench.js';
import type { DesktopSessionAction } from './desktop-session-action.js';
import type { SettingsSectionId } from './settings-sections.js';

export type HarnessUiActionEvent =
  | {
      kind: 'open_file';
      sessionId: string;
      path: string;
      line?: number;
    }
  | {
      kind: 'open_settings';
      section: SettingsSectionId;
    }
  | {
      kind: 'goal_changed';
      sessionId: string;
      action: 'set' | 'pause' | 'resume' | 'clear';
      objective: string | null;
      maxRounds?: number;
    }
  | {
      kind: 'scratchpad_changed';
      action: 'create' | 'update' | 'archive';
      noteId: string;
      title: string;
      previousArchived?: boolean;
    };
import type { ShortcutOverrides } from './shortcuts.js';
export type {
  UpdateManifest,
  UpdateManifestVerificationReason,
  UpdateManifestVerificationResult,
} from './update-manifest.js';
import { t, type Locale, type LocalePreference } from './i18n/index.js';
import type { LocalQuotaRule, UsageQuotaBridge } from './usage-analytics.js';
import type { ModelRouteGroup, ModelRouteMemberStatus, OrchestratorSettings, SetSessionOrchestratorInput } from './contracts/routing.js';
import type {
  JsllPackExportResult,
  JsllPackInspection,
  JsllPackInstallResult,
  LocalMarketOverview,
  LocalMarketSource,
  OfficialPluginCatalogItem,
  PluginConfigSnapshot,
  PluginPickFileResult,
  PluginSigningStatus,
  PluginSummary,
} from './plugin.js';
import type {
  ApprovalRequest,
  ArchiveTeamTemplateInput,
  CollaborationCatalog,
  CollaborationCatalogInput,
  CollaborationModelChoice,
  CollaborationRunInput,
  CollaborationRunResult,
  CollaborationStartInput,
  CollaborationStartResult,
  BoardMessage,
  ClaimHandoffInput,
  ClaimHandoffResult,
  CodeReviewReport,
  CommandsOverviewSnapshot,
  CompactSessionInput,
  CompactSessionResult,
  CreateHandoffInput,
  CreateTeamInput,
  DeleteCommandInput,
  DeleteHookInput,
  DeleteSkillInput,
  DeleteSubagentProfileInput,
  DreamRunResult,
  HandoffState,
  MemoryPromotionCandidate,
  MemoryPromotionResult,
  PromoteMemoryInput,
  HookEntry,
  HooksOverviewSnapshot,
  ListMemoryEntriesInput,
  ListUserProfilesInput,
  MemoryEntry,
  MemoryEvent,
  TurnMemoryActivityRecord,
  MemoryJournalEntry,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  PendingPlanTeam,
  PermissionMode,
  PersonalScheduleOverview,
  PersonalScheduleRun,
  PersonalScheduleTask,
  PickAttachmentFilesInput,
  PickAttachmentFilesResult,
  ModelProtocolAssignment,
  ProviderAccountPublic,
  SaveProviderAccountInput,
  SetProviderAccountKeyInput,
  DeleteProviderAccountInput,
  ResetProviderAccountCooldownInput,
  ProviderAuthMode,
  ProviderCustomIcon,
  ProviderFacePublic,
  ProviderProtocol,
  ProviderRequestIdentity,
  ReflectRunStatus,
  RendererBridge,
  RelaunchAppInput,
  RelaunchAppResult,
  ResolveSlashCommandInput,
  ResolveSlashCommandResult,
  ReviewFindingStatus,
  ReviewGitContext,
  ReviewProgressEvent,
  ReviewStartBridgeInput,
  RestoreMemoryInput,
  RestoreMemoryResult,
  GovernanceBridge,
  RevokeMemoryInput,
  RevokeMemoryResult,
  RollbackUserProfileInput,
  SaveCommandInput,
  SaveHookInput,
  SaveMemoryEntryInput,
  SavePastedImageInput,
  SavePastedImageResult,
  SavePersonalScheduleInput,
  SaveSkillInput,
  SaveSubagentProfileInput,
  SaveTeamTemplateInput,
  SaveUserProfileInput,
  Session,
  SessionDetail,
  SessionHandoff,
  SendMessageInput,
  SendMessageResult,
  SetHookProjectTrustInput,
  SetPendingPlanTeamInput,
  SkillDetail,
  SkillEntry,
  SkillsOverviewSnapshot,
  SlashCommandDetail,
  SlashCommandEntry,
  SubagentDefaultRelation,
  SubagentEvent,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  SubagentUsageItem,
  SubmitUserQuestionInput,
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
  TeamPostMessageInput,
  TeamReadBoardInput,
  TeamSetMemberModelInput,
  TeamSetReadonlyInput,
  TeamStatus,
  TeamStopMemberInput,
  TeamTemplate,
  TeamPendingApproval,
  TeamView,
  TestHookInput,
  McpConfigInput,
  McpServerActionInput,
  McpSetEnabledInput,
  McpSetTrustInput,
  McpConfigPreview,
  McpResourceInfo,
  McpOverviewSnapshot,
  TestHookResult,
  ToggleUserProfileInput,
  UpdateCommandsConfigInput,
  UpdateHooksConfigInput,
  UpdateMemoryConfigInput,
  UpdateMemoryEntryInput,
  UpdateSkillsConfigInput,
  UsageTotals,
  UserProfileItem,
  UserQuestionRequest,
  WorkbenchImportPathsInput,
  WorkbenchImportProgress,
  WorkbenchImportResult,
} from './contracts.js';
export type { RelaunchAppInput, RelaunchAppResult } from './contracts.js';
import { DEFAULT_USD_TO_CNY_RATE, type ModelPricingOverride, type PricingCatalogSnapshot, type PricingCatalogResult, type PricingCatalogStatus } from './model-pricing.js';
import type { ProviderNetworkSettings } from './contracts/provider.js';
import type {
  WorkbenchAddTabInput,
  WorkbenchFileRename,
  WorkbenchLayoutSnapshot,
  WorkbenchMainPatch,
  WorkbenchPane,
  WorkbenchStartDragInput,
  WorkbenchWindowInfo,
  WindowBounds,
} from './workbench-window.js';

export type DataDirSource =
  | 'env'
  | 'local-config'
  | 'platform-default'
  | 'test-isolated';

export type DesktopShellId = 'powershell' | 'git-bash';

export interface DesktopShellDetail {
  id: DesktopShellId;
  label: string;
  isDefault: boolean;
  available: true;
  isolated: false;
  privilegeNote: string;
}

export interface CommandExecutionAvailability {
  available: boolean;
  isolated: boolean;
  reason: string;
  capabilities: {
    processTreeTermination: boolean;
    blocksCrossDriveFs: boolean;
    blocksNetwork: boolean;
  };
}

export interface DesktopAppInfo {
  name: string;
  systemLocale?: string;
  effectiveLocale?: Locale;
  version: string;
  dataDir: string;
  dataDirSource: DataDirSource;
  defaultWorkspace: string;
  defaultWorkspaceDir: string;
  isTestMode: boolean;
  shells: DesktopShellDetail[];
  versions: {
    app: string;
    node: string;
    electron: string | null;
    chrome: string | null;
    v8: string;
  };
  commandAvailability: CommandExecutionAvailability;
  credentialBoundaryNote: string;
  nativeWorkbenchDragAvailable?: boolean;
  openAtLoginSupported?: boolean;
}

export interface PickDirectoryInput {
  title?: string;
  defaultPath?: string;
}

export interface PickDirectoryResult {
  canceled: boolean;
  path: string | null;
  error?: string | null;
}

export type ThemeMode = 'light' | 'dark' | 'system';

export type CustomSurfaceStyle = 'solid' | 'frosted';

/** 历史风格包兼容类型：'graphite' / 'warm-clay' 已废弃，读取和保存时平滑降级为 'neutral'。 */
export type AppearancePackId = 'neutral' | 'graphite' | 'warm-clay';

export type WallpaperPaletteVariant = 'neutral' | 'balanced' | 'vibrant';

export interface CustomThemeConfig {
  enabled: boolean;
  packId: AppearancePackId;
  accentColor: string;
  surfaceColor: string | null;
  foregroundColor: string | null;
  wallpaperAccentColor?: string | null;
  wallpaperSurfaceColor?: string | null;
  lightSurfaceColor?: string | null;
  darkSurfaceColor?: string | null;
  lightForegroundColor?: string | null;
  darkForegroundColor?: string | null;
  backgroundImageUrl: string | null;
  /**
   * 视频壁纸：只存宿主登记的本地文件令牌（不是路径、不是 data URL）。
   * 渲染层用 `jiushililu-wallpaper://video/<token>` 取流，路径留在主进程。
   */
  backgroundVideoToken: string | null;
  wallpaperPositionX: number;
  wallpaperPositionY: number;
  wallpaperZoom: number;
  autoThemeFromWallpaper: boolean;
  wallpaperVariant: WallpaperPaletteVariant;
  overlayOpacity: number;
  blurPx: number;
  saturation: number;
  surfaceOpacity: number;
  surfaceStyle: CustomSurfaceStyle;
}

export type ReasoningSliderEffect = 'huaxin' | 'stars' | 'petals' | 'aurora' | 'minimal';

export type StepDisplayLevel = 'concise' | 'standard' | 'detailed' | 'expanded';
export type StepAutoCollapse = 'on-complete' | 'manual';
export type CollapsedReplyRetention = 'conclusions' | 'final-only';

export function resolveStepDisplayLevel(raw: unknown): StepDisplayLevel {
  return raw === 'concise' || raw === 'detailed' || raw === 'expanded' ? raw : 'standard';
}

export function resolveStepAutoCollapse(level: StepDisplayLevel, raw: unknown): StepAutoCollapse {
  if (raw === 'manual' || raw === 'on-complete') return raw;
  return level === 'expanded' ? 'manual' : 'on-complete';
}

export function resolveCollapsedReplyRetention(raw: unknown): CollapsedReplyRetention {
  return raw === 'final-only' ? raw : 'conclusions';
}

export type OutputMotionPreset = 'balanced' | 'status-only' | 'minimal' | 'custom';
export type OutputMotionSettings = {
  preset: OutputMotionPreset;
  bubbleEnter: 'grow' | 'none';
  waitingIndicator: 'shimmer' | 'dot' | 'none';
  streamTextFade: 'soft' | 'none';
  artifactReady: 'glow' | 'none';
};

export const OUTPUT_MOTION_PRESETS = {
  balanced: { preset: 'balanced', bubbleEnter: 'grow', waitingIndicator: 'shimmer', streamTextFade: 'soft', artifactReady: 'glow' },
  'status-only': { preset: 'status-only', bubbleEnter: 'none', waitingIndicator: 'shimmer', streamTextFade: 'none', artifactReady: 'none' },
  minimal: { preset: 'minimal', bubbleEnter: 'none', waitingIndicator: 'none', streamTextFade: 'none', artifactReady: 'none' },
} as const satisfies Record<Exclude<OutputMotionPreset, 'custom'>, OutputMotionSettings>;

export const DEFAULT_OUTPUT_MOTION: OutputMotionSettings = OUTPUT_MOTION_PRESETS.balanced;

export function deriveOutputMotionPreset(fields: Omit<OutputMotionSettings, 'preset'>): OutputMotionPreset {
  return Object.values(OUTPUT_MOTION_PRESETS).find((p) =>
    p.bubbleEnter === fields.bubbleEnter && p.waitingIndicator === fields.waitingIndicator &&
    p.streamTextFade === fields.streamTextFade && p.artifactReady === fields.artifactReady,
  )?.preset ?? 'custom';
}

export function resolveOutputMotion(raw: unknown): OutputMotionSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_OUTPUT_MOTION };
  const item = raw as Partial<OutputMotionSettings>;
  const preset = item.preset;
  if (preset !== undefined && preset !== 'custom' && preset !== 'balanced' &&
      preset !== 'minimal' && preset !== 'status-only') return { ...DEFAULT_OUTPUT_MOTION };
  const base = preset && preset !== 'custom' ? OUTPUT_MOTION_PRESETS[preset] : DEFAULT_OUTPUT_MOTION;
  const fields = {
    bubbleEnter: item.bubbleEnter === 'none' || item.bubbleEnter === 'grow' ? item.bubbleEnter : base.bubbleEnter,
    waitingIndicator: item.waitingIndicator === 'shimmer' || item.waitingIndicator === 'dot' ||
      item.waitingIndicator === 'none' ? item.waitingIndicator : base.waitingIndicator,
    streamTextFade: item.streamTextFade === 'soft' || item.streamTextFade === 'none' ? item.streamTextFade : base.streamTextFade,
    artifactReady: item.artifactReady === 'glow' || item.artifactReady === 'none' ? item.artifactReady : base.artifactReady,
  };
  return { preset: deriveOutputMotionPreset(fields), ...fields };
}

export function outputMotionEqual(a?: Partial<OutputMotionSettings>, b?: Partial<OutputMotionSettings>): boolean {
  const left = resolveOutputMotion(a);
  const right = resolveOutputMotion(b);
  return left.preset === right.preset && left.bubbleEnter === right.bubbleEnter &&
    left.waitingIndicator === right.waitingIndicator && left.streamTextFade === right.streamTextFade &&
    left.artifactReady === right.artifactReady;
}

/** 运行态文案风格（3.0-R1-3）：lively = 花信书卷轻俏皮话；minimal = 只留阶段名。 */
export type WorkingStatusStyle = 'lively' | 'minimal';

export type AppUpdateState =
  | 'idle'
  | 'unconfigured'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'cancelled'
  | 'installing'
  | 'restart-required'
  | 'error';

export interface AppUpdateStatus {
  state: AppUpdateState;
  currentVersion: string;
  availableVersion: string | null;
  releaseNotes: string | null;
  downloadProgress: number | null;
  installerPath: string | null;
  sha256: string | null;
  feedUrl: string | null;
  lastCheckedAt: string | null;
  message: string | null;
  /** 通过验签且适用于当前设备的清单签发者 keyId。 */
  signerKeyId?: string | null;
  /** 更新清单验签状态；旧宿主不返回该字段。 */
  verificationState?: 'verified' | 'untrusted' | 'invalid' | null;
  /** 当前是否允许取消下载。 */
  canCancelDownload?: boolean;
  /** 安装交接状态；旧宿主不返回该字段。 */
  installState?: 'none' | 'pending' | 'interrupted' | 'completed';
}

export interface AppUpdateApplyResult {
  started: boolean;
  blockedReason: 'busy' | 'not-downloaded' | 'unconfigured' | 'cancelled' | 'installing' | 'launch-failed' | null;
  activeTaskCount: number;
  message: string;
}

export interface UsageStatsDailyPoint {
  date: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  calls: number;
}

export interface UsageStatsModelSeriesPoint {
  date: string;
  totalTokens: number;
}

export interface UsageStatsModelSeries {
  key: string;
  providerId: string;
  modelId: string;
  totalTokens: number;
  points: UsageStatsModelSeriesPoint[];
}

export interface UsageStatsModelBreakdown {
  key: string;
  providerId: string;
  modelId: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  calls: number;
  share: number;
}

export interface UsageStatsOverview {
  generatedAt: string;
  rangeDays: 7 | 30;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalCalls: number;
  unattachedSessionCalls: number;
  unattachedSessionTokens: number;
  peakDailyTokens: number;
  peakDailyDate: string | null;
  longestChatDurationMs: number;
  currentStreakDays: number;
  longestStreakDays: number;
  heatmapDays: UsageStatsDailyPoint[];
  trendDates: string[];
  trendSeries: UsageStatsModelSeries[];
  models: UsageStatsModelBreakdown[];
}

export type * from './usage-analytics.js';

export interface ProjectSessionCounts {
  projectId: string;
  activeCount: number;
  archivedCount: number;
  deletedCount: number;
  lastActivityAt: string | null;
}

export interface DataDirMigrationPreview {
  currentDataDir: string;
  currentSource: DataDirSource;
  targetDataDir: string;
  localConfigPath: string;
  canMigrate: boolean;
  /** `--data-dir` 或环境变量覆盖时为 true，此时禁止改写全局 local-config.json（P1-17）。 */
  isOverridden?: boolean;
  overrideReason?: string | null;
  blockedReasons: string[];
  warnings: string[];
  activeTaskCount: number;
  fileCount: number;
  totalBytes: number;
}

export interface DataDirMigrationResult {
  migrated: boolean;
  previousDataDir: string;
  targetDataDir: string;
  localConfigPath: string;
  copiedFileCount: number;
  copiedBytes: number;
  dbSha256: string | null;
  dbVerified: boolean;
  needsRestart: boolean;
  warnings: string[];
  message: string;
}

export type AppProxySettings = {
  proxyBypassRules?: string;
  directCnModels?: boolean;
  syncToTerminal?: boolean;
  allowTunFakeIp?: boolean;
  providerOverrides?: Record<string, ProviderNetworkSettings & {
    faces?: Partial<Record<ProviderProtocol, ProviderNetworkSettings>>;
  }>;
} & ({ mode: 'system' | 'direct' } | { mode: 'custom'; url: string });

export function mergeAppProxySettings(current: AppProxySettings, next: AppProxySettings): AppProxySettings {
  const { proxyBypassRules, directCnModels, syncToTerminal, allowTunFakeIp, providerOverrides } = current;
  return {
    ...(proxyBypassRules !== undefined && { proxyBypassRules }),
    ...(directCnModels !== undefined && { directCnModels }),
    ...(syncToTerminal !== undefined && { syncToTerminal }),
    ...(allowTunFakeIp !== undefined && { allowTunFakeIp }),
    ...(providerOverrides !== undefined && { providerOverrides }),
    ...next,
  };
}

export interface ProxyStatus {
  configuredMode: AppProxySettings['mode'];
  effectiveMode: AppProxySettings['mode'];
}

export interface ProxyConnectionResult {
  ok: boolean;
  latencyMs: number | null;
  message: string;
}

export function isValidAppProxyUrl(value: string): boolean {
  const endpoint = /^(?:https?|socks[45]):\/\/(?:\[[\da-f:.]+\]|[\p{L}\d._-]+)(?::(\d{1,5}))?\/?$/iu.exec(value);
  return endpoint !== null && (endpoint[1] === undefined || Number(endpoint[1]) > 0) && URL.canParse(value);
}

export const appProxyUrlSchema = z.string().trim().max(2048).refine(isValidAppProxyUrl, {
  error: () => t('settings.validationProxy'),
});
const providerNetworkSchema = z.object({
  networkMode: z.enum(['global', 'direct', 'custom']).optional(),
  proxyUrl: appProxyUrlSchema.nullable().optional(),
}).strict();
export const appProxyProviderOverridesSchema = z.record(z.string().min(1).max(128), providerNetworkSchema.extend({
  faces: z.partialRecord(z.enum(['openai-compatible', 'openai-responses', 'anthropic', 'gemini']), providerNetworkSchema).optional(),
}));

export const DEVELOPMENT_TOOLCHAINS = ['conda', 'nvm', 'pyenv', 'uv'] as const;
export type DevelopmentEnvironmentSettings = { enabled: boolean } & Record<typeof DEVELOPMENT_TOOLCHAINS[number], boolean>;

export interface AutoCompactSettings {
  enabled: boolean;
  thresholdRatio: number;
  softTokenCap: number | null;
  prune: boolean;
  background: boolean;
}

export const DEFAULT_AUTO_COMPACT: AutoCompactSettings = {
  enabled: true,
  thresholdRatio: 0.8,
  softTokenCap: null,
  prune: true,
  background: true,
};

export type BrowserSearchEngine = 'bing' | 'google' | 'baidu' | 'duckduckgo' | 'custom';

export interface BrowserSettings {
  externalLinkBehavior: 'builtin' | 'system';
  htmlFileClickPreview: boolean;
  searchEngine: BrowserSearchEngine;
  customSearchUrl: string;
  downloadDir: string | null;
  sessionPersistence: 'persist' | 'ephemeral';
  allowlistDomains: string[];
  blocklistDomains: string[];
  allowLocalhostSelfSigned: boolean;
}

export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = {
  externalLinkBehavior: 'builtin',
  htmlFileClickPreview: true,
  searchEngine: 'bing',
  customSearchUrl: '',
  downloadDir: null,
  sessionPersistence: 'persist',
  allowlistDomains: [],
  blocklistDomains: [],
  allowLocalhostSelfSigned: false,
};

export interface DesktopAutomationAllowedWindow {
  id: string;
  processName: string;
  title: string;
  className?: string;
  scope: 'session' | 'persistent';
  grantedAt: string;
}

export interface DesktopAutomationSettings {
  enabled: boolean;
  allowedWindows: DesktopAutomationAllowedWindow[];
  customBlockedApps: string[];
  pipAutoOpen: boolean;
  pipHighlightControls: boolean;
  pipFps: 5 | 10 | 15;
  emergencyHotkey: string;
  nonUiaFallback: 'pause' | 'prompt';
}

export const DEFAULT_DESKTOP_AUTOMATION_SETTINGS: DesktopAutomationSettings = {
  enabled: false,
  allowedWindows: [],
  customBlockedApps: [],
  pipAutoOpen: true,
  pipHighlightControls: true,
  pipFps: 10,
  emergencyHotkey: 'CommandOrControl+Alt+X',
  nonUiaFallback: 'pause',
};

export type DesktopAutomationDriverState = 'ready_managed' | 'ready_detected' | 'missing' | 'installing' | 'invalid' | 'unsupported';
export type DesktopAutomationDriverSource = 'managed' | 'external';

export interface DesktopAutomationDriverInstallProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface DesktopAutomationDriverStatus {
  state: DesktopAutomationDriverState;
  source: DesktopAutomationDriverSource | null;
  executablePath: string | null;
  version: string | null;
  signatureValid: boolean | null;
  telemetryDisabled: boolean | null;
  error: string | null;
  progress?: DesktopAutomationDriverInstallProgress;
}

export interface DesktopAutomationSelfCheckResult {
  engine?: 'cua-driver';
  driverSource?: DesktopAutomationDriverSource | null;
  signatureValid?: boolean | null;
  telemetryDisabled?: boolean | null;
  available: boolean;
  runtimeVersion: string | null;
  executablePath: string | null;
  pid?: number;
  error?: string | null;
}

export interface DesktopAutomationWindowInfo {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
  className?: string;
  bounds: { x: number; y: number; width: number; height: number };
  isMinimized: boolean;
  allowed: boolean;
  blocked: boolean;
  blockReason?: string | null;
}

export type DesktopAutomationPausedReason =
  | 'takeover'
  | 'emergency_stop'
  | 'non_uia'
  | 'background_unavailable'
  | 'foreground_unavailable';

export interface DesktopAutomationHandbackContinueEvent {
  token: string;
  sessionId: string;
  targetTitle: string | null;
  processName: string | null;
}

export interface DesktopAutomationRunState {
  sessionId?: string | null;
  pausedReason?: DesktopAutomationPausedReason | null;
  pipDetached?: boolean;
  driverStatus?: DesktopAutomationDriverStatus | null;
  active: boolean;
  paused: boolean;
  targetHwnd: string | null;
  targetTitle: string | null;
  processName: string | null;
  currentAction: string | null;
  hotkey: string;
  nonUiaNeedTakeover?: boolean;
  frameDataUrl?: string | null;
  frameSize?: { width: number; height: number } | null;
  observedFps?: number | null;
  highlightBounds?: { x: number; y: number; width: number; height: number } | null;
  authorizedWindows?: DesktopAutomationAllowedWindow[];
  updatedAt: string;
}

export type ExternalCliRolePreset = 'reviewer' | 'builder' | 'researcher' | 'custom';

export interface ExternalCliAgentProfile {
  id: string;
  name: string;
  executable: string;
  presetId?: string | null;
  rolePreset?: ExternalCliRolePreset;
  notes?: string;
  extraArgs: string[];
  supportsResume: boolean;
  envAllowlist: string[];
  enabled: boolean;
  detected?: boolean;
}

export interface ExternalCliSettings {
  enabled: boolean;
  defaultMode: 'read_only' | 'worktree';
  maxConcurrentTasks: number;
  outboundRedaction: boolean;
  stripHostCredentials: boolean;
  profiles: ExternalCliAgentProfile[];
}

export const DEFAULT_EXTERNAL_CLI_SETTINGS: ExternalCliSettings = {
  enabled: true,
  defaultMode: 'read_only',
  maxConcurrentTasks: 3,
  outboundRedaction: true,
  stripHostCredentials: true,
  profiles: [],
};

export interface ExternalCliScanItem {
  id: string;
  name: string;
  executable: string;
  resolvedPath: string | null;
  detected: boolean;
  official: boolean;
}

export interface ExternalCliDispatchInput {
  profileId: string;
  prompt: string;
  mode?: 'read_only' | 'worktree';
  delivery?: 'worker' | 'handoff';
  workspaceRoot?: string | null;
  sessionId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
}

export interface ExternalCliTaskSummary {
  taskId: string;
  profileId: string;
  name: string;
  rolePreset?: ExternalCliRolePreset;
  mode: 'read_only' | 'worktree';
  delivery: 'worker' | 'handoff';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: string;
  finishedAt?: string | null;
  durationMs: number;
  worktreePath?: string | null;
  branchName?: string | null;
  sessionId?: string | null;
  readOnlyEnforcement?: 'cli_flag' | 'prompt_only' | 'unconstrained_pty' | null;
  externalSessionId?: string | null;
  supportsResume: boolean;
  ptyId?: string | null;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | null;
  lastLine?: string | null;
  error?: string | null;
  changedFilesCount?: number;
}

export interface ExternalCliStreamEntry {
  id: string;
  ts: string;
  stream: 'stdout' | 'stderr' | 'system' | 'diff';
  text: string;
}

export interface ExternalCliDiffSnapshot {
  taskId: string;
  snapshotId?: string;
  worktreePath: string | null;
  files: Array<{ path: string; oldPath?: string; status: string; additions: number; deletions: number }>;
  diffText: string;
  truncated: boolean;
}

export type SessionOpenMode = 'tabs' | 'single';

export interface AppSettings {
  workbenchPinnedCards?: WorkbenchStarterTabKind[];
  sessionOpenMode?: SessionOpenMode;
  stepDisplayLevel?: StepDisplayLevel;
  stepAutoCollapse?: StepAutoCollapse;
  collapsedReplyRetention?: CollapsedReplyRetention;
  modelRouteGroups: ModelRouteGroup[];
  orchestrator: OrchestratorSettings;
  autoCompact: AutoCompactSettings;
  compressionModelOverride: { providerId: string; modelId: string } | null;
  persistentShell: boolean;
  commandSandboxMode: 'workspace' | 'direct';
  developmentEnvironment: DevelopmentEnvironmentSettings;
  proxy: AppProxySettings;
  openAtLogin: boolean;
  scheduleKeepAwake: boolean;
  showHardwareStatusBar: boolean;
  locale: LocalePreference;
  /**
   * 新手首程是否已完成（E-14）。缺省 false = 还没走过。
   *
   * 只有「真的什么都没配过的新装」才会被弹一次；老用户由 `decideOnboarding`
   * 的其余条件挡住，这个字段只是其中一条。
   */
  onboardingCompleted?: boolean;
  /** 用户在设置里主动要求重看首程（显式重开入口）。 */
  onboardingReopened?: boolean;
  theme: ThemeMode;
  fontSize: number;
  fontFamily: string | null;
  monoFontFamily: string | null;
  reducedMotion: boolean;
  /** 全局快捷键自定义覆盖；null 表示显式禁用，空对象恢复全部默认键位。 */
  shortcutOverrides: ShortcutOverrides;
  /** 推理档位滑条的动效主题（只作用于该滑条，不外溢到其它界面）。 */
  reasoningSliderEffect: ReasoningSliderEffect;
  /** 运行态文案风格：缺省 lively；minimal 时活跃前沿完全静止、不轮换俏皮话。 */
  workingStatusStyle?: WorkingStatusStyle;
  outputMotion?: Partial<OutputMotionSettings>;
  /** 独立强调色；null = 跟随基底主题。与自定义外观（壁纸/承载面/材质）解耦。 */
  accentColor: string | null;
  /** 新会话默认权限档位（默认 'full' 极速模式；可在设置页「行为与工具」调整）。 */
  defaultPermissionMode: PermissionMode;
  /** 新建会话时是否优先沿用上次手动切换的权限档位（默认 false，按 defaultPermissionMode 起步）。 */
  rememberPermissionMode: boolean;
  /** 最近一次用户在主会话选择的权限档位（仅在 rememberPermissionMode=true 时作为新会话起点）。 */
  lastPermissionMode: PermissionMode | null;
  defaultProviderId: string | null;
  defaultModelId: string | null;
  defaultReasoningEffort: string | null;
  defaultShell: DesktopShellId;
  approvalTimeoutMs: number | null;
  /** 模型联网默认自动允许（关闭后每次询问，配合 networkAllowedProviders 细粒度放行）。 */
  networkAutoApprove: boolean;
  /** 已持久允许外部联网的供应商（关闭自动允许后生效；按供应商+端点绑定，可撤销）。 */
  networkAllowedProviders: string[];
  /**
   * 智能审批单独指定的模型；null = 跟随主会话模型（默认口径）。
   * 当前审批仍走规则链，模型判官尚未接入——本字段只承载配置意图，不改变执行行为。
   */
  approvalModelOverride: { providerId: string; modelId: string } | null;
  /** M4：工具能力开关（键为能力 id：read/write/delete/command/plan/ask/browser/team）；缺省/缺失 id 一律视为启用。 */
  toolCapabilities: Record<string, boolean>;
  /** M4：额外可访问目录（绝对路径）；语义为会话级放行——宿主按会话传给路径守卫，不是全局抹边界。 */
  extraRoots: string[];
  /**
   * 权限体系 V2：永久放行目录。
   *
   * `extraRoots` 本批起**自动按 `'ro'` 归并**进这里（绝不静默升 `'rw'`）。
   * 命中 `'ro'` 只放行读/搜索；写/删改走四钮审批卡（可当场升级为永久 `rw`）。
   * 宿主 `updateSettings` 会对每一条重跑 `isProhibitedGrantRoot`，盘符根 / 用户主目录根 /
   * L0 / L1 一律拒绝入库。
   */
  permanentExternalRoots: { path: string; access: 'ro' | 'rw' }[];
  /** 权限体系 V2：用户自定义高敏路径（命中即 L1，全 4 档必弹窗、永不进永久白名单）。 */
  sensitivePaths: string[];
  /** 权限体系 V2：用户自定义禁止访问路径（命中即 L0，硬拒绝、不弹窗）。 */
  deniedPaths: string[];
  /** 权限体系 V2：严格外部读取审批（开启后 L2 读取不再直通，回到四钮审批卡）。 */
  strictExternalReadApproval: boolean;
  /** M4：智能审批尺度（与 ExecutionGate 构造口径同形；1–64 MiB / 1–200 次夹取）。
   *  这是「自动编辑」的放大上限，不是免审批阈值——ask 档仍逐次问，full 档才自动。 */
  smartApprovalTuning: { maxFileMiB: number; maxEditsPerTurn: number };
  /** G4：2 级持久化子智能体与 3 级团队的默认形态关系（默认 'independent' 独立专员）。 */
  subagentDefaultRelation: SubagentDefaultRelation;
  /** 消息流内联待办卡片开关（默认 true）。 */
  showTodoCardInTimeline: boolean;
  /** Analytics privacy mask; default false keeps raw model ids visible. */
  privacyMaskEnabled: boolean;
  /** Physical usage retention; null keeps records indefinitely. */
  usageRetentionDays: 30 | 90 | 365 | null;
  /** Monthly spend budget shown in analytics; amount null = not configured. */
  usageMonthlyBudget: { amount: number | null; currency: 'USD' | 'CNY' };
  usdToCnyRate?: number;
  /** User-defined local quota rules evaluated against recorded usage. */
  localQuotaRules: LocalQuotaRule[];
  /** 窗口不在前台时，轮次完成 / 出错、等待审批、模型提问发系统通知（默认 true，M6-5）。 */
  desktopNotifications: boolean;
  /** 系统通知是否带提示音（默认 true；关掉即静音通知）。 */
  desktopNotificationSound: boolean;
  /** 未选择特定项目时使用的默认工作区目录；null = 跟随 dataDir 下的默认 workspace。 */
  defaultWorkspaceDir?: string | null;
  /** 点击窗口关闭按钮或快捷键时隐藏到系统托盘（Windows 默认开启，--test-mode 自动绕过）。 */
  closeToTray?: boolean;
  /** 检测到新版本时自动开始下载（安装重启前若仍有运行中任务强制二次确认）。 */
  autoDownloadUpdate?: boolean;
  /** 可选上游发布源（latest.json 地址）；null = 未配置发布源（待 M8 接入）。 */
  updateFeedUrl?: string | null;
  browser?: BrowserSettings;
  desktopAutomation?: DesktopAutomationSettings;
  externalCli?: ExternalCliSettings;
  customTheme: CustomThemeConfig;
  updatedAt: string | null;
  maxToolSteps?: number;
  goalMaxRounds?: number;
  /** 打开浏览器或本地 HTML 预览时是否自动展开右侧工作台（默认 true）。 */
  autoOpenWorkbenchOnPreview?: boolean;
}

export type AppSettingsPatch = Partial<
  Omit<AppSettings, 'customTheme' | 'updatedAt' | 'autoCompact' | 'browser' | 'desktopAutomation' | 'externalCli'>
> & {
  autoCompact?: Partial<AutoCompactSettings>;
  browser?: Partial<BrowserSettings>;
  desktopAutomation?: Partial<DesktopAutomationSettings>;
  externalCli?: Partial<ExternalCliSettings>;
  customTheme?: Partial<CustomThemeConfig>;
};

export interface ModelMetadata {
  providerId: string;
  modelId: string;
  displayName: string;
  contextWindowTokens: number | null;
  reasoningEfforts: string[] | null;
  defaultReasoningEffort: string | null;
  supportsStreaming: boolean;
  supportsReasoning: boolean | null;
  supportsToolCalling: boolean | null;
  /**
   * 模型声明支持的输入模态（来自 /models 的 modalities.input 或 architecture.input_modalities）。
   * null = 端点未声明，界面按「未知」处理（允许发图但提示，不伪造能力）。
   */
  inputModalities?: string[] | null;
  notes?: string | null;
  pricing?: {
    currency: string;
    inputPerMillion: number | null;
    cacheHitInputPerMillion: number | null;
    outputPerMillion: number | null;
    sourceNote: string | null;
  } | null;
}

export interface TestProviderConnectionInput {
  providerId: string;
  customHeaders?: Record<string, string>;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  modelId?: string;
  authMode?: ProviderAuthMode | null;
  requestIdentity?: ProviderRequestIdentity | null;
  modelsUrl?: string;
  /** 未保存草稿的临时 API Key（不落盘、不写入凭证库）。 */
  apiKey?: string;
  /** 草稿的多协议面列表：传入时逐面拉取并合并去重，单面失败不阻塞其他面。 */
  faces?: ProviderFacePublic[];
  /** 是否把拉取到的模型写入持久化缓存（默认 true；未保存新建草稿传 false）。 */
  persistCache?: boolean;
}

export interface ProviderProbeFace {
  protocol: ProviderProtocol;
  baseUrl: string;
  modelsUrl?: string | null;
  authMode?: ProviderAuthMode | null;
  pathMode?: 'versioned' | 'as-is' | null;
}

export type ProbeFaceConfidence =
  | 'verified'
  | 'route-hint'
  | 'auth-or-permission'
  | 'rate-limited'
  | 'absent'
  | 'error';

export interface ProbeProviderProtocolsInput {
  providerId?: string;
  /** 未保存的新建场景：直接给地址与 Key。 */
  baseUrl?: string;
  modelsUrl?: string | null;
  authMode?: ProviderAuthMode | null;
  requestIdentity?: ProviderRequestIdentity | null;
  apiKey?: string;
  modelId?: string;
  trialModelId?: string;
  customHeaders?: Record<string, string>;
  /** 预设 id：用预设已核实的面模板做候选。 */
  presetId?: string | null;
  /** 草稿当前已配置的逐面参数：探测优先尊重用户修改过的面地址与认证方式。 */
  faces?: ProviderFacePublic[];
}

export interface ProbeProviderProtocolsResult {
  ok: boolean;
  message: string;
  faces: Array<
    ProviderProbeFace & {
      state: 'available' | 'auth-failed' | 'absent' | 'error';
      httpStatus: number | null;
      message: string;
      /** 脱敏后的实际请求端点（便于核对路径拼接）。 */
      endpoint?: string;
      /** 本次探测实际发送的认证头方式。 */
      authModeUsed?: ProviderAuthMode;
      /** 细粒度置信度：区分真实模型成功、占位路由线索、401/403 鉴权/套餐拒绝与限流。 */
      confidence?: ProbeFaceConfidence;
    }
  >;
}

export type TestProviderConnectionStatus =
  | 'connected'
  | 'denied'
  | 'failed'
  | 'unsupported';

export interface TestProviderConnectionResult {
  ok: boolean;
  status: TestProviderConnectionStatus;
  providerId: string;
  modelId: string | null;
  message: string;
  latencyMs: number | null;
  checkedAt: string;
  models?: ModelMetadata[];
}

export type { ModelPricingOverride } from './model-pricing.js';

export interface ProviderModelVerifyItem {
  modelId: string;
  protocol: ProviderProtocol;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  errorMessage?: string;
}

export interface VerifyProviderModelsInput {
  providerId?: string;
  draft?: ProviderFacePublic & {
    apiKey?: string;
    customHeaders?: Record<string, string>;
    requestIdentity?: ProviderRequestIdentity | null;
    faces?: ProviderFacePublic[];
    modelProtocols?: Record<string, ModelProtocolAssignment>;
  };
  modelIds: string[];
}

export interface VerifyProviderModelsResult {
  results: ProviderModelVerifyItem[];
}

export interface FetchProviderFaviconInput {
  baseUrl: string;
}

export type FetchProviderFaviconResult =
  | { ok: true; icon: ProviderCustomIcon }
  | { ok: false; error: string };

export interface SaveModelPricingInput {
  providerId: string;
  modelId: string;
  override: ModelPricingOverride | null;
}

export interface ListModelPricingResult {
  catalogSnapshot?: PricingCatalogSnapshot | null;
  overrides: Record<string, ModelPricingOverride>;
}

export interface DesktopSendMessageInput extends SendMessageInput {
  reasoningEffort?: string | null;
}

export interface EcosystemDoctorCheck {
  id: string;
  category: 'models' | 'mcp' | 'hooks' | 'extensions' | 'permissions' | 'environment';
  title: string;
  status: 'ok' | 'warn' | 'error';
  summary: string;
  detail?: string;
  fixAction?: { label: string; targetSettingsSection?: string };
}

export interface EcosystemDoctorReport {
  checks: EcosystemDoctorCheck[];
}

export interface HardwareSnapshot {
  cpuPercent: number | null;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  gpu: {
    name: string | null;
    utilizationPercent: number | null;
    vramUsedBytes: number | null;
    vramTotalBytes: number | null;
    source: 'dxgi-pdh' | 'registry-pdh' | 'unavailable';
  } | null;
  pollingActive: boolean;
  sampleSeq: number;
  sampledAt: string;
}

export interface RetryCommandDirectInput {
  sessionId: string;
  messageId: string;
}

export interface RetryCommandDirectResult {
  ok: boolean;
  output: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  sandboxed: boolean;
  sandboxMode: 'direct' | null;
}

export interface DesktopBridge extends RendererBridge, UsageQuotaBridge, GovernanceBridge {
  listProviderAccounts(providerId: string): Promise<ProviderAccountPublic[]>;
  saveProviderAccount(input: SaveProviderAccountInput): Promise<ProviderAccountPublic>;
  setProviderAccountKey(input: SetProviderAccountKeyInput): Promise<ProviderAccountPublic>;
  deleteProviderAccountKey(input: DeleteProviderAccountInput): Promise<ProviderAccountPublic>;
  deleteProviderAccount(input: DeleteProviderAccountInput): Promise<{ deleted: boolean }>;
  resetProviderAccountCooldown(input: ResetProviderAccountCooldownInput): Promise<ProviderAccountPublic[]>;
  workbenchResolveFile?(input: WorkbenchTargetPathInput): Promise<{
    path: string;
    relativePath: string;
    isDirectory: boolean;
  }>;
  getHardwareSnapshot?(): Promise<HardwareSnapshot>;
  subscribeHardware?(listener: (snapshot: HardwareSnapshot) => void): () => void;
  runEcosystemDoctor?(sessionId?: string): Promise<EcosystemDoctorReport>;
  setSessionOrchestrator(input: SetSessionOrchestratorInput): Promise<SessionDetail>;
  setPendingPlanTeam?(input: SetPendingPlanTeamInput): Promise<PendingPlanTeam | null>;
  getModelRouteStatus(input: { groupId: string; reset?: boolean }): Promise<ModelRouteMemberStatus[]>;
  send(input: DesktopSendMessageInput): Promise<SendMessageResult>;
  retryCommandDirect(input: RetryCommandDirectInput): Promise<RetryCommandDirectResult>;
  ensureSessionEvents(sessionId: string): Promise<void>;
  getPendingApprovals(sessionId: string): Promise<ApprovalRequest[]>;
  extendApprovalTimeout(approvalId: string, extraMs?: number): Promise<ApprovalRequest>;
  /** 问答卡片：提交点选结果（答案作为工具结果回到同一轮）。 */
  respondQuestion(input: SubmitUserQuestionInput): Promise<null>;
  getPendingQuestions(sessionId: string): Promise<UserQuestionRequest[]>;
  /** 从某条助手消息分叉出新会话。 */
  forkSession(input: { sessionId: string; atMessageId: string }): Promise<Session>;
  /** 助手消息反馈：null 表示撤销。返回更新后的全量映射。 */
  setMessageFeedback(input: {
    sessionId: string;
    messageId: string;
    feedback: 'like' | 'dislike' | null;
  }): Promise<Record<string, 'like' | 'dislike'>>;
  copyText(text: string): Promise<void>;
  /** 复制浏览器截图到系统剪贴板（主进程校验路径必须位于应用截图目录）。 */
  copyImage(input: { path: string }): Promise<void>;
  /** 打开外部链接：主进程二次校验，只放行 http / https / mailto。 */
  openExternal(url: string): Promise<void>;
  /** 选择附件文件（图片与文本/代码）：只返回路径，不复制文件。 */
  pickAttachmentFiles(input?: PickAttachmentFilesInput): Promise<PickAttachmentFilesResult>;
  /** 粘贴的图片落盘到应用临时目录，返回真实路径（之后走统一附件校验）。 */
  savePastedImage(input: SavePastedImageInput): Promise<SavePastedImageResult>;
  /**
   * 取拖拽文件的真实路径（preload 用 webUtils；Electron 44 下 `File.path` 已不可用）。
   * 拿不到时返回 null，调用方应提示用户改用「+」选择文件。
   */
  getPathForFile(file: File): string | null;
  workbenchStartDrag?(input: WorkbenchStartDragInput): Promise<void>;
  workbenchImportFiles(
    input: Omit<WorkbenchImportPathsInput, 'sourcePaths'>,
    files: File[],
  ): Promise<WorkbenchImportResult>;
  workbenchCancelImport(requestId: string): Promise<boolean>;
  workbenchSubscribeImportProgress(listener: (event: WorkbenchImportProgress) => void): () => void;
  /** 自绘标题栏的窗口控制（原生标题栏已隐藏）。 */
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<boolean>;
  closeWindow(): Promise<void>;
  isWindowMaximized(): Promise<boolean>;
  setTitleBarOverlayColors(input: { color: string; symbolColor: string }): Promise<void>;
  getAppInfo(): Promise<DesktopAppInfo>;
  pickDirectory(input?: PickDirectoryInput): Promise<PickDirectoryResult>;
  /** 选择本地视频壁纸：宿主只回令牌（渲染层拿不到路径），取消时 token 为 null。 */
  pickWallpaperVideo(): Promise<{ canceled: boolean; token: string | null; error?: string }>;
  getSettings(): Promise<AppSettings>;
  hasFirecrawlKey?(): Promise<boolean>;
  setFirecrawlKey?(key: string | null): Promise<boolean>;
  updateSettings(patch: AppSettingsPatch): Promise<AppSettings>;
  getProxyStatus?(): Promise<ProxyStatus>;
  testProxyConnection?(): Promise<ProxyConnectionResult>;
  /** 主题设置保存后通知已打开的工作台副窗重新读取。 */
  onThemeSettingsChanged?(listener: (locale?: Locale) => void): () => void;
  /** 内联层 Harness V2 宿主呈现与状态变更广播（展开文件跳行、打开设置、Goal/便签轻提示刷新）。 */
  onHarnessUiAction?(listener: (event: HarnessUiActionEvent) => void): () => void;
  listAvailableShells(): Promise<DesktopShellId[]>;
  listModelMetadata(providerId?: string): Promise<ModelMetadata[]>;
  /** 主动刷新某供应商模型清单；失败时保留原有配置，由调用方如实提示。 */
  refreshProviderModels(
    providerId: string,
  ): Promise<{ ok: boolean; models: ModelMetadata[]; message: string }>;
  testProviderConnection(
    input: TestProviderConnectionInput | string,
  ): Promise<TestProviderConnectionResult>;
  /** 协议探测：对候选协议面各发一次最小请求，结果只回显、不写库。 */
  probeProviderProtocols(
    input: ProbeProviderProtocolsInput,
  ): Promise<ProbeProviderProtocolsResult>;
  verifyProviderModels(input: VerifyProviderModelsInput): Promise<VerifyProviderModelsResult>;
  fetchProviderFavicon(input: FetchProviderFaviconInput): Promise<FetchProviderFaviconResult>;
  getModelPricingCatalogStatus(): Promise<PricingCatalogStatus>;
  refreshModelPricingCatalog(input: { url: string }): Promise<PricingCatalogResult>;
  resetModelPricingCatalog(): Promise<PricingCatalogStatus>;
  listModelPricing(): Promise<ListModelPricingResult>;
  saveModelPricing(input: SaveModelPricingInput): Promise<null>;

  // ---- 工作台多窗（每页签一窗、主进程唯一状态源） ----
  /** 读当前布局快照（主进程是唯一真源）。 */
  workbenchLayoutGet(): Promise<WorkbenchLayoutSnapshot>;
  /** 本窗口身份：主窗为 'main'，拖出窗口带自己的 windowId 与承载页签。 */
  workbenchLayoutGetWindowInfo(): Promise<WorkbenchWindowInfo>;
  /** 主窗工作台状态补丁（开合、全屏、分栏、选中页签）。 */
  workbenchLayoutPatchMain(patch: WorkbenchMainPatch): Promise<WorkbenchLayoutSnapshot>;
  /** 新建页签（可复用同路径编辑器页签或同类型页签）。 */
  workbenchLayoutAddTab(input: WorkbenchAddTabInput): Promise<WorkbenchLayoutSnapshot>;
  workbenchLayoutCloseTab(tabId: string): Promise<WorkbenchLayoutSnapshot>;
  workbenchLayoutSelectTab(
    tabId: string,
    pane: WorkbenchPane,
  ): Promise<WorkbenchLayoutSnapshot>;
  /** 编辑器脏标记：缓冲只在渲染层，这里只同步「能否拖出」的判定依据。 */
  workbenchLayoutSetTabDirty(
    tabId: string,
    dirty: boolean,
  ): Promise<WorkbenchLayoutSnapshot>;
  /** 终端页签归属的 PTY：拖出/回嵌只转移订阅者，不改归属、不杀 shell。 */
  workbenchLayoutSetTabPty(
    tabId: string,
    ptyId: string | null,
  ): Promise<WorkbenchLayoutSnapshot>;
  /** 编辑器内层页签/文件切换时同步外层工作台大标签标题与路径（F-01）。 */
  workbenchLayoutSetTabFile?(input: {
    tabId: string;
    filePath: string | null;
    title?: string | null;
  }): Promise<WorkbenchLayoutSnapshot>;
  /** 应用自检更新状态、手动检查、下载与受保护的重启安装（PKG-3）。 */
  updaterGetStatus?(): Promise<AppUpdateStatus>;
  updaterCheck?(): Promise<AppUpdateStatus>;
  updaterDownload?(): Promise<AppUpdateStatus>;
  updaterCancelDownload?(): Promise<AppUpdateStatus>;
  updaterApply?(input?: { force?: boolean }): Promise<AppUpdateApplyResult>;
  onUpdaterStatus?(listener: (status: AppUpdateStatus) => void): () => void;

  // ---- Data Hub / 切片 2：Token 使用统计、项目计数、数据目录安全迁移与重启 ----
  getUsageStatsOverview?(input?: { rangeDays?: 7 | 30 }): Promise<UsageStatsOverview>;
  getProjectSessionCounts?(): Promise<ProjectSessionCounts[]>;
  revealProjectFolder?(input: { projectId: string }): Promise<void>;
  getNewSessionDraft?(): Promise<string>;
  saveNewSessionDraft?(text: string): Promise<{ saved: boolean }>;
  previewDataDirMigration?(input: { targetDir: string }): Promise<DataDirMigrationPreview>;
  migrateDataDir?(
    input: { targetDir: string; newSessionDraft?: string } | string,
    newSessionDraft?: string,
  ): Promise<DataDirMigrationResult>;
  relaunchApp?(input?: RelaunchAppInput): Promise<RelaunchAppResult>;
  /** 把页签拖出为独立窗口；主窗原位保留占位卡。 */
  workbenchLayoutDetachTab(input: {
    tabId: string;
    sessionId: string;
    bounds?: WindowBounds | null;
  }): Promise<WorkbenchLayoutSnapshot>;
  workbenchDetachConversation?(input: {
    sessionId: string;
    bounds?: WindowBounds | null;
  }): Promise<WorkbenchLayoutSnapshot>;
  /** 回嵌：关闭独立窗口并把页签恢复进主窗工作台。 */
  workbenchLayoutReattach(windowId: string, closeOnly?: true): Promise<WorkbenchLayoutSnapshot>;
  onConversationWindowCloseRequested?(listener: (reattach: boolean) => void): () => void;
  /** 聚焦已打开的拖出窗口（占位卡上的「切到独立窗口」）。 */
  workbenchLayoutFocusWindow(windowId: string): Promise<WorkbenchLayoutSnapshot>;
  workbenchLayoutFocusMain(): Promise<WorkbenchLayoutSnapshot>;
  /** 布局变更订阅（主进程广播，所有受控窗口共享同一份快照）。 */
  onWorkbenchLayout(listener: (snapshot: WorkbenchLayoutSnapshot, rename?: WorkbenchFileRename) => void): () => void;
  /** 从桌面通知、托盘或任务栏进入会话或新建页。 */
  onDesktopSessionAction?(listener: (action: DesktopSessionAction) => void): () => void;

  // ---- Team / 团队（M4；契约先行，实现随切片 6 IPC 接线，故全部可选） ----
  /** 建队：挂靠协调会话，返回团队本体。 */
  teamCreate?(input: CreateTeamInput): Promise<Team>;
  /** 某会话的团队（无队为 null）。 */
  teamGetBySession?(sessionId: string): Promise<Team | null>;
  /** 历史团队列表（含已归档可选）：设置页回溯一次调用拿全；成员会话只返回自己的队。 */
  teamList?(input?: { includeArchived?: boolean; actorSessionId?: string }): Promise<Team[]>;
  /** 团队状态快照：花名册+频道+留言游标+按成员 token 用量（无金额）。 */
  teamStatus?(teamId: string): Promise<TeamStatus>;
  /** 拉员（含 n/tasks 批量）；返回新成员列表。 */
  teamAddMember?(input: TeamAddMemberInput): Promise<TeamMember[]>;
  /** 热切成员模型（waiting 成员保历史）；null = 回到继承。 */
  teamSetMemberModel?(input: TeamSetMemberModelInput): Promise<TeamMember>;
  /**
   * 永久终止成员（只能杀自己拉的帮手；killed 不可复活）。
   *
   * 返回体带 kill 确认缝：有未提交改动时副本被安全闸保留，
   * `workspaceWarning`/`uncommittedCount` 非空——界面必须弹确认（「有 N 处
   * 未提交改动，清理后将无法恢复」），用户确认放弃后走 `teamReleaseWorkspace(force)`。
   */
  teamKillMember?(input: TeamKillMemberInput): Promise<TeamKillMemberResult>;
  /**
   * 显式清理成员副本（kill 确认缝的后半段）：只在用户明确确认后调用。
   * `force=true` = 用户已确认放弃未提交改动，无条件清理；
   * `force=false` = 仍走防丢活护栏（有活就不删，如实返回原因）。
   */
  teamReleaseWorkspace?(input: {
    teamId: string;
    memberId: string;
    force: boolean;
    /** 施动者会话：与 kill 同一套所有权判据（只能清自己拉的帮手）。 */
    actorSessionId?: string;
  }): Promise<{ released: string | null; message: string }>;
  /** 一键停单人（真中断，保留成员与留言，可再唤醒）。 */
  teamStopMember?(input: TeamStopMemberInput): Promise<{ stopped: boolean }>;
  /** 全部停下（中断所有在跑成员，保留现场与留言）。 */
  teamStopAll?(teamId: string): Promise<{ stopped: number }>;
  /** 继续运行（只唤醒状态为 stopped 的非归档成员接续执行）。 */
  teamResumeAll?(teamId: string): Promise<{ resumed: number }>;
  /** 全队只读运行态开关。 */
  teamSetReadonly?(input: TeamSetReadonlyInput): Promise<Team>;
  /** 系统成员开关：叙述者/监哨运行态（不占用户编制；值落 app_state 跨重启保留）。
   *  内核当前为进程级全局开关，teamId 仅用于归属校验与 app_state 键，不按队隔离。 */
  teamSetSystemMember?(input: {
    teamId: string;
    role: 'narrator' | 'monitor';
    enabled: boolean;
    /** 施动者会话：宿主据此判「只有协调员/用户能改」，成员会话会被拒。 */
    actorSessionId?: string;
  }): Promise<{ role: 'narrator' | 'monitor'; enabled: boolean }>;
  /** 解散归档（留痕不删）。 */
  teamDisband?(input: TeamDisbandInput): Promise<Team>;
  /** 合并成员副本分支回主副本（冲突/脏工作区如实报错，永不强合、永不 push）。 */
  teamMergeBranch?(input: TeamMergeBranchInput): Promise<{ merged: boolean; message: string }>;
  /**
   * 发留言（频道/私聊；@mention 由核心解析并唤醒）。
   *
   * 安全设计（非 bug，verifier-2 #234 源码核过，勿当缺陷改掉）：成员会话发帖
   * **必须带 actorSessionId**，宿主据此反查花名册校正 sender——成员只能用自己的
   * 花名册名（自报别人=冒充），用户会话只允许 coordinator/user。不带 actorSessionId
   * 的成员发帖会被拒「用户发帖的 sender 只能是 coordinator 或 user」。
   */
  teamPost?(input: TeamPostMessageInput): Promise<BoardMessage>;
  /** 读留言板（since/seqs/limit/channel；status=true 返回 TeamStatus）。 */
  teamRead?(input: TeamReadBoardInput): Promise<BoardMessage[] | TeamStatus>;
  /** 建频道 / 列频道。 */
  teamCreateChannel?(input: {
    teamId: string;
    name: string;
    members?: string[];
  }): Promise<TeamChannel>;
  teamListChannels?(teamId: string): Promise<TeamChannel[]>;
  /** 叙述者总览（宿主代写入库；渲染层只读）。 */
  teamGetView?(teamId: string): Promise<TeamView | null>;
  /**
   * 团队成员待决审批（board #208 P0-2 审批上浮）。
   *
   * 为什么需要这条：成员的审批登记在**成员会话**上，而界面订阅的是协调会话——
   * 不聚合上浮，用户永远看不到，只能等 120 秒超时失败（违背「高危审批直达」）。
   * 一次返回全队待决项，渲染层不必按成员逐个轮询。
   */
  teamListPendingApprovals?(input: {
    teamId: string;
    /** 施动者会话：用于归属校验（成员只能看自己队的）。 */
    actorSessionId?: string;
  }): Promise<TeamPendingApproval[]>;
  /** 团队模板：列表 / 保存（含更新）/ 归档。 */
  collaborationCatalog?(input?: CollaborationCatalogInput): Promise<CollaborationCatalog>;
  collaborationStart?(input: CollaborationStartInput): Promise<CollaborationStartResult>;
  collaborationRun?(input: CollaborationRunInput): Promise<CollaborationRunResult>;
  collaborationSetSubagentModel?(input: { runId: string; model: CollaborationModelChoice | null }): Promise<void>;
  teamRosterDraft?(teamId: string, actorSessionId?: string): Promise<SaveTeamTemplateInput>;
  /** 队内临时席位 → 专员：取草稿 / 确认落地（落地会把当前席位改为引用新档案）。 */
  teamMemberPromoteDraft?(memberId: string, actorSessionId?: string): Promise<TeamMemberPromoteDraft>;
  teamMemberPromote?(
    input: TeamMemberPromoteDraft,
    actorSessionId?: string,
  ): Promise<TeamMemberPromoteResult>;
  teamTemplateDelete?(templateId: string, actorSessionId?: string): Promise<{ deleted: boolean }>;
  teamTemplateList?(includeArchived?: boolean): Promise<TeamTemplate[]>;
  teamTemplateSave?(input: SaveTeamTemplateInput): Promise<TeamTemplate>;
  teamTemplateArchive?(input: ArchiveTeamTemplateInput): Promise<TeamTemplate>;
  /** 团队事件订阅（留言/状态/用量增量，节流广播）。 */
  onTeamEvent?(listener: (event: TeamEvent) => void): () => void;

  // ---- Subagents / G4 三层子代理 ----
  subagentListProfiles?(workspaceRoot?: string | null): Promise<SubagentProfile[]>;
  subagentSaveProfile?(input: SaveSubagentProfileInput): Promise<SubagentProfile>;
  subagentDeleteProfile?(input: DeleteSubagentProfileInput): Promise<{ deleted: boolean }>;
  subagentListRuns?(parentSessionId: string): Promise<SubagentRunRecord[]>;
  subagentStopRun?(runId: string): Promise<{ stopped: boolean }>;
  subagentBuildPromoteDraft?(runId: string): Promise<SubagentPromoteDraft>;
  subagentPromoteRun?(
    input: SubagentPromoteDraft,
  ): Promise<{ profile: SubagentProfile; run: SubagentRunRecord }>;
  subagentMergeToTeam?(parentSessionId: string, title?: string): Promise<Team>;
  subagentListUsage?(
    parentSessionId: string,
  ): Promise<{ items: SubagentUsageItem[]; total: UsageTotals }>;
  subagentListPendingApprovals?(parentSessionId: string): Promise<SubagentPendingApproval[]>;
  onSubagentEvent?(listener: (event: SubagentEvent) => void): () => void;

  // ---- Desktop Automation / 电脑操作（Wave 4 P4-A） ----
  vaultListForPage?(pageId: string): Promise<VaultQuickFillListResult>;
  vaultQuickFill?(input: VaultQuickFillInput): Promise<VaultQuickFillResult>;
  vaultGetStatus?(): Promise<VaultStatus>;
  vaultListPendingRequests?(sessionId: string): Promise<VaultCredentialRequest[]>;
  vaultRespondRequest?(input: RespondVaultRequestInput): Promise<RespondVaultRequestResult>;
  vaultList?(): Promise<VaultEntry[]>;
  vaultAddViaPrompt?(): Promise<VaultResult>;
  vaultReplaceViaPrompt?(id: string): Promise<VaultResult>;
  vaultUpdateMeta?(id: string, patch: VaultPatch): Promise<VaultEntry>;
  vaultDelete?(id: string): Promise<void>;
  vaultRevokeGrants?(id: string): Promise<VaultEntry>;
  desktopAutomationGetDriverStatus?(): Promise<DesktopAutomationDriverStatus>;
  desktopAutomationInstallDriver?(options?: { mirrorBaseUrl?: string }): Promise<DesktopAutomationDriverStatus>;
  desktopAutomationCancelDriverInstall?(): Promise<boolean>;
  desktopAutomationUninstallDriver?(): Promise<DesktopAutomationDriverStatus>;
  desktopAutomationSelfCheck?(): Promise<DesktopAutomationSelfCheckResult>;
  desktopAutomationListWindows?(sessionId?: string | null): Promise<DesktopAutomationWindowInfo[]>;
  desktopAutomationGetStatus?(): Promise<DesktopAutomationRunState>;
  desktopAutomationAuthorizeWindow?(input: {
    processName: string;
    title: string;
    scope: 'session' | 'persistent';
    sessionId?: string | null;
    hwnd?: string | null;
    pid?: number | null;
    className?: string | null;
  }): Promise<{ ok: boolean; allowedWindows?: DesktopAutomationAllowedWindow[]; error?: string }>;
  desktopAutomationRevokeWindow?(
    idOrProcessName: string,
  ): Promise<{ ok: boolean; allowedWindows?: DesktopAutomationAllowedWindow[]; error?: string }>;
  desktopAutomationTestHotkey?(
    hotkey: string,
  ): Promise<{ ok: boolean; normalized: string | null; error?: string }>;
  desktopAutomationTakeover?(sessionId?: string | null): Promise<DesktopAutomationRunState>;
  desktopAutomationHandback?(options?: { resume?: boolean }): Promise<DesktopAutomationRunState>;
  desktopAutomationSetPipDetached?(detached: boolean): Promise<DesktopAutomationRunState>;
  onDesktopAutomationHandbackContinue?(listener: (event: DesktopAutomationHandbackContinueEvent) => void): () => void;
  desktopAutomationEmergencyStop?(): Promise<DesktopAutomationRunState>;
  onDesktopAutomationEvent?(listener: (state: DesktopAutomationRunState) => void): () => void;

  // ---- External CLI / 外部官方 CLI 协同（Wave 4 P4-B） ----
  externalCliScanInstalled?(): Promise<ExternalCliScanItem[]>;
  externalCliListTasks?(): Promise<ExternalCliTaskSummary[]>;
  externalCliGetTaskOutput?(taskId: string): Promise<ExternalCliStreamEntry[]>;
  externalCliDispatch?(input: ExternalCliDispatchInput): Promise<ExternalCliTaskSummary>;
  externalCliStop?(taskId: string): Promise<{ stopped: boolean }>;
  externalCliFollowUp?(input: {
    taskId: string;
    prompt: string;
  }): Promise<{ accepted: boolean; task: ExternalCliTaskSummary }>;
  externalCliGetDiff?(taskId: string): Promise<ExternalCliDiffSnapshot>;
  externalCliApplyDiff?(input: {
    taskId: string;
    snapshotId?: string;
    paths?: string[];
  }): Promise<{ applied: boolean; message: string; appliedFiles: string[] }>;
  externalCliTogglePty?(input: {
    taskId: string;
    enablePty: boolean;
    cols?: number;
    rows?: number;
  }): Promise<{ ptyId: string | null }>;
  externalCliWritePty?(input: { taskId: string; data: string }): Promise<{ written: boolean }>;
  externalCliResizePty?(input: { taskId: string; cols: number; rows: number }): Promise<{ resized: boolean }>;
  onExternalCliEvent?(
    listener: (event: {
      type: 'task' | 'output' | 'completed';
      task: ExternalCliTaskSummary;
      entry?: ExternalCliStreamEntry;
      ptyData?: string;
      internalSummary?: string;
      diffManifest?: Array<{ path: string; oldPath?: string; status: string; additions: number; deletions: number }>;
    }) => void,
  ): () => void;

  // ---- Memory / M5 记忆、画像、ACE 剧本、情感经历、梦境与跨会话交接 ----
  memoryGetStatus?(input?: { projectId?: string | null }): Promise<MemorySystemStatusSnapshot>;
  memoryGetConfig?(): Promise<MemorySystemConfig>;
  memoryUpdateConfig?(patch: UpdateMemoryConfigInput): Promise<MemorySystemConfig>;
  memoryListProfiles?(input?: ListUserProfilesInput): Promise<PagedResult<UserProfileItem>>;
  memorySaveProfile?(input: SaveUserProfileInput): Promise<UserProfileItem>;
  memoryToggleProfile?(input: ToggleUserProfileInput): Promise<UserProfileItem>;
  memoryRollbackProfile?(input: RollbackUserProfileInput): Promise<UserProfileItem>;
  memoryDeleteProfile?(input: { id: string }): Promise<{ deleted: boolean }>;
  memoryListEntries?(input?: ListMemoryEntriesInput): Promise<PagedResult<MemoryEntry>>;
  memorySaveEntry?(input: SaveMemoryEntryInput): Promise<MemoryEntry>;
  memoryGetTurnActivity?(input: { sessionId: string }): Promise<TurnMemoryActivityRecord[]>;
  memoryMarkTurnActivityRead?(input: { sessionId: string; turnId: string; seenSavedIds?: string[] }): Promise<{ updated: boolean }>;
  memoryUpdateEntry?(input: UpdateMemoryEntryInput): Promise<MemoryEntry>;
  memoryRevokeEntry?(input: RevokeMemoryInput): Promise<RevokeMemoryResult>;
  memoryRestoreEntry?(input: RestoreMemoryInput): Promise<RestoreMemoryResult>;
  memoryListJournal?(input?: { projectId?: string | null; limit?: number }): Promise<MemoryJournalEntry[]>;
  memoryDistillTurn?(input: {
    sessionId: string;
    turnId?: string | null;
  }): Promise<{ status: ReflectRunStatus; createdIds: string[]; reason: string }>;
  memoryRunDream?(input?: { projectId?: string | null }): Promise<DreamRunResult>;
  /** 复盘自生长（M6-5）：候选、升格、不再提醒、对话里的一次性提示。 */
  memoryListPromotionCandidates?(input?: { projectId?: string | null }): Promise<MemoryPromotionCandidate[]>;
  memoryPromote?(input: PromoteMemoryInput): Promise<MemoryPromotionResult>;
  memoryDismissPromotion?(input: { memoryId: string }): Promise<{ dismissed: true }>;
  memoryTakePromotionNotice?(input?: { projectId?: string | null }): Promise<{ newCount: number; totalCount: number }>;
  memoryCancelDream?(): Promise<{ canceled: boolean }>;
  memoryListHandoffs?(input?: {
    projectId?: string | null;
    state?: HandoffState | 'all';
  }): Promise<SessionHandoff[]>;
  memoryCreateHandoff?(input: CreateHandoffInput): Promise<SessionHandoff>;
  memoryPeekHandoff?(input: { id: string }): Promise<SessionHandoff | null>;
  memoryClaimHandoff?(input: ClaimHandoffInput): Promise<ClaimHandoffResult>;
  memoryDismissHandoff?(input: { id: string }): Promise<SessionHandoff>;
  memorySubscribe?(listener: (event: MemoryEvent) => void): () => void;

  // ---- Skills / M6-1 技能与条件规则 ----
  skillListOverview(workspaceRoot?: string | null): Promise<SkillsOverviewSnapshot>;
  skillReadContent(input: { skillId: string; workspaceRoot?: string | null }): Promise<SkillDetail | null>;
  skillSave(input: SaveSkillInput): Promise<SkillEntry>;
  skillDelete(input: DeleteSkillInput): Promise<{ deleted: boolean }>;
  skillUpdateConfig(patch: UpdateSkillsConfigInput & { workspaceRoot?: string | null }): Promise<SkillsOverviewSnapshot>;

  // ---- Commands / M6-2 斜杠命令体系与会话压缩 ----
  commandListOverview(workspaceRoot?: string | null): Promise<CommandsOverviewSnapshot>;
  commandReadContent(input: { commandId: string; workspaceRoot?: string | null }): Promise<SlashCommandDetail | null>;
  commandSave(input: SaveCommandInput): Promise<SlashCommandEntry>;
  commandDelete(input: DeleteCommandInput): Promise<{ deleted: boolean }>;
  commandUpdateConfig(patch: UpdateCommandsConfigInput & { workspaceRoot?: string | null }): Promise<CommandsOverviewSnapshot>;
  commandResolve(input: ResolveSlashCommandInput): Promise<ResolveSlashCommandResult>;
  sessionCompact?(input: CompactSessionInput): Promise<CompactSessionResult>;

  // ---- 独立代码审查（M17）----
  reviewStart?(input: ReviewStartBridgeInput): Promise<CodeReviewReport>;
  reviewCancel?(input: { sessionId: string }): Promise<{ cancelled: boolean }>;
  reviewGetReports?(input: { sessionId: string }): Promise<CodeReviewReport[]>;
  reviewUpdateFindingStatus?(input: {
    sessionId: string;
    reportId: string;
    findingId: string;
    status: ReviewFindingStatus;
  }): Promise<{ updated: boolean }>;
  reviewGetGitContext?(input: { sessionId: string }): Promise<ReviewGitContext>;
  reviewSubscribe?(listener: (event: ReviewProgressEvent) => void): () => void;

  // ---- Hooks / M6-3 生命周期钩子 ----
  hookListOverview(workspaceRoot?: string | null): Promise<HooksOverviewSnapshot>;
  hookSave(input: SaveHookInput): Promise<HookEntry>;
  hookDelete(input: DeleteHookInput): Promise<{ deleted: boolean }>;
  hookUpdateConfig(patch: UpdateHooksConfigInput): Promise<HooksOverviewSnapshot>;
  hookSetProjectTrust(input: SetHookProjectTrustInput): Promise<HooksOverviewSnapshot>;
  hookTest(input: TestHookInput): Promise<TestHookResult>;
  hookClearLogs?(workspaceRoot?: string | null): Promise<HooksOverviewSnapshot>;

  mcpListResources(workspaceRoot?: string | null): Promise<McpResourceInfo[]>;
  mcpListOverview(workspaceRoot?: string | null): Promise<McpOverviewSnapshot>;
  mcpPreviewConfig(input: McpConfigInput): Promise<McpConfigPreview>;
  mcpSaveConfig(input: McpConfigInput): Promise<McpOverviewSnapshot>;
  mcpSetEnabled(input: McpSetEnabledInput): Promise<McpOverviewSnapshot>;
  mcpDeleteServer(input: McpServerActionInput): Promise<McpOverviewSnapshot>;
  mcpSetProjectTrust(input: McpSetTrustInput): Promise<McpOverviewSnapshot>;
  mcpProbe(input: McpServerActionInput): Promise<McpOverviewSnapshot>;

  // ---- Plugins / M6-6A 信任、配置与吊销 ----
  pluginSetTrust?(input: { pluginId: string; contentSha256: string; trusted: boolean }): Promise<PluginSummary>;
  pluginGetConfig?(input: { pluginId: string }): Promise<PluginConfigSnapshot>;
  pluginSaveConfig?(input: { pluginId: string; values: Record<string, unknown> }): Promise<PluginConfigSnapshot>;
  pluginSetRevoked?(input: { sha256: string; pluginId?: string; scope?: 'version' | 'plugin'; reason?: string; revoked: boolean }): Promise<{ revoked: boolean }>;

  // ---- Plugins / M6-6C 打包、签名、导入卸载与本地市场 ----
  pluginPackExport?(input: { pluginId: string; outputPath: string; sign?: boolean }): Promise<JsllPackExportResult>;
  pluginPackInspect?(input: { packPath: string }): Promise<JsllPackInspection>;
  pluginPackInstall?(input: {
    packPath?: string;
    previewToken: string;
    trustCapability?: boolean;
    trustBundleHooksMcp?: boolean;
    enableAfterInstall?: boolean;
  }): Promise<JsllPackInstallResult>;
  pluginUninstall?(input: { pluginId: string; removeData?: boolean }): Promise<{ uninstalled: boolean; preservedDataDir: boolean }>;
  pluginSigningStatus?(): Promise<PluginSigningStatus>;
  pluginSigningGenerate?(): Promise<PluginSigningStatus>;
  pluginSigningTrustSigner?(input: {
    publicKeyPem?: string;
    keyId?: string;
    label?: string;
    trusted: boolean;
  }): Promise<PluginSigningStatus>;
  pluginMarketList?(): Promise<LocalMarketOverview>;
  pluginMarketAddSource?(input: { dirPath: string; name?: string }): Promise<LocalMarketSource>;
  pluginMarketRemoveSource?(input: { sourceId: string }): Promise<{ removed: boolean }>;
  pluginPickPackFile?(): Promise<PluginPickFileResult>;
  pluginPickExportPath?(input?: { defaultFileName?: string }): Promise<PluginPickFileResult>;

  // ---- Plan 18: 官方可选插件 / 表情媒体 / 工作区图片内联 / 轻量个人定时任务 v1 ----
  pluginOfficialList?(): Promise<OfficialPluginCatalogItem[]>;
  pluginOfficialInstall?(input: { pluginId: string }): Promise<JsllPackInstallResult>;
  pluginOfficialUninstall?(input: { pluginId: string; removeData?: boolean }): Promise<{ uninstalled: boolean; preservedDataDir: boolean }>;
  pluginResolveStickerMedia?(input: { pluginId: string; stickerId: string }): Promise<{ url: string | null; label?: string | null }>;
  workbenchResolveInlineMedia?(input: { sessionId: string; path: string }): Promise<{ mediaUrl: string | null; name: string; exists: boolean }>;
  scheduleList?(): Promise<PersonalScheduleOverview>;
  scheduleSave?(input: SavePersonalScheduleInput): Promise<PersonalScheduleTask>;
  scheduleDelete?(input: { id: string }): Promise<{ deleted: boolean }>;
  scheduleToggle?(input: { id: string; enabled: boolean }): Promise<PersonalScheduleTask>;
  scheduleRunNow?(input: { id: string }): Promise<PersonalScheduleRun>;
}

/**
 * 联网持久允许的授权键：绑定供应商与其当前端点。
 * 端点变更（改 baseUrl）即不再匹配，需重新授权，避免拿旧授权放行新端点。
 */
export function networkGrantKey(
  providerId: string,
  baseUrl: string | null | undefined,
): string {
  return `${providerId}@${(baseUrl ?? '').trim()}`;
}

export const DEFAULT_HOST_APP_SETTINGS: AppSettings = {
  modelRouteGroups: [],
  orchestrator: { enabled: false, planner: null, executor: null, maxConsecutiveExecutorFailures: 2 },
  autoCompact: DEFAULT_AUTO_COMPACT,
  compressionModelOverride: null,
  persistentShell: true,
  commandSandboxMode: 'workspace',
  developmentEnvironment: { enabled: true, conda: true, nvm: true, pyenv: true, uv: true },
  proxy: { mode: 'system' },
  openAtLogin: false,
  scheduleKeepAwake: true,
  showHardwareStatusBar: false,
  workbenchPinnedCards: [...DEFAULT_WORKBENCH_PINNED_CARDS],
  sessionOpenMode: 'tabs',
  stepDisplayLevel: 'standard',
  stepAutoCollapse: 'on-complete',
  collapsedReplyRetention: 'conclusions',
  locale: 'auto',
  onboardingCompleted: false,
  theme: 'light',
  fontSize: 14,
  fontFamily: null,
  monoFontFamily: null,
  reducedMotion: false,
  shortcutOverrides: {},
  reasoningSliderEffect: 'stars',
  workingStatusStyle: 'lively',
  outputMotion: { ...DEFAULT_OUTPUT_MOTION },
  accentColor: null,
  defaultPermissionMode: 'full',
  rememberPermissionMode: false,
  lastPermissionMode: null,
  defaultProviderId: null,
  defaultModelId: null,
  defaultReasoningEffort: null,
  defaultShell: 'powershell',
  approvalTimeoutMs: 300_000,
  networkAutoApprove: true,
  networkAllowedProviders: [],
  approvalModelOverride: null,
  toolCapabilities: {},
  extraRoots: [],
  permanentExternalRoots: [],
  sensitivePaths: [],
  deniedPaths: [],
  strictExternalReadApproval: false,
  smartApprovalTuning: { maxFileMiB: 1, maxEditsPerTurn: 20 },
  subagentDefaultRelation: 'independent',
  showTodoCardInTimeline: true,
  privacyMaskEnabled: false,
  usageRetentionDays: null,
  usageMonthlyBudget: { amount: null, currency: 'USD' },
  usdToCnyRate: DEFAULT_USD_TO_CNY_RATE,
  localQuotaRules: [],
  desktopNotifications: true,
  desktopNotificationSound: true,
  defaultWorkspaceDir: null,
  closeToTray: true,
  autoDownloadUpdate: false,
  updateFeedUrl: null,
  browser: DEFAULT_BROWSER_SETTINGS,
  desktopAutomation: DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  externalCli: DEFAULT_EXTERNAL_CLI_SETTINGS,
  customTheme: {
    enabled: false,
    packId: 'neutral',
    accentColor: '#3f5359',
    surfaceColor: null,
    foregroundColor: null,
    wallpaperAccentColor: null,
    wallpaperSurfaceColor: null,
    lightSurfaceColor: null,
    darkSurfaceColor: null,
    lightForegroundColor: null,
    darkForegroundColor: null,
    backgroundImageUrl: null,
    backgroundVideoToken: null,
    wallpaperPositionX: 50,
    wallpaperPositionY: 50,
    wallpaperZoom: 1,
    autoThemeFromWallpaper: false,
    wallpaperVariant: 'balanced',
    overlayOpacity: 0.35,
    blurPx: 8,
    saturation: 100,
    // 默认更透，有壁纸时壁纸明显铺满（用户裁决「明显铺满」，承载面 ~45%）。
    surfaceOpacity: 0.45,
    surfaceStyle: 'frosted',
  },
  updatedAt: null,
};
