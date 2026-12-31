export type ExplicitMention =
  | { kind: 'file' | 'dir'; path: string; raw: string }
  | { kind: 'mcp'; serverName: string; uri: string; raw: string };

function countChar(value: string, ch: string): number {
  return value.split(ch).length - 1;
}

// 英文句子标点与无配对右括号不属于路径/URI 本体，但 `a(1).md` 与 URI 内的 `:`、`?`、`&` 必须保留。
function trimBareValue(raw: string): string {
  let value = raw;
  while (value) {
    const last = value[value.length - 1]!;
    if (',.;:!?'.includes(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(value, ')') > countChar(value, '(')) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(value, ']') > countChar(value, '[')) {
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return value;
}

function quote(value: string): string {
  const needsQuote = value.includes('"') || /[\s'\x60，。、；：！？（）【】《》〈〉「」『』“”‘’]/.test(value) ||
    trimBareValue(value) !== value;
  return needsQuote ? '"' + value.replace(/["\\]/g, '\\$&') + '"' : value;
}

export function formatFileMention(relPath: string, kind: 'file' | 'dir'): string {
  return '@' + kind + ':' + quote(relPath.replaceAll('\\', '/')) + ' ';
}

export function formatMcpResourceMention(serverName: string, uri: string): string {
  return '@mcp:' + serverName + ':' + quote(uri) + ' ';
}

function maskRange(chars: string[], start: number, end: number) {
  for (let i = start; i < end; i++) {
    if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
  }
}

function maskInlineRuns(segment: string, offset: number, chars: string[]) {
  const runs: Array<{ start: number; end: number; length: number }> = [];
  for (const m of segment.matchAll(/\x60+/g)) {
    const value = m[0];
    runs.push({ start: offset + m.index!, end: offset + m.index! + value.length, length: value.length });
  }
  for (let i = 0; i < runs.length; i++) {
    const opener = runs[i]!;
    let closerIndex = -1;
    for (let j = i + 1; j < runs.length; j++) {
      if (runs[j]!.length === opener.length) {
        closerIndex = j;
        break;
      }
    }
    if (closerIndex === -1) continue;
    const closer = runs[closerIndex]!;
    maskRange(chars, opener.start, closer.end);
    i = closerIndex;
  }
}

// CommonMark：围栏内不解析行内代码；未被同长反引号闭合的反引号串是字面量，不能吞掉后续正文。
function maskInlineCode(text: string): string {
  const chars = text.split('');
  const segments: Array<[number, number]> = [];
  const fenceRe = /^( {0,3})(\x60{3,}|~{3,})[^\r\n]*/gm;
  let fence = '';
  let segmentStart = 0;
  for (const m of text.matchAll(fenceRe)) {
    const raw = m[0];
    const marker = m[2]!;
    const start = m.index!;
    const end = start + raw.length;
    if (!fence) {
      segments.push([segmentStart, start]);
      fence = marker;
    } else if (marker.startsWith(fence) && raw.trim() === marker) {
      fence = '';
      segmentStart = end;
    }
  }
  if (!fence) segments.push([segmentStart, text.length]);
  for (const [s, e] of segments) maskInlineRuns(text.slice(s, e), s, chars);
  return chars.join('');
}

export function extractExplicitMentions(text: string): ExplicitMention[] {
  const result = new Map<string, ExplicitMention>();
  const scanText = maskInlineCode(text);
  const tokens = /^( {0,3})(\x60{3,}|~{3,})[^\r\n]*|(\x60+)|(?<![A-Za-z0-9._%+\-@])@(file|dir|mcp:([A-Za-z0-9_-]{1,48})):(?:"((?:\\.|[^"\\\r\n])*)"|([^\s"'\x60，。、；：！？（）【】《》〈〉「」『』“”‘’]+))/gm;
  let fence = '';
  for (const match of scanText.matchAll(tokens)) {
    const [raw, , marker, ticks, kind, serverName, quoted, bare] = match;
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && raw.trim() === marker) fence = '';
      continue;
    }
    if (fence) continue;
    if (ticks) continue;
    const value = quoted !== undefined ? quoted.replace(/\\(["\\])/g, '$1') : trimBareValue(bare ?? '');
    if (!value) continue;
    const mentionRaw = quoted !== undefined ? raw : '@' + kind + ':' + value;
    const key = JSON.stringify([kind, value]);
    if (!result.has(key)) result.set(key, kind === 'dir' || kind === 'file'
      ? { kind, path: value, raw: mentionRaw }
      : { kind: 'mcp', serverName: serverName!, uri: value, raw: mentionRaw });
  }
  return [...result.values()];
}
