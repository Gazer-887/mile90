/**
 * 语音输入插件入口。
 *
 * 职责边界（2026-11-17 产品裁决）：
 * **插件做安装通道与能力接口，不做模型本体。**
 * 引擎依赖（sherpa-onnx-node）随插件装，模型由用户点「安装」按流程下载，
 * 不随安装包分发、不进仓库。
 */

import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VoiceInstaller } from './installer.mjs';
import { transcribe, resetTranscriberCache, VoiceEngineUnavailableError } from './transcriber.mjs';
import { VOICE_INSTALL_ASSETS, SHERPA_ONNX_NODE_VERSION } from './assets.mjs';

let installer = null;
let ctx = null;
let transcribeChild = null;
let transcribeSeq = 0;
const transcribePending = new Map();
const TRANSCRIBE_TIMEOUT_MS = 5 * 60 * 1000;
const WORKER_FLAG = 'JSLL_VOICE_INPUT_WORKER';

/** 插件根目录（本文件所在目录）。 */
function pluginDir() {
  return path.dirname(fileURLToPath(import.meta.url));
}

/** 语音数据目录：`<插件数据目录>/voice`（模型装在这里）。 */
function voiceDir() {
  return path.join(ctx?.dataDir ?? path.join(pluginDir(), 'data'), 'voice');
}

function engineInstalled() {
  return fs.existsSync(path.join(pluginDir(), 'node_modules', 'sherpa-onnx-node'));
}

/** 读取插件声明式配置（默认语言等）；配置缺失或损坏时回退安全默认值。 */
function readConfig() {
  const defaults = { language: 'auto' };
  if (!ctx?.dataDir) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'config.json'), 'utf8'));
    const values = raw && typeof raw.values === 'object' && raw.values !== null ? raw.values : {};
    const language = typeof values.language === 'string' ? values.language.trim() : '';
    return { language: ['auto', 'zh', 'en', 'ja', 'ko', 'yue'].includes(language) ? language : 'auto' };
  } catch {
    return defaults;
  }
}

/**
 * 语言解析：配置固定语种优先；没有显式配置时默认自动检测。
 * 旧界面固定传 'zh'，这里不再让它压过自动检测。
 */
function resolveLanguage(input) {
  const configured = readConfig().language;
  if (configured && configured !== 'auto') return configured;
  const requested = typeof input?.language === 'string' ? input.language.trim() : '';
  if (requested && requested !== 'auto' && requested !== 'zh') return requested;
  return 'auto';
}

function failPendingTranscriptions(message) {
  for (const [id, pending] of transcribePending) {
    clearTimeout(pending.timer);
    pending.reject(new Error(message));
    transcribePending.delete(id);
  }
}

function shutdownTranscribeChild() {
  const child = transcribeChild;
  transcribeChild = null;
  failPendingTranscriptions('语音转写进程已停止。');
  if (!child) return;
  try {
    child.kill();
  } catch {
    // 已退出或无法结束时忽略。
  }
}

function ensureTranscribeChild() {
  if (transcribeChild && transcribeChild.connected) return transcribeChild;
  const child = fork(fileURLToPath(import.meta.url), [], {
    env: { ...process.env, [WORKER_FLAG]: '1', ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
  });
  child.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    const pending = transcribePending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    transcribePending.delete(message.id);
    if (message.ok === true) pending.resolve(message.result);
    else pending.reject(new Error(typeof message.error === 'string' ? message.error : '语音转写失败。'));
  });
  child.on('exit', () => {
    if (transcribeChild === child) transcribeChild = null;
    failPendingTranscriptions('语音转写进程已退出，请重试。');
  });
  child.on('error', () => {
    if (transcribeChild === child) transcribeChild = null;
    failPendingTranscriptions('语音转写进程启动失败，请重试。');
  });
  transcribeChild = child;
  return child;
}

