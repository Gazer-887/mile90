import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { redactErrorText } from '../shared/contracts/session.js';
import { redactSecrets } from '../core/provider/config.js';
import {
  isAllowedRendererUrl,
  type AllowedRendererOriginConfig,
  type IpcSenderFrameLike,
  type IpcWebContentsLike,
} from '../host/ipc-security.js';

const WATCHDOG_INTERVAL_MS = 500;
const WATCHDOG_WARNING_MS = 1_000;
const LOG_INTERVAL_MS = 30_000;
const RAW_MESSAGE_LIMIT = 16_384;
const MESSAGE_LIMIT = 2_048;

type DiagnosticEvent =
  | { kind: 'event-loop-stall'; level: 'warning'; delayMs: number }
  | { kind: 'renderer-error'; level: 'error'; message: string };

export const MAX_FINGERPRINTS = 64;

// 先脱敏再归一化哈希；保留短状态码，避免把 HTTP 401 和 429 合并。
export function computeDiagnosticFingerprint(event: DiagnosticEvent): string {
  if (event.kind === 'event-loop-stall') return event.kind;
  const normalized = redactErrorText(event.message)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b|\b0x[\da-f]+\b|\b\d{6,}\b|:\d+:\d+\b/gi, '#')
    .replace(/\s+/g, ' ').trim();
  return `renderer-error:${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
}

type RendererTarget = Pick<IpcWebContentsLike, 'mainFrame' | 'getURL'> & { isDestroyed(): boolean };

interface RendererConsoleEvent {
  level: string;
  message: string;
  frame: IpcSenderFrameLike | null;
}

function isOwnedRendererError(
  target: RendererTarget,
  event: RendererConsoleEvent,
  allowedOrigin: AllowedRendererOriginConfig,
): boolean {
  try {
    return event.level === 'error' && !target.isDestroyed() && event.frame !== null &&
      event.frame === target.mainFrame && isAllowedRendererUrl(event.frame.url, allowedOrigin) &&
      isAllowedRendererUrl(target.getURL(), allowedOrigin);
  } catch {
    return false;
  }
}

export function createRuntimeDiagnostics(options: {
  enabled: boolean;
  append: (line: string, signal: AbortSignal) => Promise<unknown>;
  redact: (text: string) => string;
  monotonicNow?: () => number;
  now?: () => Date;
}) {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const now = options.now ?? (() => new Date());
  const abort = new AbortController();
  const lastReport = new Map<string, { lastReportedAt: number; suppressedCount: number }>();
  const scheduled = new Set<string>();
  let pending = Promise.resolve();
  let suspended = 0;

  function report(event: DiagnosticEvent): void {
    if (!options.enabled || abort.signal.aborted || suspended > 0) return;
    const key = computeDiagnosticFingerprint(event);
    const tick = monotonicNow();
    const previous = lastReport.get(key);
    if (previous) {
      // LRU：命中移到尾部，避免窗口内活跃热点被当作最旧项淘汰。
      lastReport.delete(key);
      lastReport.set(key, previous);
      if (scheduled.has(key) || tick - previous.lastReportedAt < LOG_INTERVAL_MS) {
        previous.suppressedCount++;
        return;
      }
    } else if (scheduled.has(key)) {
      return;
    }
    if (!previous && lastReport.size >= MAX_FINGERPRINTS) {
      lastReport.delete(lastReport.keys().next().value!);
    }
    const suppressedCount = previous?.suppressedCount ?? 0;
    lastReport.set(key, { lastReportedAt: tick, suppressedCount: 0 });
    scheduled.add(key);
    const line = JSON.stringify({
      at: now().toISOString(), ...event, ...(suppressedCount > 0 ? { suppressedCount } : {}),
    }) + '\n';
    pending = pending.then(async () => {
      if (!abort.signal.aborted) await options.append(line, abort.signal);
    }).catch(() => {
      // 诊断写入失败不能打断业务或触发下一条诊断。
    }).finally(() => {
      scheduled.delete(key);
    });
  }

  let previousTick = monotonicNow();
  const timer = options.enabled ? setInterval(() => {
    const currentTick = monotonicNow();
    const delay = currentTick - previousTick - WATCHDOG_INTERVAL_MS;
    previousTick = currentTick;
    if (delay > WATCHDOG_WARNING_MS) {
      report({ kind: 'event-loop-stall', level: 'warning', delayMs: Math.ceil(delay) });
    }
  }, WATCHDOG_INTERVAL_MS).unref() : null;

  return {
    captureRendererError(
      target: RendererTarget,
      event: RendererConsoleEvent,
      allowedOrigin: AllowedRendererOriginConfig,
    ): string | null {
      if (!isOwnedRendererError(target, event, allowedOrigin)) return null;
      const message = options.redact(redactSecrets(redactErrorText(event.message.slice(0, RAW_MESSAGE_LIMIT))))
        .trim().slice(0, MESSAGE_LIMIT);
      if (!message) return null;
      report({ kind: 'renderer-error', level: 'error', message });
      return message;
    },
    async withWritesPaused<T>(operation: () => T | Promise<T>): Promise<T> {
      suspended += 1;
      try {
        await pending;
        return await operation();
      } finally {
        suspended -= 1;
      }
    },
    stop(): Promise<void> | null {
      if (timer) clearInterval(timer);
      abort.abort();
      return scheduled.size > 0 ? pending : null;
    },
  };
}
