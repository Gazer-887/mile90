import React, { useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { ChevronLeft, ChevronRight, FileText, ImageOff } from 'lucide-react';
import type { GenuiActionContext } from './RenderNode';

/**
 * GenUI 媒体与图文组件（九十里路 G3）。
 *
 * 安全口径：图片/音视频只接受 guard 已放行的 src（http(s) 或同源相对路径），
 * SVG 一律走 `data:image/svg+xml` 的 <img> 通道——脚本不执行、不注入文档。
 * 加载失败必须给出原因，不留空白框。
 */

type Rec = Record<string, unknown>;

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function rec(value: unknown): Rec {
  return (value ?? {}) as Rec;
}

export const ImageView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const src = str(node.src);
  const alt = str(node.alt);
  const [failed, setFailed] = useState(false);
  if (src === '') {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.mediaImageMissing')}
      </div>
    );
  }
  return (
    <figure className="m-0 space-y-1">
      {alt !== '' ? <figcaption className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{alt}</figcaption> : null}
      {failed ? (
        <div className="flex items-center gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          <ImageOff className="icon-14 shrink-0" aria-hidden="true" />
          {t('genui.mediaImageLoadFailure')}
        </div>
      ) : (
        <img
          src={src}
          alt={alt || t('genui.mediaImageAlt')}
          loading="lazy"
          className="w-auto max-w-full rounded-[var(--radius-panel)] border border-[var(--border-hairline)] object-contain"
          onError={() => setFailed(true)}
        />
      )}
      {str(node.caption) !== '' ? (
        <figcaption className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{str(node.caption)}</figcaption>
      ) : null}
    </figure>
  );
};

export const ImageGroupView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const items = arr(node.items).map((entry) => rec(entry));
  if (items.length === 0) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.mediaGalleryEmpty')}
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      {str(node.title) !== '' ? (
        <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
      ) : null}
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))' }}>
        {items.map((item, index) => (
          <ImageView key={index} node={item} />
        ))}
      </div>
    </div>
  );
};

export const AudioView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const src = str(node.src);
  if (src === '') {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.mediaAudioMissing')}
      </div>
    );
  }
  return (
    <div className="space-y-1">
      {str(node.alt) !== '' ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{str(node.alt)}</div>
      ) : null}
      <audio controls loop={node.loop === true} src={src} className="w-full" aria-label={str(node.alt, t('genui.mediaAudioLabel'))} />
    </div>
  );
};

const ASPECT_CLASS: Record<string, string> = {
  '16:9': 'aspect-[16/9]',
  '4:3': 'aspect-[4/3]',
  '1:1': 'aspect-square',
  '9:16': 'aspect-[9/16]',
};

export const VideoView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const src = str(node.src);
  if (src === '') {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.mediaVideoMissing')}
      </div>
    );
  }
  return (
    <div className="space-y-1">
      {str(node.alt) !== '' ? (
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{str(node.alt)}</div>
      ) : null}
      <video
        controls
        loop={node.loop === true}
        muted={node.muted === true}
        poster={str(node.poster) || undefined}
        src={src}
        aria-label={str(node.alt, t('genui.mediaVideoLabel'))}
        className={[
          'w-full rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]',
          ASPECT_CLASS[str(node.aspectRatio)] ?? 'aspect-video',
        ].join(' ')}
      />
    </div>
  );
};

