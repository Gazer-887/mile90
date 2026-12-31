import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import { ExecutionGate } from '../../src/core/security/execution-gate.js';
import { evaluatePath } from '../../src/core/security/path-guard.js';
import { redactCredentialUrls, redactSensitiveText } from '../../src/core/security/redactor.js';
import { resolveCommandSandbox, resolveSandboxHelperPath } from '../../src/core/security/sandbox-backend.js';
import { isSmartReadonlyCommand } from '../../src/core/security/command-whitelist.js';
import { sanitizeInspectSnapshot } from '../../src/core/tools/inspect-tools.js';
import { createWebTools, isPublicAddress } from '../../src/core/tools/web-tools.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { buildPromotionDrafts, MemoryPromotionService } from '../../src/core/memory/memory-promotion.js';
import { MemoryEffectivenessStore } from '../../src/core/memory/ace-effectiveness.js';
import { systemClock } from '../../src/core/clock.js';
import { parseMcpServer } from '../../src/core/mcp/config.js';
import {
  PluginManager, PluginSigningStore, clearPreviewSnapshotsForTest, exportJsllPack, inspectJsllPack, installJsllPack,
} from '../../src/core/plugins/index.js';
import { encodeZip, parseZip } from '../../src/core/zip-codec.js';
import { getProviderPreset, validatePresetBase } from '../../src/shared/provider-presets.js';
import { AppUpdater } from '../../src/main/app-updater.js';
import { VaultService } from '../../src/host/vault-service.js';
import { buildProductCapabilitiesManifest } from '../../src/core/harness/product-manifest.js';
import {
  computeUpdateSignerKeyId, serializeUpdateManifestPayload, verifyUpdateManifest, type UpdateManifest,
} from '../../src/shared/update-manifest.js';

function retryCleanup(action: () => void): void {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      action();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '') || attempt >= 10) throw error;
      Atomics.wait(sleeper, 0, 0, 25);
    }
  }
}

function removeFixture(path: string): void {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    retryCleanup(() => fs.unlinkSync(path));
    return;
  }
  for (const name of fs.readdirSync(path)) removeFixture(join(path, name));
  retryCleanup(() => fs.rmdirSync(path));
}

function fixture() {
  const { rootDir, dataDir, workspaceDir } = createIsolatedTestContext('jsll-b6-sec-');
  let db: SqliteStorage | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      db?.close();
    } finally {
      db = undefined;
      removeFixture(rootDir);
    }
  };
  return {
    rootDir, dataDir, workspaceDir, dispose,
    get storage() {
      if (disposed) throw new Error('fixture already disposed');
      return db ??= new SqliteStorage({ dataDir, workspaceRoots: [workspaceDir], requireTestMarker: true });
    },
    [Symbol.dispose]: dispose,
  };
}

