import { t } from '@shared/i18n/index.js';
import type { McpConfigInput, McpServerActionInput, McpSetEnabledInput, McpSetTrustInput } from '@shared/contracts';
import { getBridgeOrNull } from './host-bridge';

function requireMethod<T extends (...args: never[]) => unknown>(method: T | undefined): T {
  if (!method) throw new Error(t('workbench.rendererMcpUnavailable'));
  return method;
}

export const mcpHost = {
  overview: (root: string | null) => requireMethod(getBridgeOrNull()?.mcpListOverview)(root),
  preview: (input: McpConfigInput) => requireMethod(getBridgeOrNull()?.mcpPreviewConfig)(input),
  save: (input: McpConfigInput) => requireMethod(getBridgeOrNull()?.mcpSaveConfig)(input),
  setEnabled: (input: McpSetEnabledInput) => requireMethod(getBridgeOrNull()?.mcpSetEnabled)(input),
  remove: (input: McpServerActionInput) => requireMethod(getBridgeOrNull()?.mcpDeleteServer)(input),
  setTrust: (input: McpSetTrustInput) => requireMethod(getBridgeOrNull()?.mcpSetProjectTrust)(input),
  probe: (input: McpServerActionInput) => requireMethod(getBridgeOrNull()?.mcpProbe)(input),
};
