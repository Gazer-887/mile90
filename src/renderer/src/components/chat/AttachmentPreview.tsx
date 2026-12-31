import { useI18n } from '@renderer/i18n';
import { translate } from '@shared/i18n';
import React, { useEffect, useRef, useState } from 'react';
import { Dialog } from 'radix-ui';
import { Archive, ExternalLink, FileCode2, FileText, FolderTree, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { WorkbenchOfficePreviewResult } from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { formatBytes } from '@renderer/utils/format';

/**
 * 附件预览浮层（2026-11-19 抽取为共享组件）。
 *
 * 为什么要抽：输入台的图片放大层原本是 `ComposerAttachments` 的私有 state，
 * 导致会话正文里的附件缩略图点不动（两处各写一套才需要复制）。现在统一一份，
 * 输入台与会话正文共用，行为一致。
 *
 * 口径（Design.md §5 模态要求）：
 * - Portal 到 body：输入台容器带 `container-type: inline-size`（layout containment），
 *   会把 position:fixed 的后代困在容器矩形里，必须外移；
 * - Esc 关闭；点遮罩关闭、点内容不关闭（用户正在细看）；
 * - 打开时焦点进关闭键，关闭后回到触发元素。
 */
export type AttachmentPreviewTierKind =
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'
  | 'text'
  | 'archive'
  | 'binary';

const ARCHIVE_EXT_RE = /\.(zip|tar|tgz|gz|bz2|xz|7z|rar)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i;
const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const OFFICE_EXT_RE = /\.(docx|xlsx|pptx|doc|xls|ppt)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|ico)$/i;

function formatOfficePreviewText(res: WorkbenchOfficePreviewResult, t: ReturnType<typeof useI18n>['t']): string | null {
  if (res.format === 'docx' && res.docx?.blocks?.length) {
    return res.docx.blocks
      .map((block) => {
        if (block.kind === 'table' && block.rows) {
          return block.rows.map((r) => r.join(' | ')).join('\n');
        }
        const prefix = block.kind === 'heading' ? `${'#'.repeat(Math.min(6, Math.max(1, block.level ?? 1)))} ` : '';
        return `${prefix}${block.text ?? ''}`;
      })
      .filter(Boolean)
      .join('\n\n');
  }
  if (res.format === 'xlsx' && res.xlsx?.sheets?.length) {
    return res.xlsx.sheets
      .map((sheet) => {
        const rows = sheet.rows.map((r) => r.join('\t')).join('\n');
        return `### ${t('chat.previewSheet', { name: sheet.name, rows: sheet.totalRows })}\n${rows}`;
      })
      .join('\n\n');
  }
  if (res.format === 'pptx' && res.pptx?.slides?.length) {
    return res.pptx.slides
      .map((slide) => {
        const heading = `${t('chat.previewSlide', { index: slide.index })}${slide.title ? ` · ${slide.title}` : ''}`;
        const body = slide.paragraphs.join('\n');
        return body ? `${heading}\n${body}` : heading;
      })
      .join('\n\n');
  }
  if (res.readOnlyNotice === translate('zh-CN', 'chat.legacyOfficeReadOnlyNotice')) {
    return t('chat.legacyOfficeReadOnlyNotice');
  }
  return res.readOnlyNotice || null;
}

export function resolveAttachmentPreviewTier(input: {
  mediaKind?: AttachmentPreviewTierKind | null;
  imageSrc?: string | null;
  mediaSrc?: string | null;
  textContent?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  isArchive?: boolean;
  isBinaryOrUnsupported?: boolean;
}): AttachmentPreviewTierKind {
  if (input.mediaKind) return input.mediaKind;
  if (input.imageSrc) return 'image';
  const name = (input.fileName ?? '').trim();
  const mime = (input.mimeType ?? '').toLowerCase();
  if (input.isArchive || ARCHIVE_EXT_RE.test(name) || mime.includes('zip') || mime.includes('archive')) {
    return 'archive';
  }
  if (AUDIO_EXT_RE.test(name) || mime.startsWith('audio/')) {
    return 'audio';
  }
  if (VIDEO_EXT_RE.test(name) || mime.startsWith('video/')) {
    return 'video';
  }
  if ((PDF_EXT_RE.test(name) || mime === 'application/pdf') && input.mediaSrc) {
    return 'pdf';
  }
  if (input.isBinaryOrUnsupported) {
    return 'binary';
  }
  if (input.textContent !== null && input.textContent !== undefined) {
    return 'text';
  }
  return 'binary';
}

