import { t } from './i18n/index.js';

export type ShortcutId =
  | 'app.commandPalette'
  | 'app.newSession'
  | 'app.openSchedules'
  | 'app.openPluginMarket'
  | 'app.openSettings'
  | 'app.toggleLeftSidebar'
  | 'app.toggleWorkbench'
  | 'app.shortcutCheatSheet'
  | 'session.find'
  | 'session.focusComposer'
  | 'session.togglePlan'
  | 'session.toggleGoal'
  | 'session.openModelPicker'
  | 'session.openBtw'
  | 'session.openTeam'
  | 'session.toggleVoice';

export type ShortcutScope = 'global' | 'workspace';
const SHORTCUT_GROUP_KEYS = {
  全局导航: 'settings.shortcut.group.navigation',
  布局与工作台: 'settings.shortcut.group.workbench',
  会话与输入: 'settings.shortcut.group.session',
} as const;
export type ShortcutGroup = keyof typeof SHORTCUT_GROUP_KEYS;

export function shortcutGroupLabel(group: ShortcutGroup): string {
  return t(SHORTCUT_GROUP_KEYS[group]);
}

export interface ShortcutDefinition {
  readonly id: ShortcutId;
  readonly label: string;
  readonly description: string;
  readonly group: ShortcutGroup;
  readonly defaultKey: string;
  readonly scope: ShortcutScope;
  readonly allowInInputs?: boolean;
  readonly allowInComposer?: boolean;
}

export type ShortcutOverrides = Record<string, string | null>;
export type EffectiveShortcuts = Record<ShortcutId, string | null>;

export const SHORTCUT_GROUPS = Object.freeze([
  '全局导航',
  '布局与工作台',
  '会话与输入',
] as const);

