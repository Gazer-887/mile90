import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { translate } from '../../src/shared/i18n/index.js';

const root = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const source = (rel: string) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * P30-2C 读性与跨窗同步门禁（3.0-R2-2 / R2-4 / R2-5 / R4-2 / R7-1 / SWM-4 / SWM-5 / SWM-8）。
 *
 * 这里守三类可回归的事实：
 * ① 跨窗外观同步只留一份实现（主窗 / 独立对话窗 / 独立工作台窗都调 applyAppearanceSettings）；
 * ② 便签在深色主题下保持恒定明亮纸色，调色板与紧凑时间戳在位；
 * ③ 矿物色板落成令牌而不是散装 hex，且条宽动画只走 transform。
 */

it('三个窗口共用同一份 applyAppearanceSettings，且真正消费字体与语言', () => {
  const hook = source('src/renderer/src/hooks/useThemeAndWindowSync.ts');
  expect(hook).toContain('export function applyAppearanceSettings(');
  expect(hook).toContain("settings.fontFamily");
  expect(hook).toContain("settings.monoFontFamily");
  expect(hook).toContain('applyDocumentLocale(locale, detached)');
  expect(hook).toContain("root.style.setProperty('--accent', accentColor)");
  expect(hook).toContain('resolveAccentColor(settings)');
  expect(hook).toContain("--custom-surface-base");

  for (const windowSource of [
    'src/renderer/src/components/chat/DetachedConversationWindow.tsx',
    'src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx',
  ]) {
    const code = source(windowSource);
    expect(code, windowSource).toContain('applyAppearanceSettings(');
    expect(code, windowSource).toContain('onThemeSettingsChanged');
    expect(code, windowSource).toContain('detached-appearance');
  }

  // 宿主广播必须覆盖外观字段，否则副窗收不到通知。
  expect(source('src/renderer/src/styles/tokens.css')).toContain('[data-theme="custom"] :is(.workspace-canvas, .detached-appearance)');
  expect(hook).toContain("root.style.setProperty('--custom-accent', accentColor)");
  const host = source('src/main/desktop-host-actions.ts');
  for (const field of ['accentColor', 'fontFamily', 'monoFontFamily', 'reasoningSliderEffect', 'modelRouteGroups']) {
    expect(host, field).toContain(`patch.${field} !== undefined`);
  }
});

