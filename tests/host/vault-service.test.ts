import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, test, vi } from 'vitest';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { VaultService } from '../../src/host/vault-service.js';

const roots: string[] = [];
const data = { username: 'synthetic@example.invalid', password: '  样例 空格  ' };
const scope = {
  sessionId: 'one',
  windowId: 'main',
  pageId: 'tab',
  documentId: 'v1',
  origin: 'https://example.invalid',
  targetId: 'fields',
  action: 'fill' as const,
};
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-vault-'));
  roots.push(root);
  const memory = new Map<string, string>();
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(value: string) {
      const id = randomUUID();
      memory.set(id, value);
      return Buffer.from(id);
    },
    decryptString(bytes: Buffer) {
      const text = memory.get(bytes.toString());
      if (!text) throw Error(data.password);
      return text;
    },
  };
  let now = 1000;
  const open = () => new VaultService(root, storage, () => now);
  return {
    root,
    storage,
    open,
    vault: open(),
    expire: () => {
      now += 120001;
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('持久化只保存密文，用户明确授权后一次使用，保留首尾空格', () => {
  const { root, open, vault } = fixture();
  const id = vault.save(scope.origin, data);
  const next = open();
  const rows = next.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  const text = JSON.stringify(rows) + fs.readFileSync(path.join(root, 'vault', id + '.bin'), 'utf8');
  assert(!text.includes(data.username) && !text.includes(data.password.trim()));
  const sink = vi.fn();
  const pending = next.request(scope);
  assert.throws(() => next.consume(pending, scope, sink));
  next.deny(pending);
  assert.throws(() => next.approve(pending, id));
  assert.equal(sink.mock.calls.length, 0);
  const ref = next.approve(next.request(scope), id);
  next.consume(ref, scope, sink);
  assert.deepEqual(sink.mock.calls, [[data]]);
  assert.throws(() => next.consume(ref, scope, sink));
  assert.equal(sink.mock.calls.length, 1);
});

test('每个授权维度都必须一致，不接受改绑或扩大到提交', () => {
  const { vault } = fixture();
  const id = vault.save(scope.origin, data);
  const sink = vi.fn();
  for (const change of [
    { sessionId: 'two' },
    { windowId: 'other' },
    { pageId: 'other' },
    { documentId: 'v2' },
    { origin: 'https://another.invalid' },
    { targetId: 'other' },
    { action: 'login' as const },
  ]) {
    const ref = vault.approve(vault.request(scope), id);
    assert.throws(() => vault.consume(ref, { ...scope, ...change }, sink), /授权无效/);
    assert.throws(() => vault.consume(ref, scope, sink));
  }
  assert.throws(() => vault.approve(vault.request({ ...scope, origin: 'https://another.invalid' }), id));
  assert.equal(sink.mock.calls.length, 0);
  vault.consume(vault.approve(vault.request(scope), id), scope, sink);
  assert.equal(sink.mock.calls.length, 1);
});

test('临时授权不落盘，撤回、关闭、过期和重启后无法使用', () => {
  const { vault, root, expire, open } = fixture();
  const grant = () => vault.approveTemporary(vault.request(scope), data);
  const sink = vi.fn();
  vault.consume(grant(), scope, sink);
  assert.deepEqual(sink.mock.calls, [[data]]);
  for (const invalidate of [
    () => vault.revokeSession('one'),
    () => vault.revokePage('tab'),
    expire,
    () => vault.revokeAll(),
  ]) {
    const ref = grant(),
      pending = vault.request(scope);
    invalidate();
    assert.throws(() => vault.consume(ref, scope, sink));
    assert.throws(() => vault.approveTemporary(pending, data));
  }
  assert.throws(() => open().consume(grant(), scope, sink));
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(sink.mock.calls.length, 1);
  vault.dispose();
  assert.throws(() => vault.request(scope));
});

test('重入、替换和删除均使旧授权失效，失败不能重放或暴露秘密', () => {
  const { vault, storage } = fixture();
  const id = vault.save(scope.origin, data);
  const grant = () => vault.approve(vault.request(scope), id);
  const ref = grant();
  const call = vi.fn();
  assert.throws(
    () =>
      vault.consume(ref, scope, () => {
        assert.throws(() => vault.consume(ref, scope, call));
        throw Error(data.password);
      }),
    /执行结果未知/,
  );
  assert.throws(() => vault.consume(ref, scope, call));
  const old = grant();
  vi.spyOn(storage, 'encryptString').mockImplementationOnce(() => {
    throw Error(data.password);
  });
  assert.throws(() => vault.save(scope.origin, { ...data, password: '替换' }, id), /^Error: 本机凭证不可用$/);
  vault.consume(grant(), scope, call);
  assert.deepEqual(call.mock.calls, [[data]]);
  vault.save(scope.origin, { ...data, password: '替换' }, id);
  assert.throws(() => vault.consume(old, scope, call));
  const last = grant();
  vault.remove(id);
  assert.throws(() => vault.consume(last, scope, call));
  assert.equal(call.mock.calls.length, 1);
  assert.deepEqual(vault.list(), []);
});

test('无加密能力、错误站点、密文对调及目录联接均拒绝', () => {
  const { vault, root, storage } = fixture();
  for (const origin of [
    'file:///tmp',
    'http://example.invalid',
    'https://example.invalid/path',
    'https://user@example.invalid',
  ])
    assert.throws(() => vault.request({ ...scope, origin }));
  vi.spyOn(storage, 'isEncryptionAvailable').mockReturnValueOnce(false);
  assert.throws(() => vault.save(scope.origin, data));
  assert.deepEqual(fs.readdirSync(root), []);
  const other = fixture().root;
  const dir = path.join(root, 'vault');
  fs.symlinkSync(other, dir, 'junction');
  try {
    assert.throws(() => vault.save(scope.origin, data));
    assert.deepEqual(fs.readdirSync(other), []);
  } finally {
    fs.unlinkSync(dir);
  }
  const first = vault.save(scope.origin, data),
    second = vault.save(scope.origin, data);
  fs.copyFileSync(path.join(dir, first + '.bin'), path.join(dir, second + '.bin'));
  assert.throws(() => vault.approve(vault.request(scope), second));
});

test('桌面实际装配独立凭证库，退出撤销引用，CLI 不装载', () => {
  for (const kind of ['desktop', 'cli'] as const) {
    const { root, storage } = fixture();
    fs.writeFileSync(path.join(root, TEST_DIR_MARKER_FILE), 'ok');
    const runtime = HostAppRuntime.create({
      kind,
      explicitDataDir: root,
      testMode: true,
      safeStorage: storage,
      vaultPaths: [],
    });
    const vault = runtime.vault;
    try {
      if (kind === 'desktop') {
        assert.ok(vault);
        if (process.platform === 'win32') {
          const profile = path.join(root, 'electron-userdata');
          fs.mkdirSync(profile, { recursive: true });
          assert.throws(() => vault.save(scope.origin, data));
          assert.equal(vault.list().length, 0);
          fs.writeFileSync(path.join(profile, 'Local State'), '{}');
        }
        const id = vault.save(scope.origin, data);
        assert.ok(fs.existsSync(path.join(runtime.layout.credentialsDir, 'vault', id + '.bin')));
        assert.equal(vault.list().length, 1);
      } else assert.equal(vault, null);
    } finally {
      runtime.dispose();
    }
    if (vault) assert.throws(() => vault.list());
  }
});

test('临时密文发放失败时清零且不落盘', () => {
  const { vault, root, storage } = fixture();
  const originalEncrypt = storage.encryptString.bind(storage);
  let sealed: ReturnType<typeof storage.encryptString> | undefined;
  storage.encryptString = (value: string) => {
    for (let i = 0; i < 128; i++) vault.request(scope);
    sealed = originalEncrypt(value);
    return sealed;
  };
  assert.throws(() => vault.approveTemporary(vault.request(scope), data), /授权无效/);
  assert.ok(sealed);
  assert.equal(sealed.every((byte) => byte === 0), true);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('窗口撤销只影响该窗口，不串到其他窗口或页签', () => {
  const { vault } = fixture();
  const id = vault.save(scope.origin, data);
  const sink = vi.fn();
  const otherWindow = { ...scope, windowId: 'other-window' };
  const otherPage = { ...scope, pageId: 'other-page' };
  const ref = vault.approve(vault.request(scope), id);
  vault.revokeWindow(scope.windowId);
  assert.throws(() => vault.consume(ref, scope, sink));
  vault.consume(vault.approve(vault.request(otherWindow), id), otherWindow, sink);
  vault.consume(vault.approve(vault.request(otherPage), id), otherPage, sink);
  assert.deepEqual(sink.mock.calls, [[data], [data]]);
});

test('写入、改名和解密失败均保留旧值、清理临时文件且不执行动作', () => {
  const { vault, root, storage } = fixture();
  const id = vault.save(scope.origin, data);
  const file = path.join(root, 'vault', id + '.bin');
  const before = fs.readFileSync(file);
  const sink = vi.fn();
  for (const method of ['writeFileSync', 'renameSync'] as const) {
    vi.spyOn(fs, method).mockImplementationOnce(() => { throw Error('synthetic storage failure'); });
    assert.throws(() => vault.save(scope.origin, { ...data, password: 'replacement' }, id), /^Error: 本机凭证不可用$/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(path.join(root, 'vault')), [id + '.bin']);
    vault.consume(vault.approve(vault.request(scope), id), scope, sink);
  }
  assert.equal(sink.mock.calls.length, 2);
  const ref = vault.approve(vault.request(scope), id);
  vi.spyOn(storage, 'decryptString').mockImplementationOnce(() => { throw Error(data.password); });
  assert.throws(() => vault.consume(ref, scope, sink), /^Error: 本机凭证不可用$/);
  assert.throws(() => vault.consume(ref, scope, sink));
  assert.equal(sink.mock.calls.length, 2);
});

test('仅接受精确 HTTPS origin，拒绝路径、凭据、查询串和等价变体', () => {
  const { vault } = fixture();
  const id = vault.save(scope.origin, data);
  const sink = vi.fn();
  for (const origin of [
    'https://EXAMPLE.invalid:443',
    'https://example.invalid/',
    'https://example.invalid/?next=synthetic',
    'https://example.invalid/#synthetic',
    'https://user@example.invalid',
    'http://example.invalid',
  ]) {
    assert.throws(() => vault.request({ ...scope, origin }), /授权无效/);
    assert.throws(() => vault.save(origin, data), /^Error: 本机凭证不可用$/);
  }
  const other = vault.save('https://example.invalid:444', data);
  assert.throws(() => vault.approve(vault.request(scope), other), /授权无效/);
  vault.consume(vault.approve(vault.request(scope), id), scope, sink);
  assert.deepEqual(sink.mock.calls, [[data]]);
});

test('归档或删除会话后旧授权失效，其他会话不受影响', () => {
  const { root, storage } = fixture();
  fs.writeFileSync(path.join(root, TEST_DIR_MARKER_FILE), 'ok');
  if (process.platform === 'win32') {
    const profile = path.join(root, 'electron-userdata');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'Local State'), '{}');
  }
  const runtime = HostAppRuntime.create({
    kind: 'desktop', explicitDataDir: root, testMode: true, safeStorage: storage, vaultPaths: [],
  });
  const vault = runtime.vault!;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-vault-workspace-'));
  roots.push(workspace);
  const session = runtime.storage.createSession({ kind: 'main', title: 'synthetic vault session', workspaceRoot: workspace });
  const other = runtime.storage.createSession({ kind: 'main', title: 'other synthetic session', workspaceRoot: workspace });
  const sessionScope = { ...scope, sessionId: session.id };
  const otherScope = { ...scope, sessionId: other.id };
  const id = vault.save(scope.origin, data);
  const sink = vi.fn();
  const issue = () => ({
    saved: vault.approve(vault.request(sessionScope), id),
    temporary: vault.approveTemporary(vault.request(sessionScope), data),
    pending: vault.request(sessionScope),
  });
  const assertRevoked = (grants: ReturnType<typeof issue>) => {
    assert.throws(() => vault.consume(grants.saved, sessionScope, sink));
    assert.throws(() => vault.consume(grants.temporary, sessionScope, sink));
    assert.throws(() => vault.approve(grants.pending, id));
    assert.equal(sink.mock.calls.length, 0);
  };
  try {
    const archived = issue();
    runtime.service.setSessionArchived({ sessionId: session.id, archived: true });
    assertRevoked(archived);
    assert.throws(() => issue(), /授权无效/);
    runtime.service.setSessionArchived({ sessionId: session.id, archived: false });
    vault.consume(vault.approve(vault.request(sessionScope), id), sessionScope, sink);
    assert.deepEqual(sink.mock.calls, [[data]]);
    sink.mockClear();
    const deleted = issue();
    runtime.service.deleteSession({ sessionId: session.id, permanent: true });
    assertRevoked(deleted);
    const unreadable = vault.approve(vault.request(otherScope), id);
    const sessionStorage = runtime.storage as { getSession: (sessionId: string) => unknown };
    vi.spyOn(sessionStorage, 'getSession').mockImplementationOnce(() => { throw Error('synthetic storage failure'); });
    assert.throws(() => vault.consume(unreadable, otherScope, sink), /授权无效/);
    assert.equal(sink.mock.calls.length, 0);
    vault.consume(vault.approve(vault.request(otherScope), id), otherScope, sink);
    assert.deepEqual(sink.mock.calls, [[data]]);
  } finally {
    runtime.dispose();
  }
});

test('归档或软删后立刻恢复会话，旧授权仍失效；侧边会话随父会话失效，分叉与停止轮次保留授权', async () => {
  const { root, storage } = fixture();
  fs.writeFileSync(path.join(root, TEST_DIR_MARKER_FILE), 'ok');
  if (process.platform === 'win32') {
    const profile = path.join(root, 'electron-userdata');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'Local State'), '{}');
  }
  const turnStarted = Promise.withResolvers<void>();
  let runningTurnId: string | null = null;
  const runtime = HostAppRuntime.create({
    kind: 'desktop', explicitDataDir: root, testMode: true, safeStorage: storage, vaultPaths: [],
    providerPort: {
      name: 'synthetic-vault-stop',
      async *streamTurn(request, signal) {
        runningTurnId = request.turnId;
        turnStarted.resolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) { resolve(); return; }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'text-delta', delta: 'synthetic stopped turn' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    },
  });
  try {
    const vault = runtime.vault!;
    const revokeSession = vi.spyOn(vault, 'revokeSession');
    const assertSessionRevoked = (sessionId: string) => {
      assert.ok(revokeSession.mock.calls.some(([id]) => id === sessionId), `会话 ${sessionId} 的旧授权未即时撤销`);
    };
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-vault-workspace-'));
    roots.push(workspace);
    const session = runtime.storage.createSession({ kind: 'main', title: 'primary session', workspaceRoot: workspace });
    const turn = runtime.storage.createTurn({ id: 'turn_fork_vault', sessionId: session.id, providerId: 'p', modelId: 'm' });
    runtime.storage.updateTurn(turn.id, { status: 'completed', endedAt: new Date().toISOString() });
    const anchor = runtime.storage.upsertMessage({
      id: 'msg_fork_vault', sessionId: session.id, turnId: turn.id, role: 'assistant', content: 'synthetic', status: 'completed',
    });
    const side = runtime.service.createSideSession({
      parentSessionId: session.id, atMessageId: anchor.id, question: 'synthetic side question',
    });
    assert.equal(side.kind, 'side');
    assert.equal(side.parentSessionId, session.id);
    const forked = runtime.service.forkSession({ sessionId: session.id, atMessageId: anchor.id });
    assert.equal(forked.kind, 'main');
    assert.equal(forked.parentSessionId, session.id);
    const sessionScope = { ...scope, sessionId: session.id };
    const sideScope = { ...scope, sessionId: side.id };
    const forkedScope = { ...scope, sessionId: forked.id };
    const id = vault.save(scope.origin, data);
    const sink = vi.fn();
    const issue = (targetScope: typeof scope) => ({
      saved: vault.approve(vault.request(targetScope), id),
      temporary: vault.approveTemporary(vault.request(targetScope), data),
      pending: vault.request(targetScope),
    });
    const assertAllRevoked = (grants: ReturnType<typeof issue>, targetScope: typeof scope) => {
      assert.throws(() => vault.consume(grants.saved, targetScope, sink), /授权无效/);
      assert.throws(() => vault.consume(grants.temporary, targetScope, sink), /授权无效/);
      assert.throws(() => vault.approve(grants.pending, id), /授权无效/);
    };
    // 1. 单条归档后未触及 vault 即立刻取消归档：主会话与侧边会话旧授权均须失效
    const archivedMain = issue(sessionScope);
    const archivedSide = issue(sideScope);
    const forkedBefore = issue(forkedScope);
    revokeSession.mockClear();
    runtime.service.setSessionArchived({ sessionId: session.id, archived: true });
    assert.throws(() => vault.request(sessionScope), /授权无效/);
    assert.throws(() => vault.request(sideScope), /授权无效/);
    assertAllRevoked(archivedMain, sessionScope);
    assertAllRevoked(archivedSide, sideScope);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    revokeSession.mockClear();
    runtime.service.setSessionArchived({ sessionId: session.id, archived: false });
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    assertAllRevoked(archivedMain, sessionScope);
    assertAllRevoked(archivedSide, sideScope);
    assert.equal(sink.mock.calls.length, 0);

    // 2. 分叉出的独立主会话不受原会话归档影响
    vault.consume(forkedBefore.saved, forkedScope, sink);
    assert.deepEqual(sink.mock.calls, [[data]]);
    sink.mockClear();

    // 3. 批量归档后未触及 vault 即立刻批量取消归档：旧授权同样失效，新授权正常可用
    const batchMain = issue(sessionScope);
    const batchSide = issue(sideScope);
    revokeSession.mockClear();
    const archiveBatch = runtime.service.batchSetSessionArchived({ sessionIds: [session.id], archived: true });
    assert.deepEqual(archiveBatch.updatedIds, [session.id]);
    assert.throws(() => vault.request(sessionScope), /授权无效/);
    assert.throws(() => vault.request(sideScope), /授权无效/);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    revokeSession.mockClear();
    const unarchiveBatch = runtime.service.batchSetSessionArchived({
      sessionIds: [session.id], archived: false, undoToken: archiveBatch.undoToken,
    });
    assert.deepEqual(unarchiveBatch.updatedIds, [session.id]);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    assertAllRevoked(batchMain, sessionScope);
    assertAllRevoked(batchSide, sideScope);
    assert.equal(sink.mock.calls.length, 0);

    // 4. 单条软删后未触及 vault 即立刻恢复：主会话与侧边会话旧授权均须失效
    const softDeletedMain = issue(sessionScope);
    const softDeletedSide = issue(sideScope);
    revokeSession.mockClear();
    runtime.service.deleteSession({ sessionId: session.id, permanent: false });
    assert.throws(() => vault.request(sessionScope), /授权无效/);
    assert.throws(() => vault.request(sideScope), /授权无效/);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    revokeSession.mockClear();
    runtime.service.restoreSession(session.id);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    assertAllRevoked(softDeletedMain, sessionScope);
    assertAllRevoked(softDeletedSide, sideScope);
    assert.equal(sink.mock.calls.length, 0);

    // 5. 批量软删后未触及 vault 即立刻批量恢复：旧授权均须失效，恢复后重新申请的新授权可用
    const batchDeletedMain = issue(sessionScope);
    const batchDeletedSide = issue(sideScope);
    revokeSession.mockClear();
    const deleteBatch = runtime.service.batchSoftDeleteSessions({ sessionIds: [session.id] });
    assert.deepEqual(deleteBatch.updatedIds, [session.id]);
    assert.throws(() => vault.request(sessionScope), /授权无效/);
    assert.throws(() => vault.request(sideScope), /授权无效/);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    revokeSession.mockClear();
    const restoreBatch = runtime.service.batchRestoreSessions({
      sessionIds: [session.id], undoToken: deleteBatch.undoToken,
    });
    assert.deepEqual(restoreBatch.updatedIds, [session.id]);
    assertSessionRevoked(session.id);
    assertSessionRevoked(side.id);
    assertAllRevoked(batchDeletedMain, sessionScope);
    assertAllRevoked(batchDeletedSide, sideScope);
    assert.equal(sink.mock.calls.length, 0);

    // 6. 先证真实活动轮次已启动；单轮停止后主会话与侧边会话原授权仍须可用
    const afterRestoreMain = vault.approve(vault.request(sessionScope), id);
    const afterRestoreSide = vault.approve(vault.request(sideScope), id);
    runtime.storage.saveProviderConfig({
      id: 'p', name: 'synthetic', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: 'm',
    });
    const activeTurn = runtime.service.send({ sessionId: session.id, text: 'synthetic active turn', providerId: 'p', modelId: 'm' });
    await turnStarted.promise;
    assert.ok(runningTurnId);
    assert.equal(runtime.storage.getSession(session.id)?.activeTurnId, runningTurnId);
    assert.equal(runtime.service.stop(session.id).stopped, true);
    const stoppedTurn = await activeTurn;
    assert.equal(stoppedTurn.turn.id, runningTurnId);
    assert.equal(stoppedTurn.turn.status, 'stopped');
    assert.equal(runtime.storage.getSessionLease(session.id), null);
    vault.consume(afterRestoreMain, sessionScope, sink);
    vault.consume(afterRestoreSide, sideScope, sink);
    assert.deepEqual(sink.mock.calls, [[data], [data]]);
    sink.mockClear();

    // 7. 单条永久删除同时撤销仍挂在该父会话下的侧边会话授权
    const permanentMain = issue(sessionScope);
    const permanentSide = issue(sideScope);
    revokeSession.mockClear();
    assert.equal(runtime.service.deleteSession({ sessionId: session.id, permanent: true }).permanent, true);
    assert.equal(runtime.storage.getSession(side.id), null);
    assert.ok(revokeSession.mock.calls.some(([sessionId]) => sessionId === side.id));
    assertAllRevoked(permanentMain, sessionScope);
    assertAllRevoked(permanentSide, sideScope);
    assert.equal(sink.mock.calls.length, 0);

    // 8. 批量清空废纸篓也须撤销父会话及随父会话删除的侧边会话授权
    const batchSession = runtime.storage.createSession({ kind: 'main', title: 'batch purge', workspaceRoot: workspace });
    const batchTurn = runtime.storage.createTurn({ id: randomUUID(), sessionId: batchSession.id, providerId: 'p', modelId: 'm' });
    runtime.storage.updateTurn(batchTurn.id, { status: 'completed', endedAt: new Date().toISOString() });
    const batchAnchor = runtime.storage.upsertMessage({
      id: randomUUID(), sessionId: batchSession.id, turnId: batchTurn.id, role: 'assistant', content: 'synthetic', status: 'completed',
    });
    const batchSideSession = runtime.service.createSideSession({
      parentSessionId: batchSession.id, atMessageId: batchAnchor.id, question: 'synthetic batch side question',
    });
    assert.equal(batchSideSession.kind, 'side');
    const batchSessionScope = { ...scope, sessionId: batchSession.id };
    const batchSideScope = { ...scope, sessionId: batchSideSession.id };
    const batchPurgeMain = issue(batchSessionScope);
    const batchPurgeSide = issue(batchSideScope);
    runtime.service.batchSoftDeleteSessions({ sessionIds: [batchSession.id] });
    revokeSession.mockClear();
    assert.deepEqual(runtime.service.batchPurgeSessions({ sessionIds: [batchSession.id] }).updatedIds, [batchSession.id]);
    assert.equal(runtime.storage.getSession(batchSession.id), null);
    assert.equal(runtime.storage.getSession(batchSideSession.id), null);
    assert.ok(revokeSession.mock.calls.some(([sessionId]) => sessionId === batchSideSession.id));
    assertAllRevoked(batchPurgeMain, batchSessionScope);
    assertAllRevoked(batchPurgeSide, batchSideScope);
    assert.equal(sink.mock.calls.length, 0);
  } finally {
    runtime.dispose();
  }
});

