import { t, getLocale, subscribeLocale, translate } from '@shared/i18n/index.js';
/**
 * 输入台就地渲染编辑器（T-15 + UX-03/04/11）。
 *
 * 目标：
 * - 打出 `## `、`- `、`1. `、`> `、``` 这些 Markdown 标记时就地变成对应格式，光标进去照样改字；
 * - 在 ProseMirror `handlePaste` 中统一接管粘贴，根治双份插入（UX-03），并保持 `Ctrl+Z` 撤销栈完整（UX-04）；
 * - 超过 3000 字的长文本粘贴自动折成行内 `long_text_chip` 原子节点（UX-11）：
 *   悬停弹出可滚动预览浮卡；点击在 <= 1000 行时通过单条事务按 Markdown 就地展开，
 *   展开后按 `Ctrl+Z` 一步原子退回原胶囊；> 1000 行走只读全文预览弹窗防卡死。
 */
import {
  baseKeymap,
  chainCommands,
  createParagraphNear,
  liftEmptyBlock,
  newlineInCode,
  splitBlock,
} from 'prosemirror-commands';
import { inputRules, wrappingInputRule, textblockTypeInputRule } from 'prosemirror-inputrules';
import {
  MarkdownParser,
  MarkdownSerializer,
  defaultMarkdownParser,
  schema as markdownSchema,
} from 'prosemirror-markdown';
import { Fragment, Schema, Slice, type Node as PMNode } from 'prosemirror-model';
import { EditorState, Selection, TextSelection, type Plugin, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView, type NodeView } from 'prosemirror-view';
import { closeHistory, history, redo, undo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import {
  buildLongTextChipLabel,
  buildLongTextChipDisplayLabel,
  canExpandLongTextInline,
  encodeLongTextChip,
  shouldFoldLongPaste,
  type LongTextChipData,
} from '@shared/long-text-chip';
import {
  buildQuoteChipLabel,
  buildQuoteChipDisplayLabel,
  encodeQuoteChip,
  parseQuoteSegments,
  quoteChipDisplayExcerpt,
  type QuoteChipData,
  type QuoteChipInput,
} from '@shared/composer-chips';
import { looksLikeMarkdown } from '@renderer/components/common/markdown-parse';
import { readWindowFrameHeight } from '@renderer/components/common/WindowFrame';
import {
  detectAtMention,
  type AtMentionRange,
} from '@renderer/components/chat/composer-mention';
import {
  detectSlashTrigger,
  inlineSlashTokens,
  resolveSlashCommandToneByName,
  slashTokenClassName,
  type SlashCommandTone,
  type SlashTriggerRange,
} from '@renderer/components/chat/composer-slash';

export interface SetMarkdownOptions {
  /** 切换会话或发送清空时置 true，重建 EditorState 清空历史栈；同会话更新默认保留 Ctrl+Z。 */
  resetHistory?: boolean;
}

export interface InlineEditorHandle {
  isCaretAtEnd(): boolean;
  getMarkdown(): string;
  setMarkdown(markdown: string, options?: SetMarkdownOptions): void;
  focus(): void;
  destroy(): void;
  setLabels(placeholder: string, ariaLabel?: string, suggestionListId?: string, suggestionActiveId?: string): void;
  refreshSlashTokens(): void;
  /**
   * 编辑器里的实时 Markdown 文本。
   * 发送必须用它而不是 props 里的 draft：后者是 React 异步 state。
   */
  liveText(): string;
  /** 当前选区对应的 Markdown 片段（无选区时返回 null）。 */
  getSelectionMarkdown(): { text: string; start: number; end: number } | null;
  /** 用新文本替换当前选区（或显式传入的选区范围；润色接受时用，保留 Ctrl+Z）。 */
  replaceSelection(text: string, range?: { start: number; end: number }): void;
  /** 替换文档区间文本并保留撤销栈（用于 `@` 选单插入）。 */
  replaceRange(from: number, to: number, text: string): void;
  /** 在当前光标处插入行内引用胶囊。 */
  insertQuoteChip(quote: QuoteChipInput): void;
}

/** 输入规则：打出标记后立刻转成对应块级格式。 */
function buildInputRules(schema: Schema): Plugin {
  const rules = [
    textblockTypeInputRule(/^(#{1,6})\s$/, schema.nodes.heading!, (match) => ({
      level: match[1]!.length,
    })),
    wrappingInputRule(/^>\s$/, schema.nodes.blockquote!),
    wrappingInputRule(/^([-*])\s$/, schema.nodes.bullet_list!),
    wrappingInputRule(
      /^(\d+)\.\s$/,
      schema.nodes.ordered_list!,
      (match) => ({ order: Number(match[1]) }),
      (match, node) => node.childCount + node.attrs.order === Number(match[1]),
    ),
    textblockTypeInputRule(/^```$/, schema.nodes.code_block!),
  ];
  return inputRules({ rules });
}

/**
 * Markdown 序列化器：显式覆盖节点与 `long_text_chip` 原子胶囊。
 */
export const inlineMarkdownSerializer = new MarkdownSerializer(
  {
    blockquote(state, node) {
      state.wrapBlock('> ', null, node, () => state.renderContent(node));
    },
    code_block(state, node) {
      const params = typeof node.attrs.params === 'string' ? node.attrs.params : '';
      state.write(`\`\`\`${params}\n`);
      state.text(node.textContent, false);
      state.ensureNewLine();
      state.write('```');
      state.closeBlock(node);
    },
    heading(state, node) {
      state.write(`${'#'.repeat(node.attrs.level as number)} `);
      state.renderInline(node);
      state.closeBlock(node);
    },
    bullet_list(state, node) {
      state.renderList(node, '  ', () => '- ');
    },
    ordered_list(state, node) {
      const start = (node.attrs.order as number) || 1;
      state.renderList(node, '   ', (i) => `${start + i}. `);
    },
    list_item(state, node) {
      state.renderContent(node);
    },
    paragraph(state, node) {
      state.renderInline(node);
      state.closeBlock(node);
    },
    horizontal_rule(state, node) {
      state.write('---');
      state.closeBlock(node);
    },
    hard_break(state, node, parent, index) {
      for (let i = index + 1; i < parent.childCount; i += 1) {
        if (parent.child(i).type !== node.type) {
          state.write('  \n');
          return;
        }
      }
    },
    image(state, node) {
      const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
      const src = typeof node.attrs.src === 'string' ? node.attrs.src : '';
      state.write(`![${state.esc(alt)}](${src})`);
    },
    long_text_chip(state, node) {
      const fullText = String(node.attrs.fullText ?? '');
      const label = String(node.attrs.label ?? '');
      if (!fullText) return;
      state.text(encodeLongTextChip({ fullText, label }), false);
    },
    quote_chip(state, node) {
      const excerpt = String(node.attrs.excerpt ?? '');
      if (!excerpt) return;
      const id = String(node.attrs.id ?? '');
      const sourceMessageId = String(node.attrs.sourceMessageId ?? '');
      const label = String(node.attrs.label ?? '');
      state.text(
        encodeQuoteChip({
          id,
          sourceMessageId: sourceMessageId || null,
          excerpt,
          label,
          side: node.attrs.side ?? undefined,
        }),
        false,
      );
    },
    text(state, node) {
      state.text(node.text ?? '', false);
    },
  },
  {
    em: { open: '*', close: '*', mixable: true, expelEnclosingWhitespace: true },
    strong: { open: '**', close: '**', mixable: true, expelEnclosingWhitespace: true },
    link: {
      open(_state, _mark, _parent, _index) {
        return '[';
      },
      close(_state, mark) {
        return `](${mark.attrs.href as string})`;
      },
      mixable: false,
      expelEnclosingWhitespace: true,
    },
    code: { open: '`', close: '`', escape: false },
  },
);

