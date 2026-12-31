import { describe, expect, it } from 'vitest';
import {
  isTerminalAutoResponse, utf8ByteLength, formatTerminalHeaderPath, summarizeTerminalPaste,
  splitPtyChunksByUtf8Bytes, unwrapBracketedPaste,
  TERMINAL_PASTE_BRACKET_START as start, TERMINAL_PASTE_BRACKET_END as end,
} from '../../src/renderer/src/components/workbench/terminal-input.js';

describe('终端输入过滤', () => {
  it('拦截 xterm 设备属性自动应答，用户输入一律放行', () => {
    // DA 应答：回灌 PTY 会被 shell 回显成提示符里的残码。
    expect(isTerminalAutoResponse('\u001b[?1;2c')).toBe(true);
    expect(isTerminalAutoResponse('\u001b[?62;c')).toBe(true);
    expect(isTerminalAutoResponse('\u001b[?c')).toBe(true);

    // 用户输入必须原样转发：普通字符、回车、方向键、粘贴内容、组合序列。
    expect(isTerminalAutoResponse('echo hi\r')).toBe(false);
    expect(isTerminalAutoResponse('\u001b[A')).toBe(false);
    expect(isTerminalAutoResponse('\u001b[200~paste\u001b[201~')).toBe(false);
    expect(isTerminalAutoResponse('\u001b[?1;2c echo')).toBe(false);
    expect(isTerminalAutoResponse('')).toBe(false);
  });
});

describe('终端分段粘贴和路径', () => {
  it('按码点分段，精确遵守 UTF-8 字节上限', () => {
    expect(utf8ByteLength('a中🐉')).toBe(8);
    for (const data of ['', 'ascii', '中文🐉a'.repeat(5000), start + 'x'.repeat(16376) + end]) {
      for (const cap of [4, 7, 16384]) {
        const chunks = splitPtyChunksByUtf8Bytes(data, cap);
        expect(chunks.join('')).toBe(data);
        expect(chunks.every((part) => utf8ByteLength(part) <= cap && new TextDecoder().decode(new TextEncoder().encode(part)) === part)).toBe(true);
      }
    }
    expect(() => splitPtyChunksByUtf8Bytes('a', 3)).toThrow(RangeError);
  });

  it('仅解开完整外层标记，预览隔离控制字符，按 CRLF、CR 和 LF 计行', () => {
    const text = '中🐉\r\n\t\u0000a\rb\nc';
    expect(unwrapBracketedPaste(start + text)).toEqual({ text: start + text, bracketed: false });
    const raw = start + text + end;
    expect(unwrapBracketedPaste(raw)).toEqual({ text, bracketed: true });
    expect(summarizeTerminalPaste(raw)).toMatchObject({
      byteLength: new TextEncoder().encode(raw).length, charCount: [...text].length, lineCount: 4,
      hasNewlines: true, bracketed: true, headPreview: '中🐉\n\ta\nb\nc', truncatedPreview: false,
    });
    expect(summarizeTerminalPaste('龙'.repeat(240) + 'x'.repeat(30000) + '🐉'.repeat(160))).toMatchObject({
      truncatedPreview: true, headPreview: '龙'.repeat(240), tailPreview: '🐉'.repeat(160), chunkCount: 2,
    });
  });

  it('保留末端目录与盘符根', () => {
    expect(formatTerminalHeaderPath('F:\\a\\workspace\\')).toEqual({ prefix: 'F:\\a\\', leaf: 'workspace' });
    expect(formatTerminalHeaderPath('/a/b/')).toEqual({ prefix: '/a/', leaf: 'b' });
    for (const leaf of ['F:\\', '/', 'workspace']) expect(formatTerminalHeaderPath(leaf)).toEqual({ prefix: '', leaf });
  });
});
