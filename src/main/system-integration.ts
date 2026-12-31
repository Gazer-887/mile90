import type { App, PowerSaveBlocker, ProxyConfig, Session } from 'electron';
import { once } from 'node:events';
import { validationError } from '../core/errors.js';
import type { ScheduleWakeLock } from '../core/scheduler/personal-schedule-service.js';
import { setDesktopWebToolFetch } from '../core/tools/web-tools.js';
import {
  createCliProxyFetch, isCnModelEndpoint, isLoopbackEndpoint, proxyBypassRules, requestUrl,
  providerNetworkForRequest, type ProxyAwareFetch,
} from '../core/provider/network-proxy.js';
import type { AppProxySettings, AppSettings, AppSettingsPatch, ProxyConnectionResult, ProxyStatus } from '../shared/desktop.js';
import { mergeAppProxySettings } from '../shared/desktop.js';
import { t } from '../shared/i18n/index.js';

type ProxySession = Pick<Session, 'setProxy' | 'closeAllConnections'>;
type SettingsHost = { getSettings(): AppSettings; updateSettings(patch: AppSettingsPatch): AppSettings };
const PROXY_TEST_URL = 'https://www.gstatic.com/generate_204';

function proxyConfig(settings: AppProxySettings): ProxyConfig {
  return settings.mode === 'custom'
    ? { mode: 'fixed_servers', proxyRules: settings.url.replace(/\/$/, ''), proxyBypassRules: proxyBypassRules(settings).join(';') }
    : { mode: settings.mode };
}

function firstProxyRule(value: string): string | null {
  const [kind, host] = value.trim().split(';', 1)[0]!.split(/\s+/, 2);
  if (kind === 'DIRECT') return null;
  const scheme: Record<string, string> = { PROXY: 'http', HTTPS: 'https', SOCKS: 'socks4', SOCKS4: 'socks4', SOCKS5: 'socks5' };
  if (!kind || !host || !scheme[kind]) throw validationError(t('settings.proxyUnsupportedTransport'));
  return `${scheme[kind]}://${host}`;
}

export function createScheduleWakeLock(power: PowerSaveBlocker): ScheduleWakeLock {
  let enabled = true;
  let disposed = false;
  let runs = 0;
  let blocker: number | null = null;
  function reconcile() {
    const wanted = !disposed && enabled && runs > 0;
    try {
      if (wanted && blocker === null) blocker = power.start('prevent-app-suspension');
      if (!wanted && blocker !== null) {
        power.stop(blocker);
        blocker = null;
      }
    } catch {
      console.warn(t('errors.systemWakeUpdateFailed'));
    }
  }
  return {
    acquire() {
      runs += 1;
      reconcile();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        runs = Math.max(0, runs - 1);
        reconcile();
      };
    },
    setEnabled(value) { enabled = value; reconcile(); },
    isActive: () => blocker !== null && power.isStarted(blocker),
    dispose() { disposed = true; reconcile(); },
  };
}

