import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { crc32, deflateSync } from 'node:zlib';
import { validationError } from '../../core/errors.js';
import type { StoragePort } from '../../core/ports.js';
import { validateCustomHeaders } from '../../core/provider/config.js';
import { createProxyDispatcher, type ProxyAwareFetch } from '../../core/provider/network-proxy.js';
import { getDesktopWebToolFetch, isPublicAddress, isTunFakeIp } from '../../core/tools/web-tools.js';
import type { ProviderCustomIcon, SaveProviderConfigInput } from '../../shared/contracts.js';
import type { FetchProviderFaviconResult } from '../../shared/desktop.js';
import type { ModelPricingOverride } from '../../shared/model-pricing.js';

import {
  computeCatalogPricingCoverage, MODEL_REFERENCE_PRICING, parseRemotePricingSnapshot,
  type PricingCatalogSnapshot, type PricingCatalogStatus,
} from '../../shared/model-pricing.js';

const CATALOG_KEY = 'model_pricing_catalog_v1';
const EXTRAS_KEY = 'provider_extras_v1';
const PRICING_KEY = 'model_pricing_overrides_v1';
export const PROVIDER_ICON_MAX_BYTES = 64 * 1024;
const dataUrlPattern = /^data:image\/(png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/;

export function validateCustomIcon(icon: ProviderCustomIcon): ProviderCustomIcon {
  const value = icon.value.trim();
  if (icon.kind === 'builtin' && /^[a-z0-9_-]{1,64}$/i.test(value)) return { kind: icon.kind, value };
  if ((icon.kind === 'data-url' || icon.kind === 'favicon') && value.length <= PROVIDER_ICON_MAX_BYTES) {
    const match = dataUrlPattern.exec(value);
    if (match) {
      const bytes = Buffer.from(match[2], 'base64');
      if (bytes.length <= PROVIDER_ICON_MAX_BYTES && bytes.toString('base64') === match[2]) {
        if (match[1] !== 'svg+xml') return { kind: icon.kind, value };
        try {
          const svg = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          if (!/<(?:script|foreignObject|!DOCTYPE|!ENTITY)|\bon\w+\s*=|javascript\s*:/i.test(svg) && !svg.includes('\0')) {
            return { kind: icon.kind, value };
          }
        } catch { /* UTF-8 is required for SVG icons. */ }
      }
    }
  }
  throw validationError('Invalid provider icon');
}

export interface SecretStore {
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

interface ProviderExtrasState {
  icons: Record<string, ProviderCustomIcon>;
  headerKeys: Record<string, string[]>;
}

type ProviderExtrasInput = Pick<SaveProviderConfigInput, 'customHeaders' | 'customIcon'>;

function withoutKey<Value>(record: Record<string, Value>, key: string): Record<string, Value> {
  const next = { ...record };
  delete next[key];
  return next;
}

export class ProviderExtrasStore {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly memorySecrets = new Map<string, string>();

  constructor(
    private readonly storage: Required<Pick<StoragePort, 'getAppState' | 'setAppState'>>,
    private readonly secretStore: SecretStore | null = null,
  ) {}

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.pending.then(action);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private readExtras(): ProviderExtrasState {
    const value = this.storage.getAppState(EXTRAS_KEY) as Partial<ProviderExtrasState> | null;
    return { icons: value?.icons ?? {}, headerKeys: value?.headerKeys ?? {} };
  }

  private async readSecret(key: string): Promise<string | null> {
    return this.secretStore ? this.secretStore.getSecret(key) : this.memorySecrets.get(key) ?? null;
  }

  private async writeSecret(key: string, value: string | null): Promise<void> {
    if (this.secretStore) {
      if (value === null) await this.secretStore.deleteSecret(key);
      else await this.secretStore.setSecret(key, value);
    } else if (value === null) {
      this.memorySecrets.delete(key);
    } else {
      this.memorySecrets.set(key, value);
    }
  }

  private async readHeaders(providerId: string, state: ProviderExtrasState): Promise<Record<string, string> | undefined> {
    if (!Object.hasOwn(state.headerKeys, providerId)) return undefined;
    try {
      const raw = await this.readSecret(`provider-custom-headers:${providerId}`);
      if (raw === null) return undefined;
      return validateCustomHeaders(JSON.parse(raw) as Record<string, string>);
    } catch {
      // 凭证库暂不可用或密文损坏时只影响该供应商的附加头，不能拖垮整个供应商列表。
      return undefined;
    }
  }

  getProviderCustomHeaders(providerId: string): Promise<Record<string, string> | undefined> {
    return this.enqueue(() => this.readHeaders(providerId, this.readExtras()));
  }

  hydrateProvidersWithExtras<T extends { id: string }>(providers: readonly T[]): Promise<Array<T & ProviderExtrasInput>> {
    return this.enqueue(async () => {
      const state = this.readExtras();
      return Promise.all(providers.map(async (provider) => {
        const customHeaders = await this.readHeaders(provider.id, state);
        const customIcon = Object.hasOwn(state.icons, provider.id) ? state.icons[provider.id] : undefined;
        return { ...provider, ...(customHeaders && { customHeaders }), ...(customIcon && { customIcon }) };
      }));
    });
  }

  async saveProviderExtras(providerId: string, extras: ProviderExtrasInput): Promise<void> {
    const customIcon = extras.customIcon ? validateCustomIcon(extras.customIcon) : extras.customIcon;
    const headers = validateCustomHeaders(extras.customHeaders);
    if (customIcon === undefined && headers === undefined) return;

    await this.enqueue(async () => {
      const state = this.readExtras();
      if (customIcon !== undefined) {
        state.icons = customIcon ? { ...state.icons, [providerId]: customIcon } : withoutKey(state.icons, providerId);
      }

      const key = `provider-custom-headers:${providerId}`;
      let previous: string | null = null;
      let secretChanged = false;
      if (headers !== undefined) {
        const names = Object.keys(headers);
        if (names.length || Object.hasOwn(state.headerKeys, providerId)) {
          previous = await this.readSecret(key);
          await this.writeSecret(key, names.length ? JSON.stringify(headers) : null);
          secretChanged = true;
        }
        state.headerKeys = names.length ? { ...state.headerKeys, [providerId]: names } : withoutKey(state.headerKeys, providerId);
      }

      try {
        this.storage.setAppState(EXTRAS_KEY, state);
      } catch (error) {
        if (secretChanged) await this.writeSecret(key, previous);
        throw error;
      }
    });
  }

  async deleteProviderExtras(providerId: string): Promise<void> {
    await this.saveProviderExtras(providerId, { customHeaders: {}, customIcon: null });
    const overrides = this.listModelPricingOverrides();
    const next = Object.fromEntries(Object.entries(overrides).filter(([key]) => !key.startsWith(`${providerId}::`)));
    if (Object.keys(next).length !== Object.keys(overrides).length) this.storage.setAppState(PRICING_KEY, next);
  }

  private catalogRevision = 0;

  getPricingCatalogRevision(): number {
    return this.catalogRevision;
  }

  // 新刷新一开始就抢占序号：后发请求或恢复内置会使仍在途的旧请求失效。
  beginPricingCatalogRefresh(): number {
    return ++this.catalogRevision;
  }

  getPricingCatalogSnapshot(): PricingCatalogSnapshot | null {
    const state = this.storage.getAppState(CATALOG_KEY);
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
    const snapshot = (state as { snapshot?: unknown }).snapshot;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
    const candidate = snapshot as Partial<PricingCatalogSnapshot>;
    if (candidate.schemaVersion !== 1 || typeof candidate.fetchedAt !== 'string' ||
      typeof candidate.sourceUrl !== 'string') return null;
    return parseRemotePricingSnapshot(candidate, candidate.sourceUrl, candidate.fetchedAt);
  }

  getPricingCatalogStatus(modelIds: readonly string[]): PricingCatalogStatus {
    const snapshot = this.getPricingCatalogSnapshot();
    const coverage = computeCatalogPricingCoverage(modelIds, snapshot);
    return {
      coverage, effectiveDate: coverage.effectiveDate, bundledCount: Object.keys(MODEL_REFERENCE_PRICING).length,
      source: snapshot ? 'custom' : 'bundled', savedUrl: snapshot?.sourceUrl ?? null,
      customSnapshot: snapshot ? {
        effectiveDate: snapshot.effectiveDate, sourceUrl: snapshot.sourceUrl,
        fetchedAt: snapshot.fetchedAt, entryCount: Object.keys(snapshot.entries).length,
      } : null,
    };
  }

  savePricingCatalogState(snapshot: PricingCatalogSnapshot | null): void {
    this.storage.setAppState(CATALOG_KEY, { savedUrl: snapshot?.sourceUrl ?? null, snapshot });
    this.catalogRevision++;
  }

  resetPricingCatalog(): void {
    this.savePricingCatalogState(null);
  }

  listModelPricingOverrides(): Record<string, ModelPricingOverride> {
    return { ...this.storage.getAppState(PRICING_KEY) as Record<string, ModelPricingOverride> | null };
  }

  saveModelPricingOverride(providerId: string, modelId: string, override: ModelPricingOverride): void {
    this.storage.setAppState(PRICING_KEY, { ...this.listModelPricingOverrides(), [`${providerId}::${modelId}`]: override });
  }

  deleteModelPricingOverride(providerId: string, modelId: string): void {
    const overrides = this.listModelPricingOverrides();
    const key = `${providerId}::${modelId}`;
    if (Object.hasOwn(overrides, key)) this.storage.setAppState(PRICING_KEY, withoutKey(overrides, key));
  }
}

export class ResourceHttpError extends Error {
  constructor(readonly status: number) { super('FAVICON_HTTP_ERROR'); }
}

export class ResourceTooLargeError extends Error {
  constructor() { super('FAVICON_TOO_LARGE'); }
}

export class ResourceEmptyError extends Error {
  constructor() { super('FAVICON_EMPTY'); }
}

export async function fetchPinned(url: URL, address: string, family: number, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    // DNS is checked once and the connection uses that address while retaining the original TLS hostname.
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    const request = get(url, { signal, family, agent: false, lookup: (_host, _options, callback) => callback(null, address, family) }, (response) => {
      const status = response.statusCode ?? 500;
      if (status !== 200) {
        response.destroy();
        reject(new ResourceHttpError(status));
        return;
      }
      const headers = new Headers();
      for (const name of ['content-type', 'content-length']) {
        const value = response.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const stream = Readable.toWeb(response) as ReadableStream<Uint8Array<ArrayBuffer>>;
      resolve(new Response(stream, { status, headers }));
    });
    request.on('error', reject);
  });
}

export async function fetchResourceViaProxy(
  proxy: string,
  url: URL,
  pinnedTarget: { address: string; family: number } | null,
  signal: AbortSignal,
  maxBytes = PROVIDER_ICON_MAX_BYTES,
): Promise<Response> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let origin = url.origin;
  let servername: string | undefined;
  if (pinnedTarget) {
    const pinned = new URL(url);
    pinned.hostname = pinnedTarget.family === 6 ? `[${pinnedTarget.address}]` : pinnedTarget.address;
    origin = pinned.origin;
    servername = isIP(hostname) ? undefined : hostname;
  }
  const dispatcher = await createProxyDispatcher(proxy, servername);
  try {
    const response = await dispatcher.request({
      origin,
      path: url.pathname + url.search,
      method: 'GET',
      headers: { host: url.host },
      signal,
    });
    try {
      if (response.statusCode !== 200) {
        throw new ResourceHttpError(response.statusCode);
      }
      const headers = new Headers();
      for (const name of ['content-type', 'content-length']) {
        const value = response.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      if (Number(headers.get('content-length')) > maxBytes) {
        throw new ResourceTooLargeError();
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        const part = Buffer.from(chunk as Uint8Array);
        size += part.byteLength;
        if (size > maxBytes) {
          throw new ResourceTooLargeError();
        }
        chunks.push(part);
      }
      if (!size) throw new ResourceEmptyError();
      return new Response(new Uint8Array(Buffer.concat(chunks, size)), { status: 200, headers });
    } finally {
      const drained = finished(response.body, { cleanup: true }).catch(() => {});
      response.body.destroy();
      await drained;
    }
  } finally {
    await dispatcher.destroy();
  }
}

async function readFaviconBody(response: Response): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > PROVIDER_ICON_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error('FAVICON_TOO_LARGE');
  }
  if (!response.body) throw new Error('FAVICON_EMPTY');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PROVIDER_ICON_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('FAVICON_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new Error('FAVICON_EMPTY');
  return Buffer.concat(chunks, size);
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function icoBitmapToPng(image: Buffer, width: number, height: number): Buffer | null {
  if (image.length < 40 || image.readUInt32LE(0) !== 40 || image.readUInt16LE(12) !== 1 || image.readUInt32LE(16) !== 0 ||
    image.readInt32LE(4) !== width || image.readInt32LE(8) !== height * 2) return null;
  const bits = image.readUInt16LE(14);
  if (bits !== 24 && bits !== 32) return null;
  const pixelStride = bits / 8;
  const stride = Math.ceil(width * bits / 32) * 4;
  const maskOffset = 40 + stride * height;
  if (image.length < maskOffset) return null;
  const maskStride = Math.ceil(width / 32) * 4;
  const hasMask = image.length >= maskOffset + maskStride * height;
  let hasAlpha = false;
  const scanlineStride = width * 4 + 1;
  const scanlines = Buffer.alloc(scanlineStride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = 40 + (height - 1 - y) * stride + x * pixelStride;
      const to = y * scanlineStride + 1 + x * 4;
      scanlines[to] = image[from + 2];
      scanlines[to + 1] = image[from + 1];
      scanlines[to + 2] = image[from];
      scanlines[to + 3] = bits === 32 ? image[from + 3] : 0;
      hasAlpha ||= scanlines[to + 3] > 0;
    }
  }
  if (!hasAlpha) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const maskByte = image[maskOffset + (height - 1 - y) * maskStride + (x >> 3)];
        scanlines[y * scanlineStride + 4 + x * 4] = hasMask && (maskByte & (128 >> (x % 8))) ? 0 : 255;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([pngSignature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(scanlines)), pngChunk('IEND', Buffer.alloc(0))]);
}

