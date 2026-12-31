import React from 'react';
import { expect, test, vi } from 'vitest';
import {
  FakeBrowserEnv, activeUnmounts, browserFixture, extractNodeText, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import { VaultSettingsPane } from '@renderer/components/settings/VaultSettingsPane';
import { SettingsOverlay } from '@renderer/components/settings/SettingsOverlay';
import { DEFAULT_HOST_APP_SETTINGS } from '@shared/desktop';
import type { VaultEntry, VaultPatch } from '@shared/vault';

const entry: VaultEntry = {
  id: 'one', origin: 'https://demo.invalid', alias: 'Demo', maskedAccount: 'a•••b',
  policy: 'ask', exactOriginOnly: true, recentUsage: [], createdAt: 1, updatedAt: 1,
};

async function setup(entries: VaultEntry[], overlay = false, available = true, promptAvailable = true,
  override?: Record<string, unknown> | null) {
  const bridge = {
    vaultGetStatus: vi.fn(async () => ({ available, promptAvailable, count: entries.length })),
    vaultList: vi.fn(async () => entries),
    vaultAddViaPrompt: vi.fn(async () => ({ status: 'cancelled' })),
    vaultDelete: vi.fn(async () => undefined),
    vaultUpdateMeta: vi.fn(async (id: string, patch: VaultPatch) => ({ ...entry, id, ...patch })),
    vaultRevokeGrants: vi.fn(async () => entry),
  };
  const env = browserFixture.activeEnv = new FakeBrowserEnv(
    override === null ? undefined : override ? { ...bridge, ...override } : bridge,
  );
  const shell = (initialSection: 'data-vault' | 'agents-browser') => (
    <SettingsOverlay open initialSection={initialSection} settings={DEFAULT_HOST_APP_SETTINGS}
      onUpdateSettings={async () => true} providers={[]} modelMetadata={[]} appInfo={null}
      onRefreshProviders={async () => undefined} onRefreshModels={async () => undefined} onClose={() => undefined} />
  );
  const tree = mountReactTree(overlay ? shell('agents-browser') : <VaultSettingsPane />);
  activeUnmounts.push(() => tree.unmount());
  const settle = () => tree.settle(env);
  await settle();
  const text = () => extractNodeText(tree.tree);
  const button = (label: string) => {
    const node = findElements(tree.tree, e => e.type === 'button' && extractNodeText(e).trim() === label)[0];
    expect(node, label).toBeDefined();
    return node.props;
  };
  const click = async (label: string) => {
    (button(label).onClick as () => void)();
    await settle();
  };
  const input = async (search: boolean, value: string) => {
    const node = findElements(tree.tree, e => e.type === 'input' &&
      (search ? e.props.type === 'search' : e.props.maxLength === 80))[0];
    (node.props.onChange as (e: unknown) => void)({ currentTarget: { value } });
    await settle();
  };
  return { tree, bridge, button, click, input, settle, text, shell };
}

test('空态、录入防连击、取消提示', async () => {
  const { button, bridge, settle, text } = await setup([]);
  expect(text()).toContain('尚未保存凭证');
  const add = button('添加凭证').onClick as () => void;
  add();
  add();
  expect(button('添加凭证').disabled).toBe(true);
  await settle();
  expect(bridge.vaultAddViaPrompt).toHaveBeenCalledTimes(1);
  expect(text()).toContain('已取消');
});

test('按站点和脱敏账号筛选、选中、切换自动代填，别名失败保留现场', async () => {
  const { tree, bridge, input, click, text, settle } = await setup([entry, { ...entry, id: 'two', alias: 'Other', maskedAccount: 'x•••z' }]);
  await input(true, 'unmatched');
  expect(text()).toContain('没有匹配项');
  await input(true, 'x•••z');
  expect(text()).not.toContain('a•••b');
  await input(true, 'demo.invalid');
  const row = findElements(tree.tree, e => e.props['data-master-item'] === 'one')[0];
  (row.props.onClick as () => void)();
  await settle();
  await click('每次确认');
  await click('自动代填');
  expect(bridge.vaultUpdateMeta).toHaveBeenCalledWith('one', { policy: 'autofill' });
  expect(text()).toContain('仅在此站点自动填入，不自动登录');
  bridge.vaultUpdateMeta.mockRejectedValueOnce(Error('failed'));
  await input(false, 'Draft');
  await click('保存');
  expect(text()).toContain('操作失败');
  expect(findElements(tree.tree, e => e.type === 'input').map(e => e.props.value)).toEqual(expect.arrayContaining(['Draft','demo.invalid']));
});

test('撤销提示、删除二次确认和取消', async () => {
  const { bridge, click, text } = await setup([entry]);
  await click('撤销授权');
  expect(bridge.vaultRevokeGrants).toHaveBeenCalledWith(entry.id);
  expect(text()).toContain('授权已撤销，网站登录状态不变');
  await click('删除凭证');
  expect(text()).toContain('删除并撤销授权，已登录的网站不会退出');
  await click('取消');
  expect(bridge.vaultDelete).not.toHaveBeenCalled();
  await click('删除凭证');
  await click('确认删除');
  expect(bridge.vaultDelete).toHaveBeenCalledWith(entry.id);
  expect(text()).toContain('尚未保存凭证');
});

test('设置浮层往返切页可重新加载凭证详情', async () => {
  const { tree, shell, settle, text } = await setup([entry], true);
  for (const page of ['data-vault', 'agents-browser', 'data-vault'] as const) {
    tree.update(shell(page));
    await settle();
    expect(text().includes('a•••b')).toBe(page === 'data-vault');
  }
});

test.each([
  [false, true, '本机加密不可用'],
  [true, false, '安全录入窗口未就绪'],
] as const)('不可用状态禁用添加 %s / %s', async (available, promptAvailable, hint) => {
  const { button, text } = await setup([entry], false, available, promptAvailable);
  expect(button('添加凭证').disabled).toBe(true);
  expect(text()).toContain(hint);
  if (available) expect(button('重新录入').disabled).toBe(true);
  else expect(text()).not.toContain(entry.maskedAccount);
});

test('超时和忙碌提示保留筛选', async () => {
  const { bridge, click, text, input } = await setup([entry]);
  await input(true, 'Demo');
  for (const [status, hint] of [['timeout', '录入已超时'], ['busy', '已有录入窗口打开']]) {
    bridge.vaultAddViaPrompt.mockResolvedValueOnce({ status });
    await click('添加凭证');
    expect(text()).toContain(hint);
    expect(text()).toContain(entry.maskedAccount);
  }
});

test('删除确认使用危险钢印，删除后选中下一条并保留其别名', async () => {
  const second: VaultEntry = { ...entry, id: 'two', alias: 'Other', maskedAccount: 'x•••z' };
  const { tree, bridge, click, input, text } = await setup([entry, second]);
  await input(false, 'Draft');
  await click('删除凭证');
  const confirm = findElements(tree.tree, e => e.type === 'button' && extractNodeText(e).trim() === '确认删除')[0];
  expect(confirm.props.className).toContain('control-danger');
  await click('确认删除');
  expect(bridge.vaultDelete).toHaveBeenCalledWith('one');
  const aliasInput = findElements(tree.tree, e => e.type === 'input' && e.props.maxLength === 80)[0];
  expect(aliasInput.props.value).toBe('Other');
  expect(text()).toContain('x•••z');
  expect(text()).not.toContain('Draft');
});

test('桥缺失时显示失败提示并禁用操作', async () => {
  const { button, text } = await setup([entry], false, true, true, null);
  expect(text()).toContain('操作失败');
  expect(button('添加凭证').disabled).toBe(true);
});

test('单个凭证方法缺失时按失败提示处理而非抛出未捕获异常', async () => {
  const { text, click } = await setup([entry], false, true, true, { vaultRevokeGrants: undefined });
  await click('撤销授权');
  expect(text()).toContain('操作失败');
});

test('窄窗返回按钮固定在可滚动详情区之外', async () => {
  const { tree } = await setup([entry]);
  const section = findElements(tree.tree, e => e.type === 'section' && e.props['aria-label'] === '安全凭证')[0];
  expect(section).toBeDefined();
  expect(section.props.className).toContain('flex-col');
  const backWrapper = findElements(
    section,
    e => e.type === 'div' && typeof e.props.className === 'string' && e.props.className.includes('shrink-0') &&
      findElements(e, child => child.props['data-master-back'] !== undefined).length === 1,
  )[0];
  expect(backWrapper).toBeDefined();
  expect(backWrapper.props.className).not.toContain('overflow-y-auto');
  const scrollBody = findElements(
    section,
    e => e.type === 'div' && typeof e.props.className === 'string' && e.props.className.includes('overflow-y-auto'),
  )[0];
  expect(scrollBody).toBeDefined();
  expect(findElements(scrollBody, child => child.props['data-master-back'] !== undefined)).toHaveLength(0);
});

test('带重试按钮的反馈态加大高度预留，常规态保持原高度', async () => {
  const normal = await setup([entry]);
  const normalLayout = findElements(normal.tree.tree, e => e.props['data-master-detail'] !== undefined)[0];
  expect(normalLayout.props.className).toContain('100vh-168px');
  const degraded = await setup([entry], false, true, false);
  const degradedLayout = findElements(degraded.tree.tree, e => e.props['data-master-detail'] !== undefined)[0];
  expect(degradedLayout.props.className).toContain('100vh-184px');
});
