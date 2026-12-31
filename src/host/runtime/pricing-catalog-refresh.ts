import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import type { ProxyAwareFetch } from '../../core/provider/network-proxy.js';
import { getDesktopWebToolFetch, isPublicAddress, isTunFakeIp } from '../../core/tools/web-tools.js';
import reference from '../../shared/model-config/model-reference.js';
import {
  parseRemotePricingSnapshot, type PricingCatalogError, type PricingCatalogResult,
} from '../../shared/model-pricing.js';
import {
  fetchPinned, fetchResourceViaProxy, ResourceEmptyError, ResourceHttpError, ResourceTooLargeError,
  type ProviderExtrasStore,
} from './provider-extras-store.js';

const maxBytes = 512 * 1024;

export function pricingCatalogModelIds(): readonly string[] {
  return [...new Set(reference.models.map(model => model.modelId))];
}

interface RefreshOptions {
  fetchImpl?: typeof globalThis.fetch;
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  fetch?: ProxyAwareFetch;
  allowLoopbackForTest?: boolean;
  now?: () => Date;
}

class PricingError extends Error {
  constructor(readonly code: PricingCatalogError) { super(code); }
}

async function download(url: URL, options: RefreshOptions, signal: AbortSignal): Promise<unknown> {
  const host = url.hostname.replace(/^\[|\]$|\.+$/g, '');
  const family = isIP(host);
  const loopback = options.allowLoopbackForTest && (host === '127.0.0.1' || host === '::1');
  if (url.username || url.password || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw new PricingError('PRICING_INVALID_URL');
  }
  if (!host || /(^|\.)(localhost|local)$/.test(host)) throw new PricingError('PRICING_BLOCKED_HOST');
  const resolve = options.lookup ?? ((name: string) => lookup(name, { all: true }));
  const addresses = family ? [{ address: host, family }] : await resolve(host);
  signal.throwIfAborted();
  if (!addresses.length || (!loopback && addresses.some(({ address }) =>
    !isPublicAddress(address) && (family || !isTunFakeIp(address))))) throw new PricingError('PRICING_BLOCKED_HOST');

  const active = options.fetch ?? getDesktopWebToolFetch();
  const proxy = loopback ? null : await active?.publicProxy?.(url);
  signal.throwIfAborted();
  const target = addresses.find(item => isPublicAddress(item.address));
  if (!target && !loopback && !proxy && !active?.allowTunFakeIp?.()) throw new PricingError('PRICING_BLOCKED_HOST');
  const direct = target ?? addresses[0];
  const response = options.fetchImpl
    ? await options.fetchImpl(url.href, { redirect: 'manual', signal })
    : proxy
      ? await fetchResourceViaProxy(proxy, url, target ?? null, signal, maxBytes)
      : await fetchPinned(url, direct.address, direct.family, signal);
  if (response.status !== 200 || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    if (response.status !== 200) throw new ResourceHttpError(response.status);
    throw new PricingError('PRICING_TOO_LARGE');
  }
  if (!response.body) throw new PricingError('PRICING_INVALID_PAYLOAD');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new PricingError('PRICING_TOO_LARGE');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    throw new PricingError('PRICING_INVALID_PAYLOAD');
  }
}

export async function refreshPricingCatalogFromUrl(
  input: string, store: ProviderExtrasStore, options: RefreshOptions = {},
): Promise<PricingCatalogResult> {
  const status = () => store.getPricingCatalogStatus(pricingCatalogModelIds());
  const fail = (error: PricingCatalogError): PricingCatalogResult => ({ ok: false, error, status: status() });
  const trimmed = input.trim();
  if (trimmed.length > 2048 || !URL.canParse(trimmed)) return fail('PRICING_INVALID_URL');
  const url = new URL(trimmed);
  url.hash = '';
  const signal = AbortSignal.timeout(10_000);
  const revision = store.beginPricingCatalogRefresh();
  let timeoutListener: ReturnType<typeof addAbortListener> | undefined;
  try {
    // DNS 也计入超时。写入只在竞速成功且仍是最新意图时执行，迟到的响应无法替换快照或新 reset。
    const timeout = new Promise<never>((_, reject) => {
      timeoutListener = addAbortListener(signal, () => reject(signal.reason));
    });
    const raw = await Promise.race([download(url, options, signal), timeout]);
    signal.throwIfAborted();
    const snapshot = parseRemotePricingSnapshot(raw, url.href, (options.now?.() ?? new Date()).toISOString());
    if (!snapshot) return fail('PRICING_INVALID_PAYLOAD');
    if (store.getPricingCatalogRevision() !== revision) return fail('PRICING_FETCH_FAILED');
    if (Buffer.byteLength(JSON.stringify({ savedUrl: snapshot.sourceUrl, snapshot })) > 1_048_576) return fail('PRICING_TOO_LARGE');
    store.savePricingCatalogState(snapshot);
    return { ok: true, status: status() };
  } catch (error) {
    if (signal.aborted) return fail('PRICING_TIMEOUT');
    if (error instanceof PricingError) return fail(error.code);
    if (error instanceof ResourceHttpError) {
      return fail(error.status >= 300 && error.status < 400 ? 'PRICING_REDIRECT_BLOCKED' : 'PRICING_HTTP_ERROR');
    }
    if (error instanceof ResourceTooLargeError) return fail('PRICING_TOO_LARGE');
    if (error instanceof ResourceEmptyError) return fail('PRICING_INVALID_PAYLOAD');
    return fail('PRICING_FETCH_FAILED');
  } finally {
    timeoutListener?.[Symbol.dispose]();
  }
}
