import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, vi } from 'vitest';
import { VaultService } from '../../src/host/vault-service.js';
import { VAULT_CHANNELS, createVaultActions, registerVaultHandlers } from '../../src/host/ipc/vault.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('十一个真实 IPC 通道验证窗口与严格入参，仅输出脱敏回执', async () => {
  const secrets = new Map<string, string>();
  const input = { status: 'submitted' as const, origin: 'https://demo.invalid', username: 'example-account', password: 'private-sample' };
  const prompt = vi.fn(async () => input);
  let root = '';
  let senderWindow: string | null = 'main';
  const pending = { id: 'vreq_' + randomUUID(), sessionId: 's', windowId: 'main' };
  const respondRequest = vi.fn(async () => ({ status: 'cancelled' as const, settled: true }));
  const h = createIpcTestHarness({
    workbench: ({ storageDir }) => {
      root = storageDir;
      const vault = new VaultService(root, {
        isEncryptionAvailable: () => true,
        encryptString: value => {
          const key = randomUUID();
          secrets.set(key, value);
          return Buffer.from(key);
        },
        decryptString: bytes => secrets.get(bytes.toString())!,
      });
      return {
        dragStagingDir: storageDir,
        workbenchLayout: { getWindowInfo: () => senderWindow && ({ windowId: senderWindow }) } as never,
        vault: { ...createVaultActions(vault, { prompt }, () => ({})),
          listForPage: (pageId: string, windowId: string) => ({ pageId, windowId }) as never,
          quickFill: async (_: unknown, windowId: string) => ({ ok: true, status: windowId }),
          listPendingRequests: () => [pending] as never, respondRequest },
      };
    },
  });
  try {
    const channels = Object.values(VAULT_CHANNELS);
    assert.deepEqual(channels, ['getStatus','list','addViaPrompt','replaceViaPrompt','updateMeta','delete','revokeGrants','listPendingRequests','respondRequest','listForPage','quickFill']
      .map(name => 'jiushililu:vault:' + name));
    const call = async (i: number, arg?: unknown) => {
      const reply = await h.invoke(channels[i], arg);
      assert(reply.ok, JSON.stringify(reply));
      assert(!JSON.stringify(reply).includes(input.username) && !JSON.stringify(reply).includes(input.password));
      return reply.data;
    };
    assert.deepEqual(await call(0), { available: true, promptAvailable: true, count: 0 });
    const query = { sessionId: 's' };
    const answer = { ...query, requestId: pending.id, mode: 'cancel' };
    assert.deepEqual(await call(7, query), [pending]);
    assert.deepEqual(await call(8, answer), { status: 'cancelled', settled: true });
    assert.deepEqual(respondRequest.mock.calls, [[answer, 'main']]);
    senderWindow = 'other';
    assert.deepEqual(await call(7, query), []);
    const page = { pageId: 'p' };
    const fill = { ...page, documentId: 'd', mode: 'add', action: 'fill' };
    assert.deepEqual(await call(9, page), { ...page, windowId: 'other' });
    assert.deepEqual(await call(10, fill), { ok: true, status: 'other' });
    for (const [i, raw] of [[9, page], [10, fill]] as const) {
      for (const extra of [{ username: 'x' }, { password: 'x' }, { pageId: ' p' }, { origin: input.origin }])
        assert.equal((await h.invoke(channels[i], { ...raw, ...extra })).ok, false);
    }
    senderWindow = null;
    assert.equal((await h.invoke(channels[9], page)).ok, false);
    assert.equal((await h.invoke(channels[10], fill)).ok, false);
    assert.equal((await h.invoke(channels[7], query)).ok, false);
    assert.equal((await h.invoke(channels[8], answer)).ok, false);
    senderWindow = 'main';
    assert.equal((await h.invoke(channels[8], { ...answer, mode: 'select', entryId: 'bad' })).ok, false);
    await call(2);
    const [{ id }] = await call(1) as { id: string }[];
    const dir = path.join(root, 'vault');
    const snapshot = () => fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name)));
    const before = snapshot();
    assert.equal(before.length, 2);
    for (const [i, channel] of channels.entries()) {
      const arg = i === 7 ? query : i === 8 ? answer : i < 3 ? {} : i === 4 ? { id, patch: { alias: 'Demo' } } : { id };
      assert.equal((await h.invoke(channel, arg, { senderFrame: null })).ok, false);
      for (const bad of [{ ...arg, password: input.password }, { ...arg, extra: true }]) {
        const reply = await h.invoke(channel, bad);
        assert(!reply.ok && !JSON.stringify(reply).includes(input.password));
      }
      assert.deepEqual(snapshot(), before);
    }
    assert.equal((await h.invoke(channels[4], { id, patch: { password: input.password } })).ok, false);
    assert.equal((await h.invoke(channels[4], { id, patch: {} })).ok, false);
    assert.equal((await h.invoke(channels[4], { id, patch: { alias: input.username } })).ok, false);
    assert.deepEqual(snapshot(), before);
    assert.equal(prompt.mock.calls.length, 1);
    for (const name of ['decrypt','read','getSecret','consume']) {
      await assert.rejects(async () => h.invoke('jiushililu:vault:' + name), /未注册/);
    }
    await call(3, { id });
    const updated = await call(4, { id, patch: { policy: 'autofill' } }) as { policy: string };
    assert.equal(updated.policy, 'autofill');
    const revoked = await call(6, { id }) as { policy: string; recentUsage: Array<{ action: string }> };
    assert.equal(revoked.policy, 'ask');
    assert.equal(revoked.recentUsage[0]?.action, 'revoke');
    await call(5, { id });
    assert.deepEqual(await call(1), []);
  } finally {
    await h.cleanupAsync();
  }
});

test('未提供窗口解析器的凭证通道失败关闭', () => {
  const handlers = new Map<string, (sender: unknown, raw: unknown) => unknown>();
  registerVaultHandlers(
    ((channel: string, handler: (sender: unknown, raw: unknown) => unknown) => {
      handlers.set(channel, handler);
    }) as never,
    ((schema: { parse(value: unknown): unknown }, raw: unknown) => schema.parse(raw)) as never,
    { listPendingRequests: vi.fn(() => []), respondRequest: vi.fn() } as never,
  );
  const sender = { id: 7 };
  assert.throws(() => handlers.get(VAULT_CHANNELS.VAULT_LIST_PENDING_REQUESTS)!(sender, { sessionId: 's' }));
  assert.throws(() => handlers.get(VAULT_CHANNELS.VAULT_RESPOND_REQUEST)!(sender, {
    sessionId: 's', requestId: 'vreq_' + randomUUID(), mode: 'cancel',
  }));
  assert.throws(() => handlers.get(VAULT_CHANNELS.VAULT_LIST_FOR_PAGE)!(sender, { pageId: 'p' }));
  assert.throws(() => handlers.get(VAULT_CHANNELS.VAULT_QUICK_FILL)!(sender, {
    pageId: 'p', documentId: 'd', mode: 'add', action: 'fill',
  }));
});
