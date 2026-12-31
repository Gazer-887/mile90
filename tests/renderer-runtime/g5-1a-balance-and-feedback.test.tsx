import React from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { Button } from '../../src/renderer/src/components/ui/Button.js';
import { IconButton } from '../../src/renderer/src/components/ui/IconButton.js';
import { EcosystemDoctorPane } from '../../src/renderer/src/components/settings/sections/EcosystemDoctorPane.js';
import { ShortcutKeycaps } from '../../src/renderer/src/components/common/ShortcutKeycaps.js';
import { DesktopAutomationBanner } from '../../src/renderer/src/components/desktop-automation/DesktopAutomationBanner.js';
import { DesktopAutomationPipViewer } from '../../src/renderer/src/components/desktop-automation/DesktopAutomationPipViewer.js';
import { SettingsNavigation } from '../../src/renderer/src/components/settings/sections/SettingsNavigation.js';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import { ShortcutsSettingsPane } from '../../src/renderer/src/components/settings/ShortcutsSettingsPane.js';
import { activeUnmounts, browserFixture, FakeBrowserEnv, findElements, mountReactTree } from './plan18-stage2-ui-harness';

const automation = {
  state: {
    active: true, paused: false, targetHwnd: null, targetTitle: null, processName: null,
    currentAction: null, hotkey: 'CommandOrControl+Alt+X', updatedAt: '2026-12-25T00:00:00Z',
  },
  onTakeover: () => {}, onHandback: () => {}, onEmergencyStop: () => {},
};

it('主键各态无光泽和内影，副键为透明细边', async () => {
  // Vitest 会替换 CSS 模块，直接读取磁盘上的样式规则。
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
  const stamp = css.match(/\.control-stamp[^{}]*\{[^}]+\}/g)?.join('\n');
  expect(stamp).toContain('background-color: var(--control-ink)');
  expect(stamp).not.toContain('linear-gradient(');
  expect(stamp).not.toContain('inset');
  expect(css).toMatch(/\.control-stamp:enabled:hover\s*\{[^}]*background-color:/);
  expect(css).toMatch(/\.control-stamp:enabled:active\s*\{[^}]*background-color:/);
  expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/);
  const secondary = css.match(/\.control-secondary\s*\{([^}]+)\}/)?.[1];
  expect(secondary).toContain('background-color: transparent');
  expect(secondary).toContain('border: 1px solid var(--control-outline)');
  expect(secondary).toContain('box-shadow: none');
  expect(secondary).not.toContain('var(--stamp-');
  expect(css).toMatch(/\.control-secondary:enabled:hover\s*\{[^}]*background-color:/);
  expect(css).toMatch(/\.control-secondary:enabled:active\s*\{[^}]*background-color:/);
});

it('副键与激活图标均不使用实色底', () => {
  const secondary = render(<Button variant="secondary" disabled />);
  expect(secondary).toContain('control-secondary');
  expect(secondary).toContain('disabled:opacity-45');
  expect(secondary).not.toContain('control-stamp');
  const active = render(<IconButton active variant="primary" label="工具" />);
  expect(active).toContain('control-icon-active');
  expect(active).not.toContain('control-stamp');
  expect(render(<IconButton label="工具" variant="secondary" />)).toContain('control-secondary');
  expect(render(<IconButton label="工具" variant="primary" disabled />)).toContain('disabled:opacity-100');
});

it('体检与复制同排等高，分别使用主键与副键', () => {
  const html = render(<EcosystemDoctorPane onNavigateSection={() => {}} />);
  const row = html.match(/<div class="flex flex-wrap items-center gap-2">([\s\S]*?)<\/div>/)?.[1];
  const buttons = row?.match(/<button\b[^>]*>/g);
  expect(buttons).toHaveLength(2);
  expect(buttons?.[0]).toContain('ecosystem-doctor-rerun');
  expect(buttons?.[0]).toContain('control-primary');
  expect(buttons?.[1]).toContain('ecosystem-doctor-copy');
  expect(buttons?.[1]).toContain('control-secondary');
  for (const button of buttons ?? []) expect(button).toContain('min-h-[34px]');
});

