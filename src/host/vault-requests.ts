import { buildDesktopAppOrigin, isCanonicalDesktopAppOrigin } from '../shared/vault.js';
import { randomUUID } from 'node:crypto';
import type { BrowserPageSummary } from '../shared/browser.js';
import type { DesktopVaultFillResult, VaultQuickFillInput, VaultQuickFillListResult, VaultQuickFillResult } from '../shared/vault.js';
import type { BrowserPort } from '../core/browser-port.js';
import { approvalMismatch, validationError } from '../core/errors.js';
import type { AppendRunEventInput, StoragePort } from '../core/ports.js';
import { desktopFill, parseExactHttpsOrigin, type VaultContext, type VaultToolPorts } from '../core/tools/vault-tools.js';
import type { JsonValue } from '../shared/contracts.js';
import type { VaultCredentialRequest, VaultCredentialResolution, VaultRequestResolutionReason as Reason,
  RespondVaultRequestInput, RespondVaultRequestResult } from '../shared/vault.js';
import type { VaultPromptDriver, VaultPromptOptions } from './vault-prompt.js';
import type { VaultService, VaultScope } from './vault-service.js';

type Fill = Parameters<VaultToolPorts['fillSecret']>[0];
type FillOptions = Parameters<NonNullable<BrowserPort['fillVaultCredential']>>[0];
type Input = Parameters<VaultToolPorts['requestCredential']>[0];
type Event = Omit<AppendRunEventInput<'vault.requested' | 'vault.resolved'>, 'id' | 'createdAt'>;
interface Options {
  desktop?: {
    isEnabled(): boolean;
    isHardBlockedAppOrigin(origin: string): boolean;
    resolveVaultTarget(hwnd: string, sessionId: string): Promise<{
      hwnd: string; pid: number; processName: string; title: string; origin: string;
    }>;
    fillVaultSecret(input: {
      hwnd: string; sessionId: string; expectedPid: number; expectedOrigin: string;
      usernameNodeId?: string; passwordNodeId?: string; secret: { username: string; password: string };
      isStillAuthorized: () => boolean;
    }): Promise<DesktopVaultFillResult>;
  };
  vault: VaultService;
  driver: VaultPromptDriver;
  browser: () => BrowserPort;
  storage: Pick<StoragePort, 'getSession'>;
  emitEvent: (event: Event) => void;
  resolveSessionWindowId: (sessionId: string) => string;
  promptOptions: (windowId?: string) => VaultPromptOptions;
  clock?: () => number;
  ttlMs?: number;
}
interface Pending {
  request: VaultCredentialRequest;
  scope: VaultScope;
  ref: string;
  responding: boolean;
  promptAbort: AbortController;
  cleanup: () => void;
  resolve: (result: JsonValue) => void;
}
const denied = (reason: string): JsonValue => ({ ok: false, status: 'denied', reason });
const aborted = (): JsonValue => ({ ok: false, status: 'cancelled', reason: 'aborted' });
function pageOrigin(url: string) {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed?.protocol !== 'https:') throw validationError('需要 HTTPS 页签');
  return parsed.origin;
}

export class VaultRequestCoordinator implements VaultToolPorts {
  private pending = new Map<string, Pending>();
  private refToRequestId = new Map<string, string>();
  private sessionQueues = new Map<string, Promise<void>>();
  private queued = new Map<VaultScope, (reason: Reason) => void>();
  private clock: () => number;
  private unsubscribe: () => void;

  constructor(private options: Options) {
    this.clock = options.clock ?? Date.now;
    this.unsubscribe = options.vault.onRequestRevoked((ref, _scope, cause) => {
      const id = this.refToRequestId.get(ref);
      const p = id && this.pending.get(id);
      if (!p) return;
      if (cause === 'expired') this.cancel(p, 'timeout');
      else if (cause === 'session') this.cancelBySession(p.scope.sessionId, 'session_invalidated');
      else if (cause === 'window') this.cancelByWindow(p.scope.windowId, 'window_changed');
      else if (cause === 'page') this.cancelByPage(p.scope.pageId, 'page_navigated');
      else if (cause === 'all') this.cancelAll('vault_unavailable');
      else this.cancel(p, 'denied');
    });
  }

  dispose() {
    this.unsubscribe();
    this.cancelAll('vault_unavailable');
  }

