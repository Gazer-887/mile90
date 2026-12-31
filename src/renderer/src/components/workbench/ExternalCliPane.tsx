import { getLocale, subscribeLocale } from '@shared/i18n/index.js';
import { te } from '@shared/i18n/external-cli.js';
import type {
  ExternalCliDiffSnapshot,
  ExternalCliDispatchInput,
  ExternalCliScanItem,
  ExternalCliStreamEntry,
  ExternalCliTaskSummary,
} from '@shared/desktop';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  FileDiff,
  Play,
  RefreshCw,
  Send,
  Square,
  TerminalSquare,
  TextCursorInput,
} from 'lucide-react';
import {
  applyMainShellExternalCliEvent,
  mapKeyboardEventToPtySequence,
  parseStructuredStreamEntry,
} from './external-cli-stream';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { Badge } from '@renderer/components/ui/Badge';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SegmentedControl } from '@renderer/components/ui/SegmentedControl';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';

/**
 * 右工作台「外援侧边对话」面板。
 *
 * 它只做四件事，且每件都刻意与主会话隔离：
 * ① 多任务页签 + 顶部聚合条（谁在跑、跑了多久、单次 tokens）；
 * ② 结构化实时流；支持官方 CLI 自己的 `resume <sessionId>` 追问；
 * ③ 一键切到真实 PTY（用户查自己账号的 `/status`、`/usage` 走官方 CLI 原生命令）；
 * ④ Worktree Diff 查看 + **手动**「应用变更」（带二次确认）。
 *
 * 面板不渲染用户气泡、不写 SQLite、不接管输入焦点：外援始终是「外援进程」。
 */

/** 面板只用到的桥方法子集；渲染层与宿主桥都按结构化类型满足它。 */
export interface ExternalCliBridgeLike {
  externalCliScanInstalled?(): Promise<ExternalCliScanItem[]>;
  externalCliListTasks?(): Promise<ExternalCliTaskSummary[]>;
  externalCliGetTaskOutput?(taskId: string): Promise<ExternalCliStreamEntry[]>;
  externalCliDispatch?(input: ExternalCliDispatchInput): Promise<ExternalCliTaskSummary>;
  externalCliStop?(taskId: string): Promise<{ stopped: boolean }>;
  externalCliFollowUp?(input: { taskId: string; prompt: string }): Promise<{ accepted: boolean; task: ExternalCliTaskSummary }>;
  externalCliGetDiff?(taskId: string): Promise<ExternalCliDiffSnapshot>;
  externalCliApplyDiff?(input: { taskId: string; snapshotId?: string; paths?: string[] }): Promise<{
    applied: boolean;
    message: string;
    appliedFiles: string[];
  }>;
  externalCliTogglePty?(input: {
    taskId: string;
    enablePty: boolean;
    cols?: number;
    rows?: number;
  }): Promise<{ ptyId: string | null }>;
  externalCliWritePty?(input: { taskId: string; data: string }): Promise<{ written: boolean }>;
  externalCliResizePty?(input: { taskId: string; cols: number; rows: number }): Promise<{ resized: boolean }>;
  onExternalCliEvent?(
    listener: (event: {
      type: 'task' | 'output' | 'completed';
      task: ExternalCliTaskSummary;
      entry?: ExternalCliStreamEntry;
      ptyData?: string;
      internalSummary?: string;
      diffManifest?: Array<{ path: string; oldPath?: string; status: string; additions: number; deletions: number }>;
    }) => void,
  ): () => void;
}

export interface ExternalCliPaneProps {
  sessionId?: string | null;
  workspaceRoot?: string | null;
  /** 主会话进度卡「看实况」跳转时带过来的任务 id。 */
  focusTaskId?: string | null;
  bridge?: ExternalCliBridgeLike | null;
  /** 可选：把结论插回输入框（由调用方决定是否提供）。 */
  onInsertToComposer?: (text: string) => void;
}

const STATUS_DOT: Record<ExternalCliTaskSummary['status'], string> = {
  queued: 'bg-[var(--text-muted)]',
  running: 'bg-[var(--status-auto)]',
  completed: 'bg-[var(--status-success)]',
  failed: 'bg-[var(--status-danger)]',
  stopped: 'bg-[var(--status-warning)]',
};

const STATUS_TEXT_KEYS = {
  queued: 'statusQueued',
  running: 'statusRunning',
  completed: 'statusCompleted',
  failed: 'statusFailed',
  stopped: 'statusStopped',
} as const;

