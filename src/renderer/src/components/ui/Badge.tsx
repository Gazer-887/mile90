import React from 'react';

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: 'text-[var(--text-secondary)]',
  info: 'text-[var(--ink-indigo)]',
  success: 'text-[var(--ink-pine)]',
  warning: 'text-[var(--ink-amber)]',
  danger: 'text-[var(--status-danger)]',
};

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

/** 静态只读信息标牌：不可点击、不抬升、不参与按钮材质。 */
export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  ({ tone = 'neutral', className = '', children, ...rest }, ref) => (
    <span
      ref={ref}
      className={[
        'inline-flex max-w-full items-center rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] font-medium leading-4 select-none cursor-default',
        TONE_CLASS[tone],
        className,
      ].join(' ')}
      {...rest}
    >
      {children}
    </span>
  ),
);
Badge.displayName = 'Badge';
