import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppUpdater, UNCONFIGURED_UPDATE_MESSAGE } from '../../src/main/app-updater.js';
import {
  AppUpdateInstallStateStore,
  createUpdateInstallState,
} from '../../src/main/app-update-install-state.js';
import {
  computeUpdateSignerKeyId,
  serializeUpdateManifestPayload,
  type UpdateManifest,
} from '../../src/shared/update-manifest.js';
import { setActiveLocale } from '../../src/shared/i18n/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-updater-test-'));
  tempDirs.push(dir);
  return dir;
}

function createSigner() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKey };
}

async function signManifest(
  signer = createSigner(),
  overrides: Partial<Omit<UpdateManifest, 'signature'>> = {},
): Promise<UpdateManifest> {
  const unsigned: UpdateManifest = {
    schemaVersion: 1,
    keyId: await computeUpdateSignerKeyId(signer.publicKeyPem),
    version: '0.2.0',
    platform: process.platform as UpdateManifest['platform'],
    arch: process.arch as UpdateManifest['arch'],
    artifact: 'setup',
    size: 1024,
    sha256: 'a'.repeat(64),
    url: 'https://example.invalid/setup.exe',
    releaseNotes: '修复若干问题',
    signature: '',
    ...overrides,
  };
  unsigned.signature = crypto
    .sign(null, Buffer.from(serializeUpdateManifestPayload(unsigned)), signer.privateKey)
    .toString('base64');
  return unsigned;
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  setActiveLocale('zh-CN');
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AppUpdater', () => {
  it('未配置 updateFeedUrl 时返回 unconfigured 与真实说明', async () => {
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: null, autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
    });

    expect(updater.getStatus()).toMatchObject({
      state: 'unconfigured',
      feedUrl: null,
      message: UNCONFIGURED_UPDATE_MESSAGE,
    });
    expect((await updater.checkForUpdates()).state).toBe('unconfigured');
    expect(await updater.applyUpdate()).toEqual({
      started: false,
      blockedReason: 'unconfigured',
      activeTaskCount: 0,
      message: UNCONFIGURED_UPDATE_MESSAGE,
    });

    setActiveLocale('en-US');
    expect(UNCONFIGURED_UPDATE_MESSAGE).toContain('No update feed is configured.');
    expect(updater.getStatus().message).toBe(UNCONFIGURED_UPDATE_MESSAGE);
  });

  it('切换语言后重发已有更新错误并保留 HTTP 状态', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [createSigner().publicKeyPem],
      fetchImpl: fetchMock,
    });
    const onStatusChange = vi.fn();
    updater.onStatusChange(onStatusChange);

    const result = await updater.checkForUpdates();
    expect(result).toMatchObject({ state: 'error', message: '检查更新请求失败（HTTP 503）' });
    expect(onStatusChange).toHaveBeenLastCalledWith(result);

    setActiveLocale('en-US');
    updater.notifyLocaleChanged();
    const translated = { ...result, message: 'Update check failed (HTTP 503).' };
    expect(updater.getStatus()).toEqual(translated);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('可信公钥为空时在请求前失败关闭', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      fetchImpl: fetchMock,
    });
    const result = await updater.checkForUpdates();
    expect(result).toMatchObject({ state: 'error', verificationState: 'untrusted' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('错误签名公钥与平台/架构/产物不匹配均失败关闭', async () => {
    const signer = createSigner();
    const wrongSigner = createSigner();
    const dir = makeTempDir();
    const fetchMock = vi.fn<typeof fetch>();
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [wrongSigner.publicKeyPem],
      fetchImpl: fetchMock,
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(await signManifest(signer)));
    expect(await updater.checkForUpdates()).toMatchObject({
      state: 'error',
      verificationState: 'untrusted',
    });

    const matching = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });
    const valid = await signManifest(signer);
    for (const manifest of [
      await signManifest(signer, { platform: 'linux' }),
      await signManifest(signer, { arch: process.arch === 'x64' ? 'arm64' : 'x64' }),
      await signManifest(signer, { artifact: 'portable' }),
      { ...valid, releaseNotes: '篡改签名字段' },
    ]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(manifest));
      expect(await matching.checkForUpdates()).toMatchObject({
        state: 'error',
        verificationState: 'invalid',
        signerKeyId: null,
      });
    }
    fetchMock.mockResolvedValueOnce(jsonResponse(valid));
    expect(await matching.checkForUpdates()).toMatchObject({ state: 'available', signerKeyId: valid.keyId });
  });

  it('严格拒绝非法、旧版与预发布版本，正式版高于同号预发布版', async () => {
    const signer = createSigner();
    const fetchMock = vi.fn<typeof fetch>();
    const updater = new AppUpdater({
      currentVersion: '1.0.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(await signManifest(signer, { version: 'v1.0.1' })));
    expect((await updater.checkForUpdates()).state).toBe('error');
    fetchMock.mockResolvedValueOnce(jsonResponse(await signManifest(signer, { version: '0.9.0' })));
    expect((await updater.checkForUpdates()).state).toBe('up-to-date');
    fetchMock.mockResolvedValueOnce(jsonResponse(await signManifest(signer, { version: '2.0.0-rc.1+build-2' })));
    expect((await updater.checkForUpdates()).state).toBe('up-to-date');
    expect((await updater.downloadUpdate()).installerPath).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const rc = new AppUpdater({
      currentVersion: '1.0.0-rc.1',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(await signManifest(signer, { version: '1.0.0' })));
    expect((await rc.checkForUpdates()).state).toBe('available');
  });

  it('更换发布源后手动下载必须重新检查，旧清单和状态不会跨源使用', async () => {
    const signer = createSigner();
    const manifest = await signManifest(signer);
    let updateFeedUrl = 'https://example.invalid/latest.json';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(manifest));
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl, autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'available', availableVersion: manifest.version });
    updateFeedUrl = 'https://other.invalid/latest.json';
    expect(await updater.downloadUpdate()).toMatchObject({ state: 'error', availableVersion: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('feed 超过 64 KiB 时拒绝并释放响应体，边界内合法清单正常通过', async () => {
    const signer = createSigner();
    const manifest = await signManifest(signer);
    const json = JSON.stringify(manifest);
    const padded = json + ' '.repeat(64 * 1024 - Buffer.byteLength(json));
    const cancel = vi.fn();
    const oversized = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(padded));
        controller.enqueue(Buffer.from(' '));
      },
      cancel,
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(padded))
      .mockResolvedValueOnce(new Response(oversized));
    const updater = new AppUpdater({
      currentVersion: '0.1.0', downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.invalid/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0, signerPublicKeys: [signer.publicKeyPem], fetchImpl: fetchMock,
    });
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'available', verificationState: 'verified' });
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'error', availableVersion: null });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('feed 收到响应头后仍受 15 秒上限约束', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const stream = new ReadableStream({ cancel });
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(stream));
      const updater = new AppUpdater({
        currentVersion: '0.1.0', downloadDir: makeTempDir(),
        getSettings: () => ({ updateFeedUrl: 'https://example.invalid/latest.json', autoDownloadUpdate: false }),
        getActiveTaskCount: () => 0, signerPublicKeys: [createSigner().publicKeyPem], fetchImpl: fetchMock,
      });
      const check = updater.checkForUpdates();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(updater.getStatus().state).toBe('checking');
      expect(stream.locked).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await check).toMatchObject({ state: 'error', message: expect.stringContaining('超时') });
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SHA-256 失败时清理残留文件并进入 error 状态', async () => {
    const signer = createSigner();
    const dir = makeTempDir();
    const payload = Buffer.from('corrupted-installer-bytes');
    const manifest = await signManifest(signer, {
      size: payload.length,
      sha256: '0'.repeat(64),
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });

    expect((await updater.checkForUpdates()).state).toBe('available');
    const downloaded = await updater.downloadUpdate();
    expect(downloaded.state).toBe('error');
    expect(downloaded.installerPath).toBeNull();
    expect(downloaded.message).toContain('SHA-256');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('下载校验通过后，存在活跃任务时阻止重启，force=true 可强制启动', async () => {
    const signer = createSigner();
    const payload = Buffer.from('valid-installer-binary');
    const manifest = await signManifest(signer, {
      size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));
    const activeTasks = 2;
    const spawnInstaller = vi.fn();
    const quitApp = vi.fn();
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: true }),
      getActiveTaskCount: () => activeTasks,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
      spawnInstaller,
      quitApp,
    });
    const events: string[] = [];
    updater.onStatusChange((status) => events.push(status.state));

    const result = await updater.checkForUpdates();
    expect(result.state).toBe('downloaded');
    expect(result.installerPath).toBeTruthy();
    expect(fs.existsSync(result.installerPath!)).toBe(true);
    expect(events).toEqual(['checking', 'available', 'downloading', 'downloaded']);

    expect(await updater.applyUpdate()).toMatchObject({
      started: false,
      blockedReason: 'busy',
      activeTaskCount: 2,
    });
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(await updater.applyUpdate({ force: true })).toMatchObject({
      started: true,
      blockedReason: null,
    });
    expect(spawnInstaller).toHaveBeenCalledWith(result.installerPath);
    expect(quitApp).toHaveBeenCalledTimes(1);
  });

  it('同源重新检查不清空已验证下载，旧版、非法与同一清单均保留', async () => {
    const signer = createSigner();
    const payload = Buffer.from('valid-installer-binary');
    const manifest = await signManifest(signer, {
      size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: true }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });
    const downloaded = await updater.checkForUpdates();
    expect(downloaded.state).toBe('downloaded');
    const installerPath = downloaded.installerPath!;

    fetchMock.mockResolvedValueOnce(jsonResponse(await signManifest(signer, {
      version: '0.1.0',
      size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    })));
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'downloaded', installerPath });

    fetchMock.mockResolvedValueOnce(jsonResponse({ ...manifest, releaseNotes: '篡改签名字段' }));
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'downloaded', installerPath });

    fetchMock.mockResolvedValueOnce(jsonResponse(manifest));
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'downloaded', installerPath });
    expect(fs.existsSync(installerPath)).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url === manifest.url)).toHaveLength(1);
  });

  it('取消下载保留已验签清单并清理临时文件', async () => {
    const signer = createSigner();
    const payload = Buffer.from('valid-installer-binary');
    const manifest = await signManifest(signer, {
      size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(new Uint8Array([1]));
      },
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockImplementationOnce((_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          streamController?.error(new DOMException('Aborted', 'AbortError'));
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      });
    const dir = makeTempDir();
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
    });
    await updater.checkForUpdates();
    const downloading = updater.downloadUpdate();
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([expect.stringMatching(/\.part$/)]));
    expect(updater.getStatus()).toMatchObject({ state: 'downloading', canCancelDownload: true });
    const cancelling = updater.cancelDownload();
    expect(updater.getStatus()).toMatchObject({ state: 'downloading', canCancelDownload: false });
    expect(await cancelling).toMatchObject({ state: 'cancelled', canCancelDownload: false });
    expect(await downloading).toMatchObject({ state: 'cancelled', installerPath: null });
    expect(fs.readdirSync(dir)).toEqual([]);
    fetchMock.mockResolvedValueOnce(new Response(payload));
    expect(await updater.downloadUpdate()).toMatchObject({ state: 'downloaded', canCancelDownload: false });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://example.com/latest.json', manifest.url, manifest.url,
    ]);
  });

  it('安装前复核捕获下载后文件被篡改', async () => {
    const signer = createSigner();
    const payload = Buffer.from('valid-installer-binary');
    const manifest = await signManifest(signer, {
      size: payload.length,
      sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));
    const spawnInstaller = vi.fn();
    const updater = new AppUpdater({
      currentVersion: '0.1.0',
      downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl: 'https://example.com/latest.json', autoDownloadUpdate: true }),
      getActiveTaskCount: () => 0,
      signerPublicKeys: [signer.publicKeyPem],
      fetchImpl: fetchMock,
      spawnInstaller,
    });
    const result = await updater.checkForUpdates();
    fs.writeFileSync(result.installerPath!, Buffer.alloc(payload.length, 1));
    expect(await updater.applyUpdate()).toMatchObject({
      started: false,
      blockedReason: 'not-downloaded',
    });
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(updater.getStatus()).toMatchObject({ state: 'error', installerPath: null });
  });

  it('安装前复核期间更换发布源时阻止旧安装包启动', async () => {
    const signer = createSigner();
    const payload = Buffer.from('verified installer');
    const manifest = await signManifest(signer, {
      size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload));
    let updateFeedUrl = 'https://example.invalid/latest.json';
    const spawnInstaller = vi.fn();
    const updater = new AppUpdater({
      currentVersion: '0.1.0', downloadDir: makeTempDir(),
      getSettings: () => ({ updateFeedUrl, autoDownloadUpdate: true }),
      getActiveTaskCount: () => 0, signerPublicKeys: [signer.publicKeyPem], fetchImpl: fetchMock, spawnInstaller,
    });
    const downloaded = await updater.checkForUpdates();
    expect(downloaded.state).toBe('downloaded');
    const applying = updater.applyUpdate();
    updateFeedUrl = 'https://other.invalid/latest.json';
    expect(await applying).toMatchObject({ started: false, blockedReason: 'not-downloaded' });
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(updater.getStatus()).toMatchObject({ state: 'idle', installerPath: null, feedUrl: updateFeedUrl });
  });

  it.each([false, true])('启动恢复保留上次未完成安装，重复 apply 被阻止（启动回执写入失败：%s）', async (receiptWriteFails) => {
    const signer = createSigner();
    const payload = Buffer.from('verified installer');
    const dir = makeTempDir();
    const manifest = await signManifest(signer, {
      size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const installerPath = path.join(dir, 'jiushililu-0.2.0-setup.exe');
    fs.writeFileSync(installerPath, payload);
    const store = new AppUpdateInstallStateStore(dir);
    store.write(createUpdateInstallState({
      manifest, installerPath, downloadDir: dir, phase: 'launched', launchedAt: '2026-12-11T03:00:00+08:00',
    }));
    let releaseSpawn: (() => void) | undefined;
    const spawnInstaller = vi.fn(() => new Promise<void>((resolve) => { releaseSpawn = resolve; }));
    const quitApp = vi.fn();
    const updater = new AppUpdater({
      currentVersion: '0.1.0', downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: null, autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0, signerPublicKeys: [signer.publicKeyPem],
      installStateStore: store, spawnInstaller, quitApp,
    });
    await updater.initialize();
    if (receiptWriteFails) {
      const write = store.write.bind(store);
      vi.spyOn(store, 'write').mockImplementation((state) => {
        if (state.phase === 'launched') throw new Error('ENOSPC');
        write(state);
      });
    }
    expect(updater.getStatus()).toMatchObject({
      state: 'downloaded', installerPath, installState: 'interrupted', verificationState: 'verified',
    });
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'downloaded', installerPath });
    const applying = updater.applyUpdate();
    await vi.waitFor(() => expect(spawnInstaller).toHaveBeenCalledTimes(1));
    expect(store.read()?.phase).toBe('launching');
    expect(await updater.checkForUpdates()).toMatchObject({ state: 'installing' });
    expect(await updater.downloadUpdate()).toMatchObject({ state: 'installing' });
    expect(await updater.applyUpdate()).toMatchObject({ started: false, blockedReason: 'installing' });
    releaseSpawn?.();
    expect(await applying).toMatchObject({ started: true, blockedReason: null });
    expect(quitApp).toHaveBeenCalledTimes(1);
    expect(store.read()?.phase).toBe(receiptWriteFails ? 'launching' : 'launched');
    expect(await updater.applyUpdate()).toMatchObject({ started: false, blockedReason: 'installing' });
  });

  it('合法包交接前后两次忙时检查、换源和预写失败均不得启动，恢复后只交接一次', async () => {
    const signer = createSigner();
    const payload = Buffer.from('verified installer');
    const dir = makeTempDir();
    const manifest = await signManifest(signer, {
      size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const store = new AppUpdateInstallStateStore(dir);
    const spawnInstaller = vi.fn();
    const quitApp = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload)).mockResolvedValueOnce(jsonResponse(manifest));
    let busy = 0;
    const feed = 'https://example.invalid/latest.json';
    let url = feed;
    const updater = new AppUpdater({
      downloadDir: dir, currentVersion: '0.1.0', fetchImpl, installStateStore: store,
      getSettings: () => ({ updateFeedUrl: url, autoDownloadUpdate: true }),
      getActiveTaskCount: () => busy, signerPublicKeys: [signer.publicKeyPem], spawnInstaller, quitApp,
    });
    expect((await updater.checkForUpdates()).state).toBe('downloaded');
    const original = fs.promises.lstat;
    const check = vi.spyOn(fs.promises, 'lstat');
    try {
      busy = 1;
      expect((await updater.applyUpdate()).blockedReason).toBe('busy');
      expect(check).toHaveBeenCalledTimes(0);
      busy = 0;
      const during = (change: () => void) => check.mockImplementationOnce((...args) => {
        change();
        return Reflect.apply(original, fs.promises, args);
      });
      during(() => { busy = 1; });
      expect((await updater.applyUpdate()).blockedReason).toBe('busy');
      expect(check).toHaveBeenCalledTimes(2);
      busy = 0;
      during(() => { url = feed + '?other'; });
      expect((await updater.applyUpdate()).blockedReason).toBe('not-downloaded');
    } finally { check.mockRestore(); }
    url = feed;
    expect((await updater.checkForUpdates()).state).toBe('downloaded');
    vi.spyOn(store, 'write').mockImplementationOnce(() => { throw new Error('ENOSPC'); });
    expect((await updater.applyUpdate()).blockedReason).toBe('launch-failed');
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(quitApp).not.toHaveBeenCalled();
    expect(store.read()).toBeNull();
    expect((await updater.applyUpdate()).started).toBe(true);
    expect(spawnInstaller).toHaveBeenCalledTimes(1);
    expect(quitApp).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(store.read()?.phase).toBe('launched');
  });

  it('安装器 spawn 失败时清理交接状态且不退出应用', async () => {
    const signer = createSigner();
    const payload = Buffer.from('verified installer');
    const dir = makeTempDir();
    const manifest = await signManifest(signer, {
      size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(manifest))
      .mockResolvedValueOnce(new Response(payload));
    const quitApp = vi.fn();
    const spawnInstaller = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('spawn EACCES'))
      .mockResolvedValueOnce(undefined);
    const updater = new AppUpdater({
      currentVersion: '0.1.0', downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: 'https://example.invalid/latest.json', autoDownloadUpdate: true }),
      getActiveTaskCount: () => 0, signerPublicKeys: [signer.publicKeyPem], fetchImpl: fetchMock,
      spawnInstaller, quitApp,
    });
    expect((await updater.checkForUpdates()).state).toBe('downloaded');
    expect(await updater.applyUpdate()).toMatchObject({ started: false, blockedReason: 'launch-failed' });
    expect(quitApp).not.toHaveBeenCalled();
    expect(new AppUpdateInstallStateStore(dir).read()).toBeNull();
    expect(updater.getStatus()).toMatchObject({ state: 'downloaded', installState: 'interrupted' });
    expect(await updater.applyUpdate()).toMatchObject({ started: true });
    expect(spawnInstaller).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(quitApp).toHaveBeenCalledTimes(1);
  });

  it('目标版本已生效时清理交接状态并报告完成', async () => {
    const signer = createSigner();
    const dir = makeTempDir();
    const manifest = await signManifest(signer);
    const installerPath = path.join(dir, 'jiushililu-0.2.0-setup.exe');
    const store = new AppUpdateInstallStateStore(dir);
    store.write(createUpdateInstallState({
      manifest, installerPath, downloadDir: dir, phase: 'launched', launchedAt: '2026-12-11T03:00:00+08:00',
    }));
    const updater = new AppUpdater({
      currentVersion: '0.2.0', downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: null, autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0, signerPublicKeys: [signer.publicKeyPem], installStateStore: store,
    });
    await updater.initialize();
    expect(store.read()).toBeNull();
    expect(updater.getStatus()).toMatchObject({ installState: 'completed' });
  });

  it.each([
    { currentVersion: '0.2.0', trusted: false },
    { currentVersion: '0.3.0', trusted: true },
  ])('不接受签名不受信或会降级的交接 $currentVersion', async ({ currentVersion, trusted }) => {
    const signer = createSigner();
    const payload = Buffer.from('verified installer');
    const dir = makeTempDir();
    const manifest = await signManifest(signer, {
      size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    const installerPath = path.join(dir, 'jiushililu-0.2.0-setup.exe');
    fs.writeFileSync(installerPath, payload);
    const store = new AppUpdateInstallStateStore(dir);
    store.write(createUpdateInstallState({
      manifest, installerPath, downloadDir: dir, phase: 'launched', launchedAt: '2026-12-11T03:00:00+08:00',
    }));
    const spawnInstaller = vi.fn();
    const updater = new AppUpdater({
      currentVersion, downloadDir: dir,
      getSettings: () => ({ updateFeedUrl: null, autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0, signerPublicKeys: trusted ? [signer.publicKeyPem] : [],
      installStateStore: store, spawnInstaller,
    });
    await updater.initialize();
    expect(updater.getStatus()).toMatchObject({ state: 'error', installState: 'interrupted' });
    expect(store.read()).toBeNull();
    expect((await updater.applyUpdate()).started).toBe(false);
    expect(spawnInstaller).not.toHaveBeenCalled();
  });

  it('拒绝经更新目录联接指向外部的安装包', async () => {
    const signer = createSigner();
    const payload = Buffer.from('verified installer');
    const outerDir = makeTempDir();
    const actualUpdates = new AppUpdateInstallStateStore(outerDir);
    const installerPath = path.join(outerDir, 'jiushililu-0.2.0-setup.exe');
    const manifest = await signManifest(signer, {
      size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    });
    fs.writeFileSync(installerPath, payload);
    actualUpdates.write(createUpdateInstallState({
      manifest, installerPath, downloadDir: outerDir, phase: 'launched', launchedAt: '2026-12-11T03:00:00+08:00',
    }));
    const downloadDir = path.join(makeTempDir(), 'updates');
    fs.symlinkSync(outerDir, downloadDir, 'junction');
    const spawnInstaller = vi.fn();
    const updater = new AppUpdater({
      currentVersion: '0.1.0', downloadDir,
      getSettings: () => ({ updateFeedUrl: null, autoDownloadUpdate: false }),
      getActiveTaskCount: () => 0, signerPublicKeys: [signer.publicKeyPem], spawnInstaller,
    });
    expect(actualUpdates.read()?.phase).toBe('launched');
    await updater.initialize();
    expect(updater.getStatus()).toMatchObject({ state: 'unconfigured', installerPath: null });
    expect((await updater.applyUpdate()).started).toBe(false);
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(actualUpdates.read()?.phase).toBe('launched');
  });
});
