import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { killProcessTree } from '../../src/host/process-tree.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';

const fixture = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') {
    result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local-fixture', version: '1' } };
  } else if (req.method === 'tools/list') {
    result = { tools: Array.from({ length: Number(process.env.TOOL_COUNT || 1) }, (_, i) => ({
      name: 'echo_' + i, description: '本地测试工具', inputSchema: process.env.REVERSED === '1'
        ? { type: 'object', properties: { z: { type: 'string' }, value: { type: 'string' } } }
        : { properties: { value: { type: 'string' }, z: { type: 'string' } }, type: 'object' }
    })) };
  } else if (req.method === 'tools/call') {
    if (req.params.arguments?.crash) process.exit(12);
    result = { content: [{ type: 'text', text: process.env.FIXTURE_TOKEN || req.params.arguments?.value || 'ready' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});
`;

describe('MCP 客户端', () => {
  let root: string;
  let script: string;
  let manager: McpClientManager;
  let data: Map<string, unknown>;
  let vault: Map<string, string>;
  let networkAuthorized: boolean;
  function server(count = 1, env: Record<string, string> = {}) {
    return { command: process.execPath, args: [script], env: { TOOL_COUNT: String(count), ...env } };
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-'));
    script = join(root, 'fixture.cjs');
    writeFileSync(script, fixture);
    data = new Map();
    vault = new Map();
    networkAuthorized = true;
    manager = new McpClientManager({
      storage: { getAppState: (key) => data.get(key), setAppState: (key, value) => void data.set(key, value) },
      credentials: {
        hasKey: async (key) => vault.has(key),
        getKey: async (key) => vault.get(key) ?? null,
        setKey: async (key, value) => void vault.set(key, value),
        deleteKey: async (key) => void vault.delete(key),
      },
      dataDir: root,
      getSanitizedEnv: () => sanitizeChildEnv(),
      killProcessTree,
      isNetworkPreAuthorized: () => networkAuthorized,
      timeoutMs: 4500,
    });
  });
  afterEach(() => {
    manager?.dispose();
    rmSync(root, { force: true, recursive: true });
  });

  it('MCP 真实工具发现中乱序的 schema 以相同字节发给模型', async () => {
    await manager.saveConfig({ name: 'ordered', json: JSON.stringify(server()) });
    await manager.saveConfig({ name: 'reversed', json: JSON.stringify(server(1, { REVERSED: '1' })) });
    await manager.prepare(null);
    const ordered = manager.getSchemas(null, 'test').find((item) => item.name === 'mcp_ordered_echo_0');
    const reversed = manager.getSchemas(null, 'test').find((item) => item.name === 'mcp_reversed_echo_0');
    expect(ordered?.parameters).toMatchObject({ type: 'object', properties: { value: { type: 'string' }, z: { type: 'string' } } });
    expect(JSON.stringify(reversed?.parameters)).toBe(JSON.stringify(ordered?.parameters));
  });

  it('审批前不发起连接，信任后真实调用，单字节改动后探活与调用均被拒', async () => {
    const path = join(root, '.mcp.json');
    const json = JSON.stringify({ mcpServers: { sample: server() } });
    writeFileSync(path, json);
    const item = manager.listOverview(root).servers[0]!;
    expect(item.status).toBe('untrusted');
    await expect(manager.probe({ id: item.id, workspaceRoot: root })).rejects.toThrow(/信任/);
    manager.setProjectTrust({ workspaceRoot: root, path, sha256: createHash('sha256').update(json).digest('hex'), trusted: true });
    await manager.probe({ id: item.id, workspaceRoot: root });
    const target = manager.resolveTool('mcp_sample_echo_0', root, 'test')!;
    expect(await manager.callTool(target, { value: '协议往返' })).toMatchObject({
      content: [{ type: 'text', text: '协议往返' }],
    });
    writeFileSync(path, `${json} `);
    await expect(manager.probe({ id: item.id, workspaceRoot: root })).rejects.toThrow(/信任/);
    await expect(manager.callTool(target, { value: '禁止发送' })).rejects.toThrow();
    expect(manager.listOverview(root).trustFiles[0]?.status).toBe('changed');
  });

  it('拒绝直接保存明文并转入凭证端口，工具结果隐藏服务器回显的凭证', async () => {
    const secret = 'local-fixture-value-unrecognized-by-pattern';
    const input = { json: JSON.stringify({ mcpServers: { sample: server(1, { FIXTURE_TOKEN: secret }) } }) };
    expect(manager.previewConfig(input).secretCount).toBe(1);
    await expect(manager.saveConfig(input)).rejects.toThrow(/凭证/);
    expect(data.size).toBe(0);
    await manager.saveConfig({ ...input, secureSecrets: true });
    expect([...vault.values()]).toEqual([secret]);
    expect(JSON.stringify([...data])).not.toContain(secret);
    await manager.prepare(null);
    const target = manager.resolveTool('mcp_sample_echo_0', null, 'test')!;
    const output = await manager.callTool(target, {});
    expect(JSON.stringify(output)).toContain('[REDACTED]');
    expect(JSON.stringify(output)).not.toContain(secret);
    expect(JSON.stringify(manager.listOverview(null))).not.toContain(secret);
  });

  it('带认证方案前缀的请求头只加密凭证本体，引用不会被当成新的明文', async () => {
    const token = 'fixture-bearer-plain-value-0001';
    const remote = { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: `Bearer ${token}` } };
    const input = { json: JSON.stringify({ mcpServers: { remote } }) };
    expect(manager.previewConfig(input).secretCount).toBe(1);
    await manager.saveConfig({ ...input, secureSecrets: true });
    expect([...vault.values()]).toEqual([token]);
    const stored = JSON.stringify([...data]);
    expect(stored).not.toContain(token);
    expect(stored).toMatch(/Bearer \$\{SECRET:mcp-secret-/);
    const saved = (JSON.parse(stored)[0] as [string, { servers: { remote: { headers: Record<string, string> } } }])[1]
      .servers.remote;
    expect(manager.previewConfig({ json: JSON.stringify({ mcpServers: { again: saved } }) }).secretCount).toBe(0);
  });

  it('第 16 件工具触发延迟，搜索只激活所在会话，单台策略可覆盖', async () => {
    await manager.saveConfig({ name: 'many', json: JSON.stringify(server(15)) });
    await manager.prepare(null);
    expect(manager.getSchemas(null, 'a')).toHaveLength(15);
    await manager.saveConfig({ name: 'one', json: JSON.stringify({ ...server(), loading: 'always-full' }) });
    await manager.prepare(null);
    expect(manager.getSchemas(null, 'a').map((item) => item.name)).toEqual(['mcp_one_echo_0', 'mcp_search']);
    expect(manager.resolveTool('mcp_many_echo_0', null, 'b')).toBeNull();
    manager.search(null, 'a', 'mcp_many_echo_0');
    expect(manager.resolveTool('mcp_many_echo_0', null, 'a')).not.toBeNull();
    expect(manager.resolveTool('mcp_many_echo_0', null, 'b')).toBeNull();
  });

  it('真实 Streamable HTTP、传统 SSE、网络撤权与重定向隔离', async () => {
    let legacy: ServerResponse | undefined;
    const operations: string[] = [];
    const endpoint = createServer((req, res) => {
      void (async () => {
        operations.push(`${req.method} ${req.url}`);
        if (req.url === '/redirect') {
          res.writeHead(302, { location: '/forbidden' }).end();
          return;
        }
        if (req.method === 'GET' && req.url === '/sse') {
          legacy = res;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: endpoint\ndata: /sse-message\n\n');
          return;
        }
        if (req.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        const message = JSON.parse(raw) as { id?: number; method: string; params?: { protocolVersion?: string } };
        if (message.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        let result: unknown;
        if (message.method === 'initialize') {
          result = { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
        } else if (message.method === 'tools/list') {
          result = { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] };
        } else {
          result = { content: [{ type: 'text', text: '回环协议已返回' }] };
        }
        const reply = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
        const event = `event: message\ndata: ${reply}\n\n`;
        if (req.url === '/sse-message') {
          res.writeHead(202).end();
          legacy?.write(event);
        } else if (message.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(event);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
        }
      })().catch(() => res.destroy());
    });
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    try {
      const address = endpoint.address();
      if (!address || typeof address === 'string') throw new Error('测试服务器没有端口');
      const base = `http://127.0.0.1:${address.port}`;
      const config = { mcpServers: {
        current: { url: `${base}/mcp`, type: 'streamable-http' },
        legacy: { url: `${base}/sse`, type: 'sse' },
        blocked: { url: `${base}/redirect` },
      } };
      await expect(manager.saveConfig({ json: '{"mcpServers":{"remote":{"url":"http://somewhere.invalid/mcp"}}}' })).rejects.toThrow(/HTTPS/);
      const project = join(root, '.jiushililu');
      mkdirSync(project);
      const source = join(project, 'mcp.json');
      const json = JSON.stringify(config);
      writeFileSync(source, json);
      const pending = manager.listOverview(root);
      await manager.prepare(root);
      await expect(manager.probe({ id: pending.servers[0].id, workspaceRoot: root })).rejects.toThrow(/信任/);
      expect(operations).toEqual([]);
      manager.setProjectTrust({ workspaceRoot: root, path: source, sha256: createHash('sha256').update(json).digest('hex'), trusted: true });
      await manager.prepare(root);
      expect(manager.listOverview(root).servers.map(({ status }) => status)).toEqual(['connected', 'connected', 'failed']);
      for (const name of ['mcp_current_echo', 'mcp_legacy_echo']) {
        const tool = manager.resolveTool(name, root, 'network')!;
        await expect(manager.callTool(tool, {})).resolves.toMatchObject({ content: [{ text: '回环协议已返回' }] });
      }
      expect(operations).toContain('POST /mcp');
      expect(operations).toContain('POST /sse-message');
      expect(operations.some((entry) => entry.includes('/forbidden'))).toBe(false);
      const count = operations.length;
      const target = manager.resolveTool('mcp_current_echo', root, 'network')!;
      networkAuthorized = false;
      await expect(manager.callTool(target, {})).rejects.toThrow();
      await expect(manager.probe({ id: pending.servers[0].id, workspaceRoot: root })).rejects.toThrow(/联网/);
      expect(operations).toHaveLength(count);
    } finally {
      manager.dispose();
      legacy?.end();
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
  });

  it('单服务崩溃后可重连，旁路服务继续可用', async () => {
    await manager.saveConfig({ json: JSON.stringify({ mcpServers: { a: server(), b: server() } }) });
    await manager.prepare(null);
    const broken = manager.resolveTool('mcp_a_echo_0', null, 's')!;
    await expect(manager.callTool(broken, { crash: true })).rejects.toMatchObject({ code: 'INTERNAL_ERROR', recoverable: true });
    const overview = manager.listOverview(null);
    expect(overview.servers.map(({ status }) => status)).toEqual(['failed', 'connected']);
    await expect(manager.callTool(manager.resolveTool('mcp_b_echo_0', null, 's')!, {}))
      .resolves.toMatchObject({ content: [{ text: 'ready' }] });
    const restarted = await manager.probe({ id: overview.servers[0]!.id });
    expect(restarted.servers[0]?.status).toBe('connected');
    await expect(manager.callTool(broken, {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});
