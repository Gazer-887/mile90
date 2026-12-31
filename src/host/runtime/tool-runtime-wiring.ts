import { t } from '../../shared/i18n/index.js';
import path from 'node:path';
import { FIRECRAWL_CREDENTIAL_ID } from '../../core/tools/web-tools.js';
import { validationError } from '../../core/errors.js';
import { ExecutionGate, type ApprovalJudge } from '../../core/security/index.js';
import type { TeamService } from '../../core/team-service.js';
import { FileSnapshotStore } from '../../core/snapshots.js';
import { createToolExecutor, type ToolServiceDeps } from '../../core/tools/index.js';
import { DEFAULT_GOAL_MAX_ROUNDS } from '../../core/session/goal-controller.js';
import { buildProductCapabilitiesManifest } from '../../core/harness/product-manifest.js';
import { inspectCapabilityState, type InspectAppSnapshot } from '../../core/tools/inspect-tools.js';
import type { AppSettings, ModelMetadata } from '../../shared/desktop.js';
import { sanitizeChildEnv } from '../env-sanitizer.js';
import { killProcessTree } from '../process-tree.js';
import { detectDevelopmentEnvironment } from '../../core/tools/dev-env-detect.js';
import {
  TOOL_CAPABILITIES,
  disabledToolNames,
  toolCapabilityLabel,
  resolveToolCapabilityPrefs,
} from '../../shared/tool-capabilities.js';
import type { HostAppRuntimeOptions } from './runtime-options.js';
import type { openRuntimeStorage } from './runtime-bootstrap.js';
import { type RuntimeBindings } from './runtime-bootstrap.js';
import { buildPathPolicy } from './path-permissions.js';
import type { createTeamRuntime } from './team-runtime-wiring.js';
import type { createPluginRuntime } from './plugin-runtime-wiring.js';
import type { createRegistries, createAgentServices } from './ecosystem-runtime-wiring.js';

