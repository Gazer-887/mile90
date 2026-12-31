import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, FileCode2, Loader2 } from 'lucide-react';
import * as MilkdownCore from '@milkdown/core';
import type * as MilkdownCommonmark from '@milkdown/preset-commonmark';
import type * as MilkdownGfm from '@milkdown/preset-gfm';
import type * as MilkdownHistory from '@milkdown/plugin-history';
import type * as MilkdownListener from '@milkdown/plugin-listener';
import type { Node as ProseMirrorNode, Slice as ProseMirrorSlice } from 'prosemirror-model';
import { Plugin } from 'prosemirror-state';
import { MARKDOWN_IMAGE_EXTENSIONS, MAX_MARKDOWN_IMAGE_BYTES, type WorkbenchPasteMarkdownImageInput } from '@shared/contracts/workbench';
import { useI18n } from '@renderer/i18n';
import { SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { Button } from '@renderer/components/ui/Button';
import './milkdown-editor.css';

/** 超过 200 KB 的 Markdown 自动降级为只读预览，避免 ProseMirror/remark 序列化卡顿。 */
export const MAX_RICH_MARKDOWN_BYTES = 200 * 1024;

export type RichMarkdownDowngradeReason = 'too_large' | 'raw_html';

export interface ExtractedMarkdownDocument {
  /** 文件头部 UTF-8 BOM（若存在，原样保留）。 */
  bom: string;
  /** 文件头部 YAML frontmatter 原文（LF 归一后，含末尾换行；无则为空串）。 */
  frontmatter: string;
  /** 原文件行尾风格（只要原文出现 CRLF 即保持 CRLF）。 */
  eol: '\r\n' | '\n';
  /** 剥离 frontmatter 并转为 LF 后的正文，交由 Milkdown 往返编辑。 */
  body: string;
}

const FRONTMATTER_RE = /^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/;

const markdownParser = MilkdownCore.remarkCtx.create(new Map()).get();

function containsBlockHtml(node: { type: string; children?: readonly { type: string }[] }): boolean {
  // HTML 块只会出现在块容器里。段落内的行内 HTML 和代码节点无需降级。
  if (!['root', 'blockquote', 'list', 'listItem'].includes(node.type)) return false;
  return node.children?.some((child) => child.type === 'html' || containsBlockHtml(child)) ?? false;
}

/** 剥离并暂存顶部 YAML frontmatter 与原文件 CRLF/LF 行尾风格（护栏 1）。 */
export function extractMarkdownDocument(raw: string): ExtractedMarkdownDocument {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const withoutBom = bom ? raw.slice(1) : raw;
  const eol: '\r\n' | '\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n';
  const normalized = withoutBom.replace(/\r\n/g, '\n');
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { bom, frontmatter: '', eol, body: normalized };
  }
  const frontmatter = match[0];
  const body = normalized.slice(frontmatter.length);
  return { bom, frontmatter, eol, body };
}

/** 将 Milkdown 序列化后的 LF 正文无损拼回原 YAML frontmatter、行尾风格与 BOM。 */
export function reassembleMarkdownDocument(
  meta: Pick<ExtractedMarkdownDocument, 'bom' | 'frontmatter' | 'eol'>,
  nextBody: string,
): string {
  const bodyLf = nextBody.replace(/\r\n/g, '\n');
  let combined: string;
  if (!meta.frontmatter) {
    combined = bodyLf;
  } else if (meta.frontmatter.endsWith('\n') || bodyLf.length === 0) {
    combined = `${meta.frontmatter}${bodyLf}`;
  } else {
    combined = `${meta.frontmatter}\n${bodyLf}`;
  }
  const withEol = meta.eol === '\r\n' ? combined.replace(/\n/g, '\r\n') : combined;
  return `${meta.bom}${withEol}`;
}

/** 判断 Markdown 文档是否应自动降级为只读预览（护栏 3：>200KB 或含块级原生 HTML）。 */
export function detectRichMarkdownDowngradeReason(raw: string): RichMarkdownDowngradeReason | null {
  const bytes = new TextEncoder().encode(raw).byteLength;
  if (bytes > MAX_RICH_MARKDOWN_BYTES) return 'too_large';
  const { body } = extractMarkdownDocument(raw);
  if (body.includes('<') && containsBlockHtml(markdownParser.parse(body))) return 'raw_html';
  return null;
}

