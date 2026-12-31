import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type { SubagentEvent } from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  collaborationRunSchema,
  collaborationSubagentModelSchema,
  subagentDeleteProfileInputSchema,
  subagentListProfilesInputSchema,
  subagentMergeToTeamInputSchema,
  subagentParentSessionInputSchema,
  subagentPromoteRunInputSchema,
  subagentRunIdInputSchema,
  subagentSaveProfileInputSchema,
} from '../ipc-schemas.js';
import type { DesktopSubagentActions, RegisterDesktopIpcOptions } from '../ipc-router.js';
import { createEventPump, type EventPumpLifecycle } from './event-pump.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';
import { assertAuthorizedWorkspaceRoot, type WorkspaceAuthorizationContext } from './workspace-guard.js';

/**
 * Subagents（G4 三层子代理）IPC。
 *
 * **子代理实例由组装根解析后传入**：组装根负责 `options.subagent ?? getAttachedSubagentIpc(service)`
 * 的解析顺序（显式注入优先于运行时关联表），本模块只负责把通道接到实例上。
 *
 * 事件广播口径与团队一致（照 `message.delta` 先例）：只在**内存**里转发，不落库；
 * 节流与投递窗口由事件泵（`./event-pump.js`）负责，宿主不该知道有几个窗口。
 */
export function registerSubagentHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  options: RegisterDesktopIpcOptions,
  resolvedSubagent: DesktopSubagentActions | undefined,
  workspaceCtx: WorkspaceAuthorizationContext,
): EventPumpLifecycle {
  const requireSubagent = (): DesktopSubagentActions => {
    if (!resolvedSubagent) {
      throw unsupported(t('errors.ipcHost.subagentService'));
    }
    return resolvedSubagent;
  };

  const pump = createEventPump<SubagentEvent>({
    channel: IPC_CHANNELS.SUBAGENT_EVENT,
    getWindowWebContents: options.getWindowWebContents,
    source: resolvedSubagent,
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_SUBSCRIBE, (wc) => {
    requireSubagent();
    pump.subscribeWindow(wc.id);
    return { subscribed: true };
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_UNSUBSCRIBE, (wc) => {
    pump.cleanupWindow(wc.id);
    return { subscribed: false };
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_LIST_PROFILES, async (_wc, raw) => {
    const input = parseWithSchema(subagentListProfilesInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input?.workspaceRoot, workspaceCtx);
    return requireSubagent().listProfiles(input?.workspaceRoot ?? null);
  });
  registerHandler(IPC_CHANNELS.COLLABORATION_RUN, (_wc, raw) => {
    const host = requireSubagent();
    if (!host.collaborationRun) throw unsupported(t('errors.ipcHost.subagentDispatch'));
    return host.collaborationRun(parseWithSchema(collaborationRunSchema, raw));
  });
  registerHandler(IPC_CHANNELS.COLLABORATION_SUBAGENT_MODEL, (_wc, raw) => {
    const host = requireSubagent();
    if (!host.collaborationSetModel) throw unsupported(t('errors.ipcHost.subagentChangeModel'));
    const input = parseWithSchema(collaborationSubagentModelSchema, raw);
    host.collaborationSetModel(input.runId, input.model);
    return null;
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_SAVE_PROFILE, async (_wc, raw) => {
    const input = parseWithSchema(subagentSaveProfileInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireSubagent().saveProfile(input);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_DELETE_PROFILE, async (_wc, raw) => {
    const input = parseWithSchema(subagentDeleteProfileInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireSubagent().deleteProfile(input);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_LIST_RUNS, (_wc, raw) => {
    const input = parseWithSchema(subagentParentSessionInputSchema, raw);
    return requireSubagent().listRuns(input.parentSessionId);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_STOP_RUN, (_wc, raw) => {
    const input = parseWithSchema(subagentRunIdInputSchema, raw);
    return requireSubagent().stopRun(input.runId);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_BUILD_PROMOTE_DRAFT, (_wc, raw) => {
    const input = parseWithSchema(subagentRunIdInputSchema, raw);
    return requireSubagent().buildPromoteDraft(input.runId);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_PROMOTE_RUN, (_wc, raw) => {
    const input = parseWithSchema(subagentPromoteRunInputSchema, raw);
    return requireSubagent().promoteRun(input);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_MERGE_TO_TEAM, async (_wc, raw) => {
    const input = parseWithSchema(subagentMergeToTeamInputSchema, raw);
    return await requireSubagent().mergeToTeam(input.parentSessionId, input.title);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_LIST_USAGE, (_wc, raw) => {
    const input = parseWithSchema(subagentParentSessionInputSchema, raw);
    return requireSubagent().listUsage(input.parentSessionId);
  });

  registerHandler(IPC_CHANNELS.SUBAGENT_LIST_PENDING_APPROVALS, (_wc, raw) => {
    const input = parseWithSchema(subagentParentSessionInputSchema, raw);
    return requireSubagent().listPendingApprovals(input.parentSessionId);
  });

  return pump;
}
