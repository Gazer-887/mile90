import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/core/errors.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type { StoragePort } from '../../src/core/ports.js';
import { createTestHostRuntime, HostAppRuntime } from '../../src/host/app-runtime.js';
import {
  SharedWin32CredentialPort, WIN32_CREDMAN_FAILURE_DETAIL, Win32CredManCredentialPort,
  type PowerShellRunner,
} from '../../src/host/credential-win32.js';
import { IPC_CHANNELS as C } from '../../src/host/ipc-channels.js';
import { registerProviderConfigHandlers } from '../../src/host/ipc/provider.js';
import { ProviderExtrasStore } from '../../src/host/runtime/provider-extras-store.js';
import {
  accountCredentialSlotId as slot, computeKeyFingerprint, ProviderAccountStore,
} from '../../src/host/runtime/provider-account-store.js';
import type { ProviderAccountPublic, ProviderConfigPublic } from '../../src/shared/contracts.js';
import type { DesktopBridge } from '../../src/shared/desktop.js';
import '../../src/preload/index.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

const electronMock = vi.hoisted(() => ({
  exposed: new Map<string, unknown>(),
  invoke: vi.fn(async (_channel: string, _payload?: unknown): Promise<unknown> => ({ ok: true, data: null })),
}));
vi.mock('electron', () => ({
  ipcRenderer: {
    on: () => {},
    removeListener: () => {},
    invoke: electronMock.invoke,
  },
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => electronMock.exposed.set(key, value),
  },
  webUtils: { getPathForFile: () => '' },
}));

const providerId = 'opencode-go';
const target = { providerId, accountId: 'default' };
const dedicated = slot(providerId, 'default');
const oldKey = 'fixture-old-credential';
const newKey = 'fixture-new-credential';
const secondaryText = 'fixture-secondary-credential';
const config = {
  id: providerId, presetId: providerId, name: 'OpenCode Go', protocol: 'openai-compatible',
  baseUrl: 'https://opencode.ai/inference/go/openai/v1', createNew: true,
  defaultModelId: 'sample', models: ['sample'],
};
const stateKey = 'provider_accounts_v1';

function memoryPort() {
  const keys = new Map<string, string>();
  return {
    keys,
    hasKey: vi.fn(async (id: string) => keys.has(id.toLowerCase())),
    getKey: vi.fn(async (id: string) => keys.get(id.toLowerCase()) ?? null),
    setKey: vi.fn(async (id: string, key: string) => { keys.set(id.toLowerCase(), key); }),
    deleteKey: vi.fn(async (id: string) => { keys.delete(id.toLowerCase()); }),
  };
}

function fixture() {
  const system = memoryPort();
  const legacy = memoryPort();
  const migrateKey = vi.fn(async (id: string, key: string) => {
    await system.setKey(id, key);
    return key;
  });
  const credentials = new SharedWin32CredentialPort(
    { ...system, migrateKey } as unknown as Win32CredManCredentialPort,
    { ...legacy, legacyPathFor: id => id + '.cred.json' },
  );
  const state = new Map<string, unknown>();
  const storage = {
    getAppState: (id: string) => state.get(id),
    setAppState: (id: string, value: unknown) => { state.set(id, value); },
    getProviderConfig: vi.fn<StoragePort['getProviderConfig']>(() => null),
  };
  return { system, legacy, credentials, storage, state, store: new ProviderAccountStore(storage, credentials) };
}

const storedRow = (id: string): Omit<ProviderConfigPublic, 'hasApiKey'> => ({
  id, name: 'OpenCode Go', protocol: 'openai-compatible',
  baseUrl: 'https://opencode.ai/inference/go/openai/v1', defaultModelId: 'sample',
  updatedAt: new Date().toISOString(),
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  electronMock.invoke.mockImplementation(async () => ({ ok: true, data: null }));
  while (cleanup.length) cleanup.pop()?.();
});

function runtimeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-accounts-'));
  cleanup.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, TEST_DIR_MARKER_FILE), 'ok\n');
  const raw = memoryPort();
  const runtime = createTestHostRuntime({ kind: 'desktop', explicitDataDir: tmp, credentialPort: raw });
  cleanup.push(() => runtime.dispose());
  const handlers = new Map<string, (sender: unknown, input: unknown) => unknown>();
  registerProviderConfigHandlers((channel, handler) => { handlers.set(channel, handler); },
    (schema, input) => schema.parse(input), runtime.service);
  const results: unknown[] = [];
  async function invoke<T = unknown>(channel: string, input?: unknown): Promise<T> {
    const result = await handlers.get(channel)!(null, input);
    results.push(result);
    return result as T;
  }
  return { runtime, raw, invoke, results, state: () => runtime.storage.getAppState(stateKey) };
}

it('仅历史默认账号回落，列举不读取密钥，迁移失败不丢旧副本', async () => {
  const { store, system, legacy } = fixture();
  legacy.keys.set(providerId, oldKey);
  expect(await store.listAccounts(providerId)).toMatchObject([{
    id: 'default', label: '默认账号', enabled: true, priority: 0, usesLegacySlot: true,
    hasApiKey: true, keyFingerprint: null,
  }]);
  expect(legacy.getKey).not.toHaveBeenCalled();
  const extra = await store.saveAccount({ providerId, label: '副账号' });
  expect(await store.getAccountKey(providerId, extra.id)).toBeNull();
  expect(legacy.getKey).not.toHaveBeenCalledWith(providerId);
  system.setKey.mockRejectedValueOnce(new Error('migration failed'));
  expect(await store.getAccountKey(providerId, 'DEFAULT')).toBe(oldKey);
  expect(legacy.keys.get(providerId)).toBe(oldKey);
  expect(await store.getPrimaryKey(providerId)).toBe(oldKey);
  expect(system.keys.get(providerId)).toBe(oldKey);
  expect(legacy.keys.has(providerId)).toBe(false);
});