type MilkdownRuntime = {
  commonmark: typeof MilkdownCommonmark.commonmark;
  gfm: typeof MilkdownGfm.gfm;
  history: typeof MilkdownHistory.history;
  listener: typeof MilkdownListener.listener;
  listenerCtx: typeof MilkdownListener.listenerCtx;
  listenerConfigCtx: typeof MilkdownListener.listenerConfigCtx;
  Slice: typeof ProseMirrorSlice;
};

let milkdownRuntimePromise: Promise<MilkdownRuntime> | null = null;

function loadMilkdownRuntime(): Promise<MilkdownRuntime> {
  if (!milkdownRuntimePromise) {
    milkdownRuntimePromise = Promise.all([
      import('@milkdown/preset-commonmark'),
      import('@milkdown/preset-gfm'),
      import('@milkdown/plugin-history'),
      import('@milkdown/plugin-listener'),
      import('prosemirror-model'),
    ]).then(([cm, gfmMod, histMod, listenerMod, pmModel]) => ({
      commonmark: cm.commonmark,
      gfm: gfmMod.gfm,
      history: histMod.history,
      listener: listenerMod.listener,
      listenerCtx: listenerMod.listenerCtx,
      listenerConfigCtx: listenerMod.listenerConfigCtx,
      Slice: pmModel.Slice,
    }));
  }
  return milkdownRuntimePromise;
}

type OutlineHeading = { position: number; level: number; title: string };

export function markdownOutline(doc: ProseMirrorNode): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  doc.descendants((node, position) => {
    if (node.type.name !== 'heading') return;
    const level = Number(node.attrs.level);
    const title = node.textContent.trim();
    if (level >= 1 && level <= 3 && title) headings.push({ position, level, title });
  });
  return headings;
}

type MarkdownImage = Pick<WorkbenchPasteMarkdownImageInput, 'mimeType' | 'bytes'>;

export interface MilkdownMarkdownEditorProps {
  onPasteImage?: (input: MarkdownImage) => Promise<string>;
  resolveImage?: (relative: string) => Promise<string | null>;
  /** 当前打开文件路径：切换文件时重建编辑实例以隔离撤销栈与 frontmatter 元数据。 */
  filePath: string;
  /** 完整原文（含 YAML frontmatter 与原行尾）。 */
  value: string;
  /** 仅当外部（Monaco 分栏输入 / 重新载入磁盘）修改了文本时递增，避免回环覆盖光标。 */
  externalSyncVersion: number;
  /** 只读态（例如改名冲突旧副本）。 */
  readOnly?: boolean;
  /** 富文本修改后回调完整 Markdown（已无损拼回 frontmatter 与原 CRLF/LF）。 */
  onChange: (nextFullMarkdown: string) => void;
  /** Ctrl+S / Cmd+S 保存。 */
  onSave?: () => void;
  /** 降级只读预览时的一键切源码按钮。 */
  onSwitchToSource: () => void;
}

/**
 * 纯 MIT 轻量 Milkdown 所见即所得 Markdown 编辑器（3.0-R8-2）。
 *
 * 4 道防损坏护栏：
 * 1. YAML frontmatter 与 CRLF/LF 剥离暂存、写回原样拼回；
 * 2. 以 Monaco buffer 为唯一脏状态真源，通过 externalSyncVersion + suppressListenerRef 防双向回环；
 * 3. >200KB 或含块级原生 HTML 自动降级为只读 SafeTextRenderer + 一键切源码编辑；
 * 4. 按需懒加载纯 MIT 5 包（不含 crepe / plugin-diagram），样式严格映射花信令牌。
 */
