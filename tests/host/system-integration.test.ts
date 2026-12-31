import fs from 'node:fs';
import type { LoginItemSettings } from 'electron';
import { expect, test, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { PersonalScheduleService } from '../../src/core/scheduler/personal-schedule-service.js';
import { createScheduleWakeLock, createSystemIntegration } from '../../src/main/system-integration.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

function proxySession() {
  return {
    setProxy: vi.fn(async (_config: { mode?: string; proxyRules?: string }) => {}),
    closeAllConnections: vi.fn(async () => {}),
    fetch: vi.fn(async (_input: unknown, _init: unknown) => new Response('代理网络栈')),
  };
}

function powerBlocker() {
  let active = false;
  return {
    start: vi.fn(() => { active = true; return 12; }),
    stop: vi.fn(() => { const wasActive = active; active = false; return wasActive; }),
    isStarted: vi.fn(() => active),
  };
}

test('受鉴权设置入口拒绝非法代理，原配置保留', async () => {
  const h = createIpcTestHarness();
  try {
    expect(h.runtime.getSettings()).toMatchObject({ proxy: { mode: 'system' }, openAtLogin: false, scheduleKeepAwake: true });
    const apply = (url: string) => h.invoke(IPC_CHANNELS.SETTINGS_UPDATE, { proxy: { mode: 'custom', url } });
    expect(await apply('socks5://127.0.0.1:1080')).toMatchObject({ ok: true, data: { proxy: { mode: 'custom', url: 'socks5://127.0.0.1:1080' } } });
    const stored = () => fs.readFileSync(h.runtime.layout.configPath, 'utf8');
    const before = stored();
    expect(JSON.parse(before).proxy.url).toBe('socks5://127.0.0.1:1080');
    for (const url of ['file:///x', 'http://localhost:0', 'http://localhost:70000', 'http://fixture@localhost:8080']) {
      expect(await apply(url)).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
      expect(stored()).toBe(before);
    }
  } finally {
    h.cleanup();
  }
});

test('代理同时更新三类分区，应用失败时存储与网络栈回到此前配置', async () => {
  const h = createIpcTestHarness();
  let login = false;
  const app = {
    isPackaged: true,
    getLoginItemSettings: (): LoginItemSettings => ({
      openAtLogin: login,
      executableWillLaunchAtLogin: login,
      status: login ? 'enabled' : 'not-registered',
      wasOpenedAtLogin: false,
      launchItems: [],
    }),
    setLoginItemSettings: vi.fn(({ openAtLogin }: { openAtLogin?: boolean }) => { login = !!openAtLogin; }),
  };
  const main = proxySession();
  const outbound = proxySession();
  const page = proxySession();
  const system = createSystemIntegration({ app, platform: 'win32', execPath: 'test.exe', testMode: false, defaultSession: main, outboundSession: outbound, power: powerBlocker() });
  try {
    await system.initialize(h.runtime.getSettings());
    expect(main.setProxy).toHaveBeenLastCalledWith({ mode: 'system' });
    await system.attachBrowserSession(page);
    const proxy = { mode: 'custom', url: 'http://127.0.0.1:8989' } as const;
    expect(await system.updateSettings(h.runtime, { proxy, openAtLogin: true })).toMatchObject({ proxy, openAtLogin: true });
    expect(app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({ path: 'test.exe', openAtLogin: true, enabled: true });
    expect(system.getSettings(h.runtime).openAtLogin).toBe(true);
    expect(await (await system.fetch(new URL('https://model.example/'))).text()).toBe('代理网络栈');
    for (const session of [main, outbound, page]) {
      expect(session.setProxy).toHaveBeenLastCalledWith({ mode: 'fixed_servers', proxyRules: proxy.url, proxyBypassRules: '<local>;localhost;127.0.0.1;[::1]' });
      expect(session.closeAllConnections).toHaveBeenCalledTimes(1);
    }
    page.setProxy.mockRejectedValueOnce(new Error('应用失败'));
    await expect(system.updateSettings(h.runtime, { proxy: { mode: 'direct' } })).rejects.toThrow('无法应用网络代理');
    expect(h.runtime.getSettings().proxy).toEqual(proxy);
    expect(main.setProxy).toHaveBeenLastCalledWith({ mode: 'fixed_servers', proxyRules: proxy.url, proxyBypassRules: '<local>;localhost;127.0.0.1;[::1]' });
    const isolated = createSystemIntegration({ app, platform: 'win32', execPath: 'test.exe', testMode: true, defaultSession: main, outboundSession: outbound, power: powerBlocker() });
    app.setLoginItemSettings.mockClear();
    await isolated.initialize(h.runtime.getSettings());
    expect(isolated.loginSupported).toBe(false);
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  } finally {
    h.cleanup();
  }
});

test('重复释放一项定时任务的唤醒锁时，其他任务继续持锁', () => {
  const power = powerBlocker();
  const wakeLock = createScheduleWakeLock(power);
  try {
    const releaseA = wakeLock.acquire();
    const releaseB = wakeLock.acquire();
    expect(power.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension');
    releaseA();
    releaseA();
    expect(wakeLock.isActive()).toBe(true);
    expect(power.stop).not.toHaveBeenCalled();

    releaseB();
    expect(wakeLock.isActive()).toBe(false);
    expect(power.stop).toHaveBeenCalledExactlyOnceWith(12);
  } finally {
    wakeLock.dispose();
  }
});

test('定时执行入口在重叠、取消和退出时只持一把唤醒锁', async () => {
  const h = createIpcTestHarness();
  const power = powerBlocker();
  const service = new PersonalScheduleService({ dataDir: h.runtime.layout.baseDataDir, wakeLock: createScheduleWakeLock(power) });
  const save = (name: string) => service.saveTask({ name, prompt: '本地任务', permissionMode: 'full', enabled: false, schedule: { kind: 'interval', intervalMinutes: 30 } });
  try {
    const first = Promise.withResolvers<{ summary: string }>();
    const second = Promise.withResolvers<never>();
    const runA = service.runNow(save('任务一').id, () => first.promise);
    const runB = service.runNow(save('任务二').id, () => second.promise);
    expect(power.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension');
    expect(service.getOverview().keepAwakeActive).toBe(true);
    first.resolve({ summary: '完成' });
    expect(await runA).toMatchObject({ status: 'completed' });
    expect(service.getOverview().keepAwakeActive).toBe(true);
    expect(power.stop).not.toHaveBeenCalled();
    second.reject(new Error('已取消'));
    expect(await runB).toMatchObject({ status: 'failed', error: '已取消' });
    expect(service.getOverview().keepAwakeActive).toBe(false);
    expect(power.stop).toHaveBeenCalledExactlyOnceWith(12);

    const last = Promise.withResolvers<{ summary: string }>();
    const runC = service.runNow(save('任务三').id, () => last.promise);
    service.setKeepAwake(false);
    expect(service.getOverview().keepAwakeActive).toBe(false);
    service.setKeepAwake(true);
    expect(service.getOverview().keepAwakeActive).toBe(true);
    service.dispose();
    expect(service.getOverview().keepAwakeActive).toBe(false);
    last.resolve({ summary: '已退出' });
    await runC;
    expect(power.start).toHaveBeenCalledTimes(3);
    expect(power.stop).toHaveBeenCalledTimes(3);
  } finally {
    service.dispose();
    h.cleanup();
  }
});
