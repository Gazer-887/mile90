/**
 * 语音引擎与模型的资产清单（唯一真源）。
 *
 * 设计口径（2026-11-17 产品裁决）：
 * **插件做安装通道，不做模型本体** —— 引擎依赖与模型由用户按流程下载，
 * 不随安装包分发、不进仓库。这里只记录「从哪下、多大、SHA 是多少」。
 *
 * 模型选型依据（已核实）：
 * - SenseVoice **2024-07-17** 版自带标点（`useInverseTextNormalization: 1`）；
 *   **2025-09-09 版官方明确不支持标点**，不要用。
 * - VAD 用 Silero：天然切分语音段，是实现「分段」的关键，比按静音阈值硬切准。
 *
 * 所有资产必须有 SHA-256：没有 SHA 的资产一律拒绝安装（防半成品/被篡改）。
 * 三个哈希均为 2026-11-17 实测下载后计算，不是抄来的。
 */

export const VOICE_ASSET_BASE = 'https://huggingface.co';

/**
 * 镜像回退（只替换源站前缀，文件路径与 SHA-256 不变）。
 * 下载器会按「原站 → 镜像」顺序重试；任一来源成功且校验通过即可落地。
 */
export const VOICE_ASSET_MIRROR_BASES = ['https://hf-mirror.com'];

/** SenseVoice 2024-07-17 int8：自带标点，中英日韩粤。 */
export const SENSE_VOICE_MODEL = {
  id: 'sensevoice-2024-07-17-int8',
  label: 'SenseVoice Small（2024-07-17，int8）',
  url: `${VOICE_ASSET_BASE}/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx`,
  sizeBytes: 239_233_841,
  // HF 的 X-Linked-ETag 对 LFS 文件即 SHA-256（2026-11-17 实测核对）
  sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  target: 'models/sensevoice-2024-07-17/model.int8.onnx',
  note: '中文/英文/日文/韩文/粤语；自带标点与逆文本归一化。',
};

export const SENSE_VOICE_TOKENS = {
  id: 'sensevoice-tokens',
  label: 'SenseVoice tokens',
  url: `${VOICE_ASSET_BASE}/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt`,
  sizeBytes: 315_894,
  // 2026-11-17 下载实测
  sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  target: 'models/sensevoice-2024-07-17/tokens.txt',
  note: '模型词表，必须与模型文件同版本。',
};

/** Silero VAD：分段的核心。 */
export const SILERO_VAD = {
  id: 'silero-vad',
  label: 'Silero VAD',
  url: `${VOICE_ASSET_BASE}/csukuangfj/vad/resolve/main/silero_vad.onnx`,
  sizeBytes: 1_807_522,
  // 2026-11-17 下载实测
  sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
  target: 'models/vad/silero_vad.onnx',
  note: '检测语音起止，用来切分段落（分段的依据）。',
};

/** 引擎：sherpa-onnx-node 由插件自己的 package.json 安装，这里只记录版本钉。 */
export const SHERPA_ONNX_NODE_VERSION = '1.13.8';

/** 一次安装的全部可下载资产（模型 + 词表 + VAD）；引擎走 npm。 */
export const VOICE_INSTALL_ASSETS = [SENSE_VOICE_MODEL, SENSE_VOICE_TOKENS, SILERO_VAD];

export function totalDownloadBytes() {
  return VOICE_INSTALL_ASSETS.reduce((sum, a) => sum + a.sizeBytes, 0);
}
