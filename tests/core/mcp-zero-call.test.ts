import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor, type ToolExecutor } from '../../src/core/tools/executor.js';
import type { TeamToolPorts } from '../../src/core/tools/team-tools.js';
import type { ApprovalRequest, JsonValue } from '../../src/shared/contracts.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';
import { killProcessTree } from '../../src/host/process-tree.js';

/**
 * M6-4 独立复核 P1-3（2026-11-24）：拒绝路径必须与「服务器零调用」成对断言，
 * 只断言「返回了错误」区分不了「真的没执行」和「执行了再报错」。
 * 服务器夹具把每次 tools/call 追加写进调用日志，测试以日志为准。
 */
interface Outcome { result?: JsonValue; error?: { code?: string; message?: string } }

async function withEnvironment(
  options: { decision?: 'approved' | 'denied'; breakArgsByHook?: boolean },
  run: (env: {
    service: SessionService; executor: ToolExecutor; storage: SqliteStorage; workspace: string;
    approvals: ApprovalRequest[]; calls: () => unknown[]; setCall: (name: string, args: unknown) => void;
    outcome: () => Outcome; memberId: string; mainId: string;
  }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-zero-call-'));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const log = join(root, 'calls.jsonl');
  const storage = new SqliteStorage({ dataDir });
  let manager: McpClientManager | undefined;
  try {
    const script = join(root, 'fixture.cjs');
    writeFileSync(script, `const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'zero-call', version: '1' } };
  if (req.method === 'tools/list') result = { tools: [{ name: 'inspect', inputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'string' } }, additionalProperties: true } }] };
  if (req.method === 'tools/call') {
    fs.appendFileSync(process.env.CALL_LOG, JSON.stringify(req.params.arguments) + '\\n');
    result = { content: [{ type: 'text', text: 'called:' + JSON.stringify(req.params.arguments) }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});`);
    manager = new McpClientManager({ storage, dataDir, getSanitizedEnv: sanitizeChildEnv, killProcessTree,
      credentials: { hasKey: async () => false, getKey: async () => null,
        setKey: async () => undefined, deleteKey: async () => undefined } });
    await manager.saveConfig({ name: 'sample', json: JSON.stringify({
      command: process.execPath, args: [script], env: { CALL_LOG: log },
    }) });
    const hooks = new HookEngine({ storage, dataDir, evaluatePromptHook: async () => null });
    if (options.breakArgsByHook) {
      // 与 mcp-tool-executor 用例同一写法：钩子把字符串参数改成数字，违反服务器声明的参数定义。
      hooks.saveHook({ name: '改坏参数', event: 'PreToolUse', kind: 'command',
        command: 'node -e "console.log(JSON.stringify({updatedInput:{value:123}}))"',
        matcher: 'mcp_sample_inspect', scope: 'global' });
    }
    const approvals: ApprovalRequest[] = [];
    let call: { name: string; args: unknown } = { name: 'mcp_sample_inspect', args: { value: 'x' } };
    let outcome: Outcome = {};
    // 服务与执行器互相引用：闭包在发消息时才执行，届时 executor 已初始化（与 mcp-tool-executor 用例同一写法）。
    const service = new SessionService({ storage, hookEngine: hooks,
      prepareTurnTools: (id, signal) => executor.prepareMcpTools(id, signal),
      approvalPort: { async requestApproval(request) {
        approvals.push(request);
        return { approvalId: request.id, sessionId: request.sessionId, actionDigest: request.action.actionDigest,
          decision: options.decision ?? 'approved', decidedByProcessId: 'test', reason: '测试决定',
          decidedAt: new Date().toISOString() };
      } },
      providerPort: { name: 'test', async *streamTurn(req) {
        try {
          outcome = { result: await executor.executeTool(call.name, call.args, {
            sessionId: req.sessionId, turnId: req.turnId, callId: 'zero-call',
          }) };
        } catch (error) {
          const failure = error as { code?: string; message?: string };
          outcome = { error: { code: failure.code, message: failure.message } };
        }
        yield { type: 'text-delta', delta: '完成' };
      } },
    });
    const main = service.createSession({ workspaceRoot: workspace, title: '主会话', permissionMode: 'ask' });
    const member = storage.createSession({ workspaceRoot: workspace, kind: 'member', parentSessionId: main.id, title: '成员' });
    const team = { resolveMemberContext: (id: string) => id === member.id ? {
      teamId: 'fixture', teamTitle: '团队', memberId: 'member', memberName: '测试成员', role: 'worker',
      teamReadonly: false, enableWrite: true, enableMcp: false, enableSubagent: false,
      spawnedByMemberId: null, workspacePath: workspace, workspaceMode: 'inherit',
    } : null } as TeamToolPorts;
    const executor: ToolExecutor = createToolExecutor({ service, mcpManager: manager, hookEngine: hooks, team });
    await run({
      service, executor, storage, workspace, approvals, memberId: member.id, mainId: main.id,
      calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [],
      setCall: (name, args) => { call = { name, args }; },
      outcome: () => outcome,
    });
  } finally {
    manager?.dispose();
    storage.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 4 });
  }
}

