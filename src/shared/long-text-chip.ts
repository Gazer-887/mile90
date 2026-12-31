import { t, translate } from './i18n/index.js';

/**
 * 长文本行内胶囊协议与标题清洗工具（UX-11、UX-13）。
 *
 * 设计口径：
 * - 粘贴纯文本字符数 > 3000 时折成行内胶囊；不再按 20 行误杀短文本。
 * - 点击胶囊时：行数 <= 1000 通过单条 ProseMirror 事务原地展开（支持 Markdown 渲染，Ctrl+Z 一步退回胶囊）；
 *   行数 > 1000 改走只读全文预览弹窗防卡死。
 * - 若未展开直接发送，用户消息正文保留结构化标记以便气泡内继续展示清爽只读胶囊；
 *   发给模型前、润色前与复制时统一通过 `unwrapLongTextChips` 透明还原为纯原文，绝不泄漏内部标记。
 */

export const LONG_PASTE_CHAR_THRESHOLD = 3000;
export const LONG_TEXT_EXPAND_MAX_LINES = 1000;

export const LONG_TEXT_CHIP_OPEN = '\uE000JSL_LONG_TEXT_V1:';
export const LONG_TEXT_CHIP_CLOSE = ':JSL_LONG_TEXT_END\uE001';

export interface LongTextChipData {
  label: string;
  fullText: string;
  charCount: number;
}

export type LongTextSegment =
  | { type: 'text'; text: string }
  | { type: 'chip'; chip: LongTextChipData };

/** 判断文本是否达到长文本胶囊折叠阈值（严格 > 3000 字）。 */
export function shouldFoldLongPaste(text: string): boolean {
  return text.length > LONG_PASTE_CHAR_THRESHOLD;
}

/** 统计文本行数（统一处理 \r\n / \r / \n）。 */
export function countTextLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n?/g, '\n').split('\n').length;
}

/** 是否允许点击胶囊直接在输入台内联展开（> 1000 行走只读预览弹窗防卡顿）。 */
export function canExpandLongTextInline(text: string): boolean {
  return countTextLines(text) <= LONG_TEXT_EXPAND_MAX_LINES;
}

/** 从长文本提炼紧凑胶囊标题（剥离首行空白与常见 Markdown 前缀，截断至约 16 字）。 */
export function buildLongTextChipLabel(fullText: string, maxChars = 16): string {
  return deriveLongTextChipLabel(fullText, maxChars, translate('zh-CN', 'common.chip.longTextFallback'));
}

/** 在界面生成展示标签，序列化继续使用 buildLongTextChipLabel。 */
export function buildLongTextChipDisplayLabel(fullText: string, maxChars = 16): string {
  return deriveLongTextChipLabel(fullText, maxChars, t('common.chip.longTextFallback'));
}

