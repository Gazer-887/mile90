import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { translate } from '../../src/shared/i18n/index.js';

const root = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

/**
 * `STAGE_META` 从源码文本读，不 import：本文件在 node 项目里，
 * 而 `useThemeAndWindowSync.ts` 属于 web 项目（它用 `window`），跨项目 import 会被 tsc 拒。
 * 这里要守的是「映射表覆盖全部舞台且标题不重复」，源码文本足够表达这个契约。
 */
const stageSource = read('src/renderer/src/hooks/useThemeAndWindowSync.ts');
const STAGE_LABEL_KEYS = new Map(
  [...stageSource.matchAll(/^ {2}(\w+):\s*\{\s*get label\(\)\s*\{\s*return t\('(errors\.appStage\w+)'\);\s*\}/gm)]
    .map((match) => [match[1]!, match[2]!] as const),
);

/**
 * 便签舞台接入与令牌门禁（M12-2）。
 *
 * 守的三条：
 * ① `STAGE_META` 覆盖全部舞台——新增舞台忘了给标题就是一次类型错误，
 *    而不是像原三元表达式那样静默错标成「插件市场」；
 * ② App.tsx 不再出现按舞台分支的标题三元（否则新舞台又会被错标）；
 * ③ 六色双态令牌齐全、纸面锁 opacity:1、窄窗单列、减弱动效归零。
 */

it('STAGE_META 覆盖全部舞台且标题不重复错标', () => {
  const stages = [
    ['workspace', 'errors.appStageWorkspace'],
    ['schedules', 'errors.appStageSchedules'],
    ['plugins', 'errors.appStagePlugins'],
    ['scratchpad', 'errors.appStageScratchpad'],
  ] as const;
  for (const [stage, key] of stages) {
    expect(STAGE_LABEL_KEYS.get(stage), `${stage} 必须接到对应的标题翻译键`).toBe(key);
  }
  const labels = stages.map(([, key]) => translate('zh-CN', key));
  for (const label of labels) {
    expect(label.length).toBeGreaterThan(1);
  }
  expect(translate('zh-CN', 'errors.appStageScratchpad')).toBe('便签');
  expect(new Set(labels).size).toBe(stages.length);
});

it('App.tsx 用 STAGE_META 查表，不再按舞台分支写标题', () => {
  const app = read('src/renderer/src/App.tsx');
  expect(app).toContain('STAGE_META[mainStage]');
  // 原三元会把任何非 schedules 的舞台错标成「插件市场」。
  expect(app).not.toContain("mainStage === 'schedules' ? '定时任务' : '插件市场'");
  expect(app).not.toContain("mainStage === 'schedules' ? '定时任务' : mainStage === 'plugins' ? '插件市场'");
});

it('十二色纸面跨主题恒定，深墨字对比度达标，且深色主题不再覆写纸色', () => {
  const tokens = read('src/renderer/src/styles/tokens.css');
  const scratch = read('src/renderer/src/styles/scratchpad.css');
  const colors = [
    'butter', 'sakura', 'mint', 'sky', 'lavender', 'ivory',
    'apricot', 'mist', 'moss', 'coral', 'clay', 'stone',
  ] as const;
  const sources = `${tokens}\n${scratch}`;

  // ① 12 色 × 5 令牌齐全，且每个令牌**只声明一次**（跨主题恒定：深色若再覆写就是泥巴色）。
  for (const color of colors) {
    for (const part of ['bg', 'tape', 'border', 'fg', 'muted'] as const) {
      const hit = sources.match(new RegExp(`--note-${color}-${part}:`, 'g')) ?? [];
      expect(hit.length, `--note-${color}-${part} 必须恰好声明一次（跨主题恒定）`).toBe(1);
    }
  }

  // ② 深色主题块里不得再出现任何 --note-*-bg 覆写（那会把亮纸压成暗块）。
  const darkBlocks = tokens.match(/\[data-theme="dark"\][\s\S]*?(?=\n\}|\n\/\*)/g) ?? [];
  for (const block of darkBlocks) {
    expect(block).not.toMatch(/--note-[a-z]+-bg:/);
  }

  // ③ 深墨字 #2a2327 对 12 色纸面全部 >= 4.5:1（WCAG 正文口径）。
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255);
    const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  for (const color of colors) {
    const bg = sources.match(new RegExp(`--note-${color}-bg: (#[0-9a-f]{6})`))?.[1];
    const fg = sources.match(new RegExp(`--note-${color}-fg: (#[0-9a-f]{6})`))?.[1];
    expect(bg, color).toBeDefined();
    expect(fg, color).toBe('#2a2327');
    expect(contrast(fg!, bg!), `${color} 正文对比度`).toBeGreaterThanOrEqual(4.5);
  }

  // ④ 深态选择器仍必须覆盖 custom+dark-base（其它令牌依赖它）。
  expect(tokens).toContain('[data-theme="custom"][data-base-theme="dark"]');
});

it('纸面不透明、窄窗单列、减弱动效归零', () => {
  const css = read('src/renderer/src/styles/app.css');
  // 纸面必须锁 opacity:1（否则壁纸会透上来压住字）。
  expect(css).toMatch(/\.note-paper\s*\{[^}]*opacity:\s*1/);
  expect(css).toContain('.note-tape');
  // 窄窗 < 640px 单列。
  expect(css).toMatch(/@media \(max-width: 640px\)\s*\{[^}]*\.note-wall\s*\{[^}]*grid-template-columns:\s*1fr/);
  // 减弱动效双路归零。
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.note-paper/);
});

it('便签内容不注入模型上下文（防击穿 Prefix Cache）', () => {
  // 蓝图红线：便签内容严禁自动注入 systemMessages / context-and-compact。
  const compact = read('src/core/session/context-and-compact.ts');
  expect(compact).not.toContain('scratchpad');
  expect(compact).not.toContain('ScratchpadNote');
});
