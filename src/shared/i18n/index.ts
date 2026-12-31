import enChat from './locales/en-US/chat.js';
import enCommon from './locales/en-US/common.js';
import enErrors from './locales/en-US/errors.js';
import enErrorsEcosystem from './locales/en-US/errors-ecosystem.js';
import enErrorsExtensions from './locales/en-US/errors-extensions.js';
import enErrorsTools from './locales/en-US/errors-tools.js';
import enGenui from './locales/en-US/genui.js';
import enMain from './locales/en-US/main.js';
import enSettings from './locales/en-US/settings.js';
import enSettingsFoundation from './locales/en-US/settings-foundation.js';
import enSettingsModelsAndMemory from './locales/en-US/settings-models-memory.js';
import enSettingsExtensions from './locales/en-US/settings-extensions.js';
import enTeam from './locales/en-US/team.js';
import enWorkbench from './locales/en-US/workbench.js';
import zhChat from './locales/zh-CN/chat.js';
import zhCommon from './locales/zh-CN/common.js';
import zhErrors from './locales/zh-CN/errors.js';
import zhErrorsEcosystem from './locales/zh-CN/errors-ecosystem.js';
import zhErrorsExtensions from './locales/zh-CN/errors-extensions.js';
import zhErrorsTools from './locales/zh-CN/errors-tools.js';
import zhGenui from './locales/zh-CN/genui.js';
import zhMain from './locales/zh-CN/main.js';
import zhSettings from './locales/zh-CN/settings.js';
import zhSettingsFoundation from './locales/zh-CN/settings-foundation.js';
import zhSettingsModelsAndMemory from './locales/zh-CN/settings-models-memory.js';
import zhSettingsExtensions from './locales/zh-CN/settings-extensions.js';
import zhTeam from './locales/zh-CN/team.js';
import zhWorkbench from './locales/zh-CN/workbench.js';

const dictionaries = {
  'zh-CN': {
    chat: zhChat, common: zhCommon, errors: { ...zhErrors, ...zhErrorsEcosystem, ...zhErrorsExtensions, ...zhErrorsTools }, genui: zhGenui,
    main: zhMain, settings: { ...zhSettings, ...zhSettingsFoundation, ...zhSettingsModelsAndMemory, ...zhSettingsExtensions }, team: zhTeam, workbench: zhWorkbench,
  },
  'en-US': {
    chat: enChat, common: enCommon, errors: { ...enErrors, ...enErrorsEcosystem, ...enErrorsExtensions, ...enErrorsTools }, genui: enGenui,
    main: enMain, settings: { ...enSettings, ...enSettingsFoundation, ...enSettingsModelsAndMemory, ...enSettingsExtensions }, team: enTeam, workbench: enWorkbench,
  },
};

export type Locale = keyof typeof dictionaries;
export type LocalePreference = Locale | 'auto';

const DEFAULT_LOCALE: Locale = 'zh-CN';

type Catalog = Record<string, Record<string, string>>;
type CatalogKeys<C extends Catalog> = {
  [N in keyof C & string]: `${N}.${keyof C[N] & string}`;
}[keyof C & string];
type Message<C extends Catalog, K extends string> = K extends `${infer N}.${infer Key}`
  ? Key extends keyof C[N] ? C[N][Key] : never
  : never;

type PlaceholderNames<S> = S extends `${string}{${infer Name}}${infer Rest}`
  ? Exclude<Name, ''> | PlaceholderNames<Rest>
  : never;
type WidenedMessages<C extends Catalog, K extends string = CatalogKeys<C>> = {
  [Key in K]: string extends Message<C, Key> ? Key : never;
}[K];
type ParameterDifferences<Left, Right> = Exclude<Left, Right> | Exclude<Right, Left>;
type ParameterMismatches<A extends Catalog, B extends Catalog, K extends string = CatalogKeys<A> & CatalogKeys<B>> = {
  [Key in K]: ParameterDifferences<PlaceholderNames<Message<A, Key>>, PlaceholderNames<Message<B, Key>>> extends never
    ? never
    : Key;
}[K];
type AssertNoIssues<T extends never> = T;
type Chinese = typeof dictionaries['zh-CN'];
type English = typeof dictionaries['en-US'];
type _CatalogParity = AssertNoIssues<
  | ParameterDifferences<keyof Chinese, keyof English>
  | ParameterDifferences<CatalogKeys<Chinese>, CatalogKeys<English>>
  | ParameterMismatches<Chinese, English>
  | WidenedMessages<Chinese>
  | WidenedMessages<English>
>;

export type TranslationKey = CatalogKeys<Chinese>;
type TranslationArgs<K extends TranslationKey> = [PlaceholderNames<Message<Chinese, K>>] extends [never]
  ? []
  : [params: Record<PlaceholderNames<Message<Chinese, K>>, string | number>];

let activeLocale: Locale = DEFAULT_LOCALE;
const localeListeners = new Set<() => void>();

export function resolveLocale(preference: LocalePreference = 'auto', systemLocale?: string): Locale {
  if (preference !== 'auto') return preference;

  const normalized = systemLocale?.trim().toLowerCase();
  if (!normalized || normalized === 'zh' || normalized.startsWith('zh-')) return DEFAULT_LOCALE;
  return 'en-US';
}

export function getLocale(): Locale {
  return activeLocale;
}

export function setActiveLocale(locale: Locale): void {
  if (locale === activeLocale) return;

  activeLocale = locale;
  for (const listener of localeListeners) listener();
}

export function subscribeLocale(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => { localeListeners.delete(listener); };
}

export function translate<K extends TranslationKey>(locale: Locale, key: K, ...args: TranslationArgs<NoInfer<K>>): string {
  const separator = key.indexOf('.');
  const namespace = key.slice(0, separator) as keyof Chinese;
  const messages: Readonly<Record<string, string>> = dictionaries[locale][namespace];
  const message = messages[key.slice(separator + 1)];
  const [params]: [Readonly<Record<string, string | number>>?] = args;

  return params ? message.replace(/\{([^}]+)\}/g, (placeholder, name: string) => (
    Object.hasOwn(params, name) ? String(params[name]) : placeholder
  )) : message;
}

export function t<K extends TranslationKey>(key: K, ...args: TranslationArgs<NoInfer<K>>): string {
  return translate(activeLocale, key, ...args);
}
