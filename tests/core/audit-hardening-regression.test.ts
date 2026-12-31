import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { Session, SubagentRunRecord } from '../../src/shared/contracts.js';
import { validatePluginManifest } from '../../src/shared/plugin.js';
import { createApprovalActionIdentity } from '../../src/core/approval.js';
import type { ProviderPort } from '../../src/core/ports.js';
import { buildDeepSeekToolSet, executeBoundedToolCall } from '../../src/core/provider/tools.js';
import { isSmartReadonlyCommand } from '../../src/core/security/command-whitelist.js';
import { ExecutionGate } from '../../src/core/security/execution-gate.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { SubagentService, type SubagentStoragePort } from '../../src/core/subagent/subagent-service.js';
import {
  BackgroundTaskManager,
  runManageTaskTool,
} from '../../src/core/tools/background-tasks.js';
import { runCommandTool } from '../../src/core/tools/file-tools.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import { PluginHost } from '../../src/host/plugin-host.js';

function createFakeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    title: '测试会话',
    projectId: null,
    workspaceRoot: process.cwd(),
    status: 'idle',
    permissionMode: 'ask',
    workMode: 'chat',
    providerId: null,
    modelId: null,
    kind: 'main',
    parentSessionId: null,
    createdAt: '2026-11-23T00:00:00.000Z',
    updatedAt: '2026-11-23T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  } as Session;
}

function createFakeChildProcess(): ChildProcess {
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin = {
    destroyed: false,
    write: (_chunk: string, cb?: (err?: Error | null) => void) => {
      cb?.(null);
      return true;
    },
  };
  Object.assign(proc, {
    pid: 4242,
    stdout,
    stderr,
    stdin,
    kill: () => {
      proc.emit('exit', 0, 'SIGTERM');
      return true;
    },
  });
  return proc;
}

