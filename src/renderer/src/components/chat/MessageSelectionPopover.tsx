import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquareQuote, StickyNote } from 'lucide-react';
import { readWindowFrameHeight } from '@renderer/components/common/WindowFrame';

export interface MessageSelectionMeta {
  messageId?: string | null;
  startOffset?: number;
  endOffset?: number;
}

export interface MessageSelectionAnchor {
  getBoundingClientRect(): DOMRect;
  contextElement?: Element;
}

export interface MessageSelectionPopoverProps {
  /** 被监听文字选区的消息列表容器 */
  containerRef: React.RefObject<HTMLElement | null>;
  /** 点击「引用追问」时触发 */
  onQuoteFollowUp: (selectedText: string, meta?: MessageSelectionMeta) => void;
  /** 选区清除后，批注编辑器仍可通过锚点跟随原文。 */
  onAnnotate: (selectedText: string, meta: MessageSelectionMeta | undefined, anchor: MessageSelectionAnchor) => void;
}

interface PopoverState {
  text: string;
  messageId: string | null;
  startOffset?: number;
  endOffset?: number;
  annotationAnchor: MessageSelectionAnchor;
  rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>;
  avoidRect: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'> | null;
  left: number;
  top: number;
}

interface SelectionSnapshot {
  text: string;
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
}

function captureSelectionSnapshot(sel: Selection | null): SelectionSnapshot | null {
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const rawText =
    sel.toString() ||
    (typeof Range !== 'undefined' && range instanceof Range ? range.toString() : '');
  const text = rawText.trim();
  if (!text) return null;
  return {
    text,
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

function isSameSelectionSnapshot(a: SelectionSnapshot | null, b: SelectionSnapshot | null): boolean {
  if (!a || !b) return false;
  return (
    a.text === b.text &&
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}

const POPOVER_EST_WIDTH = 176;
const POPOVER_EST_HEIGHT = 34;
const VIEWPORT_MARGIN = 8;

function resolveElement(node: Node | null): Element | null {
  if (!node) return null;
  if (node instanceof Element) return node;
  return node.parentElement;
}

/**
 * 计算选区 Range 在 `[data-message-selectable="true"]` 根节点文本流中的准确字符偏移。
 * 忽略批注上标徽章与标记了 `[data-annotation-ignore="true"]` 的非正文 UI（如代码块栏/兜底徽章），
 * 并按 `trim()` 口径收紧首尾空白，与 `SafeTextRenderer` 的文本游标保持一一对应。
 */
export function computeSelectionOffsetsInElement(
  root: Element,
  range: Pick<Range, 'startContainer' | 'startOffset' | 'endContainer' | 'endOffset'>,
): { startOffset: number; endOffset: number } | null {
  if (!root || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
    return null;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (parent && parent.closest('[data-annotation-badge], [data-annotation-ignore="true"]')) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const segments: Array<{ node: Text; start: number; text: string }> = [];
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const text = textNode.nodeValue ?? '';
    segments.push({ node: textNode, start: total, text });
    total += text.length;
    current = walker.nextNode();
  }

  const resolveBoundary = (container: Node, offset: number): number | null => {
    for (const seg of segments) {
      if (seg.node === container) {
        return seg.start + Math.max(0, Math.min(seg.text.length, offset));
      }
    }
    if (container instanceof Element || container.nodeType === 1) {
      const children = container.childNodes;
      const clamped = Math.max(0, Math.min(children.length, offset));
      for (let i = clamped; i < children.length; i += 1) {
        const child = children[i]!;
        const hit = segments.find((s) => child === s.node || child.contains(s.node));
        if (hit) return hit.start;
      }
      for (let i = clamped - 1; i >= 0; i -= 1) {
        const child = children[i]!;
        for (let j = segments.length - 1; j >= 0; j -= 1) {
          const s = segments[j]!;
          if (child === s.node || child.contains(s.node)) {
            return s.start + s.text.length;
          }
        }
      }
      if (container === root) {
        return clamped === 0 ? 0 : total;
      }
    }
    return null;
  };

  const rawStart = resolveBoundary(range.startContainer, range.startOffset);
  const rawEnd = resolveBoundary(range.endContainer, range.endOffset);
  if (rawStart === null || rawEnd === null || rawEnd <= rawStart) {
    return null;
  }

  const fullText = segments.map((s) => s.text).join('');
  let trimmedStart = rawStart;
  let trimmedEnd = rawEnd;
  while (trimmedStart < trimmedEnd && /\s/.test(fullText[trimmedStart]!)) {
    trimmedStart += 1;
  }
  while (trimmedEnd > trimmedStart && /\s/.test(fullText[trimmedEnd - 1]!)) {
    trimmedEnd -= 1;
  }
  if (trimmedEnd <= trimmedStart) return null;
  return { startOffset: trimmedStart, endOffset: trimmedEnd };
}

/**
 * 判读当前 Range 是否落在消息正文气泡内部（`[data-message-selectable="true"]`）。
 */
export function isRangeInsideSelectableMessage(
  range: Pick<Range, 'startContainer' | 'endContainer'>,
  container: Pick<HTMLElement, 'contains'>,
): boolean {
  const startEl = resolveElement(range.startContainer);
  const endEl = resolveElement(range.endContainer);
  if (!startEl || !endEl) return false;
  if (!container.contains(startEl) || !container.contains(endEl)) return false;
  const startBubble = startEl.closest('[data-message-selectable="true"]');
  const endBubble = endEl.closest('[data-message-selectable="true"]');
  return Boolean(startBubble && endBubble);
}

/**
 * 基于选区矩形计算浮动工具条视口坐标，并做防溢出夹紧。
 */
export function computeSelectionPopoverPosition(
  rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
  viewport: { width: number; height: number },
  popoverSize: { width: number; height: number } = {
    width: POPOVER_EST_WIDTH,
    height: POPOVER_EST_HEIGHT,
  },
  frameHeight = 0,
  avoidRect: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'> | null = null,
): { left: number; top: number } {
  const minTop = Math.max(0, frameHeight) + VIEWPORT_MARGIN;
  const centerX = rect.left + rect.width / 2;
  const rawLeft = centerX - popoverSize.width / 2;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - popoverSize.width - VIEWPORT_MARGIN);
  let left = Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, rawLeft));

  const aboveTop = rect.top - popoverSize.height - VIEWPORT_MARGIN;
  const belowTop = rect.bottom + VIEWPORT_MARGIN;
  const maxTop = Math.max(minTop, viewport.height - popoverSize.height - VIEWPORT_MARGIN);
  let top = Math.min(maxTop, Math.max(minTop, aboveTop >= minTop ? aboveTop : belowTop));
  if (
    avoidRect &&
    left + popoverSize.width > avoidRect.left &&
    left < avoidRect.right &&
    top < avoidRect.bottom &&
    top + popoverSize.height > avoidRect.top
  ) {
    const aboveBoth = Math.min(rect.top, avoidRect.top) - popoverSize.height - VIEWPORT_MARGIN;
    const belowBoth = Math.max(rect.bottom, avoidRect.bottom) + VIEWPORT_MARGIN;
    const leftOfActions = avoidRect.left - popoverSize.width - VIEWPORT_MARGIN;
    const rightOfActions = avoidRect.right + VIEWPORT_MARGIN;
    if (aboveBoth >= minTop) {
      top = aboveBoth;
    } else if (belowBoth <= maxTop) {
      top = belowBoth;
    } else if (leftOfActions >= VIEWPORT_MARGIN) {
      left = leftOfActions;
    } else if (rightOfActions <= maxLeft) {
      left = rightOfActions;
    }
  }

  return { left, top };
}

