import { t } from '@shared/i18n/index.js';

/**
 * 录音：MediaRecorder → 16kHz 单声道 Float32 PCM。
 *
 * 麦克风权限由主进程**按需临时放行**（点按钮时 grant，录完 revoke），
 * 不做常驻放开。录音最长 5 分钟，超时自动停。
 */

export interface RecordingResult {
  /** 16kHz 单声道 PCM。 */
  samples: Float32Array;
  sampleRate: number;
  durationSeconds: number;
}

const TARGET_SAMPLE_RATE = 16_000;
const MAX_RECORD_MS = 5 * 60 * 1000;

export class VoiceRecorder {
  private cancelled = false;
  onError: ((error: Error) => void) | null = null;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private timer: number | null = null;
  /**
   * 5 分钟硬上限触发时的回调。没有它时定时器内部 `this.stop()` 会静默把录音停掉，
   * 界面仍停在「录音中」、计时继续涨，用户点停止时抛「当前没有进行中的录音」，
   * 最后一段音频直接丢失（2026-11-19 复核登记）。
   */
  onAutoStop: (() => void) | null = null;
  /** 电平分析：复用录音同一条流，不另开麦克风。 */
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  /**
   * 电平采样缓冲。显式基于 ArrayBuffer 构造：TS 5.9 起 Uint8Array 带缓冲泛型，
   * `new Uint8Array(n)` 推断成 ArrayBufferLike，无法直接喂给 getByteTimeDomainData。
   */
  private levelBuffer: Uint8Array<ArrayBuffer> | null = null;

  get recording(): boolean {
    return this.recorder !== null;
  }

  /**
   * 当前输入电平 0–1（RMS 归一）。没有录音或分析不可用时返回 0。
   * 只用于界面电平条；不是内容真源。
   */
  getLevel(): number {
    const analyser = this.analyser;
    const buffer = this.levelBuffer;
    if (!analyser || !buffer) return 0;
    analyser.getByteTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const centered = (buffer[i]! - 128) / 128;
      sum += centered * centered;
    }
    return Math.min(1, Math.sqrt(sum / buffer.length) * 3);
  }

  /** 开始录音；返回实际使用的 MIME 类型（用于排障）。 */
  async start(): Promise<{ mimeType: string }> {
    if (this.recorder) {
      throw new Error(t('workbench.voiceRecorderAlreadyRecording'));
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(t('workbench.voiceRecorderMicrophoneUnavailable'));
    }
    this.cancelled = false;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (this.cancelled) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error(t('workbench.voiceRecorderNoRecording'));
    }
    this.stream = stream;

    // 优先 opus/webm；Safari 系退回默认
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    const mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
    try {
      this.recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch (error) {
      this.cancel();
      throw error;
    }
    this.chunks = [];
    this.recorder.ondataavailable = (e) => {
      if (e.data.size > 0) this.chunks.push(e.data);
    };
    const recorder = this.recorder;
    const captureEndedUnexpectedly = () => {
      if (this.recorder !== recorder) return;
      this.cancel();
      this.onError?.(new Error(t('workbench.voiceRecorderRecordingFailed')));
    };
    recorder.onerror = captureEndedUnexpectedly;
    recorder.onstop = captureEndedUnexpectedly;
    try {
      this.recorder.start();
    } catch (error) {
      this.cancel();
      throw error;
    }
    this.startedAt = Date.now();

    // 电平分析：同一路流，不影响录音本身；不可用时静默降级（只是没有电平条）。
    try {
      const AudioCtx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        try {
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          source.connect(analyser);
          this.audioCtx = ctx;
          this.analyser = analyser;
          this.levelBuffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));
        } catch (err) {
          // 建图失败：立刻关掉刚创建的 ctx，别把音频设备占着。
          void ctx.close().catch(() => undefined);
          throw err;
        }
      }
    } catch {
      // 电平条缺失不影响录音与转写
    }

    // 硬上限：防止忘了停。触发时先通知调用方（内联条要把 UI 切到转写态），
    // 再由调用方决定是否走同一条 stop() 链路——不能在这里静默停掉。
    this.timer = window.setTimeout(() => {
      this.timer = null;
      const notify = this.onAutoStop;
      if (notify) {
        notify();
        return;
      }
      // 没有监听者才兜底自停（保持原行为，避免录音无限跑）
      void this.stop().catch(() => {
        /* 超时自动停失败时由调用方的错误处理兜底 */
      });
    }, MAX_RECORD_MS);

    return { mimeType: this.recorder.mimeType || mimeType || '(default)' };
  }

  /** 停止录音并解码成 16kHz 单声道 PCM。 */
  async stop(): Promise<RecordingResult> {
    const recorder = this.recorder;
    const stream = this.stream;
    if (!recorder) {
      throw new Error(t('workbench.voiceRecorderNoRecording'));
    }
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(this.chunks, { type: recorder.mimeType }));
      recorder.onerror = () => reject(new Error(t('workbench.voiceRecorderRecordingFailed')));
      recorder.stop();
    }).finally(() => {
      if (this.recorder === recorder) {
        this.recorder = null;
        this.chunks = [];
        this.disposeAnalysis();
        stream?.getTracks().forEach((track) => track.stop());
        this.stream = null;
      }
    });

    const durationSeconds = Math.max(0, (Date.now() - this.startedAt) / 1000);
    if (blob.size < 1024) {
      throw new Error(t('workbench.voiceRecorderSilentRecording'));
    }

    const samples = await decodeToMono16k(blob);
    return { samples, sampleRate: TARGET_SAMPLE_RATE, durationSeconds };
  }

  /** 取消录音（丢弃数据）。 */
  cancel(): void {
    this.cancelled = true;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      this.recorder?.stop();
    } catch {
      // 已经停了就忽略
    }
    this.recorder = null;
    this.chunks = [];
    this.disposeAnalysis();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  /** 释放电平分析资源（AudioContext 必须显式关闭，否则占用音频设备）。 */
  private disposeAnalysis(): void {
    this.analyser = null;
    this.levelBuffer = null;
    const ctx = this.audioCtx;
    this.audioCtx = null;
    if (ctx) void ctx.close().catch(() => undefined);
  }
}

/** 用 WebAudio 解码并重采样到 16kHz 单声道。 */
async function decodeToMono16k(blob: Blob): Promise<Float32Array> {
  const arrayBuffer = await blob.arrayBuffer();
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error(t('workbench.voiceRecorderDecodeUnavailable'));
  }
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    // OfflineAudioContext 做重采样：源采样率 → 16k，单声道
    const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0).slice();
  } finally {
    void ctx.close();
  }
}