test('文本、连接串、升格草稿及嵌套检查快照保留业务内容并移除凭证', () => {
  using ctx = fixture();
  const jwt = ['eyJ' + 'a'.repeat(14), 'b'.repeat(17), 'c'.repeat(18)].join('.');
  const key = 'sk' + '-proj-' + 'fixture'.repeat(4);
  const env = 'synthetic-value-731';
  const text = ['部署说明', 'Bearer ' + jwt, key, 'API_KEY=' + env].join('\n');
  const urlPass = 'fixture-url-532';
  const dbPass = 'fixture-db-987';
  const urls = 'postgres://reader:' + urlPass + '@db.invalid/catalog Server=local;Password=' + dbPass + ';Database=demo';
  function verify(raw: string, clean: string, values: string[], marker: string) {
    expect(clean).toContain(marker);
    for (const value of values) {
      expect(raw).toContain(value);
      expect(clean).not.toContain(value);
    }
  }
  verify(text, redactSensitiveText(text).text, [jwt, key, env], '部署说明');
  verify(urls, redactCredentialUrls(urls), [urlPass, dbPass], 'db.invalid/catalog');
  const entry = ctx.storage.saveMemoryEntryRecord({
    scope: 'global', layer: 'negative', title: '部署检查', summary: '校准说明',
    body: text + '\n' + urls, touchedFiles: ['src/example.ts'],
  });
  const drafts = buildPromotionDrafts(entry);
  expect(drafts.map(d => d.kind).sort()).toEqual(['hook', 'rule', 'skill']);
  for (const draft of drafts) {
    verify(entry.body, JSON.stringify(draft), [jwt, key, env, urlPass, dbPass], '部署说明');
    expect(draft.body).toContain('Database=demo');
  }
  // 用一次性句柄代替系统加密后端，校验真实 Vault 文件和公开出口之间的数据隔离。
  const ciphertext = crypto.randomUUID();
  const sealed = new Map<string, string>();
  const vault = new VaultService(ctx.dataDir, {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      sealed.set(ciphertext, value);
      return Buffer.from(ciphertext);
    },
    decryptString(bytes) { return sealed.get(bytes.toString())!; },
  });
  const origin = 'https://example.invalid';
  const username = 'fixture-reader';
  try {
    const id = vault.save(origin, { username, password: dbPass });
    expect(fs.readFileSync(join(ctx.dataDir, 'vault', id + '.bin'), 'utf8')).toBe(ciphertext);
    expect(sealed.get(ciphertext)).toContain(dbPass);
    const list = vault.list();
    expect(list).toMatchObject([{ id, origin, maskedAccount: 'f•••r' }]);
    for (const value of [username, dbPass, ciphertext]) expect(JSON.stringify(list)).not.toContain(value);
  } finally {
    vault.dispose();
    sealed.clear();
  }
  const overlay = { available: true, ciphertext, username, password: dbPass };
  const capabilities = buildProductCapabilitiesManifest({ vault: overlay });
  expect(capabilities.vault).toEqual({ available: true });
  const snapshot = {
    appVersion: 'fixture', sessionId: 'session', capabilities,
    model: { providerId: null, modelId: null, contextWindowTokens: null, usedTokens: null, utilizationRatio: null },
    modes: { permissionMode: null, workMode: null }, tools: { enabled: [], disabled: [] },
    workspace: { workspaceRoot: null, extraRoots: [] }, team: null,
    backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
    vault: { credentials: { ciphertext }, password: dbPass, note: text, available: true },
  };
  const clean = sanitizeInspectSnapshot(snapshot);
  verify(JSON.stringify(snapshot), JSON.stringify(clean), [ciphertext, dbPass, jwt, env, key], '部署说明');
  expect(clean).toMatchObject({ vault: { available: true } });
  const vaultView = (clean as unknown as Record<string, unknown>).vault as Record<string, unknown>;
  expect(vaultView).not.toHaveProperty('password');
  expect(vaultView).not.toHaveProperty('credentials');
  expect(vaultView.note).toContain('部署说明');
  const stats = redactSensitiveText(text);
  expect(stats.redactedCount).toBeGreaterThanOrEqual(3);
  expect(stats.matchedPatterns.length).toBeGreaterThanOrEqual(3);
  expect(redactSensitiveText(text, { redactEnvAssignments: false }).text).toContain('API_KEY=' + env);
});

