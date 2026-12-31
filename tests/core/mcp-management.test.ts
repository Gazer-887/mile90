import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import { mcpManagementHookInput } from '../../src/core/tools/mcp-management.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';
import { killProcessTree } from '../../src/host/process-tree.js';

it('对话式导入与探活必须经用户点选确认，明文凭证与未信任项目直接拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-manage-'));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const storage = new SqliteStorage({ dataDir });
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  const calls = (): string[] => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  let manager: McpClientManager | undefined;
  try {
    const script = join(root, 'fixture.cjs');
    writeFileSync(script, `const fs = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  fs.appendFileSync(${JSON.stringify(log)}, req.method + '\\n');
  const result = req.method === 'initialize'
    ? { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});`);
    const server = { command: process.execPath, args: [script] };
    const projectJson = JSON.stringify({ mcpServers: { project: server } });
    writeFileSync(join(workspace, '.mcp.json'), projectJson);

    manager = new McpClientManager({ storage, dataDir, getSanitizedEnv: sanitizeChildEnv, killProcessTree, timeoutMs: 4500,
      credentials: { hasKey: async () => false, getKey: async () => null,
        setKey: async () => undefined, deleteKey: async () => undefined } });
    const service = new SessionService({ storage });
    const main = service.createSession({ workspaceRoot: workspace, title: '主会话', permissionMode: 'ask' });
    const member = storage.createSession({ workspaceRoot: workspace, kind: 'member', parentSessionId: main.id, title: '成员' });

    const asked: string[] = [];
    let answer: Record<string, string> = {};
    let cancelled = false;
    const serviceWithAsk = Object.assign(Object.create(service) as typeof service, {
      askUserQuestions: async (input: { questions: Array<{ question: string }> }) => {
        asked.push(...input.questions.map((question) => question.question));
        return { answers: answer, cancelled };
      },
    });
    const executor = createToolExecutor({ service: serviceWithAsk, mcpManager: manager });
    const context = { sessionId: main.id, turnId: 'manage-turn', callId: 'manage-call' };
    const run = (args: Record<string, unknown>) => executor.executeTool('mcp_manage', args, context);

    // 成员会话没有对话式管理入口；主会话有。
    expect(executor.getSchemas({ sessionId: main.id }).map((tool) => tool.name)).toContain('mcp_manage');
    expect(executor.getSchemas({ sessionId: member.id }).map((tool) => tool.name)).not.toContain('mcp_manage');

    const plain = JSON.stringify({ mcpServers: { imported: { ...server, env: { API_KEY: '{{SECRET_n8tq4d3r}}' } } } });
    const safe = JSON.stringify({ mcpServers: { imported: server } });

    // 含明文凭证：不弹确认、不保存。
    await expect(run({ action: 'import', json: plain })).resolves.toMatchObject({ ok: false });
    expect(asked).toEqual([]);
    expect(manager.listOverview().servers.some((row) => row.name === 'imported')).toBe(false);

    // 用户取消：问过了但不保存。
    answer = {};
    cancelled = false;
    await expect(run({ action: 'import', json: safe })).resolves.toMatchObject({ ok: false });
    expect(asked).toHaveLength(1);
    expect(manager.listOverview().servers.some((row) => row.name === 'imported')).toBe(false);

    // 用户确认：才保存。
    answer = { [asked[0]!]: '确认' };
    await expect(run({ action: 'import', json: safe })).resolves.toMatchObject({ ok: true, servers: ['imported'] });
    expect(manager.listOverview().servers.some((row) => row.name === 'imported')).toBe(true);

    // 未信任的项目服务器：不弹确认，也不连接。
    await expect(run({ action: 'probe', name: 'project' })).resolves.toMatchObject({ ok: false });
    expect(asked).toHaveLength(2);
    expect(calls()).toEqual([]);
    manager.setProjectTrust({ workspaceRoot: workspace, path: join(workspace, '.mcp.json'),
      sha256: createHash('sha256').update(projectJson).digest('hex'), trusted: true });

    // 取消探活：不连接；确认后才真正握手。
    answer = {};
    await expect(run({ action: 'probe', name: 'project' })).resolves.toMatchObject({ ok: false });
    expect(asked).toHaveLength(3);
    expect(calls()).toEqual([]);
    answer = { [asked[2]!]: '确认' };
    await expect(run({ action: 'probe', name: 'project' })).resolves.toMatchObject({ ok: true, status: 'connected' });
    expect(calls()).toContain('initialize');

    // 多余字段一律拒绝；钩子只拿到操作类型，拿不到导入内容。
    await expect(run({ action: 'import', json: safe, extra: 1 })).resolves.toMatchObject({ ok: false });
    expect(mcpManagementHookInput({ action: 'import', json: plain })).toEqual({ action: 'import' });
  } finally {
    manager?.dispose();
    storage.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 4 });
  }
}, 20_000);
