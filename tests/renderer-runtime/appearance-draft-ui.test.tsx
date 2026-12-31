import type * as ReactModule from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { AppearanceSettingsPane } from '../../src/renderer/src/components/settings/sections/AppearanceSettingsPane.js';
import { SegmentedControl } from '../../src/renderer/src/components/ui/SegmentedControl.js';
import * as wallpaper from '../../src/renderer/src/utils/wallpaper.js';
import { sanitizeSettings } from '../../src/renderer/src/services/host-bridge.js';
import type { AppearanceDraftGuard } from '../../src/renderer/src/components/settings/sections/appearance-draft.js';
import {
  isWorkspacePeeking,
  setWorkspacePeek,
  useWorkspacePeekSettings,
} from '../../src/renderer/src/components/settings/utils/workspace-peek.js';
import {
  createHookRuntime,
  findElementNode,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness.js';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness.js');
  return createMockedReactModule(actual);
});

afterEach(() => {
  setWorkspacePeek(false);
  setActiveHookRuntime(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function installWindow() {
  const events = new EventTarget();
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    setTimeout: () => 1,
    clearTimeout: vi.fn(),
  });
  vi.stubGlobal('document', {
    documentElement: { dataset: {}, style: { setProperty: vi.fn(), removeProperty: vi.fn() } },
  });
  return events;
}

function mountPane(settings = DEFAULT_HOST_APP_SETTINGS, initialVisible = true) {
  const events = installWindow();
  const hook = createHookRuntime();
  setActiveHookRuntime(hook.runtime);
  const updateSettingsLatest = vi.fn(async (updater: (current: typeof DEFAULT_HOST_APP_SETTINGS) => typeof DEFAULT_HOST_APP_SETTINGS) => {
    updater(DEFAULT_HOST_APP_SETTINGS);
    return true;
  });
  let guard: AppearanceDraftGuard | null = null;
  let visible = initialVisible;
  const props = {
    open: true,
    initialSection: 'general' as const,
    settings,
    updateSettingsLatest,
    onDraftGuardChange: (next: AppearanceDraftGuard | null) => { guard = next; },
  };
  const render = (nextVisible?: boolean) => {
    if (nextVisible !== undefined) visible = nextVisible;
    hook.beginRender();
    const tree = AppearanceSettingsPane({ ...props, visible });
    hook.flushEffects();
    return tree;
  };
  return { hook, render, updateSettingsLatest, events, getGuard: () => guard };
}

function choose(tree: ReturnType<ReturnType<typeof mountPane>['render']>, label: string, value: string) {
  const group = findElementNode(tree, (node) => node.type === SegmentedControl && node.props.ariaLabel === label);
  expect(group, label).toBeTruthy();
  (group!.props.onValueChange as (value: string) => void)(value);
}

function click(tree: unknown, label: string) {
  const button = findElementNode(tree, (node) => typeof node.props.onClick === 'function' &&
    (node.props.children === label || (node.type === 'button' &&
      Boolean(findElementNode(node.props.children, (child) => child.props.children === label)))));
  expect(button, label).toBeTruthy();
  (button!.props.onClick as () => void)();
}

const imageUrl = 'data:image/png;base64,AA==';
const imageSettings = {
  ...DEFAULT_HOST_APP_SETTINGS,
  customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme, enabled: true, backgroundImageUrl: imageUrl },
};

it('分段器当前项禁用时，键盘仍能进入并用纵向箭头跳过禁用项', () => {
  const hook = createHookRuntime();
  setActiveHookRuntime(hook.runtime);
  hook.beginRender();
  const picked = vi.fn();
  const tree = SegmentedControl({ ariaLabel: '卡片材质', value: 'locked', onValueChange: picked, options: [
    { value: 'locked', label: '已禁用', disabled: true },
    { value: 'frosted', label: '半透明磨砂' },
    { value: 'solid', label: '不透明实色' },
  ] });
  const tabTarget = findElementNode(tree, (node) => node.props.role === 'radio' && !node.props.disabled && node.props.tabIndex === 0);
  const focused = findElementNode(tree, (node) => node.props.children === '半透明磨砂');
  expect(focused).toBeTruthy();
  const group = findElementNode(tree, (node) => node.props.role === 'radiogroup');
  (group!.props.onKeyDown as (event: { key: string; preventDefault: () => void }) => void)({ key: 'ArrowUp', preventDefault: vi.fn() });
  expect(tabTarget).toBeTruthy();
  expect(picked).toHaveBeenCalledExactlyOnceWith('solid');
});

