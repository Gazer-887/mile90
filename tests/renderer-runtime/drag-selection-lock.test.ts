import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasCrossedDragThreshold,
  installDragSelectionLock,
  isDragSelectionTarget,
} from '../../src/renderer/src/utils/drag-selection-lock';

class FakeElement extends EventTarget {
  constructor(private readonly marker = 'data-drag-handle') {
    super();
  }

  closest(selector: string) {
    return selector.includes(this.marker) ? this : null;
  }

  matches(selector: string) {
    return selector === this.marker;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('拖拽选区锁', () => {
  it('只有拖拽类控件越过阈值才锁定，普通文字区域不锁定', () => {
    vi.stubGlobal('Element', FakeElement);
    const handle = new FakeElement();
    expect(isDragSelectionTarget(handle)).toBe(true);
    expect(isDragSelectionTarget(new FakeElement('[role="separator"]'))).toBe(true);
    expect(isDragSelectionTarget(new FakeElement('[data-session-sort-id]'))).toBe(true);
    expect(isDragSelectionTarget(new FakeElement('input[type="range"]'))).toBe(true);
    expect(isDragSelectionTarget({} as EventTarget)).toBe(false);
    expect(hasCrossedDragThreshold(0, 0, 5, 0)).toBe(false);
    expect(hasCrossedDragThreshold(0, 0, 7, 0)).toBe(true);
  });

  it.each(['pointerup', 'pointercancel', 'blur'])('锁定后挂根标记并清空选区，%s 后解除', (endEvent) => {
    const root = { dataset: {} as Record<string, string> };
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const addEventListener = (type: string, fn: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    };
    const removeEventListener = (type: string, fn: (event: Event) => void) => {
      listeners.get(type)?.delete(fn);
    };
    const clear = vi.fn();
    vi.stubGlobal('document', { documentElement: root });
    vi.stubGlobal('Element', FakeElement);
    vi.stubGlobal('window', {
      addEventListener,
      removeEventListener,
      getSelection: () => ({ removeAllRanges: clear }),
    });

    const uninstall = installDragSelectionLock();
    const down = {
      isPrimary: true, button: 0, pointerId: 1, clientX: 0, clientY: 0, target: new FakeElement(),
    } as unknown as PointerEvent;
    listeners.get('pointerdown')!.forEach((fn) => fn(down));
    expect(root.dataset.dragging).toBeUndefined();

    const move = { pointerId: 1, clientX: 10, clientY: 0 } as PointerEvent;
    listeners.get('pointermove')!.forEach((fn) => fn(move));
    expect(root.dataset.dragging).toBe('true');
    expect(clear).toHaveBeenCalledTimes(1);

    listeners.get('pointercancel')!.forEach((fn) => fn({ pointerId: 2 } as PointerEvent));
    expect(root.dataset.dragging).toBe('true');
    listeners.get(endEvent)!.forEach((fn) => fn({ pointerId: 1 } as PointerEvent));
    expect(root.dataset.dragging).toBeUndefined();

    listeners.get('dragstart')!.forEach((fn) => fn({ target: new FakeElement('plain-text') } as unknown as DragEvent));
    expect(root.dataset.dragging).toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(1);

    listeners.get('dragstart')!.forEach((fn) => fn({ target: new FakeElement('[draggable="true"]') } as unknown as DragEvent));
    expect(root.dataset.dragging).toBe('true');
    listeners.get('dragend')!.forEach((fn) => fn(new Event('dragend')));
    expect(root.dataset.dragging).toBeUndefined();
    uninstall();
  });
});
