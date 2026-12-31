export const RECOVERY_WINDOW_MS = 60_000;
export const MAX_AUTO_RELOADS = 2;
export const RECOVERY_RELOAD_URL = 'jiushililu-recovery://reload';
export const RECOVERY_FRESH_SESSION_URL = 'jiushililu-recovery://fresh';

interface RecoveryDetails {
  locale: 'zh-CN' | 'en-US';
  baseTheme: 'light' | 'dark';
  /** 调用方先脱敏，页面只负责 HTML 转义。 */
  reason: string;
  exitCode: number;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function buildMainWindowRecoveryHtml({ locale, baseTheme, reason, exitCode }: RecoveryDetails): string {
  const zh = locale === 'zh-CN';
  const title = zh ? '工作台多次意外退出' : 'Workbench stopped unexpectedly';
  const colors = baseTheme === 'dark'
    ? '--paper:#191b20;--ink:#eceef2;--link:#aacaff'
    : '--paper:#faf9f6;--ink:#21242a;--link:#174f99';
  return `<!doctype html><html lang="${zh ? 'zh-CN' : 'en-US'}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title><style>
:root{${colors}}body{background:var(--paper);color:var(--ink);font:16px/1.6 system-ui;margin:12vh auto;padding:0 2rem;max-width:38rem;overflow-wrap:anywhere}
nav{display:flex;gap:1rem;flex-wrap:wrap}a{color:var(--link);padding:.5rem .8rem;border:1px solid;border-radius:.5rem}
</style></head><body><main><h1>${title}</h1>
<p>${zh ? '已暂停自动重载。如果上次的会话无法打开，请从空白会话开始。' : 'Automatic reloads are paused. If the previous session fails to open, start a fresh session.'}</p>
<p>${zh ? '原因' : 'Reason'} · ${escapeHtml(reason)}<br>${zh ? '退出码' : 'Exit code'} · ${escapeHtml(String(exitCode))}</p>
<nav><a href="${RECOVERY_RELOAD_URL}">${zh ? '重新加载工作台' : 'Reload Workbench'}</a>
<a href="${RECOVERY_FRESH_SESSION_URL}">${zh ? '打开空白会话' : 'Open Fresh Session'}</a></nav></main></body></html>`;
}

export function createMainWindowRecoveryController({
  now = Date.now, windowMs = RECOVERY_WINDOW_MS, maxAutoReloads = MAX_AUTO_RELOADS,
}: { now?: () => number; windowMs?: number; maxAutoReloads?: number } = {}) {
  let attempts: number[] = [];
  let showingRecoveryPage = false;
  function reset() {
    attempts = [];
    showingRecoveryPage = false;
  }
  return {
    reset,
    markRendererLoaded() {
      // 正常渲染器完成加载只退出恢复页状态；崩溃时间戳保留，避免借手动回退刷掉 60s 预算。
      showingRecoveryPage = false;
    },
    isShowingRecoveryPage: () => showingRecoveryPage,
    handleCrash(details: RecoveryDetails & { isQuitting: boolean }) {
      if (details.isQuitting || details.reason === 'clean-exit') return { action: 'ignore' } as const;
      const time = now();
      attempts = attempts.filter(at => time - at < windowMs);
      if (attempts.length < maxAutoReloads) {
        showingRecoveryPage = false;
        const attempt = attempts.push(time);
        return { action: 'auto-reload', attempt, remaining: maxAutoReloads - attempt } as const;
      }
      showingRecoveryPage = true;
      const html = buildMainWindowRecoveryHtml(details);
      return { action: 'show-recovery-page', html, dataUrl: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` } as const;
    },
    handleRecoveryNavigation(url: string) {
      if (!showingRecoveryPage || (url !== RECOVERY_RELOAD_URL && url !== RECOVERY_FRESH_SESSION_URL)) return null;
      reset();
      return url === RECOVERY_RELOAD_URL ? 'reload' as const : 'fresh' as const;
    },
  };
}

export type MainWindowRecoveryController = ReturnType<typeof createMainWindowRecoveryController>;

function isRecoveryDocumentUrl(url: string): boolean {
  return url.startsWith('data:text/html');
}

/**
 * 主窗崩溃恢复编排：唯一调度崩溃重载、恢复页加载与恢复页状态同步。
 * 恢复页可被历史回退（不触发 will-navigate）或外部加载中止离开，因此显式状态必须与
 * did-finish-load 的合法渲染器 URL 同步，否则后续真实崩溃会被恢复页守卫永久吞掉。
 */
export function createMainWindowRecoveryCoordinator(deps: {
  controller?: MainWindowRecoveryController;
  loadRenderer: (options?: { freshSession?: boolean }) => Promise<void>;
  loadUrl: (url: string) => Promise<void>;
  canLoad: () => boolean;
  currentUrl: () => string;
  isAllowedRendererUrl: (url: string) => boolean;
  redactReason: (reason: string) => string;
  getDisplayContext: () => { locale: 'zh-CN' | 'en-US'; baseTheme: 'light' | 'dark' };
  isQuitting: () => boolean;
  setNavigationReady: (ready: boolean) => void;
  onError?: () => void;
}) {
  const controller = deps.controller ?? createMainWindowRecoveryController();
  let generation = 0;
  const schedule = (load: () => Promise<void>, onRejected?: () => void) => {
    const current = ++generation;
    deps.setNavigationReady(false);
    setImmediate(() => {
      if (current !== generation || !deps.canLoad()) return;
      void Promise.resolve().then(load).catch(() => {
        onRejected?.();
        deps.onError?.();
      });
    });
  };
  return {
    getGeneration: () => generation,
    onRecoveryNavigate(url: string): boolean {
      const action = controller.handleRecoveryNavigation(url);
      if (!action) return false;
      schedule(() => deps.loadRenderer({ freshSession: action === 'fresh' }));
      return true;
    },
    onRenderProcessGone(details: { reason: string; exitCode: number }): void {
      if (!deps.canLoad()) return;
      deps.setNavigationReady(false);
      if (controller.isShowingRecoveryPage()) {
        if (isRecoveryDocumentUrl(deps.currentUrl())) return;
        controller.markRendererLoaded();
      }
      const decision = controller.handleCrash({
        reason: deps.redactReason(details.reason),
        exitCode: details.exitCode,
        isQuitting: deps.isQuitting(),
        ...deps.getDisplayContext(),
      });
      if (decision.action === 'auto-reload') {
        schedule(() => deps.loadRenderer());
      } else if (decision.action === 'show-recovery-page') {
        schedule(() => deps.loadUrl(decision.dataUrl), () => {
          if (deps.canLoad() && !isRecoveryDocumentUrl(deps.currentUrl())) controller.markRendererLoaded();
        });
      }
    },
    onDidFinishLoad(url: string): boolean {
      const allowed = deps.isAllowedRendererUrl(url);
      if (allowed) controller.markRendererLoaded();
      return allowed;
    },
  };
}