/**
 * 主对话正文文字选区轻浮条（C-4 / F-11）：
 * 仅在选中消息正文内部文字时贴选区弹出「引用追问」「批注」，不拦截原生复制与右键菜单。
 */
export const MessageSelectionPopover: React.FC<MessageSelectionPopoverProps> = ({
  containerRef,
  onQuoteFollowUp,
  onAnnotate,
}) => {
  const { t } = useI18n();
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const throttleTimerRef = useRef<number | null>(null);
  const dismissedSelectionRef = useRef<SelectionSnapshot | null>(null);
  const lastSelectionSnapshotRef = useRef<SelectionSnapshot | null>(null);

  const cancelScheduledEvaluation = useCallback(() => {
    if (throttleTimerRef.current !== null) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
  }, []);

  const evaluateSelection = useCallback(() => {
    const container = containerRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.rangeCount === 0 || sel.isCollapsed) {
      lastSelectionSnapshotRef.current = null;
      setPopover(null);
      return;
    }

    const snapshot = captureSelectionSnapshot(sel);
    if (!snapshot) {
      setPopover(null);
      return;
    }

    if (isSameSelectionSnapshot(dismissedSelectionRef.current, snapshot)) {
      setPopover(null);
      return;
    }

    const text = snapshot.text;
    const range = sel.getRangeAt(0);
    if (!isRangeInsideSelectableMessage(range, container)) {
      lastSelectionSnapshotRef.current = null;
      setPopover(null);
      return;
    }

    const bounds = range.getBoundingClientRect();
    const rect = bounds.width > 0 || bounds.height > 0 ? bounds : range.getClientRects()[0];

    if (!rect) {
      lastSelectionSnapshotRef.current = null;
      setPopover(null);
      return;
    }

    lastSelectionSnapshotRef.current = snapshot;

    const startEl = resolveElement(range.startContainer);
    const selectableEl = startEl?.closest?.('[data-message-selectable="true"]') ?? null;
    const rawMsgId =
      typeof (selectableEl as Element | null)?.getAttribute === 'function'
        ? (selectableEl as Element).getAttribute('data-message-id')
        : null;
    const offsets =
      selectableEl && rawMsgId
        ? computeSelectionOffsetsInElement(selectableEl, range)
        : null;

    const selectionRect = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
    const actionsEl =
      selectableEl?.parentElement?.querySelector?.('[data-message-actions="true"]') ?? null;
    const actionsBounds =
      actionsEl && typeof actionsEl.getBoundingClientRect === 'function'
        ? actionsEl.getBoundingClientRect()
        : null;
    const avoidRect =
      actionsBounds && (actionsBounds.width > 0 || actionsBounds.height > 0)
        ? {
            left: actionsBounds.left,
            right: actionsBounds.right,
            top: actionsBounds.top,
            bottom: actionsBounds.bottom,
          }
        : null;

    const fallbackRect = {
      left: selectionRect.left,
      right: selectionRect.right,
      top: selectionRect.top,
      bottom: selectionRect.bottom,
      width: selectionRect.width,
      height: selectionRect.height,
      x: selectionRect.left,
      y: selectionRect.top,
      toJSON: () => ({
        left: selectionRect.left,
        right: selectionRect.right,
        top: selectionRect.top,
        bottom: selectionRect.bottom,
        width: selectionRect.width,
        height: selectionRect.height,
        x: selectionRect.left,
        y: selectionRect.top,
      }),
    } as DOMRect;
    const anchorContext = selectableEl ?? container;
    const isOriginalRangeVisible = () => {
      if (containerRef.current !== container || !container.contains(anchorContext)) return false;
      return [snapshot.startContainer, snapshot.endContainer].every((node) => {
        const element = resolveElement(node);
        return element && node.isConnected !== false && anchorContext.contains(element) &&
          (!element.getClientRects || element.getClientRects().length > 0);
      }) && range.startContainer === snapshot.startContainer &&
        range.endContainer === snapshot.endContainer;
    };

    const pos = computeSelectionPopoverPosition(
      selectionRect,
      {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      undefined,
      readWindowFrameHeight(),
      avoidRect,
    );
    setPopover({
      text,
      messageId: rawMsgId || null,
      ...(offsets ? offsets : {}),
      annotationAnchor: {
        getBoundingClientRect: () => {
          if (!isOriginalRangeVisible()) return new DOMRect();
          const liveRect = range.getBoundingClientRect();
          if (liveRect.width > 0 || liveRect.height > 0) {
            return liveRect;
          }
          if (anchorContext.isConnected && !range.collapsed) {
            return fallbackRect;
          }
          return liveRect;
        },
        contextElement: anchorContext,
      },
      rect: selectionRect,
      avoidRect,
      left: pos.left,
      top: pos.top,
    });
  }, [containerRef]);

  const scheduleEvaluate = useCallback(() => {
    cancelScheduledEvaluation();
    throttleTimerRef.current = window.setTimeout(() => {
      throttleTimerRef.current = null;
      evaluateSelection();
    }, 60);
  }, [cancelScheduledEvaluation, evaluateSelection]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleMouseUp = () => {
      const current = captureSelectionSnapshot(window.getSelection());
      if (
        dismissedSelectionRef.current &&
        current &&
        isSameSelectionSnapshot(dismissedSelectionRef.current, current)
      ) {
        return;
      }
      dismissedSelectionRef.current = null;
      if (current) {
        lastSelectionSnapshotRef.current = current;
      }
      scheduleEvaluate();
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        cancelScheduledEvaluation();
        dismissedSelectionRef.current =
          captureSelectionSnapshot(window.getSelection()) ??
          lastSelectionSnapshotRef.current ??
          dismissedSelectionRef.current;
        lastSelectionSnapshotRef.current = null;
        setPopover(null);
        return;
      }
      const current = captureSelectionSnapshot(window.getSelection());
      if (
        dismissedSelectionRef.current &&
        current &&
        isSameSelectionSnapshot(dismissedSelectionRef.current, current)
      ) {
        return;
      }
      dismissedSelectionRef.current = null;
      if (current) {
        lastSelectionSnapshotRef.current = current;
      }
      scheduleEvaluate();
    };
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        lastSelectionSnapshotRef.current = null;
        dismissedSelectionRef.current = null;
        scheduleEvaluate();
        return;
      }
      const current = captureSelectionSnapshot(sel);
      if (!current) {
        scheduleEvaluate();
        return;
      }
      if (
        dismissedSelectionRef.current &&
        isSameSelectionSnapshot(dismissedSelectionRef.current, current)
      ) {
        return;
      }
      lastSelectionSnapshotRef.current = current;
      dismissedSelectionRef.current = null;
      scheduleEvaluate();
    };
    const handleResize = () => {
      cancelScheduledEvaluation();
      dismissedSelectionRef.current =
        captureSelectionSnapshot(window.getSelection()) ??
        lastSelectionSnapshotRef.current ??
        dismissedSelectionRef.current;
      setPopover(null);
    };
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      cancelScheduledEvaluation();
      dismissedSelectionRef.current =
        captureSelectionSnapshot(window.getSelection()) ??
        lastSelectionSnapshotRef.current ??
        dismissedSelectionRef.current;
      lastSelectionSnapshotRef.current = null;
      setPopover(null);
    };

    container.addEventListener('mouseup', handleMouseUp);
    container.addEventListener('keyup', handleKeyUp);
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('keydown', handleWindowKeyDown);
    window.addEventListener('resize', handleResize);

    return () => {
      container.removeEventListener('mouseup', handleMouseUp);
      container.removeEventListener('keyup', handleKeyUp);
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('keydown', handleWindowKeyDown);
      window.removeEventListener('resize', handleResize);
      cancelScheduledEvaluation();
    };
  }, [cancelScheduledEvaluation, containerRef, scheduleEvaluate]);

  useEffect(() => {
    if (!popover) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (popoverRef.current?.contains(event.target as Node)) return;
      cancelScheduledEvaluation();
      lastSelectionSnapshotRef.current = null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setPopover(null);
      } else {
        // 点击外部开启新选区时先收起，mouseup 后会重新评估
        setPopover(null);
      }
    };
    const handleScroll = () => {
      cancelScheduledEvaluation();
      setPopover(null);
    };

    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [cancelScheduledEvaluation, popover]);

  useEffect(() => {
    const el = popoverRef.current;
    if (!popover || !el) return;
    // 布局尺寸不受浮层缩放影响，避免动画期间误算固定坐标。
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    if (width <= 0 || height <= 0) return;
    const nextPos = computeSelectionPopoverPosition(
      popover.rect,
      {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      { width, height },
      readWindowFrameHeight(),
      popover.avoidRect,
    );
    if (Math.abs(nextPos.left - popover.left) > 0.5 || Math.abs(nextPos.top - popover.top) > 0.5) {
      setPopover((prev) =>
        prev ? { ...prev, left: nextPos.left, top: nextPos.top } : prev,
      );
    }
  }, [popover]);

  if (!popover || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={popoverRef}
      role="toolbar"
      aria-label={t('chat.selectionActions')}
      data-testid="message-selection-popover"
      data-state="open"
      style={{
        left: `${popover.left}px`,
        top: `${popover.top}px`,
        '--overlay-origin': popover.top < popover.rect.top ? 'center bottom' : 'center top',
      } as React.CSSProperties}
      className="overlay-anim fixed z-[60] inline-flex items-center gap-0.5 p-1 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[var(--shadow-popover)]"
    >
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          const text = popover.text;
          const messageId = popover.messageId;
          const meta: MessageSelectionMeta | undefined =
            messageId || typeof popover.startOffset === 'number'
              ? {
                  ...(messageId ? { messageId } : {}),
                  ...(typeof popover.startOffset === 'number'
                    ? { startOffset: popover.startOffset, endOffset: popover.endOffset }
                    : {}),
                }
              : undefined;
          lastSelectionSnapshotRef.current = null;
          dismissedSelectionRef.current = null;
          setPopover(null);
          window.getSelection()?.removeAllRanges();
          if (meta) {
            onQuoteFollowUp(text, meta);
          } else {
            onQuoteFollowUp(text);
          }
        }}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors duration-[var(--duration-micro)]"
      >
        <MessageSquareQuote className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
        <span>{t('chat.selectionQuote')}</span>
      </button>
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          const text = popover.text;
          const messageId = popover.messageId;
          const meta: MessageSelectionMeta | undefined =
            messageId || typeof popover.startOffset === 'number'
              ? {
                  ...(messageId ? { messageId } : {}),
                  ...(typeof popover.startOffset === 'number'
                    ? { startOffset: popover.startOffset, endOffset: popover.endOffset }
                    : {}),
                }
              : undefined;
          lastSelectionSnapshotRef.current = null;
          dismissedSelectionRef.current = null;
          setPopover(null);
          window.getSelection()?.removeAllRanges();
          onAnnotate(text, meta, popover.annotationAnchor);
        }}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-tag)] text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors duration-[var(--duration-micro)]"
      >
        <StickyNote className="icon-14 text-[var(--text-secondary)]" aria-hidden="true" />
        <span>{t('chat.selectionAnnotate')}</span>
      </button>
    </div>,
    document.body,
  );
};
