import { t } from '@shared/i18n';
import React from 'react';
import { createRoot } from 'react-dom/client';
import '@renderer/styles/tokens.css';
import '@renderer/styles/app.css';
import { App, resolveRootPendingDraftProvider } from '@renderer/App';
import { ErrorBoundary } from '@renderer/components/common/ErrorBoundary';
import { WindowFrame } from '@renderer/components/common/WindowFrame';
import { ToastProvider } from '@renderer/components/ui/Toast';
import { applyDocumentLocale, observeDocumentLocale, useI18n } from '@renderer/i18n';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { installDragSelectionLock } from '@renderer/utils/drag-selection-lock';

const DetachedWorkbenchWindow = React.lazy(() =>
  import('@renderer/components/workbench/DetachedWorkbenchWindow')
    .then(({ DetachedWorkbenchWindow }) => ({ default: DetachedWorkbenchWindow })),
);
const DetachedConversationWindow = React.lazy(() =>
  import('@renderer/components/chat/DetachedConversationWindow')
    .then(({ DetachedConversationWindow }) => ({ default: DetachedConversationWindow })),
);

const DetachedDesktopPipWindow = React.lazy(() =>
  import('@renderer/components/desktop-automation/DetachedDesktopPipWindow')
    .then(({ DetachedDesktopPipWindow }) => ({ default: DetachedDesktopPipWindow })),
);

const params = new URLSearchParams(window.location.search);
const conversation = params.get('jsllWindow') === 'conversation';
const desktopPip = params.get('jsllWindow') === 'desktop-pip';
const detached = desktopPip || conversation || params.get('jsllWindow') === 'detached';
const locale = params.get('locale');
applyDocumentLocale(locale === 'en-US' ? 'en-US' : 'zh-CN', detached);
const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error(t('errors.appRootMissing'));
}
observeDocumentLocale(getBridgeOrNull(), detached);
installDragSelectionLock();
const baseTheme = params.get('baseTheme');
if (baseTheme === 'light' || baseTheme === 'dark') {
  document.documentElement.dataset.baseTheme = baseTheme;
  document.documentElement.dataset.theme = params.get('theme') === 'custom' ? 'custom' : baseTheme;
}
if (detached) document.documentElement.dataset.windowKind = 'detached';

/**
 * 全局兜底（2026-11-19）：React 错误边界抓不到组件树之外的异步异常
 * （未处理的 promise 拒绝、事件回调里的 throw）。没有这一层，这些错会静默消失，
 * 用户只看到「点了没反应」。这里如实打到控制台，便于真机排查。
 */
window.addEventListener('unhandledrejection', (event) => {
  console.error(t('errors.appUnhandledRejection'), event.reason);
});
window.addEventListener('error', (event) => {
  console.error(t('errors.appUncaughtError'), event.error ?? event.message);
});

function RootShell() {
  const { t } = useI18n();
  return (
    <ToastProvider>
      <div className="app-shell-viewport relative flex min-h-0 flex-1 w-full flex-col overflow-hidden">
        {desktopPip ? (
          <ErrorBoundary region={t('errors.appDetachedRegion')} getPendingDraft={resolveRootPendingDraftProvider(true)}>
            <React.Suspense fallback={null}><DetachedDesktopPipWindow /></React.Suspense>
          </ErrorBoundary>
        ) : (
          <ErrorBoundary
            region={t(detached ? 'errors.appDetachedRegion' : 'errors.appMainRegion')}
            getPendingDraft={resolveRootPendingDraftProvider(detached)}
            fallbackHeader={<WindowFrame reserveControls label={t('errors.appTitleBar')} />}
          >
            {detached ? (
              <React.Suspense fallback={<WindowFrame reserveControls label={t('errors.appTitleBar')} />}>
                {conversation ? <DetachedConversationWindow /> : <DetachedWorkbenchWindow />}
              </React.Suspense>
            ) : <App />}
          </ErrorBoundary>
        )}
      </div>
    </ToastProvider>
  );
}

createRoot(rootEl).render(
  <React.StrictMode>
    <RootShell />
  </React.StrictMode>,
);
