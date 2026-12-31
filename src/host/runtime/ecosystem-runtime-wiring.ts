import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { unsupported, validationError } from '../../core/errors.js';
import { isPathSameOrInside } from '../../core/paths.js';
import { isLocalLoopbackUrl } from '../../core/provider/config.js';
import { CollaborationLibrary } from '../../core/collaboration-library.js';
import { AgentProfileStore, SubagentService, builtinSubagentProfiles } from '../../core/subagent/index.js';
import { MemoryService } from '../../core/memory/index.js';
import { MemoryPromotionService } from '../../core/memory/memory-promotion.js';
import { SKILLS_CONFIG_APP_STATE_KEY, SkillRegistry } from '../../core/skills/skill-registry.js';
import { RuleRegistry } from '../../core/skills/rule-registry.js';
import { COMMANDS_CONFIG_APP_STATE_KEY, CommandRegistry } from '../../core/commands/command-registry.js';
import { HookEngine } from '../../core/hooks/hook-engine.js';
import { McpClientManager } from '../../core/mcp/client-manager.js';
import { buildMcpPromptCommandEntries, resolveMcpPromptCommand } from '../../core/mcp/prompt-commands.js';
import {
  attachCommandIpcToService,
  attachHookIpcToService,
  attachMemoryIpcToService,
  attachSkillIpcToService,
  attachSubagentIpcToService,
  type DesktopCommandActions,
  type DesktopHookActions,
  type DesktopMemoryActions,
  type DesktopSkillActions,
  type DesktopSubagentActions,
} from '../ipc-router.js';
import type {
  ApprovalRequest,
  MemoryEvent,
  SubagentEvent,
  SubagentPendingApproval,
} from '../../shared/contracts.js';
import type { PluginRevocationEntry } from '../../shared/plugin.js';
import { networkGrantKey } from '../../shared/desktop.js';
import { sanitizeChildEnv } from '../env-sanitizer.js';
import { killProcessTree } from '../process-tree.js';
import { redactSensitiveText } from '../ipc-schemas.js';
import type { HostAppRuntimeOptions } from './runtime-options.js';
import type { openRuntimeStorage } from './runtime-bootstrap.js';
import { type RuntimeBindings } from './runtime-bootstrap.js';
import type { createTeamRuntime, createTeamIpc } from './team-runtime-wiring.js';
import type { createPluginRuntime } from './plugin-runtime-wiring.js';
import type { createRuntimeSession } from './provider-runtime-wiring.js';

