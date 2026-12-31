import { isExactHttpsOrigin, isCanonicalDesktopAppOrigin } from '../shared/vault.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { t } from '../shared/i18n/index.js';
import type { SafeStorageLike } from './credential-desktop.js';
import type { VaultEntry, VaultPatch, VaultUsage, VaultResult, VaultFailure } from '../shared/vault.js';
import type { VaultPromptDriver, VaultPromptOptions, VaultSubmission } from './vault-prompt.js';

const originSchema = z.string().refine(value => isExactHttpsOrigin(value) || isCanonicalDesktopAppOrigin(value));
const usageSchema = z.object({
  at: z.number().int(), action: z.enum(['fill', 'login', 'revoke']),
  outcome: z.enum(['success', 'failed', 'cancelled']),
}).strict();
export const vaultPatchSchema = z.object({
  alias: z.string().trim().max(80), policy: z.enum(['ask', 'autofill', 'manual_only']),
  exactOriginOnly: z.boolean(),
}).partial().strict();
const indexSchema = z.object({
  version: z.literal(1),
  entries: z.array(vaultPatchSchema.required().extend({
    id: z.string().uuid(), origin: originSchema, maskedAccount: z.string().max(16),
    recentUsage: z.array(usageSchema).max(20), createdAt: z.number().int(), updatedAt: z.number().int(),
  }).strict()),
}).strict();
const maxIndex = 4 * 1024 * 1024;

function mask(username: string) {
  const chars = Array.from(username);
  return chars.length > 3 ? chars[0] + '•••' + chars.at(-1) : '•••';
}

function containsSecret(alias: string | undefined, secret: Secret) {
  if (!alias) return false;
  return [secret.username, secret.username.trim(), secret.password, secret.password.trim()]
    .some((value) => value.length > 0 && (value === alias || (value.length >= 4 && alias.includes(value))));
}

function stage(dir: string, bytes: Buffer) {
  const tmp = path.join(dir, randomUUID() + '.tmp');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return tmp;
  } catch {
    fs.rmSync(tmp, { force: true });
    return unavailable();
  }
}

const identifier = z.string().trim().min(1).max(256);
const scopeSchema = z
  .object({
    sessionId: identifier,
    windowId: identifier,
    pageId: identifier,
    documentId: identifier,
    targetId: identifier,
    origin: originSchema,
    action: z.enum(['fill', 'login']),
  })
  .strict();
const secretSchema = z
  .object({
    username: z.string().min(1).max(4096),
    password: z.string().min(1).max(16384),
  })
  .strict();
const recordSchema = z
  .object({
    version: z.literal(1),
    id: z.string().uuid(),
    origin: originSchema,
    revision: z.string().uuid(),
    secret: secretSchema,
  })
  .strict();

export type VaultScope = z.infer<typeof scopeSchema>;
export type VaultRevokeCause = 'expired' | 'revoked' | 'entry' | 'session' | 'window' | 'page' | 'all';
type Secret = z.infer<typeof secretSchema>;
type RecordData = z.infer<typeof recordSchema>;
type Permission =
  | { kind: 'request' }
  | { kind: 'saved'; id: string; revision: string }
  | { kind: 'temporary'; sealed: Buffer };
interface Entry {
  scope: VaultScope;
  expires: number;
  permission: Permission;
  timer: NodeJS.Timeout;
}

function unavailable(): never {
  throw new Error(t('errors.vaultUnavailable'));
}
function denied(): never {
  throw new Error(t('errors.vaultDenied'));
}

// 外部错误可能包含原始输入。既不附 cause，也不把校验器的原始错误传出宿主。
function protect<T>(work: () => T): T {
  try {
    return work();
  } catch {
    return unavailable();
  }
}

function parseScope(input: VaultScope): VaultScope {
  const result = scopeSchema.safeParse(input);
  if (!result.success || (result.data.origin.startsWith('app://') && result.data.action !== 'fill')) return denied();
  for (const key of Object.keys(result.data) as (keyof VaultScope)[]) {
    if (input[key] !== result.data[key]) return denied();
  }
  return result.data;
}

