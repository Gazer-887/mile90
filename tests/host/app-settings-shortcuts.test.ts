import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SHORTCUTS,
  detectShortcutConflicts,
  formatShortcutForDisplay,
  getEffectiveShortcuts,
  isShortcutId,
  normalizeShortcut,
  sanitizeShortcutOverrides,
} from '../../src/shared/shortcuts.js';
import { AppSettingsStore } from '../../src/host/app-settings-schema.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-app-settings-shortcuts-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('共享快捷键契约', () => {
  it('提供蓝图中的 16 项只读定义、分组和作用域', () => {
    expect(SHORTCUTS).toHaveLength(16);
    expect(new Set(SHORTCUTS.map(shortcut => shortcut.id)).size).toBe(16);
    expect(SHORTCUTS.map(shortcut => shortcut.defaultKey)).toEqual([
      'Ctrl+K', 'Ctrl+N', 'Ctrl+Shift+A', 'Ctrl+Shift+P', 'Ctrl+,',
      'Ctrl+B', 'Ctrl+J', 'Ctrl+/', 'Ctrl+F', 'Ctrl+L', 'Alt+P', 'Alt+G',
      'Ctrl+M', 'Ctrl+Shift+B', 'Alt+V', 'Ctrl+Shift+T',
    ]);
    expect(SHORTCUTS.every(shortcut => shortcut.label && shortcut.description)).toBe(true);
    expect(SHORTCUTS.filter(shortcut => shortcut.allowInInputs).map(shortcut => shortcut.id)).toEqual([
      'app.commandPalette', 'app.openSettings',
    ]);
    expect(isShortcutId('app.commandPalette')).toBe(true);
    expect(isShortcutId('unknown.shortcut')).toBe(false);
  });

  it('规范化同义修饰键、顺序、标点和函数键，并拒绝危险键', () => {
    expect(normalizeShortcut('  shift + control + k  ')).toBe('Ctrl+Shift+K');
    expect(normalizeShortcut('option + command + /')).toBe('Alt+Meta+/');
    expect(normalizeShortcut('Ctrl+Shift+?')).toBe('Ctrl+Shift+/');
    expect(normalizeShortcut('Ctrl+Shift+A')).toBe('Ctrl+Shift+A');
    expect(normalizeShortcut('Ctrl+Alt+Shift+Meta+F12')).toBe('Ctrl+Alt+Shift+Meta+F12');
    expect(normalizeShortcut('K')).toBeNull();
    expect(normalizeShortcut('Shift+?')).toBeNull();
    expect(normalizeShortcut('Ctrl+C')).toBeNull();
    expect(normalizeShortcut('Ctrl+Shift+C')).toBeNull();
    expect(normalizeShortcut('Meta+Alt+Z')).toBeNull();
    expect(normalizeShortcut('Escape')).toBeNull();
    expect(normalizeShortcut('Ctrl+Tab')).toBeNull();
    expect(normalizeShortcut('F1')).toBe('F1');
    expect(normalizeShortcut('Ctrl+[')).toBe('Ctrl+[');
    expect(formatShortcutForDisplay('Meta+K', true)).toEqual(['⌘', 'K']);
    expect(formatShortcutForDisplay('Ctrl+Shift+/', false)).toEqual(['Ctrl', 'Shift', '/']);
    expect(formatShortcutForDisplay('Escape', false)).toEqual([]);
  });

  it('只把默认键的 Ctrl 映射为 Meta，自定义覆盖保留物理修饰键并识别冲突', () => {
    const macDefaults = getEffectiveShortcuts({});
    const mac = getEffectiveShortcuts({}, true);
    expect(macDefaults['app.commandPalette']).toBe('Ctrl+K');
    expect(mac['app.commandPalette']).toBe('Meta+K');
    expect(getEffectiveShortcuts({ 'app.commandPalette': 'Ctrl+L' }, true)['app.commandPalette']).toBe('Ctrl+L');
    expect(getEffectiveShortcuts({ 'session.find': null })['session.find']).toBeNull();
    expect(detectShortcutConflicts(getEffectiveShortcuts({}))).toEqual([]);
    expect(detectShortcutConflicts(getEffectiveShortcuts({ 'app.commandPalette': 'Ctrl+L' }))).toContainEqual({
      key: 'Ctrl+L', first: 'app.commandPalette', second: 'session.focusComposer',
    });
    expect(detectShortcutConflicts(getEffectiveShortcuts({ 'session.find': 'Alt+P' }))).toContainEqual({
      key: 'Alt+P', first: 'session.find', second: 'session.togglePlan',
    });
  });

  it('旧缓存只保留白名单键和可用键串，不改变输入对象', () => {
    const raw = {
      'app.commandPalette': ' command + k ',
      'session.find': null,
      'unknown.action': 'Ctrl+Q',
      'app.openSettings': 'Ctrl+C',
      malformed: 42,
    };
    expect(sanitizeShortcutOverrides(raw)).toEqual({
      'app.commandPalette': 'Meta+K',
      'session.find': null,
    });
    expect(raw).toEqual({
      'app.commandPalette': ' command + k ',
      'session.find': null,
      'unknown.action': 'Ctrl+Q',
      'app.openSettings': 'Ctrl+C',
      malformed: 42,
    });
    expect(sanitizeShortcutOverrides(null)).toEqual({});
    expect(sanitizeShortcutOverrides(['Ctrl+K'])).toEqual({});
  });
});

