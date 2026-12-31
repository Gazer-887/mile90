import { t } from '../../shared/i18n/index.js';
import type { ZodType } from 'zod';
import { unsupported } from '../../core/errors.js';
import type { McpClientManager } from '../../core/mcp/client-manager.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  mcpConfigInputSchema,
  mcpOverviewInputSchema,
  mcpServerActionInputSchema,
  mcpSetEnabledInputSchema,
  mcpSetTrustInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';
import {
  assertAuthorizedWorkspaceRoot,
  type WorkspaceAuthorizationContext,
} from './workspace-guard.js';

export type McpManagementActions = Pick<McpClientManager,
  | 'listResources'
  | 'listOverview'
  | 'previewConfig'
  | 'saveConfig'
  | 'setEnabled'
  | 'deleteServer'
  | 'setProjectTrust'
  | 'probe'
>;

interface McpIpcOptions extends WorkspaceAuthorizationContext {
  mcp?: McpManagementActions;
}

export function registerMcpHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  options: McpIpcOptions,
): void {
  const registerMcp = <T extends { workspaceRoot?: string | null } | undefined>(
    channel: string,
    schema: ZodType<T>,
    handler: (manager: McpManagementActions, input: T) => unknown,
  ): void => {
    registerHandler(channel, async (_wc, raw) => {
      const input = parseWithSchema(schema, raw);
      await assertAuthorizedWorkspaceRoot(
        input?.workspaceRoot,
        options,
        t('errors.ipcHost.mcpRegistered'),
      );
      if (!options.mcp) throw unsupported(t('errors.ipcHost.mcpService'));
      return handler(options.mcp, input);
    });
  };
  registerMcp(IPC_CHANNELS.MCP_LIST_RESOURCES, mcpOverviewInputSchema, (mcp, input) => mcp.listResources(input?.workspaceRoot ?? null));
  registerMcp(IPC_CHANNELS.MCP_LIST_OVERVIEW, mcpOverviewInputSchema, (mcp, input) => mcp.listOverview(input?.workspaceRoot));
  registerMcp(IPC_CHANNELS.MCP_PREVIEW_CONFIG, mcpConfigInputSchema, (mcp, input) => mcp.previewConfig(input));
  registerMcp(IPC_CHANNELS.MCP_SAVE_CONFIG, mcpConfigInputSchema, (mcp, input) => mcp.saveConfig(input));
  registerMcp(IPC_CHANNELS.MCP_SET_ENABLED, mcpSetEnabledInputSchema, (mcp, input) => mcp.setEnabled(input));
  registerMcp(IPC_CHANNELS.MCP_DELETE_SERVER, mcpServerActionInputSchema, (mcp, input) => mcp.deleteServer(input));
  registerMcp(IPC_CHANNELS.MCP_SET_PROJECT_TRUST, mcpSetTrustInputSchema, (mcp, input) => mcp.setProjectTrust(input));
  registerMcp(IPC_CHANNELS.MCP_PROBE, mcpServerActionInputSchema, (mcp, input) => mcp.probe(input));
}
