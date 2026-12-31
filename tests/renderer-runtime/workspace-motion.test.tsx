import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';
import { moveComposerToDock, useInitialSendMotion, usePanelPresence } from '../../src/renderer/src/hooks/useWorkspaceMotion';
import { createHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

function composer(top: number) {
  const element = new EventTarget() as HTMLElement;
  const style = { transform: '', transition: '', removeProperty(name: 'transform' | 'transition') { this[name] = ''; } };
  return Object.assign(element, { style, getBoundingClientRect: () => ({ top }) });
}

it('首发落底动画能切断，清除 transform 后浮卡仍按窗口定位', () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 16), cancelAnimationFrame: clearTimeout,
    setTimeout, clearTimeout,
  });
  const node = composer(0);
  try {
    moveComposerToDock(node, -64);
    expect(node.style.transform).toBe('translateY(-64px)');
    vi.advanceTimersByTime(16);
    expect(node.style.transition).toContain('--duration-flip');
    expect(node.style.transform).toBe('translateY(0px)');
    node.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'transform' }));
    expect(node.style.transform).toBe('');
    expect(node.style.transition).toBe('');
    moveComposerToDock(node, 64);
    node.dispatchEvent(new Event('pointerdown'));
    expect(node.style.transform).toBe('');
    vi.advanceTimersByTime(320);
    expect(node.style.transition).toBe('');
    moveComposerToDock(node, 64);
    vi.advanceTimersByTime(320);
    expect(node.style.transform).toBe('');
    expect(node.style.transition).toBe('');
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('首发坐标只交给本次会话，过期交接不会移动输入台', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(), setTimeout, clearTimeout,
  });
  const { runtime, beginRender, flushEffects, cleanupEffects } = createHookRuntime();
  const welcome = composer(60);
  const active = composer(200);
  let target = welcome;
  const root = { querySelector: () => target } as unknown as HTMLElement;
  setActiveHookRuntime(runtime);
  const render = (id: string | null) => {
    beginRender();
    const motion = useInitialSendMotion(root, id, true, false);
    flushEffects();
    return motion;
  };
  try {
    const commitFirst = render(null).capture();
    expect(commitFirst).toBeTypeOf('function');
    commitFirst?.('new');
    target = active;
    expect(render('new').revealFirstMessage).toBe(true);
    expect(active.style.transform).toBe('translateY(-140px)');
    vi.advanceTimersByTime(320);
    expect(active.style.transform).toBe('');
    target = welcome;
    const commitLater = render(null).capture();
    vi.advanceTimersByTime(801);
    commitLater?.('late');
    target = active;
    render('late');
    expect(active.style.transform).toBe('');
  } finally {
    cleanupEffects();
    setActiveHookRuntime(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('可见面板退出可重开，减弱动效下立即移除', () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout });
  const hook = createHookRuntime();
  setActiveHookRuntime(hook.runtime);
  const render = (open: boolean, reduced = false) => {
    hook.beginRender();
    const shown = usePanelPresence(open, reduced);
    hook.flushEffects();
    return shown;
  };
  try {
    expect(render(false)).toBe(false);
    expect(render(true)).toBe(true);
    expect(render(false)).toBe(true);
    vi.advanceTimersByTime(100);
    expect(render(true)).toBe(true);
    vi.advanceTimersByTime(200);
    expect(render(true)).toBe(true);
    render(false, true);
    expect(render(false, true)).toBe(false);
  } finally {
    hook.cleanupEffects();
    setActiveHookRuntime(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
