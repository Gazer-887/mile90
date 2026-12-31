import { z, type ZodType } from 'zod';
import { unsupported, validationError } from '../core/errors.js';
import { getLocale, t } from '../shared/i18n/index.js';
import type { WorkbenchLayoutCommand, WorkbenchLayoutSnapshot } from '../shared/workbench-window.js';
import { IPC_CHANNELS, type IpcEnvelope } from './ipc-channels.js';
import { serializeSafeError } from './ipc-schemas.js';
import { registerHardwareHandlers } from './ipc/hardware.js';
import { assertAuthorizedIpcSender, isAllowedRendererUrl } from './ipc-security.js';
import { registerCommandHandlers } from './ipc/command.js';
import { registerDataHandlers } from './ipc/data.js';
import { registerDesktopAppHandlers, registerVoiceEngineStatusHandler } from './ipc/desktop-app.js';
import { registerHookHandlers } from './ipc/hooks.js';
import type { DesktopMemoryActions } from './ipc/host-actions.js';
import {
  registerMemoryEntryHandlers, registerMemoryHandoffHandlers,
  registerMemoryProfileHandlers,
  registerMemoryPromotionHandlers, registerMemoryRunHandlers, registerMemoryStatusHandlers,
} from './ipc/memory.js';
import { registerMcpHandlers } from './ipc/mcp.js';
import { registerPluginHandlers } from './ipc/plugins.js';
import { registerProjectHandlers, registerProjectUpdateHandlers } from './ipc/project.js';
import { registerProviderConfigHandlers, registerProviderModelHandlers } from './ipc/provider.js';
import { registerReviewHandlers } from './ipc/review.js';
import { registerExternalCliHandlers } from './ipc/external-cli.js';
import { registerVaultHandlers, vaultBindings } from './ipc/vault.js';
import { registerDesktopAutomationHandlers } from './ipc/desktop-automation.js';
import type { IpcTargetWebContents } from './ipc/registration.js';
import type { RegisterDesktopIpcOptions, RegisteredIpcRouter } from './ipc/router-types.js';
import { registerScheduleHandlers } from './ipc/schedule.js';
import {
  registerSessionCoreHandlers, registerSessionPreferencesHandlers, registerSessionSectionHandlers, registerSessionWorktreeHandlers,
  registerSessionTimerHandlers,
  registerScratchpadHandlers,
  registerSearchHandlers,
} from './ipc/session.js';
import {
  registerSessionExecutionHandlers, registerSessionQueueHandlers, registerSessionSubscriptionHandlers,
} from './ipc/session-execution.js';
import {
  getAttachedCommandIpc, getAttachedHookIpc, getAttachedMemoryIpc, getAttachedReviewIpc,
  getAttachedSkillIpc, getAttachedSubagentIpc,
} from './ipc/service-attachments.js';
import { registerSettingsHandlers } from './ipc/settings.js';
import { registerSkillHandlers } from './ipc/skill.js';
import { registerSubagentHandlers } from './ipc/subagent.js';
import { registerShellListHandler, registerTerminalHandlers } from './ipc/terminal.js';
import { registerBackgroundTaskHandlers } from './ipc/background-tasks.js';
import { registerTeamHandlers } from './ipc/team.js';
import { registerUpdaterHandlers } from './ipc/updater.js';
import { registerWindowControlHandlers } from './ipc/window-controls.js';
import { createWorkbenchContext } from './ipc/workbench-context.js';
import {
  registerWorkbenchDragHandler, registerWorkbenchEntryHandlers, registerWorkbenchExternalPathHandlers,
  registerWorkbenchFileHandlers, registerWorkbenchImportHandlers, WorkbenchSaveGuard,
  type WorkbenchImportJob,
} from './ipc/workbench-files.js';
import {
  registerWorkbenchLayoutMainAndTabHandlers, registerWorkbenchLayoutQueryHandlers,
  registerWorkbenchLayoutWindowHandlers, type WorkbenchLayoutActions,
} from './ipc/workbench-layout.js';
import {
  registerInlineMediaHandler, registerWorkbenchArchiveHandlers, registerWorkbenchHtmlPreviewHandler,
  registerWorkbenchMediaPreviewHandler, registerWorkbenchOfficeAndSqlitePreviewHandlers,
} from './ipc/workbench-preview.js';
import type { WorkbenchDragStager } from './workbench-drag-stage.js';