function deriveLongTextChipLabel(fullText: string, maxChars: number, fallback: string): string {
  const normalized = fullText.replace(/\r\n?/g, '\n');
  const firstNonEmptyLine =
    normalized
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  const cleaned = stripMarkdownLinePrefix(firstNonEmptyLine) || fallback;
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxChars)}…`;
}

/** 序列化单个长文本胶囊为无损内联标记（体积 ~1x，且转义定界字符防注入）。 */
export function encodeLongTextChip(data: { fullText: string; label?: string }): string {
  const fullText = data.fullText;
  const label = data.label?.trim() || buildLongTextChipLabel(fullText);
  const payload = JSON.stringify({ l: label, t: fullText })
    .replace(/\uE000/g, '\\ue000')
    .replace(/\uE001/g, '\\ue001');
  return `${LONG_TEXT_CHIP_OPEN}${payload}${LONG_TEXT_CHIP_CLOSE}`;
}

/** 解析单个胶囊 JSON 载荷；畸形时返回 null，由调用方安全退回普通文本。 */
export function decodeLongTextChipPayload(payload: string): LongTextChipData | null {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const obj = parsed as { l?: unknown; t?: unknown };
    if (typeof obj.t !== 'string' || obj.t.length === 0) {
      return null;
    }
    const label =
      typeof obj.l === 'string' && obj.l.trim().length > 0
        ? obj.l.trim()
        : buildLongTextChipLabel(obj.t);
    return {
      label,
      fullText: obj.t,
      charCount: obj.t.length,
    };
  } catch {
    return null;
  }
}

/** 将含长文本胶囊标记的字符串切分为「普通文本 + 胶囊」有序片段。 */
export function parseLongTextChipSegments(input: string): LongTextSegment[] {
  if (!input || !input.includes(LONG_TEXT_CHIP_OPEN)) {
    return input ? [{ type: 'text', text: input }] : [];
  }
  const segments: LongTextSegment[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const start = input.indexOf(LONG_TEXT_CHIP_OPEN, cursor);
    if (start === -1) {
      const tail = input.slice(cursor);
      if (tail) segments.push({ type: 'text', text: tail });
      break;
    }
    if (start > cursor) {
      segments.push({ type: 'text', text: input.slice(cursor, start) });
    }
    const payloadStart = start + LONG_TEXT_CHIP_OPEN.length;
    const end = input.indexOf(LONG_TEXT_CHIP_CLOSE, payloadStart);
    if (end === -1) {
      segments.push({ type: 'text', text: input.slice(start) });
      break;
    }
    const payload = input.slice(payloadStart, end);
    const decoded = decodeLongTextChipPayload(payload);
    if (decoded) {
      segments.push({ type: 'chip', chip: decoded });
    } else {
      segments.push({
        type: 'text',
        text: input.slice(start, end + LONG_TEXT_CHIP_CLOSE.length),
      });
    }
    cursor = end + LONG_TEXT_CHIP_CLOSE.length;
  }

  return segments;
}

/** 检测文本中是否包含有效长文本胶囊标记。 */
export function hasLongTextChips(input: string): boolean {
  if (!input || !input.includes(LONG_TEXT_CHIP_OPEN)) {
    return false;
  }
  return parseLongTextChipSegments(input).some((seg) => seg.type === 'chip');
}

/**
 * 透明还原长文本胶囊为纯原文（发给模型、润色与复制前必经）。
 * 不含胶囊标记时原样返回，零拷贝开销。
 */
export function unwrapLongTextChips(input: string): string {
  if (!input || !input.includes(LONG_TEXT_CHIP_OPEN)) {
    return input;
  }
  const segments = parseLongTextChipSegments(input);
  return segments
    .map((seg) => (seg.type === 'chip' ? seg.chip.fullText : seg.text))
    .join('');
}

function stripMarkdownLinePrefix(line: string): string {
  let out = line.trim();
  // 先清除 ProseMirror 序列化或手工输入产生的行首反斜杠转义（如 \#、\-、\>、\1.）
  out = out.replace(/\\([#>*_~`[\]()\-+.!])/g, '$1');
  // 循环剥离嵌套的标题 / 引用 / 列表前缀（如 "> # 标题"、"- [x] 条目"、"1. 第一条"）
  for (let i = 0; i < 4; i += 1) {
    const next = out
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^\d+[.)]\s+/, '')
      .trim();
    if (next === out) break;
    out = next;
  }
  // 剥离成对行内强调/代码记号，保留实际可读文字
  out = out
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * 从用户首条消息派生干净的会话标题（UX-13）：
 * - 解包长文本胶囊，避免内部标记出现在标题里；
 * - 逐行剥离 `#`、`>`、`-`、`*`、`1.` 及 `\#`/`\-` 转义符；
 * - 合并换行与多余空白，截断至 maxLen（默认 32 字）。
 */
export function deriveCleanSessionTitle(rawText: string, maxLen = 32): string {
  const unwrapped = unwrapLongTextChips(rawText).replace(/\r\n?/g, '\n');
  const cleanedLines = unwrapped
    .split('\n')
    .map((line) => stripMarkdownLinePrefix(line))
    .filter((line) => line.length > 0);
  const joined = cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) {
    return '';
  }
  return joined.length > maxLen ? `${joined.slice(0, maxLen)}…` : joined;
}
