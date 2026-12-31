import type * as ReactModule from 'react';
import { isValidElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { setActiveLocale } from '../../src/shared/i18n';
import type { ProviderAccountPublic } from '../../src/shared/contracts';
import { ProviderAccountPoolSection } from '../../src/renderer/src/components/settings/ProviderAccountPoolSection';
import { ModalDialog } from '../../src/renderer/src/components/ui/Dialog';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';
vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});
const api = vi.hoisted(() => ({
  saveProviderAccount: vi.fn(), setProviderAccountKey: vi.fn(),
  deleteProviderAccount: vi.fn(), resetProviderAccountCooldown: vi.fn(),
}));
vi.mock('../../src/renderer/src/services/host-bridge', () => api);
const account: ProviderAccountPublic = {
  id: 'default', label: 'Main', priority: 0, enabled: true, hasApiKey: true, keyFingerprint: '••••ABCD',
  usesLegacySlot: false, updatedAt: '', healthState: 'ready',
};
const target = { providerId: 'p', accountId: account.id };
let hooks: ReturnType<typeof createHookRuntime>;
afterEach(() => {
  hooks.cleanupEffects();
  setActiveHookRuntime(null);
  vi.resetAllMocks();
});

function collectProps(node: unknown, test: (props: Record<string, unknown>) => boolean, out: Array<Record<string, unknown>> = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const item of node) collectProps(item, test, out); return out; }
  if (!isValidElement(node)) return out;
  const props = (node as ReactModule.ReactElement<Record<string, unknown>>).props;
  if (node.type === ModalDialog) {
    if (props.open) { collectProps(props.children, test, out); collectProps(props.footer, test, out); }
    return out;
  }
  if (test(props)) out.push(props);
  return collectProps(props.children, test, out);
}
function mount(initial?: { id: string; accounts?: ProviderAccountPublic[] }) {
  setActiveLocale('zh-CN');
  hooks = createHookRuntime();
  const refresh = vi.fn(async () => {});
  let currentProvider = initial ?? { id: 'p', accounts: [
    { ...account, id: 'b', priority: 1, label: 'B', healthState: 'cooling', cooldownUntil: Date.now() + 90000 },
    account, { ...account, id: 'c', priority: 2, label: 'C', enabled: false },
  ] };
  function render() {
    setActiveHookRuntime(hooks.runtime);
    hooks.beginRender();
    const tree = ProviderAccountPoolSection({ provider: currentProvider, onRefreshProviders: refresh });
    hooks.flushEffects();
    return tree;
  }
  const find = (test: (props: Record<string, unknown>) => boolean, root: unknown = render()) => findElementNode(root, el => test(el.props))?.props;
  const dialog = () => findElementNode(render(), el => el.type === ModalDialog)!.props;
  const click = (text: string, root?: unknown) => {
    const button = find(p => (p.children === text || p.label === text || p['aria-label'] === text) && !!p.onClick, root)!;
    expect(button, `button ${text} should exist`).toBeDefined();
    expect(button.disabled).toBeFalsy();
    return (button.onClick as () => unknown)();
  };
  const input = (name: string) => find(p => p['aria-label'] === name)!;
  const change = (name: string, value: string) => (input(name).onChange as (event: unknown) => void)({ target: { value } });
  const submit = async () => {
    (find(p => !!p.onSubmit)!.onSubmit as (e: unknown) => void)({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(find(p => p.type === 'submit')?.disabled ?? false).toBe(false));
  };
  const setProvider = (next: { id: string; accounts?: ProviderAccountPublic[] }) => { currentProvider = next; render(); render(); };
  return { find, all: (test: (props: Record<string, unknown>) => boolean) => collectProps(render(), test), click, input, change, submit, dialog, refresh, setProvider };
}

it('按优先级显示脱敏指纹和状态，逐账号启停与重置（图标钮带可访问名称与提示）', async () => {
  const ui = mount();
  for (const text of ['可用', '••••ABCD', '已停用']) expect(ui.find(p => p.children === text)).toBeDefined();
  expect(ui.find(p => String(p.children).startsWith('冷却中'))).toBeDefined();
  expect(ui.find(p => p['aria-label'] === '停用 · Main')).toMatchObject({ label: '停用 · Main', variant: 'ghost' });
  await ui.click('停用 · Main');
  expect(api.saveProviderAccount).toHaveBeenCalledWith({ ...target, label: 'Main', enabled: false });
  await ui.click('启用 · C');
  expect(api.saveProviderAccount).toHaveBeenLastCalledWith({ ...target, accountId: 'c', label: 'C', enabled: true });
  await ui.click('重置冷却 · B');
  expect(api.resetProviderAccountCooldown).toHaveBeenCalledWith({ providerId: 'p', accountId: 'b' });
  expect(ui.refresh).toHaveBeenCalledTimes(3);
});

it('添加时显隐切换、失败保留输入并隐藏明文、防重复保存，成功后可更新密钥', async () => {
  const ui = mount();
  ui.click('添加账号');
  ui.change('账号标签', 'New');
  ui.change('API Key', 'fixture');
  expect(ui.input('API Key').type).toBe('password');
  ui.click('显示密钥');
  expect(ui.input('API Key').type).toBe('text');
  api.saveProviderAccount.mockRejectedValueOnce(new Error('fixture'));
  await Promise.all([ui.submit(), ui.submit()]);
  await vi.waitFor(() => expect(ui.find(p => p.role === 'alert')?.children).toBe('操作失败，请重试。'));
  expect(api.saveProviderAccount).toHaveBeenCalledTimes(1);
  expect(ui.input('API Key')).toMatchObject({ value: 'fixture', type: 'password' });
  expect(ui.input('账号标签').value).toBe('New');
  await ui.submit();
  expect(api.saveProviderAccount).toHaveBeenLastCalledWith({ providerId: 'p', label: 'New', apiKey: 'fixture' });
  ui.click('更新密钥 · Main');
  expect(ui.input('API Key').value).toBe('');
  ui.change('API Key', 'replacement');
  await ui.submit();
  expect(api.setProviderAccountKey).toHaveBeenCalledWith({ ...target, apiKey: 'replacement' });
});

it('删除必须二次确认，取消保编辑草稿且不删，删除失败可在弹窗重试', async () => {
  const ui = mount();
  ui.click('更新密钥 · Main');
  ui.change('API Key', 'draft');
  ui.click('删除 · Main');
  expect(ui.dialog().open).toBe(true);
  ui.click('取消', ui.dialog().footer);
  expect(ui.dialog().open).toBe(false);
  expect(ui.input('API Key').value).toBe('draft');
  expect(api.deleteProviderAccount).not.toHaveBeenCalled();
  expect(ui.refresh).not.toHaveBeenCalled();
  ui.click('删除 · Main');
  api.deleteProviderAccount.mockRejectedValueOnce(new Error('failed'));
  await ui.click('删除', ui.dialog().footer);
  expect(ui.dialog().open).toBe(true);
  expect(collectProps(ui.dialog().children, p => p.role === 'alert')).toHaveLength(1);
  expect(ui.all(p => p.role === 'alert')).toHaveLength(1);
  expect(ui.refresh).not.toHaveBeenCalled();
  await ui.click('删除', ui.dialog().footer);
  expect(api.deleteProviderAccount).toHaveBeenCalledWith(target);
  expect(ui.dialog().open).toBe(false);
  expect(ui.refresh).toHaveBeenCalledOnce();
});

it('删除失败取消或关闭弹窗后清理弹窗 error 不外溢；打开弹窗不混入编辑器旧 error', async () => {
  const ui = mount();
  ui.click('更新密钥 · Main');
  ui.change('API Key', 'draft');
  ui.click('删除 · Main');
  api.deleteProviderAccount.mockRejectedValueOnce(new Error('failed'));
  await ui.click('删除', ui.dialog().footer);
  expect(ui.dialog().open).toBe(true);
  expect(ui.all(p => p.role === 'alert')).toHaveLength(1);
  ui.click('取消', ui.dialog().footer);
  expect(ui.dialog().open).toBe(false);
  expect(ui.all(p => p.role === 'alert')).toHaveLength(0);
  expect(ui.input('API Key').value).toBe('draft');
  ui.change('API Key', 'draft-2');
  api.setProviderAccountKey.mockRejectedValueOnce(new Error('save-failed'));
  await ui.submit();
  expect(ui.all(p => p.role === 'alert')).toHaveLength(1);
  ui.click('删除 · B');
  expect(ui.dialog().title).toContain('B');
  expect(ui.all(p => p.role === 'alert')).toHaveLength(0);
  expect(collectProps(ui.dialog().children, p => p.role === 'alert')).toHaveLength(0);
  ui.click('取消', ui.dialog().footer);
  (ui.dialog().onOpenChange as (open: boolean) => void)(false);
  expect(ui.all(p => p.role === 'alert')).toHaveLength(0);
  expect(ui.input('API Key').value).toBe('draft-2');
  expect(api.deleteProviderAccount).toHaveBeenCalledTimes(1);
});

it('切换 provider.id 内建清空 editing/key/label/visible/error/removing，不串写串删下一供应商（M7）', async () => {
  const ui = mount({ id: 'p1', accounts: [{ ...account, id: 'default', label: 'P1Default' }, { ...account, id: 'acct_b1', label: 'P1Other' }] });
  ui.click('更新密钥 · P1Default');
  ui.change('API Key', 'p1-draft-secret');
  ui.click('显示密钥');
  expect(ui.input('API Key').type).toBe('text');
  api.setProviderAccountKey.mockRejectedValueOnce(new Error('boom'));
  await ui.submit();
  expect(ui.all(p => p.role === 'alert')).toHaveLength(1);
  ui.click('显示密钥');
  ui.click('删除 · P1Other');
  expect(ui.dialog().open).toBe(true);
  ui.setProvider({ id: 'p2', accounts: [{ ...account, id: 'default', label: 'P2Default' }, { ...account, id: 'acct_b2', label: 'P2Other' }] });
  expect(ui.dialog().open).toBe(false);
  expect(ui.input('API Key')).toBeUndefined();
  expect(ui.all(p => p.role === 'alert')).toHaveLength(0);
  expect(api.deleteProviderAccount).not.toHaveBeenCalled();
  ui.click('更新密钥 · P2Default');
  expect(ui.input('API Key')).toMatchObject({ value: '', type: 'password' });
  ui.change('API Key', 'p2-own-key');
  await ui.submit();
  expect(api.setProviderAccountKey).toHaveBeenCalledWith({ providerId: 'p2', accountId: 'default', apiKey: 'p2-own-key' });
  ui.click('删除 · P2Default');
  expect(ui.dialog().title).toContain('P2Default');
  await ui.click('删除', ui.dialog().footer);
  expect(api.deleteProviderAccount).toHaveBeenCalledWith({ providerId: 'p2', accountId: 'default' });
  expect(api.deleteProviderAccount).toHaveBeenCalledTimes(1);
});

it('切换 provider.id 后旧供应商迟到的成功/失败回调不关闭新编辑器、不写新错误、不抢锁', async () => {
  const ui = mount({ id: 'p1', accounts: [{ ...account, id: 'default', label: 'A1' }] });
  ui.click('添加账号');
  ui.change('账号标签', 'P1New');
  ui.change('API Key', 'p1-key');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  api.saveProviderAccount.mockImplementationOnce(() => gate);
  const inFlight = ui.submit();
  expect(ui.input('API Key').disabled).toBe(true);
  ui.setProvider({ id: 'p2', accounts: [{ ...account, id: 'default', label: 'B1' }] });
  ui.click('更新密钥 · B1');
  ui.change('API Key', 'p2-keep');
  release();
  await inFlight;
  expect(ui.input('API Key')).toMatchObject({ value: 'p2-keep', disabled: false });
  expect(ui.all(p => p.role === 'alert')).toHaveLength(0);
  expect(api.saveProviderAccount).toHaveBeenCalledTimes(1);
  let rejectDelete!: (err: Error) => void;
  const gateReject = new Promise<void>((_, reject) => { rejectDelete = reject; });
  api.deleteProviderAccount.mockImplementationOnce(() => gateReject);
  ui.click('删除 · B1');
  const inFlightDelete = ui.click('删除', ui.dialog().footer) as Promise<unknown>;
  ui.setProvider({ id: 'p4', accounts: [{ ...account, id: 'default', label: 'D1' }] });
  ui.click('更新密钥 · D1');
  ui.change('API Key', 'p4-draft');
  rejectDelete(new Error('late'));
  await inFlightDelete;
  expect(ui.dialog().open).toBe(false);
  expect(ui.input('API Key').value).toBe('p4-draft');
  expect(ui.all(p => p.role === 'alert')).toHaveLength(0);
});

it('disabled/missing/probing/cooling/ready 五态文案、语义色与用量摘要完整；accounts 为 undefined/空安全显示', () => {
  const ui = mount({ id: 'p', accounts: [
    { ...account, id: 'default', label: 'R', priority: 1, usage: { calls: 3, completedCalls: 2, failedCalls: 1, totalTokens: 42, lastUsedAt: null } },
    { ...account, id: 'acct_c001', label: 'P', priority: 2, healthState: 'probing' },
    { ...account, id: 'acct_c004', label: 'K', priority: 3, healthState: 'cooling', cooldownUntil: Date.now() + 60000 },
    { ...account, id: 'acct_c002', label: 'M', priority: 4, enabled: true, hasApiKey: false, keyFingerprint: null },
    { ...account, id: 'acct_c003', label: 'D', priority: 5, enabled: false },
  ] });
  for (const text of ['可用', '试用中', '未设 Key', '已停用', '未配置']) expect(ui.find(p => p.children === text)).toBeDefined();
  expect(ui.find(p => String(p.children).startsWith('冷却中'))).toBeDefined();
  expect(ui.find(p => String(p.children).includes('3 次调用') && String(p.children).includes('42'))).toBeDefined();
  for (const label of ['重置冷却 · P', '重置冷却 · K']) expect(ui.find(p => p.label === label)).toBeDefined();
  for (const label of ['重置冷却 · M', '重置冷却 · D', '重置冷却 · R']) expect(ui.find(p => p.label === label)).toBeUndefined();
  for (const [text, token] of [['已停用', '--text-muted'], ['可用', '--status-success'], ['试用中', '--status-warning']]) {
    expect(String(ui.find(p => p.children === text)!.className)).toContain(`text-[var(${token})]`);
  }
  const undef = mount({ id: 'u', accounts: undefined });
  expect(undef.all(p => p.role === 'group')).toHaveLength(0);
  expect(undef.click('添加账号')).toBeUndefined();
  const empty = mount({ id: 'e', accounts: [] });
  expect(empty.all(p => p.role === 'group')).toHaveLength(0);
  expect(empty.find(p => p.children === '添加账号')).toBeDefined();
});
