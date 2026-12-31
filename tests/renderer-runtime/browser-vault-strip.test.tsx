import type * as ReactModule from 'react';
import { expect, test, vi } from 'vitest';
import { BrowserVaultStrip } from '../../src/renderer/src/components/workbench/BrowserVaultStrip';
import type { BrowserPageSummary } from '../../src/shared/browser';
import { canContinueAfterVaultHandback, type VaultHandbackResumeGuard } from '../../src/shared/vault';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});


test.each([0, 2])('快捷卡 %i 个账号、动作防连击、收起与交还', async count => {
  const accounts = Array.from({ length: count }, (_, i) => ({
    id: String(i), alias: 'alias' + i, maskedAccount: 'a***' + i, password: 'never-display',
  }));
  const page = { pageId: 'p', url: 'https://demo.invalid/login', ephemeral: true, takenOver: false } as BrowserPageSummary;
  const vaultQuickFill = vi.fn(async () => ({ ok: true }));
  const onHandback = vi.fn(async () => undefined);
  const focus = vi.fn();
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  vi.stubGlobal('window', { jiushililu: {
    vaultListForPage: async () => ({ accounts, documentId: 'd', origin: 'https://demo.invalid', promptAvailable: true }),
    vaultQuickFill,
  } });
  function render() {
    hooks.beginRender();
    const tree = BrowserVaultStrip({ page, refresh: 1, onCollapse: focus, onHandback, onClose: vi.fn() });
    hooks.flushEffects();
    return tree;
  }
  const button = (label: string) => {
    const node = findElementNode(render(), n => !!n.props.onClick && (n.props.children === label ||
      (Array.isArray(n.props.children) && n.props.children.some(v => v?.props?.children === label))));
    expect(node?.props.onClick).toBeTypeOf('function');
    return node!.props.onClick as () => void;
  };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    render();
    await tick();
    const tree = render();
    expect(findElementNode(tree, n => n.props.children === '临时页签')).toBeTruthy();
    expect(findElementNode(tree, n => n.props.children === 'never-display')).toBeFalsy();
    tree.props.onKeyDown({ key: 'Escape', stopPropagation: vi.fn() });
    expect(focus).toHaveBeenCalledOnce();
    if (count) {
      button('alias1')();
      for (const [label, action] of [['填入', 'fill'], ['填写并登录', 'login']]) {
        const invoke = button(label);
        invoke(); invoke();
        await tick();
        expect(vaultQuickFill).toHaveBeenLastCalledWith({ pageId: 'p', documentId: 'd', entryId: '1', mode: 'select', action });
      }
      expect(vaultQuickFill).toHaveBeenCalledTimes(2);
    } else {
      button('添加账号')();
      await tick();
      expect(vaultQuickFill).toHaveBeenCalledWith(expect.objectContaining({ mode: 'add', action: 'fill' }));
    }
    page.takenOver = true;
    button('只交还')();
    await tick();
    button('交还并继续')();
    expect(onHandback.mock.calls).toEqual([[false], [true]]);
  } finally {
    hooks.cleanupEffects();
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});

test.each([
  ['', ''], ['not a url', ''], ['about:blank', ''], ['javascript:alert(1)', ''],
  ['https://demo.invalid/login', 'https://demo.invalid'],
])('地址 %j 空白或非法时头部安全降级为 %j，不让 new URL 崩页', async (url, expected) => {
  const page = { pageId: 'p', url, ephemeral: false, takenOver: false } as BrowserPageSummary;
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  vi.stubGlobal('window', { jiushililu: { vaultListForPage: () => new Promise(() => undefined) } });
  try {
    hooks.beginRender();
    let tree: ReturnType<typeof BrowserVaultStrip> | undefined;
    expect(() => {
      tree = BrowserVaultStrip({ page, refresh: 1, onCollapse: vi.fn(), onHandback: vi.fn(async () => undefined), onClose: vi.fn(async () => undefined) });
    }).not.toThrow();
    hooks.flushEffects();
    expect(findElementNode(tree, n => n.type === 'strong')?.props.children).toBe(expected);
  } finally {
    hooks.cleanupEffects();
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});

test('交还条按原因展示、图标 aria-hidden、关闭临时页签回调且不拉取账号', async () => {
  const vaultListForPage = vi.fn();
  const onClose = vi.fn(async () => undefined);
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  vi.stubGlobal('window', { jiushililu: { vaultListForPage } });
  const cases = [
    ['filled', '已填入，未提交。'],
    ['submitted', '已尝试单次点击登录，尚未确认登录成功。'],
    ['reentry', '请在此临时页签手动进入登录页。'],
  ] as const;
  try {
    for (const [vaultHandover, message] of cases) {
      const page = { pageId: 'tmp', url: '', ephemeral: true, takenOver: true, vaultHandover } as BrowserPageSummary;
      hooks.beginRender();
      const tree = BrowserVaultStrip({ page, refresh: 0, onCollapse: vi.fn(), onHandback: vi.fn(async () => undefined), onClose });
      hooks.flushEffects();
      expect(findElementNode(tree, n => n.props.children === message)).toBeTruthy();
      expect(findElementNode(tree, n => n.props.className === 'icon-16')?.props['aria-hidden']).toBe('true');
      const close = findElementNode(tree, n => n.props.children === '关闭临时页签');
      expect(close?.props.onClick).toBeTypeOf('function');
      (close!.props.onClick as () => void)();
      await Promise.resolve();
    }
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(vaultListForPage).not.toHaveBeenCalled();
  } finally {
    hooks.cleanupEffects();
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});

test('交还并继续仅在当前活跃主会话可接续且显式点击时放行', () => {
  const base: VaultHandbackResumeGuard = {
    activeSessionId: 's', sessionId: 's', current: { id: 's', kind: 'main', status: 'idle' },
    running: false, worktreeCleaned: false,
  };
  expect(canContinueAfterVaultHandback(base)).toBe(true);
  const blocked: Partial<VaultHandbackResumeGuard>[] = [
    { activeSessionId: 'other' }, { sessionId: 'other' }, { current: null },
    { current: { ...base.current!, id: 'other' } }, { current: { ...base.current!, kind: 'side' } },
    { current: { ...base.current!, archivedAt: '2026-12-22' } }, { current: { ...base.current!, deletedAt: '2026-12-22' } },
    { running: true }, { worktreeCleaned: true },
    { current: { ...base.current!, status: 'running' } },
    { current: { ...base.current!, status: 'waitingApproval' } },
  ];
  for (const change of blocked) {
    expect(canContinueAfterVaultHandback({ ...base, ...change }), JSON.stringify(change)).toBe(false);
  }
});