test('严格外部审批下，相似前缀和绝对路径不能直通，联接读写在审批前拒绝', async () => {
  using ctx = fixture();
  const { rootDir, workspaceDir, storage } = ctx;
  const outside = workspaceDir + '-evil';
  fs.mkdirSync(outside);
  const victim = join(outside, 'notes.txt');
  fs.writeFileSync(victim, 'original');
  fs.writeFileSync(join(workspaceDir, 'notes.txt'), 'local');
  const requests: string[] = [];
  const service = new SessionService({ storage, processId: 'audit', approvalPort: {
    async requestApproval(request) {
      requests.push(request.id);
      return { approvalId: request.id, actionDigest: request.action.actionDigest, sessionId: request.sessionId,
        decision: 'denied', decidedByProcessId: 'audit', reason: null, decidedAt: new Date().toISOString() };
    },
  } });
  const session = service.createSession({ title: '隔离', permissionMode: 'full', workspaceRoot: workspaceDir });
  const sessionId = session.id;
  const gate = new ExecutionGate({ service, policy: { strictExternalReadApproval: true } });
  let n = 0;
  // 独立审批被拒会结束所在轮次，下一次检查不能复用终态轮次。
  const input = (rawPath: string) => {
    const { id: turnId } = storage.createTurn({
      id: 'audit-turn-' + ++n, sessionId, providerId: 'offline', modelId: 'fixture',
    });
    return { sessionId, turnId, rawPath, callId: 'audit-' + n };
  };
  const read = (path: string) => gate.authorizeRead(input(path));
  const write = (path: string) => gate.authorizeWrite({ ...input(path), toolName: 'write_file',
    beforeContentHash: null, afterContentHash: null, newSizeBytes: 12, currentSizeBytes: 8,
    summary: '更新笔记', consequence: '覆盖笔记' });
  expect((await read('notes.txt')).evaluation.isCrossWorkspace).toBe(false);
  expect((await write('notes.txt')).evaluation.isCrossWorkspace).toBe(false);
  expect(requests).toHaveLength(0);
  for (const path of ['../workspace-evil/notes.txt', victim]) {
    expect(evaluatePath(path, workspaceDir)).toMatchObject({ ok: true, isCrossWorkspace: true });
    const before = requests.length;
    await expect(read(path)).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    await expect(write(path)).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(requests).toHaveLength(before + 2);
    expect(fs.readFileSync(victim, 'utf8')).toBe('original');
  }
  const link = join(workspaceDir, 'linked');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(outside));
    const path = 'linked/notes.txt';
    expect(evaluatePath(path, workspaceDir)).toMatchObject({ ok: false, reason: 'symlink_or_junction_detected' });
    await expect(read(path)).rejects.toThrow(/symlink_or_junction_detected/);
    await expect(write(path)).rejects.toThrow(/symlink_or_junction_detected/);
    expect(requests).toHaveLength(4);
  } finally {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
  }
  expect(fs.existsSync(link)).toBe(false);
  expect(fs.readFileSync(join(rootDir, 'workspace-evil', 'notes.txt'), 'utf8')).toBe('original');

  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await expect(read(join(link, 'notes.txt'))).rejects.toThrow(/symlink_or_junction_detected/);
    await expect(write(join(link, 'notes.txt'))).rejects.toThrow(/symlink_or_junction_detected/);
  } finally {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
  }
  expect(fs.readFileSync(victim, 'utf8')).toBe('original');

  const hardlink = join(workspaceDir, 'hardlinked.txt');
  fs.linkSync(victim, hardlink);
  try {
    expect(evaluatePath('hardlinked.txt', workspaceDir)).toMatchObject({ ok: false, reason: 'hardlink_not_allowed' });
    await expect(read('hardlinked.txt')).rejects.toThrow(/hardlink_not_allowed/);
    await expect(write('hardlinked.txt')).rejects.toThrow(/hardlink_not_allowed/);
  } finally {
    if (fs.existsSync(hardlink)) fs.unlinkSync(hardlink);
  }
  expect(fs.existsSync(victim)).toBe(true);
  expect(fs.readFileSync(victim, 'utf8')).toBe('original');

  for (const dangerous of ['notes.txt:evil', 'notes.txt.', 'CON']) {
    expect(evaluatePath(dangerous, workspaceDir).ok).toBe(false);
    await expect(read(dangerous)).rejects.toThrow();
    await expect(write(dangerous)).rejects.toThrow();
  }
  expect(requests).toHaveLength(4);
  expect(fs.readFileSync(join(rootDir, 'workspace-evil', 'notes.txt'), 'utf8')).toBe('original');

  // 不手动预摘联接，直接验证 removeFixture 清理含活 Junction 的目录树时不跟随删除外部目标。
  const externalRoot = fs.mkdtempSync(join(os.tmpdir(), 'jsll-b6-sec-ext-'));
  try {
    const sentinel = join(externalRoot, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'external-intact');
    const liveLink = join(workspaceDir, 'external-live-junction');
    fs.symlinkSync(externalRoot, liveLink, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(read('external-live-junction/sentinel.txt')).rejects.toThrow(/symlink_or_junction_detected/);
    await expect(write('external-live-junction/sentinel.txt')).rejects.toThrow(/symlink_or_junction_detected/);
    expect(requests).toHaveLength(4);
    ctx.dispose();
    expect(fs.existsSync(liveLink)).toBe(false);
    expect(fs.existsSync(rootDir)).toBe(false);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('external-intact');
    expect(() => removeFixture(rootDir)).not.toThrow();
  } finally {
    removeFixture(externalRoot);
  }
});