  isAvailable() {
    return this.options.vault.getStatus(this.options.driver).available;
  }

  private accounts(origin: string) {
    return this.options.vault.listEntries().filter(e => e.origin === origin)
      .map(({ id, alias, maskedAccount, policy }) => ({ id, alias, maskedAccount, policy }));
  }

  private async desktopScope(input: { hwnd: string; origin?: string; targetId?: string }, sessionId: string): Promise<VaultScope> {
    const desktop = this.options.desktop;
    if (!desktop?.isEnabled()) throw validationError('桌面操作不可用');
    const windowId = this.options.resolveSessionWindowId(sessionId);
    const win = await desktop.resolveVaultTarget(input.hwnd, sessionId);
    let origin: string;
    try { origin = buildDesktopAppOrigin(win.processName); }
    catch { throw validationError('来源与窗口不符'); }
    if (desktop.isHardBlockedAppOrigin(origin) || (input.origin !== undefined && input.origin !== origin))
      throw validationError('来源与窗口不符');
    return { sessionId, windowId, origin, pageId: 'desktop:' + win.hwnd.toLowerCase(), documentId: 'pid:' + win.pid,
      targetId: input.targetId ?? 'desktop_login_form', action: 'fill' };
  }

  async listForOrigin(input: { origin?: string; pageId?: string; hwnd?: string }, context: { sessionId: string }): Promise<JsonValue> {
    const { pageId } = input;
    if (input.hwnd || input.origin?.startsWith('app://')) {
      const desktop = this.options.desktop;
      if (!context.sessionId || pageId || !desktop?.isEnabled()) throw validationError('桌面操作不可用');
      const origin = input.hwnd ? (await this.desktopScope({ ...input, hwnd: input.hwnd }, context.sessionId)).origin : input.origin!;
      if (!isCanonicalDesktopAppOrigin(origin) || desktop.isHardBlockedAppOrigin(origin)) throw validationError('应用不可用');
      const accounts = this.accounts(origin);
      return { ok: true, origin, accounts, count: accounts.length };
    }
    const page = pageId && this.options.browser().getPage(pageId);
    if (!context.sessionId || (pageId && !page) || (!page && !input.origin)) throw validationError('请指定来源或页签');
    const origin = page ? pageOrigin(page.url) : parseExactHttpsOrigin(input.origin!);
    if (input.origin !== undefined && input.origin !== origin) throw validationError('来源与页签不符');
    const accounts = this.accounts(origin);
    return { ok: true, origin, ...(pageId ? { pageId } : {}), accounts, count: accounts.length,
      selectableCount: accounts.filter(a => a.policy !== 'manual_only').length,
      promptAvailable: this.options.vault.getStatus(this.options.driver).promptAvailable };
  }

  private livePage(pageId: string, windowId: string, action: VaultScope['action'], targetId = 'login_form') {
    const browser = this.options.browser();
    const page = browser.getPage(pageId);
    const sessionId = browser.getPageSessionId?.(pageId);
    const documentId = browser.getPageDocumentId?.(pageId);
    if (!windowId || !sessionId || !documentId || !page?.active || page.loading || page.error || page.takenOver ||
        page.pageId !== pageId || !this.isAvailable()) throw validationError('当前页签不可用');
    const scope = { pageId, sessionId, documentId, origin: pageOrigin(page.url), windowId, action, targetId };
    if (this.invalid(scope)) throw approvalMismatch('页签归属已变化');
    return { page, scope, browser };
  }

  listForPage(pageId: string, windowId: string): VaultQuickFillListResult {
    const { scope: { origin, documentId }, page } = this.livePage(pageId, windowId, 'fill');
    return { pageId, origin, documentId, ephemeral: !!page.ephemeral,
      accounts: this.accounts(origin).filter(a => a.policy !== 'manual_only'),
      promptAvailable: this.options.vault.getStatus(this.options.driver).promptAvailable };
  }

