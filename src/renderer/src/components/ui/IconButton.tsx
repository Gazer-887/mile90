import React from 'react';

export type IconButtonSize = 'sm' | 'md' | 'lg';
export type IconButtonVariant =
  | 'ghost'
  | 'secondary'
  | 'primary'
  | 'ghost-danger'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'
  | 'slate'
  | 'teal'
  | 'plum';

export interface IconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'title'> {
  label: string;
  size?: IconButtonSize;
  variant?: IconButtonVariant;
  active?: boolean;
}

const SIZE_CLASSES: Record<IconButtonSize, string> = {
  sm: 'w-8 h-8 rounded-[var(--radius-control)]',
  md: 'w-9 h-9 rounded-[var(--radius-control)]',
  lg: 'w-10 h-10 rounded-[var(--radius-control)]',
};

const VARIANT_CLASSES: Record<IconButtonVariant, string> = {
  ghost:
    'bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-active)]',
  'ghost-danger':
    'bg-transparent text-[var(--status-danger)] border border-transparent hover:bg-[var(--status-danger-hover-bg)] hover:text-[var(--status-danger)] active:bg-[var(--status-danger-hover-bg)]',
  secondary: 'control-secondary',
  primary: 'control-stamp control-primary',
  info: 'control-stamp control-info',
  success: 'control-stamp control-success',
  warning: 'control-stamp control-warning',
  danger: 'control-stamp control-danger',
  slate: 'control-stamp control-slate',
  teal: 'control-stamp control-teal',
  plum: 'control-stamp control-plum',
};

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      label,
      size = 'md',
      variant = 'ghost',
      active = false,
      className = '',
      children,
      type = 'button',
      ...rest
    },
    ref,
  ) => {
    const variantClass = active ? 'control-icon-active' : VARIANT_CLASSES[variant];
    return (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        title={label}
        aria-pressed={active || undefined}
        className={[
          'inline-flex items-center justify-center shrink-0 select-none',
          'control-press enabled:active:scale-[0.98]',
          size === 'sm' && 'control-micro',
          'disabled:pointer-events-none cursor-pointer',
          variantClass.includes('control-stamp')
            ? 'disabled:opacity-100 disabled:saturate-50 disabled:brightness-95'
            : 'disabled:opacity-45',
          variantClass,
          SIZE_CLASSES[size],
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        {...rest}
      >
        {children}
      </button>
    );
  },
);

IconButton.displayName = 'IconButton';