/** carousel：横向滚动轨道，不做自动播放（减少动态偏好下尤其不能自己动）。 */
export const CarouselView: React.FC<{ node: Rec; ctx: GenuiActionContext; renderNode: (child: Rec, ctx: GenuiActionContext) => React.ReactNode }> = ({
  node,
  ctx,
  renderNode,
}) => {
  const { t } = useI18n();
  const items = arr(node.items).map((entry) => rec(entry));
  const trackRef = React.useRef<HTMLDivElement | null>(null);
  const itemWidth = Math.min(Math.max(num(node.itemWidth, 260), 80), 640);
  const gap = Math.max(num(node.gap, 2), 0) * 4;

  if (items.length === 0) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-4 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.mediaCarouselEmpty')}
      </div>
    );
  }

  const scrollBy = (direction: 1 | -1) => {
    trackRef.current?.scrollBy({ left: direction * (itemWidth + gap), behavior: 'smooth' });
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</span>
        <span className="flex items-center gap-1">
          <button
            type="button"
            aria-label={t('genui.mediaPrevious')}
            className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-tag)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            onClick={() => scrollBy(-1)}
          >
            <ChevronLeft className="icon-14" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={t('genui.mediaNext')}
            className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-tag)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            onClick={() => scrollBy(1)}
          >
            <ChevronRight className="icon-14" aria-hidden="true" />
          </button>
        </span>
      </div>
      <div ref={trackRef} className="flex overflow-x-auto thin-scrollbar pb-1" style={{ gap }}>
        {items.map((item, index) => (
          <div key={index} className="shrink-0" style={{ width: itemWidth }}>
            {renderNode(item, ctx)}
          </div>
        ))}
      </div>
    </div>
  );
};

/**
 * svg：独立 SVG 文档走 data URL 的 <img> 通道。
 * <img> 里的 SVG 不执行脚本、不能发起请求，等同于静态图。
 */
export const SvgView: React.FC<{ node: Rec }> = ({ node }) => {
  const { t } = useI18n();
  const code = str(node.code);
  const [failed, setFailed] = useState(false);
  if (code.trim() === '') {
    return (
      <div className="rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] px-3 py-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
        {t('genui.mediaSvgMissing')}
      </div>
    );
  }
  const height = num(node.height, 260);
  if (failed) {
    return (
      <div className="space-y-1">
        {str(node.title) !== '' ? (
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</div>
        ) : null}
        <pre className="m-0 overflow-x-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
          <code>{code}</code>
        </pre>
        <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('genui.mediaSvgFallback')}</div>
      </div>
    );
  }
  return (
    <figure className="m-0 space-y-1">
      {str(node.title) !== '' ? (
        <figcaption className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{str(node.title)}</figcaption>
      ) : null}
      <img
        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}`}
        alt={str(node.title, t('genui.mediaSvgAlt'))}
        style={{ maxHeight: height }}
        className="w-full max-w-full rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] object-contain"
        onError={() => setFailed(true)}
      />
    </figure>
  );
};

/** copy：可展开的文本产物，复制走宿主剪贴板（与代码块同口径）。 */
export const CopyView: React.FC<{ node: Rec; onCopy: (text: string) => Promise<boolean> }> = ({ node, onCopy }) => {
  const { t } = useI18n();
  const text = str(node.text);
  const expandable = node.expandable === true;
  const previewLines = Math.min(Math.max(num(node.previewLines, 6), 0), 30);
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const lines = text.split('\n');
  const preview = previewLines > 0 ? lines.slice(0, previewLines).join('\n') : text;
  const truncated = expandable && previewLines > 0 && lines.length > previewLines;

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{str(node.label, t('genui.mediaText'))}</span>
        <button
          type="button"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          onClick={async () => {
            const ok = await onCopy(text);
            setState(ok ? 'copied' : 'failed');
            window.setTimeout(() => setState('idle'), 2000);
          }}
        >
          <FileText className="icon-12" aria-hidden="true" />
          {state === 'copied' ? t('genui.mediaCopied') : state === 'failed' ? t('genui.mediaCopyFailure') : t('genui.mediaCopy')}
        </button>
        {truncated ? (
          <button
            type="button"
            className="px-1.5 py-0.5 rounded-[var(--radius-tag)] text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? t('genui.mediaCollapse') : t('genui.mediaExpand', { lines: lines.length })}
          </button>
        ) : null}
      </div>
      <pre className="m-0 overflow-x-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 text-[length:var(--fs-xs)] leading-[1.55] font-[family-name:var(--font-mono)] text-[var(--text-primary)] whitespace-pre-wrap break-words">
        <code>{expanded || !truncated ? text : `${preview}\n…`}</code>
      </pre>
    </div>
  );
};
