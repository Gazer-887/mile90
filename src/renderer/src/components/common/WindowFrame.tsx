import React from 'react';

export const DEFAULT_WINDOW_FRAME_HEIGHT = 40;

export function readWindowFrameHeight(): number {
  if (typeof document !== 'undefined') {
    const bar = document.querySelector?.('.window-topbar[data-window-controls]');
    const height = bar?.getBoundingClientRect?.().height;
    if (height && height > 0) return height;
    if (typeof window !== 'undefined' && window.getComputedStyle && document.documentElement) {
      const fallback = Number.parseFloat(window.getComputedStyle(document.documentElement).getPropertyValue('--topbar-h'));
      if (fallback > 0) return fallback;
    }
  }
  return DEFAULT_WINDOW_FRAME_HEIGHT;
}

export interface WindowFrameProps {
  label?: string;
  className?: string;
  reserveControls?: boolean;
  children?: React.ReactNode;
}

export const WindowFrame: React.FC<WindowFrameProps> = ({
  label, className = '', reserveControls = false, children,
}) => (
  <header
    aria-label={label}
    data-window-controls={reserveControls ? '' : undefined}
    className={`window-topbar flex shrink-0 items-center px-4 ${className}`}
  >
    {children}
  </header>
);