export const MilkdownMarkdownEditor: React.FC<MilkdownMarkdownEditorProps> = ({
  filePath,
  onPasteImage,
  resolveImage,
  value,
  externalSyncVersion,
  readOnly = false,
  onChange,
  onSave,
  onSwitchToSource,
}) => {
  const { t } = useI18n();
  const downgradeReason = useMemo(() => detectRichMarkdownDowngradeReason(value), [value]);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MilkdownCore.Editor | null>(null);
  const runtimeRef = useRef<MilkdownRuntime | null>(null);
  const suppressListenerRef = useRef(false);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const readOnlyRef = useRef(readOnly);
  const latestPropValueRef = useRef(value);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  readOnlyRef.current = readOnly;
  latestPropValueRef.current = value;

  const metaRef = useRef<Pick<ExtractedMarkdownDocument, 'bom' | 'frontmatter' | 'eol'>>({
    bom: '',
    frontmatter: '',
    eol: '\n',
  });
  const lastValueRef = useRef(value);
  const [loading, setLoading] = useState(downgradeReason === null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  const [imageNotice, setImageNotice] = useState<'invalid' | 'failed' | 'readOnly' | null>(null);
  const imageHandlers = useRef({ onPasteImage, resolveImage });
  imageHandlers.current = { onPasteImage, resolveImage };

  const syncFromModel = useCallback((editor: MilkdownCore.Editor, rt: MilkdownRuntime, raw: string) => {
    if (raw === lastValueRef.current) return;
    const extracted = extractMarkdownDocument(raw);
    suppressListenerRef.current = true;
    try {
      editor.action((ctx) => {
        const view = ctx.get(MilkdownCore.editorViewCtx);
        const { doc, source } = ctx.get(MilkdownCore.sourceParserCtx)(extracted.body);
        const { state } = view;
        view.dispatch(
          state.tr.replace(0, state.doc.content.size, new rt.Slice(doc.content, 0, 0))
            .setMeta(MilkdownCore.markdownSourceKey, { source })
            .setMeta('addToHistory', false),
        );
      });
      metaRef.current = extracted;
      lastValueRef.current = raw;
    } finally {
      suppressListenerRef.current = false;
    }
  }, []);

  // 创建并绑定 Milkdown 实例（仅在切换文件或解除降级时重建）。
  useLayoutEffect(() => {
    if (downgradeReason !== null) {
      setLoading(false);
      return;
    }
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    setLoading(true);
    setLoadFailed(false);
    setHeadings([]);
    setImageNotice(null);
    const pendingPastes = new Set<{ position: number }>();
    let pasteQueue = Promise.resolve();

    void loadMilkdownRuntime()
      .then(async (rt) => {
        if (disposed) return;
        const initialRaw = latestPropValueRef.current;
        const extracted = extractMarkdownDocument(initialRaw);
        metaRef.current = extracted;
        lastValueRef.current = initialRaw;
        runtimeRef.current = rt;
        host.innerHTML = '';
        const editor = await MilkdownCore.Editor.make()
          .config((ctx) => {
            ctx.set(MilkdownCore.rootCtx, host);
            ctx.update(MilkdownCore.prosePluginsCtx, plugins => [...plugins, new Plugin({
              state: {
                init: () => null,
                apply(tr) {
                  if (tr.docChanged) {
                    for (const paste of pendingPastes) paste.position = tr.mapping.map(paste.position);
                  }
                  return null;
                },
              },
              view(view) {
                setHeadings(markdownOutline(view.state.doc));
                return {
                  update(current, previous) {
                    if (current.state.doc !== previous.doc) setHeadings(markdownOutline(current.state.doc));
                  },
                };
              },
            })]);
            ctx.set(MilkdownCore.defaultValueCtx, extracted.body);
            ctx.set(MilkdownCore.preserveSourceCtx, true);
            // 文档事务完成时同步写回，保存和切文件可以立即读取最新内容。
            ctx.set(rt.listenerConfigCtx, { debounce: 0 });
            ctx.update(MilkdownCore.editorViewOptionsCtx, (prev) => ({
              ...prev,
              editable: () => !readOnlyRef.current,
              attributes: {
                ...(typeof prev.attributes === 'object' && prev.attributes ? prev.attributes : {}),
                role: 'textbox',
                'aria-multiline': 'true',
                'aria-label': t('workbench.markdownRichEditor'),
              },
              nodeViews: {
                ...prev.nodeViews,
                image: (node) => {
                  const img = document.createElement('img');
                  const { src, alt, title } = node.attrs as Record<string, string>;
                  img.alt = alt;
                  img.title = title;
                  if (/^\.assets\/\d+-[a-f0-9]{8}(?:-[a-f0-9]{8})?\.(?:png|jpg|gif|webp)$/.test(src) && imageHandlers.current.resolveImage) {
                    void imageHandlers.current.resolveImage(src).then(url => {
                      if (url) img.src = url;
                    }).catch(() => undefined);
                  } else {
                    img.setAttribute('src', src);
                  }
                  return { dom: img, ignoreMutation: () => true };
                },
              },
              handleDOMEvents: {
                ...(prev.handleDOMEvents ?? {}),
                paste: (view, event) => {
                  const image = Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/'));
                  if (!image) return prev.handleDOMEvents?.paste?.(view, event) ?? false;
                  event.preventDefault();
                  if (readOnlyRef.current) {
                    setImageNotice('readOnly');
                    return true;
                  }
                  const save = imageHandlers.current.onPasteImage;
                  if (!save || !Object.hasOwn(MARKDOWN_IMAGE_EXTENSIONS, image.type) ||
                      image.size === 0 || image.size > MAX_MARKDOWN_IMAGE_BYTES) {
                    setImageNotice('invalid');
                    return true;
                  }
                  const paste = { position: view.state.selection.from };
                  pendingPastes.add(paste);
                  pasteQueue = pasteQueue
                    .then(async () => {
                      if (disposed || readOnlyRef.current) return;
                      setImageNotice(null);
                      const buffer = await image.arrayBuffer();
                      if (disposed || readOnlyRef.current) return;
                      const relative = await save({
                        mimeType: image.type as MarkdownImage['mimeType'],
                        bytes: new Uint8Array(buffer),
                      });
                      if (disposed) return;
                      if (readOnlyRef.current) {
                        setImageNotice('readOnly');
                        return;
                      }
                      const state = view.state;
                      const node = state.schema.nodes.image.create({ src: relative, alt: '', title: '' });
                      view.dispatch(state.tr.replaceRangeWith(paste.position, paste.position, node));
                    })
                    .catch(() => { if (!disposed) setImageNotice('failed'); })
                    .finally(() => { pendingPastes.delete(paste); });
                  return true;
                },
                mousedown: (view, event) => {
                  if (readOnlyRef.current) return false;
                  const target = event.target as HTMLElement | null;
                  const taskLi = target?.closest?.('li[data-item-type="task"]') as HTMLElement | null;
                  if (!taskLi) return false;
                  const rect = taskLi.getBoundingClientRect();
                  // 仅点击左侧勾选框热区（约 24px）时切换任务状态，正文点击照常落光标编辑。
                  if (event.clientX - rect.left > 24) return false;
                  const pos = view.posAtDOM(taskLi, 0);
                  const $pos = view.state.doc.resolve(pos);
                  for (let depth = $pos.depth; depth >= 0; depth -= 1) {
                    const node = $pos.node(depth);
                    if (node.attrs && typeof node.attrs.checked === 'boolean') {
                      event.preventDefault();
                      const nodePos = $pos.before(depth);
                      view.dispatch(
                        view.state.tr.setNodeMarkup(nodePos, undefined, {
                          ...node.attrs,
                          checked: !node.attrs.checked,
                        }),
                      );
                      view.focus();
                      return true;
                    }
                  }
                  return false;
                },
              },
            }));
            const l = ctx.get(rt.listenerCtx);
            l.markdownUpdated((_ctx, markdown, prevMarkdown) => {
              if (disposed || suppressListenerRef.current || readOnlyRef.current || markdown === prevMarkdown) return;
              const nextFull = reassembleMarkdownDocument(metaRef.current, markdown);
              if (nextFull === lastValueRef.current) return;
              lastValueRef.current = nextFull;
              onChangeRef.current(nextFull);
            });
          })
          .use(rt.commonmark)
          .use(rt.gfm)
          .use(rt.history)
          .use(rt.listener)
          .create();

        if (disposed) {
          void editor.destroy();
          return;
        }
        editorRef.current = editor;
        syncFromModel(editor, rt, latestPropValueRef.current);
        setLoading(false);
      })
      .catch(() => {
        if (!disposed) {
          setLoadFailed(true);
          setLoading(false);
        }
      });

    return () => {
      disposed = true;
      const current = editorRef.current;
      editorRef.current = null;
      if (current) {
        void current.destroy();
      }
    };
  }, [filePath, downgradeReason, syncFromModel]);

  // 响应只读状态切换。
  useEffect(() => {
    const editor = editorRef.current;
    const rt = runtimeRef.current;
    if (!editor || !rt) return;
    try {
      editor.action((ctx) => {
        const view = ctx.get(MilkdownCore.editorViewCtx);
        view.setProps({ editable: () => !readOnly });
      });
    } catch {
      // 编辑器正在销毁时忽略。
    }
  }, [readOnly]);

  // 外部（Monaco 分栏编辑 / 重新载入磁盘）驱动的内容同步：静默更新文档，绝不回声触发 onChange。
  useLayoutEffect(() => {
    if (downgradeReason !== null) return;
    const editor = editorRef.current;
    const rt = runtimeRef.current;
    if (editor && rt) syncFromModel(editor, rt, value);
  }, [externalSyncVersion, value, downgradeReason, syncFromModel]);

  if (downgradeReason !== null || loadFailed) {
    const bannerText =
      downgradeReason === 'too_large'
        ? t('workbench.markdownRichDowngradeLarge')
        : t('workbench.markdownRichDowngradeHtml');
    return (
      <div className="h-full flex flex-col min-h-0" data-testid="milkdown-downgrade-view" data-downgrade-reason={downgradeReason ?? 'load_failed'}>
        {downgradeReason !== null ? (
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <AlertTriangle className="icon-14 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
              <span className="truncate">{bannerText}</span>
            </span>
            <Button
              size="sm"
              variant="secondary"
              data-testid="milkdown-switch-source"
              leftIcon={<FileCode2 className="icon-14" aria-hidden="true" />}
              onClick={onSwitchToSource}
            >
              {t('workbench.markdownRichSwitchSource')}
            </Button>
          </div>
        ) : null}
        <div className="flex-1 min-h-0 overflow-y-auto thin-scrollbar p-4 bg-[var(--bg-island)] text-[length:var(--fs-sm)] leading-[1.65] text-[var(--text-primary)]">
          {value.trim().length > 0 ? (
            <SafeTextRenderer text={value} />
          ) : (
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('workbench.previewEmpty')}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="milkdown-workspace relative h-full w-full min-h-0 bg-[var(--bg-island)]"
      data-testid="milkdown-rich-editor"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          onSaveRef.current?.();
        }
      }}
    >
      {headings.length > 0 ? (
        <details className="milkdown-outline">
          <summary>{t('workbench.markdownOutline')}</summary>
          <nav aria-label={t('workbench.markdownOutline')} className="thin-scrollbar">
            {headings.map(({ position, level, title }) => (
              <button key={position} type="button" data-heading-level={level} title={title}
                onClick={() => editorRef.current?.action(ctx => {
                  const view = ctx.get(MilkdownCore.editorViewCtx);
                  const target = view.nodeDOM(position);
                  if (target instanceof HTMLElement) {
                    target.scrollIntoView({
                      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
                      block: 'start',
                    });
                  }
                })}>
                {title}
              </button>
            ))}
          </nav>
        </details>
      ) : null}
      {imageNotice ? (
        <p role="alert" className="m-0 px-4 py-1 text-[length:var(--fs-xs)] text-[var(--status-warning)]">
          {t(imageNotice === 'invalid' ? 'workbench.markdownImageInvalid'
            : imageNotice === 'readOnly' ? 'workbench.markdownImageReadOnly' : 'workbench.markdownImageFailed')}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar p-4">
        {loading ? (
          <div className="flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <Loader2 className="icon-14 motion-safe:animate-spin" aria-hidden="true" />
            <span>{t('workbench.markdownRichLoading')}</span>
          </div>
        ) : null}
        <div ref={hostRef} className="jsll-milkdown-root min-h-full" />
      </div>
    </div>
  );
};