/** 239 MB 模型推理放到独立子进程，主进程只负责收发消息。 */
function transcribeInChild(payload) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = ensureTranscribeChild();
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const id = ++transcribeSeq;
    const timer = setTimeout(() => {
      transcribePending.delete(id);
      reject(new Error('语音转写超时，请重试。'));
    }, TRANSCRIBE_TIMEOUT_MS);
    transcribePending.set(id, { resolve, reject, timer });
    try {
      child.send({ type: 'transcribe', id, options: payload });
    } catch (err) {
      clearTimeout(timer);
      transcribePending.delete(id);
      shutdownTranscribeChild();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** 子进程模式：常驻加载模型并处理转写请求。 */
function startTranscribeWorker() {
  if (typeof process.on !== 'function' || typeof process.send !== 'function') return;
  process.on('message', (message) => {
    if (!message || message.type !== 'transcribe' || typeof message.id !== 'number') return;
    try {
      const result = transcribe(message.options);
      process.send({ type: 'result', id: message.id, ok: true, result });
    } catch (err) {
      process.send({
        type: 'result',
        id: message.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  process.send({ type: 'ready' });
}

/**
 * 旧安装目录模型无痛迁移（T-25）：
 * 早期版本把约 240 MB 语音模型存在 `<pluginDir>/data/voice`（覆盖安装会被清空）。
 * 迁至 `<dataDir>/plugin-data/voice-input/voice` 后，激活时若目标缺文件而旧目录有完整资产，
 * 以 `.part` → 原子重命名方式安全复制过去，避免用户重装后重新下载。
 * 全程异步：约 240 MB 复制不能阻塞 Electron 主进程事件循环（否则窗口会假死）。
 */
async function migrateLegacyVoiceAssets(targetVoiceDir) {
  const legacyVoiceDir = path.join(pluginDir(), 'data', 'voice');
  if (path.resolve(targetVoiceDir) === path.resolve(legacyVoiceDir)) {
    return;
  }
  if (!fs.existsSync(legacyVoiceDir)) {
    return;
  }
  for (const asset of VOICE_INSTALL_ASSETS) {
    const src = path.join(legacyVoiceDir, asset.target);
    const dst = path.join(targetVoiceDir, asset.target);
    const part = `${dst}.part`;
    try {
      const dstStat = await fs.promises.stat(dst).catch(() => null);
      if (dstStat && dstStat.isFile() && dstStat.size === asset.sizeBytes) {
        continue;
      }
      const srcStat = await fs.promises.stat(src).catch(() => null);
      if (!srcStat || !srcStat.isFile() || srcStat.size !== asset.sizeBytes) {
        continue;
      }
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      await fs.promises.copyFile(src, part);
      await fs.promises.rename(part, dst);
    } catch {
      await fs.promises.unlink(part).catch(() => {
        // 清理失败忽略，后续由安装流程接管
      });
    }
  }
}

export async function activate(context) {
  ctx = context;
  const dir = voiceDir();
  await fs.promises.mkdir(dir, { recursive: true });
  installer = new VoiceInstaller({ voiceDir: dir });
  await migrateLegacyVoiceAssets(dir);
}

export function deactivate() {
  resetTranscriberCache();
  shutdownTranscribeChild();
  installer?.cancel();
  installer = null;
  ctx = null;
}

/** 引擎 + 模型是否都就位（模型按真实 SHA-256 校验）。 */
export function status() {
  const assets = installer ? installer.installedAssets() : [];
  const assetStatuses = installer ? installer.assetStatuses() : [];
  const engine = engineInstalled();
  const ready = assets.length === VOICE_INSTALL_ASSETS.length && engine;
  return {
    installed: ready,
    engineId: engine ? `sherpa-onnx-node@${SHERPA_ONNX_NODE_VERSION}` : null,
    engineLabel: engine ? '本地离线语音' : null,
    message: ready
      ? '离线语音已就绪'
      : engine
        ? assetStatuses.some((asset) => asset.needsRepair)
          ? '语音模型校验未通过，需要重新下载修复'
          : '语音模型尚未下载完成'
        : '语音引擎未安装',
    assets,
    assetsReady: assets.length,
    totalAssets: VOICE_INSTALL_ASSETS.length,
    assetStatuses,
  };
}

/** 开始下载语音模型（支持 force 重新下载修复损坏文件）。 */
export function install(options = {}) {
  if (!installer) {
    return { started: false, message: '插件尚未激活' };
  }
  return installer.start({ force: options?.force === true });
}

/** 取消正在进行的语音模型下载。 */
export function cancelInstall() {
  return installer ? installer.cancel() : { cancelled: false };
}

/**
 * 下载进度。
 *
 * 内存里的进度只在本次进程有效：重启后 installer 的 status 回到 idle，
 * 但模型文件其实还在。所以这里用真实资产检查兜底——否则界面会出现
 * 「status 说已就绪、installStatus 说没装」的自相矛盾。
 */
export function installStatus() {
  const mem = installer
    ? installer.getStatus()
    : { active: false, done: false, phase: 'idle', pct: 0, bytes: 0, total: 0, error: null };
  if (mem.active) return mem;
  const st = status();
  if (st.installed) {
    const bytes = (st.assets ?? []).reduce((sum, a) => sum + (a.sizeBytes ?? 0), 0);
    return { ...mem, done: true, phase: 'installed', bytes, total: bytes, pct: 100 };
  }
  return mem;
}

/**
 * 转写一段 16kHz 单声道 Float32 PCM。
 * 模型推理在独立子进程中执行，避免 239 MB 模型阻塞主进程事件循环。
 */
export async function transcribePcm(input) {
  if (!installer) {
    throw new VoiceEngineUnavailableError('插件尚未激活');
  }
  const st = status();
  if (!st.installed) {
    throw new VoiceEngineUnavailableError(st.message);
  }
  const raw = input?.samples;
  const samples =
    raw instanceof Float32Array ? raw : Float32Array.from(Array.isArray(raw) ? raw : []);
  return transcribeInChild({
    pluginDir: pluginDir(),
    voiceDir: voiceDir(),
    samples,
    sampleRate: input?.sampleRate ?? 16_000,
    language: resolveLanguage(input),
  });
}

if (process.env[WORKER_FLAG] === '1') {
  startTranscribeWorker();
}

export default { activate, deactivate, status, install, cancelInstall, installStatus, transcribePcm };