it('七种固定语义钢印在常态、悬停和按下时均与白字保持 4.5:1', () => {
  const tokens = read('src/renderer/src/styles/tokens.css');
  const app = read('src/renderer/src/styles/app.css');
  const palette = (name: string) => [...tokens.matchAll(new RegExp(`--stamp-${name}: #([0-9a-f]{6});`, 'g'))]
    .map((match) => Array.from(Buffer.from(match[1]!, 'hex')));
  const luminance = (rgb: number[]) => rgb.reduce((total, component, index) => {
    const value = component / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return total + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);
  const mix = (state: 'hover' | 'active') => {
    const pattern = new RegExp(`\\.control-stamp:enabled:${state} \\{\\s*background-color: color-mix\\(in srgb, var\\(--control-ink\\) (\\d+)%, var\\(--control-press-shade, var\\(--stamp-shade\\)\\)\\)`);
    const amount = app.match(pattern)?.[1];
    expect(amount, state).toBeDefined();
    return Number(amount) / 100;
  };
  const foreground = palette('fg');
  const shade = palette('shade');
  expect(foreground).toHaveLength(2);
  expect(shade).toHaveLength(2);
  const weights = [1, mix('hover'), mix('active')];
  for (const tone of ['slate', 'info', 'success', 'warning', 'danger', 'teal', 'plum']) {
    const ink = palette(tone);
    expect(ink, tone).toHaveLength(2);
    for (const [theme, color] of ink.entries()) {
      for (const weight of weights) {
        const mixed = color.map((channel, index) => channel * weight + shade[theme]![index]! * (1 - weight));
        expect((luminance(foreground[theme]!) + 0.05) / (luminance(mixed) + 0.05), `${tone}/${theme}/${weight}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

it('便签 12 色跨主题恒定明亮纸色，深色主题不再覆写', () => {
  const scratch = read('src/renderer/src/styles/scratchpad.css');
  const tokens = read('src/renderer/src/styles/tokens.css');
  // 深色泥巴覆写整体移除：scratchpad.css 里不得再出现深色 note 纸色覆写块。
  expect(scratch).not.toMatch(/\[data-theme='dark'\][\s\S]{0,400}--note-[a-z]+-bg:/);
  expect(tokens).not.toMatch(/--note-[a-z]+-fg: #f4efea/);
  // 12 色纸面与深墨字仍在。
  for (const color of ['butter', 'apricot', 'stone']) {
    expect(`${tokens}\n${scratch}`).toMatch(new RegExp(`--note-${color}-fg: #2a2327`));
  }
});

it('便签墙把 12 色收进调色板浮层并补紧凑时间戳', () => {
  const wall = source('src/renderer/src/components/scratchpad/ScratchpadWall.tsx');
  expect(wall).toContain('note-palette-trigger');
  expect(wall).toContain('note-palette');
  expect(wall).toContain("t('workbench.scratchpadPalette')");
  expect(wall).toContain('formatCompactStamp(');
  expect(wall).toContain("t('workbench.scratchpadStampTooltip'");
  // 时间戳必须来自真实 updatedAt/createdAt，不造新字段。
  expect(wall).toContain('note.updatedAt || note.createdAt');

  const quick = source('src/renderer/src/components/scratchpad/QuickNotePopover.tsx');
  expect(quick).toContain('note-paper');
});

it('多会话页签按会话哈希取色，并让出 138px 三键区', () => {
  const app = source('src/renderer/src/App.tsx');
  expect(app).toContain('export function sessionTabTone(');
  expect(app).toContain('data-session-tab-tone={sessionTabTone(id)}');
  expect(app).toContain('data-session-tab-state=');
  // 主/分角标文案在分屏双在屏时二选一（三元），两条键都必须出现在同一处。
  expect(app).toContain("'workbench.sessionTabPanePrimary'");
  expect(app).toContain("'workbench.sessionTabPaneSecondary'");
  expect(app).toMatch(/secondarySession && onScreen/);
  expect(app).toContain('const onScreen = primary || secondary;');
  expect(app).toContain("data-window-controls={!workbenchVisible ? '' : undefined}");
  expect(read('src/renderer/src/styles/tokens.css')).toContain('--window-controls-inset: 138px;');

  // 同一会话 id 的映射必须稳定（按序发色会让关页签时整体串色）。
  const fnMatch = app.match(/export function sessionTabTone\(sessionId: string\): number \{[\s\S]*?\n\}/);
  expect(fnMatch).toBeTruthy();
  expect(fnMatch![0]).toContain('hash % 6');
});

it('硬件四指标与上下文分层走同族矿物色令牌，越线才切告警色', () => {
  const tokens = read('src/renderer/src/styles/tokens.css');
  for (const token of ['--mineral-cpu', '--mineral-memory', '--mineral-gpu', '--mineral-vram']) {
    expect(tokens.split(`${token}:`).length - 1, `${token} 必须浅深各一份`).toBe(2);
  }
  for (const token of ['--mineral-layer-system', '--mineral-layer-history', '--mineral-layer-tools', '--mineral-layer-memory']) {
    expect(tokens.split(`${token}:`).length - 1, `${token} 必须浅深各一份`).toBe(2);
  }

  const hw = source('src/renderer/src/components/plugins/HardwareLiveMetrics.tsx');
  expect(hw).toContain('resolveMetricTone');
  expect(hw).toContain("if (value >= 92) return '--status-danger';");
  expect(hw).toContain("if (value >= 80) return '--status-warning';");
  // 条宽动画只能走 scaleX（禁用 width 动画）。
  expect(hw).toContain('transform: `scaleX(');
  expect(hw).not.toMatch(/transition-\[width\]/);

  const xray = source('src/renderer/src/components/chat/ContextXrayPanel.tsx');
  expect(xray).toContain('contextXrayLayerTone');
  expect(xray).toContain('transform: `scaleX(');
  expect(xray).not.toMatch(/transition-\[width\]/);
});

it('Markdown 表格升级为卡片并带悬停复制，行内代码有独立边框与语义色', () => {
  const safe = source('src/renderer/src/components/common/SafeTextRenderer.tsx');
  expect(safe).toContain('const MarkdownTable');
  expect(safe).toContain('markdown-table-card');
  expect(safe).toContain("t('workbench.markdownCopyTable')");
  expect(safe).toContain('group-hover/table:opacity-100');
  // TSV 复制取原文 token，不读渲染后节点文本。
  expect(safe).toContain('inlineTokensToText');
  expect(safe).toContain("join('\\t')");
  // 行内代码：自己的底色 + 1px 边 + 语义色字。
  expect(safe).toContain('var(--code-inline-bg)');
  expect(safe).toContain('var(--code-inline-fg)');

  expect(translate('zh-CN', 'workbench.markdownCopyTable')).toBe('复制表格');
  expect(translate('en-US', 'workbench.markdownCopyTable')).toBe('Copy table');
  expect(translate('zh-CN', 'workbench.markdownTableCopied')).toBe('已复制表格');
});

it('分栏与独立对话窗补齐批注/子代理/GenUI/切模型/上下文透视属性', () => {
  const side = source('src/renderer/src/components/chat/SideConversationPanel.tsx');
  expect(side).toContain('genuiPanels={detail.genuiPanels}');
  expect(side).toContain('annotations={annotations}');
  expect(side).toContain('subagentRuns={subagentSnapshot.runs}');
  expect(side).toContain('onSwitchModel={() => sideComposerRef.current?.openModelPicker?.()}');
  expect(side).toContain('sessionId={detail.session.id}');
  expect(side).toContain('compaction={detail.compaction}');
  expect(side).toContain('useSubagentSessionState(sideSessionId)');
  expect(side).toContain('useTeamSnapshot(sideSessionId)');
  expect(side).toContain('subagents={subagentSnapshot.usage}');
  expect(source('src/renderer/src/App.tsx')).not.toContain('teamUsage={teamUsageForBar}');
  expect(side).toContain('decodeComposerDraft(draft).annotations');
});

it('左栏入口按语义着色且选中态带左侧强调竖条', () => {
  const sidebar = source('src/renderer/src/components/sidebar/LeftSidebar.tsx');
  for (const tone of ['var(--ink-pine)', 'var(--ink-amber)', 'var(--ink-rose)', 'var(--ink-indigo)']) {
    expect(sidebar, tone).toContain(tone);
  }
  expect(sidebar.match(/tone: 'var\(--text-secondary\)'/g)).toHaveLength(4);
  expect(sidebar).not.toContain("tone: 'var(--ink-");
  expect(sidebar).toContain('sidebar-entry-bar');

  const css = read('src/renderer/src/styles/app.css');
  expect(css).toContain('.sidebar-entry-bar');
});

it('新文案中英成对且占位符一致', () => {
  // 无占位符的新键：中英都必须有值且不等于键名。
  const plainKeys = [
    'workbench.scratchpadPalette',
    'workbench.sessionTabPanePrimary',
    'workbench.sessionTabPaneSecondary',
    'workbench.markdownTableTsvHint',
    'workbench.markdownCopyTable',
    'workbench.markdownTableCopied',
  ] as const;
  for (const key of plainKeys) {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const value = translate(locale, key);
      expect(value, `${locale} ${key}`).not.toBe(key);
      expect(value.length, `${locale} ${key}`).toBeGreaterThan(0);
    }
  }
  // 占位符成对：中英同键必须渲染同一组占位符（由字典检查保证，这里给行为断言）。
  const stampZh = translate('zh-CN', 'workbench.scratchpadStampToday', { time: '18:12' });
  const stampEn = translate('en-US', 'workbench.scratchpadStampToday', { time: '18:12' });
  expect(stampZh).toContain('18:12');
  expect(stampEn).toContain('18:12');
  const tipZh = translate('zh-CN', 'workbench.scratchpadStampTooltip', { created: 'A', updated: 'B' });
  const tipEn = translate('en-US', 'workbench.scratchpadStampTooltip', { created: 'A', updated: 'B' });
  expect(tipZh).toContain('A');
  expect(tipZh).toContain('B');
  expect(tipEn).toContain('A');
  expect(tipEn).toContain('B');
});

it('自选字体保留内置字体回退，清除后撤销内联覆盖', () => {
  const hook = source('src/renderer/src/hooks/useThemeAndWindowSync.ts');
  const tokens = source('src/renderer/src/styles/tokens.css');
  for (const [setting, role] of [['fontFamily', 'sans'], ['monoFontFamily', 'mono']]) {
    expect(hook).toContain("fontStack(settings." + setting + ", 'var(--font-" + role + "-default)')");
    expect(hook).toContain("removeProperty('--font-" + role + "')");
    expect(tokens).toContain('--font-' + role + ': var(--font-' + role + '-default);');
  }
});

it('多会话页签 5×5px 矿物色点在 app.css 中实际绑定 --tab-tone 背景色', () => {
  const css = source('src/renderer/src/styles/app.css');
  expect(css).toMatch(/\.session-tab-tone\s*\{[^}]*background-color:\s*var\(--tab-tone\);/);
});
