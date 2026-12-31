import { getLocale, type Locale } from './index.js';
import enDesktopAutomation from './locales/en-US/desktop-automation.js';
import zhDesktopAutomation from './locales/zh-CN/desktop-automation.js';

/**
 * 「电脑操作」独立多语言词典模块。
 *
 * 与 `external-cli.ts` 同构：保持独立文件边界并在测试中强校验双语键、占位符配对
 * 与 `en-US` 零 CJK，防止未定稿功能污染主字典并满足 `--strict-cjk` 门禁。
 */
export type DesktopAutomationMessageKey = keyof typeof zhDesktopAutomation;

export const DESKTOP_AUTOMATION_I18N_NAMESPACE = 'desktopAutomation' as const;

const dictionaries: Record<Locale, Record<DesktopAutomationMessageKey, string>> = {
  'zh-CN': zhDesktopAutomation,
  'en-US': enDesktopAutomation,
};

export function formatDesktopAutomationMessage(
  template: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}

export function desktopAutomationMessage(
  locale: Locale,
  key: DesktopAutomationMessageKey,
): string {
  return dictionaries[locale]?.[key] ?? dictionaries['zh-CN'][key];
}

export function td(
  key: DesktopAutomationMessageKey,
  vars?: Record<string, string | number>,
): string {
  return formatDesktopAutomationMessage(desktopAutomationMessage(getLocale(), key), vars);
}

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export const DESKTOP_AUTOMATION_MAX_TITLE_LEN = 500;
export const DESKTOP_AUTOMATION_MAX_PROCESS_LEN = 255;

export function normalizeDesktopAppToken(raw: string): string {
  const base = raw.trim().toLowerCase().replace(/^.*[/\\]/, '');
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

export function normalizeWindowProcessName(raw: string): string {
  return raw.trim().slice(0, DESKTOP_AUTOMATION_MAX_PROCESS_LEN);
}

export function normalizeWindowTitle(raw: string): string {
  return raw.trim().slice(0, DESKTOP_AUTOMATION_MAX_TITLE_LEN);
}

const HOTKEY_MODIFIER_CANONICAL: Record<string, string> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  ctrl: 'Control',
  control: 'Control',
  command: 'Command',
  cmd: 'Command',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
};

export function normalizeEmergencyHotkey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    return null;
  }
  const parts = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) {
    return null;
  }
  const modifiersRaw = parts.slice(0, -1);
  const key = parts[parts.length - 1] ?? '';
  const seen = new Set<string>();
  const normalizedMods: string[] = [];
  for (const mod of modifiersRaw) {
    const canon = HOTKEY_MODIFIER_CANONICAL[mod.toLowerCase()];
    if (!canon) return null;
    if (!seen.has(canon)) {
      seen.add(canon);
      normalizedMods.push(canon);
    }
  }
  const keyLower = key.toLowerCase();
  if (!key || HOTKEY_MODIFIER_CANONICAL[keyLower] || keyLower === 'esc' || keyLower === 'escape') {
    return null;
  }
  const result = `${normalizedMods.join('+')}+${key}`;
  return result.length <= 64 ? result : null;
}

export function buildAllowedWindowId(processName: string, title: string): string {
  const normProc = normalizeDesktopAppToken(normalizeWindowProcessName(processName));
  const cleanTitle = normalizeWindowTitle(title);
  const raw = `${normProc}:${cleanTitle}`;
  if (raw.length <= 128) {
    return raw;
  }
  const hash = fnv1a32Hex(raw);
  const procSlice = normProc.slice(0, 32);
  const titleBudget = Math.max(0, 128 - procSlice.length - 1 - 1 - hash.length);
  return `${procSlice}:${cleanTitle.slice(0, titleBudget)}#${hash}`;
}

export { zhDesktopAutomation, enDesktopAutomation };