it('写入失败不删旧键，清理失败优先新键，重试后持久退役', async () => {
  const { store, system, legacy, storage } = fixture();
  system.keys.set(providerId, oldKey);
  system.setKey.mockRejectedValueOnce(new Error('write failed'));
  await expect(store.setDefaultAccountKey(providerId, newKey)).rejects.toThrow('write failed');
  expect(system.deleteKey).not.toHaveBeenCalled();
  expect(legacy.deleteKey).not.toHaveBeenCalled();
  expect(await store.getPrimaryKey(providerId)).toBe(oldKey);
  expect(store.isLegacyRetired(providerId)).toBe(false);
  system.deleteKey.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(store.setDefaultAccountKey(providerId, newKey)).rejects.toThrow('cleanup failed');
  expect(system.setKey).toHaveBeenCalledWith(dedicated, newKey);
  expect(system.setKey.mock.invocationCallOrder[1]!).toBeLessThan(system.deleteKey.mock.invocationCallOrder[0]!);
  expect(system.keys.get(providerId)).toBe(oldKey);
  expect(store.isLegacyRetired(providerId)).toBe(false);
  expect(await store.getPrimaryKey(providerId)).toBe(newKey);
  await store.setDefaultAccountKey(providerId, newKey);
  expect(system.keys.has(providerId)).toBe(false);
  expect(new ProviderAccountStore(storage, system).isLegacyRetired('OpenCode-Go')).toBe(true);
  expect(await store.listAccounts(providerId)).toMatchObject([{ keyFingerprint: '••••tial', usesLegacySlot: false }]);
});

it.each(['key', 'account', 'defaultKey'])('删除 %s 后裸键重新出现也不会复活', async mode => {
  const { system, store, storage, credentials } = fixture();
  system.keys.set(providerId, oldKey);
  system.keys.set(dedicated, newKey);
  if (mode === 'key') await store.deleteAccountKey(target);
  else if (mode === 'account') expect(await store.deleteAccount(target)).toEqual({ deleted: true });
  else await store.deleteDefaultAccountKey(providerId);
  expect(system.keys.size).toBe(0);
  system.keys.set(providerId, oldKey);
  const restarted = new ProviderAccountStore(storage, credentials);
  expect(restarted.isLegacyRetired('OpenCode-Go')).toBe(true);
  expect(await restarted.getAccountKey(providerId, 'default')).toBeNull();
  expect(await restarted.getPrimaryKey(providerId)).toBeNull();
  expect(await restarted.hasAnyKey(providerId)).toBe(false);
  expect(system.getKey).not.toHaveBeenCalledWith(providerId);
  expect(system.hasKey).not.toHaveBeenCalledWith(providerId);
});

it('Win32 删除旧副本失败必须抛错且不移走系统键', async () => {
  const { legacy, system, credentials } = fixture();
  legacy.keys.set(providerId, oldKey);
  system.keys.set(providerId, newKey);
  legacy.deleteKey.mockRejectedValueOnce(new Error('locked'));
  await expect(credentials.deleteKey(providerId)).rejects.toThrow('locked');
  expect(system.deleteKey).not.toHaveBeenCalled();
  expect(await credentials.getKey(providerId)).toBe(newKey);
  expect(legacy.keys.get(providerId)).toBe(oldKey);
});

it('并发保存不覆盖，按优先级再按账号 ID 选用启用密钥', async () => {
  const { store } = fixture();
  const created = await Promise.all([3, 1, 1].map((priority, i) =>
    store.saveAccount({ providerId, label: String(i), priority, apiKey: 'fixture-' + i })));
  const ids = created.slice(1).map(a => a.id).sort();
  expect((await store.listActiveAccounts(providerId)).map(a => a.id)).toEqual([...ids, created[0]!.id]);
  await store.saveAccount({ providerId, accountId: ids[0]!.toUpperCase(), label: '暂停', enabled: false });
  expect(await store.getPrimaryKey(providerId)).toBe(await store.getAccountKey(providerId, ids[1]!));
});

it.each([false, true])('新建全程不探测同名裸键，写库后瞬时失败=%s', async fail => {
  const { invoke, runtime, raw } = runtimeFixture();
  await invoke(C.PROVIDER_CONFIG_SAVE, config);
  const id = providerId + '-2';
  raw.keys.set(id, oldKey);
  const logical = runtime.credentialPort.hasKey.bind(runtime.credentialPort);
  let injected = false;
  vi.spyOn(runtime.credentialPort, 'hasKey').mockImplementation(async name => {
    if (fail && name === id && !injected) {
      injected = true;
      expect(runtime.storage.getProviderConfig(id)?.id).toBe(id);
      throw new Error('after insert');
    }
    return logical(name);
  });
  expect(await invoke(C.PROVIDER_CONFIG_SAVE, config)).toMatchObject({
    id, hasApiKey: false, accounts: [{ id: 'default', hasApiKey: false, usesLegacySlot: false }],
  });
  expect(injected).toBe(fail);
  expect(await runtime.credentialPort.getKey(id)).toBeNull();
  for (const probe of [raw.hasKey, raw.getKey]) {
    expect(probe).toHaveBeenCalledWith(slot(id, 'default'));
    expect(probe).not.toHaveBeenCalledWith(id);
  }
  expect(raw.keys.get(id)).toBe(oldKey);
});

it('配置未落库只回滚本次新建池，保留既有账号', async () => {
  const { runtime, state, invoke } = runtimeFixture();
  const save = vi.spyOn(runtime.service, 'saveProviderConfig').mockRejectedValue(new Error('insert failed'));
  await expect(invoke(C.PROVIDER_CONFIG_SAVE, config)).rejects.toThrow('insert failed');
  expect(state()).toEqual({ version: 1, pools: {} });
  const extra = await invoke<ProviderAccountPublic>(C.PROVIDER_ACCOUNT_SAVE, { providerId, label: '已有' });
  await expect(invoke(C.PROVIDER_CONFIG_SAVE, config)).rejects.toThrow('insert failed');
  const accounts = await invoke<ProviderAccountPublic[]>(C.PROVIDER_ACCOUNT_LIST, { providerId });
  expect(accounts).toContainEqual(extra);
  expect(accounts[0]).toMatchObject({ id: 'default', usesLegacySlot: true });
  expect(save).toHaveBeenCalledTimes(2);
});

