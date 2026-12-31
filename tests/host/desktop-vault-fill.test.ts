import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { VaultService } from '../../src/host/vault-service.js';
import { VaultRequestCoordinator } from '../../src/host/vault-requests.js';
import { BridgeProtocolError, DesktopAutomationService, type DesktopAutomationBridgePort } from '../../src/main/desktop-automation-service.js';
import { DEFAULT_DESKTOP_AUTOMATION_SETTINGS } from '../../src/shared/desktop.js';

const ctx = { sessionId: 'main', turnId: 'turn', callId: 'call' };
const hwnd = '0xAB';
const origin = 'app://editor';
const secret = { username: 'demo-user-private', password: 'demo-pass-private' };
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture(failure = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-fill-'));
  const vault = new VaultService(dir, {
    isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => b.toString(),
  });
  const id = vault.save(origin, secret);
  vault.updateEntryMeta(id, { policy: 'autofill' });
  const win = { hwnd, pid: 7221, processName: 'Editor.exe', title: 'Login', isMinimized: false,
    bounds: { x: 0, y: 0, width: 400, height: 300 } };
  const fillSecret = vi.fn(async (input: Parameters<NonNullable<DesktopAutomationBridgePort['fillSecret']>>[0]) => {
    input.check?.();
    if (failure === 'BACKGROUND_UIPI_BLOCKED') input.onUsername?.();
    if (failure) throw new BridgeProtocolError(failure, secret.password);
  });
  const bridge: DesktopAutomationBridgePort = {
    fillSecret, listWindows: async () => [win], dispose: vi.fn(), actWindow: vi.fn(), selfCheck: vi.fn(),
    inspectWindow: async () => ({ hwnd, hasUiaTree: false, nodes: [], windowBounds: win.bounds }),
    captureWindow: async () => ({ hwnd }),
  };
  const desktop = new DesktopAutomationService({
    bridge, settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true, nonUiaFallback: 'prompt' }),
    onVaultRevoked: target => {
      coordinator.cancelByDesktop('vault_unavailable', target);
      if (target) vault.revokePage('desktop:' + target.toLowerCase());
      else vault.revokePagePrefix('desktop:');
    },
  });
  const authorize = () => desktop.authorizeWindow({ ...win, scope: 'session', sessionId: ctx.sessionId });
  expect(authorize().ok).toBe(true);
  const storage = { getSession: () => ({ kind: 'main', id: ctx.sessionId, permissionMode: 'full', workMode: 'chat' }) as never,
    getTurn: () => null };
  const coordinator = new VaultRequestCoordinator({
    desktop, vault, storage, driver: { available: () => true, prompt: vi.fn() },
    browser: vi.fn(), resolveSessionWindowId: () => 'window', emitEvent: vi.fn(), promptOptions: () => ({}),
  });
  const executor = createToolExecutor({ service: { storage }, vault: coordinator, desktopAutomation: desktop.createToolPorts(),
    gate: { getPathPolicy: () => undefined } } as unknown as Parameters<typeof createToolExecutor>[0]);
  const request = () => executor.executeTool('vault_request_credential', { hwnd, action: 'fill' }, ctx) as Promise<{ ref: string }>;
  const fill = (ref: string) => executor.executeTool('desktop_fill_secret',
    { ref, hwnd, usernameNodeId: 'u', passwordNodeId: 'p' }, ctx) as Promise<{ ok: boolean }>;
  cleanup.push(() => {
    coordinator.dispose();
    desktop.dispose();
    vault.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { request, fill, vault, id, coordinator, desktop, win, authorize, fillSecret, bridge, executor };
}

test('主会话绑定真实目标，后台代填一次并暂停等待人工提交', async () => {
  const h = fixture();
  const approval = await h.request();
  expect(approval).toMatchObject({ origin, pageId: 'desktop:0xab', documentId: 'pid:7221', targetId: 'desktop_login_form' });
  const result = await h.fill(approval.ref);
  expect(result).toMatchObject({ ok: true, status: 'filled', submitted: false, handedOver: true, filledUsername: true, filledPassword: true });
  expect(h.fillSecret).toHaveBeenCalledWith(expect.objectContaining(secret));
  expect(h.bridge.actWindow).not.toHaveBeenCalled();
  expect(h.desktop.getStatus()).toMatchObject({ paused: true, pausedReason: 'takeover' });
  expect(h.vault.getSessionSecrets(ctx.sessionId)).toEqual(expect.arrayContaining(Object.values(secret)));
  expect(h.vault.listEntries()[0].recentUsage[0]).toMatchObject({ action: 'fill', outcome: 'success' });
  h.desktop.handback();
  expect(await h.fill(approval.ref)).toMatchObject({ ok: false });
  expect(h.fillSecret).toHaveBeenCalledOnce();
});

test.each(['NON_PASSWORD_CONTROL', 'NO_UIA_TREE', 'BACKGROUND_UIPI_BLOCKED', 'BACKGROUND_UNAVAILABLE',
  'STALE_REVISION', 'unknown', 'nonUia'])('%s 失败交还，不泄露驱动文本', async failure => {
  const h = fixture(failure);
  if (failure === 'nonUia') await h.desktop.inspectWindow(hwnd, ctx.sessionId);
  const result = await h.fill((await h.request()).ref);
  expect(result).toMatchObject({ ok: false, status: 'manual_takeover_required', filledPassword: false,
    filledUsername: failure === 'BACKGROUND_UIPI_BLOCKED', submitted: false, handedOver: true });
  expect(h.desktop.getStatus().pausedReason).toBe('takeover');
  expect(h.vault.listEntries()[0].recentUsage[0].outcome).toBe('failed');
  expect(JSON.stringify(result)).not.toContain(secret.password);
  expect(h.fillSecret).toHaveBeenCalledTimes(failure === 'nonUia' ? 0 : 1);
});

test('拒绝桌面登录、盲请求、密码管理器与句柄复用', async () => {
  const h = fixture();
  expect(await h.coordinator.requestCredential({ hwnd, action: 'login' }, ctx)).toMatchObject({ ok: false });
  expect(await h.coordinator.requestCredential({ origin, action: 'fill' }, ctx)).toMatchObject({ ok: false });
  await expect(h.coordinator.listForOrigin({ origin: 'app://keepass' }, ctx)).rejects.toThrow();
  const { ref } = await h.request();
  expect(await h.coordinator.fillDesktopSecret({ ref, hwnd, passwordNodeId: 'p', action: 'login' as never }, ctx)).toMatchObject({ ok: false });
  h.win.pid++;
  expect(h.authorize().ok).toBe(true);
  expect(await h.fill(ref)).toMatchObject({ ok: false });
  h.win.processName = 'KeePass.exe';
  expect(await h.request()).toMatchObject({ ok: false });
  expect(h.fillSecret).not.toHaveBeenCalled();
});

test.each(['stop', 'revoke'])('%s 清理待决卡片和已签发引用', async mode => {
  const h = fixture();
  const { ref } = await h.request();
  h.vault.save(origin, { username: 'another-user', password: 'another-password' });
  const pending = h.request();
  await vi.waitFor(() => expect(h.coordinator.listPendingRequests(ctx.sessionId)).toHaveLength(1));
  if (mode === 'stop') h.desktop.emergencyStop();
  else h.desktop.revokeWindow(hwnd);
  expect(await pending).toMatchObject({ ok: false, reason: 'vault_unavailable' });
  h.desktop.handback();
  h.authorize();
  expect(await h.fill(ref)).toMatchObject({ ok: false });
  expect(h.fillSecret).not.toHaveBeenCalled();
});

test('写入账号后急停立即中止密码投递，保留 emergency_stop 语义且回执脱敏交还', async () => {
  const h = fixture();
  const { ref } = await h.request();
  h.fillSecret.mockImplementationOnce(async input => {
    input.check?.();
    input.onUsername?.();
    h.desktop.emergencyStop();
    input.check?.();
  });
  const result = await h.fill(ref);
  expect(result).toMatchObject({ ok: false, status: 'manual_takeover_required', filledUsername: true,
    filledPassword: false, submitted: false, handedOver: true });
  expect(JSON.stringify(result)).not.toContain(secret.username);
  expect(JSON.stringify(result)).not.toContain(secret.password);
  expect(h.desktop.getStatus()).toMatchObject({ paused: true, pausedReason: 'emergency_stop' });
  expect(h.vault.getSessionSecrets(ctx.sessionId)).toEqual(expect.arrayContaining(Object.values(secret)));
  expect(h.vault.listEntries()[0].recentUsage[0]).toMatchObject({ action: 'fill', outcome: 'failed' });

  h.desktop.handback();
  h.authorize();
  expect(await h.fill(ref)).toMatchObject({ ok: false });
  expect(h.fillSecret).toHaveBeenCalledOnce();
});

test('写入账号后撤销窗口授权立即中止密码并交还人工，单次引用不可重放', async () => {
  const h = fixture();
  const { ref } = await h.request();
  h.fillSecret.mockImplementationOnce(async input => {
    input.check?.();
    input.onUsername?.();
    h.desktop.revokeWindow(hwnd);
    input.check?.();
  });
  const result = await h.fill(ref);
  expect(result).toMatchObject({ ok: false, status: 'manual_takeover_required',
    filledPassword: false, submitted: false, handedOver: true });
  expect(JSON.stringify(result)).not.toContain(secret.password);
  expect(h.desktop.getStatus()).toMatchObject({ paused: true, pausedReason: 'takeover' });
  expect(h.authorize().ok).toBe(true);
  h.desktop.handback();
  expect(await h.fill(ref)).toMatchObject({ ok: false });
  expect(h.fillSecret).toHaveBeenCalledOnce();
});

test('并发重放同一桌面引用仅消费一次，其余调用即时拒绝', async () => {
  const h = fixture();
  const { ref } = await h.request();
  h.fillSecret.mockImplementationOnce(async input => {
    input.check?.();
    await new Promise(resolve => setTimeout(resolve, 20));
    input.check?.();
  });
  const [a, b] = await Promise.all([h.fill(ref), h.fill(ref)]);
  expect(Number(a.ok) + Number(b.ok)).toBe(1);
  const winner = a.ok ? a : b;
  expect(winner).toMatchObject({ ok: true, submitted: false, handedOver: true });
  expect(h.fillSecret).toHaveBeenCalledOnce();
});

test('真入口拒绝 submitNodeId、盲 origin 与密码管理器，自身与自定义黑名单及适配器泄密全部兜底', async () => {
  const h = fixture();
  const reqTool = (args: object) => h.executor.executeTool('vault_request_credential', args, ctx);
  expect(await reqTool({ hwnd, action: 'fill', submitNodeId: 's' })).toMatchObject({ ok: false });
  expect(await reqTool({ hwnd, action: 'login' })).toMatchObject({ ok: false });
  expect(await reqTool({ origin, action: 'fill' })).toMatchObject({ ok: false });
  // 成对断言：去掉 submitNodeId 的同源请求确实签发引用
  expect(await h.request()).toMatchObject({ ok: true, ref: expect.stringMatching(/^vault_ref_/) });

  h.vault.save('app://1password', { username: 'pm-user-synthetic', password: 'pm-pass-synthetic' });
  const pmList = await h.executor.executeTool('vault_list', { origin: 'app://1password' }, ctx);
  expect(pmList).toMatchObject({ ok: false });
  expect(JSON.stringify(pmList)).not.toContain('pm-user-synthetic');
  expect(h.desktop.isHardBlockedAppOrigin('app://keepassxc')).toBe(true);
  const ownToken = path.basename(process.execPath).toLowerCase().replace(/\.exe$/, '');
  expect(h.desktop.isHardBlockedAppOrigin('app://' + ownToken)).toBe(true);
  expect(h.desktop.isHardBlockedAppOrigin('app://jiushililu')).toBe(true);
  expect(h.desktop.isHardBlockedAppOrigin(origin)).toBe(false);

  const customDesktop = new DesktopAutomationService({
    bridge: h.bridge,
    settingsProvider: () => ({ ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true, customBlockedApps: ['SecretTool.exe'] }),
  });
  expect(customDesktop.isHardBlockedAppOrigin('app://secrettool')).toBe(true);
  expect(customDesktop.isHardBlockedAppOrigin(origin)).toBe(false);
  customDesktop.dispose();

  const { ref } = await h.request();
  vi.spyOn(h.desktop, 'fillVaultSecret').mockRejectedValueOnce(
    new Error(`driver echoed ${secret.username} ${secret.password}`));
  const failed = await h.fill(ref);
  expect(failed).toMatchObject({ ok: false, status: 'manual_takeover_required',
    submitted: false, handedOver: true, filledPassword: false });
  expect(JSON.stringify(failed)).not.toContain(secret.username);
  expect(JSON.stringify(failed)).not.toContain(secret.password);
  expect(h.vault.listEntries()[0].recentUsage[0]).toMatchObject({ action: 'fill', outcome: 'failed' });
});
