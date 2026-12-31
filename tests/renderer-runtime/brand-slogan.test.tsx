import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { applyDocumentLocale, observeDocumentLocale } from '../../src/renderer/src/i18n/index';
import { NewSessionView, type NewSessionViewProps } from '../../src/renderer/src/components/chat/NewSessionView';
import { ErrorBoundary } from '../../src/renderer/src/components/common/ErrorBoundary';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { SettingsNavigation } from '../../src/renderer/src/components/settings/sections/SettingsNavigation';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import sidebar from '../../src/renderer/src/components/sidebar/LeftSidebar.tsx?raw';

const noop = () => undefined;
const slogan = '一切都会越来越好';

it('新建页在输入台之后渲染艺术字寄语，低窗使用可滚动的自然排列', () => {
  const props: NewSessionViewProps = {
    leftCollapsed: false, onExpandLeft: noop, projects: [], selectedProjectId: null, onSelectProject: noop,
    draft: '', onDraftChange: noop, onCreateAndSend: async () => undefined,
    permissionMode: 'full', onPermissionModeChange: noop, workMode: 'chat', onWorkModeChange: noop,
    providers: [], modelMetadata: [], selectedProviderId: null, selectedModelId: null, onSelectModel: noop,
    reasoningEffort: null, onReasoningEffortChange: noop, reasoningSliderEffect: 'minimal', reducedMotion: false,
    onOpenProviderSettings: noop, error: null, onDismissError: noop,
  };
  const html = renderToString(<NewSessionView {...props} />);
  expect(html.indexOf('huaxin-new-session-signature')).toBeGreaterThan(html.indexOf('composer-surface'));
  expect(html).toMatch(new RegExp(`<p[^>]*huaxin-new-session-signature[^>]*pointer-events-none[^>]*>${slogan}</p>`));
  expect(html).toMatch(/huaxin-new-session-body[^"]*overflow-y-auto/);
  expect(html).not.toMatch(/huaxin-new-session-signature[^" ]*(?: absolute| fixed)/);
  expect(html).toContain('aria-label="选择工作目录"');
  expect(html).toContain('默认工作区');
  expect(html).toContain('aria-label="发送消息"');

  setActiveLocale('en-US');
  try {
    const english = renderToString(<NewSessionView {...props} />);
    expect(english).toMatch(/<p[^>]*huaxin-new-session-signature[^>]*>Everything will get better<\/p>/);
    expect(english).toContain('aria-label="Select working directory"');
    expect(english).toContain('Default workspace');
    expect(english).toContain('aria-label="Send message"');
    expect(english).not.toContain(slogan);
  } finally {
    setActiveLocale('zh-CN');
  }
});

it('副窗消费语言事件并忽略此前发出的设置回执', async () => {
  const documentStub = { title: '', documentElement: { lang: '', dataset: {} } };
  vi.stubGlobal('document', documentStub);
  try {
    applyDocumentLocale('zh-CN', true);
    const appInfo = { effectiveLocale: 'zh-CN' } as const;
    observeDocumentLocale({
      onThemeSettingsChanged(listener) {
        listener('en-US');
        return () => undefined;
      },
      getAppInfo: async () => appInfo,
    }, true);
    await Promise.resolve();
    expect(documentStub).toEqual({
      title: 'Mile90 · Workbench',
      documentElement: { lang: 'en-US', dataset: { locale: 'en-US' } },
    });
  } finally {
    vi.unstubAllGlobals();
    setActiveLocale('zh-CN');
  }
});

it('左上徽标保持纯图标展示，不叠寄语浮卡或原生 title', () => {
  const trigger = sidebar.match(/<span data-brand-mark=""[\s\S]*?<\/span>/)?.[0];
  expect(trigger).toBeTruthy();
  expect(trigger).not.toContain('title=');
  expect(sidebar).not.toContain('BRAND_SLOGAN');
});

it('设置关于落款包含小徽标和应用版本，不重复渲染寄语', () => {
  const html = renderToString(<SettingsOverlay open initialSection="general" settings={DEFAULT_HOST_APP_SETTINGS}
    onUpdateSettings={async () => true} providers={[]} modelMetadata={[]} appInfo={null}
    onRefreshProviders={async () => undefined} onRefreshModels={async () => undefined} onClose={noop} />);
  const footer = html.match(/<footer aria-label="关于"[^>]*>[\s\S]*?<\/footer>/)?.[0];
  expect(footer?.replaceAll('<!-- -->', '')).toContain('九十里路 v1.0.0');
  expect(footer).toContain('width="16"');
  expect(footer).not.toContain(slogan);
  expect(html).toMatch(/<aside[^>]*overflow-y-auto sm:overflow-hidden/);
});

it('设置窄栏搜索仍保留分类行，快捷命中可独立滚动', () => {
  const html = renderToString(<SettingsNavigation activeSection="appearance" searchInputRef={{ current: null }}
    searchQuery="主题" onSearchChange={noop} onSelectSection={noop} />);
  expect(html).toContain('匹配设置项');
  const quickHits = html.match(/<div class="([^"]*)">\s*<button[^>]*title="界面主题"/)?.[1]?.split(' ');
  expect(quickHits).toEqual(expect.arrayContaining(['overflow-x-auto', 'sm:flex-wrap', 'sm:overflow-y-auto']));
  expect(html).toMatch(/<nav aria-label="设置分类"[^>]*shrink-0 sm:shrink/);
  expect(html).toContain('aria-current="page"');
});

it('崩溃降级界面不重复渲染寄语，保持精简恢复操作', () => {
  const fallback = (compact: boolean) => {
    const boundary = new ErrorBoundary({ children: null, region: '主会话', compact, onAskAi: noop });
    boundary.state = { error: new Error('隔离渲染异常'), askedAi: false };
    return renderToString(<>{boundary.render()}</>);
  };
  expect(fallback(false)).not.toContain(slogan);
  expect(fallback(true)).not.toContain(slogan);
});
