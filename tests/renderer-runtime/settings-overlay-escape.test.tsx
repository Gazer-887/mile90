import type * as ReactModule from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { AppearanceSettingsPane } from '../../src/renderer/src/components/settings/sections/AppearanceSettingsPane';
import { createHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';

/**
 * SettingsOverlay Escape 行为回归（M5-P2）：
 * - 当 DOM 中存在打开的 Radix Popper（`[data-radix-popper-content-wrapper]` 内含
 *   `[data-state="open"]` 或 `[role="menu"]`）时，按 Escape 不得关闭设置遮罩；
 * - 无打开的 Radix Popper 时，按 Escape 正常触发 `onClose`。
 */

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

interface FakePopperWrapper {
  querySelector: (selector: string) => unknown;
}

let cleanup: (() => void) | undefined;

afterEach(() => {
  try {
    cleanup?.();
  } finally {
    cleanup = undefined;
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});

function mountSettingsOverlay(onClose: () => void) {
  const hook = createHookRuntime();
  cleanup = hook.cleanupEffects;
  const keydownListeners = new Set<(event: Event) => void>();
  let poppers: FakePopperWrapper[] = [];

  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: (type: string, listener: (event: Event) => void, capture?: boolean) => {
      if (type === 'keydown' && capture) keydownListeners.add(listener);
    },
    removeEventListener: (type: string, listener: (event: Event) => void, capture?: boolean) => {
      if (type === 'keydown' && capture) keydownListeners.delete(listener);
    },
    setTimeout: () => 0,
  });
  vi.stubGlobal('document', {
    querySelectorAll: (selector: string) => {
      if (selector === '[data-radix-popper-content-wrapper]') return poppers;
      return [];
    },
    activeElement: null,
  });

  setActiveHookRuntime(hook.runtime);
  hook.beginRender();
  SettingsOverlay({
    open: true,
    settings: DEFAULT_HOST_APP_SETTINGS,
    onUpdateSettings: async () => true,
    providers: [],
    modelMetadata: [],
    appInfo: null,
    onRefreshProviders: async () => {},
    onRefreshModels: async () => {},
    onClose,
  });
  hook.flushEffects();
  expect(keydownListeners.size).toBe(1);

  return {
    setPoppers(next: FakePopperWrapper[]) {
      poppers = next;
    },
    pressEscape() {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
      const stopPropagation = vi.spyOn(event, 'stopPropagation');
      for (const listener of keydownListeners) listener(event);
      return { prevented: event.defaultPrevented, stopped: stopPropagation.mock.calls.length > 0 };
    },
  };
}

describe('SettingsOverlay Escape 键让位回归', () => {

  it('存在打开的 Radix Popper（[data-state="open"] 或 [role="menu"]）时按 Escape 不触发 onClose', () => {
    const onClose = vi.fn();
    const env = mountSettingsOverlay(onClose);

    env.setPoppers([
      { querySelector: (sel) => (sel === '[data-state="open"]' ? {} : null) },
    ]);
    const res1 = env.pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(res1).toEqual({ prevented: false, stopped: false });

    env.setPoppers([
      { querySelector: (sel) => (sel === '[role="menu"]' ? {} : null) },
    ]);
    const res2 = env.pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(res2).toEqual({ prevented: false, stopped: false });
  });

  it('无打开的 Radix Popper 时按 Escape 正常关闭设置遮罩', () => {
    const onClose = vi.fn();
    const env = mountSettingsOverlay(onClose);

    env.setPoppers([]);
    const res = env.pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(res.prevented).toBe(true);
    expect(res.stopped).toBe(true);
  });
});

it('外观面板在切入和切出时保持 Effect 调用顺序', () => {
  const hook = createHookRuntime();
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
  });
  setActiveHookRuntime(hook.runtime);
  const effect = vi.spyOn(hook.runtime, 'useEffect');
  const props = {
    open: true,
    initialSection: 'general' as const,
    settings: DEFAULT_HOST_APP_SETTINGS,
    latestSettingsRef: { current: DEFAULT_HOST_APP_SETTINGS },
    updateSettingsLatest: async () => true,
  };
  const effectCount = (visible: boolean) => {
    effect.mockClear();
    hook.beginRender();
    const pane = AppearanceSettingsPane({ ...props, visible });
    expect(Boolean(pane)).toBe(visible);
    return effect.mock.calls.length;
  };
  const hidden = effectCount(false);
  expect(hidden).toBeGreaterThan(0);
  expect(effectCount(true)).toBe(hidden);
  expect(effectCount(false)).toBe(hidden);
});
