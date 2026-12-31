import { t } from '@shared/i18n';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import type { ReasoningSliderEffect } from '@shared/desktop';

/** 轨道高度与旋钮直径共用同一刻度：旋钮圆心只在两端内缩半个直径的区间里移动。 */
const TRACK_HEIGHT = 28;
const KNOB_SIZE = TRACK_HEIGHT;

const REASONING_SLIDER_EFFECTS = ['huaxin', 'stars', 'petals', 'aurora', 'minimal'] as const satisfies readonly ReasoningSliderEffect[];

export function getReasoningSliderEffects() {
  return REASONING_SLIDER_EFFECTS.map((value) => ({
    value,
    label: t(`chat.reasoningEffect.${value}.label`),
    hint: t(`chat.reasoningEffect.${value}.hint`),
  }));
}

export const REASONING_EFFECT_PALETTE: Record<
  ReasoningSliderEffect,
  { from: string; mid?: string; to: string; text: string; particle: string }
> = {
  huaxin: {
    from: 'var(--effort-huaxin-from)',
    mid: 'var(--effort-huaxin-mid)',
    to: 'var(--effort-huaxin-to)',
    text: 'var(--effort-huaxin-text)',
    particle: 'var(--effort-huaxin-particle)',
  },
  stars: {
    from: 'var(--effort-stars-from)',
    to: 'var(--effort-stars-to)',
    text: 'var(--effort-stars-text)',
    particle: 'var(--effort-particle)',
  },
  petals: {
    from: 'var(--effort-petals-from)',
    to: 'var(--effort-petals-to)',
    text: 'var(--effort-petals-text)',
    particle: 'var(--effort-particle)',
  },
  aurora: {
    from: 'var(--effort-aurora-from)',
    to: 'var(--effort-aurora-to)',
    text: 'var(--effort-aurora-text)',
    particle: 'var(--effort-particle)',
  },
  minimal: {
    from: 'var(--effort-minimal-from)',
    to: 'var(--effort-minimal-to)',
    text: 'var(--effort-minimal-text)',
    particle: 'transparent',
  },
};

const MAX_PARTICLE_COUNT = 18;

function particleCountFor(energy: number): number {
  if (energy <= 0) return 0;
  if (energy < 0.45) return 8;
  if (energy < 0.95) return 12;
  return MAX_PARTICLE_COUNT;
}

function seededFraction(index: number, salt: number): number {
  const value = Math.sin(index * 127.1 + salt * 311.7) * 43758.5453;
  return value - Math.floor(value);
}

export interface ReasoningEffortSliderProps {
  levels: string[];
  /** 当前显式档位；null 表示仍用服务商默认。 */
  value: string | null;
  effect: ReasoningSliderEffect;
  reducedMotion?: boolean;
  onChange: (effort: string) => void;
  ariaLabel?: string;
  className?: string;
  /** 设置页预览用：只展示当前档位，不响应指针/键盘。 */
  interactive?: boolean;
}