it('默认供应商退役后不再回落 DeepSeek，外部调用不能借用内部槽位', async () => {
  const { runtime, raw } = runtimeFixture();
  const port = runtime.credentialPort;
  raw.keys.set('deepseek', oldKey);
  expect(await port.hasKey('default')).toBe(true);
  expect(await port.getKey('default')).toBe(oldKey);
  await port.deleteKey('default');
  expect(await port.hasKey('default')).toBe(false);
  expect(await port.getKey('default')).toBeNull();
  expect(raw.keys.get('deepseek')).toBe(oldKey);
  for (const id of [dedicated, 'PLGSIG_test', 'firecrawl_api_key', 'web_firecrawl']) {
    await expect(port.getKey(id)).rejects.toThrow();
  }
});

it('双实例各两账号隔离，IPC 与元数据无明文，删除只清理所属实例', async () => {
  const { raw, invoke, results, runtime, state } = runtimeFixture();
  const secrets: string[] = [];
  const slots = new Set<string>();
  for (const index of [0, 1]) {
    const saved = await invoke<ProviderConfigPublic>(C.PROVIDER_CONFIG_SAVE, config);
    const id = index ? providerId + '-2' : providerId;
    expect(saved.id).toBe(id);
    const apiKey = 'short-' + index;
    const secondary = newKey + index;
    secrets.push(apiKey, secondary);
    expect(await invoke(C.PROVIDER_ACCOUNT_SET_KEY, { providerId: id, accountId: 'DEFAULT', apiKey }))
      .toMatchObject({ keyFingerprint: '••••' });
    const extra = await invoke<ProviderAccountPublic>(C.PROVIDER_ACCOUNT_SAVE, {
      providerId: id.toUpperCase(), label: '副账号', apiKey: secondary,
    });
    expect(extra.id).toMatch(/^acct_[a-f0-9]{8}$/);
    expect(extra.keyFingerprint).toBe(computeKeyFingerprint(secondary));
    for (const account of ['default', extra.id]) {
      const name = slot(id, account);
      expect(name).toMatch(/^plg_provider_acct_[a-f0-9]{40}$/);
      expect(name).toBe(slot(' ' + id.toUpperCase(), account.toUpperCase()));
      slots.add(name);
      expect(raw.keys.get(name)).toBe(account === 'default' ? apiKey : secondary);
    }
    expect(await runtime.credentialPort.getKey(id)).toBe(apiKey);
    expect(await invoke(C.PROVIDER_ACCOUNT_RESET_COOLDOWN, { providerId: id }))
      .toEqual(await invoke(C.PROVIDER_ACCOUNT_LIST, { providerId: id }));
  }
  expect(slots.size).toBe(4);
  await invoke(C.PROVIDER_CONFIG_LIST);
  for (const secret of secrets) expect(JSON.stringify([state(), results])).not.toContain(secret);
  raw.keys.set(providerId, oldKey);
  expect(await invoke(C.PROVIDER_CONFIG_DELETE, { providerId })).toEqual({ deleted: true });
  expect(raw.keys.size).toBe(2);
  expect(raw.keys.has(providerId)).toBe(false);
  expect(state()).toMatchObject({ version: 1, pools: { [providerId]: { legacyRetired: true, accounts: [] } } });
  // 墓碑保留：删除供应商后外部重注裸 providerId 也不能复活旧密钥。
  raw.keys.set(providerId, oldKey);
  expect(await runtime.credentialPort.getKey(providerId)).toBeNull();
  expect(await runtime.credentialPort.hasKey(providerId)).toBe(false);
  expect(await invoke(C.PROVIDER_KEY_HAS, { providerId })).toEqual({ providerId, hasKey: false });
  raw.keys.delete(providerId);
  expect(await runtime.credentialPort.getKey(providerId + '-2')).toBe(secrets[2]);
  expect(await invoke(C.PROVIDER_ACCOUNT_DELETE_KEY, { ...target, providerId: providerId + '-2' }))
    .toMatchObject({ hasApiKey: false });
  expect(await runtime.credentialPort.getKey(providerId + '-2')).toBe(secrets[3]);
  expect(await invoke(C.PROVIDER_ACCOUNT_DELETE, { ...target, providerId: providerId + '-2' }))
    .toEqual({ deleted: true });
});

it('严格校验拒绝保留槽位、非法路径、未知字段与越界输入', async () => {
  const { invoke, raw, state } = runtimeFixture();
  for (const invalid of [
    { providerId: 'PLG_test' }, { providerId: 'plgsig_x' }, { providerId: 'firecrawl_api_key' },
    { providerId: 'web_firecrawl' }, { providerId: '../escape' }, { providerId: 'CON' },
    { unexpected: true }, { label: ' ' }, { label: 'x'.repeat(65) }, { priority: 1000 },
    { accountId: 'x'.repeat(65) }, { accountId: '/' }, { apiKey: 'x'.repeat(4097) },
  ]) {
    await expect(invoke(C.PROVIDER_ACCOUNT_SAVE, { providerId, label: '账号', ...invalid })).rejects.toThrow();
  }
  expect(raw.setKey).not.toHaveBeenCalled();
  expect(state()).toBeUndefined();
});

