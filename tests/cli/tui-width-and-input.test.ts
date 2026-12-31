import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import {
  displayWidth, truncateToWidth, wrapLinesByWidth,
} from '../../src/cli/tui/terminal-width.js';
import {
  ComposerDraft, installTerminalRestore, TERMINAL_INIT_SEQ, TERMINAL_RESTORE_SEQ, TuiInputParser,
} from '../../src/cli/tui/input-engine.js';
import { runCli } from '../../src/cli/index.js';

test('宽度按字素簇计算，安全截断保留 ConPTY 最后一列', () => {
  const wide = '\x1b[31m中Ａカ한𠀀👩🏽‍💻🇨🇳1️⃣\x1b[0m';
  expect(displayWidth(wide)).toBe(16);
  expect(displayWidth('e\u0301\u200b\u0301')).toBe(1);
  expect(displayWidth('© ©️')).toBe(4);
  expect(truncateToWidth('中a👩🏽‍💻', 5)).toBe('中a');
  expect(truncateToWidth('abcdef', 1)).toBe('a');
  expect(wrapLinesByWidth('中a👩🏽‍💻\r\n文\n', 3)).toEqual(['中a', '👩🏽‍💻', '文', '']);
});

test('分片 UTF-8 和连续中文输入只产生普通文本，编辑不会拆开字素簇', () => {
  const input = new TuiInputParser();
  const draft = new ComposerDraft();
  const bytes = Buffer.from('九十里路'.repeat(80) + '👩🏽‍💻e\u0301');
  for (const byte of bytes) {
    for (const event of input.feed(Buffer.from([byte]))) {
      expect(event.type).toBe('text');
      if (event.type === 'text') draft.insert(event.text);
    }
  }
  expect(draft.expand()).toBe(bytes.toString());
  draft.backspace();
  draft.backspace();
  expect(draft.expand()).toBe('九十里路'.repeat(80));
});

test('只有成对粘贴标记触发粘贴，完整保留回车和大段内容', () => {
  const input = new TuiInputParser();
  const draft = new ComposerDraft();
  const payload = '九十里路\r\n'.repeat(6) + '\x1b[A尾声';
  expect(input.feed('\x1b[20')).toEqual([]);
  expect(input.feed('0~' + payload + '\x1b[201')).toEqual([]);
  const events = input.feed('~\r');
  expect(events).toEqual([{ type: 'paste', text: payload }, { type: 'key', key: 'enter' }]);
  draft.insert('前');
  draft.insert(payload, true);
  draft.insert('后');
  expect(draft.parts.map((part) => part.display).join('')).toBe('前[📋 粘贴文本 · 7行 · 41字]后');
  expect(draft.expand()).toBe('前' + payload + '后');
  draft.move(-1);
  draft.backspace();
  expect(draft.expand()).toBe('前后');
  draft.insert('x'.repeat(301), true);
  expect(draft.parts[1]?.display).toBe('[📋 粘贴文本 · 1行 · 301字]');
});

test('原始按键、分片 CSI u 与 SGR 鼠标按协议解码', () => {
  const input = new TuiInputParser();
  expect(input.feed('\x1b[<64;12;')).toEqual([]);
  expect(input.feed('3M\x1b[<0;5;7m')).toEqual([
    { type: 'mouse', button: 64, x: 12, y: 3, pressed: true },
    { type: 'mouse', button: 0, x: 5, y: 7, pressed: false },
  ]);
  const keys = '\x1b[A\x1b[B\x1b[D\x1b[C\x1bOH\x1b[4~\x7f\x1b[3~\x1b\r\x1b[13;2u\x1b[13;3u' +
    '\n\r\t\x1b[Z\x03\x04\x0c\x0f\x14\x15\x1b[5~\x1b[6~';
  expect(input.feed(keys).map((event) => event.type === 'key' ? event.key : event.type)).toEqual([
    'up', 'down', 'left', 'right', 'home', 'end', 'backspace', 'delete',
    'newline', 'newline', 'newline', 'newline', 'enter', 'tab', 'shift-tab',
    'ctrl-c', 'ctrl-d', 'ctrl-l', 'ctrl-o', 'ctrl-t', 'ctrl-u', 'page-up', 'page-down',
  ]);
  expect(input.feed('\x1b')).toEqual([]);
  expect(input.flushEscape()).toEqual([{ type: 'key', key: 'escape' }]);
});

test('ESC 首字节延迟后，完整粘贴标记仍保护内部回车', () => {
  const input = new TuiInputParser();
  input.feed('\x1b');
  expect(input.flushEscape()).toEqual([{ type: 'key', key: 'escape' }]);
  expect(input.flushEscape()).toEqual([]);
  expect(input.feed('[200~第一行\r第二行\x1b[201~')).toEqual([{ type: 'paste', text: '第一行\r第二行' }]);
});

test.each(['SIGINT', 'SIGTERM', 'SIGBREAK', 'uncaughtExceptionMonitor', 'exit'] as const)('终端在 %s 后恢复且只恢复一次', (event) => {
  const signals = new EventEmitter();
  const write = vi.fn();
  const raw = vi.fn();
  const onSignal = vi.fn();
  const dispose = installTerminalRestore({ write, setRawMode: raw, signals, onSignal });
  expect(TERMINAL_INIT_SEQ).toBe('\x1b[?2004h');
  signals.emit(event);
  dispose();
  expect(raw).toHaveBeenCalledExactlyOnceWith(false);
  expect(write).toHaveBeenCalledExactlyOnceWith(TERMINAL_RESTORE_SEQ);
  expect(TERMINAL_RESTORE_SEQ).toBe('\x1b[?2026l\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?1049l\x1b[?25h\x1b[0m');
  expect(onSignal).toHaveBeenCalledTimes(event.startsWith('SIG') ? 1 : 0);
  expect(signals.listenerCount(event)).toBe(0);
});

test('重定向标准流时裸命令和 tui 都输出普通帮助', async () => {
  for (const argv of [[], ['tui']]) {
    const stdout = vi.fn();
    expect(await runCli(argv, { io: { isTTY: false, stdout }, tui: { stdin: new PassThrough() } })).toBe(0);
    const help: string = stdout.mock.calls[0]![0];
    expect(help).toContain('sessions');
    expect(help).not.toContain('\x1b[');
  }
});
