import { lookup } from 'node:dns/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import type { LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { finished } from 'node:stream/promises';
import { CoreError, validationError } from '../errors.js';
import { createProxyDispatcher, type ProxyAwareFetch } from '../provider/network-proxy.js';

export const FIRECRAWL_CREDENTIAL_ID = 'web_firecrawl';
const MAX_BODY_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const FIRECRAWL_COOLDOWN_MS = 10 * 60_000;
const FIRECRAWL_URL = 'https://api.firecrawl.dev/v1/search';
const DUCKDUCKGO_URL = 'https://html.duckduckgo.com/html/';
const runtimeFetch = new AsyncLocalStorage<ProxyAwareFetch>();
let desktopFetch: ProxyAwareFetch | undefined;

export function setDesktopWebToolFetch(fetch: ProxyAwareFetch): void {
  desktopFetch = fetch;
}

export function getDesktopWebToolFetch(): ProxyAwareFetch | undefined {
  return runtimeFetch.getStore() ?? desktopFetch;
}

export function withWebToolFetch<T>(fetch: ProxyAwareFetch, create: () => T): T {
  return runtimeFetch.run(fetch, create);
}

async function resolveProxyWithSignal(
  resolve: NonNullable<ProxyAwareFetch['publicProxy']>, url: URL, signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted();
  const route = resolve(url);
  if (typeof route === 'string' || route === null) return route;
  return new Promise((done, fail) => {
    const listener = addAbortListener(signal, () => fail(signal.reason));
    void route.then(done, fail).finally(() => listener[Symbol.dispose]());
  });
}

type WebRequestInit = { headers?: Record<string, string>; body?: string };
type AuthorizeWeb = (url: URL, signal: AbortSignal) => Promise<void>;
interface WebToolOptions {
  readFirecrawlKey?: () => Promise<string | null>;
  nowMs?: () => number;
  timeoutMs?: number;
  lookup?: (hostname: string) => Promise<LookupAddress[]>;
  request?: typeof requestPublicAddress;
  fetch?: ProxyAwareFetch;
  allowTunFakeIp?: boolean | (() => boolean);
}

type SearchHit = {
  title: string;
  url: string;
  snippet: string;
};

function parseHttpUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw validationError('请输入完整的 http 或 https 网址');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw validationError('网页工具只接受不含账号和密码的 HTTP(S) 地址');
  }
  url.hash = '';
  return url;
}

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a !== 169 && a < 224 &&
      !(a === 100 && b >= 64 && b < 128) && !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) &&
      !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
      !(a === 203 && b === 0 && c === 113);
  }
  // IPv6 仅接受全局单播，排除带 IPv4 语义的隧道、协议分配和文档网段。
  return isIP(address) === 6 && /^[23][\da-f]{3}:/i.test(address) &&
    !/^(?:2001:(?:0*:|0*db8:)|2002:|3fff:)/i.test(address);
}

/**
 * 识别 Clash / Mihomo 等 TUN 虚拟网卡分配的 Fake-IP（RFC 2544 198.18.0.0/15）。
 * 198.18.0.0（网段首址）与 198.18.0.1（TUN 网关/管理口）始终返回 false，永不放行。
 */
export function isTunFakeIp(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b, c, d] = address.split('.').map(Number);
  if (a !== 198 || (b !== 18 && b !== 19)) return false;
  if (b === 18 && c === 0 && (d === 0 || d === 1)) return false;
  return true;
}

type ResolvedAddress = LookupAddress & { isFakeIp: boolean };

