import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ContextMenuRoot, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from '@renderer/components/ui/DropdownMenu';
import { useToast } from '@renderer/components/ui/Toast';
import { Check, Copy, FileText, TriangleAlert, WrapText } from 'lucide-react';
import type { AnnotationChipItem } from '@shared/composer-chips';
import {
  isGenuiFenceLanguage,
  normalizeGenuiTagBlocks,
} from '@shared/genui/shared/fence-language';
import { IconButton } from '@renderer/components/ui/IconButton';
import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import { GenuiBlock, canRenderGenui } from '@renderer/components/genui/GenuiBlock';
import { copyTextToClipboard, getBridgeOrNull } from '@renderer/services/host-bridge';
import {
  computeBlockKeys,
  createStreamingMarkdownParser,
  parseMarkdownBlocks,
  type ParsedFileRef,
  type InlineToken,
  type MarkdownBlock,
} from './markdown-parse';

type MarkdownCode = Extract<MarkdownBlock, { kind: 'code' }>;
type SyntaxToken = { offset: number; type: string };

const codeHighlightCache = new WeakMap<MarkdownCode, Promise<React.ReactNode>>();

function highlightCodeBlock(block: MarkdownCode): Promise<React.ReactNode> {
  const cached = codeHighlightCache.get(block);
  if (cached) return cached;
  const tokens = import('monaco-editor').then(async ({ editor, languages }) => {
    const label = block.lang.toLowerCase();
    const language = languages.getLanguages().find(({ id, aliases }) =>
      id.toLowerCase() === label || aliases?.some((alias) => alias.toLowerCase() === label));
    if (!language || language.id === 'plaintext') return null;
    // Monaco 的语言包按需初始化。先准备分词器，再对正文做一次分词。
    await editor.colorize('', language.id, {});
    return paintCode(block.code, editor.tokenize(block.code, language.id));
  }).catch(() => null);
  codeHighlightCache.set(block, tokens);
  return tokens;
}

const syntaxColors: Readonly<Record<string, string>> = {
  comment: 'var(--text-muted)',
  keyword: 'var(--ink-indigo)',
  string: 'var(--ink-pine)',
  number: 'var(--ink-amber)',
  regexp: 'var(--ink-rose)',
};

function paintCode(code: string, tokens: SyntaxToken[][]): React.ReactNode {
  return code.split('\n').map((line, index) => (
    <React.Fragment key={index}>
      {index > 0 ? '\n' : null}
      {tokens[index]?.length ? tokens[index].map(({ offset, type }, i, row) => {
        const value = line.slice(offset, row[i + 1]?.offset);
        const color = syntaxColors[type.split('.')[0]!];
        return color ? <span key={offset} style={{ color }}>{value}</span> : value;
      }) : line}
    </React.Fragment>
  ));
}

const annotationMarkClass =
  'rounded-[var(--radius-badge)] bg-[var(--annotation-soft)] px-0.5 text-inherit underline decoration-dotted decoration-[var(--annotation)] underline-offset-2';

export const CodeBlock: React.FC<{
  defaultWrap?: boolean;
  block: MarkdownCode;
  highlight?: boolean;
  content: React.ReactNode;
  ctx?: InlineRenderContext;
}> = ({ block, highlight, content, ctx, defaultWrap = false }) => {
  const { lang, code } = block;
  const [syntax, setSyntax] = useState<{ block: MarkdownCode; nodes: React.ReactNode } | null>(null);
  useEffect(() => {
    if (!highlight || !lang || !code) return;
    let active = true;
    void highlightCodeBlock(block).then((nodes) => {
      if (active && nodes) setSyntax({ block, nodes });
    });
    return () => { active = false; };
  }, [block, code, highlight, lang]);
  const [copyState, copy] = useTemporaryCopy();
  // 换行只改显示；复制永远取原始 code。
  const [wrap, setWrap] = useState(defaultWrap);
  const [quoted, setQuoted] = useState(false);
  const quoteTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (quoteTimer.current !== null) window.clearTimeout(quoteTimer.current);
    },
    [],
  );

  const handleQuote = () => {
    const event = new CustomEvent('jsll:composer-quote', {
      cancelable: true,
      detail: { sessionId: ctx?.sessionId, sourceMessageId: ctx?.messageId ?? null, excerpt: code },
    });
    if (window.dispatchEvent(event)) return;
    setQuoted(true);
    if (quoteTimer.current !== null) window.clearTimeout(quoteTimer.current);
    quoteTimer.current = window.setTimeout(() => setQuoted(false), 1600);
  };

  return (
    <div className="code-block-surface my-2.5 overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-strong)]">
      <div
        data-annotation-ignore="true"
        className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--code-block-head-bg)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
      >
        <span className="truncate font-[family-name:var(--font-mono)] text-[var(--code-block-lang-fg)]">{lang || 'text'}</span>
        <div className="flex items-center gap-1.5 shrink-0">
          {copyState === 'failed' ? (
            <span role="status" className="text-[length:var(--fs-count)] text-[var(--status-danger)]">
              {t('workbench.markdownClipboardFailed')}
            </span>
          ) : null}
          <IconButton
            label={wrap ? t('workbench.markdownDisableWrap') : t('workbench.markdownEnableWrap')}
            size="sm"
            className="w-7 h-7"
            active={wrap}
            onClick={() => setWrap((v) => !v)}
          >
            <WrapText
              className={[
                'icon-14',
                wrap ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]',
              ].join(' ')}
              aria-hidden="true"
            />
          </IconButton>
          {ctx?.sessionId && code.trim() ? (
            <IconButton label={t(quoted ? 'team.messageCodeQuoted' : 'team.quoteCode')} size="sm" className="w-7 h-7" onClick={handleQuote}>
              {quoted ? <Check className="icon-14 text-[var(--ink-pine)]" aria-hidden="true" /> : <span aria-hidden="true">@</span>}
            </IconButton>
          ) : null}
          <IconButton
            label={
              copyState === 'copied'
                ? t('workbench.markdownCodeCopied')
                : copyState === 'failed'
                  ? t('workbench.markdownCopyFailedRetry')
                  : t('workbench.markdownCopyCode')
            }
            size="sm"
            className="w-7 h-7"
            onClick={() => void copy(() => copyTextToClipboard(code))}
          >
            {copyState === 'copied' ? (
              <Check className="icon-14 text-[var(--status-success)]" aria-hidden="true" />
            ) : copyState === 'failed' ? (
              <TriangleAlert className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />
            ) : (
              <Copy className="icon-14" aria-hidden="true" />
            )}
          </IconButton>
        </div>
      </div>
      <pre
        className={[
          'm-0 p-3 thin-scrollbar text-[length:var(--fs-sm)] leading-[1.55] font-[family-name:var(--font-mono)] text-[var(--text-primary)]',
          wrap ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto',
        ].join(' ')}
      >
        <code>{highlight && syntax?.block === block ? syntax.nodes : content}</code>
      </pre>
    </div>
  );
};

function isAllowedResolvedMediaUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  return /^(jiushililu-media:\/\/|data:image\/[a-zA-Z0-9.+-]+;base64,)/u.test(url);
}

const StickerInlineView: React.FC<{ pack: string; id: string; label: string }> = ({
  pack,
  id,
  label,
}) => {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [resolvedLabel, setResolvedLabel] = useState<string>(label);

  useEffect(() => {
    let cancelled = false;
    const bridge = getBridgeOrNull();
    if (!bridge?.pluginResolveStickerMedia) {
      return;
    }
    void bridge
      .pluginResolveStickerMedia({ pluginId: 'sticker-pack', stickerId: `${pack}/${id}` })
      .then((res) => {
        if (cancelled || !res) return;
        if (isAllowedResolvedMediaUrl(res.url)) {
          setResolvedUrl(res.url);
        }
        if (typeof res.label === 'string' && res.label.trim()) {
          setResolvedLabel(res.label.trim());
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [pack, id]);

  if (resolvedUrl) {
    return (
      <img
        src={resolvedUrl}
        alt={resolvedLabel}
        title={resolvedLabel}
        className="inline-block h-16 w-16 rounded-[var(--radius-tag)] object-contain align-middle"
      />
    );
  }

  return (
    <span
      data-sticker-fallback={`${pack}/${id}`}
      data-annotation-ignore="true"
      className="inline-flex items-center gap-1 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] align-baseline"
    >
      {t('workbench.markdownSticker', { label: resolvedLabel })}
    </span>
  );
};

const WorkspaceInlineImageView: React.FC<{
  alt: string;
  src: string;
  sessionId?: string | null;
}> = ({ alt, src, sessionId }) => {
  const directAllowed = isAllowedResolvedMediaUrl(src) ? src : null;
  const [mediaUrl, setMediaUrl] = useState<string | null>(directAllowed);
  const [displayName, setDisplayName] = useState<string>(alt || src);

  useEffect(() => {
    if (directAllowed) {
      setMediaUrl(directAllowed);
      return;
    }
    setMediaUrl(null);
    if (!sessionId) return;
    let cancelled = false;
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchResolveInlineMedia) return;
    void bridge
      .workbenchResolveInlineMedia({ sessionId, path: src })
      .then((res) => {
        if (cancelled || !res) return;
        if (res.exists && isAllowedResolvedMediaUrl(res.mediaUrl)) {
          setMediaUrl(res.mediaUrl);
        }
        if (res.name) {
          setDisplayName(alt || res.name);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [directAllowed, sessionId, src, alt]);

  if (mediaUrl) {
    return (
      <span
        data-annotation-ignore="true"
        className="my-1.5 inline-flex flex-col gap-1 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1.5 max-w-full align-middle"
      >
        <img
          src={mediaUrl}
          alt={displayName}
          onError={() => setMediaUrl(null)}
          className="max-h-[260px] max-w-full rounded-[var(--radius-tag)] object-contain"
        />
        {alt ? (
          <span className="text-[length:var(--fs-count)] text-[var(--text-muted)] truncate">
            {alt}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <span
      data-annotation-ignore="true"
      className="inline-flex items-center rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]"
    >
      {t('genui.mediaImageLoadFailure')} · {alt || src}
    </span>
  );
};

interface AnnotationRenderCursor {
  offset: number;
  matchedLegacyIds: Set<string>;
}

type AnnotationClickHandler = (annotation: AnnotationChipItem, trigger: HTMLButtonElement) => void;

interface InlineRenderContext {
  messageId?: string;
  sessionId?: string | null;
  onOpenWorkspaceFile?: (filePath: string, line?: number, column?: number, endLine?: number) => void;
  onFileRefError?: (err: unknown) => void;
  annotations?: readonly AnnotationChipItem[];
  onAnnotationClick?: AnnotationClickHandler;
  cursor: AnnotationRenderCursor;
}

function renderAnnotationBadge(
  ann: AnnotationChipItem,
  key: string,
  onAnnotationClick?: AnnotationClickHandler,
): React.ReactNode {
  return (
    <button
      key={key}
      type="button"
      data-annotation-badge={ann.index}
      onClick={(e) => {
        e.stopPropagation();
        onAnnotationClick?.(ann, e.currentTarget);
      }}
      aria-haspopup={onAnnotationClick ? 'dialog' : undefined}
      aria-description={ann.comment || undefined}
      aria-label={t('workbench.markdownEditAnnotation', { index: ann.index })}
      className="inline-flex items-center justify-center align-super min-w-[15px] h-[15px] px-1 ml-0.5 rounded-full bg-[var(--annotation)] text-[var(--annotation-fg)] text-[10px] font-semibold leading-none cursor-pointer border-0 hover:bg-[var(--annotation-hover)]"
    >
      {ann.index}
    </button>
  );
}

function renderLegacyTextWithAnnotations(
  text: string,
  keyPrefix: string,
  annotations: readonly AnnotationChipItem[],
  matchedLegacyIds: Set<string>,
  onAnnotationClick?: AnnotationClickHandler,
  allowInlineBadge = true,
  trailingBadges?: React.ReactNode[],
): React.ReactNode {
  for (const ann of annotations) {
    if (matchedLegacyIds.has(ann.id)) continue;
    const excerpt = ann.excerpt.trim();
    if (!excerpt) continue;
    const idx = text.indexOf(excerpt);
    if (idx !== -1) {
      matchedLegacyIds.add(ann.id);
      const before = text.slice(0, idx);
      const after = text.slice(idx + excerpt.length);
      const beforeNode = before
        ? renderLegacyTextWithAnnotations(
            before,
            `${keyPrefix}-b`,
            annotations,
            matchedLegacyIds,
            onAnnotationClick,
            allowInlineBadge,
            trailingBadges,
          )
        : null;
      const badge = renderAnnotationBadge(ann, `${keyPrefix}-badge-${ann.id}`, onAnnotationClick);
      if (!allowInlineBadge && trailingBadges) {
        trailingBadges.push(badge);
      }
      const afterNode = after
        ? renderLegacyTextWithAnnotations(
            after,
            `${keyPrefix}-a`,
            annotations,
            matchedLegacyIds,
            onAnnotationClick,
            allowInlineBadge,
            trailingBadges,
          )
        : null;
      return (
        <>
          {beforeNode}
          <mark
            data-annotation-id={ann.id}
            className={annotationMarkClass}
          >
            {excerpt}
          </mark>
          {allowInlineBadge ? badge : null}
          {afterNode}
        </>
      );
    }
  }
  return text;
}

/**
 * 基于整条消息渲染文本流偏移的精确高亮（U04）：
 * - 有 `startOffset`/`endOffset` 的批注：按游标区间精确切分每一处重叠叶子，支持同句去重与跨 Markdown 选段，
 *   并在选中范围末尾（`endOffset`）仅输出一次编号徽章；
 * - 无偏移信息的历史批注：每条批注整消息至多匹配一次（`matchedLegacyIds`），杜绝重复字串多处亮标。
 */
function renderAnnotatedLeaf(
  rawText: string,
  keyPrefix: string,
  ctx?: InlineRenderContext,
  options?: { allowInlineBadge?: boolean },
): { node: React.ReactNode; trailingBadges: React.ReactNode[] } {
  const annotations = ctx?.annotations;
  if (!annotations?.length || !rawText) return { node: rawText, trailingBadges: [] };
  const cursor = ctx?.cursor;
  const leafStart = cursor ? cursor.offset : 0;
  const leafEnd = leafStart + rawText.length;
  if (cursor) {
    cursor.offset = leafEnd;
  }

  const allowInlineBadge = options?.allowInlineBadge !== false;
  const pinned = annotations.filter(
    (a): a is AnnotationChipItem & { startOffset: number; endOffset: number } =>
      typeof a.startOffset === 'number' &&
      typeof a.endOffset === 'number' &&
      a.endOffset > a.startOffset &&
      a.startOffset < leafEnd &&
      a.endOffset > leafStart,
  );

  if (pinned.length > 0) {
    const cutSet = new Set<number>([0, rawText.length]);
    for (const ann of pinned) {
      cutSet.add(Math.max(0, Math.min(rawText.length, ann.startOffset - leafStart)));
      cutSet.add(Math.max(0, Math.min(rawText.length, ann.endOffset - leafStart)));
    }
    const cuts = Array.from(cutSet).sort((a, b) => a - b);
    const out: React.ReactNode[] = [];
    const trailingBadges: React.ReactNode[] = [];

    for (let j = 0; j < cuts.length - 1; j += 1) {
      const segStart = cuts[j]!;
      const segEnd = cuts[j + 1]!;
      if (segEnd <= segStart) continue;
      const slice = rawText.slice(segStart, segEnd);
      const absStart = leafStart + segStart;
      const absEnd = leafStart + segEnd;
      const covering = pinned.filter((a) => a.startOffset <= absStart && a.endOffset >= absEnd);

      if (covering.length > 0) {
        const primary = covering[0]!;
        out.push(
          <mark
            key={`${keyPrefix}-m-${j}-${primary.id}`}
            data-annotation-id={primary.id}
            data-annotation-ids={
              covering.length > 1 ? covering.map((a) => a.id).join(',') : undefined
            }
            className={annotationMarkClass}
          >
            {slice}
          </mark>,
        );
      } else {
        out.push(<React.Fragment key={`${keyPrefix}-t-${j}`}>{slice}</React.Fragment>);
      }

      const endingHere = pinned
        .filter((a) => a.endOffset === absEnd)
        .sort((a, b) => a.index - b.index);
      for (const ann of endingHere) {
        const badge = renderAnnotationBadge(
          ann,
          `${keyPrefix}-b-${j}-${ann.id}`,
          ctx?.onAnnotationClick,
        );
        if (allowInlineBadge) {
          out.push(badge);
        } else {
          trailingBadges.push(badge);
        }
      }
    }

    return { node: <>{out}</>, trailingBadges };
  }

  const legacy = annotations.filter(
    (a) =>
      typeof a.startOffset !== 'number' ||
      typeof a.endOffset !== 'number' ||
      a.endOffset <= a.startOffset,
  );
  if (legacy.length === 0 || !cursor) {
    return { node: rawText, trailingBadges: [] };
  }
  const trailingBadges: React.ReactNode[] = [];
  return {
    node: renderLegacyTextWithAnnotations(
      rawText,
      keyPrefix,
      legacy,
      cursor.matchedLegacyIds,
      ctx?.onAnnotationClick,
      allowInlineBadge,
      trailingBadges,
    ),
    trailingBadges,
  };
}

type FileAction = 'absolute' | 'relative' | 'reveal' | 'external';

function FilePill({ target, label, children, ctx }: {
  target: Omit<ParsedFileRef, 'sourceKind'>;
  label: string;
  children: React.ReactNode;
  ctx: InlineRenderContext;
}) {
  const { sessionId, onOpenWorkspaceFile, onFileRefError } = ctx;
  const { filePath, line, column, endLine } = target;
  const toast = useToast();
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 3500);
    return () => clearTimeout(timer);
  }, [feedback]);

  function notify(message: string, error: boolean) {
    if (toast) toast.show({ tone: error ? 'error' : 'success', message });
    else setFeedback({ message, error });
  }

  async function run(action: FileAction) {
    setFeedback(null);
    try {
      const bridge = getBridgeOrNull();
      if (!bridge || !sessionId) throw new Error(t('workbench.hostBridgeUnavailable'));
      const input = { sessionId, targetPath: filePath };
      if (action === 'reveal') {
        if (!bridge.workbenchRevealInFolder) throw new Error(t('workbench.tabRevealFailed'));
        await bridge.workbenchRevealInFolder(input);
      } else if (action === 'external') {
        if (!bridge.workbenchOpenExternalPath) throw new Error(t('workbench.openInSystemUnavailable'));
        await bridge.workbenchOpenExternalPath(input);
      } else {
        if (!bridge.workbenchResolveFile) throw new Error(t('workbench.hostBridgeUnavailable'));
        const resolved = await bridge.workbenchResolveFile(input);
        const value = action === 'absolute' ? resolved.path : resolved.relativePath;
        if (!await copyTextToClipboard(value)) throw new Error(t('workbench.tabPathCopyFailed'));
        notify(t('workbench.tabPathCopied'), false);
      }
    } catch (err) {
      // 错误必须与成功同通道可见：外层 banner（如 setHostError）可能吞 APPROVAL_DENIED 或被工作台遮挡。
      notify(err instanceof Error ? err.message : String(err), true);
      onFileRefError?.(err);
    }
  }

  const button = (
    <button
      type="button"
      title={t('workbench.markdownOpenInWorkbench', { file: label })}
      className="inline-flex max-w-full items-center gap-1 align-baseline rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)] px-1.5 py-0 font-[family-name:var(--font-mono)] text-[0.88em] leading-[1.35] text-[var(--accent)] cursor-pointer transition-colors duration-[var(--duration-micro)] break-words"
      onClick={() => {
        if (sessionId && endLine !== undefined) onOpenWorkspaceFile?.(filePath, line, column, endLine);
        else onOpenWorkspaceFile?.(filePath, line, column);
      }}
    >
      <FileText className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{children}</span>
    </button>
  );
  if (!sessionId) return button;
  return (
    <>
      <ContextMenuRoot>
        <ContextMenuTrigger>{button}</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem title={t('workbench.tabCopyAbsolutePath')} onSelect={() => void run('absolute')} />
          <ContextMenuItem title={t('workbench.tabCopyRelativePath')} onSelect={() => void run('relative')} />
          <ContextMenuItem title={t('workbench.tabRevealInExplorer')} onSelect={() => void run('reveal')} />
          <ContextMenuItem title={t('workbench.openInSystemApp')} onSelect={() => void run('external')} />
        </ContextMenuContent>
      </ContextMenuRoot>
      {feedback && <span role={feedback.error ? 'alert' : 'status'}>{feedback.message}</span>}
    </>
  );
}

function renderFilePill(target: Omit<ParsedFileRef, 'sourceKind'>, label: string, key: string, ctx: InlineRenderContext) {
  const rendered = renderAnnotatedLeaf(label, key, ctx, { allowInlineBadge: false });
  return (
    <React.Fragment key={key}>
      <FilePill key={JSON.stringify([ctx.sessionId, target.filePath])} target={target} label={label} ctx={ctx}>
        {rendered.node}
      </FilePill>
      {rendered.trailingBadges}
    </React.Fragment>
  );
}

function renderInlineTokens(
  tokens: InlineToken[],
  keyPrefix: string,
  ctx?: InlineRenderContext,
): React.ReactNode[] {
  return tokens.map((token, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (token.kind) {
      case 'code': {
        const className = 'mx-0.5 break-words rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--code-inline-bg)] px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[0.9em] text-[var(--code-inline-fg)]';
        const ref = token.fileRef;
        if (ref && ctx?.onOpenWorkspaceFile) return renderFilePill(ref, token.text, key, ctx);
        return <code key={key} className={className}>{renderAnnotatedLeaf(token.text, key, ctx).node}</code>;
      }
      case 'strong':
        return (
          <strong key={key} className="font-semibold text-[color-mix(in_srgb,var(--accent)_40%,var(--text-primary))]">
            {token.children
              ? renderInlineTokens(token.children, key, ctx)
              : renderAnnotatedLeaf(token.text, key, ctx).node}
          </strong>
        );
      case 'em':
        return (
          <em key={key} className="italic">
            {token.children
              ? renderInlineTokens(token.children, key, ctx)
              : renderAnnotatedLeaf(token.text, key, ctx).node}
          </em>
        );
      case 'strike':
        return (
          <s key={key} className="line-through text-[var(--text-muted)]">
            {token.children
              ? renderInlineTokens(token.children, key, ctx)
              : renderAnnotatedLeaf(token.text, key, ctx).node}
          </s>
        );
      case 'link': {
        const rendered = renderAnnotatedLeaf(token.text, key, ctx, { allowInlineBadge: false });
        const openLink = (event: React.MouseEvent<HTMLAnchorElement>): void => {
          event.preventDefault();
          if (event.button !== 0 && event.button !== 1) return;
          void getBridgeOrNull()?.openExternal?.(token.href).catch(() => console.warn('无法打开外部链接'));
        };
        return (
          <React.Fragment key={key}>
            <a
              href={token.href}
              onClick={openLink}
              onAuxClick={openLink}
              target="_blank"
              rel="noreferrer noopener"
              className="text-[var(--accent)] underline underline-offset-2 break-all"
            >
              {rendered.node}
            </a>
            {rendered.trailingBadges}
          </React.Fragment>
        );
      }
      case 'sticker':
        return (
          <StickerInlineView
            key={key}
            pack={token.pack}
            id={token.id}
            label={token.label}
          />
        );
      case 'image':
        return (
          <WorkspaceInlineImageView
            key={key}
            alt={token.alt}
            src={token.src}
            sessionId={ctx?.sessionId}
          />
        );
      case 'fileRef':
        if (ctx?.onOpenWorkspaceFile) return renderFilePill(token, token.text, key, ctx);
        return (
          <React.Fragment key={key}>
            {renderAnnotatedLeaf(token.text, key, ctx).node}
          </React.Fragment>
        );
      case 'text':
      default:
        return (
          <React.Fragment key={key}>
            {renderAnnotatedLeaf(token.text, key, ctx).node}
          </React.Fragment>
        );
    }
  });
}

const HEADING_CLASS: Record<number, string> = {
  1: 'text-[length:var(--fs-lg)]',
  2: 'text-[length:var(--fs-md)]',
  3: 'text-[length:var(--fs-base)]',
  4: 'text-[length:var(--fs-base)]',
  5: 'text-[length:var(--fs-sm)]',
  6: 'text-[length:var(--fs-sm)]',
};

/**
 * 内联 token → 复制用的纯文本（表格 TSV 需要原文，不能读渲染后的节点文本）。
 * 加粗/斜体/删除线只取文字本身；行内代码与链接取可见文本；贴纸与图片退化成 alt/label。
 */
function inlineTokensToText(tokens: readonly InlineToken[]): string {
  return tokens.map((token) => {
    switch (token.kind) {
      case 'strong':
      case 'em':
      case 'strike':
        return token.children ? inlineTokensToText(token.children) : token.text;
      case 'code':
      case 'link':
      case 'fileRef':
        return token.text;
      case 'sticker':
        return token.label;
      case 'image':
        return token.alt;
      default:
        return token.text;
    }
  }).join('');
}
/**
 * Markdown 表格升级为一张真正的卡片（3.0-R2-2）。
 *
 * 为什么必须独立成组件：原实现把 `border` 铺满每个 `<th>/<td>`，读起来像 Excel 网格底稿，
 * 长表格的分组关系反而被网格线切碎。卡片化之后用「外框 + 表头微染 + 行分隔线」表达结构，
 * 再加斑马纹与行悬停，横向扫读时视线不会串行。
 *
 * 「复制表格」按钮默认静默，悬停在卡片上才浮现：表格本身是内容，复制是附带的便利动作。
 * 复制输出 TSV（制表符分隔 + 换行），可以直接粘进 Excel / Numbers / 飞书表格。
 */
const MarkdownTable: React.FC<{
  blockKey: string;
  header: readonly InlineToken[][];
  rows: ReadonlyArray<readonly InlineToken[][]>;
  ctx?: InlineRenderContext;
}> = ({ blockKey, header, rows, ctx }) => {
  const { t } = useI18n();
  const [copyState, copy] = useTemporaryCopy();

  const handleCopy = () => {
    const tsv = [header, ...rows].map((row) => row.map((cell) => {
      const value = inlineTokensToText(cell);
      return /["\t\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
    }).join('\t')).join('\n');
    void copy(() => copyTextToClipboard(tsv));
  };

  return (
    <div className="markdown-table-card group/table my-2.5 overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-strong)]">
      <div
        data-annotation-ignore="true"
        className="flex items-center justify-end gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--table-head-bg)] px-2 py-1"
      >

        <button
          type="button"
          title={t('workbench.markdownTableTsvHint')}
          onClick={handleCopy}
          className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-tag)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-secondary)] opacity-0 transition-opacity duration-[var(--duration-micro)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 group-hover/table:opacity-100"
        >
          {copyState === 'copied' ? (
            <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
          ) : copyState === 'failed' ? (
            <TriangleAlert className="icon-12 text-[var(--status-danger)]" aria-hidden="true" />
          ) : (
            <Copy className="icon-12" aria-hidden="true" />
          )}
          {t('workbench.markdownCopyTable')}
        </button>
        <span
          role="status"
          className={
            copyState === 'idle'
              ? 'sr-only'
              : copyState === 'failed'
                ? 'text-[length:var(--fs-count)] text-[var(--status-danger)]'
                : 'text-[length:var(--fs-count)] text-[var(--text-secondary)]'
          }
        >
          {copyState === 'copied' ? t('workbench.markdownTableCopied') : copyState === 'failed' ? t('workbench.markdownTableCopyFailed') : ''}
        </span>
      </div>
      <div className="overflow-x-auto thin-scrollbar">
        <table className="w-full border-collapse text-[length:var(--fs-sm)]">
          <thead>
            <tr className="bg-[var(--table-head-bg)]">
              {header.map((cell, cellIndex) => (
                <th
                  key={`${blockKey}-h-${cellIndex}`}
                  scope="col"
                  className="border-b border-[var(--border-strong)] px-3 py-2 text-left align-top font-semibold text-[var(--text-primary)]"
                >
                  {renderInlineTokens(cell, `${blockKey}-h-${cellIndex}`, ctx)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr
                key={`${blockKey}-r-${rowIndex}`}
                className={rowIndex % 2 === 1 ? 'md-table-row is-odd' : 'md-table-row'}
              >
                {row.map((cell, cellIndex) => (
                  <td
                    key={`${blockKey}-r-${rowIndex}-c-${cellIndex}`}
                    className={[
                      'border-t border-[var(--border-hairline)] px-3 py-2 align-top text-[var(--text-primary)]',
                      cellIndex === 0 ? 'font-medium' : '',
                    ].join(' ')}
                  >
                    {renderInlineTokens(cell, `${blockKey}-r-${rowIndex}-c-${cellIndex}`, ctx)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export { computeBlockKeys };

function renderBlock(
  block: MarkdownBlock,
  key: string,
  ctx?: InlineRenderContext,
  highlightCode = false,
): React.ReactNode {
  switch (block.kind) {
    case 'code':
      return <CodeBlock key={key} block={block} highlight={highlightCode}
        content={renderAnnotatedLeaf(block.code, `${key}-code`, ctx).node} ctx={ctx} />;
    case 'heading': {
      const Tag = (`h${Math.min(4, block.level)}`) as 'h2' | 'h3' | 'h4';
      return (
        <Tag
          key={key}
          className={[
            'm-0 font-semibold tracking-[0.005em] text-[var(--text-primary)]',
            HEADING_CLASS[block.level] ?? 'text-[length:var(--fs-base)]',
            // 大标题靠更重的字与更大的上间距拉开层次，不靠色块或下划线。
            block.level <= 2 ? 'font-bold' : '',
            block.level === 1 ? 'pt-3' : block.level === 2 ? 'pt-2.5' : 'pt-2',
          ].join(' ')}
        >
          {renderInlineTokens(block.tokens, key, ctx)}
        </Tag>
      );
    }
    case 'paragraph':
      return (
        <p key={key} className="m-0 whitespace-pre-wrap">
          {renderInlineTokens(block.tokens, key, ctx)}
        </p>
      );
    case 'list':
      return block.ordered ? (
        <ol key={key} start={block.start} className="m-0 list-decimal space-y-1 pl-5 marker:font-semibold marker:text-[var(--list-marker)]">
          {block.items.map((item, itemIndex) => (
            <li key={`${key}-i-${itemIndex}`} style={{ marginLeft: `${item.depth * 12}px` }}>
              {renderInlineTokens(item.tokens, `${key}-i-${itemIndex}`, ctx)}
            </li>
          ))}
        </ol>
      ) : (
        <ul key={key} className="m-0 list-disc space-y-1 pl-5 marker:text-[var(--list-marker)]">
          {block.items.map((item, itemIndex) => (
            <li key={`${key}-i-${itemIndex}`} style={{ marginLeft: `${item.depth * 12}px` }}>
              {renderInlineTokens(item.tokens, `${key}-i-${itemIndex}`, ctx)}
            </li>
          ))}
        </ul>
      );
    case 'quote':
      return (
        <blockquote
          key={key}
          // 引用要一眼认出「这是别人的话」：彩色左杠 + 极浅同色底，正文降一档但不发灰。
          className="m-0 space-y-1 rounded-r-[var(--radius-tag)] border-l-2 border-[var(--quote-rule)] bg-[var(--quote-bg)] py-1.5 pl-3 pr-2 text-[var(--text-secondary)]"
        >
          {block.lines.map((line, lineIndex) => (
            <p key={`${key}-l-${lineIndex}`} className="m-0 whitespace-pre-wrap">
              {renderInlineTokens(line, `${key}-l-${lineIndex}`, ctx)}
            </p>
          ))}
        </blockquote>
      );
    case 'rule':
      return <hr key={key} className="my-2 border-0 border-t border-[var(--border-hairline)]" />;
    case 'table':
      return (
        <MarkdownTable
          key={key}
          blockKey={key}
          header={block.header}
          rows={block.rows}
          ctx={ctx}
        />
      );
    default:
      return null;
  }
}

export interface GenuiRenderOptions {
  /** 回合是否结束（流式期间仅渲染已闭合前缀，不做 tier-2 补全）。 */
  settled: boolean;
  messageId?: string;
  onAction?: (action: string, payload: Record<string, unknown>) => void;
}

export interface SafeTextRendererProps {
  streamFadeActive?: boolean;
  artifactGlow?: boolean;
  text: string;
  className?: string;
  /** 纯文本按原样换行呈现（用于 reasoning 这类不该当 Markdown 的内容）。 */
  plainPreWrap?: boolean;
  /** 仅助手正文传入：启用 dsh-ui 围栏原生渲染；用户消息/reasoning 不传。 */
  genui?: GenuiRenderOptions;
  /** 会话 id（用于解析工作区内联图片媒体地址）。 */
  sessionId?: string | null;
  /** 点击 `file:line` 工作区引用时的回调。 */
  onOpenWorkspaceFile?: (filePath: string, line?: number, column?: number, endLine?: number) => void;
  onFileRefError?: (err: unknown) => void;
  /** 当前消息关联的编号批注（用于语义标注高亮 + 上标编号）。 */
  annotations?: readonly AnnotationChipItem[];
  /** 点击批注编号徽章时触发。 */
  onAnnotationClick?: AnnotationClickHandler;
}

// 已闭合块复用解析结果。尾块沿用同一组件类型，闭合后仍保留原有交互状态。
const FrozenMarkdownBlock = React.memo(function FrozenMarkdownBlock({ block, blockKey, ctx, fenceIndex, settled, onAction, highlightCode }: {
  block: MarkdownBlock;
  blockKey: string;
  ctx: InlineRenderContext;
  fenceIndex: number;
  highlightCode: boolean;
  settled?: boolean;
  onAction?: NonNullable<SafeTextRendererProps['genui']>['onAction'];
}) {
  useI18n();
  if (fenceIndex >= 0 && block.kind === 'code' && ctx.messageId && settled !== undefined) {
    const renderable = canRenderGenui(block.code, settled);
    return (
      <div data-annotation-ignore="true" data-genui-ready={settled && renderable || undefined}>
        {renderable ? (
          <GenuiBlock raw={block.code} settled={settled} messageId={ctx.messageId} fenceIndex={fenceIndex} onAction={onAction} />
        ) : (
          <p className="rounded-[var(--radius-panel)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {t(settled ? 'team.genuiUnavailable' : 'genui.panelGenerating')}
          </p>
        )}
      </div>
    );
  }
  return <>{renderBlock(block, blockKey, ctx, highlightCode)}</>;
});

export const SafeTextRenderer = React.memo(function SafeTextRenderer({
  text,
  className = '',
  plainPreWrap = false,
  streamFadeActive = false,
  artifactGlow = false,
  genui,
  sessionId,
  onOpenWorkspaceFile,
  onFileRefError,
  annotations,
  onAnnotationClick,
}: SafeTextRendererProps) {
  useI18n();

  // 增量解析器按组件实例持有：已闭合前缀跨帧复用，不随父级重渲染重建。
  const [parser] = useState(createStreamingMarkdownParser);
  // 追加期间内容指纹不断变化。流式实例沿用块位置，收尾时也不重挂已闭合块。
  const [streamingKeys] = useState(streamFadeActive || genui?.settled === false);
  const genuiEnabled = Boolean(genui);
  const hasAnnotations = Boolean(annotations && annotations.length > 0);

  /**
   * 解析（3.0-DIV-3）：流式增量——已闭合前缀只解析一次，每帧只重解析末尾活跃块。
   *
   * 有批注时不能冻结前缀：批注高亮依赖逐块推进的绝对偏移游标，跳过已闭合块会让尾部偏移错位。
   * **不做任何人为吐字延迟**：帧到即解析即渲染，不引入打字机缓冲。
   */
  const parsed = useMemo(() => {
    if (plainPreWrap) return { blocks: [], keys: [], closedCount: 0 };
    const normalizeTags = genuiEnabled && text.includes('<dsh-ui');
    const source = normalizeTags ? normalizeGenuiTagBlocks(text.replace(/\r\n/g, '\n')) : text;
    if (hasAnnotations) {
      const blocks = parseMarkdownBlocks(source);
      return { blocks, keys: computeBlockKeys(blocks), closedCount: 0 };
    }
    // 标签闭合后会改写为围栏。只冻结标签之前的块，避免闭合时丢掉整条前缀缓存。
    const openTag = normalizeTags ? /^[ \t]*<dsh-ui>[ \t]*$/im.exec(source) : null;
    return parser.parse(source, openTag?.index);
  }, [text, genuiEnabled, hasAnnotations, plainPreWrap, parser]);

  // ctx 必须引用稳定，否则 FrozenMarkdownBlock 的 memo 每帧都会被击穿。
  const inlineCtx = useMemo<InlineRenderContext>(
    () => ({
      messageId: genui?.messageId,
      sessionId,
      onOpenWorkspaceFile,
      onFileRefError,
      annotations,
      onAnnotationClick,
      cursor: { offset: 0, matchedLegacyIds: new Set<string>() },
    }),
    [genui?.messageId, sessionId, onOpenWorkspaceFile, onFileRefError, annotations, onAnnotationClick],
  );

  // 围栏序号：同一消息里多个 dsh-ui 围栏需要各自稳定的发布源身份（面板停靠用）。
  const genuiFenceIndexes = useMemo(() => {
    const out: number[] = [];
    let fenceIndex = -1;
    for (const block of parsed.blocks) {
      if (block.kind === 'code' && genuiEnabled && isGenuiFenceLanguage(block.lang)) {
        fenceIndex += 1;
        out.push(fenceIndex);
      } else {
        out.push(-1);
      }
    }
    return out;
  }, [parsed.blocks, genuiEnabled]);

  if (!text) return null;

  if (plainPreWrap) {
    return (
      <div className={['select-text whitespace-pre-wrap break-words', className].join(' ')}>
        {text}
      </div>
    );
  }

  const { blocks, keys: blockKeys, closedCount } = parsed;
  const ctx = hasAnnotations
    ? { ...inlineCtx, cursor: { offset: 0, matchedLegacyIds: new Set<string>() } }
    : inlineCtx;

  const fade = streamFadeActive && !hasAnnotations && blocks.length > closedCount;
  return (
    <div className={['select-text space-y-3 break-words leading-[1.7]', className,
      fade && 'output-stream-fade', artifactGlow && 'output-genui-ready'].filter(Boolean).join(' ')}>
      {blocks.map((block, blockIndex) => {
        const key = streamingKeys ? 'stream-' + blockIndex : blockKeys[blockIndex]!;
        const fenceIndex = genuiFenceIndexes[blockIndex]!;
        if (hasAnnotations && fenceIndex < 0) return renderBlock(block, key, ctx);
        return <FrozenMarkdownBlock key={key} block={block} blockKey={key} ctx={ctx} fenceIndex={fenceIndex}
          highlightCode={fenceIndex < 0 && block.kind === 'code' && (blockIndex < closedCount || genui?.settled !== false)}
          settled={fenceIndex >= 0 ? genui?.settled : undefined}
          onAction={fenceIndex >= 0 ? genui?.onAction : undefined} />;
      })}
    </div>
  );
}, (prev, next) =>
  prev.streamFadeActive === next.streamFadeActive && prev.artifactGlow === next.artifactGlow &&
  prev.text === next.text && prev.className === next.className && prev.plainPreWrap === next.plainPreWrap &&
  prev.onFileRefError === next.onFileRefError &&
  prev.sessionId === next.sessionId && prev.onOpenWorkspaceFile === next.onOpenWorkspaceFile &&
  prev.annotations === next.annotations && prev.onAnnotationClick === next.onAnnotationClick &&
  prev.genui?.messageId === next.genui?.messageId && prev.genui?.settled === next.genui?.settled &&
  prev.genui?.onAction === next.genui?.onAction,
);
