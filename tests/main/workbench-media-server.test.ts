import assert from 'node:assert/strict';
import type { EventEmitter as NodeEventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { WorkbenchLayoutStore } from '../../src/main/workbench-layout-store.js';
import type { BrowserHostEvent } from '../../src/shared/browser.js';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';

type MockBeforeRequestHandler = (
  details: { url: string; resourceType?: string },
  callback: (res: { cancel: boolean }) => void,
) => void;

const mockElectronState = vi.hoisted(() => ({
  views: [] as Array<{
    partition: string;
    webContents: NodeEventEmitter & Record<string, unknown>;
  }>,
  sessionsByPartition: new Map<string, { onBeforeRequestHandler: MockBeforeRequestHandler | null; onCompletedHandler: unknown; events: NodeEventEmitter }>(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWebContents extends EventEmitter {
    url = '';
    title = '';
    loading = false;
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
    };
    async loadURL(targetUrl: string): Promise<void> {
      this.url = targetUrl;
      this.emit('did-start-navigation', { url: targetUrl, isSameDocument: false, isMainFrame: true });
      this.emit('did-navigate', {}, targetUrl);
      this.emit('did-finish-load');
    }
    getURL(): string {
      return this.url;
    }
    getTitle(): string {
      return this.title;
    }
    isLoading(): boolean {
      return this.loading;
    }
    setWindowOpenHandler(): void {}
    async capturePage(): Promise<never> { throw new Error('fixture capture failure'); }
    async executeJavaScript(): Promise<void> {}
    close(): void {}
  }

  class FakeWebContentsView {
    partition: string;
    webContents = new FakeWebContents();
    constructor(options?: { webPreferences?: { partition?: string } }) {
      this.partition = options?.webPreferences?.partition ?? '';
      mockElectronState.views.push(
        this as unknown as {
          partition: string;
          webContents: NodeEventEmitter & Record<string, unknown>;
        },
      );
    }
    setBackgroundColor(): void {}
    setVisible(): void {}
    setBounds(): void {}
  }

  const createFakeSession = (partition: string) => {
    const events = new EventEmitter();
    const holder = { onBeforeRequestHandler: null as MockBeforeRequestHandler | null, onCompletedHandler: null as unknown, events };
    mockElectronState.sessionsByPartition.set(partition, holder);
    return {
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {},
      setDisplayMediaRequestHandler: () => {},
      webRequest: {
        onBeforeRequest: (handler: MockBeforeRequestHandler) => {
          holder.onBeforeRequestHandler = handler;
        },
        onCompleted: (listener: unknown) => { holder.onCompletedHandler = listener; },
      },
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
      clearStorageData: async () => {},
      clearCache: async () => {},
    };
  };

  return {
    WebContentsView: FakeWebContentsView,
    session: {
      fromPartition: (partition: string) => createFakeSession(partition),
    },
  };
});

import {
  BrowserService,
} from '../../src/main/browser-service.js';
import {
  WorkbenchMediaServer,
  dispatchWorkbenchLayoutWithMediaBinding,
} from '../../src/main/workbench-media-server.js';

test('退出取消保留运行时，确认后等待清理完成才再次退出', async () => {
  const { createDesktopQuitHandler } = await import('../../src/main/desktop-lifecycle.js');
  const beginShutdown = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const flushed = Promise.withResolvers<void>();
  const cleanup = vi.fn(() => flushed.promise);
  const quit = vi.fn();
  const handle = createDesktopQuitHandler({ beginShutdown, cleanup, quit, onError: vi.fn() });
  const event = { preventDefault: vi.fn() };
  handle(event);
  assert.equal(event.preventDefault.mock.calls.length, 1);
  assert.equal(cleanup.mock.calls.length, 0);
  assert.equal(quit.mock.calls.length, 0);

  handle(event);
  handle(event);
  assert.equal(event.preventDefault.mock.calls.length, 3);
  assert.equal(beginShutdown.mock.calls.length, 2);
  assert.equal(cleanup.mock.calls.length, 1);
  assert.equal(quit.mock.calls.length, 0);
  flushed.resolve();
  await vi.waitFor(() => assert.equal(quit.mock.calls.length, 1));
  handle(event);
  assert.equal(event.preventDefault.mock.calls.length, 3);
  assert.equal(cleanup.mock.calls.length, 1);
});

test('壁纸响应按字节流式读，越界不打开文件，取消关闭响应', async () => {
  const { streamWallpaperVideo } = await import('../../src/main/desktop-lifecycle.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-wallpaper-range-'));
  try {
    const file = path.join(tmp, 'sample.mp4');
    fs.writeFileSync(file, '0123456789');
    const url = 'jiushililu-wallpaper://video/test';
    const full = await streamWallpaperVideo(file, new Request(url));
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(await full.text(), '0123456789');
    const partial = await streamWallpaperVideo(file, new Request(url, { headers: { Range: 'bytes=2-5' } }));
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await partial.text(), '2345');
    const invalid = await streamWallpaperVideo(file, new Request(url, { headers: { Range: 'bytes=10-' } }));
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('content-range'), 'bytes */10');
    const cancelled = await streamWallpaperVideo(file, new Request(url));
    await cancelled.body?.cancel();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('浏览器关闭或销毁页签会解绑其独占分区的监听', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-browser-close-'));
  const browser = new BrowserService({ dataDir: tmp, getWindow: () => null, emit: () => {} });
  try {
    for (const action of ['close', 'destroy']) {
      const page = await browser.createPage();
      const view = mockElectronState.views.at(-1)!;
      const holder = mockElectronState.sessionsByPartition.get(view.partition)!;
      assert.equal(typeof holder.onBeforeRequestHandler, 'function');
      assert.equal(typeof holder.onCompletedHandler, 'function');
      assert.equal(holder.events.listenerCount('will-download'), 1);
      if (action === 'close') await browser.closePage(page.pageId);
      else view.webContents.emit('destroyed');
      assert.equal(holder.onBeforeRequestHandler, null);
      assert.equal(holder.onCompletedHandler, null);
      assert.equal(holder.events.listenerCount('will-download'), 0);
    }
  } finally {
    await browser.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('浏览器桌面提示跟随语言，工具返回值保留原文', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-browser-locale-'));
  const locale = getLocale();
  const events: BrowserHostEvent[] = [];
  const browser = new BrowserService({ dataDir: tmp, getWindow: () => null, emit: (event) => events.push(event) });
  try {
    setActiveLocale('en-US');
    const page = await browser.createTab({});
    assert.equal(page.title, '新标签页');
    assert.equal(browser.getPage(page.pageId)?.title, 'New tab');
    assert.equal(browser.listPages()[0]?.title, 'New tab');
    const created = events.find((event) => event.type === 'page-created');
    assert.equal(created?.page.title, 'New tab');
    const result = await browser.switchTab({ pageId: page.pageId });
    assert.equal(result.detail, '切换到页签「新标签页」');
    const action = events.find((event) => event.type === 'agent-action');
    assert.equal(action?.label, 'Switched to tab “New tab”');
    assert.equal(browser.listTabs()[0]?.title, '新标签页');

    const scroll = await browser.scroll({ pageId: page.pageId, direction: 'bottom' });
    assert.equal(scroll.detail, '滚动页面（bottom）');
    const scrollAction = events.at(-1);
    assert.equal(scrollAction?.type === 'agent-action' && scrollAction.label, 'Scrolled the page (to the bottom)');

    await assert.rejects(browser.captureDraft(page.pageId), /browser_unsupported: Could not capture the page.*fixture capture failure/);
    await assert.rejects(browser.screenshot({ pageId: page.pageId, kind: 'viewport' }), /browser_unsupported：页面截图失败.*fixture capture failure/);

    const view = mockElectronState.views.at(-1)!;
    view.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', '', true);
    const desktopError = browser.getPage(page.pageId)?.errorDetail;
    const modelError = browser.listTabs()[0]?.errorDetail;
    assert.equal(desktopError?.message, 'The website’s domain name could not be resolved');
    assert.equal(modelError?.message, '网址的域名解析不到');
    assert.equal(desktopError?.raw, modelError?.raw);
    assert.equal(desktopError?.kind, 'dns');
    setActiveLocale('zh-CN');
    assert.deepEqual(browser.getPage(page.pageId)?.errorDetail, modelError);
  } finally {
    setActiveLocale(locale);
    await browser.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('内联媒体拦截在英文模式仍保留 IPC 识别的错误结构', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-denial-'));
  const locale = getLocale();
  const pathPolicyGuard = vi.fn(() => false);
  const server = new WorkbenchMediaServer({ pathPolicyGuard });
  try {
    const file = path.join(tmp, 'blocked.png');
    fs.writeFileSync(file, 'fixture');
    setActiveLocale('en-US');
    assert.throws(
      () => server.registerInlineMediaFile(file),
      (error) => isCoreError(error) && error.code === 'INTERNAL_ERROR' &&
        error.recoverable === false && error.message === 'The security policy blocked this inline image path.',
    );
    assert.equal(pathPolicyGuard.mock.calls.length, 1);
  } finally {
    setActiveLocale(locale);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('WorkbenchMediaServer：令牌去重、Range 206 流式读取、416/404 与 127.0.0.1 静态 HTML 越界拦截', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-srv-'));
  const server = new WorkbenchMediaServer();
  try {
    const mediaFile = path.join(tmp, 'sample.mp4');
    fs.writeFileSync(mediaFile, Buffer.from('0123456789abcdef'));

    const url1 = server.registerMediaFile(mediaFile);
    const url2 = server.registerMediaFile(mediaFile);
    assert.equal(url1, url2, '同路径应复用相同令牌');
    assert.match(url1, /^jiushililu-media:\/\/file\/[a-f0-9]{32}$/);

    // 200 全量
    const resFull = await server.handleMediaRequest(new Request(url1));
    assert.equal(resFull.status, 200);
    assert.equal(resFull.headers.get('content-type'), 'video/mp4');
    assert.equal(resFull.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await resFull.text(), '0123456789abcdef');

    // 206 Range
    const resRange = await server.handleMediaRequest(
      new Request(url1, { headers: { Range: 'bytes=2-5' } }),
    );
    assert.equal(resRange.status, 206);
    assert.equal(resRange.headers.get('content-range'), 'bytes 2-5/16');
    assert.equal(resRange.headers.get('content-length'), '4');
    assert.equal(await resRange.text(), '2345');

    // 416 Range 越界
    const resBadRange = await server.handleMediaRequest(
      new Request(url1, { headers: { Range: 'bytes=100-200' } }),
    );
    assert.equal(resBadRange.status, 416);

    // 404 无效令牌
    const res404 = await server.handleMediaRequest(
      new Request('jiushililu-media://file/00000000000000000000000000000000'),
    );
    assert.equal(res404.status, 404);

    // 127.0.0.1 静态 HTML 服务
    const rootDir = path.join(tmp, 'site');
    fs.mkdirSync(path.join(rootDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8');
    fs.writeFileSync(path.join(rootDir, '.env'), 'SECRET=1', 'utf8');
    const htmlPath = path.join(rootDir, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><head><title>演示页面</title></head><body>ok</body></html>', 'utf8');

    const served = await server.serveHtmlFile({ rootDir, filePath: htmlPath });
    assert.equal(served.title, '演示页面');
    assert.match(served.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/index\.html$/);

    const htmlRes = await fetch(served.url);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
    assert.match(await htmlRes.text(), /演示页面/);

    // 拦截 .env 与 .git/ 与 ..
    const base = served.url.slice(0, served.url.lastIndexOf('/'));
    const envRes = await fetch(`${base}/.env`);
    assert.equal(envRes.status, 403);
    const gitRes = await fetch(`${base}/.git/HEAD`);
    assert.equal(gitRes.status, 403);
    const baseUrl = new URL(base);
    const travStatus = await new Promise<number>((resolve, reject) => {
      const req = http.get(
        {
          hostname: baseUrl.hostname,
          port: Number(baseUrl.port),
          path: `${baseUrl.pathname}/%2e%2e/sample.mp4`,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
    });
    assert.equal(travStatus, 403);
  } finally {
    await server.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('WorkbenchMediaServer：P0-03 路径策略守卫与静态子资源收窄、P1-12 撤权、P1-13 句柄身份复核、#8 PDF 文件名与 #9/#10 魔数校验', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-p18-'));
  const vaultDir = path.join(tmp, 'vault');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'secret.html'), '<html>vault</html>', 'utf8');

  const server = new WorkbenchMediaServer({
    pathPolicyGuard: (absPath) => {
      const lower = absPath.toLowerCase();
      return !lower.startsWith(vaultDir.toLowerCase()) && !lower.includes('blocked-secret');
    },
  });

  try {
    // 1. P0-03：静态 HTML 拒绝 .sqlite/.db/.pem/.key 与 pathPolicyGuard 命中路径
    const siteDir = path.join(tmp, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    const entryHtml = path.join(siteDir, 'index.html');
    fs.writeFileSync(entryHtml, '<html><head><title>Safe</title></head><body>hi</body></html>', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'app.js'), 'console.log(1);', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'data.sqlite'), 'SQLite format 3', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'local.db'), 'db', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'private.pem'), '-----BEGIN PRIVATE KEY-----', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'api.key'), 'secret', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'blocked-secret.txt'), 'nope', 'utf8');

    const served = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: entryHtml,
      tabId: 'tab_1',
      sessionId: 'sess_1',
    });
    const base = served.url.slice(0, served.url.lastIndexOf('/'));

    assert.equal((await fetch(`${base}/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/data.sqlite`)).status, 403);
    assert.equal((await fetch(`${base}/local.db`)).status, 403);
    assert.equal((await fetch(`${base}/private.pem`)).status, 403);
    assert.equal((await fetch(`${base}/api.key`)).status, 403);
    assert.equal((await fetch(`${base}/blocked-secret.txt`)).status, 403);

    // 入口本身命中 pathPolicyGuard 时拒绝签发
    await assert.rejects(
      () => server.serveHtmlFile({ rootDir: vaultDir, filePath: path.join(vaultDir, 'secret.html') }),
      /安全策略/,
    );

    // 2. P1-12：按 tabId / rootDir 撤权后立即 404
    assert.equal(server.revokeHtmlTokensForTab('tab_1'), 1);
    assert.equal((await fetch(served.url)).status, 404);

    // 3. #8：PDF 响应头携带原始安全文件名，支持 ?name= 覆盖
    const pdfPath = path.join(tmp, '项目报告 2026.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n', 'utf8');
    const pdfUrl = server.registerMediaFile(pdfPath);
    const pdfRes = await server.handleMediaRequest(new Request(pdfUrl));
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    const disp = pdfRes.headers.get('content-disposition') ?? '';
    assert.ok(disp.startsWith("inline; filename*=UTF-8''"));
    assert.ok(decodeURIComponent(disp.split("UTF-8''")[1]!).includes('项目报告 2026.pdf'));

    const pdfCustomRes = await server.handleMediaRequest(new Request(`${pdfUrl}?name=custom-report.pdf`));
    assert.equal(
      pdfCustomRes.headers.get('content-disposition'),
      "inline; filename*=UTF-8''custom-report.pdf",
    );

    // 4. P1-13：文件被替换（ino 变化）后，当场撤销令牌并拒读（403 -> 随后 404）
    const replacedPath = path.join(tmp, 'replace.txt');
    fs.writeFileSync(replacedPath, 'v1', 'utf8');
    const replacedUrl = server.registerMediaFile(replacedPath);
    fs.unlinkSync(replacedPath);
    fs.writeFileSync(replacedPath, 'v2-replaced', 'utf8');
    const mismatchRes = await server.handleMediaRequest(new Request(replacedUrl));
    assert.equal(mismatchRes.status, 403);
    const afterRevokeRes = await server.handleMediaRequest(new Request(replacedUrl));
    assert.equal(afterRevokeRes.status, 404);

    // 5. #9 & #10：registerStickerFile / registerInlineMediaFile 校验魔数
    const pngPath = path.join(tmp, 'ok.png');
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    const stickerUrl = server.registerStickerFile(pngPath);
    assert.match(stickerUrl, /^jiushililu-media:\/\/file\/[a-f0-9]{32}$/);
    assert.equal(server.revokeMediaToken(stickerUrl), true);
    assert.equal((await server.handleMediaRequest(new Request(stickerUrl))).status, 404);

    const fakePngPath = path.join(tmp, 'fake.png');
    fs.writeFileSync(fakePngPath, 'not a png file', 'utf8');
    assert.throws(() => server.registerInlineMediaFile(fakePngPath), /魔数/);
  } finally {
    await server.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('S03, S22, S24：真实授权根传入 PathGuard、按页签/入口隔离令牌并禁访其他 HTML、HTTP 句柄身份失配与消失安全撤权', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-s03-22-24-'));
  const siteDir = path.join(tmp, 'site');
  fs.mkdirSync(path.join(siteDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(siteDir, 'assets'), { recursive: true });

  const demoHtml = path.join(siteDir, 'docs', 'demo.html');
  const otherHtml = path.join(siteDir, 'docs', 'other.html');
  const rootIndexHtml = path.join(siteDir, 'index.html');
  const cssPath = path.join(siteDir, 'assets', 'theme.css');
  fs.writeFileSync(demoHtml, '<html><head><title>Demo</title></head><body>demo</body></html>', 'utf8');
  fs.writeFileSync(otherHtml, '<html><body>secret-other</body></html>', 'utf8');
  fs.writeFileSync(rootIndexHtml, '<html><body>root-index</body></html>', 'utf8');
  fs.writeFileSync(cssPath, 'body { color: #111; }', 'utf8');

  const guardCalls: Array<{ absPath: string; authorizedRoot?: string }> = [];
  const server = new WorkbenchMediaServer({
    pathPolicyGuard: (absPath, authorizedRoot) => {
      guardCalls.push({ absPath, authorizedRoot });
      return Boolean(authorizedRoot);
    },
  });

  try {
    // S22：同一工作区签发两个不同页签令牌，绝不复用同一 token
    const s1 = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: demoHtml,
      tabId: 'tab_a',
      sessionId: 'sess_1',
    });
    const s2 = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: otherHtml,
      tabId: 'tab_b',
      sessionId: 'sess_1',
    });
    assert.notEqual(s1.token, s2.token);

    const originAndToken1 = new URL(s1.url).origin + '/' + s1.token;
    // 1. 允许访问本令牌登记的 entryFile
    assert.equal((await fetch(s1.url)).status, 200);
    // 2. 允许加载工作区根内白名单非 HTML 静态资源（Q5：兼容 ../assets/theme.css）
    assert.equal((await fetch(`${originAndToken1}/assets/theme.css`)).status, 200);
    // 3. 禁止借 demo.html 的令牌访问同工作区其他 .html 文件（other.html / index.html）
    assert.equal((await fetch(`${originAndToken1}/docs/other.html`)).status, 403);
    assert.equal((await fetch(`${originAndToken1}/index.html`)).status, 403);
    // S03：每次调用 PathPolicyGuard 都传入了真实签发根 siteDir
    assert.ok(guardCalls.length > 0);
    assert.ok(
      guardCalls.every(
        (c) =>
          c.authorizedRoot !== undefined &&
          path.resolve(c.authorizedRoot).toLowerCase() ===
            fs.realpathSync(siteDir).toLowerCase(),
      ),
    );

    // 4. 关 tab_a 只撤 tab_a，不影响 tab_b；bindHtmlTokenToTab 切换页签令牌立即撤旧
    assert.equal(server.revokeHtmlTokensForTab('tab_a'), 1);
    assert.equal((await fetch(s1.url)).status, 404);
    assert.equal((await fetch(s2.url)).status, 200);

    const s3 = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: demoHtml,
      sessionId: 'sess_1',
    });
    assert.equal(server.bindHtmlTokenToTab(s3.url, 'tab_b', 'sess_1'), true);
    assert.equal((await fetch(s2.url)).status, 404);
    assert.equal((await fetch(s3.url)).status, 200);

    // S24：模拟打开后目标文件在 realpath 复核瞬间消失 → 返回 404、撤权且无未处理异常
    const origRealpath = fs.realpathSync.bind(fs);
    const cssReal = origRealpath(cssPath).toLowerCase();
    let cssRealpathCalls = 0;
    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation((p, opts) => {
      const targetStr = String(p);
      if (
        targetStr.toLowerCase().endsWith('theme.css') &&
        path.resolve(targetStr).toLowerCase() === cssReal
      ) {
        cssRealpathCalls += 1;
        // 第 1 次为 open 前路径解析；第 2 次为 openSync 后的句柄复核，模拟竞态删除
        if (cssRealpathCalls === 2) {
          throw Object.assign(new Error('ENOENT: vanished after open'), { code: 'ENOENT' });
        }
      }
      return origRealpath(p, opts as never);
    });
    try {
      const originAndToken3 = new URL(s3.url).origin + '/' + s3.token;
      const vanishedRes = await fetch(`${originAndToken3}/assets/theme.css`);
      assert.equal(vanishedRes.status, 404);
      // 触发竞态失败后该令牌已被立即撤销
      assert.equal((await fetch(s3.url)).status, 404);
    } finally {
      realpathSpy.mockRestore();
    }
  } finally {
    await server.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('S22：按 pageId 绑定 HTML 令牌并在导航离开后关闭页签时按 pageId 精准撤权（不依赖原 URL）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-s22-page-'));
  const siteDir = path.join(tmp, 'site');
  fs.mkdirSync(siteDir, { recursive: true });
  const page1Html = path.join(siteDir, 'page1.html');
  const page2Html = path.join(siteDir, 'page2.html');
  const extraHtml = path.join(siteDir, 'extra.html');
  fs.writeFileSync(page1Html, '<html><title>P1</title><body>p1</body></html>', 'utf8');
  fs.writeFileSync(page2Html, '<html><title>P2</title><body>p2</body></html>', 'utf8');
  fs.writeFileSync(extraHtml, '<html><title>Extra</title><body>extra</body></html>', 'utf8');

  const server = new WorkbenchMediaServer();
  const navEvents: Array<{ pageId: string; url: string }> = [];
  const browser = new BrowserService({
    dataDir: path.join(tmp, 'browser-data'),
    getWindow: () => null,
    emit: () => {},
    onPageNavigated: (info) => {
      navEvents.push(info);
      if (info.url.startsWith('http://127.0.0.1:')) {
        server.bindHtmlTokenToPage(info.url, info.pageId);
      }
    },
    onPageClosed: (info) => {
      server.revokeHtmlTokensForPage(info.pageId);
    },
  });

  try {
    const s1 = await server.serveHtmlFile({ rootDir: siteDir, filePath: page1Html });
    const s1Extra = await server.serveHtmlFile({ rootDir: siteDir, filePath: extraHtml });
    const s2 = await server.serveHtmlFile({ rootDir: siteDir, filePath: page2Html });

    // 校验边界输入
    assert.equal(server.bindHtmlTokenToPage(s1.url, ''), false);
    assert.equal(server.bindHtmlTokenToPage('nonexistent', 'page_x'), false);
    assert.equal(server.revokeHtmlTokensForPage(''), 0);

    // 1. BrowserService 创建页面加载初始 URL 时触发 onPageNavigated 并绑定 pageId
    const p1 = await browser.createPage({ url: s1.url, sessionId: 'sess_p1' });
    const p2 = await browser.createPage({ url: s2.url, sessionId: 'sess_p2' });
    assert.ok(navEvents.some((e) => e.pageId === p1.pageId && e.url === s1.url));
    assert.ok(navEvents.some((e) => e.pageId === p2.pageId && e.url === s2.url));

    // 同一个 pageId 可绑定多枚令牌，撤权时应一并清理
    assert.equal(server.bindHtmlTokenToPage(s1Extra.token, p1.pageId), true);
    assert.equal((await fetch(s1.url)).status, 200);
    assert.equal((await fetch(s1Extra.url)).status, 200);
    assert.equal((await fetch(s2.url)).status, 200);

    // 2. p1 导航离开本地预览到外网 URL（模拟关闭时 info.url 已不再包含 s1/s1Extra 令牌）
    await browser.navigate({ pageId: p1.pageId, url: 'https://example.com/away' });
    assert.ok(navEvents.some((e) => e.pageId === p1.pageId && e.url === 'https://example.com/away'));

    // 也验证底层的 webContents 导航事件（如 did-start-navigation）会触发 onPageNavigated
    const pageView = mockElectronState.views.at(-2)!;
    pageView.webContents.emit('did-start-navigation', {
      url: 'https://example.com/sub-nav',
      isSameDocument: false,
      isMainFrame: true,
    });
    assert.ok(navEvents.some((e) => e.pageId === p1.pageId && e.url === 'https://example.com/sub-nav'));

    // 3. 关闭 p1：onPageClosed 仅按 p1.pageId 撤权，即使当前 URL 已是外网，s1 与 s1Extra 仍立刻 404，且不影响 p2
    await browser.closePage(p1.pageId);
    assert.equal((await fetch(s1.url)).status, 404);
    assert.equal((await fetch(s1Extra.url)).status, 404);
    assert.equal((await fetch(s2.url)).status, 200);

    // 直接验证 revokeHtmlTokensForPage 返回精确撤销数量
    const s2Extra = await server.serveHtmlFile({ rootDir: siteDir, filePath: extraHtml });
    assert.equal(server.bindHtmlTokenToPage(s2Extra.url, p2.pageId), true);
    assert.equal(server.revokeHtmlTokensForPage(p2.pageId), 2);
    assert.equal((await fetch(s2.url)).status, 404);
    assert.equal((await fetch(s2Extra.url)).status, 404);
  } finally {
    await browser.dispose();
    await server.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('S22：按签发 sessionId 与 tabId 校验 pageId 绑定，禁止跨会话/跨页签/他页抢占撤权归属', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-s22-bind-guard-'));
  const siteDir = path.join(tmp, 'site');
  fs.mkdirSync(siteDir, { recursive: true });
  const targetHtml = path.join(siteDir, 'preview.html');
  fs.writeFileSync(targetHtml, '<html><title>Scoped</title><body>scoped</body></html>', 'utf8');

  const server = new WorkbenchMediaServer();
  const navPayloads: Array<{
    pageId: string;
    paneId: string | null;
    sessionId: string | null;
    url: string;
  }> = [];
  const browser = new BrowserService({
    dataDir: path.join(tmp, 'browser-data'),
    getWindow: () => null,
    emit: () => {},
    onPageNavigated: (info) => {
      navPayloads.push(info);
      if (info.url.startsWith('http://127.0.0.1:')) {
        server.bindHtmlTokenToPage(info.url, info.pageId, {
          tabId: info.paneId,
          sessionId: info.sessionId,
        });
      }
    },
    onPageClosed: (info) => {
      server.revokeHtmlTokensForPage(info.pageId);
    },
  });

  try {
    const issued = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: targetHtml,
      tabId: 'tab_owner',
      sessionId: 'sess_owner',
    });

    // 1. 缺上下文、跨会话、跨页签在首次绑定前均必须被拒绝
    assert.equal(server.bindHtmlTokenToPage(issued.url, 'p1'), false);
    assert.equal(
      server.bindHtmlTokenToPage(issued.url, 'p1', { tabId: 'tab_owner', sessionId: 'sess_evil' }),
      false,
    );
    assert.equal(
      server.bindHtmlTokenToPage(issued.url, 'p1', { tabId: 'tab_other', sessionId: 'sess_owner' }),
      false,
    );
    assert.equal(server.revokeHtmlTokensForPage('p1'), 0);

    // 2. 合法 (sessionId, tabId) 首次绑定 pageId='p1' 成功，且同页重复绑定幂等成功
    assert.equal(
      server.bindHtmlTokenToPage(issued.url, 'p1', { tabId: 'tab_owner', sessionId: 'sess_owner' }),
      true,
    );
    assert.equal(
      server.bindHtmlTokenToPage(issued.url, 'p1', { tabId: 'tab_owner', sessionId: 'sess_owner' }),
      true,
    );

    // 3. 另一页面 p2（即使同一会话/页签或跨会话/跨页签）试图绑定同一预览 URL 均返回 false 且不可抢占归属
    assert.equal(
      server.bindHtmlTokenToPage(issued.url, 'p2', { tabId: 'tab_owner', sessionId: 'sess_owner' }),
      false,
    );
    assert.equal(
      server.bindHtmlTokenToPage(issued.url, 'p2', { tabId: 'tab_other', sessionId: 'sess_other' }),
      false,
    );
    assert.equal(server.revokeHtmlTokensForPage('p2'), 0);
    assert.equal((await fetch(issued.url)).status, 200);

    // 4. 关闭 p1 立即撤权 404
    assert.equal(server.revokeHtmlTokensForPage('p1'), 1);
    assert.equal((await fetch(issued.url)).status, 404);

    // 5. BrowserService 联动端到端：onPageNavigated 携带 paneId 与 sessionId，他页导航同 URL 无法抢占撤权
    const scoped = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: targetHtml,
      tabId: 'pane_a',
      sessionId: 'sess_a',
    });
    const pageA = await browser.createPage({
      url: scoped.url,
      paneId: 'pane_a',
      sessionId: 'sess_a',
    });
    assert.ok(
      navPayloads.some(
        (n) =>
          n.pageId === pageA.pageId &&
          n.paneId === 'pane_a' &&
          n.sessionId === 'sess_a' &&
          n.url === scoped.url,
      ),
    );
    const pageB = await browser.createPage({
      url: scoped.url,
      paneId: 'pane_b',
      sessionId: 'sess_b',
    });
    assert.ok(
      navPayloads.some(
        (n) =>
          n.pageId === pageB.pageId &&
          n.paneId === 'pane_b' &&
          n.sessionId === 'sess_b' &&
          n.url === scoped.url,
      ),
    );
    // 关闭抢占失败的 pageB 不影响 pageA 的令牌；关闭 pageA 立即撤权
    await browser.closePage(pageB.pageId);
    assert.equal((await fetch(scoped.url)).status, 200);
    await browser.closePage(pageA.pageId);
    assert.equal((await fetch(scoped.url)).status, 404);

    // 6. S22 签发归属固定：bindHtmlTokenToTab 拒绝跨会话/跨页签覆写；切主会话时 WorkbenchLayoutStore 保留旧页签原 sessionId
    const fixedToken = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: targetHtml,
      sessionId: 'sess_origin',
    });
    // 允许同会话首次补填 tabId
    assert.equal(server.bindHtmlTokenToTab(fixedToken.url, 'tab_origin', 'sess_origin'), true);
    // 禁止切换会话或用另一页签覆写既有归属
    assert.equal(server.bindHtmlTokenToTab(fixedToken.url, 'tab_origin', 'sess_switched'), false);
    assert.equal(server.bindHtmlTokenToTab(fixedToken.url, 'tab_other', 'sess_origin'), false);
    // 确认仅按合法 sess_origin / tab_origin 可绑定 pageId，新会话 sess_switched 仍被拒绝
    assert.equal(
      server.bindHtmlTokenToPage(fixedToken.url, 'page_evil', {
        tabId: 'tab_origin',
        sessionId: 'sess_switched',
      }),
      false,
    );
    assert.equal(
      server.bindHtmlTokenToPage(fixedToken.url, 'page_ok', {
        tabId: 'tab_origin',
        sessionId: 'sess_origin',
      }),
      true,
    );

    const layoutStore = new WorkbenchLayoutStore({ filePath: null });
    layoutStore.apply({ type: 'main-patch', patch: { sessionId: 'sess_origin' } });
    const opened = layoutStore.apply({
      type: 'add-tab',
      input: {
        kind: 'browser',
        pane: 'primary',
        title: '预览',
        initialUrl: fixedToken.url,
      },
    });
    const oldBrowserTab = opened.snapshot.main.tabs.find((t) => t.kind === 'browser');
    assert.ok(oldBrowserTab);
    // 切主会话至 sess_switched 时，旧浏览器页签原所属 sess_origin 被固化保留，绝不漂移为 sess_switched
    const switched = layoutStore.apply({
      type: 'main-patch',
      patch: { sessionId: 'sess_switched' },
    });
    const preservedTab = switched.snapshot.main.tabs.find((t) => t.id === oldBrowserTab.id);
    assert.equal(preservedTab?.sessionId, 'sess_origin');
    assert.equal(switched.snapshot.main.sessionId, 'sess_switched');

    // 7. S22 首次开预览切会话竞态阻断 + 发布前绑失败拦截 + BrowserService 加载前鉴权
    const raceToken = await server.serveHtmlFile({
      rootDir: siteDir,
      filePath: targetHtml,
      sessionId: 'sess_issue_a',
    });
    const raceStore = new WorkbenchLayoutStore({ filePath: null });
    raceStore.apply({ type: 'main-patch', patch: { sessionId: 'sess_issue_a' } });
    // 等待期间主会话切换至 sess_new_b
    raceStore.apply({ type: 'main-patch', patch: { sessionId: 'sess_new_b' } });

    // 若携带 sessionId: null 尝试跟随当前新主会话打开，宿主在发布 URL 前即抛错拒绝且布局完全不变
    assert.throws(
      () =>
        dispatchWorkbenchLayoutWithMediaBinding({
          command: {
            type: 'add-tab',
            input: {
              kind: 'browser',
              pane: 'primary',
              title: '竞态预览',
              initialUrl: raceToken.url,
              sessionId: null,
              reuse: 'kind',
              open: true,
            },
          },
          getSnapshot: () => raceStore.getSnapshot(),
          dispatch: (cmd) => raceStore.apply(cmd).snapshot,
          mediaServer: server,
        }),
      /不匹配|拒绝/,
    );
    assert.equal(
      raceStore.getSnapshot().main.tabs.some((t) => t.initialUrl === raceToken.url),
      false,
    );

    // 显式携带签发会话 sess_issue_a 打开，即使主会话已切到 sess_new_b，页签仍固化归属 sess_issue_a 并成功绑定
    const boundSnap = dispatchWorkbenchLayoutWithMediaBinding({
      command: {
        type: 'add-tab',
        input: {
          kind: 'browser',
          pane: 'primary',
          title: '正确归属预览',
          initialUrl: raceToken.url,
          sessionId: 'sess_issue_a',
          reuse: 'kind',
          open: true,
        },
      },
      getSnapshot: () => raceStore.getSnapshot(),
      dispatch: (cmd) => raceStore.apply(cmd).snapshot,
      mediaServer: server,
    });
    const boundTab = boundSnap.main.tabs.find(
      (t) => t.kind === 'browser' && t.initialUrl === raceToken.url,
    );
    assert.ok(boundTab);
    assert.equal(boundTab.sessionId, 'sess_issue_a');

    // BrowserService 加载前 authorizeNavigation：跨会话或无会话尝试加载该预览 URL，在 loadURL 前直接被拒
    const guardedBrowser = new BrowserService({
      getWindow: () => null,
      dataDir: path.join(tmp, 'guarded-browser-data'),
      authorizeNavigation: (info) =>
        server.isLocalHtmlPreviewUrl(info.url)
          ? server.canBindHtmlTokenToPage(info.url, info.pageId, {
              tabId: info.paneId,
              sessionId: info.sessionId,
            })
          : true,
      onPageNavigated: (info) => {
        if (server.isLocalHtmlPreviewUrl(info.url)) {
          server.bindHtmlTokenToPage(info.url, info.pageId, {
            tabId: info.paneId,
            sessionId: info.sessionId,
          });
        }
      },
      emit: () => {},
    });
    try {
      const subresourceUrl = raceToken.url.replace(/\/[^/]+$/, '/style.css');
      fs.writeFileSync(path.join(siteDir, 'style.css'), 'body { color: #000; }\n', 'utf8');
      const localhostAliasUrl = raceToken.url.replace('http://127.0.0.1:', 'http://localhost:');

      const dispatchNavEvent = (
        view: { partition: string; webContents: NodeEventEmitter },
        eventName: 'will-navigate' | 'will-redirect',
        targetUrl: string,
      ): boolean => {
        let prevented = false;
        view.webContents.emit(
          eventName,
          {
            preventDefault: () => {
              prevented = true;
            },
          },
          targetUrl,
        );
        return prevented;
      };

      const dispatchBeforeRequest = (
        view: { partition: string },
        targetUrl: string,
        resourceType = 'mainFrame',
      ): boolean => {
        const handler = mockElectronState.sessionsByPartition.get(view.partition)?.onBeforeRequestHandler;
        assert.ok(handler, 'onBeforeRequest handler should be registered');
        let canceled = false;
        handler({ url: targetUrl, resourceType }, (res) => {
          canceled = res.cancel;
        });
        return canceled;
      };

      await assert.rejects(
        () =>
          guardedBrowser.createPage({
            url: raceToken.url,
            paneId: boundTab.id,
            sessionId: 'sess_new_b',
          }),
        /unauthorized/,
      );
      const blankWrongPage = await guardedBrowser.createPage({
        paneId: boundTab.id,
        sessionId: 'sess_new_b',
      });
      const wrongView = mockElectronState.views.at(-1)!;
      assert.equal(wrongView.partition, `persist:jsll-browser-${blankWrongPage.pageId}`);

      await assert.rejects(
        () =>
          guardedBrowser.navigate({
            pageId: blankWrongPage.pageId,
            url: raceToken.url,
          }),
        /unauthorized/,
      );
      await assert.rejects(
        () =>
          guardedBrowser.navigate({
            pageId: blankWrongPage.pageId,
            url: localhostAliasUrl,
          }),
        /unauthorized/,
      );

      // S22：页面自身导航、重定向与底层 onBeforeRequest 子资源请求，跨越会话或使用 localhost 别名时一律拦截
      assert.equal(dispatchNavEvent(wrongView, 'will-navigate', raceToken.url), true);
      assert.equal(dispatchNavEvent(wrongView, 'will-navigate', localhostAliasUrl), true);
      assert.equal(dispatchNavEvent(wrongView, 'will-redirect', raceToken.url), true);
      assert.equal(dispatchNavEvent(wrongView, 'will-redirect', localhostAliasUrl), true);
      assert.equal(dispatchBeforeRequest(wrongView, raceToken.url, 'mainFrame'), true);
      assert.equal(dispatchBeforeRequest(wrongView, subresourceUrl, 'stylesheet'), true);
      assert.equal(dispatchBeforeRequest(wrongView, localhostAliasUrl, 'mainFrame'), true);

      // 同会话不同页签也必须在页面事件与子资源层面被拦截
      const wrongPanePage = await guardedBrowser.createPage({
        paneId: 'tab_other_in_same_session',
        sessionId: 'sess_issue_a',
      });
      const wrongPaneView = mockElectronState.views.at(-1)!;
      assert.equal(wrongPaneView.partition, `persist:jsll-browser-${wrongPanePage.pageId}`);
      assert.equal(dispatchNavEvent(wrongPaneView, 'will-navigate', raceToken.url), true);
      assert.equal(dispatchNavEvent(wrongPaneView, 'will-redirect', raceToken.url), true);
      assert.equal(dispatchBeforeRequest(wrongPaneView, subresourceUrl, 'stylesheet'), true);

      // 合法签发页（sess_issue_a + boundTab.id + validPage.pageId）允许自身导航、重定向与同令牌静态子资源
      const validPage = await guardedBrowser.createPage({
        url: raceToken.url,
        paneId: boundTab.id,
        sessionId: 'sess_issue_a',
      });
      assert.equal(validPage.url, raceToken.url);
      const validView = mockElectronState.views.at(-1)!;
      assert.equal(validView.partition, `persist:jsll-browser-${validPage.pageId}`);
      assert.equal(dispatchNavEvent(validView, 'will-navigate', raceToken.url), false);
      assert.equal(dispatchNavEvent(validView, 'will-redirect', raceToken.url), false);
      assert.equal(dispatchBeforeRequest(validView, raceToken.url, 'mainFrame'), false);
      assert.equal(dispatchBeforeRequest(validView, subresourceUrl, 'stylesheet'), false);
      // 合法预览页自身也不允许借 localhost 别名或外网 URL 发起重定向/导航/子资源请求
      assert.equal(dispatchNavEvent(validView, 'will-navigate', 'https://example.com/leak'), true);
      assert.equal(dispatchNavEvent(validView, 'will-redirect', localhostAliasUrl), true);
      assert.equal(dispatchBeforeRequest(validView, 'https://example.com/leak.js', 'script'), true);

      // 令牌已绑定到 validPage.pageId 后，哪怕同会话同页签的第二个 page 也无法借 will-navigate / will-redirect / onBeforeRequest 劫持
      const hijackerSamePanePage = await guardedBrowser.createPage({
        paneId: boundTab.id,
        sessionId: 'sess_issue_a',
      });
      const hijackerView = mockElectronState.views.at(-1)!;
      assert.equal(hijackerView.partition, `persist:jsll-browser-${hijackerSamePanePage.pageId}`);
      assert.equal(dispatchNavEvent(hijackerView, 'will-navigate', raceToken.url), true);
      assert.equal(dispatchNavEvent(hijackerView, 'will-redirect', raceToken.url), true);
      assert.equal(dispatchBeforeRequest(hijackerView, raceToken.url, 'mainFrame'), true);
      assert.equal(dispatchBeforeRequest(hijackerView, subresourceUrl, 'stylesheet'), true);

      // HTTP 服务层同样拒绝非 127.0.0.1:<port> 的 Host 别名请求
      const parsedPreview = new URL(raceToken.url);
      const aliasHttpStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port: Number(parsedPreview.port),
            path: parsedPreview.pathname,
            headers: { Host: `localhost:${parsedPreview.port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      assert.equal(aliasHttpStatus, 403);
    } finally {
      await guardedBrowser.dispose();
    }
  } finally {
    await browser.dispose();
    await server.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2：SVG 响应强制附带 Content-Security-Policy 沙箱头，且不影响普通光栅图片', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-media-svg-csp-'));
  const server = new WorkbenchMediaServer();
  try {
    const svgPath = path.join(tmp, 'vector.svg');
    fs.writeFileSync(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>',
      'utf8',
    );
    const pngPath = path.join(tmp, 'raster.png');
    fs.writeFileSync(
      pngPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    );

    // 1. jiushililu-media:// 通道
    const svgMediaUrl = server.registerMediaFile(svgPath);
    const pngMediaUrl = server.registerMediaFile(pngPath);

    const svgMediaRes = await server.handleMediaRequest(new Request(svgMediaUrl));
    assert.equal(svgMediaRes.status, 200);
    assert.equal(svgMediaRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(
      svgMediaRes.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    for (const [method, range, status] of [
      ['HEAD', undefined, 200], ['GET', 'bytes=0-7', 206], ['GET', 'bytes=9999-', 416],
    ] as const) {
      const response = await server.handleMediaRequest(new Request(svgMediaUrl, {
        method, ...(range ? { headers: { Range: range } } : {}),
      }));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('content-security-policy'), svgMediaRes.headers.get('content-security-policy'));
      await response.body?.cancel();
    }

    const pngMediaRes = await server.handleMediaRequest(new Request(pngMediaUrl));
    assert.equal(pngMediaRes.status, 200);
    assert.equal(pngMediaRes.headers.get('content-type'), 'image/png');
    assert.equal(pngMediaRes.headers.get('content-security-policy'), null);

    // 2. 127.0.0.1 静态资源通道
    const htmlPath = path.join(tmp, 'index.html');
    fs.writeFileSync(htmlPath, '<html><body><img src="vector.svg"/></body></html>', 'utf8');
    const served = await server.serveHtmlFile({ rootDir: tmp, filePath: htmlPath });
    const base = served.url.slice(0, served.url.lastIndexOf('/'));

    const svgHttpRes = await fetch(`${base}/vector.svg`);
    assert.equal(svgHttpRes.status, 200);
    assert.equal(svgHttpRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(
      svgHttpRes.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    const headSvg = await fetch(`${base}/vector.svg`, { method: 'HEAD' });
    assert.equal(headSvg.status, 200);
    assert.equal(headSvg.headers.get('content-security-policy'), svgHttpRes.headers.get('content-security-policy'));

    const pngHttpRes = await fetch(`${base}/raster.png`);
    assert.equal(pngHttpRes.status, 200);
    assert.equal(pngHttpRes.headers.get('content-type'), 'image/png');
    assert.equal(pngHttpRes.headers.get('content-security-policy'), null);
  } finally {
    await server.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