async function resolvePublicAddress(
  url: URL,
  signal: AbortSignal,
  resolve: NonNullable<WebToolOptions['lookup']>,
): Promise<ResolvedAddress> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const ipVersion = isIP(hostname);
  signal.throwIfAborted();
  const hits = ipVersion ? [{ address: hostname, family: ipVersion }] : await new Promise<LookupAddress[]>((ok, fail) => {
    const abort = () => fail(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void resolve(hostname).then(ok, fail).finally(() => signal.removeEventListener('abort', abort));
  });
  signal.throwIfAborted();
  const first = hits[0];
  if (!first) {
    throw validationError('目标地址无法解析为公开地址，或命中本机、私网及保留网段');
  }
  // 字面 IP 绝不允许按 Fake-IP 放行；域名解析结果混入任何真实私网、回环或 198.18.0.1 也立即拒绝。
  if (ipVersion) {
    if (!isPublicAddress(first.address)) {
      throw validationError('目标地址无法解析为公开地址，或命中本机、私网及保留网段');
    }
    return { ...first, isFakeIp: false };
  }
  let publicTarget: LookupAddress | undefined;
  let fakeTarget: LookupAddress | undefined;
  for (const hit of hits) {
    if (isPublicAddress(hit.address)) publicTarget ??= hit;
    else if (isTunFakeIp(hit.address)) fakeTarget ??= hit;
    else throw validationError('目标地址无法解析为公开地址，或命中本机、私网及保留网段');
  }
  if (fakeTarget) return { ...(publicTarget ?? fakeTarget), isFakeIp: !publicTarget };
  return { ...first, isFakeIp: false };
}

function requestPublicAddress(url: URL, target: LookupAddress, signal: AbortSignal, init?: WebRequestInit): Promise<IncomingMessage> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: init?.body === undefined ? 'GET' : 'POST',
      headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'Jiushililu/1.0', ...init?.headers },
      signal, agent: false, family: target.family,
      // 固定已校验的地址；原 hostname 仍用于 Host 与 TLS 证书验证。
      lookup: (_hostname, _options, done) => done(null, target.address, target.family),
    }, resolve);
    req.once('error', reject);
    req.end(init?.body);
  });
}

async function readBody(response: AsyncIterable<Uint8Array>): Promise<{ text: string; truncated: boolean }> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const data of response) {
    const part = Buffer.from(data);
    const remaining = MAX_BODY_BYTES - bytes;
    parts.push(part.subarray(0, remaining));
    bytes += part.length;
    if (bytes > MAX_BODY_BYTES) break;
  }
  return { text: Buffer.concat(parts).toString('utf8'), truncated: bytes > MAX_BODY_BYTES };
}

async function requestThroughProxy(
  proxy: string, url: URL, target: LookupAddress | null, signal: AbortSignal, init?: WebRequestInit,
) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let requestOrigin = url.origin;
  let servername: string | undefined;
  if (target) {
    const pinned = new URL(url);
    pinned.hostname = target.family === 6 ? `[${target.address}]` : target.address;
    requestOrigin = pinned.origin;
    servername = isIP(hostname) ? undefined : hostname;
  }
  const dispatcher = await createProxyDispatcher(proxy, servername);
  try {
    // 常规公网地址在 CONNECT 时固定已校验 IP；纯 TUN Fake-IP 域名交由用户配置的代理端按原域名解析。
    const response = await dispatcher.request({
      origin: requestOrigin,
      path: url.pathname + url.search,
      method: init?.body === undefined ? 'GET' : 'POST',
      body: init?.body,
      headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'Jiushililu/1.0', ...init?.headers, host: url.host },
      signal,
    });
    return {
      status: response.statusCode,
      header: (name: string) => {
        const value = response.headers[name];
        return typeof value === 'string' ? value : '';
      },
      stream: response.body,
      async close() {
        const drained = finished(response.body, { cleanup: true }).catch(() => {});
        response.body.destroy();
        await drained;
        await dispatcher.destroy();
      },
    };
  } catch (error) {
    await dispatcher.destroy();
    throw error;
  }
}

async function directResponse(request: typeof requestPublicAddress, url: URL, target: LookupAddress, signal: AbortSignal, init?: WebRequestInit) {
  const response = await request(url, target, signal, init);
  return {
    status: response.statusCode ?? 0,
    header: (name: string) => {
      const value = response.headers[name];
      return typeof value === 'string' ? value : '';
    },
    stream: response,
    close() { response.destroy(); },
  };
}

function htmlText(html: string): string {
  return html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, (match) => ({
      '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
    })[match.toLowerCase()] ?? match).replace(/\s+/g, ' ').trim();
}

