import { StringDecoder } from 'node:string_decoder';
import { graphemes } from './terminal-width.js';

export const TERMINAL_INIT_SEQ = '\x1b[?2004h';
export const TERMINAL_RESTORE_SEQ = '\x1b[?2026l\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?1049l\x1b[?25h\x1b[0m';

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const rawKeys = new Map(Object.entries({
  '\r': 'enter', '\n': 'newline', '\t': 'tab', '\x7f': 'backspace', '\b': 'backspace',
  '\x02': 'ctrl-b', '\x03': 'ctrl-c', '\x04': 'ctrl-d', '\x07': 'ctrl-g', '\x0c': 'ctrl-l',
  '\x0f': 'ctrl-o', '\x12': 'ctrl-r', '\x14': 'ctrl-t', '\x15': 'ctrl-u', '\x1f': 'shortcuts',
} as const));
const cursorKeys = new Map(Object.entries({
  A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'shift-tab',
} as const));
const tildeKeys = new Map(Object.entries({
  1: 'home', 3: 'delete', 4: 'end', 5: 'page-up', 6: 'page-down', 7: 'home', 8: 'end',
} as const));

type ValueOf<T> = T extends Map<string, infer Value> ? Value : never;
export type TuiKey = ValueOf<typeof rawKeys> | ValueOf<typeof cursorKeys> | ValueOf<typeof tildeKeys> |
  'escape' | 'alt-v';

export type TuiInputEvent =
  | { type: 'text' | 'paste'; text: string }
  | { type: 'key'; key: TuiKey }
  | { type: 'mouse'; button: number; x: number; y: number; pressed: boolean }
  | { type: 'position'; row: number };

function modifiedKey(code: number, modifier: number): TuiKey | undefined {
  if (code === 13 && (modifier === 1 || ((modifier - 1) & 3))) return modifier === 1 ? 'enter' : 'newline';
  if (code === 9 && (modifier === 1 || ((modifier - 1) & 1))) return modifier === 1 ? 'tab' : 'shift-tab';
  if (code === 27 && modifier === 1) return 'escape';
  if (modifier === 5 && code === 47) return 'shortcuts';
  if (modifier === 3 && (code === 118 || code === 86)) return 'alt-v';
  if (modifier === 5 && code >= 64 && code <= 122) return rawKeys.get(String.fromCharCode(code & 31));
  if (code === 127 || code === 8) return 'backspace';
  return undefined;
}

function decodeSequence(sequence: string): TuiInputEvent | undefined {
  const body = sequence.slice(2, -1);
  const final = sequence.at(-1)!;
  const mouse = /^<(\d+);(\d+);(\d+)$/.exec(body);
  if (mouse && (final === 'M' || final === 'm')) {
    return { type: 'mouse', button: Number(mouse[1]), x: Number(mouse[2]), y: Number(mouse[3]), pressed: final === 'M' };
  }
  if (final === 'R' && /^\d+;\d+$/.test(body)) return { type: 'position', row: Number(body.split(';')[0]) };
  if (final === '~' || final === 'u') {
    const params = body.split(';');
    const [modifier, eventType] = (params[1] ?? '1').split(':').map(Number);
    if (eventType === 3) return undefined;
    const extended = final === 'u'
      ? modifiedKey(Number(params[0]?.split(':')[0]), modifier!)
      : params[0] === '27'
        ? modifiedKey(Number(params[2]), modifier!)
        : tildeKeys.get(params[0]!);
    return extended ? { type: 'key', key: extended } : undefined;
  }
  const key = cursorKeys.get(final);
  return key ? { type: 'key', key } : undefined;
}

export class TuiInputParser {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';
  private paste: string[] | null = null;
  private escapeReported = false;

  get awaitsEscape(): boolean {
    return this.paste === null && this.pending === '\x1b' && !this.escapeReported;
  }

  flushEscape(): TuiInputEvent[] {
    if (!this.awaitsEscape) return [];
    // 已上报 Esc 也保留前缀，防止延迟到达的粘贴起始标记退化成普通回车。
    this.escapeReported = true;
    return [{ type: 'key', key: 'escape' }];
  }