test('临时目录清理忽略已消失路径并对瞬态占用重试，链接仅摘除不删目标', () => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'jsll-b6-clean-'));
  const outside = fs.mkdtempSync(join(os.tmpdir(), 'jsll-b6-clean-ext-'));
  try {
    const marker = join(outside, 'keep.txt');
    fs.writeFileSync(marker, 'keep');
    fs.symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(join(root, 'sub'));
    fs.writeFileSync(join(root, 'sub', 'a.txt'), 'x');
    const realRmdir = fs.rmdirSync;
    let failuresLeft = 2;
    const spy = vi.spyOn(fs, 'rmdirSync').mockImplementation((p) => {
      if (String(p) === join(root, 'sub') && failuresLeft > 0) {
        failuresLeft -= 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return realRmdir(p);
    });
    try {
      removeFixture(root);
    } finally {
      spy.mockRestore();
    }
    expect(failuresLeft).toBe(0);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
    expect(() => removeFixture(root)).not.toThrow();
  } finally {
    removeFixture(root);
    removeFixture(outside);
  }
});

function keys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

test('更新清单只接受可信签名，拒绝缺签名、错公钥和签后变更', async () => {
  const { publicKey, privateKey } = keys();
  const base: UpdateManifest = {
    schemaVersion: 1, keyId: await computeUpdateSignerKeyId(publicKey), version: '1.2.3',
    platform: 'win32', arch: 'x64', artifact: 'setup', size: 1024, sha256: 'a'.repeat(64),
    url: 'https://example.invalid/setup.exe', releaseNotes: '离线', signature: '',
  };
  const signed = { ...base, signature: crypto.sign(null, serializeUpdateManifestPayload(base), privateKey).toString('base64') };
  expect(await verifyUpdateManifest(signed, [publicKey])).toMatchObject({ valid: true, reason: 'verified' });
  expect(await verifyUpdateManifest(base, [publicKey])).toMatchObject({ valid: false, reason: 'invalid-manifest' });
  expect(await verifyUpdateManifest(signed, [keys().publicKey])).toMatchObject({ valid: false, reason: 'untrusted-key' });
  expect(await verifyUpdateManifest({ ...signed, size: 1025 }, [publicKey]))
    .toMatchObject({ valid: false, reason: 'invalid-signature' });
});

test('预设和 MCP 校验协议，更新源在发请求之前拒绝不合规地址', async () => {
  using ctx = fixture();
  const preset = getProviderPreset('local-gateway')!;
  const allowed = 'https://example.invalid/feed';
  const bad = ['http://example.invalid/feed', 'file:///feed.json', 'javascript:void(0)'];
  const validate = (url: string) => validatePresetBase(preset, 'openai-compatible', url).ok;
  expect(validate(allowed)).toBe(true);
  for (const url of bad) expect(validate(url)).toBe(false);
  const fetchImpl = vi.fn(async () => new Response('{}', { status: 404 }));
  const signerPublicKeys = [keys().publicKey];
  const check = (updateFeedUrl: string) => new AppUpdater({
    currentVersion: '1.0.0', downloadDir: ctx.dataDir, getActiveTaskCount: () => 0,
    getSettings: () => ({ updateFeedUrl, autoDownloadUpdate: false }), signerPublicKeys, fetchImpl,
  }).checkForUpdates();
  await check(allowed);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockClear();
  expect(parseMcpServer({ type: 'http', url: allowed })).toMatchObject({ url: allowed });
  for (const url of [...bad, 'https://user:pass@example.invalid/feed', allowed + '#part']) {
    expect(() => parseMcpServer({ type: 'http', url })).toThrow();
    expect((await check(url)).state).toBe('error');
    expect(fetchImpl).not.toHaveBeenCalled();
  }
});

test('只读命令判定与本地沙箱助手路径检查不启动程序', () => {
  using ctx = fixture();
  const workspaceRoot = ctx.workspaceDir;
  const note = join(workspaceRoot, 'notes.txt');
  fs.writeFileSync(note, 'unchanged');
  const allowed = (cmd: string) => isSmartReadonlyCommand(cmd, { workspaceRoot });
  for (const cmd of ['pwd', 'cat notes.txt', 'ls -la .']) expect(allowed(cmd), cmd).toBe(true);
  for (const cmd of ['pwd; pwd', 'pwd && pwd', 'pwd > notes.txt', 'rm notes.txt', 'del notes.txt',
    'powershell -c pwd', 'cat $(pwd)', 'echo text >> notes.txt', 'cat\nnotes.txt']) expect(allowed(cmd), cmd).toBe(false);
  const helperPath = join(workspaceRoot, 'jsll-sandbox-exec.exe');
  fs.writeFileSync(helperPath, '');
  expect(resolveSandboxHelperPath({ helperPath })).toBe(process.platform === 'win32' ? helperPath : null);
  expect(fs.readFileSync(note, 'utf8')).toBe('unchanged');
});

