import React from 'react';
import { Loader2 } from 'lucide-react';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'ghost'
  | 'ghost-danger'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'
  | 'slate'
  | 'teal'
  | 'plum'
  | 'tinted';
export type ButtonTint = 'pine' | 'indigo' | 'amber' | 'rose' | 'neutral';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  tint?: ButtonTint;
  size?: ButtonSize;
  loading?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: 'control-stamp control-primary',
  secondary: 'control-secondary',
  ghost:
    'bg-transparent text-[var(--text-secondary)] border border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-active)]',
  'ghost-danger':
    'bg-transparent text-[var(--status-danger)] border border-transparent hover:bg-[var(--status-danger-hover-bg)] hover:text-[var(--status-danger)] active:bg-[var(--status-danger-hover-bg)]',
  info: 'control-stamp control-info',
  success: 'control-stamp control-success',
  warning: 'control-stamp control-warning',
  danger: 'control-stamp control-danger',
  slate: 'control-stamp control-slate',
  teal: 'control-stamp control-teal',
  plum: 'control-stamp control-plum',
  // 旧调用点兼容：仍走实色钢印，不再产生半透明淡彩按键。
  tinted: 'control-stamp control-info',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'min-h-[30px] px-2.5 py-1 text-[length:var(--fs-xs)] gap-1.5 rounded-[var(--radius-control)]',
  md: 'min-h-[34px] px-3.5 py-1.5 text-[length:var(--fs-sm)] gap-2 rounded-[var(--radius-control)]',
  lg: 'min-h-[40px] px-4 py-2 text-[length:var(--fs-base)] gap-2 rounded-[var(--radius-control)]',
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'secondary',
      tint = 'pine',
      size = 'md',
      loading = false,
      disabled,
      leftIcon,
      rightIcon,
      className = '',
      children,
      type = 'button',
      ...rest
    },
    ref,
  ) => {
    const isDisabled = Boolean(disabled || loading);
    // 钢印禁用只降饱和与亮度，保留实底和文字对比；副键与 ghost 用透明度表达禁用。
    const disabledClass = VARIANT_CLASSES[variant].includes('control-stamp') && disabled && !loading
      ? 'disabled:opacity-100 disabled:saturate-50 disabled:brightness-95'
      : 'disabled:opacity-45';
    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        data-tint={variant === 'tinted' ? tint : undefined}
        className={[
          'inline-flex items-center justify-center font-medium select-none whitespace-nowrap [&>svg]:shrink-0',
          'control-press enabled:active:scale-[0.98]',
          size === 'sm' && 'control-micro',
          'disabled:pointer-events-none cursor-pointer',
          disabledClass,
          VARIANT_CLASSES[variant],
          SIZE_CLASSES[size],
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        {...rest}
      >
        {loading ? <Loader2 className="icon-16 animate-spin" aria-hidden="true" /> : leftIcon}
        {children !== undefined && children !== null ? <span>{children}</span> : null}
        {!loading ? rightIcon : null}
      </button>
    );
  },
);

Button.displayName = 'Button';