describe('宿主快捷键设置存储', () => {
  it('旧配置缺省为空、合法覆盖规范化并持久化 null 与空对象重置', () => {
    const configPath = path.join(makeTempDir(), 'settings.json');
    const store = new AppSettingsStore(configPath);
    expect(store.load().shortcutOverrides).toEqual({});

    const updated = store.update({
      shortcutOverrides: {
        'app.commandPalette': ' command + shift + l ',
        'session.find': null,
      },
    });
    expect(updated.shortcutOverrides).toEqual({
      'app.commandPalette': 'Shift+Meta+L',
      'session.find': null,
    });
    expect(new AppSettingsStore(configPath).load().shortcutOverrides).toEqual(updated.shortcutOverrides);
    expect(fs.readFileSync(configPath, 'utf8')).toContain('"session.find": null');

    const reset = store.update({ shortcutOverrides: {} });
    expect(reset.shortcutOverrides).toEqual({});
    expect(new AppSettingsStore(configPath).load().shortcutOverrides).toEqual({});
  });

  it('拒绝未知标识、非法键串和作用域冲突，并保持原文件不变', () => {
    const configPath = path.join(makeTempDir(), 'settings.json');
    const store = new AppSettingsStore(configPath);
    const baseline = store.update({ shortcutOverrides: { 'app.commandPalette': 'Ctrl+Shift+L' } });
    const before = fs.readFileSync(configPath, 'utf8');
    const conflictingKey = process.platform === 'darwin' ? 'Meta+L' : 'Ctrl+L';
    const reservedKeyPatch: unknown = JSON.parse('{"shortcutOverrides":{"__proto__":"Ctrl+Q"}}');

    expect(() => store.update({ shortcutOverrides: { 'unknown.action': 'Ctrl+Q' } })).toThrow();
    expect(() => store.update(reservedKeyPatch as Parameters<AppSettingsStore['update']>[0])).toThrow();
    expect(() => store.update({ shortcutOverrides: { 'app.commandPalette': 'Ctrl+C' } })).toThrow(/校验失败/);
    expect(() => store.update({ shortcutOverrides: { 'app.commandPalette': conflictingKey } })).toThrow(/校验失败/);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
    expect(new AppSettingsStore(configPath).load().shortcutOverrides).toEqual(baseline.shortcutOverrides);
  });
});
