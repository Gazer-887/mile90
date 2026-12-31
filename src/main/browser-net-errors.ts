import type { BrowserPageErrorDetail, BrowserPageErrorKind } from '../shared/browser.js';
import { getLocale, translate, type Locale } from '../shared/i18n/index.js';

/**
 * Chromium 网络错误码 → 用户能理解的分类与建议。
 *
 * 码表见 net/base/net_error_list.h；这里只覆盖内置浏览器实际会遇到的那批，
 * 其余一律归 other——宁可给通用建议，也不编造具体原因。
 *
 * 放在独立文件而不是 BrowserService 里：这是纯逻辑，import 本文件不牵进
 * electron，可以直接单测码表映射（service 文件 import electron，测不了）。
 */
export function formatBrowserPageError(
  kind: BrowserPageErrorKind,
  raw: string,
  locale: Locale = getLocale(),
): BrowserPageErrorDetail {
  return {
    kind,
    message: translate(locale, `errors.browserNet.${kind}.message`),
    hint: translate(locale, `errors.browserNet.${kind}.hint`),
    raw,
  };
}

export function classifyNetFailure(code: number, description: string, locale?: Locale): BrowserPageErrorDetail {
  const raw = `${description || 'unknown'}（${code}）`;
  if (code === -105 || code === -137) {
    return formatBrowserPageError('dns', raw, locale);
  }
  if (code === -101 || code === -102 || code === -103 || code === -104) {
    return formatBrowserPageError('refused', raw, locale);
  }
  if (code === -7 || code === -118) {
    return formatBrowserPageError('timeout', raw, locale);
  }
  if (code === -106 || code === -109 || code === -21) {
    return formatBrowserPageError('offline', raw, locale);
  }
  if (code === -107 || code === -501 || (code <= -200 && code >= -219)) {
    return formatBrowserPageError('ssl', raw, locale);
  }
  return formatBrowserPageError('other', raw, locale);
}

/** Chromium 错误名的数字码（navigate 抛错时只剩名字，需要还原成码才能分类）。 */
const NET_ERROR_NAME_TO_CODE: Record<string, number> = {
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_NAME_RESOLUTION_FAILED: -137,
  ERR_CONNECTION_REFUSED: -102,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_CLOSED: -103,
  ERR_CONNECTION_FAILED: -104,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_TIMED_OUT: -118,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_NETWORK_CHANGED: -21,
  ERR_SSL_PROTOCOL_ERROR: -107,
  ERR_INSECURE_RESPONSE: -501,
  ERR_CERT_COMMON_NAME_INVALID: -200,
  ERR_CERT_DATE_INVALID: -201,
  ERR_CERT_AUTHORITY_INVALID: -202,
};

/** navigate() 的异常只剩一句文本时，尽量从中还原错误码再分类。 */
export function classifyNavigationFailure(message: string, locale?: Locale): BrowserPageErrorDetail {
  // 半角与全角括号都认：did-fail-load 那边拼的是全角「（），loadURL 抛的是半角。
  const codeMatch = /[（(](-?\d+)[）)]\s*$/.exec(message);
  if (codeMatch) {
    return classifyNetFailure(Number(codeMatch[1]), message, locale);
  }
  const nameMatch = /\b(net::)?(ERR_[A-Z_]+)/.exec(message);
  if (nameMatch && NET_ERROR_NAME_TO_CODE[nameMatch[2]!] !== undefined) {
    return classifyNetFailure(NET_ERROR_NAME_TO_CODE[nameMatch[2]!]!, message, locale);
  }
  return classifyNetFailure(-2, message, locale);
}