if (process.platform === 'win32') {
  test('Windows 盘符大小写差异不误拒合法凭证目录，联接仍拒绝', () => {
    const { root, storage } = fixture();
    const lowered = root.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
    const vault = new VaultService(lowered, storage);
    const id = vault.save(scope.origin, data);
    assert.equal(vault.list().length, 1);
    const sink = vi.fn();
    vault.consume(vault.approve(vault.request(scope), id), scope, sink);
    assert.deepEqual(sink.mock.calls, [[data]]);
    const subRoot = fixture().root;
    const junction = path.join(subRoot, 'vault');
    fs.symlinkSync(fixture().root, junction, 'junction');
    try {
      assert.throws(() => new VaultService(subRoot.toLowerCase(), storage).save(scope.origin, data));
    } finally {
      fs.unlinkSync(junction);
    }
    // 链接位于祖先目录时，末级 lstat 仍可能是普通目录；必须由 realpath 一致性拒绝。
    const aliasParent = fixture().root;
    const targetParent = fixture().root;
    const targetChild = path.join(targetParent, 'child');
    const alias = path.join(aliasParent, 'alias');
    fs.mkdirSync(targetChild);
    fs.symlinkSync(targetParent, alias, 'junction');
    try {
      assert.throws(() => new VaultService(path.join(alias, 'child'), storage).save(scope.origin, data));
      assert.deepEqual(fs.readdirSync(targetChild), []);
    } finally {
      fs.unlinkSync(alias);
    }
  });
}