  async quickFill(input: VaultQuickFillInput, windowId: string): Promise<VaultQuickFillResult> {
    const { vault, driver, promptOptions } = this.options;
    const failed = { ok: false, status: 'failed' };
    try {
      const { page, scope, browser } = this.livePage(input.pageId, windowId, input.mode === 'replace' ? 'fill' : input.action);
      if (scope.documentId !== input.documentId) return failed;
      if (input.mode !== 'add' && !this.accounts(scope.origin).some(a =>
        a.id === input.entryId && a.policy !== 'manual_only')) return failed;
      if (input.mode === 'replace') {
        const { status } = await vault.replaceViaPrompt(driver, input.entryId, promptOptions(windowId));
        return { ok: status === 'saved', status };
      }
      let ref: string;
      if (input.mode === 'select') ref = vault.approve(vault.request(scope), input.entryId);
      else {
        const reply = await vault.captureTemporaryViaPrompt(driver, scope, promptOptions(windowId));
        if (reply.status !== 'approved') return { ok: false, status: reply.status };
        ref = reply.ref;
      }
      return await vault.consumeAsync(ref, scope, (secret, meta) =>
        this.executeFillOnBrowser(browser, page, scope, secret, meta));
    } catch { return failed; }
  }

  async fillDesktopSecret(raw: Parameters<NonNullable<VaultToolPorts['fillDesktopSecret']>>[0], context: VaultContext): Promise<JsonValue> {
    const parsed = desktopFill.safeParse(raw);
    const { desktop, vault } = this.options;
    if (!parsed.success || !desktop || context.signal?.aborted) return denied('denied');
    try {
      const input = parsed.data;
      const scope = await this.desktopScope(input, context.sessionId);
      const isStillAuthorized = () => !context.signal?.aborted && !this.invalid(scope);
      if (!isStillAuthorized()) return denied('denied');
      return await vault.consumeAsync(input.ref, scope, async (secret, meta) => {
        let ok = false;
        try {
          let result: DesktopVaultFillResult;
          try {
            result = await desktop.fillVaultSecret({ hwnd: input.hwnd, sessionId: scope.sessionId,
              expectedPid: Number(scope.documentId.slice(4)), expectedOrigin: scope.origin,
              usernameNodeId: input.usernameNodeId, passwordNodeId: input.passwordNodeId, secret, isStillAuthorized });
          } catch {
            result = { ok: false, status: 'manual_takeover_required', filledUsername: false, filledPassword: false,
              submitted: false, handedOver: true, hwnd: input.hwnd, origin: scope.origin, reason: 'DRIVER_ERROR' };
          }
          ok = result.ok === true;
          return { ...result, submitted: false as const, handedOver: true };
        } finally {
          if (meta.entryId) {
            try { vault.recordUsage(meta.entryId, 'fill', ok ? 'success' : 'failed'); }
            catch { /* 记录失败不能重放代填 */ }
          }
        }
      });
    } catch { return denied('denied'); }
  }

  async fillSecret(input: Fill, context: VaultContext): Promise<JsonValue> {
    if (context.signal?.aborted) return aborted();
    try {
      const pageId = input.pageId ?? this.options.browser().getActivePage()?.pageId;
      if (!pageId) return denied('page_closed');
      const { page, scope, browser } = this.livePage(pageId, this.options.resolveSessionWindowId(context.sessionId),
        input.action, input.targetId);
      if (scope.sessionId !== context.sessionId || (input.documentId && scope.documentId !== input.documentId))
        return denied('page_navigated');
      return await this.options.vault.consumeAsync(input.ref, scope, (secret, meta) =>
        this.executeFillOnBrowser(browser, page, scope, secret, meta, {
          username: input.usernameTarget, password: input.passwordTarget, submit: input.submitTarget,
        }, context.signal));
    } catch { return denied('denied'); }
  }

