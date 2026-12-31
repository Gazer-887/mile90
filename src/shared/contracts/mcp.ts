export interface McpResourceInfo {
  serverName: string;
  uri: string;
  name: string;
  description: string;
  mimeType: string | null;
}

export type McpLoadingPolicy = 'auto' | 'always-full' | 'always-deferred';
export type McpServerDefinition = {
  enabled?: boolean;
  loading?: McpLoadingPolicy;
} & (
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }
);

export interface McpServerSummary {
  id: string;
  name: string;
  source: 'managed' | 'global-file' | 'project-file';
  type: McpServerDefinition['type'];
  enabled: boolean;
  loading: McpLoadingPolicy;
  status: 'disabled' | 'untrusted' | 'disconnected' | 'connecting' | 'connected' | 'failed';
  error: string | null;
  tools: { name: string; description: string; deferred: boolean }[];
  definition: McpServerDefinition | null;
  /** 来自配置文件的服务器给出源文件路径，便于用户去源文件修改；应用内添加的为 null。 */
  sourcePath?: string | null;
  /** 托管配置条目格式损坏、无法解析，需在设置页直接移除。 */
  corrupt?: boolean;
  resources: boolean;
  prompts: boolean;
}

export interface McpProjectTrustFile {
  path: string;
  sha256: string;
  status: 'untrusted' | 'changed' | 'trusted';
  secretCount: number;
}

export interface McpOverviewSnapshot {
  servers: McpServerSummary[];
  trustFiles: McpProjectTrustFile[];
  issues: string[];
  toolCount: number;
  autoDeferred: boolean;
}

export interface McpConfigInput {
  json: string;
  name?: string;
  replace?: boolean;
  secureSecrets?: boolean;
  workspaceRoot?: string | null;
}

export interface McpConfigPreview {
  servers: string[];
  secretCount: number;
  conflicts: string[];
  /** 与当前工作区更高优先级项目配置文件同名的服务器，保存后会被项目文件遮蔽。 */
  shadowedConflicts?: string[];
}

export interface McpServerActionInput {
  id: string;
  workspaceRoot?: string | null;
}

export interface McpSetEnabledInput extends McpServerActionInput {
  enabled: boolean;
}

export interface McpSetTrustInput {
  workspaceRoot: string;
  path: string;
  sha256: string;
  trusted: boolean;
}

export interface McpResourceReference {
  serverId: string;
  uri: string;
}

export interface McpPromptReference {
  serverId: string;
  name: string;
}