/**
 * 输入台 Schema：直接基于 `prosemirror-markdown` 的标准 CommonMark Schema 扩展 `long_text_chip`，
 * 保证 `MarkdownParser` 与 `EditorView` 共用同一个 Schema 实例，彻底避免节点跨 Schema 失配回退纯文本。
 */
export function buildInlineEditorSchema(): Schema {
  return new Schema({
    nodes: markdownSchema.spec.nodes.append({
      long_text_chip: {
        inline: true,
        group: 'inline',
        atom: true,
        selectable: true,
        // 选区取文本（润色选中片段、textBetween）时输出胶囊全文，不让长文本被静默丢弃。
        leafText: (node: PMNode) => String(node.attrs.fullText ?? ''),
        attrs: {
          label: { default: '' },
          fullText: { default: '' },
          charCount: { default: 0 },
        },
        parseDOM: [
          {
            tag: 'span[data-long-text-chip]',
            getAttrs: (dom) => {
              const el = dom as HTMLElement;
              const fullText = el.getAttribute('data-full-text') ?? '';
              const label =
                el.getAttribute('data-label') ?? buildLongTextChipLabel(fullText);
              return { label, fullText, charCount: fullText.length };
            },
          },
        ],
        toDOM: (node) => [
          'span',
          {
            'data-long-text-chip': 'true',
            'data-label': String(node.attrs.label ?? ''),
            'data-full-text': String(node.attrs.fullText ?? ''),
            class: 'long-text-chip',
          },
          displayLongTextLabel(String(node.attrs.label ?? ''), String(node.attrs.fullText ?? '')),
        ],
      },
      quote_chip: {
        inline: true,
        group: 'inline',
        atom: true,
        selectable: true,
        leafText: (node: PMNode) => String(node.attrs.excerpt ?? ''),
        attrs: {
          id: { default: '' },
          sourceMessageId: { default: '' },
          side: { default: null },
          label: { default: '' },
          excerpt: { default: '' },
        },
        parseDOM: [
          {
            tag: 'span[data-quote-chip]',
            getAttrs: (dom) => {
              const el = dom as HTMLElement;
              const excerpt = el.getAttribute('data-excerpt') ?? '';
              const label = el.getAttribute('data-label') ?? buildQuoteChipLabel(excerpt);
              const id = el.getAttribute('data-quote-id') ?? '';
              const sourceMessageId = el.getAttribute('data-source-message-id') ?? '';
              return { id, sourceMessageId, label, excerpt };
            },
          },
        ],
        toDOM: (node) => [
          'span',
          {
            'data-quote-chip': 'true',
            'data-quote-id': String(node.attrs.id ?? ''),
            'data-source-message-id': String(node.attrs.sourceMessageId ?? ''),
            'data-label': String(node.attrs.label ?? ''),
            'data-excerpt': String(node.attrs.excerpt ?? ''),
            class: 'quote-chip',
          },
          `“ ${displayQuoteLabel(String(node.attrs.label ?? ''), String(node.attrs.excerpt ?? ''))}`,
        ],
      },
    }),
    marks: markdownSchema.spec.marks,
  });
}

function displayLongTextLabel(label: string, fullText: string): string {
  return !label || label === translate('zh-CN', 'common.chip.longTextFallback')
    ? buildLongTextChipDisplayLabel(fullText)
    : label;
}

function displayQuoteLabel(label: string, excerpt: string): string {
  return !label || label === translate('zh-CN', 'common.chip.quoteFallback')
    ? buildQuoteChipDisplayLabel(excerpt)
    : label;
}

