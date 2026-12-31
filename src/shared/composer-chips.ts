import { t, translate } from './i18n/index.js';
import { SCRATCHPAD_COLORS, type ScratchpadColor } from './contracts/session-runtime.js';

/**
 * 输入台结构化胶囊协议（Plan 18 · #7）：
 * - 行内引用块（`quote_chip`）：下栏文本编辑器内展示 `“` 紧凑引用胶囊，发送前解包给模型；
 * - 顶栏注释胶囊（`💬 N 条注释`）：上栏附件区独立承载批注摘要，联动对话正文蓝底编号高亮；
 * - 顶栏长文本胶囊（`TopLongTextItem`）：长文本粘贴默认进入上栏，悬浮可预览，点击可展入下栏；未展开直接发送时无损封入正文并在模型侧解包。
 */

import {
  buildLongTextChipLabel,
  deriveCleanSessionTitle,
  encodeLongTextChip,
  parseLongTextChipSegments,
  unwrapLongTextChips,
  type LongTextChipData,
} from './long-text-chip.js';

export const QUOTE_CHIP_OPEN = '\uE000JSL_QUOTE_V1:';
export const QUOTE_CHIP_CLOSE = ':JSL_QUOTE_END\uE001';

export const ANNOTATIONS_BLOCK_OPEN = '\uE000JSL_ANNOTATIONS_V1:';
export const ANNOTATIONS_BLOCK_CLOSE = ':JSL_ANNOTATIONS_END\uE001';

export const TOP_LONG_TEXTS_OPEN = '\uE000JSL_TOP_LONG_V1:';
export const TOP_LONG_TEXTS_CLOSE = ':JSL_TOP_LONG_END\uE001';

export const USER_META_BLOCK_OPEN = '\uE000JSL_USER_META_V1:';
export const USER_META_BLOCK_CLOSE = ':JSL_USER_META_END\uE001';

export interface UserMessageStickerMeta {
  name: string;
  label?: string;
  tags?: string[];
}

export interface UserMessageMeta {
  badges?: Array<'plan' | 'goal'>;
  command?: string;
  stickers?: UserMessageStickerMeta[];
}

export interface SideQuoteSource {
  title: string;
  question?: string;
  includeQuestion?: boolean;
}

export interface QuoteChipData {
  side?: SideQuoteSource;
  id: string;
  sourceMessageId?: string | null;
  excerpt: string;
  label: string;
}

export type QuoteChipInput = Omit<QuoteChipData, 'id' | 'label'> & { id?: string; label?: string };

export function quoteChipExcerpt(quote: Pick<QuoteChipData, 'excerpt' | 'side'>): string {
  return quote.side?.includeQuestion && quote.side.question
    ? `提问：${quote.side.question}

结论：${quote.excerpt}`
    : quote.excerpt;
}

export function quoteChipDisplayExcerpt(quote: Pick<QuoteChipData, 'excerpt' | 'side'>): string {
  return quote.side?.includeQuestion && quote.side.question
    ? t('common.quoteChip.questionAndConclusion', { question: quote.side.question, excerpt: quote.excerpt })
    : quote.excerpt;
}

export interface AnnotationChipItem {
  id: string;
  index: number;
  messageId: string;
  excerpt: string;
  comment: string;
  startOffset?: number;
  endOffset?: number;
}

export interface TopLongTextItem extends LongTextChipData {
  id: string;
  noteColor?: ScratchpadColor;
}

export type ComposerSegment =
  | { type: 'text'; text: string }
  | { type: 'long_text'; chip: LongTextChipData }
  | { type: 'quote'; quote: QuoteChipData };

function escapeDelimiters(json: string): string {
  return json.replace(/\uE000/g, '\\ue000').replace(/\uE001/g, '\\ue001');
}

export function buildQuoteChipLabel(excerpt: string, maxChars = 24): string {
  return deriveQuoteChipLabel(excerpt, maxChars, translate('zh-CN', 'common.chip.quoteFallback'));
}

/** 在界面生成展示标签，序列化继续使用 buildQuoteChipLabel。 */
export function buildQuoteChipDisplayLabel(excerpt: string, maxChars = 24): string {
  return deriveQuoteChipLabel(excerpt, maxChars, t('common.chip.quoteFallback'));
}

