import { once } from 'node:events';
import { createServer, request, type IncomingMessage } from 'node:http';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

const visits: Array<{ path: string; token: boolean }> = [];
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fixture');
  visits.push({ path: url.pathname, token: req.headers.authorization === 'Bearer test-only' });
  switch (url.pathname) {
    case '/redirect': return res.writeHead(302, { Location: 'http://169.254.169.254/' }).end();
    case '/rebind': return res.writeHead(302, { Location: 'http://internal.example/private' }).end();
    case '/allowed': return res.writeHead(302, { Location: '/public' }).end();
    case '/block': return res.setHeader('Content-Type', 'text/html').end('<html><title>Just a moment...</title><form class="captcha-form"></form></html>');
    case '/large': return res.setHeader('Content-Type', 'text/plain').end('x'.repeat(600_000));
    case '/slow': return;
    case '/html/':
      return res.setHeader('Content-Type', 'text/html').end(url.searchParams.get('q') === 'empty' ? '' :
        '<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fguide">安装说明</a><a class="result__snippet">一段摘要</a>');
    case '/v1/search':
      if (visits.filter(({ path }) => path === '/v1/search').length <= 2) return res.writeHead(503).end();
      return res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ success: true, data: [{ title: '付费源结果', url: 'https://example.com/pro' }] }));
    default: return res.setHeader('Content-Type', 'text/html').end('<html><script>alert(1)</script><h1>正文</h1></html>');
  }
});

const fixture = createIsolatedTestContext('jsll-web-tools-');
const storage = new SqliteStorage({ dataDir: fixture.dataDir, workspaceRoots: [fixture.workspaceDir], requireTestMarker: true });
const service = new SessionService({ storage });
const session = service.createSession({ title: '网页工具', workspaceRoot: fixture.workspaceDir, permissionMode: 'full' });
const turn = storage.createTurn({ id: 'web-turn', sessionId: session.id, providerId: null, modelId: null });
let now = 1000;
let key: string | null = null;
const executor = createToolExecutor({ service, web: {
  nowMs: () => now,
  timeoutMs: 1500,
  readFirecrawlKey: async () => key,
  lookup: async (hostname) => [{ address: hostname === 'internal.example' ? '10.0.0.1' : '93.184.216.34', family: 4 }],
  request: (url, target, signal, init) => new Promise<IncomingMessage>((resolve, reject) => {
    expect(target.address).toBe('93.184.216.34');
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('本地测试服务器未就绪');
    const req = request(`http://127.0.0.1:${bound.port}${url.pathname}${url.search}`, {
      signal, headers: init?.headers, method: init?.body === undefined ? 'GET' : 'POST',
    }, resolve);
    req.once('error', reject);
    req.end(init?.body);
  }),
} });

beforeAll(async () => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); });
afterAll(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); storage.close(); fixture.cleanup(); });
const context = (signal?: AbortSignal) => ({ sessionId: session.id, turnId: turn.id, callId: 'web-test', signal });
const fetchUrl = (suffix: string, signal?: AbortSignal) => executor.executeTool('fetch_url', { url: `http://example.com${suffix}` }, context(signal));
const search = (query: string) => executor.executeTool('web_search', { query }, context());

test('从工具入口默认零密钥搜索，支持空结果和有效跳转后的文字提取', async () => {
  expect(executor.getSchemas().map(({ name }) => name)).toEqual(expect.arrayContaining(['web_search', 'fetch_url']));
  expect(await search('manual')).toEqual({ provider: 'duckduckgo', fallback: false,
    results: [{ title: '安装说明', url: 'https://example.com/guide', snippet: '一段摘要' }],
  });
  expect(await search('empty')).toMatchObject({ results: [] });
  expect(await fetchUrl('/allowed')).toMatchObject({ url: 'http://example.com/public', content: '正文', truncated: false });
});

test('阻断元服务重定向与 DNS 私网地址，保护真实抓取链路', async () => {
  const before = visits.length;
  expect(await fetchUrl('/redirect')).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
  expect(await fetchUrl('/rebind')).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
  expect(visits.slice(before).map(({ path }) => path)).toEqual(['/redirect', '/rebind']);
  expect(await executor.executeTool('fetch_url', { url: 'http://[::1]/' }, context())).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
  expect(visits.length).toBe(before + 2);
});

test('拒绝假 200 限制页、限制响应大小并识别取消信号', async () => {
  expect(await fetchUrl('/block')).toMatchObject({ ok: false, code: 'PROVIDER_ERROR', message: expect.stringContaining('访问限制') });
  expect(await fetchUrl('/large')).toMatchObject({ truncated: true, content: 'x'.repeat(512 * 1024) });
  const controller = new AbortController();
  const seen = once(server, 'request');
  const fetching = fetchUrl('/slow', controller.signal);
  const assertion = expect(fetching).rejects.toMatchObject({ code: 'ABORTED' });
  await seen;
  controller.abort();
  await assertion;
  expect(await fetchUrl('/slow')).toMatchObject({ ok: false, code: 'PROVIDER_ERROR', message: expect.stringContaining('超时') });
});

test('Firecrawl 连续两次失败后回落并熔断，十分钟后恢复', async () => {
  key = 'test-only';
  const before = visits.length;
  for (let i = 0; i < 3; i++) expect(await search('fixture')).toMatchObject({ provider: 'duckduckgo', fallback: true });
  expect(visits.slice(before).map(({ path, token }) => [path, token])).toEqual([
    ['/v1/search', true], ['/html/', false], ['/v1/search', true], ['/html/', false], ['/html/', false],
  ]);
  now += 10 * 60_000;
  expect(await search('again')).toMatchObject({ provider: 'firecrawl', results: [{ title: '付费源结果' }] });
});