/** 解析判官输出：容忍代码围栏与多余文字，只认第一处合法 JSON。 */
function parseJudgeVerdict(
  text: string,
): { verdict: 'approve' | 'escalate'; reason: string } | null {
  const match = text.match(/\{[\s\S]*?\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as { verdict?: unknown; reason?: unknown };
    if (obj.verdict !== 'approve' && obj.verdict !== 'escalate') return null;
    return {
      verdict: obj.verdict,
      reason: typeof obj.reason === 'string' ? obj.reason.slice(0, 200) : '',
    };
  } catch {
    return null;
  }
}

/** 智能审批尺度（MiB 与字节的双向换算基点）。 */
const MIB = 1024 * 1024;

const SMART_APPROVAL_MIN_MIB = 1;

const SMART_APPROVAL_MAX_MIB = 64;

const SMART_APPROVAL_MIN_EDITS = 1;

const SMART_APPROVAL_MAX_EDITS = 200;

/**
 * 把设置里的「智能审批尺度」换成 `createToolExecutor` 的入参。
 *
 * 为什么夹取（而不是信任存档）：手输、粘贴、旧版本存档、手改 config.json 都能把任意数字
 * 送进来；`ExecutionGate` 自己也有一层夹取，但两层不一致时用户会以为设置生效了。
 * 上下限与设置页 `clampSmartApprovalTuning` **同口径**（1~64 MiB、1~200 次）——
 * 改它必须两处一起改。
 */
export function readSmartApprovalLimits(settings: AppSettings): {
  maxAutoEditFileBytes?: number;
  maxAutoEditPerTurn?: number;
} {
  const tuning = settings.smartApprovalTuning;
  if (!tuning || typeof tuning !== 'object') return {};
  const mib = Number(tuning.maxFileMiB);
  const edits = Number(tuning.maxEditsPerTurn);
  const result: { maxAutoEditFileBytes?: number; maxAutoEditPerTurn?: number } = {};
  if (Number.isFinite(mib)) {
    const clamped = Math.min(SMART_APPROVAL_MAX_MIB, Math.max(SMART_APPROVAL_MIN_MIB, Math.round(mib)));
    result.maxAutoEditFileBytes = clamped * MIB;
  }
  if (Number.isFinite(edits)) {
    result.maxAutoEditPerTurn = Math.min(
      SMART_APPROVAL_MAX_EDITS,
      Math.max(SMART_APPROVAL_MIN_EDITS, Math.round(edits)),
    );
  }
  return result;
}

export function createRuntimeGate(
  options: HostAppRuntimeOptions,
  peerRoots: (id: string) => ReturnType<TeamService['peerWorkspaceRoots']>,
  bindings: RuntimeBindings,
  base: ReturnType<typeof openRuntimeStorage>,
) {
  const { storage, settingsStore, clock, pathPolicy, layout } = base;

  const toolServiceDeps: ToolServiceDeps = {
    storage,
    requestAndAuditApproval: (input) => {
      if (!bindings.serviceRef) {
        throw validationError(t('errors.hostStage.toolApprovalNotReady'));
      }
      return bindings.serviceRef.requestAndAuditApproval(input);
    },
    recordAutoApprovalAudit: (input) => {
      if (!bindings.serviceRef) {
        return;
      }
      bindings.serviceRef.recordAutoApprovalAudit(input);
    },
    askUserQuestions: (input) => {
      if (!bindings.serviceRef) {
        throw validationError(t('errors.hostStage.toolQuestionNotReady'));
      }
      return bindings.serviceRef.askUserQuestions(input);
    },
    recordFileChange: (change) => {
      if (!bindings.serviceRef) {
        throw validationError(t('errors.hostStage.toolFileChangeNotReady'));
      }
      return bindings.serviceRef.recordFileChange(change);
    },
    recordFileSnapshot: (input) => storage.recordFileSnapshot(input),
    orchestration: {
      phase: sessionId => bindings.serviceRef?.getOrchestratorPhase(sessionId) ?? null,
      handoff: input => bindings.serviceRef?.requestOrchestratorHandoff(input) ?? false,
    },
    getPendingPlanTeam: (sessionId) => bindings.serviceRef?.getPendingPlanTeam(sessionId) ?? null,
    applyApprovedPlanMode: (input, approval) => {
      if (!bindings.serviceRef) {
        throw validationError(t('errors.hostStage.toolModeNotReady'));
      }
      return bindings.serviceRef.applyApprovedPlanMode(input, approval);
    },
    setSessionGoal: (input) => {
      if (!bindings.serviceRef) {
        throw validationError(t('errors.hostStage.toolGoalNotReady'));
      }
      return bindings.serviceRef.setSessionGoal(input);
    },
    // 待办：模型通过 todo_write 维护，界面从同一份存储读取（单一真源）。
    replaceTodos: (sessionId, todos) => storage.replaceTodos(sessionId, todos),
    listTodos: (sessionId) => storage.listTodos(sessionId),
  };
  // 审批判官：仅当用户配置了审批模型时才启用；模型跟随主会话或单独覆盖。
  // 判官失败/超时/空结论一律回退规则链（fail-closed）。
  const approvalJudge: ApprovalJudge = async ({ candidate, ruleReason, signal }) => {
    const genericProvider = bindings.genericProviderRef;
    if (!genericProvider?.completeOnceDetailed && !genericProvider?.completeOnce) return null;
    const settings = settingsStore.load();
    const override = settings.approvalModelOverride;
    const fallbackProviderId = settings.defaultProviderId ?? null;
    const fallbackModelId = settings.defaultModelId ?? null;
    const providerId = override?.providerId ?? fallbackProviderId;
    const modelId = override?.modelId ?? fallbackModelId;
    if (!providerId || !modelId) return null;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const system =
        '你是文件写入的审批判官。只回一行 JSON：{"verdict":"approve"|"escalate","reason":"简短中文理由"}。' +
        'approve 表示该写入风险低、可按用户意图自动放行；escalate 表示需要人工确认。' +
        '受保护路径、凭证、可执行脚本、跨工作区写入一律 escalate。';
      const prompt = [
        `目标路径：${candidate.canonicalRealPath}`,
        `写入后大小：${candidate.newSizeBytes} 字节`,
        `写入前大小：${candidate.currentSizeBytes ?? '（新建）'}`,
        `规则链结论：${ruleReason}`,
        `本轮已自动编辑次数：${candidate.turnEditCount}`,
      ].join('\n');
      let text: string;
      if (genericProvider.completeOnceDetailed) {
        const res = await genericProvider.completeOnceDetailed({
          providerId,
          modelId,
          system,
          prompt,
          maxOutputTokens: 120,
          timeoutMs: 8000,
          operation: 'judge',
          sessionId: null,
          signal: controller.signal,
        });
        text = res.text;
        if (res.usage && bindings.serviceRef) {
          bindings.serviceRef.recordAuxiliaryUsage({
            ...res.usage,
            providerId,
            modelId,
            sessionId: null,
            turnId: null,
            callId: `judge_${Date.now()}`,
            role: 'auxiliary',
            status: 'completed',
            createdAt: clock.nowIso(),
          });
        }
      } else {
        text = await genericProvider.completeOnce!({
          providerId,
          modelId,
          system,
          prompt,
          maxOutputTokens: 120,
          timeoutMs: 8000,
          signal: controller.signal,
        });
      }
      const parsed = parseJudgeVerdict(text);
      return parsed;
    } catch {
      return null;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };
  const executionGate = new ExecutionGate({
    service: toolServiceDeps,
    policy: buildPathPolicy(pathPolicy, settingsStore.load()),
    teamWriteGuard: (id) => bindings.runtimeRef?.teamService.describeWriteDenial(id) ??
      bindings.runtimeRef?.subagentService.describeWriteDenial(id) ?? null,
    resolveParentSessionId: (id) => {
      // 只有宿主可创建这两类会话，侧栏分支、普通会话与分叉均不继承路径授权。
      const child = storage.getSession(id);
      if (!child || child.deletedAt || (child.kind !== 'subagent' && child.kind !== 'member')) return null;
      const parentId = child.parentSessionId;
      if (!parentId || parentId === id) return null;
      const parent = storage.getSession(parentId);
      return parent && !parent.deletedAt ? parent.id : null;
    },
    allowAutoEdit: options.allowAutoEdit,
    clock,
    approvalJudge,
    /**
     * 队内互读豁免的宿主查询缝：目标属于「本队任一成员副本根
     * 或协调工作区根」即同域读取，免跨区审批（复核员读执行员成果是设计内动作）。
     *
     * - **只影响读**：gate 只在 `authorizeRead` 里消费它，写/删/命令仍限各自根；
     * - **晚绑定**：gate 构造早于 teamService，钩子体在工具执行时才求值，届时已就绪；
     * - 语义统一走 `peerWorkspaceRoots`（8befa1b 用例钉住）：killed 成员副本退出同域、
     *   inherit 共根去重、非成员/归档一律 null（fail-closed，gate 侧对 null/抛错回到审批）。
     *   不内联 getStatus().members——那会把已终止成员的副本根继续拿来给别人免审批背书。
     */
    teamPeerRoots: peerRoots,
  });
  // 文件内容快照（回滚用）：本地数据目录 snapshots/，单文件 ≤2MB、保留 30 天。
  const fileSnapshots = new FileSnapshotStore({ dataDir: layout.storageDir, clock });
  fileSnapshots.pruneExpired();

  return {
    toolServiceDeps, executionGate, fileSnapshots, bindings,
  };
}

export function createRuntimeTools(
  options: HostAppRuntimeOptions,
  registries: ReturnType<typeof createRegistries>,
  gate: ReturnType<typeof createRuntimeGate>,
  base: ReturnType<typeof openRuntimeStorage>,
  plugins: ReturnType<typeof createPluginRuntime>,
  team: ReturnType<typeof createTeamRuntime>,
  agents: ReturnType<typeof createAgentServices>,
) {
  const { mcpManager, hookEngine, skillRegistry, ruleRegistry, commandRegistry } = registries;
  const { toolServiceDeps, executionGate, fileSnapshots, bindings } = gate;
  const {
    pathPolicy, clock, env, backgroundTasks, settingsStore, storage, resolvedAppVersion,
  } = base;
  const { pluginHost } = plugins;
  const { teamService, actorOf } = team;
  const { memoryService, subagentService } = agents;

  const commandEnv = sanitizeChildEnv({ sourceEnv: env });
  const toolExecutor = createToolExecutor({
    spillDir: base.layout.storageDir,
    web: { readFirecrawlKey: () => base.credentialPort.getKey(FIRECRAWL_CREDENTIAL_ID) },
    mcpManager,
    service: toolServiceDeps,
    gate: executionGate,
    policy: pathPolicy,
    clock,
    trashPath: options.trashPath,
    commandRunner: {
      killProcessTree,
      readSettings: () => {
        const settings = base.settingsStore.load();
        return {
          persistent: settings.persistentShell,
          commandSandboxMode: settings.commandSandboxMode,
          defaultShell: settings.defaultShell === 'git-bash' ? 'bash' : 'powershell',
          env: detectDevelopmentEnvironment(commandEnv, env, settings.developmentEnvironment),
        };
      },
      // Windows 原生沙箱默认开启；helper 缺失或非 Windows 时由 resolveCommandSandbox 优雅透传。
      sandbox: { enabled: true, scratchBaseDir: path.join(base.layout.baseDataDir, 'sandbox-scratch') },
    },
    hookEngine,
    snapshots: fileSnapshots,
    browser: options.browserPort,
    externalCli: options.externalCliPort,
    vault: options.vaultPort,
    desktopAutomation: options.desktopAutomationPort,
    harness: options.harnessPort,
    scratchpad: {
      listNotes: (archived) => storage.listScratchpadNotes(archived),
      saveNote: (input) => storage.saveScratchpadNote(input),
    },
    defaultGoalMaxRounds: () => settingsStore.load().goalMaxRounds ?? DEFAULT_GOAL_MAX_ROUNDS,
    autoOpenWorkbenchOnPreview: () => settingsStore.load().autoOpenWorkbenchOnPreview !== false,
    backgroundTasks,
    pluginTools: pluginHost
      ? {
          listActiveTools: () => pluginHost.listActivePluginTools(),
          invokeTool: (pluginId, toolName, args, invokeOptions) =>
            pluginHost.invokePluginTool(pluginId, toolName, args, invokeOptions),
        }
      : null,
    inspectApp: async (ctx): Promise<InspectAppSnapshot> => {
      const settings = settingsStore.load();
      const prefs = resolveToolCapabilityPrefs(settings.toolCapabilities);
      const disabledNames = new Set(disabledToolNames(prefs));
      const capByTool = new Map<string, string>();
      for (const cap of TOOL_CAPABILITIES) {
        for (const toolName of cap.tools) {
          capByTool.set(toolName, toolCapabilityLabel(cap.id));
        }
      }
      const sessionId = ctx?.sessionId ?? null;
      const session = sessionId ? storage.getSession(sessionId) : null;
      const providerId = session?.providerId ?? settings.defaultProviderId ?? null;
      const modelId = session?.modelId ?? settings.defaultModelId ?? null;

      let contextWindowTokens: number | null = null;
      let usedTokens: number | null = null;
      let utilizationRatio: number | null = null;
      if (sessionId) {
        const usageRecords = storage.listUsageRecords(sessionId);
        const latestMain = [...usageRecords]
          .reverse()
          .find((r) => r.role === 'main' && r.status === 'completed');
        const latestWithWindow = [...usageRecords]
          .reverse()
          .find((r) => typeof r.contextWindowTokens === 'number' && r.contextWindowTokens > 0);
        contextWindowTokens = latestWithWindow?.contextWindowTokens ?? null;
        usedTokens = latestMain?.contextInputTokens ?? latestMain?.inputTokens ?? null;
      }
      if (contextWindowTokens === null && providerId && modelId) {
        const rawCache = storage.getAppState('model_metadata_cache_v1') as
          | { providers?: Record<string, ModelMetadata[]> }
          | null;
        const cachedModels = rawCache?.providers?.[providerId];
        const cachedWindow = Array.isArray(cachedModels)
          ? cachedModels.find((m) => m?.modelId === modelId)?.contextWindowTokens
          : null;
        if (typeof cachedWindow === 'number' && Number.isFinite(cachedWindow) && cachedWindow > 0) {
          contextWindowTokens = cachedWindow;
        }
      }
      if (contextWindowTokens && contextWindowTokens > 0 && usedTokens !== null) {
        utilizationRatio = Number((usedTokens / contextWindowTokens).toFixed(4));
      }

      const disabled = [...disabledNames].map((name) => ({
        name,
        code: 'disabled_in_settings' as const,
        reason: capByTool.has(name)
          ? t('errors.hostStage.toolCapabilityDisabled', { capability: capByTool.get(name) ?? name })
          : t('errors.hostStage.toolDisabled'),
      }));

      const allTasks = backgroundTasks.list(sessionId ? { sessionId } : undefined);
      const runningCount = allTasks.filter((t) => t.status === 'running').length;

      let teamOverview: InspectAppSnapshot['team'] = null;
      if (sessionId) {
        const directTeam = teamService.getTeamByCoordinatorSession(sessionId);
        const actor = actorOf(sessionId);
        const team = directTeam ?? (actor ? teamService.getTeam(actor.teamId) : null);
        if (team) {
          const status = teamService.getStatus(team.id);
          const self = status.members.find((m) => m.sessionId === sessionId) ?? null;
          teamOverview = {
            active: team.archivedAt === null,
            teamId: team.id,
            title: team.title,
            teamReadonly: team.teamReadonly,
            memberCount: status.members.length,
            workingCount: status.members.filter((m) => m.state === 'working').length,
            waitingCount: status.members.filter((m) => m.state === 'waiting').length,
            stoppedCount: status.members.filter((m) => m.state === 'stopped').length,
            selfRole: self?.role ?? null,
            selfMemberName: self?.name ?? null,
          };
        }
      }

      const capabilities = ctx?.section === 'all' || ctx?.section === 'capabilities'
        ? buildProductCapabilitiesManifest({
            ...inspectCapabilityState({
              memory: memoryService,
              vault: options.vaultPort,
              accountPools: () => {
                const providers = storage.listProviderConfigs();
                // 未迁移的供应商由 ProviderAccountStore.pool 提供一个隐式默认账号。
                const totalAccountCount = providers.reduce((sum, { id }) =>
                  sum + (base.providerAccountStore.snapshotPool(id)?.accounts.length ?? 1), 0);
                return { configuredProviderCount: providers.length, totalAccountCount };
              },
            }),
            settings: { ...settings, orchestratorEnabled: settings.orchestrator.enabled },
            doctor: await bindings.runtimeRef?.runEcosystemDoctor(session?.deletedAt ? undefined : session?.id),
            commandSandboxMode: settings.commandSandboxMode,
          })
        : undefined;
      return {
        appVersion: resolvedAppVersion,
        sessionId,
        capabilities,
        model: {
          providerId,
          modelId,
          contextWindowTokens,
          usedTokens,
          utilizationRatio,
        },
        modes: {
          permissionMode: session?.permissionMode ?? null,
          workMode: session?.workMode ?? null,
        },
        tools: {
          enabled: [],
          disabled,
        },
        workspace: {
          workspaceRoot: session?.workspaceRoot ?? null,
          extraRoots: [...settings.extraRoots],
        },
        backgroundTasks: {
          runningCount,
          totalCount: allTasks.length,
          tasks: allTasks.map((t) => ({
            taskId: t.taskId,
            command: t.command,
            shell: t.shell,
            status: t.status,
            pid: t.pid,
          })),
        },
        team: teamOverview,
        schedules: (() => {
          const allSchedules = bindings.runtimeRef?.personalScheduleService.listTasks() ?? [];
          const enabledSchedules = allSchedules.filter((task) => task.enabled);
          const upcoming = [...enabledSchedules]
            .sort((a, b) => (a.nextRunAt ?? '9999').localeCompare(b.nextRunAt ?? '9999'))
            .slice(0, 5)
            .map((task) => ({
              id: task.id,
              name: task.name,
              nextRunAt: task.nextRunAt,
            }));
          return {
            enabledCount: enabledSchedules.length,
            totalCount: allSchedules.length,
            upcoming,
          };
        })(),
        memorySystem: memoryService.getStatus({ projectId: session?.projectId ?? null }),
        skillsSystem: (() => {
          const ws = session?.workspaceRoot ?? null;
          const overview = skillRegistry.listOverview(ws);
          const rules = ruleRegistry.listRules({
            workspaceRoot: ws,
            disabledRuleIds: overview.config.disabledRuleIds,
            autoDiscover: overview.config.autoDiscoverExternal,
          });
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
        })(),
        commandsSystem: (() => {
          const ws = session?.workspaceRoot ?? null;
          const overview = commandRegistry.listOverview(ws);
          return {
            totalCommands: overview.commands.length,
            effectiveCommands: overview.effectiveCommandCount,
            builtinCommands: overview.commands.filter((c) => c.source === 'builtin').length,
            customCommands: overview.customCommandCount,
            skillCommands: overview.skillCommandCount,
            workspaceRoot: ws,
          };
        })(),
        hooksSystem: (() => {
          const ws = session?.workspaceRoot ?? null;
          const overview = hookEngine.listOverview(ws);
          return {
            totalHooks: overview.hooks.length,
            enabledHooks: overview.enabledHookCount,
            untrustedHooks: overview.untrustedHookCount,
            projectTrustFiles: overview.projectTrustFiles.length,
            recentLogCount: overview.recentLogs.length,
            workspaceRoot: ws,
          };
        })(),
        plugins: pluginHost
          ? (() => {
              const ws = session?.workspaceRoot ?? null;
              const list = pluginHost.list(ws);
              return {
                pluginsDir: pluginHost.getPluginsDir(),
                totalCount: list.length,
                enabledCount: list.filter((p) => p.enabled).length,
                revokedCount: list.filter((p) => p.trustState === 'revoked').length,
                items: list.map((p) => ({
                  id: p.manifest.id,
                  name: p.manifest.name,
                  version: p.manifest.version,
                  kind: p.manifest.kind,
                  scope: p.scope ?? 'global',
                  enabled: p.enabled,
                  trustState: p.trustState ?? 'not-required',
                  loadError: p.loadError,
                  provides: Object.entries(p.providesSummary ?? {})
                    .filter(([, v]) => Boolean(v))
                    .map(([k]) => k),
                  slots: [
                    ...(p.manifest.slots ?? []),
                    ...(p.manifest.uiSlots?.map((u) => u.slot) ?? []),
                  ],
                })),
              };
            })()
          : null,
      };
    },
    // 传整个服务对象：工具层用 `typeof ports.readBoardAs === 'function'` 判定私聊可见性，
    // 薄壳（只转发一部分方法）会让这个可选方法凭空消失，成员就读不到发给自己的私聊。
    team: teamService,
    subagent: subagentService,
    memory: memoryService,
    skillRegistry,
    ruleRegistry,
    // 全队只读与只读子代理的第二道地板：闸是所有写/删/命令的必经路，绕过 executeTool 的路径也拦得住。
    teamWriteGuard: (sessionId) =>
      teamService.describeWriteDenial(sessionId) ?? subagentService.describeWriteDenial(sessionId),
    /**
     * 工具白名单（设置页「行为与工具」）：**函数而非数组**。
     *
     * 为什么必须是函数：设置是热变更的，构造期快照会让「改了设置但这一轮还按旧名单跑」
     * 一直持续到重启——那正是要消灭的假生效。每次 `getSchemas`/`executeTool` 现读设置，
     * 于是保存即生效、不用重启、也没有第二份缓存。
     *
     * 名单由 `src/shared/tool-capabilities.ts`（单一真源）派生；这里只负责「把最新设置递进去」。
     */
    omitTools: () =>
      disabledToolNames(resolveToolCapabilityPrefs(settingsStore.load().toolCapabilities)),
    /**
     * 智能审批尺度：启动时读一次（构造期不能省略——闸的初值必须正确）；
     * 之后走 `updateSettings` 的 `setAutoEditLimits` 热更新。
     */
    ...readSmartApprovalLimits(settingsStore.load()),
  });

  return {
    toolExecutor,
  };
}