/* -------------------------------------------------------------------------- *
 * 对外门面：类型与运行时绑定入口保持原路径可导入（拆分不改任何调用方）。        *
 * -------------------------------------------------------------------------- */
export type { IpcTargetWebContents } from './ipc/registration.js';
export type { WindowControlsActions } from './ipc/window-controls.js';
export type { WorkbenchLayoutActions } from './ipc/workbench-layout.js';
export type { DesktopSkillActions } from './ipc/skill.js';
export type { DesktopCommandActions } from './ipc/command.js';
export type { DesktopHookActions } from './ipc/hooks.js';
export type { DesktopReviewActions } from './ipc/review.js';
export type { DesktopExternalCliActions } from './ipc/external-cli.js';
export type { DesktopAutomationActions } from './ipc/desktop-automation.js';
export type {
  DesktopHostActions, DesktopMemoryActions, DesktopSubagentActions, DesktopTeamActions,
  DesktopTeamAddMemberInput, TeamPostActionInput, TeamReadActionInput, TeamSetSystemMemberActionInput,
} from './ipc/host-actions.js';
export type {
  IpcMainLike, IpcRouterOptions, RegisterDesktopIpcOptions, RegisteredIpcRouter,
} from './ipc/router-types.js';
export {
  attachCommandIpcToService, attachHookIpcToService, attachMemoryIpcToService, attachReviewIpcToService,
  attachSkillIpcToService, attachSubagentIpcToService,
  getAttachedCommandIpc, getAttachedHookIpc, getAttachedMemoryIpc, getAttachedReviewIpc,
  getAttachedSkillIpc, getAttachedSubagentIpc,
} from './ipc/service-attachments.js';

/**
 * Zod 严格校验的统一入口：解析失败直接抛 ZodError，由鉴权信封统一转成安全错误回执。
 * 放在路由根而非各域模块内部，是为了让所有域共用同一套「失败即抛」的语义。
 */
function parseWithSchema<T>(schema: ZodType<T>, raw: unknown): T {
  const error = getLocale() === 'zh-CN' ? z.locales.zhCN().localeError : z.locales.en().localeError;
  const result = schema.safeParse(raw, { error });
  if (!result.success) {
    throw result.error;
  }
  return result.data;
}

/**
 * 桌面 IPC 路由组装根。
 *
 * 本文件只保留四件事，别的都下沉到 `src/host/ipc/` 的域模块：
 * 1. **鉴权信封**（`registerHandler`）：统一「校验发信方 → 执行 → 包装回执」。
 * 2. **注册组装**：按固定顺序把各域模块挂到通道上。
 * 3. **宿主级状态的生命周期**（拖拽暂存、导入任务、事件泵、订阅清理）。
 * 4. **对外类型与绑定入口转出**（拆分不改变任何调用方的导入路径）。
 *
 * 注册顺序是**行为契约**：它决定同一批通道的先后与「会话列表变更」的通知时机，
 * 调整顺序前必须先确认没有模块依赖注册期的先后副作用。
 */
/**
 * 主会话待处理规范键快照：汇总主会话自身审批/提问/凭证 + 直属子代理待批 + 团队待批成员审批。
 * 审批三源统一收敛为 `approval:<approvalId>`，团队与子代理重叠时同一请求只计一次；仅返回非空会话。
 */
