import React from 'react';

export interface ChipProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  selected?: boolean;
}

/** 可点选预设芯片：选中态用强调色细边与彩墨粗字，不与实色钢印按钮撞脸。 */
export const Chip = React.forwardRef<HTMLButtonElement, ChipProps>(
  ({ selected = false, className = '', type = 'button', children, ...rest }, ref) => (
    <button
      ref={ref}
      type={type}
      aria-pressed={selected}
      className={[
        'inline-flex max-w-full items-center justify-center rounded-[var(--radius-tag)] border bg-[var(--bg-elevated)] px-2.5 py-1 text-[length:var(--fs-xs)] font-medium cursor-pointer select-none',
        'transition-[border-color,color,background-color] duration-[var(--duration-micro)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-45',
        selected
          ? 'border-[1.5px] border-[var(--accent)] text-[var(--code-inline-fg)] font-semibold'
          : 'border-[var(--border-strong)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]',
        className,
      ].join(' ')}
      {...rest}
    >
      {children}
    </button>
  ),
);
Chip.displayName = 'Chip';
