import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog as RadixDialog, Popover as RadixPopover, Slider as RadixSlider } from 'radix-ui';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { Popover } from '@renderer/components/ui/Popover';
import { Slider } from '@renderer/components/ui/Slider';
import { WallpaperLayer } from '@renderer/components/genui/WallpaperLayer';
import { resolveTitleBarOverlayColors } from '@renderer/utils/titlebar-color';
import { contrastRatio } from '@renderer/utils/wallpaper';
import { renderToStaticMarkup } from 'react-dom/server';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@renderer/components/ui/Toast', () => ({ useToast: () => ({ show: showToast }) }));

describe('共享控件', () => {
  it('滑条拖动显示本地值，预览与提交独立，松手后接收外部值', () => {
    const hooks = createHookRuntime();
    const onValueChange = vi.fn();
    const onValueCommit = vi.fn();
    setActiveHookRuntime(hooks.runtime);
    try {
      const render = (value: number) => {
        hooks.beginRender();
        const tree = Slider({ min: 0, max: 100, value, onValueChange, onValueCommit, ariaLabel: 'Opacity' });
        return tree as React.ReactElement<React.ComponentProps<typeof RadixSlider.Root>>;
      };
      let slider = render(20);
      expect(slider.props['aria-label']).toBeUndefined();
      expect(findElementNode(slider, (el) => el.type === RadixSlider.Thumb)?.props['aria-label']).toBe('Opacity');
      const pointer = { pointerId: 1, button: 0 } as React.PointerEvent<HTMLSpanElement>;
      slider.props.onPointerDownCapture?.(pointer);
      slider.props.onValueChange?.([40]);
      slider = render(20);
      slider.props.onValueChange?.([65]);
      slider = render(10);
      expect(slider.props.value).toEqual([65]);
      expect(onValueChange.mock.calls).toEqual([[40], [65]]);
      expect(onValueCommit).not.toHaveBeenCalled();

      slider.props.onPointerUp?.(pointer);
      slider.props.onValueCommit?.(slider.props.value!);
      expect(onValueCommit.mock.calls).toEqual([[65]]);
      expect(render(70).props.value).toEqual([70]);

      slider = render(70);
      slider.props.onPointerDownCapture?.(pointer);
      slider.props.onValueChange?.([80]);
      expect(render(70).props.value).toEqual([80]);
      slider.props.onPointerCancel?.(pointer);
      expect(render(70).props.value).toEqual([70]);
      expect(onValueCommit).toHaveBeenCalledTimes(1);
    } finally {
      setActiveHookRuntime(null);
    }
  });

  it('Popover 保留 Radix 的默认初始焦点，调用者仍可自定', () => {
    const hooks = createHookRuntime();
    setActiveHookRuntime(hooks.runtime);
    try {
      const content = (onOpenAutoFocus?: (event: Event) => void) => findElementNode(
        Popover({ trigger: <button>Open</button>, children: <input />, onOpenAutoFocus }),
        (el) => el.type === RadixPopover.Content,
      );
      expect(content()?.props.onOpenAutoFocus).toBeUndefined();
      const trigger = {};
      const heading = {};
      const doc = { activeElement: trigger };
      const focusHeading = vi.fn(() => { doc.activeElement = heading; });
      class Content extends EventTarget {
        contains(element: unknown) { return element === heading; }
      }
      vi.stubGlobal('document', doc);
      vi.stubGlobal('HTMLElement', Content);
      const target = new Content();
      const focus = new Event('focus', { cancelable: true });
      target.addEventListener('focus', content(focusHeading)!.props.onOpenAutoFocus as EventListener);
      target.dispatchEvent(focus);
      expect(focusHeading).toHaveBeenCalledWith(focus);
      expect(doc.activeElement).toBe(heading);
      expect(focus.defaultPrevented).toBe(true);
    } finally {
      setActiveHookRuntime(null);
      vi.unstubAllGlobals();
    }
  });

  it.each(['modal', 'light'] as const)('长标题在 %s 变体内可折行', (variant) => {
    const hooks = createHookRuntime();
    setActiveHookRuntime(hooks.runtime);
    vi.stubGlobal('document', { activeElement: null });
    try {
      const title = 'LongTitle'.repeat(32);
      const dialog = ModalDialog({ open: true, onOpenChange: vi.fn(), title, variant, children: null });
      const heading = findElementNode(dialog, (el) => el.type === RadixDialog.Title);
      expect(heading?.props.children).toBe(title);
      expect(heading?.props.className).toContain('[overflow-wrap:anywhere]');
      expect(heading?.props.className).toContain('min-w-0');
    } finally {
      setActiveHookRuntime(null);
      vi.unstubAllGlobals();
    }
  });

  it('彩墨实底与激活图标轻底分层，忙碌态不可操作', () => {
    const html = renderToStaticMarkup(<>
      <Button variant="tinted" tint="amber" size="sm" loading>Save</Button>
      <IconButton label="Pinned" active />
    </>);
    expect(html).toContain('data-tint="amber"');
    expect(html).toContain('control-micro');
    expect(html.match(/control-stamp/g)).toHaveLength(1);
    expect(html.match(/control-icon-active/g)).toHaveLength(1);
    expect(html).not.toContain('control-tinted');
    expect(html).not.toContain('control-porcelain');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('disabled=""');
  });
});