it('键帽与分隔符各自指定文字颜色', () => {
  const html = render(<Button><ShortcutKeycaps binding="Ctrl+K" /></Button>);
  expect(html.match(/<kbd [^>]*text-\[var\(--text-primary\)\][^>]*>/g)).toHaveLength(2);
  expect(html.match(/<kbd [^>]*bg-\[var\(--bg-subtle\)\][^>]*>/g)).toHaveLength(2);
  expect(html).toMatch(/<span [^>]*text-\[var\(--text-secondary\)\][^>]*>\+<\/span>/);
  const compactHtml = render(<ShortcutKeycaps binding="Ctrl+K" compact />);
  expect(compactHtml).toContain('<kbd');
  expect(compactHtml).toContain('text-[var(--text-primary)]');
  expect(compactHtml.replace(/<[^>]+>/g, '').trim().length).toBeGreaterThan(0);
  const disabledBindingHtml = render(<ShortcutKeycaps binding={null} />);
  expect(disabledBindingHtml).toContain('text-[var(--text-muted)]');
  expect(disabledBindingHtml.replace(/<[^>]+>/g, '').trim().length).toBeGreaterThan(0);
});

it('运行消息和急停提示均显示平台快捷键', () => {
  const html = render(<DesktopAutomationBanner {...automation} />);
  expect(html.replace(/<[^>]+>/g, '').match(/Ctrl\+Alt\+X/g)).toHaveLength(2);
  expect(html).not.toContain('CommandOrControl');
});

it('仅内嵌画中画固定在右上角', () => {
  const props = { ...automation, enabled: true, pipAutoOpen: true, highlightControls: false, pipFps: 5 as const };
  const inline = render(<DesktopAutomationPipViewer {...props} mode="inline" />);
  expect(inline).toContain('top-32 right-14');
  expect(inline).toContain('max-w-[calc(100vw-2rem)]');
  expect(inline).not.toContain('top-12');
  expect(inline).not.toContain('bottom-4');
  const detached = render(<DesktopAutomationPipViewer {...props} mode="detached" />);
  expect(detached).toContain('h-full w-full');
  expect(detached).not.toContain('top-12');
});

type Rgba = { r: number; g: number; b: number; a: number };