const submitted = { status: 'submitted' as const, origin: scope.origin, alias: '  Demo  ', ...data };
const driver = { prompt: async () => submitted };

test('旧密文补索引，元数据和最近二十条记录脱敏，手动策略撤销授权', () => {
  const { root, vault } = fixture();
  const id = vault.save(scope.origin, data);
  const file = path.join(root, 'vault', 'index.json');
  assert(!fs.existsSync(file));
  const [entry] = vault.listEntries();
  assert.deepEqual(entry, { ...vault.list()[0], alias: '', policy: 'ask', exactOriginOnly: true,
    recentUsage: [], createdAt: 1000, updatedAt: 1000 });
  const ref = vault.approve(vault.request(scope), id);
  vault.updateEntryMeta(id, { alias: '  Demo  ', policy: 'manual_only', exactOriginOnly: false });
  assert.throws(() => vault.consume(ref, scope, () => undefined));
  for (let n = 0; n < 22; n++) vault.recordUsage(id, 'fill', 'success');
  const raw = fs.readFileSync(file, 'utf8');
  assert(!raw.includes(data.username) && !raw.includes(data.password.trim()));
  assert.equal(JSON.parse(raw).entries[0].recentUsage.length, 20);
  assert.equal(vault.listEntries()[0].alias, 'Demo');
  assert.throws(() => vault.updateEntryMeta(id, { alias: 'x'.repeat(81) }));
});