describe('独立审计闭环 A 安全回归单测', () => {
  describe('ExecutionGate 审批后身份绑定校验（authorizeDelete / authorizeExec / authorizeBrowser*）', () => {
    it('当审批返回被篡改的 actionIdentity 时，4 类动作均必须以 APPROVAL_MISMATCH 拒绝', async () => {
      const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-gate-bind-'));
      const targetFile = path.join(tmpWorkspace, 'victim.txt');
      fs.writeFileSync(targetFile, 'hello', 'utf8');

      try {
        const session = createFakeSession({
          id: 'sess-gate',
          workspaceRoot: tmpWorkspace,
          permissionMode: 'ask',
        });

        const tamperedIdentity = createApprovalActionIdentity({
          sessionId: session.id,
          turnId: 'turn-other',
          callId: 'call-tampered',
          toolName: 'other_tool',
          actionType: 'read',
          normalizedPath: 'other',
        });

        const gate = new ExecutionGate({
          service: {
            storage: {
              getSession: () => session,
              listFileChanges: () => [],
            },
            requestAndAuditApproval: async (input) => ({
              request: {
                id: 'req-1',
                sessionId: input.sessionId,
                turnId: input.turnId,
                callId: input.callId,
                action: tamperedIdentity,
                summary: input.summary,
                consequence: input.consequence,
                isProtectedPath: input.isProtectedPath ?? false,
                isCrossWorkspace: input.isCrossWorkspace ?? false,
                sendsToModel: input.sendsToModel ?? false,
                requestedAt: '2026-11-23T00:00:00.000Z',
                expiresAt: '2099-11-23T01:00:00.000Z',
              },
              decision: {
                approvalId: 'req-1',
                sessionId: input.sessionId,
                decision: 'approved',
                decidedAt: '2026-11-23T00:00:01.000Z',
                decidedByProcessId: 'test-pid',
                reason: null,
                actionDigest: tamperedIdentity.actionDigest,
              },
              audit: {} as never,
            }),
          },
        });

        await expect(
          gate.authorizeDelete({
            sessionId: session.id,
            turnId: 'turn-1',
            callId: 'call-del',
            rawPath: targetFile,
            beforeContentHash: null,
            permanent: false,
            summary: '删除测试文件',
            consequence: '将移入回收站',
          }),
        ).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });

        await expect(
          gate.authorizeExec({
            sessionId: session.id,
            turnId: 'turn-1',
            callId: 'call-exec',
            command: 'node -e "process.exit(0)"',
            cwd: tmpWorkspace,
            summary: '执行测试命令',
            consequence: '将运行进程',
            isCrossWorkspace: false,
          }),
        ).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });

        await expect(
          gate.authorizeBrowserDomain({
            sessionId: session.id,
            turnId: 'turn-1',
            callId: 'call-dom',
            toolName: 'browser_open',
            origin: 'https://example.com',
            url: 'https://example.com/page',
            summary: '访问站点',
            consequence: '将发起外网请求',
          }),
        ).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });

        await expect(
          gate.authorizeBrowserSensitive({
            sessionId: session.id,
            turnId: 'turn-1',
            callId: 'call-sens',
            toolName: 'browser_act',
            origin: 'https://example.com',
            url: 'https://example.com/pay',
            summary: '提交高危操作',
            consequence: '将提交表单',
          }),
        ).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });
      } finally {
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      }
    });
  });

  describe('isSmartReadonlyCommand 高危参数与等号携带路径拦截', () => {
    const workspaceRoot = process.cwd();

    it('拦截携带 --output / -o / --ext-diff / -c / -C / --git-dir 等写盘或越界开关的只读命令', () => {
      for (const dangerous of [
        'git diff --output=leaked.patch',
        'git log -o=out.txt',
        'git status -o out.txt',
        'git diff --ext-diff',
        'git log --textconv',
        'git -C ../other status',
        'git -c core.pager=evil log',
        'git --git-dir=/tmp/repo status',
      ]) {
        const allowed = isSmartReadonlyCommand(dangerous, {
          workspaceRoot,
        });
        expect(allowed, `应当拦截危险命令: ${dangerous}`).toBe(false);
      }
    });

    it('允许常规安全的只读 git 参数（如 --max-count=5 / --short）', () => {
      expect(
        isSmartReadonlyCommand('git log --max-count=5 --oneline', {
          workspaceRoot,
        }),
      ).toBe(true);

      expect(
        isSmartReadonlyCommand('git status --short', {
          workspaceRoot,
        }),
      ).toBe(true);
    });
  });

  describe('SubagentService.resolveSubagentContext 专员档案缺失时 fail-closed', () => {
    it('当 run 指定了 agentSlug 但专员档案已被删除或读取异常时，写权限必须降级为 false', () => {
      const childSession = createFakeSession({
        id: 'child-1',
        kind: 'subagent',
        parentSessionId: 'parent-1',
      });
      const runRecord = {
        id: 'run-1',
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        tier: 'persistent',
        agentSlug: 'deleted-specialist',
        agentName: '已删专员',
        status: 'running',
        startedAt: '2026-11-23T00:00:00.000Z',
        completedAt: null,
      } as unknown as SubagentRunRecord;

      const fakeStorage = {
        getSession: (id: string) => (id === 'child-1' ? childSession : null),
        getSubagentRunByChildSession: (id: string) => (id === 'child-1' ? runRecord : null),
      } as unknown as SubagentStoragePort;

      const fakeProfileStore = {
        getProfile: () => null,
      } as unknown as AgentProfileStore;

      const service = new SubagentService({
        storage: fakeStorage,
        profileStore: fakeProfileStore,
      });

      const policy = service.resolveSubagentContext('child-1');
      expect(policy).not.toBeNull();
      expect(policy?.enableWrite).toBe(false);
    });
  });

  describe('runManageTaskTool 跨会话隔离与 storage 缺失 fail-closed', () => {
    it('list 仅返回当前会话的任务；跨会话 status / send_input / kill 与缺失 storage 时一律拒绝', async () => {
      const manager = new BackgroundTaskManager();
      const tA = manager.register({
        sessionId: 'sess-A',
        command: 'echo A',
        shell: 'cmd',
        cwd: process.cwd(),
        child: createFakeChildProcess(),
      });
      const tB = manager.register({
        sessionId: 'sess-B',
        command: 'echo B',
        shell: 'cmd',
        cwd: process.cwd(),
        child: createFakeChildProcess(),
      });

      const storage = {
        getSession: (id: string) => createFakeSession({ id }),
      };

      const listA = (await runManageTaskTool(
        { backgroundTasks: manager, storage },
        { action: 'list' },
        { sessionId: 'sess-A' },
      )) as { tasks: Array<{ taskId: string }> };

      expect(listA.tasks.map((t) => t.taskId)).toEqual([tA.taskId]);

      await expect(
        runManageTaskTool(
          { backgroundTasks: manager, storage },
          { action: 'status', taskId: tB.taskId },
          { sessionId: 'sess-A' },
        ),
      ).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });

      await expect(
        runManageTaskTool(
          { backgroundTasks: manager, storage },
          { action: 'kill', taskId: tB.taskId },
          { sessionId: 'sess-A' },
        ),
      ).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });

      // storage 缺失时，对本会话任务执行 kill 也必须 fail-closed
      await expect(
        runManageTaskTool(
          { backgroundTasks: manager },
          { action: 'kill', taskId: tA.taskId },
          { sessionId: 'sess-A' },
        ),
      ).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    });
  });

  describe('PluginHost 清单反斜杠校验、生命周期调用拦截与激活失败不落盘 enabled', () => {
    it('拒绝前导反斜杠的 entry / settingsPage', () => {
      const verdict = validatePluginManifest({
        id: 'bad-slash',
        name: '测试插件',
        version: '1.0.0',
        kind: 'capability',
        description: 'desc',
        slots: ['composer.toolbar'],
        entry: '\\escape.mjs',
      });
      expect(verdict.ok).toBe(false);
    });

    it('激活抛错时不持久化 enabled=true，且 invoke 禁止直接调用 activate/deactivate', async () => {
      const tmpPluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-plugin-test-'));
      const p1Dir = path.join(tmpPluginsDir, 'broken-plugin');
      const p2Dir = path.join(tmpPluginsDir, 'good-plugin');
      fs.mkdirSync(p1Dir, { recursive: true });
      fs.mkdirSync(p2Dir, { recursive: true });
      fs.writeFileSync(
        path.join(p1Dir, 'manifest.json'),
        JSON.stringify({
          id: 'broken-plugin',
          name: '坏插件',
          version: '1.0.0',
          kind: 'capability',
          description: '激活必败',
          slots: ['composer.toolbar'],
          entry: 'index.mjs',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(p1Dir, 'index.mjs'),
        'export function activate() { throw new Error("boom"); }\nexport function ping() { return "pong"; }\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(p2Dir, 'manifest.json'),
        JSON.stringify({
          id: 'good-plugin',
          name: '好插件',
          version: '1.0.0',
          kind: 'capability',
          description: '正常激活',
          slots: ['composer.toolbar'],
          entry: 'index.mjs',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(p2Dir, 'index.mjs'),
        'export function activate() {}\nexport function deactivate() {}\nexport function ping() { return "pong"; }\n',
        'utf8',
      );

      const persisted = new Map<string, boolean>();
      try {
        const host = new PluginHost({
          pluginsDirs: [tmpPluginsDir],
          appVersion: '1.0.0',
          readEnabled: (id) => persisted.get(id),
          writeEnabled: (id, val) => persisted.set(id, val),
        });
        host.scanAndLoadSync();

        const summary = await host.setEnabled('broken-plugin', true);
        expect(summary.enabled).toBe(false);
        expect(summary.loadError).toContain('boom');
        expect(persisted.get('broken-plugin')).toBeUndefined();

        const goodSummary = await host.setEnabled('good-plugin', true);
        expect(goodSummary.enabled).toBe(true);
        expect(persisted.get('good-plugin')).toBe(true);
        await expect(host.invoke('good-plugin', 'activate')).rejects.toThrow(/生命周期钩子/);
        await expect(host.invoke('good-plugin', 'deactivate')).rejects.toThrow(/生命周期钩子/);
      } finally {
        fs.rmSync(tmpPluginsDir, { recursive: true, force: true });
      }
    });
  });

  describe('Batch A 回归单测（F1 / F2 / F4 / F11 / F15 后端）', () => {
    it('F1: runCommandTool 在 args 缺省或为空时不包引号，且含空格命令能正常鉴权并执行', async () => {
      const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-f1-cmd-'));
      try {
        const session = createFakeSession({
          id: 'sess-f1',
          workspaceRoot: tmpWorkspace,
          permissionMode: 'full',
        });
        const capturedCommands: string[] = [];
        const gate = new ExecutionGate({
          service: {
            storage: {
              getSession: () => session,
              listFileChanges: () => [],
            },
            requestAndAuditApproval: async (input) => {
              throw new Error(`不应走审批弹窗，却收到: ${input.summary}`);
            },
          },
        });
        const origAuthorizeExec = gate.authorizeExec.bind(gate);
        gate.authorizeExec = async (input) => {
          capturedCommands.push(input.command);
          return origAuthorizeExec(input);
        };

        const runtime = {
          service: {
            storage: {
              getSession: () => session,
              listFileChanges: () => [],
            },
          },
          gate,
        } as unknown as Parameters<typeof runCommandTool>[0];

        const probeRes = (await runCommandTool(
          runtime,
          { command: 'echo probe' },
          { sessionId: session.id, turnId: 'turn-f1', callId: 'call-f1' },
        )) as Record<string, unknown>;

        expect(capturedCommands[0]).toBe('echo probe');
        expect(probeRes.ok).toBe(true);
        expect(probeRes.exitCode).toBe(0);
        expect(String(probeRes.stdout)).toContain('probe');

        // git status --short 也必须保持原样不加外层双引号，且 isSmartReadonlyCommand 放行
        await runCommandTool(
          runtime,
          { command: 'git status --short', args: [] },
          { sessionId: session.id, turnId: 'turn-f1', callId: 'call-f1-git' },
        );
        expect(capturedCommands[1]).toBe('git status --short');
        expect(
          isSmartReadonlyCommand(capturedCommands[1]!, { workspaceRoot: tmpWorkspace }),
        ).toBe(true);
      } finally {
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      }
    });

    it('F2: run_command 非零退出码时保留真实 exitCode/stdout/stderr，不伪造成 INTERNAL_ERROR', async () => {
      const definitions = getToolSchemas({ includeUnsupported: true });
      const fakeOutput = {
        ok: false,
        exitCode: 2,
        timedOut: false,
        command: 'node -e "process.exit(2)"',
        shell: 'cmd',
        stdout: 'partial-out',
        stderr: 'fatal-err',
        truncated: false,
        durationMs: 12,
      };
      const events1: Array<{ isError?: boolean; errorCode?: string | null; output?: unknown }> = [];
      const built = buildDeepSeekToolSet({
        executor: async () => fakeOutput,
        definitions,
        sessionId: 'sess-f2',
        turnId: 'turn-f2',
        turnCallId: 'call-f2',
        workspaceRoot: process.cwd(),
        turnSignal: new AbortController().signal,
        state: {
          currentStepIndex: 0,
          fatalToolError: null,
          recordedToolCallIds: new Set(),
          toolAbortController: new AbortController(),
        },
        maxOutputChars: 16_384,
        knownSecrets: [],
        onToolEvent: (ev) => {
          if (ev.type === 'tool-result') {
            events1.push({ isError: ev.isError, errorCode: ev.errorCode, output: ev.output });
          }
        },
      });

      const runCmdTool = built.tools.run_command as unknown as {
        execute: (input: Record<string, unknown>, opts: { toolCallId: string }) => Promise<unknown>;
      };
      const directRes = (await runCmdTool.execute(
        { command: 'node -e "process.exit(2)"' },
        { toolCallId: 'tc-1' },
      )) as Record<string, unknown>;

      expect(directRes).toMatchObject({
        ok: false,
        exitCode: 2,
        stdout: 'partial-out',
        stderr: 'fatal-err',
      });
      expect(events1[0]).toMatchObject({ isError: true, errorCode: null });

      // 第二处路径：executeBoundedToolCall 同样保留真实命令退出对象
      const events2: Array<{ isError?: boolean; errorCode?: string | null }> = [];
      const callRes = await executeBoundedToolCall({
        toolName: 'run_command',
        rawInput: { command: 'node -e "process.exit(2)"' },
        toolCallId: 'tc-2',
        options: {
          executor: async () => fakeOutput,
          definitions,
          sessionId: 'sess-f2',
          turnId: 'turn-f2',
          turnCallId: 'call-f2',
          workspaceRoot: process.cwd(),
          turnSignal: new AbortController().signal,
          state: {
            currentStepIndex: 0,
            fatalToolError: null,
            recordedToolCallIds: new Set(),
            toolAbortController: new AbortController(),
          },
          maxOutputChars: 16_384,
          knownSecrets: [],
          onToolEvent: (ev) => {
            if (ev.type === 'tool-result') {
              events2.push({ isError: ev.isError, errorCode: ev.errorCode });
            }
          },
        },
      });

      expect(callRes.isError).toBe(true);
      expect(callRes.errorCode).toBeNull();
      expect(callRes.output).toMatchObject({
        ok: false,
        exitCode: 2,
        stdout: 'partial-out',
        stderr: 'fatal-err',
      });
      expect(events2[0]).toMatchObject({ isError: true, errorCode: null });
    });

    it('F4: buildPromoteDraft 不被助手正文或描述性“无异常/异常小”误判为排障，且受写工具轨迹护栏约束', () => {
      const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-f4-promote-'));
      try {
        const profileStore = new AgentProfileStore({
          dataDir: path.join(tmpWorkspace, 'global-agents'),
        });
        const runs = new Map<string, SubagentRunRecord>([
          [
            'run-inventory',
            {
              id: 'run-inventory',
              parentSessionId: 'sess-parent',
              childSessionId: 'sess-child-inv',
              tier: 'ephemeral',
              agentSlug: null,
              agentName: '工作区盘点员',
              taskSummary: '盘点工作区各目录大小并确认无异常后输出清单，标注异常小文件',
              status: 'done',
              suggestPromote: true,
              promotedSlug: null,
              errorMessage: null,
              createdAt: '2026-11-23T00:00:00.000Z',
              updatedAt: '2026-11-23T00:01:00.000Z',
            },
          ],
          [
            'run-readonly-refactor',
            {
              id: 'run-readonly-refactor',
              parentSessionId: 'sess-parent',
              childSessionId: 'sess-child-ro',
              tier: 'ephemeral',
              agentSlug: null,
              agentName: '架构顾问',
              taskSummary: '评估重构方案并给出建议',
              status: 'done',
              suggestPromote: true,
              promotedSlug: null,
              errorMessage: null,
              createdAt: '2026-11-23T00:00:00.000Z',
              updatedAt: '2026-11-23T00:01:00.000Z',
            },
          ],
          [
            'run-real-debug',
            {
              id: 'run-real-debug',
              parentSessionId: 'sess-parent',
              childSessionId: 'sess-child-dbg',
              tier: 'ephemeral',
              agentSlug: null,
              agentName: '临时子代理',
              taskSummary: '排查登录接口报错并定位根因',
              status: 'done',
              suggestPromote: true,
              promotedSlug: null,
              errorMessage: null,
              createdAt: '2026-11-23T00:00:00.000Z',
              updatedAt: '2026-11-23T00:01:00.000Z',
            },
          ],
        ]);

        const fakeStorage: SubagentStoragePort = {
          getSession: (id) =>
            createFakeSession({ id, workspaceRoot: tmpWorkspace }),
          createSession: () => {
            throw new Error('unused');
          },
          setSessionModel: () => {
            throw new Error('unused');
          },
          listMessages: (childSessionId) => {
            if (childSessionId === 'sess-child-inv') {
              return [
                {
                  id: 'm1',
                  sessionId: childSessionId,
                  turnId: 't1',
                  role: 'tool',
                  toolName: 'list_dir',
                  content: '[]',
                  status: 'completed',
                  createdAt: '2026-11-23T00:00:01.000Z',
                },
                {
                  id: 'm2',
                  sessionId: childSessionId,
                  turnId: 't1',
                  role: 'assistant',
                  content: '盘点结果：dist 体积异常小，报错排查已完成但无异常。',
                  status: 'completed',
                  createdAt: '2026-11-23T00:00:02.000Z',
                },
              ] as never;
            }
            if (childSessionId === 'sess-child-ro') {
              return [
                {
                  id: 'm3',
                  sessionId: childSessionId,
                  turnId: 't2',
                  role: 'tool',
                  toolName: 'read_file',
                  content: '{}',
                  status: 'completed',
                  createdAt: '2026-11-23T00:00:01.000Z',
                },
              ] as never;
            }
            return [];
          },
          listUsageRecords: () => [],
          listPendingApprovalAudits: () => [],
          getSessionLease: () => null,
          recoverStaleSessionRuns: () => false,
          createSubagentRun: () => {
            throw new Error('unused');
          },
          getSubagentRun: (runId) => runs.get(runId) ?? null,
          getSubagentRunByChildSession: () => null,
          listSubagentRuns: () => [...runs.values()],
          updateSubagentRun: () => {
            throw new Error('unused');
          },
          getSubagentUsage: () => ({
            items: [],
            total: {
              callCount: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              cacheHitRate: null,
            },
          }),
        };

        const svc = new SubagentService({ storage: fakeStorage, profileStore });

        const invDraft = svc.buildPromoteDraft('run-inventory');
        expect(invDraft.name).toBe('工作区盘点员');
        expect(invDraft.slug).toBe('task-specialist');
        expect(invDraft.enableWrite).toBe(false);

        const roDraft = svc.buildPromoteDraft('run-readonly-refactor');
        expect(roDraft.name).toBe('架构顾问');
        expect(roDraft.slug).not.toBe('feature-engineer');
        expect(roDraft.enableWrite).toBe(false);

        const dbgDraft = svc.buildPromoteDraft('run-real-debug');
        expect(dbgDraft.name).toBe('问题排查专员');
        expect(dbgDraft.slug).toBe('issue-investigator');
      } finally {
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      }
    });

    it('F15 后端: AgentProfileStore.saveProfile 支持空 systemPrompt 并生成保守中文默认指令', () => {
      const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-f15-store-'));
      try {
        const store = new AgentProfileStore({
          dataDir: path.join(tmpWorkspace, 'global-agents'),
        });
        const saved = store.saveProfile({
          scope: 'project',
          workspaceRoot: tmpWorkspace,
          slug: 'inventory-agent',
          name: '工作区盘点员',
          description: '只读盘点工作区目录结构与文件体积',
          systemPrompt: '   ',
          enableWrite: false,
        });

        expect(saved.systemPrompt).toContain('工作区盘点员');
        expect(saved.systemPrompt).toContain('只读');
        expect(saved.systemPrompt).toContain('禁止修改');
        const rawBytes = fs.readFileSync(saved.filePath);
        expect(rawBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);

        const listed = store.listProfiles(tmpWorkspace);
        expect(listed.some((p) => p.slug === 'inventory-agent' && p.systemPrompt === saved.systemPrompt)).toBe(true);
      } finally {
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
      }
    });

    it('F11: streamTurn 工具步后恢复 text-delta 自动注入段落分隔且前后端流式增量一致', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-f11-stream-'));
      const dataDir = path.join(tmpRoot, 'data');
      const tmpWorkspace = path.join(tmpRoot, 'workspace');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(tmpWorkspace, { recursive: true });
      const dbPath = path.join(dataDir, 'test.db');
      const storage = new SqliteStorage({
        dataDir,
        dbPath,
      });
      try {
        let round = 0;
        const fakeProvider: ProviderPort = {
          name: 'deepseek',
          async *streamTurn(req) {
            round += 1;
            if (round === 1) {
              yield { type: 'text-delta', delta: '当前环境该命令不可用：' };
              // 模拟经历真实工具步边界：R38 起 splitToolStep 会将前后正文拆成两条 completed assistant 消息
              await req.takePendingInjections?.();
              yield { type: 'text-delta', delta: '## 结论：改用只读工具完成' };
            } else if (round === 2) {
              yield { type: 'text-delta', delta: '当前环境该命令不可用：' };
              // 模拟同一步内被非文本片段（思考流）打断：继续保留段落双换行保护
              yield { type: 'reasoning-delta', delta: '补充核对' };
              yield { type: 'text-delta', delta: '## 结论：改用只读工具完成' };
            } else {
              yield { type: 'text-delta', delta: '前段结尾已有一行换行\n' };
              yield { type: 'reasoning-delta', delta: '继续核对' };
              yield { type: 'text-delta', delta: '## 结论：只补一个换行' };
            }
          },
          async completeOnce() {
            throw new Error('unused');
          },
        };

        const service = new SessionService({
          storage,
          providerPort: fakeProvider,
          partialFlushIntervalMs: 0,
        });
        const session = service.createSession({
          title: 'F11 测试',
          workspaceRoot: tmpWorkspace,
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
        });

        const deltas1: Array<{ messageId: string; delta: string }> = [];
        let unsub = service.subscribe(session.id, (ev) => {
          if (ev.type === 'message.delta' && ev.payload.contentDelta) {
            deltas1.push({ messageId: ev.payload.messageId, delta: ev.payload.contentDelta });
          }
        });

        const res1 = await service.send({
          sessionId: session.id,
          text: '开始检查',
        });
        unsub();

        const round1Assistants = storage
          .listMessages(session.id)
          .filter((m) => m.turnId === res1.turn.id && m.role === 'assistant');
        expect(round1Assistants.map((m) => m.content)).toEqual([
          '当前环境该命令不可用：',
          '## 结论：改用只读工具完成',
        ]);
        expect(res1.assistantMessage?.content).toBe('## 结论：改用只读工具完成');
        expect(deltas1.map((d) => d.delta)).toEqual([
          '当前环境该命令不可用：',
          '## 结论：改用只读工具完成',
        ]);
        expect(deltas1[0]!.messageId).toBe(round1Assistants[0]!.id);
        expect(deltas1[1]!.messageId).toBe(round1Assistants[1]!.id);

        const deltas2: string[] = [];
        unsub = service.subscribe(session.id, (ev) => {
          if (ev.type === 'message.delta' && ev.payload.contentDelta) {
            deltas2.push(ev.payload.contentDelta);
          }
        });

        const res2 = await service.send({
          sessionId: session.id,
          text: '再来一次（无换行拼接）',
        });
        unsub();

        const expected2 = '当前环境该命令不可用：\n\n## 结论：改用只读工具完成';
        expect(res2.assistantMessage?.content).toBe(expected2);
        expect(deltas2.join('')).toBe(expected2);

        const deltas3: string[] = [];
        unsub = service.subscribe(session.id, (ev) => {
          if (ev.type === 'message.delta' && ev.payload.contentDelta) {
            deltas3.push(ev.payload.contentDelta);
          }
        });

        const res3 = await service.send({
          sessionId: session.id,
          text: '再来一次（单换行拼接）',
        });
        unsub();

        const expected3 = '前段结尾已有一行换行\n\n## 结论：只补一个换行';
        expect(res3.assistantMessage?.content).toBe(expected3);
        expect(deltas3.join('')).toBe(expected3);
      } finally {
        storage.close();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