export function collectSessionAttentionKeys(input: {
  sessions: readonly { id: string }[];
  listPendingApprovals: (sessionId: string) => readonly { id: string; expiresAt?: string }[];
  listPendingQuestions: (sessionId: string) => readonly { id: string }[];
  listSubagentPendingApprovals?: (sessionId: string) => readonly { approvalId: string; state: string }[];
  listTeamPendingApprovals?: (teamId: string) => readonly { approvalId: string; state: string }[];
  listVaultPendingRequests?: (sessionId: string) => readonly { id: string }[];
  teams?: readonly { id: string; coordinatorSessionId: string }[];
  nowMs?: number;
}): Record<string, string[]> {
  const nowMs = input.nowMs ?? Date.now();
  const teamsByCoordinator = new Map<string, string[]>();
  for (const team of input.teams ?? []) {
    const list = teamsByCoordinator.get(team.coordinatorSessionId) ?? [];
    list.push(team.id);
    teamsByCoordinator.set(team.coordinatorSessionId, list);
  }
  const result: Record<string, string[]> = {};
  for (const session of input.sessions) {
    const keys = new Set<string>();
    for (const item of input.listPendingApprovals(session.id)) {
      if (item.expiresAt) {
        const expiresMs = Date.parse(item.expiresAt);
        if (Number.isFinite(expiresMs) && expiresMs <= nowMs) continue;
      }
      keys.add('approval:' + item.id);
    }
    for (const item of input.listPendingQuestions(session.id)) keys.add('question:' + item.id);
    for (const item of input.listSubagentPendingApprovals?.(session.id) ?? []) {
      if (item.state === 'pending') keys.add('approval:' + item.approvalId);
    }
    for (const teamId of teamsByCoordinator.get(session.id) ?? []) {
      for (const item of input.listTeamPendingApprovals?.(teamId) ?? []) {
        if (item.state === 'pending') keys.add('approval:' + item.approvalId);
      }
    }
    for (const item of input.listVaultPendingRequests?.(session.id) ?? []) keys.add('vault:' + item.id);
    if (keys.size > 0) result[session.id] = [...keys].sort();
  }
  return result;
}