// 仅供桌面宿主使用。调用方必须从受信窗口和当前文档取得目标，绝不向 IPC 暴露解密入口。
export class VaultService {
  readonly #revokedListeners = new Set<(ref: string, scope: VaultScope, cause: VaultRevokeCause) => void>();
  onRequestRevoked(listener: (ref: string, scope: VaultScope, cause: VaultRevokeCause) => void) {
    this.#revokedListeners.add(listener);
    return () => { this.#revokedListeners.delete(listener); };
  }

  #notifyRevoked(ref: string, entry: Entry, cause: VaultRevokeCause) {
    if (entry.permission.kind !== 'request') return;
    for (const listener of this.#revokedListeners) {
      try { listener(ref, entry.scope, cause); } catch { /* 撤销必须继续 */ }
    }
  }

  readonly #root: string;
  readonly #storage: SafeStorageLike;
  readonly #now: () => number;
  readonly #available: () => boolean;
  readonly #profile?: string;
  readonly #sessionActive?: (sessionId: string) => boolean;
  readonly #entries = new Map<string, Entry>();
  #disposed = false;
  #prompt?: AbortController;

  constructor(
    credentialsDir: string,
    storage: SafeStorageLike,
    now: () => number = Date.now,
    available: () => boolean = () => true,
    profile?: string,
    sessionActive?: (sessionId: string) => boolean,
  ) {
    this.#profile = profile;
    this.#sessionActive = sessionActive;
    this.#root = path.resolve(credentialsDir);
    this.#storage = storage;
    this.#now = now;
    this.#available = available;
  }

  #active() {
    if (this.#disposed || !this.#available()) unavailable();
  }

  #sessionUsable(sessionId: string) {
    if (!this.#sessionActive) return true;
    try {
      return this.#sessionActive(sessionId);
    } catch {
      return false;
    }
  }

  #pruneInactiveSessions() {
    if (!this.#sessionActive) return;
    for (const [ref, entry] of this.#entries) {
      if (!this.#sessionUsable(entry.scope.sessionId)) this.#deny(ref, 'session');
    }
  }

  #directory(create = false) {
    this.#active();
    const dir = path.join(this.#root, 'vault');
    for (const location of [this.#root, dir]) {
      if (!fs.lstatSync(location, { throwIfNoEntry: false })) {
        if (!create) return null;
        fs.mkdirSync(location, { mode: 0o700 });
      }
      const real = fs.realpathSync.native(location);
      const sameLocation = process.platform === 'win32'
        ? real.toLowerCase() === location.toLowerCase()
        : real === location;
      if (!fs.lstatSync(location).isDirectory() || !sameLocation)
        unavailable();
    }
    return dir;
  }

  #seal(record: RecordData) {
    this.#active();
    if (!this.#storage.isEncryptionAvailable()) unavailable();
    const bytes = this.#storage.encryptString(JSON.stringify(recordSchema.parse(record)));
    if (!Buffer.isBuffer(bytes) || !bytes.length) unavailable();
    return bytes;
  }

  #open(bytes: Buffer) {
    this.#active();
    if (!this.#storage.isEncryptionAvailable()) unavailable();
    return recordSchema.parse(JSON.parse(this.#storage.decryptString(bytes)));
  }

  #read(id: string) {
    const dir = this.#directory();
    if (!dir || !z.string().uuid().safeParse(id).success) return unavailable();
    const file = path.join(dir, id + '.bin');
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) unavailable();
    const record = this.#open(fs.readFileSync(file));
    if (record.id !== id) unavailable();
    return { file, record };
  }

  list() {
    return protect(() => {
      const dir = this.#directory();
      if (!dir) return [];
      return fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.bin'))
        .map((name) => {
          const { record } = this.#read(name.slice(0, -4));
          const { id, origin, secret } = record;
          return { id, origin, maskedAccount: mask(secret.username) };
        });
    });
  }

  #checkStorage() {
    this.#active();
    if (!this.#storage.isEncryptionAvailable()) unavailable();
    if (this.#profile) {
      const state = fs.lstatSync(path.join(this.#profile, 'Local State'), { throwIfNoEntry: false });
      if (!state?.isFile() || !state.size) unavailable();
    }
  }

  getStatus(driver?: VaultPromptDriver) {
    let promptAvailable: boolean;
    try {
      promptAvailable = driver ? (driver.available ? driver.available() : true) : false;
    } catch {
      promptAvailable = false;
    }
    try {
      this.#checkStorage();
      const dir = this.#directory();
      const count = dir ? fs.readdirSync(dir).filter(name => name.endsWith('.bin')).length : 0;
      return { available: true, count, promptAvailable };
    } catch {
      return { available: false, count: 0, promptAvailable };
    }
  }

  #index(dir: string) {
    const file = path.join(dir, 'index.json');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxIndex ||
        path.relative(file, fs.realpathSync.native(file)) !== '') unavailable();
    return indexSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).entries;
  }

  #rows(dir: string) {
    const index = this.#index(dir);
    const known = new Map(index?.map(entry => [entry.id, entry]));
    const listed = this.list();
    let missing = !!index && index.length !== listed.length;
    const entries = listed.map((row): VaultEntry => {
      const old = known.get(row.id);
      if (old && old.origin === row.origin && old.maskedAccount === row.maskedAccount) return old;
      missing = true;
      const now = this.#now();
      return { ...row, alias: '', policy: 'ask', exactOriginOnly: true, recentUsage: [], createdAt: now, updatedAt: now };
    });
    return { entries, missing };
  }

