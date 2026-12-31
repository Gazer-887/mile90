import type * as Undici from 'undici';
import { BlockList, isIP } from 'node:net';
import type { ProviderNetworkSettings, ProviderProtocol } from '../../shared/contracts/provider.js';
import { isValidAppProxyUrl, type AppProxySettings } from '../../shared/desktop.js';
import { t } from '../../shared/i18n/index.js';
import { validationError } from '../errors.js';

const LOOPBACK_BYPASS = ['<local>', 'localhost', '127.0.0.1', '[::1]'];
const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet('127.0.0.0', 8, 'ipv4');
loopbackAddresses.addAddress('::1', 'ipv6');
const CN_MODEL_HOSTS = [
  'api.deepseek.com', 'dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com',
  'open.bigmodel.cn', 'api.moonshot.cn', 'api.kimi.com', 'api.minimax.cn',
  'api.minimaxi.com', 'api.stepfun.com', 'token-plan-cn.xiaomimimo.com',
  'api.siliconflow.cn', 'ark.cn-beijing.volces.com', 'qianfan.baidubce.com',
];

export interface ProviderNetworkRoute extends ProviderNetworkSettings {
  providerId?: string;
  protocol?: ProviderProtocol;
}

export type ProxyAwareFetch = ((
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  provider?: ProviderNetworkRoute,
) => ReturnType<typeof fetch>) & {
  publicProxy?: (url: URL) => Promise<string | null> | string | null;
  allowTunFakeIp?: () => boolean;
};

export function proxyBypassRules(settings: AppProxySettings): string[] {
  // Chromium's subtraction rule must never disable the built-in loopback exemption.
  const userRules = settings.proxyBypassRules?.split(/[;,]/).map(rule => rule.trim())
    .filter(rule => rule && rule.toLowerCase() !== '<-loopback>') ?? [];
  return [...new Set([...LOOPBACK_BYPASS, ...userRules])];
}

const hostName = (url: URL) => url.hostname.toLowerCase().replace(/\.$/, '');

export function isCnModelEndpoint(url: URL): boolean {
  return CN_MODEL_HOSTS.includes(hostName(url));
}

export function isLoopbackEndpoint(url: URL): boolean {
  const host = hostName(url);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const address = host.replace(/^\[|\]$/g, '');
  const version = isIP(address);
  return version !== 0 && loopbackAddresses.check(address, version === 4 ? 'ipv4' : 'ipv6');
}

function bypasses(url: URL, rules: readonly string[], envRules = false): boolean {
  const host = hostName(url);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return rules.some(raw => {
    const rule = raw.trim().toLowerCase();
    if (rule === '*') return true;
    if (rule === '<local>') return !host.includes('.') && !host.includes(':');
    const slash = rule.lastIndexOf('/');
    if (slash > 0 && /^\d+$/.test(rule.slice(slash + 1))) {
      const subnet = rule.slice(0, slash).replace(/^\[|\]$/g, '');
      const address = host.replace(/^\[|\]$/g, '');
      const version = isIP(subnet);
      const bits = Number(rule.slice(slash + 1));
      if (!version || isIP(address) !== version || bits > (version === 4 ? 32 : 128)) return false;
      const family = version === 4 ? 'ipv4' : 'ipv6';
      const block = new BlockList();
      block.addSubnet(subnet, bits, family);
      return block.check(address, family);
    }
    const match = /^(?:(https?):\/\/)?(\[[^\]]+\]|[^:/]+)(?::(\d+))?$/.exec(rule);
    if (!match || (match[1] && `${match[1]}:` !== url.protocol) || (match[3] && match[3] !== port)) return false;
    const pattern = match[2]!;
    if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1));
    if (pattern.startsWith('.')) return host === pattern.slice(1) || host.endsWith(pattern);
    return host === pattern || (envRules && host.endsWith(`.${pattern}`));
  });
}

export function resolveProviderNetwork(network: ProviderNetworkSettings): ProviderNetworkSettings {
  const { networkMode, proxyUrl } = network;
  if (networkMode !== undefined && !['global', 'direct', 'custom'].includes(networkMode)) {
    throw validationError(t('settings.validationProxy'));
  }
  if ((proxyUrl != null && !isValidAppProxyUrl(proxyUrl)) || (networkMode === 'custom' && !proxyUrl)) {
    throw validationError(t('settings.validationProxy'));
  }
  return { networkMode, proxyUrl };
}

