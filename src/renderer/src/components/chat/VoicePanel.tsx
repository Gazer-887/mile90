import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Mic, Square, TriangleAlert } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { renderComposerFeedback, type ComposerFeedback } from './composer-model';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { VoiceRecorder, type RecordingResult } from '@renderer/services/voice-recorder';

const VOICE_PLUGIN_ID = 'voice-input';

interface VoiceStatusShape {
  installed: boolean;
  engineId?: string | null;
  assets?: Array<{ id: string; label: string; sizeBytes: number }>;
  totalAssets?: number;
}

interface InstallStatusShape {
  active: boolean;
  done: boolean;
  phase: string;
  pct: number;
  bytes: number;
  total: number;
  error: string | null;
}

function formatInstallPhase(phase: string, t: ReturnType<typeof useI18n>['t']): string {
  if (phase === '准备中') return t('workbench.voicePreparing');
  if (phase === '完成' || phase === 'installed') return t('workbench.voiceInstallationComplete');
  if (phase === '失败') return t('workbench.voiceInstallationFailed');
  if (phase.startsWith('下载 ')) return t('workbench.voiceAssetDownload', { asset: phase.slice('下载 '.length) });
  if (phase.endsWith(' 已安装')) return t('workbench.voiceAssetInstalled', { asset: phase.slice(0, -' 已安装'.length) });
  if (phase.endsWith(' 完成')) return t('workbench.voiceAssetComplete', { asset: phase.slice(0, -' 完成'.length) });
  return phase === 'idle' ? t('workbench.voiceInstalling') : phase;
}

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 语音输入面板：未装时是**可操作的安装向导**（不是死文案），
 * 装好后是录音与转写入口。
 *
 * 口径：插件做安装通道，模型不随包分发——用户点「安装」按流程下载。
 */
