import { describe, expect, it, vi } from 'vitest';
import { SHORTCUTS, detectShortcutConflicts, formatShortcutForDisplay, getEffectiveShortcuts, normalizeShortcut } from '../../src/shared/shortcuts';
import { installShortcutEngine, SESSION_PANEL_SHORTCUT_EVENT, shortcutFromEvent, type ShortcutEngineState } from '../../src/renderer/src/services/shortcut-engine';

function keydown(key: string, params: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return Object.assign(new Event('keydown', { cancelable: true }), {
    key, code: '', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false,
    isComposing: false, keyCode: 0, repeat: false, getModifierState: () => false,
    ...params,
  }) as unknown as KeyboardEvent;
}

function mountEngine() {
  const document = { activeElement: null as null | { closest: (selector: string) => unknown }, querySelector: vi.fn((): object | null => null) };
  const host = Object.assign(new EventTarget(), { document });
  const find = vi.fn();
  const palette = vi.fn();
  const settings = vi.fn();
  const state: ShortcutEngineState = {
    shortcuts: getEffectiveShortcuts({}), workspace: true,
    actions: { 'session.find': find, 'app.commandPalette': palette, 'app.openSettings': settings },
  };
  const dispose = installShortcutEngine(host as unknown as Window, () => state);
  return { document, host, find, palette, settings, state, dispose };
}