export interface AttachmentPreviewProps {
  /** 关闭回调（Esc / 遮罩 / 关闭键）。 */
  onClose: () => void;
  /** 无障碍名称（如「截图.png 预览」）。 */
  label: string;
  /** 所属会话 id（用于自动拉取受控媒体流、Office 文档结构与系统默认程序打开）。 */
  sessionId?: string | null;
  /** 图片预览：dataURL 或 jiushililu-media://。 */
  imageSrc?: string | null;
  /** 音频/视频/PDF媒体地址（jiushililu-media:// 或 data:）。 */
  mediaSrc?: string | null;
  /** 显式指定预览层级类型；未指定时按文件名/MIME/内容自动判定三层分流。 */
  mediaKind?: AttachmentPreviewTierKind | null;
  /** 文本预览：原文（核心已写入 previewText，最多 4000 字符）。 */
  textContent?: string | null;
  /** 文本被截断时的说明（如「只显示前 4000 字符」）。 */
  textTruncatedNote?: string | null;
  /** 没有可预览文本时的说明（视频「内容不可读」、PDF 提取失败等）。 */
  note?: string | null;
  fileInfo?: string | null;
  fileName?: string | null;
  filePath?: string | null;
  fileSizeBytes?: number | null;
  mimeType?: string | null;
  isArchive?: boolean;
  isBinaryOrUnsupported?: boolean;
  onOpenInWorkbench?: () => void;
  onOpenArchiveTree?: () => void;
  onOpenSystemDefault?: () => void;
}

