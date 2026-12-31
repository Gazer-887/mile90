import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type {
  CommandsOverviewSnapshot,
  DeleteCommandInput,
  ResolveSlashCommandInput,
  ResolveSlashCommandResult,
  SaveCommandInput,
  SlashCommandDetail,
  SlashCommandEntry,
  UpdateCommandsConfigInput,
} from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  commandDeleteInputSchema,
  commandOptionalWorkspaceInputSchema,
  commandReadContentInputSchema,
  commandResolveInputSchema,
  commandSaveInputSchema,
  commandUpdateConfigInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';
import {
  assertAuthorizedWorkspaceRoot,
  type WorkspaceAuthorizationContext,
} from './workspace-guard.js';

export interface DesktopCommandActions {
  listOverview(workspaceRoot?: string | null): CommandsOverviewSnapshot;
  readContent(input: { commandId: string; workspaceRoot?: string | null }): SlashCommandDetail | null;
  save(input: SaveCommandInput): SlashCommandEntry;
  delete(input: DeleteCommandInput): { deleted: boolean };
  updateConfig(
    patch: UpdateCommandsConfigInput & { workspaceRoot?: string | null },
  ): CommandsOverviewSnapshot;
  resolve(input: ResolveSlashCommandInput): ResolveSlashCommandResult | Promise<ResolveSlashCommandResult>;
}

export function registerCommandHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  resolvedCommand: DesktopCommandActions | undefined,
  workspaceCtx: WorkspaceAuthorizationContext,
): void {
  const requireCommand = (): DesktopCommandActions => {
    if (!resolvedCommand) {
      throw unsupported(t('errors.ipcHost.commandService'));
    }
    return resolvedCommand;
  };

  registerHandler(IPC_CHANNELS.COMMAND_LIST_OVERVIEW, async (_wc, raw) => {
    const input = parseWithSchema(commandOptionalWorkspaceInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input?.workspaceRoot, workspaceCtx);
    return requireCommand().listOverview(input?.workspaceRoot ?? null);
  });

  registerHandler(IPC_CHANNELS.COMMAND_READ_CONTENT, async (_wc, raw) => {
    const input = parseWithSchema(commandReadContentInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireCommand().readContent(input);
  });

  registerHandler(IPC_CHANNELS.COMMAND_SAVE, async (_wc, raw) => {
    const input = parseWithSchema(commandSaveInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireCommand().save(input);
  });

  registerHandler(IPC_CHANNELS.COMMAND_DELETE, async (_wc, raw) => {
    const input = parseWithSchema(commandDeleteInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireCommand().delete(input);
  });

  registerHandler(IPC_CHANNELS.COMMAND_UPDATE_CONFIG, async (_wc, raw) => {
    const input = parseWithSchema(commandUpdateConfigInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireCommand().updateConfig(input);
  });

  registerHandler(IPC_CHANNELS.COMMAND_RESOLVE, async (_wc, raw) => {
    const input = parseWithSchema(commandResolveInputSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireCommand().resolve(input);
  });
}
