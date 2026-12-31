import type {
  JsonValue,
  MemorySystemStatusSnapshot,
  PermissionMode,
  TeamMemberRole,
  WorkMode,
} from '../../shared/contracts.js';
import { redactCredentialUrls, redactSensitiveText } from '../security/index.js';
import { isCoreError } from '../errors.js';
import type { ProductCapabilitiesManifest } from '../harness/product-manifest.js';
import type { AceReliabilityMode } from '../memory/ace-effectiveness.js';
import type { MemoryToolPorts } from './memory-tools.js';
import type { VaultToolPorts } from './vault-tools.js';
import { validateInspectAppArgs, type InspectSection } from './schemas.js';

export type { InspectSection } from './schemas.js';

function readOptional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    // 只读宿主可能没有对应存储。未知状态不能当作关闭或零账号。
    return undefined;
  }
}

export function inspectCapabilityState(input: {
  memory?: (MemoryToolPorts & { getAceReliabilityMode?(): AceReliabilityMode }) | null;
  vault?: VaultToolPorts | (() => VaultToolPorts | null);
  accountPools?: () => ProductCapabilitiesManifest['accountPools'];
}) {
  const { memory, vault, accountPools } = input;
  return {
    aceReliabilityMode: readOptional(() => memory?.getAceReliabilityMode?.()),
    vault: readOptional(() => ({ available: Boolean(typeof vault === 'function' ? vault() : vault) })),
    accountPools: accountPools && readOptional(accountPools),
  };
}

export interface InspectAppArgs {
  section?: InspectSection;
}

export type InspectDisabledToolCode =
  | 'requires_team'
  | 'requires_plan_mode'
  | 'disabled_in_settings'
  | 'desktop_only'
  | 'readonly_mode'
  | 'main_session_only'
  | 'unavailable';

export interface InspectDisabledToolInfo {
  name: string;
  reason: string;
  code?: InspectDisabledToolCode;
}

export interface InspectAppSnapshot {
  appVersion: string;
  sessionId: string | null;
  capabilities?: ProductCapabilitiesManifest | null;
  model: {
    providerId: string | null;
    modelId: string | null;
    contextWindowTokens: number | null;
    usedTokens: number | null;
    utilizationRatio: number | null;
  };
  modes: {
    permissionMode: PermissionMode | null;
    workMode: WorkMode | null;
  };
  tools: {
    enabled: string[];
    disabled: InspectDisabledToolInfo[];
  };
  workspace: {
    workspaceRoot: string | null;
    extraRoots: string[];
  };
  backgroundTasks: {
    runningCount: number;
    totalCount: number;
    tasks: Array<{
      taskId: string;
      command: string;
      shell: string;
      status: string;
      pid: number | null;
    }>;
  };
  team: {
    active: boolean;
    teamId: string | null;
    title: string | null;
    teamReadonly: boolean;
    memberCount: number;
    workingCount: number;
    waitingCount: number;
    stoppedCount: number;
    selfRole: TeamMemberRole | null;
    selfMemberName: string | null;
  } | null;
  goal?: {
    active: boolean;
    status: string;
    objective: string;
    rounds: number;
    maxRounds: number;
    continuation: boolean;
    blockedReason: string | null;
  } | null;
  todos?: {
    total: number;
    completed: number;
    inProgress: number;
    pending: number;
    currentContent: string | null;
  } | null;
  workbench?: {
    visible: boolean;
    activeTab: string | null;
    openFiles: string[];
    browser: {
      tabCount: number;
      activePageId: string | null;
      activeUrl: string | null;
      hidden: boolean;
    };
  } | null;
  scratchpad?: {
    activeCount: number;
    archivedCount: number;
    recentTitles: Array<{
      id: string;
      title: string;
      pinned: boolean;
      updatedAt: string;
    }>;
  } | null;
  schedules?: {
    enabledCount: number;
    totalCount: number;
    upcoming: Array<{
      id: string;
      name: string;
      nextRunAt: string | null;
    }>;
  } | null;
  memorySystem?: MemorySystemStatusSnapshot | null;
  skillsSystem?: {
    totalSkills: number;
    effectiveSkills: number;
    exposedSkills: number;
    totalRules: number;
    effectiveRules: number;
    workspaceRoot: string | null;
  } | null;
  commandsSystem?: {
    totalCommands: number;
    effectiveCommands: number;
    builtinCommands: number;
    customCommands: number;
    skillCommands: number;
    workspaceRoot: string | null;
  } | null;
  mcpSystem?: {
    toolCount: number;
    autoDeferred: boolean;
    servers: Array<{ name: string; status: string; tools: string[] }>;
  } | null;
  hooksSystem?: {
    totalHooks: number;
    enabledHooks: number;
    untrustedHooks: number;
    projectTrustFiles: number;
    recentLogCount: number;
    workspaceRoot: string | null;
  } | null;
  plugins?: {
    pluginsDir: string;
    totalCount: number;
    enabledCount: number;
    revokedCount: number;
    items: Array<{
      id: string;
      name: string;
      version: string;
      kind: 'bundle' | 'capability';
      scope: 'builtin' | 'global' | 'project';
      enabled: boolean;
      trustState: string;
      loadError: string | null;
      provides: string[];
      slots: string[];
    }>;
  } | null;
}

