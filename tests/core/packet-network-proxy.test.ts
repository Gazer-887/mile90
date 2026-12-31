import { createServer } from 'node:http';
import { expect, test, vi } from 'vitest';
import { providerFaceNetwork } from '../../src/core/provider/config.js';
import { testConnection } from '../../src/core/provider/model-catalog.js';
import { createCliProxyFetch, resolveCliProxy, syncProxyToTerminal } from '../../src/core/provider/network-proxy.js';
import { createWebTools, withWebToolFetch } from '../../src/core/tools/web-tools.js';
import type { AppProxySettings } from '../../src/shared/desktop.js';
import packageManifest from '../../package.json' with { type: 'json' };

const https = (host: string) => new URL(`https://${host}/`);

test('CLI 代理传输依赖随生产包安装', () => {
  expect(packageManifest.dependencies).toHaveProperty('undici', '7.30.2');
});

test('供应商连接测试向模型目录传递本次代理覆写', async () => {
  const readModels = vi.fn(async () => []);
  await expect(testConnection(readModels, {
    providerId: 'vendor', networkMode: 'custom', proxyUrl: 'http://proxy.example:8080',
  })).resolves.toMatchObject({ ok: true });
  expect(readModels).toHaveBeenCalledWith(expect.objectContaining({
    networkMode: 'custom', proxyUrl: 'http://proxy.example:8080',
  }));
});

test('CLI 复用配置与环境绕行规则，并按供应商和协议面覆盖', () => {
  const env = { HTTPS_PROXY: 'http://env-proxy.example:8080', NO_PROXY: '.local.example' };
  const proxy: AppProxySettings = {
    mode: 'custom', url: 'http://app-proxy.example:8080',
    proxyBypassRules: '*.bypass.example;192.0.2.0/24', directCnModels: true,
    providerOverrides: {
      vendor: { networkMode: 'direct', faces: { anthropic: { networkMode: 'custom', proxyUrl: 'http://face.example:8080' } } },
    },
  };
  expect(resolveCliProxy(https('public.example'), { mode: 'system' }, env)).toBe(env.HTTPS_PROXY);
  expect(resolveCliProxy(https('public.example'), proxy, env)).toBe(proxy.url);
  for (const host of ['127.0.0.2', '[::1]', '[::ffff:127.0.0.1]', 'one.local.example', 'api.bypass.example', '192.0.2.9']) {
    expect(resolveCliProxy(https(host), proxy, env)).toBeNull();
  }
  expect(resolveCliProxy(https('api.deepseek.com'), proxy, env, {})).toBeNull();
  expect(resolveCliProxy(https('api.deepseek.com'), proxy, env)).toBe(proxy.url);
  expect(resolveCliProxy(https('public.example'), proxy, env, { providerId: 'vendor' })).toBeNull();
  expect(resolveCliProxy(https('public.example'), proxy, env, { providerId: 'vendor', protocol: 'anthropic' })).toBe('http://face.example:8080');
  expect(providerFaceNetwork({ networkMode: 'custom', proxyUrl: proxy.url }, { networkMode: 'direct' }))
    .toMatchObject({ networkMode: 'direct' });
  expect(() => providerFaceNetwork({ networkMode: 'custom', proxyUrl: 'http://user:password@proxy.example:8080' }))
    .toThrow();
  const previous = { ...env };
  syncProxyToTerminal(proxy, env);
  expect(env).toEqual(previous);
  syncProxyToTerminal({ ...proxy, syncToTerminal: true }, env);
  expect(env.HTTPS_PROXY).toBe(proxy.url);
  expect(env.NO_PROXY).toContain('127.0.0.1');
});

test('网页代理 CONNECT 固定已校验地址，跳转到私网时不发出第二个请求', async () => {
  const connections: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    connections.push(request.url ?? '');
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', (payload: Buffer) => {
      const originalHost = /\r\nhost: public\.example\r\n/i.test(payload.toString());
      socket.end(originalHost
        ? 'HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/private\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
        : 'HTTP/1.1 400 Wrong Host\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
  });
  await new Promise<void>((done, fail) => proxy.once('error', fail).listen(0, '127.0.0.1', done));
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('Missing proxy port');
  const transport = createCliProxyFetch({ mode: 'custom', url: `http://127.0.0.1:${address.port}` }, {});
  try {
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const web = withWebToolFetch(transport.fetch, () => createWebTools({ lookup }));
    await expect(web.fetchUrl('http://public.example/', async () => {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('public.example');
    expect(connections).toEqual(['93.184.216.34:80']);
  } finally {
    await transport.close();
    await new Promise<void>((done, fail) => proxy.close(error => error ? fail(error) : done()));
  }
});

test('网页搜索进入代理解析，私网 DNS 命中在代理解析之前拒绝', async () => {
  const publicProxy = vi.fn(() => 'http://127.0.0.1:1');
  const injected = Object.assign(vi.fn<typeof fetch>(), { publicProxy });
  const allow = async () => {};
  const publicWeb = createWebTools({ fetch: injected, timeoutMs: 100, lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
  await expect(publicWeb.search('query', 5, allow)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(publicProxy.mock.calls).toHaveLength(1);
  const privateWeb = createWebTools({ fetch: injected, lookup: async () => [{ address: '10.0.0.2', family: 4 }] });
  await expect(privateWeb.fetchUrl('https://public.example/', allow)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(publicProxy.mock.calls).toHaveLength(1);
});
