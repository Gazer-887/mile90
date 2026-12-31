import { format as formatConsoleArgs } from 'node:util';
import type { ClockPort } from '../core/clock.js';
import { systemClock } from '../core/clock.js';

/**
 * `-p --json` 的 stdout 纯净守卫与 NDJSON 事件发射器。
 *
 * 协议输出必须保持「每行一个 JSON 对象」。运行时里任何 console.log、
 * 第三方库直写 stdout、甚至我们自己不小心写出的进度提示，都可能把 JSON 行
 * 弄脏，让下游解析器整段报废。守卫的做法是：在启用结构化输出期间接管
 * stdout 与 console，把所有非协议写入重定向到 stderr；协议行用保存下来的
 * 原始 write 直写，不经过任何可能被改写的中转。
 */

export interface TextSink {
  write(text: string): unknown;
}

type RawWriteFn = (
  chunk: string | Uint8Array,
  encoding?: BufferEncoding | ((error?: Error | null) => void) | null,
  callback?: (error?: Error | null) => void,
) => boolean;

export interface StdoutGuard {
  /** 写一行结构化 JSON（自动补换行）；只走原始 stdout。 */
  writeJsonLine(value: unknown): void;
  /** 恢复被接管的 stdout 与 console；重复调用安全。 */
  restore(): void;
}

function toText(chunk: string | Uint8Array): string {
  return typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
}

function patchStdoutWrite(target: { write: unknown }, redirect: (text: string) => void): () => void {
  const original = target.write as RawWriteFn;
  if (typeof original !== 'function') {
    return () => undefined;
  }
  const patched: RawWriteFn = (chunk, encoding, callback) => {
    const cb = typeof encoding === 'function' ? encoding : callback;
    redirect(toText(chunk));
    cb?.(null);
    return true;
  };
  try {
    target.write = patched;
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      target.write = original;
    } catch {
      // 忽略恢复失败：进程退出前不影响协议输出正确性。
    }
  };
}

/**
 * 接管 stdout 与 console，把杂散输出改道到 stderr。
 *
 * @param stdout 协议行的目标写入端（生产环境就是 process.stdout；测试可传捕获器）。
 * @param stderr 杂散输出的去向（协议模式下通常是 process.stderr 或测试捕获器）。
 */
export function installStdoutGuard(stdout: TextSink, stderr: TextSink): StdoutGuard {
  const originalWrite = (stdout.write as unknown as RawWriteFn).bind(stdout);
  const redirect = (text: string): void => {
    if (!text) return;
    stderr.write(text);
  };

  const restores: Array<() => void> = [];
  // 先接管传入的 stdout；如果它与 process.stdout 不是同一个对象，再把全局也接管。
  const seen = new Set<unknown>();
  const patchIfUnseen = (target: { write: unknown }): void => {
    if (seen.has(target)) return;
    seen.add(target);
    restores.push(patchStdoutWrite(target, redirect));
  };
  patchIfUnseen(stdout);
  if (typeof process !== 'undefined' && process.stdout && process.stdout !== stdout) {
    patchIfUnseen(process.stdout);
  }

  const consoleTargets: Array<{ key: 'log' | 'info' | 'warn'; original: (...args: unknown[]) => void }> = [];
  for (const key of ['log', 'info', 'warn'] as const) {
    const original = console[key];
    if (typeof original !== 'function') continue;
    consoleTargets.push({ key, original: original as (...args: unknown[]) => void });
    console[key] = ((...args: unknown[]): void => {
      redirect(`${formatConsoleArgs(...args)}\n`);
    }) as typeof console.log;
  }

  let restored = false;
  return {
    writeJsonLine(value: unknown): void {
      const line = JSON.stringify(value);
      if (typeof line !== 'string') {
        throw new TypeError('NDJSON 事件必须是可 JSON 序列化的对象');
      }
      originalWrite(`${line}\n`);
    },
    restore(): void {
      if (restored) return;
      restored = true;
      for (const target of consoleTargets) {
        try {
          console[target.key] = target.original as typeof console.log;
        } catch {
          // 忽略恢复失败
        }
      }
      for (const restore of restores.reverse()) {
        restore();
      }
    },
  };
}

export const NDJSON_SCHEMA_VERSION = 1 as const;

/** 无头会话协议事件（`--json` / `--output-format ndjson`）。 */
export const NDJSON_EVENT_TYPES = [
  'session.start',
  'turn.start',
  'thinking.delta',
  'text.delta',
  'tool.call',
  'tool.result',
  'approval.auto_denied',
  'question.auto_cancelled',
  'usage',
  'turn.end',
  'error',
] as const;

export type NdjsonEventType = (typeof NDJSON_EVENT_TYPES)[number];

export interface NdjsonEvent {
  schemaVersion: typeof NDJSON_SCHEMA_VERSION;
  timestamp: string;
  type: NdjsonEventType;
  [field: string]: unknown;
}

export interface NdjsonEmitterOptions {
  /** 逐对象写出；由调用方保证一行一个 JSON（守卫的 writeJsonLine 即为此形状）。 */
  writeJsonLine: (value: unknown) => void;
  clock?: ClockPort;
}

/**
 * 按固定信封（schemaVersion / timestamp / type）逐行发事件。
 * JSON.stringify 会把字符串内的换行转义，因此每条事件天然只有一行。
 */
export class NdjsonEmitter {
  private readonly writeJsonLine: (value: unknown) => void;
  private readonly clock: ClockPort;

  constructor(options: NdjsonEmitterOptions) {
    this.writeJsonLine = options.writeJsonLine;
    this.clock = options.clock ?? systemClock;
  }

  emit(type: NdjsonEventType, fields: Record<string, unknown> = {}): NdjsonEvent {
    const timestamp = this.clock.nowIso();
    const event: NdjsonEvent = {
      schemaVersion: NDJSON_SCHEMA_VERSION,
      timestamp,
      type,
      ...fields,
    };
    // 信封字段不允许被负载覆盖，保证下游只按一种形状解析。
    event.schemaVersion = NDJSON_SCHEMA_VERSION;
    event.timestamp = timestamp;
    event.type = type;
    this.writeJsonLine(event);
    return event;
  }
}