  feed(chunk: Buffer | string): TuiInputEvent[] {
    this.pending += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const events: TuiInputEvent[] = [];
    while (this.pending.length) {
      if (this.paste) {
        const end = this.pending.indexOf(PASTE_END);
        if (end === -1) {
          let tail = Math.min(this.pending.length, PASTE_END.length - 1);
          while (tail > 0 && !PASTE_END.startsWith(this.pending.slice(-tail))) tail -= 1;
          const split = this.pending.length - tail;
          if (split > 0) this.paste.push(this.pending.slice(0, split));
          this.pending = this.pending.slice(split);
          break;
        }
        this.paste.push(this.pending.slice(0, end));
        events.push({ type: 'paste', text: this.paste.join('') });
        this.paste = null;
        this.pending = this.pending.slice(end + PASTE_END.length);
      } else if (this.pending[0] === '\x1b') {
        if (this.pending.length === 1) break;
        const reported = this.escapeReported;
        this.escapeReported = false;
        const second = this.pending[1];
        if (second === '[' || second === 'O') {
          const tail = this.pending.slice(2);
          const match = (second === '[' ? /^[0-?]*[ -/]*[@-~]/ : /^[@-~]/).exec(tail)?.[0];
          if (match === undefined) {
            if (second === '[' ? /^[0-?]*[ -/]*$/.test(tail) : tail === '') break;
            this.pending = this.pending.slice(2);
            continue;
          }
          const sequence = this.pending.slice(0, match.length + 2);
          this.pending = this.pending.slice(sequence.length);
          if (sequence === PASTE_START) this.paste = [];
          else {
            const event = decodeSequence(sequence);
            if (event) events.push(event);
          }
        } else if (!reported && (second === '\r' || second === '\n' || second?.toLowerCase() === 'v')) {
          events.push({ type: 'key', key: second?.toLowerCase() === 'v' ? 'alt-v' : 'newline' });
          this.pending = this.pending.slice(2);
        } else {
          if (!reported) events.push({ type: 'key', key: 'escape' });
          this.pending = this.pending.slice(1);
        }
      } else {
        const first = this.pending[0]!;
        if (/\p{Cc}/u.test(first)) {
          const key = rawKeys.get(first);
          if (key) events.push({ type: 'key', key });
          this.pending = this.pending.slice(1);
        } else {
          const end = this.pending.search(/\p{Cc}/u);
          const count = end === -1 ? this.pending.length : end;
          events.push({ type: 'text', text: this.pending.slice(0, count) });
          this.pending = this.pending.slice(count);
        }
      }
    }
    return events;
  }
}

interface DraftPart {
  text: string;
  display: string;
  capsule?: true;
}

export class ComposerDraft {
  private content: DraftPart[] = [];
  cursor = 0;

  constructor(private readonly english = false) {}

  get parts(): readonly DraftPart[] {
    return this.content;
  }

  expand(): string {
    return this.content.map((part) => part.text).join('');
  }

  reset(text = ''): void {
    this.content = [];
    this.cursor = 0;
    this.insert(text);
  }

  restore(parts: readonly DraftPart[], cursor: number): void {
    this.content = parts.slice();
    this.cursor = cursor;
  }

  move(delta: number): void {
    this.cursor = Math.max(0, Math.min(this.content.length, this.cursor + delta));
  }

  replace(start: number, count: number, value: string): void {
    this.content.splice(start, count, { text: value, display: value });
    this.cursor = start + 1;
    this.resegment();
  }

  insert(text: string, paste = false): void {
    if (!text) return;
    if (paste) {
      const rows = text.split(/\r\n?|\n/).length;
      const chars = Array.from(text).length;
      if (rows > 5 || chars > 300) {
        const label = this.english
          ? `[📋 Paste · ${rows} lines · ${chars} chars]`
          : `[📋 粘贴文本 · ${rows}行 · ${chars}字]`;
        this.content.splice(this.cursor, 0, { text, display: label, capsule: true });
        this.cursor += 1;
        return;
      }
    }
    this.replace(this.cursor, 0, text);
  }

  backspace(): void {
    if (this.cursor > 0) this.replace(this.cursor - 1, 1, '');
  }

  delete(): void {
    if (this.cursor < this.content.length) this.replace(this.cursor, 1, '');
  }

  private resegment(): void {
    let start = this.cursor;
    while (start > 0 && !this.content[start - 1]?.capsule) start -= 1;
    let end = this.cursor;
    while (end < this.content.length && !this.content[end]?.capsule) end += 1;
    const run = this.content.slice(start, end);
    const caret = run.slice(0, this.cursor - start).reduce((size, part) => size + part.text.length, 0);
    const parts = Array.from(graphemes.segment(run.map((part) => part.text).join('')));
    this.content = this.content.slice(0, start).concat(
      parts.map(({ segment }) => ({ text: segment, display: segment })),
      this.content.slice(end),
    );
    this.cursor = start + parts.filter(({ index }) => index < caret).length;
  }
}

type RestoreEvent = 'SIGINT' | 'SIGTERM' | 'SIGBREAK' | 'uncaughtExceptionMonitor' | 'exit';
export interface TuiSignals {
  on(event: RestoreEvent, listener: () => void): unknown;
  off(event: RestoreEvent, listener: () => void): unknown;
}

export function installTerminalRestore(options: {
  write: (text: string) => void;
  setRawMode?: (raw: boolean) => void;
  wasRaw?: boolean;
  signals?: TuiSignals;
  onSignal: () => void;
}): () => void {
  const signals = options.signals ?? process;
  let restored = false;
  function restore(): void {
    if (restored) return;
    restored = true;
    signals.off('SIGINT', onSignal);
    signals.off('SIGTERM', onSignal);
    signals.off('SIGBREAK', onSignal);
    signals.off('uncaughtExceptionMonitor', restore);
    signals.off('exit', restore);
    try { options.setRawMode?.(options.wasRaw ?? false); } catch { /* 终端可能已断开。 */ }
    try { options.write(TERMINAL_RESTORE_SEQ); } catch { /* 仍须保留原始退出原因。 */ }
  }
  function onSignal(): void {
    restore();
    options.onSignal();
  }
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);
  signals.on('SIGBREAK', onSignal);
  signals.on('uncaughtExceptionMonitor', restore);
  signals.on('exit', restore);
  return restore;
}