test('取消超时和重复录入不写盘，互斥期间只调用一次驱动', async () => {
  const { root, vault } = fixture();
  const prompt = vi.fn(async () => ({ status: 'cancelled' as const }));
  const first = vault.addViaPrompt({ prompt });
  assert.equal((await vault.addViaPrompt({ prompt })).status, 'busy');
  assert.equal((await first).status, 'cancelled');
  assert.equal(prompt.mock.calls.length, 1);
  assert.equal((await vault.addViaPrompt({ prompt: async () => ({ status: 'timeout' }) })).status, 'timeout');
  for (const bad of [{ origin: scope.origin + '/' }, { username: '' }, { password: '' }]) {
    assert.equal((await vault.addViaPrompt({ prompt: async () => ({ ...submitted, ...bad }) })).status, 'failed');
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('替换取消、驱动错误、加密失败与索引发布失败均逐字节保旧', async () => {
  const { vault, root, storage } = fixture();
  const added = await vault.addViaPrompt(driver);
  assert(added.status === 'saved');
  const { id } = added.entry;
  const dir = path.join(root, 'vault');
  const snapshot = () => fs.readdirSync(dir).sort().map(name => fs.readFileSync(path.join(dir, name)));
  const before = snapshot();
  for (const status of ['cancelled', 'timeout', 'busy'] as const) {
    assert.equal((await vault.replaceViaPrompt({ prompt: async () => ({ status }) }, id)).status, status);
    assert.deepEqual(snapshot(), before);
  }
  assert.deepEqual(await vault.replaceViaPrompt({ prompt: async () => { throw Error(data.password); } }, id), { status: 'failed' });
  vi.spyOn(storage, 'encryptString').mockImplementationOnce(() => { throw Error(data.password); });
  assert.equal((await vault.replaceViaPrompt(driver, id)).status, 'failed');
  assert.deepEqual(snapshot(), before);
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
    if (String(b).endsWith('index.json')) throw Error('disk');
    rename(a, b);
  });
  assert.equal((await vault.replaceViaPrompt(driver, id)).status, 'failed');
  assert(spy.mock.calls.some(([, file]) => String(file).endsWith('index.json')));
  assert.deepEqual(snapshot(), before, '索引失败必须恢复原密文');
});

test('替换重置策略并撤权，删除同时清理索引与密文', async () => {
  const { vault, root } = fixture();
  const added = await vault.addViaPrompt(driver);
  assert(added.status === 'saved');
  const { id } = added.entry;
  vault.updateEntryMeta(id, { policy: 'autofill' });
  const ref = vault.approve(vault.request(scope), id);
  const next = { username: '  new  ', password: '  next  ' };
  const prompt = vi.fn(async (_input: unknown) => ({ ...submitted, ...next }));
  const changed = await vault.replaceViaPrompt({ prompt }, id);
  assert(changed.status === 'saved' && changed.entry.policy === 'ask');
  assert(!JSON.stringify(prompt.mock.calls).includes(data.password.trim()));
  assert.throws(() => vault.consume(ref, scope, () => undefined));
  vault.consume(vault.approve(vault.request(scope), id), scope, value => { assert.deepEqual(value, next); });
  const active = vault.approve(vault.request(scope), id);
  vault.deleteEntry(id);
  assert.throws(() => vault.consume(active, scope, () => undefined));
  assert(!fs.existsSync(path.join(root, 'vault', id + '.bin')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'vault', 'index.json'), 'utf8')).entries, []);
});