describe('壁纸上的窗口三键', () => {
  it.each([
    ['light', '#fcfbfa', '#1f1c1e'],
    ['dark', '#19171c', '#f2eeee'],
  ] as const)('在 %s 主题中使用足够对比的实色按钮底', (theme, frameColor, symbolColor) => {
    const canvas = {};
    const frame = { closest: (selector: string) => selector === '.workspace-canvas' ? canvas : null };
    vi.stubGlobal('document', {
      documentElement: { dataset: { hasWallpaper: 'true' } },
      querySelector: (selector: string) => selector === '.workspace-canvas' ? canvas :
        selector === '.window-topbar[data-window-controls]' ? frame : null,
    });
    vi.stubGlobal('window', {
      getComputedStyle: () => ({
        backgroundColor: 'transparent',
        getPropertyValue: (name: string) => name === '--wallpaper-controls-bg' ? frameColor : '',
      }),
    });
    try {
      const actual = resolveTitleBarOverlayColors({ resolvedBaseTheme: theme });
      expect(actual).toEqual({ color: frameColor, symbolColor });
      expect(contrastRatio(actual.color, actual.symbolColor)).toBeGreaterThan(4.5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('视频壁纸随系统、应用动效和窗口状态暂停，错误时退回静图并提示', () => {
  const hooks = createHookRuntime();
  setActiveHookRuntime(hooks.runtime);
  const win = Object.assign(new EventTarget(), { matchMedia: () => motion });
  const motion = Object.assign(new EventTarget(), { matches: false });
  let focused = true;
  const doc = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} as DOMStringMap }, hidden: false, hasFocus: () => focused,
  });
  const disconnect = vi.fn();
  let attributeChanged!: () => void;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { attributeChanged = callback; }
    observe = vi.fn();
    disconnect = disconnect;
  });
  try {
    const source = 'data:image/png;base64,wallpaper';
    const layer = WallpaperLayer({ src: source, videoToken: 'token' }) as React.ReactElement;
    const render = () => {
      hooks.beginRender();
      return (layer.type as (props: unknown) => React.ReactNode)(layer.props);
    };
    const initial = findElementNode(render(), (el) => el.type === 'video')!;
    const video = { paused: true, play: vi.fn(async () => { video.paused = false; }),
      pause: vi.fn(() => { video.paused = true; }) };
    (initial.props.ref as { current: unknown }).current = video;
    hooks.flushEffects();
    expect(video.play).toHaveBeenCalledTimes(1);

    motion.matches = true;
    motion.dispatchEvent(new Event('change'));
    expect(video.paused).toBe(true);
    doc.documentElement.dataset.reducedMotion = 'true';
    motion.matches = false;
    motion.dispatchEvent(new Event('change'));
    expect(video.play).toHaveBeenCalledTimes(1);
    delete doc.documentElement.dataset.reducedMotion;
    attributeChanged();
    expect(video.play).toHaveBeenCalledTimes(2);

    focused = false;
    win.dispatchEvent(new Event('blur'));
    expect(video.paused).toBe(true);
    doc.hidden = true;
    focused = true;
    win.dispatchEvent(new Event('focus'));
    expect(video.play).toHaveBeenCalledTimes(2);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(video.play).toHaveBeenCalledTimes(3);

    (initial.props.onError as () => void)();
    expect(findElementNode(render(), (el) => el.type === 'img')?.props.src).toBe(source);
    expect(showToast).toHaveBeenCalledWith({ tone: 'error', message: expect.stringContaining('视频壁纸无法播放') });
    hooks.flushEffects();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(video.paused).toBe(true);
  } finally {
    hooks.cleanupEffects();
    setActiveHookRuntime(null);
    vi.unstubAllGlobals();
  }
});
