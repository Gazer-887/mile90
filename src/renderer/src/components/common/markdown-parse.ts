/**
 * Markdown 渲染的最小共享内核（不生成 HTML，只产出数据）。
 *
 * 为什么不用第三方库：静态门禁禁止 innerHTML / dangerouslySetInnerHTML，
 * 而绝大多数 markdown 库靠 HTML 字符串输出。这里只把文本切成结构化片段，
 * 由 React 节点渲染——没有 HTML 注入面，也不引额外依赖。
 *
 * 支持范围（够用户消息与预览用）：
 * - 围栏代码块（``` 与 ~~~）
 * - h1–h6、无序/有序列表（含缩进层级）、引用、分隔线
 * - GFM 表格（表头 + 分隔行）
 * - 行内：粗体、斜体、删除线、行内代码（可附文件引用 fileRef）、链接（href 只放行 http/https/mailto；
 *   本地 file:// 链接与裸路径产出 fileRef，不产出可点外链 <a>）
 * 不支持：HTML 标签、图片、脚注、嵌套列表的复杂组合。不支持的语法原样呈现为文本。
 */

export type FileRefSourceKind = 'bare' | 'code' | 'file_url';

export interface ParsedFileRef {
  filePath: string;
  line?: number;
  column?: number;
  endLine?: number;
  sourceKind: FileRefSourceKind;
}

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; text: string; children?: InlineToken[] }
  | { kind: 'em'; text: string; children?: InlineToken[] }
  | { kind: 'strike'; text: string; children?: InlineToken[] }
  | { kind: 'code'; text: string; fileRef?: ParsedFileRef }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'sticker'; pack: string; id: string; label: string; rawUrl: string }
  | { kind: 'image'; alt: string; src: string }
  | { kind: 'fileRef'; text: string; filePath: string; line?: number; column?: number; endLine?: number; sourceKind?: 'bare' | 'file_url' };

export type MarkdownBlock =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; tokens: InlineToken[] }
  | { kind: 'paragraph'; tokens: InlineToken[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Array<{ depth: number; tokens: InlineToken[] }> }
  | { kind: 'quote'; lines: InlineToken[][] }
  | { kind: 'rule' }
  | { kind: 'table'; header: InlineToken[][]; rows: InlineToken[][][] };

/** 允许的链接协议：其余（javascript:、data:、vbscript: 等）一律降级为纯文本。 */
export function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // 相对路径不放进可点击链接：用户消息里的相对路径没有可靠基准，点了也没意义。
  if (/^(https?:|mailto:)/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

const STICKER_URL_RE = /^jsll-sticker:\/\/([a-zA-Z0-9._%-]+)\/([a-zA-Z0-9._/%-]+)$/;

function safeImageSrc(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^(javascript:|vbscript:|file:|data:(?!image\/))/i.test(trimmed)) {
    return null;
  }
  if (/^(jiushililu-media:\/\/|data:image\/[a-zA-Z0-9.+-]+;base64,|https?:\/\/)/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('//')) return null;
  return trimmed;
}

const COMMON_EXTENSIONS = new Set(
  ('ts tsx js jsx mjs cjs json md mdx txt yml yaml toml css scss less html htm xml svg py go rs java kt ' +
    'cs c cc cpp h hpp sh ps1 bat cmd sql ini cfg conf env vue svelte prisma graphql lock csv pdf png jpg jpeg webp gif nsh').split(' '),
);
const SPECIAL_NAMES = new Set([
  'Dockerfile', 'Makefile', 'LICENSE', 'NOTICE', 'README', 'CHANGELOG',
  '.gitignore', '.gitattributes', '.npmrc', '.env.example',
]);
const HOST_RE = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|.+\.(?:com|org|net|io|dev|app|cn|edu|gov|co|ai|gg|xyz|me|tv|uk|de|jp|info|biz|cloud|site|online|top|pro|test|local))$/i;
const POSITION_RE = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+)|-L(\d+))?)$/;

type LocatedPath = Omit<ParsedFileRef, 'sourceKind'>;