test('临时录入默认不落盘，记住才签发持久凭证授权', async () => {
  const { vault, root } = fixture();
  for (const remember of [undefined, true]) {
    const result = await vault.captureTemporaryViaPrompt({ prompt: async () => ({ ...submitted, remember }) }, scope);
    assert(result.status === 'approved');
    const sink = vi.fn();
    vault.consume(result.ref, scope, sink);
    assert.deepEqual(sink.mock.calls, [[data]]);
    if (!remember) assert.deepEqual(fs.readdirSync(root), []);
    else assert.equal(vault.listEntries().length, 1);
  }
});

test('加密或 Local State 不可用不弹窗，索引联接不读取、不覆盖', async () => {
  const { vault, root, storage } = fixture();
  const prompt = vi.fn(driver.prompt);
  const other = new VaultService(root, storage, Date.now, () => true, root);
  assert.equal(other.getStatus(driver).available, false);
  assert.equal((await other.addViaPrompt({ prompt })).status, 'failed');
  vi.spyOn(storage, 'isEncryptionAvailable').mockReturnValueOnce(false);
  assert.equal((await vault.addViaPrompt({ prompt })).status, 'failed');
  assert.equal(prompt.mock.calls.length, 0);
  assert.deepEqual(fs.readdirSync(root), []);
  vault.save(scope.origin, data);
  const link = path.join(root, 'vault', 'index.json');
  const target = fixture().root;
  fs.symlinkSync(target, link, 'junction');
  try {
    assert.throws(() => vault.listEntries(), /本机凭证不可用/);
    assert.equal((await vault.addViaPrompt(driver)).status, 'failed');
    assert.deepEqual(fs.readdirSync(target), []);
  } finally {
    fs.unlinkSync(link);
  }
});

