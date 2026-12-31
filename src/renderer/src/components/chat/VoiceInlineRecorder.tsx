import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Loader2, X } from 'lucide-react';
import { renderComposerFeedback, type ComposerFeedback } from './composer-model';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { VoiceRecorder, type RecordingResult } from '@renderer/services/voice-recorder';

const VOICE_PLUGIN_ID = 'voice-input';
/** 低于这个时长视为误触：明确提示，不硬塞一条空转写。 */
const MIN_RECORD_MS = 400;
const METER_BAR_HEIGHTS = [
  'h-1.5',
  'h-2',
  'h-2.5',
  'h-3.5',
  'h-3',
  'h-3.5',
  'h-2.5',
  'h-1.5',
] as const;

type VoiceInlineState = 'idle' | 'connecting' | 'recording' | 'transcribing';

function formatElapsedTimer(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * 输入台独立的底部录音条（U-05 + UX-01 + UX-19）。
 * - 打开时独占底栏整行，给模型和发送按钮留出空间；
 * - 引擎已安装时默认 autoStart：点麦克风一步即录，点「完成」立刻停录转写并收起；
 * - Esc / × 明确取消录音并立即撤销麦克风权限。
 */
export const VoiceInlineRecorder: React.FC<{
  onSegments: (texts: string[]) => void;
  onClose: () => void;
  autoStart?: boolean;
  autoCloseOnSuccess?: boolean;
}> = ({
  onSegments,
  onClose,
  autoStart = true,
  autoCloseOnSuccess = true,
}) => {
  const { t } = useI18n();
  const [state, setState] = useState<VoiceInlineState>('idle');
  const stateRef = useRef<VoiceInlineState>('idle');
  const [error, setError] = useState<ComposerFeedback | null>(null);
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const rowRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const rafRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const abortedRef = useRef(false);
  const autoStartedRef = useRef(false);
  const stopRef = useRef<() => Promise<void>>(async () => {});

  const updateState = useCallback((next: VoiceInlineState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const stopMeter = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setLevel(0);
  }, []);

  const releaseMic = useCallback(async () => {
    const bridge = getBridgeOrNull();
    await bridge?.revokeMicrophone?.().catch(() => undefined);
  }, []);

  const cancel = useCallback(() => {
    abortedRef.current = true;
    stopMeter();
    recorderRef.current?.cancel();
    recorderRef.current = null;
    void releaseMic();
    updateState('idle');
    setElapsedMs(0);
    setError(null);
  }, [releaseMic, stopMeter, updateState]);

  const stop = useCallback(async () => {
    const rec = recorderRef.current;
    if (!rec) return;
    stopMeter();
    const recordedMs = Date.now() - startedAtRef.current;
    updateState('transcribing');
    setError(null);
    try {
      const result: RecordingResult = await rec.stop();
      recorderRef.current = null;
      await releaseMic();

      if (recordedMs < MIN_RECORD_MS) {
        setError({ resolve: () => t('workbench.voiceTooShort') });
        updateState('idle');
        return;
      }

      const bridge = getBridgeOrNull();
      if (!bridge?.invokePlugin) {
        setError({ resolve: () => t('workbench.voiceTranscriptionUnavailable') });
        updateState('idle');
        return;
      }
      const res = (await bridge.invokePlugin({
        pluginId: VOICE_PLUGIN_ID,
        method: 'transcribePcm',
        args: {
          samples: Array.from(result.samples),
          sampleRate: result.sampleRate,
          language: 'zh',
        },
      })) as { text: string; segments?: Array<{ start: number; text: string }> };

      if (abortedRef.current) {
        updateState('idle');
        setElapsedMs(0);
        return;
      }

      const segments = (res.segments ?? [])
        .map((s) => s.text.trim())
        .filter((t) => t.length > 0);
      const texts = segments.length > 0 ? segments : [(res.text ?? '').trim()].filter(Boolean);

      if (texts.length === 0) {
        setError({ resolve: () => t('workbench.voiceNoSpeech') });
        updateState('idle');
        return;
      }
      onSegments(texts);
      updateState('idle');
      setElapsedMs(0);
      if (autoCloseOnSuccess) {
        onClose();
      }
    } catch (err) {
      await releaseMic();
      setError(err instanceof Error ? err.message : String(err));
      updateState('idle');
    }
  }, [autoCloseOnSuccess, onClose, onSegments, releaseMic, stopMeter, t, updateState]);

  stopRef.current = stop;

  const start = useCallback(async () => {
    if (stateRef.current === 'connecting' || stateRef.current === 'recording') {
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.grantMicrophone) {
      setError({ resolve: () => t('workbench.voiceCannotRequestMicrophone') });
      return;
    }
    setError(null);
    updateState('connecting');
    abortedRef.current = false;
    try {
      const grant = await bridge.grantMicrophone();
      if (abortedRef.current) {
        await releaseMic();
        return;
      }
      if (!grant.granted) {
        setError({ resolve: () => t('workbench.voiceMicrophoneDeniedHelp') });
        updateState('idle');
        return;
      }
      const recorder = new VoiceRecorder();
      recorderRef.current = recorder;
      recorder.onAutoStop = () => {
        setError({ resolve: () => t('workbench.voiceTimeLimit') });
        void stopRef.current();
      };
      await recorder.start();
      if (abortedRef.current) {
        recorder.cancel();
        if (recorderRef.current === recorder) recorderRef.current = null;
        await releaseMic();
        updateState('idle');
        return;
      }
      startedAtRef.current = Date.now();
      setElapsedMs(0);
      updateState('recording');

      const tick = () => {
        const rec = recorderRef.current;
        if (!rec) return;
        setLevel(rec.getLevel());
        setElapsedMs(Date.now() - startedAtRef.current);
        rafRef.current = window.requestAnimationFrame(tick);
      };
      rafRef.current = window.requestAnimationFrame(tick);
    } catch (err) {
      await releaseMic();
      setError(err instanceof Error ? err.message : String(err));
      updateState('idle');
    }
  }, [releaseMic, t, updateState]);

  // 挂载即自动开录（一步到位，UX-01）。
  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void start();
  }, [autoStart, start]);

  useEffect(() => {
    if (document.activeElement === document.body) rowRef.current?.focus();
  }, []);

  // Esc 取消并收起录音条。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      cancel();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [cancel, onClose]);

  // 卸载时停录音、撤权限，不留幽灵麦克风。
  useEffect(
    () => () => {
      abortedRef.current = true;
      stopMeter();
      recorderRef.current?.cancel();
      recorderRef.current = null;
      void releaseMic();
    },
    [releaseMic, stopMeter],
  );

  const timerLabel = formatElapsedTimer(elapsedMs);

  return (
    <div
      ref={rowRef}
      tabIndex={-1}
      className="flex h-8 w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[length:var(--fs-xs)]"
      role="group"
      aria-label={t('workbench.voiceControls')}
    >
      {error ? (
        <>
          <CircleAlert className="icon-12 shrink-0 text-[var(--status-danger)]" aria-hidden="true" />
          <span
            role="status"
            title={renderComposerFeedback(error)}
            className="min-w-0 flex-1 truncate text-[var(--status-danger)]"
          >
            {renderComposerFeedback(error)}
          </span>
          <button
            type="button"
            onClick={() => {
              cancel();
              onClose();
            }}
            aria-label={t('workbench.voiceCancelVoice')}
            title={t('workbench.voiceDismiss')}
            className="shrink-0 inline-flex items-center justify-center h-7 w-7 rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="icon-12" aria-hidden="true" />
          </button>
        </>
      ) : state === 'transcribing' ? (
        <>
          <Loader2
            className="icon-12 animate-spin text-[var(--text-secondary)] shrink-0"
            aria-hidden="true"
          />
          <span role="status" className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{t('workbench.voiceTranscribing')}</span>
          <button
            type="button"
            onClick={() => {
              cancel();
              onClose();
            }}
            aria-label={t('workbench.voiceCancelVoice')}
            title={t('workbench.voiceCancelEscape')}
            className="shrink-0 inline-flex items-center justify-center h-7 w-7 rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="icon-12" aria-hidden="true" />
          </button>
        </>
      ) : (
        <>
          <span
            className="h-2 w-2 rounded-full bg-[var(--status-danger)] motion-safe:animate-pulse [html[data-reduced-motion=true]_&]:animate-none shrink-0"
            aria-hidden="true"
          />
          <div
            className="inline-flex items-center gap-0.5 h-3.5 px-0.5"
            role="meter"
            aria-label={t('workbench.voiceInputLevel')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(level * 100)}
          >
            {METER_BAR_HEIGHTS.map((heightCls, idx) => {
              const threshold = (idx + 1) / METER_BAR_HEIGHTS.length;
              const active = state === 'recording' && level >= threshold * 0.6;
              return (
                <span
                  key={idx}
                  aria-hidden="true"
                  className={[
                    'w-0.5 rounded-full transition-colors duration-75',
                    heightCls,
                    active ? 'bg-[var(--status-danger)]' : 'bg-[var(--border-strong)]',
                  ].join(' ')}
                />
              );
            })}
          </div>
          <span className="mr-auto shrink-0 tabular-nums text-[var(--text-secondary)]">
            {timerLabel}
          </span>
          <button
            type="button"
            onClick={() => void stop()}
            disabled={state !== 'recording'}
            aria-label={t('workbench.voiceStopRecording')}
            className="shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-[var(--radius-control)] bg-[var(--accent)] text-[var(--accent-fg)] text-[length:var(--fs-xs)] font-medium cursor-pointer disabled:opacity-50"
          >
            <Check className="icon-12" aria-hidden="true" />
            {t('workbench.voiceDone')}
          </button>
          <button
            type="button"
            onClick={() => {
              cancel();
              onClose();
            }}
            aria-label={t('workbench.voiceCancelVoice')}
            title={t('workbench.voiceCancelRecording')}
            className="shrink-0 inline-flex items-center justify-center h-7 w-7 rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="icon-12" aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  );
};