function findClosingParen(src: string, openParen: number, max: number): number {
  let depth = 0;
  for (let i = openParen; i < max; i += 1) {
    const ch = src[i]!;
    if (ch === '\r' || ch === '\n') return -1;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function hasInlineLinkTail(src: string, closeBracket: number, max: number): boolean {
  if (src[closeBracket + 1] === '[') return true;
  if (src[closeBracket + 1] !== '(') return false;
  return findClosingParen(src, closeBracket + 1, max) > 0;
}

function isImageStartAt(src: string, bangPos: number, max: number): boolean {
  if (src[bangPos + 1] !== '[') return false;
  const close = src.indexOf(']', bangPos + 2);
  return close > 0 && close < max && hasInlineLinkTail(src, close, max);
}

// 判断路径中的 [ 是否开启了外部 Markdown 链接，避免吞掉紧邻链接或把链接语法留在路径里半截解析。
function shouldStopAtLinkBracket(src: string, openBracket: number, max: number): boolean {
  const close = src.indexOf(']', openBracket + 1);
  if (close < 0 || close >= max) return false;
  if (src[close + 1] === '[') return true;
  if (src[close + 1] !== '(') return false;
  const closeParen = findClosingParen(src, close + 1, max);
  if (closeParen < 0) return false;
  const target = src.slice(close + 2, closeParen);
  if (!target || /[\s/\\:]/.test(target)) return true;
  // 非 URL 目标后仍紧跟文件名内部续段（_d.txt、.txt）或下一段 \ 分隔符时，属于文件名本身。
  const rest = src.slice(closeParen + 1, max);
  return !/^(?:_[A-Za-z0-9_-]+|\.[A-Za-z0-9]+|\\)/.test(rest);
}

// 只扩展输入台自己的 CommonMark 实例。引用定义、链接目标、代码块由原解析器处理。
function createComposerTokenizer() {
  const MarkdownIt = defaultMarkdownParser.tokenizer.constructor as new (
    preset: 'commonmark', options: { html: boolean },
  ) => MarkdownParser['tokenizer'];
  const tokenizer = new MarkdownIt('commonmark', { html: false });
  tokenizer.inline.ruler.before('escape', 'windows_path', (state, silent) => {
    const { src, pos, posMax } = state;
    if (src[pos] !== '\\') return false;
    const drive = pos >= 2 && src[pos - 1] === ':' && /[a-z]/i.test(src[pos - 2]!);
    const unc = src[pos + 1] === '\\' && pos + 2 < posMax &&
      (pos === 0 || /[\s"'(（：:，,[*]/.test(src[pos - 1]!));
    if (!drive && !unc) return false;
    // 图片说明序列化会把分隔符成对转义，交回 CommonMark 解码。
    if ((drive && src[pos + 1] === '\\') || src.startsWith('\\\\\\\\', pos)) return false;

    // silent 预扫描供 parseLinkLabel 统计方括号配对，必须停在每个 [ 与 ] 前；
    // 实际分词时链接标签已由 posMax 限界，孤立 ] 与未闭合 [ 可按文件名字面字符保留。
    const quoted = src[pos - (drive ? 3 : 1)] === '"';
    let end = pos + 1;
    while (end < posMax) {
      const ch = src[end]!;
      if (/["\r\n<>|*]/.test(ch) || (!quoted && /\s/.test(ch))) break;
      if (silent && (ch === '[' || ch === ']')) break;
      if (!quoted && ch === '!' && isImageStartAt(src, end, posMax)) break;
      if (!quoted && ch === '[' && shouldStopAtLinkBracket(src, end, posMax)) break;
      end++;
    }
    if (!silent) state.pending += src.slice(pos, end);
    state.pos = end;
    return true;
  });
  return tokenizer;
}

const composerTokenizer = createComposerTokenizer();

const parserCache = new WeakMap<Schema, MarkdownParser>();

function getMarkdownParserForSchema(schema: Schema): MarkdownParser {
  let cached = parserCache.get(schema);
  if (!cached) {
    cached = new MarkdownParser(
      schema,
      composerTokenizer,
      {
        ...defaultMarkdownParser.tokens,
        image: {
          node: 'image',
          getAttrs: token => ({
            src: token.attrGet('src'),
            title: token.attrGet('title') || null,
            alt: token.children?.map(child => child.content).join('') || null,
          }),
        },
      },
    );
    parserCache.set(schema, cached);
  }
  return cached;
}

type ChipPlaceholderEntry =
  | { kind: 'long_text'; chip: LongTextChipData }
  | { kind: 'quote'; quote: QuoteChipData };

/** 将含占位符的文本节点树还原为真实 `long_text_chip` / `quote_chip` 原子节点。 */
function restoreChipPlaceholdersInNode(
  node: PMNode,
  schema: Schema,
  tokenMap: Map<string, ChipPlaceholderEntry>,
  tokenRe: RegExp,
): PMNode {
  if (node.isText) {
    return node;
  }
  if (node.childCount === 0) {
    return node;
  }
  const children: PMNode[] = [];
  let changed = false;

  node.forEach((child) => {
    if (child.isText && child.text && tokenRe.test(child.text)) {
      tokenRe.lastIndex = 0;
      let lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = tokenRe.exec(child.text)) !== null) {
        if (match.index > lastIndex) {
          children.push(schema.text(child.text.slice(lastIndex, match.index), child.marks));
        }
        const entry = tokenMap.get(match[0]);
        if (entry?.kind === 'long_text') {
          children.push(
            schema.nodes.long_text_chip!.create({
              label: entry.chip.label,
              fullText: entry.chip.fullText,
              charCount: entry.chip.charCount,
            }),
          );
          changed = true;
        } else if (entry?.kind === 'quote') {
          children.push(
            schema.nodes.quote_chip!.create({
              id: entry.quote.id,
              sourceMessageId: entry.quote.sourceMessageId ?? '',
              side: entry.quote.side ?? null,
              label: entry.quote.label,
              excerpt: entry.quote.excerpt,
            }),
          );
          changed = true;
        } else {
          children.push(schema.text(match[0], child.marks));
        }
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex < child.text.length) {
        children.push(schema.text(child.text.slice(lastIndex), child.marks));
      }
      tokenRe.lastIndex = 0;
      return;
    }

    const mapped = restoreChipPlaceholdersInNode(child, schema, tokenMap, tokenRe);
    if (mapped !== child) changed = true;
    children.push(mapped);
  });

  return changed ? node.copy(Fragment.fromArray(children)) : node;
}

/**
 * 解析 Markdown（支持内嵌 `long_text_chip` 与 `quote_chip` 标记）为 ProseMirror 文档。
 * 胶囊标记在进入 `markdown-it` 前替换为无语法冲突的纯字母占位符，解析完再还原为原子节点。
 */
export function parseInlineMarkdownDoc(markdown: string, schema: Schema): PMNode {
  if (!markdown.trim()) {
    return schema.node('doc', null, [schema.node('paragraph')]);
  }
  const mdParser = getMarkdownParserForSchema(schema);
  const segments = parseQuoteSegments(markdown);
  const hasChip = segments.some((seg) => seg.type === 'long_text' || seg.type === 'quote');

  if (!hasChip) {
    try {
      return mdParser.parse(markdown);
    } catch {
      return schema.node('doc', null, [
        schema.node('paragraph', null, [schema.text(markdown)]),
      ]);
    }
  }

  let prefix = 'JSLCHIPSLOT';
  while (markdown.includes(prefix)) {
    prefix += 'X';
  }
  const tokenMap = new Map<string, ChipPlaceholderEntry>();
  let idx = 0;
  const placeholderMd = segments
    .map((seg) => {
      if (seg.type === 'text') return seg.text;
      const token = `${prefix}${idx}END`;
      idx += 1;
      if (seg.type === 'long_text') {
        tokenMap.set(token, { kind: 'long_text', chip: seg.chip });
      } else {
        tokenMap.set(token, { kind: 'quote', quote: seg.quote });
      }
      return token;
    })
    .join('');

  let parsed: PMNode;
  try {
    parsed = mdParser.parse(placeholderMd);
  } catch {
    parsed = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text(placeholderMd)]),
    ]);
  }
  const tokenRe = new RegExp(`${prefix}\\d+END`, 'g');
  return restoreChipPlaceholdersInNode(parsed, schema, tokenMap, tokenRe);
}

/** 将纯文本（按换行分段落，保留多行结构）解析为 ProseMirror 文档。 */
function plainTextToDoc(text: string, schema: Schema): PMNode {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const paragraphs = lines.map((line) =>
    schema.node('paragraph', null, line ? [schema.text(line)] : []),
  );
  return schema.node('doc', null, paragraphs.length > 0 ? paragraphs : [schema.node('paragraph')]);
}

/**
 * 构建「替换文档 [from, to] 为富文本/纯文本」的单条事务。
 * 单条事务保证粘贴、润色替换、点击胶囊展开均可通过一次 Ctrl+Z 原子撤回。
 */
export function buildReplaceWithParsedTextTr(
  state: EditorState,
  from: number,
  to: number,
  text: string,
  schema: Schema,
): Transaction {
  const parsedDoc = looksLikeMarkdown(text)
    ? parseInlineMarkdownDoc(text, schema)
    : plainTextToDoc(text, schema);
  if (parsedDoc.childCount === 1 && parsedDoc.firstChild?.type === schema.nodes.paragraph) {
    return closeHistory(state.tr.replaceWith(from, to, parsedDoc.firstChild.content)).scrollIntoView();
  }
  const $from = state.doc.resolve(from);
  const $to = state.doc.resolve(to);
  // 若替换范围恰好覆盖整个段落（空段落粘贴或整段仅含一个胶囊），直接替换该段落节点，避免在块级结构上方残留空行。
  if (
    $from.sameParent($to) &&
    $from.parent.type === schema.nodes.paragraph &&
    $from.depth >= 1 &&
    from === $from.start() &&
    to === $from.end()
  ) {
    return closeHistory(
      state.tr.replaceWith($from.before($from.depth), $from.after($from.depth), parsedDoc.content),
    ).scrollIntoView();
  }
  return closeHistory(
    state.tr.replaceRange(from, to, new Slice(parsedDoc.content, 0, 0)),
  ).scrollIntoView();
}

/**
 * 构建「点击位置 pos 处的长文本胶囊原地展开」的单条事务（UX-11）。
 * 展开后按 Ctrl+Z 即可一步原子退回原胶囊。
 */
export function buildExpandLongTextChipTr(
  state: EditorState,
  pos: number,
  schema: Schema,
): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node || node.type !== schema.nodes.long_text_chip) {
    return null;
  }
  const fullText = String(node.attrs.fullText ?? '');
  if (!fullText) {
    return state.tr.delete(pos, pos + node.nodeSize).scrollIntoView();
  }
  return buildReplaceWithParsedTextTr(state, pos, pos + node.nodeSize, fullText, schema);
}

const PREVIEW_TEXT_MAX_CHARS = 24_000;