test('录入期间撤销、过期或改绑站点，不得持久化临时输入', async () => {
  const { vault, expire, root } = fixture();
  for (const interrupt of [() => vault.revokePage(scope.pageId), expire]) {
    const result = await vault.captureTemporaryViaPrompt({ prompt: async () => {
      interrupt();
      return { ...submitted, remember: true };
    } }, scope);
    assert.equal(result.status, 'failed');
    assert.deepEqual(fs.readdirSync(root), []);
  }
  const mismatched = await vault.captureTemporaryViaPrompt({ prompt: async () => ({
    ...submitted, remember: true, origin: 'https://other.invalid',
  }) }, scope);
  assert.equal(mismatched.status, 'failed');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('仅撤销本条授权，不影响其他账号，索引孤儿忽略且超限拒绝', async () => {
  const { vault, root } = fixture();
  const first = vault.save(scope.origin, data);
  const second = vault.save(scope.origin, data);
  const a = vault.approve(vault.request(scope), first);
  const b = vault.approve(vault.request(scope), second);
  assert.equal(vault.revokeEntryGrants(first).recentUsage[0].action, 'revoke');
  assert.throws(() => vault.consume(a, scope, () => undefined));
  const sink = vi.fn();
  vault.consume(b, scope, sink);
  assert.deepEqual(sink.mock.calls, [[data]]);
  fs.unlinkSync(path.join(root, 'vault', first + '.bin'));
  assert.deepEqual(vault.listEntries().map(e => e.id), [second]);
  const file = path.join(root, 'vault', 'index.json');
  fs.truncateSync(file, 4 * 1024 * 1024 + 1);
  assert.throws(() => vault.listEntries());
  assert.equal((await vault.replaceViaPrompt(driver, second)).status, 'failed');
});

test('手动策略校验在索引缺失或损坏时失败关闭', () => {
  const { root, vault } = fixture();
  const id = vault.save(scope.origin, data);
  const missingIndex = vault.approve(vault.request(scope), id);
  vault.deny(missingIndex);
  const dir = path.join(root, 'vault');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.json'), '{broken');
  assert.throws(() => vault.approve(vault.request(scope), id), /本机凭证不可用/);
  assert.throws(() => vault.listEntries(), /本机凭证不可用/);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ version: 1, entries: [{
    id, origin: scope.origin, maskedAccount: vault.list()[0].maskedAccount, alias: 'Demo',
    policy: 'manual_only', exactOriginOnly: true, recentUsage: [], createdAt: 1000, updatedAt: 1000,
  }] }));
  assert.throws(() => vault.approve(vault.request(scope), id), /凭证授权无效/);
});

test('撤销监听携带原因，单个监听异常不阻断后续监听', () => {
  const { vault, expire } = fixture();
  const seen: string[] = [];
  vault.onRequestRevoked(() => { throw new Error('listener failure'); });
  vault.onRequestRevoked((_ref, revokedScope, cause) => { seen.push(`${revokedScope.sessionId}:${cause}`); });
  vault.request(scope);
  vault.revokeSession(scope.sessionId);
  assert.equal(seen.at(-1), 'one:session');
  vault.request(scope);
  vault.revokePage(scope.pageId);
  assert.equal(seen.at(-1), 'one:page');
  vault.request(scope);
  vault.revokeWindow(scope.windowId);
  assert.equal(seen.at(-1), 'one:window');
  const entry = vault.request(scope);
  vault.deny(entry);
  assert.equal(seen.at(-1), 'one:revoked');
  const expired = vault.request(scope);
  expire();
  assert.throws(() => vault.approve(expired, '00000000-0000-4000-8000-000000000000'));
  assert.equal(seen.at(-1), 'one:expired');
});

test('重新录入保留精确站点开关并重置策略与授权', async () => {
  const { vault } = fixture();
  const added = await vault.addViaPrompt(driver);
  assert(added.status === 'saved');
  const { id } = added.entry;
  vault.updateEntryMeta(id, { policy: 'autofill', exactOriginOnly: false });
  const active = vault.approve(vault.request(scope), id);
  const replaced = await vault.replaceViaPrompt(driver, id);
  assert(replaced.status === 'saved');
  assert.equal(replaced.entry.exactOriginOnly, false);
  assert.equal(replaced.entry.policy, 'ask');
  assert.throws(() => vault.consume(active, scope, () => undefined));
});

test('重新录入保留仅人工接管策略，另一实例的旧授权同步核销也被拒绝', async () => {
  const { vault, open } = fixture();
  const added = await vault.addViaPrompt(driver);
  assert(added.status === 'saved');
  const { id } = added.entry;
  const active = vault.approve(vault.request(scope), id);
  open().updateEntryMeta(id, { policy: 'manual_only' });
  const applied = vi.fn(() => undefined);
  assert.throws(() => vault.consume(active, scope, applied), /凭证授权无效/);
  assert.equal(applied.mock.calls.length, 0);
  const replaced = await vault.replaceViaPrompt(driver, id);
  assert(replaced.status === 'saved');
  assert.equal(replaced.entry.policy, 'manual_only');
  assert.equal(open().listEntries()[0]?.policy, 'manual_only');
});