function win32Harness() {
  const values = new Map<string, string>();
  const events: string[] = [];
  let failDeleteTarget: string | null = null;
  const runner: PowerShellRunner = async (script, stdin) => {
    const match = /FromBase64String\('([^']*)'\)/.exec(script);
    if (!match) return { code: 2, stdout: '', stderr: 'missing target' };
    const target = Buffer.from(match[1]!, 'base64').toString('utf8');
    if (script.includes('return "AQ==";')) {
      const has = (values.get(target)?.length ?? 0) > 0;
      return { code: 0, stdout: has ? 'FOUND AQ==' : 'MISS', stderr: '' };
    }
    if (script.includes('[Mile90CredMan]::Write(')) {
      values.set(target, stdin ?? '');
      return { code: 0, stdout: 'OK', stderr: '' };
    }
    if (script.includes('[Mile90CredMan]::Delete(')) {
      events.push('delete:' + target);
      if (failDeleteTarget === target) return { code: 1, stdout: '', stderr: 'CredDeleteW failed' };
      values.delete(target);
      return { code: 0, stdout: 'OK', stderr: '' };
    }
    const value = values.get(target) ?? '';
    return { code: 0, stdout: value ? 'FOUND ' + Buffer.from(value, 'utf8').toString('base64') : 'MISS', stderr: '' };
  };
  const port = new Win32CredManCredentialPort({ baseDataDir: os.tmpdir(), platform: 'win32', runner });
  return { port, values, events, failDelete: (target: string | null) => { failDeleteTarget = target; } };
}

function win32StoreFixture() {
  const h = win32Harness();
  const state = new Map<string, unknown>();
  let recording = false;
  const storage = {
    getAppState: (id: string) => state.get(id),
    setAppState: (id: string, value: unknown) => {
      if (recording && id === stateKey) {
        const record = value as { pools?: Record<string, { legacyRetired?: boolean }> };
        h.events.push(record.pools?.[providerId]?.legacyRetired === true ? 'persist:retired' : 'persist:legacy');
      }
      state.set(id, value);
    },
    getProviderConfig: vi.fn<StoragePort['getProviderConfig']>(() => null),
  };
  return {
    h, state, storage, store: new ProviderAccountStore(storage, h.port),
    setRecording: (on: boolean) => { recording = on; },
  };
}