test('只读白名单拦截参数越界、敏感文件与危险选项，沙箱计划限定可写目录与临时目录重定向', () => {
  using ctx = fixture();
  const workspaceRoot = ctx.workspaceDir;
  fs.writeFileSync(join(workspaceRoot, '.env'), 'APP_SECRET=env-fixture-secret');
  const outsideFile = join(ctx.rootDir, 'outside-note.txt');
  fs.writeFileSync(outsideFile, 'outside-secret-body');
  const allowed = (cmd: string) => isSmartReadonlyCommand(cmd, { workspaceRoot });
  for (const cmd of ['git status', 'git diff', 'cat notes.txt']) expect(allowed(cmd), cmd).toBe(true);
  for (const cmd of [
    'cat .env', 'cat ../outside-note.txt', 'cat ' + outsideFile.replaceAll('\\', '/'),
    'git log --output=notes.txt', 'git log --ext-diff', 'pwd & whoami', 'cat notes.txt | findstr x',
    'cat `whoami`', "type 'notes.txt'", 'pwd\nwhoami', 'cat\nnotes.txt', 'ls\r\ndir',
  ]) expect(allowed(cmd), cmd).toBe(false);
  expect(fs.readFileSync(join(workspaceRoot, '.env'), 'utf8')).toBe('APP_SECRET=env-fixture-secret');
  expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-secret-body');

  if (process.platform !== 'win32') return;
  const helperPath = join(workspaceRoot, 'jsll-sandbox-exec.exe');
  fs.writeFileSync(helperPath, 'placeholder');
  expect(resolveCommandSandbox({ workspaceRoot, settings: { enabled: false, helperPath } })).toBeNull();
  const sandbox = resolveCommandSandbox({
    workspaceRoot, settings: { helperPath, scratchBaseDir: join(ctx.rootDir, 'scratch') },
  });
  expect(sandbox?.mode).toBe('workspace');
  const plan = sandbox!.backend.prepareSpawn({ executable: 'cmd.exe', args: ['/c', 'echo ok'], cwd: workspaceRoot, env: { KEEP: '1' } });
  expect(plan.sandboxed).toBe(true);
  expect(plan.command).toBe(helperPath);
  expect(plan.env.KEEP).toBe('1');
  expect(plan.env.TEMP!.startsWith(sandbox!.scratchDir!)).toBe(true);
  expect(plan.env.APPDATA!.startsWith(sandbox!.scratchDir!)).toBe(true);
  const allowWrites: string[] = [];
  for (let i = 0; i < plan.args.length; i++) {
    if (plan.args[i] === '--allow-write-b64') allowWrites.push(Buffer.from(plan.args[i + 1]!, 'base64').toString('utf8'));
  }
  expect(allowWrites.some(d => d.toLowerCase() === workspaceRoot.toLowerCase())).toBe(true);
  for (const dir of allowWrites) {
    const lower = dir.toLowerCase();
    expect(lower.startsWith(workspaceRoot.toLowerCase()) || lower.startsWith(sandbox!.scratchDir!.toLowerCase())).toBe(true);
  }
  expect(() => sandbox!.backend.prepareSpawn({ executable: 'C:/Windows/System32/wsl.exe', args: [], cwd: workspaceRoot, env: {} })).toThrow();
  const msysPlan = sandbox!.backend.prepareSpawn({ executable: 'D:/Git/bin/bash.exe', args: [], cwd: workspaceRoot, env: {} });
  expect(msysPlan.sandboxed).toBe(false);
  expect(msysPlan.mode).toBe('direct');
  const direct = resolveCommandSandbox({
    workspaceRoot, settings: { helperPath, scratchBaseDir: join(ctx.rootDir, 'scratch') }, bypassSandboxOnce: true,
  });
  expect(direct?.mode).toBe('direct');
});