export const VoicePanel: React.FC<{
  onInsertText: (text: string) => void;
  onClose: () => void;
}> = ({ onInsertText, onClose }) => {
  const { t } = useI18n();
  const [status, setStatus] = useState<VoiceStatusShape | null>(null);
  const [install, setInstall] = useState<InstallStatusShape | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ComposerFeedback | null>(null);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorderRef = useRef<VoiceRecorder | null>(null);

  const bridge = getBridgeOrNull();

  const refreshStatus = useCallback(async () => {
    if (!bridge?.invokePlugin) {
      setError({ resolve: () => t('workbench.voicePluginUnavailable') });
      return;
    }
    try {
      const res = (await bridge.invokePlugin({
        pluginId: VOICE_PLUGIN_ID,
        method: 'status',
      })) as VoiceStatusShape;
      setStatus(res);
    } catch (err) {
      // 插件未启用/未安装：把原因说清楚，不假装「未安装引擎」
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [bridge, t]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // 安装中轮询进度（500ms）。
  useEffect(() => {
    const invoke = bridge?.invokePlugin;
    if (!install?.active || !invoke) return;
    const timer = window.setInterval(() => {
      void invoke({ pluginId: VOICE_PLUGIN_ID, method: 'installStatus' })
        .then((res) => {
          const next = res as InstallStatusShape;
          setInstall(next);
          if (!next.active) void refreshStatus();
        })
        .catch(() => {
          /* 单次轮询失败不打断 */
        });
    }, 500);
    return () => window.clearInterval(timer);
  }, [install?.active, bridge, refreshStatus]);

  const startInstall = useCallback(async () => {
    if (!bridge?.invokePlugin) return;
    setError(null);
    setBusy(true);
    try {
      const res = (await bridge.invokePlugin({
        pluginId: VOICE_PLUGIN_ID,
        method: 'install',
      })) as { started: boolean; message: string };
      if (!res.started) {
        if (res.message === '安装已在进行中') setError({ resolve: () => t('workbench.voiceAlreadyInstalling') });
        else if (res.message === '插件尚未激活') setError({ resolve: () => t('workbench.voicePluginInactive') });
        else setError(res.message);
      }
      const st = (await bridge.invokePlugin({
        pluginId: VOICE_PLUGIN_ID,
        method: 'installStatus',
      })) as InstallStatusShape;
      setInstall(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [bridge, t]);

  const [starting, setStarting] = useState(false);
  const busyRecordingRef = useRef(false);
  const lifecycleRef = useRef(0);

  useEffect(() => () => {
    lifecycleRef.current += 1;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.cancel();
      void bridge?.revokeMicrophone?.().catch(() => undefined);
    }
  }, [bridge]);

  const stopRecording = async () => {
    const recorder = recorderRef.current;
    if (!recorder || busyRecordingRef.current) return;
    busyRecordingRef.current = true;
    const lifecycle = lifecycleRef.current;
    setRecording(false);
    setTranscribing(true);
    setError(null);
    try {
      const result: RecordingResult = await recorder.stop();
      if (recorderRef.current === recorder) recorderRef.current = null;
      await bridge?.revokeMicrophone?.().catch(() => undefined);
      if (lifecycle !== lifecycleRef.current) return;
      if (!bridge?.invokePlugin) throw new Error(t('workbench.voicePluginUnavailable'));
      const res = (await bridge.invokePlugin({
        pluginId: VOICE_PLUGIN_ID,
        method: 'transcribePcm',
        args: {
          samples: Array.from(result.samples),
          sampleRate: result.sampleRate,
          language: 'zh',
        },
      })) as { text: string; segments: Array<{ start: number; text: string }> };
      if (lifecycle !== lifecycleRef.current) return;
      const text = (res.text ?? '').trim();
      if (!text) {
        setError({ resolve: () => t('workbench.voiceNothingTranscribed') });
        return;
      }
      onInsertText(text);
      onClose();
    } catch (err) {
      recorder.cancel();
      await bridge?.revokeMicrophone?.().catch(() => undefined);
      if (lifecycle === lifecycleRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (recorderRef.current === recorder) recorderRef.current = null;
      busyRecordingRef.current = false;
      if (lifecycle === lifecycleRef.current) setTranscribing(false);
    }
  };
  const stopRecordingRef = useRef(stopRecording);
  stopRecordingRef.current = stopRecording;

  const startRecording = async () => {
    if (busyRecordingRef.current || recorderRef.current) return;
    if (!bridge?.grantMicrophone) {
      setError({ resolve: () => t('workbench.voiceMicrophoneUnavailable') });
      return;
    }
    busyRecordingRef.current = true;
    setStarting(true);
    setError(null);
    const lifecycle = lifecycleRef.current;
    const recorder = new VoiceRecorder();
    try {
      const grant = await bridge.grantMicrophone();
      if (!grant.granted) {
        if (lifecycle === lifecycleRef.current) setError({ resolve: () => t('workbench.voiceMicrophoneDenied') });
        return;
      }
      if (lifecycle !== lifecycleRef.current) {
        await bridge.revokeMicrophone?.().catch(() => undefined);
        return;
      }
      recorderRef.current = recorder;
      recorder.onAutoStop = () => void stopRecordingRef.current();
      await recorder.start();
      if (lifecycle !== lifecycleRef.current) {
        recorder.cancel();
        return;
      }
      setRecording(true);
    } catch (err) {
      recorder.cancel();
      if (recorderRef.current === recorder) recorderRef.current = null;
      await bridge.revokeMicrophone?.().catch(() => undefined);
      if (lifecycle === lifecycleRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRecordingRef.current = false;
      if (lifecycle === lifecycleRef.current) setStarting(false);
    }
  };

  const installed = status?.installed === true;
  const installPct = install?.pct ?? 0;

  return (
    <div className="space-y-3">
      {error ? (
        <div className="flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          <TriangleAlert className="icon-14 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="break-words">{renderComposerFeedback(error)}</span>
        </div>
      ) : null}

      {installed ? (
        <div className="space-y-2.5">
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('workbench.voiceReady')}
          </div>
          <div className="flex items-center gap-2">
            {recording ? (
              <Button
                size="sm"
                variant="danger"
                leftIcon={<Square className="icon-14" aria-hidden="true" />}
                onClick={() => void stopRecording()}
              >
                {t('workbench.voiceStopAndTranscribe')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                leftIcon={<Mic className="icon-14" aria-hidden="true" />}
                disabled={starting || transcribing}
                aria-busy={starting || transcribing}
                onClick={() => void startRecording()}
              >
                {transcribing ? t('workbench.voiceTranscribing') : t('workbench.voiceStart')}
              </Button>
            )}
            {recording ? (
              <span className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                {t('workbench.voiceRecording')}
              </span>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {status
              ? t(status.engineId ? 'workbench.voiceModelMissing' : 'workbench.voiceEngineMissing')
              : t('workbench.voiceInstallHint')}
          </div>
          {install?.active ? (
            <div className="space-y-1.5">
              <div className="text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                {formatInstallPhase(install.phase, t)} · {installPct}%
                {install.total > 0 ? ` · ${formatMb(install.bytes)} / ${formatMb(install.total)}` : ''}
              </div>
              <div
                role="progressbar"
                aria-valuenow={installPct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]"
              >
                <div
                  className="h-full rounded-full bg-[var(--text-primary)] transition-[width] duration-150"
                  style={{ width: `${installPct}%` }}
                />
              </div>
            </div>
          ) : (
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Download className="icon-14" aria-hidden="true" />}
              disabled={busy}
              onClick={() => void startInstall()}
            >
              {busy ? t('workbench.voiceStarting') : t('workbench.voiceDownload')}
            </Button>
          )}
          {install?.error ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {t('workbench.voiceInstallError', { reason: install.error })}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
};