  #writeIndex(dir: string, entries: VaultEntry[]) {
    this.#checkStorage();
    const bytes = Buffer.from(JSON.stringify(indexSchema.parse({ version: 1, entries })));
    if (bytes.length > maxIndex || dir !== this.#directory()) unavailable();
    const tmp = stage(dir, bytes);
    try {
      fs.renameSync(tmp, path.join(dir, 'index.json'));
    } catch {
      fs.rmSync(tmp, { force: true });
      unavailable();
    }
  }

  listEntries(): VaultEntry[] {
    return protect(() => {
      const dir = this.#directory();
      if (!dir) return [];
      const { entries, missing } = this.#rows(dir);
      if (missing) this.#writeIndex(dir, entries);
      return entries.sort((a,b) => b.updatedAt - a.updatedAt);
    });
  }

  #save(origin: string, secret: Secret, replaceId?: string, alias?: string) {
    this.#checkStorage();
    const id = replaceId ?? randomUUID();
    if (replaceId !== undefined && this.#read(id).record.origin !== origin) unavailable();
    const bytes = this.#seal({ version: 1, id, origin, secret, revision: randomUUID() });
    const dir = this.#directory(true);
    if (!dir) return unavailable();
    const file = path.join(dir, id + '.bin');
    const indexed = alias !== undefined || !!fs.lstatSync(path.join(dir, 'index.json'), { throwIfNoEntry: false });
    const entries = indexed ? this.#rows(dir).entries : [];
    const previous = entries.find(e => e.id === id);
    if (containsSecret(alias ?? previous?.alias, secret)) unavailable();
    const now = this.#now();
    const entry: VaultEntry = {
      id, origin, maskedAccount: mask(secret.username), alias: alias ?? previous?.alias ?? '',
      policy: previous?.policy === 'manual_only' ? 'manual_only' : 'ask',
      exactOriginOnly: previous?.exactOriginOnly ?? true, recentUsage: previous?.recentUsage ?? [],
      createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    const tmp = stage(dir, bytes);
    // 索引发布失败时以旧密文原子回滚，不重新加密旧值。
    let backup: string | undefined;
    try {
      if (replaceId && indexed) backup = stage(dir, fs.readFileSync(file));
      fs.renameSync(tmp, file);
      try {
        if (indexed) this.#writeIndex(dir, [entry, ...entries.filter(e => e.id !== id)]);
      } catch {
        if (backup) {
          const restore = backup;
          backup = undefined;
          fs.renameSync(restore, file);
        } else fs.unlinkSync(file);
        unavailable();
      }
      if (replaceId) this.revoke(id);
      return entry;
    } finally {
      if (backup) fs.rmSync(backup, { force: true });
      fs.rmSync(tmp, { force: true });
    }
  }

  save(origin: string, secret: Secret, replaceId?: string) {
    return protect(() => this.#save(origin, secret, replaceId).id);
  }

  async #capture<T>(driver: VaultPromptDriver, options: VaultPromptOptions,
    prepare: () => { input: Parameters<VaultPromptDriver['prompt']>[0]; submit: (reply: VaultSubmission, secret: Secret) => T },
  ): Promise<T | VaultFailure> {
    if (this.#prompt) return { status: 'busy' };
    const controller = this.#prompt = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (options.signal?.aborted) return { status: 'cancelled' };
      this.#checkStorage();
      const { input, submit } = prepare();
      const reply = await driver.prompt({ ...options, ...input, signal: controller.signal });
      if (controller.signal.aborted) return { status: 'cancelled' };
      if (reply.status !== 'submitted') {
        if (reply.status === 'busy' || reply.status === 'timeout') return { status: reply.status };
        return { status: reply.status === 'cancelled' ? 'cancelled' : 'failed' };
      }
      this.#checkStorage();
      if (input.origin && input.origin !== reply.origin) unavailable();
      return submit(reply, secretSchema.parse({ username: reply.username, password: reply.password }));
    } catch {
      return { status: 'failed' };
    } finally {
      options.signal?.removeEventListener('abort', abort);
      this.#prompt = undefined;
    }
  }

  addViaPrompt(driver: VaultPromptDriver, options: VaultPromptOptions = {}): Promise<VaultResult> {
    return this.#capture(driver, options, () => ({
      input: { mode: 'add' },
      submit: (reply, secret) => ({ status: 'saved' as const,
        entry: this.#save(reply.origin, secret, undefined, vaultPatchSchema.parse({ alias: reply.alias }).alias ?? '') }),
    }));
  }