it('槽位寻址命中固定 SHA-256 向量，Win32 probe 不复制密钥字节且不传 stdin', async () => {
  expect(slot('opencode-go', 'default')).toBe('plg_provider_acct_4e94bc269fb78b71979a716cd89c6b7b14f1de78');
  expect(slot(' OPENCODE-GO ', ' DEFAULT ')).toBe('plg_provider_acct_4e94bc269fb78b71979a716cd89c6b7b14f1de78');
  const scripts: string[] = [];
  let exists = false;
  const runner: PowerShellRunner = async (script, stdin) => {
    scripts.push(script);
    expect(stdin).toBeUndefined();
    if (!script.includes('return "AQ==";')) throw new Error('probe must use presence-only C#');
    return { code: 0, stdout: exists ? 'FOUND AQ==\n' : 'MISS\n', stderr: '' };
  };
  const port = new Win32CredManCredentialPort({ baseDataDir: os.tmpdir(), platform: 'win32', runner });
  expect(await port.hasKey('probe-only')).toBe(false);
  exists = true;
  expect(await port.hasKey('probe-only')).toBe(true);
  expect(scripts).toHaveLength(2);
  for (const script of scripts) {
    expect(script).toContain('Add-Type -TypeDefinition $source -Language CSharp');
    expect(script).toContain('CredReadW');
    expect(script).not.toContain('Marshal.Copy(cred.CredentialBlob');
    expect(script).not.toContain('legacyPath');
    expect(script).not.toContain('[Mile90CredMan]::Write(');
    expect(script).not.toContain('[Mile90CredMan]::Delete(');
  }
  const leakMarker = 'probe-secret-leak-marker';
  const bad = new Win32CredManCredentialPort({
    baseDataDir: os.tmpdir(), platform: 'win32',
    runner: async () => ({ code: 0, stdout: 'CORRUPT ' + leakMarker, stderr: '' }),
  });
  await expect(bad.hasKey('probe-only')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(bad.hasKey('probe-only')).rejects.toSatisfy(e =>
    e instanceof Error && !e.message.includes(leakMarker));
});

it('writeKey 遇真实 Win32 清理失败保留裸旧键且新专用键优先，重试后退役成功', async () => {
  const { h, store } = win32StoreFixture();
  const bareTarget = h.port.targetNameFor(providerId);
  const dedicatedTarget = h.port.targetNameFor(dedicated);
  await h.port.setKey(providerId, oldKey);
  h.failDelete(bareTarget);
  await expect(store.setDefaultAccountKey(providerId, newKey)).rejects.toMatchObject({
    code: 'UNSUPPORTED', detail: WIN32_CREDMAN_FAILURE_DETAIL,
  });
  expect(store.isLegacyRetired(providerId)).toBe(false);
  expect(h.values.get(bareTarget)).toBe(oldKey);
  expect(h.values.get(dedicatedTarget)).toBe(newKey);
  expect(await store.getAccountKey(providerId, 'default')).toBe(newKey);
  expect(await store.getPrimaryKey(providerId)).toBe(newKey);

  h.failDelete(null);
  await store.setDefaultAccountKey(providerId, newKey);
  expect(store.isLegacyRetired(providerId)).toBe(true);
  expect(h.values.has(bareTarget)).toBe(false);
  expect(h.values.get(dedicatedTarget)).toBe(newKey);
  expect(await store.getPrimaryKey(providerId)).toBe(newKey);
});

it('clear 严格按删裸槽位→落库退役→删专用槽位顺序，裸槽位删除失败绝不删专用键', async () => {
  const first = win32StoreFixture();
  await first.h.port.setKey(providerId, oldKey);
  await first.h.port.setKey(dedicated, newKey);
  expect(await first.store.getPrimaryKey(providerId)).toBe(newKey);
  first.setRecording(true);
  first.h.events.length = 0;
  await first.store.deleteAccountKey(target);
  const bareTarget = first.h.port.targetNameFor(providerId);
  const dedicatedTarget = first.h.port.targetNameFor(dedicated);
  const events = first.h.events.filter(e => e !== 'persist:legacy');
  expect(events.slice(0, 3)).toEqual([
    'delete:' + bareTarget, 'persist:retired', 'delete:' + dedicatedTarget,
  ]);
  expect(events.slice(3).every(e => e === 'persist:retired')).toBe(true);
  expect(first.h.values.size).toBe(0);
  expect(first.store.isLegacyRetired(providerId)).toBe(true);

  const second = win32StoreFixture();
  await second.h.port.setKey(providerId, oldKey);
  await second.h.port.setKey(dedicated, newKey);
  second.h.failDelete(bareTarget);
  await expect(second.store.deleteAccountKey(target)).rejects.toMatchObject({
    code: 'UNSUPPORTED', detail: WIN32_CREDMAN_FAILURE_DETAIL,
  });
  expect(second.store.isLegacyRetired(providerId)).toBe(false);
  expect(second.h.values.get(bareTarget)).toBe(oldKey);
  expect(second.h.values.get(dedicatedTarget)).toBe(newKey);
  expect(await second.store.getAccountKey(providerId, 'default')).toBe(newKey);

  second.h.failDelete(null);
  await second.store.deleteAccountKey(target);
  expect(second.h.values.size).toBe(0);
  await second.h.port.setKey(providerId, oldKey);
  expect(await second.store.getAccountKey(providerId, 'default')).toBeNull();
  expect(await second.store.getPrimaryKey(providerId)).toBeNull();
  expect(await second.store.hasAnyKey(providerId)).toBe(false);
});

it('legacyRetired 与 createNew 池的 Key/账号操作全程零接触裸槽位，整实例删除不误伤兄弟裸槽', async () => {
  const { store, system, legacy, state } = fixture();
  await store.initializeNewProviderPool(providerId);
  system.keys.set(providerId, oldKey);
  legacy.keys.set(providerId, 'legacy-copy-unrelated');
  system.keys.set(providerId + '-2', 'sibling-bare-key');

  expect(await store.listAccounts(providerId)).toMatchObject([
    { id: 'default', hasApiKey: false, usesLegacySlot: false },
  ]);
  expect(await store.getAccountKey(providerId, 'default')).toBeNull();
  expect(await store.deleteAccountKey(target)).toMatchObject({ hasApiKey: false });
  const secondary = await store.saveAccount({ providerId, label: '副账号', apiKey: secondaryText });
  expect(secondary.priority).toBe(1);
  expect(secondary.usesLegacySlot).toBe(false);
  expect(await store.getAccountKey(providerId, secondary.id)).toBe(secondaryText);
  expect(await store.deleteAccount({ providerId, accountId: secondary.id })).toEqual({ deleted: true });
  expect(await store.deleteAccount({ providerId, accountId: secondary.id })).toEqual({ deleted: false });

  // 删 Key/账号全流程对裸槽位零读、零写、零删，外部裸键原样保留。
  expect(system.keys.get(providerId)).toBe(oldKey);
  expect(legacy.keys.get(providerId)).toBe('legacy-copy-unrelated');
  for (const port of [system, legacy]) {
    for (const fn of [port.hasKey, port.getKey, port.setKey, port.deleteKey]) {
      expect(fn).not.toHaveBeenCalledWith(providerId);
    }
  }

  // 整实例删除清理本 ID 裸槽残留，但兄弟实例裸键与墓碑防复活保护不受影响。
  await store.deleteProviderAccounts(providerId);
  expect(system.keys.has(providerId)).toBe(false);
  expect(legacy.keys.has(providerId)).toBe(false);
  expect(system.keys.get(providerId + '-2')).toBe('sibling-bare-key');
  expect(state.get(stateKey)).toMatchObject({ pools: { [providerId]: { legacyRetired: true } } });
  system.keys.set(providerId, oldKey);
  expect(await store.getPrimaryKey(providerId)).toBeNull();
  expect(await store.hasAnyKey(providerId)).toBe(false);

  // 前提校准：同一套端口上的未退役历史池确实会读并清理裸槽位，证明上方零接触源于退役保护。
  const plain = fixture();
  plain.system.keys.set(providerId, oldKey);
  expect(await plain.store.hasAnyKey(providerId)).toBe(true);
  expect(await plain.store.getPrimaryKey(providerId)).toBe(oldKey);
  await plain.store.deleteDefaultAccountKey(providerId);
  expect(plain.system.keys.has(providerId)).toBe(false);
  expect(plain.store.isLegacyRetired(providerId)).toBe(true);
});

it('saveAccount 副账号默认 priority=1、局部更新不覆盖未传字段且返回不含明文 apiKey', async () => {
  const { store, system } = fixture();
  system.keys.set(providerId, oldKey);
  const created = await store.saveAccount({
    providerId, label: '  工作号  ', apiKey: newKey, enabled: false, priority: 7,
  });
  expect(created).toMatchObject({ label: '工作号', enabled: false, priority: 7, hasApiKey: true });
  expect(created).not.toHaveProperty('apiKey');
  expect(JSON.stringify(created)).not.toContain(newKey);
  expect(created.keyFingerprint).toBe(computeKeyFingerprint(newKey));

  const setKeyCalls = system.setKey.mock.calls.length;
  const updated = await store.saveAccount({
    providerId: ' OPENCODE-GO ', accountId: created.id.toUpperCase(), label: '改名',
  });
  expect(updated).toMatchObject({ id: created.id, label: '改名', enabled: false, priority: 7, hasApiKey: true });
  expect(system.setKey.mock.calls.length).toBe(setKeyCalls);
  expect(await store.getAccountKey(providerId, created.id)).toBe(newKey);

  const sibling = await store.saveAccount({ providerId, label: '默认优先级' });
  expect(sibling.priority).toBe(1);
  expect((await store.listAccounts(providerId)).find(a => a.id === 'default')?.priority).toBe(0);
  expect(await store.deleteAccount({ providerId, accountId: 'acct_deadbeef' })).toEqual({ deleted: false });
});

it('store 对 providerId 前后空格统一口径，rollback 在配置行存在时不误删池', async () => {
  const { store, storage, system } = fixture();
  system.keys.set(providerId, oldKey);
  const padded = '  OpenCode-Go  ';
  expect(await store.hasAnyKey(padded)).toBe(true);
  expect(await store.getPrimaryKey(padded)).toBe(oldKey);
  await store.saveAccount({ providerId: padded, label: '副' });
  const savedState = storage.getAppState(stateKey) as { pools: Record<string, unknown> };
  expect(Object.keys(savedState.pools)).toEqual([providerId]);
  expect(store.snapshotPool(' OpenCode-GO ')).toBeDefined();

  await store.initializeNewProviderPool(providerId);
  storage.getProviderConfig.mockReturnValueOnce(storedRow(providerId));
  await store.rollbackNewProviderPool(padded, undefined);
  expect(storage.getProviderConfig).toHaveBeenCalledWith('OpenCode-Go');
  expect(store.snapshotPool(providerId)).toBeDefined();

  storage.getProviderConfig.mockReturnValueOnce(null);
  await store.rollbackNewProviderPool(padded, undefined);
  expect(store.snapshotPool(providerId)).toBeUndefined();
});

it('SharedWin32CredentialPort.hasKey 只探测不迁移，旧副本探测异常不拖垮存在性判断', async () => {
  const storeHas = vi.fn(async (_id: string) => false);
  const storeGet = vi.fn(async (_id: string): Promise<string | null> => null);
  const migrateKey = vi.fn(async (_id: string, key: string) => key);
  const store = {
    hasKey: storeHas, getKey: storeGet, migrateKey, setKey: vi.fn(), deleteKey: vi.fn(),
  } as unknown as Win32CredManCredentialPort;
  const legacyHas = vi.fn(async (_id: string) => true);
  const legacyGet = vi.fn(async (_id: string): Promise<string | null> => oldKey);
  const legacyDelete = vi.fn(async (_id: string) => {});
  const shared = new SharedWin32CredentialPort(store, {
    hasKey: legacyHas, getKey: legacyGet, deleteKey: legacyDelete, legacyPathFor: id => id + '.json',
  });

  expect(await shared.hasKey(providerId)).toBe(true);
  legacyHas.mockRejectedValueOnce(new Error('legacy stat failed'));
  await expect(shared.hasKey(providerId)).resolves.toBe(false);
  storeHas.mockResolvedValueOnce(true);
  await expect(shared.hasKey(providerId)).resolves.toBe(true);
  expect(legacyHas).toHaveBeenCalledTimes(2);
  expect(storeGet).not.toHaveBeenCalled();
  expect(legacyGet).not.toHaveBeenCalled();
  expect(migrateKey).not.toHaveBeenCalled();
  expect(legacyDelete).not.toHaveBeenCalled();

  // 真正读取路径不吞解密错误；随后正常读取仍完成迁移与旧副本清理。
  legacyGet.mockRejectedValueOnce(new Error('decrypt broken'));
  await expect(shared.getKey(providerId)).rejects.toThrow('decrypt broken');
  await expect(shared.getKey(providerId)).resolves.toBe(oldKey);
  expect(migrateKey).toHaveBeenCalledTimes(1);
  expect(legacyDelete).toHaveBeenCalledWith(providerId);
});

it.each(['bareSlot', 'secondarySlot'] as const)(
  '删除供应商清理部分失败（%s）不复活、extras 照清且重试幂等收敛',
  async mode => {
    const { runtime, raw, invoke, state } = runtimeFixture();
    await invoke(C.PROVIDER_CONFIG_SAVE, {
      ...config, createNew: false, customHeaders: { 'X-Team': 'alpha' },
    });
    raw.keys.set(providerId, oldKey);
    raw.keys.set(dedicated, newKey);
    const secondary = await invoke<ProviderAccountPublic>(C.PROVIDER_ACCOUNT_SAVE, {
      providerId, label: '副账号', apiKey: secondaryText,
    });
    const secondarySlot = slot(providerId, secondary.id);
    expect(raw.keys.get(secondarySlot)).toBe(secondaryText);
    expect(raw.keys.get(dedicated)).toBe(newKey);

    const extrasDelete = vi.spyOn(ProviderExtrasStore.prototype, 'deleteProviderExtras');
    raw.deleteKey.mockImplementation(async id => {
      const key = id.toLowerCase();
      const shouldFail = mode === 'bareSlot' ? key === providerId : key === secondarySlot;
      if (shouldFail) {
        throw new CoreError('UNSUPPORTED', mode === 'bareSlot' ? 'credman bare locked' : 'secondary slot locked', {
          detail: WIN32_CREDMAN_FAILURE_DETAIL,
        });
      }
      raw.keys.delete(key);
    });

    await expect(invoke(C.PROVIDER_CONFIG_DELETE, { providerId })).rejects.toThrow(
      mode === 'bareSlot' ? 'credman bare locked' : 'secondary slot locked',
    );
    // 事实记录：model-and-attachments 先删配置行；凭据层失败如实上报且墓碑防裸键复活。
    expect(runtime.storage.getProviderConfig(providerId)).toBeNull();
    expect(extrasDelete).toHaveBeenCalledWith(providerId);
    expect(state()).toMatchObject({ pools: { [providerId]: { legacyRetired: true } } });

    if (mode === 'bareSlot') {
      expect(raw.keys.get(dedicated)).toBe(newKey);
      expect(raw.keys.get(secondarySlot)).toBe(secondaryText);
      raw.getKey.mockClear();
      expect(await runtime.credentialPort.getKey(providerId)).toBe(newKey);
      expect(raw.getKey).not.toHaveBeenCalledWith(providerId);
    } else {
      expect(raw.keys.has(providerId)).toBe(false);
      expect(raw.keys.has(dedicated)).toBe(false);
      expect(raw.keys.get(secondarySlot)).toBe(secondaryText);
      expect(await invoke<ProviderAccountPublic[]>(C.PROVIDER_ACCOUNT_LIST, { providerId })).toEqual([
        expect.objectContaining({
          id: secondary.id, hasApiKey: true, keyFingerprint: computeKeyFingerprint(secondaryText),
        }),
      ]);
      raw.keys.set(providerId, oldKey);
      raw.getKey.mockClear();
      expect(await runtime.credentialPort.getKey(providerId)).toBe(secondaryText);
      expect(raw.getKey).not.toHaveBeenCalledWith(providerId);
    }

    // 故障消除后重试：即使配置行已不在（deleted=false），清理钩子仍会跑完并收敛全部槽位。
    raw.deleteKey.mockImplementation(async id => { raw.keys.delete(id.toLowerCase()); });
    await expect(invoke(C.PROVIDER_CONFIG_DELETE, { providerId })).resolves.toEqual({ deleted: false });
    expect([...raw.keys.keys()].filter(k => k.startsWith('plg_provider_acct_'))).toEqual([]);
    expect(raw.keys.has(providerId)).toBe(false);
    expect(state()).toMatchObject({ pools: { [providerId]: { legacyRetired: true, accounts: [] } } });

    raw.keys.set(providerId, oldKey);
    expect(await runtime.credentialPort.getKey(providerId)).toBeNull();
    expect(await runtime.credentialPort.hasKey(providerId)).toBe(false);
    expect(await invoke(C.PROVIDER_KEY_HAS, { providerId })).toEqual({ providerId, hasKey: false });
  },
);

it('PROVIDER_KEY_* 与 CONFIG_DELETE 和 accountHandler 同口径拒绝保留前缀/路径非法/多余字段', async () => {
  const h = createIpcTestHarness();
  cleanup.push(() => h.cleanup());
  const goodId = 'edge-provider';
  const validKey = 'fixture-valid-edge-key';
  const save = await h.invoke(C.PROVIDER_CONFIG_SAVE, {
    id: goodId, name: 'Edge', protocol: 'openai-compatible',
    baseUrl: 'https://example.com/v1', defaultModelId: 'm1',
  });
  expect(save.ok).toBe(true);
  expect(await h.invoke(C.PROVIDER_KEY_SET, { providerId: goodId, apiKey: validKey })).toMatchObject({ ok: true });
  expect(await h.invoke(C.PROVIDER_KEY_HAS, { providerId: goodId })).toMatchObject({ ok: true, data: { hasKey: true } });
  expect(await h.runtime.credentialPort.getKey(goodId)).toBe(validKey);

  const beforePool = JSON.stringify(h.runtime.storage.getAppState(stateKey));
  const spies = [
    vi.spyOn(h.runtime.service, 'deleteProviderConfig'),
    vi.spyOn(h.runtime.service, 'hasProviderKey'),
    vi.spyOn(h.runtime.service, 'setProviderKey'),
    vi.spyOn(h.runtime.service, 'deleteProviderKey'),
  ];
  const badIds = [
    'CON', 'con', 'a..b', 'a/b', 'plg_x', 'PLG_X', 'plgsig_x', 'web_firecrawl', 'firecrawl_api_key',
  ];
  for (const providerIdBad of badIds) {
    expect((await h.invoke(C.PROVIDER_CONFIG_DELETE, { providerId: providerIdBad })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_KEY_SET, { providerId: providerIdBad, apiKey: newKey })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_KEY_HAS, { providerId: providerIdBad })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_KEY_DELETE, { providerId: providerIdBad })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_ACCOUNT_LIST, { providerId: providerIdBad })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_ACCOUNT_SAVE, { providerId: providerIdBad, label: 'x' })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_ACCOUNT_SET_KEY, { providerId: providerIdBad, accountId: 'default', apiKey: newKey })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_ACCOUNT_DELETE_KEY, { providerId: providerIdBad, accountId: 'default' })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_ACCOUNT_DELETE, { providerId: providerIdBad, accountId: 'default' })).ok).toBe(false);
    expect((await h.invoke(C.PROVIDER_ACCOUNT_RESET_COOLDOWN, { providerId: providerIdBad })).ok).toBe(false);
  }
  expect((await h.invoke(C.PROVIDER_ACCOUNT_SAVE, {
    providerId: goodId, label: 'x', ...{ extraField: true },
  })).ok).toBe(false);
  expect((await h.invoke(C.PROVIDER_KEY_SET, {
    providerId: goodId, apiKey: newKey, ...{ extraField: true },
  })).ok).toBe(false);

  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  expect(h.runtime.storage.getProviderConfig(goodId)).not.toBeNull();
  expect(await h.runtime.credentialPort.getKey(goodId)).toBe(validKey);
  expect(JSON.stringify(h.runtime.storage.getAppState(stateKey))).toBe(beforePool);
});

