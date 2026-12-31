import { useI18n } from '@renderer/i18n';
import React, { useEffect, useState } from 'react';
import { CircleAlert, Image as ImageIcon, Loader2, Play, X } from 'lucide-react';
import { FileTypeIcon } from '@renderer/components/common/file-icons';
import { IconButton } from '@renderer/components/ui/IconButton';
import { formatBytes } from '@renderer/utils/format';
import { makeVideoThumbnail } from '@renderer/services/composer-host';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { attachmentKindLabel, renderComposerFeedback, type ComposerAttachment } from './composer-model';
import { AttachmentPreview } from './AttachmentPreview';

export interface ComposerAttachmentsProps {
  items: ComposerAttachment[];
  onRemove: (localId: string) => void;
  /** 失效附件允许就地重选（打开文件选择器，替换同一个槽位）。 */
  onReplace?: (localId: string) => void;
  /** 数量上限（超出时提示用户还差多少）；不传则不提示。 */
  maxCount?: number;
  /** 会话 id（用于三级预览读取音频/视频/PDF/Office 与工作区外打开）。 */
  sessionId?: string | null;
  /** 点击「在工作台打开」或「查看归档树」回调。 */
  onOpenWorkspaceFile?: (filePath: string) => void;
}

const STATE_LABEL_KEY = {
  checking: 'chat.attachmentsChecking',
  missing: 'chat.attachmentsMissing',
  changed: 'chat.attachmentsChanged',
  rejected: 'chat.attachmentsUnavailable',
} as const;

