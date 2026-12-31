import { createIpcTestHarness, sqliteModule } from './ipc-test-harness.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { VaultService } from '../../src/host/vault-service.js';
type SafeStorageLike = ConstructorParameters<typeof VaultService>[1];
import { VaultRequestCoordinator } from '../../src/host/vault-requests.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/generic-provider.js';
import { redactSecrets } from '../../src/core/provider/config.js';
import { MemoryExtractor } from '../../src/core/memory/memory-extractor.js';
import { createRuntimeDiagnostics } from '../../src/main/runtime-diagnostics.js';
import { redactCrashText } from '../../src/main/crash-log-writer.js';
import type { BrowserPageSummary } from '../../src/shared/browser.js';
import type { StoragePort } from '../../src/core/ports.js';
import { InMemoryCredentialPort, createTestNetworkAuthorizer } from '../provider/sse-fixtures.js';

const temps: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeSafeStorage(available = true): SafeStorageLike {
  const key = Buffer.from('JSLL_SYNTHETIC_WRAP:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.concat([key, Buffer.from(plain, 'utf8')]),
    decryptString: (cipher) => {
      if (!cipher.subarray(0, key.length).equals(key)) throw new Error('bad cipher');
      return cipher.subarray(key.length).toString('utf8');
    },
  };
}

