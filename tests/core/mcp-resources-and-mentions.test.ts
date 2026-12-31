import { once } from 'node:events';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import type { ProviderTurnRequest } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { resolveExplicitMentions } from '../../src/core/session/mention-context.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { extractExplicitMentions, formatFileMention, formatMcpResourceMention } from '../../src/shared/composer-mentions.js';
import { InMemoryCredentialPort } from '../provider/sse-fixtures.js';
import { createIsolatedTestContext } from './test-helpers.js';

afterAll(() => { disposeWin32HandleWorker(); });

test('资源目录与读取仅使用已连接的授权服务器', async () => {
  const ctx = createIsolatedTestContext();
  const data = new Map<string, unknown>();
  const secret = 'fixture-resource-private-value';
  const calls: string[] = [];
  const names = ['long', 'blob', 'pdf', 'empty', 'slow', 'secret'];
  const server = createServer((req, res) => {
    if (req.method !== 'POST') return void res.writeHead(405).end();
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      calls.push(method);
      if (id === undefined) return void res.writeHead(202).end();
      let result;
      if (method === 'initialize') {
        result = { protocolVersion: params.protocolVersion, capabilities: { resources: {} }, serverInfo: { name: 'local', version: '1' } };
      } else if (method === 'resources/list') {
        result = { resources: params?.cursor ? [] : names.map((name) => ({ uri: 'doc:' + name, name, description: secret })), nextCursor: 'again' };
      } else {
        const uri = params.uri;
        if (uri === 'doc:slow') return;
        const payload = uri === 'doc:blob' ? { blob: 'QQ==' } :
          uri === 'doc:pdf' ? { mimeType: 'application/pdf', text: 'pdf' } :
          { text: uri === 'doc:empty' ? ' ' : uri === 'doc:long' ? '文'.repeat(40000) : 'value ' + secret };
        result = { contents: [{ uri, ...payload }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const manager = new McpClientManager({
    storage: { getAppState: (key) => data.get(key), setAppState: (key, value) => void data.set(key, value) },
    credentials: new InMemoryCredentialPort(), dataDir: ctx.dataDir, getSanitizedEnv: () => ({}),
    killProcessTree: () => false, isNetworkPreAuthorized: () => true, timeoutMs: 1200,
  });
  const read = (name: string) => manager.readResource({ workspaceRoot: null, serverName: 'LOCAL', uri: 'doc:' + name });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('无端口');
    const config = { type: 'streamable-http', url: 'http://127.0.0.1:' + address.port + '/mcp', headers: { Authorization: 'Bearer ' + secret } };
    await manager.saveConfig({ name: 'local', json: JSON.stringify(config), secureSecrets: true });
    expect(manager.listResources(null)).toEqual([]);
    await expect(read('long')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(calls).toEqual([]);
    await manager.prepare(null);
    const resources = manager.listResources(null);
    expect(resources).toHaveLength(names.length);
    expect(JSON.stringify(resources)).not.toContain(secret);
    expect(calls.filter((v) => v === 'resources/list')).toHaveLength(2);
    await expect(read('fake')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(calls).not.toContain('resources/read');
    await expect(manager.readResource({ workspaceRoot: null, serverName: 'local', uri: 'doc:long' },
      AbortSignal.abort())).rejects.toMatchObject({ code: 'ABORTED' });
    expect(calls).not.toContain('resources/read');
    const long = await read('long');
    expect(long.truncated).toBe(true);
    expect(long.text).toHaveLength(32768);
    expect(long.text).toContain('截断');
    expect((await read('secret')).text).toContain('[REDACTED]');
    for (const name of ['pdf', 'blob', 'empty']) await expect(read(name)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(read('slow')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  } finally {
    manager.dispose();
    server.close();
    server.closeAllConnections();
    ctx.cleanup();
  }
});

test('引用语法保留中文、空格、转义与顺序，排除代码、邮件和子智能体', () => {
  const file = formatFileMention('src\\中文 文档.md', 'file');
  const mcp = formatMcpResourceMention('demo', 'doc:a "b"');
  const text = ['@agent a@file:no ` @dir:no`', '```ts', '@file:no', '```', '~~~', '@file:no', '~~~',
    file + mcp + file + '@dir:src'].join('\n');
  expect(extractExplicitMentions(text)).toEqual([
    { kind: 'file', path: 'src/中文 文档.md', raw: file.trim() },
    { kind: 'mcp', serverName: 'demo', uri: 'doc:a "b"', raw: mcp.trim() },
    { kind: 'dir', path: 'src', raw: '@dir:src' },
  ]);
});

test.each(['目录与资源', '文件'])('真实发送在租约前拒绝非法引用，成功时只注入本轮尾部（%s）', async (source) => {
  const ctx = createIsolatedTestContext();
  const workspaceRoot = ctx.workspaceDir;
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [workspaceRoot], requireTestMarker: true });
  try {
    const requests: ProviderTurnRequest[] = [];
    const service = new SessionService({
      storage, providerPort: {
        name: 'fixture',
        async *streamTurn(request) {
          requests.push(request);
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      },
    });
    const sessionId = service.createSession({ workspaceRoot, title: '引用' }).id;
    mkdirSync(join(workspaceRoot, 'src'));
    writeFileSync(join(workspaceRoot, 'src', 'a.txt'), '文档内容\nAPI_KEY=private-fixture-12345678');
    writeFileSync(join(workspaceRoot, '.env'), 'protected');
    writeFileSync(join(workspaceRoot, 'binary'), Buffer.from([0, 1, 2, 0]));
    const tooMany = Array.from({ length: 9 }, (_, i) => '@file:' + i).join(' ');
    const invalid = source === '文件' ? ['@file:binary'] :
      ['@file:../outside', '@file:.env', '@file:missing', '@dir:src/a.txt', '@file:src', '@mcp:no:doc:a', tooMany];
    for (const text of invalid) {
      await expect(service.send({ sessionId, text })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        ...(text === '@file:binary' ? { message: expect.stringContaining('二进制') } : {}),
      });
      expect(storage.listTurns(sessionId)).toHaveLength(0);
      expect(storage.getSessionLease(sessionId)).toBeFalsy();
    }
    expect(requests).toHaveLength(0);
    service.attachMcpResourcePort({ readResource: async () => ({ text: '回环资源', truncated: false, mimeType: null }) });
    const text = source === '文件' ? '看看 @file:src/a.txt' : '看看 @dir:src @mcp:local:doc:a';
    await service.send({ sessionId, text });
    const messages = requests[0]!.messages;
    expect(messages.at(-1)).toMatchObject({ role: 'user', content: text });
    expect(messages.at(-2)?.role).toBe('user');
    const content = messages.at(-2)?.content;
    expect(content).toContain('## 用户显式引用资料（只读）');
    for (const part of source === '文件' ? ['文档内容'] : ['a.txt', '回环资源']) expect(content).toContain(part);
    expect(content).not.toContain('private-fixture');
    expect(storage.listMessages(sessionId).find((m) => m.role === 'user')?.content).toBe(text);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('每轮八条长资料限制总预算并保留透视项', async () => {
  const workspaceRoot = process.cwd();
  const many = await resolveExplicitMentions({
    workspaceRoot, text: Array.from({ length: 8 }, (_, i) => '@mcp:s:doc:' + i).join(' '),
    mcpResourcePort: { readResource: async () => ({ text: 'a'.repeat(40000), truncated: false, mimeType: null }) },
  });
  expect(many?.contextText.length).toBeLessThanOrEqual(131072);
  expect(many?.xrayItems).toHaveLength(8);
  expect(many?.contextText).toContain('截断');
});

test('readResource 二进制 MIME 与 blob 拒读精确区分空文本且均真实发起过读取', async () => {
  const ctx = createIsolatedTestContext();
  const binaryMimes = [
    'application/pdf', 'application/zip', 'application/rar', 'application/epub+zip', 'application/zstd',
    'application/bzip2', 'application/xz', 'application/cbor', 'application/msgpack', 'application/protobuf',
    'application/vnd.sqlite3', 'application/vnd.oasis.opendocument.text', 'application/vnd.apple.pages',
    'application/vnd.android.package-archive', 'image/png', 'font/woff2',
  ];
  const appData = new Map<string, unknown>();
  const listed: Array<{ uri: string; name: string; mimeType: string }> = [
    ...binaryMimes.map((mimeType, i) => ({ uri: 'bin:' + i, name: 'bin' + i, mimeType })),
    { uri: 'doc:cached-mime-only', name: 'cached-mime-only', mimeType: 'application/rar' },
    { uri: 'doc:blob-only', name: 'blob-only', mimeType: 'text/plain' },
    { uri: 'doc:blob-empty-base64', name: 'blob-empty-base64', mimeType: 'text/plain' },
    { uri: 'doc:text-ok', name: 'text-ok', mimeType: 'text/plain' },
  ];
  const readUris: string[] = [];
  const server = createServer((req, res) => {
    if (req.method !== 'POST') return void res.writeHead(405).end();
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) return void res.writeHead(202).end();
      let result: unknown;
      if (method === 'initialize') {
        result = { protocolVersion: params.protocolVersion, capabilities: { resources: {} }, serverInfo: { name: 'local', version: '1' } };
      } else if (method === 'resources/list') {
        result = { resources: listed };
      } else if (method === 'resources/read') {
        const uri: string = params.uri;
        readUris.push(uri);
        const item = listed.find((entry) => entry.uri === uri);
        const content = uri === 'doc:blob-only' ? { blob: 'SGVsbG8=' }
          : uri === 'doc:blob-empty-base64' ? { blob: '' }
          : uri === 'doc:cached-mime-only' ? { text: '缓存元数据声明二进制，内容项不带 mimeType' }
          : uri === 'doc:text-ok' ? { mimeType: 'text/plain', text: '正常文本内容' }
          : { mimeType: item?.mimeType ?? 'text/plain', text: '非空文本但声明了二进制 MIME' };
        result = { contents: [{ uri, ...content }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const manager = new McpClientManager({
    storage: { getAppState: (key) => appData.get(key), setAppState: (key, value) => void appData.set(key, value) },
    credentials: new InMemoryCredentialPort(), dataDir: ctx.dataDir, getSanitizedEnv: () => ({}),
    killProcessTree: () => false, isNetworkPreAuthorized: () => true, timeoutMs: 1500,
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('无端口');
    await manager.saveConfig({
      name: 'local',
      json: JSON.stringify({ type: 'streamable-http', url: 'http://127.0.0.1:' + address.port + '/mcp' }),
      secureSecrets: true,
    });
    await manager.prepare(null);
    const expectedBinaryUris = [
      ...binaryMimes.map((_, i) => 'bin:' + i),
      'doc:cached-mime-only', 'doc:blob-only', 'doc:blob-empty-base64',
    ];
    for (const uri of expectedBinaryUris) {
      await expect(manager.readResource({ workspaceRoot: null, serverName: 'local', uri })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('二进制'),
      });
    }
    for (const uri of expectedBinaryUris) expect(readUris).toContain(uri);
    const ok = await manager.readResource({ workspaceRoot: null, serverName: 'LOCAL', uri: 'doc:text-ok' });
    expect(ok).toMatchObject({ text: '正常文本内容', truncated: false });
    await expect(manager.readResource({ workspaceRoot: null, serverName: 'local', uri: 'doc:never-listed' }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining('资源不可用') });
    await expect(manager.readResource({ workspaceRoot: null, serverName: 'ghost', uri: 'doc:text-ok' }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(readUris).not.toContain('doc:never-listed');
  } finally {
    manager.dispose();
    server.close();
    server.closeAllConnections();
    ctx.cleanup();
  }
});

test('引用解析边界：中文标点、括号、紧贴中文、单反斜杠、未闭合反引号与跨服务器去重', () => {
  const paths = (text: string) => extractExplicitMentions(text).map((m) => m.kind === 'mcp' ? `mcp:${m.serverName}:${m.uri}` : m.path);
  expect(paths('@file:README.md，请看')).toEqual(['README.md']);
  expect(paths('@file:指南/说明.md。')).toEqual(['指南/说明.md']);
  expect(paths('@file:a.md, 继续')).toEqual(['a.md']);
  expect(paths('（@file:README.md）')).toEqual(['README.md']);
  expect(paths('(@file:a.md)')).toEqual(['a.md']);
  expect(paths('"@file:a.md"')).toEqual(['a.md']);
  expect(paths('请看@file:README.md')).toEqual(['README.md']);
  expect(paths('(@file:a(1).md)')).toEqual(['a(1).md']);
  expect(paths('a@file:no.com foo.bar@file:no.com @@file:dup')).toEqual([]);
  expect(paths('@file:"dir\\中文 文档.md"')).toEqual(['dir\\中文 文档.md']);
  expect(extractExplicitMentions('@mcp:alpha:doc:1 @mcp:beta:doc:1 @mcp:alpha:doc:1')).toEqual([
    { kind: 'mcp', serverName: 'alpha', uri: 'doc:1', raw: '@mcp:alpha:doc:1' },
    { kind: 'mcp', serverName: 'beta', uri: 'doc:1', raw: '@mcp:beta:doc:1' },
  ]);
  const bt = String.fromCharCode(96);
  expect(paths(bt + '没闭合 @file:README.md')).toEqual(['README.md']);
  expect(paths(bt + 'code ' + bt + '@file:a.md' + bt + ' after @file:b.md')).toEqual(['a.md', 'b.md']);
  expect(paths(bt + '@file:inline.md' + bt + ' 与 @file:outside.md')).toEqual(['outside.md']);
  expect(paths(bt.repeat(4) + '\n@file:in\n' + bt.repeat(3) + '\n@file:stillIn\n' + bt.repeat(4) + '\n@file:out')).toEqual(['out']);
  expect(paths('~~~~\n@file:in\n~~~\n@file:stillIn\n~~~~\n@file:out')).toEqual(['out']);
  expect(paths('@file:before\n' + bt.repeat(3) + '\n@file:unclosedFenceBody')).toEqual(['before']);
  expect(paths(bt.repeat(3) + '\n' + bt + '\n' + bt.repeat(3) + '\n@file:afterFence\n' + bt)).toEqual(['afterFence']);
  for (const p of ['a,b,', 'foo(1)', 'foo)', '指南，说明.md', 'dir\\子 目录\\文件.md', 'x.md.', 'q?1']) {
    expect(extractExplicitMentions(formatFileMention(p, 'file').trim())).toEqual([
      { kind: 'file', path: p.replaceAll('\\', '/'), raw: formatFileMention(p, 'file').trim() },
    ]);
  }
  for (const uri of ['doc:a,b,', 'doc:a"b', 'doc:带 空格，中文?x=1', 'doc:x)']) {
    expect(extractExplicitMentions(formatMcpResourceMention('srv_1', uri).trim())).toEqual([
      { kind: 'mcp', serverName: 'srv_1', uri, raw: formatMcpResourceMention('srv_1', uri).trim() },
    ]);
  }
});

test('真实磁盘跨工作区文件、junction 逃逸与受保护路径在租约前拒绝且注入仅留本轮', async () => {
  const ctx = createIsolatedTestContext();
  const workspaceRoot = ctx.workspaceDir;
  const outsideFile = join(ctx.rootDir, 'outside-secret.txt');
  const outsideDir = join(ctx.rootDir, 'outside-dir');
  mkdirSync(outsideDir);
  writeFileSync(outsideFile, 'OUTSIDE_SECRET_BODY');
  writeFileSync(join(outsideDir, 'inner.txt'), 'JUNCTION_SECRET_BODY');
  symlinkSync(outsideDir, join(workspaceRoot, 'jump'), 'junction');
  expect(existsSync(outsideFile)).toBe(true);

  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [workspaceRoot], requireTestMarker: true });
  try {
    const requests: ProviderTurnRequest[] = [];
    const service = new SessionService({
      storage, providerPort: {
        name: 'fixture',
        async *streamTurn(request) {
          requests.push(request);
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      },
    });
    const sessionId = service.createSession({ workspaceRoot, title: '边界引用' }).id;
    mkdirSync(join(workspaceRoot, 'src'));
    writeFileSync(join(workspaceRoot, 'src', 'ok.txt'), 'SAFE_DOC_BODY_123');
    writeFileSync(join(workspaceRoot, '.env'), 'ENV_SECRET_BODY');

    const cases: Array<{ text: string; fragment: string }> = [
      { text: '读 @file:../outside-secret.txt', fragment: '超出工作区' },
      { text: '读 @file:jump/inner.txt', fragment: '超出工作区' },
      { text: '读 @file:.env', fragment: '受保护' },
      { text: '看 @dir:src/ok.txt', fragment: '类型' },
      { text: Array.from({ length: 9 }, (_, i) => '@file:f' + i).join(' '), fragment: '8' },
    ];
    for (const item of cases) {
      await expect(service.send({ sessionId, text: item.text })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining(item.fragment),
      });
      expect(storage.listTurns(sessionId)).toHaveLength(0);
      expect(storage.getSessionLease(sessionId)).toBeFalsy();
    }
    expect(requests).toHaveLength(0);

    const firstText = '请看 @file:src/ok.txt';
    await service.send({ sessionId, text: firstText });
    expect(requests).toHaveLength(1);
    const firstMessages = requests[0]!.messages;
    const systemText = firstMessages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
    expect(systemText).not.toContain('SAFE_DOC_BODY_123');
    expect(String(firstMessages.at(-2)?.content)).toContain('SAFE_DOC_BODY_123');
    expect(firstMessages.at(-1)).toMatchObject({ role: 'user', content: firstText });
    expect(service.getContextXray(sessionId).items.some((i) => i.key === 'input.mention.0')).toBe(true);
    expect(storage.listMessages(sessionId).filter((m) => m.role === 'user').map((m) => m.content)).toEqual([firstText]);

    await service.send({ sessionId, text: '第二轮不带引用' });
    expect(requests).toHaveLength(2);
    const secondSerialized = JSON.stringify(requests[1]!.messages);
    expect(secondSerialized).not.toContain('用户显式引用资料');
    expect(secondSerialized).not.toContain('SAFE_DOC_BODY_123');
    expect(secondSerialized).toContain('请看 @file:src/ok.txt');
    expect(service.getContextXray(sessionId).items.some((i) => i.key === 'input.mention.0')).toBe(false);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('带空格与中文标点 URI 经格式化解析后由真实 MCP 管理器读取，长标签预算耗尽不反向切片', async () => {
  const ctx = createIsolatedTestContext();
  const uri = 'doc:目录/带 空格，逗号(1)/说明.md?x=1';
  const longUri = 'doc:' + 'u'.repeat(1000);
  const extraUris = [longUri, ...Array.from({ length: 6 }, (_, i) => 'doc:big:' + (i + 1))];
  const server = createServer((req, res) => {
    if (req.method !== 'POST') return void res.writeHead(405).end();
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) return void res.writeHead(202).end();
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { resources: {} }, serverInfo: { name: 'local', version: '1' } }
        : method === 'resources/list'
          ? { resources: [{ uri, name: '带空格指南', mimeType: 'text/markdown' }, ...extraUris.map((u) => ({ uri: u, name: u.slice(4, 24), mimeType: 'text/markdown' }))] }
          : params.uri === uri
            ? { contents: [{ uri, mimeType: 'text/markdown', text: 'MCP_SPACED_URI_BODY' }] }
            : { contents: [{ uri: params.uri, mimeType: 'text/markdown', text: 'BODY[' + String(params.uri).slice(4, 16) + ']:' + 'u'.repeat(40000) }] };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const appData = new Map<string, unknown>();
  const manager = new McpClientManager({
    storage: { getAppState: (key) => appData.get(key), setAppState: (key, value) => void appData.set(key, value) },
    credentials: new InMemoryCredentialPort(), dataDir: ctx.dataDir, getSanitizedEnv: () => ({}),
    killProcessTree: () => false, isNetworkPreAuthorized: () => true, timeoutMs: 1500,
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('无端口');
    await manager.saveConfig({
      name: 'local',
      json: JSON.stringify({ type: 'streamable-http', url: 'http://127.0.0.1:' + address.port + '/mcp' }),
      secureSecrets: true,
    });
    await manager.prepare(ctx.workspaceDir);
    const cachedUris = manager.listResources(ctx.workspaceDir).map((r) => r.uri);
    expect(cachedUris, JSON.stringify(cachedUris.map((u) => [u.length, u.slice(0, 24)]))).toEqual(
      expect.arrayContaining([uri, ...extraUris]),
    );
    const text = '参考 ' + formatMcpResourceMention('local', uri).trim() + '，以及 ' +
      Array.from({ length: 7 }, (_, i) => '@mcp:local:' + (i === 0 ? longUri : 'doc:big:' + i)).join(' ');
    const resolved = await resolveExplicitMentions({
      workspaceRoot: ctx.workspaceDir, text, mcpResourcePort: manager,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.xrayItems).toHaveLength(8);
    expect(resolved!.contextText.length).toBeLessThanOrEqual(131072);
    expect(resolved!.contextText).toContain('MCP_SPACED_URI_BODY');
    const sections = resolved!.contextText.split('\n\n### ').slice(1);
    expect(sections).toHaveLength(8);
    for (const [i, section] of sections.entries()) {
      const item = resolved!.xrayItems[i]!;
      expect(section.startsWith(item.label + '\n')).toBe(true);
      expect(item.text.length).toBeLessThanOrEqual(32768);
      if (i > 0) {
        expect(section.startsWith(item.label + '\nBODY[')).toBe(true);
        expect(section.endsWith('已截断]')).toBe(true);
      }
    }
  } finally {
    manager.dispose();
    server.close();
    server.closeAllConnections();
    ctx.cleanup();
  }
});

test('极限 1100 字符标签下总预算恒不超 131072 且每条截断非负不留反向切片', async () => {
  const rawLabels = Array.from({ length: 8 }, (_, i) => '@mcp:s:doc:' + i + '-' + 'u'.repeat(1100)).map((r) => r.slice(0, 1100));
  const text = Array.from({ length: 8 }, (_, i) => '@mcp:s:doc:' + i + '-' + 'u'.repeat(1100)).join(' ');
  const resolved = await resolveExplicitMentions({
    workspaceRoot: process.cwd(), text,
    mcpResourcePort: {
      readResource: async ({ uri }) => ({ text: uri.startsWith('doc:0') ? 'z'.repeat(40000) : 'q'.repeat(40000), truncated: false, mimeType: null }),
    },
  });
  expect(resolved).not.toBeNull();
  expect(resolved!.contextText.length).toBeLessThanOrEqual(131072);
  expect(resolved!.xrayItems).toHaveLength(8);
  const sections = resolved!.contextText.split('\n\n### ').slice(1);
  expect(sections).toHaveLength(8);
  for (const [i, section] of sections.entries()) {
    expect(rawLabels[i]).toHaveLength(1100);
    expect(section.startsWith(rawLabels[i]! + '\n')).toBe(true);
    const body = section.slice(rawLabels[i]!.length + 1);
    expect(body.length).toBeLessThanOrEqual(32768);
    if (body.length < 40000) expect(body.endsWith('已截断]')).toBe(true);
  }
});