export const ReasoningEffortSlider: React.FC<ReasoningEffortSliderProps> = ({
  levels,
  value,
  effect,
  reducedMotion = false,
  onChange,
  ariaLabel,
  className = '',
  interactive = true,
}) => {
  const { t } = useI18n();
  const trackRef = useRef<HTMLDivElement | null>(null);
  // 拖动过程中旋钮与填充连续跟手，松手后吸附到最近档位并提交档位。
  const pointerRef = useRef<number | null>(null);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const palette = REASONING_EFFECT_PALETTE[effect];
  const maxIndex = Math.max(0, levels.length - 1);
  const currentIndex = value ? Math.max(0, levels.indexOf(value)) : 0;
  const levelPct = maxIndex === 0 ? 0 : currentIndex / maxIndex;
  const pct = dragPct ?? levelPct;
  const energy = pct <= 0.4 ? 0 : (pct - 0.4) / 0.6;

  const commitIndex = useCallback(
    (index: number) => {
      const next = levels[Math.min(maxIndex, Math.max(0, index))];
      if (next && next !== value) onChange(next);
    },
    [levels, maxIndex, onChange, value],
  );

  const pctAt = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el) return levelPct;
      const rect = el.getBoundingClientRect();
      const usable = Math.max(0, rect.width - KNOB_SIZE);
      const offset = Math.min(Math.max(clientX - rect.left - KNOB_SIZE / 2, 0), usable);
      return usable === 0 ? 0 : offset / usable;
    },
    [levelPct],
  );

  const indexAt = useCallback(
    (clientX: number): number => Math.round(pctAt(clientX) * maxIndex),
    [maxIndex, pctAt],
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || pointerRef.current !== null) return;
    pointerRef.current = event.pointerId;
    // 合成指针事件（自动化验收）可能没有活动指针，捕获失败不应阻断落档。
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // ignore：没有活动指针时仍按点击位置落档
    }
    setDragPct(pctAt(event.clientX));
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    // 悬停最近档位：距离节点中心 10px 内放大，便于确认落在哪一档。
    const rect = event.currentTarget.getBoundingClientRect();
    const usable = Math.max(0, rect.width - KNOB_SIZE);
    let nearest: number | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index <= maxIndex; index += 1) {
      const centerX = rect.left + KNOB_SIZE / 2 + (maxIndex === 0 ? 0 : (index / maxIndex) * usable);
      const distance = Math.abs(event.clientX - centerX);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = index;
      }
    }
    setHoverIndex(nearestDistance <= 10 ? nearest : null);

    if (pointerRef.current === event.pointerId) setDragPct(pctAt(event.clientX));
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (pointerRef.current !== event.pointerId) return;
    pointerRef.current = null;
    if (event.type === 'pointerup') commitIndex(indexAt(event.clientX));
    setDragPct(null);
    setHoverIndex(null);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault();
      commitIndex(currentIndex - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault();
      commitIndex(currentIndex + 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      commitIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      commitIndex(maxIndex);
    }
  };

  const particles = useMemo(
    () =>
      Array.from({ length: MAX_PARTICLE_COUNT }, (_, index) => ({
        top: 8 + seededFraction(index, 1) * 78,
        delay: -seededFraction(index, 2) * 6,
        duration: 4.2 + seededFraction(index, 3) * 3.2,
        scale: 0.55 + seededFraction(index, 4) * 0.45,
      })),
    [],
  );

  if (levels.length < 2) return null;

  const valueLabel = value ?? t('chat.modelDefault');
  const sliderLabel = ariaLabel ?? t('chat.modelReasoningLevel');
  const particleCount = particleCountFor(energy);
  const fillWidth = `calc(${KNOB_SIZE / 2}px + ${pct} * (100% - ${KNOB_SIZE}px))`;
  const knobLeft = `calc(${pct} * (100% - ${KNOB_SIZE}px))`;
  const fillGradient = palette.mid
    ? `linear-gradient(90deg, ${palette.from}, ${palette.mid} 52%, ${palette.to})`
    : `linear-gradient(90deg, ${palette.from}, ${palette.to})`;
  const durationFactor = reducedMotion ? 2.6 : 1;
  const positionTransition = reducedMotion || dragPct !== null
    ? 'none'
    : 'left 120ms ease-out, width 120ms ease-out';
  const dotTransition = reducedMotion
    ? 'none'
    : 'transform 120ms ease-out, opacity 120ms ease-out';

  return (
    <div
      ref={trackRef}
      {...(interactive
        ? {
            role: 'slider',
            tabIndex: 0,
            'aria-label': sliderLabel,
            'aria-valuemin': 0,
            'aria-valuemax': maxIndex,
            'aria-valuenow': currentIndex,
            'aria-valuetext': valueLabel,
            'aria-orientation': 'horizontal' as const,
            onPointerDown: handlePointerDown,
            onPointerMove: handlePointerMove,
            onPointerUp: endDrag,
            onPointerCancel: endDrag,
            onPointerLeave: () => {
              if (dragPct === null) setHoverIndex(null);
            },
            onLostPointerCapture: endDrag,
            onKeyDown: handleKeyDown,
          }
        : { role: 'img', 'aria-label': t('chat.modelPreviewLabel', { label: sliderLabel, value: valueLabel }) })}
      data-effect={effect}
      data-reduced={reducedMotion ? 'true' : undefined}
      className={[
        'reasoning-slider relative w-full touch-none select-none rounded-full',
        'bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden',
        interactive
          ? 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]'
          : 'cursor-default',
        className,
      ].join(' ')}
      style={{ height: TRACK_HEIGHT }}
    >
      <div
        className="absolute inset-y-0 left-0 rounded-full"
        style={{
          width: fillWidth,
          background: fillGradient,
          transition: positionTransition,
        }}
      />

      {effect !== 'minimal' && energy > 0 ? (
        <div
          aria-hidden="true"
          className="absolute inset-y-0 left-0 overflow-hidden rounded-full"
          style={{ width: fillWidth, opacity: energy }}
        >
          {effect === 'huaxin' ? (
            <>
              <span
                className="reasoning-slider-huaxin-orbit"
                style={{ animationDuration: `${3.4 * durationFactor}s` }}
              />
              {particles.slice(0, particleCount).map((particle, index) => {
                const isPetal = index % 3 === 0;
                return (
                  <span
                    key={index}
                    className={
                      isPetal ? 'reasoning-slider-petal' : 'reasoning-slider-star'
                    }
                    style={{
                      top: `${particle.top}%`,
                      left: 0,
                      animationDelay: `${particle.delay}s`,
                      animationDuration: `${particle.duration * durationFactor}s`,
                      transform: isPetal ? undefined : `scale(${particle.scale})`,
                      width: isPetal ? 4 + particle.scale * 1.8 : undefined,
                      height: isPetal ? 3 + particle.scale * 1.5 : undefined,
                      backgroundColor:
                        index % 2 === 0 ? palette.particle : 'var(--accent-rose)',
                    }}
                  />
                );
              })}
            </>
          ) : effect === 'aurora' ? (
            <>
              <span
                className="reasoning-slider-sweep"
                style={{ animationDuration: `${2.8 * durationFactor}s` }}
              />
              {particles.slice(0, particleCount).map((particle, index) => (
                <span
                  key={index}
                  className="reasoning-slider-star"
                  style={{
                    top: `${particle.top}%`,
                    left: 0,
                    animationDelay: `${particle.delay}s`,
                    animationDuration: `${particle.duration * durationFactor}s`,
                    transform: `scale(${particle.scale})`,
                    backgroundColor: palette.particle,
                  }}
                />
              ))}
            </>
          ) : (
            particles.slice(0, particleCount).map((particle, index) => (
              <span
                key={index}
                className={
                  effect === 'petals' ? 'reasoning-slider-petal' : 'reasoning-slider-star'
                }
                style={{
                  top: `${particle.top}%`,
                  left: 0,
                  animationDelay: `${particle.delay}s`,
                  animationDuration: `${particle.duration * durationFactor}s`,
                  transform: effect === 'petals' ? undefined : `scale(${particle.scale})`,
                  width: effect === 'petals' ? 4 + particle.scale * 2 : undefined,
                  height: effect === 'petals' ? 3 + particle.scale * 2 : undefined,
                  backgroundColor: palette.particle,
                }}
              />
            ))
          )}
        </div>
      ) : null}

      {Array.from({ length: maxIndex + 1 }, (_, index) => {
        const dotPct = maxIndex === 0 ? 0 : index / maxIndex;
        const reached = dotPct <= pct + 0.001;
        return (
          <span
            key={index}
            aria-hidden="true"
            className="absolute top-1/2 rounded-full pointer-events-none"
            style={{
              width: 4,
              height: 4,
              left: `calc(${KNOB_SIZE / 2}px + ${dotPct} * (100% - ${KNOB_SIZE}px))`,
              transform: `translate(-50%, -50%) scale(${hoverIndex === index ? 1.75 : 1})`,
              backgroundColor: reached ? 'var(--bg-elevated)' : 'var(--text-muted)',
              opacity: hoverIndex === index ? 1 : reached ? 0.7 : 0.45,
              transition: dotTransition,
            }}
          />
        );
      })}

      <div
        aria-hidden="true"
        className="absolute top-0 rounded-full border border-[var(--text-muted)] bg-[var(--bg-elevated)] shadow-[var(--shadow-knob)]"
        style={{
          width: KNOB_SIZE,
          height: KNOB_SIZE,
          left: knobLeft,
          transition: positionTransition,
        }}
      />
    </div>
  );
};
