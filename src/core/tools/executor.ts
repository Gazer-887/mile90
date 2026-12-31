import { buildVaultToolSchemas, isVaultToolName, runVaultTool, VAULT_TOOL_NAMES, type VaultToolPorts } from './vault-tools.js';
import { raceWithAbort } from '../provider/protocol-http.js';
import { readSpilledToolOutput } from './tool-output-spill.js';
import type { JsonObject, JsonValue } from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { approvalDenied, CoreError, isCoreError, notFound, unsupported, validationError } from '../errors.js';
import {
  ExecutionGate,
  type ExecutionGateOptions,
  type PathPolicyConfig,
  type PeerWorkspaceEntry,
} from '../security/index.js';
import {
  formatToolErrorResult,
  getSessionWorkspaceRootForError,
  runCommandTool,
  runDeleteFileTool,
  runEditFileTool,
  runReadFileTool,
  runSearchCodeTool,
  runWriteFileTool,
  scrubPrivatePathsFromMessage,
  type ToolExecutionContext,
  type ToolRuntimeOptions,
  type ToolServiceDeps,
} from './file-tools.js';
import { BackgroundTaskManager, runManageTaskTool } from './background-tasks.js';
import type { SessionTimerService } from '../scheduler/session-timer-service.js';
import { buildProductCapabilitiesManifest } from '../harness/product-manifest.js';
import { runScheduleWakeupTool } from './schedule-wakeup-tool.js';
import {
  runInspectAppTool,
  type InspectAppProvider,
  type InspectAppSnapshot,
  inspectCapabilityState,
  type InspectDisabledToolCode,
} from './inspect-tools.js';
import {
  runGoalManageTool,
  runScratchpadManageTool,
  runWorkbenchShowTool,
  type HarnessActionPort,
  type ScratchpadManagePort,
} from './harness-action-tools.js';
import { DEFAULT_GOAL_MAX_ROUNDS } from '../session/goal-controller.js';
import {
  runFileHistoryTool,
  runFindFilesTool,
  runListDirTool,
} from './read-tools.js';
import {
  BROWSER_TOOL_NAMES,
  TEAM_TOOL_NAMES,
  getToolSchemas, HANDOFF_TO_PLANNER_SCHEMA,
  isBrowserToolName,
  isTeamToolName,
  TOOL_SCHEMAS,
  type TeamToolName,
  type ToolName,
  type ToolSchemaDefinition,
} from './schemas.js';
import { runTodoReadTool, runTodoWriteTool } from './todo-tools.js';
import { runExitPlanModeTool, runHandoffToPlannerTool, runRequestPermissionGrantTool } from './plan-tools.js';
import { isTurnPlanning } from '../session/turn-plan-policy.js';
import { runAskUserQuestionTool } from './question-tools.js';
import { createBrowserToolRuntime, runBrowserTool, type BrowserToolRuntime } from './browser-tools.js';
import {
  explainTeamToolDenial,
  isReadOnlyMemberRole,
  isTeamMemberWriteTool,
  resolveTeamOmittedTools,
  resolveTeamToolNames,
  runTeamTool,
  teamToolDenied,
  type TeamToolPorts,
  type TeamToolRuntime,
} from './team-tools.js';
import {
  explainSubagentToolDenial,
  readSubagentAction,
  resolveSubagentOmittedTools,
  runSubagentTool,
  type SubagentToolPorts,
} from './subagent-tools.js';
import { isSubagentProfileReadAction } from './subagent-profile-tools.js';
import { runMemoryTool, type MemoryToolPorts } from './memory-tools.js';
import { runActivateSkillTool, runManageSkillTool } from './skill-tools.js';
import type { RuleRegistry } from '../skills/rule-registry.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import type { HookEngine } from '../hooks/hook-engine.js';
import type { McpClientManager } from '../mcp/client-manager.js';
import type { PluginActiveAgentTool, PluginInvokeOptions } from '../plugins/plugin-manager.js';
import { parseMcpArguments, validateMcpArguments } from './mcp-arguments.js';
import { MCP_MANAGEMENT_SCHEMA, mcpManagementHookInput, runMcpManagement } from './mcp-management.js';
import { UnsupportedBrowserPort, type BrowserPort } from '../browser-port.js';
import {
  buildExternalCliToolSchemas,
  isExternalCliToolName,
  normalizeExternalCliControlAction,
  runExternalCliTool,
  type ExternalCliToolPorts,
} from './external-cli-tools.js';
import {
  DESKTOP_TOOL_NAMES,
  buildDesktopToolSchemas,
  isDesktopToolName,
  runDesktopTool,
  type DesktopToolPorts,
} from './desktop-tools.js';
import { td } from '../../shared/i18n/desktop-automation.js';

import { createWebTools } from './web-tools.js';
import { PersistentShellPool, type CommandRunnerOptions } from './persistent-shell.js';

export type { ToolExecutionContext, ToolServiceDeps } from './file-tools.js';

export interface CreateToolExecutorOptions {
  commandRunner?: CommandRunnerOptions;
  service: ToolServiceDeps;
  gate?: ExecutionGate;
  web?: Parameters<typeof createWebTools>[0];
  policy?: PathPolicyConfig;
  maxAutoEditFileBytes?: number;
  maxAutoEditPerTurn?: number;
  clock?: ClockPort;
  rgPath?: string;
  maxReadBytes?: number;
  maxModelOutputChars?: number;
  searchTimeoutMs?: number;
  maxSearchFilesFallback?: number;
  /** 宿主注入的系统回收站能力（Electron shell.trashItem）。 */
  trashPath?: (absPath: string) => Promise<void>;
  /** 命令子进程环境（宿主用 sanitizeChildEnv 脱敏后注入）。 */
  commandEnv?: Record<string, string>;
  /** 生命周期钩子引擎（M6-3）。 */
  hookEngine?: HookEngine | null;
  mcpManager?: McpClientManager | null;
  /** 文件内容快照存储（回滚用）。 */
  snapshots?: {
    save(
      buffer: Buffer,
      hint: string,
    ): { relPath: string; sizeBytes: number; sha256: string; createdAt: string } | null;
  };
  /**
   * 内置浏览器宿主。桌面主进程注入 `BrowserService`；CLI 与单测缺省为不支持，
   * 此时浏览器工具整体不暴露给模型（不给假入口）。
   *
   * 允许传工厂：宿主运行时在工具执行器之后才创建浏览器服务（窗口先于服务），
   * 工厂形式让「晚绑定」不需要重建执行器，也让每轮工具清单都能拿到最新页签状态。
   */
  browser?: BrowserPort | (() => BrowserPort);
  /** 外部官方 CLI 协同端口（Wave 4 P4-B，缺省时不暴露 external_cli_* 工具）。 */
  externalCli?: ExternalCliToolPorts | (() => ExternalCliToolPorts | null);
  /** 后台桌面 UIA 协同端口（Wave 4 P4-A，缺省或未开启时不暴露 desktop_* 工具）。 */
  vault?: VaultToolPorts | (() => VaultToolPorts | null);
  desktopAutomation?: DesktopToolPorts | (() => DesktopToolPorts | null);
  /**
   * 团队能力（M4 切片 3）。宿主注入 TeamService 适配后的端口；缺省 = 不是团队成员，
   * 团队工具整体不暴露——普通会话不会看到 `team` 这类假入口。
   *
   * 与浏览器同理必须是**对象**而不是快照：`getSchemas({ sessionId })` 每轮都要按
   * 该会话的成员角色重新裁剪工具清单（角色/全队只读开关会在运行中变化）。
   */
  team?: TeamToolPorts;
  /**
   * 独立子代理调度能力（G4 三层子代理）。仅主会话（kind='main'）暴露 `subagent` 工具，
   * 子代理/成员/侧边会话自动禁用防递归，并按 enableWrite 裁剪写工具。
   */
  subagent?: SubagentToolPorts;
  /** 记忆系统宿主服务（仅主会话 kind='main' 开放 `memory` 工具，受 `omitTools` 白名单控制）。 */
  memory?: MemoryToolPorts | null;
  /** 技能注册表（M6-1；缺省时安全降级隐藏 activate_skill 与 manage_skill）。 */
  skillRegistry?: SkillRegistry | null;
  /** 规则注册表（M6-1；用于 inspect_app skills 段统计）。 */
  ruleRegistry?: RuleRegistry | null;
  /**
   * 全队只读在**执行闸内部**的第二道地板（M4 切片 2 能力缝，此处接线）。
   *
   * 为什么不只靠 executor 层那一次：闸是**所有**写/删/命令的必经之路，把地板放闸里，
   * 将来新加的工具或绕过 executeTool 的调用路径都躲不开。传 `TeamService.describeWriteDenial`
   * 即可（返回拒绝理由 = 拒，null = 放行）。缺省不拦——非团队场景行为与之前逐字段一致。
   */
  teamWriteGuard?: (sessionId: string) => string | null;
  /**
   * 被用户关掉的工具名（设置页「工具白名单」）。**必须是函数而不是数组**：
   * 设置为热变更，构造期快照会让「改了设置但这一轮还按旧名单跑」直到重启才生效。
   *
   * 与 `src/shared/tool-capabilities.ts` 的接线口径一致（那里就叫 `omitTools`）：
   * 宿主传 `() => disabledToolNames(settings.toolCapabilities)` 即可。
   *
   * 两层同时生效：`getSchemas` 剥掉入口（模型看不见），`executeTool` 再拒一次
   * （模型硬拼 tool_call 也执行不了）。只做前一层＝只关前门不关后门。
   */
  omitTools?: () => readonly string[];
  /** 后台任务管理器（run_command background=true 与 manage_task 共用；缺省由执行器内置实例化）。 */
  backgroundTasks?: BackgroundTaskManager;
  /**
   * 主会话定时唤醒服务（M12-1）。缺省则 `schedule_wakeup` 不暴露——
   * 没接服务就给模型一个假入口，是比不给更糟的事。
   */
  sessionTimers?: SessionTimerService | null;
  /** 应用运行态只读内视快照提供器（inspect_app 消费；缺省由执行器基于本地状态兜底生成）。 */
  inspectApp?: InspectAppProvider;
  /** 桌面内联层受控呈现与状态同步端口（Harness V2；CLI/测试缺省时 workbench_show 优雅返回 desktop_only）。 */
  harness?: HarnessActionPort | (() => HarnessActionPort | null);
  /** 便签墙存储端口（Harness V2 scratchpad_manage；缺省时不暴露假入口）。 */
  scratchpad?: ScratchpadManagePort | null;
  /** 新建 Goal 的默认轮次上限（默认 20）。 */
  defaultGoalMaxRounds?: () => number;
  /** 浏览器导航或预览时是否自动展开右工作台（默认 true）。 */
  autoOpenWorkbenchOnPreview?: () => boolean;
  spillDir?: string;
  /** 可选插件总览提供器（用于 inspect_app('plugins') 兜底）。 */
  pluginsProvider?: () => InspectAppSnapshot['plugins'];
  /** 已启用且受信任插件声明的 Agent 工具入口（P1-07 / #9）。 */
  pluginTools?: {
    listActiveTools(): readonly PluginActiveAgentTool[];
    invokeTool(pluginId: string, toolName: string, args: unknown, options: PluginInvokeOptions): Promise<unknown>;
  } | null;
}

