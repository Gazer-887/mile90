import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { AppUpdater } from '../../src/main/app-updater.js';
import { computeUpdateSignerKeyId, serializeUpdateManifestPayload, type UpdateManifest } from '../../src/shared/update-manifest.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  downloadUpdateFile,
  UpdateDownloadError,
  verifyDownloadedFile,
} from '../../src/main/app-update-download.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-update-download-'));
  tempDirs.push(dir);
  return dir;
}

function sha256(payload: Buffer): string {
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function streamedResponse(chunks: Uint8Array[], init?: ResponseInit): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, init);
}

// 固定夹具只供 127.0.0.1 的测试 TLS 使用。签发更新清单仍使用单独的临时 Ed25519 密钥。
const testTlsKey = crypto.createPrivateKey({
  format: 'der',
  type: 'pkcs8',
  key: Buffer.from(`MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgeoHmyZ+Gu3tA8aNT
opanfdxNn3tesTEl+rIhDe2s106hRANCAARB1Wp090kYozRXmDndR53fJElF7D4D
z4mg3xOWkhOZeptOz53lPFhVQ+tyb49TTSDp0rWbduKH8BPmgulMoAr3`, 'base64'),
}).export({ format: 'pem', type: 'pkcs8' });
const testTlsCert = `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUCQGD54n88aSpY7XlY5gz/+pFUwowCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTIwMDEwMTAwMDAwMFoYDzIxMjAwMTAx
MDAwMDAwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARB1Wp090kYozRXmDndR53fJElF7D4Dz4mg3xOWkhOZeptOz53lPFhV
Q+tyb49TTSDp0rWbduKH8BPmgulMoAr3o2QwYjAdBgNVHQ4EFgQUn7QABy1jg8By
q3OuRSocZDsb0RMwHwYDVR0jBBgwFoAUn7QABy1jg8Byq3OuRSocZDsb0RMwDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC
IG3YUoWP3lBho420hg8nrone+vIMGoPSQFBn71EMoX9PAiEAmQYKOz9rus9cLnao
PjPzGR5McQh1kuXHqk4qrlbkV/Q=
-----END CERTIFICATE-----`;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('downloadUpdateFile', () => {
  it('流式写入并校验大小、SHA-256 与进度，不发送 Range', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('controlled-installer-binary');
    const targetPath = path.join(dir, 'setup.exe');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      streamedResponse([payload.subarray(0, 5), payload.subarray(5)], {
        status: 200,
        headers: { 'Content-Length': String(payload.length) },
      }),
    );
    const progress: number[] = [];

    const result = await downloadUpdateFile({
      url: 'https://example.invalid/setup.exe',
      expectedSize: payload.length,
      expectedSha256: sha256(payload),
      targetPath,
      fetchImpl: fetchMock,
      onProgress: (downloaded, total) => progress.push(Math.floor((downloaded / total) * 100)),
    });

    expect(result).toEqual({ path: targetPath, size: payload.length, sha256: sha256(payload) });
    expect(fs.readFileSync(targetPath)).toEqual(payload);
    expect(progress.at(-1)).toBe(100);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).has('Range')).toBe(false);
    expect(init?.redirect).toBe('manual');
  });

  it('超过清单大小或哈希不符时清理临时文件', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('too-large');
    const expectedSize = payload.length - 1;
    const progress: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(payload, { status: 200 }));
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe',
      expectedSize,
      expectedSha256: sha256(payload),
      targetPath: path.join(dir, 'setup.exe'),
      fetchImpl: fetchMock,
      onProgress: (downloaded) => progress.push(downloaded),
    })).rejects.toMatchObject({ code: 'size' });
    expect(Math.max(...progress, 0)).toBeLessThanOrEqual(expectedSize);
    expect(fs.readdirSync(dir)).toEqual([]);

    const wrongHashFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(payload, { status: 200 }));
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe',
      expectedSize: payload.length,
      expectedSha256: '0'.repeat(64),
      targetPath: path.join(dir, 'setup.exe'),
      fetchImpl: wrongHashFetch,
    })).rejects.toMatchObject({ code: 'hash' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('408/429/5xx 后重新请求整包', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('retry-installer');
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response(payload, { status: 200 }));

    const result = await downloadUpdateFile({
      url: 'https://example.invalid/setup.exe',
      expectedSize: payload.length,
      expectedSha256: sha256(payload),
      targetPath: path.join(dir, 'setup.exe'),
      fetchImpl: fetchMock,
      maxAttempts: 3,
    });
    expect(result.size).toBe(payload.length);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([408, 429, 500, 404])('HTTP %i 的重试次数与最终错误一致', async (status) => {
    const dir = makeTempDir();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status }));
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: 1, expectedSha256: '0'.repeat(64),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: fetchMock, maxAttempts: 99,
    })).rejects.toMatchObject({ code: 'http', status });
    expect(fetchMock).toHaveBeenCalledTimes(status === 404 ? 1 : 3);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('取消会立即中止 Retry-After 等待', async () => {
    const dir = makeTempDir();
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, { status: 429, headers: { 'Retry-After': '30' } }),
    );
    const result = downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: 1, expectedSha256: '0'.repeat(64),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: fetchMock, signal: controller.signal,
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await result).toMatchObject({ code: 'cancelled' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('Retry-After 到期后才重试，空闲计时不提前结束等待', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('retry installer');
    const attempts: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      attempts.push(performance.now());
      return attempts.length === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': '1' } })
        : new Response(payload);
    });
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: payload.length, expectedSha256: sha256(payload),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: fetchMock, idleTimeoutMs: 500,
    })).resolves.toMatchObject({ size: payload.length });
    expect(attempts).toHaveLength(2);
    expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(950);
  });

  it('Retry-After 超出总时长预算时返回总超时，不提前重试', async () => {
    const dir = makeTempDir();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, { status: 503, headers: { 'Retry-After': new Date(Date.now() + 30_000).toUTCString() } }),
    );
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: 1, expectedSha256: '0'.repeat(64),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: fetchMock, totalTimeoutMs: 150,
    })).rejects.toMatchObject({ code: 'timeout', message: '下载总时长超时' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('空闲超时会释放停滞的响应并重试，耗尽后保留空闲超时分类', async () => {
    const dir = makeTempDir();
    const cancel = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new ReadableStream({ cancel })));
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: 1, expectedSha256: '0'.repeat(64),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: fetchMock, idleTimeoutMs: 100, maxAttempts: 2,
    })).rejects.toMatchObject({ code: 'timeout', message: '安装包下载空闲超时' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each(['2', '1e0', null])('Content-Length %s 与实际长度不符时拒绝发布', async (contentLength) => {
    const dir = makeTempDir();
    const payload = Buffer.from('x');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      contentLength === null ? '' : payload,
      { headers: contentLength === null ? {} : { 'Content-Length': contentLength } },
    ));
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: payload.length, expectedSha256: sha256(payload),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: fetchMock,
    })).rejects.toMatchObject({ code: 'size' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('发布失败按本地 I/O 错误报告，原有安装包和重试计数不受影响', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('new installer');
    const targetPath = path.join(dir, 'setup.exe');
    fs.writeFileSync(targetPath, 'previous installer');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(payload));
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('EBUSY'));
    try {
      await expect(downloadUpdateFile({
        url: 'https://example.invalid/setup.exe', expectedSize: payload.length, expectedSha256: sha256(payload),
        targetPath, fetchImpl: fetchMock,
      })).rejects.toMatchObject({ code: 'io' });
      expect(rename).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(targetPath, 'utf8')).toBe('previous installer');
      expect(fs.readdirSync(dir)).toEqual(['setup.exe']);
    } finally {
      rename.mockRestore();
    }
  });

  it('收到最后一块后取消也不能发布安装包', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('installer');
    const controller = new AbortController();
    await expect(downloadUpdateFile({
      url: 'https://example.invalid/setup.exe', expectedSize: payload.length, expectedSha256: sha256(payload),
      targetPath: path.join(dir, 'setup.exe'), fetchImpl: async () => new Response(payload), signal: controller.signal,
      onProgress: () => controller.abort(),
    })).rejects.toMatchObject({ code: 'cancelled' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('取消后清理临时文件并返回 cancelled', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('cancel-installer');
    const controller = new AbortController();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(stream) {
        streamController = stream;
        stream.enqueue(new Uint8Array([1]));
      },
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        streamController?.error(new DOMException('Aborted', 'AbortError'));
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    const downloading = downloadUpdateFile({
      url: 'https://example.invalid/setup.exe',
      expectedSize: payload.length,
      expectedSha256: sha256(payload),
      targetPath: path.join(dir, 'setup.exe'),
      fetchImpl: fetchMock,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(downloading).rejects.toBeInstanceOf(UpdateDownloadError);
    await expect(downloading).rejects.toMatchObject({ code: 'cancelled' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('安装前文件身份复核能捕获篡改', async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'setup.exe');
    const payload = Buffer.from('verified-installer');
    fs.writeFileSync(filePath, payload);
    expect(await verifyDownloadedFile(filePath, payload.length, sha256(payload))).toBe(true);
    fs.writeFileSync(filePath, 'tampered');
    expect(await verifyDownloadedFile(filePath, payload.length, sha256(payload))).toBe(false);
  });

  it('隔离 HTTPS 经测试 CA 完成清单检查，断流后重新下载整包', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('https-verified-installer');
    const signer = crypto.generateKeyPairSync('ed25519');
    const publicKey = signer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keyId = await computeUpdateSignerKeyId(publicKey);
    const requests: string[] = [];
    let manifest: UpdateManifest;
    let downloadRequests = 0;
    const server = https.createServer({ key: testTlsKey, cert: testTlsCert }, (request, response) => {
      requests.push(request.url ?? '');
      if (request.url === '/latest.json') {
        response.end(JSON.stringify(manifest));
        return;
      }
      if (request.url === '/redirect.json') {
        response.writeHead(302, { Location: '/latest.json' }).end();
        return;
      }
      if (request.url !== '/setup.exe' || request.headers.range) {
        response.writeHead(400).end();
        return;
      }
      // 第一次已经发出响应头和部分正文，模拟传输中断。
      response.writeHead(200, { 'Content-Length': payload.length });
      if (++downloadRequests === 1) {
        response.write(payload.subarray(0, 4), () => response.destroy());
      } else {
        response.end(payload);
      }
    });
    const address = await new Promise<ReturnType<typeof server.address>>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address()));
    });
    const agent = new Agent({ connect: { ca: testTlsCert } });
    const fetchImpl = ((
      url: Parameters<typeof undiciFetch>[0],
      init?: Parameters<typeof undiciFetch>[1],
    ) => undiciFetch(url, { ...init, dispatcher: agent })) as unknown as typeof fetch;
    try {
      if (!address || typeof address === 'string') throw new Error('HTTPS 测试服务未绑定地址');
      const origin = 'https://127.0.0.1:' + address.port;
      manifest = {
        schemaVersion: 1, keyId, version: '0.2.0', platform: 'win32',
        arch: process.arch === 'arm64' ? 'arm64' : 'x64', artifact: 'setup',
        size: payload.length, sha256: sha256(payload), url: origin + '/setup.exe',
        releaseNotes: null, signature: '',
      };
      manifest.signature = crypto.sign(null, serializeUpdateManifestPayload(manifest), signer.privateKey)
        .toString('base64');
      const options = {
        currentVersion: '0.1.0', downloadDir: dir,
        getSettings: () => ({ updateFeedUrl: origin + '/latest.json', autoDownloadUpdate: true }),
        getActiveTaskCount: () => 0, signerPublicKeys: [publicKey],
      };
      expect(await new AppUpdater(options).checkForUpdates()).toMatchObject({ state: 'error' });
      expect(requests).toEqual([]);
      const result = await new AppUpdater({ ...options, fetchImpl }).checkForUpdates();
      expect(result).toMatchObject({ state: 'downloaded', verificationState: 'verified', signerKeyId: keyId });
      expect(fs.readFileSync(result.installerPath!)).toEqual(payload);
      expect(requests).toEqual(['/latest.json', '/setup.exe', '/setup.exe']);
      expect(fs.readdirSync(dir)).toEqual([path.basename(result.installerPath!)]);
      const redirected = new AppUpdater({
        ...options, fetchImpl,
        getSettings: () => ({ updateFeedUrl: origin + '/redirect.json', autoDownloadUpdate: true }),
      });
      expect(await redirected.checkForUpdates()).toMatchObject({ state: 'error', message: expect.stringContaining('302') });
      expect(requests).toEqual(['/latest.json', '/setup.exe', '/setup.exe', '/redirect.json']);
    } finally {
      await agent.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
