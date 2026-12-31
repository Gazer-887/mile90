import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop.js';
import { appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';

/**
 * P30-2B · 3.0-R1-3：运行态文案风格 workingStatusStyle 的落库门禁。
 *
 * 与 settings-persist-completeness.test.ts 同域（node 类型域）：宿主 zod schema 可静态 import，
 * 渲染层 host-bridge 走 pathToFileURL 动态 import，避免把 web 域模块拖进 node 域 typecheck。
 */

const RENDERER_ROOT = path.resolve(process.cwd(), 'src', 'renderer');

async function loadSanitize(): Promise<(raw: unknown) => AppSettings> {
  const bridgeUrl = pathToFileURL(
    path.join(RENDERER_ROOT, 'src', 'services', 'host-bridge.ts'),
  ).href;
  const mod = (await import(/* @vite-ignore */ bridgeUrl)) as {
    sanitizeSettings: (raw: unknown) => AppSettings;
  };
  return mod.sanitizeSettings;
}

const APP_CSS = fs.readFileSync(
  path.resolve(process.cwd(), 'src', 'renderer', 'src', 'styles', 'app.css'),
  'utf8',
);

describe('P30-2B · 轻动效与防透底 CSS 门禁（3.0-R1-3 / R9-1）', () => {
  it('保留的那层限高不再吞滚轮', () => {
    expect(APP_CSS).toMatch(/\.fold-scroll\s*\{[^}]*overscroll-behavior:\s*auto/);
    expect(APP_CSS).not.toMatch(/\.fold-scroll\s*\{[^}]*overscroll-behavior:\s*contain/);
  });

  it('花信轻动效只用 transform / opacity 合成层', () => {
    expect(APP_CSS).toContain('@keyframes working-status-flow');
    expect(APP_CSS).toContain('@keyframes working-status-breathe');
    const flow = APP_CSS.slice(
      APP_CSS.indexOf('@keyframes working-status-flow'),
      APP_CSS.indexOf('@keyframes working-status-breathe'),
    );
    expect(flow).toContain('translate3d');
    // 位移只走 transform，不得用 left / top 触发布局
    expect(flow).not.toMatch(/\bleft\s*:/);
    expect(flow).not.toMatch(/\btop\s*:/);
  });

  it('减弱动效与 minimal 风格一律静止', () => {
    expect(APP_CSS).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]{0,400}working-status-flow/);
    expect(APP_CSS).toContain('[data-working-style="minimal"] .working-status-flow');
    expect(APP_CSS).toContain('[data-working-style="minimal"] .working-status-dot');
  });

  it('问答卡 / 审批卡在壁纸下局部覆写为 100% 实色', () => {
    expect(APP_CSS).toContain('[data-has-wallpaper="true"] .composer-surface');
    expect(APP_CSS).toContain('--bg-island: var(--bg-elevated);');
    expect(APP_CSS).toContain('--bg-subtle: var(--pack-subtle);');
  });
});

describe('P30-2B · workingStatusStyle 设置落库', () => {
  it('默认值是 lively，且随默认设置一起下发', () => {
    expect(DEFAULT_HOST_APP_SETTINGS.workingStatusStyle).toBe('lively');
  });

  it('宿主 patch schema 只收 lively / minimal，缺省也合法', () => {
    expect(appSettingsPatchSchema.safeParse({ workingStatusStyle: 'lively' }).success).toBe(true);
    expect(appSettingsPatchSchema.safeParse({ workingStatusStyle: 'minimal' }).success).toBe(true);
    expect(appSettingsPatchSchema.safeParse({ workingStatusStyle: 'nope' }).success).toBe(false);
    expect(appSettingsPatchSchema.safeParse({}).success).toBe(true);
  });

  it('渲染层清洗：非法值收敛回 lively，合法值原样保留', async () => {
    const sanitizeSettings = await loadSanitize();
    expect(sanitizeSettings({ workingStatusStyle: 'minimal' }).workingStatusStyle).toBe('minimal');
    expect(sanitizeSettings({ workingStatusStyle: 'lively' }).workingStatusStyle).toBe('lively');
    expect(sanitizeSettings({ workingStatusStyle: 'bogus' }).workingStatusStyle).toBe('lively');
    expect(sanitizeSettings({}).workingStatusStyle).toBe('lively');
  });

  it('整份默认设置能过宿主 zod strict（新增字段不被打回）', () => {
    const { updatedAt: _ignored, ...payload } = DEFAULT_HOST_APP_SETTINGS;
    const parsed = appSettingsPatchSchema.safeParse(payload);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
  });
});