  private async executeFillOnBrowser(browser: BrowserPort, page: BrowserPageSummary, scope: VaultScope,
    secret: FillOptions['secret'], meta: { temporary: boolean; entryId?: string },
    targets?: FillOptions['targets'], signal?: AbortSignal) {
    let dest = page;
    let ok = false;
    const reentry = () => {
      if (dest !== page) {
        try { browser.markVaultHandover?.(dest.pageId, 'reentry'); } catch { /* 临时页签已关闭不影响交还结果 */ }
      }
      return { ok: false, status: 'manual_reentry_required', temporaryTab: dest !== page,
        ...(dest !== page ? { pageId: dest.pageId } : {}), originalPageId: page.pageId, reason: 'cannot_reopen_safely' };
    };
    try {
      const current = this.livePage(page.pageId, scope.windowId, scope.action);
      if (current.scope.sessionId !== scope.sessionId || current.scope.documentId !== scope.documentId ||
          current.scope.origin !== scope.origin || !browser.fillVaultCredential) throw validationError('目标已变化');
      if (meta.temporary) {
        if (!browser.createEphemeralPage) return reentry();
        const temp = await browser.createEphemeralPage({ paneId: page.paneId, sessionId: scope.sessionId, url: page.url });
        if (temp.pageId === page.pageId || !temp.ephemeral) return reentry();
        dest = temp;
      }
      const { scope: live } = this.livePage(dest.pageId, scope.windowId, scope.action);
      if (signal?.aborted || live.sessionId !== scope.sessionId || live.origin !== scope.origin || this.invalid(scope))
        throw validationError('授权已失效');
      const result = await browser.fillVaultCredential({ pageId: dest.pageId, expectedOrigin: scope.origin,
        isStillAuthorized: () => !signal?.aborted && !this.invalid(scope) &&
          browser.getPageSessionId?.(dest.pageId) === scope.sessionId,
        expectedDocumentId: live.documentId, action: scope.action, secret, targets: meta.temporary ? undefined : targets });
      ok = result.ok;
      if (meta.temporary && !ok && !result.handedOver) return reentry();
      return { ...result, status: result.outcome ?? (ok ? 'filled' : 'failed'), pageId: dest.pageId,
        originalPageId: page.pageId, temporaryTab: meta.temporary };
    } catch {
      if (meta.temporary) return reentry();
      return { ok: false, status: 'failed' };
    } finally {
      if (meta.entryId) {
        try { this.options.vault.recordUsage(meta.entryId, scope.action, ok ? 'success' : 'failed'); }
        catch { /* 最近使用记录写入失败不能翻转已经发生的填写结果 */ }
      }
    }
  }

  listPendingRequests(sessionId: string) {
    return [...this.pending.values()].filter(p => p.scope.sessionId === sessionId).map(p => p.request);
  }

  private invalid(scope: VaultScope): Reason | undefined {
    try {
      const session = this.options.storage.getSession(scope.sessionId);
      if (!session || session.archivedAt || session.deletedAt || session.kind !== 'main') return 'session_invalidated';
      if (this.options.resolveSessionWindowId(scope.sessionId) !== scope.windowId) return 'window_changed';
      if (scope.pageId.startsWith('desktop:')) {
        return this.options.desktop?.isEnabled() && isCanonicalDesktopAppOrigin(scope.origin) &&
          !this.options.desktop.isHardBlockedAppOrigin(scope.origin) && scope.action === 'fill' ? undefined : 'denied';
      }
      const browser = this.options.browser();
      const page = browser.getPage(scope.pageId);
      if (!page) return 'page_closed';
      if (page.takenOver || pageOrigin(page.url) !== scope.origin ||
        (browser.getPageDocumentId && browser.getPageDocumentId(scope.pageId) !== scope.documentId)) return 'page_navigated';
    } catch { return 'denied'; }
  }

  async requestCredential(input: Input, context: VaultContext): Promise<JsonValue> {
    const { sessionId, signal } = context;
    if (signal?.aborted) return aborted();
    try {
      let scope: VaultScope;
      if (input.hwnd || input.origin?.startsWith('app://')) {
        if (!input.hwnd || input.pageId || input.action !== 'fill' || 'submitNodeId' in input) return denied('denied');
        scope = await this.desktopScope({ ...input, hwnd: input.hwnd }, sessionId);
        if (signal?.aborted) return aborted();
        if (input.documentId && scope.documentId !== input.documentId) return denied('denied');
      } else {
        const browser = this.options.browser();
        const page = input.pageId ? browser.getPage(input.pageId) : browser.getActivePage();
        if (!page) return denied('page_closed');
        if (page.takenOver) return denied('taken_over');
        const origin = pageOrigin(page.url);
        const pageId = page.pageId;
        const documentId = browser.getPageDocumentId ? browser.getPageDocumentId(pageId) : 'doc_' + pageId;
        if (!documentId || (input.origin && input.origin !== origin) ||
          (input.documentId && input.documentId !== documentId)) return denied('page_navigated');
        scope = { sessionId, pageId, documentId, origin, action: input.action,
          windowId: this.options.resolveSessionWindowId(sessionId), targetId: input.targetId ?? 'login_form' };
      }
      // 排队前固定页面身份，轮到时再验并启动有效期。
      const previous = this.sessionQueues.get(sessionId);
      const result = new Promise<JsonValue>(resolve => {
        const abort = () => cancel('aborted');
        const cancel = (reason: Reason) => {
          this.queued.delete(scope);
          signal?.removeEventListener('abort', abort);
          resolve(reason === 'aborted' ? aborted() : denied(reason));
        };
        this.queued.set(scope, cancel);
        signal?.addEventListener('abort', abort, { once: true });
        void (previous ?? Promise.resolve()).then(() => {
          if (!this.queued.delete(scope)) return;
          signal?.removeEventListener('abort', abort);
          try { resolve(this.start(scope, context)); }
          catch { resolve(denied('vault_unavailable')); }
        });
      });
      // 中间排队者取消时，后续请求仍须等当前卡结案。
      const tail = Promise.all([previous, result]).then(() => {
        if (this.sessionQueues.get(sessionId) === tail) this.sessionQueues.delete(sessionId);
      });
      this.sessionQueues.set(sessionId, tail);
      return result;
    } catch { return denied('denied'); }
  }