test('网页抓取真实入口拦截回环、云元数据、私网 DNS、302 内网跳转与 HTTPS 降级', async () => {
  const publicIp = '93.184.216.34';
  const fakeResponse = (status: number, body: string, location?: string): IncomingMessage => {
    const bytes = Buffer.from(body);
    return {
      statusCode: status,
      headers: { 'content-type': 'text/html', ...(location ? { location } : {}) },
      destroy() {},
      async *[Symbol.asyncIterator]() { yield bytes; },
    } as unknown as IncomingMessage;
  };
  const lookupMock = vi.fn(async (hostname: string) => {
    if (hostname === 'loopback.test' || hostname === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    if (hostname === 'metadata.test') return [{ address: '169.254.169.254', family: 4 }];
    if (hostname === 'mixed-dns.test') return [{ address: publicIp, family: 4 }, { address: '127.0.0.1', family: 4 }];
    if (hostname === 'v6-local.test') return [{ address: '::1', family: 6 }];
    return [{ address: publicIp, family: 4 }];
  });
  const request = vi.fn(async (url: URL) => {
    if (url.hostname === 'redirect-to-metadata.test') return fakeResponse(302, '', 'http://169.254.169.254/latest/meta-data/');
    if (url.hostname === 'redirect-to-loopback.test') return fakeResponse(302, '', 'https://[::1]/');
    if (url.hostname === 'downgrade.test') return fakeResponse(302, '', 'http://example.com/insecure');
    if (url.hostname === 'redirect-safe.test') return fakeResponse(302, '', 'https://example.com/landing');
    return fakeResponse(200, '<html><body><p>公开正文</p><script>alert(1)</script></body></html>');
  });
  const authorize = vi.fn(async () => {});
  const tools = createWebTools({ lookup: lookupMock, request, timeoutMs: 5000 });

  for (const url of [
    'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://10.1.2.3/',
    'http://172.16.0.1/', 'http://192.168.1.1/', 'http://100.64.0.1/',
  ]) await expect(tools.fetchUrl(url, authorize), url).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(lookupMock).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();

  for (const url of ['http://user:pass@example.com/', 'file:///etc/passwd', 'ftp://example.com/a']) {
    await expect(tools.fetchUrl(url, authorize)).rejects.toThrow();
  }
  expect(authorize).not.toHaveBeenCalled();

  for (const url of ['http://loopback.test/', 'http://localhost/', 'http://metadata.test/', 'http://mixed-dns.test/', 'http://v6-local.test/']) {
    await expect(tools.fetchUrl(url, authorize), url).rejects.toThrow();
  }
  expect(request).not.toHaveBeenCalled();
  expect(lookupMock).toHaveBeenCalledTimes(5);
  expect(authorize).toHaveBeenCalledTimes(5);

  for (const url of ['https://redirect-to-metadata.test/start', 'https://redirect-to-loopback.test/start', 'https://downgrade.test/start']) {
    await expect(tools.fetchUrl(url, authorize), url).rejects.toThrow();
  }
  expect(request).toHaveBeenCalledTimes(3);

  const safe = await tools.fetchUrl('https://redirect-safe.test/start', authorize);
  expect(safe.content).toContain('公开正文');
  expect(safe.content).not.toContain('alert(1)');
  expect(request).toHaveBeenCalledTimes(5);
  expect(isPublicAddress('8.8.8.8')).toBe(true);
  for (const ip of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', '::ffff:7f00:1']) {
    expect(isPublicAddress(ip), ip).toBe(false);
  }
});

test('MCP stdio 拒绝危险环境注入与明文凭证参数，预设回环白名单不含元数据地址', () => {
  const preset = getProviderPreset('local-gateway')!;
  const okBase = (url: string) => validatePresetBase(preset, 'openai-compatible', url).ok;
  for (const url of ['http://127.0.0.1:11434/v1', 'http://localhost:11434/v1', 'http://[::1]:11434/v1']) {
    expect(okBase(url), url).toBe(true);
  }
  for (const url of ['http://0.0.0.0:11434/v1', 'http://169.254.169.254/v1', 'https://example.invalid/{TOKEN}/v1']) {
    expect(okBase(url), url).toBe(false);
  }
  expect(parseMcpServer({ type: 'http', url: 'http://127.0.0.1:8080/mcp' })).toMatchObject({ url: 'http://127.0.0.1:8080/mcp' });
  expect(() => parseMcpServer({ type: 'http', url: 'http://169.254.169.254/mcp' })).toThrow();

  expect(parseMcpServer({ type: 'stdio', command: 'node', args: ['--port', '3000'], env: { APP_MODE: 'readonly' } }))
    .toMatchObject({ env: { APP_MODE: 'readonly' } });
  for (const env of [{ NODE_OPTIONS: '--require ./x.cjs' }, { ELECTRON_RUN_AS_NODE: '1' }, { LD_PRELOAD: 'x.so' }]) {
    expect(() => parseMcpServer({ type: 'stdio', command: 'node', env })).toThrow();
  }
  const key = 'sk' + '-proj-' + 'fixture'.repeat(4);
  for (const args of [['--api-key', key], ['--token=' + key]]) {
    expect(() => parseMcpServer({ type: 'stdio', command: 'node', args })).toThrow();
  }
});

test('项目钩子升格并重载后，原有命令不继承信任', () => {
  using ctx = fixture();
  const { storage, dataDir, workspaceDir: workspaceRoot } = ctx;
  const hookEngine = new HookEngine({ storage, dataDir });
  const file = join(workspaceRoot, '.jiushililu', 'hooks.json');
  fs.mkdirSync(join(workspaceRoot, '.jiushililu'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, hooks: [{
    id: 'external', event: 'PreToolUse', name: '外部', kind: 'command', command: 'echo fixture', matcher: null,
  }] }));
  function check(engine: HookEngine) {
    const hooks = engine.listOverview(workspaceRoot).hooks;
    const external = hooks.find(h => h.id === 'external');
    expect(external).toMatchObject({ kind: 'command' });
    expect(external?.trustStatus).toBeDefined();
    expect(external?.trustStatus).not.toBe('trusted');
    return hooks;
  }
  check(hookEngine);
  const project = storage.createProject({ name: '隔离项目', rootPath: workspaceRoot });
  const entry = storage.saveMemoryEntryRecord({
    title: '部署检查', summary: '检查目录', scope: 'project', projectId: project.id, layer: 'negative',
  });
  new MemoryEffectivenessStore(storage).record({ entryId: entry.id, outcome: 'adopted', userConfirmed: true });
  const service = new MemoryPromotionService({ storage, hookEngine, clock: systemClock });
  const promoted = service.promote({ memoryId: entry.id, kind: 'hook', workspaceRoot });
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(onDisk.hooks).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'external', kind: 'command' }),
    expect.objectContaining({ id: promoted.id, kind: 'prompt' }),
  ]));
  const loaded = check(new HookEngine({ storage, dataDir }));
  expect(loaded.find(h => h.id === promoted.id)).toMatchObject({ kind: 'prompt', trustStatus: promoted.trustStatus });
  expect(promoted.trustStatus).not.toBe('trusted');
});