function makeVaultFixture(options?: {
  encryptionAvailable?: boolean;
  driverPrompt?: Parameters<VaultService['addViaPrompt']>[0]['prompt'];
}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p20-b5-'));
  temps.push(baseDir);
  const storageDir = path.join(baseDir, 'storage');
  const spillDir = path.join(storageDir, 'spill');
  fs.mkdirSync(spillDir, { recursive: true });
  let nowMs = Date.parse('2026-12-23T05:00:00.000Z');
  const sessions = new Map<string, {
    id: string;
    projectId: string | null;
    kind: 'main' | 'side';
    permissionMode: 'full' | 'readOnly';
    workMode: 'chat' | 'plan';
    archivedAt: string | null;
    deletedAt: string | null;
    workspaceRoot: string;
  }>();
  const addSession = (id: string, projectId: string | null, overrides?: Partial<{ kind: 'main' | 'side'; permissionMode: 'full' | 'readOnly'; workMode: 'chat' | 'plan' }>) => {
    const rec = {
      id, projectId,
      kind: overrides?.kind ?? 'main',
      permissionMode: overrides?.permissionMode ?? 'full',
      workMode: overrides?.workMode ?? 'chat',
      archivedAt: null, deletedAt: null,
      workspaceRoot: baseDir,
    };
    sessions.set(id, rec);
    return rec;
  };
  addSession('sess_a', 'proj_1');
  addSession('sess_b', 'proj_2');

  const events: Array<{ type: string; sessionId: string; payload: unknown }> = [];
  const messages: Array<{ id: string; sessionId: string; turnId: string; role: string; content: string; toolName?: string }> = [];
  const journals: Array<Record<string, unknown>> = [];
  const memoryEntries: Array<Record<string, unknown>> = [];

  const vault = new VaultService(
    path.join(baseDir, 'credentials'),
    createFakeSafeStorage(options?.encryptionAvailable ?? true),
    () => nowMs,
    () => true,
    undefined,
    (id) => {
      const s = sessions.get(id);
      return Boolean(s && !s.archivedAt && !s.deletedAt && s.kind === 'main');
    },
  );

  let page: BrowserPageSummary = {
    pageId: 'page_1', paneId: 'pane_1',
    url: 'https://app.example.test/login', title: 'Login', faviconUrl: null,
    active: true, loading: false, error: null, takenOver: false,
    canGoBack: false, canGoForward: false, ephemeral: false, vaultHandover: null,
    viewport: null, takeoverStartedAt: null, takeoverBlockedCount: 0,
  } as unknown as BrowserPageSummary;
  let pageSessionId = 'sess_a';
  let documentId = 'doc_1';
  const fillCalls: Array<{ pageId: string; expectedOrigin: string; secret: { username: string; password: string } }> = [];
  const browser = {
    available: true,
    getPage: (pageId: string) => (page.pageId === pageId ? page : null),
    getActivePage: () => page,
    getPageSessionId: (pageId: string) => (page.pageId === pageId ? pageSessionId : null),
    getPageDocumentId: (pageId: string) => (page.pageId === pageId ? documentId : null),
    createEphemeralPage: vi.fn(async ({ url, sessionId }: { url: string; sessionId: string }) => {
      pageSessionId = sessionId;
      page = { ...page, pageId: 'page_tmp', url, ephemeral: true };
      documentId = 'doc_tmp';
      return page;
    }),
    markVaultHandover: vi.fn(),
    fillVaultCredential: vi.fn(async (input: { pageId: string; expectedOrigin: string; secret: { username: string; password: string } }) => {
      fillCalls.push({ pageId: input.pageId, expectedOrigin: input.expectedOrigin, secret: input.secret });
      return { ok: true, filledUsername: true, filledPassword: true, submitted: false, handedOver: true, outcome: 'filled' as const };
    }),
  };

  const driver = {
    isAvailable: () => true,
    prompt: options?.driverPrompt ?? vi.fn(async () => ({ status: 'cancelled' as const })),
  };
  const hooks: unknown[] = [];
  const desktopSink = vi.fn();
  const coordinator = new VaultRequestCoordinator({
    desktop: {
      isEnabled: () => true, isHardBlockedAppOrigin: () => false,
      resolveVaultTarget: async hwnd => ({ hwnd, processName: 'Editor', origin: 'app://editor', pid: 7, title: 'Login',
        bounds: { x: 0, y: 0, width: 200, height: 100 }, isMinimized: false }),
      fillVaultSecret: async ({ secret }) => {
        desktopSink(secret);
        return { ok: true, status: 'filled', submitted: false, filledUsername: true, filledPassword: true, handedOver: true };
      },
    },
    vault, driver,
    browser: () => browser as unknown as ReturnType<ConstructorParameters<typeof VaultRequestCoordinator>[0]['browser']>,
    storage: { getSession: (id) => (sessions.get(id) ?? null) as never },
    emitEvent: (ev) => { events.push({ type: ev.type, sessionId: ev.sessionId, payload: ev.payload }); },
    resolveSessionWindowId: () => 'main',
    promptOptions: () => ({ locale: 'zh-CN' }),
    clock: () => nowMs,
  });

  const executor = createToolExecutor({
    spillDir,
    service: {
      storage: {
        getSession: (id: string) => sessions.get(id) ?? null,
        getTurn: () => null,
        listTodos: () => [],
        getSessionGoal: () => null,
      },
    },
    browser: { available: true },
    gate: { getPathPolicy: () => undefined },
    vault: coordinator,
    desktopAutomation: { isEnabled: () => true },
    hookEngine: { trigger: async (req: unknown) => { hooks.push(req); return {}; } },
  } as unknown as Parameters<typeof createToolExecutor>[0]);

  return {
    baseDir, storageDir, spillDir, vault, coordinator, executor, driver, browser,
    hooks, desktopSink, sessions, events, messages, journals, memoryEntries, fillCalls,
    setPage: (patch: Partial<BrowserPageSummary>) => { page = { ...page, ...patch }; },
    setDoc: (doc: string) => { documentId = doc; },
    advanceMs: (ms: number) => { nowMs += ms; },
    addSession,
  };
}

