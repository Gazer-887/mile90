import React from 'react';
import type * as ReactModule from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { CollapsibleSection } from '../../src/renderer/src/components/ui/CollapsibleSection';
import { SlidingIndicator } from '../../src/renderer/src/components/ui/SlidingIndicator';
import { useThemeAndWindowSync, useWindowState } from '../../src/renderer/src/hooks/useThemeAndWindowSync';
import { getLocale, setActiveLocale } from '../../src/shared/i18n';
import { createHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

it('折叠保留内容，收起时限制焦点，展开时恢复', () => {
  const render = (open: boolean) => renderToString(
    <CollapsibleSection open={open} id="group"><button>打开产物会话</button></CollapsibleSection>,
  );
  expect(render(false)).toMatch(/id="group" data-expanded="false" inert="".*打开产物会话/);
  expect(render(true)).toMatch(/id="group" data-expanded="true" class=.*打开产物会话/);
  expect(render(true)).not.toContain(' inert');
});

it('滑动指示先落位再启用过渡，切换目标后更新，空激活态淡出', () => {
  const hook = createHookRuntime();
  const target = { getBoundingClientRect: () => ({ left: 55, top: 40, width: 60, height: 25 }) };
  const container = {
    scrollLeft: 12, scrollTop: 5, clientLeft: 1, clientTop: 2,
    getBoundingClientRect: () => ({ left: 10, top: 20 }),
    querySelector: vi.fn<() => typeof target | null>().mockReturnValue(target),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  const indicator = { style: { opacity: '0' }, dataset: {} as Record<string, string>, parentElement: container };
  let update: (() => void) | undefined;
  let paint: (() => void) | undefined;
  vi.stubGlobal('window', {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    requestAnimationFrame: (cb: () => void) => { paint = cb; return 1; }, cancelAnimationFrame: vi.fn(),
  });
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { update = callback; }
    observe() { /* 由测试触发内容变动。 */ }
    disconnect() { /* 每用例清理作用域。 */ }
  });
  setActiveHookRuntime(hook.runtime);
  try {
    hook.beginRender();
    const node = SlidingIndicator({});
    (node.props.ref as { current: unknown }).current = indicator;
    hook.flushEffects();
    expect(indicator.style).toMatchObject({ opacity: '1', width: '60px', height: '25px', transform: 'translate3d(56px, 23px, 0)' });
    expect(indicator.dataset).not.toHaveProperty('positioned');
    expect(paint).toBeTypeOf('function');
    paint?.();
    expect(indicator.dataset.positioned).toBe('true');
    container.querySelector.mockReturnValue({ getBoundingClientRect: () => ({ left: 95, top: 40, width: 61, height: 25 }) });
    expect(update).toBeTypeOf('function');
    update?.();
    expect(indicator.style).toMatchObject({ opacity: '1', width: '61px', transform: 'translate3d(96px, 23px, 0)' });
    container.querySelector.mockReturnValue(null);
    update?.();
    expect(indicator.style.opacity).toBe('0');
  } finally {
    hook.cleanupEffects();
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});

it('真实主题同步只对变更启动过渡，缺 API 和减弱动效仍更新窗口颜色', () => {
  const hook = createHookRuntime();
  const previousLocale = getLocale();
  const dataset: Record<string, string> = {};
  const transition = vi.fn((apply: () => void) => {
    apply();
    return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: vi.fn() };
  });
  const setTitleBarOverlayColors = vi.fn();
  const doc = { documentElement: { dataset, style: { setProperty: vi.fn(), removeProperty: vi.fn() } },
    querySelector: () => null, startViewTransition: transition as typeof transition | undefined };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    jiushililu: { setTitleBarOverlayColors },
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '' }),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), requestAnimationFrame: () => 1, cancelAnimationFrame: vi.fn(),
  });
  setActiveHookRuntime(hook.runtime);
  const render = (theme: 'light' | 'dark', reducedMotion = false, fontFamily: string | null = null) => {
    hook.beginRender();
    const windowState = useWindowState();
    useThemeAndWindowSync({
      ...windowState,
      settings: { ...windowState.settings, theme, reducedMotion, fontFamily, monoFontFamily: fontFamily },
    });
    hook.flushEffects();
  };
  try {
    render('light', false, 'Test Font');
    expect(doc.documentElement.style.setProperty).toHaveBeenCalledWith('--font-sans', '"Test Font", var(--font-sans-default)');
    expect(doc.documentElement.style.setProperty).toHaveBeenCalledWith('--font-mono', '"Test Font", var(--font-mono-default)');
    expect(dataset.theme).toBe('light');
    expect(transition).not.toHaveBeenCalled();
    render('dark');
    expect(doc.documentElement.style.removeProperty).toHaveBeenCalledWith('--font-sans');
    expect(doc.documentElement.style.removeProperty).toHaveBeenCalledWith('--font-mono');
    expect(transition).toHaveBeenCalledTimes(1);
    expect(dataset.theme).toBe('dark');
    expect(setTitleBarOverlayColors).toHaveBeenLastCalledWith(expect.objectContaining({ color: '#19171c' }));
    render('dark');
    expect(transition).toHaveBeenCalledTimes(1);
    setTitleBarOverlayColors.mockClear();
    render('light', true);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(dataset.theme).toBe('light');
    expect(dataset.reducedMotion).toBe('true');
    expect(setTitleBarOverlayColors).toHaveBeenLastCalledWith(expect.objectContaining({ color: '#fcfbfa' }));
    setTitleBarOverlayColors.mockClear();
    doc.startViewTransition = undefined;
    render('dark');
    expect(dataset.theme).toBe('dark');
    expect(dataset.reducedMotion).toBe('false');
    expect(setTitleBarOverlayColors).toHaveBeenLastCalledWith(expect.objectContaining({ color: '#19171c' }));
  } finally {
    hook.cleanupEffects();
    setActiveHookRuntime(null);
    setActiveLocale(previousLocale);
    vi.unstubAllGlobals();
  }
});
