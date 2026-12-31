import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import browserPaneSource from '../../src/renderer/src/components/settings/BrowserSettingsPane.tsx?raw';
import overlaySource from '../../src/renderer/src/components/settings/SettingsOverlay.tsx?raw';
import overlayEscapeSource from '../../src/renderer/src/services/overlay-escape.ts?raw';
import appearanceSource from '../../src/renderer/src/components/settings/sections/AppearanceSettingsPane.tsx?raw';
import systemCardsSource from '../../src/renderer/src/components/settings/sections/SystemSettingsCards.tsx?raw';
import manifestSource from '../../src/core/harness/product-manifest.ts?raw';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { SETTINGS_SECTIONS } from '../../src/shared/settings-sections';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { BrowserSettingsPane } from '../../src/renderer/src/components/settings/BrowserSettingsPane';

/**
 * P3-B 设置页外壳回归：
 * - `agents-browser` 在导航、设置分区与产品能力清单三处同名同源（R49#1）；
 * - 返回工作区入口已下沉到左栏（R4#1-2）；
 * - 内置浏览器页的四组设置都在，且安全边界文案明确（localhost-only / 二次确认）。
 */

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

const renderOverlay = (section: 'agents-browser' | 'agents-behavior' | 'general' | 'data') => textOf(
  renderToString(
    <SettingsOverlay
      open
      initialSection={section}
      settings={DEFAULT_HOST_APP_SETTINGS}
      onUpdateSettings={async () => true}
      providers={[]}
      modelMetadata={[]}
      appInfo={null}
      onRefreshProviders={async () => undefined}
      onRefreshModels={async () => undefined}
      onClose={() => undefined}
    />,
  ),
);

describe('内置浏览器设置页', () => {
  it('导航与产品能力清单都登记了 agents-browser', () => {
    expect(SETTINGS_SECTIONS.some(({ id }) => id === 'agents-browser')).toBe(true);
    expect(manifestSource).toContain('builtinBrowser');
    expect(manifestSource).toContain('内置浏览器');
  });

  it('设置浮层把「返回工作区」放进左栏，并在 Esc 之外提供显式入口', () => {
    const html = renderOverlay('agents-browser');
    expect(html).toContain('返回工作区');
    // 顶层窗口拖拽栏不再放返回按钮：header 里只剩给读屏的标题。
    const header = overlaySource.slice(overlaySource.indexOf('<header'), overlaySource.indexOf('</header>'));
    expect(header).not.toContain("t('settings.a.shell.back')");
    expect(overlaySource).toContain("t('settings.a.shell.back')");
  });

  it('四组设置齐全：总开关、打开方式与搜索、下载与站点数据、Agent 访问规则', () => {
    const html = textOf(
      renderToString(
        <BrowserSettingsPane settings={DEFAULT_HOST_APP_SETTINGS} onUpdateSettings={async () => true} />,
      ),
    );
    expect(html).toContain('内置浏览器');
    expect(html).toContain('启用内置浏览器');
    expect(html).toContain('打开方式与搜索');
    expect(html).toContain('下载与站点数据');
    expect(html).toContain('Agent 访问规则与安全');
    expect(html).toContain('仅本机回环放行自签名证书');
    expect(html).toContain('清除全部浏览器数据');
    for (const [label, variant] of [
      ['清除缓存', 'warning'], ['清除浏览记录', 'warning'], ['清除全部浏览器数据', 'danger'],
    ]) {
      const button = html.match(/<button\b[^>]*>.*?<\/button>/gs)?.find((markup) => markup.includes(`>${label}</span>`));
      expect(button).toContain(`control-${variant}`);
    }
    // 安全边界：拒绝全局忽略证书校验，只要回环。
    expect(browserPaneSource).toContain('allowLocalhostSelfSigned');
    expect(browserPaneSource).toContain('browser?: { clearData?: ClearCallable }');
    expect(browserPaneSource).toContain('jiushililu?.browser?.clearData');
    expect(browserPaneSource).not.toContain('ignoreCertificateErrors');
  });

  it('清理浏览数据必须先弹二次确认，桥不可用时不谎报已清除', () => {
    expect(browserPaneSource).toContain('setPendingClear');
    expect(browserPaneSource).toContain('ModalDialog');
    expect(browserPaneSource).toContain("t('settings.a.browser.clearUnavailable')");
    expect(browserPaneSource).not.toContain('window.confirm');
  });

  it('关闭总开关时其余设置整块禁用并给出说明', () => {
    const settings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      toolCapabilities: { browser: false },
    };
    const html = textOf(
      renderToString(<BrowserSettingsPane settings={settings} onUpdateSettings={async () => true} />),
    );
    expect(html).toContain('内置浏览器已关闭');
    expect(html).toContain('<fieldset disabled');
  });
});

