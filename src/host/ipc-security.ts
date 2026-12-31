import { t } from '../shared/i18n/index.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { approvalDenied } from '../core/errors.js';

export interface IpcSenderFrameLike {
  readonly url: string;
}

export interface IpcWebContentsLike {
  readonly id: number;
  readonly mainFrame: IpcSenderFrameLike | null;
  getURL(): string;
}

export interface IpcInvokeEventLike {
  readonly sender: IpcWebContentsLike;
  readonly senderFrame: IpcSenderFrameLike | null;
}

export interface AllowedRendererOriginConfig {
  rendererHtmlPath?: string;
  devServerUrl?: string;
}

function normalizeUrlForCompare(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      const p = decodeURIComponent(parsed.pathname);
      return process.platform === 'win32'
        ? `file://${p.toLowerCase()}`
        : `file://${p}`;
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
    }
    return null;
  } catch {
    return null;
  }
}

export function isAllowedRendererUrl(
  candidateUrl: string,
  config: AllowedRendererOriginConfig,
): boolean {
  if (!candidateUrl || typeof candidateUrl !== 'string') {
    return false;
  }

  if (config.devServerUrl) {
    try {
      const expected = new URL(config.devServerUrl);
      const actual = new URL(candidateUrl);
      const isLoopback =
        expected.hostname === 'localhost' ||
        expected.hostname === '127.0.0.1' ||
        expected.hostname === '[::1]';
      if (
        isLoopback &&
        actual.protocol === expected.protocol &&
        actual.host.toLowerCase() === expected.host.toLowerCase()
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }

  if (config.rendererHtmlPath) {
    const expectedFileUrl = pathToFileURL(path.resolve(config.rendererHtmlPath)).href;
    const normExpected = normalizeUrlForCompare(expectedFileUrl);
    const normActual = normalizeUrlForCompare(candidateUrl);
    if (normExpected !== null && normActual === normExpected) {
      return true;
    }
  }

  return false;
}

export function assertAuthorizedIpcSender(
  event: IpcInvokeEventLike,
  expectedWebContents: IpcWebContentsLike | IpcWebContentsLike[] | null,
  allowedOriginConfig: AllowedRendererOriginConfig,
): void {
  const allowed = Array.isArray(expectedWebContents)
    ? expectedWebContents.filter((wc): wc is IpcWebContentsLike => Boolean(wc))
    : expectedWebContents
      ? [expectedWebContents]
      : [];
  if (allowed.length === 0) {
    throw approvalDenied(t('errors.host.senderMissingWindow'));
  }
  // 多窗场景：调用方必须是受控窗口集合里的某一个（拖出的页签窗口也算受控窗口）。
  const matched = allowed.find(
    (wc) => event.sender === wc && event.sender.id === wc.id,
  );
  if (!matched) {
    throw approvalDenied(t('errors.host.senderUntrustedWindow'));
  }
  if (!event.senderFrame) {
    throw approvalDenied(t('errors.host.senderMissingFrame'));
  }
  if (!matched.mainFrame || event.senderFrame !== matched.mainFrame) {
    throw approvalDenied(t('errors.host.senderSubframe'));
  }

  const frameUrl = event.senderFrame.url;
  const pageUrl = event.sender.getURL();
  if (
    !isAllowedRendererUrl(frameUrl, allowedOriginConfig) ||
    !isAllowedRendererUrl(pageUrl, allowedOriginConfig)
  ) {
    throw approvalDenied(t('errors.host.senderUntrustedOrigin'));
  }
}