function deriveQuoteChipLabel(excerpt: string, maxChars: number, fallback: string): string {
  const singleLine = excerpt.replace(/\s+/g, ' ').trim() || fallback;
  return singleLine.length <= maxChars ? singleLine : `${singleLine.slice(0, maxChars)}…`;
}

export function encodeQuoteChip(data: QuoteChipInput): string {
  const excerpt = data.excerpt.trim();
  const label = data.label?.trim() || buildQuoteChipLabel(excerpt);
  const payload = escapeDelimiters(
    JSON.stringify({
      id: data.id ?? '',
      ...(data.sourceMessageId ? { m: data.sourceMessageId } : {}),
      l: label,
      e: excerpt,
      ...(data.side ? { s: data.side } : {}),
    }),
  );
  return `${QUOTE_CHIP_OPEN}${payload}${QUOTE_CHIP_CLOSE}`;
}

export function decodeQuoteChipPayload(payload: string): QuoteChipData | null {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as { id?: unknown; m?: unknown; l?: unknown; e?: unknown; s?: Partial<SideQuoteSource> | null };
    if (typeof obj.e !== 'string' || !obj.e.trim()) return null;
    const excerpt = obj.e.trim();
    const label =
      typeof obj.l === 'string' && obj.l.trim()
        ? obj.l.trim()
        : buildQuoteChipLabel(excerpt);
    return {
      id: typeof obj.id === 'string' && obj.id ? obj.id : `q_${label.length}_${excerpt.length}`,
      ...(typeof obj.s?.title === 'string' ? { side: {
        title: obj.s.title,
        ...(typeof obj.s.question === 'string' ? { question: obj.s.question } : {}),
        includeQuestion: obj.s.includeQuestion === true,
      } } : {}),
      sourceMessageId: typeof obj.m === 'string' && obj.m ? obj.m : null,
      excerpt,
      label,
    };
  } catch {
    return null;
  }
}

export function parseQuoteSegments(input: string): ComposerSegment[] {
  if (!input) return [];
  const rawSegments = parseLongTextChipSegments(input);
  const out: ComposerSegment[] = [];

  for (const seg of rawSegments) {
    if (seg.type === 'chip') {
      out.push({ type: 'long_text', chip: seg.chip });
      continue;
    }
    const text = seg.text;
    if (!text.includes(QUOTE_CHIP_OPEN)) {
      if (text) out.push({ type: 'text', text });
      continue;
    }
    let cursor = 0;
    while (cursor < text.length) {
      const start = text.indexOf(QUOTE_CHIP_OPEN, cursor);
      if (start === -1) {
        const tail = text.slice(cursor);
        if (tail) out.push({ type: 'text', text: tail });
        break;
      }
      if (start > cursor) {
        out.push({ type: 'text', text: text.slice(cursor, start) });
      }
      const payloadStart = start + QUOTE_CHIP_OPEN.length;
      const end = text.indexOf(QUOTE_CHIP_CLOSE, payloadStart);
      if (end === -1) {
        out.push({ type: 'text', text: text.slice(start) });
        break;
      }
      const decoded = decodeQuoteChipPayload(text.slice(payloadStart, end));
      if (decoded) {
        out.push({ type: 'quote', quote: decoded });
      } else {
        out.push({ type: 'text', text: text.slice(start, end + QUOTE_CHIP_CLOSE.length) });
      }
      cursor = end + QUOTE_CHIP_CLOSE.length;
    }
  }
  return out;
}

export function encodeAnnotationsBlock(items: readonly AnnotationChipItem[]): string {
  if (items.length === 0) return '';
  const compact = items.map((item) => ({
    id: item.id,
    i: item.index,
    m: item.messageId,
    e: item.excerpt,
    c: item.comment,
    ...(typeof item.startOffset === 'number' ? { s: item.startOffset } : {}),
    ...(typeof item.endOffset === 'number' ? { end: item.endOffset } : {}),
  }));
  return `${ANNOTATIONS_BLOCK_OPEN}${escapeDelimiters(JSON.stringify(compact))}${ANNOTATIONS_BLOCK_CLOSE}`;
}

