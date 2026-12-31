const DRAG_THRESHOLD_PX = 6;
const DRAG_TARGET_SELECTOR = [
  '[data-drag-handle]',
  '[data-panel-drag-handle]',
  '[data-wallpaper-crop]',
  '[data-workbench-tab-id]',
  '[data-session-sort-id]',
  '[role="separator"][aria-label]',
  '[draggable="true"]',
  '[role="slider"]',
  'input[type="range"]',
  '[data-orientation]:has(> span > [role="slider"])',
].join(',');

export function isDragSelectionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const handle = target.closest(DRAG_TARGET_SELECTOR);
  if (!handle) return false;
  if (target.closest('[data-tab-action]')) return false;
  if (!handle.matches('[data-session-sort-id]')) return true;
  const control = target.closest('button, input, [role="menuitem"]');
  return !control || !handle.contains(control);
}

export function hasCrossedDragThreshold(startX: number, startY: number, x: number, y: number): boolean {
  return Math.hypot(x - startX, y - startY) >= DRAG_THRESHOLD_PX;
}

/** 全局拖拽选区锁：只有拖拽类控件越过阈值才禁用选区，普通文字划选不受影响。 */
export function installDragSelectionLock(): () => void {
  let start: { pointerId: number; x: number; y: number } | null = null;
  let locked = false;
  const root = document.documentElement;
  const clearSelection = () => window.getSelection()?.removeAllRanges();
  const lock = () => {
    if (locked) return;
    locked = true;
    root.dataset.dragging = 'true';
    clearSelection();
  };
  const unlock = () => {
    start = null;
    if (!locked) return;
    locked = false;
    delete root.dataset.dragging;
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || !isDragSelectionTarget(event.target)) return;
    start = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!start || start.pointerId !== event.pointerId) return;
    if (hasCrossedDragThreshold(start.x, start.y, event.clientX, event.clientY)) lock();
  };
  const onPointerEnd = (event: PointerEvent) => {
    if (start?.pointerId === event.pointerId) unlock();
  };
  const onDragStart = (event: DragEvent) => {
    if (event.target instanceof Element && event.target.closest('[draggable="true"]')) lock();
  };
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerEnd, true);
  window.addEventListener('pointercancel', onPointerEnd, true);
  window.addEventListener('blur', unlock);
  window.addEventListener('dragstart', onDragStart, true);
  window.addEventListener('dragend', unlock, true);
  return () => {
    unlock();
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerEnd, true);
    window.removeEventListener('pointercancel', onPointerEnd, true);
    window.removeEventListener('blur', unlock);
    window.removeEventListener('dragstart', onDragStart, true);
    window.removeEventListener('dragend', unlock, true);
  };
}