  private start(scope: VaultScope, context: VaultContext) {
    const invalid = this.invalid(scope);
    if (invalid) return denied(invalid);
    const { vault, driver } = this.options;
    const accounts = this.accounts(scope.origin).filter(a => a.policy !== 'manual_only');
    const { turnId, callId, signal } = context;
    const now = this.clock();
    const ttl = this.options.ttlMs ?? 120000;
    const request = { ...scope, turnId, callId, id: 'vreq_' + randomUUID(), accounts,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl).toISOString(),
      promptAvailable: vault.getStatus(driver).promptAvailable };
    const ref = vault.request(scope);
    if (scope.action === 'fill' && accounts.length === 1 && accounts[0]?.policy === 'autofill') {
      const { id, maskedAccount, alias } = accounts[0];
      try {
        return this.success(scope, vault.approve(ref, id), { maskedAccount, alias, autoApproved: true });
      } catch (error) {
        // approve 可能在消费前抛错（如存储不可用），显式清掉悬挂的请求引用。
        try { vault.deny(ref); } catch { /* 清理失败不掩盖原始失败 */ }
        throw error;
      }
    }
    return new Promise<JsonValue>(resolve => {
      const abort = () => this.cancel(p, 'aborted');
      const timer = setTimeout(() => this.cancel(p, 'timeout'), ttl);
      const p: Pending = { scope, request, ref, resolve, responding: false, promptAbort: new AbortController(),
        cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
      this.pending.set(request.id, p);
      this.refToRequestId.set(ref, request.id);
      signal?.addEventListener('abort', abort, { once: true });
      this.emit(request, { type: 'vault.requested', payload: { request } });
    });
  }

  private emit({ sessionId, turnId, callId }: VaultCredentialRequest, event: Pick<Event, 'type' | 'payload'>) {
    try { this.options.emitEvent({ sessionId, turnId, callId, owner: { kind: 'main', id: null, label: null }, ...event }); }
    catch { /* 会话可能已删除 */ }
  }

  private success({ origin, pageId, documentId, targetId, action }: VaultScope, ref: string, summary: object): JsonValue {
    return { ok: true, status: 'approved', ref, origin, pageId, documentId, targetId, action, ...summary };
  }

  private settle(p: Pending, result: Omit<VaultCredentialResolution, 'requestId'>, ref?: string) {
    const requestId = p.request.id;
    if (!this.pending.delete(requestId)) return;
    // 先解除反向关联，避免自身 deny 再次触发撤销。
    this.refToRequestId.delete(p.ref);
    p.cleanup();
    p.promptAbort.abort();
    this.options.vault.deny(p.ref);
    this.emit(p.request, { type: 'vault.resolved', payload: { requestId, ...result } });
    p.resolve(ref ? this.success(p.scope, ref, result) : { ok: false, ...result });
  }

  private cancel(p: Pending, reason: Reason) {
    const status = reason === 'timeout' ? 'expired' :
      reason === 'aborted' || reason === 'user_cancelled' ? 'cancelled' :
        reason === 'vault_unavailable' || reason === 'prompt_failed' ? 'failed' : 'denied';
    this.settle(p, { status, reason });
  }