test('签名插件原包可信，替换一字节或加入未知文件后禁止安装', async () => {
  using ctx = fixture();
  const dir = (name: string) => {
    const path = join(ctx.rootDir, name);
    fs.mkdirSync(path);
    return path;
  };
  const pluginDir = dir('audit-plugin');
  const globalDir = dir('global');
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const ports = {
    readState: (key: string) => state.get(key),
    writeState: (key: string, value: unknown) => { state.set(key, value); },
  };
  const pluginHost = new PluginManager({
    ...ports, pluginsDirs: [globalDir], builtinPluginsDir: dir('builtin'), pluginDataRoot: dir('data'),
    appVersion: '1.0.0', requireCapabilityTrust: true,
    readEnabled: () => undefined, writeEnabled: () => {},
  });
  const signingStore = new PluginSigningStore({
    ...ports, baseDataDir: ctx.dataDir, secretStore: {
      getSecret: key => secrets.get(key) ?? null,
      setSecret: (key, value) => { secrets.set(key, value); },
    },
  });
  await signingStore.generateKeypair();
  fs.writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: 'audit-plugin', name: '检查', version: '1.0.0', kind: 'capability',
    slots: ['composer.toolbar'], entry: 'index.mjs', description: '离线检查',
  }));
  fs.writeFileSync(join(pluginDir, 'index.mjs'), 'export function activate() { return 1; }');
  const packPath = join(ctx.rootDir, 'audit.jsllpack');
  const options = { packPath, pluginHost, signingStore };
  try {
    await exportJsllPack({ pluginDir, outputPath: packPath, sign: true, signingStore });
    expect(inspectJsllPack(options).signature.valid).toBe(true);
    const files = parseZip(fs.readFileSync(packPath)).map(e => ({ name: e.name, data: e.extractBytes() }));
    const invalid = files.map(f => f.name === 'manifest.json'
      ? { name: f.name, data: Buffer.from(JSON.stringify({ ...JSON.parse(f.data.toString()), entry: '../outside.mjs' })) }
      : f);
    fs.writeFileSync(packPath, encodeZip(invalid, { deterministic: true }));
    expect(() => inspectJsllPack(options)).toThrow(/入口|entry|路径/i);
    expect(fs.readdirSync(globalDir)).toEqual([]);
    const changed = files.map(f => f.name === 'index.mjs'
      ? { name: f.name, data: Buffer.from(f.data.toString().replace('1', '2')) } : f);
    for (const entries of [changed, [...files, { name: 'extra.txt', data: Buffer.from('extra') }]]) {
      fs.writeFileSync(packPath, encodeZip(entries, { deterministic: true }));
      const preview = inspectJsllPack(options);
      expect(preview.signature.valid).toBe(false);
      expect(preview.trustTier).toBe('red');
      await expect(installJsllPack({ ...options, previewToken: preview.previewToken! })).rejects.toThrow(/拒绝安装高危插件包/);
      expect(fs.readdirSync(globalDir)).toEqual([]);
    }
  } finally {
    clearPreviewSnapshotsForTest();
    secrets.clear();
  }
});

