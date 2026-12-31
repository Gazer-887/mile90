import { expect, it, vi } from 'vitest';
import {
  buildMainWindowRecoveryHtml, createMainWindowRecoveryController, createMainWindowRecoveryCoordinator,
  RECOVERY_FRESH_SESSION_URL, RECOVERY_RELOAD_URL,
} from '../../src/main/main-window-recovery.js';

const crash = { reason: 'crashed', exitCode: 11, isQuitting: false, locale: 'zh-CN', baseTheme: 'dark' } as const;

it('退出不消耗预算，第三次异常显示安全的静态恢复页', () => {
  const controller = createMainWindowRecoveryController();
  expect(controller.handleCrash({ ...crash, isQuitting: true })).toEqual({ action: 'ignore' });
  expect(controller.handleCrash({ ...crash, reason: 'clean-exit' })).toEqual({ action: 'ignore' });
  expect(controller.handleCrash(crash)).toEqual({ action: 'auto-reload', attempt: 1, remaining: 1 });
  expect(controller.handleCrash(crash)).toEqual({ action: 'auto-reload', attempt: 2, remaining: 0 });
  const result = controller.handleCrash({ ...crash, reason: '<script>alert(1)</script>&"' });
  if (result.action !== 'show-recovery-page') throw new Error(result.action);
  expect(result.dataUrl).toBe('data:text/html;charset=utf-8,' + encodeURIComponent(result.html));
  expect(result.html).toContain("default-src 'none'; style-src 'unsafe-inline'");
  expect(result.html).not.toContain('<script');
  expect(result.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;');
  expect(result.html).toContain('退出码 · 11');
  expect(result.html).toContain('--paper:#191b20');
  expect(result.html).toContain('href="jiushililu-recovery://reload">重新加载工作台');
  expect(result.html).toContain('href="jiushililu-recovery://fresh">打开空白会话');
  const en = buildMainWindowRecoveryHtml({ ...crash, baseTheme: 'light', locale: 'en-US' });
  expect(en).toContain('--paper:#faf9f6');
  expect(en).toContain('href="jiushililu-recovery://reload">Reload Workbench');
  expect(en).toContain('href="jiushililu-recovery://fresh">Open Fresh Session');
});

it('滑动窗口只归还已过期的预算', () => {
  let time = 0;
  const controller = createMainWindowRecoveryController({ now: () => time });
  controller.handleCrash(crash);
  time = 30_000;
  controller.handleCrash(crash);
  time = 59_999;
  expect(controller.handleCrash(crash).action).toBe('show-recovery-page');
  time = 60_001;
  expect(controller.handleCrash(crash)).toEqual({ action: 'auto-reload', attempt: 2, remaining: 0 });
  expect(controller.isShowingRecoveryPage()).toBe(false);
  time += 60_001;
  expect(controller.handleCrash(crash)).toEqual({ action: 'auto-reload', attempt: 1, remaining: 1 });
});

it.each([[RECOVERY_RELOAD_URL, 'reload'], [RECOVERY_FRESH_SESSION_URL, 'fresh']])(
  '仅恢复页接受一次精确导航 %s', (url, action) => {
    const controller = createMainWindowRecoveryController();
    expect(controller.handleRecoveryNavigation(url)).toBeNull();
    for (let i = 0; i < 3; i++) controller.handleCrash(crash);
    for (const other of [url + '/', url + '?x', 'https://example.org']) {
      expect(controller.handleRecoveryNavigation(other)).toBeNull();
    }
    expect(controller.isShowingRecoveryPage()).toBe(true);
    expect(controller.handleRecoveryNavigation(url)).toBe(action);
    expect(controller.handleRecoveryNavigation(url)).toBeNull();
    expect(controller.isShowingRecoveryPage()).toBe(false);
    expect(controller.handleCrash(crash)).toEqual({ action: 'auto-reload', attempt: 1, remaining: 1 });
  },
);

it('正常渲染器加载只清恢复页标志、不清 60s 崩溃预算，lang 固定白名单值', () => {
  let time = 0;
  const controller = createMainWindowRecoveryController({ now: () => time });
  expect(controller.handleCrash(crash).action).toBe('auto-reload');
  expect(controller.handleCrash(crash).action).toBe('auto-reload');
  expect(controller.handleCrash(crash).action).toBe('show-recovery-page');
  expect(controller.isShowingRecoveryPage()).toBe(true);
  controller.markRendererLoaded();
  expect(controller.isShowingRecoveryPage()).toBe(false);
  expect(controller.handleCrash(crash).action).toBe('show-recovery-page');
  time = 60_001;
  expect(controller.handleCrash(crash).action).toBe('auto-reload');

  const oddLocale = buildMainWindowRecoveryHtml({ ...crash, locale: 'en-US" onload="alert(1)' as never });
  expect(oddLocale).toContain('<html lang="en-US">');
  expect(oddLocale).not.toContain('onload=');
});

const flushRecovery = async () => {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

function coordinatorHarness(nowRef: { value: number } = { value: 0 }) {
  const controller = createMainWindowRecoveryController({ now: () => nowRef.value });
  const calls = {
    renderer: [] as Array<{ freshSession?: boolean } | undefined>,
    urls: [] as string[],
    errors: 0,
  };
  let url = 'file:///app/index.html?theme=dark';
  let canLoad = true;
  let quitting = false;
  let failRecoveryLoad = false;
  let failRendererLoad = false;
  let ready = true;
  const coordinator = createMainWindowRecoveryCoordinator({
    controller,
    loadRenderer: async (opts) => {
      calls.renderer.push(opts);
      if (failRendererLoad) throw new Error('loadFile aborted');
      url = opts?.freshSession
        ? 'file:///app/index.html?theme=dark&jsllFreshSession=1'
        : 'file:///app/index.html?theme=dark';
    },
    loadUrl: async (target) => {
      calls.urls.push(target);
      if (failRecoveryLoad) throw new Error('data url load aborted');
      url = target;
    },
    canLoad: () => canLoad,
    currentUrl: () => url,
    isAllowedRendererUrl: (candidate) => candidate.startsWith('file:///app/index.html'),
    redactReason: (reason) => reason.replaceAll('sk-secret-token', '[redacted]'),
    getDisplayContext: () => ({ locale: 'zh-CN', baseTheme: 'dark' }),
    isQuitting: () => quitting,
    setNavigationReady: (next) => { ready = next; },
    onError: () => { calls.errors += 1; },
  });
  return {
    coordinator, controller, calls,
    get ready() { return ready; },
    get url() { return url; }, set url(v: string) { url = v; },
    get canLoad() { return canLoad; }, set canLoad(v: boolean) { canLoad = v; },
    get quitting() { return quitting; }, set quitting(v: boolean) { quitting = v; },
    get failRecoveryLoad() { return failRecoveryLoad; }, set failRecoveryLoad(v: boolean) { failRecoveryLoad = v; },
    get failRendererLoad() { return failRendererLoad; }, set failRendererLoad(v: boolean) { failRendererLoad = v; },
  };
}

it('协调器：60s 内两次自动重载后停在恢复页，正常 URL 就绪门禁与恢复链接各守边界', async () => {
  const h = coordinatorHarness();
  const gone = { reason: 'crashed sk-secret-token', exitCode: 11 };

  h.coordinator.onRenderProcessGone(gone);
  expect(h.ready).toBe(false);
  await flushRecovery();
  expect(h.calls.renderer).toEqual([undefined]);
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(true);

  h.coordinator.onRenderProcessGone(gone);
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(2);
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(true);

  h.coordinator.onRenderProcessGone(gone);
  await flushRecovery();
  expect(h.calls.urls).toHaveLength(1);
  expect(h.calls.renderer).toHaveLength(2);
  expect(decodeURIComponent(h.calls.urls[0]!)).toContain('[redacted]');
  expect(decodeURIComponent(h.calls.urls[0]!)).not.toContain('sk-secret-token');
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(false);
  h.coordinator.onRenderProcessGone(gone);
  await flushRecovery();
  expect(h.calls.urls).toHaveLength(1);
  expect(h.calls.renderer).toHaveLength(2);

  expect(h.coordinator.onRecoveryNavigate(RECOVERY_RELOAD_URL + '/')).toBe(false);
  expect(h.coordinator.onRecoveryNavigate('jiushililu-recovery://other')).toBe(false);
  expect(h.coordinator.onRecoveryNavigate(RECOVERY_RELOAD_URL)).toBe(true);
  await flushRecovery();
  expect(h.calls.renderer.at(-1)).toEqual({ freshSession: false });
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(true);
  expect(h.coordinator.onRecoveryNavigate(RECOVERY_RELOAD_URL)).toBe(false);

  h.coordinator.onRenderProcessGone(gone);
  await flushRecovery();
  expect(h.calls.renderer.at(-1)).toBeUndefined();
  expect(h.calls.renderer).toHaveLength(4);
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(true);
  expect(h.coordinator.onRecoveryNavigate(RECOVERY_FRESH_SESSION_URL)).toBe(false);
});

it('协调器：fresh 链接传 freshSession=true，非恢复态一律拒绝且不触发加载', async () => {
  const h = coordinatorHarness();
  expect(h.coordinator.onRecoveryNavigate(RECOVERY_FRESH_SESSION_URL)).toBe(false);
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(0);

  for (let i = 0; i < 3; i++) h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  await flushRecovery();
  expect(h.coordinator.onRecoveryNavigate(RECOVERY_FRESH_SESSION_URL)).toBe(true);
  await flushRecovery();
  expect(h.calls.renderer.at(-1)).toEqual({ freshSession: true });
  expect(h.url).toContain('jsllFreshSession=1');
});

it('K-02 回归：恢复页经历史回退（不走 will-navigate）回到正常 URL 后，拒绝旧恢复链接且后续崩溃不被吞', async () => {
  const nowRef = { value: 0 };
  const h = coordinatorHarness(nowRef);
  for (let i = 0; i < 3; i++) h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  await flushRecovery();
  expect(h.calls.urls).toHaveLength(1);
  expect(h.controller.isShowingRecoveryPage()).toBe(true);

  h.url = 'file:///app/index.html?theme=dark';
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(true);
  expect(h.coordinator.onRecoveryNavigate(RECOVERY_RELOAD_URL)).toBe(false);
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(0);

  h.coordinator.onRenderProcessGone({ reason: 'crashed-again', exitCode: 7 });
  await flushRecovery();
  expect(h.calls.urls).toHaveLength(2);

  h.url = 'file:///app/index.html?theme=dark';
  expect(h.coordinator.onDidFinishLoad(h.url)).toBe(true);
  nowRef.value += 61_000;
  h.coordinator.onRenderProcessGone({ reason: 'crashed-later', exitCode: 9 });
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(1);
});

it('K-02 回归：恢复页 loadUrl 中止拒绝后不抛未捕获异常、不残留假恢复态', async () => {
  const nowRef = { value: 0 };
  const h = coordinatorHarness(nowRef);
  h.failRecoveryLoad = true;
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    for (let i = 0; i < 3; i++) h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await flushRecovery();
    await flushRecovery();
    expect(h.calls.urls).toHaveLength(1);
    expect(h.calls.errors).toBe(1);
    expect(h.url.startsWith('data:text/html')).toBe(false);
    expect(h.coordinator.onRecoveryNavigate(RECOVERY_RELOAD_URL)).toBe(false);
    nowRef.value += 61_000;
    h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
    await flushRecovery();
    expect(h.calls.renderer).toHaveLength(1);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});

it('并发/销毁/退出安全：同轮连续崩溃只执行最新一次加载，窗口销毁或退出时不加载，加载失败兜底计数', async () => {
  const h = coordinatorHarness();
  h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(1);

  h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  h.canLoad = false;
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(1);
  expect(h.calls.urls).toHaveLength(0);

  h.canLoad = true;
  h.quitting = true;
  h.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(1);

  h.quitting = false;
  h.coordinator.onRenderProcessGone({ reason: 'clean-exit', exitCode: 0 });
  await flushRecovery();
  expect(h.calls.renderer).toHaveLength(1);

  const h2 = coordinatorHarness();
  h2.failRendererLoad = true;
  h2.coordinator.onRenderProcessGone({ reason: 'crashed', exitCode: 1 });
  await flushRecovery();
  await flushRecovery();
  expect(h2.calls.renderer).toHaveLength(1);
  expect(h2.calls.errors).toBe(1);
});
