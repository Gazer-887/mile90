import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { VaultService } from '../../src/host/vault-service.js';
import { VaultRequestCoordinator } from '../../src/host/vault-requests.js';
import type { VaultPromptDriver } from '../../src/host/vault-prompt.js';
import { vaultLayoutScopeForCommand } from '../../src/shared/workbench-window.js';

const origin = 'https://demo.invalid';
const secret = { username: 'long-secret-user', password: 'private-password' };
const scope = { origin, sessionId: 's', pageId: 'p', documentId: 'd', windowId: 'main', action: 'login' as const, targetId: 'login_form' };
const context = { sessionId: 's', turnId: 't', callId: 'c' };
const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanup.splice(0)) fn();
});
function safe(data: unknown) {
  expect(JSON.stringify(data)).not.toMatch(/vault_ref_|long-secret-user|private-password/);
}
function setup(prompt: VaultPromptDriver['prompt'] = async () => ({ status: 'cancelled' }),
  options?: { windowId?: string; clock?: () => number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-request-'));
  const map = new Map<string, string>();
  const vault = new VaultService(dir, { isEncryptionAvailable: () => true,
    encryptString: value => { const id = randomUUID(); map.set(id, value); return Buffer.from(id); },
    decryptString: bytes => map.get(bytes.toString())! });
  const events: unknown[] = [];
  const page = { pageId: 'p', url: origin, takenOver: false, active: true };
  const temp = { ...page, pageId: 'tmp', ephemeral: true };
  const browser = {
    getPage: (id: string) => id === 'tmp' ? temp : page, getActivePage: () => page,
    getPageDocumentId: () => 'd', getPageSessionId: () => 's',
    createEphemeralPage: vi.fn(async () => temp), markVaultHandover: vi.fn(),
    fillVaultCredential: vi.fn(async (_input: unknown) => ({ ok: true, handedOver: true })),
  };
  const windowId = options?.windowId ?? 'main';
  const promptOptionCalls: unknown[][] = [];
  const create = () => new VaultRequestCoordinator({ vault, driver: { prompt }, promptOptions: (...args: unknown[]) => {
    promptOptionCalls.push(args);
    return {};
  },
    browser: () => browser as never,
    storage: { getSession: () => ({ kind: 'main' }) as never }, resolveSessionWindowId: () => windowId,
    ...(options?.clock ? { clock: options.clock } : {}),
    emitEvent: e => events.push(e) });
  const c = create();
  cleanup.push(() => {
    c.dispose(); vault.dispose();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    safe(events);
  });
  const run = (signal?: AbortSignal) => c.requestCredential({ action: 'login' }, { ...context, signal });
  const pending = () => c.listPendingRequests('s');
  const respond = async (mode: 'add' | 'cancel' | 'select', entryId = '') => {
    const base = { requestId: pending()[0].id, sessionId: 's' };
    const result = await c.respondRequest(mode === 'select' ? { ...base, mode, entryId } : { ...base, mode }, windowId);
    safe(result);
    return result;
  };
  return { c, vault, page, browser, events, create, run, respond, pending, promptOptionCalls };
}

test('选择签发一次性引用，拒绝跨窗、跨会话、重启旧卡及手动账号', async () => {
  const h = setup();
  const id = h.vault.save(origin, secret);
  const result = h.run();
  await Promise.resolve();
  const input = { requestId: h.pending()[0].id, sessionId: 's', mode: 'cancel' as const };
  await expect(h.c.respondRequest(input, 'other')).rejects.toThrow();
  await expect(h.c.respondRequest({ ...input, sessionId: 'other' }, 'main')).rejects.toThrow();
  const fresh = h.create();
  await expect(fresh.respondRequest(input, 'main')).rejects.toThrow();
  fresh.dispose();
  expect(await h.respond('select', randomUUID())).toMatchObject({ settled: false });
  expect(await h.respond('select', id)).toMatchObject({ settled: true, saved: true });
  const { ref } = await result as { ref: string };
  expect(ref).toMatch(/^vault_ref_/);
  const sink = vi.fn();
  h.vault.consume(ref, scope, sink);
  expect(sink).toHaveBeenCalledOnce();
  expect(() => h.vault.consume(ref, scope, sink)).toThrow();
  h.vault.updateEntryMeta(id, { policy: 'manual_only' });
  expect(() => h.vault.approve(h.vault.request(scope), id)).toThrow();
});

test.each([true, false])('原生录入取消后重试，记住=%s', async remember => {
  let count = 0;
  const h = setup(async () => ++count === 1 ? { status: 'cancelled' } :
    { status: 'submitted', ...secret, origin, remember });
  const run = h.run();
  await Promise.resolve();
  const add = h.respond('add');
  expect(await h.respond('add')).toEqual({ status: 'busy', settled: false });
  expect(await add).toEqual({ status: 'cancelled', settled: false });
  expect(await h.respond('add')).toMatchObject({ status: 'approved', saved: remember, temporary: !remember });
  const { ref } = await run as { ref: string };
  expect(h.vault.listEntries()).toHaveLength(remember ? 1 : 0);
  const sink = vi.fn();
  h.vault.consume(ref, scope, sink);
  expect(sink).toHaveBeenCalledOnce();
});

test.each(['session', 'window', 'page', 'abort', 'timeout', 'cancel', 'close', 'switch'])('单次结案 %s', async kind => {
  vi.useFakeTimers();
  const h = setup();
  const controller = new AbortController();
  const result = h.run(controller.signal);
  await Promise.resolve();
  expect(h.pending()).toHaveLength(1);
  if (kind === 'session') h.vault.revokeSession('s');
  if (kind === 'window') h.c.cancelByWindow('main', 'window_closed');
  if (kind === 'switch') h.c.cancelBySession('s', 'window_changed');
  if (kind === 'page') h.c.cancelByPage('p', 'page_navigated');
  if (kind === 'close') h.c.cancelByPage('p', 'page_closed');
  if (kind === 'abort') controller.abort();
  if (kind === 'timeout') vi.advanceTimersByTime(120000);
  if (kind === 'cancel') await h.respond('cancel');
  expect(h.pending()).toHaveLength(0);
  h.c.cancelAll('denied');
  expect(await result).toMatchObject({ ok: false, status: kind === 'timeout' ? 'expired' :
    ['cancel', 'abort'].includes(kind) ? 'cancelled' : 'denied' });
  expect(h.events).toMatchObject([{ type: 'vault.requested' }, { type: 'vault.resolved' }]);
});

test('并发串行，前一请求不消耗下一张卡的有效期', async () => {
  const h = setup();
  const first = h.run(), second = h.run();
  await Promise.resolve();
  expect(h.pending()).toHaveLength(1);
  const id = h.pending()[0].id;
  await h.respond('cancel');
  await first;
  await vi.waitFor(() => expect(h.pending()).toHaveLength(1));
  expect(h.pending()[0].id).not.toBe(id);
  await h.respond('cancel');
  await second;
});

test.each(['navigation', 'close', 'revoke', 'takeover', 'switch'])('原生窗返回时已失效，销毁迟到引用 %s', async kind => {
  const h = setup();
  const ref = h.vault.approveTemporary(h.vault.request(scope), secret);
  vi.spyOn(h.vault, 'captureTemporaryViaPrompt').mockImplementation(async () => {
    if (kind === 'navigation') h.page.url = 'https://other.invalid';
    if (kind === 'takeover') h.page.takenOver = true;
    if (kind === 'close') h.c.cancelByWindow('main', 'window_closed');
    if (kind === 'revoke') h.vault.revokeSession('s');
    if (kind === 'switch') h.c.cancelBySession('s', 'window_changed');
    return { status: 'approved', ref };
  });
  const result = h.run();
  await Promise.resolve();
  expect(await h.respond('add')).toEqual({ status: 'failed', settled: true });
  expect(await result).toMatchObject({ ok: false });
  expect(() => h.vault.consume(ref, scope, vi.fn())).toThrow();
});

test('录入等待超时结案并销毁迟到引用', async () => {
  vi.useFakeTimers();
  const h = setup();
  let late = '';
  vi.spyOn(h.vault, 'captureTemporaryViaPrompt').mockImplementation((_driver, _scope, opts) =>
    new Promise<{ status: 'approved'; ref: string }>(resolve => {
      opts?.signal?.addEventListener('abort', () => {
        late = h.vault.approveTemporary(h.vault.request(scope), secret);
        resolve({ status: 'approved', ref: late });
      }, { once: true });
    }));
  const result = h.run();
  await Promise.resolve();
  const add = h.respond('add');
  await vi.advanceTimersByTimeAsync(120000);
  expect(await add).toEqual({ status: 'timeout', settled: true });
  expect(await result).toMatchObject({ ok: false, status: 'expired', reason: 'timeout' });
  expect(late).toMatch(/^vault_ref_/);
  expect(() => h.vault.consume(late, scope, vi.fn())).toThrow();
});

test('单条过期不误杀同会话后续排队', async () => {
  vi.useFakeTimers();
  // 协调器时钟落后于凭证库的真实定时器：旧实现会因 expired(p) 为假误按会话失效杀掉整条队列。
  const h = setup(undefined, { clock: () => 0 });
  const first = h.run(), second = h.run();
  await Promise.resolve();
  expect(h.pending()).toHaveLength(1);
  const firstId = h.pending()[0].id;
  await vi.advanceTimersByTimeAsync(120000);
  expect(await first).toMatchObject({ ok: false, status: 'expired', reason: 'timeout' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(h.pending()).toHaveLength(1);
  expect(h.pending()[0].id).not.toBe(firstId);
  expect(await h.respond('cancel')).toEqual({ status: 'cancelled', settled: true });
  expect(await second).toMatchObject({ ok: false, status: 'cancelled' });
});

test('单条策略撤销只结案当前请求，不误杀后续排队', async () => {
  const h = setup();
  const id = h.vault.save(origin, secret);
  const first = h.run(), second = h.run();
  await Promise.resolve();
  expect(h.pending()).toHaveLength(1);
  const firstId = h.pending()[0].id;
  h.vault.updateEntryMeta(id, { policy: 'manual_only' });
  expect(await first).toMatchObject({ ok: false, status: 'denied', reason: 'denied' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(h.pending()).toHaveLength(1);
  expect(h.pending()[0].id).not.toBe(firstId);
  expect(h.pending()[0].accounts).toEqual([]);
  expect(await h.respond('cancel')).toEqual({ status: 'cancelled', settled: true });
  expect(await second).toMatchObject({ ok: false, status: 'cancelled' });
});

test('免卡直发失败清理悬挂请求引用', async () => {
  const h = setup();
  const id = h.vault.save(origin, secret);
  h.vault.updateEntryMeta(id, { policy: 'autofill' });
  const originalRequest = h.vault.request.bind(h.vault);
  let requestRef = '';
  const requestSpy = vi.spyOn(h.vault, 'request').mockImplementationOnce(scopeArg => {
    requestRef = originalRequest(scopeArg);
    return requestRef;
  });
  const approveSpy = vi.spyOn(h.vault, 'approve').mockImplementationOnce(() => {
    throw new Error('approve failed');
  });
  const result = await h.c.requestCredential({ action: 'fill' }, context);
  expect(result).toMatchObject({ ok: false, status: 'denied', reason: 'vault_unavailable' });
  expect(requestRef).toMatch(/^request_/);
  expect(() => h.vault.approve(requestRef, id)).toThrow();
  requestSpy.mockRestore();
  approveSpy.mockRestore();
});

test('选择账号时底层授权抛错会结案，不留下无法重试的死卡', async () => {
  const h = setup();
  const id = h.vault.save(origin, secret);
  const run = h.run();
  await Promise.resolve();
  const deny = vi.spyOn(h.vault, 'deny');
  vi.spyOn(h.vault, 'approve').mockImplementationOnce(() => {
    throw new Error('index unavailable');
  });
  expect(await h.respond('select', id)).toEqual({ status: 'failed', settled: true });
  expect(await run).toMatchObject({ ok: false, status: 'failed', reason: 'vault_unavailable' });
  expect(h.pending()).toHaveLength(0);
  expect(deny).toHaveBeenCalled();
  expect(h.events).toMatchObject([{ type: 'vault.requested' }, { type: 'vault.resolved', payload: {
    status: 'failed', reason: 'vault_unavailable',
  } }]);
});

test('独立窗口请求把窗口身份传给原生录入窗选项', async () => {
  const h = setup(async () => ({ status: 'cancelled' }), { windowId: 'win_detached' });
  const run = h.run();
  await Promise.resolve();
  expect(h.pending()[0].windowId).toBe('win_detached');
  expect(await h.respond('add')).toEqual({ status: 'cancelled', settled: false });
  expect(h.promptOptionCalls).toContainEqual(['win_detached']);
  expect(await h.respond('cancel')).toEqual({ status: 'cancelled', settled: true });
  expect(await run).toMatchObject({ ok: false, status: 'cancelled' });
});

test('排队取消立即返回，后续请求仍需等待，撤销不复活队列', async () => {
  const h = setup();
  const controller = new AbortController();
  const first = h.run(), middle = h.run(controller.signal), last = h.run();
  controller.abort();
  expect(await middle).toMatchObject({ reason: 'aborted' });
  expect(h.pending()).toHaveLength(1);
  h.vault.revokeSession('s');
  expect(await first).toMatchObject({ reason: 'session_invalidated' });
  expect(await last).toMatchObject({ reason: 'session_invalidated' });
  expect(h.events).toHaveLength(2);
});

test('只有实际换窗的布局命令才撤销凭证请求', () => {
  const main = { windowId: 'main', role: 'main' as const };
  const detached = { windowId: 'win_a', role: 'detached' as const };
  const detach = { type: 'detach-conversation' as const, sessionId: 's', bounds: null };
  const reattach = { type: 'reattach' as const, windowId: 'win_a' };
  const closeOnly = { type: 'reattach' as const, windowId: 'win_a', closeOnly: true as const };
  expect(vaultLayoutScopeForCommand(detach, main, false)).toEqual({ target: 'session', id: 's' });
  expect(vaultLayoutScopeForCommand(detach, main, true)).toBeNull();
  expect(vaultLayoutScopeForCommand(reattach, main, false)).toBeNull();
  expect(vaultLayoutScopeForCommand(closeOnly, main, false)).toBeNull();
  expect(vaultLayoutScopeForCommand(reattach, detached, false)).toEqual({ target: 'window', id: 'win_a' });
  expect(vaultLayoutScopeForCommand(closeOnly, detached, false)).toEqual({ target: 'window', id: 'win_a' });
});

const quick = { pageId: 'p', documentId: 'd', action: 'fill' as const };
test('同源账号快捷填入与模型核销，禁止升级动作、跨窗及旧文档', async () => {
  const { c, vault, browser } = setup();
  const entryId = vault.save(origin, secret);
  const manual = vault.save(origin, { ...secret, username: 'manual' });
  vault.updateEntryMeta(manual, { policy: 'manual_only' });
  expect(() => c.listForPage('p', 'wrong')).toThrow();
  const list = c.listForPage('p', 'main');
  safe(list);
  expect(list.accounts.map(a => a.id)).toEqual([entryId]);
  const select = { ...quick, mode: 'select' as const, entryId };
  expect((await c.quickFill({ ...select, documentId: 'old' }, 'main')).ok).toBe(false);
  const grant = () => vault.approve(vault.request({ ...scope, action: 'fill' }), entryId);
  expect(await c.fillSecret({ ref: grant(), action: 'login' }, context)).toMatchObject({ ok: false });
  expect(browser.fillVaultCredential).not.toHaveBeenCalled();
  for (const result of [await c.fillSecret({ ref: grant(), action: 'fill' }, context), await c.quickFill(select, 'main')]) {
    safe(result);
    expect(result).toMatchObject({ ok: true, pageId: 'p' });
  }
  expect(browser.fillVaultCredential).toHaveBeenCalledTimes(2);
  expect(await c.quickFill({ ...quick, mode: 'replace', entryId }, 'main')).toMatchObject({ ok: false });
  vault.consume(grant(), { ...scope, action: 'fill' }, value => { expect(value).toEqual(secret); });
});

test('未保存时只写临时页，无法重开表单则交还人工', async () => {
  const { c, browser, page } = setup(async () => ({ status: 'submitted', origin, ...secret, remember: false }));
  const original = { ...page };
  const add = () => c.quickFill({ ...quick, mode: 'add' }, 'main');
  const result = await add();
  safe(result);
  expect(result).toMatchObject({ ok: true, temporaryTab: true, pageId: 'tmp' });
  browser.fillVaultCredential.mockResolvedValueOnce({ ok: false, handedOver: false });
  expect(await add()).toMatchObject({ ok: false, status: 'manual_reentry_required', originalPageId: 'p' });
  expect(browser.markVaultHandover).toHaveBeenCalledWith('tmp', 'reentry');
  for (const [input] of browser.fillVaultCredential.mock.calls) expect(input).toMatchObject({ pageId: 'tmp', secret });
  expect(page).toEqual(original);
});

test('临时页签已关闭时交还标记抛错仍返回人工重进结果', async () => {
  const { c, browser } = setup(async () => ({ status: 'submitted', origin, ...secret, remember: false }));
  browser.markVaultHandover.mockImplementation(() => { throw new Error('browser_no_page'); });
  browser.fillVaultCredential.mockResolvedValueOnce({ ok: false, handedOver: false });
  const result = await c.quickFill({ ...quick, mode: 'add' }, 'main');
  safe(result);
  expect(result).toMatchObject({ ok: false, status: 'manual_reentry_required', pageId: 'tmp', temporaryTab: true });
});

test('最近使用记录写入失败不翻转已完成并交还的代填结果', async () => {
  const { c, vault, browser } = setup();
  const entryId = vault.save(origin, secret);
  const usage = vi.spyOn(vault, 'recordUsage').mockImplementation(() => { throw new Error('index broken'); });
  const result = await c.quickFill({ ...quick, mode: 'select', entryId }, 'main');
  safe(result);
  expect(result).toMatchObject({ ok: true, pageId: 'p' });
  expect(usage).toHaveBeenCalledWith(entryId, 'fill', 'success');
  expect(browser.fillVaultCredential).toHaveBeenCalledTimes(1);
});

test('快捷填入拒绝跨窗、跨来源、手动策略、旧文档与已接管页签', async () => {
  const { c, vault, browser, page } = setup();
  const entryId = vault.save(origin, secret);
  const manual = vault.save(origin, { ...secret, username: 'manual2' });
  vault.updateEntryMeta(manual, { policy: 'manual_only' });
  const other = vault.save('https://other.invalid', secret);
  const select = { ...quick, mode: 'select' as const, entryId };
  expect(await c.quickFill(select, 'other-window')).toMatchObject({ ok: false });
  expect(await c.quickFill({ ...select, entryId: manual }, 'main')).toMatchObject({ ok: false });
  expect(await c.quickFill({ ...select, entryId: other }, 'main')).toMatchObject({ ok: false });
  expect(await c.quickFill({ ...select, documentId: 'old' }, 'main')).toMatchObject({ ok: false });
  page.takenOver = true;
  expect(await c.quickFill(select, 'main')).toMatchObject({ ok: false });
  expect(() => c.listForPage('p', 'main')).toThrow();
  expect(browser.fillVaultCredential).not.toHaveBeenCalled();
});
