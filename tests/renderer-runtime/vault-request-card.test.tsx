import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { VaultRequestCard } from '@renderer/components/chat/VaultRequestCard';
import source from '@renderer/components/chat/VaultRequestCard.tsx?raw';
import { TimelineList, TurnProcessSummary, formatToolRowSummary } from '@renderer/components/chat/TimelineList';
import { applyRunEventToDetail } from '@renderer/utils/events';
import { FakeBrowserEnv, activeUnmounts, browserFixture, extractNodeText, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import type { VaultCredentialRequest } from '@shared/vault';

const account = { id: '1', alias: 'Demo', maskedAccount: 'a***b', policy: 'ask' as const };
const request: VaultCredentialRequest = {
  sessionId: 's', turnId: 't', callId: 'c', id: 'r', windowId: 'main', documentId: 'd', pageId: 'p',
  targetId: 'login_form', origin: 'https://demo.invalid', action: 'login', promptAvailable: true,
  accounts: [account, { ...account, id: '2', alias: 'Work' }, { ...account, id: '3', alias: 'Hidden', policy: 'manual_only' }],
  createdAt: '', expiresAt: '',
};

test('空态与多账号、两种授权、历史禁用及样式', () => {
  const empty = renderToString(<VaultRequestCard request={{ ...request, accounts: [], promptAvailable: false }} onRespond={vi.fn()} />);
  expect(empty).toContain('添加凭证');
  expect(empty).toContain('取消');
  expect(empty).toContain('disabled');
  expect(empty).not.toContain('需要登录');
  const multiple = renderToString(<VaultRequestCard request={request} />);
  for (const label of ['添加账号', '取消', '允许填写并登录', 'Work', 'Demo']) expect(multiple).toContain(label);
  expect(multiple).not.toContain('Hidden');
  expect(multiple).toContain('bg-[var(--accent-soft)]');
  expect(multiple).toContain('focus-within:ring-[var(--focus-ring)]');
  expect(multiple).toContain('color-mix(in_srgb,var(--status-success)_12%,transparent)');
  expect(renderToString(<VaultRequestCard request={{ ...request, action: 'fill' }} />)).toContain('允许填入');
  const done = renderToString(<VaultRequestCard request={request} resolution={{ requestId: 'r', status: 'approved', temporary: true }} />);
  expect(done).toContain('临时使用');
  expect(done).not.toContain('<button');
  expect(source).not.toMatch(/#[0-9a-f]{3}|rgba?\(|hsla?\(|dark:|倒计时|countdown/i);
  expect(source).toContain('--shadow-island');
  expect(source).not.toContain('--shadow-card');
});

test('凭证工具摘要只保留安全来源与状态，不泄露临时引用与明文', () => {
  for (const toolName of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
    const summary = formatToolRowSummary(toolName, JSON.stringify({
      input: { origin: 'https://app.example.test/path?x=1', ref: 'vault_ref_00000000-1111-2222-3333-444444444444' },
      output: { status: 'approved', ref: 'vault_ref_secret', maskedAccount: 's***t', password: 'synthetic-password-123', username: 'synthetic-user-123' },
    }));
    expect(summary).toContain('https://app.example.test');
    expect(summary).toContain('approved');
    expect(summary).not.toContain('/path');
    expect(summary).not.toContain('vault_ref_');
    expect(summary).not.toContain('synthetic-password-123');
    expect(summary).not.toContain('synthetic-user-123');
  }
  const errorSummary = formatToolRowSummary('browser_fill_secret', JSON.stringify({
    input: { origin: 'https://app.example.test', action: 'login' },
    error: { message: 'failed with vault_ref_12345678-1111-2222-3333-444444444444' },
  }));
  expect(errorSummary).not.toContain('vault_ref_');
  const httpSummary = formatToolRowSummary('vault_list', JSON.stringify({
    input: { origin: 'http://insecure.example.test/login' },
    output: { status: 'denied' },
  }));
  expect(httpSummary).not.toContain('insecure.example.test');
});

test('凭证工具摘要拒绝回显错误文本中的秘密与完整网址', () => {
  const envelopes = [
    {
      input: { origin: 'https://app.example.test' },
      output: { status: 'https://app.example.test/login?user=synthetic-user-123&password=synthetic-password-123#hash' },
    },
    {
      input: { origin: 'https://app.example.test' },
      error: { message: 'https://app.example.test/login?user=synthetic-user-123&password=synthetic-password-123#hash' },
    },
  ];
  for (const envelope of envelopes) {
    const summary = formatToolRowSummary('browser_fill_secret', JSON.stringify(envelope));
    expect(summary).toContain('https://app.example.test');
    expect(summary).not.toContain('synthetic-user-123');
    expect(summary).not.toContain('synthetic-password-123');
    expect(summary).not.toContain('/login');
    expect(summary).not.toContain('user=');
    expect(summary).not.toContain('password=');
  }
});

test('凭证工具旧版纯文本摘要同样不回显敏感值', () => {
  expect(formatToolRowSummary('browser_fill_secret', 'failed vault_ref_00000000-1111-2222-3333-444444444444')).not.toContain('vault_ref_');
  expect(formatToolRowSummary('vault_request_credential', 'synthetic-password-123')).not.toContain('synthetic-password-123');
  expect(formatToolRowSummary('browser_fill_secret', 'filled')).toContain('filled');
});

test('展开凭证工具明细拦截旧文本引用并保留普通字段与钥匙图标', () => {
  const turn = { id: 't', sessionId: 's', status: 'completed', seq: 1 } as never;
  const ref = 'vault_ref_00000000-1111-2222-3333-444444444444';
  const messages = [
    { id: 'legacy', sessionId: 's', turnId: 't', role: 'tool', toolName: 'browser_fill_secret', status: 'completed', seq: 1, content: `failed ${ref}` },
    { id: 'json', sessionId: 's', turnId: 't', role: 'tool', toolName: 'vault_request_credential', status: 'completed', seq: 2,
      content: JSON.stringify({ output: { summary: 'ordinary safe result' }, error: { message: `failed ${ref}` } }) },
    { id: 'list', sessionId: 's', turnId: 't', role: 'tool', toolName: 'vault_list', status: 'completed', seq: 3,
      content: JSON.stringify({ output: { summary: 'another safe result' } }) },
  ] as never[];
  const mounted = mountReactTree(<TurnProcessSummary turn={turn} toolMessages={messages}
    fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} />);
  activeUnmounts.push(mounted.unmount);
  const toggles = () => findElements(mounted.tree, (element) =>
    element.type === 'button' && typeof element.props['aria-controls'] === 'string');
  for (let guard = 0; guard < 10 && toggles().some((element) => element.props['aria-expanded'] === false); guard += 1) {
    const closed = toggles().find((element) => element.props['aria-expanded'] === false);
    (closed?.props.onClick as () => void)();
  }
  const text = extractNodeText(mounted.tree);
  expect(text).not.toContain('vault_ref_');
  expect(text).toContain('[REDACTED]');
  expect(text).toContain('ordinary safe result');
  expect(text).toContain('another safe result');
  const icons = findElements(mounted.tree, (element) =>
    element.type === 'svg' && String(element.props.className).includes('lucide-key-round'));
  expect(icons).toHaveLength(3);
  for (const icon of icons) expect(icon.props['aria-hidden']).toBe('true');
});

test('长凭证载荷不提供原信封复制但普通工具复制不受影响', async () => {
  const copyText = vi.fn(async (_text: string) => undefined);
  const env = browserFixture.activeEnv = new FakeBrowserEnv({ copyText });
  const turn = { id: 't', sessionId: 's', status: 'completed', seq: 1 } as never;
  const mount = (toolName: string, content: string) => {
    const message = { id: toolName, sessionId: 's', turnId: 't', role: 'tool', toolName, status: 'completed', seq: 1, content } as never;
    const mounted = mountReactTree(<TurnProcessSummary turn={turn} toolMessages={[message]}
      fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} />);
    activeUnmounts.push(mounted.unmount);
    const toggles = () => findElements(mounted.tree, (element) =>
      element.type === 'button' && typeof element.props['aria-controls'] === 'string');
    for (let guard = 0; guard < 10 && toggles().some((element) => element.props['aria-expanded'] === false); guard += 1) {
      const closed = toggles().find((element) => element.props['aria-expanded'] === false);
      (closed?.props.onClick as () => void)();
    }
    return mounted;
  };
  const copyButtons = (mounted: ReturnType<typeof mount>) => findElements(mounted.tree, (element) =>
    element.type === 'button' && extractNodeText(element).includes('复制全文'));

  const ordinary = mount('run_command', JSON.stringify({ output: { summary: 'safe result '.repeat(80) } }));
  expect(copyButtons(ordinary)).toHaveLength(1);
  (copyButtons(ordinary)[0]?.props.onClick as () => void)();
  await ordinary.settle(env);
  expect(copyText).toHaveBeenCalledOnce();
  expect(String(copyText.mock.calls[0]?.[0])).toContain('safe result');

  copyText.mockClear();
  const credential = mount('browser_fill_secret', JSON.stringify({
    input: { origin: 'https://app.example.test', action: 'fill' },
    output: { summary: 'safe result '.repeat(80) },
    error: { message: 'failed vault_ref_00000000-1111-2222-3333-444444444444 synthetic-password-123' },
  }));
  expect(extractNodeText(credential.tree)).toContain('safe result');
  expect(extractNodeText(credential.tree)).not.toContain('vault_ref_');
  expect(copyButtons(credential)).toHaveLength(0);
  expect(copyText).not.toHaveBeenCalled();
});

