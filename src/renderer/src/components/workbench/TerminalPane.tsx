import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm, type ITheme } from '@xterm/xterm';
import { RotateCw, Terminal as TerminalIcon } from 'lucide-react';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import {
  detectAvailableShells,
  requireBridge,
} from '@renderer/services/host-bridge';
import { useEffectiveThemeVersion } from '@renderer/utils/theme-version';
import { parseCssColorToHex } from '@renderer/utils/titlebar-color';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { MAX_PTY_WRITE_BYTES } from '@shared/contracts/workbench';
import {
  formatTerminalHeaderPath, isTerminalAutoResponse, splitPtyChunksByUtf8Bytes,
  summarizeTerminalPaste, TERMINAL_PASTE_BRACKET_END, TERMINAL_PASTE_CHUNK_BYTES, utf8ByteLength,
} from './terminal-input';

type PasteSummary = ReturnType<typeof summarizeTerminalPaste>;
type PasteProgress = { sent: number; total: number; bytes: number; size: number };
const kib = (bytes: number) => (bytes / 1024).toFixed(1);

export function resolveTerminalTheme(): ITheme {
  if (typeof document === 'undefined' || typeof window === 'undefined') return {};
  const host = document.querySelector<HTMLElement>('.workspace-canvas') ?? document.documentElement;
  const style = window.getComputedStyle(host);
  const background =
    parseCssColorToHex(style.getPropertyValue('--custom-surface-base')) ??
    parseCssColorToHex(style.getPropertyValue('--pack-island')) ??
    undefined;
  const foreground =
    parseCssColorToHex(style.getPropertyValue('--custom-fg')) ??
    parseCssColorToHex(style.getPropertyValue('--pack-fg')) ??
    undefined;
  const selectionBackground = style.getPropertyValue('--bg-active').trim() || undefined;
  const ansi = (name: string) => parseCssColorToHex(style.getPropertyValue(name)) ?? undefined;
  return {
    background, foreground, cursor: foreground, selectionBackground,
    black: ansi('--term-black'),
    red: ansi('--term-red'),
    green: ansi('--term-green'),
    yellow: ansi('--term-yellow'),
    blue: ansi('--term-blue'),
    magenta: ansi('--term-magenta'),
    cyan: ansi('--term-cyan'),
    white: ansi('--term-white'),
    brightBlack: ansi('--term-bright-black'),
    brightRed: ansi('--term-bright-red'),
    brightGreen: ansi('--term-bright-green'),
    brightYellow: ansi('--term-bright-yellow'),
    brightBlue: ansi('--term-bright-blue'),
    brightMagenta: ansi('--term-bright-magenta'),
    brightCyan: ansi('--term-bright-cyan'),
    brightWhite: ansi('--term-bright-white'),
  };
}

