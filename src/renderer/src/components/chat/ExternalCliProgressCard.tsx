import { getLocale, subscribeLocale } from '@shared/i18n/index.js';
import { te } from '@shared/i18n/external-cli.js';
import type { ExternalCliTaskSummary } from '@shared/desktop';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ExternalLink, Square } from 'lucide-react';

/**
 * 主会话里的外援进度迷你卡。
 *
 * 刻意只有内存态：任务对象来自 `onExternalCliEvent` 推送，本组件不写会话、不落库，
 * 所以外援输出永远不会变成 `messages` 里的一条气泡。刷新频率在组件侧再兜一次
 * 500ms 节流，避免高频 stdout 让主会话跟着重渲染。
 */

export interface ExternalCliProgressCardProps {
  task: ExternalCliTaskSummary;
  /** 节流窗口；默认 500ms（与宿主事件节流同口径）。 */
  throttleMs?: number;
  onOpenLive?: (taskId: string) => void;
  onStop?: (taskId: string) => void;
  onDismiss?: (taskId: string) => void;
  stopping?: boolean;
  className?: string;
}

const DEFAULT_THROTTLE_MS = 500;

function useExternalCliLocale(): void {
  useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

function useThrottledTask(task: ExternalCliTaskSummary, throttleMs: number): ExternalCliTaskSummary {
  const [display, setDisplay] = useState(task);
  const pendingRef = useRef(task);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAtRef = useRef(0);

  useEffect(() => {
    pendingRef.current = task;
    if (timerRef.current) return;
    const elapsed = Date.now() - lastAtRef.current;
    if (elapsed >= throttleMs) {
      lastAtRef.current = Date.now();
      setDisplay(task);
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastAtRef.current = Date.now();
      setDisplay(pendingRef.current);
    }, Math.max(0, throttleMs - elapsed));
  }, [task, throttleMs]);

  useEffect(() => () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  return display;
}

const STATUS_TEXT_KEYS = {
  queued: 'statusQueued',
  running: 'statusRunning',
  completed: 'statusCompleted',
  failed: 'statusFailed',
  stopped: 'statusStopped',
} as const;

const STATUS_TONE: Record<ExternalCliTaskSummary['status'], string> = {
  queued: 'text-[var(--text-muted)]',
  running: 'text-[var(--status-auto)]',
  completed: 'text-[var(--status-success)]',
  failed: 'text-[var(--status-danger)]',
  stopped: 'text-[var(--status-warning)]',
};

function elapsedMs(task: ExternalCliTaskSummary, now: number): number {
  const started = Date.parse(task.startedAt);
  if (!Number.isFinite(started)) return task.durationMs ?? 0;
  const finished = task.finishedAt ? Date.parse(task.finishedAt) : now;
  const end = Number.isFinite(finished) ? finished : now;
  return Math.max(0, end - started);
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes}m${rest.toString().padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${(minutes % 60).toString().padStart(2, '0')}m`;
}

export const ExternalCliProgressCard: React.FC<ExternalCliProgressCardProps> = ({
  task,
  throttleMs = DEFAULT_THROTTLE_MS,
  onOpenLive,
  onStop,
  onDismiss,
  stopping = false,
  className = '',
}) => {
  useExternalCliLocale();
  const view = useThrottledTask(task, throttleMs);
  const [now, setNow] = useState(() => Date.now());
  const live = view.status === 'running' || view.status === 'queued';

  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  const handoffDoneText =
    !live && view.delivery === 'handoff' && view.mode === 'worktree' && view.status === 'completed'
      ? te('handoffCompletedSummary', { count: view.changedFilesCount ?? 0 })
      : null;
  const progress = view.lastLine?.trim()
    || handoffDoneText
    || (view.status === 'queued' ? te('progressWaitingSlot') : te('progressNoOutput'));
  const tokens = view.usage?.totalTokens;

  return (
    <div
      data-testid="external-cli-progress-card"
      data-status={view.status}
      className={[
        'flex flex-col gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)]',
        'bg-[var(--bg-island)] px-3 py-2 text-[length:var(--fs-xs)]',
        className,
      ].join(' ')}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
          {te('badgeExternal')}
        </span>
        <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">{view.name}</span>
        <span className={`shrink-0 ${STATUS_TONE[view.status]}`}>{te(STATUS_TEXT_KEYS[view.status])}</span>
        <span className="shrink-0 text-[var(--text-muted)]" data-testid="external-cli-elapsed">
          {formatElapsed(elapsedMs(view, now))}
        </span>
        {tokens ? (
          <span className="shrink-0 text-[var(--text-muted)]">{te('tokensLabel', { count: tokens })}</span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {onOpenLive ? (
            <button
              type="button"
              onClick={() => onOpenLive(view.taskId)}
              className="inline-flex items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {te('progressOpenLive')}
              <ExternalLink className="icon-12" aria-hidden="true" />
            </button>
          ) : null}
          {onStop && live ? (
            <button
              type="button"
              disabled={stopping}
              onClick={() => onStop(view.taskId)}
              className="inline-flex items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--status-danger)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <Square className="icon-12" aria-hidden="true" />
              {stopping ? te('progressStopping') : te('progressStop')}
            </button>
          ) : null}
          {!live && onDismiss ? (
            <button
              type="button"
              onClick={() => onDismiss(view.taskId)}
              className="inline-flex items-center rounded-[var(--radius-control)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {te('dismiss')}
            </button>
          ) : null}
        </span>
      </div>
      <div className="min-w-0 truncate text-[var(--text-muted)]" title={progress}>
        {progress}
      </div>
    </div>
  );
};