function ComposerMediaTile({ item, sessionId, onOpen, onRemove }: {
  item: ComposerAttachment;
  sessionId: string | null;
  onOpen(mediaSrc?: string): void;
  onRemove(): void;
}) {
  const { t } = useI18n();
  const [video, setVideo] = useState<{ src: string; frame: string | null } | null>(null);
  const isVideo = item.kind === 'video';
  useEffect(() => {
    if (!isVideo) return;
    const abort = new AbortController();
    let blobUrl: string | undefined;
    const load = async () => {
      if (item.localVideo) blobUrl = URL.createObjectURL(item.localVideo);
      const media = !blobUrl && !item.videoPreviewUrl && sessionId
        ? await getBridgeOrNull()?.workbenchReadMediaPreview?.({ sessionId, targetPath: item.path })
        : null;
      const src = blobUrl ?? item.videoPreviewUrl ?? media?.mediaUrl ?? media?.dataUrl;
      if (!src || abort.signal.aborted) return;
      const frame = await makeVideoThumbnail(media?.dataUrl ?? src, abort.signal);
      if (!abort.signal.aborted) setVideo({ src, frame });
    };
    void load().catch(() => {});
    return () => {
      abort.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [isVideo, item.localVideo, item.path, item.videoPreviewUrl, sessionId]);

  const frame = isVideo ? video?.frame : item.previewDataUrl;
  const size = item.attachment?.sizeBytes;
  const semantics = [item.semanticLabel, ...(item.semanticTags ?? [])].filter(Boolean).join(' · ');
  const tooltip = [item.name, size == null ? null : formatBytes(size), semantics].filter(Boolean).join(' · ');
  return (
    <li className="group relative size-[56px] shrink-0 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
      <button type="button" onClick={() => onOpen(video?.src)} title={tooltip}
        aria-label={t('chat.attachmentsOpenPreview', { name: item.name })}
        className="flex size-full cursor-pointer items-center justify-center overflow-hidden rounded-[inherit] text-[var(--text-muted)]">
        {frame ? <img src={frame} alt="" className="size-full object-cover" /> : isVideo
          ? <FileTypeIcon fileName={item.name} size={22} /> : <ImageIcon className="icon-18" aria-hidden="true" />}
        {isVideo ? <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-black/65 p-0.5 text-white">
          <Play className="icon-12" aria-hidden="true" />
        </span> : null}
      </button>
      <button type="button" aria-label={t('chat.attachmentsRemove', { name: item.name })}
        className="absolute right-0.5 top-0.5 z-10 flex size-[20px] cursor-pointer items-center justify-center rounded-full bg-black/65 text-white hover:bg-black/85"
        onClick={onRemove}>
        <X className="icon-12" aria-hidden="true" />
      </button>
      {semantics ? <span className="sr-only" data-testid="composer-attachment-semantic-tags">{t('chat.attachmentsSemantics')}{semantics}</span> : null}
    </li>
  );
}

/**
 * 附件区：位于输入区上方。图片显示缩略图（点击放大预览），文本显示文件名 + 大小。
 * 失效/被拒的条目留在列表里（带原因与重选入口），不静默消失——
 * 用户需要知道"我附的东西为什么发不出去"。
 */
export const ComposerAttachments: React.FC<ComposerAttachmentsProps> = ({
  items,
  onRemove,
  onReplace,
  maxCount,
  sessionId = null,
  onOpenWorkspaceFile,
}) => {
  const { t } = useI18n();
  /**
   * 当前打开的附件预览（图片/音视频/文档/归档/二进制）。
   * 浮层本身交给共享 AttachmentPreview（含 Portal / Esc / 焦点回归）。
   */
  const [zoomed, setZoomed] = useState<(ComposerAttachment & { mediaSrc?: string }) | null>(null);

  if (items.length === 0) return null;

  const atLimit = typeof maxCount === 'number' && items.length >= maxCount;

  return (
    <>
      <ul className="m-0 p-0 list-none flex flex-wrap items-end gap-2" aria-label={t('chat.attachmentsList')}>
        {items.map((item) => {
          if (item.state === 'ok' && (item.kind === 'image' || item.kind === 'video')) {
            return <ComposerMediaTile key={`${item.localId}:${item.path}`} item={item} sessionId={sessionId}
              onRemove={() => onRemove(item.localId)} onOpen={(mediaSrc) => setZoomed({ ...item, mediaSrc })} />;
          }
          const invalid = item.state !== 'ok' && item.state !== 'checking';
          const size = item.attachment?.sizeBytes ?? null;
          // 全部有效附件都可点开三级预览（媒体/文本PDF与Office/归档与二进制）。
          const canZoom = !invalid && (Boolean(item.previewDataUrl) || Boolean(item.attachment) || Boolean(item.path));
          const semanticSummary = [
            item.semanticLabel?.trim() || '',
            ...(item.semanticTags ?? []),
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <li
              key={item.localId}
              className={[
                'group relative flex min-w-0 items-center gap-2 rounded-[var(--radius-panel)] border px-2 py-1.5',
                invalid
                  ? 'border-[var(--status-danger)] bg-[var(--bg-subtle)]'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]',
              ].join(' ')}
            >
              {item.kind === 'image' && item.previewDataUrl ? (
                canZoom ? (
                  <button
                    type="button"
                    onClick={() => setZoomed(item)}
                    aria-label={t('chat.attachmentsZoom', { name: item.name })}
                    className="p-0 border-0 bg-transparent cursor-zoom-in"
                  >
                    <img
                      src={item.previewDataUrl}
                      alt={t('chat.attachmentsPreview', { name: item.name })}
                      className="w-12 h-12 rounded-[var(--radius-tag)] object-cover border border-[var(--border-hairline)]"
                    />
                  </button>
                ) : (
                  <img
                    src={item.previewDataUrl}
                    alt={t('chat.attachmentsPreview', { name: item.name })}
                    className="w-12 h-12 rounded-[var(--radius-tag)] object-cover border border-[var(--border-hairline)]"
                  />
                )
              ) : (
                canZoom ? (
                  <button
                    type="button"
                    onClick={() => setZoomed(item)}
                    aria-label={t('chat.attachmentsOpenPreview', { name: item.name })}
                    className="size-7 shrink-0 flex items-center justify-center rounded-[var(--radius-tag)] text-[var(--text-muted)] p-0 bg-transparent cursor-pointer hover:text-[var(--text-primary)]"
                  >
                    {item.kind === 'image' ? (
                      <ImageIcon className="icon-18" aria-hidden="true" />
                    ) : (
                      <FileTypeIcon fileName={item.name} size={22} />
                    )}
                  </button>
                ) : (
                  <span className="w-12 h-12 flex items-center justify-center rounded-[var(--radius-tag)] border border-[var(--border-hairline)] text-[var(--text-muted)]">
                    {item.kind === 'image' ? (
                      <ImageIcon className="icon-18" aria-hidden="true" />
                    ) : (
                      <FileTypeIcon fileName={item.name} size={22} />
                    )}
                  </span>
                )
              )}

              <div className="min-w-0 max-w-[180px]">
                {canZoom ? (
                  <button
                    type="button"
                    onClick={() => setZoomed(item)}
                    title={item.path || item.name}
                    className="block w-full truncate border-0 bg-transparent p-0 text-left text-[length:var(--fs-xs)] text-[var(--text-primary)] hover:underline cursor-pointer"
                  >
                    {item.name}
                  </button>
                ) : (
                  <div
                    className="truncate text-[length:var(--fs-xs)] text-[var(--text-primary)]"
                    title={item.path}
                  >
                    {item.name}
                  </div>
                )}
                <div className="flex items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {item.state === 'checking' ? (
                    <>
                      <Loader2 className="icon-12 animate-spin" aria-hidden="true" />
                      <span>{t('chat.attachmentsCheckingPending')}</span>
                    </>
                  ) : invalid ? (
                    <>
                      <CircleAlert
                        className="icon-12 text-[var(--status-danger)]"
                        aria-hidden="true"
                      />
                      <span className="text-[var(--status-danger)]">
                        {item.state !== 'ok' ? t(STATE_LABEL_KEY[item.state]) : null}
                      </span>
                    </>
                  ) : (
                    <span>
                      {attachmentKindLabel(item.kind)}
                      {size !== null ? ` · ${formatBytes(size)}` : ''}
                    </span>
                  )}
                </div>
                {semanticSummary ? (
                  <div
                    data-testid="composer-attachment-semantic-tags"
                    title={semanticSummary}
                    className="mt-0.5 truncate text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                  >
                    {t('chat.attachmentsSemantics')}{semanticSummary}
                  </div>
                ) : null}
                {invalid && item.message ? (
                  <div className="mt-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] break-words">
                    {renderComposerFeedback(item.message)}
                    {onReplace ? (
                      <button
                        type="button"
                        onClick={() => onReplace(item.localId)}
                        className="ml-1 underline underline-offset-2 text-[var(--accent)] cursor-pointer bg-transparent border-0 p-0 text-[length:var(--fs-count)]"
                      >
                        {t('chat.attachmentsReplace')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <IconButton
                label={t('chat.attachmentsRemove', { name: item.name })}
                size="sm"
                className="w-6 h-6 shrink-0"
                onClick={() => onRemove(item.localId)}
              >
                <X className="icon-12" aria-hidden="true" />
              </IconButton>
            </li>
          );
        })}
      </ul>

      {/* 数量上限提示：到顶时说清上限，不再让「+ 附件」静默失败。 */}
      {atLimit ? (
        <p className="m-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {t('chat.attachmentsLimitReached', { count: maxCount })}
        </p>
      ) : null}

      {zoomed ? (
        <AttachmentPreview
          onClose={() => setZoomed(null)}
          label={t('chat.attachmentsPreview', { name: zoomed.name })}
          sessionId={sessionId}
          imageSrc={zoomed.kind === 'image' ? zoomed.previewOriginalDataUrl ?? zoomed.previewDataUrl : null}
          mediaSrc={zoomed.mediaSrc}
          textContent={
            zoomed.kind === 'text' || zoomed.kind === 'pdf'
              ? (zoomed.attachment?.previewText ?? null)
              : null
          }
          note={zoomed.attachment?.readNote ?? null}
          fileName={zoomed.name}
          filePath={zoomed.path}
          fileSizeBytes={zoomed.attachment?.sizeBytes ?? null}
          mimeType={zoomed.attachment?.mimeType ?? null}
          textTruncatedNote={
            zoomed.kind === 'text' && zoomed.attachment?.previewText
              ? t('chat.attachmentsTruncated')
              : null
          }
          onOpenInWorkbench={
            onOpenWorkspaceFile && zoomed.path
              ? () => {
                  const target = zoomed.path;
                  setZoomed(null);
                  onOpenWorkspaceFile(target);
                }
              : undefined
          }
          onOpenArchiveTree={
            onOpenWorkspaceFile && zoomed.path
              ? () => {
                  const target = zoomed.path;
                  setZoomed(null);
                  onOpenWorkspaceFile(target);
                }
              : undefined
          }
        />
      ) : null}
    </>
  );
};
