import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { allocateUniqueProviderId } from '../../src/host/ipc/provider.js';
import { ProviderExtrasStore } from '../../src/host/runtime/provider-extras-store.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

const id = 'opencode-go';
const save = IPC_CHANNELS.PROVIDER_CONFIG_SAVE;
const config = {
  id, presetId: id, name: 'OpenCode Go', protocol: 'openai-compatible',
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
};
function instance(model: string, icon: string) {
  return {
    ...config, createNew: true, defaultModelId: model, models: [model],
    customHeaders: { 'X-Project': model }, customIcon: { kind: 'builtin', value: icon },
  };
}
const first = instance('model-a', 'google');
const second = instance('model-b', 'sparkle');
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

it('分配键遵守首字符、64 长度、纯特殊字符、大小写避让与连续大序号限制', () => {
  const long = 'a'.repeat(64);
  const next = allocateUniqueProviderId(long, [long]);
  expect(next).toBe('a'.repeat(62) + '-2');
  expect(allocateUniqueProviderId(long, [long, next])).toBe('a'.repeat(62) + '-3');
  expect(allocateUniqueProviderId('._!!', [])).toBe('custom');
  expect(allocateUniqueProviderId('---', ['custom'])).toBe('custom-2');
  expect(allocateUniqueProviderId('..A.b !', [])).toMatch(idPattern);

  const tail = 'b'.repeat(62) + '._';
  expect(allocateUniqueProviderId(tail, [tail])).toBe('b'.repeat(62) + '-2');

  expect(allocateUniqueProviderId('opencode-go', ['OpenCode-Go'])).toBe('opencode-go-2');
  expect(allocateUniqueProviderId('OPENCODE-GO', ['opencode-go-2', 'opencode-go'])).toBe('OPENCODE-GO-3');

  const occupied = ['opencode-go', ...Array.from({ length: 99 }, (_, i) => `${id}-${i + 2}`)];
  const afterHundred = allocateUniqueProviderId('opencode-go', occupied);
  expect(afterHundred).toBe('opencode-go-101');
  for (const candidate of [next, afterHundred]) {
    expect(candidate.length).toBeLessThanOrEqual(64);
    expect(candidate).toMatch(idPattern);
  }
});

it('真实 IPC 并发新建隔离模型、图标与请求头，显式和隐式更新均不重分配', async () => {
  const h = createIpcTestHarness();
  try {
    const spy = vi.spyOn(h.runtime.service, 'saveProviderConfig');
    const results = await Promise.all([h.invoke(save, first), h.invoke(save, second)]);
    const a = { id, models: first.models, customHeaders: first.customHeaders, customIcon: first.customIcon };
    const b = { id: id + '-2', models: second.models, customHeaders: second.customHeaders, customIcon: second.customIcon };
    expect(results).toMatchObject([{ ok: true, data: a }, { ok: true, data: b }]);
    const listed = await h.invoke<Array<{ presetId?: string | null }>>(IPC_CHANNELS.PROVIDER_CONFIG_LIST);
    if (!listed.ok) throw new Error('list failed');
    expect(listed.data.filter(p => p.presetId === id)).toHaveLength(2);
    expect(listed).toMatchObject({
      ok: true, data: expect.arrayContaining([expect.objectContaining(a), expect.objectContaining(b)]),
    });
    for (const flags of [{}, { createNew: false }]) {
      expect(await h.invoke(save, { ...config, ...flags, defaultModelId: 'updated' }))
        .toMatchObject({ ok: true, data: { id, defaultModelId: 'updated', customHeaders: first.customHeaders } });
    }
    expect(spy).toHaveBeenCalledTimes(4);
    for (const [input] of spy.mock.calls) expect(input).not.toHaveProperty('createNew');
  } finally {
    vi.restoreAllMocks();
    await h.cleanupAsync();
  }
});

it('仅大小写不同的实例键在真实 IPC 分配中也被视为占用，凭证与 extras 各自独立', async () => {
  const h = createIpcTestHarness();
  try {
    const upper = await h.invoke<{ id: string }>(save, { ...first, id: 'OpenCode-Go' });
    expect(upper).toMatchObject({ ok: true, data: { id: 'OpenCode-Go' } });
    const lower = await h.invoke<{ id: string }>(save, { ...second, id: 'opencode-go' });
    expect(lower).toMatchObject({ ok: true, data: { id: 'opencode-go-2' } });
    expect(h.runtime.storage.getProviderConfig('OpenCode-Go')).not.toBeNull();
    expect(h.runtime.storage.getProviderConfig('opencode-go-2')).not.toBeNull();
    expect(h.runtime.storage.getProviderConfig('opencode-go')).toBeNull();

    const setUpperKey = await h.invoke(IPC_CHANNELS.PROVIDER_KEY_SET, { providerId: 'OpenCode-Go', apiKey: 'key-upper' });
    expect(setUpperKey.ok).toBe(true);
    expect(await h.runtime.credentialPort.getKey('OpenCode-Go')).toBe('key-upper');
    expect(await h.runtime.credentialPort.getKey('opencode-go-2')).toBeNull();

    const listed = await h.invoke(IPC_CHANNELS.PROVIDER_CONFIG_LIST);
    expect(listed).toMatchObject({
      ok: true,
      data: expect.arrayContaining([
        expect.objectContaining({ id: 'OpenCode-Go', customHeaders: first.customHeaders, customIcon: first.customIcon }),
        expect.objectContaining({ id: 'opencode-go-2', customHeaders: second.customHeaders, customIcon: second.customIcon }),
      ]),
    });
  } finally {
    vi.restoreAllMocks();
    await h.cleanupAsync();
  }
});

