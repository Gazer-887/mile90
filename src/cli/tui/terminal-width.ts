import { stripVTControlCharacters } from 'node:util';

export const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

const invisible = /[\p{Mark}\p{Cf}\p{Cc}]/u;
const emojiPresentation = /\p{Emoji_Presentation}/u;
const pictograph = /\p{Extended_Pictographic}/u;

function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f &&
      (code < 0x4dc0 || code > 0x4dff)) ||
    (code >= 0xa960 && code <= 0xa97c) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x16fe0 && code <= 0x18dff) ||
    (code >= 0x1aff0 && code <= 0x1b2ff) ||
    (code >= 0x1f200 && code <= 0x1f251) ||
    (code >= 0x20000 && code <= 0x3fffd);
}

export function graphemeWidth(segment: string): number {
  const visible = Array.from(segment).filter((char) => !invisible.test(char));
  if (!visible.length) return 0;
  if (segment.includes('\u20e3') || (!segment.includes('\ufe0e') &&
    (emojiPresentation.test(segment) ||
      (pictograph.test(segment) && /[\ufe0f\u200d]/u.test(segment))))) return 2;
  return visible.some((char) => isWide(char.codePointAt(0)!)) ? 2 : 1;
}

export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
    .replace(/\p{Cc}/gu, (char) => char === '\n' ? char : '');
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of graphemes.segment(stripVTControlCharacters(text))) {
    width += graphemeWidth(segment);
  }
  return width;
}

export function safeWidth(columns: number): number {
  return Math.max(1, Math.floor(columns) - 1);
}

/** 第二个参数是终端列数，始终给 ConPTY 留出最后一列。 */
export function truncateToWidth(text: string, maxWidth: number): string {
  const ceiling = safeWidth(maxWidth);
  let width = 0;
  let result = '';
  for (const { segment } of graphemes.segment(terminalText(text))) {
    if (segment === '\n') break;
    width += graphemeWidth(segment);
    if (width > ceiling) break;
    result += segment;
  }
  return result;
}

/** 换行使用已分配的内容宽度，调用者负责预留终端最后一列。 */
export function wrapLinesByWidth(text: string, maxWidth: number): string[] {
  const limit = Math.max(1, Math.floor(maxWidth));
  const lines: string[] = [];
  for (const logicalLine of terminalText(text).split('\n')) {
    let line = '';
    let width = 0;
    for (const { segment } of graphemes.segment(logicalLine)) {
      const cells = graphemeWidth(segment);
      const printable = cells > limit ? '�' : segment;
      const size = Math.min(cells, limit);
      if (width + size > limit) {
        lines.push(line);
        line = '';
        width = 0;
      }
      line += printable;
      width += size;
    }
    lines.push(line);
  }
  return lines;
}