export function extractAnnotationsBlock(input: string): {
  annotations: AnnotationChipItem[];
  body: string;
} {
  if (!input || !input.includes(ANNOTATIONS_BLOCK_OPEN)) {
    return { annotations: [], body: input };
  }
  const start = input.indexOf(ANNOTATIONS_BLOCK_OPEN);
  const payloadStart = start + ANNOTATIONS_BLOCK_OPEN.length;
  const end = input.indexOf(ANNOTATIONS_BLOCK_CLOSE, payloadStart);
  if (end === -1) {
    return { annotations: [], body: input };
  }
  const payload = input.slice(payloadStart, end);
  let annotations: AnnotationChipItem[] = [];
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (Array.isArray(parsed)) {
      annotations = parsed
        .map((entry, idx): AnnotationChipItem | null => {
          if (!entry || typeof entry !== 'object') return null;
          const o = entry as Record<string, unknown>;
          const excerpt = typeof o.e === 'string' ? o.e.trim() : '';
          const comment = typeof o.c === 'string' ? o.c.trim() : '';
          const messageId = typeof o.m === 'string' ? o.m : '';
          if (!excerpt && !comment) return null;
          return {
            id: typeof o.id === 'string' && o.id ? o.id : `ann_${idx + 1}`,
            index: typeof o.i === 'number' && Number.isFinite(o.i) ? o.i : idx + 1,
            messageId,
            excerpt,
            comment,
            ...(typeof o.s === 'number' ? { startOffset: o.s } : {}),
            ...(typeof o.end === 'number' ? { endOffset: o.end } : {}),
          };
        })
        .filter((x): x is AnnotationChipItem => x !== null);
    }
  } catch {
    annotations = [];
  }
  const before = input.slice(0, start);
  const after = input.slice(end + ANNOTATIONS_BLOCK_CLOSE.length).replace(/^\n+/, '');
  const body = `${before}${before && after ? '\n' : ''}${after}`;
  return { annotations, body };
}

export function encodeComposerDraft(input: {
  text: string;
  annotations: readonly AnnotationChipItem[];
  topLongTexts: readonly TopLongTextItem[];
}): string {
  const parts: string[] = [];
  if (input.annotations.length > 0) {
    parts.push(encodeAnnotationsBlock(input.annotations));
  }
  if (input.topLongTexts.length > 0) {
    const compact = input.topLongTexts.map((t) => ({
      id: t.id,
      l: t.label || buildLongTextChipLabel(t.fullText),
      t: t.fullText,
      nc: t.noteColor,
    }));
    parts.push(`${TOP_LONG_TEXTS_OPEN}${escapeDelimiters(JSON.stringify(compact))}${TOP_LONG_TEXTS_CLOSE}`);
  }
  if (input.text) {
    parts.push(input.text);
  }
  return parts.join('\n');
}

export function decodeComposerDraft(rawDraft: string): {
  text: string;
  annotations: AnnotationChipItem[];
  topLongTexts: TopLongTextItem[];
} {
  let working = rawDraft || '';
  const annExtracted = extractAnnotationsBlock(working);
  working = annExtracted.body;

  let topLongTexts: TopLongTextItem[] = [];
  if (working.includes(TOP_LONG_TEXTS_OPEN)) {
    const start = working.indexOf(TOP_LONG_TEXTS_OPEN);
    const payloadStart = start + TOP_LONG_TEXTS_OPEN.length;
    const end = working.indexOf(TOP_LONG_TEXTS_CLOSE, payloadStart);
    if (end !== -1) {
      try {
        const parsed = JSON.parse(working.slice(payloadStart, end)) as unknown;
        if (Array.isArray(parsed)) {
          topLongTexts = parsed
            .map((entry, idx): TopLongTextItem | null => {
              if (!entry || typeof entry !== 'object') return null;
              const o = entry as Record<string, unknown>;
              const fullText = typeof o.t === 'string' ? o.t : '';
              if (!fullText) return null;
              let label =
                typeof o.l === 'string' && o.l.trim()
                  ? o.l.trim()
                  : buildLongTextChipLabel(fullText);
              const id = typeof o.id === 'string' && o.id ? o.id : `top_lt_${idx + 1}`;
              const legacyColor = id.startsWith('note_') ? /^\[([a-z]+)\] /u.exec(label) : null;
              const noteColor = SCRATCHPAD_COLORS.find((color) => color === (o.nc ?? legacyColor?.[1]));
              if (legacyColor && !o.nc && noteColor) label = label.slice(legacyColor[0].length);
              return {
                id,
                label,
                fullText,
                charCount: fullText.length,
                ...(noteColor ? { noteColor } : {}),
              };
            })
            .filter((x): x is TopLongTextItem => x !== null);
        }
      } catch {
        topLongTexts = [];
      }
      const before = working.slice(0, start);
      const after = working.slice(end + TOP_LONG_TEXTS_CLOSE.length).replace(/^\n+/, '');
      working = `${before}${before && after ? '\n' : ''}${after}`;
    }
  }

  return {
    text: working,
    annotations: annExtracted.annotations,
    topLongTexts,
  };
}