function safeHit(rawUrl: string, title: string, snippet: string): SearchHit | null {
  try {
    const url = parseHttpUrl(rawUrl);
    if (!title || (isIP(url.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(url.hostname.replace(/^\[|\]$/g, '')))) return null;
    return { url: url.href, title: title.slice(0, 300), snippet: snippet.slice(0, 500) };
  } catch {
    return null;
  }
}

function duckResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const anchors = [...html.matchAll(/<a\b([^>]+)>([\s\S]*?)<\/a\s*>/gi)];
  const resultLinks = anchors.filter(([, attrs]) => /\bclass=["'][^"']*\bresult__a\b/i.test(attrs));
  const snippets = anchors.filter(([, attrs]) => /\bclass=["'][^"']*\bresult__snippet\b/i.test(attrs));
  for (const [i, [, attrs, title]] of resultLinks.entries()) {
    const href = attrs.match(/\bhref=["']([^"']+)/i)?.[1]?.replaceAll('&amp;', '&');
    if (!href || !URL.canParse(href, DUCKDUCKGO_URL)) continue;
    const link = new URL(href, DUCKDUCKGO_URL);
    const hit = safeHit(link.searchParams.get('uddg') ?? link.href, htmlText(title), htmlText(snippets[i]?.[2] ?? ''));
    if (hit) hits.push(hit);
    if (hits.length === limit) break;
  }
  return hits;
}

function firecrawlResults(text: string, limit: number): SearchHit[] {
  const parsed = JSON.parse(text) as {
    success?: boolean;
    data?: Array<{ url?: string; title?: string; description?: string }>;
  };
  if (parsed?.success === false || !Array.isArray(parsed?.data)) throw new Error('搜索响应格式无效');
  return parsed.data.flatMap((item) => {
    if (typeof item?.url !== 'string' || typeof item.title !== 'string') return [];
    const hit = safeHit(item.url, htmlText(item.title), htmlText(typeof item.description === 'string' ? item.description : ''));
    return hit ? [hit] : [];
  }).slice(0, limit);
}

function rejectChallenge(url: URL, html: string, text: string): void {
  const title = html.match(/<title\b[^>]*>([^<]{0,180})<\/title>/i)?.[1] ?? '';
  if (/anomaly-modal|cf-challenge|captcha-form/i.test(html) || /^(?:just a moment|access denied|forbidden|请完成安全验证)\b/i.test(title.trim()) ||
      (url.hostname === 'mp.weixin.qq.com' && text.length < 2_000 && /参数错误|该内容已被发布者删除|此内容因违规无法查看/.test(text))) {
    throw new CoreError('PROVIDER_ERROR', '目标返回的是访问限制提示页，请核对链接或改用内置浏览器查看', { recoverable: true });
  }
}

export function createWebTools(options: WebToolOptions = {}) {
  const resolve = options.lookup ?? ((hostname) => lookup(hostname, { all: true }));
  const request = options.request ?? requestPublicAddress;
  const activeFetch = options.fetch ?? runtimeFetch.getStore() ?? desktopFetch;
  const publicProxy = activeFetch?.publicProxy;
  const allowTunFakeIp = () => (
    typeof options.allowTunFakeIp === 'function'
      ? options.allowTunFakeIp()
      : options.allowTunFakeIp ?? activeFetch?.allowTunFakeIp?.() ?? false
  );
  const now = options.nowMs ?? Date.now;
  let failures = 0;
  let cooldownUntil = 0;

  async function fetchPage(url: URL, authorize: AuthorizeWeb, parentSignal?: AbortSignal, init?: WebRequestInit) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
    const approvedOrigins = new Set<string>();
    try {
      for (let step = 0; ; step++) {
        // 先拦字面私网地址，域名审批通过后再做 DNS 查询和连接。
        const ip = url.hostname.replace(/^\[|\]$/g, '');
        if (isIP(ip) && !isPublicAddress(ip)) throw validationError('禁止访问本机、私网和保留地址');
        if (!approvedOrigins.has(url.origin)) {
          await authorize(url, signal);
          approvedOrigins.add(url.origin);
        }
        const target = await resolvePublicAddress(url, signal, resolve);
        const proxy = publicProxy ? await resolveProxyWithSignal(publicProxy, url, signal) : null;
        if (target.isFakeIp && !proxy && !allowTunFakeIp()) {
          throw validationError(
            '检测到疑似代理 TUN 模式的虚拟地址（198.18.x.x Fake-IP），已拦截直连；请在「设置 → 系统与网络」开启「兼容 TUN 代理 Fake-IP」或配置具体代理地址后重试',
          );
        }
        const response = proxy
          ? await requestThroughProxy(proxy, url, target.isFakeIp ? null : target, signal, init)
          : await directResponse(request, url, target, signal, init);
        try {
          const { status } = response;
          if ([301, 302, 303, 307, 308].includes(status)) {
            const location = response.header('location');
            if (!location || step >= MAX_REDIRECTS || init?.body !== undefined) {
              throw new CoreError('PROVIDER_ERROR', '网页跳转无效或超过跳转上限', { recoverable: true });
            }
            const next = parseHttpUrl(new URL(location, url).href);
            if (url.protocol === 'https:' && next.protocol === 'http:') throw validationError('网页跳转不能从 HTTPS 降级至 HTTP');
            url = next;
            continue;
          }
          if (status < 200 || status >= 300) {
            throw new CoreError('PROVIDER_ERROR', `网页服务返回 HTTP ${status}`, { recoverable: true });
          }
          const mediaType = response.header('content-type');
          if (mediaType && !/^(?:text\/|application\/(?:json|xhtml\+xml|xml)\b)/i.test(mediaType)) {
            throw validationError('网页抓取仅支持文本、HTML 和 JSON');
          }
          return { url, mediaType, ...await readBody(response.stream) };
        } finally {
          await response.close();
        }
      }
    } catch (error) {
      if (parentSignal?.aborted) throw new CoreError('ABORTED', '网页请求已取消', { recoverable: true });
      if (timeout.aborted) throw new CoreError('PROVIDER_ERROR', '网页请求超时', { recoverable: true, detail: 'web_timeout' });
      if (error instanceof CoreError) throw error;
      throw new CoreError('PROVIDER_ERROR', '无法访问网页服务，请检查网络或稍后重试', { recoverable: true });
    }
  }

  return {
    async fetchUrl(input: string, authorize: AuthorizeWeb, signal?: AbortSignal) {
      const page = await fetchPage(parseHttpUrl(input), authorize, signal);
      const html = /html/i.test(page.mediaType) || /^\s*(?:<!doctype html|<html\b)/i.test(page.text);
      const content = html ? htmlText(page.text) : page.text;
      if (html) rejectChallenge(page.url, page.text, content);
      return { url: page.url.href, content, truncated: page.truncated, source: '网页内容，需核对来源' };
    },
    async search(query: string, limit: number, authorize: AuthorizeWeb, signal?: AbortSignal) {
      const key = await options.readFirecrawlKey?.() ?? null;
      let fallback = false;
      if (key && now() >= cooldownUntil) {
        try {
          const page = await fetchPage(new URL(FIRECRAWL_URL), authorize, signal, {
            body: JSON.stringify({ query, limit }),
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          });
          const results = firecrawlResults(page.text, limit);
          failures = 0;
          return { provider: 'firecrawl', results, fallback };
        } catch (error) {
          if (signal?.aborted || (error instanceof CoreError && ['APPROVAL_DENIED', 'APPROVAL_MISMATCH', 'ABORTED'].includes(error.code))) throw error;
          if (++failures >= 2) {
            cooldownUntil = now() + FIRECRAWL_COOLDOWN_MS;
            failures = 0;
          }
        }
      }
      fallback = Boolean(key);
      const url = new URL(DUCKDUCKGO_URL);
      url.searchParams.set('q', query);
      const page = await fetchPage(url, authorize, signal);
      rejectChallenge(page.url, page.text, htmlText(page.text));
      return { provider: 'duckduckgo', results: duckResults(page.text, limit), fallback };
    },
  };
}