const SHORTCUT_DEFINITIONS = [
  {
    id: 'app.commandPalette',
    get label() { return t('settings.shortcut.app.commandPalette.label'); },
    get description() { return t('settings.shortcut.app.commandPalette.description'); },
    group: '全局导航',
    defaultKey: 'Ctrl+K',
    scope: 'global',
    allowInInputs: true,
  },
  {
    id: 'app.newSession',
    get label() { return t('settings.shortcut.app.newSession.label'); },
    get description() { return t('settings.shortcut.app.newSession.description'); },
    group: '全局导航',
    defaultKey: 'Ctrl+N',
    scope: 'global',
  },
  {
    id: 'app.openSchedules',
    get label() { return t('settings.shortcut.app.openSchedules.label'); },
    get description() { return t('settings.shortcut.app.openSchedules.description'); },
    group: '全局导航',
    defaultKey: 'Ctrl+Shift+A',
    scope: 'global',
  },
  {
    id: 'app.openPluginMarket',
    get label() { return t('settings.shortcut.app.openPluginMarket.label'); },
    get description() { return t('settings.shortcut.app.openPluginMarket.description'); },
    group: '全局导航',
    defaultKey: 'Ctrl+Shift+P',
    scope: 'global',
  },
  {
    id: 'app.openSettings',
    get label() { return t('settings.shortcut.app.openSettings.label'); },
    get description() { return t('settings.shortcut.app.openSettings.description'); },
    group: '全局导航',
    defaultKey: 'Ctrl+,',
    scope: 'global',
    allowInInputs: true,
  },
  {
    id: 'app.toggleLeftSidebar',
    get label() { return t('settings.shortcut.app.toggleLeftSidebar.label'); },
    get description() { return t('settings.shortcut.app.toggleLeftSidebar.description'); },
    group: '布局与工作台',
    defaultKey: 'Ctrl+B',
    scope: 'global',
  },
  {
    id: 'app.toggleWorkbench',
    get label() { return t('settings.shortcut.app.toggleWorkbench.label'); },
    get description() { return t('settings.shortcut.app.toggleWorkbench.description'); },
    group: '布局与工作台',
    defaultKey: 'Ctrl+J',
    scope: 'workspace',
  },
  {
    id: 'app.shortcutCheatSheet',
    get label() { return t('settings.shortcut.app.shortcutCheatSheet.label'); },
    get description() { return t('settings.shortcut.app.shortcutCheatSheet.description'); },
    group: '全局导航',
    defaultKey: 'Ctrl+/',
    scope: 'global',
    allowInComposer: true,
  },
  {
    id: 'session.find',
    get label() { return t('settings.shortcut.session.find.label'); },
    get description() { return t('settings.shortcut.session.find.description'); },
    group: '会话与输入',
    defaultKey: 'Ctrl+F',
    scope: 'workspace',
  },
  {
    id: 'session.focusComposer',
    get label() { return t('settings.shortcut.session.focusComposer.label'); },
    get description() { return t('settings.shortcut.session.focusComposer.description'); },
    group: '会话与输入',
    defaultKey: 'Ctrl+L',
    scope: 'workspace',
  },
  {
    id: 'session.togglePlan',
    get label() { return t('settings.shortcut.session.togglePlan.label'); },
    get description() { return t('settings.shortcut.session.togglePlan.description'); },
    group: '会话与输入',
    defaultKey: 'Alt+P',
    scope: 'workspace',
  },
  {
    id: 'session.toggleGoal',
    get label() { return t('settings.shortcut.session.toggleGoal.label'); },
    get description() { return t('settings.shortcut.session.toggleGoal.description'); },
    group: '会话与输入',
    defaultKey: 'Alt+G',
    scope: 'workspace',
  },
  {
    id: 'session.openModelPicker',
    get label() { return t('settings.shortcut.session.openModelPicker.label'); },
    get description() { return t('settings.shortcut.session.openModelPicker.description'); },
    group: '会话与输入',
    defaultKey: 'Ctrl+M',
    scope: 'workspace',
  },
  {
    id: 'session.openBtw',
    get label() { return t('settings.shortcut.session.openBtw.label'); },
    get description() { return t('settings.shortcut.session.openBtw.description'); },
    group: '会话与输入',
    defaultKey: 'Ctrl+Shift+B',
    scope: 'workspace',
  },
  {
    id: 'session.toggleVoice',
    get label() { return t('settings.shortcut.session.toggleVoice.label'); },
    get description() { return t('settings.shortcut.session.toggleVoice.description'); },
    group: '会话与输入',
    defaultKey: 'Alt+V',
    scope: 'workspace',
    allowInComposer: true,
  },
  {
    id: 'session.openTeam',
    get label() { return t('settings.shortcut.session.openTeam.label'); },
    get description() { return t('settings.shortcut.session.openTeam.description'); },
    group: '会话与输入',
    defaultKey: 'Ctrl+Shift+T',
    scope: 'workspace',
  },
] as const satisfies readonly ShortcutDefinition[];

export const SHORTCUTS: readonly ShortcutDefinition[] = Object.freeze(SHORTCUT_DEFINITIONS);

const SHORTCUT_ID_SET = new Set<ShortcutId>(SHORTCUT_DEFINITIONS.map(({ id }) => id));
const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'] as const;
type ShortcutModifier = (typeof MODIFIER_ORDER)[number];

