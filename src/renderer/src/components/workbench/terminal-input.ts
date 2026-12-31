/**
 * xterm 对「设备属性查询（DA）」的自动应答形如 `ESC[?1;2c`。
 *
 * 它不是用户输入：TerminalPane 的 `onData` 会把终端产生的一切数据回灌 PTY，
 * 这条应答被 shell 回显到提示符行后变成可见残码（例如提示符路径中间插进 `[?1;2c`），
 * 拖出/回嵌后历史回放时尤其明显。这里只拦这一种自动应答，用户输入（方向键、粘贴、
 * 中文输入等）一律照常转发。
 *
 * 逐字符判定而不是正则：ESC 是控制字符，正则字面量会被 lint 的 no-control-regex 拦下。
 */
export function isTerminalAutoResponse(data: string): boolean {
  // 最短合法形态是 `ESC [ ? c`。
  if (data.length < 4) return false;
  if (data.charCodeAt(0) !== 0x1b) return false; // ESC
  if (data.charCodeAt(1) !== 0x5b) return false; // [
  if (data.charCodeAt(2) !== 0x3f) return false; // ?
  if (data.charCodeAt(data.length - 1) !== 0x63) return false; // c
  for (let i = 3; i < data.length - 1; i += 1) {
    const code = data.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isSemicolon = code === 0x3b;
    if (!isDigit && !isSemicolon) return false;
  }
  return true;
}

export const TERMINAL_PASTE_CHUNK_BYTES = 16 * 1024;
export const TERMINAL_PASTE_BRACKET_START = '\u001b[200~';
export const TERMINAL_PASTE_BRACKET_END = '\u001b[201~';

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function unwrapBracketedPaste(data: string) {
  const bracketed = data.startsWith(TERMINAL_PASTE_BRACKET_START) && data.endsWith(TERMINAL_PASTE_BRACKET_END);
  const text = bracketed ? data.slice(TERMINAL_PASTE_BRACKET_START.length, -TERMINAL_PASTE_BRACKET_END.length) : data;
  return { text, bracketed };
}

export function splitPtyChunksByUtf8Bytes(data: string, maxChunkBytes = TERMINAL_PASTE_CHUNK_BYTES): string[] {
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 4) throw new RangeError('maxChunkBytes >= 4');
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  // 结束标记尽量整段发送，避免中途取消留下半条转义序列。
  const endAt = maxChunkBytes >= TERMINAL_PASTE_BRACKET_END.length && data.endsWith(TERMINAL_PASTE_BRACKET_END)
    ? data.length - TERMINAL_PASTE_BRACKET_END.length : -1;
  for (let i = 0; i < data.length;) {
    const point = data.codePointAt(i)!;
    const width = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + (i === endAt ? TERMINAL_PASTE_BRACKET_END.length : width) > maxChunkBytes) {
      chunks.push(data.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += width;
    i += point > 0xffff ? 2 : 1;
  }
  if (start < data.length) chunks.push(data.slice(start));
  return chunks;
}

export function summarizeTerminalPaste(data: string) {
  const { text, bracketed } = unwrapBracketedPaste(data);
  let charCount = 0;
  let lineCount = 1;
  let previous = '';
  const head: string[] = [];
  const tail: string[] = [];
  let overflow = 0;
  for (const char of text) {
    charCount++;
    if (char === '\r' || (char === '\n' && previous !== '\r')) lineCount++;
    const skipLF = previous === '\r' && char === '\n';
    previous = char;
    if (skipLF || (char < ' ' && !['\r', '\n', '\t'].includes(char))) continue;
    const visible = char === '\r' ? '\n' : char;
    if (head.length < 240) head.push(visible);
    else tail[overflow++ % 160] = visible;
  }
  const truncatedPreview = overflow > 160;
  const offset = overflow % 160;
  return {
    byteLength: utf8ByteLength(data), charCount, lineCount,
    chunkCount: splitPtyChunksByUtf8Bytes(data).length,
    hasNewlines: lineCount > 1, bracketed, truncatedPreview,
    headPreview: head.join('') + (truncatedPreview ? '' : tail.join('')),
    tailPreview: truncatedPreview ? tail.slice(offset).concat(tail.slice(0, offset)).join('') : '',
  };
}

export function formatTerminalHeaderPath(workspaceRoot: string) {
  const path = workspaceRoot.replace(/[\\/]+$/, '');
  if (!path || /^[a-z]:$/i.test(path)) return { prefix: '', leaf: workspaceRoot };
  const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
  return { prefix: path.slice(0, split), leaf: path.slice(split) };
}
