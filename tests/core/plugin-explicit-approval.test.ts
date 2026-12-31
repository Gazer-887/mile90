import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/core/errors.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { ExecutionGate } from '../../src/core/security/execution-gate.js';
import { evaluatePath } from '../../src/core/security/path-guard.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor, type ToolServiceDeps } from '../../src/core/tools/executor.js';
import type { ApprovalDecision, ApprovalRequest, Session } from '../../src/shared/contracts.js';
import {
  DISK_CLEANUP_PLUGIN_ID,
  DISK_CLEANUP_SLOT_ID,
  PLUGIN_ICON_NAMES,
  PLUGIN_UI_KINDS,
  validatePluginManifest,
  type PluginActivateContext,
} from '../../src/shared/plugin.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'disk-cleanup-fixture',
    name: '磁盘体检夹具',
    version: '1.0.0',
    kind: 'capability',
    description: '用于校验插件契约扩展',
    slots: ['workbench.tab'],
    entry: 'index.mjs',
    capabilities: ['agent:tools'],
    permissions: ['filesystem:read'],
    ...overrides,
  };
}

function withAgentTool(toolOverrides: Record<string, unknown>): Record<string, unknown> {
  return baseManifest({
    agentTools: [{
      name: 'scan_disk',
      description: '扫描磁盘占用',
      invokeMethod: 'scanDisk',
      parameters: { type: 'object' },
      ...toolOverrides,
    }],
  });
}

describe('DC-1a 插件契约扩展', () => {
  it('disk-cleanup 常量、hard-drive 图标与 action-checklist-panel 面板类型均被接受', () => {
    expect(DISK_CLEANUP_PLUGIN_ID).toBe('disk-cleanup');
    expect(DISK_CLEANUP_SLOT_ID).toBe('disk-cleanup-panel');
    expect(PLUGIN_ICON_NAMES).toContain('hard-drive');
    expect(PLUGIN_UI_KINDS).toContain('action-checklist-panel');

    const verdict = validatePluginManifest(baseManifest({
      icon: 'hard-drive',
      uiSlots: [{
        slot: 'workbench.tab',
        id: DISK_CLEANUP_SLOT_ID,
        title: '磁盘体检与清理',
        uiKind: 'action-checklist-panel',
        invokeMethod: 'status',
        executeMethod: 'executeCleanupPlan',
        deepScanMethod: 'deepScan',
      }],
      agentTools: [{
        name: 'inspect_disk_usage',
        description: '扫描磁盘占用',
        invokeMethod: 'inspectDiskUsage',
        parameters: { type: 'object' },
        readOnly: true,
        requireExplicitApproval: true,
        timeoutMs: 30_000,
      }],
    }));
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.manifest.icon).toBe('hard-drive');
    expect(verdict.manifest.uiSlots?.[0]).toMatchObject({
      uiKind: 'action-checklist-panel',
      executeMethod: 'executeCleanupPlan',
      deepScanMethod: 'deepScan',
    });
    expect(verdict.manifest.agentTools?.[0]).toMatchObject({
      requireExplicitApproval: true,
      timeoutMs: 30_000,
    });

    // PluginActivateContext 契约：新增可选字段必须可被插件侧类型消费。
    const activation: PluginActivateContext = {
      pluginId: DISK_CLEANUP_PLUGIN_ID,
      dataDir: 'plugin-data',
      appVersion: '1.0.0',
      baseDataDir: 'base-data',
      protectedRoots: ['base-data', 'storage'],
      trashPath: async () => undefined,
    };
    expect(activation.protectedRoots).toEqual(['base-data', 'storage']);
  });

  it('executeMethod / deepScanMethod 必须是合法方法标识，非法值整单拒绝', () => {
    for (const field of ['executeMethod', 'deepScanMethod'] as const) {
      const invalid = validatePluginManifest(baseManifest({
        uiSlots: [{
          slot: 'workbench.tab',
          id: 'panel',
          title: '面板',
          uiKind: 'action-checklist-panel',
          [field]: 'bad method',
        }],
      }));
      expect(invalid.ok, `${field} 非法标识应拒绝`).toBe(false);
      if (!invalid.ok) expect(invalid.reason).toContain(field);

      const valid = validatePluginManifest(baseManifest({
        uiSlots: [{
          slot: 'workbench.tab',
          id: 'panel',
          title: '面板',
          uiKind: 'action-checklist-panel',
          [field]: 'runDeepScan',
        }],
      }));
      expect(valid.ok, `${field} 合法标识应接受`).toBe(true);
    }
  });

  it('timeoutMs 只接受 1000–120000 的整数；requireExplicitApproval 只接受布尔值', () => {
    for (const timeoutMs of [1_000, 15_000, 120_000]) {
      expect(validatePluginManifest(withAgentTool({ timeoutMs })).ok, String(timeoutMs)).toBe(true);
    }
    for (const timeoutMs of [999, 120_001, 1.5, '30000', null]) {
      const verdict = validatePluginManifest(withAgentTool({ timeoutMs }));
      expect(verdict.ok, `timeoutMs=${String(timeoutMs)} 应拒绝`).toBe(false);
      if (!verdict.ok) expect(verdict.reason).toContain('timeoutMs');
    }
    for (const requireExplicitApproval of [true, false]) {
      expect(validatePluginManifest(withAgentTool({ requireExplicitApproval })).ok).toBe(true);
    }
    const badApproval = validatePluginManifest(withAgentTool({ requireExplicitApproval: 'yes' }));
    expect(badApproval.ok).toBe(false);
    if (!badApproval.ok) expect(badApproval.reason).toContain('requireExplicitApproval');
  });
});

