import React from 'react';
import { SlidingIndicator } from './SlidingIndicator';

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<SegmentedControlOption<T>>;
  value: T;
  onValueChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  size?: 'sm' | 'md';
}

/** 互斥状态切换的共享凹槽分段器；键盘行为与原生单选组一致。 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onValueChange,
  ariaLabel,
  className = '',
  size = 'md',
}: SegmentedControlProps<T>) {
  const buttonsRef = React.useRef<Array<HTMLButtonElement | null>>([]);
  const firstEnabled = options.findIndex((option) => !option.disabled);
  const lastEnabled = options.findLastIndex((option) => !option.disabled);
  const selectedEnabled = options.findIndex((option) => option.value === value && !option.disabled);
  const tabIndex = selectedEnabled === -1 ? firstEnabled : selectedEnabled;
  const move = (index: number) => {
    const next = options[index];
    if (!next || next.disabled) return;
    onValueChange(next.value);
    buttonsRef.current[index]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={[
        'relative isolate flex min-w-0 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5',
        className,
      ].join(' ')}
      onKeyDown={(event) => {
        if (tabIndex === -1 || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        if (event.key === 'Home') return move(firstEnabled);
        if (event.key === 'End') return move(lastEnabled);
        const focusedIndex = buttonsRef.current.findIndex((button) => button === event.target);
        const activeIndex = focusedIndex === -1 ? tabIndex : focusedIndex;
        const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
        for (let step = 1; step <= options.length; step += 1) {
          const index = (activeIndex + delta * step + options.length) % options.length;
          if (options[index] && !options[index]!.disabled) return move(index);
        }
      }}
    >
      <SlidingIndicator className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] shadow-[var(--shadow-control)]" />
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            ref={(node) => { buttonsRef.current[index] = node; }}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={option.disabled}
            tabIndex={index === tabIndex ? 0 : -1}
            data-sliding-active={active ? 'true' : undefined}
            onClick={() => { if (!option.disabled) onValueChange(option.value); }}
            className={[
              'relative z-10 inline-flex min-w-0 items-center justify-center gap-1.5 rounded-[var(--radius-tag)] px-2.5 text-[length:var(--fs-xs)] font-medium whitespace-nowrap cursor-pointer select-none',
              size === 'sm' ? 'min-h-[26px]' : 'min-h-[30px]',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-45',
              active ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            ].join(' ')}
          >
            {option.icon}
            <span className="min-w-0 truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
