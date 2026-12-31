import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type UpdateDownloadErrorCode =
  | 'http'
  | 'network'
  | 'timeout'
  | 'cancelled'
  | 'size'
  | 'hash'
  | 'io';

export class UpdateDownloadError extends Error {
  constructor(
    readonly code: UpdateDownloadErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'UpdateDownloadError';
  }
}

export interface DownloadUpdateFileOptions {
  url: string;
  expectedSize: number;
  expectedSha256: string;
  targetPath: string;
  fetchImpl?: typeof globalThis.fetch;
  signal?: AbortSignal;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  maxAttempts?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface DownloadedUpdateFile {
  path: string;
  size: number;
  sha256: string;
}

function assertHttpsUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UpdateDownloadError('network', '下载地址无效');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new UpdateDownloadError('network', '下载地址必须为 HTTPS');
  }
}

function retryAfterMs(response: Response): number {
  const raw = response.headers.get('retry-after');
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const timestamp = /^[a-z]{3}/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 0;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

async function writeAll(file: fs.promises.FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, null);
    if (bytesWritten <= 0) throw new UpdateDownloadError('io', '写入安装包失败');
    offset += bytesWritten;
  }
}

async function receiveAttempt(
  options: DownloadUpdateFileOptions,
  targetPath: string,
  signal: AbortSignal,
  stop: AbortController,
  resetIdleTimer: () => void,
): Promise<DownloadedUpdateFile> {
  const tempPath = targetPath + '.' + crypto.randomUUID() + '.part';
  let tempCreated = false;
  let response: Response | undefined;
  try {
    try {
      response = await (options.fetchImpl ?? globalThis.fetch)(options.url, {
        signal,
        redirect: 'manual',
        headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' },
      });
    } catch {
      signal.throwIfAborted();
      throw new UpdateDownloadError('network', '无法连接更新下载地址');
    }

    signal.throwIfAborted();
    if (response.status !== 200) {
      throw new DownloadHttpError(response);
    }
    if (!response.body) throw new UpdateDownloadError('network', '下载响应为空');
    if (response.headers.has('content-range')) {
      throw new UpdateDownloadError('size', '下载响应包含部分内容');
    }
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null && (!/^\d+$/.test(contentLength) ||
      Number(contentLength) !== options.expectedSize)) {
      throw new UpdateDownloadError('size', '下载内容长度与更新清单不一致');
    }

    resetIdleTimer();
    const reader = response.body.getReader();
    const cancelReader = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener('abort', cancelReader, { once: true });
    const hash = crypto.createHash('sha256');
    let downloaded = 0;
    try {
      const file = await fs.promises.open(tempPath, 'wx');
      tempCreated = true;
      try {
        while (true) {
          signal.throwIfAborted();
          const { done, value } = await reader.read().catch(() => {
            signal.throwIfAborted();
            throw new UpdateDownloadError('network', '安装包下载响应中断');
          });
          signal.throwIfAborted();
          if (done) break;
          resetIdleTimer();
          downloaded += value.byteLength;
          if (downloaded > options.expectedSize) {
            throw new UpdateDownloadError('size', '下载内容超过更新清单大小');
          }
          hash.update(value);
          await writeAll(file, value);
          signal.throwIfAborted();
          options.onProgress?.(downloaded, options.expectedSize);
        }
        if (downloaded !== options.expectedSize) {
          throw new UpdateDownloadError('size', '下载内容大小与更新清单不一致');
        }
        const sha256 = hash.digest('hex');
        if (sha256 !== options.expectedSha256) {
          throw new UpdateDownloadError('hash', '安装包 SHA-256 校验失败');
        }
        await file.sync();
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      // 同目录的 rename 是发布点。此前保留目标文件，此后下载已提交。
      await fs.promises.rename(tempPath, targetPath);
      return { path: targetPath, size: downloaded, sha256: options.expectedSha256 };
    } finally {
      signal.removeEventListener('abort', cancelReader);
      cancelReader();
      reader.releaseLock();
    }
  } catch (error) {
    if (tempCreated) {
      try {
        await fs.promises.rm(tempPath, { force: true });
      } catch {
        throw new UpdateDownloadError('io', '清理安装包临时文件失败');
      }
    }
    if (error instanceof UpdateDownloadError) throw error;
    signal.throwIfAborted();
    throw new UpdateDownloadError('io', '写入或发布安装包失败');
  } finally {
    stop.abort();
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
  }
}

