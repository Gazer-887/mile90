import type React from 'react';

/** 设置页开关：与「通用/减弱动效」同一套手势与视觉，避免同页两种开关。 */
export const PaneSwitch: React.FC<{
  checked: boolean;
  onToggle: () => void;
  label: string;
  disabled?: boolean;
  disabledClassName?: string;
}> = ({ checked, onToggle, label, disabled = false, disabledClassName }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={onToggle}
    data-pane-switch=""
    className={[
      'relative inline-flex shrink-0 items-center w-10 h-6 rounded-full p-0.5 transition-colors',
      // 减弱动效下直接取消过渡（R46 C#45）：`--duration-*` 归零只能压时长，
      // 显式 motion-reduce:transition-none 才能让系统级设置也立即生效。
      'motion-reduce:transition-none',
      '[html[data-reduced-motion=true]_&]:transition-none',
      disabled && disabledClassName ? disabledClassName : 'cursor-pointer disabled:opacity-40 disabled:pointer-events-none',
      checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]',
    ].join(' ')}
  >
    <span
      className={[
        'inline-block w-5 h-5 rounded-full bg-[var(--bg-island)] shadow-xs transition-transform',
        'motion-reduce:transition-none',
        '[html[data-reduced-motion=true]_&]:transition-none',
        checked ? 'translate-x-4' : 'translate-x-0',
      ].join(' ')}
    />
  </button>
);