describe('全局快捷键注册与分发', () => {
  it('十六项键位唯一，按平台换算默认组键，保留物理改键及禁用', () => {
    expect(SHORTCUTS).toHaveLength(16);
    expect(new Set(SHORTCUTS.map(row => row.id)).size).toBe(16);
    expect(normalizeShortcut('  shift + control + k  ')).toBe('Ctrl+Shift+K');
    expect(normalizeShortcut('option + command + /')).toBe('Alt+Meta+/');
    expect(getEffectiveShortcuts({}, true)['app.commandPalette']).toBe('Meta+K');
    expect(getEffectiveShortcuts({ 'app.commandPalette': 'Ctrl+L', 'session.find': null }, true)).toMatchObject({
      'app.commandPalette': 'Ctrl+L', 'session.find': null,
    });
    expect(formatShortcutForDisplay('Meta+K', true)).toEqual(['⌘', 'K']);
    expect(detectShortcutConflicts(getEffectiveShortcuts({}))).toEqual([]);
    expect(detectShortcutConflicts(getEffectiveShortcuts({ 'app.commandPalette': 'Ctrl+L' }))).toContainEqual({
      key: 'Ctrl+L', first: 'app.commandPalette', second: 'session.focusComposer',
    });
    expect(detectShortcutConflicts(getEffectiveShortcuts({ 'session.find': 'Alt+P' }))).toContainEqual({
      key: 'Alt+P', first: 'session.find', second: 'session.togglePlan',
    });
  });

  it.each(['C', 'V', 'X', 'A', 'Z', 'Y', 'Escape'])('将原生编辑键 %s 留在当前控件', key => {
    const { host, palette, state } = mountEngine();
    state.shortcuts['app.commandPalette'] = `Ctrl+${key}`;
    const event = keydown(key, { code: 'KeyK' });
    expect(host.dispatchEvent(event)).toBe(true);
    expect(palette).not.toHaveBeenCalled();
  });

  it('侧边对话接收当前焦点的 Alt+V，主输入台不启动录音', () => {
    const { document, host, state } = mountEngine();
    const panel = new EventTarget();
    const mainVoice = vi.fn();
    const sideVoice = vi.fn();
    panel.addEventListener(SESSION_PANEL_SHORTCUT_EVENT, event => sideVoice((event as CustomEvent).detail));
    state.actions['session.toggleVoice'] = mainVoice;
    document.activeElement = { closest: selector => selector === '[data-voice-composer-panel]' ? panel : null };
    expect(host.dispatchEvent(keydown('v', { ctrlKey: false, altKey: true }))).toBe(false);
    expect(host.dispatchEvent(keydown('v', { ctrlKey: false, altKey: true, repeat: true }))).toBe(true);
    document.activeElement = {
      closest: selector => selector === '[data-voice-composer-panel]' ? panel
        : selector.includes('textarea') ? document.activeElement : null,
    };
    expect(host.dispatchEvent(keydown('v', { ctrlKey: false, altKey: true }))).toBe(true);
    expect(sideVoice).toHaveBeenCalledExactlyOnceWith('session.toggleVoice');
    expect(mainVoice).not.toHaveBeenCalled();
  });

  it('回落到 Shift 标点、Option 字符，识别 IME 和 AltGraph', () => {
    expect(shortcutFromEvent(keydown('?', { code: 'Slash', shiftKey: true }))).toBe('Ctrl+Shift+/');
    expect(shortcutFromEvent(keydown('π', { code: 'KeyP', ctrlKey: false, altKey: true }))).toBe('Alt+P');
    expect(shortcutFromEvent(keydown('k', { isComposing: true }))).toBeNull();
    expect(shortcutFromEvent(keydown('k', { keyCode: 229 }))).toBeNull();
    expect(shortcutFromEvent(keydown('k', { getModifierState: () => true }))).toBeNull();
  });

  it.each(['.monaco-editor', '.xterm', 'input', 'textarea', '.inline-markdown-editor', '[role="dialog"]:not([inert]):not([aria-hidden="true"]):not([data-panel-closing="true"])', '[data-radix-popper-content-wrapper]', '[role="menu"]'])('焦点位于 %s 时仅分发允许的组合', marker => {
    const { document, host, find, palette, settings } = mountEngine();
    expect(host.dispatchEvent(keydown('f'))).toBe(false);
    document.activeElement = { closest: selector => selector.includes(marker) ? document.activeElement : null };
    expect(host.dispatchEvent(keydown('f'))).toBe(true);
    expect(host.dispatchEvent(keydown('k'))).toBe(false);
    expect(host.dispatchEvent(keydown(','))).toBe(false);
    expect(find).toHaveBeenCalledTimes(1);
    expect(palette).toHaveBeenCalledTimes(1);
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it('非编辑位置分发 Ctrl+Shift+A，编辑位置保留原生选择', () => {
    const { document, host, state } = mountEngine();
    const schedules = vi.fn();
    state.actions['app.openSchedules'] = schedules;
    expect(state.shortcuts['app.openSchedules']).toBe('Ctrl+Shift+A');
    expect(host.dispatchEvent(keydown('A', { shiftKey: true }))).toBe(false);
    document.activeElement = { closest: () => ({}) };
    expect(host.dispatchEvent(keydown('a'))).toBe(true);
    expect(host.dispatchEvent(keydown('A', { shiftKey: true }))).toBe(true);
    expect(schedules).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+/ 在聊天输入台内可唤起速查，在 Monaco、xterm、普通输入框与打开弹窗内保持拦截', () => {
    const { document, host, state } = mountEngine();
    const cheat = vi.fn();
    state.actions['app.shortcutCheatSheet'] = cheat;

    // 聊天输入台内可触发
    document.activeElement = {
      closest: (selector: string) =>
        selector.includes('[data-composer-input]') || selector.includes('[contenteditable]') ? document.activeElement : null,
    };
    expect(host.dispatchEvent(keydown('/', { code: 'Slash' }))).toBe(false);
    expect(cheat).toHaveBeenCalledTimes(1);

    // Monaco / xterm / input / dialog 内不误触发
    for (const marker of ['.monaco-editor', '.xterm', 'input', 'textarea', '[role="dialog"]']) {
      document.activeElement = {
        closest: (selector: string) => (selector.includes(marker) ? document.activeElement : null),
      };
      expect(host.dispatchEvent(keydown('/', { code: 'Slash' }))).toBe(true);
    }
    expect(cheat).toHaveBeenCalledTimes(1);
  });

  it('裸问号在工作台打开速查，在编辑区、组合输入和停用时留给当前控件', () => {
    const { document, host, state } = mountEngine();
    const cheat = vi.fn();
    state.actions['app.shortcutCheatSheet'] = cheat;
    const question = (params: Partial<KeyboardEvent> = {}) =>
      keydown('?', { code: 'Slash', ctrlKey: false, shiftKey: true, ...params });
    expect(host.dispatchEvent(question())).toBe(false);
    document.activeElement = { closest: selector => selector.includes('[contenteditable]') ? {} : null };
    expect(host.dispatchEvent(question())).toBe(true);
    document.activeElement = null;
    expect(host.dispatchEvent(question({ isComposing: true }))).toBe(true);
    state.shortcuts['app.shortcutCheatSheet'] = null;
    expect(host.dispatchEvent(question())).toBe(true);
    expect(cheat).toHaveBeenCalledTimes(1);
  });

  it('监听读取最新绑定，遵守舞台、设置、录键和已消费的事件', () => {
    const { document, host, find, palette, state, dispose } = mountEngine();
    state.workspace = false;
    expect(host.dispatchEvent(keydown('f'))).toBe(true);
    expect(host.dispatchEvent(keydown('k'))).toBe(false);
    state.shortcuts = getEffectiveShortcuts({ 'app.commandPalette': 'Ctrl+L', 'session.find': null });
    expect(host.dispatchEvent(keydown('k'))).toBe(true);
    expect(host.dispatchEvent(keydown('l'))).toBe(false);
    state.workspace = true;
    expect(host.dispatchEvent(keydown('f'))).toBe(true);
    state.blocked = true;
    expect(host.dispatchEvent(keydown('l'))).toBe(true);
    state.blocked = false;
    document.querySelector.mockReturnValueOnce({});
    expect(host.dispatchEvent(keydown('l'))).toBe(true);
    expect(document.querySelector).toHaveBeenCalledWith('[data-shortcut-recording="true"]');
    expect(host.dispatchEvent(keydown('l', { repeat: true }))).toBe(true);
    const consumed = keydown('l');
    consumed.preventDefault();
    host.dispatchEvent(consumed);
    expect(find).not.toHaveBeenCalled();
    expect(palette).toHaveBeenCalledTimes(2);
    dispose();
    expect(host.dispatchEvent(keydown('l'))).toBe(true);
    expect(palette).toHaveBeenCalledTimes(2);
  });
});
