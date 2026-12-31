/**
 * 语音资产安装器：下载引擎依赖与模型，边下边算 SHA-256，不符即删。
 *
 * 四条硬规则：
 * 1. **必须有 SHA-256**，没有就拒绝安装——不拿「大小差不多」冒充校验。
 * 2. **已存在的文件也按真实 SHA-256 校验**——同字节数但内容损坏必须标为需修复并允许重新下载。
 * 3. 下载写 `.part`，**校验通过才原子 rename**——半成品永远不会被当成已安装。
 * 4. 下载支持取消、超时、重试与镜像回退；安装串行化，并发调用直接报错。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VOICE_ASSET_MIRROR_BASES, VOICE_INSTALL_ASSETS } from './assets.mjs';

const { AbortController } = globalThis;

const IDLE_STATUS = {
  active: false,
  done: false,
  phase: 'idle',
  bytes: 0,
  total: 0,
  pct: 0,
  assetId: null,
  source: null,
  attempt: 0,
  error: null,
  startedAt: null,
  finishedAt: null,
};

const CHUNK_SIZE = 1024 * 1024;
const PROGRESS_STEP_BYTES = 262_144;
const ATTEMPT_TIMEOUT_MS = 15 * 60 * 1000;
const INACTIVITY_TIMEOUT_MS = 45_000;
const MAX_RETRIES_PER_SOURCE = 2;

function sha256FileSync(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('已取消下载。'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('已取消下载。'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export class VoiceInstaller {
  constructor(options) {
    this.voiceDir = options.voiceDir;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.status = { ...IDLE_STATUS };
    this.running = null;
    this.controller = null;
    /** SHA-256 校验缓存：同一路径 + 大小 + mtime/ctime/ino 只算一次。 */
    this.verifiedCache = new Map();
  }

  getStatus() {
    return { ...this.status };
  }

  /** 装全部模型资产；已有且真实 SHA-256 通过则跳过（增量）。 */
  start(options = {}) {
    if (this.running) {
      return { started: false, message: '安装已在进行中' };
    }
    const assets = options.assets ?? VOICE_INSTALL_ASSETS;
    const controller = new AbortController();
    this.controller = controller;
    this.status = {
      ...IDLE_STATUS,
      active: true,
      phase: '准备中',
      startedAt: new Date().toISOString(),
    };
    this.running = this.run(assets, options.force === true, controller.signal)
      .then(() => {
        this.status = {
          ...this.status,
          active: false,
          done: true,
          phase: '完成',
          pct: 100,
          finishedAt: new Date().toISOString(),
        };
      })
      .catch((err) => {
        this.status = {
          ...this.status,
          active: false,
          done: false,
          phase: '失败',
          error: err instanceof Error ? err.message : String(err),
          finishedAt: new Date().toISOString(),
        };
      })
      .finally(() => {
        this.running = null;
        this.controller = null;
      });
    return { started: true, message: '已开始下载语音模型' };
  }

  /** 取消本次下载；已校验通过的文件会保留。 */
  cancel() {
    if (!this.controller) return { cancelled: false };
    this.controller.abort(new Error('已取消语音模型下载。'));
    return { cancelled: true };
  }

  async run(assets, force, signal) {
    const totalBytes = assets.reduce((sum, a) => sum + a.sizeBytes, 0);
    let completedBytes = 0;

    for (const asset of assets) {
      const targetPath = path.join(this.voiceDir, asset.target);

      if (!force && this.isInstalled(asset, targetPath)) {
        completedBytes += asset.sizeBytes;
        this.status = {
          ...this.status,
          phase: `${asset.label} 已就绪`,
          pct: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : 100,
        };
        continue;
      }

      if (!asset.sha256 || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
        throw new Error(`${asset.label} 缺少有效 SHA-256，拒绝安装（无法校验完整性）`);
      }
      if (!asset.url) {
        throw new Error(`${asset.label} 没有下载地址`);
      }

      this.status = {
        ...this.status,
        phase: `下载 ${asset.label}`,
        assetId: asset.id,
        source: null,
        attempt: 0,
        bytes: 0,
        total: asset.sizeBytes,
        pct: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : 0,
      };

      await this.downloadVerified(asset, targetPath, (downloaded) => {
        this.status = {
          ...this.status,
          bytes: downloaded,
          pct:
            totalBytes > 0
              ? Math.min(
                  99,
                  Math.round(((completedBytes + downloaded) / totalBytes) * 100),
                )
              : 0,
        };
      }, signal);

      completedBytes += asset.sizeBytes;
      this.status = {
        ...this.status,
        phase: `${asset.label} 完成`,
        pct: totalBytes > 0 ? Math.round((completedBytes / totalBytes) * 100) : 100,
      };
    }
  }

  /**
   * 真实文件校验：大小一致后按 SHA-256 判定内容。
   * 结果按路径 + 大小 + mtime/ctime/ino 缓存，避免每次打开面板都重复读 240 MB。
   */
  inspectAsset(asset) {
    const targetPath = path.join(this.voiceDir, asset.target);
    let stat;
    try {
      stat = fs.statSync(targetPath);
    } catch {
      return { installed: false, exists: false, reason: 'missing', size: 0 };
    }
    if (!stat.isFile()) {
      return { installed: false, exists: true, reason: 'size-mismatch', size: 0 };
    }
    if (stat.size !== asset.sizeBytes) {
      return { installed: false, exists: true, reason: 'size-mismatch', size: stat.size };
    }
    if (!asset.sha256 || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
      return { installed: false, exists: true, reason: 'checksum-unavailable', size: stat.size };
    }
    const cacheKey = [
      targetPath,
      stat.size,
      Math.round(stat.mtimeMs),
      Math.round(stat.ctimeMs ?? 0),
      String(stat.ino ?? 0),
    ].join('\0');
    let digest = this.verifiedCache.get(cacheKey);
    if (!digest) {
      try {
        digest = sha256FileSync(targetPath);
      } catch {
        return { installed: false, exists: true, reason: 'unreadable', size: stat.size };
      }
      this.verifiedCache.set(cacheKey, digest);
    }
    return digest === asset.sha256
      ? { installed: true, exists: true, reason: 'ok', size: stat.size }
      : { installed: false, exists: true, reason: 'hash-mismatch', size: stat.size };
  }

  isInstalled(asset, targetPath) {
    // 保留原签名：调用方传入的是目标路径时直接核对同一位置。
    if (targetPath && path.resolve(targetPath) !== path.resolve(path.join(this.voiceDir, asset.target))) {
      try {
        const stat = fs.statSync(targetPath);
        return stat.isFile() && stat.size === asset.sizeBytes && sha256FileSync(targetPath) === asset.sha256;
      } catch {
        return false;
      }
    }
    return this.inspectAsset(asset).installed;
  }

  buildSourceUrls(asset) {
    const urls = [];
    const add = (url) => {
      if (typeof url === 'string' && url.trim() && !urls.includes(url)) urls.push(url);
    };
    add(asset.url);
    for (const mirror of VOICE_ASSET_MIRROR_BASES) {
      if (asset.url.startsWith('https://huggingface.co')) {
        add(`${mirror}${asset.url.slice('https://huggingface.co'.length)}`);
      }
    }
    for (const mirror of asset.mirrors ?? []) add(mirror);
    return urls;
  }

  async downloadVerified(asset, targetPath, onProgress, signal) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const partPath = `${targetPath}.part`;
    const sources = this.buildSourceUrls(asset);
    if (sources.length === 0) throw new Error(`${asset.label} 没有可用的下载地址`);
    let lastError = null;

    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
      for (let attempt = 0; attempt <= MAX_RETRIES_PER_SOURCE; attempt += 1) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('已取消下载。');
        this.status = {
          ...this.status,
          phase: `下载 ${asset.label}（${attempt + 1}/${MAX_RETRIES_PER_SOURCE + 1}）`,
          source: sources[sourceIndex],
          attempt,
          bytes: 0,
        };
        try {
          await this.fetchToPart(asset, sources[sourceIndex], partPath, onProgress, signal);
          this.verifyPart(asset, partPath);
          try {
            fs.rmSync(targetPath, { force: true });
          } catch {
            // 目标不可删时由 rename 覆盖；失败会在 rename 处抛出。
          }
          fs.renameSync(partPath, targetPath);
          // 清掉旧缓存条目，下一次 status 重新核对新文件。
          for (const key of this.verifiedCache.keys()) {
            if (key.startsWith(`${targetPath}\0`)) this.verifiedCache.delete(key);
          }
          return;
        } catch (err) {
          lastError = err;
          this.cleanupPart(partPath);
          if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : err;
          if (attempt < MAX_RETRIES_PER_SOURCE) {
            await delay(500 * 2 ** attempt, signal).catch(() => {});
          }
        }
      }
    }
    const detail = lastError instanceof Error ? lastError.message : String(lastError ?? '未知错误');
    throw new Error(`${asset.label} 下载失败：${detail.replace(/[。.]+$/u, '')}。请检查网络后重新下载。`);
  }

  verifyPart(asset, partPath) {
    let stat;
    try {
      stat = fs.statSync(partPath);
    } catch {
      throw new Error(`${asset.label} 下载文件不完整，请重新下载。`);
    }
    if (!stat.isFile() || stat.size !== asset.sizeBytes) {
      throw new Error(
        `${asset.label} 大小不符（期望 ${asset.sizeBytes} 字节，实际 ${stat.size}）；请重新下载。`,
      );
    }
    const actual = sha256FileSync(partPath);
    if (actual !== asset.sha256) {
      throw new Error(
        `${asset.label} SHA-256 校验失败（期望 ${asset.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）；请重新下载。`,
      );
    }
  }

  cleanupPart(partPath) {
    try {
      fs.rmSync(partPath, { force: true });
    } catch {
      // 清理失败不掩盖原始错误。
    }
  }

  async fetchToPart(asset, sourceUrl, partPath, onProgress, signal) {
    const attemptController = new AbortController();
    const abortOnCaller = () => attemptController.abort(signal.reason ?? new Error('已取消下载。'));
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('已取消下载。');
    signal?.addEventListener?.('abort', abortOnCaller, { once: true });
    const overallTimer = setTimeout(
      () => attemptController.abort(new Error('下载超时，请稍后重试。')),
      ATTEMPT_TIMEOUT_MS,
    );
    let inactivityTimer = null;
    const resetInactivity = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(
        () => attemptController.abort(new Error('下载长时间没有进展，请稍后重试。')),
        INACTIVITY_TIMEOUT_MS,
      );
    };

    let out = null;
    let reader = null;
    try {
      const response = await this.fetchImpl(sourceUrl, {
        redirect: 'follow',
        signal: attemptController.signal,
      });
      reader = response.body?.getReader() ?? null;
      if (!response.ok || !reader) {
        throw new Error(`下载失败（HTTP ${response.status}）`);
      }
      out = fs.createWriteStream(partPath);
      let streamError = null;
      out.on('error', (err) => {
        streamError = err;
      });
      let downloaded = 0;
      let lastReport = 0;
      resetInactivity();

      for (;;) {
        if (streamError) throw streamError;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (streamError) throw streamError;
        const buf = Buffer.from(value);
        downloaded += buf.length;
        if (downloaded > asset.sizeBytes) {
          throw new Error(`${asset.label} 下载内容超过声明大小，已中止。`);
        }
        resetInactivity();
        if (!out.write(buf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              out.off('error', onError);
              resolve();
            };
            const onError = (err) => {
              out.off('drain', onDrain);
              reject(err);
            };
            out.once('drain', onDrain);
            out.once('error', onError);
          });
        }
        if (downloaded - lastReport >= PROGRESS_STEP_BYTES) {
          lastReport = downloaded;
          onProgress(downloaded);
        }
      }
      if (streamError) throw streamError;
      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.end(() => resolve());
      });
      if (streamError) throw streamError;
      onProgress(downloaded);
    } catch (err) {
      if (out) {
        try {
          out.destroy();
        } catch {
          // 忽略销毁流异常。
        }
      }
      if (attemptController.signal.aborted && !signal?.aborted) {
        throw attemptController.signal.reason instanceof Error
          ? attemptController.signal.reason
          : err;
      }
      throw err;
    } finally {
      clearTimeout(overallTimer);
      if (inactivityTimer) clearTimeout(inactivityTimer);
      signal?.removeEventListener?.('abort', abortOnCaller);
      if (reader) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
  }

  /** 每个资产的真实校验状态；损坏但大小相同的文件会明确标记 needsRepair。 */
  assetStatuses() {
    return VOICE_INSTALL_ASSETS.map((asset) => {
      const result = this.inspectAsset(asset);
      return {
        id: asset.id,
        label: asset.label,
        target: asset.target,
        sizeBytes: asset.sizeBytes,
        installed: result.installed,
        exists: result.exists,
        needsRepair: !result.installed && result.exists === true,
        reason: result.reason,
      };
    });
  }

  /** 已装资产清单（真实 SHA-256 校验 + 进程内缓存）。 */
  installedAssets() {
    const out = [];
    for (const asset of VOICE_INSTALL_ASSETS) {
      const targetPath = path.join(this.voiceDir, asset.target);
      const result = this.inspectAsset(asset);
      if (result.installed) {
        out.push({
          id: asset.id,
          label: asset.label,
          path: targetPath,
          sizeBytes: asset.sizeBytes,
        });
      }
    }
    return out;
  }

  /** 模型资产是否全部就位（引擎是否可用由调用方另行判断）。 */
  isReady() {
    return this.installedAssets().length === VOICE_INSTALL_ASSETS.length;
  }
}