export const AttachmentPreview: React.FC<AttachmentPreviewProps> = ({
  onClose,
  label,
  sessionId = null,
  imageSrc = null,
  mediaSrc = null,
  mediaKind = null,
  textContent = null,
  textTruncatedNote = null,
  note = null,
  fileInfo = null,
  fileName = null,
  filePath = null,
  fileSizeBytes = null,
  mimeType = null,
  isArchive = false,
  isBinaryOrUnsupported = false,
  onOpenInWorkbench,
  onOpenArchiveTree,
  onOpenSystemDefault,
}) => {
  const { t } = useI18n();
  // Radix 负责焦点闭环，关闭时交还给挂载前的附件入口。
  const openerRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [zoomedIn, setZoomedIn] = useState(false);
  const [fetchedMediaSrc, setFetchedMediaSrc] = useState<string | null>(null);
  const [fetchedOffice, setFetchedOffice] = useState<WorkbenchOfficePreviewResult | null>(null);
  const [pdfViewMode, setPdfViewMode] = useState<'embed' | 'text'>('embed');
  const [actionError, setActionError] = useState<string | { key: 'chat.previewCannotOpen' } | null>(null);

  useEffect(() => {
    setFetchedMediaSrc(null);
    setFetchedOffice(null);
    setPdfViewMode('embed');
    setActionError(null);
    if (!sessionId || !filePath) return;

    const bridge = getBridgeOrNull();
    if (!bridge) return;
    const effectiveName = (fileName ?? filePath).trim();
    const mimeLower = (mimeType ?? '').toLowerCase();
    let cancelled = false;

    const needsMediaStream =
      !mediaSrc &&
      (AUDIO_EXT_RE.test(effectiveName) ||
        mimeLower.startsWith('audio/') ||
        VIDEO_EXT_RE.test(effectiveName) ||
        mimeLower.startsWith('video/') ||
        PDF_EXT_RE.test(effectiveName) ||
        mimeLower === 'application/pdf' ||
        (!imageSrc && (IMAGE_EXT_RE.test(effectiveName) || mimeLower.startsWith('image/'))));

    if (needsMediaStream && bridge.workbenchReadMediaPreview) {
      void bridge
        .workbenchReadMediaPreview({ sessionId, targetPath: filePath })
        .then((res) => {
          if (cancelled) return;
          const url = res.mediaUrl ?? res.dataUrl ?? null;
          if (url) setFetchedMediaSrc(url);
        })
        .catch((err) => {
          if (!cancelled) {
            setActionError(err instanceof Error ? err.message : String(err));
          }
        });
    }

    if (OFFICE_EXT_RE.test(effectiveName) && bridge.workbenchPreviewOffice) {
      void bridge
        .workbenchPreviewOffice({ sessionId, targetPath: filePath })
        .then((res) => {
          if (cancelled) return;
          setFetchedOffice(res);
        })
        .catch((err) => {
          if (!cancelled) {
            setActionError(err instanceof Error ? err.message : String(err));
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [sessionId, filePath, fileName, mimeType, mediaSrc, imageSrc]);

  const effectiveMediaSrc = mediaSrc ?? fetchedMediaSrc ?? null;
  const fetchedOfficeText = fetchedOffice ? formatOfficePreviewText(fetchedOffice, t) : null;
  const effectiveTextContent = fetchedOfficeText ?? textContent;
  const effectiveTruncatedNote = fetchedOfficeText && fetchedOffice?.truncated
    ? t('chat.previewTruncated')
    : textTruncatedNote;

  const tier = resolveAttachmentPreviewTier({
    mediaKind,
    imageSrc: imageSrc ?? (IMAGE_EXT_RE.test(fileName ?? filePath ?? label) ? effectiveMediaSrc : null),
    mediaSrc: effectiveMediaSrc,
    textContent: effectiveTextContent,
    fileName: fileName ?? label,
    mimeType,
    isArchive,
    isBinaryOrUnsupported,
  });

  const resolvedMediaSrc = effectiveMediaSrc ?? imageSrc ?? null;
  const effectiveOpenSystemDefault =
    onOpenSystemDefault ??
    (sessionId && filePath
      ? () => {
          const bridge = getBridgeOrNull();
          if (!bridge?.workbenchOpenExternalPath) {
            setActionError({ key: 'chat.previewCannotOpen' });
            return;
          }
          setActionError(null);
          void bridge
            .workbenchOpenExternalPath({ sessionId, targetPath: filePath })
            .catch((err) => {
              setActionError(err instanceof Error ? err.message : String(err));
            });
        }
      : undefined);

  const metaLine =
    fileInfo ??
    ([
      mimeType,
      typeof fileSizeBytes === 'number' && Number.isFinite(fileSizeBytes)
        ? formatBytes(fileSizeBytes)
        : null,
    ]
      .filter(Boolean)
      .join(' · ') ||
      null);

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-x-0 bottom-0 top-[var(--topbar-h)] z-[58] bg-[var(--bg-scrim)]" />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            openerRef.current = document.activeElement as HTMLElement | null;
            event.preventDefault();
            closeRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            if (openerRef.current?.isConnected) {
              event.preventDefault();
              openerRef.current.focus({ preventScroll: true });
            }
          }}
          className="fixed left-1/2 top-[calc(var(--topbar-h)+(100dvh-var(--topbar-h))/2)] z-[59] flex max-h-[calc(100dvh-var(--topbar-h)-32px)] w-max max-w-[calc(100vw-48px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-2 focus:outline-none"
        >
          <div className="flex items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 py-1.5">
            <Dialog.Title className="min-w-0 truncate text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]" title={label}>
              {label}
            </Dialog.Title>
            <div className="flex items-center gap-1 shrink-0">
              {tier === 'pdf' && resolvedMediaSrc && effectiveTextContent ? (
                <button
                  type="button"
                  onClick={() => setPdfViewMode((m) => (m === 'embed' ? 'text' : 'embed'))}
                  className="inline-flex h-7 items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <FileText className="icon-12" aria-hidden="true" />
                  <span>{pdfViewMode === 'embed' ? t('chat.previewExtractedText') : t('chat.previewPdfView')}</span>
                </button>
              ) : null}
              {tier === 'image' && resolvedMediaSrc ? (
                <button
                  type="button"
                  onClick={() => setZoomedIn((v) => !v)}
                  aria-label={zoomedIn ? t('chat.previewFitWindow') : t('chat.previewZoomIn')}
                  title={zoomedIn ? t('chat.previewFitWindow') : t('chat.previewZoomIn')}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {zoomedIn ? <ZoomOut className="icon-16" aria-hidden="true" /> : <ZoomIn className="icon-16" aria-hidden="true" />}
                </button>
              ) : null}
              <Dialog.Close asChild>
                <button
                  ref={closeRef}
                  type="button"
                  aria-label={t('chat.previewClose')}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="icon-16" aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
          </div>
          {actionError ? (
            <div className="rounded-[var(--radius-control)] border border-[var(--status-danger)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {typeof actionError === 'string' ? actionError : t(actionError.key)}
            </div>
          ) : null}
          {tier === 'image' && resolvedMediaSrc ? (
            <div className="flex flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]">
              <div className="max-h-[calc(100dvh-180px)] max-w-full overflow-auto thin-scrollbar flex items-center justify-center">
                <img
                  src={resolvedMediaSrc}
                  alt={label}
                  className={zoomedIn ? 'max-w-none' : 'max-h-[calc(100dvh-184px)] max-w-full object-contain'}
                />
              </div>
              {(onOpenInWorkbench || effectiveOpenSystemDefault) ? (
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
                  {onOpenInWorkbench ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                      onClick={onOpenInWorkbench}
                    >
                      {t('chat.previewOpenWorkbench')}
                    </Button>
                  ) : null}
                  {effectiveOpenSystemDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                      onClick={effectiveOpenSystemDefault}
                    >
                      {t('chat.previewOpenDefault')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : tier === 'audio' && resolvedMediaSrc ? (
            <div
              data-preview-tier="tier-1"
              className="flex w-[min(480px,calc(100vw-48px))] flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-4"
            >
              {metaLine ? (
                <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{metaLine}</div>
              ) : null}
              <audio controls src={resolvedMediaSrc} className="w-full" />
              {(onOpenInWorkbench || effectiveOpenSystemDefault) ? (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  {onOpenInWorkbench ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                      onClick={onOpenInWorkbench}
                    >
                      {t('chat.previewOpenWorkbench')}
                    </Button>
                  ) : null}
                  {effectiveOpenSystemDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                      onClick={effectiveOpenSystemDefault}
                    >
                      {t('chat.previewOpenDefault')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : tier === 'video' && resolvedMediaSrc ? (
            <div
              data-preview-tier="tier-1"
              className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2"
            >
              <video
                controls
                src={resolvedMediaSrc}
                className="max-h-[calc(100dvh-200px)] max-w-full rounded-[var(--radius-tag)]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                {metaLine ? (
                  <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{metaLine}</div>
                ) : <span />}
                {(onOpenInWorkbench || effectiveOpenSystemDefault) ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {onOpenInWorkbench ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                        onClick={onOpenInWorkbench}
                      >
                        {t('chat.previewOpenWorkbench')}
                      </Button>
                    ) : null}
                    {effectiveOpenSystemDefault ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                        onClick={effectiveOpenSystemDefault}
                      >
                        {t('chat.previewOpenDefault')}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          ) : tier === 'pdf' && resolvedMediaSrc && pdfViewMode === 'embed' ? (
            <div
              data-preview-tier="tier-1"
              className="flex h-[min(76vh,720px)] w-[min(860px,calc(100vw-48px))] flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]"
            >
              {metaLine ? (
                <div className="shrink-0 border-b border-[var(--border-hairline)] px-3 py-1.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {metaLine}
                </div>
              ) : null}
              <iframe
                src={resolvedMediaSrc}
                title={fileName ?? label}
                className="min-h-0 flex-1 w-full border-0 bg-[var(--bg-elevated)]"
              />
              {(onOpenInWorkbench || effectiveOpenSystemDefault) ? (
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
                  {onOpenInWorkbench ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                      onClick={onOpenInWorkbench}
                    >
                      {t('chat.previewOpenWorkbench')}
                    </Button>
                  ) : null}
                  {effectiveOpenSystemDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                      onClick={effectiveOpenSystemDefault}
                    >
                      {t('chat.previewOpenDefault')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : tier === 'archive' || tier === 'binary' ? (
            <div
              data-preview-tier="tier-3"
              className="flex w-[min(520px,calc(100vw-48px))] flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-4"
            >
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                  {tier === 'archive' ? (
                    <Archive className="icon-18" aria-hidden="true" />
                  ) : (
                    <FileCode2 className="icon-18" aria-hidden="true" />
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    {fileName ?? label}
                  </div>
                  {metaLine ? (
                    <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{metaLine}</div>
                  ) : null}
                  {filePath ? (
                    <div className="truncate text-[length:var(--fs-count)] text-[var(--text-faint)]" title={filePath}>
                      {filePath}
                    </div>
                  ) : null}
                </div>
              </div>
              <p className="m-0 text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-secondary)]">
                {note ?? t('chat.previewUnavailable')}
              </p>
              {(onOpenArchiveTree || onOpenInWorkbench || effectiveOpenSystemDefault) ? (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  {tier === 'archive' && onOpenArchiveTree ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                      onClick={onOpenArchiveTree}
                    >
                      {t('chat.previewOpenArchive')}
                    </Button>
                  ) : onOpenInWorkbench ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                      onClick={onOpenInWorkbench}
                    >
                      {t('chat.previewOpenWorkbench')}
                    </Button>
                  ) : null}
                  {effectiveOpenSystemDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                      onClick={effectiveOpenSystemDefault}
                    >
                      {t('chat.previewOpenDefault')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div
              data-preview-tier="tier-2"
              className="flex min-h-0 w-[min(760px,calc(100vw-48px))] flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]"
            >
              {effectiveTruncatedNote ? (
                <p className="m-0 px-3 pt-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">{effectiveTruncatedNote}</p>
              ) : null}
              {metaLine ? (
                <div className="shrink-0 px-3 pt-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">{metaLine}</div>
              ) : null}
              {effectiveTextContent ? (
                <pre className="m-0 min-h-0 flex-1 overflow-auto thin-scrollbar p-3 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] leading-[1.6] whitespace-pre-wrap break-words text-[var(--text-primary)]">
                  {effectiveTextContent}
                </pre>
              ) : (
                <div className="m-0 min-h-0 flex-1 overflow-auto thin-scrollbar p-4 text-[length:var(--fs-sm)] leading-[1.7] text-[var(--text-secondary)]">
                  {note ?? t('chat.previewEmpty')}
                </div>
              )}
              {(onOpenInWorkbench || effectiveOpenSystemDefault) ? (
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
                  {onOpenInWorkbench ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leftIcon={<FolderTree className="icon-14" aria-hidden="true" />}
                      onClick={onOpenInWorkbench}
                    >
                      {t('chat.previewOpenWorkbench')}
                    </Button>
                  ) : null}
                  {effectiveOpenSystemDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                      onClick={effectiveOpenSystemDefault}
                    >
                      {t('chat.previewOpenDefault')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