test('空选不提交，选择后才发送账号；录入不可用时只禁用添加', async () => {
  const env = browserFixture.activeEnv = new FakeBrowserEnv({});
  const respond = vi.fn(async () => ({ status: 'cancelled' as const, settled: false }));
  const tree = mountReactTree(<VaultRequestCard request={{ ...request, accounts: [] }} onRespond={respond} />);
  activeUnmounts.push(() => tree.unmount());
  await tree.settle(env);
  tree.update(<VaultRequestCard request={request} onRespond={respond} />);
  await tree.settle(env);
  const primary = () => findElements(tree.tree, e => e.type === 'button' && extractNodeText(e).includes('允许填写并登录'))[0];
  expect(primary().props.disabled).toBe(true);
  (primary().props.onClick as () => void)();
  await tree.settle(env);
  expect(respond).not.toHaveBeenCalled();
  (findElements(tree.tree, e => e.type === 'input')[1].props.onChange as () => void)();
  await tree.settle(env);
  expect(primary().props.disabled).toBe(false);
  (primary().props.onClick as () => void)();
  await tree.settle(env);
  expect(respond).toHaveBeenCalledWith({ requestId: 'r', sessionId: 's', mode: 'select', entryId: '2' });

  const unavailable = mountReactTree(<VaultRequestCard request={{ ...request, accounts: [], promptAvailable: false }} onRespond={vi.fn()} />);
  activeUnmounts.push(() => unavailable.unmount());
  await unavailable.settle(env);
  const labels = findElements(unavailable.tree, e => e.type === 'button')
    .map(button => ({ text: extractNodeText(button), disabled: button.props.disabled as boolean | undefined }));
  expect(labels.find(button => button.text.includes('添加凭证'))?.disabled).toBe(true);
  expect(labels.find(button => button.text.includes('取消'))?.disabled).toBe(false);
});

