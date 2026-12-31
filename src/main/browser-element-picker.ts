import type { BrowserCommentPickMode } from '../shared/browser.js';

/** 在浏览器的独立脚本上下文运行，与网页共用 DOM。网页文本仍是不可信输入。 */
export const BROWSER_PICKER_WORLD = 1001;
export const ELEMENT_PICK_TIMEOUT_MS = 120_000;

export function buildElementPickerScript(token: string, mode: BrowserCommentPickMode): string {
  return String.raw`(() => {
    const token = ${JSON.stringify(token)};
    const mode = ${JSON.stringify(mode)};
    window.__jsllPicker?.cancel();
    const mount = document.documentElement;
    if (!mount) return { ok: false, reason: 'canceled' };

    // 元素模式：透明遮罩接收鼠标事件，网页控件不会成为事件目标。
    // 选区模式：绝不能加遮罩或拦鼠标事件——preventDefault 会抑制浏览器的
    // 原生文字选择，用户就永远选不出内容（真机验收抓到的根因）。
    const shield = mode === 'element' ? document.createElement('div') : null;
    const box = shield ? document.createElement('div') : null;
    if (shield && box) {
      shield.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:auto;cursor:crosshair';
      box.style.cssText = 'position:fixed;pointer-events:none;box-sizing:border-box;border:2px solid #2563eb;background:rgba(37,99,235,.12);display:none';
      shield.attachShadow({ mode: 'closed' }).appendChild(box);
      mount.appendChild(shield);
    }

    const textFor = (text, max) => text.replace(/\s+/g, ' ').trim().slice(0, max);
    const selectorFor = (el) => {
      if (el.id) return ('#' + CSS.escape(el.id)).slice(0, 500);
      const parts = [];
      for (let node = el; node && parts.length < 6; node = node.parentElement) {
        let part = node.localName;
        if (node.parentElement) {
          const peers = Array.from(node.parentElement.children).filter((child) => child.localName === node.localName);
          if (peers.length > 1) part += ':nth-of-type(' + (peers.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
      }
      return parts.join(' > ').slice(0, 500);
    };
    const atPointer = (event) => document.elementsFromPoint(event.clientX, event.clientY).find((el) => el !== shield);
    const bounds = (rect) => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });

    const selectedText = () => {
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return null;
      const range = selection.getRangeAt(0);
      if ([range.startContainer, range.endContainer].some((node) => {
        const element = node instanceof Element ? node : node.parentElement;
        return !element || element.isContentEditable || element.closest('input, textarea, select');
      })) return null;
      const text = textFor(selection.toString().slice(0, 2000), 1000);
      if (!text) return null;
      return { mode, selector: '', tag: '', text, rect: bounds(range.getBoundingClientRect()) };
    };
    if (mode === 'selection') {
      const pick = selectedText();
      if (pick) return { ok: true, pick };
    }

    return new Promise((resolve) => {
      // 只在元素模式拦截指针事件：preventDefault 会连带抑制兼容鼠标事件
      // 与文字选择默认行为，选区模式必须放行。
      const pointerEvents = mode === 'element'
        ? ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick', 'contextmenu']
        : [];
      const blockPointer = (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      // 选区模式：拖选过程中鼠标可能移出页面，靠 selectionchange 实时记住最后一次非空选区。
      let lastSelectionText = '';
      const onSelectionChange = () => {
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
          lastSelectionText = selection.toString();
        }
      };
      if (mode === 'selection') {
        document.addEventListener('selectionchange', onSelectionChange);
      }
      const finish = (result) => {
        if (window.__jsllPicker?.token !== token) return;
        delete window.__jsllPicker;
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKey, true);
        for (const event of pointerEvents) window.removeEventListener(event, blockPointer, true);
        if (mode === 'selection') document.removeEventListener('selectionchange', onSelectionChange);
        shield?.remove();
        resolve(result);
      };
      const onMove = (event) => {
        const el = atPointer(event);
        if (!box || !el) return;
        const rect = el.getBoundingClientRect();
        Object.assign(box.style, {
          display: 'block', left: rect.left + 'px', top: rect.top + 'px',
          width: rect.width + 'px', height: rect.height + 'px',
        });
      };
      const onClick = (event) => {
        // 选区模式不拦点击：用户可能先点一下定位光标再拖选。
        if (mode !== 'element') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.isTrusted) return;
        const el = atPointer(event);
        if (!el) return;
        finish({ ok: true, pick: {
          mode, selector: selectorFor(el), tag: el.localName.slice(0, 100),
          text: textFor(el.innerText ?? '', 200), rect: bounds(el.getBoundingClientRect()),
        } });
      };
      const onKey = (event) => {
        if (!event.isTrusted || event.isComposing) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          finish({ ok: false, reason: 'canceled' });
        }
        if (mode === 'element' && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        if (mode !== 'selection' || event.key !== 'Enter') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const pick = selectedText() ?? (window.__jsllPicker?.lastSelectionText()
          ? { mode, selector: '', tag: '', text: textFor(window.__jsllPicker.lastSelectionText(), 1000),
              rect: bounds(document.body.getBoundingClientRect()) }
          : null);
        if (pick) finish({ ok: true, pick });
      };
      window.__jsllPicker = {
        token,
        cancel: () => finish({ ok: false, reason: 'canceled' }),
        lastSelectionText: () => lastSelectionText,
      };
      if (box) window.addEventListener('pointermove', onMove, true);
      for (const event of pointerEvents) window.addEventListener(event, blockPointer, true);
      window.addEventListener('click', onClick, true);
      window.addEventListener('keydown', onKey, true);
    });
  })()`;
}

export function buildElementPickerCancelScript(token: string): string {
  return `(() => {
    const picker = window.__jsllPicker;
    if (picker?.token === ${JSON.stringify(token)}) picker.cancel();
  })()`;
}
