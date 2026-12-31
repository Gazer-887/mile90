import { t } from './i18n/index.js';

import type { ErrorInfo } from './contracts.js';

// 跨 contextBridge 的错误运输约定（单一真源）。
// Electron 在世界之间传递时会重建 Error 实例并丢弃自定义属性（code/name/recoverable 等，仅 message 保留），
// 因此改用可结构化克隆的纯对象承载错误信息：预加载写入、渲染层入口还原为带 code 的 Error。
export const BRIDGE_ERROR_MARKER = '__jsllBridgeError';

export interface BridgeErrorPayload {
  [BRIDGE_ERROR_MARKER]: true;
  code: ErrorInfo['code'];
  message: string;
  recoverable: boolean;
  detail: string | null;
  retryAfterMs?: number | null;
  providerId?: string | null;
  modelId?: string | null;
}

export function createBridgeErrorPayload(info: ErrorInfo): BridgeErrorPayload {
  return {
    [BRIDGE_ERROR_MARKER]: true,
    code: info.code,
    message: info.message,
    recoverable: info.recoverable,
    detail: info.detail,
    ...(typeof info.retryAfterMs === 'number' && Number.isFinite(info.retryAfterMs)
      ? { retryAfterMs: info.retryAfterMs }
      : {}),
    ...(typeof info.providerId === 'string' ? { providerId: info.providerId } : {}),
    ...(typeof info.modelId === 'string' ? { modelId: info.modelId } : {}),
  };
}

export function isBridgeErrorPayload(value: unknown): value is BridgeErrorPayload {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record[BRIDGE_ERROR_MARKER] === true &&
    typeof record.code === 'string' &&
    typeof record.message === 'string'
  );
}

/**
 * 解 IPC 信封（{ok:true,data} / {ok:false,error}）。
 *
 * 单一入口，避免每个调用点自行读 envelope.error.code：只要 handler 少包一层信封，
 * 旧写法就会抛「Cannot read properties of undefined (reading 'code')」，
 * 把「宿主返回格式错误」伪装成业务错误。这里对畸形响应给出明确的 INTERNAL_ERROR。
 */
export function decodeIpcEnvelope<T>(envelope: unknown): T {
  if (!envelope || typeof envelope !== 'object') {
    throw createBridgeErrorPayload({
      code: 'INTERNAL_ERROR',
      message: t('common.bridgeEnvelope.invalid'),
      recoverable: false,
      detail: null,
    });
  }
  const record = envelope as Record<string, unknown>;
  if (record.ok === true) {
    return record.data as T;
  }
  if (isBridgeErrorPayload(record.error)) {
    throw record.error;
  }
  // 路由层返回的是 ErrorInfo（code/message/recoverable/detail），不是标记载荷；
  // 这里统一转成可跨 contextBridge 的标记载荷。
  if (
    typeof record.error === 'object' &&
    record.error !== null &&
    typeof (record.error as Record<string, unknown>).code === 'string' &&
    typeof (record.error as Record<string, unknown>).message === 'string'
  ) {
    const info = record.error as ErrorInfo;
    throw createBridgeErrorPayload({
      code: info.code,
      message: info.message,
      recoverable: info.recoverable ?? false,
      detail: info.detail ?? null,
      ...(typeof info.retryAfterMs === 'number' && Number.isFinite(info.retryAfterMs)
        ? { retryAfterMs: info.retryAfterMs }
        : {}),
      ...(typeof info.providerId === 'string' ? { providerId: info.providerId } : {}),
      ...(typeof info.modelId === 'string' ? { modelId: info.modelId } : {}),
    });
  }
  throw createBridgeErrorPayload({
    code: 'INTERNAL_ERROR',
    message: t('common.bridgeEnvelope.missingError'),
    recoverable: false,
    detail:
      typeof record.error === 'object' && record.error !== null
        ? JSON.stringify(record.error).slice(0, 500)
        : null,
  });
}
