import { isShortcutComposing } from './shortcut-engine';

const dialogs = '[role="dialog"]:not([inert]):not([aria-hidden="true"]):not([data-panel-closing="true"]):not([data-state="closed"]), [role="alertdialog"]:not([inert]):not([aria-hidden="true"]):not([data-panel-closing="true"]):not([data-state="closed"])';

function isNonModalDialogSurface(node: Element): boolean {
  return node.getAttribute?.('data-escape-ignore') === 'true' ||
    Boolean(node.hasAttribute?.('data-approval-pager') || node.hasAttribute?.('data-voice-composer-panel'));
}

export function isUpperMenuOrPopoverOpen(doc: Document): boolean {
  return Array.from(doc.querySelectorAll('[data-radix-popper-content-wrapper]')).some(node =>
    node.querySelector('[data-state="open"]') || node.querySelector('[role="menu"]') || node.querySelector('[role="listbox"]'),
  ) || Boolean(doc.querySelector?.('[data-long-text-tooltip][data-state="open"], .long-text-chip-popover, [role="menu"][data-state="open"]'));
}

export function isNestedDialogOpen(doc: Document, selfRoot?: Element | null): boolean {
  return Array.from(doc.querySelectorAll(dialogs)).some(node =>
    node !== selfRoot && !(selfRoot && node.contains?.(selfRoot)) && !isNonModalDialogSurface(node));
}

export function shouldYieldTabForLayer(
  event: KeyboardEvent, selfRoot?: Element | null, doc = document,
): boolean {
  if (isShortcutComposing(event) || isNestedDialogOpen(doc, selfRoot)) return true;
  return Array.from(doc.querySelectorAll('[data-radix-popper-content-wrapper]')).some(node =>
    node.querySelector('[data-state="open"]') || node.querySelector('[role="menu"]'));
}

export function shouldYieldEscapeForLayer(
  event: KeyboardEvent, layer: 'find' | 'dialog' | 'overlay', selfRoot?: Element | null, doc = document,
): boolean {
  if (event.defaultPrevented || isShortcutComposing(event) || doc.querySelector?.('[data-shortcut-recording="true"]') ||
      isUpperMenuOrPopoverOpen(doc)) return true;
  if (layer === 'dialog') return false;
  if (isNestedDialogOpen(doc, selfRoot)) return true;
  return layer === 'overlay' && Boolean(selfRoot?.querySelector('[data-settings-inline-edit="true"]') ||
    (!selfRoot?.matches?.('[data-settings-overlay]') && selfRoot?.querySelector('[data-find-bar="true"]')));
}

export function isElementFocusable(el: HTMLElement | null | undefined): el is HTMLElement {
  return Boolean(el && el.isConnected && el !== el.ownerDocument?.body && el !== el.ownerDocument?.documentElement &&
    !el.closest('[inert],[hidden],[aria-hidden="true"],[data-panel-closing="true"],:disabled') &&
    (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0) &&
    el.ownerDocument?.defaultView?.getComputedStyle(el).visibility !== 'hidden');
}

const fallback = [
  '[data-main-stage] [data-composer-input] [contenteditable="true"]',
  '[data-sidebar-expand-trigger]', '[data-command-palette-trigger]',
  '[data-main-stage] :is(button,input,textarea)', 'button,input,textarea,[contenteditable="true"]',
];

export function restoreFocusSafely(
  preferred: HTMLElement | null | undefined, fallbackSelectors = fallback, excludeContainer?: Element | null, doc = document,
): boolean {
  const attempt = (el: HTMLElement | null | undefined) => {
    if (!isElementFocusable(el) || excludeContainer?.contains(el) || el === doc.body || el === doc.documentElement) return false;
    el.focus({ preventScroll: true });
    return doc.activeElement === el;
  };
  if (attempt(preferred)) return true;
  return fallbackSelectors.some(selector => Array.from(doc.querySelectorAll<HTMLElement>(selector)).some(attempt));
}

export function restoreDialogFocus(explicit: HTMLElement | null | undefined, previous: HTMLElement | null, closing: Element | null) {
  if (restoreFocusSafely(explicit, [], closing) || restoreFocusSafely(previous, [], closing)) return;
  const remaining = Array.from(document.querySelectorAll(dialogs)).reverse().find(node => node !== closing);
  const controls = remaining?.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],[tabindex]:not([tabindex="-1"])');
  if (controls && Array.from(controls).some(el => restoreFocusSafely(el, [], closing))) return;
  restoreFocusSafely(null, undefined, closing);
}
