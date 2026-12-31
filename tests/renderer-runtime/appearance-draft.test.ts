import { describe, expect, it } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop.js';
import {
  appearanceDraftEqual,
  mergeAppearanceDraft,
} from '../../src/renderer/src/components/settings/sections/appearance-draft.js';

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_HOST_APP_SETTINGS,
    customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme },
    ...patch,
  };
}

describe('外观草稿', () => {
  it('只比较外观页拥有的字段', () => {
    const base = settings();
    expect(appearanceDraftEqual(base, { ...base, defaultShell: 'git-bash' })).toBe(true);
    expect(appearanceDraftEqual(base, { ...base, theme: 'dark' })).toBe(false);
    expect(appearanceDraftEqual(base, {
      ...base,
      customTheme: { ...base.customTheme, wallpaperZoom: 1.5 },
    })).toBe(false);
  });

  it('应用草稿保留其它设置页刚保存的最新值', () => {
    const draft = settings({
      theme: 'dark',
      accentColor: '#2f5d9f',
      customTheme: { ...DEFAULT_HOST_APP_SETTINGS.customTheme, wallpaperZoom: 2 },
    });
    const latest = settings({ defaultShell: 'git-bash', defaultWorkspaceDir: 'D:/latest' });
    const merged = mergeAppearanceDraft(latest, draft);
    expect(merged.theme).toBe('dark');
    expect(merged.accentColor).toBe('#2f5d9f');
    expect(merged.customTheme.wallpaperZoom).toBe(2);
    expect(merged.defaultShell).toBe('git-bash');
    expect(merged.defaultWorkspaceDir).toBe('D:/latest');
  });
});