function isSupportedClipboardImage(file: File): boolean {
  const type = (file.type ?? '').toLowerCase();
  if (type) {
    return (
      type === 'image/png' ||
      type === 'image/jpeg' ||
      type === 'image/webp' ||
      type === 'image/gif'
    );
  }
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name ?? '');
}

// 浮卡挂在编辑器外。拖选跨出卡片时，等鼠标松开再决定是否收起。
function trackPreviewSelection(card: HTMLElement, body: HTMLElement, cancel: () => void, leave: () => void) {
  let selecting = false;
  const release = (event: Event) => {
    if (!selecting) return;
    selecting = false;
    if (!(event.target instanceof Node && card.contains(event.target))) leave();
  };
  const onBodyMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    selecting = true;
    cancel();
  };
  const mouseEnter = () => cancel();
  const mouseLeave = (event: MouseEvent) => {
    // 指针在窗外松开后 mouseup 不会到达 window，靠 buttons === 0 解除卡死的选择态。
    if (event.buttons === 0) selecting = false;
    if (!selecting) leave();
  };
  body.addEventListener('mousedown', onBodyMouseDown);
  window.addEventListener('mouseup', release, true);
  window.addEventListener('blur', release);
  return {
    selecting: () => selecting,
    mouseEnter,
    mouseLeave,
    dispose() {
      body.removeEventListener('mousedown', onBodyMouseDown);
      card.removeEventListener('mouseenter', mouseEnter);
      card.removeEventListener('mouseleave', mouseLeave);
      window.removeEventListener('mouseup', release, true);
      window.removeEventListener('blur', release);
    },
  };
}

/**
 * 行内长文本胶囊 NodeView（中性克制风格）：
 * - 胶囊体：文档图标 + 短标题 + `×` 删除键；
 * - 悬停胶囊：向 document.body 挂载固定定位可滚动预览浮卡（不被输入框滚动容器裁切）；
 * - 点击胶囊：<= 1000 行单条事务就地按 Markdown 展开（Ctrl+Z 原子回退）；> 1000 行打开只读全文弹窗。
 */