export function createRegistries(
  options: HostAppRuntimeOptions,
  bindings: RuntimeBindings,
  plugins: ReturnType<typeof createPluginRuntime>,
  base: ReturnType<typeof openRuntimeStorage>,
) {
  const { pluginHost, localMarketplace } = plugins;
  const { layout, storage, credentialPort, env, settingsStore, clock } = base;

  const pluginBundles = (ws?: string | null) =>
    pluginHost ? pluginHost.listActiveBundles(ws) : [];
  const skillRegistry = new SkillRegistry({
    dataDir: layout.baseDataDir,
    loadConfig: () => storage.getAppState(SKILLS_CONFIG_APP_STATE_KEY),
    saveConfig: (config) => storage.setAppState(SKILLS_CONFIG_APP_STATE_KEY, config),
    pluginBundles,
  });
  const ruleRegistry = new RuleRegistry({
    dataDir: layout.baseDataDir,
    pluginBundles,
  });
  const commandRegistry = new CommandRegistry({
    dataDir: layout.baseDataDir,
    skillRegistry,
    loadConfig: () => storage.getAppState(COMMANDS_CONFIG_APP_STATE_KEY),
    saveConfig: (config) => storage.setAppState(COMMANDS_CONFIG_APP_STATE_KEY, config),
    pluginBundles,
  });
  const mcpManager = new McpClientManager({
    fetchImpl: options.fetchImpl,
    storage, credentials: credentialPort, dataDir: layout.baseDataDir,
    getSanitizedEnv: () => sanitizeChildEnv({ sourceEnv: env }),
    killProcessTree,
    isNetworkPreAuthorized: (serverId, url) => {
      const settings = settingsStore.load();
      return isLocalLoopbackUrl(url) || settings.networkAutoApprove !== false ||
        settings.networkAllowedProviders.includes(networkGrantKey(`mcp:${serverId}`, url));
    },
    pluginBundles,
  });
  const hookEngine = new HookEngine({
    storage,
    dataDir: layout.baseDataDir,
    getSanitizedEnv: () => sanitizeChildEnv({ sourceEnv: env }),
    killProcessTree,
    nowIso: () => clock.nowIso(),
    pluginBundles,
    evaluatePromptHook: async ({ prompt, event, payload, sessionId, signal }) => {
      const targetProvider = options.providerPort ?? bindings.genericProviderRef;
      if (!targetProvider?.completeOnceDetailed) {
        return null;
      }
      const settings = settingsStore.load();
      const session = sessionId && sessionId !== 'dry-run' ? storage.getSession(sessionId) : null;
      const rawProvider =
        session?.providerId ??
        settings.defaultProviderId ??
        storage.listProviderConfigs()[0]?.id ??
        null;
      if (!rawProvider || rawProvider.toLowerCase() === 'default') {
        return null;
      }
      const cfg = storage.getProviderConfig(rawProvider);
      const rawModel =
        session?.modelId ?? settings.defaultModelId ?? cfg?.defaultModelId ?? null;
      if (!rawModel || rawModel.toLowerCase() === 'default') {
        return null;
      }
      const isPreAuth =
        settings.networkAutoApprove !== false ||
        Boolean(cfg?.baseUrl && isLocalLoopbackUrl(cfg.baseUrl)) ||
        settings.networkAllowedProviders.includes(networkGrantKey(rawProvider, cfg?.baseUrl ?? null));
      if (!isPreAuth) {
        return null;
      }

      const systemPrompt =
        '你是生命周期钩子轻量语义评估器。请严格输出单个 JSON 对象，格式为 {"decision":"allow"|"block","reason":"简要中文原因","additionalContext":"可选补充上下文"}，不要输出任何额外解释或 Markdown 围栏。';
      const safePayloadText = redactSensitiveText(JSON.stringify(payload)).slice(0, 4000);
      const userPrompt = `钩子事件：${event}\n评估指令：${prompt}\n上下文载荷：${safePayloadText}`;
      const res = await targetProvider.completeOnceDetailed({
        providerId: rawProvider,
        modelId: rawModel,
        system: systemPrompt,
        prompt: userPrompt,
        maxOutputTokens: 256,
        timeoutMs: 15_000,
        operation: 'judge',
        sessionId: session?.id ?? null,
        signal,
      });
      if (res.usage && bindings.serviceRef) {
        bindings.serviceRef.recordAuxiliaryUsage({
          ...res.usage,
          providerId: rawProvider,
          modelId: rawModel,
          sessionId: session?.id ?? null,
          turnId: null,
          callId: `hook_${Date.now()}`,
          role: 'auxiliary',
          status: 'completed',
          createdAt: clock.nowIso(),
        });
      }
      const rawText = res.text.trim();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return null;
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const decision =
        parsed.decision === 'allow' ||
        parsed.decision === 'deny' ||
        parsed.decision === 'block' ||
        parsed.decision === 'ask'
          ? parsed.decision
          : null;
      return {
        decision,
        reason: typeof parsed.reason === 'string' ? parsed.reason : null,
        additionalContext:
          typeof parsed.additionalContext === 'string' ? parsed.additionalContext : null,
        continue: typeof parsed.continue === 'boolean' ? parsed.continue : undefined,
      };
    },
  });
  if (pluginHost) {
    // P1-04：插件停用、卸载或安全吊销时即刻撤销其注册钩子与 MCP 连接。
    pluginHost.onDeactivate((ev) => {
      hookEngine.revokePluginHooks(ev.dir);
      mcpManager.disconnectPlugin(ev.dir, ev.pluginId);
    });
    if (localMarketplace) {
      // S15：启动同步按源落盘，仅在全部已配置源均已迁移入逐源表后才收敛清空旧版扁平吊销键
      void (async () => {
        for (const source of localMarketplace.listSources()) {
          try {
            const sourceReal = fs.realpathSync.native(source.dirPath);
            if (sourceReal.startsWith('\\\\') || sourceReal.startsWith('//')) continue;
            const indexPath = path.join(sourceReal, 'index.json');
            if (!fs.existsSync(indexPath)) continue;
            const indexReal = fs.realpathSync.native(indexPath);
            if (indexReal.startsWith('\\\\') || indexReal.startsWith('//')) continue;
            if (!isPathSameOrInside(indexReal, sourceReal)) continue;
            const parsed = JSON.parse(fs.readFileSync(indexReal, 'utf8')) as {
              schemaVersion?: unknown;
              packages?: unknown;
              revoked?: unknown;
            };
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              parsed.schemaVersion !== 1 ||
              !Array.isArray(parsed.packages) ||
              (parsed.revoked !== undefined && !Array.isArray(parsed.revoked))
            ) {
              continue;
            }
            const entries: PluginRevocationEntry[] = [];
            if (Array.isArray(parsed.revoked)) {
              for (const item of parsed.revoked) {
                if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
                const rec = item as Partial<PluginRevocationEntry>;
                const scope =
                  rec.scope === 'plugin'
                    ? 'plugin'
                    : rec.scope === 'version'
                      ? 'version'
                      : undefined;
                if (typeof rec.sha256 === 'string' && rec.sha256.trim()) {
                  entries.push({
                    ...(typeof rec.pluginId === 'string' && rec.pluginId.trim()
                      ? { pluginId: rec.pluginId.trim() }
                      : {}),
                    sha256: rec.sha256.trim().toLowerCase(),
                    ...(scope ? { scope } : {}),
                    reason: typeof rec.reason === 'string' ? rec.reason : t('errors.hostStage.marketplaceRevoked'),
                    revokedAt: typeof rec.revokedAt === 'string' ? rec.revokedAt : '',
                  });
                }
              }
            }
            await pluginHost.syncMarketplaceSourceRevocations(source.id, entries);
          } catch {
            // 离线或损坏源保留该源上次成功读取的持久化吊销记录，不覆盖清空
          }
        }
        pluginHost.finalizeLegacyMarketplaceRevocationsIfAllSynced(
          localMarketplace.listSources().map((s) => s.id),
        );
      })().catch(() => undefined);
    }
  }

  return {
    pluginBundles, skillRegistry, hookEngine, ruleRegistry, mcpManager, commandRegistry,
  };
}