export function registerDesktopIpcHandlers(
  options: RegisterDesktopIpcOptions,
): RegisteredIpcRouter {
  const { ipcMain, service, hostActions, getWindowWebContents, allowedOriginConfig, hardware } = options;

  const registeredChannels: string[] = [];
  const fileImports = new Map<string, WorkbenchImportJob>();
  const fallbackDragStagers = new Map<string, WorkbenchDragStager>();
  const resolveStagedDragSource = (rawPath: string): string | null => {
    const fromHost = hostActions.resolveWorkbenchDragSourcePath?.(rawPath);
    if (fromHost) return fromHost;
    for (const stager of fallbackDragStagers.values()) {
      const hit = stager.resolveStagedSourcePath(rawPath);
      if (hit) return hit.sourceCanonical;
    }
    return null;
  };
  const sessionListMutations = new Set<string>([
    IPC_CHANNELS.PROJECT_REMOVE, IPC_CHANNELS.SESSION_CREATE, IPC_CHANNELS.SESSION_CREATE_IN_WORKTREE, IPC_CHANNELS.SESSION_FORK, IPC_CHANNELS.SESSION_APPLY_TIME_TRAVEL,
    IPC_CHANNELS.SESSION_RENAME, IPC_CHANNELS.SESSION_SET_ARCHIVED, IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, IPC_CHANNELS.SESSION_DELETE,
    IPC_CHANNELS.SESSION_BATCH_SOFT_DELETE, IPC_CHANNELS.SESSION_BATCH_RESTORE, IPC_CHANNELS.SESSION_BATCH_PURGE,
    IPC_CHANNELS.SESSION_RESTORE,
  ]);
  const sessionAttentionSnapshot = (deltaEvent?: { sessionId: string; type: string; payload?: unknown }): Record<string, string[]> => {
    const teamActions = options.team;
    const subagentActions = options.subagent ?? getAttachedSubagentIpc(service);
    const vaultActions = hostActions.vault ?? vaultBindings.get(service);
    const listVaultPending = vaultActions?.listPendingRequests?.bind(vaultActions);
    const sessions = service.listSessions(null);
    const snapshot = collectSessionAttentionKeys({
      sessions,
      listPendingApprovals: id => service.listPendingApprovals(id),
      listPendingQuestions: id => service.listPendingQuestions(id),
      listSubagentPendingApprovals: subagentActions ? id => subagentActions.listPendingApprovals(id) : undefined,
      teams: teamActions ? teamActions.list({ includeArchived: false }) : undefined,
      listTeamPendingApprovals: teamActions ? teamId => teamActions.listPendingApprovals(teamId) : undefined,
      listVaultPendingRequests: listVaultPending,
    });
    if (deltaEvent) {
      // approval.requested / question.requested 在写入内存待处理 Map 前即同步广播（approval-and-question.ts）；
      // 按当次事件载荷同步补齐/移除规范键，防止广播快照丢失刚发起的审批或提问。
      const p = deltaEvent.payload as { request?: { id?: unknown }; audit?: { approvalId?: unknown }; requestId?: unknown } | undefined;
      const delta =
        deltaEvent.type === 'approval.requested' && typeof p?.request?.id === 'string' ? { add: true, key: 'approval:' + p.request.id } :
        deltaEvent.type === 'question.requested' && typeof p?.request?.id === 'string' ? { add: true, key: 'question:' + p.request.id } :
        deltaEvent.type === 'vault.requested' && typeof p?.request?.id === 'string' ? { add: true, key: 'vault:' + p.request.id } :
        deltaEvent.type === 'approval.resolved' && typeof p?.audit?.approvalId === 'string' ? { add: false, key: 'approval:' + p.audit.approvalId } :
        deltaEvent.type === 'question.resolved' && typeof p?.requestId === 'string' ? { add: false, key: 'question:' + p.requestId } :
        deltaEvent.type === 'vault.resolved' && typeof p?.requestId === 'string' ? { add: false, key: 'vault:' + p.requestId } :
        null;
      if (delta?.add && sessions.some(s => s.id === deltaEvent.sessionId)) {
        const next = new Set(snapshot[deltaEvent.sessionId] ?? []);
        next.add(delta.key);
        snapshot[deltaEvent.sessionId] = [...next].sort();
      } else if (delta && !delta.add && snapshot[deltaEvent.sessionId]) {
        const next = snapshot[deltaEvent.sessionId]!.filter(item => item !== delta.key);
        if (next.length > 0) snapshot[deltaEvent.sessionId] = next;
        else delete snapshot[deltaEvent.sessionId];
      }
    }
    return snapshot;
  };
  const safeSessionAttentionSnapshot = (deltaEvent?: { sessionId: string; type: string; payload?: unknown }): Record<string, string[]> | undefined => {
    try {
      return sessionAttentionSnapshot(deltaEvent);
    } catch {
      // 聚合失败只降级为纯信号，保留各窗最近一次已知快照，不把徽标误清成 0。
      return undefined;
    }
  };
  const notifySessionListChanged = (
    source?: IpcTargetWebContents,
    attention?: { sessionId: string; type: string },
    deltaEvent?: { sessionId: string; type: string; payload?: unknown },
  ) => {
    const current = getWindowWebContents();
    const windows = Array.isArray(current) ? current : current ? [current] : [];
    const pendingSnapshot = attention ? safeSessionAttentionSnapshot(deltaEvent) : undefined;
    const payload = attention ? { ...attention, ...(pendingSnapshot ? { pending: pendingSnapshot } : {}) } : null;
    for (const target of windows) {
      if (target === source || target.isDestroyed?.() ||
        !isAllowedRendererUrl(target.getURL(), allowedOriginConfig)) continue;
      try {
        if (attention) target.send(IPC_CHANNELS.SESSION_ATTENTION_EVENT, payload);
        else target.send(IPC_CHANNELS.SESSION_LIST_CHANGED_EVENT, null);
      } catch {
        // 其他窗口在通知途中关闭，不影响已提交的会话操作。
      }
    }
  };
  const unsubscribeSessionStatus = service.subscribeAll((event) => {
    if (event.type === 'session.status') notifySessionListChanged();
    // 非激活会话只广播变更信号，避免为每条历史会话订阅完整消息流。
    else if (/^(turn\.(completed|failed|stopped)|(approval|question|vault)\.(requested|resolved))$/.test(event.type)) {
      notifySessionListChanged(undefined, { sessionId: event.sessionId, type: event.type }, event);
    }
  });

  /**
   * 鉴权信封：所有通道的唯一入口。三件事缺一不可——校验发信方是不是受控窗口、
   * 执行后包装 `{ok,data}` 回执、失败时用 `serializeSafeError` 脱敏后再回
   * （渲染层拿不到原始异常栈与本机路径）。
   */
  const registerHandler = <T>(
    channel: string,
    handler: (sender: IpcTargetWebContents, rawArg: unknown) => Promise<T> | T,
  ): void => {
    registeredChannels.push(channel);
    ipcMain.handle(channel, async (event, rawArg): Promise<IpcEnvelope<T>> => {
      try {
        const expectedWc = getWindowWebContents();
        assertAuthorizedIpcSender(event, expectedWc, allowedOriginConfig);
        const data = await handler(event.sender as IpcTargetWebContents, rawArg);
        if (sessionListMutations.has(channel)) {
          options.onSessionListChanged?.();
          notifySessionListChanged(event.sender as IpcTargetWebContents);
        }
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: serializeSafeError(err) };
      }
    });
  };

  // ---- 注册顺序即行为契约：与拆分前逐条一致，不得随意重排 ----
  registerHandler(IPC_CHANNELS.SESSION_ATTENTION_SNAPSHOT, () => sessionAttentionSnapshot());
  registerDesktopAppHandlers(registerHandler, parseWithSchema, hostActions, options);
  registerWindowControlHandlers(registerHandler, parseWithSchema, hostActions);
  registerSettingsHandlers(registerHandler, parseWithSchema, hostActions);
  registerShellListHandler(registerHandler, hostActions);
  registerProviderModelHandlers(registerHandler, parseWithSchema, hostActions, service);
  registerProjectHandlers(registerHandler, parseWithSchema, service, hostActions);
  registerDataHandlers(registerHandler, parseWithSchema, hostActions);
  registerSessionCoreHandlers(registerHandler, parseWithSchema, service, hostActions.timeTravel);
  registerSessionWorktreeHandlers(registerHandler, parseWithSchema, hostActions.sessionWorktree);
  registerSessionTimerHandlers(registerHandler, parseWithSchema, hostActions.sessionTimers);
  registerScratchpadHandlers(registerHandler, parseWithSchema, hostActions.scratchpad);
  registerSearchHandlers(registerHandler, parseWithSchema, hostActions.search);
  registerHandler(IPC_CHANNELS.MEMORY_IMPORT_PICK, (sender, raw) => {
    if (raw !== undefined) throw validationError(t('errors.host.memoryPick'));
    if (!hostActions.pickMemoryImportFile) throw unsupported(t('errors.host.memoryImport'));
    return hostActions.pickMemoryImportFile(sender);
  });
  registerSessionSectionHandlers(registerHandler, parseWithSchema, service);
  registerProjectUpdateHandlers(registerHandler, parseWithSchema, service);
  registerSessionPreferencesHandlers(registerHandler, parseWithSchema, service);
  const sessionQueue = registerSessionQueueHandlers(registerHandler, parseWithSchema, service);
  registerSessionExecutionHandlers(registerHandler, parseWithSchema, service, {
    assertReadyForSession: (sessionId) => options.team?.assertReadyForSession?.(sessionId),
    getPendingApprovals: (sessionId) => hostActions.getPendingApprovals(sessionId),
    resolveStagedDragSource,
    pathPermissions: hostActions.sessionPathPermissions,
  });
  const sessionSubs = registerSessionSubscriptionHandlers(registerHandler, parseWithSchema, service);
  registerVoiceEngineStatusHandler(registerHandler, hostActions);
  registerPluginHandlers(registerHandler, parseWithSchema, hostActions);
  // 行内媒体与工作台共用同一个判定器：这里用惰性转发，保留「先注册、调用时取同一实例」的时机。
  registerInlineMediaHandler(
    registerHandler, parseWithSchema, hostActions, (...args) => evaluateWorkspaceTarget(...args),
  );
  registerScheduleHandlers(registerHandler, parseWithSchema, hostActions);
  registerProviderConfigHandlers(registerHandler, parseWithSchema, service);

  // ---- 工作台资源管理器文件操作（严格受工作区路径守卫与受保护路径策略约束） ----
  const { getPathPolicy, evaluateWorkspaceTarget } = createWorkbenchContext(service, hostActions);

  /**
   * 在途保存登记簿：同一桌面宿主持有一份，让「保存」与「改名」互斥。保存侧进端口前登记
   * 规范目标、退出才释放；改名侧在真正 rename 前查重叠。与文件通道、条目通道共用同一个
   * 实例，所以两者才能互相看见（注册相对顺序不变）。
   */
  const workbenchSaveGuard = new WorkbenchSaveGuard();

  registerWorkbenchFileHandlers(
    registerHandler,
    parseWithSchema,
    service,
    evaluateWorkspaceTarget,
    workbenchSaveGuard,
    (sessionId) => options.team?.assertReadyForSession?.(sessionId),
  );
  registerWorkbenchDragHandler(
    registerHandler, parseWithSchema, service, evaluateWorkspaceTarget, hostActions, fallbackDragStagers,
  );
  registerWorkbenchImportHandlers(
    registerHandler, parseWithSchema, evaluateWorkspaceTarget, getPathPolicy, hostActions, fileImports,
  );
  registerWorkbenchEntryHandlers(
    registerHandler, parseWithSchema, evaluateWorkspaceTarget, hostActions, workbenchSaveGuard,
  );
  registerWorkbenchExternalPathHandlers(registerHandler, parseWithSchema, evaluateWorkspaceTarget, hostActions);
  registerWorkbenchMediaPreviewHandler(registerHandler, parseWithSchema, evaluateWorkspaceTarget, hostActions);
  registerWorkbenchOfficeAndSqlitePreviewHandlers(registerHandler, parseWithSchema, evaluateWorkspaceTarget);
  registerWorkbenchArchiveHandlers(registerHandler, parseWithSchema, evaluateWorkspaceTarget);
  registerWorkbenchHtmlPreviewHandler(registerHandler, parseWithSchema, evaluateWorkspaceTarget, hostActions);
  const terminal = registerTerminalHandlers(registerHandler, parseWithSchema, () => service.getWorkbenchPort());

  // ---- 团队（M4 切片 6）：IPC 只是门面，全部业务口径在 TeamService ----
  const background = registerBackgroundTaskHandlers(registerHandler, parseWithSchema, options);
  const team = registerTeamHandlers(registerHandler, parseWithSchema, options);

  /**
   * 外部能力（MCP / Skill / Command / Hook / Subagent）共用的工作区授权上下文。
   * `getPathPolicy` 以函数暴露：授权守卫每次判定都取一次策略，取到的仍是组装期快照。
   */
  const workspaceCtx = {
    hostActions,
    service,
    getPathPolicy,
  };

  // ---- Subagents（G4 三层子代理） ----
  const resolvedSubagent = options.subagent ?? getAttachedSubagentIpc(service);
  const subagent = registerSubagentHandlers(
    registerHandler, parseWithSchema, options, resolvedSubagent, workspaceCtx,
  );

  // ---- Memory / M5 记忆与画像系统 ----
  const resolvedMemory = options.memory ?? getAttachedMemoryIpc(service);
  const requireMemory = (): DesktopMemoryActions => {
    if (!resolvedMemory) {
      throw unsupported(t('errors.host.memoryUnavailable'));
    }
    return resolvedMemory;
  };
  const memoryStatus = registerMemoryStatusHandlers(
    registerHandler, parseWithSchema, requireMemory, resolvedMemory, getWindowWebContents,
  );
  registerSkillHandlers(registerHandler, parseWithSchema, getAttachedSkillIpc(service), workspaceCtx);
  registerCommandHandlers(registerHandler, parseWithSchema, getAttachedCommandIpc(service), workspaceCtx);
  registerMcpHandlers(registerHandler, parseWithSchema, { ...workspaceCtx, mcp: options.mcp });
  registerHookHandlers(registerHandler, parseWithSchema, options.hooks ?? getAttachedHookIpc(service), workspaceCtx);
  registerMemoryProfileHandlers(registerHandler, parseWithSchema, requireMemory);
  registerMemoryEntryHandlers(registerHandler, parseWithSchema, requireMemory);
  registerMemoryRunHandlers(registerHandler, parseWithSchema, requireMemory);
  registerMemoryPromotionHandlers(registerHandler, parseWithSchema, requireMemory);
  registerMemoryHandoffHandlers(registerHandler, parseWithSchema, requireMemory);

  // ---- 独立代码审查（M17）：与主会话消息、轮次和审批链隔离 ----
  const review = registerReviewHandlers(
    registerHandler, parseWithSchema, options.review ?? getAttachedReviewIpc(service), getWindowWebContents,
  );

  // ---- 工作台多窗布局：主进程唯一状态源，渲染层只读写快照 ----
  const requireLayout = (): WorkbenchLayoutActions => {
    if (!hostActions.workbenchLayout) {
      throw unsupported(t('errors.host.layoutUnavailable'));
    }
    return hostActions.workbenchLayout;
  };
  const dispatchLayout = (
    wc: IpcTargetWebContents,
    command: WorkbenchLayoutCommand,
  ): WorkbenchLayoutSnapshot => {
    const layout = requireLayout();
    // 窗口身份由主进程按调用方 webContents 判定，渲染层不能自报窗口 id。
    if (!layout.getWindowInfo(wc.id)) {
      throw validationError(t('errors.host.layoutWindowUnregistered'));
    }
    return layout.dispatch(command, wc.id);
  };
  registerWorkbenchLayoutQueryHandlers(registerHandler, requireLayout);
  registerWorkbenchLayoutMainAndTabHandlers(registerHandler, parseWithSchema, dispatchLayout);
  const unsubscribeUpdaterStatus = registerUpdaterHandlers(
    registerHandler, parseWithSchema, hostActions, getWindowWebContents,
  );
  registerWorkbenchLayoutWindowHandlers(registerHandler, parseWithSchema, dispatchLayout);

  registerHardwareHandlers(registerHandler, parseWithSchema, hardware);
  const externalCli = options.externalCli
    ? registerExternalCliHandlers(registerHandler, parseWithSchema, options.externalCli, getWindowWebContents)
    : null;
  registerVaultHandlers(registerHandler, parseWithSchema, hostActions.vault ?? vaultBindings.get(service),
    sender => hostActions.workbenchLayout?.getWindowInfo(sender.id)?.windowId ?? null);
  const desktopAutomation = options.desktopAutomation
    ? registerDesktopAutomationHandlers(
        registerHandler,
        parseWithSchema,
        options.desktopAutomation,
        getWindowWebContents,
      )
    : null;

  const cleanupWebContentsSubscriptions = (webContentsId: number): void => {
    hardware?.unsubscribe(webContentsId);
    for (const job of fileImports.values()) {
      if (job.webContentsId === webContentsId) job.controller.abort();
    }
    // 团队事件订阅也要跟着窗口注销：留着一个已销毁的 webContentsId 只会让
    // 每批广播都白跑一次「找出该发给谁」。
    background.cleanupWindow(webContentsId);
    team.cleanupWindow(webContentsId);
    subagent.cleanupWindow(webContentsId);
    memoryStatus.cleanupWindow(webContentsId);
    review.cleanupWindow(webContentsId);
    sessionQueue.cleanupWindow(webContentsId);
    sessionSubs.cleanupWindow(webContentsId);
    terminal.cleanupWindow(webContentsId);
  };

  return {
    cleanupWebContentsSubscriptions,
    cleanupHardwareSubscription: (id) => hardware?.unsubscribe(id),
    refreshHardwareVisibility: () => hardware?.refreshVisibility(),
    async disposeAsync() {
      hardware?.dispose();
      const stagers = [...fallbackDragStagers.values()];
      fallbackDragStagers.clear();
      for (const stager of stagers) {
        await stager.disposeAsync();
      }
      this.dispose();
    },
    dispose() {
      unsubscribeSessionStatus();
      hardware?.dispose();
      for (const { controller } of fileImports.values()) controller.abort();
      for (const stager of fallbackDragStagers.values()) stager.dispose();
      fallbackDragStagers.clear();
      // 团队：先摘宿主订阅（不再产生新事件），再清缓冲与窗口名单，最后清定时器——
      // 顺序反了会在 dispose 之后再触发一次 flush，往已销毁的窗口投递。
      // 更新通道的退订夹在「团队退订」与「团队清状态」之间，与拆分前一致。
      background.unsubscribe();
      team.unsubscribe();
      unsubscribeUpdaterStatus?.();
      background.dispose();
      team.dispose();
      subagent.unsubscribe();
      subagent.dispose();
      memoryStatus.dispose();
      review.dispose();
      externalCli?.dispose();
      desktopAutomation?.dispose();
      sessionQueue.dispose();
      for (const id of sessionSubs.subscribedWindowIds()) cleanupWebContentsSubscriptions(id);
      for (const id of terminal.subscribedWindowIds()) cleanupWebContentsSubscriptions(id);
      if (ipcMain.removeHandler) {
        for (const channel of registeredChannels) {
          ipcMain.removeHandler(channel);
        }
      }
    },
  };
}

export function assertValidIpcChannelName(channel: string): void {
  const known = Object.values(IPC_CHANNELS) as string[];
  if (!known.includes(channel)) {
    throw validationError(t('errors.host.channelUnauthorized', { channel: channel }));
  }
}
