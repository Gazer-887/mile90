import zlib from 'node:zlib';

/**
 * PDF 与视频容器的识别与保守文本提取（2026-11-19）。
 *
 * 为什么不引依赖：解析 PDF 需要完整 xref/对象流/字体映射，那是一家专门的
 * 库（pdfjs、pdf-parse 之类），体积与安全面都不小。这里只做一件确定性的事：
 * 把**未加密** PDF 里 FlateDecode 的文本流解出来，能抽到就给模型看，
 * 抽不到就如实说「内容不可读」——绝不假装解析成功。
 *
 * 限制（必须如实写在附件备注里）：
 * - 加密 / 扫描件（图片型 PDF）/ 字体为自定义编码的 PDF 抽不出文字；
 * - 表格结构、排版顺序不保证（按内容流顺序拼接）；
 * - 不解析页数（要读 xref 与页面树，超出本模块范围）。
 */

export type VideoContainer = 'mp4' | 'mov' | 'webm' | 'mkv' | 'avi';

/** PDF 魔数：文件头必须是 `%PDF-`（允许前面有少量垃圾的 PDF 少见，不做兼容）。 */
export function detectPdf(head: Buffer): boolean {
  return head.length >= 5 && head.toString('latin1', 0, 5) === '%PDF-';
}

/**
 * 视频容器识别。只认头部特征，不看扩展名：
 * - ISO BMFF（mp4/mov）：偏移 4 起是 `ftyp`，brand 在 8..12；
 * - Matroska / WebM：EBML 头 `1A 45 DF A3`（两者同容器，不细分）；
 * - AVI：`RIFF....AVI `。
 */
export function detectVideoContainer(head: Buffer): VideoContainer | null {
  if (head.length >= 12 && head.toString('ascii', 4, 8) === 'ftyp') {
    const brand = head.toString('ascii', 8, 12);
    if (brand === 'qt  ') return 'mov';
    return 'mp4';
  }
  if (
    head.length >= 4 &&
    head[0] === 0x1a &&
    head[1] === 0x45 &&
    head[2] === 0xdf &&
    head[3] === 0xa3
  ) {
    // EBML 的 DocType 在后面几个字节里：webm 会写 "webm"，其余按 mkv 处理。
    const docTypeProbe = head.toString('latin1', 0, Math.min(head.length, 64));
    return docTypeProbe.includes('webm') ? 'webm' : 'mkv';
  }
  if (
    head.length >= 12 &&
    head.toString('ascii', 0, 4) === 'RIFF' &&
    head.toString('ascii', 8, 12) === 'AVI '
  ) {
    return 'avi';
  }
  return null;
}

/** 单个流的解压上限：防 PDF 里的压缩炸弹把内存打满。 */
const PDF_STREAM_INFLATE_MAX = 4 * 1024 * 1024;
/** 单次提取返回的文本上限；模型侧的 60k 字符闸门还在后面。 */
const PDF_TEXT_MAX_CHARS = 120_000;

export interface PdfTextExtraction {
  ok: boolean;
  text: string;
  /** 失败原因（中文，直接可展示给用户）。 */
  reason: string | null;
  /** 解出文字的内容流数量，用于判断「到底有没有内容」。 */
  streamCount: number;
}

/**
 * 从内容流里抠出文本操作符的参数。
 *
 * 覆盖三类最常见写法：
 * - `(text) Tj`
 * - `[(a) -250 (b)] TJ`
 * - `<48656C6C6F> Tj`（十六进制字面量）
 * 字体为自定义编码（CID）时解出来是乱码字符，会在调用方按「可读比例」判断。
 */
function extractFromContentStream(content: string): string[] {
  const chunks: string[] = [];
  // 字面量字符串：处理转义 \( \) \\ 与八进制 \ddd。
  const literal = /\((?:\\.|[^\\()])*\)\s*Tj/g;
  for (const match of content.matchAll(literal)) {
    const raw = match[0].slice(1, match[0].lastIndexOf(')'));
    chunks.push(decodePdfLiteral(raw));
  }
  const arrayOp = /\[((?:\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]+>|[^[\]])*)\]\s*TJ/g;
  for (const match of content.matchAll(arrayOp)) {
    const inner = match[1] ?? '';
    let piece = '';
    const partRe = /\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]+>/g;
    for (const part of inner.matchAll(partRe)) {
      const token = part[0];
      if (token.startsWith('(')) {
        piece += decodePdfLiteral(token.slice(1, -1));
      } else {
        piece += decodePdfHex(token.slice(1, -1));
      }
    }
    if (piece) chunks.push(piece);
  }
  const hexLiteral = /<([0-9A-Fa-f\s]+)>\s*Tj/g;
  for (const match of content.matchAll(hexLiteral)) {
    chunks.push(decodePdfHex(match[1] ?? ''));
  }
  return chunks;
}