export function providerNetworkForRequest(provider: ProviderNetworkRoute, settings: AppProxySettings): ProviderNetworkSettings {
  const { providerId, protocol } = provider;
  const overrides = settings.providerOverrides;
  const configured = providerId && overrides && Object.hasOwn(overrides, providerId) ? overrides[providerId] : undefined;
  const face = protocol ? configured?.faces?.[protocol] : undefined;
  return resolveProviderNetwork({
    networkMode: face?.networkMode ?? configured?.networkMode ?? provider.networkMode ?? 'global',
    proxyUrl: face?.proxyUrl !== undefined ? face.proxyUrl : configured?.proxyUrl !== undefined ? configured.proxyUrl : provider.proxyUrl,
  });
}

export function resolveCliProxy(
  url: URL,
  settings: AppProxySettings,
  env: NodeJS.ProcessEnv,
  provider?: ProviderNetworkRoute,
): string | null {
  const network = provider ? providerNetworkForRequest(provider, settings) : undefined;
  if (isLoopbackEndpoint(url) || network?.networkMode === 'direct') return null;
  if (network?.networkMode === 'custom') return network.proxyUrl!;
  if (settings.mode === 'direct' || (provider && settings.directCnModels && isCnModelEndpoint(url))) return null;
  if (bypasses(url, proxyBypassRules(settings)) || bypasses(url, (env.no_proxy ?? env.NO_PROXY ?? '').split(','), true)) return null;
  if (settings.mode === 'custom') return settings.url;
  return (url.protocol === 'https:' ? env.https_proxy ?? env.HTTPS_PROXY : undefined) ??
    env.http_proxy ?? env.HTTP_PROXY ?? null;
}

export function syncProxyToTerminal(settings: AppProxySettings, env: NodeJS.ProcessEnv): void {
  if (!settings.syncToTerminal || settings.mode === 'system') return;
  const inheritedBypass = (env.no_proxy ?? env.NO_PROXY ?? '').split(',').map(rule => rule.trim()).filter(Boolean);
  for (const key of ['http_proxy', 'https_proxy', 'no_proxy']) {
    delete env[key];
    delete env[key.toUpperCase()];
  }
  if (settings.mode === 'custom') env.HTTP_PROXY = env.HTTPS_PROXY = settings.url;
  env.NO_PROXY = settings.mode === 'direct' ? '*' : proxyBypassRules(settings)
    .filter(rule => rule !== '<local>').concat(settings.directCnModels ? CN_MODEL_HOSTS : [], inheritedBypass).join(',');
}

let undiciModule: Promise<typeof Undici | null> | undefined;
function loadUndici() {
  undiciModule ??= import('undici').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  });
  return undiciModule;
}

export async function createProxyDispatcher(proxy: string, servername?: string): Promise<Undici.Dispatcher> {
  if (!isValidAppProxyUrl(proxy) || new URL(proxy).protocol === 'socks4:') {
    throw validationError(t('settings.proxyUnsupportedTransport'));
  }
  const undici = await loadUndici();
  if (!undici) throw validationError(t('settings.proxyUnsupportedTransport'));
  return new undici.ProxyAgent({ uri: proxy, ...(servername ? { requestTls: { servername } } : {}) });
}

export const requestUrl = (input: Parameters<typeof fetch>[0]): URL =>
  new URL(typeof input === 'string' || input instanceof URL ? input : input.url);

export function createCliProxyFetch(
  settings: AppProxySettings,
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
): { fetch: ProxyAwareFetch; close(): Promise<void> } {
  const agents = new Map<string | null, Promise<Undici.Dispatcher | null>>();
  const routedFetch: ProxyAwareFetch = async (input, init, provider) => {
    const proxy = resolveCliProxy(requestUrl(input), settings, env, provider);
    let pending = agents.get(proxy);
    if (!pending) {
      pending = proxy ? createProxyDispatcher(proxy) : loadUndici().then(undici => undici ? new undici.Agent() : null);
      agents.set(proxy, pending);
      void pending.catch(() => { if (agents.get(proxy) === pending) agents.delete(proxy); });
    }
    const dispatcher = await pending;
    if (!dispatcher && (process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy') ||
      /(?:^|\s)--use-env-proxy(?:\s|$)/.test(process.env.NODE_OPTIONS ?? ''))) {
      throw validationError(t('settings.proxyUnsupportedTransport'));
    }
    const request = dispatcher ? { ...init, dispatcher } : init;
    return (fetchImpl ?? globalThis.fetch)(input, request);
  };
  routedFetch.publicProxy = url => resolveCliProxy(url, settings, env);
  routedFetch.allowTunFakeIp = () => Boolean(settings.allowTunFakeIp);
  return { fetch: routedFetch, async close() {
    await Promise.allSettled([...agents.values()].map(async pending => (await pending)?.destroy()));
    agents.clear();
  } };
}
