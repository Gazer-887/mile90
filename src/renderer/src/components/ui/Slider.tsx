import React from 'react';
import { Slider as RadixSlider } from 'radix-ui';

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onValueChange: (val: number) => void;
  onValueCommit?: (val: number) => void;
  ariaLabel: string;
  className?: string;
}

export const Slider: React.FC<SliderProps> = ({
  value,
  min,
  max,
  step = 1,
  onValueChange,
  onValueCommit,
  ariaLabel,
  className = '',
}) => {
  const pointer = React.useRef<number | null>(null);
  const [dragValue, setDragValue] = React.useState<number | null>(null);
  const finishDrag = (event: React.PointerEvent) => {
    if (pointer.current !== event.pointerId) return;
    pointer.current = null;
    setDragValue(null);
  };

  return (
    <RadixSlider.Root
      value={[dragValue ?? value]}
      min={min}
      max={max}
      step={step}
      onValueChange={(vals) => {
        const next = vals[0];
        if (typeof next === 'number' && Number.isFinite(next)) {
          if (pointer.current !== null) setDragValue(next);
          onValueChange(next);
        }
      }}
      onValueCommit={([next]) => {
        if (typeof next === 'number' && Number.isFinite(next)) onValueCommit?.(next);
      }}
      onPointerDownCapture={(event) => {
        if (event.defaultPrevented) return;
        if (event.button !== 0 || pointer.current !== null) {
          event.preventDefault();
          return;
        }
        pointer.current = event.pointerId;
        setDragValue(value);
      }}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      className={[
        'relative flex items-center select-none touch-none w-full h-6 cursor-pointer',
        className,
      ].join(' ')}
    >
      <RadixSlider.Track className="relative grow h-1.5 rounded-full bg-[var(--border-strong)]">
        <RadixSlider.Range className="absolute h-full rounded-full bg-[var(--accent)]" />
      </RadixSlider.Track>
      <RadixSlider.Thumb
        aria-label={ariaLabel}
        className={[
          'block w-4 h-4 rounded-full bg-[var(--bg-island)] border-2 border-[var(--accent)]',
          'shadow-[var(--shadow-control)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        ].join(' ')}
      />
    </RadixSlider.Root>
  );
};