function decodePdfLiteral(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    i += 1;
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (/[0-7]/.test(next)) {
      const octal = raw.slice(i, i + 2);
      const digits = (next + octal).match(/^[0-7]{1,3}/)?.[0] ?? next;
      out += String.fromCharCode(parseInt(digits, 8));
      i += digits.length - 1;
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHex(raw: string): string {
  const hex = raw.replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  if (hex.length % 2 === 1) {
    out += String.fromCharCode(parseInt(`${hex[hex.length - 1]}0`, 16));
  }
  return out;
}

/** 可读性判据：控制字符与替换符占比过高，说明字体编码没解开（乱码）。 */
function looksReadable(text: string): boolean {
  const sample = text.slice(0, 2000);
  if (sample.length === 0) return false;
  let bad = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0xfffd || (code < 32 && ch !== '\n' && ch !== '\r' && ch !== '\t')) {
      bad += 1;
    }
  }
  // 允许少量控制符；超过十分之一就判定为乱码（真正的排版文本不会这样）。
  return bad / sample.length < 0.1;
}

/**
 * 抽取 PDF 文本。
 *
 * 流程：扫描所有 `stream…endstream` → 尝试 FlateDecode 解压（失败按原文）→
 * 抠出 Tj/TJ 文本操作符 → 拼成一段。完全没有文字或乱码占多数时返回 ok=false，
 * 让调用方如实标注「内容不可读」。
 */
export function extractPdfText(buffer: Buffer): PdfTextExtraction {
  const chunks: string[] = [];
  let streamCount = 0;
  const marker = Buffer.from('stream', 'latin1');
  const endMarker = Buffer.from('endstream', 'latin1');
  let cursor = 0;
  while (chunks.length < 4000) {
    const start = buffer.indexOf(marker, cursor);
    if (start < 0) break;
    // `stream` 后必须跟 EOL（\n 或 \r\n），否则是对象里的普通字面量。
    let bodyStart = start + marker.length;
    if (buffer[bodyStart] === 0x0d) bodyStart += 1;
    if (buffer[bodyStart] === 0x0a) bodyStart += 1;
    const end = buffer.indexOf(endMarker, bodyStart);
    if (end < 0) break;
    cursor = end + endMarker.length;
    const raw = buffer.subarray(bodyStart, end);
    if (raw.length === 0 || raw.length > PDF_STREAM_INFLATE_MAX) continue;
    let decoded: string;
    try {
      decoded = zlib.inflateSync(raw, { maxOutputLength: PDF_STREAM_INFLATE_MAX }).toString('latin1');
    } catch {
      // 未压缩流（或加密流）按原文尝试：加密流只会解出乱码，会在可读性判据里被拦下。
      decoded = raw.toString('latin1');
    }
    streamCount += 1;
    const found = extractFromContentStream(decoded);
    if (found.length > 0) {
      chunks.push(found.join(''));
    }
    if (chunks.join('').length > PDF_TEXT_MAX_CHARS) break;
  }

  const text = chunks
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
    .slice(0, PDF_TEXT_MAX_CHARS);

  if (!text) {
    return {
      ok: false,
      text: '',
      reason:
        '没能从 PDF 里提取到文字（可能是扫描件、图片型 PDF、加密文件，或字体编码无法识别）。',
      streamCount,
    };
  }
  if (!looksReadable(text)) {
    return {
      ok: false,
      text: '',
      reason:
        'PDF 文字层无法正确解码（字体使用自定义编码），提取结果是乱码，已按「内容不可读」处理。',
      streamCount,
    };
  }
  return { ok: true, text, reason: null, streamCount };
}