class LongTextChipNodeView implements NodeView {
  readonly dom: HTMLElement;
  private node: PMNode;
  private readonly view: EditorView;
  private readonly getPos: () => number | undefined;
  private readonly schema: Schema;
  private readonly onOpenLongTextPreview?: (chip: LongTextChipData) => void;
  private previewSelection?: ReturnType<typeof trackPreviewSelection>;
  private popoverEl: HTMLDivElement | null = null;
  private hideTimer: number | null = null;
  private readonly unsubscribeLocale: () => void;
  private readonly onEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.hidePopover();
  };
  private readonly onScrollOrResize = (event?: Event): void => {
    // UX-20：window 上的捕获阶段 scroll 监听同样会收到浮卡自身滚动容器（.long-text-chip-popover-body）
    // 的滚动事件；若滚动源位于预览浮卡内部则不关闭，避免用户一滚预览浮卡就闪退。
    if (
      event?.type === 'scroll' &&
      event.target instanceof Node &&
      this.popoverEl?.contains(event.target)
    ) {
      return;
    }
    this.hidePopover();
  };

  constructor(
    node: PMNode,
    view: EditorView,
    getPos: () => number | undefined,
    schema: Schema,
    onOpenLongTextPreview?: (chip: LongTextChipData) => void,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.schema = schema;
    this.onOpenLongTextPreview = onOpenLongTextPreview;

    const chip = document.createElement('span');
    chip.className = 'long-text-chip';
    chip.setAttribute('data-long-text-chip', 'true');
    chip.setAttribute('contenteditable', 'false');
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');

    const icon = document.createElement('span');
    icon.className = 'long-text-chip-icon';
    icon.setAttribute('aria-hidden', 'true');
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of [
      'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z',
      'M14 2v4a2 2 0 0 0 2 2h4',
      'M9 13h6',
      'M9 17h6',
    ]) {
      const p = document.createElementNS(svgNs, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    icon.appendChild(svg);

    const labelEl = document.createElement('span');
    labelEl.className = 'long-text-chip-label';

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'long-text-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    removeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.hidePopover();
      const pos = this.getPos();
      if (typeof pos !== 'number') return;
      const current = this.view.state.doc.nodeAt(pos);
      if (!current) return;
      this.view.dispatch(this.view.state.tr.delete(pos, pos + current.nodeSize));
      this.view.focus();
    });

    chip.append(icon, labelEl, removeBtn);

    const activateChip = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      this.hidePopover();
      const fullText = String(this.node.attrs.fullText ?? '');
      const label = String(this.node.attrs.label ?? '') || buildLongTextChipLabel(fullText);
      const charCount = Number(this.node.attrs.charCount) || fullText.length;

      if (!canExpandLongTextInline(fullText)) {
        this.onOpenLongTextPreview?.({ label, fullText, charCount });
        return;
      }
      const pos = this.getPos();
      if (typeof pos !== 'number') return;
      const tr = buildExpandLongTextChipTr(this.view.state, pos, this.schema);
      if (tr) {
        this.view.dispatch(tr);
        this.view.focus();
      }
    };

    chip.addEventListener('mousedown', (event) => {
      if (event.target === removeBtn) return;
      event.preventDefault();
    });
    chip.addEventListener('click', (event) => {
      if (event.target === removeBtn) return;
      activateChip(event);
    });
    chip.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        activateChip(event);
      }
    });
    chip.addEventListener('mouseenter', () => {
      this.cancelScheduledHide();
      this.showPopover();
    });
    chip.addEventListener('mouseleave', () => {
      this.scheduleHide();
    });

    this.dom = chip;
    this.syncDom();
    this.unsubscribeLocale = subscribeLocale(() => {
      this.syncDom();
      this.hidePopover();
    });
  }

  private syncDom(): void {
    const fullText = String(this.node.attrs.fullText ?? '');
    const label = String(this.node.attrs.label ?? '') || buildLongTextChipLabel(fullText);
    const charCount = Number(this.node.attrs.charCount) || fullText.length;
    this.dom.setAttribute('data-label', label);
    const displayLabel = displayLongTextLabel(label, fullText);
    this.dom.setAttribute('data-char-count', String(charCount));
    const params = { label: displayLabel, count: charCount.toLocaleString(getLocale()) };
    this.dom.setAttribute('aria-label', canExpandLongTextInline(fullText)
      ? t('chat.editorLongTextExpand', params)
      : t('chat.editorLongTextPreview', params));
    this.dom.querySelector('.long-text-chip-remove')?.setAttribute('aria-label', t('chat.editorRemoveLongText'));
    const labelEl = this.dom.querySelector('.long-text-chip-label');
    if (labelEl) {
      labelEl.textContent = displayLabel;
    }
  }

  private cancelScheduledHide(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private scheduleHide(): void {
    this.cancelScheduledHide();
    if (this.previewSelection?.selecting()) return;
    this.hideTimer = window.setTimeout(() => {
      this.hidePopover();
    }, 150);
  }

  private showPopover(): void {
    if (typeof document === 'undefined' || this.popoverEl) return;
    const fullText = String(this.node.attrs.fullText ?? '');
    const charCount = Number(this.node.attrs.charCount) || fullText.length;
    const inlineExpandable = canExpandLongTextInline(fullText);

    const card = document.createElement('div');
    card.className = 'long-text-chip-popover';
    card.setAttribute('role', 'tooltip');

    const body = document.createElement('div');
    body.className = 'long-text-chip-popover-body thin-scrollbar select-text';
    body.textContent =
      fullText.length > PREVIEW_TEXT_MAX_CHARS
        ? `${fullText.slice(0, PREVIEW_TEXT_MAX_CHARS)}\n…`
        : fullText;

    const footer = document.createElement('div');
    footer.className = 'long-text-chip-popover-footer select-none';
    footer.textContent = inlineExpandable
      ? t('chat.editorLongTextExpandHint', { count: charCount.toLocaleString(getLocale()) })
      : t('chat.editorLongTextPreviewHint', { count: charCount.toLocaleString(getLocale()) });

    card.append(body, footer);
    this.previewSelection = trackPreviewSelection(
      card, body, () => this.cancelScheduledHide(), () => this.scheduleHide(),
    );
    card.addEventListener('mouseenter', this.previewSelection.mouseEnter);
    card.addEventListener('mouseleave', this.previewSelection.mouseLeave);
    document.body.appendChild(card);

    const rect = this.dom.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const gap = 8;
    const vw = window.innerWidth;
    const left = Math.max(12, Math.min(rect.left, vw - cardRect.width - 12));
    const topAbove = rect.top - cardRect.height - gap;
    const top = topAbove >= 12 ? topAbove : Math.min(window.innerHeight - cardRect.height - 12, rect.bottom + gap);
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(Math.max(12, top))}px`;

    this.popoverEl = card;
    window.addEventListener('scroll', this.onScrollOrResize, true);
    window.addEventListener('resize', this.onScrollOrResize);
    window.addEventListener('keydown', this.onEscape, true);
  }

  private hidePopover(): void {
    this.previewSelection?.dispose();
    this.previewSelection = undefined;
    this.cancelScheduledHide();
    if (this.popoverEl) {
      this.popoverEl.remove();
      this.popoverEl = null;
    }
    window.removeEventListener('scroll', this.onScrollOrResize, true);
    window.removeEventListener('resize', this.onScrollOrResize);
    window.removeEventListener('keydown', this.onEscape, true);
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.syncDom();
    return true;
  }

  stopEvent(event: Event): boolean {
    return (
      event.type === 'mousedown' ||
      event.type === 'click' ||
      event.type === 'keydown' ||
      event.type === 'mouseenter' ||
      event.type === 'mouseleave'
    );
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.unsubscribeLocale();
    this.hidePopover();
  }
}

/**
 * 行内引用胶囊 NodeView（`“` 前缀 + 紧凑摘录 + 悬停全文提示 + `×` 删除）。
 */
class QuoteChipNodeView implements NodeView {
  private static active: QuoteChipNodeView | null = null;
  private static nextPopoverId = 0;

  static dismissFor(view: EditorView): void {
    const active = QuoteChipNodeView.active;
    if (active?.view === view) active.hidePopover();
  }

  readonly dom: HTMLElement;
  private node: PMNode;
  private readonly view: EditorView;
  private readonly getPos: () => number | undefined;
  private readonly popoverId = `quote-chip-preview-${++QuoteChipNodeView.nextPopoverId}`;
  private previewSelection?: ReturnType<typeof trackPreviewSelection>;
  private popoverEl: HTMLDivElement | null = null;
  private popoverBody: HTMLDivElement | null = null;
  private hideTimer: number | null = null;
  private readonly unsubscribeLocale: () => void;
  // 与长文胶囊同模式：外部滚动/缩放收起，但浮卡自身滚动不算外部。
  private readonly onScrollOrResize = (event?: Event): void => {
    if (
      event?.type === 'scroll' &&
      event.target instanceof Node &&
      this.popoverEl?.contains(event.target)
    ) {
      return;
    }
    this.hidePopover();
  };
  private readonly onEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.hidePopover();
  };

  private cancelScheduledHide(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
  private scheduleHide(): void {
    this.cancelScheduledHide();
    if (this.previewSelection?.selecting()) return;
    if (this.popoverEl && !this.dom.matches(':focus-visible')) {
      this.hideTimer = window.setTimeout(() => this.hidePopover(), 120);
    }
  }

  constructor(node: PMNode, view: EditorView, getPos: () => number | undefined) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;

    const chip = document.createElement('span');
    chip.className =
      // 宽度取「容器可用宽」与 240px 的较小值：窄窗或侧栏分屏时胶囊跟着收缩，不挤破输入台。
      'quote-chip inline-flex items-center gap-1 max-w-full rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 mx-0.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)] align-baseline select-none';
    chip.style.maxWidth = 'min(calc(100% - 4px), 240px)';
    chip.setAttribute('data-quote-chip', 'true');
    chip.setAttribute('contenteditable', 'false');
    chip.setAttribute('role', 'group');
    chip.tabIndex = 0;

    const quoteMark = document.createElement('span');
    quoteMark.className = 'font-serif font-semibold text-[var(--accent)] shrink-0 leading-none';
    quoteMark.setAttribute('aria-hidden', 'true');
    quoteMark.textContent = node.attrs.side ? '↵' : '“';

    const labelEl = document.createElement('span');
    labelEl.className = 'quote-chip-label truncate min-w-0';

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className =
      'quote-chip-remove inline-flex items-center justify-center shrink-0 w-4 h-4 rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer bg-transparent border-0 p-0 leading-none';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    removeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.hidePopover();
      const pos = this.getPos();
      if (typeof pos !== 'number') return;
      const current = this.view.state.doc.nodeAt(pos);
      if (!current) return;
      this.view.dispatch(this.view.state.tr.delete(pos, pos + current.nodeSize));
      this.view.focus();
    });

    chip.append(quoteMark, labelEl, removeBtn);
    chip.addEventListener('mouseenter', () => {
      this.cancelScheduledHide();
      this.showPopover();
    });
    chip.addEventListener('mouseleave', () => this.scheduleHide());
    chip.addEventListener('focus', () => {
      if (chip.matches(':focus-visible')) this.showPopover();
    });
    chip.addEventListener('blur', (event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && this.popoverEl?.contains(next)) return;
      if (!this.previewSelection?.selecting() && !this.popoverEl?.matches(':hover')) this.hidePopover();
    });
    chip.addEventListener('keydown', (event) => {
      if (event.target !== chip) return;
      if (event.key === 'Tab' && !event.shiftKey) {
        const choice = this.popoverEl?.querySelector<HTMLButtonElement>('[data-btw-include]');
        if (choice) { event.preventDefault(); choice.focus(); return; }
      }
      const body = this.popoverBody;
      if (!body || body.scrollHeight <= body.clientHeight) return;
      switch (event.key) {
        case 'ArrowUp': body.scrollTop -= 24; break;
        case 'ArrowDown': body.scrollTop += 24; break;
        case 'PageUp': body.scrollTop -= body.clientHeight; break;
        case 'PageDown': body.scrollTop += body.clientHeight; break;
        default: return;
      }
      event.preventDefault();
    });

    this.dom = chip;
    this.syncDom();
    this.unsubscribeLocale = subscribeLocale(() => this.syncDom());
  }

  private syncDom(): void {
    const excerpt = String(this.node.attrs.excerpt ?? '');
    const label = String(this.node.attrs.label ?? '') || buildQuoteChipLabel(excerpt);
    this.dom.setAttribute('data-label', label);
    const displayLabel = displayQuoteLabel(label, excerpt);
    this.dom.setAttribute('data-excerpt', excerpt);
    this.dom.setAttribute('aria-label', t(this.node.attrs.side ? 'chat.editorSideQuote' : 'chat.editorQuote', { label: displayLabel }));
    this.dom.querySelector('.quote-chip-remove')?.setAttribute('aria-label', t('chat.editorRemoveQuote'));
    const labelEl = this.dom.querySelector('.quote-chip-label');
    if (labelEl) {
      labelEl.textContent = displayLabel;
    }
    const rendered = quoteChipDisplayExcerpt({ excerpt, side: this.node.attrs.side ?? undefined });
    if (!this.popoverEl || !this.popoverBody) return;
    if (!excerpt.trim()) {
      this.hidePopover();
      return;
    }
    if (this.popoverEl.getAttribute('role') === 'dialog') {
      this.popoverEl.setAttribute('aria-label', t('chat.editorSideQuotePreview'));
    }
    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-btw-include]').forEach(button => {
      const include = button.dataset.btwInclude === 'true';
      const choiceLabel = t(include ? 'chat.editorIncludeQuestion' : 'chat.editorConclusionOnly');
      if (button.textContent !== choiceLabel) button.textContent = choiceLabel;
      button.setAttribute('aria-pressed', String(include === (this.node.attrs.side?.includeQuestion === true)));
    });
    if (this.popoverBody.textContent !== rendered) {
      this.popoverBody.textContent = rendered;
    }
    this.placePopover();
  }

  private showPopover(): void {
    if (typeof document === 'undefined' || this.popoverEl) return;
    const excerpt = String(this.node.attrs.excerpt ?? '');
    if (!excerpt.trim()) return;
    QuoteChipNodeView.active?.hidePopover();
    const card = document.createElement('div');
    card.id = this.popoverId;
    card.className = 'long-text-chip-popover';
    card.style.zIndex = '70';
    const side = this.node.attrs.side as QuoteChipInput['side'];
    card.setAttribute('role', side?.question ? 'dialog' : 'tooltip');
    if (side?.question) {
      card.setAttribute('aria-label', t('chat.editorSideQuotePreview'));
      const choices = document.createElement('div');
      choices.className = 'flex gap-2 px-3 pt-2 select-none';
      for (const [include, label] of [[false, t('chat.editorConclusionOnly')], [true, t('chat.editorIncludeQuestion')]] as const) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.dataset.btwInclude = String(include);
        button.className = 'rounded border border-[var(--border-hairline)] px-2 py-1 text-[length:var(--fs-xs)] aria-pressed:bg-[var(--bg-hover)]';
        button.setAttribute('aria-pressed', String(include === (side.includeQuestion === true)));
        button.addEventListener('click', () => {
          const pos = this.getPos();
          if (typeof pos !== 'number') return;
          this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, {
            ...this.node.attrs, side: { ...side, includeQuestion: include },
          }));
        });
        choices.appendChild(button);
      }
      card.appendChild(choices);
    }
    const body = document.createElement('div');
    body.className = 'long-text-chip-popover-body thin-scrollbar select-text';
    body.style.overscrollBehavior = 'contain';
    body.textContent = quoteChipDisplayExcerpt({ excerpt, side });
    card.appendChild(body);
    // 指针移入浮卡续命，移出后延时收起（与长文胶囊一致）。
    this.previewSelection = trackPreviewSelection(
      card, body, () => this.cancelScheduledHide(), () => this.scheduleHide(),
    );
    card.addEventListener('mouseenter', this.previewSelection.mouseEnter);
    card.addEventListener('mouseleave', this.previewSelection.mouseLeave);
    document.body.appendChild(card);

    this.popoverEl = card;
    this.popoverBody = body;
    QuoteChipNodeView.active = this;
    this.dom.setAttribute('aria-describedby', card.id);
    this.placePopover();
    window.addEventListener('scroll', this.onScrollOrResize, true);
    window.addEventListener('resize', this.onScrollOrResize);
    window.addEventListener('keydown', this.onEscape, true);
  }

  private placePopover(): void {
    const card = this.popoverEl!;
    const body = this.popoverBody!;
    const inset = 12;
    const gap = 8;
    const minTop = readWindowFrameHeight() + inset;
    const rect = this.dom.getBoundingClientRect();
    body.style.maxHeight = '';
    const cardRect = card.getBoundingClientRect();
    const above = rect.top - gap - minTop;
    const below = window.innerHeight - inset - rect.bottom - gap;
    const placeAbove = cardRect.height <= above || (cardRect.height > below && above >= below);
    const maxHeight = placeAbove ? above : below;
    if (cardRect.height > maxHeight) {
      const borderHeight = card.offsetHeight - body.offsetHeight;
      body.style.maxHeight = `${Math.max(0, Math.floor(maxHeight - borderHeight))}px`;
    }
    const left = Math.max(inset, Math.min(rect.left, window.innerWidth - cardRect.width - inset));
    const top = placeAbove ? rect.top - gap - card.getBoundingClientRect().height : rect.bottom + gap;
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(Math.max(minTop, top))}px`;
  }

  private hidePopover(): void {
    this.previewSelection?.dispose();
    this.previewSelection = undefined;
    this.cancelScheduledHide();
    window.removeEventListener('scroll', this.onScrollOrResize, true);
    window.removeEventListener('resize', this.onScrollOrResize);
    window.removeEventListener('keydown', this.onEscape, true);
    if (!this.popoverEl) return;
    this.popoverEl.remove();
    this.popoverEl = null;
    this.popoverBody = null;
    this.dom.removeAttribute('aria-describedby');
    if (QuoteChipNodeView.active === this) QuoteChipNodeView.active = null;
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.syncDom();
    return true;
  }

  stopEvent(event: Event): boolean {
    return (
      event.type === 'keydown' ||
      event.type === 'mousedown' ||
      event.type === 'click' ||
      event.type === 'mouseenter' ||
      event.type === 'mouseleave'
    );
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.unsubscribeLocale();
    this.hidePopover();
  }
}