function icoToPng(ico: Buffer): Buffer | null {
  if (ico.length < 6 || ico.readUInt32LE(0) !== 0x00010000) return null;
  const count = ico.readUInt16LE(4);
  const directoryEnd = 6 + count * 16;
  if (directoryEnd > ico.length) return null;
  for (let entry = 6; entry < directoryEnd; entry += 16) {
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    if (offset < directoryEnd || offset + length > ico.length) continue;
    const image = ico.subarray(offset, offset + length);
    if (image.subarray(0, pngSignature.length).equals(pngSignature)) return image;
    const png = icoBitmapToPng(image, ico[entry] || 256, ico[entry + 1] || 256);
    if (png) return png;
  }
  return null;
}

export async function fetchProviderFavicon(
  baseUrl: string,
  fetchImpl?: typeof globalThis.fetch,
  options?: {
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
    fetch?: ProxyAwareFetch;
  },
): Promise<FetchProviderFaviconResult> {
  let url: URL;
  try {
    url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
  } catch {
    return { ok: false, error: 'FAVICON_INVALID_URL' };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'local' || host.endsWith('.local')) {
    return { ok: false, error: 'FAVICON_BLOCKED_HOST' };
  }

  const signal = AbortSignal.timeout(5_000);
  const resolveHost = options?.lookup ?? ((hostname: string) => lookup(hostname, { all: true }));
  const read = async (): Promise<FetchProviderFaviconResult> => {
    const family = isIP(host);
    const results = family ? [{ address: host, family }] : await resolveHost(host);
    signal.throwIfAborted();
    if (!results.length) {
      return { ok: false, error: 'FAVICON_BLOCKED_HOST' };
    }
    let publicTarget: (typeof results)[number] | undefined;
    let fakeTarget: (typeof results)[number] | undefined;
    for (const item of results) {
      if (isPublicAddress(item.address)) publicTarget ??= item;
      else if (!family && isTunFakeIp(item.address)) fakeTarget ??= item;
      else return { ok: false, error: 'FAVICON_BLOCKED_HOST' };
    }

    const target = new URL('/favicon.ico', url.origin);
    const activeFetch = options?.fetch ?? getDesktopWebToolFetch();
    const proxy = activeFetch?.publicProxy ? await activeFetch.publicProxy(target) : null;
    signal.throwIfAborted();
    if (!publicTarget && !proxy && !activeFetch?.allowTunFakeIp?.()) {
      return { ok: false, error: 'FAVICON_BLOCKED_HOST' };
    }
    const directAddress = publicTarget ?? fakeTarget;
    if (!directAddress) {
      return { ok: false, error: 'FAVICON_BLOCKED_HOST' };
    }
    const response = fetchImpl
      ? await fetchImpl(target.href, { signal, redirect: 'manual' })
      : proxy
        ? await fetchResourceViaProxy(proxy, target, publicTarget ?? null, signal)
        : await fetchPinned(target, directAddress.address, directAddress.family, signal);
    let mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || !mime?.startsWith('image/')) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: response.ok ? 'FAVICON_UNSUPPORTED_IMAGE' : 'FAVICON_HTTP_ERROR' };
    }
    let bytes = await readFaviconBody(response);
    if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
      const png = icoToPng(bytes);
      if (!png) return { ok: false, error: 'FAVICON_UNSUPPORTED_IMAGE' };
      bytes = png;
      mime = 'image/png';
    }
    const value = `data:${mime};base64,${bytes.toString('base64')}`;
    try {
      return { ok: true, icon: validateCustomIcon({ kind: 'favicon', value }) };
    } catch {
      return { ok: false, error: 'FAVICON_INVALID_ICON' };
    }
  };

  let timeoutListener: ReturnType<typeof addAbortListener> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutListener = addAbortListener(signal, () => reject(signal.reason));
    });
    return await Promise.race([read(), timeout]);
  } catch (err) {
    if (signal.aborted) return { ok: false, error: 'FAVICON_TIMEOUT' };
    const code = err instanceof Error && /^FAVICON_[A-Z_]+$/.test(err.message) ? err.message : 'FAVICON_FETCH_FAILED';
    return { ok: false, error: code };
  } finally {
    timeoutListener?.[Symbol.dispose]();
  }
}
