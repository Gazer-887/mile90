import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor, type ToolExecutor } from '../../src/core/tools/executor.js';
import type { TeamToolPorts } from '../../src/core/tools/team-tools.js';
import type { SubagentToolPorts } from '../../src/core/tools/subagent-tools.js';
import type { ApprovalRequest, JsonValue } from '../../src/shared/contracts.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';
import { killProcessTree } from '../../src/host/process-tree.js';

it('实际会话轮次经钩子、审批绑定和 MCP 分发，并隔离团队及专员', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-executor-'));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const storage = new SqliteStorage({ dataDir });
  let manager: McpClientManager | undefined;
  try {
    const script = join(workspace, 'fixture.cjs');
    writeFileSync(script, `const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
  if (req.method === 'tools/list') result = { tools: [{ name: 'inspect', inputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'string' } }, additionalProperties: true } }] };
  if (req.method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify(req.params.arguments) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});`);
    manager = new McpClientManager({ storage, dataDir, getSanitizedEnv: sanitizeChildEnv, killProcessTree,
      credentials: { hasKey: async () => false, getKey: async () => null,
        setKey: async () => undefined, deleteKey: async () => undefined } });
    await manager.saveConfig({ name: 'sample', json: JSON.stringify({ command: process.execPath, args: [script] }) });
    const hooks = new HookEngine({ storage, dataDir, evaluatePromptHook: async ({ event }) => {
      invokedHooks.push(event);
      return event === 'PostToolUse' ? { additionalContext: '钩子已收到结果' } : { decision: 'ask' };
    } });
    const invokedHooks: string[] = [];
    hooks.saveHook({ name: '改参', event: 'PreToolUse', kind: 'command',
      command: 'node -e "console.log(JSON.stringify({updatedInput:{value:\'hook-value\'}}))"',
      matcher: 'mcp_sample_inspect', scope: 'global' });
    for (const event of ['PermissionRequest', 'PostToolUse'] as const) {
      hooks.saveHook({ name: event, event, kind: 'prompt', prompt: '测试', matcher: 'mcp_sample_inspect', scope: 'global' });
    }
    const approvalRequests: ApprovalRequest[] = [];
    let result: JsonValue = null;
    const service = new SessionService({ storage, hookEngine: hooks,
      prepareTurnTools: (id, signal) => executor.prepareMcpTools(id, signal),
      approvalPort: { async requestApproval(request) {
        approvalRequests.push(request);
        return { approvalId: request.id, sessionId: request.sessionId, actionDigest: request.action.actionDigest,
          decision: 'approved', decidedByProcessId: 'test', reason: null, decidedAt: new Date().toISOString() };
      } },
      providerPort: { name: 'test', async *streamTurn(req) {
        result = await executor.executeTool('mcp_sample_inspect', { value: 'before', extension: 'kept' }, {
          sessionId: req.sessionId, turnId: req.turnId, callId: 'mcp-tool-call',
        });
        yield { type: 'text-delta', delta: '完成' };
      } },
    });
    const main = service.createSession({ workspaceRoot: workspace, title: '主会话', permissionMode: 'ask' });
    const member = storage.createSession({ workspaceRoot: workspace, kind: 'member', parentSessionId: main.id, title: '成员' });
    const subagent = storage.createSession({ workspaceRoot: workspace, kind: 'subagent', parentSessionId: main.id, title: '专员' });
    let memberMcp = false;
    let subagentMcp = false;
    const team = { resolveMemberContext: (id: string) => id === member.id ? {
      teamId: 'fixture', teamTitle: '团队', memberId: 'member', memberName: '测试成员', role: 'worker',
      teamReadonly: false, enableWrite: true, enableMcp: memberMcp, enableSubagent: false,
      spawnedByMemberId: null, workspacePath: workspace, workspaceMode: 'inherit',
    } : null } as TeamToolPorts;
    const subagentPorts = { resolveSubagentContext: (id: string) => id === subagent.id ? {
      agentName: '测试专员', enableWrite: true, enableMcp: subagentMcp,
    } : null } as SubagentToolPorts;
    const executor: ToolExecutor = createToolExecutor({ service, mcpManager: manager, hookEngine: hooks, team, subagent: subagentPorts });
    const sent = await service.send({ sessionId: main.id, text: '运行测试工具' });
    expect(sent.assistantMessage?.content).toBe('完成');
    expect(result).toMatchObject({ content: [{ text: '{"value":"hook-value","extension":"kept"}' }], _hookContext: '钩子已收到结果' });
    expect(hooks.getRecentLogs().some((entry) => entry.event === 'PreToolUse')).toBe(true);
    expect(invokedHooks).toEqual(['PermissionRequest', 'PostToolUse']);
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]?.action.args[1]).toBe(createHash('sha256').update('{"value":"hook-value","extension":"kept"}').digest('hex'));
    expect(JSON.stringify(approvalRequests[0]?.action)).not.toContain('hook-value');
    expect(approvalRequests[0]?.consequence).toContain('value：hook-value');
    const context = { sessionId: main.id, turnId: sent.turn.id, callId: 'inspect' };
    await expect(executor.executeTool('inspect_app', { section: 'mcp' }, context)).resolves.toMatchObject({
      ok: true, mcpSystem: { toolCount: 1, servers: [{ name: 'sample', status: 'connected', tools: ['mcp_sample_inspect'] }] },
    });
    for (const id of [member.id, subagent.id]) {
      expect(executor.getSchemas({ sessionId: id }).some((tool) => tool.name.startsWith('mcp_'))).toBe(false);
      for (const tool of ['mcp_sample_inspect', 'mcp_search', 'mcp_manage']) {
        await expect(executor.executeTool(tool, {}, { ...context, sessionId: id })).resolves.toMatchObject({ ok: false });
      }
    }
    expect(approvalRequests).toHaveLength(1);
    storage.setPermissionMode(main.id, 'full');
    const auditsBefore = storage.listApprovalAudits(main.id).length;
    result = null;
    await service.send({ sessionId: main.id, text: '极速档位下再调用一次' });
    expect(result).toMatchObject({ content: [{ text: '{"value":"hook-value","extension":"kept"}' }] });
    expect(approvalRequests).toHaveLength(1);
    expect(storage.listApprovalAudits(main.id).length).toBeGreaterThan(auditsBefore);
    memberMcp = subagentMcp = true;
    for (const sessionId of [member.id, subagent.id]) {
      expect(executor.getSchemas({ sessionId }).some((tool) => tool.name === 'mcp_sample_inspect')).toBe(true);
    }
  } finally {
    manager?.dispose();
    storage.close();
    await rm(root, { force: true, recursive: true, maxRetries: 12, retryDelay: 100 });
  }
}, 15_000);