export function encodeUserMessageMeta(meta: UserMessageMeta | null | undefined): string {
  if (!meta) return '';
  const badges = Array.isArray(meta.badges)
    ? Array.from(new Set(meta.badges.filter((b): b is 'plan' | 'goal' => b === 'plan' || b === 'goal')))
    : [];
  const command = typeof meta.command === 'string' && meta.command.trim() ? meta.command.trim() : undefined;
  const stickers = Array.isArray(meta.stickers)
    ? meta.stickers
        .map((s): UserMessageStickerMeta | null => {
          if (!s || typeof s.name !== 'string' || !s.name.trim()) return null;
          const label = typeof s.label === 'string' && s.label.trim() ? s.label.trim() : undefined;
          const tags = Array.isArray(s.tags)
            ? Array.from(new Set(s.tags.map((tag) => String(tag).trim()).filter(Boolean)))
            : [];
          return {
            name: s.name.trim(),
            ...(label ? { label } : {}),
            ...(tags.length > 0 ? { tags } : {}),
          };
        })
        .filter((s): s is UserMessageStickerMeta => s !== null)
    : [];
  if (badges.length === 0 && !command && stickers.length === 0) return '';
  const payload: UserMessageMeta = {
    ...(badges.length > 0 ? { badges } : {}),
    ...(command ? { command } : {}),
    ...(stickers.length > 0 ? { stickers } : {}),
  };
  return `${USER_META_BLOCK_OPEN}${escapeDelimiters(JSON.stringify(payload))}${USER_META_BLOCK_CLOSE}`;
}

export function extractUserMessageMeta(input: string): {
  meta: UserMessageMeta | null;
  body: string;
} {
  if (!input || !input.includes(USER_META_BLOCK_OPEN)) {
    return { meta: null, body: input };
  }
  const start = input.indexOf(USER_META_BLOCK_OPEN);
  const payloadStart = start + USER_META_BLOCK_OPEN.length;
  const end = input.indexOf(USER_META_BLOCK_CLOSE, payloadStart);
  if (end === -1) {
    return { meta: null, body: input };
  }
  let meta: UserMessageMeta | null = null;
  try {
    const parsed = JSON.parse(input.slice(payloadStart, end)) as unknown;
    if (parsed && typeof parsed === 'object') {
      const o = parsed as Record<string, unknown>;
      const badges = Array.isArray(o.badges)
        ? Array.from(new Set(o.badges.filter((b): b is 'plan' | 'goal' => b === 'plan' || b === 'goal')))
        : undefined;
      const command = typeof o.command === 'string' && o.command.trim() ? o.command.trim() : undefined;
      const stickers = Array.isArray(o.stickers)
        ? o.stickers
            .map((entry): UserMessageStickerMeta | null => {
              if (!entry || typeof entry !== 'object') return null;
              const item = entry as Record<string, unknown>;
              const name = typeof item.name === 'string' ? item.name.trim() : '';
              if (!name) return null;
              const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined;
              const tags = Array.isArray(item.tags)
                ? Array.from(new Set(item.tags.map((tag) => String(tag).trim()).filter(Boolean)))
                : undefined;
              return {
                name,
                ...(label ? { label } : {}),
                ...(tags && tags.length > 0 ? { tags } : {}),
              };
            })
            .filter((x): x is UserMessageStickerMeta => x !== null)
        : undefined;
      if ((badges && badges.length > 0) || command || (stickers && stickers.length > 0)) {
        meta = {
          ...(badges && badges.length > 0 ? { badges } : {}),
          ...(command ? { command } : {}),
          ...(stickers && stickers.length > 0 ? { stickers } : {}),
        };
      }
    }
  } catch {
    meta = null;
  }
  const before = input.slice(0, start);
  const after = input.slice(end + USER_META_BLOCK_CLOSE.length).replace(/^\n+/, '');
  const body = `${before}${before && after ? '\n' : ''}${after}`;
  return { meta, body };
}

