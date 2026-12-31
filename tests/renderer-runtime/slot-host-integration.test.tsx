import { extractNodeText, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import actionSource from '../../src/renderer/src/hooks/useConversationActions.ts?raw';
import dialogSource from '../../src/renderer/src/components/common/AppDialogs.tsx?raw';
import extensionSource from '../../src/renderer/src/hooks/useWorkspaceExtensions.ts?raw';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@shared/contracts';
import { getLocale, setActiveLocale } from '@shared/i18n/index.js';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID, HARDWARE_DIAGNOSTICS_SLOT_ID, type PluginSummary } from '@shared/plugin';
import type { WorkbenchTabState } from '@shared/workbench-window';
import { ChatHeader } from '../../src/renderer/src/components/chat/ChatHeader';
import { RightWorkbench } from '../../src/renderer/src/components/workbench/RightWorkbench';
import { PluginsPane } from '../../src/renderer/src/components/settings/PluginsPane';
import appSrc from '../../src/renderer/src/App.tsx?raw';
import composerSrc from '../../src/renderer/src/components/chat/Composer.tsx?raw';
import pluginsPaneSrc from '../../src/renderer/src/components/settings/PluginsPane.tsx?raw';
import settingsOverlaySrc from '../../src/renderer/src/components/settings/SettingsOverlay.tsx?raw';

function makePluginSummary(overrides: Partial<PluginSummary> = {}): PluginSummary {
  return {
    manifest: {
      schemaVersion: 1,
      id: 'demo-bundle',
      name: '示例组合包',
      version: '1.0.0',
      kind: 'bundle',
      description: '测试用声明式组合包',
      uiSlots: [
        {
          slot: 'header.status',
          id: 'status-pill',
          title: '状态胶囊',
          uiKind: 'status-badge',
          description: '顶栏状态提示',
        },
        {
          slot: 'workbench.tab',
          id: 'demo-panel',
          title: '插件概览面板',
          uiKind: 'key-value-panel',
          description: '在工作台展示插件详情',
        },
        {
          slot: 'composer.toolbar',
          id: 'quick-insert',
          title: '快捷插入',
          uiKind: 'action',
        },
        {
          slot: 'settings.page',
          id: 'settings-extra',
          title: '设置扩展页',
          uiKind: 'key-value-panel',
        },
      ],
    },
    dir: '/tmp/plugins/demo-bundle',
    enabled: true,
    loadError: null,
    scope: 'global',
    trustState: 'not-required',
    ...overrides,
  };
}

const dummySession: Session = {
  id: 'sess_slot_test',
  title: '槽位集成测试会话',
  projectId: null,
  workspaceRoot: 'F:/workspace',
  status: 'idle',
  permissionMode: 'ask',
  activeTurnId: null,
  draftText: '',
  draftUpdatedAt: null,
  kind: 'main',
  parentSessionId: null,
  providerId: null,
  modelId: null,
  workMode: 'chat',
  archivedAt: null,
  pinnedAt: null,
  starredAt: null,
  sectionId: null,
  deletedAt: null,
  createdAt: '2026-11-24T00:00:00Z',
  updatedAt: '2026-11-24T00:00:00Z',
};

