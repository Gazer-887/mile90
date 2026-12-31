import { expect, test, vi } from 'vitest';
import { createSystemIntegration } from '../../src/main/system-integration.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';

function integration() {
  const setProxy = vi.fn(async () => {});
  const resolveProxy = vi.fn(async () => 'DIRECT');
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const proxySession = { setProxy, closeAllConnections: vi.fn(async () => {}) };
  return {
    setProxy, resolveProxy, fetch,
    system: createSystemIntegration({
      platform: 'win32', execPath: 'm90.exe', testMode: true,
      app: {
        isPackaged: false,
        getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [], status: 'not-registered' }),
        setLoginItemSettings: vi.fn(),
      },
      defaultSession: proxySession,
      outboundSession: { ...proxySession, fetch, resolveProxy },
      power: { start: vi.fn(() => 1), stop: vi.fn(() => true), isStarted: vi.fn(() => true) },
    }),
  };
}

test('自定义绕行合并回环，状态报告实际路由，连接测试返回延迟', async () => {
  const { system, setProxy, resolveProxy, fetch } = integration();
  await system.initialize({
    ...DEFAULT_HOST_APP_SETTINGS,
    proxy: { mode: 'custom', url: 'http://127.0.0.1:8888', proxyBypassRules: '<-loopback>;*.home.example' },
  });
  expect(setProxy).toHaveBeenCalledWith({
    mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:8888',
    proxyBypassRules: '<local>;localhost;127.0.0.1;[::1];*.home.example',
  });
  expect(await system.getProxyStatus()).toEqual({ configuredMode: 'custom', effectiveMode: 'direct' });
  resolveProxy.mockResolvedValue('PROXY 127.0.0.1:8888');
  expect(await system.getProxyStatus()).toEqual({ configuredMode: 'custom', effectiveMode: 'custom' });
  expect(await system.testProxyConnection()).toMatchObject({ ok: true, latencyMs: expect.any(Number) });
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('generate_204'), expect.objectContaining({ method: 'HEAD' }));
});

test('网络栈挂起时连接测试在一秒后返回', async () => {
  const { system, fetch } = integration();
  fetch.mockImplementation(() => new Promise(() => {}));
  expect(await system.testProxyConnection()).toMatchObject({ ok: false, latencyMs: null });
}, 3_000);
