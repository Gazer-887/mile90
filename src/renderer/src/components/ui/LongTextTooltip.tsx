import React, { useCallback, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { readWindowFrameHeight } from '@renderer/components/common/WindowFrame';
import { PortalContainerContext } from './PortalContainerContext';

const GAP = 8;
const VIEWPORT_INSET = 12;
const MAX_HEIGHT = 240;
const HOVER_GRACE_MS = 150;
let dismissActiveTooltip: (() => void) | undefined;

function positionTooltip(card: HTMLElement, trigger: HTMLElement, boundary?: HTMLElement | null): void {
  const anchor = trigger.getBoundingClientRect();
  const limits = boundary?.getBoundingClientRect();
  const minTop = Math.max(readWindowFrameHeight() + VIEWPORT_INSET, limits?.top ?? 0);
  const maxBottom = Math.min(window.innerHeight - VIEWPORT_INSET, limits ? limits.bottom - GAP : Infinity);
  const above = Math.max(0, anchor.top - GAP - minTop);
  const below = Math.max(0, maxBottom - anchor.bottom - GAP);
  card.style.maxHeight = `${MAX_HEIGHT}px`;
  const naturalHeight = card.offsetHeight;
  const placeAbove = naturalHeight <= above || (naturalHeight > below && above >= below);
  card.style.maxHeight = `${Math.min(MAX_HEIGHT, placeAbove ? above : below)}px`;
  card.style.top = `${placeAbove ? anchor.top - GAP - card.offsetHeight : anchor.bottom + GAP}px`;
  card.style.left = `${Math.max(VIEWPORT_INSET, Math.min(anchor.left, window.innerWidth - card.offsetWidth - VIEWPORT_INSET))}px`;
  card.style.setProperty('--overlay-origin', placeAbove ? 'left bottom' : 'left top');
}

export function LongTextTooltip({ text, label, boundary, children }: {
  text: string;
  label?: string;
  boundary?: React.RefObject<HTMLElement | null>;
  children: React.ReactElement<React.HTMLAttributes<HTMLElement>>;
}): React.ReactNode {
  const id = useId();
  const portalContainer = useContext(PortalContainerContext);
  const cardRef = useRef<HTMLSpanElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const hasText = text.trim().length > 0;

  const cancelHide = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
  }, []);
  const dismiss = useCallback(() => {
    cancelHide();
    setTrigger(null);
  }, [cancelHide]);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!trigger || !card) return;

    dismissActiveTooltip?.();
    dismissActiveTooltip = dismiss;
    // 顶层浮卡越过普通覆盖层，挂在工作区仍可继承主题令牌。
    card.showPopover();
    positionTooltip(card, trigger, boundary?.current);
    card.scrollTop = 0;

    const dismissOutside = (event: Event): void => {
      if (!(event.target instanceof Node && card.contains(event.target))) dismiss();
    };
    function onEscape(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      // 批注列表内先关闭浮卡，第二次 Esc 交给父级 Popover。
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
    window.addEventListener('scroll', dismissOutside, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('pointerdown', dismissOutside, true);
    window.addEventListener('keydown', onEscape, true);
    return () => {
      cancelHide();
      if (dismissActiveTooltip === dismiss) dismissActiveTooltip = undefined;
      card.hidePopover();
      window.removeEventListener('scroll', dismissOutside, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('pointerdown', dismissOutside, true);
      window.removeEventListener('keydown', onEscape, true);
    };
  }, [trigger, text, label, boundary, portalContainer, cancelHide, dismiss]);

  if (!hasText) return children;

  function show(anchor: HTMLElement): void {
    cancelHide();
    setTrigger(anchor);
  }
  function scheduleHide(): void {
    cancelHide();
    if (!trigger?.matches(':focus-visible')) {
      hideTimer.current = window.setTimeout(dismiss, HOVER_GRACE_MS);
    }
  }

  const anchor = React.cloneElement(children, {
    'aria-describedby': [children.props['aria-describedby'], id].filter(Boolean).join(' '),
    tabIndex: children.props.tabIndex ?? (children.type === 'button' ? undefined : 0),
    onMouseEnter: (event) => show(event.currentTarget),
    onMouseLeave: scheduleHide,
    onFocus: (event) => {
      if (event.currentTarget.matches(':focus-visible')) show(event.currentTarget);
    },
    onBlur: () => {
      if (!cardRef.current?.matches(':hover')) dismiss();
    },
    onClick: (event) => {
      dismiss();
      children.props.onClick?.(event);
    },
    onKeyDown: (event) => {
      const card = cardRef.current;
      const direction = { ArrowUp: -1, PageUp: -1, ArrowDown: 1, PageDown: 1 }[event.key];
      if (!trigger || !card || !direction || card.scrollHeight <= card.clientHeight) return;
      event.preventDefault();
      card.scrollTop += direction * (event.key.startsWith('Page') ? card.clientHeight : 24);
    },
  });
  const card = (
    <span
      id={id}
      role="tooltip"
      popover="manual"
      ref={cardRef}
      data-long-text-tooltip=""
      data-state={trigger ? 'open' : undefined}
      onMouseEnter={cancelHide}
      onMouseLeave={scheduleHide}
      className="overlay-anim fixed m-0 w-[min(420px,calc(100vw-24px))] overflow-y-auto overscroll-contain thin-scrollbar select-text rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-3 text-[length:var(--fs-xs)] text-[var(--text-primary)] shadow-[var(--shadow-popover)]"
      style={{ inset: 'auto' }}
    >
      {label ? (
        <span className="mb-1.5 block break-words text-[length:var(--fs-count)] font-medium text-[var(--text-muted)]">
          {label}
        </span>
      ) : null}
      <span className="block whitespace-pre-wrap break-words leading-5">{text}</span>
    </span>
  );
  const container = portalContainer ?? (typeof document === 'undefined' ? undefined : document.body);
  return <>{anchor}{container ? createPortal(card, container) : card}</>;
}
