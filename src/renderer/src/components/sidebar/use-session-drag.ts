import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { sessionCanvasDrop, type SessionCanvasDrop } from './session-order';

type Drop =
  | { kind: 'order'; id: string; side: 'before' | 'after'; left: number; top: number; width: number }
  | { kind: SessionCanvasDrop; rect?: DOMRect }
  | { kind: 'none' };

interface Drag {
  title: string;
  x: number;
  y: number;
  drop: Drop;
}

export function useSessionDrag(
  onOrder: (container: string, id: string, target: string, side: 'before' | 'after') => void,
  onCanvas?: (id: string, drop: SessionCanvasDrop, screenPoint?: { x: number; y: number }) => void,
) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const blockClick = useRef<string | null>(null);
  const clickTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    cancelRef.current?.();
    window.clearTimeout(clickTimer.current);
  }, []);

  const consumeClick = (id: string): boolean => {
    if (blockClick.current !== id) return false;
    blockClick.current = null;
    return true;
  };

  const start = (
    event: ReactPointerEvent<HTMLDivElement>, id: string, container: string, title: string,
  ) => {
    if (event.button !== 0 || !event.isPrimary || event.pointerType === 'touch' ||
        (event.target instanceof Element && event.target.closest('button, input, [role=menuitem]'))) return;
    const originX = event.clientX;
    const originY = event.clientY;
    const pointerId = event.pointerId;
    const source = event.currentTarget;
    let active = false;
    let frame: number | undefined;

    const hit = (pointer: PointerEvent): Drop => {
      const { clientX: x, clientY: y } = pointer;
      if (onCanvas && (pointer.shiftKey || x <= -24 || y <= -24 ||
          x >= window.innerWidth + 24 || y >= window.innerHeight + 24)) return { kind: 'window' };
      const element = document.elementFromPoint(x, y);
      const row = element?.closest<HTMLElement>('[data-session-sort-id]');
      if (row?.dataset.sessionContainer === container && row.dataset.sessionSortId && row.dataset.sessionSortId !== id) {
        const rect = row.getBoundingClientRect();
        const before = y < rect.top + rect.height / 2;
        return { kind: 'order', id: row.dataset.sessionSortId, side: before ? 'before' : 'after',
          left: rect.left, top: before ? rect.top : rect.bottom, width: rect.width };
      }
      const canvas = element?.closest<HTMLElement>('[data-session-drop-canvas]');
      if (!canvas || !onCanvas) return { kind: 'none' };
      const rect = canvas.getBoundingClientRect();
      return { kind: sessionCanvasDrop((x - rect.left) / rect.width, rect.width), rect };
    };

    const cleanup = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', cleanup);
      if (source.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId);
      setDrag(null);
      cancelRef.current = null;
      if (!active) return;
      blockClick.current = id;
      window.clearTimeout(clickTimer.current);
      clickTimer.current = window.setTimeout(() => { blockClick.current = null; }, 0);
    };

    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      if (!active) {
        if (Math.hypot(pointer.clientX - originX, pointer.clientY - originY) < 5) return;
        active = true;
        try { source.setPointerCapture(pointerId); } catch { /* 指针可能已在窗口外。 */ }
        window.getSelection()?.removeAllRanges();
      }
      pointer.preventDefault();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        setDrag({ title, x: pointer.clientX, y: pointer.clientY, drop: hit(pointer) });
      });
    };

    const end = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      const drop = active ? hit(pointer) : null;
      cleanup();
      if (drop?.kind === 'order') onOrder(container, id, drop.id, drop.side);
      else if (drop && drop.kind !== 'none') onCanvas?.(id, drop.kind, { x: pointer.screenX, y: pointer.screenY });
    };

    const cancel = (pointer: PointerEvent) => {
      if (pointer.pointerId === pointerId) cleanup();
    };

    const key = (keyboard: KeyboardEvent) => {
      if (keyboard.key !== 'Escape') return;
      if (active) {
        keyboard.preventDefault();
        keyboard.stopImmediatePropagation();
      }
      cleanup();
    };

    cancelRef.current?.();
    cancelRef.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', cleanup);
  };

  return { drag, start, consumeClick };
}
