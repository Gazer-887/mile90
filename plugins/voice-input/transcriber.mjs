/**
 * 语音转写：Silero VAD 切段 + SenseVoice 逐段识别（ITN 自带标点）。
 *
 * 为什么这样组合（已核实）：
 * - VAD 按语音起止切分 → 天然「分段」，每段带起始时间戳。
 * - SenseVoice **2024-07-17** + `useInverseTextNormalization: 1` → 每段自带逗号句号。
 * - 中文拼接用换行（官方 dsh 用空格，中文会粘成一长串）。
 *
 * 引擎：sherpa-onnx-node（随插件依赖安装）。模型与 VAD 由安装器下载，不随包分发。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

/** 引擎/模型不可用时抛出可读原因，不静默返回空文本。 */
export class VoiceEngineUnavailableError extends Error {}

// UX-19：模块级缓存 OfflineRecognizer 单例，避免每次语音转写重新从磁盘加载 239 MB 的 SenseVoice 模型。
let cachedRecognizer = null;
let cachedRecognizerKey = '';

/**
 * 清空离线语音识别器单例缓存（插件停用时调用，释放模型内存）。
 */
export function resetTranscriberCache() {
  cachedRecognizer = null;
  cachedRecognizerKey = '';
}

function loadSherpa(pluginDir) {
  // 引擎装在插件自己的 node_modules 里，不污染主程序依赖
  const req = createRequire(path.join(pluginDir, 'index.mjs'));
  try {
    return req('sherpa-onnx-node');
  } catch {
    throw new VoiceEngineUnavailableError(
      '离线语音引擎不可用。请重新安装九十里路，或在设置 → 插件中确认语音输入已启用。',
    );
  }
}

/**
 * 转写一段 16kHz 单声道 Float32 PCM。
 * @returns {{ segments: Array<{start:number,text:string}>, text: string, durationSeconds: number, engine: string }}
 */
export function transcribe(options) {
  const sampleRate = options.sampleRate ?? 16_000;
  const modelDir = path.join(options.voiceDir, 'models', 'sensevoice-2024-07-17');
  const modelPath = path.join(modelDir, 'model.int8.onnx');
  const tokensPath = path.join(modelDir, 'tokens.txt');
  const vadPath = path.join(options.voiceDir, 'models', 'vad', 'silero_vad.onnx');

  for (const [label, file] of [
    ['模型', modelPath],
    ['词表', tokensPath],
    ['VAD', vadPath],
  ]) {
    if (!fs.existsSync(file)) {
      throw new VoiceEngineUnavailableError(
        `语音${label}未安装（缺少 ${path.basename(file)}）。请在设置 → 插件 → 语音输入中点击「下载语音模型」。`,
      );
    }
  }

  const sherpa = loadSherpa(options.pluginDir);

  // 1) VAD 切段：这是「分段」的来源。
  // 必须按 windowSize 分块喂入 —— 一次性灌整段时 Silero 只会在末尾触发一次，
  // 切出来的段起点落在音频尾部（实测 start=84064/89472），前半段全被当成非语音。
  const WINDOW = 512;
  const vad = new sherpa.Vad(
    {
      sileroVad: {
        model: vadPath,
        threshold: 0.5,
        minSilenceDuration: 0.35,
        minSpeechDuration: 0.25,
        maxSpeechDuration: 20,
        windowSize: WINDOW,
      },
      sampleRate,
      numThreads: 1,
      debug: 0,
    },
    // bufferSizeInSeconds：留足整段音频 + 余量，否则内部缓冲会截断
    Math.max(30, options.samples.length / sampleRate + 10),
  );

  const rawSegments = [];
  for (let offset = 0; offset < options.samples.length; offset += WINDOW) {
    vad.acceptWaveform(options.samples.subarray(offset, offset + WINDOW));
    while (!vad.isEmpty()) {
      // UX-19：Electron 44 V8 沙箱禁止 External Buffer，传 false 返回 V8 堆内拥有的 Float32Array 拷贝。
      const seg = vad.front(false);
      rawSegments.push({ start: seg.start, samples: seg.samples });
      vad.pop();
    }
  }
  vad.flush();
  while (!vad.isEmpty()) {
    const seg = vad.front(false);
    rawSegments.push({ start: seg.start, samples: seg.samples });
    vad.pop();
  }
  vad.clear();

  // SenseVoice 支持 language: 'auto'，由模型自动检测语种；不再硬编码中文。
  const language = options.language ?? 'auto';
  const cacheKey = `${modelPath}|${tokensPath}|${sampleRate}|${language}`;
  if (!cachedRecognizer || cachedRecognizerKey !== cacheKey) {
    cachedRecognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: modelPath,
          language,
          // 关键：开 ITN 才有标点（2024-07-17 版支持；2025-09-09 版不支持）
          useInverseTextNormalization: 1,
        },
        tokens: tokensPath,
        numThreads: 2,
        debug: 0,
        provider: 'cpu',
      },
    });
    cachedRecognizerKey = cacheKey;
  }
  const recognizer = cachedRecognizer;

  const segments = [];
  let detectedLanguage = null;
  try {
    for (const seg of rawSegments) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate, samples: seg.samples });
      // sherpa-onnx-node 的离线识别要显式 decode 一次，再取结果
      recognizer.decode(stream);
      const result = recognizer.getResult(stream);
      const text = (result?.text ?? '').trim();
      if (result?.lang && !detectedLanguage) {
        detectedLanguage = String(result.lang).trim().replace(/^<\|([a-z-]+)\|>$/iu, '$1') || null;
      }
      if (text) {
        segments.push({ start: seg.start / sampleRate, text });
      }
    }
  } finally {
    // recognizer 由 GC 回收（该版本没有显式 free）
  }

  const durationSeconds = options.samples.length / sampleRate;
  return {
    segments,
    // 中文用换行：空格会把中文粘成一串
    text: segments.map((s) => s.text).join('\n'),
    durationSeconds,
    language: detectedLanguage ?? (language === 'auto' ? null : language),
    engine: 'sherpa-onnx-node/sensevoice-2024-07-17+silero-vad',
  };
}