it('分配前拒绝保留前缀、凭证路径非法 ID 与非法 createNew 类型，写入前拦截零副作用', async () => {
  const h = createIpcTestHarness();
  try {
    const beforeRows = h.runtime.storage.listProviderConfigs().length;
    const list = vi.spyOn(h.runtime.service, 'listProviderConfigs');
    const saveSpy = vi.spyOn(h.runtime.service, 'saveProviderConfig');
    const extrasSave = vi.spyOn(ProviderExtrasStore.prototype, 'saveProviderExtras');

    const rejectedInputs: unknown[] = [
      ...['plg_', 'plgsig_', 'PLG_'].map(prefix => ({ ...first, id: prefix + id })),
      { ...first, id: 'a..b' },
      { ...first, id: 'con' },
      { ...first, id: 'COM1' },
      { ...first, createNew: 'true' },
    ];
    for (const input of rejectedInputs) {
      const res = await h.invoke(save, input);
      expect(res.ok).toBe(false);
    }
    expect(list).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
    expect(extrasSave).not.toHaveBeenCalled();
    expect(h.runtime.storage.listProviderConfigs()).toHaveLength(beforeRows);

    // 前提校准：同一 IPC 通道在合法输入下确实会读列表、写 extras 与写配置。
    expect(await h.invoke(save, first)).toMatchObject({ ok: true, data: { id } });
    expect(list).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(extrasSave).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    await h.cleanupAsync();
  }
});

it('extras 初次写入抛错绝不调用 saveProviderConfig，也不留半写配置', async () => {
  const h = createIpcTestHarness();
  try {
    expect(await h.invoke(save, first)).toMatchObject({ ok: true, data: { id } });
    const saveSpy = vi.spyOn(h.runtime.service, 'saveProviderConfig');
    const extrasSave = vi.spyOn(ProviderExtrasStore.prototype, 'saveProviderExtras')
      .mockRejectedValueOnce(new Error('extras 写入失败'));

    const res = await h.invoke(save, second);
    expect(res.ok).toBe(false);
    expect(extrasSave).toHaveBeenCalledTimes(1);
    expect(saveSpy).not.toHaveBeenCalled();

    const listed = await h.invoke(IPC_CHANNELS.PROVIDER_CONFIG_LIST);
    expect(listed).toMatchObject({
      ok: true,
      data: expect.arrayContaining([
        expect.objectContaining({ id, customHeaders: first.customHeaders, customIcon: first.customIcon }),
      ]),
    });
    if (!listed.ok) throw new Error('list failed');
    expect((listed.data as Array<{ id: string }>).some(p => p.id === id + '-2')).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await h.cleanupAsync();
  }
});

it('createNew 未落库失败只清目标键 extras 且回滚异常不掩盖原错误', async () => {
  const h = createIpcTestHarness();
  try {
    expect(await h.invoke(save, first)).toMatchObject({ ok: true, data: { id } });
    const extras = vi.spyOn(ProviderExtrasStore.prototype, 'saveProviderExtras');
    vi.spyOn(h.runtime.service, 'saveProviderConfig').mockRejectedValueOnce(new Error('配置写入失败'));
    const failed = await h.invoke(save, second);
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).toContain('配置写入失败');
    expect(extras).toHaveBeenNthCalledWith(1, id + '-2', {
      customHeaders: second.customHeaders, customIcon: second.customIcon,
    });
    expect(extras).toHaveBeenNthCalledWith(2, id + '-2', { customHeaders: {}, customIcon: null });
    const store = extras.mock.contexts[0] as ProviderExtrasStore;
    expect(await store.hydrateProvidersWithExtras([{ id }, { id: id + '-2' }])).toEqual([
      { id, customHeaders: first.customHeaders, customIcon: first.customIcon }, { id: id + '-2' },
    ]);

    extras.mockRestore();
    const rollbackSpy = vi.spyOn(ProviderExtrasStore.prototype, 'saveProviderExtras')
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('回滚也失败'));
    vi.spyOn(h.runtime.service, 'saveProviderConfig').mockRejectedValueOnce(new Error('原始写入错误'));
    const failedAgain = await h.invoke(save, second);
    expect(rollbackSpy).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(failedAgain)).toContain('原始写入错误');
    expect(JSON.stringify(failedAgain)).not.toContain('回滚也失败');
  } finally {
    vi.restoreAllMocks();
    await h.cleanupAsync();
  }
});

it('createNew 写库后在 hasKey 瞬时失败时保留新实例 extras 并返回已落库回执，不留重复行', async () => {
  const h = createIpcTestHarness();
  try {
    expect(await h.invoke(save, first)).toMatchObject({ ok: true, data: { id } });
    const targetId = id + '-2';
    const originalHasKey = h.runtime.credentialPort.hasKey.bind(h.runtime.credentialPort);
    let injected = false;
    let rowExistedWhenHasKeyFailed = false;
    vi.spyOn(h.runtime.credentialPort, 'hasKey').mockImplementation(async (providerId: string) => {
      if (!injected && providerId === targetId) {
        rowExistedWhenHasKeyFailed = h.runtime.storage.getProviderConfig(targetId)?.id === targetId;
        injected = true;
        throw new Error('hasKey 瞬时失败');
      }
      return originalHasKey(providerId);
    });

    const res = await h.invoke(save, second);
    expect(injected).toBe(true);
    expect(rowExistedWhenHasKeyFailed).toBe(true);
    expect(res).toMatchObject({
      ok: true,
      data: { id: targetId, models: second.models, customHeaders: second.customHeaders, customIcon: second.customIcon },
    });
    const created = h.runtime.storage.listProviderConfigs().filter(p => p.presetId === id).map(p => p.id).sort();
    expect(created).toEqual([id, targetId]);
  } finally {
    vi.restoreAllMocks();
    await h.cleanupAsync();
  }
});
