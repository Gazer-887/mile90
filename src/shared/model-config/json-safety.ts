import { translate, type Locale } from '../i18n/index.js';

/**
 * JSON 安全基础件：不依赖 CEL 引擎，供存储归一化等轻量路径复用，
 * 避免 142KB vendored bundle 经无关路径进入主进程包体。
 */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DIAGNOSTIC_LOCALE = 'zh-CN';

/** 错误原文用于日志和持久化，界面可按当前语言重新生成同一诊断。 */
export type ModelOptionDiagnostic = (locale: Locale) => string;

export class ModelOptionMapError extends Error {
  readonly offset: number | null;
  readonly #diagnostic: string | ModelOptionDiagnostic;

  constructor(diagnostic: string | ModelOptionDiagnostic, offset?: number | null, options?: ErrorOptions) {
    const reason = typeof diagnostic === 'string' ? diagnostic : diagnostic(DIAGNOSTIC_LOCALE);
    super(`${reason}${Number.isInteger(offset) ? ` (offset ${String(offset)})` : ''}`, options);
    this.name = 'ModelOptionMapError';
    this.offset = Number.isInteger(offset) ? (offset as number) : null;
    this.#diagnostic = diagnostic;
  }

  messageForLocale(locale: Locale): string {
    if (locale === DIAGNOSTIC_LOCALE || typeof this.#diagnostic === 'string') return this.message;
    const reason = this.#diagnostic(locale);
    return this.offset === null ? reason : `${reason} (offset ${this.offset})`;
  }
}

export function fail(diagnostic: ModelOptionDiagnostic, offset?: number | null): never {
  throw new ModelOptionMapError(diagnostic, offset);
}

export function plainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

export function safeKey(key: unknown, offset?: number | null): void {
  if (typeof key !== 'string') fail(locale => translate(locale, 'settings.modelConfig.error.objectKey'), offset);
  if (FORBIDDEN_KEYS.has(key)) fail(locale => translate(locale, 'settings.modelConfig.error.forbiddenKey', { key }), offset);
}