class DownloadHttpError extends UpdateDownloadError {
  readonly retryDelayMs: number;

  constructor(response: Response) {
    super('http', '下载更新失败（HTTP ' + response.status + '）', response.status);
    this.retryDelayMs = retryAfterMs(response);
  }
}

export async function downloadUpdateFile(
  options: DownloadUpdateFileOptions,
): Promise<DownloadedUpdateFile> {
  assertHttpsUrl(options.url);
  if (!Number.isSafeInteger(options.expectedSize) || options.expectedSize <= 0) {
    throw new UpdateDownloadError('size', '安装包大小无效');
  }
  if (!/^[0-9a-f]{64}$/.test(options.expectedSha256)) {
    throw new UpdateDownloadError('hash', '安装包 SHA-256 无效');
  }

  const maxAttempts = Math.max(1, Math.min(3, Math.trunc(options.maxAttempts ?? 3) || 1));
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 30 * 60_000;
  const targetPath = path.resolve(options.targetPath);
  const totalController = new AbortController();
  const timeout = new UpdateDownloadError('timeout', '下载总时长超时');
  const deadline = performance.now() + totalTimeoutMs;
  const totalTimer = setTimeout(() => totalController.abort(timeout), totalTimeoutMs);
  const externalSignal = options.signal;
  const combinedSignal = externalSignal
    ? AbortSignal.any([externalSignal, totalController.signal])
    : totalController.signal;

  function checkCancellation(): void {
    if (externalSignal?.aborted) throw new UpdateDownloadError('cancelled', '下载已取消');
    if (totalController.signal.aborted) throw timeout;
  }

  try {
    checkCancellation();
    try {
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    } catch {
      throw new UpdateDownloadError('io', '创建安装包下载目录失败');
    }
    for (let attempt = 1; ; attempt += 1) {
      checkCancellation();
      const attemptController = new AbortController();
      const idleError = new UpdateDownloadError('timeout', '安装包下载空闲超时');
      let idleTimer: ReturnType<typeof setTimeout>;
      const startIdleTimer = () => setTimeout(() => attemptController.abort(idleError), idleTimeoutMs);
      const resetIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = startIdleTimer();
      };
      idleTimer = startIdleTimer();
      const signal = AbortSignal.any([combinedSignal, attemptController.signal]);
      let delay = 0;
      try {
        return await receiveAttempt(options, targetPath, signal, attemptController, resetIdleTimer);
      } catch (error) {
        if (error instanceof UpdateDownloadError && error.code === 'io') throw error;
        checkCancellation();
        const retryable = error instanceof UpdateDownloadError &&
          (error.code === 'network' || error === idleError ||
            (error instanceof DownloadHttpError && isRetryableStatus(error.status ?? 0)));
        if (!retryable || attempt >= maxAttempts) throw error;
        if (error instanceof DownloadHttpError) delay = error.retryDelayMs;
      } finally {
        clearTimeout(idleTimer);
      }
      if (delay > 0) {
        try {
          // 等待期间只计入总超时，服务端要求超过剩余预算时不提前发下一次请求。
          await sleep(Math.min(delay, Math.max(0, Math.ceil(deadline - performance.now()))), undefined, {
            signal: combinedSignal,
          });
        } catch (error) {
          checkCancellation();
          throw error;
        }
        if (performance.now() >= deadline) {
          checkCancellation();
          throw timeout;
        }
      }
    }
  } finally {
    clearTimeout(totalTimer);
  }
}

export async function verifyDownloadedFile(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<boolean> {
  try {
    const file = await fs.promises.open(filePath, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== expectedSize) return false;
      const hash = crypto.createHash('sha256');
      let size = 0;
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        const bytes = chunk as Buffer;
        size += bytes.length;
        if (size > expectedSize) return false;
        hash.update(bytes);
      }
      return size === expectedSize && hash.digest('hex') === expectedSha256;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
