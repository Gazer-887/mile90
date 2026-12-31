import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliProxyFetch } from '../../src/core/provider/network-proxy.js';
import { sanitizeOutboundText, shouldPreserveWorkspacePaths } from '../../src/core/provider/config.js';
import {
  buildAnthropicInitialMessages,
  buildGeminiInitialMessages,
  buildOpenAIInitialMessages,
  buildResponsesInitialInput,
} from '../../src/core/provider/message-mappers.js';
import { boundToolOutput, executeBoundedToolCall } from '../../src/core/provider/tools.js';
import { createWebTools, isPublicAddress, isTunFakeIp, withWebToolFetch } from '../../src/core/tools/web-tools.js';
import { sameShellPath } from '../../src/core/tools/persistent-shell.js';
import { PluginManager } from '../../src/core/plugins/plugin-manager.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { fetchProviderFavicon } from '../../src/host/runtime/provider-extras-store.js';
import { appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { GENUI_TEACHING_TEXT } from '../../src/shared/genui/teaching.js';
import { readSpilledToolOutput, TOOL_SPILL_THRESHOLD } from '../../src/core/tools/tool-output-spill.js';
import { createIsolatedTestContext } from './test-helpers.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P30-1B: TUN Fake-IP 安全放行与代理兜底（3.0-R8-3）', () => {
  it('显式代理对含公网地址优先固定公网 IP，纯 TUN Fake-IP 域名交由代理按原域名 CONNECT', async () => {
    const connectTargets: string[] = [];
    const proxyServer = createServer();
    proxyServer.on('connect', (req, socket) => {
      connectTargets.push(req.url ?? '');
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', () => {
        const body = '<html><body>Hello FakeIP Proxy</body></html>';
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    await new Promise<void>((resolve, reject) => proxyServer.once('error', reject).listen(0, '127.0.0.1', resolve));
    const addr = proxyServer.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');

    const transport = createCliProxyFetch({ mode: 'custom', url: `http://127.0.0.1:${addr.port}` }, {});
    try {
      const web = withWebToolFetch(transport.fetch, () =>
        createWebTools({
          lookup: async () => [
            { address: '198.18.0.42', family: 4 },
            { address: '1.1.1.1', family: 4 },
          ],
        }),
      );
      const res = await web.fetchUrl('http://tun-proxy.example/docs', async () => {});
      expect(res.content).toContain('Hello FakeIP Proxy');
      expect(connectTargets).toEqual(['1.1.1.1:80']);

      const fakeOnly = createWebTools({
        fetch: transport.fetch,
        lookup: async () => [{ address: '198.18.0.42', family: 4 }],
      });
      const fakeRes = await fakeOnly.fetchUrl('http://tun-proxy.example/docs', async () => {});
      expect(fakeRes.content).toContain('Hello FakeIP Proxy');
      expect(connectTargets).toEqual(['1.1.1.1:80', 'tun-proxy.example:80']);
    } finally {
      await transport.close();
      await new Promise<void>((resolve, reject) => proxyServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('无代理时默认拒绝 Fake-IP 并提示设置开关，开启 allowTunFakeIp 后允许直连', async () => {
    const requestCalls: Array<{ host: string; address: string }> = [];
    const fakeRequest = vi.fn(async (url: URL, target: { address: string; family: number }) => {
      requestCalls.push({ host: url.hostname, address: target.address });
      const chunks = [Buffer.from('<html><body>TUN Direct OK</body></html>')];
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        destroy() {},
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield c;
        },
      } as never;
    });

    const blockedWeb = createWebTools({
      lookup: async () => [{ address: '198.18.0.88', family: 4 }],
      request: fakeRequest,
    });
    await expect(blockedWeb.fetchUrl('https://tun-only.example/', async () => {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('兼容 TUN 代理 Fake-IP'),
    });
    expect(requestCalls).toHaveLength(0);

    const allowedWeb = createWebTools({
      lookup: async () => [{ address: '198.18.0.88', family: 4 }],
      request: fakeRequest,
      allowTunFakeIp: true,
    });
    const result = await allowedWeb.fetchUrl('https://tun-only.example/', async () => {});
    expect(result.content).toContain('TUN Direct OK');
    expect(requestCalls).toEqual([{ host: 'tun-only.example', address: '198.18.0.88' }]);
  });

  it('开启 allowTunFakeIp 后，字面 198.18.x.x、网关 198.18.0.1、混入内网与 302 跳私网仍全部拦截', async () => {
    expect(isTunFakeIp('198.18.0.2')).toBe(true);
    expect(isTunFakeIp('198.19.255.254')).toBe(true);
    expect(isTunFakeIp('198.18.0.1')).toBe(false);
    expect(isTunFakeIp('198.18.0.0')).toBe(false);
    expect(isPublicAddress('198.18.0.2')).toBe(false);

    const requestSpy = vi.fn();
    const allow = async () => {};

    // 1. 字面 IP 198.18.1.2 即使开启 allowTunFakeIp 也禁止
    const literalWeb = createWebTools({ allowTunFakeIp: true, request: requestSpy });
    await expect(literalWeb.fetchUrl('http://198.18.1.2/admin', allow)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(literalWeb.fetchUrl('http://198.18.0.1:9090/configs', allow)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    for (const address of ['198.18.0.0', '198.18.0.1']) {
      const gwWeb = createWebTools({
        allowTunFakeIp: true,
        lookup: async () => [{ address, family: 4 }],
        request: requestSpy,
      });
      await expect(gwWeb.fetchUrl('https://gateway.example/', allow)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }

    // 3. 域名返回 Fake-IP 与内网 IP 混合禁止
    const mixedWeb = createWebTools({
      allowTunFakeIp: true,
      lookup: async () => [
        { address: '198.18.0.12', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      request: requestSpy,
    });
    await expect(mixedWeb.fetchUrl('https://rebind.example/', allow)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(requestSpy).not.toHaveBeenCalled();

    // 4. Fake-IP 首跳返回 302 指向 198.18.0.1，必须在第二跳被拒且不发第二次请求
    const redirectRequest = vi.fn(async () => ({
      statusCode: 302,
      headers: { location: 'http://198.18.0.1:9090/secret' },
      destroy() {},
      async *[Symbol.asyncIterator]() {},
    }) as never);
    const redirectWeb = createWebTools({
      allowTunFakeIp: true,
      lookup: async () => [{ address: '198.18.0.50', family: 4 }],
      request: redirectRequest,
    });
    await expect(redirectWeb.fetchUrl('http://jump.example/', allow)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(redirectRequest).toHaveBeenCalledTimes(1);
  });
});

describe('P30-1B: Favicon 拉取与 web-tools SSRF 规则统一（3.0-SWM-9②）', () => {
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64',
  );

  it('拦截旧 BlockList 漏网的文档/基准测试网段与 198.18.0.1', async () => {
    for (const blocked of ['192.0.2.1', '198.51.100.2', '203.0.113.5', '198.18.0.1', '2001:db8::1']) {
      const res = await fetchProviderFavicon(`https://${blocked.includes(':') ? `[${blocked}]` : blocked}`);
      expect(res, `address ${blocked} must be blocked`).toEqual({ ok: false, error: 'FAVICON_BLOCKED_HOST' });
    }
  });

  it('Favicon 显式代理优先固定公网 IP，纯 TUN Fake-IP 交由代理按原域名拉取并拒绝重定向', async () => {
    const blocked = await fetchProviderFavicon('https://fake-favicon.example', undefined, {
      lookup: async () => [{ address: '198.18.0.77', family: 4 }],
    });
    expect(blocked).toEqual({ ok: false, error: 'FAVICON_BLOCKED_HOST' });

    const connectTargets: string[] = [];
    const proxyServer = createServer();
    let redirect = false;
    proxyServer.on('connect', (req, socket) => {
      connectTargets.push(req.url ?? '');
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', () => {
        if (redirect) {
          socket.end('HTTP/1.1 302 Found\r\nLocation: http://other.example/favicon.ico\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          return;
        }
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: ${validPng.length}\r\nConnection: close\r\n\r\n`,
        );
        socket.end(validPng);
      });
    });
    await new Promise<void>((resolve, reject) => proxyServer.once('error', reject).listen(0, '127.0.0.1', resolve));
    const addr = proxyServer.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');

    const transport = createCliProxyFetch({ mode: 'custom', url: `http://127.0.0.1:${addr.port}` }, {});
    try {
      const res = await fetchProviderFavicon('http://fake-favicon.example/v1', undefined, {
        lookup: async () => [
          { address: '198.18.0.77', family: 4 },
          { address: '1.1.1.1', family: 4 },
        ],
        fetch: transport.fetch,
      });
      expect(res.ok).toBe(true);
      expect(connectTargets).toEqual(['1.1.1.1:80']);
      const fakeOnly = await fetchProviderFavicon('http://fake-favicon.example', undefined, {
        lookup: async () => [{ address: '198.18.0.77', family: 4 }],
        fetch: transport.fetch,
      });
      expect(fakeOnly.ok).toBe(true);
      expect(connectTargets).toEqual(['1.1.1.1:80', 'fake-favicon.example:80']);
      redirect = true;
      const redirected = await fetchProviderFavicon('http://fake-favicon.example', undefined, {
        lookup: async () => [{ address: '1.1.1.1', family: 4 }],
        fetch: transport.fetch,
      });
      expect(redirected).toEqual({ ok: false, error: 'FAVICON_HTTP_ERROR' });
      expect(connectTargets).toEqual(['1.1.1.1:80', 'fake-favicon.example:80', '1.1.1.1:80']);
    } finally {
      await transport.close();
      await new Promise<void>((resolve, reject) => proxyServer.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe('P30-1B: 读源码路径保留与全链路密钥/非工作区主目录脱敏（3.0-R8-4）', () => {
  it.each([false, true])('真实文件经读工具、历史回放再编辑（溢写：%s）', async (spill) => {
    const fixture = createIsolatedTestContext('jsll-p30-1b-edit-');
    const storage = new SqliteStorage({
      dataDir: fixture.dataDir, workspaceRoots: [fixture.workspaceDir], requireTestMarker: true,
    });
    const mockedHome = vi.spyOn(os, 'homedir').mockReturnValue(fixture.rootDir);
    try {
      const service = new SessionService({ storage, processId: 'proc_p30_1b' });
      const session = service.createSession({ title: '路径保真', workspaceRoot: fixture.workspaceDir, permissionMode: 'full' });
      const turn = storage.createTurn({ id: 'turn_p30_1b', sessionId: session.id, providerId: 'fixture', modelId: 'fixture' });
      const executor = createToolExecutor({
        service, spillDir: fixture.dataDir,
        policy: { storageDir: fixture.dataDir, dbPath: storage.getStorageMeta().dbPath },
      });
      const target = path.join(fixture.workspaceDir, 'guide.md');
      const oldLine = `Workspace file ${target}`;
      const secret = 'opaque-fixture-secret-889900';
      const padding = spill ? `${'x'.repeat(100)}\n`.repeat(250) : '';
      fs.writeFileSync(target, `${padding}${oldLine}\nprivate token ${secret}\n`);
      const options = {
        definitions: executor.getSchemas({ sessionId: session.id }),
        executor: executor.executeTool.bind(executor),
        sessionId: session.id, turnId: turn.id, turnCallId: 'call_fixture',
        workspaceRoot: fixture.workspaceDir, spillDir: fixture.dataDir,
        knownSecrets: [secret], maxOutputChars: 16_000,
        turnSignal: new AbortController().signal,
        state: {
          currentStepIndex: 0, fatalToolError: null,
          recordedToolCallIds: new Set<string>(), toolAbortController: new AbortController(),
        },
      };
      const call = (toolName: string, rawInput: unknown) => executeBoundedToolCall({
        toolName, rawInput, toolCallId: `call_${toolName}`, options,
      });
      const read = await call('read_file', { path: 'guide.md' });
      expect(read.output, JSON.stringify(read.output).slice(0, 600)).not.toMatchObject({ ok: false });
      let historyName = 'read_file';
      let history = (read.output as { content?: string }).content;
      if (spill) {
        const { spillId } = read.output as { spillId?: string };
        expect(spillId).toBeTruthy();
        historyName = 'read_tool_output';
        const recovered = await call(historyName, { spillId, query: 'Workspace file' });
        const { lines } = recovered.output as { lines: Array<{ text: string; after?: string }> };
        expect(lines).toHaveLength(1);
        history = `${lines[0]?.text}\n${lines[0]?.after}`;
      }
      expect(history).toContain('private token [REDACTED]');
      const messages = buildOpenAIInitialMessages([{ role: 'tool', toolName: historyName, content: history ?? '' }], fixture.workspaceDir, [secret]);
      const replay = String(messages[0]?.content);
      expect(replay.includes(secret)).toBe(false);
      const oldText = replay.split('\n').find(line => line.startsWith('Workspace file '));
      expect(oldText).toBe(oldLine);
      const edit = await call('edit_file', { path: 'guide.md', oldText, newText: 'Workspace file updated' });
      expect(edit.output).toMatchObject({ ok: true });
      expect(fs.readFileSync(target, 'utf8')).toBe(`${padding}Workspace file updated\nprivate token ${secret}\n`);
    } finally {
      mockedHome.mockRestore();
      storage.close();
      fixture.cleanup();
    }
  });

  it('工作区位于 %USERPROFILE% 下时，preserveWorkspacePaths 完整保留工作区路径且仍脱敏私钥路径与密钥', () => {
    const home = os.homedir();
    const workspaceRoot = path.join(home, 'projects', 'p30-demo-repo');
    const wsFile = path.join(workspaceRoot, 'src', 'index.ts');
    const wsForward = wsFile.replace(/\\/g, '/');
    const siblingDir = path.join(home, 'projects', 'p30-demo-repo-other', 'leak.txt');
    const sshKeyPath = path.join(home, '.ssh', 'id_rsa');
    const spacedSibling = `${workspaceRoot} copy${path.sep}private.txt`;
    const outsideViaParent = `${workspaceRoot}${path.sep}..${path.sep}private.txt`;
    const secret = 'sk-test-secret-token-9876543210abcdef';
    const raw = `file=${wsFile}\nforward=${wsForward}\nsibling=${siblingDir}\nkey=${sshKeyPath}\ntoken=${secret}\nspaced="${spacedSibling}"\nparent="${outsideViaParent}"`;

    const preserved = sanitizeOutboundText(raw, {
      workspaceRoot,
      knownSecrets: [secret],
      preserveWorkspacePaths: true,
    });
    expect(preserved).toContain(`file=${wsFile}`);
    expect(preserved).toContain(`forward=${wsForward}`);
    expect(preserved).not.toContain(secret);
    expect(preserved).not.toContain(sshKeyPath);
    // 兄弟目录不能被错误当成当前工作区放行
    expect(preserved).not.toContain(siblingDir);
    expect(preserved).not.toContain(spacedSibling);
    expect(preserved).not.toContain(outsideViaParent);

    // 对照前提校准：关闭 preserveWorkspacePaths（如 run_command）时，工作区路径确实被脱敏
    const masked = sanitizeOutboundText(raw, {
      workspaceRoot,
      knownSecrets: [secret],
      preserveWorkspacePaths: false,
    });
    expect(masked).not.toContain(wsFile);
    expect(masked).not.toContain(secret);
  });

  it('真入口 executeSingleToolCall / trySpill(>24KB) / 四大协议 message-mappers 均对 read_file/search_code 保留工作区路径', async () => {
    expect(shouldPreserveWorkspacePaths('read_file')).toBe(true);
    expect(shouldPreserveWorkspacePaths('search_code')).toBe(true);
    expect(shouldPreserveWorkspacePaths('read_tool_output')).toBe(true);
    expect(shouldPreserveWorkspacePaths('run_command')).toBe(false);

    const home = os.homedir();
    const workspaceRoot = path.join(home, 'p30-1b-ws-check');
    const targetPath = path.join(workspaceRoot, 'docs', 'guide.md');
    const outsidePath = path.join(home, '.aws', 'credentials');
    const secret = 'sk-live-secret-abcdef1234567890';
    const spillDir = makeTempDir('jsll-p30-1b-spill-');

    // 1. 直接 executeBoundedToolCall 读回 read_file
    const toolResult = await executeBoundedToolCall({
      toolName: 'read_file',
      toolCallId: 'call_read_1',
      rawInput: { path: 'docs/guide.md' },
      options: {
        definitions: [{
          name: 'read_file',
          description: 'read',
          supported: true,
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        }],
        executor: async () => ({
          path: targetPath,
          content: `See ${targetPath} and never leak ${outsidePath} or ${secret}`,
        }),
        sessionId: 's1',
        turnId: 't1',
        turnCallId: 'c1',
        workspaceRoot,
        knownSecrets: [secret],
        maxOutputChars: 16_000,
        turnSignal: new AbortController().signal,
        state: {
          currentStepIndex: 0,
          recordedToolCallIds: new Set<string>(),
          fatalToolError: null,
          toolAbortController: new AbortController(),
        },
      },
    });
    const outputRec = toolResult.output as { path: string; content: string };
    expect(outputRec.path).toBe(targetPath);
    expect(outputRec.content).toContain(targetPath);
    expect(outputRec.content).not.toContain(outsidePath);
    expect(outputRec.content).not.toContain(secret);

    // 2. 超过 24KB 触发 trySpill 外置到磁盘：外置文件内容对 read_file 仍保留工作区路径且脱敏密钥
    const bigBody = `HEAD ${targetPath}\n${'x'.repeat(TOOL_SPILL_THRESHOLD + 512)}\nOUTSIDE ${outsidePath}\nSECRET ${secret}`;
    const spilled = boundToolOutput(
      { content: bigBody, apiKey: 'opaque-fixture-value' },
      16_000,
      [secret],
      { storageDir: spillDir, sessionId: 's1', workspaceRoot, toolName: 'read_file' },
    ) as { spillId?: string; preview?: string };
    expect(spilled.spillId).toBeTruthy();
    const persisted = fs.readFileSync(
      path.join(spillDir, 'tool-outputs', 's1', `${spilled.spillId}.txt`),
      'utf8',
    );
    expect(persisted).toContain(targetPath);
    expect(persisted).not.toContain(outsidePath);
    expect(persisted).not.toContain(secret);
    expect(persisted).toContain('"apiKey": "[REDACTED]"');
    const tail = readSpilledToolOutput(spillDir, 's1', { spillId: spilled.spillId, query: 'OUTSIDE' });
    expect(tail.lines).toHaveLength(1);
    expect(tail.lines[0]?.text).toMatch(/^OUTSIDE /);

    // 2.5 已 JSON.stringify 的历史工具输出字符串里，双反斜杠工作区路径也必须原样保留、不被 <USER_HOME> 误伤
    const serializedToolHistory = JSON.stringify({ path: targetPath, outside: outsidePath, secret });
    const sanitizedHistoryJson = sanitizeOutboundText(serializedToolHistory, {
      workspaceRoot,
      knownSecrets: [secret],
      preserveWorkspacePaths: true,
    });
    const parsedHistory = JSON.parse(sanitizedHistoryJson) as { path: string; outside: string; secret: string };
    expect(parsedHistory.path).toBe(targetPath);
    expect(parsedHistory.outside).not.toContain(outsidePath);
    expect(parsedHistory.secret).not.toContain(secret);

    // 3. 四大协议历史工具消息映射器全部保留 read_file 路径，同时继续脱敏 run_command 路径与密钥
    const messages = [
      {
        role: 'tool' as const,
        toolName: 'read_file',
        content: `read_file=${targetPath} outside=${outsidePath} secret=${secret}`,
      },
      {
        role: 'tool' as const,
        toolName: 'run_command',
        content: `cmd_path=${targetPath}`,
      },
    ];
    const openai = buildOpenAIInitialMessages(messages, workspaceRoot, [secret]);
    const gemini = buildGeminiInitialMessages(messages, workspaceRoot, [secret]);
    const responses = buildResponsesInitialInput(messages, workspaceRoot, [secret]);
    const anthropic = buildAnthropicInitialMessages(messages, workspaceRoot, [secret]);

    const readOutputs = [
      String(openai[0]?.content),
      String(gemini.contents[0]?.parts[0]?.text),
      String(responses.input[0] && 'content' in responses.input[0] ? responses.input[0].content : ''),
      String(anthropic.messages[0]?.content),
    ];
    for (const rendered of readOutputs) {
      expect(rendered).toContain(`read_file=${targetPath}`);
      expect(rendered).not.toContain(outsidePath);
      expect(rendered).not.toContain(secret);
    }
    expect(String(openai[1]?.content)).not.toContain(targetPath);
    expect(String(gemini.contents[1]?.parts[0]?.text)).not.toContain(targetPath);
  });
});

describe('P30-1B: GenUI 教学、插件超时护栏、Shell 路径与 Schema（3.0-R8-5 / 3.0-SWM-9）', () => {
  it('GENUI_TEACHING_TEXT 补齐高频字段速查且保持紧凑行数', () => {
    for (const token of ['items:', 'spark', 'size":"hero', 'justify', 'wrap', 'eyebrow', 'accent', 'flat', 'mono', '2–12']) {
      expect(GENUI_TEACHING_TEXT).toContain(token);
    }
    expect(GENUI_TEACHING_TEXT.split('\n').length).toBeLessThanOrEqual(48);
  });

  it('PluginManager.invoke 在插件挂起时按超时中止并触发取消信号', async () => {
    const root = makeTempDir('jsll-p30-1b-plugin-');
    const pluginDir = path.join(root, 'hang-cap');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'hang-cap',
        name: 'Hang Fixture',
        version: '1.0.0',
        description: 'timeout test',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.mjs'),
      'export let lastAborted = false;\nexport function stall(_args, ctx) { return new Promise((_r, reject) => { ctx?.signal?.addEventListener("abort", () => { lastAborted = true; reject(ctx.signal.reason); }); }); }\nexport function wasAborted() { return lastAborted; }\n',
      'utf8',
    );
    const state = new Map<string, unknown>();
    const enabled = new Map<string, boolean>();
    const manager = new PluginManager({
      pluginsDirs: [root],
      appVersion: '1.0.0',
      readEnabled: (id) => enabled.get(id),
      writeEnabled: (id, value) => { enabled.set(id, value); },
      readState: (k) => state.get(k),
      writeState: (k, v) => { state.set(k, v); },
    });
    const scanned = manager.scanAndLoadSync();
    const hangItem = scanned.find((p) => p.manifest.id === 'hang-cap');
    expect(hangItem?.contentSha256).toBeTruthy();
    await manager.setTrust('hang-cap', hangItem!.contentSha256!, true);
    await manager.setEnabled('hang-cap', true);
    await expect(manager.invoke('hang-cap', 'stall', {}, { timeoutMs: 80 })).rejects.toThrow(/超时/);
    expect(await manager.invoke('hang-cap', 'wasAborted')).toBe(true);
  });

  it('sameShellPath 在 Windows 忽略大小写与斜杠差异，在 POSIX 严格区分大小写', () => {
    expect(sameShellPath('C:/DemoRepo-Work', 'c:\\demorepo-work\\', 'win32')).toBe(true);
    expect(sameShellPath('F:\\', 'f:/', 'win32')).toBe(true);
    expect(sameShellPath('F:/Alpha', 'F:/Beta', 'win32')).toBe(false);
    expect(sameShellPath('/tmp/Workspace', '/tmp/workspace', 'linux')).toBe(false);
    expect(sameShellPath('/tmp/Workspace/', '/tmp/Workspace', 'linux')).toBe(true);
  });

  it('宿主 schema 接受含 allowTunFakeIp 的 proxy 配置并拒绝非法字段', () => {
    const parsed = appSettingsPatchSchema.safeParse({
      proxy: { mode: 'system', directCnModels: true, allowTunFakeIp: true, proxyBypassRules: 'localhost' },
    });
    expect(parsed.success).toBe(true);
    const bad = appSettingsPatchSchema.safeParse({
      proxy: { mode: 'system', allowTunFakeIp: 'yes' },
    });
    expect(bad.success).toBe(false);
  });
});