describe('外观草稿真实组件入口', () => {
  it('输出动效切换、逐项微调、放弃、应用与重置', async () => {
    const env = mountPane();
    const presets = ['轻落墨（默认）', '只动状态', '极简静止'];
    const pressed = () => presets.filter(label => findElementNode(env.render(), node =>
      node.props.children === label && node.props['aria-pressed'] === true));
    const toggle = () => findElementNode(env.render(), node => node.props['aria-expanded'] !== undefined &&
      (node.props.children === '分项自定义' ||
        Boolean(findElementNode(node.props.children, child => child.props.children === '分项自定义'))))!;
    expect(toggle().props['aria-expanded']).toBe(false);
    for (const label of [...presets.slice(1), presets[0]]) {
      click(env.render(), label);
      expect(pressed()).toEqual([label]);
    }
    expect(env.getGuard()?.dirty).toBe(false);
    (toggle().props.onClick as () => void)();
    expect(toggle().props['aria-expanded']).toBe(true);
    choose(env.render(), '气泡入场', 'none');
    expect(pressed()).toEqual([]);
    expect(findElementNode(env.render(), node => node.props.children === '自定义')).toBeTruthy();
    expect(env.getGuard()?.dirty).toBe(true);
    env.getGuard()!.discard();
    expect(pressed()).toEqual([presets[0]]);
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
    choose(env.render(), '等待提示', 'dot');
    choose(env.render(), '文字淡入', 'none');
    choose(env.render(), '成果轻亮', 'none');
    expect(pressed()).toEqual([]);
    env.updateSettingsLatest.mockImplementationOnce(async updater => {
      expect(updater(DEFAULT_HOST_APP_SETTINGS).outputMotion).toEqual({
        preset: 'custom', bubbleEnter: 'grow', waitingIndicator: 'dot', streamTextFade: 'none', artifactReady: 'none',
      });
      return true;
    });
    expect(await env.getGuard()!.apply()).toBe(true);
    env.render();
    expect(env.getGuard()?.dirty).toBe(false);
    click(env.render(), '恢复默认外观');
    expect(pressed()).toEqual([presets[0]]);
  });

  it('修改先进入草稿，应用时才批量保存并保留其它最新设置', async () => {
    const env = mountPane();
    const tree = env.render();
    const theme = findElementNode(tree, (node) => node.type === SegmentedControl && node.props['ariaLabel'] === '界面主题');
    expect(theme).toBeTruthy();
    (theme!.props.onValueChange as (value: 'dark') => void)('dark');
    env.render();
    expect(env.getGuard()?.dirty).toBe(true);
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();

    const latest = { ...DEFAULT_HOST_APP_SETTINGS, defaultShell: 'git-bash' as const };
    env.updateSettingsLatest.mockImplementationOnce(async (updater) => {
      const next = updater(latest);
      expect(next.theme).toBe('dark');
      expect(next.defaultShell).toBe('git-bash');
      return true;
    });
    expect(await env.getGuard()!.apply()).toBe(true);
    expect(env.updateSettingsLatest).toHaveBeenCalledTimes(1);
    env.render();
    expect(env.getGuard()?.dirty).toBe(false);
  });

  it('透视订阅携带外观草稿并在松开后清空', () => {
    const hook = createHookRuntime();
    setActiveHookRuntime(hook.runtime);
    hook.beginRender();
    expect(useWorkspacePeekSettings()).toBeNull();
    const draft = { ...DEFAULT_HOST_APP_SETTINGS, theme: 'dark' as const };
    setWorkspacePeek(true, draft);
    hook.beginRender();
    expect(useWorkspacePeekSettings()).toBe(draft);
    setWorkspacePeek(false);
    hook.beginRender();
    expect(useWorkspacePeekSettings()).toBeNull();
  });

  it('按键透视开始后，即使焦点移开也由窗口收到松键并恢复', () => {
    const env = mountPane();
    click(env.render(), '卡片与材质');
    choose(env.render(), '界面主题', 'dark');
    const peek = findElementNode(env.render(), (node) => node.props.children === '按住透视工作区');
    expect(peek).toBeTruthy();
    (peek!.props.onKeyDown as (event: { key: string; preventDefault: () => void }) => void)({ key: 'Enter', preventDefault: vi.fn() });
    env.render();
    expect(isWorkspacePeeking()).toBe(true);
    expect(useWorkspacePeekSettings()?.theme).toBe('dark');
    env.events.dispatchEvent(Object.assign(new Event('keyup'), { key: 'Enter' }));
    env.render();
    expect(isWorkspacePeeking()).toBe(false);
    expect(useWorkspacePeekSettings()).toBeNull();
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
  });

  it('指针透视投射草稿壁纸和基底，窗口失焦时恢复已保存外观', () => {
    const env = mountPane(imageSettings);
    click(env.render(), '卡片与材质');
    choose(env.render(), '界面主题', 'dark');
    choose(env.render(), '壁纸来源', 'paper');
    const peek = findElementNode(env.render(), (node) => node.props['aria-label'] === '按住透视工作区' && typeof node.props.onPointerDown === 'function');
    expect(peek).toBeTruthy();
    (peek!.props.onPointerDown as (event: { preventDefault: () => void }) => void)({ preventDefault: vi.fn() });
    env.render();
    expect(document.documentElement.dataset.baseTheme).toBe('dark');
    expect(document.documentElement.dataset.hasWallpaper).toBe('false');
    expect(useWorkspacePeekSettings()?.customTheme.backgroundImageUrl).toBeNull();

    env.events.dispatchEvent(new Event('blur'));
    env.render();
    expect(document.documentElement.dataset.baseTheme).toBe('light');
    expect(document.documentElement.dataset.hasWallpaper).toBe('true');
    expect(useWorkspacePeekSettings()).toBeNull();
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
  });

  it('放弃改动恢复已保存外观并清除 dirty', () => {
    const env = mountPane();
    let tree = env.render();
    const theme = findElementNode(tree, (node) => node.type === SegmentedControl && node.props['ariaLabel'] === '界面主题');
    (theme!.props.onValueChange as (value: 'dark') => void)('dark');
    env.render();
    expect(env.getGuard()?.dirty).toBe(true);
    env.getGuard()!.discard();
    tree = env.render();
    const restored = findElementNode(tree, (node) => node.type === SegmentedControl && node.props['ariaLabel'] === '界面主题');
    expect(restored?.props.value).toBe(DEFAULT_HOST_APP_SETTINGS.theme);
    expect(env.getGuard()?.dirty).toBe(false);
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
  });

  it('导入强调色时替换顶层颜色并同步旧字段镜像', async () => {
    const env = mountPane(wallpaper.withAccentColor(DEFAULT_HOST_APP_SETTINGS, '#2f6f58'));
    click(env.render(), '卡片与材质');
    click(env.render(), '导入配置');
    const text = findElementNode(env.render(), (node) => node.type === 'textarea');
    expect(text).toBeTruthy();
    (text!.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'jsll-appearance-v1:{"v":1,"accentColor":"#7148b0"}' },
    });
    click(env.render(), '应用导入');
    env.render();
    expect(env.getGuard()?.dirty).toBe(true);
    env.updateSettingsLatest.mockImplementationOnce(async (apply) => {
      const next = apply(wallpaper.withAccentColor(DEFAULT_HOST_APP_SETTINGS, '#2f6f58'));
      expect(next.accentColor).toBe('#7148b0');
      expect(next.customTheme.accentColor).toBe(next.accentColor);
      return true;
    });
    expect(await env.getGuard()!.apply()).toBe(true);
  });

  it('合法 Hex 在失焦前已是未应用草稿', async () => {
    const env = mountPane();
    choose(env.render(), '强调色', 'custom');
    const input = findElementNode(env.render(), (node) => node.type === 'input' && node.props['aria-label'] === '强调色 Hex 值');
    expect(input).toBeTruthy();
    (input!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '#7148b0' } });
    env.render();
    expect(env.getGuard()?.dirty).toBe(true);
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
    env.updateSettingsLatest.mockImplementationOnce(async (apply) => apply(DEFAULT_HOST_APP_SETTINGS).accentColor === '#7148b0');
    expect(await env.getGuard()!.apply()).toBe(true);
  });

  it('应用在途时继续调节，保存成功也保留后续改动', async () => {
    const env = mountPane();
    choose(env.render(), '界面主题', 'dark');
    env.render();
    const reply = Promise.withResolvers<boolean>();
    env.updateSettingsLatest.mockImplementationOnce((apply) => {
      expect(apply(DEFAULT_HOST_APP_SETTINGS).theme).toBe('dark');
      return reply.promise;
    });
    const saving = env.getGuard()!.apply();
    choose(env.render(), '界面主题', 'light');
    reply.resolve(true);
    await saving;
    env.render();
    expect(env.getGuard()?.dirty).toBe(true);
    env.updateSettingsLatest.mockImplementationOnce(async (apply) => apply(DEFAULT_HOST_APP_SETTINGS).theme === 'light');
    expect(await env.getGuard()!.apply()).toBe(true);
    expect(env.updateSettingsLatest).toHaveBeenCalledTimes(2);
  });

  it('切至纯纸底再回静态图片，恢复本轮图片槽里的来源', () => {
    const env = mountPane(imageSettings);
    click(env.render(), '卡片与材质');
    const thumbnail = (tree: unknown) => findElementNode(tree, (node) => node.type === 'img' && node.props.src === imageUrl);
    expect(thumbnail(env.render())).toBeTruthy();
    choose(env.render(), '壁纸来源', 'paper');
    expect(thumbnail(env.render())).toBeNull();
    choose(env.render(), '壁纸来源', 'image');
    expect(thumbnail(env.render())).toBeTruthy();
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
  });

  it('壁纸微缩图从共享画布使用遮罩、侧栏和承载面令牌', () => {
    const env = mountPane(imageSettings);
    click(env.render(), '卡片与材质');
    const preview = findElementNode(env.render(), (node) => node.props.role === 'img' && node.props['aria-label'] === '工作区微缩预览');
    expect(preview).toBeTruthy();
    expect(preview?.props['data-has-wallpaper']).toBe('true');
    const scrim = findElementNode(preview?.props.children, (node) => (node.props.style as ReactModule.CSSProperties | undefined)?.backgroundColor === 'var(--wallpaper-scrim)');
    const sidebar = findElementNode(preview?.props.children, (node) => (node.props.style as ReactModule.CSSProperties | undefined)?.backgroundColor === 'var(--bg-sidebar)');
    expect(scrim).toBeTruthy();
    expect(sidebar).toBeTruthy();
  });

  it('放弃后迟到的壁纸采样不会复活草稿', async () => {
    const env = mountPane(imageSettings);
    const reply = Promise.withResolvers<wallpaper.DerivedWallpaperPalette[]>();
    const sample = vi.spyOn(wallpaper, 'extractWallpaperPaletteCandidates').mockReturnValueOnce(reply.promise);
    choose(env.render(), '强调色', 'wallpaper');
    env.render();
    expect(sample).toHaveBeenCalledExactlyOnceWith(imageUrl, imageSettings.customTheme.wallpaperVariant, false);
    env.getGuard()!.discard();
    env.render();
    reply.resolve([{ accentColor: '#2f5d9f', foregroundColor: '#1f1c1e', surfaceColor: '#fcfbfa' }]);
    await reply.promise;
    env.render();
    expect(env.getGuard()?.dirty).toBe(false);
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
  });

  it('没有壁纸时仍可启用跟随，随后图片解码失败也保留新壁纸和开关', async () => {
    const env = mountPane();
    const readAsDataURL = vi.fn();
    vi.stubGlobal('FileReader', class {
      result = imageUrl;
      onload?: () => void;
      readAsDataURL(file: File) { readAsDataURL(file); this.onload?.(); }
    });
    const sample = vi.spyOn(wallpaper, 'extractWallpaperPaletteCandidates').mockResolvedValueOnce(null);
    choose(env.render(), '强调色', 'wallpaper');
    click(env.render(), '卡片与材质');
    const fileInput = findElementNode(env.render(), (node) => node.type === 'input' && node.props.type === 'file');
    expect(fileInput).toBeTruthy();
    const file = new File(['fixture'], 'wallpaper.png', { type: 'image/png' });
    (fileInput!.props.onChange as (event: unknown) => void)({ target: { value: 'wallpaper.png', files: [file] } });
    expect(readAsDataURL).toHaveBeenCalledExactlyOnceWith(file);
    expect(sample).toHaveBeenCalledExactlyOnceWith(imageUrl, DEFAULT_HOST_APP_SETTINGS.customTheme.wallpaperVariant, false);
    await Promise.resolve();
    env.render();
    expect(env.getGuard()?.dirty).toBe(true);
    expect(env.updateSettingsLatest).not.toHaveBeenCalled();
    env.updateSettingsLatest.mockImplementationOnce(async (apply) => {
      const next = apply(DEFAULT_HOST_APP_SETTINGS);
      expect(next.customTheme.backgroundImageUrl).toBe(imageUrl);
      expect(next.customTheme.autoThemeFromWallpaper).toBe(true);
      return true;
    });
    expect(await env.getGuard()!.apply()).toBe(true);
  });

  it('跟随壁纸只在强调色区选择，构图与效果不再提供第二个开关', () => {
    const env = mountPane(imageSettings);
    const sample = vi.spyOn(wallpaper, 'extractWallpaperPaletteCandidates').mockResolvedValueOnce(null);
    choose(env.render(), '强调色', 'wallpaper');
    click(env.render(), '卡片与材质');
    click(env.render(), '构图与效果');
    const tree = env.render();
    expect(sample).toHaveBeenCalledExactlyOnceWith(imageUrl, imageSettings.customTheme.wallpaperVariant, false);
    expect(findElementNode(tree, (node) => node.props.ariaLabel === '壁纸模糊')).toBeTruthy();
    expect(findElementNode(tree, (node) => node.props.label === '根据壁纸匹配界面配色')).toBeNull();
    const variant = findElementNode(tree, (node) => node.type === SegmentedControl && node.props.ariaLabel === '根据壁纸匹配界面配色');
    expect(variant?.props.value).toBe(imageSettings.customTheme.wallpaperVariant);
  });

  it('旧配置回退后让嵌套镜像与顶层一致', () => {
    const migrated = sanitizeSettings({ ...imageSettings, accentColor: null });
    expect(migrated.accentColor).toBe(imageSettings.customTheme.accentColor);
    const canonical = sanitizeSettings({ ...imageSettings, accentColor: '#7148b0' });
    expect(canonical.accentColor).toBe('#7148b0');
    expect(canonical.customTheme.accentColor).toBe('#7148b0');
  });

  it('从 hidden(visible=false) 切换到 visible=true 时 hook 数量一致且不崩', () => {
    const env = mountPane(DEFAULT_HOST_APP_SETTINGS, false);
    expect(env.render()).toBeNull();
    const tree = env.render(true);
    expect(tree).toBeTruthy();
    expect(findElementNode(tree, (node) => node.props['aria-label'] === '输出动效')).toBeTruthy();
  });
});