describe('行为与工具三分组', () => {
  it('三个顶部页签齐全，且默认展示权限与路径', () => {
    const html = renderOverlay('agents-behavior');
    expect(html).toContain('权限与路径');
    expect(html).toContain('工具与命令');
    expect(html).toContain('上下文与搜索');
    expect(html).toContain('审批等待时长');
    // 默认 5 分钟档位由下拉触发器直接显示；「不超时」选项在展开菜单里，SSR 不渲染门户。
    expect(html).toContain('5 分钟');
    // 三个面板都在 DOM 里（切换不丢草稿），非当前分组用 hidden 收起。
    expect((html.match(/role="tabpanel"/g) ?? []).length).toBe(3);
    for (const [label, variant] of [['添加高敏目录', 'warning'], ['添加禁用目录', 'danger']]) {
      const button = html.match(/<button\b[^>]*>.*?<\/button>/gs)?.find((markup) => markup.includes(`>${label}</span>`));
      expect(button).toContain(`control-${variant}`);
    }
  });

  it('用量留痕周期使用共享下拉并显示当前档位', () => {
    const data = renderOverlay('data');
    expect(data).toMatch(/<button[^>]*aria-label="用量留痕周期"[^>]*class="[^"]*select-menu-trigger/);
  });

  it('代理显示不再借用语言设置键，并补上「跟随系统」与测试连接', () => {
    const general = renderOverlay('general');
    expect(general).toMatch(/<button[^>]*aria-label="语言"[^>]*class="[^"]*select-menu-trigger/);
    expect(general).toContain('跟随系统');
    expect(general).toContain('测试连接');
    expect(general).toContain('国内常见模型端点自动直连');
    expect(systemCardsSource).not.toContain('settings.languageAuto');
  });
});

describe('设置浮层 Esc 让位行内编辑', () => {
  it('行内编辑标记存在时捕获阶段不关闭浮层', () => {
    expect(overlaySource).toContain("shouldYieldEscapeForLayer(e, 'overlay', dialogRef.current)");
    expect(overlayEscapeSource).toContain('data-settings-inline-edit');
    expect(overlayEscapeSource).toContain("querySelector('[data-settings-inline-edit=\"true\"]')");
  });

  it('普通切页不抢焦点、不重置正文滚动，仅深链跳转才滚到顶部', () => {
    const start = overlaySource.indexOf('const selectSection');
    const end = overlaySource.indexOf('useEffect', start);
    const selectSection = overlaySource.slice(start, end);
    expect(selectSection).toContain('focusSearch');
    expect(selectSection).toContain('resetScroll');
    // 焦点只能在显式深链跳转时被调用，普通切页不得无条件抢焦点。
    expect(selectSection).toContain('if (options?.focusSearch) searchInputRef.current?.focus();');
  });
});

describe('按住透视工作区', () => {
  it('外观页持有透视按钮，浮层订阅并暂时退场', () => {
    expect(appearanceSource).toContain('holdToPeek');
    expect(appearanceSource).toContain('setWorkspacePeek');
    expect(overlaySource).toContain('useWorkspacePeek');
    expect(overlaySource).toContain('resetWorkspacePeek');
  });
});
