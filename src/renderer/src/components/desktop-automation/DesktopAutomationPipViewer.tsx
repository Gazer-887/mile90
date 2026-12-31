import { getLocale, subscribeLocale } from '@shared/i18n/index.js';
import { td } from '@shared/i18n/desktop-automation.js';
import React, { useSyncExternalStore } from 'react';
import { Monitor, Minimize2, PictureInPicture2 } from 'lucide-react';
import { desktopAutomationButtons, type DesktopAutomationBannerProps } from './DesktopAutomationBanner';
import { Button } from '@renderer/components/ui/Button';

export interface DesktopAutomationPipViewerProps extends DesktopAutomationBannerProps {
  mode?: 'inline' | 'detached';
  onToggleDetached?: (detached: boolean) => void | Promise<void>;
  enabled: boolean;
  pipAutoOpen: boolean;
  highlightControls: boolean;
  pipFps: 5 | 10 | 15;
}

const SAFE_FRAME_DATA_URL_PREFIX = 'data:image/png;base64,';

export function projectHighlightToLetterboxedStage(
  bounds: { x: number; y: number; width: number; height: number },
  frameSize?: { width: number; height: number } | null,
  stageAspect = 16 / 9,
): { left: number; top: number; width: number; height: number } {
  const bx = Math.min(99, Math.max(0, Number.isFinite(bounds.x) ? bounds.x : 0));
  const by = Math.min(99, Math.max(0, Number.isFinite(bounds.y) ? bounds.y : 0));
  const bw = Math.min(100 - bx, Math.max(1, Number.isFinite(bounds.width) ? bounds.width : 1));
  const bh = Math.min(100 - by, Math.max(1, Number.isFinite(bounds.height) ? bounds.height : 1));
  if (
    !frameSize ||
    !Number.isFinite(frameSize.width) ||
    !Number.isFinite(frameSize.height) ||
    frameSize.width <= 0 ||
    frameSize.height <= 0
  ) {
    return { left: bx, top: by, width: bw, height: bh };
  }
  const imgAspect = frameSize.width / frameSize.height;
  let drawW = 100;
  let drawH = 100;
  let offsetX = 0;
  let offsetY = 0;
  if (imgAspect > stageAspect) {
    drawH = (stageAspect / imgAspect) * 100;
    offsetY = (100 - drawH) / 2;
  } else if (imgAspect < stageAspect) {
    drawW = (imgAspect / stageAspect) * 100;
    offsetX = (100 - drawW) / 2;
  }
  const left = Math.min(99, Math.max(0, Number((offsetX + (bx / 100) * drawW).toFixed(2))));
  const top = Math.min(99, Math.max(0, Number((offsetY + (by / 100) * drawH).toFixed(2))));
  const width = Math.min(100 - left, Math.max(1, Number(((bw / 100) * drawW).toFixed(2))));
  const height = Math.min(100 - top, Math.max(1, Number(((bh / 100) * drawH).toFixed(2))));
  return { left, top, width, height };
}

export const DesktopAutomationPipViewer: React.FC<DesktopAutomationPipViewerProps> = ({
  state,
  mode = 'inline',
  onToggleDetached,
  enabled,
  pipAutoOpen,
  highlightControls,
  pipFps,
  onTakeover,
  onHandback,
  onEmergencyStop,
}) => {
  useSyncExternalStore(subscribeLocale, getLocale, getLocale);
  const detached = mode === 'detached';
  const stage = React.useRef<HTMLDivElement>(null);
  const [aspect, setAspect] = React.useState(16 / 9);
  React.useEffect(() => {
    if (!detached || !stage.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const rect = entry?.contentRect;
      if (rect?.width && rect.height) setAspect(rect.width / rect.height);
    });
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, [detached, state?.active, state?.paused]);
  if (!state || (!state.active && !state.paused) || (!detached && (!enabled || !pipAutoOpen || state.pipDetached))) {
    return null;
  }

  const toggleTitle = td(detached ? 'pipDockTitle' : 'pipDetachTitle');
  const ToggleIcon = detached ? Minimize2 : PictureInPicture2;
  const target = state.targetTitle?.trim() || state.processName?.trim() || td('bannerFallbackWindow');
  const frameSrc =
    typeof state.frameDataUrl === 'string' && state.frameDataUrl.startsWith(SAFE_FRAME_DATA_URL_PREFIX)
      ? state.frameDataUrl
      : null;

  const bounds = highlightControls && state.highlightBounds && state.highlightBounds.width > 0 && state.highlightBounds.height > 0
    ? state.highlightBounds
    : null;

  return (
    <aside
      role="region"
      aria-label={td('pipTitle', { target })}
      tabIndex={0}
      data-desktop-automation-pip=""
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          void onEmergencyStop();
        }
      }}
      className={detached
        ? "flex h-full w-full flex-col overflow-hidden bg-[var(--bg-island)]"
        : "fixed top-32 right-14 z-40 w-[308px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-[var(--radius-island)] border border-[var(--border-strong)] bg-[var(--bg-island)] shadow-[var(--shadow-popover)]"}
    >
      <div style={detached ? { WebkitAppRegion: 'drag' } as React.CSSProperties : undefined}
        className="flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-island)] px-2.5 py-1.5 text-[length:var(--fs-xs)]">
        <Monitor className="icon-14 shrink-0 text-[var(--status-auto)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">
          {td('pipTitle', { target })}
        </span>
        <span className="shrink-0 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {typeof state.observedFps === 'number'
            ? td('pipObservedFpsBadge', { observed: state.observedFps, target: pipFps })
            : td('pipFpsBadge', { fps: pipFps })}
        </span>
        {onToggleDetached && (
          <Button size="sm" variant="ghost" aria-label={toggleTitle} title={toggleTitle}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            leftIcon={<ToggleIcon className="icon-14" aria-hidden="true" />}
            onClick={() => void onToggleDetached(!detached)} />
        )}
      </div>
      {state.pausedReason === 'emergency_stop' && (
        <div role="status" className="max-h-16 shrink-0 overflow-y-auto px-2 [overflow-wrap:anywhere] text-[length:var(--fs-xs)] text-[var(--text-primary)]">
          {td('bannerEmergencyStopped', { target })}
        </div>
      )}

      <div ref={stage} className={detached
        ? 'relative min-h-0 w-full flex-1 overflow-hidden bg-[var(--bg-subtle)]'
        : 'relative aspect-video w-full overflow-hidden bg-[var(--bg-subtle)]'}>
        {frameSrc ? (
          <img
            src={frameSrc}
            alt={td('pipFrameAlt')}
            draggable={false}
            className="h-full w-full object-contain"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center px-3 text-center text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {td('pipNoFrame')}
          </div>
        )}
        {bounds ? (() => {
          const projected = projectHighlightToLetterboxedStage(bounds, state.frameSize, aspect);
          return (
            <div
              aria-label={td('pipHighlightAlt')}
              data-desktop-pip-highlight=""
              className="pointer-events-none absolute rounded-sm border-2 border-[var(--accent)] bg-[var(--accent)]/15"
              style={{
                left: `${projected.left}%`,
                top: `${projected.top}%`,
                width: `${projected.width}%`,
                height: `${projected.height}%`,
              }}
            />
          );
        })() : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-hairline)] px-2 py-1.5">
        {desktopAutomationButtons({ state, onTakeover, onHandback, onEmergencyStop })}
      </div>
    </aside>
  );
};