export function createSystemIntegration(options: {
  app: Pick<App, 'isPackaged' | 'setLoginItemSettings' | 'getLoginItemSettings'>;
  platform: NodeJS.Platform;
  execPath: string;
  testMode: boolean;
  defaultSession: ProxySession;
  outboundSession: ProxySession & Pick<Session, 'fetch'> & Partial<Pick<Session, 'resolveProxy'>>;
  power: PowerSaveBlocker;
}) {
  const { app, platform, execPath, defaultSession, outboundSession } = options;
  const loginSupported = app.isPackaged && !options.testMode && (platform === 'win32' || platform === 'darwin');
  const sessions = new Set<ProxySession>([defaultSession, outboundSession]);
  const scheduleWakeLock = createScheduleWakeLock(options.power);
  const explicitRoutes = createCliProxyFetch({ mode: 'direct' }, {});
  let proxy: AppProxySettings = { mode: 'system' };
  let pending = Promise.resolve();
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = pending.then(run);
    pending = next.then(() => undefined, () => undefined);
    return next;
  }

  async function applyProxy(next: AppProxySettings, closeConnections: boolean) {
    const config = proxyConfig(next);
    const results = await Promise.allSettled([...sessions].map(async (target) => {
      await target.setProxy(config);
      if (closeConnections) await target.closeAllConnections();
    }));
    if (results.some((result) => result.status === 'rejected')) throw validationError(t('errors.systemProxyApplyFailed'));
  }

  function readLogin() {
    const state = app.getLoginItemSettings({ path: execPath });
    return { registered: state.openAtLogin, active: state.executableWillLaunchAtLogin ?? state.openAtLogin };
  }

  function setLogin(openAtLogin: boolean) {
    app.setLoginItemSettings({ openAtLogin, path: execPath, ...(platform === 'win32' ? { enabled: openAtLogin } : {}) });
  }

  const fetch: ProxyAwareFetch = async (input, init, provider) => {
    await pending;
    init?.signal?.throwIfAborted();
    if (provider) {
      const url = requestUrl(input);
      const network = providerNetworkForRequest(provider, proxy);
      if (isLoopbackEndpoint(url) || network.networkMode !== 'global' || (proxy.directCnModels && isCnModelEndpoint(url))) {
        return explicitRoutes.fetch(input, init, network);
      }
    }
    return outboundSession.fetch(input instanceof URL ? input.href : input, { credentials: 'omit', ...init });
  };

  fetch.publicProxy = async (url) => {
    await pending;
    if (proxy.mode === 'direct' || isLoopbackEndpoint(url)) return null;
    if (outboundSession.resolveProxy) return firstProxyRule(await outboundSession.resolveProxy(url.href));
    return proxy.mode === 'custom' ? proxy.url : null;
  };
  fetch.allowTunFakeIp = () => Boolean(proxy.allowTunFakeIp);

  return {
    loginSupported, fetch, scheduleWakeLock,
    async getProxyStatus(): Promise<ProxyStatus> {
      await pending;
      const configuredMode = proxy.mode;
      if (configuredMode === 'direct' || !outboundSession.resolveProxy) {
        return { configuredMode, effectiveMode: configuredMode };
      }
      const resolved = await outboundSession.resolveProxy(PROXY_TEST_URL);
      return { configuredMode, effectiveMode: /^DIRECT(?:;|$)/i.test(resolved.trim()) ? 'direct' : configuredMode };
    },
    async testProxyConnection(): Promise<ProxyConnectionResult> {
      const started = performance.now();
      const signal = AbortSignal.timeout(1_000);
      try {
        const response = await Promise.race([
          fetch(PROXY_TEST_URL, { method: 'HEAD', signal, cache: 'no-store', redirect: 'error' }),
          once(signal, 'abort').then(() => { throw signal.reason; }),
        ]);
        if (response.ok) return { ok: true, latencyMs: Math.round(performance.now() - started), message: t('settings.proxyConnectionSucceeded') };
      } catch {
        if (signal.aborted) return { ok: false, latencyMs: null, message: t('settings.proxyConnectionTimedOut') };
      }
      return { ok: false, latencyMs: null, message: t('settings.proxyConnectionFailed') };
    },
    async initialize(settings: AppSettings) {
      await applyProxy(settings.proxy, false);
      proxy = settings.proxy;
      setDesktopWebToolFetch(fetch);
      scheduleWakeLock.setEnabled(settings.scheduleKeepAwake);
      try {
        if (loginSupported && settings.openAtLogin && !readLogin().registered) setLogin(true);
      } catch {
        console.warn(t('errors.systemLoginReadRestoreFailed'));
      }
    },
    getSettings(host: SettingsHost): AppSettings {
      const settings = host.getSettings();
      try {
        return loginSupported ? { ...settings, openAtLogin: readLogin().active } : settings;
      } catch {
        return settings;
      }
    },
    updateSettings(host: SettingsHost, patch: AppSettingsPatch): Promise<AppSettings> {
      return enqueue(async () => {
        const nextProxy = patch.proxy ? mergeAppProxySettings(proxy, patch.proxy) : undefined;
        const changesProxy = nextProxy && JSON.stringify(proxyConfig(nextProxy)) !== JSON.stringify(proxyConfig(proxy));
        const previousLogin = patch.openAtLogin !== undefined && loginSupported ? readLogin().active : undefined;
        const changesLogin = previousLogin !== undefined && patch.openAtLogin !== previousLogin;
        if (!loginSupported && patch.openAtLogin === true && !host.getSettings().openAtLogin) {
          throw validationError(t('errors.systemLoginUnsupported'));
        }
        try {
          if (changesProxy) await applyProxy(nextProxy, true);
          if (changesLogin) {
            setLogin(patch.openAtLogin!);
            if (readLogin().active !== patch.openAtLogin) throw validationError(t('errors.systemLoginApplyFailed'));
          }
          const saved = host.updateSettings(patch);
          if (nextProxy) proxy = nextProxy;
          return saved;
        } catch (error) {
          if (changesLogin) {
            try { setLogin(previousLogin); } catch { console.warn(t('errors.systemLoginRestoreFailed')); }
          }
          if (changesProxy) await applyProxy(proxy, true).catch(() => console.warn(t('errors.systemProxyRestoreFailed')));
          throw error;
        }
      });
    },
    attachBrowserSession(target: ProxySession): Promise<void> {
      return enqueue(async () => {
        await target.setProxy(proxyConfig(proxy));
        sessions.add(target);
      });
    },
    detachBrowserSession(target: ProxySession) { sessions.delete(target); },
  };
}