const MODIFIER_ALIASES: ReadonlyMap<string, ShortcutModifier> = new Map([
  ['ctrl', 'Ctrl'],
  ['control', 'Ctrl'],
  ['ctl', 'Ctrl'],
  ['⌃', 'Ctrl'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['opt', 'Alt'],
  ['⌥', 'Alt'],
  ['shift', 'Shift'],
  ['⇧', 'Shift'],
  ['meta', 'Meta'],
  ['cmd', 'Meta'],
  ['command', 'Meta'],
  ['win', 'Meta'],
  ['windows', 'Meta'],
  ['super', 'Meta'],
  ['⌘', 'Meta'],
]);

const KEY_ALIASES: ReadonlyMap<string, string> = new Map([
  ['space', 'Space'],
  ['spacebar', 'Space'],
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['del', 'Delete'],
  ['insert', 'Insert'],
  ['ins', 'Insert'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['arrowup', 'ArrowUp'],
  ['arrowdown', 'ArrowDown'],
  ['arrowleft', 'ArrowLeft'],
  ['arrowright', 'ArrowRight'],
  ['up', 'ArrowUp'],
  ['down', 'ArrowDown'],
  ['left', 'ArrowLeft'],
  ['right', 'ArrowRight'],
  ['comma', ','],
  ['period', '.'],
  ['dot', '.'],
  ['slash', '/'],
  ['semicolon', ';'],
  ['colon', ':'],
  ['quote', "'"],
  ['apostrophe', "'"],
  ['backquote', '`'],
  ['backtick', '`'],
  ['grave', '`'],
  ['bracketleft', '['],
  ['leftbracket', '['],
  ['bracketright', ']'],
  ['rightbracket', ']'],
  ['backslash', '\\'],
  ['pipe', '|'],
  ['minus', '-'],
  ['hyphen', '-'],
  ['equal', '='],
  ['equals', '='],
  ['plus', '+'],
  ['escape', 'Escape'],
  ['esc', 'Escape'],
  ['tab', 'Tab'],
  ['capslock', 'CapsLock'],
  ['numlock', 'NumLock'],
  ['scrolllock', 'ScrollLock'],
  ['printscreen', 'PrintScreen'],
  ['pause', 'Pause'],
]);

const NAMED_KEYS = new Set([
  'Space',
  'Enter',
  'Backspace',
  'Delete',
  'Insert',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'PrintScreen',
  'Pause',
  'Escape',
  'Tab',
]);

const SHIFTED_PUNCTUATION_BASE: Readonly<Record<string, string>> = {
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  '$': '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  '_': '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
};

const NATIVE_EDIT_KEYS = new Set(['A', 'C', 'V', 'X', 'Z', 'Y']);

interface ParsedShortcut {
  modifiers: ShortcutModifier[];
  key: string;
}

function canonicalKeyToken(token: string): string | null {
  const trimmed = token.trim();
  if (trimmed === ' ') return 'Space';
  if (!trimmed) return null;
  const alias = KEY_ALIASES.get(trimmed.toLowerCase().replace(/[\s_-]/g, ''));
  if (alias) return alias;
  if (/^F(?:[1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1 && /^[\x20-\x7e]$/.test(trimmed)) {
    return /[a-z]/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
  }
  const namedKey = [...NAMED_KEYS].find((candidate) =>
    candidate.toLowerCase() === trimmed.toLowerCase().replace(/[\s_-]/g, ''),
  );
  return namedKey ?? null;
}

function splitShortcut(value: string): string[] {
  const parts = value.trim().split(/\s*\+\s*/);
  if (parts.length >= 2 && parts.at(-1) === '' && parts.at(-2) === '') {
    return [...parts.slice(0, -2), '+'];
  }
  return parts;
}

function isFunctionKey(key: string): boolean {
  return /^F(?:[1-9]|1[0-2])$/.test(key);
}

function isPrintableKey(key: string): boolean {
  return key === 'Space' || (key.length === 1 && /^[\x20-\x7e]$/.test(key));
}

function parseShortcut(value: string): ParsedShortcut | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parts = splitShortcut(value);
  if (parts.length === 0) return null;

  const parsedKey = canonicalKeyToken(parts.at(-1) ?? '');
  if (!parsedKey) return null;

  const modifiers = new Set<ShortcutModifier>();
  for (const token of parts.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES.get(token.trim().toLowerCase());
    if (!modifier) return null;
    modifiers.add(modifier);
  }
  const orderedModifiers = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
  const key = orderedModifiers.includes('Shift')
    ? (SHIFTED_PUNCTUATION_BASE[parsedKey] ?? parsedKey)
    : parsedKey;

  if (key === 'Escape' || key === 'Tab') return null;
  if (orderedModifiers.length === 0 && !isFunctionKey(key)) return null;
  if (
    orderedModifiers.length === 1 &&
    orderedModifiers[0] === 'Shift' &&
    isPrintableKey(key)
  ) {
    return null;
  }
  if (
    (modifiers.has('Ctrl') || modifiers.has('Meta')) &&
    NATIVE_EDIT_KEYS.has(key) &&
    !(key === 'A' &&
      orderedModifiers.length === 2 &&
      orderedModifiers.includes('Shift') &&
      (orderedModifiers.includes('Ctrl') || orderedModifiers.includes('Meta')))
  ) {
    return null;
  }

  return { modifiers: orderedModifiers, key };
}

function formatParsedShortcut(parsed: ParsedShortcut): string {
  return [...parsed.modifiers, parsed.key].join('+');
}

export function normalizeShortcut(value: string): string | null {
  const parsed = parseShortcut(value);
  return parsed ? formatParsedShortcut(parsed) : null;
}

export function isShortcutId(value: string): value is ShortcutId {
  return SHORTCUT_ID_SET.has(value as ShortcutId);
}

export function sanitizeShortcutOverrides(value: unknown): ShortcutOverrides {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return {};
  }

  const sanitized: ShortcutOverrides = {};
  for (const key of keys) {
    if (!isShortcutId(key)) continue;
    let override: unknown;
    try {
      override = (value as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (override === null) {
      sanitized[key] = null;
      continue;
    }
    if (typeof override !== 'string') continue;
    const normalized = normalizeShortcut(override);
    if (normalized) sanitized[key] = normalized;
  }
  return sanitized;
}

function mapDefaultShortcutForMac(value: string): string {
  const parsed = parseShortcut(value);
  if (!parsed) return value;
  const modifiers: ShortcutModifier[] = parsed.modifiers.map((modifier) => modifier === 'Ctrl' ? 'Meta' : modifier);
  const normalizedModifiers = MODIFIER_ORDER.filter((modifier) => modifiers.includes(modifier));
  return formatParsedShortcut({ modifiers: normalizedModifiers, key: parsed.key });
}

export function getEffectiveShortcuts(
  overrides: ShortcutOverrides,
  isMac = false,
): EffectiveShortcuts {
  const sanitized = sanitizeShortcutOverrides(overrides);
  const effective = {} as EffectiveShortcuts;
  for (const definition of SHORTCUTS) {
    const hasOverride = Object.prototype.hasOwnProperty.call(sanitized, definition.id);
    if (hasOverride) {
      effective[definition.id] = sanitized[definition.id];
      continue;
    }
    const normalizedDefault = normalizeShortcut(definition.defaultKey);
    effective[definition.id] =
      isMac && normalizedDefault ? mapDefaultShortcutForMac(normalizedDefault) : normalizedDefault;
  }
  return effective;
}

const MAC_DISPLAY_MODIFIERS: Readonly<Record<ShortcutModifier, string>> = {
  Ctrl: '⌃',
  Alt: '⌥',
  Shift: '⇧',
  Meta: '⌘',
};

export function formatShortcutForDisplay(value: string, isMac = false): string[] {
  const parsed = parseShortcut(value);
  if (!parsed) return [];
  const modifiers = parsed.modifiers.map((modifier) =>
    isMac ? MAC_DISPLAY_MODIFIERS[modifier] : modifier,
  );
  return [...modifiers, parsed.key];
}

function scopesConflict(first: ShortcutDefinition, second: ShortcutDefinition): boolean {
  return first.scope === second.scope || first.scope === 'global' || second.scope === 'global';
}

export function detectShortcutConflicts(
  effective: EffectiveShortcuts,
): Array<{ key: string; first: ShortcutId; second: ShortcutId }> {
  const conflicts: Array<{ key: string; first: ShortcutId; second: ShortcutId }> = [];
  for (let firstIndex = 0; firstIndex < SHORTCUTS.length; firstIndex += 1) {
    const first = SHORTCUTS[firstIndex];
    const firstKey = typeof effective[first.id] === 'string'
      ? normalizeShortcut(effective[first.id] as string)
      : null;
    if (!firstKey) continue;
    for (let secondIndex = firstIndex + 1; secondIndex < SHORTCUTS.length; secondIndex += 1) {
      const second = SHORTCUTS[secondIndex];
      if (!scopesConflict(first, second)) continue;
      const secondKey = typeof effective[second.id] === 'string'
        ? normalizeShortcut(effective[second.id] as string)
        : null;
      if (firstKey === secondKey && secondKey !== null) {
        conflicts.push({ key: firstKey, first: first.id, second: second.id });
      }
    }
  }
  return conflicts;
}