export interface ToolExecutor {
  attachBtwHandback?(propose: (context: ToolExecutionContext, args: unknown) => JsonObject): void;
  /**
   * 定时唤醒服务晚绑定（M12-1）。
   *
   * 为什么是方法而不是构造入参：服务需要 SessionService 的 `wake` 回调，
   * 而 SessionService 又需要执行器——两边互相等。晚绑定把这个环解开，
   * 且没绑之前 `schedule_wakeup` 不暴露（不给模型假入口）。
   */
  attachSessionTimers?(timers: SessionTimerService | null): void;
  closeCommandShell?(sessionId: string): void;
  disposeCommandShells?(): void;
  readonly gate: ExecutionGate;
  readonly backgroundTasks: BackgroundTaskManager;
  /** 宿主是否提供浏览器能力。 */
  isBrowserAvailable(): boolean;
  prepareMcpTools(sessionId: string, signal: AbortSignal): Promise<void>;
  /**
   * 本轮工具清单。
   *
   * `sessionId` 是角色裁剪的唯一依据：宿主的执行器是全应用共享的一个实例，
   * 而「这是哪个成员的会话」只有调用时才知道。不传 sessionId 就拿不到团队工具，
   * 也不会剥掉只读角色的写工具（调用方必须传，见 executor.getSchemas）。
   */
  getSchemas(options?: {
    includeUnsupported?: boolean;
    browserAvailable?: boolean;
    sessionId?: string | null;
  }): readonly ToolSchemaDefinition[];
  executeTool(
    name: string,
    args: unknown,
    context: ToolExecutionContext,
  ): Promise<JsonValue>;
  /**
   * 透视镜（M6-5）：本轮实际发给模型的工具清单，外部服务器工具标出所属服务器。
   * 与供应商取清单同一口径（`getSchemas({ sessionId })`），只读、不改清单。
   */
  describeTurnTools?(sessionId: string): Array<{
    name: string; description: string; parameters: unknown; serverName: string | null;
  }>;
}

const RETHROW_CODES = new Set(['APPROVAL_DENIED', 'APPROVAL_MISMATCH', 'ABORTED']);

/** 插件工具超时：清单声明合法区间 1–120 秒；缺省 15 秒（与既有行为一致）。 */
const PLUGIN_TOOL_TIMEOUT_DEFAULT_MS = 15_000;
const PLUGIN_TOOL_TIMEOUT_MIN_MS = 1_000;
const PLUGIN_TOOL_TIMEOUT_MAX_MS = 120_000;

function resolvePluginToolTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return PLUGIN_TOOL_TIMEOUT_DEFAULT_MS;
  return Math.min(
    PLUGIN_TOOL_TIMEOUT_MAX_MS,
    Math.max(PLUGIN_TOOL_TIMEOUT_MIN_MS, Math.trunc(raw)),
  );
}

/** 空名单常量：避免每次 getSchemas 都新建一个空 Set（工具清单每轮都要算）。 */
const EMPTY_DISABLED: ReadonlySet<string> = new Set<string>();

const PLANNER_TOOLS = new Set([
  'read_file', 'list_dir', 'find_files', 'search_code', 'file_history', 'read_tool_output', 'inspect_app',
  'workbench_show', 'todo_read', 'todo_write', 'activate_skill', 'ask_user_question', 'exit_plan_mode', 'subagent',
]);

const PLAN_TEAM_READ_ACTIONS = ['status', 'models', 'list_saved', 'preview', 'promote_team'];
const PLAN_TEAM_QUERY_SCHEMA: ToolSchemaDefinition = {
  name: 'team',
  supported: true,
  description: '在计划模式中查看团队状态、模型和已保存的队伍，或预览队伍草稿。组队与派发需先退出计划模式。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { type: 'string', enum: PLAN_TEAM_READ_ACTIONS },
      template_id: { type: 'string', description: '要预览的已保存队伍 ID' },
    },
  },
};

function isPlanTeamRead(name: TeamToolName, args: unknown): boolean {
  if (name === 'read_board') return true;
  return name === 'team' && typeof args === 'object' && args !== null && 'action' in args &&
    typeof args.action === 'string' && PLAN_TEAM_READ_ACTIONS.includes(args.action.trim());
}