function useExternalCliLocale(): void {
  useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${(seconds % 60).toString().padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${(minutes % 60).toString().padStart(2, '0')}m`;
}

function upsertTask(list: ExternalCliTaskSummary[], next: ExternalCliTaskSummary): ExternalCliTaskSummary[] {
  const index = list.findIndex((task) => task.taskId === next.taskId);
  if (index === -1) return [next, ...list];
  const copy = list.slice();
  copy[index] = next;
  return copy;
}

function appendEntry(list: ExternalCliStreamEntry[], entry: ExternalCliStreamEntry): ExternalCliStreamEntry[] {
  if (list.some((item) => item.id === entry.id)) return list;
  const next = [...list, entry];
  return next.length > 800 ? next.slice(next.length - 800) : next;
}

const Composer: React.FC<{
  profiles: ExternalCliScanItem[];
  busy: boolean;
  profileId: string;
  mode: 'read_only' | 'worktree';
  prompt: string;
  promptRef: React.RefObject<HTMLTextAreaElement | null>;
  onProfileIdChange: (value: string) => void;
  onModeChange: (value: 'read_only' | 'worktree') => void;
  onPromptChange: (value: string) => void;
  onDispatch: (input: { profileId: string; prompt: string; mode: 'read_only' | 'worktree' }) => Promise<void>;
}> = ({
  profiles,
  busy,
  profileId,
  mode,
  prompt,
  promptRef,
  onProfileIdChange,
  onModeChange,
  onPromptChange,
  onDispatch,
}) => {
  const options = useMemo(
    () => profiles.map((profile) => ({
      value: profile.id,
      label: profile.detected ? profile.name : `${profile.name}（${te('notDetected')}）`,
    })),
    [profiles],
  );
  const canSubmit = Boolean(profileId) && prompt.trim().length > 0 && !busy;

  return (
    <div className="shrink-0 border-t border-[var(--border-hairline)] px-3 py-2">
      <div data-external-cli-composer="" className="composer-surface flex flex-col gap-2 px-3 py-2.5">
        <div className="grid grid-cols-1 gap-2 @min-[32rem]/external-cli:grid-cols-[minmax(0,1fr)_auto]">
          <SelectMenu
            ariaLabel={te('dispatchProfile')}
            options={options.length > 0 ? options : [{ value: '', label: te('composerNoProfile') }]}
            value={profileId}
            onValueChange={onProfileIdChange}
            className="min-w-0"
          />
          <SegmentedControl
            ariaLabel={te('dispatchMode')}
            size="sm"
            className="w-fit"
            value={mode}
            options={[
              { value: 'read_only', label: te('modeReadOnly') },
              { value: 'worktree', label: te('modeWorktree') },
            ]}
            onValueChange={(value) => onModeChange(value === 'worktree' ? 'worktree' : 'read_only')}
          />
        </div>
        <textarea
          ref={promptRef}
          value={prompt}
          onChange={(event) => onPromptChange(event.target.value)}
          placeholder={te('promptPlaceholder')}
          rows={3}
          className="min-h-[72px] w-full resize-y bg-transparent px-1 py-1 text-[length:var(--fs-sm)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 text-[length:var(--fs-count)] leading-relaxed text-[var(--text-muted)]">
            {mode === 'worktree' ? te('modeWorktreeHint') : te('modeReadOnlyHint')}
          </span>
          <Button
            size="sm"
            variant="primary"
            loading={busy}
            disabled={!canSubmit}
            leftIcon={<Play className="icon-14" aria-hidden="true" />}
            onClick={() => {
              if (!canSubmit) return;
              void onDispatch({ profileId, prompt, mode });
            }}
          >
            {busy ? te('dispatching') : te('dispatchButton')}
          </Button>
        </div>
      </div>
    </div>
  );
};

const StreamView: React.FC<{
  entries: ExternalCliStreamEntry[];
  taskStatus: ExternalCliTaskSummary['status'];
}> = ({ entries, taskStatus }) => {
  const [rawMode, setRawMode] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [entries]);
  if (entries.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {taskStatus === 'queued' ? te('streamQueued') : te('streamEmpty')}
      </div>
    );
  }
  const kindLabel = (kind: ReturnType<typeof parseStructuredStreamEntry>['kind']) => {
    if (kind === 'thinking') return te('streamKindThinking');
    if (kind === 'tool') return te('streamKindTool');
    if (kind === 'tool_result') return te('streamKindToolResult');
    if (kind === 'message') return te('streamKindMessage');
    return kind;
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-end border-b border-[var(--border-hairline)] px-3 py-1">
        <Button
          size="sm"
          variant="ghost"
          data-testid="external-cli-raw-toggle"
          onClick={() => setRawMode((value) => !value)}
        >
          {rawMode ? te('streamRawOff') : te('streamRawOn')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar px-3 py-2 font-mono text-[length:var(--fs-count)] leading-relaxed">
        {entries.map((entry) => {
          if (rawMode) {
            return (
              <div
                key={entry.id}
                data-stream={entry.stream}
                className={
                  entry.stream === 'system'
                    ? 'text-[var(--text-muted)] italic'
                    : entry.stream === 'stderr'
                      ? 'text-[var(--status-danger)] whitespace-pre-wrap break-words'
                      : 'text-[var(--text-primary)] whitespace-pre-wrap break-words'
                }
              >
                {entry.stream === 'system' ? `· ${entry.text}` : entry.text}
              </div>
            );
          }
          const item = parseStructuredStreamEntry(entry);
          if (item.kind === 'thinking' || item.kind === 'tool' || item.kind === 'tool_result') {
            return (
              <details
                key={entry.id}
                data-stream={entry.stream}
                data-stream-kind={item.kind}
                className="my-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1"
              >
                <summary className="cursor-pointer select-none truncate text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  <span className="font-semibold text-[var(--text-primary)]">{kindLabel(item.kind)}</span>
                  {item.title && item.title !== item.kind ? ` · ${item.title}` : ''}
                  {item.preview ? ` — ${item.preview}` : ''}
                </summary>
                <pre className="mt-1 whitespace-pre-wrap break-words text-[length:var(--fs-count)] text-[var(--text-primary)]">
                  {item.body}
                </pre>
              </details>
            );
          }
          if (item.kind === 'message') {
            return (
              <div
                key={entry.id}
                data-stream={entry.stream}
                data-stream-kind="message"
                className="my-1 whitespace-pre-wrap break-words text-[var(--text-primary)]"
              >
                {item.body}
              </div>
            );
          }
          return (
            <div
              key={entry.id}
              data-stream={entry.stream}
              data-stream-kind={item.kind}
              className={
                entry.stream === 'system'
                  ? 'text-[var(--text-muted)] italic'
                  : entry.stream === 'stderr'
                    ? 'text-[var(--status-danger)] whitespace-pre-wrap break-words'
                    : 'text-[var(--text-primary)] whitespace-pre-wrap break-words'
              }
            >
              {entry.stream === 'system' ? `· ${item.body}` : item.body}
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
    </div>
  );
};

interface PtyChunk {
  seq: number;
  data: string;
}

const PtyView: React.FC<{
  taskId: string;
  entries: ExternalCliStreamEntry[];
  rawChunks: PtyChunk[];
  onWriteRaw: (data: string) => Promise<void>;
  onResize: (cols: number, rows: number) => void;
}> = ({ taskId, entries, rawChunks, onWriteRaw, onResize }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<{ write(data: string): void; dispose(): void; cols: number; rows: number } | null>(null);
  const lastWrittenSeqRef = useRef(0);
  const [xtermReady, setXtermReady] = useState(false);

  const onWriteRef = useRef(onWriteRaw);
  onWriteRef.current = onWriteRaw;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  useEffect(() => {
    lastWrittenSeqRef.current = 0;
    const container = hostRef.current;
    if (
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      !container ||
      typeof container.appendChild !== 'function'
    ) {
      return undefined;
    }

    let disposed = false;
    let observer: ResizeObserver | null = null;
    let dataDisposable: { dispose(): void } | null = null;
    let localTerm: { write(data: string): void; dispose(): void; cols: number; rows: number } | null = null;

    void Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
      .then(([{ Terminal }, { FitAddon }]) => {
        if (disposed) return;
        const term = new Terminal({
          cursorBlink: true,
          fontSize: 13,
          fontFamily: '"JetBrains Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace',
        });
        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        term.open(container);
        fitAddon.fit();
        localTerm = term;
        xtermRef.current = term;
        setXtermReady(true);
        onResizeRef.current(term.cols || 80, term.rows || 24);
        dataDisposable = term.onData((data) => {
          void onWriteRef.current(data);
        });
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(() => {
            if (disposed || container.clientWidth === 0 || container.clientHeight === 0) return;
            try {
              fitAddon.fit();
              onResizeRef.current(term.cols, term.rows);
            } catch {
              // ignore layout race
            }
          });
          observer.observe(container);
        }
      })
      .catch(() => {
        // Fallback text terminal remains active in headless/non-DOM environments
      });

    return () => {
      disposed = true;
      setXtermReady(false);
      observer?.disconnect();
      dataDisposable?.dispose();
      localTerm?.dispose();
      xtermRef.current = null;
    };
  }, [taskId]);

  useEffect(() => {
    const term = xtermRef.current;
    if (!term || !xtermReady) return;
    for (const chunk of rawChunks) {
      if (chunk.seq <= lastWrittenSeqRef.current) continue;
      lastWrittenSeqRef.current = chunk.seq;
      if (chunk.data) term.write(chunk.data);
    }
  }, [rawChunks, xtermReady]);

  const fallbackText = useMemo(() => {
    if (rawChunks.length > 0) return rawChunks.map((chunk) => chunk.data).join('');
    return entries.map((entry) => entry.text).join('\n');
  }, [entries, rawChunks]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={hostRef}
        tabIndex={0}
        data-testid="external-cli-pty-terminal"
        onKeyDown={(event) => {
          if (xtermRef.current) return;
          const seq = mapKeyboardEventToPtySequence(event);
          if (!seq) return;
          event.preventDefault?.();
          void onWriteRaw(seq);
        }}
        className="min-h-0 flex-1 overflow-y-auto thin-scrollbar bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[length:var(--fs-count)] leading-relaxed focus:outline-none focus:ring-1 focus:ring-[var(--focus-ring)]"
      >
        {!xtermReady ? (
          fallbackText ? (
            <pre className="whitespace-pre-wrap break-words text-[var(--text-primary)]">{fallbackText}</pre>
          ) : (
            <div className="text-[var(--text-muted)]">{te('ptyEmpty')}</div>
          )
        ) : null}
      </div>
      <div className="flex items-center gap-2 border-t border-[var(--border-hairline)] px-3 py-1.5">
        <Button
          size="sm"
          variant="ghost"
          className="font-mono"
          onClick={() => void onWriteRaw('\x03')}
        >
          Ctrl+C
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="font-mono"
          onClick={() => void onWriteRaw('\x1b')}
        >
          Esc
        </Button>
        <span className="ml-auto truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">{te('ptyKeyHint')}</span>
      </div>
    </div>
  );
};

const DiffPanel: React.FC<{
  task: ExternalCliTaskSummary;
  snapshot: ExternalCliDiffSnapshot | null;
  loading: boolean;
  applying: boolean;
  onRefresh: () => void;
  onApply: () => void;
}> = ({ task, snapshot, loading, applying, onRefresh, onApply }) => {
  const files = snapshot?.files ?? [];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-1.5 text-[length:var(--fs-xs)]">
        <span className="min-w-0 truncate text-[var(--text-secondary)]">
          {te('diffTitle', { count: files.length })}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            loading={loading}
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={onRefresh}
          >
            {te('diffRefresh')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={applying}
            disabled={files.length === 0}
            onClick={onApply}
          >
            {te('diffApply')}
          </Button>
        </span>
      </div>
      {task.worktreePath ? (
        <div className="shrink-0 truncate border-b border-[var(--border-hairline)] px-3 py-1 font-mono text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {task.worktreePath}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
        {files.length === 0 ? (
          <div className="px-3 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{te('diffEmpty')}</div>
        ) : (
          <ul className="divide-y divide-[var(--border-hairline)]">
            {files.map((file) => (
              <li key={file.path} className="flex items-center gap-2 px-3 py-1 font-mono text-[length:var(--fs-count)]">
                <span className="shrink-0 text-[var(--text-muted)]">{file.status}</span>
                <span className="min-w-0 truncate text-[var(--text-primary)]">
                  {file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path}
                </span>
                <span className="ml-auto shrink-0 text-[var(--status-success)]">+{file.additions}</span>
                <span className="shrink-0 text-[var(--status-danger)]">-{file.deletions}</span>
              </li>
            ))}
          </ul>
        )}
        {snapshot?.diffText ? (
          <pre className="whitespace-pre-wrap break-words border-t border-[var(--border-hairline)] px-3 py-2 font-mono text-[length:var(--fs-count)] text-[var(--text-secondary)]">
            {snapshot.diffText}
          </pre>
        ) : null}
        {snapshot?.truncated ? (
          <div className="px-3 py-1 text-[length:var(--fs-count)] text-[var(--status-warning)]">{te('diffTruncated')}</div>
        ) : null}
      </div>
    </div>
  );
};

export const ExternalCliPane: React.FC<ExternalCliPaneProps> = ({
  sessionId = null,
  workspaceRoot = null,
  focusTaskId = null,
  bridge,
  onInsertToComposer,
}) => {
  useExternalCliLocale();
  const host = useMemo<ExternalCliBridgeLike | null>(() => bridge ?? getBridgeOrNull(), [bridge]);
  const supported = Boolean(
    host?.externalCliListTasks
    && host?.externalCliDispatch
    && host?.externalCliGetTaskOutput,
  );

  const [tasks, setTasks] = useState<ExternalCliTaskSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(focusTaskId);
  const [entries, setEntries] = useState<ExternalCliStreamEntry[]>([]);
  const [ptyChunks, setPtyChunks] = useState<PtyChunk[]>([]);
  const [profiles, setProfiles] = useState<ExternalCliScanItem[]>([]);
  const [dispatchProfileId, setDispatchProfileId] = useState('');
  const [dispatchMode, setDispatchMode] = useState<'read_only' | 'worktree'>('read_only');
  const [dispatchPrompt, setDispatchPrompt] = useState('');
  const dispatchPromptRef = useRef<HTMLTextAreaElement | null>(null);
  const detectedOfficialProfiles = useMemo(
    () => profiles.filter((profile) => profile.detected && profile.official),
    [profiles],
  );
  const [view, setView] = useState<'stream' | 'pty' | 'diff' | null>(null);
  const [diff, setDiff] = useState<ExternalCliDiffSnapshot | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [confirmApplyTarget, setConfirmApplyTarget] = useState<{
    taskId: string;
    snapshotId: string;
    count: number;
  } | null>(null);
  const [applying, setApplying] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [followUpText, setFollowUpText] = useState('');
  const [error, setError] = useState<unknown>(null);
  const selectedRef = useRef<string | null>(selectedId);
  const ptySeqRef = useRef(0);
  const diffReqSeqRef = useRef(0);

  useEffect(() => {
    if (focusTaskId) setSelectedId(focusTaskId);
  }, [focusTaskId]);

  const refreshTasks = useCallback(async () => {
    if (!host?.externalCliListTasks) return;
    try {
      const list = await host.externalCliListTasks();
      setTasks(list);
      setSelectedId((current) => current ?? list[0]?.taskId ?? null);
    } catch (err) {
      setError(err);
    }
  }, [host]);

  useEffect(() => {
    void refreshTasks();
    if (!host?.externalCliScanInstalled) return;
    void host.externalCliScanInstalled()
      .then((items) => setProfiles(items))
      .catch(() => setProfiles([]));
  }, [host, refreshTasks]);

  useEffect(() => {
    if (dispatchProfileId && profiles.some((profile) => profile.id === dispatchProfileId)) return;
    const preferred = profiles.find((profile) => profile.detected) ?? profiles[0];
    setDispatchProfileId(preferred?.id ?? '');
  }, [dispatchProfileId, profiles]);

  useEffect(() => {
    if (!host?.onExternalCliEvent) return undefined;
    const unsubscribe = host.onExternalCliEvent((event) => {
      if (event.type !== 'output') {
        setTasks((current) => applyMainShellExternalCliEvent(current, event));
      }
      if (event.type === 'output' && event.task.taskId === selectedRef.current) {
        if (event.entry) {
          setEntries((current) => appendEntry(current, event.entry!));
        }
        if (event.ptyData) {
          const seq = ++ptySeqRef.current;
          setPtyChunks((current) => [...current.slice(-400), { seq, data: event.ptyData! }]);
        }
      }
    });
    return unsubscribe;
  }, [host]);

  const selected = useMemo(
    () => tasks.find((task) => task.taskId === selectedId) ?? tasks[0] ?? null,
    [selectedId, tasks],
  );
  const activeView = view === 'diff' ? 'diff' : selected?.ptyId && view !== 'stream' ? 'pty' : 'stream';

  useEffect(() => {
    selectedRef.current = selected?.taskId ?? null;
  }, [selected?.taskId]);

  useEffect(() => {
    if (!selected || !host?.externalCliGetTaskOutput) return;
    let cancelled = false;
    setEntries([]);
    void host.externalCliGetTaskOutput(selected.taskId)
      .then((list) => {
        if (!cancelled) setEntries(list);
      })
      .catch((err) => {
        if (!cancelled) setError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [host, selected?.taskId]);

  useEffect(() => {
    setDiff(null);
    setConfirmApplyTarget(null);
    setNotice(null);
    setPtyChunks([]);
    setView(null);
  }, [selected?.taskId]);

  const loadDiff = useCallback(async () => {
    if (!selected || !host?.externalCliGetDiff) return;
    const targetTaskId = selected.taskId;
    const reqSeq = ++diffReqSeqRef.current;
    setConfirmApplyTarget(null);
    setDiffLoading(true);
    setError(null);
    try {
      const snapshot = await host.externalCliGetDiff(targetTaskId);
      if (reqSeq !== diffReqSeqRef.current || selectedRef.current !== targetTaskId) return;
      setDiff(snapshot);
    } catch (err) {
      if (reqSeq === diffReqSeqRef.current) setError(err);
    } finally {
      if (reqSeq === diffReqSeqRef.current) setDiffLoading(false);
    }
  }, [host, selected]);

  const openDiff = useCallback(() => {
    setView('diff');
    void loadDiff();
  }, [loadDiff]);

  const dispatchTask = useCallback(async (input: {
    profileId: string;
    prompt: string;
    mode: 'read_only' | 'worktree';
  }) => {
    if (!host?.externalCliDispatch) return;
    setDispatching(true);
    setError(null);
    try {
      const task = await host.externalCliDispatch({
        profileId: input.profileId,
        prompt: input.prompt.trim(),
        mode: input.mode,
        workspaceRoot,
        ...(sessionId ? { sessionId } : {}),
      });
      setTasks((current) => upsertTask(current, task));
      setSelectedId(task.taskId);
      setView('stream');
      setDispatchPrompt((current) => current === input.prompt ? '' : current);
    } catch (err) {
      setError(err);
    } finally {
      setDispatching(false);
    }
  }, [host, workspaceRoot, sessionId]);

  const stopTask = useCallback(async (taskId: string) => {
    if (!host?.externalCliStop) return;
    setBusyAction(`stop:${taskId}`);
    try {
      await host.externalCliStop(taskId);
      await refreshTasks();
    } catch (err) {
      setError(err);
    } finally {
      setBusyAction(null);
    }
  }, [host, refreshTasks]);

  const followUp = useCallback(async (prompt: string) => {
    if (!selected || !host?.externalCliFollowUp) return;
    const trimmed = prompt.trim();
    if (!trimmed) return;
    setBusyAction('follow-up');
    setError(null);
    try {
      const result = await host.externalCliFollowUp({ taskId: selected.taskId, prompt: trimmed });
      setNotice(result.accepted ? te('followUpAccepted') : te('followUpUnsupported'));
      if (result.accepted) {
        setTasks((current) => upsertTask(current, result.task));
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusyAction(null);
    }
  }, [host, selected]);

  const togglePty = useCallback(async () => {
    if (!selected || !host?.externalCliTogglePty) return;
    const enable = !selected.ptyId;
    setBusyAction('pty');
    setError(null);
    try {
      const result = await host.externalCliTogglePty({ taskId: selected.taskId, enablePty: enable });
      setTasks((current) => current.map((task) => (
        task.taskId === selected.taskId ? { ...task, ptyId: result.ptyId } : task
      )));
      if (selectedRef.current === selected.taskId) setView(result.ptyId ? 'pty' : 'stream');
    } catch (err) {
      setError(err);
    } finally {
      setBusyAction(null);
    }
  }, [host, selected]);

  const applyDiff = useCallback(async () => {
    if (!confirmApplyTarget || !selected || !host?.externalCliApplyDiff) return;
    if (confirmApplyTarget.taskId !== selected.taskId || diff?.snapshotId !== confirmApplyTarget.snapshotId) {
      setConfirmApplyTarget(null);
      setNotice(te('applySnapshotMismatch'));
      return;
    }
    setApplying(true);
    setError(null);
    try {
      const result = await host.externalCliApplyDiff({
        taskId: confirmApplyTarget.taskId,
        snapshotId: confirmApplyTarget.snapshotId,
      });
      setNotice(result.message);
      setConfirmApplyTarget(null);
      if (result.applied) await loadDiff();
    } catch (err) {
      setError(err);
      setConfirmApplyTarget(null);
    } finally {
      setApplying(false);
    }
  }, [confirmApplyTarget, diff?.snapshotId, host, loadDiff, selected]);

  const writePtyRaw = useCallback(async (data: string) => {
    if (!selected) return;
    if (host?.externalCliWritePty) {
      try {
        await host.externalCliWritePty({ taskId: selected.taskId, data });
      } catch (err) {
        setError(err);
      }
      return;
    }
    if (host?.externalCliFollowUp && (data.endsWith('\r') || data.endsWith('\n'))) {
      const trimmed = data.trim();
      if (trimmed) await followUp(trimmed);
    }
  }, [followUp, host, selected]);

  const resizePty = useCallback((cols: number, rows: number) => {
    if (!selected || !host?.externalCliResizePty) return;
    void host.externalCliResizePty({ taskId: selected.taskId, cols, rows }).catch(() => undefined);
  }, [host, selected]);

  const canTogglePty = Boolean(
    selected && (
      selected.ptyId ||
      (selected.status !== 'queued' && (selected.mode !== 'worktree' || Boolean(selected.worktreePath)))
    ),
  );
  const ptyDisabledTitle = !selected || canTogglePty
    ? undefined
    : selected.mode === 'worktree' && !selected.worktreePath
      ? te('ptyWorktreeNotReady')
      : te('ptyTaskQueued');

  const runningCount = tasks.filter((task) => task.status === 'running' || task.status === 'queued').length;
  const totalTokens = tasks.reduce((sum, task) => sum + (task.usage?.totalTokens ?? 0), 0);
  const totalDuration = tasks.reduce((sum, task) => sum + (task.durationMs ?? 0), 0);
  const canFollowUp = Boolean(
    selected
    && (selected.ptyId || (selected.supportsResume && selected.externalSessionId)),
  );

  return (
    <div className="@container/external-cli flex h-full min-h-0 flex-col" data-testid="external-cli-pane">
      <header className="shrink-0 border-b border-[var(--border-hairline)]">
        <div className="flex items-start gap-2 px-3 py-2">
          <Badge tone="warning" className="shrink-0 gap-1">
            <AlertTriangle className="icon-12" aria-hidden="true" />
            {te('badgeExternal')}
          </Badge>
          <p className="min-w-0 flex-1 break-words text-[length:var(--fs-count)] leading-relaxed text-[var(--text-muted)]">
            {te('badgeExternalHint')}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 border-t border-[var(--border-hairline)] px-3 py-1.5">
          <Badge className="tabular-nums [overflow-wrap:anywhere]">
            {te('aggregateRunning', { running: runningCount, total: tasks.length })}
          </Badge>
          <Badge className="tabular-nums [overflow-wrap:anywhere]">
            {te('aggregateTokens', { count: totalTokens })}
          </Badge>
          <Badge className="tabular-nums [overflow-wrap:anywhere]">
            {te('aggregateDuration', { duration: formatElapsed(totalDuration) })}
          </Badge>
        </div>
      </header>

      {!supported ? (
        <div className="border-b border-[var(--border-hairline)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {te('bridgeUnavailable')}
        </div>
      ) : null}

      {error ? (
        <div className="px-3 py-2">
          <ErrorBanner error={error} onDismiss={() => setError(null)} />
        </div>
      ) : null}

      {tasks.length > 0 ? (
        <div className="shrink-0 overflow-x-auto thin-scrollbar border-b border-[var(--border-hairline)]">
          <div className="flex min-w-full items-stretch">
            {tasks.map((task) => (
              <button
                key={task.taskId}
                type="button"
                onClick={() => setSelectedId(task.taskId)}
                className={[
                  'flex min-w-[132px] max-w-[220px] shrink-0 items-center gap-1.5 border-r border-[var(--border-hairline)] px-2.5 py-1.5 text-left text-[length:var(--fs-count)]',
                  task.taskId === selected?.taskId
                    ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                ].join(' ')}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[task.status]}`} aria-hidden="true" />
                <span className="min-w-0 truncate">{task.name}</span>
                <span className="ml-auto shrink-0 text-[var(--text-muted)]">
                  {formatElapsed(task.durationMs)}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {selected ? (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--border-hairline)] px-2 py-1">
          <SegmentedControl
            ariaLabel={te('paneTitle')}
            size="sm"
            value={activeView}
            options={[
              { value: 'stream', label: te('viewStream'), icon: <TextCursorInput className="icon-12" aria-hidden="true" /> },
              {
                value: 'pty',
                label: te('viewTerminal'),
                icon: <TerminalSquare className="icon-12" aria-hidden="true" />,
                disabled: !selected.ptyId,
              },
              { value: 'diff', label: te('viewDiff'), icon: <FileDiff className="icon-12" aria-hidden="true" /> },
            ]}
            onValueChange={(next) => {
              if (next === 'diff') openDiff();
              else setView(next);
            }}
          />
          <span className="min-w-0 text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
            {te(STATUS_TEXT_KEYS[selected.status])}
            {selected.usage?.totalTokens ? ` · ${te('tokensLabel', { count: selected.usage.totalTokens })}` : ''}
            {` · ${formatElapsed(selected.durationMs)}`}
          </span>
          <div className="ml-auto flex max-w-full flex-wrap gap-1 empty:hidden">
            {host?.externalCliTogglePty ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busyAction === 'pty' || !canTogglePty}
                title={ptyDisabledTitle}
                onClick={() => void togglePty()}
              >
                {selected.ptyId ? te('viewPtyOff') : te('viewPtyOn')}
              </Button>
            ) : null}
            {selected.status === 'running' || selected.status === 'queued' ? (
              <Button
                size="sm"
                variant="ghost-danger"
                disabled={busyAction === `stop:${selected.taskId}`}
                leftIcon={<Square className="icon-12" aria-hidden="true" />}
                onClick={() => void stopTask(selected.taskId)}
              >
                {te('progressStop')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {notice ? (
        <div className="shrink-0 border-b border-[var(--border-hairline)] px-3 py-1 text-[length:var(--fs-count)] text-[var(--status-success)]">
          {notice}
        </div>
      ) : null}

      {selected && selected.mode === 'read_only' && selected.readOnlyEnforcement === 'unconstrained_pty' ? (
        <div
          data-testid="external-cli-unconstrained-pty-warning"
          className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1 text-[length:var(--fs-count)] text-[var(--status-warning)]"
        >
          {te('dispatchReadOnlyUnconstrainedPty')}
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        {!selected ? (
          <div className="h-full overflow-y-auto thin-scrollbar">
            <div className="mx-auto flex min-h-full max-w-[552px] flex-col p-4 pb-6">
              <div className="my-auto w-full rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4">
                <div className="flex items-start gap-2.5">
                  <TerminalSquare className="icon-18 mt-0.5 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
                  <p className="m-0 text-[length:var(--fs-sm)] leading-relaxed text-[var(--text-secondary)]">
                    {te('tasksEmpty')}
                  </p>
                </div>
                {detectedOfficialProfiles.length > 0 ? (
                  <div className="mt-3 grid grid-cols-1 gap-2 @min-[34rem]/external-cli:grid-cols-2">
                    {detectedOfficialProfiles.map((profile) => {
                      const selectedProfile = dispatchProfileId === profile.id;
                      return (
                        <button
                          key={profile.id}
                          type="button"
                          aria-pressed={selectedProfile}
                          data-external-cli-profile={profile.id}
                          onClick={() => {
                            setDispatchProfileId(profile.id);
                            const focus = () => dispatchPromptRef.current?.focus();
                            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
                            else focus();
                          }}
                          className={[
                            'flex min-w-0 flex-col gap-1 border-b border-[var(--border-hairline)] px-2 py-2 text-left cursor-pointer transition-[background-color,border-color] duration-[var(--duration-micro)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] last:border-b-0',
                            selectedProfile
                              ? 'border-l-2 border-l-[var(--accent)] bg-[var(--bg-active)]'
                              : 'hover:bg-[var(--bg-hover)]',
                          ].join(' ')}
                        >
                          <span className="min-w-0 truncate text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                            {profile.name}
                          </span>
                          <span className="min-w-0 truncate font-mono text-[length:var(--fs-count)] text-[var(--text-muted)]">
                            {profile.resolvedPath ?? profile.executable}
                          </span>
                          <Badge tone="success" className="self-start">{te('detected')}</Badge>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="m-0 mt-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {te('composerNoProfile')}
                  </p>
                )}
              </div>
            </div>
          </div>
        ) : activeView === 'diff' ? (
          <DiffPanel
            task={selected}
            snapshot={diff}
            loading={diffLoading}
            applying={applying}
            onRefresh={() => void loadDiff()}
            onApply={() => {
              if (!diff || diff.taskId !== selected.taskId || !diff.snapshotId) return;
              setConfirmApplyTarget({
                taskId: diff.taskId,
                snapshotId: diff.snapshotId,
                count: diff.files.length,
              });
            }}
          />
        ) : activeView !== 'pty' ? (
          <StreamView entries={entries} taskStatus={selected.status} />
        ) : null}
        {selected?.ptyId ? (
          <div className="h-full" hidden={activeView !== 'pty'}>
            <PtyView
              taskId={selected.taskId}
              entries={entries}
              rawChunks={ptyChunks}
              onWriteRaw={writePtyRaw}
              onResize={resizePty}
            />
          </div>
        ) : null}
      </div>

      {selected ? (
        <div className="shrink-0 border-t border-[var(--border-hairline)] px-3 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={followUpText}
              onChange={(event) => setFollowUpText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || busyAction === 'follow-up' || !canFollowUp) return;
                const value = followUpText;
                setFollowUpText('');
                void followUp(value);
              }}
              disabled={!canFollowUp}
              placeholder={canFollowUp ? te('followUpPlaceholder') : te('followUpUnsupported')}
              className="min-w-0 flex-[1_1_12rem] rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[length:var(--fs-count)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none disabled:opacity-60"
            />
            <Button
              size="sm"
              variant="ghost"
              disabled={!canFollowUp || busyAction === 'follow-up'}
              leftIcon={<Send className="icon-12" aria-hidden="true" />}
              onClick={() => {
                const value = followUpText;
                setFollowUpText('');
                void followUp(value);
              }}
            >
              {te('followUpSend')}
            </Button>
            {onInsertToComposer && selected.lastLine ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onInsertToComposer(selected.lastLine ?? '')}
              >
                {te('insertToComposer')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <Composer
        profiles={profiles}
        busy={dispatching}
        profileId={dispatchProfileId}
        mode={dispatchMode}
        prompt={dispatchPrompt}
        promptRef={dispatchPromptRef}
        onProfileIdChange={setDispatchProfileId}
        onModeChange={setDispatchMode}
        onPromptChange={setDispatchPrompt}
        onDispatch={dispatchTask}
      />

      <ModalDialog
        open={confirmApplyTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmApplyTarget(null);
        }}
        title={te('diffApplyConfirmTitle')}
        description={te('diffApplyConfirmBody', { count: confirmApplyTarget?.count ?? 0 })}
        footer={(
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setConfirmApplyTarget(null)}>{te('cancel')}</Button>
            <Button
              size="sm"
              variant="primary"
              loading={applying}
              onClick={() => void applyDiff()}
            >
              {te('diffApplyConfirmAction')}
            </Button>
          </div>
        )}
      >
        <p className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {te('diffApplyConfirmHint')}
        </p>
      </ModalDialog>
    </div>
  );
};