function parseColor(raw: string): Rgba {
  const value = raw.trim();
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    const full = hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex;
    return { r: parseInt(full.slice(0, 2), 16), g: parseInt(full.slice(2, 4), 16), b: parseInt(full.slice(4, 6), 16), a: 1 };
  }
  const m = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (!m) throw new Error(`无法解析颜色: ${raw}`);
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function relativeLuminance({ r, g, b }: Rgba): number {
  const lin = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastOnSurface(fgRaw: string, bgRaw: string): number {
  const fg = parseColor(fgRaw);
  const bg = parseColor(bgRaw);
  expect(bg.a).toBe(1);
  const blended = {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  };
  const l1 = relativeLuminance(blended);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function themeTokens(css: string, selectorPattern?: RegExp): Record<string, string> {
  const extract = (body: string) => {
    const vars: Record<string, string> = {};
    for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[match[1]!] = match[2]!.trim();
    return vars;
  };
  const rootRaw = extract(css.match(/^:root\s*\{([^}]+)\}/m)?.[1] ?? '');
  const raw = selectorPattern ? { ...rootRaw, ...extract(css.match(selectorPattern)?.[1] ?? '') } : rootRaw;
  const resolveVar = (value: string, depth = 0): string => {
    if (depth > 10) throw new Error('CSS 变量循环引用');
    const m = value.trim().match(/^var\((--[\w-]+)\)$/);
    return m ? resolveVar(raw[m[1]] ?? '', depth + 1) : value.trim();
  };
  const resolved: Record<string, string> = {};
  for (const key of Object.keys(raw)) resolved[key] = resolveVar(raw[key]!);
  return resolved;
}

it('浅深令牌弱化文字、强调色、副键边框与焦点环均满足数值对比度门禁', async () => {
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = fs.readFileSync('src/renderer/src/styles/tokens.css', 'utf8');
  const light = themeTokens(css, /^:root\s*\{([^}]+)\}/m);
  const dark = themeTokens(css, /\[data-theme="dark"\][^{]*\{([^}]+)\}/);
  for (const [name, vars] of [['light', light], ['dark', dark]] as const) {
    // 前提校准：确实解析到完整明暗令牌块，而非空对象导致的假断言。
    expect(Object.keys(vars).length, name).toBeGreaterThan(60);
    for (const surface of ['--bg-canvas', '--bg-island', '--bg-subtle', '--bg-elevated']) {
      expect(vars[surface], `${name}${surface} 已解析为实色`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(parseColor(vars[surface]!).a, `${name}${surface}`).toBe(1);
      expect(contrastOnSurface(vars['--pack-fg-muted']!, vars[surface]!), `${name} muted on ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastOnSurface(vars['--pack-fg-secondary']!, vars[surface]!), `${name} secondary text on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastOnSurface(vars['--pack-accent']!, vars['--pack-accent-fg']!), `${name} accent fg`).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnSurface(vars['--pack-accent']!, vars['--bg-island']!), `${name} accent vs island`).toBeGreaterThanOrEqual(3);
    expect(contrastOnSurface(vars['--control-outline']!, vars['--bg-island']!), `${name} outline on island`).toBeGreaterThanOrEqual(3);
    expect(contrastOnSurface(vars['--control-outline']!, vars['--bg-canvas']!), `${name} outline on canvas`).toBeGreaterThanOrEqual(3);
    expect(contrastOnSurface(vars['--focus-ring']!, vars['--bg-island']!), `${name} focus ring`).toBeGreaterThanOrEqual(3);
    expect(contrastOnSurface(vars['--text-primary']!, vars['--bg-subtle']!), `${name} keycap text on keycap bg`).toBeGreaterThanOrEqual(4.5);
  }
});

it('IconButton 全部钢印变体禁用保留实底，非钢印与激活轻底禁用走透明度且互不混挂', () => {
  for (const variant of ['primary', 'info', 'success', 'warning', 'danger', 'slate', 'teal', 'plum'] as const) {
    const html = render(<IconButton label="钢印" variant={variant} disabled />);
    expect(html, variant).toContain('control-stamp');
    expect(html, variant).toContain('disabled:opacity-100');
    expect(html, variant).not.toContain('disabled:opacity-45');
  }
  for (const html of [
    render(<IconButton label="副键" variant="secondary" disabled />),
    render(<IconButton label="幽灵" variant="ghost" disabled />),
    render(<IconButton label="激活钢印" variant="primary" active disabled />),
  ]) {
    expect(html).toContain('disabled:opacity-45');
    expect(html).not.toContain('disabled:opacity-100');
  }
});

function withPlatform(platform: string, run: () => void) {
  const original = Object.getOwnPropertyDescriptor(navigator, 'platform');
  try {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
    run();
  } finally {
    if (original) Object.defineProperty(navigator, 'platform', original);
  }
}

it('急停快捷键在 Windows、Mac、编辑保留键、空串与非法串下均给出可用平台文案', () => {
  const prevLocale = getLocale();
  const renderText = (hotkey: string) => render(<DesktopAutomationBanner {...automation} state={{ ...automation.state, hotkey }} />).replace(/<[^>]+>/g, '');
  try {
    setActiveLocale('zh-CN');
    withPlatform('Win32', () => {
      expect(renderText('CommandOrControl+Alt+X').match(/Ctrl\+Alt\+X/g)).toHaveLength(2);
      expect(renderText('commandorcontrol+shift+k')).toContain('Ctrl+Shift+K');
      expect(renderText('CommandOrControl+C')).toContain('Ctrl+C');
      const empty = renderText('');
      expect(empty).toContain('按 Esc 急停');
      expect(empty).not.toContain('按  急停');
      expect(empty).not.toContain('或全局按  急停');
      expect(renderText('   ')).toContain('按 Esc 急停');
      expect(renderText('not-a-valid-chord###')).toContain('not-a-valid-chord###');
      expect(renderText(undefined as unknown as string)).toContain('按 Esc 急停');
    });
    withPlatform('MacIntel', () => {
      const text = renderText('CommandOrControl+Alt+X');
      expect(text.match(/⌘⌥X/g)).toHaveLength(2);
      expect(text).not.toContain('Meta');
      expect(text).not.toContain('CommandOrControl');
      // 键序与全站 MODIFIER_ORDER（Shift 在 Meta 前）及 ShortcutKeycaps 保持一致。
      expect(renderText('CommandOrControl+Shift+K')).toContain('⇧⌘K');
      const keycapText = render(<ShortcutKeycaps binding="Meta+Shift+K" />).replace(/<[^>]+>/g, '');
      expect(keycapText).toContain('⇧');
      expect(keycapText).toContain('⌘');
      expect(keycapText.indexOf('⇧')).toBeLessThan(keycapText.indexOf('⌘'));
      expect(renderText('')).toContain('按 Esc 急停');
    });
    setActiveLocale('en-US');
    withPlatform('Win32', () => {
      const emptyEn = renderText('');
      expect(emptyEn).toContain('Press Esc to stop');
      expect(emptyEn).not.toContain('Press  to stop');
    });
  } finally {
    setActiveLocale(prevLocale);
  }
});

type Rect = { left: number; right: number; top: number; bottom: number };

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

function pipRectFromClass(className: string, vw: number, vh: number): Rect {
  const width = 308;
  const height = 252;
  const topMatch = className.match(/(?:^|\s)top-(\d+)(?:\s|$)/);
  const bottomMatch = className.match(/(?:^|\s)bottom-(\d+)(?:\s|$)/);
  const rightMatch = className.match(/(?:^|\s)right-(\d+)(?:\s|$)/);
  expect(rightMatch, `缺少 right 定位: ${className}`).not.toBeNull();
  expect(Boolean(topMatch || bottomMatch), `缺少 top/bottom 定位: ${className}`).toBe(true);
  const rightEdge = vw - Number(rightMatch![1]) * 4;
  const bottom = bottomMatch ? vh - Number(bottomMatch[1]) * 4 : (topMatch ? Number(topMatch[1]) * 4 + height : 0);
  return { left: rightEdge - width, right: rightEdge, top: bottom - height, bottom };
}

function layoutRects(vw: number, vh: number, multiTab: boolean, workbenchOpen: boolean) {
  const mainLeft = vw < 760 ? 0 : 248;
  const rightPanelWidth = workbenchOpen ? Math.min(360, Math.round(vw * 0.35)) : 0;
  const chatRight = vw - rightPanelWidth;
  const chatWidth = chatRight - mainLeft;
  const bannerH = 43;
  const tabH = multiTab ? (workbenchOpen ? 34 : 40) : 0;
  const chatHeaderTop = bannerH + tabH;
  const chatHeaderBottom = chatHeaderTop + 40;
  const headerButtons: Rect = { left: chatRight - 170, right: chatRight - 16, top: chatHeaderTop + 4, bottom: chatHeaderBottom - 4 };
  const msgTop = chatHeaderBottom;
  const msgBottom = vh - 150;
  const railH = Math.min(260, Math.max(0, msgBottom - msgTop - 96));
  const railTop = Math.round((msgTop + msgBottom - railH) / 2);
  const rail: Rect | null = chatWidth >= 864 ? { left: chatRight - 48, right: chatRight, top: railTop, bottom: railTop + railH } : null;
  const composerW = Math.min(860, chatWidth - 32);
  const composerLeft = Math.round(mainLeft + (chatWidth - composerW) / 2);
  const composer: Rect = { left: composerLeft, right: composerLeft + composerW, top: vh - 170, bottom: vh - 12 };
  return { headerButtons, rail, composer };
}

it('内嵌画中画在 820×720 与 1280×720 各开合组合下均不压工作台开关、刻度条与输入台', () => {
  const props = { ...automation, enabled: true, pipAutoOpen: true, highlightControls: false, pipFps: 5 as const };
  const inlineHtml = render(<DesktopAutomationPipViewer {...props} mode="inline" />);
  const pipClass = inlineHtml.match(/<aside[^>]*class="([^"]+)"/)?.[1] ?? '';
  expect(pipClass).toContain('fixed');

  let checkedScenarios = 0;
  for (const [vw, vh] of [[820, 720], [1280, 720]] as const) {
    for (const multiTab of [false, true]) {
      for (const workbenchOpen of [false, true]) {
        const rects = layoutRects(vw, vh, multiTab, workbenchOpen);
        const pip = pipRectFromClass(pipClass, vw, vh);
        const tag = `${vw}x${vh}/multi=${multiTab}/wb=${workbenchOpen}`;
        expect(overlapArea(pip, rects.headerButtons), `${tag} 压 ChatHeader 按钮`).toBe(0);
        expect(overlapArea(pip, rects.composer), `${tag} 压输入台`).toBe(0);
        if (rects.rail) expect(overlapArea(pip, rects.rail), `${tag} 压右侧刻度条`).toBe(0);
        expect(pip.left).toBeGreaterThanOrEqual(0);
        expect(pip.right).toBeLessThanOrEqual(vw);
        checkedScenarios += 1;

        // 前提校准：同一场景下旧位置（top-12 right-4 或 bottom-4 right-4）确实产生重叠，证明断言非恒真。
        const legacyTopLeft = 48;
        const legacyRightInset = 16;
        const legacyCodexRect: Rect = {
          left: vw - legacyRightInset - 308,
          right: vw - legacyRightInset,
          top: legacyTopLeft,
          bottom: legacyTopLeft + 252,
        };
        const origBottomRect: Rect = {
          left: vw - legacyRightInset - 308,
          right: vw - legacyRightInset,
          top: vh - legacyRightInset - 252,
          bottom: vh - legacyRightInset,
        };
        const codexOverlap = overlapArea(legacyCodexRect, rects.headerButtons) + (rects.rail ? overlapArea(legacyCodexRect, rects.rail) : 0);
        const origOverlap = overlapArea(origBottomRect, rects.composer);
        if (vw === 1280 && !workbenchOpen && !multiTab) {
          expect(codexOverlap, `${tag} 前提校准 top-12 必压开关/刻度条`).toBeGreaterThan(0);
          expect(origOverlap, `${tag} 前提校准 bottom-4 必压输入台`).toBeGreaterThan(0);
        }
      }
    }
  }
  expect(checkedScenarios).toBe(8);
});