it('PROVIDER_KEY_HAS 在 mutate 队列内串行，不插队读取写入中途状态', async () => {
  const { runtime, raw, invoke } = runtimeFixture();
  await invoke(C.PROVIDER_CONFIG_SAVE, config);
  raw.setKey.mockClear();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  raw.setKey.mockImplementation(async (id, key) => {
    order.push('set:start');
    await gate;
    raw.keys.set(id.toLowerCase(), key);
    order.push('set:end');
  });
  const realHas = runtime.service.hasProviderKey.bind(runtime.service);
  vi.spyOn(runtime.service, 'hasProviderKey').mockImplementation(async id => {
    order.push('has');
    return realHas(id);
  });

  const writing = invoke(C.PROVIDER_KEY_SET, { providerId, apiKey: newKey });
  for (let i = 0; i < 50 && !order.includes('set:start'); i++) await Promise.resolve();
  expect(order).toEqual(['set:start']);
  const probing = invoke(C.PROVIDER_KEY_HAS, { providerId });
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(order).toEqual(['set:start']);

  release();
  const [writeRes, hasRes] = await Promise.all([writing, probing]);
  expect(writeRes).toMatchObject({ hasKey: true });
  expect(hasRes).toEqual({ providerId, hasKey: true });
  expect(order).toEqual(['set:start', 'set:end', 'has']);
});