test('净仓与许可脚本实际扫描超过 500 个文件，子进程及输出流关闭', async () => {
  const child = spawn(process.execPath, ['scripts/check-open-source.mjs'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { output += chunk; });
  }
  expect(child.pid).toBeDefined();
  const [code, signal] = await once(child, 'close');
  expect(code, output).toBe(0);
  expect(signal).toBeNull();
  expect(child.exitCode).toBe(0);
  expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
  expect(output).toContain('[check-open-source] PASS');
  expect(Number(/扫描\s+(\d+)\s+个文本文件/.exec(output)?.[1])).toBeGreaterThan(500);
});

test('净仓正则放行内置组名 Everyone（含中文标点）并拦截真实本机用户路径', () => {
  const source = fs.readFileSync(join(process.cwd(), 'scripts', 'check-open-source.mjs'), 'utf8');
  const line = source.split('\n').find(item => item.includes("label: 'local user directory'"));
  expect(line).toBeDefined();
  const match = /regex:\s*(\/.+\/[a-z]*)/.exec(line ?? '');
  expect(match).not.toBeNull();
  const body = match![1].slice(1, match![1].lastIndexOf('/'));
  const flags = match![1].slice(match![1].lastIndexOf('/') + 1);
  const re = new RegExp(body, flags);
  expect(re.test('不属于 Users/Everyone，正常用户令牌不会携带它。')).toBe(false);
  expect(re.test('（INTERACTIVE，非 Users/Everyone），仅用于兼容性')).toBe(false);
  expect(re.test(['C:', 'Users', 'ExampleUser', 'docs'].join('\\'))).toBe(false);
  expect(re.test(['C:', 'Users', 'RealPerson', 'docs'].join('\\'))).toBe(true);
  expect(re.test(['Users', 'EveryoneElse', 'docs'].join('/'))).toBe(true);
});

test('THIRD_PARTY_NOTICES 与 genui NOTICE 保留 diagram-design 与 cua-driver 的 MIT 版权署名', () => {
  const notices = fs.readFileSync(join(process.cwd(), 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  const mitSection = notices.slice(notices.indexOf('--- MIT License ('), notices.indexOf('--- SIL OPEN FONT LICENSE'));
  expect(mitSection).toContain('cathrynlavery/diagram-design');
  expect(mitSection).toContain('trycua/cua');
  expect(mitSection).toContain('Copyright (c) 2025 Cathryn Lavery');
  expect(mitSection).toContain('Copyright (c) 2025 Cua AI, Inc.');
  expect(mitSection).toContain('Permission is hereby granted, free of charge');
  const genuiNotice = fs.readFileSync(join(process.cwd(), 'src', 'shared', 'genui', 'NOTICE.md'), 'utf8');
  expect(genuiNotice).toContain('cathrynlavery/diagram-design');
  expect(genuiNotice).toContain('Copyright (c) 2025 Cathryn Lavery');
});
