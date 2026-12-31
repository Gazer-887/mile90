import React, { useLayoutEffect, useRef } from 'react';

export function SlidingIndicator({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const indicator = ref.current;
    const container = indicator?.parentElement;
    if (!indicator || !container) return;
    let active: HTMLElement | null = null;
    let firstFrame: number | undefined;
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;

    function measure() {
      if (!indicator || !container) return;
      const target = container.querySelector<HTMLElement>('[data-sliding-active="true"]');
      if (target !== active) {
        if (active) resize?.unobserve(active);
        if (target) resize?.observe(target);
        active = target;
      }
      if (!target) {
        indicator.style.opacity = '0';
        return;
      }
      const bounds = target.getBoundingClientRect();
      if (!bounds.width || !bounds.height) {
        indicator.style.opacity = '0';
        return;
      }
      const parent = container.getBoundingClientRect();
      const x = bounds.left - parent.left + container.scrollLeft - container.clientLeft;
      const y = bounds.top - parent.top + container.scrollTop - container.clientTop;
      indicator.style.width = `${bounds.width}px`;
      indicator.style.height = `${bounds.height}px`;
      indicator.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      indicator.style.opacity = '1';
      if (!indicator.dataset.positioned && firstFrame === undefined) {
        firstFrame = window.requestAnimationFrame(() => { indicator.dataset.positioned = 'true'; });
      }
    }

    measure();
    resize?.observe(container);
    const mutation = typeof MutationObserver === 'function' ? new MutationObserver(measure) : null;
    mutation?.observe(container, { childList: true, subtree: true, attributeFilter: ['data-sliding-active'] });
    container.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      delete indicator.dataset.positioned;
      if (firstFrame !== undefined) window.cancelAnimationFrame(firstFrame);
      mutation?.disconnect();
      resize?.disconnect();
      container.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, []);

  return <span ref={ref} aria-hidden="true" className={`sliding-indicator rounded-[var(--radius-control)] ${className}`} />;
}
