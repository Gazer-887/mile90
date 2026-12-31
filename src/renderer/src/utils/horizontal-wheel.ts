import type React from 'react';

type WheelDelta = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode'>;

function scrollHorizontally(element: HTMLElement, event: WheelDelta): boolean {
  const maxScrollLeft = element.scrollWidth - element.clientWidth;
  if (maxScrollLeft <= 1 || element.scrollHeight - element.clientHeight > 1) return false;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return false;

  const delta = event.deltaMode === 1
    ? event.deltaY * 32
    : event.deltaMode === 2
      ? event.deltaY * element.clientWidth
      : event.deltaY;
  const next = Math.max(0, Math.min(maxScrollLeft, element.scrollLeft + delta));
  if (next === element.scrollLeft) return false;
  element.scrollLeft = next;
  return true;
}

/** React 的滚轮监听是被动的，适用于不需要阻止外层纵滚的页签条。 */
export function handleHorizontalWheel(event: React.WheelEvent<HTMLElement>): void {
  scrollHorizontally(event.currentTarget, event);
}

/** 纵向页面内的横滚区域需要在外层滚动前接住鼠标滚轮。到达边缘后交回外层。 */
export function attachHorizontalWheel(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined;
  const onWheel = (event: WheelEvent) => {
    if (scrollHorizontally(element, event) && event.cancelable) event.preventDefault();
  };
  element.addEventListener('wheel', onWheel, { passive: false });
  return () => element.removeEventListener('wheel', onWheel);
}