export interface CreateInlineEditorOptions {
  /** 挂载容器。 */
  mount: HTMLElement;
  initialMarkdown: string;
  predictionSuffix?: () => string | undefined;
  placeholder: string;
  /** 文档变化时回传 Markdown 原文（组合态期间不触发）。 */
  onChange: (markdown: string) => void;
  onCompositionChange?: (active: boolean) => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
  /** 粘贴图片文件时交由外层附件管线落盘校验。 */
  onPasteImages?: (files: File[]) => void;
  onPasteFiles?: (files: File[]) => void;
  /** 粘贴超长文本（> 3000 字）时交由上栏生成 TopLongTextItem 胶囊；未提供时退回行内胶囊。 */
  onPasteLongText?: (text: string) => void;
  /** 超过 1000 行的长文本胶囊点击时打开只读预览弹窗。 */
  onOpenLongTextPreview?: (chip: LongTextChipData) => void;
  /** 光标前命中 `@` 触发时回调（null = 未命中）。 */
  onAtMentionChange?: (range: AtMentionRange | null) => void;
  /** 光标处于首段且命中 `/` 触发时回调（null = 未命中）。 */
  onSlashCommandChange?: (range: SlashTriggerRange | null) => void;
  slashCommands?: () => ReadonlySet<string> | ReadonlyMap<string, SlashCommandTone> | undefined;
  /** 可访问名称；缺省「消息输入框」。侧栏须另取名，否则同屏两个同名输入框无法区分。 */
  ariaLabel?: string;
}

/**
 * 创建就地渲染编辑器。返回句柄；调用方负责在卸载时 destroy()。
 */
