import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type {
  DeleteHookInput,
  HookEntry,
  HooksOverviewSnapshot,
  SaveHookInput,
  SetHookProjectTrustInput,
  TestHookInput,
  TestHookResult,
  UpdateHooksConfigInput,
} from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  hookClearLogsInputSchema,
  hookDeleteInputSchema,
  hookOptionalWorkspaceInputSchema,
  hookSaveInputSchema,
  hookSetTrustInputSchema,
  hookTestInputSchema,
  hookUpdateConfigInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';
import {
  assertAuthorizedWorkspaceRoot,
  type WorkspaceAuthorizationContext,
} from './workspace-guard.js';

export interface DesktopHookActions {
  listOverview(workspaceRoot?: string | null): HooksOverviewSnapshot;
  save(input: SaveHookInput): HookEntry;
  delete(input: DeleteHookInput): { deleted: boolean };
  updateConfig(patch: UpdateHooksConfigInput): HooksOverviewSnapshot;
  setProjectTrust(input: SetHookProjectTrustInput): HooksOverviewSnapshot;
  test(input: TestHookInput): Promise<TestHookResult>;
  clearLogs(workspaceRoot?: string | null): HooksOverviewSnapshot;
}

export function registerHookHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  resolvedHooks: DesktopHookActions | undefined,
  workspaceCtx: WorkspaceAuthorizationContext,
): void {
  const requireHooks = (): DesktopHookActions => {
    if (!resolvedHooks) {
      throw unsupported(t('errors.ipcHost.hookService'));
    }
    return resolvedHooks;
  };

  registerHandler(IPC_CHANNELS.HOOK_LIST_OVERVIEW, async (_wc, raw) => {
    const input = parseWithSchema(hookOptionalWorkspaceInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input?.workspaceRoot, workspaceCtx);
    return requireHooks().listOverview(input?.workspaceRoot ?? null);
  });

  registerHandler(IPC_CHANNELS.HOOK_SAVE, async (_wc, raw) => {
    const input = parseWithSchema(hookSaveInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireHooks().save(input);
  });

  registerHandler(IPC_CHANNELS.HOOK_DELETE, async (_wc, raw) => {
    const input = parseWithSchema(hookDeleteInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireHooks().delete(input);
  });

  registerHandler(IPC_CHANNELS.HOOK_UPDATE_CONFIG, async (_wc, raw) => {
    const input = parseWithSchema(hookUpdateConfigInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireHooks().updateConfig(input);
  });

  registerHandler(IPC_CHANNELS.HOOK_SET_TRUST, async (_wc, raw) => {
    const input = parseWithSchema(hookSetTrustInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireHooks().setProjectTrust(input);
  });

  registerHandler(IPC_CHANNELS.HOOK_TEST, async (_wc, raw) => {
    const input = parseWithSchema(hookTestInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireHooks().test(input);
  });

  registerHandler(IPC_CHANNELS.HOOK_CLEAR_LOGS, async (_wc, raw) => {
    const input = parseWithSchema(hookClearLogsInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input?.workspaceRoot, workspaceCtx);
    return requireHooks().clearLogs(input?.workspaceRoot ?? null);
  });
}