export function createAgentServices(
  options: HostAppRuntimeOptions,
  bindings: RuntimeBindings,
  base: ReturnType<typeof openRuntimeStorage>,
  registries: ReturnType<typeof createRegistries>,
  team: ReturnType<typeof createTeamRuntime>,
) {
  const { layout, clock, storage, settingsStore } = base;
  const { pluginBundles, skillRegistry, hookEngine, ruleRegistry } = registries;
  const { teamService } = team;

  const subagentEventListeners = new Set<(event: SubagentEvent) => void>();
  const agentProfileStore = new AgentProfileStore({
    dataDir: layout.baseDataDir,
    clock,
    pluginBundles,
  });
  const collaboration = new CollaborationLibrary(storage, agentProfileStore, builtinSubagentProfiles());
  collaboration.initialize();
  teamService.attachCollaboration(collaboration);
  const subagentService = new SubagentService({
    storage,
    profileStore: agentProfileStore,
    collaboration,
    clock,
    teamService,
    skillRegistry,
    hookEngine,
    onEvent: (event) => {
      for (const listener of [...subagentEventListeners]) {
        try {
          listener(event);
        } catch {
          // 旁路订阅异常不影响核心流程
        }
      }
    },
  });
  const memoryEventListeners = new Set<(event: MemoryEvent) => void>();
  const hasCompleteOnceDetailed =
    !options.providerPort || typeof options.providerPort.completeOnceDetailed === 'function';
  const memoryService = new MemoryService({
    storage,
    clock,
    ...(hasCompleteOnceDetailed
      ? {
          completeOnceDetailed: async (req) => {
            const target = options.providerPort ?? bindings.genericProviderRef;
            if (!target?.completeOnceDetailed) {
              throw unsupported(t('errors.hostStage.detailedCompletionUnavailable'));
            }
            return target.completeOnceDetailed(req);
          },
        }
      : {}),
    isNetworkPreAuthorized: (providerId) => {
      const settings = settingsStore.load();
      if (settings.networkAutoApprove !== false) {
        return true;
      }
      const cfg = storage.getProviderConfig(providerId);
      if (cfg?.baseUrl && isLocalLoopbackUrl(cfg.baseUrl)) {
        return true;
      }
      const grantKey = networkGrantKey(providerId, cfg?.baseUrl ?? null);
      return settings.networkAllowedProviders.includes(grantKey);
    },
    resolveModel: (session) => {
      const settings = settingsStore.load();
      const rawProvider =
        session?.providerId ??
        settings.defaultProviderId ??
        storage.listProviderConfigs()[0]?.id ??
        null;
      if (!rawProvider || rawProvider.toLowerCase() === 'default') {
        return null;
      }
      const cfg = storage.getProviderConfig(rawProvider);
      const rawModel =
        session?.modelId ?? settings.defaultModelId ?? cfg?.defaultModelId ?? null;
      if (!rawModel || rawModel.toLowerCase() === 'default') {
        return null;
      }
      return { providerId: rawProvider, modelId: rawModel };
    },
    recordAuxiliaryUsage: (raw) => {
      bindings.serviceRef?.recordAuxiliaryUsage(raw);
    },
    onEvent: (event) => {
      for (const listener of [...memoryEventListeners]) {
        try {
          listener(event);
        } catch {
          // 旁路广播失败不影响记忆主流程
        }
      }
    },
  });
  // 复盘自生长（M6-5）：升格写盘复用技能 / 规则 / 钩子各自的注册表，状态存 app_state，不改记忆表结构。
  const memoryPromotion = new MemoryPromotionService({
    storage: {
      getAppState: (key) => storage.getAppState(key),
      setAppState: (key, value) => storage.setAppState(key, value),
      getMemoryEntry: (id) => storage.getMemoryEntry(id),
      listAllMemoryEntries: (filter) => storage.listAllMemoryEntries(filter),
      getProject: (id) => storage.getProject(id),
    },
    skillRegistry,
    ruleRegistry,
    hookEngine,
    clock,
  });

  memoryService.attachPromotion(memoryPromotion);
  return {
    memoryService, subagentService, collaboration, subagentEventListeners, memoryPromotion,
    memoryEventListeners,
  };
}