it('全链路真入口：preload 桥 → ipcRenderer.invoke → 真 IPC 路由/SQLite/SafeStorage', async () => {
  const h = createIpcTestHarness();
  cleanup.push(() => h.cleanup());
  electronMock.invoke.mockImplementation(async (channel, payload) => h.invoke(channel, payload));
  const preloadBridge = electronMock.exposed.get('jiushililu') as DesktopBridge | undefined;
  if (!preloadBridge) throw new Error('preload bridge not exposed');
  const bridge: DesktopBridge = preloadBridge;

  const s1 = 'full-chain-secret-alpha-1234';
  const s2 = 'full-chain-secret-beta-5678';
  expect((await h.invoke(C.PROVIDER_CONFIG_SAVE, config)).ok).toBe(true);

  const initial = await bridge.listProviderAccounts(providerId);
  expect(initial).toMatchObject([{ id: 'default', hasApiKey: false, priority: 0, usesLegacySlot: false }]);
  const savedSecondary = await bridge.saveProviderAccount({
    providerId, label: '副号', apiKey: s2,
  });
  expect(savedSecondary).toMatchObject({ hasApiKey: true, priority: 1 });
  expect(savedSecondary).not.toHaveProperty('apiKey');
  const savedDefault = await bridge.setProviderAccountKey({
    providerId, accountId: 'default', apiKey: s1,
  });
  expect(savedDefault).toMatchObject({ hasApiKey: true, keyFingerprint: '••••1234' });
  expect(savedDefault).not.toHaveProperty('apiKey');

  // 前提校准：两枚密钥真实落盘可解、禁用默认账号后副号接管，且磁盘密文无明文。
  expect(await h.runtime.credentialPort.getKey(providerId)).toBe(s1);
  await bridge.saveProviderAccount({ providerId, accountId: 'default', label: '默认', enabled: false });
  expect(await h.runtime.credentialPort.getKey(providerId)).toBe(s2);
  await bridge.saveProviderAccount({ providerId, accountId: 'default', label: '默认', enabled: true });
  expect(await h.runtime.credentialPort.getKey(providerId)).toBe(s1);
  const credDir = h.runtime.layout.credentialsDir;
  const credFiles = fs.readdirSync(credDir).filter(name => name.endsWith('.cred.json'));
  expect(credFiles.length).toBeGreaterThanOrEqual(2);
  for (const name of credFiles) {
    const text = fs.readFileSync(path.join(credDir, name), 'utf8');
    expect(text).not.toContain(s1);
    expect(text).not.toContain(s2);
  }

  const listed = await bridge.listProviderAccounts(providerId);
  expect(listed).toHaveLength(2);
  expect(await bridge.resetProviderAccountCooldown({ providerId })).toEqual(listed);

  // 经 preload → 真路由 Zod .strict() 拒绝非法载荷，状态零变化。
  const beforeInvalid = JSON.stringify(h.runtime.storage.getAppState(stateKey));
  await expect(bridge.saveProviderAccount({
    providerId, label: '坏', ...{ extraField: true },
  })).rejects.toThrow();
  await expect(bridge.saveProviderAccount({ providerId, label: '坏', priority: 1000 })).rejects.toThrow();
  await expect(bridge.saveProviderAccount({ providerId, label: '   ' })).rejects.toThrow();
  await expect(bridge.listProviderAccounts('plg_reserved')).rejects.toThrow();
  expect(JSON.stringify(h.runtime.storage.getAppState(stateKey))).toBe(beforeInvalid);

  const deletedKey = await bridge.deleteProviderAccountKey({ providerId, accountId: 'default' });
  expect(deletedKey).toMatchObject({ id: 'default', hasApiKey: false, keyFingerprint: null });
  expect(deletedKey).not.toHaveProperty('apiKey');
  expect(await bridge.deleteProviderAccount({ providerId, accountId: savedSecondary.id })).toEqual({ deleted: true });
  expect(await bridge.listProviderAccounts(providerId)).toEqual([
    expect.objectContaining({ id: 'default', hasApiKey: false }),
  ]);

  const outputs = JSON.stringify({ initial, savedSecondary, savedDefault, listed, deletedKey });
  expect(outputs).not.toContain(s1);
  expect(outputs).not.toContain(s2);
  const persistedState = JSON.stringify(h.runtime.storage.getAppState(stateKey));
  expect(persistedState).not.toContain(s1);
  expect(persistedState).not.toContain(s2);
});