// 位置必须一次取完。剩余的冒号或井号（盘符除外）意味着位置残缺或重复。
function splitLocation(raw: string): LocatedPath | null {
  const match = POSITION_RE.exec(raw);
  const filePath = match ? raw.slice(0, match.index) : raw;
  if (/[:#]/.test(filePath.replace(/^\/?[a-z]:[\\/]/i, ''))) return null;
  if (!match) return { filePath };

  const line = Number(match[1] ?? match[3]);
  if (!Number.isSafeInteger(line) || line < 1) return null;
  const result: LocatedPath = { filePath, line };
  const column = match[2] ?? match[4];
  if (column !== undefined) {
    result.column = Number(column);
    if (!Number.isSafeInteger(result.column) || result.column < 1) return null;
  }
  if (match[5] !== undefined) {
    result.endLine = Number(match[5]);
    if (!Number.isSafeInteger(result.endLine) || result.endLine < line) return null;
  }
  return result;
}

export function parseFileUrlRef(raw: string): (ParsedFileRef & { sourceKind: 'file_url' }) | null {
  // 在解码前拆主机和位置，避免 URL 自动清洗控制字符或把编码后的文件名当作行号。
  const url = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(raw);
  if (!url || /[\s?\\]/.test(raw)) return null;
  const located = splitLocation(url[1]!);
  if (!located) return null;
  let path: string;
  try {
    path = decodeURIComponent(located.filePath);
  } catch {
    return null;
  }
  if (/[\p{Cc}\p{Cf}\\<>|*"?]|^\/\/|\/$/u.test(path) || !path.slice(1).trim()) return null;
  const filePath = path.replace(/^\/([a-z]:\/)/i, '$1');
  if (/:/.test(filePath.replace(/^[a-z]:\//i, ''))) return null;
  return { ...located, filePath, sourceKind: 'file_url' };
}

export function parseFileRefCandidate(
  raw: string,
  sourceKind: 'bare' | 'code' = 'bare',
): ParsedFileRef | null {
  if (/^file:\/\//i.test(raw)) return parseFileUrlRef(raw);
  if (!raw || raw.trim() !== raw || /[\p{Cc}\p{Cf}]/u.test(raw)) return null;
  const located = splitLocation(raw);
  if (!located) return null;
  const { filePath } = located;
  if (/^[\\/]{2}/.test(filePath)) return null;
  // 版本号过滤只针对单段 token，避免误杀 v1.0/src/index.ts 这类版本目录下的文件。
  if (!/[\\/]/.test(filePath) && /^v?\d+\.\d+/i.test(filePath)) return null;
  const drive = /^[a-z]:[\\/]/i.test(filePath);
  const path = drive ? filePath.slice(3) : filePath.replace(/^\//, '');
  const parts = path.split(/[\\/]/);
  const first = parts[0]!;
  const name = parts[parts.length - 1]!;
  if (!drive && !filePath.startsWith('/') && !path.includes('\\') && HOST_RE.test(first)) return null;

  // 空格消歧：裸相对路径首段含空格与「命令 + 路径」（如 `cat foo/bar.ts`）形态同构，一律拒配；
  // `./my folder/a.md`、中间目录或末段含空格、Windows 盘符路径不受此限。
  if (filePath.includes(' ') && (sourceKind !== 'code' || (!drive && first.includes(' ')))) return null;
  // 末段出现「扩展名 + 空格 + 后续词」（如 `a.ts b.ts`、`src/a.ts 后面的文字`）视为多词并列而非单个文件名；
  // 中间段仅在紧跟常见文件扩展名时视为跨段拼接（如 `src/a.ts and docs/b.ts`），目录名含点带空格（`my.dir name/a.ts`）不误伤。
  if (name.includes(' ') && /\.[a-z][a-z0-9]{0,9} /i.test(name)) return null;
  if (parts.slice(0, -1).some((part) => {
    const extBeforeSpace = /\.([a-z][a-z0-9]{0,9}) /.exec(part)?.[1];
    return extBeforeSpace !== undefined && COMMON_EXTENSIONS.has(extBeforeSpace.toLowerCase());
  })) return null;
  if (parts.some((part) => !part || part.trim() !== part || /[^\p{L}\p{M}\p{N}_. -]/u.test(part))) return null;
  if (!SPECIAL_NAMES.has(name)) {
    const extension = /^.+\.([a-z][a-z0-9]{0,9})$/i.exec(name)?.[1];
    if (!extension) return null;
    if (!COMMON_EXTENSIONS.has(extension.toLowerCase())) {
      if (filePath === name && located.line === undefined) return null;
      // 带行号放宽扩展名白名单时，仍拦截多级域名:端口（如 `api.example.museum:8080`）；
      // 含纯数字段的形态属于版本号结构（如 `v1.0.beta`），交由上面的版本号规则处理，避免职责交叉。
      const labels = name.split('.');
      if (!drive && parts.length === 1 && labels.length > 2 && !labels.some((label) => /^\d+$/.test(label))) return null;
    }
  }
  return { ...located, sourceKind };
}

function tokenizeFileRefs(text: string): InlineToken[] {
  const out: InlineToken[] = [];
  let lastIndex = 0;
  // 按完整词取候选，绝不在 URL、邮箱、非法位置的中间重新起扫（故不切半角 `:` `/` `@`）。
  // 全角标点与书名号不会出现在合法路径/URL/邮箱内，作为分隔符可把 `路径：src/a.ts` 这类无空格连写正确分词。
  const words = /[^\s，。！？；：、（）【】《》“”‘’]+/gu;
  for (const match of text.matchAll(words)) {
    const word = match[0];
    const leading = /^[([<"']*/.exec(word)![0].length;
    let end = word.length;
    while (end > leading && /[)\]>"',.;!?]/.test(word[end - 1]!)) end -= 1;
    const raw = word.slice(leading, end);
    const ref = parseFileRefCandidate(raw);
    if (!ref || ref.sourceKind === 'code') continue;
    const start = match.index + leading;
    if (start > lastIndex) out.push({ kind: 'text', text: text.slice(lastIndex, start) });
    out.push({ kind: 'fileRef', text: raw, ...ref, sourceKind: ref.sourceKind });
    lastIndex = start + raw.length;
  }
  if (lastIndex < text.length) out.push({ kind: 'text', text: text.slice(lastIndex) });
  return out;
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*(.*)$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  // 支持 \| 转义的竖线
  const cells: string[] = [];
  let buffer = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      buffer += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(buffer.trim());
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  cells.push(buffer.trim());
  return cells;
}

function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buffer = '';
  const pushText = () => {
    if (buffer.length > 0) {
      tokens.push(...tokenizeFileRefs(buffer));
      buffer = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);

    // 行内代码优先：内部内容不再解析其它语法
    if (rest.startsWith('`')) {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        pushText();
        const code = text.slice(i + 1, end);
        const fileRef = parseFileRefCandidate(code, 'code');
        tokens.push(fileRef ? { kind: 'code', text: code, fileRef } : { kind: 'code', text: code });
        i = end + 1;
        continue;
      }
      if (end === -1) {
        // 未闭合反引号在闭合前按字面文本呈现到本段末尾，避免其中的裸词被闪成可点文件；相邻文本合并为一个 token。
        pushText();
        const last = tokens[tokens.length - 1];
        if (last?.kind === 'text') tokens[tokens.length - 1] = { kind: 'text', text: last.text + rest };
        else tokens.push({ kind: 'text', text: rest });
        break;
      }
    }

    // 图片 / 表情包 ![alt](src)
    if (rest.startsWith('![')) {
      const closeBracket = text.indexOf(']', i + 2);
      if (closeBracket >= i + 2 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const alt = text.slice(i + 2, closeBracket);
          const srcRaw = text.slice(closeBracket + 2, closeParen).trim();
          pushText();
          const stickerMatch = STICKER_URL_RE.exec(srcRaw);
          if (stickerMatch) {
            let decodedPack = stickerMatch[1]!;
            let decodedId = stickerMatch[2]!;
            let decodeOk = true;
            try {
              decodedPack = decodeURIComponent(decodedPack);
              decodedId = decodeURIComponent(decodedId);
            } catch {
              decodeOk = false;
            }
            const unsafeSegment = (val: string) =>
              val.includes('\0') ||
              val.includes('\\') ||
              val.split('/').some((seg) => seg === '..' || seg === '.');
            if (decodeOk && decodedPack && decodedId && !unsafeSegment(decodedPack) && !unsafeSegment(decodedId)) {
              tokens.push({
                kind: 'sticker',
                pack: decodedPack,
                id: decodedId,
                label: alt.trim() || decodedId,
                rawUrl: srcRaw,
              });
            } else {
              tokens.push({ kind: 'text', text: `${alt} (${srcRaw})` });
            }
          } else {
            const safeSrc = safeImageSrc(srcRaw);
            if (safeSrc) {
              tokens.push({ kind: 'image', alt, src: safeSrc });
            } else {
              tokens.push({ kind: 'text', text: `${alt} (${srcRaw})` });
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 链接 [text](href)
    if (rest.startsWith('[')) {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen === -1) {
          pushText();
          const last = tokens[tokens.length - 1];
          if (last?.kind === 'text') tokens[tokens.length - 1] = { kind: 'text', text: last.text + rest };
          else tokens.push({ kind: 'text', text: rest });
          break;
        }
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const hrefRaw = text.slice(closeBracket + 2, closeParen).trim();
          pushText();
          const href = safeHref(hrefRaw);
          const fileRef = parseFileUrlRef(hrefRaw);
          if (fileRef) {
            tokens.push({ kind: 'fileRef', text: label, ...fileRef });
          } else if (href) {
            tokens.push({ kind: 'link', text: label, href });
          } else {
            // 不安全协议：整体降级为纯文本，绝不给可点击的 href
            tokens.push({ kind: 'text', text: `${label} (${hrefRaw})` });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    if (rest.startsWith('**')) {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        const inner = text.slice(i + 2, end);
        pushText();
        tokens.push({ kind: 'strong', text: inner, children: parseInline(inner) });
        i = end + 2;
        continue;
      }
    }

    if (rest.startsWith('~~')) {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        const inner = text.slice(i + 2, end);
        pushText();
        tokens.push({ kind: 'strike', text: inner, children: parseInline(inner) });
        i = end + 2;
        continue;
      }
    }

    // 斜体：*text* 与 _text_；要求两侧不是空白，且 _ 遵循 CommonMark 词边界原则（避免误伤 snake_case）
    if (rest.startsWith('*') || rest.startsWith('_')) {
      const marker = rest[0]!;
      const leftWordBoundaryInvalid =
        marker === '_' && i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]!);
      if (!leftWordBoundaryInvalid) {
        let searchFrom = i + 1;
        let end = -1;
        while (searchFrom < text.length) {
          const candidate = text.indexOf(marker, searchFrom);
          if (candidate === -1) break;
          if (
            marker === '_' &&
            candidate + 1 < text.length &&
            /[A-Za-z0-9_]/.test(text[candidate + 1]!)
          ) {
            searchFrom = candidate + 1;
            continue;
          }
          end = candidate;
          break;
        }
        const inner = end > i + 1 ? text.slice(i + 1, end) : '';
        if (
          end > i + 1 &&
          inner.trim().length > 0 &&
          !/^\s/.test(inner) &&
          !/\s$/.test(inner)
        ) {
          pushText();
          tokens.push({ kind: 'em', text: inner, children: parseInline(inner) });
          i = end + 1;
          continue;
        }
      }
    }

    buffer += text[i]!;
    i += 1;
  }
  pushText();
  return tokens;
}

export function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  return parseMarkdownSegment(raw.replace(/\r\n/g, '\n')).blocks;
}

function parseMarkdownSegment(text: string, freezeBefore = text.length) {
  const blocks: MarkdownBlock[] = [];
  const lines = text.split('\n');
  const completeLines = lines.length - 1;
  const lastFreezableLine = freezeBefore < text.length
    ? text.slice(0, freezeBefore).split('\n').length - 1
    : completeLines;
  let closedCount = 0;
  let closedLine = 0;
  let i = 0;

  const appendBlock = (block: MarkdownBlock, stable: boolean) => {
    if (stable && i <= lastFreezableLine && closedCount === blocks.length) {
      closedCount += 1;
      closedLine = i;
    }
    blocks.push(block);
  };

  const flushParagraph = (buffer: string[], stable = i < completeLines) => {
    if (buffer.length === 0) return;
    appendBlock({ kind: 'paragraph', tokens: parseInline(buffer.join('\n')) }, stable);
    buffer.length = 0;
  };

  const paragraphBuffer: string[] = [];

  while (i < lines.length) {
    const line = lines[i]!;

    // 围栏代码块
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flushParagraph(paragraphBuffer);
      const marker = fence[1]!;
      const lang = fence[2]!.trim();
      const fenceChar = marker[0]!;
      const fenceLen = marker.length;
      const closing = new RegExp(`^\\s{0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const current = lines[i]!;
        if (closing.test(current)) {
          closed = i < completeLines;
          i += 1;
          break;
        }
        codeLines.push(current);
        i += 1;
      }
      appendBlock({ kind: 'code', lang, code: codeLines.join('\n') }, closed);
      continue;
    }

    if (!line.trim()) {
      flushParagraph(paragraphBuffer);
      i += 1;
      continue;
    }

    if (RULE_RE.test(line)) {
      flushParagraph(paragraphBuffer);
      i += 1;
      appendBlock({ kind: 'rule' }, i <= completeLines);
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushParagraph(paragraphBuffer);
      const level = Math.min(6, heading[1]!.length) as 1 | 2 | 3 | 4 | 5 | 6;
      i += 1;
      appendBlock({ kind: 'heading', level, tokens: parseInline(heading[2]!.trim()) }, i <= completeLines);
      continue;
    }

    // 表格：当前行含 |，下一行是分隔行
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      flushParagraph(paragraphBuffer, i + 1 < completeLines);
      const header = splitTableRow(line).map(parseInline);
      i += 2;
      const rows: InlineToken[][][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push(splitTableRow(lines[i]!).map(parseInline));
        i += 1;
      }
      appendBlock({ kind: 'table', header, rows }, i < completeLines);
      continue;
    }

    if (QUOTE_RE.test(line)) {
      flushParagraph(paragraphBuffer);
      const quoteLines: InlineToken[][] = [];
      while (i < lines.length) {
        const match = QUOTE_RE.exec(lines[i]!);
        if (!match) break;
        quoteLines.push(parseInline(match[1]!));
        i += 1;
      }
      appendBlock({ kind: 'quote', lines: quoteLines }, i < completeLines);
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      flushParagraph(paragraphBuffer);
      const ordered = Boolean(ol);
      const start = ol ? Number(ol[2]) : 1;
      const items: Array<{ depth: number; tokens: InlineToken[] }> = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        const curUl = UL_RE.exec(cur);
        const curOl = OL_RE.exec(cur);
        const match = ordered ? curOl : curUl;
        if (!match) break;
        const indent = match[1]!.replace(/\t/g, '    ').length;
        const depth = Math.min(3, Math.floor(indent / 2));
        const content = ordered ? (curOl as RegExpExecArray)[3]! : (curUl as RegExpExecArray)[2]!;
        items.push({ depth, tokens: parseInline(content) });
        i += 1;
      }
      appendBlock({ kind: 'list', ordered, start, items }, i < completeLines);
      continue;
    }

    paragraphBuffer.push(line);
    i += 1;
  }

  flushParagraph(paragraphBuffer);
  let closedOffset = 0;
  for (let line = 0; line < closedLine; line += 1) closedOffset += lines[line]!.length + 1;
  return { blocks, closedCount, closedOffset };
}

// ---------------------------------------------------------------------------
// 块 key（D8：换行/复制状态不因重解析被重置）
// ---------------------------------------------------------------------------

function tokenSummaryText(t: InlineToken): string {
  if ('text' in t) return t.text;
  if (t.kind === 'sticker') return t.label;
  return t.alt || t.src;
}

/**
 * 块内容指纹：同一块在数组重排、前后插入新块时保持同一个 React key。
 *
 * 不能用索引当 key（旧实现是 `blk-${index}`）：流式输出与工具事件会让块序号漂移，
 * 同序号位置换成另一块时 CodeBlock 整个重挂载，把用户切换过的换行/复制状态清零
 *（D8：换行开关点了没反应，runner2 曾过一次=点击后恰好没发生重解析）。
 *
 * 指纹只取前 40 字 + 长度：流式增长中同一代码块长度变化会换 key（可接受，
 * 流式期间本来不保证局部 UI 状态）；消息稳定后重解析不再改变 key。
 */
export function blockFingerprint(block: MarkdownBlock): string {
  const cut = (text: string): string => text.slice(0, 40);
  switch (block.kind) {
    case 'code':
      return `code|${block.lang}|${block.code.length}|${cut(block.code)}`;
    case 'heading':
      return `h${block.level}|${cut(block.tokens.map(tokenSummaryText).join(''))}`;
    case 'paragraph':
      return `p|${cut(block.tokens.map(tokenSummaryText).join(''))}`;
    case 'list':
      return `list|${block.ordered ? 1 : 0}|${block.start}|${block.items.length}|${cut(
        block.items[0]?.tokens.map(tokenSummaryText).join('') ?? '',
      )}`;
    case 'quote':
      return `quote|${block.lines.length}|${cut(
        block.lines[0]?.map(tokenSummaryText).join('') ?? '',
      )}`;
    case 'table':
      return `table|${block.header.length}|${block.rows.length}|${cut(
        block.header.map((cell) => cell.map(tokenSummaryText).join('')).join('|'),
      )}`;
    case 'rule':
      return 'rule';
    default:
      return 'block';
  }
}

/**
 * 为整段文本生成稳定块 key：指纹相同（例如两个一模一样的代码块）按出现序区分，
 * 既不会互相串，也不会因为位置移动而重建。
 */
export function computeBlockKeys(blocks: readonly MarkdownBlock[]): string[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const fingerprint = blockFingerprint(block);
    const occurrence = seen.get(fingerprint) ?? 0;
    seen.set(fingerprint, occurrence + 1);
    return `blk-${fingerprint}-${occurrence}`;
  });
}

export function createStreamingMarkdownParser() {
  let closedText = '';
  let closedBlocks: MarkdownBlock[] = [];
  let closedKeys: string[] = [];
  const closedOccurrences = new Map<string, number>();

  return {
    parse(raw: string, freezeBefore?: number) {
      const text = raw.includes('\r') ? raw.replace(/\r\n/g, '\n') : raw;
      if (!text.startsWith(closedText)) {
        closedText = '';
        closedBlocks = [];
        closedKeys = [];
        closedOccurrences.clear();
      }
      const tail = text.slice(closedText.length);
      const tailFreezeBefore = freezeBefore === undefined ? undefined : Math.max(0, freezeBefore - closedText.length);
      const { blocks, closedCount, closedOffset } = parseMarkdownSegment(tail, tailFreezeBefore);
      const tailOccurrences = new Map<string, number>();
      const keys = blocks.map((block, index) => {
        const fingerprint = blockFingerprint(block);
        const occurrence = (closedOccurrences.get(fingerprint) ?? 0) + (tailOccurrences.get(fingerprint) ?? 0);
        const occurrences = index < closedCount ? closedOccurrences : tailOccurrences;
        occurrences.set(fingerprint, (occurrences.get(fingerprint) ?? 0) + 1);
        return `blk-${fingerprint}-${occurrence}`;
      });
      closedText = text.slice(0, closedText.length + closedOffset);
      closedBlocks.push(...blocks.slice(0, closedCount));
      closedKeys.push(...keys.slice(0, closedCount));
      return {
        blocks: [...closedBlocks, ...blocks.slice(closedCount)],
        keys: [...closedKeys, ...keys.slice(closedCount)],
        closedCount: closedBlocks.length,
      };
    },
  };
}

/**
 * 检测「这段文本值得自动切预览」：出现标题、围栏、表格、引用或列表时返回 true。
 * 单行粗体/行内代码不算——那在编辑态里看得更清楚，自动切走反而打断输入。
 */
export function looksLikeMarkdown(text: string): boolean {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let fenceSeen = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_RE.test(line)) {
      fenceSeen = true;
      break;
    }
    if (HEADING_RE.test(line)) return true;
    if (QUOTE_RE.test(line)) return true;
    if (RULE_RE.test(line)) return true;
    if (UL_RE.test(line) || OL_RE.test(line)) return true;
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      return true;
    }
  }
  return fenceSeen;
}

import { LONG_PASTE_CHAR_THRESHOLD, shouldFoldLongPaste } from '@shared/long-text-chip';

/** 长文本粘贴折叠阈值：仅超过 3000 字折成行内胶囊，不按行数误杀。 */
export const LONG_PASTE_MIN_CHARS = LONG_PASTE_CHAR_THRESHOLD;

export function isLongPaste(text: string): boolean {
  return shouldFoldLongPaste(text);
}