export type InspectAppProvider = (context?: {
  sessionId?: string;
  section?: InspectSection;
}) => Promise<InspectAppSnapshot> | InspectAppSnapshot;

const SECRET_KEY_NAME_PATTERN =
  /^(?:api_?key|secret|secret_?key|client_?secret|password|passwd|credentials?|private_?key|token|(?:api|access|refresh|auth)_?token|bearer|authorization)$/i;

function sanitizeValue(value: unknown): JsonValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value) || typeof value === 'boolean' ? value : null;
  }
  if (typeof value === 'string') {
    return redactSensitiveText(redactCredentialUrls(value), { redactEnvAssignments: true }).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_NAME_PATTERN.test(k) || redactCredentialUrls(k) !== k || redactSensitiveText(k).redactedCount > 0) {
        continue;
      }
      out[k] = sanitizeValue(v);
    }
    return out;
  }
  return null;
}

export function sanitizeInspectSnapshot(snapshot: InspectAppSnapshot): InspectAppSnapshot {
  return sanitizeValue(snapshot) as unknown as InspectAppSnapshot;
}

export async function runInspectAppTool(
  provider: InspectAppProvider,
  rawArgs: unknown,
  context: { sessionId: string },
): Promise<JsonValue> {
  try {
    const args = validateInspectAppArgs(rawArgs);
    const section = args.section ?? 'all';
    const rawSnapshot = await provider({ sessionId: context.sessionId, section });
    const sanitized = sanitizeInspectSnapshot(rawSnapshot);
    const jsonSnapshot = sanitized as unknown as Record<string, JsonValue>;

    if (section === 'all') {
      return {
        ok: true,
        ...jsonSnapshot,
      };
    }

    const sectionKeyMap: Record<Exclude<InspectSection, 'all'>, keyof InspectAppSnapshot> = {
      model: 'model',
      tools: 'tools',
      workspace: 'workspace',
      tasks: 'backgroundTasks',
      team: 'team',
      memory: 'memorySystem',
      skills: 'skillsSystem',
      commands: 'commandsSystem',
      hooks: 'hooksSystem',
      mcp: 'mcpSystem',
      plugins: 'plugins',
      capabilities: 'capabilities',
      goal: 'goal',
      todos: 'todos',
      workbench: 'workbench',
      scratchpad: 'scratchpad',
      schedules: 'schedules',
    };
    const targetKey = sectionKeyMap[section];
    return {
      ok: true,
      appVersion: jsonSnapshot.appVersion ?? null,
      sessionId: jsonSnapshot.sessionId ?? null,
      modes: jsonSnapshot.modes ?? null,
      [targetKey]: jsonSnapshot[targetKey] ?? null,
    };
  } catch (error) {
    // 工具执行器通用错误出口只跑 redactSensitiveText，这里沿 cause 链原地清洗后原样重抛，保留错误码与类型契约且不泄露原始 cause。
    const clean = (raw: string) => redactSensitiveText(redactCredentialUrls(raw), { redactEnvAssignments: true }).text.slice(0, 500);
    let cursor: unknown = error;
    for (let depth = 0; cursor instanceof Error && depth < 5; depth += 1) {
      cursor.message = clean(cursor.message);
      if (isCoreError(cursor) && cursor.detail) {
        (cursor as unknown as { detail: string }).detail = clean(cursor.detail);
      }
      cursor = (cursor as Error & { cause?: unknown }).cause;
    }
    throw error;
  }
}