export function createEcosystemIpc(
  agents: ReturnType<typeof createAgentServices>,
  service: ReturnType<typeof createRuntimeSession>,
  base: ReturnType<typeof openRuntimeStorage>,
  teamIpc: ReturnType<typeof createTeamIpc>,
  registries: ReturnType<typeof createRegistries>,
) {
  const {
    subagentService, subagentEventListeners, memoryService, memoryPromotion,
    memoryEventListeners,
  } = agents;
  const { storage } = base;
  const { approvalWatchDisposers } = teamIpc;
  const { skillRegistry, ruleRegistry, commandRegistry, mcpManager, hookEngine } = registries;

  // ---- 子代理审批上浮（G4：子会话待决审批上浮到主会话胶囊与单人页签） ----
  const subagentApprovalUnsubs = new Map<string, () => void>();
  const knownSubagentApprovals = new Map<string, ApprovalRequest>();
  subagentService.setKnownApprovalResolver((approvalId) =>
    knownSubagentApprovals.get(approvalId),
  );
  const emitSubagentApproval = (approval: SubagentPendingApproval): void => {
    for (const listener of [...subagentEventListeners]) {
      try {
        listener({ type: 'approval', parentSessionId: approval.parentSessionId, approval });
      } catch {
        // 旁路广播失败不影响核心流程
      }
    }
  };
  const watchSubagentApprovals = (childSessionId: string): void => {
    if (subagentApprovalUnsubs.has(childSessionId)) return;
    const unsub = service.subscribe(childSessionId, (event) => {
      const run = storage.getSubagentRunByChildSession(childSessionId);
      if (!run) return;
      if (event.type === 'approval.requested') {
        const request = (event.payload as { request: ApprovalRequest }).request;
        knownSubagentApprovals.set(request.id, request);
        emitSubagentApproval({
          runId: run.id,
          parentSessionId: run.parentSessionId,
          agentName: run.agentName,
          sessionId: childSessionId,
          approvalId: request.id,
          toolName: request.action.toolName,
          actionType: request.action.actionType,
          summary: request.summary,
          consequence: request.consequence,
          isProtectedPath: request.isProtectedPath,
          isCrossWorkspace: request.isCrossWorkspace,
          sendsToModel: request.sendsToModel,
          requestedAt: request.requestedAt,
          expiresAt: request.expiresAt,
          state: 'pending',
          decision: null,
        });
        return;
      }
      if (event.type === 'approval.resolved') {
        const audit = (event.payload as { audit: { approvalId?: string; decision?: string } })
          .audit;
        const approvalId = audit?.approvalId ?? null;
        if (!approvalId) return;
        const request = knownSubagentApprovals.get(approvalId);
        knownSubagentApprovals.delete(approvalId);
        if (!request) return;
        const decision =
          audit.decision === 'approved' || audit.decision === 'denied'
            ? audit.decision
            : null;
        const state: 'resolved' | 'timedOut' =
          audit.decision === 'timedOut' ? 'timedOut' : 'resolved';
        emitSubagentApproval({
          runId: run.id,
          parentSessionId: run.parentSessionId,
          agentName: run.agentName,
          sessionId: childSessionId,
          approvalId: request.id,
          toolName: request.action.toolName,
          actionType: request.action.actionType,
          summary: request.summary,
          consequence: request.consequence,
          isProtectedPath: request.isProtectedPath,
          isCrossWorkspace: request.isCrossWorkspace,
          sendsToModel: request.sendsToModel,
          requestedAt: request.requestedAt,
          expiresAt: request.expiresAt,
          state,
          decision,
        });
      }
    });
    subagentApprovalUnsubs.set(childSessionId, unsub);
  };
  for (const s of storage.listAllSessions()) {
    if (s.kind === 'subagent' && s.deletedAt === null) {
      watchSubagentApprovals(s.id);
    }
  }
  subagentEventListeners.add((event) => {
    if (event.type === 'run.created') {
      watchSubagentApprovals(event.run.childSessionId);
    }
  });
  approvalWatchDisposers.push(() => {
    for (const unsub of subagentApprovalUnsubs.values()) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    subagentApprovalUnsubs.clear();
    knownSubagentApprovals.clear();
  });
  const subagentIpc: DesktopSubagentActions = {
    collaborationRun: (input) => {
      if (storage.getSession(input.parentSessionId)?.workMode === 'plan') {
        throw validationError(t('errors.hostStage.dispatchPlanMode'));
      }
      return subagentService.runSubagent(input);
    },
    collaborationSetModel: (runId, model) => subagentService.setRunModel(runId, model),
    listProfiles: (workspaceRoot) => subagentService.listProfiles(workspaceRoot),
    saveProfile: (input) => subagentService.saveProfile(input),
    deleteProfile: (input) => subagentService.deleteProfile(input),
    listRuns: (parentSessionId) => subagentService.listRuns(parentSessionId),
    stopRun: (runId) => subagentService.stopRun(runId),
    buildPromoteDraft: (runId) => subagentService.buildPromoteDraft(runId),
    promoteRun: (input) => subagentService.promoteRun(input),
    mergeToTeam: (parentSessionId, title) => subagentService.mergeToTeam(parentSessionId, title),
    listUsage: (parentSessionId) => subagentService.getUsage(parentSessionId),
    listPendingApprovals: (parentSessionId) => subagentService.listPendingApprovals(parentSessionId),
    subscribe: (listener) => {
      subagentEventListeners.add(listener);
      return () => {
        subagentEventListeners.delete(listener);
      };
    },
  };
  attachSubagentIpcToService(service, subagentIpc);
  const memoryIpc: DesktopMemoryActions = {
    getStatus: (input) => memoryService.getStatus(input),
    getConfig: () => memoryService.getConfig(),
    updateConfig: (patch) => memoryService.updateConfig(patch),
    listProfiles: (input) => memoryService.listProfiles(input),
    saveProfile: (input) => memoryService.saveProfile(input),
    toggleProfile: (input) => memoryService.toggleProfile(input),
    rollbackProfile: (input) => memoryService.rollbackProfile(input),
    deleteProfile: (id) => memoryService.deleteProfile(id),
    listEntries: (input) => memoryService.listEntries(input),
    saveEntry: (input) => memoryService.saveEntry(input),
    getTurnMemoryActivity: (input) => memoryService.getTurnMemoryActivity(input),
    markTurnMemoryActivityRead: (input) => memoryService.markTurnMemoryActivityRead(input),
    updateEntry: (input) => memoryService.updateEntry(input),
    previewMaintenance: (input) => memoryService.previewMaintenance(input),
    applyMaintenanceBatch: (input) => memoryService.applyMaintenanceBatch(input),
    undoMaintenanceBatch: (input) => memoryService.undoMaintenanceBatch(input),
    listProjectOverrides: (input) => memoryService.listProjectOverrides(input),
    setProjectOverride: (input) => memoryService.setProjectOverride(input),
    clearProjectOverride: (input) => memoryService.clearProjectOverride(input),
    previewRevokeMemory: (input) => memoryService.previewRevokeMemory(input),
    listRestoreLinkedArtifacts: (input) => memoryService.listRestoreLinkedArtifacts(input),
    revokeEntry: (input) => memoryService.revokeMemory(input),
    restoreEntry: (input) => memoryService.restoreMemory(input),
    listJournal: (input) => memoryService.listJournal(input),
    distillTurn: (input) => memoryService.distillTurn(input),
    runDream: (input) => memoryService.runDream(input),
    cancelDream: () => memoryService.cancelDream(),
    classifyImportCandidates: (input) => memoryService.classifyImportCandidates(input),
    listPromotionCandidates: (input) => memoryPromotion.listCandidates(input),
    promote: (input) => memoryPromotion.promote(input),
    dismissPromotion: (input) => memoryPromotion.dismiss(input.memoryId),
    takePromotionNotice: (input) => memoryPromotion.takeNewNotice({ projectId: input?.projectId ?? undefined }),
    listHandoffs: (input) => memoryService.listHandoffs(input),
    createHandoff: (input) => memoryService.createHandoff(input),
    peekHandoff: (id) => memoryService.peekHandoff(id),
    claimHandoff: (input) => memoryService.claimHandoff(input),
    dismissHandoff: (id) => memoryService.dismissHandoff(id),
    subscribe: (listener) => {
      memoryEventListeners.add(listener);
      return () => {
        memoryEventListeners.delete(listener);
      };
    },
  };
  attachMemoryIpcToService(service, memoryIpc);
  const buildSkillsOverviewSnapshot = (workspaceRoot?: string | null) => {
    const overview = skillRegistry.listOverview(workspaceRoot ?? null);
    const rules = ruleRegistry.listRules({
      workspaceRoot: workspaceRoot ?? null,
      disabledRuleIds: overview.config.disabledRuleIds,
      autoDiscover: overview.config.autoDiscoverExternal,
    });
    return {
      ...overview,
      rules,
      effectiveRuleCount: rules.filter((r) => r.enabled).length,
    };
  };
  const skillIpc: DesktopSkillActions = {
    listOverview: (workspaceRoot) => buildSkillsOverviewSnapshot(workspaceRoot),
    readContent: (input) =>
      skillRegistry.readSkillContent(input.skillId, input.workspaceRoot ?? null),
    save: (input) => skillRegistry.saveSkill(input),
    delete: (input) => skillRegistry.deleteSkill(input),
    updateConfig: (patch) => {
      const { workspaceRoot, ...configPatch } = patch;
      skillRegistry.updateConfig(configPatch, workspaceRoot ?? null);
      return buildSkillsOverviewSnapshot(workspaceRoot ?? null);
    },
  };
  service.attachMcpResourcePort(mcpManager);
  attachSkillIpcToService(service, skillIpc);
  const commandIpc: DesktopCommandActions = {
    // 外部服务器提示词（M6-5）以只读命令并入列表；同名时文件 / 内置命令优先（它们不可能以 mcp: 开头）。
    listOverview: (workspaceRoot) => {
      const overview = commandRegistry.listOverview(workspaceRoot ?? null);
      const mcpCommands = buildMcpPromptCommandEntries(mcpManager.listPrompts(workspaceRoot ?? null));
      return { ...overview, commands: [...overview.commands, ...mcpCommands] };
    },
    readContent: (input) =>
      commandRegistry.readContent(input.commandId, input.workspaceRoot ?? null),
    save: (input) => commandRegistry.saveCommand(input),
    delete: (input) => commandRegistry.deleteCommand(input),
    updateConfig: (patch) => {
      const { workspaceRoot, ...configPatch } = patch;
      return commandRegistry.updateConfig(configPatch, workspaceRoot ?? null);
    },
    resolve: async (input) =>
      (await resolveMcpPromptCommand(input.text, input.workspaceRoot ?? null, mcpManager))
      ?? commandRegistry.resolveInput(input.text, input.workspaceRoot ?? null),
  };
  attachCommandIpcToService(service, commandIpc);
  const hookIpc: DesktopHookActions = {
    listOverview: (workspaceRoot) => hookEngine.listOverview(workspaceRoot ?? null),
    save: (input) => hookEngine.saveHook(input),
    delete: (input) => hookEngine.deleteHook(input),
    updateConfig: (patch) => hookEngine.updateConfig(patch),
    setProjectTrust: (input) => hookEngine.setProjectTrust(input),
    test: (input) => hookEngine.testHook(input),
    clearLogs: (workspaceRoot) => hookEngine.clearLogs(workspaceRoot ?? null),
  };
  attachHookIpcToService(service, hookIpc);

  return {
    subagentIpc, memoryIpc, skillIpc, commandIpc, hookIpc,
  };
}
