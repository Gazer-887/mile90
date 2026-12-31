import { t } from '@shared/i18n/index.js';

/**
 * 浏览器桥的渲染层入口。
 *
 * 为什么单独一份而不是并进 `types/bridge.ts`：`DesktopBridge` 的契约面由侧边对话与
 * 输入台两批同时维护，浏览器桥是独立命名空间（`window.jiushililuBrowser`），
 * 单独声明既不冲突，也便于后续整体替换实现。
 */

import type { BrowserBridge } from '@shared/browser';

declare global {
  interface Window {
    /** 浏览器宿主桥：只在桌面端存在；缺失表示当前环境没有内置浏览器。 */
    jiushililuBrowser?: BrowserBridge;
  }
}

export function getBrowserBridge(): BrowserBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.jiushililuBrowser;
  if (!bridge || typeof bridge.listPages !== 'function') return null;
  return bridge;
}

export function requireBrowserBridge(): BrowserBridge {
  const bridge = getBrowserBridge();
  if (!bridge) {
    throw new Error(t('workbench.rendererBrowserUnavailable'));
  }
  return bridge;
}
