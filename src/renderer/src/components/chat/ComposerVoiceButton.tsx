import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, Loader2, Mic } from 'lucide-react';
import { renderComposerFeedback, type ComposerFeedback } from './composer-model';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { VoiceRecorder, type RecordingResult } from '@renderer/services/voice-recorder';

const VOICE_PLUGIN_ID = 'voice-input';
/** 低于这个时长视为误触：明确提示，不硬塞一条空转写。 */
const MIN_RECORD_MS = 400;
/**
 * 声波采样节流（3.0-R12-1）：60fps 连续 setState 会让整个输入台每帧重渲染。
 * 50ms ≈ 20fps 已够「跟手」，且把重渲染压到原来的 1/3 以内。
 */
const METER_SAMPLE_MS = 50;
/** 时长文本刷新节流：1s 粒度足够，不再每帧拼字符串。 */
const ELAPSED_TICK_MS = 500;
/** 三柱声波：只用 scaleY + opacity，纯合成层，零重排。 */
const WAVE_BAR_SCALES = [0.55, 1, 0.7] as const;
let microphoneOwner: symbol | null = null;

type VoiceInlineState = 'idle' | 'connecting' | 'recording' | 'transcribing';

function formatElapsedTimer(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export interface ComposerVoiceButtonProps {
  /** 转写结果插入正文（多段按行拼）。 */
  onSegments: (texts: string[]) => void;
  /** 未安装引擎时打开向导（保留 VoicePanel 安装引导）。 */
  onRequestInstall: () => void;
  /** 点击瞬间探测引擎是否已安装；未装则走向导，不开录。 */
  checkInstalled?: () => Promise<boolean>;
  disabled?: boolean;
  size?: 'md' | 'sm';
  cancelSignal?: number | string;
  cancelRef?: React.MutableRefObject<(() => void) | null>;
  buttonRef?: React.Ref<HTMLButtonElement>;
}

/**
 * 原位三态语音录制按钮。
 *
 * 三态**同格原位变身**：待机 `🎤` → 录音朱砂红三柱声波圆钮 → 转写轻量旋转；
 * 高度与其余按钮位移严格 `0px`（容器按规格固定，内部只换图形，不换尺寸）。
 *
 * 保留底层约束：`Esc` 取消并立即撤销麦克风；卸载即撤销（防幽灵麦）。
 */
export const ComposerVoiceButton: React.FC<ComposerVoiceButtonProps> = ({
  onSegments,
  buttonRef,
  onRequestInstall,
  checkInstalled,
  disabled = false,
  size = 'md',
  cancelSignal,
  cancelRef,
}) => {
  const { t } = useI18n();
  const [state, setState] = useState<VoiceInlineState>('idle');
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<ComposerFeedback | null>(null);
  const operation = useRef<{
    owner: symbol;
    cancelled: boolean;
    phase: Exclude<VoiceInlineState, 'idle'>;
    recorder?: VoiceRecorder;
    releaseMic?: () => Promise<void>;
    timers?: [number, number];
    startedAt: number;
  } | null>(null);

  const stopMeter = (current: NonNullable<typeof operation.current>) => {
    current.timers?.forEach((timer) => window.clearInterval(timer));
    current.timers = undefined;
  };

  const cancelOperation = useCallback(() => {
    const current = operation.current;
    if (!current) return;
    current.cancelled = true;
    stopMeter(current);
    current.recorder?.cancel();
    void current.releaseMic?.();
    if (microphoneOwner === current.owner) microphoneOwner = null;
    operation.current = null;
  }, []);

  useLayoutEffect(() => {
    setState('idle');
    if (cancelRef) cancelRef.current = cancelOperation;
    return () => {
      if (cancelRef?.current === cancelOperation) cancelRef.current = null;
      cancelOperation();
    };
  }, [cancelOperation, cancelSignal, cancelRef]);

  useEffect(() => {
    if (state === 'idle') return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelOperation();
      setState('idle');
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [cancelOperation, state]);

  useEffect(() => {
    if (!error) return undefined;
    const timer = window.setTimeout(() => setError(null), 4000);
    return () => window.clearTimeout(timer);
  }, [error]);

  const stop = async (current: NonNullable<typeof operation.current>) => {
    if (current.phase !== 'recording' || !current.recorder) return;
    current.phase = 'transcribing';
    setState('transcribing');
    stopMeter(current);
    const recordedMs = Date.now() - current.startedAt;
    try {
      const result: RecordingResult = await current.recorder.stop();
      await current.releaseMic?.();
      if (current.cancelled) return;
      if (recordedMs < MIN_RECORD_MS) {
        setError({ resolve: () => t('workbench.voiceTooShort') });
        return;
      }
      const bridge = getBridgeOrNull();
      if (!bridge?.invokePlugin) {
        setError({ resolve: () => t('workbench.voiceTranscriptionUnavailable') });
        return;
      }
      const res = (await bridge.invokePlugin({
        pluginId: VOICE_PLUGIN_ID,
        method: 'transcribePcm',
        args: { samples: Array.from(result.samples), sampleRate: result.sampleRate, language: 'zh' },
      })) as { text: string; segments?: Array<{ start: number; text: string }> };
      if (current.cancelled) return;
      const segments = (res.segments ?? []).map((item) => item.text.trim()).filter(Boolean);
      const texts = segments.length > 0 ? segments : [(res.text ?? '').trim()].filter(Boolean);
      if (texts.length > 0) onSegments(texts);
      else setError({ resolve: () => t('workbench.voiceNoSpeech') });
    } catch (err) {
      current.recorder.cancel();
      await current.releaseMic?.();
      if (!current.cancelled) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (operation.current === current) operation.current = null;
      if (!current.cancelled) setState('idle');
    }
  };

  const start = async () => {
    const current: NonNullable<typeof operation.current> = {
      owner: Symbol(), cancelled: false, phase: 'connecting', startedAt: 0,
    };
    operation.current = current;
    setError(null);
    setState('connecting');
    const { owner } = current;
    try {
      const installed = await checkInstalled?.();
      if (current.cancelled) return;
      if (installed === false) {
        onRequestInstall();
        return;
      }
      const bridge = getBridgeOrNull();
      if (!bridge?.grantMicrophone) {
        setError({ resolve: () => t('workbench.voiceCannotRequestMicrophone') });
        return;
      }
      if (microphoneOwner !== null) {
        setError({ resolve: () => t('workbench.voiceRecorderAlreadyRecording') });
        return;
      }
      microphoneOwner = owner;
      // 主进程按窗口授权。撤销与申请按顺序发出，避免迟到的旧回执撤掉下一次录音。
      const granting = bridge.grantMicrophone();
      let revoked: Promise<void> | undefined;
      current.releaseMic = () => revoked ??= (async () => {
        try {
          await bridge.revokeMicrophone?.();
        } catch {
          // 窗口销毁时 IPC 可能已经断开。
        } finally {
          if (microphoneOwner === owner) microphoneOwner = null;
        }
      })();
      const grant = await granting;
      if (current.cancelled) return;
      if (!grant.granted) {
        current.releaseMic = undefined;
        setError({ resolve: () => t('workbench.voiceMicrophoneDeniedHelp') });
        return;
      }
      const recorder = new VoiceRecorder();
      current.recorder = recorder;
      await recorder.start();
      if (current.cancelled) return;
      current.phase = 'recording';
      current.startedAt = Date.now();
      recorder.onAutoStop = () => {
        if (current.cancelled || operation.current !== current) return;
        setError({ resolve: () => t('workbench.voiceTimeLimit') });
        void stop(current);
      };
      recorder.onError = (err) => {
        if (operation.current !== current || current.cancelled) return;
        cancelOperation();
        setError(err.message);
        setState('idle');
      };
      setLevel(0);
      setElapsedMs(0);
      setState('recording');
      current.timers = [
        window.setInterval(() => setLevel(recorder.getLevel()), METER_SAMPLE_MS),
        window.setInterval(() => setElapsedMs(Date.now() - current.startedAt), ELAPSED_TICK_MS),
      ];
    } catch (err) {
      if (!current.cancelled) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (current.phase === 'connecting') {
        current.recorder?.cancel();
        await current.releaseMic?.();
        if (microphoneOwner === owner) microphoneOwner = null;
        if (operation.current === current) operation.current = null;
        if (!current.cancelled) setState('idle');
      }
    }
  };

  const handleClick = () => {
    const current = operation.current;
    if (current?.phase === 'recording') void stop(current);
    else if (!current && !disabled) void start();
  };

  const compact = size === 'sm';
  const icon = compact ? 'icon-14' : 'icon-16';
  const recording = state === 'recording';
  const label = state === 'transcribing'
    ? t('workbench.voiceTranscribing')
    : recording
      ? t('workbench.voiceStopRecording')
      : t('chat.composerVoice');
  const barFactor = Math.max(0.18, Math.min(1, level));

  return (
    <div className="composer-voice-slot" style={compact ? { width: 28, height: 28 } : undefined} data-voice-state={state}>
      <button
        type="button"
        ref={buttonRef}
        data-composer-voice-button="true"
        aria-label={label}
        title={error ? renderComposerFeedback(error) : label}
        aria-pressed={recording || undefined}
        disabled={(disabled && !recording) || state === 'transcribing' || state === 'connecting'}
        onClick={handleClick}
        className={[
          compact ? 'h-7 w-7' : 'h-9 w-9',
          'inline-flex shrink-0 items-center justify-center rounded-[var(--radius-control)]',
          'control-press cursor-pointer disabled:opacity-40 disabled:pointer-events-none',
          recording
            ? 'composer-voice-recording text-[var(--status-danger)]'
            : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
        ].join(' ')}
      >
        {state === 'transcribing' ? (
          <Loader2 className={`${icon} animate-spin`} aria-hidden="true" />
        ) : recording ? (
          <span className="composer-voice-wave" style={compact ? { transform: 'scale(0.8)' } : undefined} aria-hidden="true">
            {WAVE_BAR_SCALES.map((scale, index) => (
              <span
                key={index}
                className="composer-voice-wave-bar"
                style={{ transform: `scaleY(${Math.max(0.18, barFactor * scale)})` }}
              />
            ))}
          </span>
        ) : state === 'connecting' ? (
          <Loader2 className={`${icon} animate-spin opacity-70`} aria-hidden="true" />
        ) : (
          <Mic className={icon} aria-hidden="true" />
        )}
      </button>
      {recording ? (
        <span className="composer-voice-elapsed tabular-nums" aria-live="polite">
          {formatElapsedTimer(elapsedMs)}
        </span>
      ) : null}
      {error ? (
        <span role="status" className="composer-voice-error text-[var(--status-danger)]">
          <CircleAlert className="icon-12 shrink-0" aria-hidden="true" />
          <span className="truncate">{renderComposerFeedback(error)}</span>
        </span>
      ) : null}
    </div>
  );
};