describe('M6-6B 4 大槽位与 ErrorBoundary 一键问 AI 集成', () => {
  it('ChatHeader 将长标题插件动作渲染为限宽滚动区中的图标按钮', () => {
    const plugin = makePluginSummary();
    const actionTitle = `${'同步工作记录'.repeat(6)}查看详情`;
    plugin.manifest.uiSlots?.push({
      slot: 'header.status',
      id: 'long-action',
      title: actionTitle,
      uiKind: 'action',
    });
    const htmlWithPlugin = renderToString(
      <ChatHeader
        session={dummySession}
        project={null}
        leftCollapsed={false}
        workbenchOpen={false}
        onExpandLeft={vi.fn()}
        onOpenWorkbench={vi.fn()}
        plugins={[plugin]}
        onAskAi={vi.fn()}
      />,
    );
    expect(htmlWithPlugin).toContain('状态胶囊');
    expect(htmlWithPlugin).toMatch(new RegExp(
      `<div class="[^"]*max-w-\\[72px\\][^"]*overflow-x-auto[^"]*">.*<button[^>]*aria-label="${actionTitle}"[^>]*><svg`,
    ));

    const htmlEmpty = renderToString(
      <ChatHeader
        session={dummySession}
        project={null}
        leftCollapsed={false}
        workbenchOpen={false}
        onExpandLeft={vi.fn()}
        onOpenWorkbench={vi.fn()}
        plugins={[]}
      />,
    );
    expect(htmlEmpty).toContain('槽位集成测试会话');
  });

  it('RightWorkbench 空态菜单列出 workbench.tab 插件扩展并在 plugin 页签停用时渲染兜底文案', () => {
    const plugin = makePluginSummary();
    const emptyMenuHtml = renderToString(
      <RightWorkbench
        sessionId={dummySession.id}
        workspaceRoot={dummySession.workspaceRoot}
        sessionFileChanges={[]}
        themeMode="light"
        tabs={[]}
        activePrimaryTabId={null}
        activeSecondaryTabId={null}
        splitOpen={false}
        isFullscreen={false}
        onAddTab={vi.fn()}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onToggleSplit={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onCloseWorkbench={vi.fn()}
        plugins={[plugin]}
        onAddPluginTab={vi.fn()}
      />,
    );
    expect(emptyMenuHtml).toContain('aria-expanded="false"');
    expect(emptyMenuHtml).toContain('更多');
    expect(emptyMenuHtml).not.toContain('插件扩展');

    const prevResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    };
    try {
      const mounted = mountReactTree(
        <RightWorkbench
          sessionId={dummySession.id}
          workspaceRoot={dummySession.workspaceRoot}
          sessionFileChanges={[]}
          themeMode="light"
          tabs={[]}
          activePrimaryTabId={null}
          activeSecondaryTabId={null}
          splitOpen={false}
          isFullscreen={false}
          onAddTab={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onToggleSplit={vi.fn()}
          onToggleFullscreen={vi.fn()}
          onCloseWorkbench={vi.fn()}
          plugins={[plugin]}
          onAddPluginTab={vi.fn()}
        />,
      );
      const [moreBtn] = findElements(mounted.tree, (el) => el.type === 'button' && el.props['aria-expanded'] === false);
      expect(moreBtn).toBeDefined();
      (moreBtn!.props.onClick as () => void)();
      mounted.flush();
      const expandedText = extractNodeText(mounted.tree);
      expect(expandedText).toContain('插件扩展');
      expect(expandedText).toContain('插件概览面板');
      expect(expandedText).toContain('在工作台展示插件详情');
      mounted.unmount();
    } finally {
      if (prevResizeObserver === undefined) delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
      else (globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevResizeObserver;
    }

    const pluginTab: WorkbenchTabState = {
      id: 'tab_plugin_1',
      kind: 'plugin',
      title: '插件概览面板',
      pane: 'primary',
      selectedFilePath: null,
      selectedTurnId: null,
      selectedPluginId: 'demo-bundle',
      selectedSlotId: 'demo-panel',
      sessionId: null,
      ptyId: null,
      dirty: false,
      detachedWindowId: null,
    };

    const disabledPlugin = makePluginSummary({ enabled: false });
    const fallbackHtml = renderToString(
      <RightWorkbench
        sessionId={dummySession.id}
        workspaceRoot={dummySession.workspaceRoot}
        sessionFileChanges={[]}
        themeMode="light"
        tabs={[pluginTab]}
        activePrimaryTabId={pluginTab.id}
        activeSecondaryTabId={null}
        splitOpen={false}
        isFullscreen={false}
        onAddTab={vi.fn()}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onToggleSplit={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onCloseWorkbench={vi.fn()}
        plugins={[disabledPlugin]}
      />,
    );
    expect(fallbackHtml).toContain('该插件页签暂不可用或插件已停用。');
  });

  it('RightWorkbench 显示官方体检面板的英文标题和刷新控件', () => {
    const plugin = makePluginSummary();
    plugin.manifest.id = HARDWARE_DIAGNOSTICS_PLUGIN_ID;
    plugin.manifest.uiSlots = [{
      slot: 'workbench.tab', id: HARDWARE_DIAGNOSTICS_SLOT_ID, title: '硬件体检',
      uiKind: 'key-value-panel', invokeMethod: 'inspect',
    }];
    const tab: WorkbenchTabState = {
      id: 'hardware-tab', kind: 'plugin', title: '硬件体检', pane: 'primary',
      selectedFilePath: null, selectedTurnId: null, selectedPluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID,
      selectedSlotId: HARDWARE_DIAGNOSTICS_SLOT_ID, sessionId: null, ptyId: null,
      dirty: false, detachedWindowId: null,
    };
    const previousLocale = getLocale();
    setActiveLocale('en-US');
    try {
      const html = renderToString(
        <RightWorkbench
          sessionId={dummySession.id}
          workspaceRoot={dummySession.workspaceRoot}
          sessionFileChanges={[]}
          themeMode="light"
          tabs={[tab]}
          activePrimaryTabId={tab.id}
          activeSecondaryTabId={null}
          splitOpen={false}
          isFullscreen={false}
          onAddTab={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onToggleSplit={vi.fn()}
          onToggleFullscreen={vi.fn()}
          onCloseWorkbench={vi.fn()}
          plugins={[plugin]}
        />,
      );
      expect(html).toMatch(/<h2[^>]*>Hardware Diagnostics<\/h2>/u);
      expect(html).toContain('aria-label="Refresh Hardware Diagnostics"');
    } finally {
      setActiveLocale(previousLocale);
    }
  });

  it('PluginsPane SSR 正常渲染且源码满足信任、配置、settings.page 槽位与禁用词守护', () => {
    const html = renderToString(<PluginsPane workspaceRoot="F:/workspace" onAskAi={vi.fn()} />);
    expect(html).toContain('插件');

    const src = pluginsPaneSrc;
    expect(src).toContain('bridge.listPlugins(workspaceRoot)');
    expect(src).toContain('bridge.pluginSetTrust');
    expect(src).toContain("t('settings.c.plugins.trustCurrentVersion')");
    expect(src).toContain('jsll:plugins-changed');
    expect(src).toContain('PluginConfigForm');
    expect(src).toContain('slot="settings.page"');
    expect(src).not.toContain('本批只支持');
    expect(src).not.toContain('不随安装包分发');
  });

  it('Composer 挂载 composer.toolbar 且插入回调只填草稿/附带图片，绝不自动调用 onSend', () => {
    const src = composerSrc;
    expect(src).toContain('slot="composer.toolbar"');
    expect(src).toContain('handlePluginComposerInsert');
    expect(src).toContain('addImageFile(file, semanticMeta)');
    expect(src).toContain('addPaths([payload.filePath.trim()], undefined, semanticMeta)');
    expect(src).toContain('emitStructuredDraft(nextBody)');
    expect(src).toContain('onDraftChange(');

    const insertFnMatch = src.match(
      /const handlePluginComposerInsert = useCallback\([\s\S]*?\n {2}\);/,
    );
    expect(insertFnMatch).not.toBeNull();
    expect(insertFnMatch?.[0]).not.toContain('onSend(');
    expect(insertFnMatch?.[0]).not.toContain('triggerSend(');
  });

  it('App.tsx 与 SettingsOverlay.tsx 完整接入 plugins、ErrorBoundary onAskAi 与 4 大槽位', () => {
    expect(extensionSource).toContain("const PLUGINS_CHANGED_EVENT = 'jsll:plugins-changed'");
    expect(extensionSource).toContain('window.addEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged)');
    expect(extensionSource).toContain('window.removeEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged)');
    expect(appSrc).toContain('handleOpenDiagnosticsPreview');
    expect(dialogSource).toContain('handleAskAiDiagnostics(safeDiag)');
    expect(appSrc).toContain('region="主会话"');
    expect(appSrc).toContain("regionLabel={t('workbench.shellMainConversation')}");
    expect(appSrc).toContain('getPendingDraft=');
    expect(actionSource).toContain('setMainCrashDiagnostics');
    expect(appSrc).toContain(
      `<ErrorBoundary region="工作台" regionLabel={t('workbench.shellWorkbench')} onAskAi={handleOpenDiagnosticsPreview}>`,
    );
    expect(appSrc).toContain('handleAddPluginWorkbenchTab');
    expect(appSrc).toContain('onAddPluginTab={handleAddPluginWorkbenchTab}');
    expect(appSrc).toContain('onAskAiDiagnostics={handleOpenDiagnosticsPreview}');

    const askAiFnMatch = actionSource.match(
      /const handleAskAiDiagnostics = useCallback\([\s\S]*?\n {2}\}, \[\]\);/,
    );
    expect(askAiFnMatch).not.toBeNull();
    expect(askAiFnMatch?.[0]).not.toContain('handleSendInActiveSession');
    expect(askAiFnMatch?.[0]).not.toContain('handleCreateAndSend');

    expect(settingsOverlaySrc).toContain('onAskAiDiagnostics?: (diagnostics: string) => void;');
    expect(settingsOverlaySrc).toContain(`<ErrorBoundary region={t('settings.a.shell.region')} onAskAi={onAskAiDiagnostics}>`);
    expect(settingsOverlaySrc).toContain('<PluginsPane');
    expect(settingsOverlaySrc).toContain('surface="embedded"');
    const market = appSrc.match(/<PluginsPane\s[\s\S]*?\/>/)?.[0];
    expect(market).toContain('workspaceRoot={activeWorkspaceRoot}');
    expect(market).toContain('onAskAi={handleOpenDiagnosticsPreview}');
    expect(market).toContain('surface="stage"');
    expect(market).toContain('initialTab="market"');
    expect(market).toContain('initialFocusSection={pluginMarketIntent?.focusSection ?? null}');
  });
});