  replaceViaPrompt(driver: VaultPromptDriver, id: string, options: VaultPromptOptions = {}): Promise<VaultResult> {
    return this.#capture(driver, options, () => {
      const { origin, revision } = this.#read(id).record;
      const old = this.#rows(this.#directory()!).entries.find(e => e.id === id);
      if (!old) return unavailable();
      return {
        input: { mode: 'replace', origin, alias: old.alias, maskedAccount: old.maskedAccount },
        submit: (reply, secret) => {
          const current = this.#read(id).record;
          if (current.revision !== revision) unavailable();
          const meta = this.#index(this.#directory()!)?.find(e => e.id === id);
          if (meta && meta.alias !== old.alias) unavailable();
          const alias = vaultPatchSchema.parse({ alias: reply.alias }).alias ?? old.alias;
          return { status: 'saved' as const, entry: this.#save(origin, secret, id, alias) };
        },
      };
    });
  }

  captureTemporaryViaPrompt(driver: VaultPromptDriver, scope: VaultScope, options: VaultPromptOptions = {}) {
    let pending: string | undefined;
    return this.#capture(driver, options, () => {
      const target = parseScope(scope);
      const request = this.request(target);
      pending = request;
      return {
        input: { mode: 'temporary', origin: target.origin },
        submit: (reply, secret) => {
          const entry = this.#entries.get(request);
          if (!entry || entry.expires <= this.#now() || !this.#sessionUsable(target.sessionId)) denied();
          if (reply.remember === true) {
            const { id } = this.#save(target.origin, secret, undefined, '');
            return { status: 'approved' as const, id, ref: this.approve(request, id) };
          }
          return { status: 'approved' as const, ref: this.approveTemporary(request, secret) };
        },
      };
    }).finally(() => { if (pending) this.deny(pending); });
  }

  #edit(id: string, edit: (entry: VaultEntry) => void) {
    return protect(() => {
      const dir = this.#directory();
      if (!dir) return unavailable();
      const { entries } = this.#rows(dir);
      const entry = entries.find(e => e.id === id);
      if (!entry) return unavailable();
      edit(entry);
      entry.updatedAt = this.#now();
      this.#writeIndex(dir, entries);
      return entry;
    });
  }

  updateEntryMeta(id: string, patch: VaultPatch) {
    return protect(() => {
      const parsed = vaultPatchSchema.parse(patch);
      if (parsed.alias) {
        const { record } = this.#read(id);
        if (containsSecret(parsed.alias, record.secret)) unavailable();
      }
      const entry = this.#edit(id, row => Object.assign(row, parsed));
      if (entry.policy === 'manual_only') this.revoke(id);
      return entry;
    });
  }

  recordUsage(id: string, action: VaultUsage['action'], outcome: VaultUsage['outcome']) {
    return this.#edit(id, entry => {
      entry.recentUsage.unshift(usageSchema.parse({ at: this.#now(), action, outcome }));
      entry.recentUsage.length = Math.min(20, entry.recentUsage.length);
    });
  }

  revokeEntryGrants(id: string) {
    this.#forget(({ permission }) => permission.kind === 'saved' && permission.id === id, 'entry');
    return this.#edit(id, entry => {
      if (entry.policy === 'autofill') entry.policy = 'ask';
      entry.recentUsage.unshift(usageSchema.parse({ at: this.#now(), action: 'revoke', outcome: 'success' }));
      entry.recentUsage.length = Math.min(20, entry.recentUsage.length);
    });
  }

  deleteEntry(id: string) {
    protect(() => {
      this.#checkStorage();
      const { file } = this.#read(id);
      const dir = path.dirname(file);
      const entries = this.#index(dir);
      this.revoke(id);
      if (!entries) return fs.unlinkSync(file);
      const backup = path.join(dir, randomUUID() + '.tmp');
      fs.renameSync(file, backup);
      try {
        this.#writeIndex(dir, entries.filter(e => e.id !== id));
      } catch {
        fs.renameSync(backup, file);
        unavailable();
      }
      fs.unlinkSync(backup);
    });
  }

  remove(id: string) {
    this.deleteEntry(id);
  }

  #issue(scope: VaultScope, permission: Permission) {
    this.#active();
    this.#pruneInactiveSessions();
    if (!this.#sessionUsable(scope.sessionId)) denied();
    if (this.#entries.size >= 128) denied();
    const ref = (permission.kind === 'request' ? 'request_' : 'vault_ref_') + randomUUID();
    const timer = setTimeout(() => this.#expire(ref), 120_000);
    timer.unref();
    this.#entries.set(ref, { scope, permission, expires: this.#now() + 120_000, timer });
    return ref;
  }

  request(scope: VaultScope) {
    return this.#issue(parseScope(scope), { kind: 'request' });
  }

  #take(ref: string) {
    this.#active();
    this.#pruneInactiveSessions();
    const entry = this.#entries.get(ref);
    if (!entry) return denied();
    this.#entries.delete(ref);
    clearTimeout(entry.timer);
    if (entry.expires <= this.#now()) {
      this.#notifyRevoked(ref, entry, 'expired');
      if (entry.permission.kind === 'temporary') entry.permission.sealed.fill(0);
      denied();
    }
    return entry;
  }

  #pending(request: string) {
    if (this.#entries.get(request)?.permission.kind !== 'request') return denied();
    return this.#take(request).scope;
  }

  approve(request: string, id: string) {
    const scope = this.#pending(request);
    const { record, policy } = protect(() => {
      const { record } = this.#read(id);
      const dir = this.#directory();
      if (!dir) unavailable();
      return { record, policy: this.#index(dir)?.find(e => e.id === id)?.policy };
    });
    if (record.origin !== scope.origin || policy === 'manual_only') denied();
    return this.#issue(scope, { kind: 'saved', id, revision: record.revision });
  }

  approveTemporary(request: string, secret: Secret) {
    const scope = this.#pending(request);
    const sealed = protect(() =>
      this.#seal({
        version: 1,
        origin: scope.origin,
        secret,
        id: randomUUID(),
        revision: randomUUID(),
      }),
    );
    try {
      return this.#issue(scope, { kind: 'temporary', sealed });
    } catch (error) {
      sealed.fill(0);
      throw error;
    }
  }

  // 先核销再调用，失败、重入或结果未知均不能重放。回调只允许宿主提供。
  readonly #sessionSecrets = new Map<string, Set<string>>();
  #remember(id: string, { username, password }: Secret) {
    const values = this.#sessionSecrets.get(id) ?? new Set<string>();
    this.#sessionSecrets.set(id, values.add(username).add(password));
  }
  getSessionSecrets(id: string): string[] {
    return [...(this.#sessionSecrets.get(id) ?? [])];
  }

  getAllSessionSecrets(): string[] {
    return [...new Set([...this.#sessionSecrets.values()].flatMap((values) => [...values]))];
  }

  #resolveUse(permission: Permission, scope: VaultScope, actual: VaultScope): RecordData {
    const target = parseScope(actual);
    if ((Object.keys(scope) as (keyof VaultScope)[]).some((key) => scope[key] !== target[key])) denied();
    if (permission.kind === 'request') return denied();
    let record: RecordData;
    if (permission.kind === 'temporary') {
      record = protect(() => this.#open(permission.sealed));
    } else {
      // 先只读索引判定手动策略：denied() 不能放进 protect，否则会被吞成“凭证库不可用”。
      const policy = protect(() => {
        const dir = this.#directory() ?? unavailable();
        return this.#index(dir)?.find(e => e.id === permission.id)?.policy;
      });
      if (policy === 'manual_only') denied();
      record = protect(() => this.#read(permission.id).record);
    }
    if (record.origin !== scope.origin ||
        (permission.kind === 'saved' && record.revision !== permission.revision)) denied();
    return record;
  }

  consume(ref: string, actual: VaultScope, apply: (value: Secret) => undefined): void {
    const { permission, scope } = this.#take(ref);
    try {
      const record = this.#resolveUse(permission, scope, actual);
      try {
        this.#remember(scope.sessionId, record.secret);
        apply(record.secret);
      } catch {
        throw new Error(t('errors.vaultUnknown'));
      }
    } finally {
      if (permission.kind === 'temporary') permission.sealed.fill(0);
    }
  }

  async consumeAsync<T>(ref: string, actual: VaultScope,
    apply: (value: Secret, meta: { temporary: boolean; entryId?: string }) => Promise<T>): Promise<T> {
    const { permission, scope } = this.#take(ref);
    try {
      const record = this.#resolveUse(permission, scope, actual);
      try {
        this.#remember(scope.sessionId, record.secret);
        return await apply(record.secret, { temporary: permission.kind === 'temporary',
          entryId: permission.kind === 'saved' ? permission.id : undefined });
      } catch {
        throw new Error(t('errors.vaultUnknown'));
      }
    } finally {
      if (permission.kind === 'temporary') permission.sealed.fill(0);
    }
  }

  #deny(ref: string, cause: VaultRevokeCause) {
    const entry = this.#entries.get(ref);
    if (!entry) return;
    this.#entries.delete(ref);
    clearTimeout(entry.timer);
    this.#notifyRevoked(ref, entry, cause);
    if (entry.permission.kind === 'temporary') entry.permission.sealed.fill(0);
  }

  #expire(ref: string) {
    this.#deny(ref, 'expired');
  }

  deny(ref: string) {
    this.#deny(ref, 'revoked');
  }

  #forget(matches: (entry: Entry) => boolean, cause: VaultRevokeCause) {
    for (const [ref, entry] of this.#entries) if (matches(entry)) this.#deny(ref, cause);
  }

  revoke(id: string) {
    this.#forget(
      ({ permission }) =>
        permission.kind === 'request' || (permission.kind === 'saved' && permission.id === id),
      'entry',
    );
  }

  revokeWindow(windowId: string) {
    this.#forget((entry) => entry.scope.windowId === windowId, 'window');
  }
  revokePagePrefix(prefix: string) {
    this.#forget(entry => entry.scope.pageId.startsWith(prefix), 'page');
  }
  revokePage(pageId: string) {
    this.#forget((entry) => entry.scope.pageId === pageId, 'page');
  }
  revokeSession(sessionId: string) {
    this.#sessionSecrets.delete(sessionId);
    this.#forget((entry) => entry.scope.sessionId === sessionId, 'session');
  }
  revokeAll() {
    this.#sessionSecrets.clear();
    this.#prompt?.abort();
    this.#forget(() => true, 'all');
  }
  dispose() {
    this.#disposed = true;
    this.revokeAll();
  }
}