describe('计划20 第五批：跨出口零泄露全链路与场景矩阵', () => {
  test('全链路回环模型请求、主循环、记忆复盘、梦境、压缩、诊断与 inspect_app 均零泄露含空格合成凭证', async () => {
    const userSecret = '  syn_user@example.test  ';
    const passSecret = '  S3cr3t!Pass#2026  ';
    const desktopUser = 'desktop-user-synthetic';
    const desktopPass = 'desktop-password-synthetic';
    const needles = [desktopUser, desktopPass, userSecret, userSecret.trim(), passSecret, passSecret.trim()];

    // 前提校准：redactSecrets 对目标秘密确实生效
    expect(redactSecrets(`raw ${userSecret} ${passSecret}`, [userSecret, passSecret])).not.toContain(passSecret.trim());

    const capturedBodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        capturedBodies.push(body);
        const parsed = JSON.parse(body) as { stream?: boolean; model?: string };
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({
            id: 'c1', object: 'chat.completion.chunk', model: parsed.model ?? 'm',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'r1', object: 'chat.completion', model: parsed.model ?? 'm',
            choices: [{ index: 0, message: { role: 'assistant', content: 'NO_ENTRY' }, finish_reason: 'stop' }],
          }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as { port: number }).port;

    const h = makeVaultFixture();
    const ctx = { sessionId: 'sess_a', turnId: 'turn_1', callId: 'call_1' };
    const entryId = h.vault.save('https://app.example.test', { username: userSecret, password: passSecret });

    // 1. vault_list -> vault_request_credential -> approve -> browser_fill_secret
    const listOut = await h.executor.executeTool('vault_list', { pageId: 'page_1' }, ctx);
    const reqPromise = h.executor.executeTool('vault_request_credential', { pageId: 'page_1', action: 'fill' }, ctx);
    await vi.waitFor(() => expect(h.coordinator.listPendingRequests('sess_a')).toHaveLength(1));
    const [pending] = h.coordinator.listPendingRequests('sess_a');
    const resp = await h.coordinator.respondRequest({ requestId: pending.id, sessionId: 'sess_a', mode: 'select', entryId }, 'main');
    expect(resp).toMatchObject({ status: 'approved', settled: true });
    const reqOut = await reqPromise as { ok: boolean; ref: string };
    expect(reqOut.ok).toBe(true);
    const fillOut = await h.executor.executeTool('browser_fill_secret', { ref: reqOut.ref, pageId: 'page_1', action: 'fill' }, ctx);
    expect(fillOut).toMatchObject({ ok: true, status: 'filled' });
    // 验证网页实际拿到了原样（含首尾空格）凭证
    expect(h.fillCalls[0]?.secret).toEqual({ username: userSecret, password: passSecret });

    const appId = h.vault.save('app://editor', { username: desktopUser, password: desktopPass });
    h.vault.updateEntryMeta(appId, { policy: 'autofill' });
    const hwnd = '0x10';
    const desktopRequest = await h.executor.executeTool('vault_request_credential', { hwnd, action: 'fill' }, ctx) as { ref: string };
    const desktopResult = await h.executor.executeTool('desktop_fill_secret', {
      ref: desktopRequest.ref, hwnd, usernameNodeId: 'u', passwordNodeId: 'p',
    }, ctx);
    expect(desktopResult).toMatchObject({ ok: true, submitted: false });
    expect(h.desktopSink).toHaveBeenCalledWith({ username: desktopUser, password: desktopPass });
    const hooksText = JSON.stringify(h.hooks);
    expect(hooksText).toContain('desktop_fill_secret');
    expect(hooksText).toContain(hwnd);
    expect(hooksText).not.toContain('passwordNodeId');
    expect(hooksText).not.toContain(desktopRequest.ref);
    const ipc = createIpcTestHarness();
    let sqliteRows: string;
    try {
      const { layout, service, storage } = ipc.runtime;
      const sessionId = service.createSession({ workspaceRoot: layout.defaultWorkspaceDir }).id;
      const turn = storage.createTurn({ id: 'desktop-turn', sessionId, providerId: 'isolated', modelId: 'test' });
      storage.upsertMessage({ id: 'desktop-result', sessionId, turnId: turn.id, role: 'tool',
        content: JSON.stringify(desktopResult), status: 'completed' });
      const db = new sqliteModule.DatabaseSync(path.join(layout.storageDir, 'jiushililu.db'), { readOnly: true });
      try {
        sqliteRows = JSON.stringify(db.prepare('SELECT * FROM messages WHERE session_id = ?').all(sessionId));
        expect(sqliteRows).toContain('filled');
      } finally { db.close(); }
    } finally { await ipc.cleanupAsync(); }

    // 2. 连真实回环模型：streamTurn + completeOnceDetailed (reflect / dream / compact)
    const creds = new InMemoryCredentialPort();
    await creds.setKey('loopback', 'local-key');
    const provider = createGenericMultiProtocolProvider({
      storage: {
        getProviderConfig: () => ({
          id: 'loopback', name: 'Loopback', protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${port}/v1`, defaultModelId: 'fake-model',
          updatedAt: '', customHeaders: {}, modelOptions: {},
        }),
        getSession: () => ({ permissionMode: 'full' }),
      } as unknown as StoragePort,
      credentials: creds,
      authorizeNetwork: createTestNetworkAuthorizer(),
    });
    provider.setSessionSecretsProvider((id?: string) => (id ? h.vault.getSessionSecrets(id) : h.vault.getAllSessionSecrets()));

    const chunks = [];
    for await (const chunk of provider.streamTurn({
      providerId: 'loopback', modelId: 'fake-model', sessionId: 'sess_a', turnId: 'turn_2', callId: 'call_2',
      workspaceRoot: h.baseDir, maxOutputTokens: 64,
      messages: [
        { role: 'user', content: `${desktopUser} ${desktopPass} 帮我确认账号 ${userSecret} 和密码 ${passSecret}` },
        { role: 'assistant', content: [
          { type: 'text', text: `记录 ${userSecret.trim()} / ${passSecret.trim()}` },
          { type: 'image', mimeType: 'image/png', dataBase64: 'YQ==' },
        ] },
      ],
    }, new AbortController().signal)) chunks.push(chunk);
    expect(chunks.at(-1)?.type).toBe('finish');
    expect(capturedBodies[0]).toContain('YQ==');

    for (const [op, sid] of [
      ['memory_reflect', 'sess_a'],
      ['memory_dream', null],
      ['compact_summary', 'sess_a'],
    ] as const) {
      await provider.completeOnceDetailed({
        providerId: 'loopback', modelId: 'fake-model', sessionId: sid, operation: op,
        system: `系统含有 ${userSecret}`, prompt: `摘要含有 ${passSecret}`,
        maxOutputTokens: 64, timeoutMs: 5000, signal: new AbortController().signal,
      });
    }

    // 3. MemoryExtractor 使用真实 provider.completeOnceDetailed
    const extractor = new MemoryExtractor({
      storage: {
        getSession: () => h.sessions.get('sess_a') as never,
        listMessages: () => [{ id: 'm1', sessionId: 'sess_a', turnId: 'turn_2', role: 'user', content: `记住 ${passSecret}` } as never],
        listAllActiveUserProfiles: () => [],
        listAllMemoryEntries: () => [],
        saveUserProfileRecord: (x) => x as never,
        saveMemoryEntryRecord: (x) => { h.memoryEntries.push(x as unknown as Record<string, unknown>); return x as never; },
        appendMemoryJournal: (x) => { h.journals.push(x as unknown as Record<string, unknown>); return x; },
        updateMemoryConfig: () => ({}),
      },
      clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
      completeOnceDetailed: (r) => provider.completeOnceDetailed(r),
      isNetworkPreAuthorized: () => true,
      resolveModel: () => ({ providerId: 'loopback', modelId: 'fake-model' }),
      getRevocationEpoch: () => 0,
      isRevokedForWrite: () => false,
    });
    await extractor.reflectOnTurn({ session: h.sessions.get('sess_a') as never, turnId: 'turn_2', manual: true });

    // 4. 诊断日志 + inspect_app
    const diagLines: string[] = [];
    const diag = createRuntimeDiagnostics({
      enabled: true,
      append: async (line) => { diagLines.push(line); },
      redact: (text) => redactCrashText(redactSecrets(text, h.vault.getAllSessionSecrets())),
    });
    const fakeOrigin = { mode: 'file' as const, rendererHtmlPath: 'F:/app/index.html' };
    const fakeFrame = { url: 'file:///F:/app/index.html' };
    const diagMsg = diag.captureRendererError(
      { mainFrame: fakeFrame, getURL: () => fakeFrame.url, isDestroyed: () => false } as never,
      { level: 'error', message: `render crash ${desktopUser} ${desktopPass} ${userSecret} ${passSecret}`, frame: fakeFrame as never },
      fakeOrigin,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const inspectOut = await h.executor.executeTool('inspect_app', { section: 'all' }, ctx);

    // 前提校准：回环服务确实收到了 5 次 HTTP 请求（stream + reflect + dream + compact + extractor）
    expect(capturedBodies).toHaveLength(5);
    expect(diagMsg).toContain('[REDACTED]');

    // 全出口扫描
    const vaultIndexPath = path.join(h.baseDir, 'credentials', 'vault', 'index.json');
    const vaultIndexText = fs.existsSync(vaultIndexPath) ? fs.readFileSync(vaultIndexPath, 'utf8') : '';
    expect(vaultIndexText).toContain('app://editor');
    const exits: Array<[string, string]> = [
      ['desktop', JSON.stringify([desktopRequest, desktopResult])],
      ['hooks', JSON.stringify(h.hooks)],
      ['sqlite', sqliteRows],
      ...capturedBodies.map((b, i): [string, string] => [`http_body_${i}`, b]),
      ['vault_list', JSON.stringify(listOut)],
      ['vault_request', JSON.stringify(reqOut)],
      ['browser_fill_secret', JSON.stringify(fillOut)],
      ['run_events', JSON.stringify(h.events)],
      ['memory_entries', JSON.stringify(h.memoryEntries)],
      ['memory_journal', JSON.stringify(h.journals)],
      ['diagnostics', diagLines.join('\n') + (diagMsg ?? '')],
      ['inspect_app', JSON.stringify(inspectOut)],
      ['vault_index', vaultIndexText],
    ];
    for (const [label, content] of exits) {
      for (const needle of needles) {
        expect(content, `${label} 不得包含合成凭证原文`).not.toContain(needle);
      }
    }
    const spillFiles = fs.existsSync(h.spillDir) ? fs.readdirSync(h.spillDir) : [];
    for (const file of spillFiles) {
      const content = fs.readFileSync(path.join(h.spillDir, file), 'utf8');
      for (const needle of needles) expect(content, `spill/${file}`).not.toContain(needle);
    }
  });

  test('相似域名、共享后缀与不同端口严格按精确 HTTPS 来源隔离', async () => {
    const h = makeVaultFixture();
    h.vault.save('https://app.example.test', { username: 'u_app', password: 'p_app' });
    h.vault.save('https://alice.github.io', { username: 'u_alice', password: 'p_alice' });
    h.vault.save('https://a.pages.dev', { username: 'u_a', password: 'p_a' });
    const ctx = { sessionId: 'sess_a', turnId: 't', callId: 'c' };
    for (const origin of [
      'https://evil-app.example.test',
      'https://app.example.test.evil.test',
      'https://app.example.test:8443',
      'https://bob.github.io',
      'https://b.pages.dev',
    ]) {
      const res = await h.executor.executeTool('vault_list', { origin }, ctx) as { ok: boolean; count: number };
      expect(res).toMatchObject({ ok: true, count: 0 });
    }
    expect(await h.executor.executeTool('vault_list', { origin: 'https://app.example.test' }, ctx)).toMatchObject({ ok: true, count: 1 });
    expect(h.fillCalls).toHaveLength(0);
  });

  test('跨项目共享凭证库但隔离会话授权与秘密；撤销单会话不影响另一会话', async () => {
    const h = makeVaultFixture();
    h.addSession('sess_c', 'proj_3');
    const idA = h.vault.save('https://app.example.test', { username: 'u1', password: 'p1' });
    const idB = h.vault.save('https://app.example.test', { username: 'u2', password: 'p2' });
    const scopeA = { sessionId: 'sess_a', windowId: 'main', pageId: 'page_1', documentId: 'doc_1', origin: 'https://app.example.test', targetId: 'login_form', action: 'fill' as const };
    const scopeB = { ...scopeA, sessionId: 'sess_b', pageId: 'page_2', documentId: 'doc_2' };
    const scopeC = { ...scopeA, sessionId: 'sess_c', pageId: 'page_3', documentId: 'doc_3' };
    h.vault.consume(h.vault.approve(h.vault.request(scopeA), idA), scopeA, () => undefined);
    h.vault.consume(h.vault.approve(h.vault.request(scopeB), idB), scopeB, () => undefined);
    h.vault.consume(h.vault.approve(h.vault.request(scopeC), idA), scopeC, () => undefined);
    expect(h.vault.getSessionSecrets('sess_a')).toEqual(['u1', 'p1']);
    expect(h.vault.getSessionSecrets('sess_b')).toEqual(['u2', 'p2']);
    expect(h.vault.getSessionSecrets('sess_c')).toEqual(['u1', 'p1']);
    expect(h.vault.getAllSessionSecrets()).toEqual(['u1', 'p1', 'u2', 'p2']);
    h.vault.revokeSession('sess_a');
    expect(h.vault.getSessionSecrets('sess_a')).toEqual([]);
    expect(h.vault.getSessionSecrets('sess_b')).toEqual(['u2', 'p2']);
    expect(h.vault.getSessionSecrets('sess_c')).toEqual(['u1', 'p1']);
    expect([...h.vault.getAllSessionSecrets()].sort()).toEqual(['p1', 'p2', 'u1', 'u2']);
    h.vault.revokeSession('sess_b');
    expect(h.vault.getAllSessionSecrets()).toEqual(['u1', 'p1']);
    h.vault.revokeSession('sess_c');
    expect(h.vault.getAllSessionSecrets()).toEqual([]);
  });

  test.each(['revokeAll', 'dispose'] as const)('%s 清空全部活跃会话秘密', (method) => {
    const h = makeVaultFixture();
    const id = h.vault.save('https://app.example.test', { username: 'u1', password: 'p1' });
    const scope = { sessionId: 'sess_a', windowId: 'main', pageId: 'page_1', documentId: 'doc_1', origin: 'https://app.example.test', targetId: 'login_form', action: 'fill' as const };
    h.vault.consume(h.vault.approve(h.vault.request(scope), id), scope, () => undefined);
    expect(h.vault.getAllSessionSecrets()).toEqual(['u1', 'p1']);
    h.vault[method]();
    expect(h.vault.getSessionSecrets('sess_a')).toEqual([]);
    expect(h.vault.getAllSessionSecrets()).toEqual([]);
  });

  test('多账号强制弹卡、排斥 manual_only、页面跳转与旧 documentId 拒绝且不填写', async () => {
    const h = makeVaultFixture();
    const id1 = h.vault.save('https://app.example.test', { username: 'u1', password: 'p1' });
    h.vault.updateEntryMeta(id1, { policy: 'autofill' });
    const id2 = h.vault.save('https://app.example.test', { username: 'u2', password: 'p2' });
    h.vault.updateEntryMeta(id2, { policy: 'autofill' });
    const idManual = h.vault.save('https://app.example.test', { username: 'u3', password: 'p3' });
    h.vault.updateEntryMeta(idManual, { policy: 'manual_only' });
    const ctx = { sessionId: 'sess_a', turnId: 't', callId: 'c' };
    const reqPromise = h.executor.executeTool('vault_request_credential', { pageId: 'page_1', action: 'fill' }, ctx);
    await vi.waitFor(() => expect(h.coordinator.listPendingRequests('sess_a')).toHaveLength(1));
    const [pending] = h.coordinator.listPendingRequests('sess_a');
    expect(pending.accounts.map((a) => a.id).sort()).toEqual([id1, id2].sort());
    // 页面导航后旧请求被撤销，不能再批准
    h.coordinator.cancelByPage('page_1', 'page_navigated');
    expect(await reqPromise).toMatchObject({ ok: false, status: 'denied', reason: 'page_navigated' });
    // 旧 documentId 拒绝填写
    const ref = h.vault.approve(h.vault.request({
      sessionId: 'sess_a', windowId: 'main', pageId: 'page_1', documentId: 'doc_1',
      origin: 'https://app.example.test', targetId: 'login_form', action: 'fill',
    }), id1);
    h.setDoc('doc_2');
    expect(await h.coordinator.fillSecret({ ref, pageId: 'page_1', documentId: 'doc_1', action: 'fill' }, ctx)).toMatchObject({ ok: false });
    expect(h.fillCalls).toHaveLength(0);
  });

  test('加密不可用拒存、替换失败保旧密文、重放已核销引用与并发双击被拦截', async () => {
    const offline = makeVaultFixture({ encryptionAvailable: false });
    expect(() => offline.vault.save('https://app.example.test', { username: 'u', password: 'p' })).toThrow();

    const h = makeVaultFixture({ driverPrompt: async () => ({ status: 'failed' }) });
    const id = h.vault.save('https://app.example.test', { username: 'old_u', password: 'old_p' });
    expect(await h.vault.replaceViaPrompt(h.driver, id)).toEqual({ status: 'failed' });
    const checkScope = { sessionId: 'sess_a', windowId: 'main', pageId: 'page_1', documentId: 'doc_1', origin: 'https://app.example.test', targetId: 'login_form', action: 'fill' as const };
    const ref = h.vault.approve(h.vault.request(checkScope), id);
    let readSecret: { username: string; password: string } | undefined;
    h.vault.consume(ref, checkScope, (s) => { readSecret = s; });
    expect(readSecret).toEqual({ username: 'old_u', password: 'old_p' });
    // 重放已核销 ref 失败且不触发填表
    expect(() => h.vault.consume(ref, checkScope, () => undefined)).toThrow();
    expect(h.fillCalls).toHaveLength(0);

    // 并发双击 respondRequest 返回 busy
    const slow = makeVaultFixture({
      driverPrompt: async ({ signal }) => new Promise((resolve) => {
        signal?.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true });
      }),
    });
    const reqRun = slow.executor.executeTool('vault_request_credential', { pageId: 'page_1', action: 'fill' }, { sessionId: 'sess_a', turnId: 't', callId: 'c' });
    await vi.waitFor(() => expect(slow.coordinator.listPendingRequests('sess_a')).toHaveLength(1));
    const [pending] = slow.coordinator.listPendingRequests('sess_a');
    const first = slow.coordinator.respondRequest({ requestId: pending.id, sessionId: 'sess_a', mode: 'add' }, 'main');
    const second = await slow.coordinator.respondRequest({ requestId: pending.id, sessionId: 'sess_a', mode: 'add' }, 'main');
    expect(second).toEqual({ status: 'busy', settled: false });
    slow.coordinator.cancelAll('user_cancelled');
    expect(await first).toMatchObject({ settled: true });
    expect(await reqRun).toMatchObject({ ok: false, status: 'cancelled' });
  });
});