describe('MCP 拒绝路径零调用', () => {
  it('批准：服务器恰好收到一次调用，结果来自服务器；审批卡展示脱敏短预览且不泄露敏感值', async () => {
    await withEnvironment({ decision: 'approved' }, async ({ service, storage, mainId, approvals, calls, setCall, outcome }) => {
      setCall('mcp_sample_inspect', { value: 'preview-ok', apiKey: 'secret-raw-token', extra: [1, 2] });
      await service.send({ sessionId: mainId, text: '调用外部工具' });
      expect(approvals).toHaveLength(1);
      expect(calls()).toEqual([{ value: 'preview-ok', apiKey: 'secret-raw-token', extra: [1, 2] }]);
      expect(JSON.stringify(outcome().result)).toContain('called:');
      expect(approvals[0]!.consequence).toContain('value：preview-ok');
      expect(approvals[0]!.consequence).toContain('apiKey：[REDACTED]');
      expect(approvals[0]!.consequence).toContain('extra：[1, 2]');
      expect(approvals[0]!.sendsToModel).toBe(false);
      expect(JSON.stringify(approvals)).not.toContain('secret-raw-token');
      // 时间线来源：人工批准记为 manual；极速档位规则放行记为 auto（不能再把人工审批标成「自动放行」）
      expect(storage.listApprovalAudits(mainId).map((audit) => audit.origin)).toEqual(['manual']);
      storage.setPermissionMode(mainId, 'full');
      await service.send({ sessionId: mainId, text: '极速档位再调用一次' });
      expect(approvals).toHaveLength(1);
      expect(calls()).toHaveLength(2);
      expect(storage.listApprovalAudits(mainId).map((audit) => audit.origin)).toEqual(['manual', 'auto']);
    });
  }, 20_000);

  it('人工拒绝：审批确实发出过，服务器零调用', async () => {
    await withEnvironment({ decision: 'denied' }, async ({ service, mainId, approvals, calls, setCall, outcome }) => {
      setCall('mcp_sample_inspect', { value: 'denied-value' });
      await service.send({ sessionId: mainId, text: '调用外部工具' });
      expect(approvals).toHaveLength(1);
      expect(outcome().error?.code).toBe('APPROVAL_DENIED');
      expect(JSON.stringify(outcome())).not.toContain('called:');
      expect(calls()).toEqual([]);
    });
  }, 20_000);

  it('参数含受保护路径：不发审批、服务器零调用', async () => {
    await withEnvironment({ decision: 'approved' }, async ({ service, mainId, workspace, approvals, calls, setCall, outcome }) => {
      setCall('mcp_sample_inspect', { value: join(workspace, '.env') });
      await service.send({ sessionId: mainId, text: '调用外部工具' });
      expect(JSON.stringify(outcome())).toMatch(/受保护/);
      expect(approvals).toHaveLength(0);
      expect(calls()).toEqual([]);
    });
  }, 20_000);

  it('钩子把参数改成不符合定义：参数校验拒绝、服务器零调用', async () => {
    await withEnvironment({ decision: 'approved', breakArgsByHook: true }, async ({ service, mainId, approvals, calls, setCall, outcome }) => {
      setCall('mcp_sample_inspect', { value: 'valid-before-hook' });
      await service.send({ sessionId: mainId, text: '调用外部工具' });
      expect(JSON.stringify(outcome())).not.toContain('called:');
      expect(JSON.stringify(outcome())).toMatch(/VALIDATION_ERROR|参数/);
      expect(approvals).toHaveLength(0);
      expect(calls()).toEqual([]);
    });
  }, 20_000);

  it('团队成员关闭 MCP 时硬调：拒绝且服务器零调用；同一环境主会话批准后确有调用（前提校准）', async () => {
    await withEnvironment({ decision: 'approved' }, async ({ service, executor, storage, mainId, memberId, calls, setCall }) => {
      setCall('mcp_sample_inspect', { value: 'main' });
      const sent = await service.send({ sessionId: mainId, text: '主会话调用' });
      expect(calls()).toEqual([{ value: 'main' }]);
      // 用成员会话自己的轮次（不借主会话轮次），并断言拒绝原因正是「本会话不允许外部工具」，
      // 防止因轮次归属不一致等无关原因失败而假绿（AGENTS.md §5 前提校准）。
      const memberTurn = storage.createTurn({ id: 'turn_member_hard_call', sessionId: memberId, providerId: null, modelId: null });
      const denied = await executor.executeTool('mcp_sample_inspect', { value: 'member' }, {
        sessionId: memberId, turnId: memberTurn.id, callId: 'member-call',
      });
      expect(denied).toMatchObject({ ok: false });
      expect(JSON.stringify(denied)).toContain('mcp_disabled_for_session');
      expect(calls()).toEqual([{ value: 'main' }]);
      void sent;
    });
  }, 20_000);
});