/** 凭证工具的钩子载荷只保留非敏定位字段：临时引用与任何模型夹带的明文都不进外部钩子。 */
function vaultHookInput(raw: unknown): Record<string, unknown> {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const key of ['action', 'origin', 'hwnd', 'pageId', 'documentId', 'targetId']) {
    const value = source[key];
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export function createToolExecutor(options: CreateToolExecutorOptions): ToolExecutor {
  let proposeBtwHandback: ((context: ToolExecutionContext, args: unknown) => JsonObject) | undefined;
  /**
   * 定时唤醒服务的可变引用（M12-1）：构造期为 null，由 `attachSessionTimers` 晚绑定。
   * 用闭包变量而不是改 `options`——options 是构造期快照，改它等于给未来的读者
   * 留一个「入参被就地修改」的陷阱。
   */
  let sessionTimers: SessionTimerService | null = options.sessionTimers ?? null;
  const clock = options.clock ?? (options.service as { clock?: ClockPort }).clock ?? systemClock;
  const web = createWebTools({ nowMs: () => clock.nowMs(), ...options.web });
  // 团队能力可为空：宿主没接团队时所有团队相关分支都退化成「无成员身份」。
  const teamRuntime: TeamToolRuntime = { ports: options.team ?? null, clock };

  const gateOpts: ExecutionGateOptions = {
    service: options.service,
    policy: options.policy,
    maxAutoEditFileBytes: options.maxAutoEditFileBytes,
    maxAutoEditPerTurn: options.maxAutoEditPerTurn,
    clock,
    ...(options.teamWriteGuard ? { teamWriteGuard: options.teamWriteGuard } : {}),
    ...(typeof options.team?.listPeerWorkspaces === 'function'
      ? { teamPeerWorkspaces: (sid: string) => teamRuntime.ports?.listPeerWorkspaces?.(sid) ?? null }
      : {}),
  };
  const gate = options.gate ?? new ExecutionGate(gateOpts);

  const backgroundTasks = options.backgroundTasks ?? new BackgroundTaskManager({ clock });
  const commandShells = options.commandRunner && new PersistentShellPool(options.commandRunner.killProcessTree);

  const runtime: ToolRuntimeOptions = {
    service: options.service,
    gate,
    clock,
    rgPath: options.rgPath,
    maxReadBytes: options.maxReadBytes,
    maxModelOutputChars: options.maxModelOutputChars,
    searchTimeoutMs: options.searchTimeoutMs,
    maxSearchFilesFallback: options.maxSearchFilesFallback,
    trashPath: options.trashPath,
    commandEnv: options.commandEnv,
    commandRunner: options.commandRunner && commandShells ? { ...options.commandRunner, pool: commandShells } : undefined,
    snapshots: options.snapshots,
    backgroundTasks,
    resolvePeerWorkspaces: (sessionId: string): readonly PeerWorkspaceEntry[] | null => {
      try {
        if (typeof teamRuntime.ports?.listPeerWorkspaces === 'function') {
          return teamRuntime.ports.listPeerWorkspaces(sessionId);
        }
      } catch {
        return null;
      }
      return gate.getTeamPeerWorkspaces(sessionId);
    },
  };

  // 浏览器端口可能晚于执行器创建（宿主先建窗口再建浏览器服务），因此每次按需解析。
  // 不缓存结果：工厂返回的实例本身是稳定的，但「是否有页签」必须实时判断。
  const fallbackBrowser = new UnsupportedBrowserPort();
  const resolveBrowserPort = (): BrowserPort => {
    const source = options.browser;
    if (!source) return fallbackBrowser;
    return typeof source === 'function' ? source() : source;
  };
  const resolveHarnessPort = (): HarnessActionPort | null => {
    const source = options.harness;
    if (!source) return null;
    return typeof source === 'function' ? source() : source;
  };
  const browserRuntime: BrowserToolRuntime = createBrowserToolRuntime(runtime, resolveBrowserPort, {
    revealBrowser: async (input) => {
      const port = resolveHarnessPort();
      if (!port || !port.isDesktopAvailable()) return { workbenchVisible: false };
      return port.revealBrowser(input);
    },
    autoOpenWorkbenchOnPreview: options.autoOpenWorkbenchOnPreview,
  });
  const resolveExternalCliPort = (): ExternalCliToolPorts | null => {
    const source = options.externalCli;
    if (!source) return null;
    return typeof source === 'function' ? source() : source;
  };
  const resolveVaultPort = () => typeof options.vault === 'function' ? options.vault() : options.vault;
  const resolveDesktopAutomationPort = (): DesktopToolPorts | null => {
    const source = options.desktopAutomation;
    if (!source) return null;
    return typeof source === 'function' ? source() : source;
  };

  /**
   * 按会话解析成员身份。宿主的执行器是全应用共享实例，只有 sessionId 才说得清
   * 「这是谁在用工具」。解析失败一律按「不是团队成员」处理，不让一次查询异常
   * 变成团队工具的泄漏入口。
   */
  const resolveMember = (sessionId: string | null | undefined) => {
    if (!sessionId || !teamRuntime.ports) return null;
    try {
      return teamRuntime.ports.resolveMemberContext(sessionId);
    } catch {
      return null;
    }
  };

  const resolveSubagent = (sessionId: string | null | undefined) => {
    if (!sessionId || !options.subagent) return null;
    try {
      return options.subagent.resolveSubagentContext(sessionId);
    } catch {
      return null;
    }
  };

  const readToolSession = (sessionId: string) => {
    const { storage } = options.service;
    const session = storage.getSession(sessionId);
    return session && isTurnPlanning(storage, sessionId, session.activeTurnId)
      ? { ...session, workMode: 'plan' as const }
      : session;
  };

  const resolveMcpSession = (sessionId: string | null | undefined, stableSchemas = false) => {
    if (!options.mcpManager || !sessionId) return null;
    const session = readToolSession(sessionId);
    if (!session || session.archivedAt) return null;
    const member = resolveMember(sessionId);
    const subagent = resolveSubagent(sessionId);
    if ((session.kind === 'member' && !member) || (session.kind === 'subagent' && !subagent) ||
        member?.enableMcp === false || subagent?.enableMcp === false) return null;
    if ((session.workMode === 'plan' && (!stableSchemas ||
        isTurnPlanning(options.service.storage, sessionId, session.activeTurnId))) || session.permissionMode === 'readOnly' ||
        (member && (isReadOnlyMemberRole(member.role) || member.teamReadonly || !member.enableWrite)) ||
        (subagent && !subagent.enableWrite)) return null;
    return session;
  };

  const canUseSubagent = (sessionId: string | null | undefined): boolean => {
    if (!sessionId || !options.subagent) return false;
    try {
      return options.subagent.canUseSubagentTool(sessionId) === true;
    } catch {
      return false;
    }
  };

  /**
   * 用户关掉的工具名。provider 抛错按「空名单」处理：设置文件坏了不该把全部工具封死，
   * 但**已剥掉的入口仍由 getSchemas 的 case 兜住**——这里容错只是不让它连带炸掉执行器。
   */
  const resolveDisabledTools = (): ReadonlySet<string> => {
    const source = options.omitTools;
    if (!source) return EMPTY_DISABLED;
    try {
      const names = source();
      return names.length > 0 ? new Set<string>(names) : EMPTY_DISABLED;
    } catch {
      return EMPTY_DISABLED;
    }
  };

  const isSubagentProfileWriteBlocked = (sessionId: string, member: ReturnType<typeof resolveMember>): boolean =>
    Boolean(member && (member.role !== 'coordinator' || member.teamReadonly || !member.enableWrite)) ||
    Boolean(options.teamWriteGuard?.(sessionId));

  const assertSubagentProfileApplyAllowed = (context: ToolExecutionContext): string => {
    const { sessionId, turnId, signal } = context;
    const session = readToolSession(sessionId);
    if (!session || session.kind !== 'main' || session.deletedAt || session.archivedAt || !canUseSubagent(sessionId)) {
      throw validationError('只有有效的主会话能保存专员档案。', 'subagent_main_only');
    }
    const phase = options.service.orchestration?.phase(sessionId) ?? null;
    const member = resolveMember(sessionId);
    if (session.workMode === 'plan' || phase === 'plan' || session.permissionMode === 'readOnly' ||
        isSubagentProfileWriteBlocked(sessionId, member)) {
      throw validationError('当前处于计划或只读模式，无法写入专员档案。', 'subagent_profile_write_blocked');
    }
    if (signal?.aborted || (session.activeTurnId !== null && session.activeTurnId !== turnId) || resolveDisabledTools().has('subagent')) {
      throw validationError('当前确认已失效，请在有效会话中重新发起。', 'subagent_profile_context_changed');
    }
    return JSON.stringify([session.projectId, session.workspaceRoot, getSessionWorkspaceRootForError(options.service, sessionId),
      session.workMode, session.permissionMode, session.activeTurnId, phase, member?.teamId ?? null, member?.memberId ?? null]);
  };

  // 浏览器宿主就绪即可导航或快照，这两个工具能在同一步创建首个页签。
  const isBrowserAvailable = (): boolean => resolveBrowserPort().available;

  const toPluginExposedToolName = (pluginId: string, toolName: string): ToolName =>
    `plugin_${pluginId.replace(/-/g, '_')}_${toolName}` as ToolName;

  const collectActivePluginToolMap = (): Map<string, PluginActiveAgentTool> => {
    const map = new Map<string, PluginActiveAgentTool>();
    if (!options.pluginTools) return map;
    for (const entry of options.pluginTools.listActiveTools()) {
      const exposed = toPluginExposedToolName(entry.pluginId, entry.tool.name);
      if (!map.has(exposed)) {
        map.set(exposed, entry);
      }
    }
    return map;
  };

  const computeSchemas = (schemaOptions?: {
    includeUnsupported?: boolean;
    browserAvailable?: boolean;
    sessionId?: string | null;
  }) => {
    const browserAvailable =
      schemaOptions?.browserAvailable !== undefined
        ? schemaOptions.browserAvailable && resolveBrowserPort().available
        : isBrowserAvailable();
    // 角色裁剪：清单和分发使用同一会话身份。
    const sessionId = schemaOptions?.sessionId;
    const session = sessionId ? readToolSession(sessionId) : null;
    const orchestrated = !!(sessionId && options.service.orchestration?.phase(sessionId));
    const planning = session?.workMode === 'plan' && (!orchestrated ||
      isTurnPlanning(options.service.storage, session.id, session.activeTurnId));
    const member = resolveMember(sessionId);
    const subagentCtx = resolveSubagent(sessionId);
    // 用户设置里关掉的工具：与角色裁剪叠加（两者取并集，都剥）。
    // 设置里可能写任意字符串（含不存在的工具名/未来版本的名字），所以按 ToolName 宽化——
    // 不认识的项在 getToolSchemas 里自然过滤掉，不会误伤。
    const disabled = resolveDisabledTools();
    const omittedBySettings = disabled.size > 0 ? ([...disabled] as ToolName[]) : [];

    let teamTools: readonly TeamToolName[] | undefined;
    if (member) {
      const filtered = resolveTeamToolNames(member).filter((name) => !disabled.has(name));
      teamTools = filtered.length > 0 ? filtered : undefined;
    } else if (sessionId && !subagentCtx && !disabled.has('team')) {
      let canCreate: boolean;
      try {
        canCreate = teamRuntime.ports?.canCreateTeam?.(sessionId) === true;
      } catch {
        canCreate = false;
      }
      if (canCreate) {
        teamTools = ['team'];
      }
    }

    const subagentAvailable = !disabled.has('subagent') && canUseSubagent(sessionId);
    const memoryOmitted: readonly ToolName[] =
      !options.memory ||
      Boolean(member) ||
      Boolean(subagentCtx) ||
      (Boolean(sessionId) && (!session || session.kind !== 'main'))
        ? ['memory']
        : [];
    const skillOmitted: readonly ToolName[] = !options.skillRegistry
      ? ['activate_skill', 'manage_skill']
      : Boolean(member) ||
          Boolean(subagentCtx) ||
          (Boolean(sessionId) && (!session || session.kind !== 'main'))
        ? ['manage_skill']
        : [];

    /**
     * 主会话定时唤醒（M12-1）只给主会话、且非只读/非计划模式：
     * 侧边对话/子代理/团队成员定闹钟没有意义（它们没有「睡下等结果」的场景），
     * 只读与计划模式下模型本就不该发起任何会改变后续行为的动作。
     */
    const wakeupOmitted: readonly ToolName[] =
      !sessionTimers ||
      Boolean(member) ||
      Boolean(subagentCtx) ||
      (Boolean(sessionId) && (!session || session.kind !== 'main')) ||
      session?.permissionMode === 'readOnly' ||
      planning
        ? ['schedule_wakeup']
        : [];

    const mcpSession = resolveMcpSession(sessionId, orchestrated);
    const mcpSchemas = mcpSession
      ? (options.mcpManager?.getSchemas(mcpSession.workspaceRoot, mcpSession.id) ?? [])
        .filter((schema) => !disabled.has(schema.name))
      : [];
    if (mcpSession?.kind === 'main' && !member && options.service.askUserQuestions && !disabled.has('mcp_manage')) {
      mcpSchemas.push(MCP_MANAGEMENT_SCHEMA);
    }

    const isReadonlyContext =
      Boolean(session?.permissionMode === 'readOnly' || planning) ||
      Boolean(subagentCtx && !subagentCtx.enableWrite) ||
      Boolean(options.team?.describeWriteDenial?.(sessionId ?? '')) ||
      Boolean(
        member &&
          (isReadOnlyMemberRole(member.role) || member.teamReadonly || !member.enableWrite),
      );
    const pluginSchemas: ToolSchemaDefinition[] = [];
    for (const [exposedName, entry] of collectActivePluginToolMap().entries()) {
      if (disabled.has(exposedName)) continue;
      if (isReadonlyContext && (entry.tool.readOnly !== true || entry.tool.requireExplicitApproval === true)) continue;
      pluginSchemas.push({
        name: exposedName as ToolName,
        description: `插件「${entry.pluginName}」工具：${entry.tool.description}`,
        parameters: entry.tool.parameters as JsonObject,
        supported: true,
      });
    }

    const externalCliAvailable =
      Boolean(resolveExternalCliPort()) &&
      !member &&
      !subagentCtx &&
      (!sessionId || session?.kind === 'main') &&
      !isReadonlyContext &&
      !orchestrated;
    const desktopAutomationAvailable =
      Boolean(resolveDesktopAutomationPort()?.isEnabled()) &&
      !member &&
      !subagentCtx &&
      (!sessionId || session?.kind === 'main') &&
      !isReadonlyContext &&
      !orchestrated;
    const builtins = getToolSchemas({
      includeUnsupported: schemaOptions?.includeUnsupported,
      browserAvailable,
      teamTools: planning ? teamTools?.filter((name) => name === 'team' || name === 'read_board') : teamTools,
      subagentAvailable,
      subagentAccess: isReadonlyContext || orchestrated || !options.service.askUserQuestions ? 'noApply' : undefined,
      externalCliTools: externalCliAvailable
        ? (buildExternalCliToolSchemas() as unknown as ToolSchemaDefinition[])
        : undefined,
      vaultTools: resolveVaultPort()?.isAvailable() && !member && !subagentCtx &&
        (!sessionId || session?.kind === 'main') && !isReadonlyContext && !orchestrated
        ? buildVaultToolSchemas({ includeBrowserFill: browserAvailable, includeDesktopFill: desktopAutomationAvailable }) : undefined,
      desktopAutomationTools: desktopAutomationAvailable
        ? (buildDesktopToolSchemas() as unknown as ToolSchemaDefinition[])
        : undefined,
      omitTools: [
        ...(!proposeBtwHandback || session?.kind !== 'side' ? ['btw_propose_handback' as const] : []),
        ...(member ? resolveTeamOmittedTools(member) : []),
        ...(subagentCtx ? resolveSubagentOmittedTools(subagentCtx) : []),
        ...memoryOmitted,
        ...skillOmitted,
        ...wakeupOmitted,
        ...omittedBySettings,
        ...(session?.permissionMode === 'readOnly' || planning ? ['web_search' as const, 'fetch_url' as const] : []),
        ...(!options.spillDir ? ['read_tool_output' as const] : []),
        ...(!planning && !orchestrated ? ['exit_plan_mode' as const] : []),
        ...(isReadonlyContext ? ['request_permission_grant' as const] : []),
        ...(Boolean(member) || Boolean(subagentCtx) || (Boolean(sessionId) && (!session || session.kind !== 'main'))
          ? ['goal_manage' as const]
          : []),
        ...(!options.scratchpad ? ['scratchpad_manage' as const] : []),
      ],
    });
    return [
      ...(planning ? builtins.map((tool) => tool.name === 'team' ? PLAN_TEAM_QUERY_SCHEMA : tool) : builtins),
      ...mcpSchemas, ...pluginSchemas,
      ...(orchestrated && !disabled.has('handoff_to_planner') ? [HANDOFF_TO_PLANNER_SCHEMA] : []),
    ];
  };

  const buildMcpSnapshot = (sessionId?: string): InspectAppSnapshot['mcpSystem'] => {
    const session = resolveMcpSession(sessionId);
    if (!session || !options.mcpManager) return null;
    const overview = options.mcpManager.listOverview(session.workspaceRoot);
    const disabled = resolveDisabledTools();
    const servers = overview.servers.map(({ name, status, tools }) => ({
      name, status, tools: tools.filter((tool) => !disabled.has(tool.name)).map((tool) => tool.name),
    }));
    return { toolCount: servers.reduce((count, row) => count + row.tools.length, 0),
      autoDeferred: overview.autoDeferred, servers };
  };

  const buildToolAvailability = (sessionId?: string, provided?: InspectAppSnapshot['tools']): InspectAppSnapshot['tools'] => {
    const session = sessionId ? readToolSession(sessionId) : null;
    const phase = sessionId ? options.service.orchestration?.phase(sessionId) : null;
    const member = resolveMember(sessionId);
    const subagent = resolveSubagent(sessionId);
    const orchestrated = Boolean(phase);
    const planning = session?.workMode === 'plan' && (!orchestrated ||
      isTurnPlanning(options.service.storage, session.id, session.activeTurnId));
    const enabled = new Set<string>(provided?.enabled.length ? provided.enabled
      : computeSchemas({ sessionId, includeUnsupported: false }).map(({ name }) => name));
    const reasons = new Map<string, Set<string>>();
    const codes = new Map<string, InspectDisabledToolCode>();
    const disable = (name: string, reason: string, code?: InspectDisabledToolCode) => {
      const existing = reasons.get(name);
      if (existing) existing.add(reason);
      else reasons.set(name, new Set([reason]));
      if (code && !codes.has(name)) codes.set(name, code);
      enabled.delete(name);
    };
    for (const entry of provided?.disabled ?? []) {
      disable(entry.name, entry.reason, entry.code);
    }
    for (const name of resolveDisabledTools()) {
      if (!reasons.has(name)) disable(name, '已在设置中停用', 'disabled_in_settings');
    }
    const browserReady = isBrowserAvailable();
    const desktopAvailable = resolveHarnessPort()?.isDesktopAvailable() === true;
    const plugins = collectActivePluginToolMap();
    const mcpTools = session && options.mcpManager
      ? options.mcpManager.listOverview(session.workspaceRoot).servers.flatMap(({ tools }) => tools.map(({ name }) => name))
      : [];
    const candidates = new Set([
      ...TOOL_SCHEMAS.filter(({ supported }) => supported).map(({ name }) => name),
      ...BROWSER_TOOL_NAMES, ...TEAM_TOOL_NAMES, ...VAULT_TOOL_NAMES, ...DESKTOP_TOOL_NAMES, 'subagent', ...plugins.keys(), ...mcpTools,
      ...(options.mcpManager ? ['mcp_manage', 'mcp_search'] : []),
    ]);
    const readonlyRole = (member && (isReadOnlyMemberRole(member.role) || member.teamReadonly || !member.enableWrite))
      || (subagent && !subagent.enableWrite);
    const desktopPort = resolveDesktopAutomationPort();
    const desktopEnabled = desktopPort?.isEnabled();
    for (const name of candidates) {
      if (isDesktopToolName(name)) {
        if (!desktopPort) disable(name, '当前运行环境未接入后台电脑操作服务', 'desktop_only');
        else if (!desktopEnabled) disable(name, '后台电脑操作总开关未开启', 'disabled_in_settings');
        else if (options.team?.describeWriteDenial?.(sessionId ?? '')) disable(name, '受团队角色或全队只读策略限制', 'readonly_mode');
        else if (session?.permissionMode === 'readOnly') disable(name, '当前会话处于只读模式', 'readonly_mode');
        else if (phase === 'plan' || planning) disable(name, '当前会话处于计划模式', 'requires_plan_mode');
        else if (member || subagent || (sessionId && session?.kind !== 'main')) disable(name, '仅主会话可用', 'main_session_only');
        else if (orchestrated) disable(name, '当前编排阶段不可用后台电脑操作工具', 'unavailable');
        else if (!reasons.has(name)) enabled.add(name);
        continue;
      }
      const plugin = plugins.get(name);
      const mcp = name.startsWith('mcp_');
      const writePlugin = plugin && (plugin.tool.readOnly !== true || plugin.tool.requireExplicitApproval === true);
      const sessionRestricted = isTeamMemberWriteTool(name) || writePlugin || mcp
        || name === 'manage_skill' || name === 'schedule_wakeup' || name === 'web_search' || name === 'fetch_url';
      if (session?.permissionMode === 'readOnly' && sessionRestricted) {
        disable(name, '当前会话处于只读模式', 'readonly_mode');
      }
      if ((phase === 'plan' && !PLANNER_TOOLS.has(name)) ||
          (session?.workMode === 'plan' && (sessionRestricted ||
            (member && isTeamToolName(name) && name !== 'team' && name !== 'read_board')))) {
        disable(name, '当前会话处于计划模式', 'requires_plan_mode');
      }
      if (member && (explainTeamToolDenial(member, name) ||
          (readonlyRole && (writePlugin || mcp)) || (mcp && !member.enableMcp))) {
        disable(name, '受团队角色或全队只读策略限制', 'readonly_mode');
      }
      if (subagent && (explainSubagentToolDenial(subagent, name) ||
          (readonlyRole && (writePlugin || mcp)) || (mcp && !subagent.enableMcp))) {
        disable(name, '受子代理角色或只读策略限制', 'readonly_mode');
      }
      if ((member || subagent || (session && session.kind !== 'main')) &&
          (name === 'manage_skill' || name === 'schedule_wakeup' || name === 'goal_manage')) {
        disable(name, '仅主会话可用', 'main_session_only');
      }
      if (!browserReady && isBrowserToolName(name)) {
        disable(name, '当前无可用浏览器页签', 'desktop_only');
      }
      if (VAULT_TOOL_NAMES.includes(name as (typeof VAULT_TOOL_NAMES)[number])) {
        if (options.team?.describeWriteDenial?.(sessionId ?? '')) {
          disable(name, '受团队角色或全队只读策略限制', 'readonly_mode');
        }
        if (session?.permissionMode === 'readOnly') disable(name, '当前会话处于只读模式', 'readonly_mode');
        if (phase === 'plan' || planning) disable(name, '当前会话处于计划模式', 'requires_plan_mode');
        if (member || subagent || (session && session.kind !== 'main')) disable(name, '仅主会话可用', 'main_session_only');
        if (orchestrated) disable(name, '当前编排阶段不可用凭证工具', 'unavailable');
        if (!resolveVaultPort()?.isAvailable()) disable(name, '当前运行环境未接入安全凭证服务', 'desktop_only');
        if (name === 'desktop_fill_secret') {
          if (!desktopPort) disable(name, '桌面操作不可用', 'desktop_only');
          else if (!desktopEnabled) disable(name, '桌面操作已关闭', 'disabled_in_settings');
        }
        if (name === 'browser_fill_secret' && !browserReady) disable(name, '当前无可用浏览器页签', 'desktop_only');
      }
      if (!enabled.has(name) && !reasons.has(name)) {
        if (isTeamToolName(name) && !member) {
          disable(name, '需先创建或加入团队（使用 /team 或 team 工具建队）', 'requires_team');
        } else if (name === 'exit_plan_mode' && !planning && !orchestrated) {
          disable(name, '仅在计划模式（Plan）下可用', 'requires_plan_mode');
        }
      }
    }
    if (!desktopAvailable && !reasons.has('workbench_show')) {
      disable('workbench_show', '工作台呈现仅桌面端可用（无头模式将返回 desktop_only）', 'desktop_only');
    }
    if (!enabled.has('memory') && !reasons.has('memory')) {
      disable('memory', options.memory ? '仅主会话开放记忆系统' : '当前宿主未接入记忆服务', options.memory ? 'main_session_only' : 'unavailable');
    }
    return {
      enabled: [...enabled],
      disabled: [...reasons].map(([name, entries]) => ({
        name,
        reason: [...entries].join('；'),
        ...(codes.has(name) ? { code: codes.get(name) } : {}),
      })),
    };
  };

  const buildHarnessL0Sections = (sessionId?: string) => {
    const storage = options.service.storage;
    const rawGoal = sessionId && typeof storage.getSessionGoal === 'function'
      ? storage.getSessionGoal(sessionId)
      : null;
    const goal: InspectAppSnapshot['goal'] = rawGoal
      ? {
          active: rawGoal.status === 'active',
          status: rawGoal.status,
          objective: rawGoal.objective,
          rounds: rawGoal.rounds ?? 0,
          maxRounds: rawGoal.maxRounds ?? options.defaultGoalMaxRounds?.() ?? DEFAULT_GOAL_MAX_ROUNDS,
          continuation: rawGoal.continuation === true,
          blockedReason: rawGoal.blockedReason ?? null,
        }
      : null;
    const todoList = sessionId && typeof storage.listTodos === 'function'
      ? storage.listTodos(sessionId)
      : [];
    const currentTodo =
      todoList.find((item) => item.status === 'in_progress') ??
      todoList.find((item) => item.status === 'pending') ??
      null;
    const todos: InspectAppSnapshot['todos'] = {
      total: todoList.length,
      completed: todoList.filter((item) => item.status === 'completed').length,
      inProgress: todoList.filter((item) => item.status === 'in_progress').length,
      pending: todoList.filter((item) => item.status === 'pending').length,
      currentContent: currentTodo ? currentTodo.content : null,
    };
    const workbench: InspectAppSnapshot['workbench'] =
      resolveHarnessPort()?.getWorkbenchSnapshot?.(sessionId) ?? null;
    const scratchpad: InspectAppSnapshot['scratchpad'] = options.scratchpad
      ? (() => {
          const active = options.scratchpad!.listNotes(false);
          const archived = options.scratchpad!.listNotes(true);
          return {
            activeCount: active.length,
            archivedCount: archived.length,
            recentTitles: active.slice(0, 10).map((note) => {
              const firstLine = note.content.replace(/\r\n/g, '\n').split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
              return {
                id: note.id,
                title: firstLine.slice(0, 60) || '便签',
                pinned: note.pinned,
                updatedAt: note.updatedAt,
              };
            }),
          };
        })()
      : null;
    return { goal, todos, workbench, scratchpad };
  };

  const buildFallbackInspectSnapshot = (sessionId?: string): InspectAppSnapshot => {
    const session = sessionId ? options.service.storage.getSession(sessionId) : null;
    const member = resolveMember(sessionId);
    const tasks = backgroundTasks.list();
    const runningCount = tasks.filter((t) => t.status === 'running').length;
    const { enabled, disabled } = buildToolAvailability(sessionId);
    let teamOverview: InspectAppSnapshot['team'] = null;
    if (member && teamRuntime.ports) {
      try {
        const status = teamRuntime.ports.getStatus(member.teamId);
        teamOverview = {
          active: status.team.archivedAt === null,
          teamId: status.team.id,
          title: status.team.title,
          teamReadonly: status.team.teamReadonly,
          memberCount: status.members.length,
          workingCount: status.members.filter((m) => m.state === 'working').length,
          waitingCount: status.members.filter((m) => m.state === 'waiting').length,
          stoppedCount: status.members.filter((m) => m.state === 'stopped').length,
          selfRole: member.role,
          selfMemberName: member.memberName,
        };
      } catch {
        teamOverview = {
          active: true,
          teamId: member.teamId,
          title: member.teamTitle,
          teamReadonly: member.teamReadonly,
          memberCount: 0,
          workingCount: 0,
          waitingCount: 0,
          stoppedCount: 0,
          selfRole: member.role,
          selfMemberName: member.memberName,
        };
      }
    }
    return {
      appVersion: '1.0.0',
      sessionId: session?.id ?? sessionId ?? null,
      capabilities: buildProductCapabilitiesManifest(inspectCapabilityState({
        memory: options.memory,
        vault: options.vault,
      })),
      model: {
        providerId: session?.providerId ?? null,
        modelId: session?.modelId ?? null,
        contextWindowTokens: null,
        usedTokens: null,
        utilizationRatio: null,
      },
      modes: {
        permissionMode: session?.permissionMode ?? null,
        workMode: session?.workMode ?? null,
      },
      tools: { enabled, disabled },
      workspace: {
        workspaceRoot: session?.workspaceRoot ?? null,
        extraRoots: [...(gate.getPathPolicy()?.extraRoots ?? [])],
      },
      backgroundTasks: {
        runningCount,
        totalCount: tasks.length,
        tasks: tasks.map((t) => ({
          taskId: t.taskId,
          command: t.command,
          shell: t.shell,
          status: t.status,
          pid: t.pid,
        })),
      },
      team: teamOverview,
      ...buildHarnessL0Sections(sessionId),
      schedules: null,
      mcpSystem: buildMcpSnapshot(sessionId),
      memorySystem: options.memory
        ? options.memory.getStatus({ projectId: session?.projectId ?? null })
        : null,
      skillsSystem: options.skillRegistry
        ? (() => {
            const ws = session?.workspaceRoot ?? null;
            const overview = options.skillRegistry.listOverview(ws);
            const rules = options.ruleRegistry
              ? options.ruleRegistry.listRules({
                  workspaceRoot: ws,
                  disabledRuleIds: overview.config.disabledRuleIds,
                  autoDiscover: overview.config.autoDiscoverExternal,
                })
              : [];
            return {
              totalSkills: overview.skills.length,
              effectiveSkills: overview.effectiveSkillCount,
              exposedSkills: overview.skills.filter(
                (s) => s.shadowedBy === null && s.enabled && s.exposedInPrompt,
              ).length,
              totalRules: rules.length,
              effectiveRules: rules.filter((r) => r.enabled).length,
              workspaceRoot: ws,
            };
          })()
        : null,
      plugins: options.pluginsProvider ? options.pluginsProvider() : null,
    };
  };

  const inspectProvider: InspectAppProvider = async (ctx) => {
    if (!options.inspectApp) {
      return buildFallbackInspectSnapshot(ctx?.sessionId);
    }
    const provided = await options.inspectApp(ctx);
    const tasks = backgroundTasks.list();
    const bgSnapshot =
      provided.backgroundTasks.totalCount === 0 && tasks.length > 0
        ? {
            runningCount: tasks.filter((t) => t.status === 'running').length,
            totalCount: tasks.length,
            tasks: tasks.map((t) => ({
              taskId: t.taskId,
              command: t.command,
              shell: t.shell,
              status: t.status,
              pid: t.pid,
            })),
          }
        : provided.backgroundTasks;
    const l0 = buildHarnessL0Sections(ctx?.sessionId);
    return {
      ...provided,
      tools: buildToolAvailability(ctx?.sessionId, provided.tools),
      backgroundTasks: bgSnapshot,
      goal: provided.goal !== undefined ? provided.goal : l0.goal,
      todos: provided.todos !== undefined ? provided.todos : l0.todos,
      workbench: provided.workbench !== undefined ? provided.workbench : l0.workbench,
      scratchpad: provided.scratchpad !== undefined ? provided.scratchpad : l0.scratchpad,
      schedules: provided.schedules !== undefined ? provided.schedules : null,
      mcpSystem: buildMcpSnapshot(ctx?.sessionId),
      plugins: provided.plugins !== undefined
        ? provided.plugins
        : (options.pluginsProvider ? options.pluginsProvider() : null),
    };
  };

  const runMcpTool = async (name: string, input: unknown, context: ToolExecutionContext): Promise<JsonValue> => {
    const manager = options.mcpManager;
    const session = resolveMcpSession(context.sessionId);
    if (!manager || !session) throw teamToolDenied('本会话的权限不允许使用外部服务器工具', 'mcp_disabled_for_session');
    const args = parseMcpArguments(input);
    if (name === 'mcp_manage') {
      const askUserQuestions = options.service.askUserQuestions;
      const assertAllowed = () => {
        const current = resolveMcpSession(context.sessionId);
        if (context.signal?.aborted) throw new CoreError('ABORTED', '已取消服务器管理操作', { recoverable: true });
        if (current?.kind !== 'main' || resolveMember(context.sessionId) ||
            current.workspaceRoot !== session.workspaceRoot || resolveDisabledTools().has(name)) {
          throw validationError('当前会话无法管理外部服务器');
        }
      };
      assertAllowed();
      if (!askUserQuestions) throw validationError('当前宿主无法发起配置确认');
      return runMcpManagement({ args, manager, session, context, askUserQuestions, assertAllowed });
    }
    if (name === 'mcp_search') {
      if (!manager.getSchemas(session.workspaceRoot, session.id).some((schema) => schema.name === name)) {
        throw validationError('当前没有需要查找的外部工具');
      }
      const query = args.query;
      if (Object.keys(args).length !== 1 || typeof query !== 'string' || !query.trim() || query.length > 240) {
        throw validationError('请填写要查找的工具名称或用途');
      }
      return { ok: true, tools: manager.search(session.workspaceRoot, session.id, query)
        .filter((tool) => !resolveDisabledTools().has(tool.name)) };
    }
    const target = manager.resolveTool(name, session.workspaceRoot, session.id);
    if (!target) throw validationError('外部工具当前不可用，请先检查连接或查找该工具');
    validateMcpArguments(target.inputSchema, args);
    manager.assertCurrent(target);
    await gate.authorizeMcpCall({
      ...context, toolName: name, serverName: target.serverName,
      targetIdentity: target.identity, argumentsJson: JSON.stringify(args),
    });
    const currentSession = resolveMcpSession(context.sessionId);
    if (!currentSession || currentSession.workspaceRoot !== session.workspaceRoot || resolveDisabledTools().has(name)) {
      throw validationError('会话的外部工具权限或工作区已变更');
    }
    return manager.callTool(target, args, context.signal);
  };

  return {
    attachBtwHandback: (propose) => { proposeBtwHandback = propose; },
    closeCommandShell: (id) => commandShells?.stop(id),
    disposeCommandShells: () => commandShells?.dispose(),
    gate,
    backgroundTasks,
    isBrowserAvailable,
    async prepareMcpTools(sessionId, signal) {
      const session = resolveMcpSession(sessionId, !!options.service.orchestration?.phase(sessionId));
      if (session) await options.mcpManager?.prepare(session.workspaceRoot, signal);
    },
    getSchemas: computeSchemas,
    describeTurnTools(sessionId) {
      const schemas = computeSchemas({ sessionId });
      const session = resolveMcpSession(sessionId);
      const owners = new Map<string, string>();
      if (session && options.mcpManager) {
        for (const server of options.mcpManager.listOverview(session.workspaceRoot).servers) {
          for (const tool of server.tools) owners.set(tool.name, server.name);
        }
      }
      const pluginOwners = collectActivePluginToolMap();
      return schemas.map((schema) => {
        const pluginOwner = pluginOwners.get(schema.name);
        return {
          name: schema.name,
          description: schema.description ?? '',
          parameters: schema.parameters,
          serverName: pluginOwner
            ? `plugin:${pluginOwner.pluginId}`
            : schema.name === 'mcp_search'
              ? '*'
              : owners.get(schema.name) ?? null,
        };
      });
    },
    async executeTool(
      name: string,
      args: unknown,
      context: ToolExecutionContext,
    ): Promise<JsonValue> {
      if (context.signal?.aborted) {
        throw new CoreError('ABORTED', '工具执行前运行已中止', { recoverable: true });
      }

      const workspaceRootReal = getSessionWorkspaceRootForError(
        options.service,
        context.sessionId,
      );
      const policy = gate.getPathPolicy();

      try {
        // 第二道防线（M4 切片 3）：剥 schema 只是不给入口，模型硬调仍会打到这里。
        // 团队工具按 sessionId 查角色再拒一次；写工具在进 gate 前先过只读/全队只读地板。
        const phase = options.service.orchestration?.phase(context.sessionId);
        const profileAction = name === 'subagent' ? readSubagentAction(args) : undefined;
        const profileRead = isSubagentProfileReadAction(profileAction);
        const profileManagement = profileRead || profileAction === 'apply';
        const planningThisTurn = isTurnPlanning(options.service.storage, context.sessionId, context.turnId);
        if ((phase === 'plan' || planningThisTurn) && (!PLANNER_TOOLS.has(name) || (name === 'subagent' && !profileRead))) {
          throw validationError('规划阶段仅可检索、整理计划与提问。请先提交计划等待批准。');
        }
        if (name === 'handoff_to_planner' && phase !== 'execute') {
          throw validationError('只有执行阶段可交回规划复核');
        }
        // 定时唤醒的第二道防线（M12-1）：剥 schema 只是不给入口，模型硬拼 tool_call 仍会打到这里。
        if (name === 'schedule_wakeup') {
          const wakeSession = readToolSession(context.sessionId);
          const wakeDenied = !sessionTimers
            ? '当前运行环境没有接入定时唤醒服务'
            : wakeSession?.kind !== 'main'
              ? '只有主会话可以定时唤醒自己；侧边对话、子代理与团队成员不适用'
              : wakeSession.permissionMode === 'readOnly' || wakeSession.workMode === 'plan'
                ? '只读与计划模式下不能定时唤醒'
                : null;
          if (wakeDenied) {
            throw validationError(`${wakeDenied}。`, 'schedule_wakeup_not_allowed');
          }
        }
        if (resolveDisabledTools().has(name)) {
          throw new CoreError(
            'UNSUPPORTED',
            `工具「${name}」已在设置中被关闭，本次调用被拒绝。要用它请先在设置里打开。`,
            { recoverable: true, detail: 'tool_disabled_by_settings' },
          );
        }
        const subagentCtx = resolveSubagent(context.sessionId);
        if (subagentCtx) {
          const subagentDenial = explainSubagentToolDenial(subagentCtx, name);
          if (subagentDenial) {
            throw teamToolDenied(subagentDenial, 'subagent_policy_denied');
          }
          if (name === 'manage_task' && !subagentCtx.enableWrite) {
            const action =
              typeof args === 'object' && args !== null && 'action' in args
                ? (args as { action?: unknown }).action
                : undefined;
            if (action === 'send_input' || action === 'kill') {
              throw teamToolDenied(
                `只读子代理策略不允许控制或终止后台任务（manage_task:${action} 已拒绝）`,
                'subagent_policy_denied',
              );
            }
          }
        }
        const member = resolveMember(context.sessionId);
        if (member) {
          const denial = explainTeamToolDenial(member, name);
          if (denial) {
            throw teamToolDenied(
              denial,
              isTeamToolName(name)
                ? 'team_tool_not_allowed_for_role'
                : isReadOnlyMemberRole(member.role)
                  ? 'team_member_readonly'
                  : 'team_member_denied',
            );
          }
          if (name === 'manage_task') {
            const action =
              typeof args === 'object' && args !== null && 'action' in args
                ? (args as { action?: unknown }).action
                : undefined;
            if (
              (action === 'send_input' || action === 'kill') &&
              (isReadOnlyMemberRole(member.role) || member.teamReadonly || !member.enableWrite)
            ) {
              throw teamToolDenied(
                `当前成员策略不允许控制或终止后台任务（manage_task:${action} 已拒绝）`,
                isReadOnlyMemberRole(member.role) ? 'team_member_readonly' : 'team_member_denied',
              );
            }
          }
        }

        const isMcp = name.startsWith('mcp_');
        if (isMcp && !resolveMcpSession(context.sessionId)) {
          throw teamToolDenied('本会话的权限不允许使用外部服务器工具', 'mcp_disabled_for_session');
        }
        const isPluginTool = name.startsWith('plugin_');
        const initialPluginTool = isPluginTool
          ? collectActivePluginToolMap().get(name) ?? null
          : null;
        if (isPluginTool && !initialPluginTool) {
          throw validationError(`插件工具「${name}」当前不可用、已停用或已被吊销`);
        }
        if (initialPluginTool && (initialPluginTool.tool.readOnly !== true || initialPluginTool.tool.requireExplicitApproval === true)) {
          if (subagentCtx && !subagentCtx.enableWrite) {
            throw teamToolDenied(
              `子代理「${subagentCtx.agentName}」当前为只读（enableWrite=false），禁止调用插件写入工具 ${name}`,
              'subagent_policy_denied',
            );
          }
          if (
            member &&
            (isReadOnlyMemberRole(member.role) || member.teamReadonly || !member.enableWrite)
          ) {
            throw teamToolDenied(
              `当前团队成员策略不允许调用插件写入工具（${name} 已拒绝）`,
              isReadOnlyMemberRole(member.role) ? 'team_member_readonly' : 'team_member_denied',
            );
          }
          const currentSession = options.service.storage.getSession(context.sessionId);
          if (
            currentSession?.workMode === 'plan' ||
            currentSession?.permissionMode === 'readOnly'
          ) {
            throw approvalDenied(`只读或计划模式禁止调用插件写入工具：${name}`);
          }
        }
        const hookEngine = options.hookEngine ?? null;
        const sessionForHooks = hookEngine
          ? options.service.storage.getSession(context.sessionId)
          : null;
        let effectiveArgs: unknown = args;
        let preHookContext: string | null = null;
        if (hookEngine) {
          const preRes = await hookEngine.trigger({
            event: 'PreToolUse',
            target: name,
            workspaceRoot: sessionForHooks?.workspaceRoot ?? null,
            sessionId: context.sessionId,
            payload: { toolName: name, toolArgs: name === 'mcp_manage' ? mcpManagementHookInput(args)
              : profileManagement ? { action: profileAction } : isVaultToolName(name) ? vaultHookInput(args) : args },
            signal: context.signal,
          });
          if (preRes.blocked) {
            return formatToolErrorResult(
              new CoreError(
                'VALIDATION_ERROR',
                preRes.reason ?? `生命周期钩子拦截了工具「${name}」的执行`,
                { recoverable: true, detail: 'hook_blocked' },
              ),
              workspaceRootReal,
              policy,
            );
          }
          if (
            name !== 'mcp_manage' && !profileManagement && preRes.updatedInput &&
            !(name === 'subagent' && (isSubagentProfileReadAction(readSubagentAction(preRes.updatedInput)) ||
              readSubagentAction(preRes.updatedInput) === 'apply')) &&
            typeof args === 'object' &&
            args !== null &&
            !Array.isArray(args)
          ) {
            effectiveArgs = { ...(args as Record<string, unknown>), ...preRes.updatedInput };
          }
          preHookContext = preRes.additionalContext;
        }

        const executeResolvedTool = async (toolArgs: unknown): Promise<JsonValue> => {
          if (isMcp) return runMcpTool(name, toolArgs, context);
          if (isPluginTool) {
            const livePluginTool = collectActivePluginToolMap().get(name) ?? null;
            if (!livePluginTool) {
              throw validationError(`插件工具「${name}」在执行前已被停用、卸载或吊销`);
            }
            if (livePluginTool.tool.readOnly !== true || livePluginTool.tool.requireExplicitApproval === true) {
              const pluginSession = options.service.storage.getSession(context.sessionId);
              if (!pluginSession) throw notFound('Session', context.sessionId);
              await gate.authorizePluginToolCall(pluginSession, name, toolArgs, {
                requireExplicitApproval: livePluginTool.tool.requireExplicitApproval === true,
                pluginName: livePluginTool.pluginName,
                pluginId: livePluginTool.pluginId,
                pluginToolName: livePluginTool.tool.name,
                summary: livePluginTool.tool.description,
                turnId: context.turnId,
                callId: context.callId,
                signal: context.signal,
              });
            }
            const rawRes = await options.pluginTools!.invokeTool(
              livePluginTool.pluginId,
              livePluginTool.tool.name,
              toolArgs,
              {
                timeoutMs: resolvePluginToolTimeoutMs(livePluginTool.tool.timeoutMs),
                signal: context.signal,
              },
            ).catch((error: unknown) => {
              if (context.signal?.aborted) {
                throw new CoreError('ABORTED', '插件工具执行已中止', { recoverable: true, cause: error });
              }
              if (error instanceof DOMException && error.name === 'TimeoutError') {
                throw new CoreError('INTERNAL_ERROR', error.message, { recoverable: true, cause: error });
              }
              throw error;
            });
            return JSON.parse(
              JSON.stringify(rawRes === undefined ? null : rawRes),
            ) as JsonValue;
          }
          if (isTeamToolName(name)) {
            const session = options.service.storage.getSession(context.sessionId);
            // 执行前复核有效参数，钩子不能把计划态查询改写为组队或派发。
            if (session?.workMode === 'plan' && !isPlanTeamRead(name, toolArgs)) {
              throw validationError('计划模式仅允许查看团队。请先提交计划等待批准。', 'team_write_in_plan');
            }
            return await runTeamTool(
              { ...teamRuntime, askUserQuestions: options.service.askUserQuestions },
              name,
              toolArgs,
              context,
            );
          }
          if (name === 'subagent') {
            const session = options.service.storage.getSession(context.sessionId);
            return await runSubagentTool(
              options.subagent ?? null,
              toolArgs,
              context,
              session?.workspaceRoot ?? null,
              {
                askUserQuestions: options.service.askUserQuestions,
                assertCanApply: () => assertSubagentProfileApplyAllowed(context),
              },
            );
          }
          switch (name) {
            case 'web_search':
            case 'fetch_url': {
              const args = toolArgs as { query?: unknown; max_results?: unknown; url?: unknown } | null;
              const authorize = async (url: URL, signal: AbortSignal) => {
                await gate.authorizeBrowserDomain({
                  ...context, toolName: name, origin: url.origin, url: url.href, signal,
                  summary: name === 'web_search' ? '搜索公开网页' : '读取公开网页',
                  consequence: `向 ${url.origin} 发出请求${name === 'web_search' ? '并发送搜索词' : ''}`,
                });
              };
              if (name === 'web_search') {
                const query = typeof args?.query === 'string' ? args.query.trim() : '';
                const count = args?.max_results ?? 6;
                if (!query || query.length > 500 || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 10) {
                  throw validationError('搜索词须为 1 至 500 字符，结果数须为 1 至 10 的整数');
                }
                return await web.search(query, count, authorize, context.signal);
              }
              if (typeof args?.url !== 'string' || args.url.length > 4096) throw validationError('需要有效的网页网址');
              return await web.fetchUrl(args.url, authorize, context.signal);
            }
            case 'read_file':
              return await runReadFileTool(runtime, toolArgs, context);
            case 'write_file':
              return await runWriteFileTool(runtime, toolArgs, context);
            case 'edit_file':
              return await runEditFileTool(runtime, toolArgs, context);
            case 'delete_file':
              return await runDeleteFileTool(runtime, toolArgs, context);
            case 'search_code':
              return await runSearchCodeTool(runtime, toolArgs, context);
            case 'list_dir':
              return await runListDirTool(runtime, toolArgs, context);
            case 'find_files':
              return await runFindFilesTool(runtime, toolArgs, context);
            case 'read_tool_output': {
              const session = options.service.storage.getSession(context.sessionId);
              if (!session || session.deletedAt) throw notFound('Session', context.sessionId);
              if (!options.spillDir) throw unsupported('工具输出索引');
              return readSpilledToolOutput(options.spillDir, session.id, toolArgs);
            }
            case 'file_history':
              return await runFileHistoryTool(runtime, toolArgs, context);
            case 'run_command':
              return await runCommandTool(runtime, toolArgs, context);
            case 'manage_task':
              return await runManageTaskTool(
                {
                  backgroundTasks,
                  storage: options.service.storage,
                  sessionTimers,
                },
                toolArgs,
                context,
              );
            case 'schedule_wakeup':
              return runScheduleWakeupTool(sessionTimers!, toolArgs, context);
            case 'inspect_app':
              return await runInspectAppTool(inspectProvider, toolArgs, context);
            case 'workbench_show':
              return await runWorkbenchShowTool(runtime, toolArgs, context, resolveHarnessPort());
            case 'goal_manage':
              return await runGoalManageTool(runtime, toolArgs, context, {
                isSubagent: Boolean(subagentCtx),
                isTeamMember: Boolean(member),
                defaultMaxRounds: options.defaultGoalMaxRounds,
                port: resolveHarnessPort(),
              });
            case 'scratchpad_manage': {
              const scratchSession = options.service.storage.getSession(context.sessionId);
              if (!scratchSession || scratchSession.deletedAt) {
                throw notFound('Session', context.sessionId);
              }
              const rawAction =
                typeof toolArgs === 'object' && toolArgs !== null && 'action' in toolArgs
                  ? (toolArgs as { action?: unknown }).action
                  : undefined;
              if (rawAction !== 'list') {
                // 便签墙是跨会话持久化的用户数据，写入面必须与「只读」契约对齐：
                // 会话只读模式、只读团队角色（verifier/narrator/monitor、全队只读、关掉写开关）
                // 与只读子代理（enableWrite=false）都不得新增/修改/归档，否则「只读」名不副实。
                const memberReadonly = Boolean(member) && (
                  isReadOnlyMemberRole(member!.role) || member!.teamReadonly || !member!.enableWrite
                );
                const subagentReadonly = Boolean(subagentCtx) && !subagentCtx!.enableWrite;
                if (scratchSession?.permissionMode === 'readOnly' || memberReadonly || subagentReadonly) {
                  throw approvalDenied('只读模式或只读角色下不允许新增、修改或归档便签');
                }
              }
              return await runScratchpadManageTool(
                toolArgs,
                context,
                options.scratchpad ?? null,
                resolveHarnessPort(),
                scratchSession?.projectId ?? null,
              );
            }
            case 'todo_write':
              return await runTodoWriteTool(runtime, toolArgs, context);
            case 'todo_read':
              return await runTodoReadTool(runtime, toolArgs, context);
            case 'exit_plan_mode':
              return await runExitPlanModeTool(runtime, toolArgs, context);
            case 'request_permission_grant':
              return await runRequestPermissionGrantTool(runtime, toolArgs, context);
            case 'btw_propose_handback':
              if (!proposeBtwHandback) throw validationError('当前宿主未接入支线回传');
              return proposeBtwHandback(context, toolArgs);
            case 'handoff_to_planner':
              return runHandoffToPlannerTool(runtime, toolArgs, context);
            case 'ask_user_question':
              return await runAskUserQuestionTool(runtime, toolArgs, context);
            case 'memory': {
              const session = options.service.storage.getSession(context.sessionId);
              return await runMemoryTool(
                options.memory ?? null,
                gate,
                toolArgs,
                context,
                session,
              );
            }
            case 'activate_skill': {
              const session = options.service.storage.getSession(context.sessionId);
              return await runActivateSkillTool(
                options.skillRegistry,
                toolArgs,
                session?.workspaceRoot ?? null,
              );
            }
            case 'manage_skill': {
              const session = options.service.storage.getSession(context.sessionId);
              return await runManageSkillTool(
                options.skillRegistry,
                gate,
                toolArgs,
                context,
                session,
              );
            }
            default:
              if (isBrowserToolName(name)) {
                if (!isBrowserAvailable()) {
                  // 工具未暴露时模型不该调用；真调到了就明确说明原因，不伪造结果。
                  throw new CoreError(
                    'UNSUPPORTED',
                    '当前运行环境未接入浏览器工具',
                    { recoverable: true, detail: 'browser_no_page' },
                  );
                }
                return (await runBrowserTool(browserRuntime, name, toolArgs, context)) as JsonValue;
              }
              if (isExternalCliToolName(name)) {
                const extSession = options.service.storage.getSession(context.sessionId);
                if (member || subagentCtx || !extSession || extSession.kind !== 'main') {
                  throw teamToolDenied('只有主会话可调用外部 CLI 协同工具', 'team_tool_not_allowed_for_role');
                }
                const normalizedAction =
                  name === 'external_cli_control'
                    ? normalizeExternalCliControlAction(toolArgs)
                    : null;
                const isWriteAction =
                  name === 'external_cli_dispatch' ||
                  (name === 'external_cli_control' && (normalizedAction === 'stop' || normalizedAction === 'follow_up'));
                const extOrchestrated = Boolean(phase);
                const extPlanning = extSession.workMode === 'plan' && !extOrchestrated;
                if (
                  isWriteAction &&
                  (extPlanning ||
                    extOrchestrated ||
                    extSession.permissionMode === 'readOnly' ||
                    Boolean(options.team?.describeWriteDenial?.(extSession.id)))
                ) {
                  throw approvalDenied(`只读或计划模式禁止派发或控制外部 CLI 任务：${name}`);
                }
                const externalCliPort = resolveExternalCliPort();
                if (!externalCliPort) {
                  throw new CoreError('UNSUPPORTED', '当前运行环境未接入外部 CLI 协同服务', {
                    recoverable: true,
                    detail: 'external_cli_unavailable',
                  });
                }
                return (await raceWithAbort(() => runExternalCliTool(name, toolArgs, externalCliPort, {
                  sessionId: context.sessionId,
                }), context.signal)) as JsonValue;
              }
              if (isVaultToolName(name)) {
                const session = options.service.storage.getSession(context.sessionId);
                const port = resolveVaultPort();
                if (name === 'desktop_fill_secret') {
                  if (member || subagentCtx || !session || session.kind !== 'main') {
                    throw teamToolDenied(td('toolMainSessionOnly'), 'team_tool_not_allowed_for_role');
                  }
                  if (session.workMode === 'plan' || phase || session.permissionMode === 'readOnly' ||
                      options.team?.describeWriteDenial?.(session.id)) {
                    throw approvalDenied(td('toolWriteReadonlyDenied', { name }));
                  }
                  const desktopPort = resolveDesktopAutomationPort();
                  if (!desktopPort || !port?.isAvailable()) {
                    throw new CoreError('UNSUPPORTED', td('toolServiceUnavailable'), {
                      recoverable: true,
                      detail: 'desktop_automation_unavailable',
                    });
                  }
                  if (!desktopPort.isEnabled()) throw approvalDenied(td('errorDisabled'));
                }
                if (name === 'browser_fill_secret' && !isBrowserAvailable()) throw validationError('浏览器不可用');
                if (member || subagentCtx || session?.kind !== 'main' || phase || session?.workMode === 'plan' ||
                    session?.permissionMode === 'readOnly' || options.team?.describeWriteDenial?.(session.id) ||
                    !port?.isAvailable()) throw validationError('当前会话无法使用凭证工具');
                return raceWithAbort(() => runVaultTool(name, toolArgs, port, context), context.signal);
              }
              if (isDesktopToolName(name)) {
                const desktopSession = options.service.storage.getSession(context.sessionId);
                if (member || subagentCtx || !desktopSession || desktopSession.kind !== 'main') {
                  throw teamToolDenied(td('toolMainSessionOnly'), 'team_tool_not_allowed_for_role');
                }
                const desktopOrchestrated = Boolean(phase);
                const desktopPlanning = desktopSession.workMode === 'plan' && !desktopOrchestrated;
                if (
                  desktopPlanning ||
                  desktopOrchestrated ||
                  desktopSession.permissionMode === 'readOnly' ||
                  Boolean(options.team?.describeWriteDenial?.(desktopSession.id))
                ) {
                  throw approvalDenied(td('toolWriteReadonlyDenied', { name }));
                }
                const desktopPort = resolveDesktopAutomationPort();
                if (!desktopPort) {
                  throw new CoreError('UNSUPPORTED', td('toolServiceUnavailable'), {
                    recoverable: true,
                    detail: 'desktop_automation_unavailable',
                  });
                }
                if (!desktopPort.isEnabled()) {
                  throw approvalDenied(td('errorDisabled'));
                }
                return (await raceWithAbort(() => runDesktopTool(name, toolArgs, desktopPort, {
                  sessionId: context.sessionId,
                }), context.signal)) as JsonValue;
              }
              throw validationError(`未知工具名：${name}`);
          }
        };

        const toolResult = await executeResolvedTool(effectiveArgs);

        let postHookContext: string | null = null;
        if (hookEngine) {
          try {
            const postRes = await hookEngine.trigger({
              event: 'PostToolUse',
              target: name,
              workspaceRoot: sessionForHooks?.workspaceRoot ?? null,
              sessionId: context.sessionId,
              payload: { toolName: name, toolArgs: name === 'mcp_manage' ? mcpManagementHookInput(args)
                : profileManagement ? { action: profileAction } : isVaultToolName(name) ? vaultHookInput(effectiveArgs) : effectiveArgs,
              ...(profileManagement || isVaultToolName(name) ? {} : { toolResult }) },
              signal: context.signal,
            });
            postHookContext = postRes.additionalContext;
          } catch {
            // PostToolUse 非阻断，异常不影响工具结果返回
          }
        }

        const combinedHookContext = [preHookContext, postHookContext]
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .join('\n');
        if (
          combinedHookContext &&
          typeof toolResult === 'object' &&
          toolResult !== null &&
          !Array.isArray(toolResult)
        ) {
          return {
            ...(toolResult as Record<string, JsonValue>),
            _hookContext: combinedHookContext,
          };
        }
        return toolResult;
      } catch (err) {
        if (isCoreError(err) && RETHROW_CODES.has(err.code)) {
          const cleanMessage = scrubPrivatePathsFromMessage(
            err.message,
            workspaceRootReal,
            policy,
          );
          const cleanDetail = err.detail
            ? scrubPrivatePathsFromMessage(err.detail, workspaceRootReal, policy)
            : null;
          throw new CoreError(err.code, cleanMessage, {
            recoverable: err.recoverable,
            detail: cleanDetail,
            cause: err.cause,
          });
        }
        if (isCoreError(err) && err.code === 'UNSUPPORTED') {
          return formatToolErrorResult(err, workspaceRootReal, policy);
        }
        if (isCoreError(err) && (err.code === 'VALIDATION_ERROR' || err.code === 'NOT_FOUND')) {
          return formatToolErrorResult(err, workspaceRootReal, policy);
        }
        return formatToolErrorResult(err, workspaceRootReal, policy);
      }
    },
    attachSessionTimers(timers) {
      sessionTimers = timers;
    },
  };
}

export async function executeTool(
  executorOrOptions: ToolExecutor | CreateToolExecutorOptions,
  name: string,
  args: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const executor =
    'executeTool' in executorOrOptions
      ? executorOrOptions
      : createToolExecutor(executorOrOptions);
  return await executor.executeTool(name, args, context);
}