test('拒绝把模拟密码嵌入别名或沿用为新口令，拒绝后旧条目仍可用', () => {
  const { vault, open } = fixture();
  const id = vault.save(scope.origin, data);
  vault.updateEntryMeta(id, { alias: '原有别名' });
  const before = vault.listEntries();
  assert.throws(() => vault.updateEntryMeta(id, { alias: '前缀' + data.password.trim() + '后缀' }));
  assert.throws(() => vault.save(scope.origin, { ...data, password: '原有别名' }, id));
  assert.deepEqual(open().listEntries(), before);
  let ok = false;
  vault.consume(vault.approve(vault.request(scope), id), scope, secret => {
    ok = secret.password === data.password;
  });
  assert.equal(ok, true);
});

test('撤销授权将自动代填退回每次确认，仅人工接管保持不变', () => {
  const { vault } = fixture();
  const auto = vault.save(scope.origin, data);
  const manual = vault.save(scope.origin, data);
  vault.updateEntryMeta(auto, { policy: 'autofill' });
  vault.updateEntryMeta(manual, { policy: 'manual_only' });
  assert.equal(vault.revokeEntryGrants(auto).policy, 'ask');
  assert.equal(vault.revokeEntryGrants(manual).policy, 'manual_only');
  const policies = new Map(vault.listEntries().map(entry => [entry.id, entry.policy]));
  assert.equal(policies.get(auto), 'ask');
  assert.equal(policies.get(manual), 'manual_only');
});

test('别名短值阈值边界不误伤普通别名，等值与 >=4 子串拒绝且索引和密文不变', () => {
  const { vault, root } = fixture();
  const shortSecret = { username: 'abc', password: 'xyz' };
  const id = vault.save(scope.origin, shortSecret);
  // 3 字符值仅全等拦截，嵌入长别名不拦截（A2-05 建议 >=4 子串阈值，防短值误判）
  assert.throws(() => vault.updateEntryMeta(id, { alias: 'xyz' }));
  vault.updateEntryMeta(id, { alias: '前缀xyz后缀' });
  assert.throws(() => vault.updateEntryMeta(id, { alias: 'abc' }));
  vault.updateEntryMeta(id, { alias: 'abc-login' });

  const strong = { username: 'root', password: 'Sup3rSecret99' };
  const id2 = vault.save(scope.origin, strong);
  assert.throws(() => vault.updateEntryMeta(id2, { alias: 'my-root-login' }));
  assert.throws(() => vault.updateEntryMeta(id2, { alias: 'xSup3rSecret99y' }));
  vault.updateEntryMeta(id2, { alias: '生产只读库' });

  const beforeRows = vault.listEntries();
  const dir = path.join(root, 'vault');
  const beforeIndex = fs.readFileSync(path.join(dir, 'index.json'));
  const beforeBins = new Map(fs.readdirSync(dir).filter(f => f.endsWith('.bin')).map(f => [f, fs.readFileSync(path.join(dir, f))]));
  assert.throws(() => vault.updateEntryMeta(id2, { alias: '别名-Sup3rSecret99-尾' }));
  assert.deepEqual(vault.listEntries(), beforeRows);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'index.json')), beforeIndex);
  for (const [f, bytes] of beforeBins) assert.ok(fs.readFileSync(path.join(dir, f)).equals(bytes));
});

test('替换写索引失败时旧密文旧索引与旧授权全部保留、无临时文件残留；取消录入不改授权', async () => {
  const { vault, open, root, storage } = fixture();
  const id = vault.save(scope.origin, data);
  const oldActive = vault.approve(vault.request(scope), id);
  vault.updateEntryMeta(id, { policy: 'autofill', alias: '原别名' });
  const beforeRows = open().listEntries();
  const dir = path.join(root, 'vault');
  const beforeIndex = fs.readFileSync(path.join(dir, 'index.json'));
  const beforeBin = fs.readFileSync(path.join(dir, id + '.bin'));

  const realRename = fs.renameSync.bind(fs);
  vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
    if (String(dest).endsWith('index.json')) throw new Error('模拟索引替换失败');
    return realRename(src, dest);
  });
  assert.throws(() => vault.save(scope.origin, { username: 'new@example.invalid', password: 'new-secret-value' }, id));
  vi.restoreAllMocks();

  assert.deepEqual(open().listEntries(), beforeRows);
  assert.ok(fs.readFileSync(path.join(dir, 'index.json')).equals(beforeIndex));
  assert.ok(fs.readFileSync(path.join(dir, id + '.bin')).equals(beforeBin));
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
  // 失败前签发的旧授权仍然能取到旧秘密（替换未成功，不得提前核销旧授权或换密文）
  let got: string | null = null;
  vault.consume(oldActive, scope, secret => { got = secret.password; });
  assert.equal(got, data.password);
  void storage;

  // 取消替换（driver 返回 cancelled）不改策略、密文和授权
  const beforeCancelBin = fs.readFileSync(path.join(dir, id + '.bin'));
  const cancelledDriver = { prompt: async () => ({ status: 'cancelled' as const }) };
  const res = await vault.replaceViaPrompt(cancelledDriver, id);
  assert.equal(res.status, 'cancelled');
  assert.ok(fs.readFileSync(path.join(dir, id + '.bin')).equals(beforeCancelBin));
  assert.equal(open().listEntries()[0]?.policy, 'autofill');
  vault.consume(vault.approve(vault.request(scope), id), scope, secret => { assert.equal(secret.username, data.username); });
});

test('别名拦截明文账号、密码及其去空白变体，索引保持脱敏', async () => {
  const { vault, root } = fixture();
  const added = await vault.addViaPrompt(driver);
  assert(added.status === 'saved');
  const { id } = added.entry;
  const indexFile = path.join(root, 'vault', 'index.json');
  for (const alias of [data.username, data.password, data.password.trim()]) {
    assert.throws(() => vault.updateEntryMeta(id, { alias }));
  }
  for (const alias of [data.username, data.password.trim()]) {
    assert.equal((await vault.addViaPrompt({ prompt: async () => ({ ...submitted, alias }) })).status, 'failed');
  }
  const raw = fs.readFileSync(indexFile, 'utf8');
  assert(!raw.includes(data.username) && !raw.includes(data.password.trim()));
  assert.equal(vault.listEntries()[0].alias, 'Demo');
});

