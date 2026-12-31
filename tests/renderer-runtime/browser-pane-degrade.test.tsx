import React from 'react';
import type * as ReactModule from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBanner } from '../../src/renderer/src/components/common/ErrorBanner';
import { DropdownMenu } from '../../src/renderer/src/components/ui/DropdownMenu';
import { BrowserPane } from '../../src/renderer/src/components/workbench/BrowserPane';
import type { BrowserAnnotation, BrowserPageSummary } from '../../src/shared/browser';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

/**
 * 面板在「宿主没有浏览器桥」时的降级：必须明确说明不可用，而不是渲染一个空壳
 * 或假装在加载。这是用户第一次在浏览器环境打开时会看到的状态。
 */
describe('BrowserPane 降级', () => {
  it('没有 window.jiushililuBrowser 时如实提示浏览器不可用', () => {
    // node 环境没有 window，等价于宿主未挂载浏览器桥。
    const html = renderToString(<BrowserPane sessionId="sess_1" />);
    expect(html).toContain('浏览器不可用');
    expect(html).toContain('请在桌面应用中打开');
    // 不应该出现地址栏等「假装可用」的控件。
    expect(html).not.toContain('地址栏');
  });
});

it('英文界面的空截图批注提交仍保留模型载荷原文', async () => {
  const page = {
    pageId: 'page_1', paneId: 'pane_1', title: 'Example', url: 'https://example.test/',
    loading: false, canGoBack: false, canGoForward: false, active: true,
    takenOver: false, error: null, errorDetail: null,
  } satisfies BrowserPageSummary;
  const captureDraft = vi.fn(async () => ({
    ...page, captureId: 'capture_1', width: 100, height: 80, dataUrl: 'data:image/png;base64,',
  }));
  const commitCapture = vi.fn(async ({ annotations }: { annotations: BrowserAnnotation[] }) => ({
    ...page, captureId: 'capture_1', name: 'example.png', width: 100, height: 80,
    sizeBytes: 1024, annotations,
  }));
  const insert = vi.fn(() => true);
  vi.stubGlobal('window', {
    jiushililuBrowser: {
      listPages: async () => [page], subscribe: () => () => undefined,
      setVisible: async () => undefined, captureDraft, commitCapture,
      discardCapture: async () => undefined, releasePage: async () => undefined,
    },
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
  });
  const locale = getLocale();
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  setActiveLocale('en-US');
  const render = () => {
    hooks.beginRender();
    const tree = BrowserPane({ sessionId: 'sess_1', paneId: 'pane_1', onInsertToComposer: insert });
    hooks.flushEffects();
    return tree;
  };
  const click = (tree: ReturnType<typeof render>, label: string) => {
    const button = findElementNode(tree, (node) =>
      node.props.label === label || (Array.isArray(node.props.children) && node.props.children.includes(label)),
    );
    expect(button?.props.onClick).toBeTypeOf('function');
    (button!.props.onClick as () => void)();
  };
  try {
    render();
    await Promise.resolve();
    click(render(), 'Capture and annotate');
    await Promise.resolve();
    await Promise.resolve();
    expect(captureDraft).toHaveBeenCalledWith(page.pageId);
    click(render(), 'Add text annotation');
    const surface = findElementNode(render(), (node) => typeof node.props.onPointerDown === 'function');
    (surface!.props.onPointerDown as (event: unknown) => void)({
      pointerId: 1, clientX: 20, clientY: 30,
      currentTarget: { setPointerCapture: vi.fn(), getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    });
    click(render(), 'Confirm screenshot');
    await Promise.resolve();
    expect(commitCapture).toHaveBeenCalledWith(expect.objectContaining({
      pageId: page.pageId, annotations: [{ id: 'a1', type: 'text', x: 0.2, y: 0.3, text: '批注' }],
    }));
    click(render(), 'Add to draft');
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess_1', text: expect.stringContaining('批注文字：\n- 批注'),
    }));
  } finally {
    hooks.cleanupEffects();
    setActiveHookRuntime(null);
    setActiveLocale(locale);
    vi.unstubAllGlobals();
  }
});

it('更多菜单遮挡网页期间截图失败仍显示错误，浮层退场后才恢复网页', async () => {
  const page: BrowserPageSummary = {
    pageId: 'page_1', paneId: 'pane_1', title: '测试网页', url: 'https://example.test/',
    loading: false, canGoBack: false, canGoForward: false, active: true,
    takenOver: false, error: null, errorDetail: null,
  };
  const { promise, reject } = Promise.withResolvers<never>();
  const setVisible = vi.fn(async () => undefined);
  const captureDraft = vi.fn(() => promise);
  vi.stubGlobal('window', {
    jiushililuBrowser: {
      listPages: async () => [page], subscribe: () => () => undefined,
      setBounds: async () => undefined, setVisible, captureDraft, releasePage: async () => undefined,
    },
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(),
    setInterval: vi.fn(), clearInterval: vi.fn(),
  });
  let portalPresent = false;
  vi.stubGlobal('document', {
    body: {},
    querySelectorAll: (selector: string) => portalPresent && selector.includes('[data-radix-popper-content-wrapper]') ? [{ closest: () => null }] : [],
  });
  let syncOverlay: (() => void) | undefined;
  vi.stubGlobal('ResizeObserver', class { observe = vi.fn(); disconnect = vi.fn(); });
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { syncOverlay = callback; }
    observe = vi.fn(); disconnect = vi.fn();
  });
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  const render = () => {
    hooks.beginRender();
    const tree = BrowserPane({ sessionId: 'sess_1', paneId: 'pane_1' });
    const placeholder = findElementNode(tree, (node) => node.props['aria-label'] === '网页内容区');
    (placeholder!.props.ref as { current: unknown }).current = {
      isConnected: true, closest: () => null, checkVisibility: () => true,
      getBoundingClientRect: () => ({ left: 5, top: 36, width: 260, height: 240 }),
    };
    hooks.flushEffects();
    return tree;
  };

  try {
    render();
    await Promise.resolve();
    const tree = render();
    await Promise.resolve();
    expect(setVisible).toHaveBeenLastCalledWith(page.pageId, true);

    const capture = findElementNode(tree, (node) => node.props.label === '截图并批注');
    (capture!.props.onClick as () => void)();
    await Promise.resolve();
    expect(captureDraft).toHaveBeenCalledWith(page.pageId);
    setVisible.mockClear();

    const menu = findElementNode(tree, (node) => node.type === DropdownMenu);
    expect(menu?.props.open).toBe(false);
    const changeOpen = menu!.props.onOpenChange as (open: boolean) => void;
    changeOpen(true);
    expect(setVisible).toHaveBeenCalledWith(page.pageId, false);

    portalPresent = true;
    reject(new Error('截图失败'));
    await Promise.resolve();
    const menuTree = render();
    expect(findElementNode(menuTree, (node) => node.type === DropdownMenu)?.props.open).toBe(true);
    expect(findElementNode(menuTree, (node) => node.type === ErrorBanner)?.props.error).toMatchObject({ message: '截图失败' });

    changeOpen(false);
    await Promise.resolve();
    expect(setVisible).not.toHaveBeenCalledWith(page.pageId, true);
    portalPresent = false;
    expect(syncOverlay).toBeTypeOf('function');
    syncOverlay?.();
    await Promise.resolve();
    expect(setVisible).toHaveBeenLastCalledWith(page.pageId, true);
  } finally {
    hooks.cleanupEffects();
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});