export function createInlineEditor(options: CreateInlineEditorOptions): InlineEditorHandle {
  const schema = buildInlineEditorSchema();
  let composing = false;
  let lastMention: AtMentionRange | null = null;
  let lastSlash: SlashTriggerRange | null = null;

  const computeAtMention = (st: EditorState): AtMentionRange | null => {
    if (!st.selection.empty) return null;
    const { $from } = st.selection;
    const nodeBefore = $from.nodeBefore;
    if (!nodeBefore || !nodeBefore.isText || !nodeBefore.text) return null;
    const match = detectAtMention(nodeBefore.text);
    if (!match) return null;
    const to = $from.pos;
    const from = to - match.matchLength;
    return { query: match.query, from, to };
  };

  const emitMentionIfChanged = (st: EditorState): void => {
    if (!options.onAtMentionChange) return;
    const nextMention = computeAtMention(st);
    const same =
      lastMention === nextMention ||
      (lastMention !== null &&
        nextMention !== null &&
        lastMention.from === nextMention.from &&
        lastMention.to === nextMention.to &&
        lastMention.query === nextMention.query);
    if (same) return;
    lastMention = nextMention;
    options.onAtMentionChange(nextMention);
  };

  const computeSlashTrigger = (st: EditorState): SlashTriggerRange | null => {
    if (!st.selection.empty) return null;
    const { $from } = st.selection;
    if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null;
    const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n');
    const match = detectSlashTrigger(textBefore);
    if (!match) return null;
    const to = $from.pos;
    const from = to - match.matchLength;
    return { query: match.query, from, to };
  };

  const emitSlashIfChanged = (st: EditorState): void => {
    if (!options.onSlashCommandChange) return;
    const nextSlash = computeSlashTrigger(st);
    const same =
      lastSlash === nextSlash ||
      (lastSlash !== null &&
        nextSlash !== null &&
        lastSlash.from === nextSlash.from &&
        lastSlash.to === nextSlash.to &&
        lastSlash.query === nextSlash.query);
    if (same) return;
    lastSlash = nextSlash;
    options.onSlashCommandChange(nextSlash);
  };

  const buildPlugins = (): Plugin[] => [
    buildInputRules(schema),
    history(),
    keymap({ 'Mod-z': undo, 'Mod-y': redo, 'Shift-Mod-z': redo }),
    keymap(
      Object.fromEntries(
        Object.entries(baseKeymap).filter(([key]) => key !== 'Enter' && key !== 'Shift-Enter'),
      ) as typeof baseKeymap,
    ),
  ];

  const state = EditorState.create({
    doc: parseInlineMarkdownDoc(options.initialMarkdown, schema),
    plugins: buildPlugins(),
  });

  let { placeholder, ariaLabel } = options;
  let suggestionListId: string | undefined;
  let suggestionActiveId: string | undefined;
  const editorAttributes = () => ({
    class: 'inline-markdown-editor',
    'aria-label': ariaLabel ?? t('chat.editorMessageInput'),
    'aria-multiline': 'true',
    ...(suggestionListId && suggestionActiveId ? {
      'aria-autocomplete': 'list',
      'aria-controls': suggestionListId,
      'aria-activedescendant': suggestionActiveId,
    } : {}),
    role: 'textbox',
    'data-placeholder': placeholder,
  });
  const view = new EditorView(options.mount, {
    state,
    attributes: editorAttributes,
    decorations: ({ doc, selection }) => {
      const recognized = options.slashCommands?.();
      const decorations: Decoration[] = [];
      // 编辑器装饰随文本换行，既不进入文档，也不污染撤销栈和剪贴板。
      const suffix = options.predictionSuffix?.();
      if (suffix && !composing && selection.empty && selection.to === doc.content.size - 1) {
        decorations.push(Decoration.widget(selection.to, () => {
          const hint = document.createElement('span');
          hint.className = 'composer-prediction';
          hint.dataset.localPrediction = 'suffix';
          hint.setAttribute('aria-hidden', 'true');
          const key = document.createElement('kbd');
          key.textContent = 'Tab';
          hint.append(suffix, key);
          return hint;
        }, { key: 'completion:' + suffix, side: 1, ignoreSelection: true }));
      }
      if (!recognized?.size) return decorations.length ? DecorationSet.create(doc, decorations) : null;
      doc.descendants((node, pos, parent) => {
        if (!node.isText || !node.text || parent?.type.spec.code || node.marks.some(mark => mark.type.spec.code || mark.type.name === 'link')) return;
        for (const token of inlineSlashTokens(node.text, recognized)) {
          if (!recognized.has(token.command)) continue;
          const tone = recognized instanceof Map
            ? recognized.get(token.command) ?? resolveSlashCommandToneByName(token.command)
            : resolveSlashCommandToneByName(token.command);
          decorations.push(Decoration.inline(pos + token.from, pos + token.to, { class: slashTokenClassName(tone) }));
        }
      });
      return DecorationSet.create(doc, decorations);
    },
    nodeViews: {
      long_text_chip: (node, editorView, getPos) =>
        new LongTextChipNodeView(
          node,
          editorView,
          getPos,
          schema,
          options.onOpenLongTextPreview,
        ),
      quote_chip: (node, editorView, getPos) =>
        new QuoteChipNodeView(node, editorView, getPos),
    },
    handlePaste: (editorView, event) => {
      let files = Array.from(event.clipboardData?.files ?? []);
      if (!files.length) {
        files = Array.from(event.clipboardData?.items ?? [])
          .filter((item) => item.kind === 'file')
          .map((item) => item.getAsFile())
          .filter((file): file is File => file !== null);
      }
      if (files.length && options.onPasteFiles) {
        options.onPasteFiles(files);
        return true;
      }
      const imageFiles = files.filter(isSupportedClipboardImage);
      if (imageFiles.length > 0) {
        options.onPasteImages?.(imageFiles);
        return true;
      }

      const pastedText = event.clipboardData?.getData('text/plain') ?? '';
      if (!pastedText) {
        return false;
      }

      // UX-11 / Plan 18 #7：超过 3000 字优先交由上栏创建 TopLongTextItem 胶囊，否则退回行内原子胶囊。
      if (shouldFoldLongPaste(pastedText)) {
        if (options.onPasteLongText) {
          options.onPasteLongText(pastedText);
          return true;
        }
        const chipNode = schema.nodes.long_text_chip!.create({
          label: buildLongTextChipLabel(pastedText),
          fullText: pastedText,
          charCount: pastedText.length,
        });
        editorView.dispatch(
          closeHistory(editorView.state.tr.replaceSelectionWith(chipNode)).scrollIntoView(),
        );
        return true;
      }

      // UX-03 + UX-04：结构化 Markdown 在 ProseMirror 内单条事务就地解析插入，彻底阻断默认双份粘贴，且原生支持 Ctrl+Z。
      if (looksLikeMarkdown(pastedText)) {
        const { from, to } = editorView.state.selection;
        const tr = buildReplaceWithParsedTextTr(editorView.state, from, to, pastedText, schema);
        editorView.dispatch(tr);
        return true;
      }

      return false;
    },
    handleKeyDown: (editorView, event) => {
      if (event.key === 'Backspace' && !event.isComposing) {
        const { selection } = editorView.state;
        if (selection.empty) {
          const { $from } = selection;
          const before = $from.nodeBefore;
          if (
            before &&
            (before.type === schema.nodes.quote_chip || before.type === schema.nodes.long_text_chip)
          ) {
            const pos = $from.pos;
            editorView.dispatch(
              closeHistory(editorView.state.tr.delete(pos - before.nodeSize, pos)).scrollIntoView(),
            );
            return true;
          }
          if ($from.parent.isTextblock && !$from.parent.type.spec.code &&
              !before?.marks.some(mark => mark.type.spec.code || mark.type.name === 'link')) {
            const prefix = $from.parent.textBetween(0, $from.parentOffset, '\n', '\uFFFC');
            const suffix = prefix.endsWith(' ') ? prefix.slice(0, -1) : prefix;
            const token = inlineSlashTokens(suffix, options.slashCommands?.()).at(-1);
            if (token?.to === suffix.length && options.slashCommands?.()?.has(token.command)) {
              editorView.dispatch(closeHistory(editorView.state.tr.delete($from.start() + token.from, $from.pos)).scrollIntoView());
              return true;
            }
          }
        }
      }
      if (event.key === 'Enter') {
        if (event.shiftKey || event.isComposing) {
          return chainCommands(newlineInCode, createParagraphNear, liftEmptyBlock, splitBlock)(
            editorView.state,
            editorView.dispatch,
            editorView,
          );
        }
        if (options.onKeyDown(event)) return true;
        return chainCommands(newlineInCode, createParagraphNear, liftEmptyBlock, splitBlock)(
          editorView.state,
          editorView.dispatch,
          editorView,
        );
      }
      return options.onKeyDown(event);
    },
    dispatchTransaction(transaction) {
      const next = view.state.apply(transaction);
      view.updateState(next);
      if (!composing && (transaction.docChanged || transaction.selectionSet)) {
        emitMentionIfChanged(next);
        emitSlashIfChanged(next);
      }
      if (composing || !transaction.docChanged || transaction.getMeta('externalSync')) return;
      options.onChange(inlineMarkdownSerializer.serialize(next.doc));
    },
  });

  const onKeyDownCapture = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || event.isComposing) return;
    if (event.shiftKey) return;
    // 胶囊内按 Enter 激活其按钮，只有输入区的 Enter 才交给发送回调。
    if (event.target instanceof Element && event.target.closest('[data-quote-chip], [data-long-text-chip]')) return;
    if (options.onKeyDown(event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const hostElement = options.mount;
  hostElement.addEventListener('keydown', onKeyDownCapture, true);

  const onCompositionStart = (): void => {
    composing = true;
    options.onCompositionChange?.(true);
  };
  const resetComposition = (): void => {
    if (!composing) return;
    composing = false;
    options.onCompositionChange?.(false);
  };
  const onCompositionEnd = (): void => {
    resetComposition();
    emitMentionIfChanged(view.state);
    emitSlashIfChanged(view.state);
    options.onChange(inlineMarkdownSerializer.serialize(view.state.doc));
  };
  view.dom.addEventListener('compositionstart', onCompositionStart);
  view.dom.addEventListener('compositionend', onCompositionEnd);
  view.dom.addEventListener('blur', resetComposition);

  const unsubscribeLocale = subscribeLocale(() => view.setProps({ attributes: editorAttributes }));

  return {
    liveText: () => inlineMarkdownSerializer.serialize(view.state.doc),
    isCaretAtEnd: () => view.state.selection.empty &&
      view.state.selection.to >= view.state.doc.content.size - 1,
    getMarkdown: () => inlineMarkdownSerializer.serialize(view.state.doc),
    setMarkdown(markdown: string, setOpts?: SetMarkdownOptions): void {
      const doc = parseInlineMarkdownDoc(markdown, schema);
      if (setOpts?.resetHistory) {
        QuoteChipNodeView.dismissFor(view);
        resetComposition();
        const selection =
          doc.content.size > 0 ? Selection.atEnd(doc) : Selection.atStart(doc);
        const next = EditorState.create({
          doc,
          selection,
          plugins: buildPlugins(),
        });
        view.updateState(next);
        return;
      }
      // UX-04：同会话更新走独立历史组单条事务，保留 Ctrl+Z 撤销栈（如润色接受、语音填入均可一键撤回）。
      const tr = closeHistory(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content));
      tr.setSelection(tr.doc.content.size > 0 ? Selection.atEnd(tr.doc) : Selection.atStart(tr.doc));
      tr.setMeta('externalSync', true);
      view.dispatch(tr);
    },
    focus: () => view.focus(),
    setLabels(nextPlaceholder, nextAriaLabel, nextSuggestionListId, nextSuggestionActiveId): void {
      placeholder = nextPlaceholder;
      ariaLabel = nextAriaLabel;
      suggestionListId = nextSuggestionListId;
      suggestionActiveId = nextSuggestionActiveId;
      view.setProps({ attributes: editorAttributes });
    },
    refreshSlashTokens(): void {
      view.updateState(view.state);
    },
    destroy(): void {
      unsubscribeLocale();
      hostElement.removeEventListener('keydown', onKeyDownCapture, true);
      view.dom.removeEventListener('compositionstart', onCompositionStart);
      view.dom.removeEventListener('compositionend', onCompositionEnd);
      view.dom.removeEventListener('blur', resetComposition);
      resetComposition();
      view.destroy();
    },
    getSelectionMarkdown(): { text: string; start: number; end: number } | null {
      const { from, to } = view.state.selection;
      if (from === to) return null;
      return {
        text: view.state.doc.textBetween(from, to, '\n', (node) => {
          if (node.type.name === 'long_text_chip') return String(node.attrs.fullText ?? '');
          if (node.type.name === 'quote_chip') return String(node.attrs.excerpt ?? '');
          return '';
        }),
        start: from,
        end: to,
      };
    },
    replaceSelection(text: string, range?: { start: number; end: number }): void {
      const sel = view.state.selection;
      const docSize = view.state.doc.content.size;
      const hasExplicit =
        range !== undefined &&
        range.end > range.start &&
        range.start >= 0 &&
        range.end <= docSize;
      const from = hasExplicit ? range.start : sel.from;
      const to = hasExplicit ? range.end : sel.to;
      const tr = buildReplaceWithParsedTextTr(view.state, from, to, text, schema);
      view.dispatch(tr);
      options.onChange(inlineMarkdownSerializer.serialize(view.state.doc));
    },
    replaceRange(from: number, to: number, text: string): void {
      const docSize = view.state.doc.content.size;
      const safeFrom = Math.max(0, Math.min(docSize, from));
      const safeTo = Math.max(safeFrom, Math.min(docSize, to));
      const tr = closeHistory(view.state.tr.insertText(text, safeFrom, safeTo)).scrollIntoView();
      view.dispatch(tr);
      view.focus();
    },
    insertQuoteChip(quote): void {
      const excerpt = quote.excerpt.trim();
      if (!excerpt) return;
      const label = quote.label?.trim() || buildQuoteChipLabel(excerpt);
      const quoteNode = schema.nodes.quote_chip!.create({
        id: quote.id ?? `q_${Date.now().toString(36)}`,
        sourceMessageId: quote.sourceMessageId ?? '',
        side: quote.side ?? null,
        label,
        excerpt,
      });
      const tr = view.state.tr;
      if (quote.side) {
        const end = view.state.selection.to;
        tr.insert(end, quoteNode).setSelection(TextSelection.near(tr.doc.resolve(end + quoteNode.nodeSize)));
      } else {
        tr.replaceSelectionWith(quoteNode);
      }
      view.dispatch(closeHistory(tr).scrollIntoView());
      view.focus();
    },
  };
}