describe('DC-1a 插件工具强制审批门禁', () => {
  it('full/autoEdit 与钩子放行均需人工审批，高敏路径先拒绝', async () => {
    const ctx = createIsolatedTestContext('jsll-plugin-approval-');
    const clock = new MutableClock();
    const vaultDir = path.join(ctx.rootDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-plugin-cache-'));
    try {
      const hooks = new HookEngine({ storage, dataDir: ctx.dataDir });
      hooks.saveHook({
        id: 'h_plugin_permission_allow',
        name: 'PermissionRequest 放行',
        event: 'PermissionRequest',
        kind: 'command',
        command: 'node -e "console.log(JSON.stringify({decision:\'allow\',reason:\'钩子自动批准\'}));"',
        scope: 'global',
      });

      const approvalRequests: ApprovalRequest[] = [];
      const approvalPort: ApprovalPort = {
        async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
          approvalRequests.push(request);
          return {
            approvalId: request.id,
            sessionId: request.sessionId,
            actionDigest: request.action.actionDigest,
            decision: 'approved',
            decidedByProcessId: 'test-plugin-approval',
            reason: '用户确认磁盘清理',
            decidedAt: new Date().toISOString(),
          };
        },
      };
      const service = new SessionService({
        storage,
        approvalPort,
        hookEngine: hooks,
        clock,
        processId: 'proc_plugin_approval',
      });
      const gate = new ExecutionGate({
        service,
        policy: { storageDir: ctx.dataDir, vaultPaths: [vaultDir] },
        allowAutoEdit: true,
        clock,
      });

      const session = storage.createSession({
        title: '插件强制审批',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'full',
      });
      const turnFull = storage.createTurn({
        id: 'turn_plugin_full',
        sessionId: session.id,
        providerId: 'test',
        modelId: 'test',
      });

      // 前提校准：该 PermissionRequest 钩子确实会自动放行普通审批请求（不调用审批口）。
      const hookControl = await service.requestAndAuditApproval({
        sessionId: session.id,
        turnId: turnFull.id,
        callId: 'hook_control',
        action: {
          toolName: 'write_file',
          actionType: 'write',
          normalizedPath: path.join(ctx.workspaceDir, 'probe.txt'),
        },
        summary: '钩子放行前提校准',
        consequence: '仅验证钩子自动放行路径',
        isProtectedPath: false,
        isCrossWorkspace: false,
      });
      expect(hookControl.decision.decision).toBe('approved');
      expect(approvalRequests).toHaveLength(0);

      // 前提校准：普通插件工具在 full 模式本会自动放行，不产生审批。
      await gate.authorizeMcpCall({
        sessionId: session.id,
        turnId: turnFull.id,
        callId: 'auto_control',
        toolName: 'plugin_disk_cleanup_plan',
        serverName: `plugin:${DISK_CLEANUP_PLUGIN_ID}`,
        targetIdentity: `plugin:${DISK_CLEANUP_PLUGIN_ID}:plan`,
        argumentsJson: JSON.stringify({ planId: 'plan-1' }),
      });
      expect(approvalRequests).toHaveLength(0);

      // 强制审批：即使 full + allowAutoEdit + 钩子 allow，也必须出现审批卡。
      const fullArgs = {
        planId: 'plan-1',
        targetPaths: [path.join(ctx.workspaceDir, 'cache', 'old.tmp')],
      };
      await gate.authorizePluginToolCall(session, 'plugin_disk_cleanup_execute', fullArgs, {
        requireExplicitApproval: true,
        pluginName: '透明磁盘体检与清理',
        pluginId: DISK_CLEANUP_PLUGIN_ID,
        pluginToolName: 'execute_cleanup_plan',
        summary: '按已确认清单执行清理',
        turnId: turnFull.id,
        callId: 'explicit_full',
      });
      expect(approvalRequests).toHaveLength(1);
      expect(approvalRequests[0]?.summary).toContain('按已确认清单执行清理');
      expect(approvalRequests[0]?.action.actionType).toBe('exec');

      // autoEdit 同样不得自动放行。
      storage.setPermissionMode(session.id, 'autoEdit');
      const autoEditSession = storage.getSession(session.id);
      expect(autoEditSession?.permissionMode).toBe('autoEdit');
      const turnAutoEdit = storage.createTurn({
        id: 'turn_plugin_autoedit',
        sessionId: session.id,
        providerId: 'test',
        modelId: 'test',
      });
      await gate.authorizePluginToolCall(autoEditSession!, 'plugin_disk_cleanup_execute', fullArgs, {
        requireExplicitApproval: true,
        pluginName: '透明磁盘体检与清理',
        pluginId: DISK_CLEANUP_PLUGIN_ID,
        pluginToolName: 'execute_cleanup_plan',
        turnId: turnAutoEdit.id,
        callId: 'explicit_autoedit',
      });
      expect(approvalRequests).toHaveLength(2);

      // Vitest 使用隔离的普通临时目录，允许送审。
      const cacheTarget = path.join(cacheRoot, 'cache.tmp');
      const cacheEvaluation = evaluatePath(
        cacheTarget,
        ctx.workspaceDir,
        gate.getPathPolicy(),
      );
      expect(cacheEvaluation.ok).toBe(true);
      expect(cacheEvaluation.isHardHostBoundary).toBe(false);
      expect(cacheEvaluation.isVaultPath).toBe(false);
      await gate.authorizePluginToolCall(autoEditSession!, 'plugin_disk_cleanup_execute', {
        targetPaths: [cacheTarget],
      }, {
        requireExplicitApproval: true,
        pluginName: '透明磁盘体检与清理',
        pluginId: DISK_CLEANUP_PLUGIN_ID,
        pluginToolName: 'execute_cleanup_plan',
        turnId: turnAutoEdit.id,
        callId: 'explicit_l1_cache',
      });
      expect(approvalRequests).toHaveLength(3);

      // L0 / Vault / .git 在任何档位都硬拒，且不产生审批。
      const encodedGitUrl = `file:///${path.join(ctx.workspaceDir, '.git', 'objects')
        .replace(/\\/g, '/')
        .replace('/.git/', '/%2Egit/')}`;
      for (const deniedArgs of [
        { targetPaths: [path.join(ctx.dataDir, 'jiushililu.sqlite')] },
        { targetPaths: [path.join(vaultDir, 'secrets.tmp')] },
        { targetPaths: [path.join(ctx.workspaceDir, 'fixture.pfx')] },
        { targetPaths: [path.join(ctx.workspaceDir, '.git', 'objects')] },
        { targetPaths: [encodedGitUrl] },
        { input: Array.from({ length: 513 }, () => 'ordinary-value') },
      ]) {
        await expect(gate.authorizePluginToolCall(
          autoEditSession!,
          'plugin_disk_cleanup_execute',
          deniedArgs,
          {
            requireExplicitApproval: true,
            pluginName: '透明磁盘体检与清理',
            pluginId: DISK_CLEANUP_PLUGIN_ID,
            pluginToolName: 'execute_cleanup_plan',
            turnId: turnAutoEdit.id,
            callId: 'explicit_hard_boundary',
          },
        )).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
      }
      expect(approvalRequests).toHaveLength(3);
    } finally {
      storage.close();
      fs.rmSync(cacheRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      ctx.cleanup();
    }
  }, 30_000);

  it('ToolExecutor 把插件声明的 timeoutMs 传给 invokeTool，并按 1–120 秒收敛', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-plugin-timeout-'));
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    try {
      const session: Session = {
        id: 'sess_plugin_timeout',
        projectId: null,
        title: '插件超时',
        workspaceRoot: workspace,
        status: 'idle',
        permissionMode: 'full',
        activeTurnId: null,
        draftText: '',
        draftUpdatedAt: null,
        kind: 'main',
        parentSessionId: null,
        providerId: null,
        modelId: null,
        workMode: 'chat',
        archivedAt: null,
        pinnedAt: null,
        starredAt: null,
        sectionId: null,
        deletedAt: null,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
      };
      const service: ToolServiceDeps = {
        storage: {
          getSession: (id) => (id === session.id ? session : null),
          listFileChanges: () => [],
        },
        requestAndAuditApproval: async () => {
          throw new Error('非强制审批插件工具在 full 下不应进入审批口');
        },
        recordFileChange: (change) => change,
      };
      const invoked: Array<{ toolName: string; timeoutMs: number | undefined }> = [];
      const pluginTools = {
        listActiveTools: () => [
          {
            pluginId: DISK_CLEANUP_PLUGIN_ID,
            pluginName: '透明磁盘体检与清理',
            permissions: ['filesystem:write'],
            tool: {
              name: 'clean_default',
              description: '默认超时清理',
              invokeMethod: 'cleanDefault',
              parameters: { type: 'object' },
            },
          },
          {
            pluginId: DISK_CLEANUP_PLUGIN_ID,
            pluginName: '透明磁盘体检与清理',
            permissions: ['filesystem:write'],
            tool: {
              name: 'clean_upper',
              description: '上限收敛清理',
              invokeMethod: 'cleanUpper',
              parameters: { type: 'object' },
              timeoutMs: 200_000,
            },
          },
          {
            pluginId: DISK_CLEANUP_PLUGIN_ID,
            pluginName: '透明磁盘体检与清理',
            permissions: ['filesystem:write'],
            tool: {
              name: 'clean_lower',
              description: '下限收敛清理',
              invokeMethod: 'cleanLower',
              parameters: { type: 'object' },
              timeoutMs: 500,
            },
          },
          {
            pluginId: DISK_CLEANUP_PLUGIN_ID,
            pluginName: '透明磁盘体检与清理',
            permissions: ['filesystem:write'],
            tool: {
              name: 'clean_declared',
              description: '声明超时清理',
              invokeMethod: 'cleanDeclared',
              parameters: { type: 'object' },
              timeoutMs: 30_000,
            },
          },
        ],
        invokeTool: async (
          _pluginId: string,
          toolName: string,
          _args: unknown,
          options: { timeoutMs?: number; signal?: AbortSignal },
        ) => {
          invoked.push({ toolName, timeoutMs: options.timeoutMs });
          return { ok: true, toolName };
        },
      };
      const executor = createToolExecutor({ service, pluginTools });
      const context = { sessionId: session.id, turnId: 'turn_timeout', callId: 'call_timeout' };
      for (const toolName of [
        'plugin_disk_cleanup_clean_default',
        'plugin_disk_cleanup_clean_upper',
        'plugin_disk_cleanup_clean_lower',
        'plugin_disk_cleanup_clean_declared',
      ]) {
        const result = await executor.executeTool(toolName, {}, context);
        expect(result).toMatchObject({ ok: true });
      }
      expect(invoked).toEqual([
        { toolName: 'clean_default', timeoutMs: 15_000 },
        { toolName: 'clean_upper', timeoutMs: 120_000 },
        { toolName: 'clean_lower', timeoutMs: 1_000 },
        { toolName: 'clean_declared', timeoutMs: 30_000 },
      ]);
      const readOnlyTools = {
        ...pluginTools,
        listActiveTools: () => pluginTools.listActiveTools().slice(0, 1).map((entry) => ({
          ...entry,
          tool: { ...entry.tool, readOnly: true, requireExplicitApproval: true },
        })),
      };
      const requestAndAuditApproval = vi.fn<ToolServiceDeps['requestAndAuditApproval']>(
        async () => { throw new CoreError('APPROVAL_DENIED', '用户拒绝'); },
      );
      const requiringApproval = createToolExecutor({
        service: { ...service, requestAndAuditApproval },
        pluginTools: readOnlyTools,
      });
      await expect(requiringApproval.executeTool('plugin_disk_cleanup_clean_default', {}, context))
        .rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
      expect(requestAndAuditApproval).toHaveBeenCalledWith(expect.objectContaining({ requireUserApproval: true }));
      expect(invoked).toHaveLength(4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 20_000);
});
