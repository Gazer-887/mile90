import { getLocale, type Locale } from './index.js';
import enExternalCli from './locales/en-US/external-cli.js';
import zhExternalCli from './locales/zh-CN/external-cli.js';

/**
 * 「外援」功能的独立文案模块。
 *
 * 为什么不直接进 `dictionaries`：P4-B 与并行批次共享 `i18n/index.ts` 的写域，
 * 这里先按独立模块交付（含自己的查表函数），协调端把两个字典挂进主表即可；
 * 挂接前本模块也能独立工作，并保证中英逐键配对。
 */

export type ExternalCliMessageKey = keyof typeof zhExternalCli;

export const EXTERNAL_CLI_I18N_NAMESPACE = 'externalCli' as const;

const dictionaries: Record<Locale, Record<ExternalCliMessageKey, string>> = {
  'zh-CN': zhExternalCli,
  'en-US': enExternalCli,
};

export function formatExternalCliMessage(
  template: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}

export function externalCliMessage(locale: Locale, key: ExternalCliMessageKey): string {
  return dictionaries[locale]?.[key] ?? dictionaries['zh-CN'][key];
}

/** 按当前激活语言取外援文案（与 `t()` 同源，但不依赖主字典的键并集）。 */
export function te(key: ExternalCliMessageKey, vars?: Record<string, string | number>): string {
  return formatExternalCliMessage(externalCliMessage(getLocale(), key), vars);
}

export { zhExternalCli, enExternalCli };