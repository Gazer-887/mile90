import { useEffect, useRef } from 'react';
import { SHORTCUTS, normalizeShortcut, type EffectiveShortcuts, type ShortcutId } from '@shared/shortcuts';

const RECORDING = '[data-shortcut-recording="true"]';
const COMPOSER_INPUT = '[data-composer-input] [contenteditable]:not([contenteditable="false"])';
const HARD_BLOCKED = 'input, textarea, select, .monaco-editor, .xterm, .inline-markdown-editor, [role="menu"], [data-radix-popper-content-wrapper]';
const INPUT_CONTEXT = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .monaco-editor, .xterm, .inline-markdown-editor, [role="menu"], [data-radix-popper-content-wrapper]';
// 关闭/退场中的设置层仍带 role="dialog"，不能让它挡住全局快捷键；只认真正打开的浮层。
const OPEN_DIALOG = '[role="dialog"]:not([inert]):not([aria-hidden="true"]):not([data-panel-closing="true"])';
export const SESSION_PANEL_SHORTCUT_EVENT = 'jsll:session-panel-shortcut';
const PUNCTUATION_BY_CODE: Record<string, string> = {
  Slash: '/', Comma: ',', Period: '.', Semicolon: ';', Quote: "'", Backquote: '`',
  BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=',
};

type ShortcutKeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'isComposing' | 'keyCode' | 'getModifierState'>;

export function isShortcutComposing(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode' | 'key'>): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Dead';
}

export function usesMacShortcuts(): boolean {
  return typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
}

export function shortcutFromEvent(event: ShortcutKeyEvent): string | null {
  if (isShortcutComposing(event) || event.getModifierState('AltGraph')) return null;
  const modifiers = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'].filter(Boolean);
  const chord = (key: string) => normalizeShortcut([...modifiers, key === ' ' ? 'Space' : key].join('+'));
  // 优先按当前键盘布局读取字符。Shift 标点和 macOS Option 字符用键位还原组合。
  const fallback = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code);
  const baseKey = fallback?.[1] ?? fallback?.[2] ?? PUNCTUATION_BY_CODE[event.code];
  const key = chord(event.key);
  if (!baseKey || event.key.length !== 1 || /^[a-z0-9]$/i.test(event.key)) return key;
  return event.shiftKey ? chord(baseKey) ?? key : key ?? chord(baseKey);
}

export interface ShortcutEngineState {
  shortcuts: EffectiveShortcuts;
  workspace: boolean;
  blocked?: boolean;
  actions: Partial<Record<ShortcutId, () => void>>;
}

export function installShortcutEngine(target: Window, getState: () => ShortcutEngineState): () => void {
  const dispatch = (event: KeyboardEvent, early: boolean) => {
    if (event.defaultPrevented || event.repeat || target.document.querySelector(RECORDING)) return;
    const { shortcuts, workspace, blocked, actions } = getState();
    if (blocked) return;
    const key = shortcutFromEvent(event);
    const questionHelp = !early && event.key === '?' && !event.ctrlKey && !event.altKey && !event.metaKey &&
      !isShortcutComposing(event) && !event.getModifierState('AltGraph') && Boolean(shortcuts['app.shortcutCheatSheet']);
    if (!key && !questionHelp) return;
    const origin = event.composedPath()[0] as Element | undefined;
    const voice = key && key === shortcuts['session.toggleVoice'];
    const paneSelector = voice ? '[data-voice-composer-panel]' : '[data-secondary-session]';
    const find = key && key === shortcuts['session.find'];
    const panel = origin?.closest?.(paneSelector) ?? target.document.activeElement?.closest?.(paneSelector) ??
      (find ? origin?.closest?.('[data-side-find]') ?? target.document.activeElement?.closest?.('[data-side-find]') : null);
    const dialog = origin?.closest?.(OPEN_DIALOG) ?? target.document.activeElement?.closest?.(OPEN_DIALOG);
    if (early && workspace && panel && key && !voice) {
      const sessionShortcut = SHORTCUTS.find(item => item.id.startsWith('session.') && shortcuts[item.id] === key);
      if (sessionShortcut?.id === 'session.find' &&
          ((dialog && dialog !== panel) || origin?.closest?.(INPUT_CONTEXT) || target.document.activeElement?.closest?.(INPUT_CONTEXT))) return;
      if (sessionShortcut) {
        event.preventDefault();
        panel.dispatchEvent(new CustomEvent(SESSION_PANEL_SHORTCUT_EVENT, { detail: sessionShortcut.id }));
        return;
      }
    }
    const inDialog = Boolean(dialog && !(voice && dialog === panel));
    const inHardBlocked = Boolean(
      origin?.closest?.(HARD_BLOCKED) || target.document.activeElement?.closest?.(HARD_BLOCKED),
    );
    const inComposer = !inHardBlocked && !inDialog && Boolean(
      origin?.closest?.(COMPOSER_INPUT) || target.document.activeElement?.closest?.(COMPOSER_INPUT),
    );
    const input =
      origin?.closest?.(INPUT_CONTEXT) || target.document.activeElement?.closest?.(INPUT_CONTEXT) || inDialog;
    if (voice && target.document.querySelector('[role="menu"][data-state="open"],[role="dialog"][data-state="open"],[role="alertdialog"][data-state="open"]')) return;
    if (voice && panel) {
      if (early !== inComposer || inHardBlocked || (input && !inComposer)) return;
      if (workspace) {
        event.preventDefault();
        panel.dispatchEvent(new CustomEvent(SESSION_PANEL_SHORTCUT_EVENT, { detail: 'session.toggleVoice' }));
      }
      return;
    }
    // 裸问号只在非编辑区作为速查别名，输入区仍可正常键入标点。
    if (questionHelp && !input && !inHardBlocked && actions['app.shortcutCheatSheet']) {
      event.preventDefault();
      actions['app.shortcutCheatSheet']();
      return;
    }
    if (!key) return;
    const action = SHORTCUTS.find(({ id, scope, allowInInputs, allowInComposer }) => {
      const earlyEligible = Boolean(allowInInputs || (allowInComposer && inComposer));
      const allowedHere = !input || allowInInputs || (allowInComposer && inComposer);
      return (
        earlyEligible === early &&
        shortcuts[id] === key &&
        (scope === 'global' || workspace) &&
        allowedHere &&
        actions[id]
      );
    });
    if (!action) return;
    event.preventDefault();
    actions[action.id]?.();
  };
  // 只有明确允许的全局键先于编辑器处理，例如 Monaco 也以 Ctrl+K 开始组合键。
  const capture = (event: KeyboardEvent) => dispatch(event, true);
  const bubble = (event: KeyboardEvent) => dispatch(event, false);
  target.addEventListener('keydown', capture, { capture: true });
  target.addEventListener('keydown', bubble);
  return () => {
    target.removeEventListener('keydown', capture, { capture: true });
    target.removeEventListener('keydown', bubble);
  };
}

export function useShortcutEngine(state: ShortcutEngineState): void {
  const current = useRef(state);
  current.current = state;
  useEffect(() => installShortcutEngine(window, () => current.current), []);
}
