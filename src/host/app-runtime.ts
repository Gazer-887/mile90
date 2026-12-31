import type { BackgroundTaskChangeEvent, ScopedBackgroundTaskSummary, ScopedBackgroundTaskDetail } from '../shared/contracts.js';
import { t } from '../shared/i18n/index.js';
import { unwrapComposerSearchSnippet } from '../shared/composer-chips.js';
import { runEcosystemDoctor } from './ecosystem-doctor.js';
import { FIRECRAWL_CREDENTIAL_ID } from '../core/tools/web-tools.js';
import {
  getDefaultWorkspaceDir,
  getActiveTaskSummary,
  getNewSessionDraft,
  saveNewSessionDraft,
  previewDataDirMigration,
  migrateDataDir,
} from './runtime/runtime-data-actions.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ClockPort } from '../core/clock.js';
import { approvalDenied, notFound, validationError } from '../core/errors.js';
import type { CredentialPort, ProviderPort } from '../core/ports.js';
import { getProviderPreset } from '../shared/provider-presets.js';
import type { GenericMultiProtocolProvider } from '../core/provider/index.js';
import type { ExecutionGate} from '../core/security/index.js';
import { evaluatePath, isProhibitedGrantRoot, releaseWin32HandleWorker, retainWin32HandleWorker, safeReadFileWithHandle, type PathPolicyConfig } from '../core/security/index.js';
import type { SessionService, TimeTravelPorts } from '../core/session-service.js';
import { proposeBtwHandback } from '../core/session/btw-session.js';
import type { ConfirmMultiFacetTimeTravelInput, MultiFacetTimeTravelInput, RewriteSessionMessageInput,
  RewriteSessionMessageResult, TimeTravelPreview, TimeTravelResult } from '../shared/contracts.js';
import { applyTimeTravel as applyFileRollback } from '../core/session/time-travel.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { beginTurnShutdown, enableInteractiveLoopPrompts, flushStoppedTurnsOnShutdown } from '../core/session/turn-execution.js';
import type { TeamService } from '../core/team-service.js';
import type { SubagentService } from '../core/subagent/index.js';
import type { MemoryService } from '../core/memory/index.js';
import type { SkillRegistry } from '../core/skills/skill-registry.js';
import type { RuleRegistry } from '../core/skills/rule-registry.js';
import type { CommandRegistry } from '../core/commands/command-registry.js';
import type { HookEngine } from '../core/hooks/hook-engine.js';
import type { McpClientManager } from '../core/mcp/client-manager.js';
import type {
  DesktopCommandActions,
  DesktopHookActions,
  DesktopMemoryActions,
  DesktopSkillActions,
  DesktopSubagentActions,
  DesktopTeamActions,
} from './ipc-router.js';
import type { PluginHost } from './plugin-host.js';
import type {
  LocalMarketplaceService,
  OfficialPluginCatalogService,
  PluginSigningStore,
} from '../core/plugins/index.js';
import {
  PersonalScheduleService,
  type PersonalScheduleExecutor,
} from '../core/scheduler/personal-schedule-service.js';
import type { SqliteStorage } from '../core/sqlite-storage.js';
import type { ToolExecutor } from '../core/tools/index.js';
import type { BackgroundTaskManager } from '../core/tools/background-tasks.js';
import type {
  ApprovalRequest,
  CreateSessionWorktreeInput,
  CreateSessionWorktreeResult,
  ExternalPathCandidate,
  ExternalPathsInput,
  ProjectGitInfo,
  SessionPathGrant,
  SessionPathGrantInput,
  SessionPathRevokeInput,
  SessionWorktreeInfo,
  SessionTimerSnapshot,
  ScratchpadNote,
  SaveScratchpadNoteInput,
  SubmitApprovalInput,
  PersonalScheduleRun,
  PersonalScheduleTask,
  SavePersonalScheduleInput,
} from '../shared/contracts.js';
import {
  createSessionWorktreeManager,
  type SessionWorktreeManager,
  type SessionWorktreePurgeResult,
} from './team-workspace.js';
import { SessionTimerService } from '../core/scheduler/session-timer-service.js';
import { redactSensitiveText } from './ipc-schemas.js';
import {
  IMPORT_MAX_BYTES,
  IMPORT_ALLOWED_EXTENSIONS,
  buildImportedMemoryCandidate,
  parseImportFile,
  type ImportedMemoryCandidate,
} from '../shared/memory/import-parser.js';
import type {
  AppSettings,
  AppSettingsPatch,
  DataDirMigrationPreview,
  DataDirMigrationResult,
  DesktopAppInfo,
  DesktopShellId,
  ModelMetadata,
  ProbeProviderProtocolsInput,
  ProbeProviderProtocolsResult,
  ProjectSessionCounts,
  TestProviderConnectionInput,
  TestProviderConnectionResult,
  UsageStatsOverview,
} from '../shared/desktop.js';
import { assertDataDirWritableForRuntime, type HostDataLayout } from './data-dir.js';
import type { PtyHostService } from './pty-host.js';
import type { AppSettingsStore } from './app-settings-schema.js';
import type {
  NetworkConnectionApprover,
  ProviderHostCapabilities,
  HostAppRuntimeOptions,
} from './runtime/runtime-options.js';
import { readSmartApprovalLimits, createRuntimeGate, createRuntimeTools } from './runtime/tool-runtime-wiring.js';
import { vaultBindings } from './ipc/vault.js';
import { VaultService } from './vault-service.js';
import { type RuntimeBindings, openRuntimeStorage } from './runtime/runtime-bootstrap.js';
import { createTeamRuntime, attachSessionServices, createTeamIpc } from './runtime/team-runtime-wiring.js';
import { createPluginRuntime } from './runtime/plugin-runtime-wiring.js';
import { createRegistries, createAgentServices, createEcosystemIpc } from './runtime/ecosystem-runtime-wiring.js';
import { createRuntimeProvider, createRuntimeSession } from './runtime/provider-runtime-wiring.js';
import { createReviewRuntime } from './runtime/review-runtime-wiring.js';
import type { CodeReviewService } from '../core/review/review-service.js';
import { ProviderCatalogService } from './runtime/provider-catalog-service.js';
import { approvalPathAccess, assertAbsolutePolicyPaths, buildPathPolicy, recheckApprovalTarget, resolveExternalGrant } from './runtime/path-permissions.js';
import { ScheduleAndStickerRunner } from './runtime/schedule-and-sticker-runner.js';
import { validateDefaultWorkspaceDir, getAppInfo, copyText, copyImage } from './runtime/runtime-desktop.js';

export {
  DEFAULT_PROTECTED_VAULT_PATHS, type NetworkConnectionApprovalRequest,
  type NetworkConnectionApprover, type ProviderHostCapabilities, type HostAppRuntimeOptions,
  NEW_SESSION_DRAFT_STATE_KEY,
} from './runtime/runtime-options.js';

export class HostAppRuntime {

  readonly kind: 'desktop' | 'cli';
  private readonly clock: ClockPort;
  private relaunchDuringShutdown: (() => boolean) | null = null;

  readonly layout: HostDataLayout;

  readonly pathPolicy: PathPolicyConfig;

  readonly storage: SqliteStorage;

  readonly settingsStore: AppSettingsStore;

  readonly credentialPort: CredentialPort;
  readonly vault: VaultService | null;

  readonly executionGate: ExecutionGate;

  readonly toolExecutor: ToolExecutor;

  readonly service: SessionService;

  /** 独立代码审查内核：不占用主会话轮次，也不写主会话消息。 */
  readonly reviewService: CodeReviewService;

  /** 团队内核（M4）：宿主装配、后台巡检与 IPC 门面共用同一个实例。 */
  readonly teamService: TeamService;

  /** 团队 IPC 门面（渲染层入口）：由 `main/index.ts` 传给 `registerDesktopIpcHandlers`。 */
  readonly teamIpc: DesktopTeamActions;

  /** 子代理内核（G4 三层子代理）。 */
  readonly subagentService: SubagentService;