export function packMessageForSend(input: {
  text: string;
  annotations: readonly AnnotationChipItem[];
  topLongTexts: readonly TopLongTextItem[];
  userMeta?: UserMessageMeta | null;
}): string {
  const sections: string[] = [];
  const metaBlock = encodeUserMessageMeta(input.userMeta);
  if (metaBlock) {
    sections.push(metaBlock);
  }
  if (input.annotations.length > 0) {
    sections.push(encodeAnnotationsBlock(input.annotations));
  }
  for (const item of input.topLongTexts) {
    sections.push(encodeLongTextChip({ fullText: item.fullText, label: item.label }));
  }
  const body = input.text.trim();
  if (body) {
    sections.push(body);
  }
  return sections.join('\n').trim();
}

/**
 * 统一解包消息内的全部结构化胶囊（长文本、行内引用、顶栏注释），供模型推理、标题派生、润色与复制使用。
 */
export function unwrapAllComposerChips(input: string): string {
  if (!input) return input;
  const { meta, body: afterMeta } = extractUserMessageMeta(input);
  const { annotations, body } = extractAnnotationsBlock(afterMeta);
  let out = unwrapLongTextChips(body);

  if (out.includes(QUOTE_CHIP_OPEN)) {
    const segments = parseQuoteSegments(out);
    out = segments
      .map((seg) => {
        if (seg.type === 'quote') {
          return `\n[引用上下文]\n> ${quoteChipExcerpt(seg.quote).replace(/\n/g, '\n> ')}\n`;
        }
        if (seg.type === 'long_text') {
          return seg.chip.fullText;
        }
        return seg.text;
      })
      .join('');
  }

  if (annotations.length > 0) {
    const annText = annotations
      .map(
        (a) =>
          `[批注 #${a.index}] 针对「${a.excerpt}」：${a.comment}`,
      )
      .join('\n');
    out = out.trim() ? `${annText}\n\n${out.trim()}` : annText;
  }

  if (meta?.stickers && meta.stickers.length > 0) {
    const stickerLines = meta.stickers
      .map((s) => {
        const parts = [s.label, ...(s.tags ?? [])].filter(Boolean);
        return parts.length > 0
          ? `[Sticker: ${s.name} (${parts.join(', ')})]`
          : `[Sticker: ${s.name}]`;
      })
      .join('\n');
    out = out.trim() ? `${out.trim()}\n\n${stickerLines}` : stickerLines;
  }

  return out.trim();
}

/** 搜索摘要只保留正文，侧栏可兼容旧宿主返回的半段隐藏元数据。 */
export function unwrapComposerSearchSnippet(input: string, { stripTruncatedMeta = false } = {}): string {
  let { body } = extractUserMessageMeta(input);
  if (stripTruncatedMeta) {
    body = body
      .replace(/(?:\uE000JSL_USER_META_V1:?[\s\S]*|JSL_USER_META_V1:\s*\{[\s\S]*…)$/u, '')
      .replace(/^(?:…[\s\S]*?\}:JSL_USER_META_END\uE001?|[\s\S]*?:JSL_USER_META_END\uE001)/u, '');
  }
  return unwrapAllComposerChips(body);
}

export function deriveCleanSessionTitleFromChips(rawText: string, maxLen = 32): string {
  const { body } = extractUserMessageMeta(rawText);
  return deriveCleanSessionTitle(unwrapAllComposerChips(body), maxLen);
}