export interface TerminalPaneProps {
  sessionId: string;
  workspaceRoot: string;
  themeMode: 'light' | 'dark' | 'custom';
  themeVersion?: number;
  /** 所属工作台页签：PTY 归属记在页签上，拖出/回嵌时沿用同一个 shell。 */
  tabId?: string;
  /**
   * 页签已归属的 PTY。拖出窗口挂载时带着它进来 → 只重新订阅并回放缓冲，
   * 不重建 shell；为空才新建。
   */
  ptyId?: string | null;
  /** PTY 归属回写（新建、重启、进程退出都同步给主进程布局）。 */
  onPtyChange?: (tabId: string, ptyId: string | null) => void;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  sessionId,
  workspaceRoot,
  themeMode,
  themeVersion,
  tabId,
  ptyId = null,
  onPtyChange,
}) => {
  const { t } = useI18n();
  const storeThemeVersion = useEffectiveThemeVersion();
  const effectiveThemeVersion = themeVersion ?? storeThemeVersion;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | null>(null);

  const [availableShells, setAvailableShells] = useState<Array<'powershell' | 'git-bash'>>([
    'powershell',
  ]);
  const [selectedShell, setSelectedShell] = useState<'powershell' | 'git-bash'>('powershell');
  const [error, setError] = useState<unknown>(null);
  const [exitedInfo, setExitedInfo] = useState<{ exitCode: number; signal: number | null } | null>(null);
  const [restartToken, setRestartToken] = useState(0);
  /** 实际终端后端：Windows 上 ConPTY 不可用时会回退 winpty，界面如实标注。 */
  const [backend, setBackend] = useState<'conpty' | 'winpty' | 'pty' | null>(null);
  const adoptedPtyRef = useRef(ptyId);
  const onPtyChangeRef = useRef(onPtyChange);
  const selectedShellRef = useRef(selectedShell);
  const pasteAbortRef = useRef<AbortController | null>(null);
  const [paste, setPaste] = useState<{
    rawData: string; summary: PasteSummary; send: (data: string, summary: PasteSummary) => Promise<void>;
  } | null>(null);
  const [progress, setProgress] = useState<PasteProgress | null>(null);
  const [notice, setNotice] = useState<'busy' | { sent: number; total: number } | null>(null);
  const pendingPtyStartRef = useRef<AbortController | null>(null);

  useEffect(() => {
    onPtyChangeRef.current = onPtyChange;
    selectedShellRef.current = selectedShell;
  }, [onPtyChange, selectedShell]);

  useEffect(() => {
    if (ptyId && ptyIdRef.current === null) adoptedPtyRef.current = ptyId;
  }, [ptyId]);

  useEffect(() => {
    let active = true;
    void detectAvailableShells().then((res) => {
      if (!active) return;
      setAvailableShells(res.shells);
      if (!res.shells.includes(selectedShellRef.current)) {
        setSelectedShell(res.shells[0] ?? 'powershell');
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const reportPty = useCallback(
    (next: string | null) => {
      if (!tabId) return;
      onPtyChangeRef.current?.(tabId, next);
    },
    [tabId],
  );

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    setPaste(null);
    setProgress(null);
    setNotice(null);
    setError(null);
    setExitedInfo(null);

    const term = new XTerm({
      cursorBlink: true,
      // ConPTY 在 ResizePseudoConsole 后常输出 0 字节，必须让 xterm 自己重排光标所在提示符行。
      reflowCursorLine: true,
      fontSize: 13,
      fontFamily:
        '"JetBrains Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace',
      theme: resolveTerminalTheme(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();

    xtermRef.current = term;
    fitAddonRef.current = fitAddon;

    let disposed = false;
    let unsubscribePty: (() => void) | null = null;
    let writeDisposable: { dispose(): void } | null = null;
    /** 已订阅的 PTY：同一终端实例只订阅一次，否则一次回放会被两个监听各写一遍历史。 */
    let attachedPtyId: string | null = null;

    let exited = false;
    let replayingBatch = false;
    let pendingWrites = 0;
    let sizeDirty = false;
    let layoutTimer: number | null = null;
    let lastSentSize: { cols: number; rows: number } | null = null;
    const syncSize = () => {
      const id = ptyIdRef.current;
      const { cols, rows } = term;
      if (!id || exited || cols < 10 || rows < 5) return;
      if (lastSentSize?.cols === cols && lastSentSize.rows === rows) return;
      const size = { cols, rows };
      lastSentSize = size;
      void requireBridge().workbenchPtyResize(id, cols, rows).catch(() => {
        if (lastSentSize === size) lastSentSize = null;
      });
    };
    // xterm 的 write 异步切片执行而 resize 同步生效：回放未排空就 fit/resize 会让重绘寻址错行。
    const flushLayout = () => {
      if (layoutTimer !== null) {
        window.clearTimeout?.(layoutTimer);
        layoutTimer = null;
      }
      if (disposed || exited || replayingBatch || pendingWrites > 0 || !sizeDirty) return;
      try {
        fitAddon.fit();
        sizeDirty = false;
        syncSize();
      } catch {
        // ignore layout race
      }
    };
    const requestLayout = (debounce: boolean) => {
      sizeDirty = true;
      if (disposed || exited) return;
      if (pendingWrites > 0 || replayingBatch) {
        if (layoutTimer === null) layoutTimer = window.setTimeout(flushLayout, 40);
        return;
      }
      if (debounce) {
        if (layoutTimer !== null) window.clearTimeout?.(layoutTimer);
        layoutTimer = window.setTimeout(flushLayout, 40);
      } else if (layoutTimer === null) {
        flushLayout();
      }
    };
    const writeTerm = (data: string) => {
      pendingWrites++;
      try {
        term.write(data, () => {
          pendingWrites = Math.max(0, pendingWrites - 1);
          if (pendingWrites === 0) flushLayout();
        });
      } catch {
        pendingWrites = Math.max(0, pendingWrites - 1);
      }
    };

    const attachPty = (id: string) => {
      if (disposed || attachedPtyId === id) return;
      attachedPtyId = id;
      const bridge = requireBridge();
      ptyIdRef.current = id;
      replayingBatch = true;
      unsubscribePty?.();
      unsubscribePty = bridge.workbenchPtySubscribe(id, (event) => {
        if (disposed) return;
        if (event.type === 'replay') {
          if (event.phase === 'start') {
            replayingBatch = true;
            sizeDirty = true;
            if (layoutTimer !== null) {
              window.clearTimeout?.(layoutTimer);
              layoutTimer = null;
            }
            if (event.cols >= 10 && event.rows >= 5 && (term.cols !== event.cols || term.rows !== event.rows)) {
              try {
                term.resize(event.cols, event.rows);
              } catch {
                // ignore resize race
              }
            }
          } else {
            replayingBatch = false;
            flushLayout();
          }
        } else if (event.type === 'data') {
          writeTerm(event.data);
        } else if (event.type === 'exit') {
          exited = true;
          pasteAbortRef.current?.abort();
          setPaste(null);
          setExitedInfo({ exitCode: event.exitCode, signal: event.signal });
        }
      });
      // 尺寸跟随当前容器：先按源尺寸回放并排空，再 reflow 到真实容器尺寸并同步 PTY。
      requestLayout(false);

      const send = async (rawData: string, summary: PasteSummary) => {
        if (disposed || exited || ptyIdRef.current !== id || pasteAbortRef.current) return;
        const controller = new AbortController();
        pasteAbortRef.current = controller;
        const chunks = splitPtyChunksByUtf8Bytes(rawData, TERMINAL_PASTE_CHUNK_BYTES);
        const total = chunks.length;
        let sent = 0;
        let bytes = 0;
        const update = () => setProgress({ sent, total, bytes, size: summary.byteLength });
        setNotice(null);
        update();
        try {
          for (const chunk of chunks) {
            if (controller.signal.aborted || disposed || exited || ptyIdRef.current !== id) break;
            await bridge.workbenchPtyWrite(id, chunk);
            sent++;
            bytes += utf8ByteLength(chunk);
            if (disposed || controller.signal.aborted || exited) break;
            update();
            if (sent < total) await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
          }
        } catch (err) {
          if (!disposed && !exited) setError(err);
        } finally {
          // 托管页签卸载后原 shell 仍存活，只向原 PTY 收尾。
          if (summary.bracketed && sent > 0 && sent < total && !exited) {
            await bridge.workbenchPtyWrite(id, TERMINAL_PASTE_BRACKET_END).catch(() => {});
          }
          if (pasteAbortRef.current === controller) {
            pasteAbortRef.current = null;
            setProgress(null);
            if (sent < total) setNotice({ sent, total });
            else setNotice(null);
          }
        }
      };
      writeDisposable?.dispose();
      writeDisposable = term.onData((data) => {
        if (!ptyIdRef.current || disposed || exited) return;
        // 终端自动应答（DA）不是用户输入，回灌 PTY 会被 shell 回显成提示符里的残码。
        if (isTerminalAutoResponse(data)) return;
        if (utf8ByteLength(data) > MAX_PTY_WRITE_BYTES) {
          if (pasteAbortRef.current) {
            setNotice('busy');
            return;
          }
          const summary = summarizeTerminalPaste(data);
          setPaste((current) => current ?? { rawData: data, summary, send });
          return;
        }
        void bridge.workbenchPtyWrite(ptyIdRef.current, data).catch((err) => {
          setError(err);
        });
      });
    };

    const pendingPtyStart = new AbortController();
    pendingPtyStartRef.current = pendingPtyStart;
    const startPty = async () => {
      try {
        const bridge = requireBridge();
        // 已有归属：接管同一个 shell，绝不重建（拖出/回嵌只换订阅者）。
        if (adoptedPtyRef.current) {
          attachPty(adoptedPtyRef.current);
          return;
        }
        const info = await bridge.workbenchPtyCreate({
          sessionId,
          cwd: workspaceRoot,
          shell: selectedShell,
          cols: term.cols || 80,
          rows: term.rows || 24,
        });

        if (disposed) {
          // 组件已卸载（例如用户刚点开就拖出）：
          // 页签已由布局托管时保留 shell 并把归属交回布局，由页签关闭/应用退出统一回收；
          // 未托管（老调用方不传 tabId）时按原有行为立即关闭，避免留下无人认领的进程。
          if (tabId && !pendingPtyStart.signal.aborted) reportPty(info.ptyId);
          else
            void bridge.workbenchPtyClose(info.ptyId).catch(() => {
              // 组件已卸载且 shell 已退出时忽略
            });
          return;
        }
        adoptedPtyRef.current = info.ptyId;
        attachPty(info.ptyId);
        setBackend(info.backend ?? null);
        reportPty(info.ptyId);
      } catch (err) {
        if (!disposed) {
          setError(err);
        }
      }
    };

    void startPty();

    const observer = new ResizeObserver(() => {
      if (disposed) return;
      requestLayout(true);
    });
    observer.observe(container);

    return () => {
      disposed = true;
      if (layoutTimer !== null) {
        window.clearTimeout?.(layoutTimer);
        layoutTimer = null;
      }
      pasteAbortRef.current?.abort();
      pasteAbortRef.current = null;
      observer.disconnect();
      writeDisposable?.dispose();
      writeDisposable = null;
      unsubscribePty?.();
      unsubscribePty = null;
      const leavingPtyId = ptyIdRef.current;
      ptyIdRef.current = null;
      term.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;

      // PTY 生命周期归属分两种：
      // - 页签已由主进程布局托管（传了 tabId）：只退订，shell 留给拖出/回嵌继续用，
      //   真正关闭发生在页签关闭（布局层 close-pty）或应用退出（宿主 disposeAll）。
      // - 未被布局托管（旧调用方）：按原有行为立即关闭，避免留下无人认领的 shell。
      if (leavingPtyId && !tabId) {
        try {
          void requireBridge().workbenchPtyClose(leavingPtyId).catch(() => {
            // 已退出时忽略
          });
        } catch {
          // 已退出时忽略
        }
      }
    };
  }, [sessionId, workspaceRoot, selectedShell, restartToken, reportPty, tabId]);

  useEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    term.options.theme = resolveTerminalTheme();
  }, [themeMode, effectiveThemeVersion]);

  /** 重启终端：先关掉当前 shell（用户明确要求重建），再清空归属让效果重新创建。 */
  const handleRestart = useCallback(() => {
    pasteAbortRef.current?.abort();
    pendingPtyStartRef.current?.abort();
    const current = ptyIdRef.current;
    if (current) {
      try {
        void requireBridge().workbenchPtyClose(current).catch(() => {
          // 已退出时忽略
        });
      } catch {
        // 已退出时忽略
      }
    }
    reportPty(null);
    adoptedPtyRef.current = null;
    setRestartToken((v) => v + 1);
  }, [reportPty]);

  const { prefix, leaf } = formatTerminalHeaderPath(workspaceRoot);
  const closePaste = () => {
    setPaste(null);
    xtermRef.current?.focus();
  };

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] shrink-0">
        <div className="flex-1 min-w-0 flex items-center gap-1.5 text-[var(--text-muted)]" title={workspaceRoot}>
          <TerminalIcon className="icon-14 shrink-0" aria-hidden="true" />
          <span className="flex min-w-0 overflow-hidden font-[family-name:var(--font-mono)]">
            <span className="truncate">{prefix}</span>
            <span className="shrink-0 max-w-full truncate text-[var(--text-secondary)]">{leaf}</span>
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {backend === 'winpty' ? (
            <span
              className="px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] text-[var(--text-muted)]"
              title={t('workbench.terminalCompatibilityHint')}
            >
              {t('workbench.terminalCompatibility')}
            </span>
          ) : null}
          {availableShells.length > 1 ? (
            <SelectMenu
              ariaLabel={t('workbench.terminalChooseShell')}
              // 顶栏行内控件：共享触发器默认 w-full（表单字段档），这里按内容取宽，避免把重启按钮挤走。
              className="w-auto!"
              value={selectedShell}
              onValueChange={(next) => {
                setSelectedShell(next as 'powershell' | 'git-bash');
                handleRestart();
              }}
              options={[
                ...(availableShells.includes('powershell') ? [{ value: 'powershell', label: 'PowerShell' }] : []),
                ...(availableShells.includes('git-bash') ? [{ value: 'git-bash', label: 'Git Bash' }] : []),
              ]}
            />
          ) : (
            <span className="text-[var(--text-muted)]">PowerShell</span>
          )}
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<RotateCw className="icon-14" aria-hidden="true" />}
            onClick={handleRestart}
          >
            {t('workbench.terminalRestart')}
          </Button>
        </div>
      </div>

      {progress && (
        <div data-testid="terminal-paste-progress" className="flex flex-wrap items-center justify-between gap-1 px-3 py-1 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[length:var(--fs-xs)]">
          <progress
            className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-active)] [&::-webkit-progress-bar]:bg-[var(--bg-active)] [&::-webkit-progress-value]:bg-[var(--ink-pine)]"
            aria-label={t('workbench.terminalLargePasteSend')}
            max={progress.size}
            value={progress.bytes}
          />
          <span role="status">{t('workbench.terminalPasteProgress', {
            sent: progress.sent, total: progress.total, kb: kib(progress.bytes), size: kib(progress.size),
          })}</span>
          <Button size="sm" variant="ghost-danger" onClick={() => pasteAbortRef.current?.abort()}>
            {t('workbench.terminalPasteStop')}
          </Button>
        </div>
      )}
      {notice && (
        <div data-testid="terminal-paste-notice" className="flex items-center justify-between gap-1 px-3 py-1 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] text-[length:var(--fs-xs)]">
          <span role="status">{notice === 'busy'
            ? t('workbench.terminalPasteBusy') : t('workbench.terminalPasteStopped', notice)}</span>
          <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>
            {t('workbench.terminalPasteDismiss')}
          </Button>
        </div>
      )}
      <ModalDialog
        open={!!paste}
        onOpenChange={(open) => { if (!open) closePaste(); }}
        onAfterClose={() => xtermRef.current?.focus()}
        title={t('workbench.terminalLargePasteTitle')}
        description={paste ? t('workbench.terminalLargePasteSummary', {
          kb: kib(paste.summary.byteLength), chars: paste.summary.charCount,
          lines: paste.summary.lineCount, chunks: paste.summary.chunkCount,
        }) : undefined}
        footer={<>
          <Button variant="ghost" onClick={closePaste}>{t('workbench.terminalPasteCancel')}</Button>
          <Button variant="primary" onClick={() => {
            if (!paste) return;
            closePaste();
            void paste.send(paste.rawData, paste.summary);
          }}>{t('workbench.terminalLargePasteSend')}</Button>
        </>}
      >
        {paste && <>
          {paste.summary.hasNewlines && !paste.summary.bracketed && (
            <p role="alert" className="mb-2 text-[var(--status-warning)]">{t('workbench.terminalLargePasteWarning')}</p>
          )}
          <pre className="max-h-[35vh] overflow-auto whitespace-pre-wrap break-all select-text rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-mono">
            {paste.summary.headPreview}{paste.summary.truncatedPreview && '\n…\n'}{paste.summary.tailPreview}
          </pre>
        </>}
      </ModalDialog>

      {error ? (
        <div className="p-3">
          <ErrorBanner error={error} actionLabel={t('workbench.terminalReconnect')} onAction={handleRestart} />
        </div>
      ) : null}

      {exitedInfo ? (
        <div className="px-3 py-1.5 border-b border-[var(--border-hairline)] text-[length:var(--fs-xs)] text-[var(--text-muted)] flex items-center justify-between">
          <span>{exitedInfo.signal === null
              ? t('workbench.terminalExited', { code: exitedInfo.exitCode })
              : t('workbench.terminalExitedWithSignal', { code: exitedInfo.exitCode, signal: exitedInfo.signal })}</span>
          <Button size="sm" variant="secondary" onClick={handleRestart}>
            {t('workbench.terminalRestartFull')}
          </Button>
        </div>
      ) : null}

      <div ref={hostRef} className="flex-1 min-h-0 w-full p-1.5 overflow-hidden" />
    </div>
  );
};