  /** 子代理 IPC 门面（同时通过 WeakMap 关联到 service，避免改动 main/index.ts）。 */
  readonly subagentIpc: DesktopSubagentActions;

  /** 记忆系统内核（M5）。 */
  readonly memoryService: MemoryService;

  /** 记忆系统 IPC 门面（通过 WeakMap 关联到 service）。 */
  readonly memoryIpc: DesktopMemoryActions;

  /** 技能与规则注册表（M6-1）。 */
  readonly skillRegistry: SkillRegistry;

  readonly ruleRegistry: RuleRegistry;

  readonly skillIpc: DesktopSkillActions;

  /** 斜杠命令注册表（M6-2）。 */
  readonly commandRegistry: CommandRegistry;

  readonly commandIpc: DesktopCommandActions;

  /** 生命周期钩子引擎（M6-3）。 */
  readonly hookEngine: HookEngine;

  readonly hookIpc: DesktopHookActions;

  readonly mcpManager: McpClientManager;

  readonly ptyHost: PtyHostService | null;

  readonly backgroundTasks: BackgroundTaskManager;

  /** 主会话定时唤醒服务（M12-1）。 */
  readonly sessionTimers: SessionTimerService;

  // ------------------------------------------------------------ 记忆导入（R-07）

  /**
   * 读入「从其他 AI 搬家」的导入文件。
   *
   * 三道闸门都在**主进程**做，渲染层说什么都不算：
   * ① 扩展名白名单（`.txt/.md/.json`）——不给二进制与压缩包「也许能解析」的机会；
   * ② 2 MiB 上限——导入是一次性操作，超了就是选错了文件；
   * ③ UTF-8 校验——乱码导入等于往记忆里灌垃圾。
   *
   * 内容原样回给渲染层做解析预览，落库前还要过脱敏与逐条勾选。
   */
  async readMemoryImportFile(filePath: string): Promise<{ fileName: string; candidates: ImportedMemoryCandidate[] }> {
    const fileName = path.basename(filePath);
    const extension = path.extname(fileName).toLowerCase();
    if (!(IMPORT_ALLOWED_EXTENSIONS as readonly string[]).includes(extension)) {
      throw validationError(t('errors.runtime.memoryFileType'));
    }
    const evaluation = evaluatePath(filePath, path.dirname(filePath), this.getPathPolicy());
    if (!evaluation.ok || evaluation.isProtectedPath || evaluation.isHardHostBoundary) {
      throw validationError(t('errors.runtime.memoryFileUnsafe'));
    }
    const file = await safeReadFileWithHandle(evaluation, IMPORT_MAX_BYTES);
    if (file.truncated || file.sizeBytes > IMPORT_MAX_BYTES) throw validationError(t('errors.runtime.memoryFileLimit'));
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
    } catch {
      throw validationError(t('errors.runtime.memoryFileEncoding'));
    }
    const candidates = parseImportFile(fileName, content).candidates.map(candidate =>
      buildImportedMemoryCandidate(candidate.source, redactSensitiveText(candidate.body)),
    );
    return { fileName: redactSensitiveText(fileName), candidates };
  }

  // ------------------------------------------------------------ 跨会话搜索 IPC（E-13）

  /**
   * 跨会话全文搜索：消息正文与标题两段一起回。
   *
   * 摘要截取 + 脱敏都在这里做：内核只管「哪几条命中」，把原文整段交给界面
   * 等于让密钥有机会在渲染层被顺手记进日志。片段围绕命中词取前后各一段。
   */
  searchMessages(input: {
    query: string;
    projectId?: string | null;
    since?: string | null;
    until?: string | null;
    limit?: number;
  }): {
    messages: Array<{
      messageId: string; sessionId: string; sessionTitle: string;
      role: string; snippet: string; createdAt: string;
    }>;
    sessions: Array<{ sessionId: string; title: string; projectId: string | null; updatedAt: string }>;
  } {
    const hits = this.storage.searchMessages(input.query, {
      projectId: input.projectId ?? null,
      since: input.since ?? null,
      until: input.until ?? null,
      limit: input.limit ?? 50,
    });
    const sessions = this.storage.searchSessionTitles(input.query, {
      projectId: input.projectId ?? null,
      limit: 20,
    });
    return {
      messages: hits.map((hit) => ({
        messageId: hit.messageId,
        sessionId: hit.sessionId,
        sessionTitle: redactSensitiveText(hit.sessionTitle),
        role: hit.role,
        snippet: buildRedactedSnippet(hit.snippet, input.query),
        createdAt: hit.createdAt,
      })),
      sessions: sessions.map(hit => ({ ...hit, title: redactSensitiveText(hit.title) })),
    };
  }

  // ------------------------------------------------------------ 便签纸条墙 IPC（M12-2）

  listScratchpadNotes(archived: boolean): ScratchpadNote[] {
    return this.storage.listScratchpadNotes(archived);
  }

  saveScratchpadNote(input: SaveScratchpadNoteInput): ScratchpadNote {
    return this.storage.saveScratchpadNote(input);
  }

  deleteScratchpadNote(noteId: string): boolean {
    return this.storage.deleteScratchpadNote(noteId);
  }

  // ------------------------------------------------------------ 定时唤醒 IPC（M12-1）

  listScopedBackgroundTasks(sessionId: string): ScopedBackgroundTaskSummary[] {
    const children = new Map<string, string | null>();
    for (const run of this.storage.listSubagentRuns(sessionId)) {
      if (run.childSessionId) children.set(run.childSessionId, run.agentName || run.agentSlug || null);
    }
    const tasks: ScopedBackgroundTaskSummary[] = [];
    for (const task of this.backgroundTasks.list()) {
      const own = task.sessionId === sessionId;
      if (!task.sessionId || (!own && !children.has(task.sessionId))) continue;
      const { taskId, command, shell, status, exitCode, signal, startedAt, endedAt, stdoutLines, stderrLines } = task;
      tasks.push({
        taskId, command, shell, status, exitCode, signal, startedAt, endedAt, stdoutLines, stderrLines,
        sessionId: task.sessionId, ownerSessionId: sessionId, sourceKind: own ? 'session' : 'subagent',
        sourceLabel: own ? null : children.get(task.sessionId) ?? null,
      });
    }
    return tasks.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running')
      || b.startedAt.localeCompare(a.startedAt));
  }

  getBackgroundTaskTail(input: { sessionId: string; taskId: string; tailLines?: number }): ScopedBackgroundTaskDetail {
    const task = this.listScopedBackgroundTasks(input.sessionId).find(item => item.taskId === input.taskId);
    if (!task) throw notFound('BackgroundTask', input.taskId);
    const lines = Math.min(200, Math.max(1, Math.trunc(input.tailLines ?? 80) || 1));
    const detail = this.backgroundTasks.getStatus(task.taskId, lines);
    return {
      ...task, stdoutTail: redactSensitiveText(detail.stdoutTail), stderrTail: redactSensitiveText(detail.stderrTail),
      stdoutTruncated: detail.stdoutTruncated, stderrTruncated: detail.stderrTruncated,
    };
  }

  subscribeBackgroundTasks(listener: (event: BackgroundTaskChangeEvent) => void): () => void {
    return this.backgroundTasks.subscribe(listener);
  }

  listSessionTimers(sessionId: string): SessionTimerSnapshot[] {
    return this.sessionTimers.list(sessionId);
  }

  cancelSessionTimer(timerId: string): boolean {
    return this.sessionTimers.cancel(timerId) !== null;
  }

  /**
   * 立即唤醒：把定时器的提示词作为内部消息喂回会话，并把它标成 fired。
   *
   * 先落 fired 再唤醒（与到点扫描同一条纪律）：唤醒崩了也不会下次又响一遍。
   */
  wakeSessionNow(timerId: string): Promise<boolean> {
    return this.sessionTimers.wakeNow(timerId);
  }

  /**
   * 重启巡检时超宽限被标 `expired` 的定时器（M12-1）。
   *
   * 留成只读快照而不是丢掉：界面要据此在顶部给一句「有 N 个定时唤醒已过期」的轻提示，
   * 否则用户只会以为闹钟丢了。
   */
  readonly expiredSessionTimers: readonly unknown[];

  /** 本地插件宿主；桌面端提供，CLI 不加载插件。 */
  readonly pluginHost: PluginHost | null;

  readonly pluginSigningStore: PluginSigningStore | null;

  readonly localMarketplace: LocalMarketplaceService | null;

  readonly officialCatalog: OfficialPluginCatalogService | null;

  readonly personalScheduleService: PersonalScheduleService;

  readonly ownedCreatedSubdirs: readonly string[];

  /** 会话独立 Worktree（B3-2）：建/清理/元数据，宿主层唯一入口。 */
  private readonly sessionWorktrees: SessionWorktreeManager;

  private readonly appVersion: string;

  private readonly electronVersion: string | null;

  private readonly chromeVersion: string | null;

  private disposed = false;
  private teamMaintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private shutdownFlush: Promise<void> | null = null;

  private migrationFrozen = false;

  private pinnedRuntimeDirFd: number | null = null;

  private readonly pluginsReadyPromise: Promise<void>;

  /**
   * 成员审批监听清理器（board #208 P0-2）。
   *
   * 为什么用「清理器数组」而不是直接存 Map：成员会话订阅表是在 `create()` 的闭包里
   * 建的（要访问 storage/service），实例构造时它还没建好；把清理动作注册进来，
   * dispose 时统一执行，顺序与生命周期都不用猜。
   */
  private readonly approvalWatchDisposers: Array<() => void> = [];

  private readonly searchCredentials: CredentialPort;
  private readonly getTrackedSecretsFn: () => string[];
  private readonly clearTrackedSecretsFn: () => void;
  private readonly catalog: ProviderCatalogService;
  private readonly timeTravelPorts: TimeTravelPorts;
  private readonly schedules: ScheduleAndStickerRunner;
  private win32WorkerRetained = false;

  private constructor(params: {
    kind: 'desktop' | 'cli';
    layout: HostDataLayout;
    pathPolicy: PathPolicyConfig;
    storage: SqliteStorage;
    settingsStore: AppSettingsStore;
    credentialPort: CredentialPort;
    vault: VaultService | null;
    searchCredentials: CredentialPort;
    executionGate: ExecutionGate;
    timeTravelPorts: TimeTravelPorts;
    toolExecutor: ToolExecutor;
    service: SessionService;
    reviewService: CodeReviewService;
    teamService: TeamService;
    teamIpc: DesktopTeamActions;
    subagentService: SubagentService;
    subagentIpc: DesktopSubagentActions;
    memoryService: MemoryService;
    memoryIpc: DesktopMemoryActions;
    skillRegistry: SkillRegistry;
    ruleRegistry: RuleRegistry;
    skillIpc: DesktopSkillActions;
    commandRegistry: CommandRegistry;
    commandIpc: DesktopCommandActions;
    hookEngine: HookEngine;
    hookIpc: DesktopHookActions;
    mcpManager: McpClientManager;
    approvalWatchDisposers: Array<() => void>;
    ptyHost: PtyHostService | null;
    backgroundTasks: BackgroundTaskManager;
    pluginHost: PluginHost | null;
    pluginSigningStore: PluginSigningStore | null;
    localMarketplace: LocalMarketplaceService | null;
    officialCatalog: OfficialPluginCatalogService | null;
    personalScheduleService: PersonalScheduleService;
    appVersion: string;
    electronVersion: string | null;
    chromeVersion: string | null;
    providerPort: ProviderPort;
    genericProvider: GenericMultiProtocolProvider | null;
    providerCapabilities?: ProviderHostCapabilities;
    networkApprover?: NetworkConnectionApprover;
    clock: ClockPort;
    ownedCreatedSubdirs?: readonly string[];
    pinnedRuntimeDirFd?: number | null;
    pluginsReadyPromise?: Promise<void>;
    sessionWorktrees: SessionWorktreeManager;
    sessionTimers: SessionTimerService;
    expiredSessionTimers: readonly unknown[];
    getTrackedSecrets?: () => string[];
    clearTrackedSecrets?: () => void;
  }) {
    this.kind = params.kind;
    this.layout = params.layout;
    this.pathPolicy = params.pathPolicy;
    this.clock = params.clock;
    this.storage = params.storage;
    this.settingsStore = params.settingsStore;
    this.credentialPort = params.credentialPort;
    this.vault = params.vault;
    params.genericProvider?.setSessionSecretsProvider((id?: string) => id
      ? (this.vault?.getSessionSecrets(id) ?? [])
      : (this.vault?.getAllSessionSecrets() ?? []));
    this.searchCredentials = params.searchCredentials;
    this.executionGate = params.executionGate;
    this.timeTravelPorts = params.timeTravelPorts;
    this.toolExecutor = params.toolExecutor;
    this.toolExecutor.attachBtwHandback?.((context, args) => {
      const { sessionId, turnId, callId } = context;
      const lease = this.storage.getSessionLease(sessionId);
      const session = this.storage.getSession(sessionId);
      if (!lease || session?.activeTurnId !== turnId || lease.holderProcessId !== this.service.processId) {
        throw validationError(t('errors.runtime.btwTurnEnded'));
      }
      const proposal = this.storage.withSessionLease(sessionId, lease.leaseToken,
        () => proposeBtwHandback(this.storage, sessionId, args));
      this.service.emitEvent({ sessionId, turnId, callId, owner: { kind: 'main', id: callId, label: null },
        type: 'btw.handback_proposed', payload: proposal });
      return { ...proposal, status: 'awaiting_confirmation' };
    });
    this.service = params.service;
    if (this.kind === 'desktop') enableInteractiveLoopPrompts(this.service);
    this.reviewService = params.reviewService;
    this.service.setCommandShellCleanup(this.toolExecutor.closeCommandShell);
    this.service.setSessionCredentialInvalidated((sessionId) => {
      this.vault?.revokeSession(sessionId);
    });
    this.service.executeCommandDirect = (input, context) => this.toolExecutor.executeTool('run_command', input, {
      ...context, bypassSandboxOnce: true, directRetryInput: input,
    });
    this.teamService = params.teamService;
    this.teamIpc = params.teamIpc;
    this.subagentService = params.subagentService;
    this.subagentIpc = params.subagentIpc;
    this.memoryService = params.memoryService;
    this.memoryIpc = params.memoryIpc;
    this.skillRegistry = params.skillRegistry;
    this.ruleRegistry = params.ruleRegistry;
    this.skillIpc = params.skillIpc;
    this.commandRegistry = params.commandRegistry;
    this.commandIpc = params.commandIpc;
    this.hookEngine = params.hookEngine;
    this.hookIpc = params.hookIpc;
    this.mcpManager = params.mcpManager;
    this.approvalWatchDisposers = params.approvalWatchDisposers;
    this.ptyHost = params.ptyHost;
    this.backgroundTasks = params.backgroundTasks;
    this.sessionTimers = params.sessionTimers;
    this.expiredSessionTimers = params.expiredSessionTimers;
    this.pluginHost = params.pluginHost;
    this.pluginSigningStore = params.pluginSigningStore;
    this.localMarketplace = params.localMarketplace;
    this.officialCatalog = params.officialCatalog;
    this.personalScheduleService = params.personalScheduleService;
    this.appVersion = params.appVersion;
    this.electronVersion = params.electronVersion;
    this.chromeVersion = params.chromeVersion;
    this.ownedCreatedSubdirs = params.ownedCreatedSubdirs ?? [];
    this.pinnedRuntimeDirFd = params.pinnedRuntimeDirFd ?? null;
    this.pluginsReadyPromise = params.pluginsReadyPromise ?? Promise.resolve();
    this.sessionWorktrees = params.sessionWorktrees;
    this.getTrackedSecretsFn = params.getTrackedSecrets ?? (() => []);
    this.clearTrackedSecretsFn = params.clearTrackedSecrets ?? (() => undefined);
    this.catalog = new ProviderCatalogService(
      this, params.genericProvider, params.providerPort, params.providerCapabilities, params.clock, () => this.disposed,
    );
    this.schedules = new ScheduleAndStickerRunner(
      this, params.genericProvider, params.providerPort, params.clock, () => this.disposed, () => this.migrationFrozen,
    );
    this.scheduleTeamMaintenance();
    if (this.kind === 'desktop') {
      this.startPersonalScheduleLoop();
    }
    void this.refreshKnownSecrets();
    retainWin32HandleWorker();
    this.win32WorkerRetained = true;
  }

  async refreshKnownSecrets(): Promise<void> {
    if (this.disposed) return;
    try {
      const ids = new Set<string>([
        FIRECRAWL_CREDENTIAL_ID,
        'deepseek',
        'default',
        ...this.storage.listProviderConfigs().map((cfg) => cfg.id),
      ]);
      for (const id of ids) {
        if (this.disposed) return;
        if (id === FIRECRAWL_CREDENTIAL_ID) {
          await this.searchCredentials.getKey(id).catch(() => null);
        } else {
          await this.credentialPort.getKey(id).catch(() => null);
        }
      }
    } catch {
      // ignore startup credential preload errors
    }
  }

  getKnownSecrets(): string[] {
    return this.getTrackedSecretsFn();
  }

  async waitForPluginsReady(): Promise<void> {
    await this.pluginsReadyPromise;
  }

  private resolveEffectiveScheduleTarget(task: {
    providerId: string | null;
    modelId: string | null;
  }): { providerId: string; modelId: string } {
    return this.schedules.resolveEffectiveScheduleTarget(task);
  }

  private buildScheduleExecutor(): PersonalScheduleExecutor {
    return this.schedules.buildScheduleExecutor();
  }

  private startPersonalScheduleLoop(): void {
    return this.schedules.startPersonalScheduleLoop();
  }

  savePersonalSchedule(input: SavePersonalScheduleInput): PersonalScheduleTask {
    return this.schedules.savePersonalSchedule(input);
  }

  deletePersonalSchedule(id: string): { deleted: boolean } {
    return this.schedules.deletePersonalSchedule(id);
  }

  togglePersonalSchedule(id: string, enabled: boolean): PersonalScheduleTask {
    return this.schedules.togglePersonalSchedule(id, enabled);
  }

  async runPersonalScheduleNow(id: string): Promise<PersonalScheduleRun> {
    return this.schedules.runPersonalScheduleNow(id);
  }

  async runStickerAiTagging(input?: {
    limit?: number;
    onlyUntagged?: boolean;
  }): Promise<{ tagged: number; skipped: number; failed: number; message: string }> {
    return this.schedules.runStickerAiTagging(input);
  }

  /**
   * 后台巡检（M4 切片 6）：到点兑现团队定时器、跑监哨巡检。
   *
   * 为什么需要独立心跳而不是只靠 `armTimer`：`setTimeout` 的最长等待约 24.8 天，
   * 更远的 cron 只能分段重挂；进程休眠/时钟跳变也会让单次挂载错过。这里用一条 30 秒的
   * 低频巡检兜底（`sweepTimers` 按 `next_fire_at <= now` 查询，天然幂等），
   * 让「设了定时唤醒」不等于「只有进程一直醒着才会响」。
   *
   * 间隔取 30 秒：cron 的最小粒度是分钟，30 秒足以让任意定时器最多晚半分钟；
   * 再密就是白烧 CPU。unref 保证它不会成为进程不退出的理由。
   */
  private scheduleTeamMaintenance(): void {
    if (typeof setInterval !== 'function') return;
    const intervalMs = 30_000;
    const handle = this.teamMaintenanceTimer = setInterval(() => {
      if (this.disposed) return;
      try {
        this.teamService.runMaintenance();
      } catch {
        // 巡检失败不影响主功能：下一次心跳会再试
      }
    }, intervalMs);
    (handle as unknown as { unref?: () => void }).unref?.();
  }

  static create(options: HostAppRuntimeOptions): HostAppRuntime {
    const bindings: RuntimeBindings = { serviceRef: null, genericProviderRef: null, runtimeRef: null };
    const base = openRuntimeStorage(options, readPackageVersion);
    const gate = createRuntimeGate(options, (id) => team.teamService.peerWorkspaceRoots(id), bindings, base);
    const team = createTeamRuntime(base);
    const plugins = createPluginRuntime(options, base);
    const registries = createRegistries(options, bindings, plugins, base);
    const agents = createAgentServices(options, bindings, base, registries, team);
    const tools = createRuntimeTools(options, registries, gate, base, plugins, team, agents);
    const model = createRuntimeProvider(options, bindings, base, gate, tools);
    const service = createRuntimeSession(bindings, tools, base, model, registries, gate);
    const review = createReviewRuntime(options, bindings, base, tools, model);
    attachSessionServices(service, team, agents, base);
    /**
     * 主会话定时唤醒（M12-1）：服务要 SessionService 的 `wake` 回调，执行器又要这个服务，
     * 所以两边都走晚绑定。绑完才暴露 `schedule_wakeup`，避免模型拿到假入口。
     */
    const sessionTimers = new SessionTimerService({
      storage: base.storage,
      clock: base.clock,
      wake: (timer) => service.dispatchInternalWakeup({
        sessionId: timer.sessionId, prompt: timer.prompt, timerId: timer.id,
      }),
    });
    service.attachSessionTimers(sessionTimers);
    tools.toolExecutor.attachSessionTimers?.(sessionTimers);
    /**
     * 后台任务结束 → 按 `cancel_token` 精确取消定时器。
     *
     * 只按 taskId 匹配：主会话定的可能是「等这个任务」，也可能是「等别的东西」，
     * 按 id 取消才不会误杀别人的闹钟；`any` / `never` 条件由用户发话那条路取消。
     */
    base.backgroundTasks.attachFinishedListener((event) => {
      if (!event.sessionId) return;
      service.notifyTimerSender(event.sessionId, event.taskId);
    });
    // 重启巡检：恢复未到点的句柄，超宽限的标 expired（界面据此给一句轻提示）。
    const timerRestore = sessionTimers.restore();
    const teamRoutes = createTeamIpc(team, service, agents, base);
    const ecosystemIpc = createEcosystemIpc(agents, service, base, teamRoutes, registries);

    const {
      layout, clock, pathPolicy, storage, settingsStore, providerCredentials, backgroundTasks,
      resolvedAppVersion, ownedCreatedSubdirs, pinnedRuntimeDirFd,
    } = base;
    const { executionGate } = gate;
    const { toolExecutor } = tools;
    const { teamIpc, approvalWatchDisposers } = teamRoutes;
    const { teamService } = team;
    const {
      subagentIpc, memoryIpc, skillIpc, commandIpc, hookIpc,
    } = ecosystemIpc;
    const { subagentService, memoryService } = agents;
    const {
      skillRegistry, ruleRegistry, commandRegistry, hookEngine, mcpManager,
    } = registries;
    const {
      ptyHost, providerPort, genericProvider, providerCapabilities,
    } = model;
    const {
      pluginHost, pluginSigningStore, localMarketplace, officialCatalog, pluginsReadyPromise,
    } = plugins;
    const personalScheduleService = new PersonalScheduleService({
      dataDir: layout.baseDataDir,
      clock,
      wakeLock: options.scheduleWakeLock,
    });
    const sessionWorktrees = createSessionWorktreeManager({
      dataDir: layout.baseDataDir,
      dbPath: layout.dbPath,
      pathPolicy,
      state: storage,
      closeSessionTerminals: model.closeSessionTerminals,
      now: () => clock.nowIso(),
    });
    const runtime = new HostAppRuntime({
      kind: options.kind,
      layout,
      pathPolicy,
      storage,
      settingsStore,
      credentialPort: providerCredentials,
      vault: options.kind === 'desktop' && options.safeStorage
        ? new VaultService(
          layout.credentialsDir, options.safeStorage, () => clock.nowMs(),
          () => !bindings.runtimeRef?.migrationFrozen,
          process.platform === 'win32' ? path.join(layout.baseDataDir, 'electron-userdata') : undefined,
          (sessionId) => {
            const session = storage.getSession(sessionId);
            if (!session || session.deletedAt || session.archivedAt) return false;
            if (session.kind !== 'main' && session.parentSessionId) {
              const parent = storage.getSession(session.parentSessionId);
              return Boolean(parent && !parent.deletedAt && !parent.archivedAt);
            }
            return true;
          },
        ) : null,
      searchCredentials: base.credentialPort,
      timeTravelPorts: { snapshots: gate.fileSnapshots, trashPath: options.trashPath },
      executionGate,
      toolExecutor,
      service,
      reviewService: review.reviewService,
      teamIpc,
      teamService,
      subagentIpc,
      subagentService,
      memoryIpc,
      memoryService,
      skillRegistry,
      ruleRegistry,
      skillIpc,
      commandRegistry,
      commandIpc,
      hookEngine,
      hookIpc,
      mcpManager,
      approvalWatchDisposers,
      ptyHost,
      backgroundTasks,
      sessionTimers,
      expiredSessionTimers: timerRestore.expired,
      appVersion: resolvedAppVersion,
      electronVersion:
        options.electronVersion !== undefined
          ? options.electronVersion
          : process.versions.electron ?? null,
      chromeVersion:
        options.chromeVersion !== undefined
          ? options.chromeVersion
          : process.versions.chrome ?? null,
      providerPort,
      genericProvider,
      providerCapabilities,
      networkApprover: options.networkApprover,
      pluginHost,
      pluginSigningStore,
      localMarketplace,
      officialCatalog,
      personalScheduleService,
      clock,
      ownedCreatedSubdirs,
      pinnedRuntimeDirFd,
      pluginsReadyPromise,
      sessionWorktrees,
      getTrackedSecrets: base.getTrackedSecrets,
      clearTrackedSecrets: base.clearTrackedSecrets,
    });
    bindings.runtimeRef = runtime;
    return runtime;
  }

  clearSessionReviews(sessionId: string): void {
    this.reviewService.cancelReview(sessionId);
    this.reviewService.clearSessionReports(sessionId);
  }

  saveSyncedModels(providerId: string, models: ModelMetadata[]): void {
    return this.catalog.saveSyncedModels(providerId, models);
  }

  clearSyncedModels(providerId: string): void {
    return this.catalog.clearSyncedModels(providerId);
  }

  getDefaultWorkspaceDir(): string {
    return getDefaultWorkspaceDir(this);
  }

  private validateDefaultWorkspaceDir(rawDir: string): string {
    return validateDefaultWorkspaceDir(this, rawDir);
  }

  runEcosystemDoctor(sessionId?: string) {
    return runEcosystemDoctor(this, sessionId);
  }

  getAppInfo(): DesktopAppInfo {
    return getAppInfo(this, this.appVersion, this.electronVersion, this.chromeVersion);
  }

  listAvailableShells(): DesktopShellId[] {
    return this.ptyHost ? this.ptyHost.listAvailableShellIds() : [];
  }

  getPendingApprovals(sessionId: string): Promise<ApprovalRequest[]> {
    return Promise.resolve(this.service.listPendingApprovals(sessionId));
  }

  getActiveTaskSummary(): {
    activeSessions: number;
    runningSubagents: number;
    activeTeamMembers: number;
    runningBackgroundTasks: number;
    total: number;
  } {
    return getActiveTaskSummary(this);
  }

  getUsageStatsOverview(rangeDays: 7 | 30 = 7): UsageStatsOverview {
    return this.storage.getUsageStatsOverview({ rangeDays });
  }

  getProjectSessionCounts(): ProjectSessionCounts[] {
    return this.storage.listProjectSessionCounts();
  }

  getNewSessionDraft(): string {
    return getNewSessionDraft(this);
  }

  saveNewSessionDraft(text: string): { saved: boolean } {
    return saveNewSessionDraft(this, this.migrationFrozen, text);
  }

  previewDataDirMigration(targetDir: string): DataDirMigrationPreview {
    return previewDataDirMigration(this, targetDir);
  }

  migrateDataDir(
    targetDir: string,
    options?: {
      newSessionDraft?: string;
      testFailFinishCommitPendingDelete?: boolean;
    },
  ): DataDirMigrationResult {
    return migrateDataDir(this, this.migrationFrozen, (frozen) => {
      this.migrationFrozen = frozen;
      if (frozen) this.vault?.revokeAll();
    }, () => this.startPersonalScheduleLoop(), targetDir, options);
  }

  async copyText(text: string): Promise<void> {
    return copyText(text);
  }

  async copyImage(input: { path: string }): Promise<void> {
    return copyImage(this, input);
  }

  hasFirecrawlKey(): Promise<boolean> {
    return this.searchCredentials.hasKey(FIRECRAWL_CREDENTIAL_ID);
  }

  async setFirecrawlKey(key: string | null): Promise<boolean> {
    if (this.migrationFrozen) throw validationError(t('errors.runtime.searchSettingsFrozen'));
    assertDataDirWritableForRuntime(this.layout.baseDataDir, t('errors.runtime.searchKeyChange'));
    if (key === null) {
      await this.searchCredentials.deleteKey(FIRECRAWL_CREDENTIAL_ID);
      return false;
    }
    if (key.length > 4096 || !/^[!-~]+$/.test(key)) throw validationError(t('errors.runtime.firecrawlKeyInvalid'));
    await this.searchCredentials.setKey(FIRECRAWL_CREDENTIAL_ID, key);
    return true;
  }

  getSettings(): AppSettings {
    return this.settingsStore.load();
  }

  private async planTimeTravel(input: MultiFacetTimeTravelInput): Promise<{ preview: TimeTravelPreview; fileRevision: string }> {
    const session = this.requirePermissionSession(input.sessionId);
    const messages = this.storage.listMessages(session.id);
    const anchor = messages.findIndex(message => message.id === input.messageId);
    if (anchor < 0) throw notFound('Message', input.messageId);
    const mode = input.mode ?? 'files_and_branch';
    const files = mode === 'branch_only' ? { entries: [], revision: '' }
      : await this.service.previewTimeTravel(input, { ...this.timeTravelPorts, pathPolicy: this.getPathPolicy() });
    const commandRan = messages.slice(anchor + 1).some(message => message.role === 'tool' && message.toolName === 'run_command');
    const revision = createHash('sha256').update(JSON.stringify({ mode, anchor: input.messageId,
      sessionId: session.id, lastMessage: messages.at(-1)?.id, fileRevision: files.revision, commandRan })).digest('hex');
    return { fileRevision: files.revision, preview: { ...files, revision, mode,
      ...(commandRan ? { commandSideEffectNotice: t('errors.runtime.travelCommandSideEffects') } : {}) } };
  }

  async previewTimeTravel(input: MultiFacetTimeTravelInput): Promise<TimeTravelPreview> {
    const lease = this.storage.getSessionLease(input.sessionId);
    if (lease && lease.expiresAt > this.clock.nowIso()) throw validationError(t('errors.session.travelBusy'));
    return (await this.planTimeTravel(input)).preview;
  }

  async applyTimeTravel(input: ConfirmMultiFacetTimeTravelInput): Promise<TimeTravelResult> {
    if (this.migrationFrozen) throw validationError(t('errors.runtime.timeTravelFrozen'));
    assertDataDirWritableForRuntime(this.layout.baseDataDir, t('errors.runtime.timeTravelAction'));
    const leaseToken = randomUUID();
    const lease = this.storage.acquireSessionLease({ sessionId: input.sessionId, holderProcessId: this.service.processId,
      leaseToken, ttlMs: 60_000 });
    if (!lease.acquired) throw validationError(t('errors.session.travelBusy'));
    try {
      const { preview, fileRevision } = await this.planTimeTravel(input);
      if (preview.revision !== input.revision) throw validationError(t('errors.session.travelPreviewStale'));
      const session = this.requirePermissionSession(input.sessionId);
      const mode = preview.mode!;
      if (mode === 'branch_only') {
        const fork = this.storage.withSessionLease(session.id, leaseToken,
          () => this.storage.forkSession({ sessionId: session.id, atMessageId: input.messageId }));
        return { session: fork, entries: [], outcomes: [], branched: true, mode };
      }
      // 旧的文件回滚入口在完成时调用 forkSession。仅文件模式沿用它的快照校验与冲突保护，
      // 并将收尾操作限定为返回原会话。
      const renew = () => !this.disposed && this.storage.heartbeatSessionLease({ sessionId: session.id, leaseToken, ttlMs: 60_000 });
      const heartbeat = setInterval(renew, 10_000);
      heartbeat.unref?.();
      const storage = new Proxy(this.storage, {
        get(target, key) {
          if (key === 'forkSession') return (anchor: { sessionId: string; atMessageId: string }) =>
            target.withSessionLease(session.id, leaseToken, () => mode === 'files_only' ? session : target.forkSession(anchor));
          const member: unknown = Reflect.get(target, key);
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
      try {
        const result = await applyFileRollback(storage, { ...input, revision: fileRevision },
          { ...this.timeTravelPorts, pathPolicy: this.getPathPolicy() }, () => !renew());
        return { ...result, branched: result.session.id !== session.id, mode };
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      this.storage.releaseSessionLease({ sessionId: input.sessionId, leaseToken });
    }
  }

  async rewriteSessionMessage(input: RewriteSessionMessageInput): Promise<RewriteSessionMessageResult> {
    if (this.migrationFrozen) throw validationError(t('errors.runtime.timeTravelFrozen'));
    assertDataDirWritableForRuntime(this.layout.baseDataDir, t('errors.runtime.timeTravelAction'));
    const source = this.requirePermissionSession(input.sessionId);
    const messages = this.storage.listMessages(source.id);
    const index = messages.findIndex(message => message.id === input.messageId &&
      message.role === 'user' && message.visibility !== 'internal');
    if (source.kind !== 'main' || source.archivedAt || index < 0) {
      throw validationError(t('errors.runtime.rewriteInvalid'));
    }
    const text = input.text?.trim() ?? messages[index]!.content;
    if (input.resend && !text.trim()) throw validationError(t('errors.runtime.rewriteInvalid'));
    if (source.activeTurnId) {
      this.service.stop(source.id);
      const deadline = performance.now() + 1500;
      while (this.storage.getSessionLease(source.id) && performance.now() < deadline) await delay(25);
    }
    const session = this.storage.withUncontestedTurnWrite(source.id, null, () => {
      const current = this.requirePermissionSession(source.id);
      if (current.activeTurnId || current.archivedAt || this.migrationFrozen) {
        throw validationError(t('errors.session.travelBusy'));
      }
      const before = messages[index - 1];
      const fork = before ? this.storage.forkSession({ sessionId: source.id, atMessageId: before.id })
        : this.storage.createSession({ kind: 'main',
          projectId: source.projectId, title: source.title, workspaceRoot: source.workspaceRoot,
          permissionMode: source.permissionMode, providerId: source.providerId, modelId: source.modelId });
      this.storage.setAppState(`session:rewriteSource:${fork.id}`, { sessionId: source.id, messageId: input.messageId });
      this.storage.saveDraft(fork.id, text);
      this.service.setSessionArchived({ sessionId: source.id, archived: true });
      return this.storage.getSession(fork.id)!;
    });
    const sent = input.resend ? await this.service.send({ sessionId: session.id, text, clearDraft: true }) : null;
    return { session: this.storage.getSession(session.id) ?? session, archivedSessionId: source.id, sent };
  }

  getPathPolicy(): PathPolicyConfig {
    return this.executionGate.getPathPolicy() ?? this.pathPolicy;
  }

  // ------------------------------------------------ 会话独立 Worktree（B3-2）

  /** 探测项目目录是不是 git 仓库（界面据此决定是否显示「在独立 Worktree 中新建」）。 */
  async inspectProjectGit(projectId: string): Promise<ProjectGitInfo> {
    const project = this.storage.getProject(projectId);
    if (!project) throw notFound('Project', projectId);
    return this.sessionWorktrees.inspectProjectGit(project.rootPath);
  }

  /**
   * 新建会话并同时建它的独立 git Worktree。
   *
   * **原子**：先建副本、再建会话、最后绑定元数据；会话建失败就把副本删回去，
   * 副本建失败就根本不建会话。任何一步都不允许「降级回主仓」——
   * 那会让用户以为在隔离副本里干活，实际改的是主仓。
   */
  async createSessionInWorktree(input: CreateSessionWorktreeInput): Promise<CreateSessionWorktreeResult> {
    const project = this.storage.getProject(input.projectId);
    if (!project) throw notFound('Project', input.projectId);
    const git = await this.sessionWorktrees.inspectProjectGit(project.rootPath);
    if (!git.isGitRepo) {
      throw validationError(
        t('errors.runtime.worktreeNotRepository', { path: project.rootPath }),
      );
    }
    const created = await this.sessionWorktrees.create({
      projectRoot: project.rootPath,
      branch: input.branch,
    });
    let session;
    try {
      session = this.service.createSession({
        projectId: project.id,
        title: input.title,
        workspaceRoot: created.path,
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.workMode ? { workMode: input.workMode } : {}),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      try {
        await this.sessionWorktrees.discard(created);
      } catch (rollbackErr) {
        const detail = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        throw validationError(
          t('errors.hostStage.worktreeRollback', { reason, detail, path: created.path }),
        );
      }
      throw err;
    }
    return { session, worktree: this.sessionWorktrees.bindSession(session.id, created) };
  }

  /**
   * 清理会话的 Worktree 副本（会话保留）。
   *
   * 先关终端与命令 shell，再盘点未提交改动；`force=false` 且有改动时**报错要求确认**，
   * 一个字节都不删。成功后标记 `cleanedAt`，该会话随即禁发消息与工作台写入。
   */
  async cleanupSessionWorktree(input: {
    sessionId: string;
    force: boolean;
  }): Promise<SessionWorktreeInfo | null> {
    const session = this.storage.getSession(input.sessionId);
    if (!session) throw notFound('Session', input.sessionId);
    return this.sessionWorktrees.cleanup(input);
  }

  /** 读会话的 Worktree 元数据；没有（或已随永久删除清掉）时为 null。 */
  getSessionWorktree(sessionId: string): SessionWorktreeInfo | null {
    return this.sessionWorktrees.readInfo(sessionId);
  }

  /**
   * 永久删除后的副本收尾（由 `onPermanentSessionDeleted` 触发）。
   *
   * 有未提交改动时**保留副本**：永久删除已经不可逆，再把没提交过的活一起删掉，
   * 等于替用户做了「丢掉」的决定。
   */
  purgeSessionWorktree(
    sessionId: string,
    snapshot: SessionWorktreeInfo | null,
  ): Promise<SessionWorktreePurgeResult> {
    return this.sessionWorktrees.purgeForPermanentDelete(sessionId, snapshot);
  }

  getExtraRoots(): string[] {
    return [...(this.getPathPolicy().extraRoots ?? [])];
  }

  private requirePermissionSession(sessionId: string) {
    const session = this.storage.getSession(sessionId);
    if (!session || session.deletedAt) throw notFound('Session', sessionId);
    return session;
  }

  listSessionGrants(sessionId: string): SessionPathGrant[] {
    this.requirePermissionSession(sessionId);
    return this.executionGate.listSessionGrants(sessionId);
  }

  grantSessionPath({ sessionId, targetPath, access }: SessionPathGrantInput): SessionPathGrant[] {
    const session = this.requirePermissionSession(sessionId);
    if (!resolveExternalGrant(targetPath, session.workspaceRoot, this.getPathPolicy())) {
      throw validationError(t('errors.runtime.sessionDirectoryGrantForbidden'));
    }
    const { rejected } = this.executionGate.grantSessionPath({ sessionId, targetPath, access });
    if (rejected) throw validationError(rejected);
    return this.listSessionGrants(sessionId);
  }

  revokeSessionGrant(input: SessionPathRevokeInput): SessionPathGrant[] {
    const source = input.inheritedFrom ?? null;
    const grant = this.listSessionGrants(input.sessionId).find((item) =>
      item.inheritedFrom === source && item.root === input.root && item.commandPrefix === input.commandPrefix);
    if (grant) this.executionGate.revokeSessionGrant(source ?? input.sessionId, grant.root, grant.commandPrefix);
    return this.listSessionGrants(input.sessionId);
  }

  clearSessionGrants(sessionId: string): SessionPathGrant[] {
    for (const grant of this.listSessionGrants(sessionId)) {
      this.executionGate.revokeSessionGrant(grant.inheritedFrom ?? sessionId, grant.root, grant.commandPrefix);
    }
    this.executionGate.clearSessionGrants(sessionId);
    return this.listSessionGrants(sessionId);
  }

  inspectExternalPaths(input: ExternalPathsInput): ExternalPathCandidate[] {
    const session = this.requirePermissionSession(input.sessionId);
    const policy = this.getPathPolicy();
    const allowReadOnly = !!policy.strictExternalReadApproval ||
      !['full', 'autoEdit', 'smart'].includes(session.permissionMode);
    const candidates = new Map<string, ExternalPathCandidate>();
    for (const rawPath of input.paths) {
      const target = resolveExternalGrant(rawPath, session.workspaceRoot, policy);
      if (!target || candidates.has(target.root) ||
        this.executionGate.hasPathGrant(input.sessionId, target.targetPath, 'L2', 'ro')) continue;
      candidates.set(target.root, { ...target, allowReadOnly });
    }
    return [...candidates.values()];
  }

  respondApproval(input: SubmitApprovalInput): void {
    if (input.decision === 'denied') return this.service.submitInteractiveApproval(input);
    const session = this.requirePermissionSession(input.sessionId);
    const request = this.service.listPendingApprovals(input.sessionId).find((item) => item.id === input.approvalId);
    if (!request) throw notFound('PendingApproval', input.approvalId);
    if (Date.parse(request.expiresAt) <= this.clock.nowMs()) throw validationError(t('errors.runtime.approvalExpired'));

    const { actionType, normalizedPath, toolName } = request.action;
    const access = approvalPathAccess(request.action);
    const scope = input.grantScope ?? 'once';
    if (request.permissionGrant) {
      if (scope !== 'once' && !(scope === 'session' && request.permissionGrant.duration === 'session')) {
        throw validationError(t('errors.runtime.approvalScopeUnsupported'));
      }
      // 工具收到审批后按签名与实时会话状态复验，再应用卡片本身声明的授权。
      return this.service.submitInteractiveApproval(input);
    }
    const policy = this.getPathPolicy();
    const isCommand = toolName === 'run_command' && (actionType === 'exec' || actionType === 'crossWorkspace');
    if (isCommand && scope === 'session' && request.commandGrant?.prefix) {
      return this.executionGate.approveSessionCommandPrefix(request, () => this.service.submitInteractiveApproval(input));
    }
    const live = (access || isCommand) && normalizedPath
      ? recheckApprovalTarget(normalizedPath, session.workspaceRoot, policy)
      : null;
    const wasSensitive = request.pathTier === 'L1' || (isCommand && request.isProtectedPath);
    if (live?.tier === 'L1' && !wasSensitive) {
      throw validationError(t('errors.runtime.approvalPathSensitive'));
    }
    if (scope !== 'once') {
      if (!access || !normalizedPath || !live || live.tier !== request.pathTier || !request.grantScopeRoot) {
        throw validationError(t('errors.runtime.approvalScopeUnsupported'));
      }
      if (access === 'rw') {
        const denial = this.teamService.describeWriteDenial(session.id) ?? this.subagentService.describeWriteDenial(session.id);
        if (denial || session.permissionMode === 'readOnly' || session.workMode === 'plan') {
          throw approvalDenied(denial ?? t('errors.runtime.approvalWriteForbidden'));
        }
      }
      const grantRoot = request.grantScopeRoot;
      if (live.tier === 'L1') {
        if (scope !== 'session' || path.relative(grantRoot, live.canonicalPath) !== '' ||
          isProhibitedGrantRoot(live.canonicalPath, policy, true).prohibited) {
          throw validationError(t('errors.runtime.approvalSensitiveSingleTarget'));
        }
      } else {
        const target = resolveExternalGrant(normalizedPath, session.workspaceRoot, policy);
        if (!target || path.relative(grantRoot, target.root) !== '') {
          throw validationError(t('errors.runtime.approvalDirectoryChanged'));
        }
      }
      if (scope === 'session') {
        const { rejected } = this.executionGate.grantSessionPath({
          sessionId: session.id, targetPath: normalizedPath, access, allowSensitiveTarget: live.tier === 'L1',
        });
        if (rejected) throw validationError(rejected);
      } else {
        const roots = this.settingsStore.load().permanentExternalRoots;
        const existing = roots.find((entry) => path.relative(grantRoot, entry.path) === '');
        if (!existing || (existing.access === 'ro' && access === 'rw')) {
          this.updateSettings({ permanentExternalRoots: [
            ...roots.filter((entry) => entry !== existing), { path: grantRoot, access },
          ] });
        }
      }
    }
    this.service.submitInteractiveApproval(input);
  }

  updateSettings(patch: AppSettingsPatch): AppSettings {
    if (this.migrationFrozen) {
      throw validationError(t('errors.runtime.settingsFrozen'));
    }
    assertDataDirWritableForRuntime(this.layout.baseDataDir, t('errors.runtime.settingsChange'));
    const normalizedPatch: AppSettingsPatch =
      patch.defaultWorkspaceDir !== undefined
        ? {
            ...patch,
            defaultWorkspaceDir:
              patch.defaultWorkspaceDir === null
                ? null
                : this.validateDefaultWorkspaceDir(patch.defaultWorkspaceDir),
          }
        : patch;
    const updatesRoots = normalizedPatch.permanentExternalRoots !== undefined || normalizedPatch.extraRoots !== undefined;
    const next = this.settingsStore.update(normalizedPatch, (merged) => {
      if (normalizedPatch.sensitivePaths !== undefined) assertAbsolutePolicyPaths(merged.sensitivePaths);
      if (normalizedPatch.deniedPaths !== undefined) assertAbsolutePolicyPaths(merged.deniedPaths);
      if (updatesRoots) buildPathPolicy(this.pathPolicy, merged, true);
    });
    this.executionGate.setPathPolicy(buildPathPolicy(this.pathPolicy, next));
    this.executionGate.setAutoEditLimits(readSmartApprovalLimits(next));
    this.service.syncBackgroundCompactionSettings();
    if (patch.persistentShell === false || patch.commandSandboxMode !== undefined) this.toolExecutor.disposeCommandShells?.();
    if (patch.scheduleKeepAwake !== undefined) this.personalScheduleService.setKeepAwake(next.scheduleKeepAwake);
    return next;
  }

  async listModelMetadata(providerId?: string): Promise<ModelMetadata[]> {
    return this.catalog.listModelMetadata(providerId);
  }

  async testProviderConnection(
    input: TestProviderConnectionInput,
  ): Promise<TestProviderConnectionResult> {
    return this.catalog.testProviderConnection(input);
  }

  async probeProviderProtocols(
    input: ProbeProviderProtocolsInput,
  ): Promise<ProbeProviderProtocolsResult> {
    return this.catalog.probeProviderProtocols(input);
  }

  async refreshProviderModels(
    providerId: string,
  ): Promise<{ ok: boolean; models: ModelMetadata[]; message: string }> {
    return this.catalog.refreshProviderModels(providerId);
  }

  /** 只有退出确认通过，进入同步清理后才安排重启。 */
  relaunchAfterQuit(quit: () => void, relaunch: () => void, continueActiveRuns: boolean): boolean {
    let relaunched = false;
    this.relaunchDuringShutdown = () => {
      relaunch();
      relaunched = true;
      return continueActiveRuns;
    };
    try {
      quit();
      return relaunched;
    } finally {
      this.relaunchDuringShutdown = null;
    }
  }

  async flushBeforeDispose(timeoutMs = 1500): Promise<void> {
    if (this.disposed) return;
    beginTurnShutdown(this.storage);
    this.shutdownFlush ??= this.flushSessionEnd(timeoutMs);
    await this.shutdownFlush;
  }

  private async flushSessionEnd(timeoutMs: number): Promise<void> {
    const sessions = this.storage.listAllSessions().filter((session) => session.activeTurnId);
    if (!sessions.length) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve();
        }, timeoutMs);
      });
      const tasks = sessions.map(async (session) => {
        await this.hookEngine.trigger({
          event: 'SessionEnd',
          workspaceRoot: session.workspaceRoot,
          sessionId: session.id,
          payload: { reason: 'app_dispose' },
          signal: controller.signal,
        });
      });
      await Promise.race([Promise.allSettled(tasks), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    vaultBindings.delete(this.service);
    this.vault?.dispose();
    beginTurnShutdown(this.storage);
    this.disposed = true;
    if (this.teamMaintenanceTimer) clearInterval(this.teamMaintenanceTimer);
    this.teamMaintenanceTimer = null;
    this.reviewService.dispose();
    this.service.disposeGoalRecovery();
    this.service.disposeBackgroundCompactions();
    /**
     * 先摘成员审批监听（board #208 P0-2）：留着它们会在 storage.close() 之后
     * 继续往已销毁的会话/窗口推「幽灵审批卡片」。失败不阻断退出。
     */
    for (const disposeWatchers of this.approvalWatchDisposers) {
      try {
        disposeWatchers();
      } catch {
        // 单个清理器失败不影响退出流程
      }
    }
    this.approvalWatchDisposers.length = 0;
    /**
     * 团队收尾（M4 切片 6）：先让在跑的成员真中断（`stopAll` 已明确跳过协调员——
     * 那是用户自己的会话），否则成员子会话会在 `storage.close()` 之后才收尾，
     * 留下一地未释放的租约。失败不阻断退出：卡住应用关闭比漏一次清理更糟。
     */
    try {
      for (const run of this.storage.listRunningSubagentRuns()) {
        try {
          this.subagentService.stopRun(run.id);
        } catch {
          // ignore subagent stop error during shutdown
        }
      }
    } catch {
      // ignore if storage already unreadable
    }
    try {
      for (const team of this.teamService.listTeams(false)) {
        try {
          this.teamService.stopAll(team.id);
        } catch {
          // 单个队收尾失败不影响其他队与整体退出
        }
      }
    } catch {
      // ignore if storage already unreadable
    }
    try {
      for (const session of this.storage.listAllSessions().filter((s) => s.activeTurnId)) {
        try { this.service.stop(session.id, true); } catch { /* 关闭继续由租约清理收尾。 */ }
      }
    } catch { /* 存储已关闭时继续清理其余资源。 */ }
    if (this.ptyHost) {
      this.ptyHost.disposeAll();
    }
    this.personalScheduleService.dispose();
    this.toolExecutor.disposeCommandShells?.();
    this.sessionTimers.dispose();
    this.backgroundTasks.disposeAll();
    this.mcpManager.dispose();
    this.memoryService.dispose();
    // 插件卸载：给插件一次 deactivate 机会（释放子进程、定时器、文件句柄）。
    // 失败不阻断退出——卡住应用关闭比漏一次清理更糟。
    if (this.pluginHost) {
      void this.pluginHost.disposeAll().catch(() => undefined);
    }
    let explicitRestart = false;
    try {
      explicitRestart = this.relaunchDuringShutdown?.() ?? false;
    } catch (error) {
      console.warn('[runtime] Failed to schedule relaunch', error);
    }
    try {
      flushStoppedTurnsOnShutdown(this.storage, this.service.processId, this.clock.nowIso(), {
        explicitRestart,
      });
      this.personalScheduleService.flushStoppedSessions((id) => this.storage.getSession(id)?.status === 'stopped');
    } catch (error) {
      console.warn('[runtime] Failed to flush stopped turns at shutdown', error);
    }
    if (this.win32WorkerRetained) {
      this.win32WorkerRetained = false;
      releaseWin32HandleWorker();
    }
    this.clearTrackedSecretsFn();
    try {
      this.storage.close();
    } catch {
      // ignore double close
    }
    if (this.pinnedRuntimeDirFd !== null) {
      try {
        fs.closeSync(this.pinnedRuntimeDirFd);
      } catch {
        // ignore double close
      }
      this.pinnedRuntimeDirFd = null;
    }
  }
}

/**
 * 缺省 DeepSeek 预设落库（仅在该 id 尚未存在时写入）。
 *
 * 两个消费者共用同一份形状：测试宿主（隔离实例的可复现基线）与纯 CLI 的
 * 环境变量引导（库里还没有任何供应商配置、但能读到 DEEPSEEK_API_KEY）。
 * 形状写两遍迟早漂移，所以收在这里做唯一真源。
 */
export function ensureDeepseekProviderPreset(
  storage: Pick<SqliteStorage, 'getProviderConfig' | 'saveProviderConfig'>,
): void {
  if (storage.getProviderConfig('deepseek')) {
    return;
  }
  const deepseekPreset = getProviderPreset('deepseek');
  storage.saveProviderConfig({
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    defaultModelId: 'deepseek-flash',
    authMode: 'bearer',
    presetId: 'deepseek',
    ...(deepseekPreset
      ? {
          faces: deepseekPreset.faces.map((face) => ({
            protocol: face.protocol,
            baseUrl: face.baseUrlTemplate,
            ...(face.modelsUrl ? { modelsUrl: face.modelsUrl } : {}),
          })),
        }
      : {}),
  });
}

export function createTestHostRuntime(
  options: Omit<HostAppRuntimeOptions, 'testMode'> & {
    explicitDataDir: string;
  },
): HostAppRuntime {
  const runtime = HostAppRuntime.create({
    ...options,
    testMode: true,
  });
  ensureDeepseekProviderPreset(runtime.storage);
  return runtime;
}

function readPackageVersion(): string {
  try {
    const pkgRequire = createRequire(import.meta.url);
    const pkgPath = path.resolve(import.meta.dirname ?? process.cwd(), '../../package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = pkgRequire(pkgPath) as { version?: string };
      if (typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    }
  } catch {
    // ignore
  }
  return '0.1.0';
}

/**
 * 取命中词周围的片段并脱敏。
 *
 * 为什么围绕命中词截取而不是取开头：用户搜的是「构建失败」，结果第一条显示
 * 「早上好，今天我们……」等于没给信息。片段保留命中词前后各一段，
 * 让用户一眼确认「是不是我要找的那句」。
 *
 * 脱敏必须在出宿主前做：搜索结果会进命令面板与侧栏，而消息正文里
 * 可能贴着用户自己粘进来的密钥。
 */
const SNIPPET_RADIUS = 48;

function buildRedactedSnippet(content: string, query: string): string {
  const plain = redactSensitiveText(unwrapComposerSearchSnippet(content)).replace(/\s+/g, ' ').trim();
  const keyword = query.trim();
  const at = keyword.length > 0 ? plain.toLowerCase().indexOf(keyword.toLowerCase()) : -1;
  const start = at <= 0 ? 0 : Math.max(0, at - SNIPPET_RADIUS);
  const end = at < 0
    ? Math.min(plain.length, SNIPPET_RADIUS * 2)
    : Math.min(plain.length, at + keyword.length + SNIPPET_RADIUS);
  const slice = plain.slice(start, end);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < plain.length ? '…' : '';
  return redactSensitiveText(`${prefix}${slice}${suffix}`);
}