test('外部删除密文后的孤儿索引在下一次列举时自动清理', () => {
  const { vault, root } = fixture();
  const first = vault.save(scope.origin, data);
  const second = vault.save(scope.origin, data);
  assert.equal(vault.listEntries().length, 2);
  const indexFile = path.join(root, 'vault', 'index.json');
  assert.equal(JSON.parse(fs.readFileSync(indexFile, 'utf8')).entries.length, 2);
  fs.unlinkSync(path.join(root, 'vault', first + '.bin'));
  assert.deepEqual(vault.listEntries().map((entry) => entry.id), [second]);
  const stored = JSON.parse(fs.readFileSync(indexFile, 'utf8')).entries.map((entry: { id: string }) => entry.id);
  assert.deepEqual(stored, [second]);
});

test('录入助手探测异常不误判本机加密不可用', () => {
  const { vault } = fixture();
  const broken = { prompt: async () => ({ status: 'cancelled' as const }), available: () => { throw Error('probe'); } };
  assert.deepEqual(vault.getStatus(broken), { available: true, count: 0, promptAvailable: false });
  assert.equal(vault.getStatus({ prompt: async () => ({ status: 'cancelled' as const }) }).promptAvailable, true);
});

test('临时录入取消或超时不签发引用也不落盘', async () => {
  const { vault, root } = fixture();
  for (const status of ['cancelled', 'timeout'] as const) {
    const result = await vault.captureTemporaryViaPrompt({ prompt: async () => ({ status }) }, scope);
    assert.equal(result.status, status);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('异步核销先于等待，逐键核对作用域并清零临时密文', async () => {
  const { vault, storage } = fixture();
  const spy = vi.spyOn(storage, 'encryptString');
  const grant = () => vault.approveTemporary(vault.request(scope), data);
  for (const key of Object.keys(scope)) {
    const ref = grant();
    const sealed = spy.mock.results.at(-1)!.value as Buffer;
    assert.ok(sealed.some(Boolean));
    const apply = vi.fn();
    await assert.rejects(vault.consumeAsync(ref, { ...scope, [key]: key === 'action' ? 'login' :
      key === 'origin' ? 'https://other.invalid' : 'other' }, apply));
    assert.equal(apply.mock.calls.length, 0);
    assert.ok(sealed.every(b => b === 0));
  }
  const ref = grant();
  const gate = Promise.withResolvers<void>();
  const apply = vi.fn(async () => { await gate.promise; throw Error(data.password); });
  const first = vault.consumeAsync(ref, scope, apply);
  await assert.rejects(vault.consumeAsync(ref, scope, apply));
  assert.equal(apply.mock.calls.length, 1);
  assert.deepEqual(vault.getSessionSecrets('one'), Object.values(data));
  assert.deepEqual(vault.getSessionSecrets('two'), []);
  gate.resolve();
  await assert.rejects(first, (err: Error) => !err.message.includes(data.password) && !err.cause);
  for (const clear of [() => vault.revokeSession('one'), () => vault.revokeAll(), () => vault.dispose()]) {
    vault.consume(grant(), scope, () => undefined);
    assert.equal(vault.getSessionSecrets('one').length, 2);
    clear();
    assert.deepEqual(vault.getSessionSecrets('one'), []);
  }
});

test('异步核销已存账号同样单次、回传登记号，并拒收请求引用与手动策略索引', async () => {
  const { vault, root } = fixture();
  const id = vault.save(scope.origin, data);
  vault.updateEntryMeta(id, { alias: 'Demo' });
  const seen = vi.fn(async (value: typeof data, meta: { temporary: boolean; entryId?: string }) => ({ value, meta }));
  const ref = vault.approve(vault.request(scope), id);
  const result = await vault.consumeAsync(ref, scope, seen);
  assert.deepEqual(result, { value: data, meta: { temporary: false, entryId: id } });
  await assert.rejects(vault.consumeAsync(ref, scope, seen));
  assert.equal(seen.mock.calls.length, 1);
  await assert.rejects(vault.consumeAsync(vault.request(scope), scope, seen));
  assert.equal(seen.mock.calls.length, 1);
  assert.deepEqual(vault.getSessionSecrets(scope.sessionId), Object.values(data));
  // 索引被外部改成只允许人工接管：已签发的授权引用核销时仍须拒绝。
  const manual = vault.approve(vault.request(scope), id);
  const indexFile = path.join(root, 'vault', 'index.json');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as { entries: Array<{ policy: string }> };
  index.entries[0]!.policy = 'manual_only';
  fs.writeFileSync(indexFile, JSON.stringify(index));
  await assert.rejects(vault.consumeAsync(manual, scope, seen), /凭证授权无效/);
  assert.equal(seen.mock.calls.length, 1);
});

test('应用和 HTTPS 共用 v1 密文及索引，桌面撤销覆盖待决和已签发且不伤网页', () => {
  const { root, vault, open, storage } = fixture();
  const desktop = { ...scope, origin: 'app://wechat', pageId: 'desktop:0xab', documentId: 'pid:7' };
  const web = vault.save(scope.origin, data);
  const id = vault.save(desktop.origin, data);
  vault.listEntries();
  const read = (file: string) => fs.readFileSync(path.join(root, 'vault', file));
  assert.equal(JSON.parse(read('index.json').toString()).version, 1);
  for (const entry of [id, web]) assert.equal(JSON.parse(storage.decryptString(read(entry + '.bin'))).version, 1);
  assert.equal(open().list().length, 2);
  const pending = vault.request(desktop);
  const granted = vault.approve(vault.request(desktop), id);
  const untouched = vault.approve(vault.request(scope), web);
  vault.revokePagePrefix('desktop:');
  assert.throws(() => vault.approve(pending, id));
  assert.throws(() => vault.consume(granted, desktop, () => {}));
  assert.throws(() => vault.request({ ...desktop, action: 'login' }));
  vault.consume(untouched, scope, secret => { assert.deepEqual(secret, data); });
});
