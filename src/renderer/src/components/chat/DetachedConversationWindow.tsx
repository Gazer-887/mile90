import { useRootMotion } from '@renderer/hooks/useWorkspaceMotion';
import { openDetachedChatFile } from '@renderer/hooks/useWorkbenchActions';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@renderer/i18n';
import { DEFAULT_HOST_APP_SETTINGS } from '@shared/desktop';
import type { ProviderConfigPublic, Session } from '@shared/contracts';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { WindowFrame } from '@renderer/components/common/WindowFrame';
import { PrivacyMaskProvider } from '@renderer/components/settings/usage/privacy-mask';
import { SideConversationPanel, COMPOSER_SETTINGS_CHANNEL, type SideConversationPanelHandle } from './SideConversationPanel';
import { getBridgeOrNull, watchHostSettingsSaved } from '@renderer/services/host-bridge';
import { applyAppearanceSettings } from '@renderer/hooks/useThemeAndWindowSync';
import { getLocale, resolveLocale } from '@shared/i18n/index.js';
import { resolveTitleBarOverlayColors } from '@renderer/utils/titlebar-color';
import { installShortcutEngine, usesMacShortcuts } from '@renderer/services/shortcut-engine';
import { getEffectiveShortcuts } from '@shared/shortcuts';

export function DetachedConversationWindow() {
  const { t } = useI18n();
  const [error, setError] = useState<unknown>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [providers, setProviders] = useState<ProviderConfigPublic[]>([]);
  const [settings, setSettings] = useState(DEFAULT_HOST_APP_SETTINGS);
  useRootMotion(settings?.reducedMotion ?? false);

  // 窗口身份由主进程写进查询参数：内容加载失败也必须保留关闭/回嵌路径。
  const [windowId, setWindowId] = useState(() => new URLSearchParams(window.location.search).get('windowId') ?? '');
  useLayoutEffect(() => {
    const dataset = typeof document !== 'undefined' ? document.documentElement?.dataset : undefined;
    if (!dataset) return;
    const params = new URLSearchParams(window.location.search);
    const base = params.get('baseTheme');
    const theme = params.get('theme');
    const fallback = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
    dataset.baseTheme = base === 'dark' || base === 'light' ? base : fallback;
    dataset.theme = theme === 'custom' || theme === 'light' || theme === 'dark' ? theme : dataset.baseTheme;
    dataset.pack = 'neutral';
  }, []);

  const panel = useRef<SideConversationPanelHandle>(null);
  const closing = useRef(false);
  const finishClose = useCallback((reattach: boolean) => {
    if (!windowId) return getBridgeOrNull()?.closeWindow?.();
    if (closing.current) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchLayoutReattach) return;
    const { workbenchLayoutReattach } = bridge;
    closing.current = true;
    void (async () => {
      if (await panel.current?.flushDraft?.() === false) return;
      await workbenchLayoutReattach(windowId, reattach ? undefined : true);
    })().catch(setError).finally(() => { closing.current = false; });
  }, [windowId]);
  useEffect(() => getBridgeOrNull()?.onConversationWindowCloseRequested?.(finishClose), [finishClose]);

  /**
   * 独立对话窗必须跟着主窗换外观（3.0-SWM-5）。
   *
   * 同一份 renderer 构建的另一个 BrowserWindow：主窗写 `document.documentElement` 对它无效。
   * 因此这里也订阅 `onThemeSettingsChanged`，并调与主窗同一个 `applyAppearanceSettings` ——
   * 主题、基底、强调色、自定义外观、正文字体/等宽字体与语言一次同步到位。
   * 聚焦时补读一次，避免窗口在后台期间错过广播。
   */
  useEffect(() => {
    const bridge = getBridgeOrNull();
    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
    let alive = true;
    let readVersion = 0;
    let overlayFrame: number | undefined;
    const syncAppearance = async () => {
      const version = ++readVersion;
      try {
        const next = await bridge?.getSettings?.();
        if (!alive || version !== readVersion || !next) return;
        const baseTheme = next.theme === 'system'
          ? (colorScheme.matches ? 'dark' : 'light')
          : next.theme;
        applyAppearanceSettings(document.documentElement, next, {
          resolvedBaseTheme: baseTheme,
          locale: next.locale === 'auto' ? getLocale() : resolveLocale(next.locale),
          detached: true,
        });
        setSettings(next);
        const syncOverlay = () => bridge?.setTitleBarOverlayColors?.(
          resolveTitleBarOverlayColors({ resolvedBaseTheme: baseTheme }),
        );
        if (overlayFrame !== undefined) window.cancelAnimationFrame(overlayFrame);
        overlayFrame = window.requestAnimationFrame(() => {
          overlayFrame = undefined;
          if (alive && version === readVersion) void syncOverlay()?.catch(() => {});
        });
        await syncOverlay();
      } catch {
        // 读取或同步失败后，由下一次设置通知或聚焦补读。
      }
    };
    const refresh = () => void syncAppearance();
    const unsubscribe = bridge?.onThemeSettingsChanged?.(refresh);
    const unsubscribeSaved = watchHostSettingsSaved(refresh);
    window.addEventListener('focus', refresh);
    colorScheme.addEventListener('change', refresh);
    refresh();
    return () => {
      alive = false;
      if (overlayFrame !== undefined) window.cancelAnimationFrame(overlayFrame);
      unsubscribe?.();
      unsubscribeSaved();
      window.removeEventListener('focus', refresh);
      colorScheme.removeEventListener('change', refresh);
    };
  }, []);

  useEffect(() => {
    const openSettings = () => {
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel(COMPOSER_SETTINGS_CHANNEL);
        channel.postMessage('settings');
        channel.close();
      }
      void getBridgeOrNull()?.workbenchLayoutFocusMain?.().catch(setError);
    };
    const shortcuts = getEffectiveShortcuts(settings.shortcutOverrides, usesMacShortcuts());
    return installShortcutEngine(window, () => ({ shortcuts, workspace: true, actions: {
      'session.find': () => panel.current?.openFind?.(),
      'session.focusComposer': () => panel.current?.focusComposer?.(),
      'session.openModelPicker': () => panel.current?.openModelPicker?.(),
      'session.toggleVoice': () => panel.current?.toggleVoice?.(),
      'app.openSettings': openSettings,
    } }));
  }, [settings.shortcutOverrides]);

  useEffect(() => {
    const bridge = getBridgeOrNull();
    if (!bridge?.workbenchLayoutGetWindowInfo || !bridge.getSession || !bridge.listProviderConfigs) return;
    const { workbenchLayoutGetWindowInfo, getSession, listProviderConfigs } = bridge;
    let active = true;
    void (async () => {
      const identity = await workbenchLayoutGetWindowInfo();
      if (identity.role !== 'detached' || identity.tabId || !identity.sessionId) {
        throw new Error(t('chat.sideLoadFailed'));
      }
      setWindowId(identity.windowId);
      const [detail, providerList] = await Promise.all([
        getSession(identity.sessionId),
        listProviderConfigs(),
      ]);
      if (!active) return;
      if (detail?.session.kind !== 'main') throw new Error(t('chat.sideLoadFailed'));
      setSession(detail.session);
      setProviders(providerList);
    })().catch(failure => { if (active) setError(failure); });
    return () => { active = false; };
  }, [t]);

  return (
    <PrivacyMaskProvider enabled={settings.privacyMaskEnabled}>
      <div className="detached-appearance flex h-full min-h-0 w-full flex-col overflow-hidden bg-[var(--bg-elevated)]">
        <WindowFrame reserveControls label={t('workbench.shellTitleBar')} />
        {error ? <ErrorBanner error={error} onDismiss={() => setError(null)} /> : null}
        {error && !session ? (
          <div className="flex shrink-0 items-center gap-2 px-3 py-2">
            <Button size="sm" variant="secondary" onClick={() => finishClose(true)}>{t('workbench.sessionReattach')}</Button>
            <Button size="sm" variant="ghost" onClick={() => finishClose(false)}>{t('workbench.closeWindow')}</Button>
          </div>
        ) : null}
        {session ? (
          <main className="min-h-0 flex-1">
            <SideConversationPanel
              onOpenWorkspaceFile={(path, line, column, endLine, ownerId) => {
                void openDetachedChatFile(ownerId ?? session.id, path, line, column, endLine).catch(setError);
              }}
              onFileRefError={setError}
              windowId={windowId}
              ref={panel}
              mainConversation embedded parentSession={session}
              providers={providers} modelMetadata={[]} modelReference={null}
              routeGroups={settings.modelRouteGroups}
              showHardwareStatusBar={settings.showHardwareStatusBar}
              onOpenComposerSettings={typeof BroadcastChannel === 'undefined' ? undefined : (section) => {
                const channel = new BroadcastChannel(COMPOSER_SETTINGS_CHANNEL);
                channel.postMessage(section);
                channel.close();
                void getBridgeOrNull()?.workbenchLayoutFocusMain?.().catch(setError);
              }}
              initialProviderId={session.providerId} initialModelId={session.modelId}
              initialReasoningEffort={null} reasoningSliderEffect={settings.reasoningSliderEffect}
              reducedMotion={settings.reducedMotion}
              outputMotion={settings.outputMotion}
              stepDisplayLevel={settings.stepDisplayLevel}
              stepAutoCollapse={settings.stepAutoCollapse}
              collapsedReplyRetention={settings.collapsedReplyRetention}
              workingStatusStyle={settings.workingStatusStyle}
              showTodoCardInTimeline={settings.showTodoCardInTimeline}
              viewportWidth={window.innerWidth}
              onOpenProviderSettings={() => { void getBridgeOrNull()?.workbenchLayoutFocusMain?.().catch(setError); }}
              onOpenFileDiff={(change) => {
                void getBridgeOrNull()?.workbenchLayoutAddTab?.({
                  kind: 'changes', pane: 'primary', title: t('common.workbenchTab.changes'),
                  selectedChangeId: change.id, sessionId: session.id, reuse: 'kind',
                }).then(() => getBridgeOrNull()?.workbenchLayoutFocusMain?.()).catch(setError);
              }}
              closeLabel={t('workbench.sessionReattach')}
              onRequestClose={() => finishClose(true)}
            />
          </main>
        ) : null}
      </div>
    </PrivacyMaskProvider>
  );
}
