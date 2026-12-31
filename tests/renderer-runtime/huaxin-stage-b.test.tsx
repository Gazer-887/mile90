import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NewSessionView } from '../../src/renderer/src/components/chat/NewSessionView';
import {
  REASONING_EFFECT_PALETTE,
  getReasoningSliderEffects,
  ReasoningEffortSlider,
} from '../../src/renderer/src/components/chat/ReasoningEffortSlider';
import { BrandIcon } from '../../src/renderer/src/components/common/BrandIcon';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { isSettingsSectionId, SettingsNavigation } from '../../src/renderer/src/components/settings/sections/SettingsNavigation';
import { sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import { resolveTitleBarOverlayColors } from '../../src/renderer/src/utils/titlebar-color';
import { resolveGreeting } from '../../src/renderer/src/services/greeting';
import { ChangesPane } from '../../src/renderer/src/components/workbench/ChangesPane';
import { TeamBadge } from '../../src/renderer/src/components/team/team-badge';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index';

const renderNavigation = (searchQuery: string) => renderToString(
  <SettingsNavigation
    activeSection="appearance"
    searchInputRef={React.createRef<HTMLInputElement>()}
    searchQuery={searchQuery}
    onSearchChange={() => undefined}
    onSelectSection={() => undefined}
  />,
);

describe('工作台、团队与设置双语渲染', () => {
  it('切换语言后更新空态、成员可访问名称和设置检索，保留成员名', () => {
    const previousLocale = getLocale();
    const renderSmoke = () => [
      renderToString(<ChangesPane sessionId="smoke" />),
      renderToString(<TeamBadge role="executor" state="failed" name="测试成员" animate={false} />),
      renderNavigation('appearance'),
    ];

    try {
      setActiveLocale('zh-CN');
      const [changesZh, badgeZh, settingsZh] = renderSmoke();
      expect(changesZh).toContain('当前会话暂无文件改动记录');
      expect(badgeZh).toContain('测试成员 · 执行 · 出错');
      expect(settingsZh).toContain('aria-label="搜索设置"');
      expect(settingsZh).toContain('外观');

      setActiveLocale('en-US');
      const [changesEn, badgeEn, settingsEn] = renderSmoke();
      expect(changesEn).toContain('No file changes in this session');
      expect(badgeEn).toContain('测试成员 · Execution · Failed');
      expect(settingsEn).toContain('aria-label="Search settings"');
      expect(settingsEn).toContain('Appearance');
      expect(renderNavigation('外观')).toContain('Appearance');
    } finally {
      setActiveLocale(previousLocale);
    }
  });
});

describe('花信第一步（Baton 2）渲染与兼容回归', () => {
  it('NewSessionView 使用 居中的矢量徽标：无问候语、匹配浅深令牌、左对齐工作目录胶囊', () => {
    const html = renderToString(
      React.createElement(NewSessionView, {
        leftCollapsed: false,
        onExpandLeft: () => undefined,
        projects: [],
        selectedProjectId: null,
        onSelectProject: () => undefined,
        draft: '',
        onDraftChange: () => undefined,
        onCreateAndSend: async () => undefined,
        permissionMode: 'full',
        onPermissionModeChange: () => undefined,
        workMode: 'chat',
        onWorkModeChange: () => undefined,
        providers: [],
        modelMetadata: [],
        selectedProviderId: null,
        selectedModelId: null,
        onSelectModel: () => undefined,
        reasoningEffort: null,
        onReasoningEffortChange: () => undefined,
        reasoningSliderEffect: 'huaxin',
        reducedMotion: false,
        onOpenProviderSettings: () => undefined,
        error: null,
        onDismissError: () => undefined,
      }),
    ).replace(/<!-- -->/g, '');

    expect(html).not.toContain(resolveGreeting());
    expect(html).toContain('huaxin-new-session-body');
    expect(html).toContain('huaxin-hero-stage');
    expect(html).toContain('huaxin-hero-canvas');
    expect(html).toContain('huaxin-emblem-light');
    expect(html).toContain('huaxin-emblem-dark');
    expect(html).toContain('huaxin-bottom-dock');
    expect(html).toContain('flex justify-start');
    expect(html).toContain('aria-label="选择工作目录"');
  });

  it('BrandIcon 使用双主题品牌图标且默认 24px', () => {
    const html = renderToString(React.createElement(BrandIcon)).replace(/<!-- -->/g, '');
    expect(html).toContain('huaxin-brand-light');
    expect(html).toContain('huaxin-brand-dark');
    expect(html).toContain('width="24"');
    expect(html).toContain('height="24"');
  });

  it('ReasoningEffortSlider 支持「花信」动效、斜轨流光粒子与减弱动态', () => {
    expect(getReasoningSliderEffects().map((o) => o.value)).toContain('huaxin');
    expect(REASONING_EFFECT_PALETTE.huaxin.mid).toBe('var(--effort-huaxin-mid)');

    const html = renderToString(
      React.createElement(ReasoningEffortSlider, {
        levels: ['low', 'medium', 'high', 'max'],
        value: 'max',
        effect: 'huaxin',
        reducedMotion: true,
        onChange: () => undefined,
      }),
    ).replace(/<!-- -->/g, '');

    expect(html).toContain('data-effect="huaxin"');
    expect(html).toContain('reasoning-slider-huaxin-orbit');
    expect(html).toContain('reasoning-slider-star');
    expect(html).toContain('reasoning-slider-petal');
    expect(html).toContain('data-reduced="true"');
  });

  it('resolveTitleBarOverlayColors 对齐花信浅/深顶框兜底色', () => {
    expect(resolveTitleBarOverlayColors({ resolvedBaseTheme: 'light' })).toEqual({
      color: '#fcfbfa',
      symbolColor: '#1f1c1e',
    });
    expect(resolveTitleBarOverlayColors({ resolvedBaseTheme: 'dark' })).toEqual({
      color: '#19171c',
      symbolColor: '#f2eeee',
    });
  });

  it('sanitizeSettings 放行 huaxin 动效并平滑降级废弃 packId', () => {
    const s1 = sanitizeSettings({
      reasoningSliderEffect: 'huaxin',
      customTheme: { packId: 'graphite' } as never,
    });
    expect(s1.reasoningSliderEffect).toBe('huaxin');
    expect(s1.customTheme.packId).toBe('neutral');

    const s2 = sanitizeSettings({
      reasoningSliderEffect: 'stars',
      customTheme: { packId: 'warm-clay' } as never,
    });
    expect(s2.reasoningSliderEffect).toBe('stars');
    expect(s2.customTheme.packId).toBe('neutral');
  });
});

describe('推理滑条「桃春」更名与老配置兼容', () => {
  it('档位显示「桃春」但落库值仍为 petals，五种枚举与顺序不变', () => {
    const effects = getReasoningSliderEffects();
    expect(effects.map((o) => o.value)).toEqual([
      'huaxin', 'stars', 'petals', 'aurora', 'minimal',
    ]);
    const renamed = effects.find((o) => o.value === 'petals');
    expect(renamed?.label).toBe('桃春');
    expect(effects.some((o) => o.label === '花瓣')).toBe(false);
    expect(REASONING_EFFECT_PALETTE.petals.from).toBe('var(--effort-petals-from)');
  });

  it('真实外观页给旧配置选中「桃春」，并使用共享分段控件单选语义', () => {
    const html = renderToString(
      <SettingsOverlay
        open
        initialSection="appearance"
        settings={sanitizeSettings({ reasoningSliderEffect: 'petals' })}
        providers={[]}
        modelMetadata={[]}
        appInfo={null}
        onUpdateSettings={async () => true}
        onRefreshProviders={async () => undefined}
        onRefreshModels={async () => undefined}
        onClose={() => undefined}
      />,
    );
    const group = html.match(/<div[^>]+role="radiogroup"[^>]+aria-label="推理滑条动效"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    expect(group).toBeDefined();
    const options = Array.from(group?.matchAll(/<button[^>]*role="radio"[^>]*>([\s\S]*?)<\/button>/g) ?? []);
    expect(options).toHaveLength(5);
    const selected = options.filter(([option]) => /aria-checked="true"/.test(option));
    expect(selected).toHaveLength(1);
    expect(selected[0]?.[1]).toContain('桃春');
    expect(group).not.toContain('>花瓣<');
    expect(html).toMatch(/class="reasoning-slider-petal"/);
  });

  it('老配置接受 petals，展示名仍回落到默认配置', () => {
    const settings = sanitizeSettings({ reasoningSliderEffect: 'petals' });
    expect(settings.reasoningSliderEffect).toBe('petals');
    // @ts-expect-error 模拟配置文件误写展示名。
    expect(sanitizeSettings({ reasoningSliderEffect: '桃春' }).reasoningSliderEffect).toBe('stars');
  });

  it('交互滑条用推理等级作为可访问名称', () => {
    const html = renderToString(
      <ReasoningEffortSlider levels={['低', '高']} value="高" effect="petals" onChange={() => undefined} />,
    );
    expect(html).toMatch(/<div(?=[^>]*role="slider")(?=[^>]*aria-label="推理等级")[^>]*>/);
    expect(html).toContain('aria-valuetext="高"');
  });

  it('设置搜索用「桃春」与「花信」命中真实外观导航，旧名进入可恢复的无结果状态', () => {
    for (const query of [' 桃春 ', '花信']) {
      const html = renderNavigation(query);
      expect(html).toMatch(/<button[^>]*aria-current="page"[^>]*>[\s\S]*?<span[^>]*>外观<\/span><\/button>/);
      expect(html).not.toContain('>模型与供应商</span>');
      expect(html).not.toContain('没有匹配的设置');
    }

    const miss = renderNavigation('花瓣');
    expect(miss).toContain('aria-label="搜索设置"');
    expect(miss).toMatch(/role="status"[^>]*>没有匹配的设置</);
    expect(miss).toContain('清除搜索');
    expect(miss).not.toContain('>外观</span>');

    const cleared = renderNavigation('');
    expect(cleared).toContain('>外观</span>');
    expect(cleared).toContain('>模型与供应商</span>');
    expect(cleared).not.toContain('title="外观"');
    expect(cleared).not.toContain('清除搜索');
  });

  it('每个快捷索引可以按显示名查到真实按钮', () => {
    const labels = [
      '默认终端', '减弱动效', '桌面通知', '界面主题', '界面字号', '配色', '壁纸与取色',
      '颜色与透明度', '模型与快速接入', '个性化画像', '长期记忆与梦境',
      '斜杠命令与快捷模板', '生命周期钩子与信任授权', '本地数据与目录',
    ];
    for (const label of labels) {
      const html = renderNavigation(label);
      expect(html, label).toContain('匹配设置项');
      expect(html, label).toMatch(new RegExp(`<button[^>]*>${label}</button>`));
    }
  });

  it('恢复设置位置时使用实际导航目录，允许数据子页并拒绝失效记录', () => {
    for (const section of ['data-stats', 'data-projects', 'data-archive']) {
      expect(isSettingsSectionId(section)).toBe(true);
    }
    expect(isSettingsSectionId('unknown')).toBe(false);
    expect(isSettingsSectionId(null)).toBe(false);
  });
});