it('设置导航静止图标中性，搜索输入框保留可见焦点环', () => {
  const html = render(
    <SettingsNavigation
      activeSection="general"
      searchInputRef={React.createRef<HTMLInputElement>()}
      searchQuery=""
      onSearchChange={() => {}}
      onSelectSection={() => {}}
    />,
  );
  const inputTag = html.match(/<input\b[^>]*>/)?.[0] ?? '';
  expect(inputTag).toContain('focus-visible:outline-2');
  expect(inputTag).toContain('focus-visible:outline-[var(--focus-ring)]');
  expect(inputTag).not.toContain('focus:outline-none');
  expect(html).toContain('text-[var(--text-secondary)]');
  expect(html).not.toContain('text-[var(--status-readonly)]');
  expect(html).not.toContain('text-[var(--status-ask)]');
  expect(html).not.toContain('text-[var(--status-auto)]');
});

it('快捷键设置页录制键常态、录制、保存禁用与恢复四态均保持细边副键与清晰焦点', async () => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  const env = new FakeBrowserEnv({});
  browserFixture.activeEnv = env;
  let resolveSave: ((ok: boolean) => void) | undefined;
  const pendingSave = new Promise<boolean>((resolve) => { resolveSave = resolve; });
  const onSave = vi.fn().mockReturnValueOnce(pendingSave).mockResolvedValue(true);
  const mounted = mountReactTree(<ShortcutsSettingsPane overrides={{}} onSave={onSave} />);
  activeUnmounts.push(mounted.unmount);
  await mounted.settle(env);

  const rowButton = () => {
    const row = findElements(mounted.tree, el => el.props['data-shortcut-id'] === 'app.commandPalette');
    expect(row).toHaveLength(1);
    const buttons = findElements(row[0], el => el.type === 'button');
    expect(buttons.length).toBeGreaterThanOrEqual(1);
    return buttons[0]!;
  };

  const normal = rowButton();
  expect(String(normal.props.className)).toContain('control-secondary');
  expect(String(normal.props.className)).not.toContain('control-stamp');
  expect(normal.props.disabled).toBeFalsy();
  const kbds = findElements(normal, el => el.type === 'kbd');
  expect(kbds.length).toBeGreaterThanOrEqual(2);
  for (const kbd of kbds) {
    expect(String(kbd.props.className)).toContain('text-[var(--text-primary)]');
    expect(String(kbd.props.className)).toContain('bg-[var(--bg-subtle)]');
  }

  (normal.props.onClick as () => void)();
  mounted.flush();
  const recording = findElements(mounted.tree, el => el.type === 'button' && el.props['data-shortcut-recording'] === 'true');
  expect(recording).toHaveLength(1);
  const recClass = String(recording[0]!.props.className);
  expect(recClass).toContain('control-secondary');
  expect(recClass).toContain('outline-[var(--focus-ring)]');
  expect(recClass).not.toContain('control-stamp');
  expect(findElements(recording[0], el => el.type === 'kbd')).toHaveLength(0);

  (recording[0]!.props.onKeyDown as (e: unknown) => void)({
    key: 'L', code: 'KeyL', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false, repeat: false,
    nativeEvent: { key: 'L', code: 'KeyL', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false, isComposing: false, keyCode: 76, repeat: false, getModifierState: () => false },
    preventDefault: vi.fn(), stopPropagation: vi.fn(),
  });
  await mounted.settle(env);
  expect(onSave).toHaveBeenCalledTimes(1);

  const savingButton = rowButton();
  expect(savingButton.props.disabled).toBe(true);
  expect(String(savingButton.props.className)).toContain('disabled:opacity-45');
  expect(String(savingButton.props.className)).not.toContain('disabled:opacity-100');

  resolveSave?.(true);
  await pendingSave;
  await mounted.settle(env);
  const restored = rowButton();
  expect(restored.props.disabled).toBeFalsy();
  expect(String(restored.props.className)).toContain('control-secondary');
  vi.unstubAllGlobals();
});