it('CLI 环境变量优先直读不被桌面默认 Key 写入留下的 legacyRetired 池屏蔽', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-cli-env-pool-'));
  fs.writeFileSync(path.join(tmp, TEST_DIR_MARKER_FILE), 'ok\n');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (t: string) => Buffer.from('enc:' + t, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
  };
  const desktopStoredKey = 'desktop-dedicated-deepseek-key-111';
  const envKey = 'cli-env-deepseek-key-222222';
  try {
    const desktop = HostAppRuntime.create({
      kind: 'desktop', testMode: true, explicitDataDir: tmp, safeStorage,
    });
    try {
      await desktop.service.setProviderKey({ providerId: 'deepseek', apiKey: desktopStoredKey });
      expect(await desktop.credentialPort.getKey('deepseek')).toBe(desktopStoredKey);
    } finally {
      desktop.dispose();
    }

    const withoutEnv = HostAppRuntime.create({
      kind: 'cli', testMode: true, explicitDataDir: tmp, env: {},
    });
    try {
      expect(withoutEnv.storage.getAppState(stateKey)).toMatchObject({
        pools: { deepseek: { legacyRetired: true } },
      });
      expect(await withoutEnv.credentialPort.hasKey('deepseek')).toBe(false);
      expect(await withoutEnv.credentialPort.getKey('deepseek')).toBeNull();
    } finally {
      withoutEnv.dispose();
    }

    const cli = HostAppRuntime.create({
      kind: 'cli', testMode: true, explicitDataDir: tmp, env: { DEEPSEEK_API_KEY: envKey },
    });
    try {
      expect(await cli.credentialPort.hasKey('deepseek')).toBe(true);
      expect(await cli.credentialPort.getKey('deepseek')).toBe(envKey);
    } finally {
      cli.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
