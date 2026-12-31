import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { hasLiteralSecret, MCP_CONFIG_LIMIT, parseMcpServer, redactMcpText } from '../../src/core/mcp/config.js';
import { ExecutionGate } from '../../src/core/security/execution-gate.js';
import type { Session } from '../../src/shared/contracts.js';
import { killProcessTree } from '../../src/host/process-tree.js';
import { sanitizeChildEnv } from '../../src/host/env-sanitizer.js';

/**
 * M6-4 独立复核 P1-1 / P1-2 及配套边界（2026-11-24）。
 * - 明文凭证不能只靠键名判断：连接串口令、`Password=`、高熵长串在普通键名下同样是明文；
 * - 托管配置分多次保存后累计超过单文件上限，不能让全部托管服务器从界面消失。
 */
describe('MCP 配置加固', () => {
  let root: string;
  let data: Map<string, unknown>;
  let vault: Map<string, string>;
  let manager: McpClientManager;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jiushililu-mcp-hardening-'));
    data = new Map();
    vault = new Map();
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
      isNetworkPreAuthorized: () => true,
      timeoutMs: 4000,
    });
  });
  afterEach(() => {
    manager.dispose();
    rmSync(root, { force: true, recursive: true });
  });

  it('普通键名下的连接串口令、Password= 与高熵长串都算明文；普通值不误报', () => {
    expect(hasLiteralSecret('DATABASE_URL', 'postgres://app:hunter2-local@db.internal:5432/main')).toBe(true);
    expect(hasLiteralSecret('CONN', 'Server=db;Database=main;Password=hunter2-local;')).toBe(true);
    expect(hasLiteralSecret('SERVICE_HANDLE', 'Zx8Qp2Lm9Vt4Rk7Wn3Yb6Hc1Jd5Fg0')).toBe(true);
    // 前提校准：同样的结构若口令已改为引用，就不再是明文
    expect(hasLiteralSecret('DATABASE_URL', 'postgres://app:${DB_PASS}@db.internal:5432/main')).toBe(false);
    for (const [key, value] of [
      ['TOOL_COUNT', '15'], ['LOG_LEVEL', 'debug'], ['NODE_ENV', 'production'],
      ['WORKDIR', 'C:/Users/dev/projects/sample/build/output.js'],
      ['ENDPOINT', 'https://api.example.com/v1/mcp'], ['DB_HOST', 'postgres://db.internal:5432/main'],
      // 复核 P1：24 位以上的普通值同样不能误报——项目配置误报会直接拒绝连接
      ['REQUEST_ID', '3f2b8c1e-9d4a-4b7e-8f21-6c5d0a9e7b13'], ['BUILD_SHA', 'a3f9c27e8b41d06f5e2a9c7b3d18e4f60a2b5c9d'],
      ['SERVICE', 'my-service-production-v2'], ['BIN', '/usr/local/bin/mcp-server-filesystem'],
      ['LABEL', 'MyVeryLongServiceNameForTesting'], ['UPPER_UUID', '3F2B8C1E-9D4A-4B7E-8F21-6C5D0A9E7B13'],
      // 回看 P2：名称 + 年份或版本号、带点的版本标签与文件名
      ['GATEWAY', 'PaymentGatewayServiceV2Prod'], ['SERVICE_BUILD', 'OrderService2024ReleaseBuild'],
      ['RELEASE', 'MyProduct-v2.3.1-Release'], ['CONFIG_FILE', 'AppConfig2024.Production.json'],
    ] as const) {
      expect(hasLiteralSecret(key, value), `${key} 不应被判为明文`).toBe(false);
    }
    expect(redactMcpText('connect postgres://app:hunter2-local@db/main')).not.toContain('hunter2-local');
  });

  it('托管配置：连接串明文需确认转存；启动参数里的连接串口令直接拒绝', async () => {
    const env = { DATABASE_URL: 'postgres://app:hunter2-local@db.internal:5432/main' };
    const input = { json: JSON.stringify({ mcpServers: { db: { command: process.execPath, args: ['server.js'], env } } }) };
    expect(manager.previewConfig(input).secretCount).toBe(1);
    await expect(manager.saveConfig(input)).rejects.toThrow(/凭证/);
    expect(data.size).toBe(0);
    await manager.saveConfig({ ...input, secureSecrets: true });
    expect([...vault.values()]).toEqual(['postgres://app:hunter2-local@db.internal:5432/main']);
    expect(JSON.stringify([...data])).not.toContain('hunter2-local');

    const argInput = { json: JSON.stringify({ mcpServers: { cli: {
      command: process.execPath, args: ['server.js', '--db', 'postgres://app:hunter2-local@db/main'],
    } } }) };
    expect(() => manager.previewConfig(argInput)).toThrow(/启动参数/);
  });

  it('项目配置含连接串明文：信任后仍拒绝连接，并在列表里说明原因', async () => {
    const path = join(root, '.mcp.json');
    const json = JSON.stringify({ mcpServers: { db: {
      command: process.execPath, args: ['server.js'],
      env: { DATABASE_URL: 'postgres://app:hunter2-local@db.internal:5432/main' },
    } } });
    writeFileSync(path, json);
    const before = manager.listOverview(root);
    expect(before.trustFiles[0]?.secretCount).toBe(1);
    expect(before.servers[0]?.sourcePath?.toLowerCase()).toBe(path.toLowerCase());
    manager.setProjectTrust({ workspaceRoot: root, path, sha256: createHash('sha256').update(json).digest('hex'), trusted: true });
    const server = manager.listOverview(root).servers[0]!;
    expect(server.error).toMatch(/明文凭证/);
    await expect(manager.probe({ id: server.id, workspaceRoot: root })).rejects.toThrow(/明文凭证/);
  });

  it('托管配置分多次保存、累计超过单文件上限后仍全部可读；超过托管总量上限时拒绝且原配置不变', async () => {
    // 每台约 150KB，单台不超过单文件上限；两台合计必然超过 256KB。
    const bulky = (seed: string) => JSON.stringify({
      command: process.execPath,
      args: Array.from({ length: 19 }, (_, i) => `${seed}${i}`.padEnd(8000, 'x')),
    });
    expect(Buffer.byteLength(bulky('a'))).toBeLessThan(MCP_CONFIG_LIMIT);
    await manager.saveConfig({ name: 'first', json: bulky('a') });
    await manager.saveConfig({ name: 'second', json: bulky('b') });
    expect(Buffer.byteLength(JSON.stringify((data.get('mcp.config.v1') as { servers: unknown }).servers)))
      .toBeGreaterThan(MCP_CONFIG_LIMIT);
    const overview = manager.listOverview(null);
    expect(overview.servers.map((server) => server.name)).toEqual(['first', 'second']);
    expect(overview.issues).toEqual([]);

    let saved = 2;
    await expect((async () => {
      for (;;) {
        await manager.saveConfig({ name: `more${saved}`, json: bulky(`c${saved}`) });
        saved += 1;
        if (saved > 12) throw new Error('托管总量上限没有生效');
      }
    })()).rejects.toThrow(/总量超过上限/);
    const after = manager.listOverview(null);
    expect(after.servers).toHaveLength(saved);
    expect(after.servers.map((server) => server.name)).not.toContain(`more${saved}`);
  });

  it('托管配置里一台坏了暴露为可删除的损坏行，其余照常列出；禁止启用/探测但支持移除并清理孤立凭证', async () => {
    const orphanId = 'mcp-secret-11111111-1111-4111-8111-111111111111';
    await vault.set(orphanId, 'broken-secret-value');
    data.set('mcp.config.v1', {
      servers: {
        good: { type: 'stdio', command: process.execPath, args: [], env: {} },
        broken: { type: 'http', url: 'not-a-valid-url', headers: { Authorization: `Bearer \${SECRET:${orphanId}}` } },
      },
      enabled: { 'managed:broken': true }, trust: {},
    });
    const overview = manager.listOverview(null);
    expect(overview.servers.map((server) => server.name).sort()).toEqual(['broken', 'good']);
    const broken = overview.servers.find((server) => server.name === 'broken')!;
    expect(broken).toMatchObject({ corrupt: true, status: 'failed', enabled: false, definition: null });
    expect(broken.error).toMatch(/损坏/);
    expect(overview.issues.some((issue) => issue.includes('broken'))).toBe(true);
    await expect(manager.probe({ id: broken.id })).rejects.toThrow(/损坏/);
    expect(() => manager.setEnabled({ id: broken.id, enabled: true })).toThrow(/损坏/);

    const afterDelete = manager.deleteServer({ id: broken.id });
    expect(afterDelete.servers.map((server) => server.name)).toEqual(['good']);
    await Promise.resolve();
    expect(vault.has(orphanId)).toBe(false);
  });

  it('旧版本留下的明文只拦它自己那台，不连累新配置保存；空配置不算保存成功', async () => {
    data.set('mcp.config.v1', {
      servers: { legacy: { type: 'stdio', command: process.execPath, args: [], env: { API_TOKEN: 'legacy-plain-value-1234' } } },
      enabled: {}, trust: {},
    });
    await manager.saveConfig({ name: 'fresh', json: JSON.stringify({ command: process.execPath, args: ['a.js'] }) });
    const rows = manager.listOverview(null).servers;
    expect(rows.map((row) => row.name)).toEqual(['legacy', 'fresh']);
    expect(rows[0]?.error).toMatch(/明文凭证/);
    expect(rows[1]?.error).toBeNull();
    const before = JSON.stringify(data.get('mcp.config.v1'));
    await expect(manager.saveConfig({ json: JSON.stringify({ mcpServers: {} }) })).rejects.toThrow(/没有可导入/);
    expect(JSON.stringify(data.get('mcp.config.v1'))).toBe(before);
  });

  it('外部工具审批卡参数预览：保留非敏感短预览，敏感键名、口令连接串与高熵随机串严格脱敏', async () => {
    const consequences: string[] = [];
    const session: Session = {
      id: 'sess_mcp',
      title: 'MCP 审批预览',
      workspaceRoot: root,
      permissionMode: 'ask',
      kind: 'main',
      parentSessionId: null,
      status: 'idle',
      projectId: null,
      activeTurnId: null,
      draftText: '',
      draftUpdatedAt: null,
      providerId: null,
      modelId: null,
      workMode: 'chat',
      archivedAt: null,
      pinnedAt: null,
      starredAt: null,
      sectionId: null,
      deletedAt: null,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z',
    };
    const gate = new ExecutionGate({
      service: {
        storage: {
          getSession: (id) => (id === session.id ? session : null),
          listFileChanges: () => [],
        },
        requestAndAuditApproval: async (input) => {
          consequences.push(input.consequence);
          return {
            request: { id: 'req_1' } as never,
            decision: { approved: false, reason: '仅测预览' } as never,
            audit: {} as never,
          };
        },
      },
      policy: { extraRoots: [root] },
    });

    const args = {
      query: 'SELECT * FROM users',
      limit: 10,
      dryRun: true,
      cursor: null,
      apiKey: 'plain-api-key-value',
      conn: 'postgres://app:hunter2-local@db.internal:5432/main',
      handle: 'Zx8Qp2Lm9Vt4Rk7Wn3Yb6Hc1Jd5Fg0',
      nested: {
        clientSecret: 'super-secret-value',
        region: 'cn-east',
        deep: { a: [1, 2, 3, 4, 5, 6] },
      },
      longText: '甲'.repeat(130),
    };
    await expect(gate.authorizeMcpCall({
      sessionId: session.id,
      turnId: 'turn_1',
      callId: 'call_1',
      toolName: 'mcp_db_query',
      serverName: 'db',
      targetIdentity: 'db:query',
      argumentsJson: JSON.stringify(args),
    })).rejects.toThrow();

    const preview = consequences[0]!;
    expect(preview).toContain('query：SELECT * FROM users');
    expect(preview).toContain('limit：10');
    expect(preview).toContain('dryRun：是');
    expect(preview).toContain('cursor：空');
    expect(preview).toContain('apiKey：[REDACTED]');
    expect(preview).not.toContain('plain-api-key-value');
    expect(preview).not.toContain('hunter2-local');
    expect(preview).not.toContain('Zx8Qp2Lm9Vt4Rk7Wn3Yb6Hc1Jd5Fg0');
    expect(preview).toContain('clientSecret: [REDACTED]');
    expect(preview).not.toContain('super-secret-value');
    expect(preview).toContain('region: cn-east');
    expect(preview).toContain('列表（6 项）');
    expect(preview).toContain(`${'甲'.repeat(120)}…（共 130 字）`);

    // 超出 20 项与 1,500 字总上限时截断并附省略提示
    const manyArgs = Object.fromEntries(
      Array.from({ length: 25 }, (_, idx) => [`param_${idx}`, `value_${idx}_${'x'.repeat(80)}`]),
    );
    await expect(gate.authorizeMcpCall({
      sessionId: session.id,
      turnId: 'turn_2',
      callId: 'call_2',
      toolName: 'mcp_bulk',
      serverName: 'bulk',
      targetIdentity: 'bulk:op',
      argumentsJson: JSON.stringify(manyArgs),
    })).rejects.toThrow();
    const bulkPreview = consequences[1]!.split('---FILE_PREVIEW---\n')[1]!;
    expect(bulkPreview).toContain('…（其余参数已省略）');
    expect([...bulkPreview].length).toBeLessThanOrEqual(1500);
  });

  it('网址路径/查询参数保留 ${ENV} 与 ${SECRET:...} 占位符，禁止出现在来源部分且连接时防换域并脱敏', async () => {
    const secretId = 'mcp-secret-22222222-2222-4222-8222-222222222222';
    const parsed = parseMcpServer({
      type: 'http',
      url: `https://EXAMPLE.COM/v1/\${MCP_SEG}/mcp?token=\${SECRET:${secretId}}`,
    });
    expect(parsed.type).toBe('http');
    if (parsed.type !== 'stdio') {
      expect(parsed.url).toBe(`https://example.com/v1/\${MCP_SEG}/mcp?token=\${SECRET:${secretId}}`);
    }

    for (const badUrl of [
      'https://${MCP_HOST}/mcp',
      'https://example.com:${MCP_PORT}/mcp',
      'https://${MCP_USER}@example.com/mcp',
      'https://user:${MCP_PASS}@example.com/mcp',
      '${MCP_SCHEME}://example.com/mcp',
      'https://example.com/mcp?token=plain-secret-value',
      `https://example.com/mcp?token=\${SECRET:${secretId}}plain`,
    ]) {
      expect(() => parseMcpServer({ type: 'http', url: badUrl }), badUrl).toThrow();
    }

    const receivedUrls: string[] = [];
    const srv = createServer((req, res) => {
      receivedUrls.push(req.url ?? '');
      res.writeHead(404).end('not found');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    const prevSeg = process.env.MCP_TEST_SEG;
    try {
      const secretVal = 'super-secret-query-token-999';
      await vault.set(secretId, secretVal);
      process.env.MCP_TEST_SEG = 'tenant-a';
      await manager.saveConfig({
        name: 'remote',
        json: JSON.stringify({
          type: 'http',
          url: `http://127.0.0.1:${port}/v1/\${MCP_TEST_SEG}/mcp?token=\${SECRET:${secretId}}`,
        }),
      });
      const row = manager.listOverview(null).servers.find((s) => s.name === 'remote')!;
      await manager.probe({ id: row.id }).catch(() => {});
      expect(receivedUrls[0]).toBe(`/v1/tenant-a/mcp?token=${secretVal}`);
      const failedOverview = manager.listOverview(null).servers.find((s) => s.name === 'remote')!;
      expect(failedOverview.error ?? '').not.toContain(secretVal);

      // 注入 # 片段时必须拒绝且脱敏，且不发出网络请求
      process.env.MCP_TEST_SEG = 'tenant#fragment';
      await expect(manager.probe({ id: row.id })).resolves.toBeDefined();
      const injected = manager.listOverview(null).servers.find((s) => s.name === 'remote')!;
      expect(injected.status).toBe('failed');
      expect(injected.error ?? '').not.toContain(secretVal);
      expect(receivedUrls).toHaveLength(1);
    } finally {
      if (prevSeg === undefined) delete process.env.MCP_TEST_SEG;
      else process.env.MCP_TEST_SEG = prevSeg;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('替换或删除服务器时清理孤立 mcp-secret-* 凭证，保留仍被引用的凭证；保存时清除旧 enabled 覆盖', async () => {
    const sharedEnv = { SHARED_KEY: 'shared-secret-value-1111', ONLY_A_TOKEN: 'only-a-secret-value-2222' };
    await manager.saveConfig({
      name: 'srvA',
      json: JSON.stringify({ command: process.execPath, args: ['a.js'], env: sharedEnv }),
      secureSecrets: true,
    });
    const srvA = manager.listOverview(null).servers.find((s) => s.name === 'srvA')!;
    const sharedRef = srvA.definition?.type === 'stdio' ? srvA.definition.env?.SHARED_KEY : undefined;
    expect(sharedRef).toMatch(/\${SECRET:mcp-secret-/);

    await manager.saveConfig({
      name: 'srvB',
      json: JSON.stringify({ command: process.execPath, args: ['b.js'], env: { SHARED_KEY: sharedRef! } }),
    });
    expect(vault.size).toBe(2);

    // 先手动停用 srvA，再替换保存（新配置不带 disabled），旧 enabled 覆盖应被清除
    manager.setEnabled({ id: srvA.id, enabled: false });
    expect(manager.listOverview(null).servers.find((s) => s.name === 'srvA')?.enabled).toBe(false);

    await manager.saveConfig({
      name: 'srvA',
      json: JSON.stringify({ command: process.execPath, args: ['a2.js'], env: { SHARED_KEY: sharedRef! } }),
      replace: true,
    });
    expect(manager.listOverview(null).servers.find((s) => s.name === 'srvA')?.enabled).toBe(true);
    // ONLY_A 已成为孤立凭证被清理，SHARED_KEY 仍被 srvA/srvB 引用而保留
    expect([...vault.values()]).toEqual(['shared-secret-value-1111']);

    // 删除 srvA 后 srvB 仍引用 SHARED_KEY，不能误删；再删 srvB 后彻底清理
    manager.deleteServer({ id: srvA.id });
    await Promise.resolve();
    expect(vault.size).toBe(1);
    const srvB = manager.listOverview(null).servers.find((s) => s.name === 'srvB')!;
    manager.deleteServer({ id: srvB.id });
    await Promise.resolve();
    expect(vault.size).toBe(0);
  });

  it('previewConfig 返回会被工作区项目配置遮蔽的同名冲突 shadowedConflicts', () => {
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { proj: { command: process.execPath, args: ['p.js'] } } }),
    );
    const preview = manager.previewConfig({
      workspaceRoot: root,
      json: JSON.stringify({
        mcpServers: {
          proj: { command: process.execPath, args: ['m.js'] },
          other: { command: process.execPath, args: ['o.js'] },
        },
      }),
    });
    expect(preview.shadowedConflicts).toEqual(['proj']);
    expect(manager.previewConfig({
      json: JSON.stringify({ mcpServers: { proj: { command: process.execPath, args: ['m.js'] } } }),
    }).shadowedConflicts).toEqual([]);
  });
});