  cancelBySession(id: string, reason: Reason) {
    for (const [scope, cancel] of this.queued) if (scope.sessionId === id) cancel(reason);
    for (const p of this.pending.values()) if (p.scope.sessionId === id) this.cancel(p, reason);
  }
  cancelByWindow(id: string, reason: Reason) {
    for (const [scope, cancel] of this.queued) if (scope.windowId === id) cancel(reason);
    for (const p of this.pending.values()) if (p.scope.windowId === id) this.cancel(p, reason);
  }
  cancelByDesktop(reason: Reason, hwnd?: string) {
    if (hwnd) return this.cancelByPage('desktop:' + hwnd.toLowerCase(), reason);
    for (const [scope, cancel] of this.queued) if (scope.pageId.startsWith('desktop:')) cancel(reason);
    for (const p of this.pending.values()) if (p.scope.pageId.startsWith('desktop:')) this.cancel(p, reason);
  }
  cancelByPage(id: string, reason: Reason) {
    for (const [scope, cancel] of this.queued) if (scope.pageId === id) cancel(reason);
    for (const p of this.pending.values()) if (p.scope.pageId === id) this.cancel(p, reason);
  }
  cancelAll(reason: Reason) {
    for (const cancel of this.queued.values()) cancel(reason);
    for (const p of this.pending.values()) this.cancel(p, reason);
  }

  private expired(p: Pending) { return this.clock() >= Date.parse(p.request.expiresAt); }

  async respondRequest(input: RespondVaultRequestInput, senderWindowId: string): Promise<RespondVaultRequestResult> {
    const p = this.pending.get(input.requestId);
    if (!p || p.scope.sessionId !== input.sessionId || p.scope.windowId !== senderWindowId)
      throw approvalMismatch('凭证请求与当前会话或窗口不符');
    const stop = (reason: Reason): RespondVaultRequestResult => {
      this.cancel(p, reason);
      return { status: reason === 'timeout' ? 'timeout' : 'failed', settled: true };
    };
    if (this.expired(p)) return stop('timeout');
    if (p.responding) return { status: 'busy', settled: false };
    p.responding = true;
    const { vault, driver } = this.options;
    let issued: string | undefined;
    try {
      if (input.mode === 'cancel') {
        this.cancel(p, 'user_cancelled');
        return { status: 'cancelled', settled: true };
      }
      const invalid = this.invalid(p.scope);
      if (invalid) return stop(invalid);
      let meta;
      let id: string | undefined;
      if (input.mode === 'select') {
        id = input.entryId;
        const account = this.accounts(p.scope.origin).find(a => a.id === id);
        if (!account || account.policy === 'manual_only' || !p.request.accounts.some(a => a.id === id))
          return { status: 'failed', settled: false };
        meta = account;
        issued = vault.approve(p.ref, id);
      } else {
        const res = await vault.captureTemporaryViaPrompt(driver, p.scope, { ...this.options.promptOptions(p.scope.windowId),
          signal: p.promptAbort.signal, timeoutMs: Math.max(1000, Date.parse(p.request.expiresAt) - this.clock()) });
        if (res.status === 'approved') { issued = res.ref; id = res.id; }
        if (res.status === 'timeout' || this.expired(p)) return stop('timeout');
        if (!this.pending.has(input.requestId)) return { status: 'failed', settled: true };
        if (res.status !== 'approved') return { status: res.status, settled: false };
      }
      const changed = this.invalid(p.scope);
      if (changed || !issued) return stop(changed ?? 'denied');
      if (id && !meta) meta = this.accounts(p.scope.origin).find(a => a.id === id);
      const result = { status: 'approved' as const, temporary: !id, saved: !!id,
        ...(meta ? { maskedAccount: meta.maskedAccount, alias: meta.alias } : {}) };
      this.settle(p, result, issued);
      issued = undefined;
      return { ...result, settled: true };
    } catch {
      if (!this.pending.has(input.requestId)) return { status: 'failed', settled: true };
      if (input.mode === 'select') return stop('vault_unavailable');
      if (issued) return stop('vault_unavailable');
      return { status: 'failed', settled: false };
    } finally {
      if (issued) vault.deny(issued);
      p.responding = false;
    }
  }
}