test('选择第二个账号，连击只发一次，录入取消后可重试', async () => {
  const env = browserFixture.activeEnv = new FakeBrowserEnv({});
  const respond = vi.fn(async () => ({ status: 'cancelled' as const, settled: false }));
  const tree = mountReactTree(<VaultRequestCard request={request} onRespond={respond} />);
  activeUnmounts.push(() => tree.unmount());
  await tree.settle(env);
  const click = (label: string) => findElements(tree.tree, e => e.type === 'button' && extractNodeText(e).includes(label))[0].props.onClick as () => void;
  const add = click('添加账号');
  add(); add();
  await tree.settle(env);
  expect(respond).toHaveBeenCalledOnce();
  expect(extractNodeText(tree.tree)).toContain('已取消录入');
  (findElements(tree.tree, e => e.type === 'input')[1].props.onChange as () => void)();
  await tree.settle(env);
  click('允许填写并登录')();
  await tree.settle(env);
  expect(respond).toHaveBeenLastCalledWith({ requestId: 'r', sessionId: 's', mode: 'select', entryId: '2' });
});

test('事件去重，重启按过期展示，已处理显示结论，活跃卡不重复', () => {
  const event = { id: 'e', type: 'vault.requested', sessionId: 's', turnId: 't', payload: { request } };
  let detail = applyRunEventToDetail({ events: [] } as never, event as never);
  detail = applyRunEventToDetail(detail, event as never);
  expect(detail.events).toHaveLength(1);
  const render = (live: string[]) => renderToString(<TimelineList sessionId="s" liveVaultRequestIds={live}
    events={detail.events} turns={[{ id: 't', sessionId: 's', status: 'completed', seq: 1 } as never]}
    messages={[{ id: 'm', sessionId: 's', turnId: 't', role: 'user', content: 'test', seq: 1 } as never]}
    fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} />);
  expect(render(['r'])).not.toContain('data-vault-card-readonly');
  expect(render([])).toContain('data-vault-card-readonly="true"');
  expect(render([])).toContain('已过期');
  detail = applyRunEventToDetail(detail, { ...event, id: 'e2', type: 'vault.resolved',
    payload: { requestId: 'r', status: 'approved' } } as never);
  expect(render([])).toContain('已授权');
  detail = applyRunEventToDetail(detail, { id: 'e3', type: 'vault.requested', sessionId: 'other', turnId: 't',
    payload: { request: { ...request, id: 'r-other', sessionId: 'other', origin: 'https://other.invalid' } } } as never);
  expect(render([])).not.toContain('other.invalid');
  expect(renderToString(<VaultRequestCard readOnly request={request} />)).not.toContain('<button');
});
