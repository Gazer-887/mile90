import React, { useEffect, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { ExternalLink, Type } from 'lucide-react';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { formatBytes } from '@renderer/utils/format';

const WATERFALL_SIZES = [14, 18, 24, 36, 48] as const;

let fontFamilySeq = 0;

export interface FontPreviewViewProps {
  filePath: string;
  sizeBytes: number;
  mediaUrl?: string | null;
  dataUrl?: string | null;
  onOpenExternal?: () => void;
}

export const FontPreviewView: React.FC<FontPreviewViewProps> = ({
  filePath,
  sizeBytes,
  mediaUrl,
  dataUrl,
  onOpenExternal,
}) => {
  const { t } = useI18n();
  const [sampleText, setSampleText] = useState<string | null>(null);
  const defaultSample = t('workbench.fontSample');
  const [loadedFamily, setLoadedFamily] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);

  const name = filePath.split(/[\\/]/u).pop() || filePath;

  useEffect(() => {
    setLoadedFamily(null);
    setLoadError(null);

    const fontSrc = mediaUrl || dataUrl;
    if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !fontSrc) {
      return;
    }

    let cancelled = false;
    const family = `jiushililu-font-preview-${++fontFamilySeq}`;
    const face = new FontFace(family, `url("${fontSrc}")`);

    void face
      .load()
      .then((loaded) => {
        if (cancelled) return;
        document.fonts.add(loaded);
        setLoadedFamily(family);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err);
      });

    return () => {
      cancelled = true;
      try {
        document.fonts.delete(face);
      } catch {
        // 忽略卸载时清理异常
      }
    };
  }, [mediaUrl, dataUrl, filePath]);

  return (
    <div className="h-full w-full flex flex-col min-h-0 bg-[var(--bg-island)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 text-[length:var(--fs-xs)] text-[var(--text-secondary)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Type className="icon-14 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
          <span className="truncate font-medium text-[var(--text-primary)]" title={filePath}>
            {name}
          </span>
          <span className="text-[var(--text-muted)] shrink-0 tabular-nums">
            {formatBytes(sizeBytes)}
          </span>
        </div>
        {onOpenExternal ? (
          <Button
            size="sm"
            variant="secondary"
            aria-label={t('workbench.openInSystemApp')}
            leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
            onClick={onOpenExternal}
          >
            {t('workbench.openInSystemApp')}
          </Button>
        ) : null}
      </div>

      {loadError ? (
        <div className="p-3 shrink-0">
          <ErrorBanner error={loadError} onDismiss={() => setLoadError(null)} />
        </div>
      ) : null}

      <div className="px-4 py-3 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/25 shrink-0">
        <label className="block space-y-1.5">
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('workbench.fontSampleLabel')}
          </span>
          <input
            type="text"
            value={sampleText ?? defaultSample}
            onChange={(e) => setSampleText(e.target.value)}
            aria-label={t('workbench.fontSampleInput')}
            className="w-full h-8 px-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
          />
        </label>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto thin-scrollbar p-5 space-y-5">
        {!mediaUrl && !dataUrl ? (
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('workbench.fontFallback')}
          </div>
        ) : null}
        {WATERFALL_SIZES.map((px) => (
          <div
            key={px}
            className="pb-4 border-b border-[var(--border-hairline)] last:border-b-0 space-y-1"
          >
            <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
              {px} px
            </div>
            <div
              className="text-[var(--text-primary)] break-words leading-snug"
              style={{
                fontSize: `${px}px`,
                fontFamily: loadedFamily ? `"${loadedFamily}", sans-serif` : undefined,
              }}
            >
              {sampleText || defaultSample}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
