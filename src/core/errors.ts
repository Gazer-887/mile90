import { classifyError, redactErrorText, type ErrorCategory, type CoreErrorCode, type ErrorInfo } from '../shared/contracts.js';
import { getLocale, t, translate, type Locale } from '../shared/i18n/index.js';
import { redactSensitiveText } from './security/redactor.js';

export { classifyError };

export function getErrorActionHint(category: ErrorCategory | null, locale: Locale = getLocale()): string | null {
  return category ? translate(locale, `errors.hint.${category}`) : null;
}

function safe(text: string): string {
  return redactSensitiveText(redactErrorText(text), { redactEnvAssignments: true }).text;
}

export class CoreError extends Error {
  readonly code: CoreErrorCode;
  readonly recoverable: boolean;
  readonly detail: string | null;
  readonly retryAfterMs: number | null;
  /** Concrete provider/model that produced the failure, when known. */
  readonly providerId: string | null;
  readonly modelId: string | null;
  declare readonly displayMessage?: () => string;

  constructor(
    code: CoreErrorCode,
    message: string,
    options?: {
      recoverable?: boolean;
      detail?: string | null;
      retryAfterMs?: number | null;
      providerId?: string | null;
      modelId?: string | null;
      cause?: unknown;
      displayMessage?: () => string;
    },
  ) {
    super(safe(message), options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CoreError';
    this.code = code;
    this.recoverable = options?.recoverable ?? false;
    this.detail = options?.detail != null ? safe(options.detail) : null;
    this.retryAfterMs = options?.retryAfterMs ?? null;
    this.providerId = options?.providerId ?? null;
    this.modelId = options?.modelId ?? null;
    // 模型与历史记录继续读取 message，桌面展示可以按当前语言取显示文本。
    if (options?.displayMessage) Object.defineProperty(this, 'displayMessage', { value: options.displayMessage });
  }

  toErrorInfo(): ErrorInfo {
    return toErrorInfo(this);
  }
}

export function isCoreError(err: unknown): err is CoreError {
  return err instanceof CoreError;
}

export function getErrorDisplayMessage(err: unknown): string {
  const info = toErrorInfo(err);
  return info.displayMessage ?? info.message;
}

function readErrorMessage(err: unknown): string {
  try {
    if (err !== null && (typeof err === 'object' || typeof err === 'function') && 'message' in err) {
      const value = (err as { message?: unknown }).message;
      if (typeof value === 'string') return safe(value);
    }
  } catch {
    // getter 抛错时继续走安全字符串化兜底。
  }
  try {
    return safe(String(err));
  } catch {
    return '';
  }
}

function classifyWithCause(err: unknown): ErrorCategory | null {
  const direct = classifyError(err);
  if (direct) return direct;
  const seen = new Set<object>();
  let current: unknown;
  try {
    current = err !== null && typeof err === 'object' ? (err as { cause?: unknown }).cause : null;
  } catch {
    return null;
  }
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const matched = classifyError(current);
    if (matched) return matched;
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return null;
    }
  }
  return null;
}

export function toErrorInfo(err: unknown): ErrorInfo {
  const core = isCoreError(err) ? err : null;
  const message = readErrorMessage(err);
  const category = classifyWithCause(err);
  const info: ErrorInfo = {
    code: core?.code ?? 'INTERNAL_ERROR',
    message,
    recoverable: core?.recoverable ?? false,
    detail: core?.detail != null ? safe(core.detail) : null,
    ...(core?.retryAfterMs != null ? { retryAfterMs: core.retryAfterMs } : {}),
    ...(core?.providerId != null ? { providerId: core.providerId } : {}),
    ...(core?.modelId != null ? { modelId: core.modelId } : {}),
  };
  if (category) {
    info.category = category;
    info.displayMessage = t(`errors.recovery.${category}`);
    info.actionHint = getErrorActionHint(category);
  }
  if (core?.displayMessage) {
    try {
      const display = core.displayMessage();
      info.displayMessage = typeof display === 'string' && display.trim() ? safe(display) : message;
    } catch {
      info.displayMessage = message;
    }
  }
  return info;
}

export function unsupported(capability: string, detail?: string): CoreError {
  return new CoreError('UNSUPPORTED', translate('zh-CN', 'errors.core.unsupported', { capability }), {
    recoverable: false,
    detail: detail ?? null,
    displayMessage: () => t('errors.core.unsupported', { capability }),
  });
}

export function hostMisconfig(message: string, detail?: string): CoreError {
  return new CoreError('HOST_MISCONFIG', message, {
    recoverable: false,
    detail: detail ?? null,
  });
}

export function notFound(entity: string, id: string): CoreError {
  return new CoreError('NOT_FOUND', translate('zh-CN', 'errors.core.notFound', { entity, id }), {
    recoverable: false,
    detail: null,
    displayMessage: () => t('errors.core.notFound', { entity, id }),
  });
}

export function validationError(message: string, detail?: string): CoreError {
  return new CoreError('VALIDATION_ERROR', message, {
    recoverable: true,
    detail: detail ?? null,
  });
}

export function localizedValidationError(render: (locale: Locale) => string): CoreError {
  return new CoreError('VALIDATION_ERROR', render('zh-CN'), {
    recoverable: true,
    displayMessage: () => render(getLocale()),
  });
}

export function storageIsolationError(message: string, detail?: string): CoreError {
  return new CoreError('STORAGE_ISOLATION_VIOLATION', message, {
    recoverable: false,
    detail: detail ?? null,
  });
}

export function leaseConflict(
  sessionId: string,
  holderProcessId: string,
  expiresAt: string,
): CoreError {
  return new CoreError(
    'LEASE_CONFLICT',
    translate('zh-CN', 'errors.core.leaseConflict', { sessionId, holderProcessId, expiresAt }),
    {
      recoverable: true,
      detail: holderProcessId,
      displayMessage: () => t('errors.core.leaseConflict', { sessionId, holderProcessId, expiresAt }),
    },
  );
}

export function approvalDenied(message: string, detail?: string): CoreError {
  return new CoreError('APPROVAL_DENIED', message, {
    recoverable: true,
    detail: detail ?? null,
  });
}

export function approvalMismatch(message: string, detail?: string): CoreError {
  return new CoreError('APPROVAL_MISMATCH', message, {
    recoverable: true,
    detail: detail ?? null,
  });
}
