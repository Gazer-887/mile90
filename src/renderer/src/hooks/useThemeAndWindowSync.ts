import { prefersStillness, useRootMotion } from './useWorkspaceMotion';
import { restoreFocusSafely } from '@renderer/services/overlay-escape';
import { t } from '@shared/i18n';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppSettings, DesktopAppInfo } from '@renderer/types/bridge';
import { DEFAULT_APP_SETTINGS } from '@renderer/types/bridge';
import { getBridgeOrNull, persistSettingsOrThrow, sanitizeSettings } from '@renderer/services/host-bridge';
import { applyDocumentLocale } from '@renderer/i18n';
import { getLocale, resolveLocale, type Locale } from '@shared/i18n/index.js';
import { buildEffectiveThemeSignature, notifyEffectiveThemeApplied } from '@renderer/utils/theme-version';
import { resolveTitleBarOverlayColors } from '@renderer/utils/titlebar-color';
import { THEME_PACKS, getAccentForeground, mixHex, resolveAccentColor, resolveAppearanceColors } from '@renderer/utils/wallpaper';
import { getBrowserBridge } from '@renderer/services/browser-bridge';
import type { DesktopCommandSurface } from './useDesktopCommands';
import type { WorkbenchTabState } from '@shared/workbench-window';
import { useWorkbenchLayout } from '@renderer/hooks/useWorkbenchLayout';
import { hasWorkbenchLayoutHost, patchMain as layoutPatchMain } from '@renderer/services/workbench-layout-client';
import type { SettingsSectionId } from '@renderer/components/settings/SettingsOverlay';
import type { FindTarget } from '@renderer/components/chat/FindBar';
import { isSettingsSectionId } from '@renderer/components/settings/sections/SettingsNavigation';
import type { PluginsPaneTab } from '@renderer/components/settings/PluginsPane';
import { canvasChromeWidth, resolveInitialPermissionMode } from '../services/app-session-helpers';
import { type useSessionState } from './useSessionController';
import { type useComposerModel } from './useComposerModel';

export type MainStage = 'workspace' | 'schedules' | 'plugins' | 'scratchpad';

/**
 * 主舞台元数据（**单一真源**）。
 *
 * 为什么必须是映射表而不是三元表达式：原实现在 App.tsx 里写了三处
 * `mainStage === 'schedules' ? '定时任务' : '插件市场'`——只要新增一个舞台，
 * 那个「否则」分支就会把新舞台的标题错标成「插件市场」，而且不报错、
 * 只在界面上看着不对。查表则让「新增舞台忘了给标题」变成一次显式的类型错误。
 */
export const STAGE_META: Record<MainStage, { label: string; region: string }> = {
  workspace: { get label() { return t('errors.appStageWorkspace'); }, get region() { return t('errors.appStageWorkspace'); } },
  schedules: { get label() { return t('errors.appStageSchedules'); }, get region() { return t('errors.appStageSchedules'); } },
  plugins: { get label() { return t('errors.appStagePlugins'); }, get region() { return t('errors.appStagePlugins'); } },
  scratchpad: { get label() { return t('errors.appStageScratchpad'); }, get region() { return t('errors.appStageScratchpad'); } },
};

const DEFAULT_LEFT_WIDTH = 260;
const DEFAULT_RIGHT_WIDTH = 440;
const MIN_LEFT_WIDTH = 180;
const MAX_LEFT_WIDTH = 480;
const MIN_RIGHT_WIDTH = 260;

const MIN_MAIN_WIDTH = 380;

/** 设置页停留位置只在会话内记住；不落盘，避免每次启动都跳回上次的设置页。 */
const SETTINGS_SECTION_KEY = 'jsll-settings-section';

function loadLastSettingsSection(): SettingsSectionId | null {
  try {
    const raw = window.sessionStorage.getItem(SETTINGS_SECTION_KEY);
    return isSettingsSectionId(raw) ? raw : null;
  } catch {
    return null;
  }
}

function saveLastSettingsSection(section: SettingsSectionId): void {
  try {
    window.sessionStorage.setItem(SETTINGS_SECTION_KEY, section);
  } catch {
    // 会话存储不可用时只保留内存态，不影响设置页使用。
  }
}

export function useWindowState() {
  const [settings, setSettings] = useState<AppSettings>(() => {
    if (typeof window === 'undefined' || !window.location) return DEFAULT_APP_SETTINGS;
    const params = new URLSearchParams(window.location.search);
    const baseTheme = params.get('baseTheme');
    if (baseTheme !== 'light' && baseTheme !== 'dark') return DEFAULT_APP_SETTINGS;
    return {
      ...DEFAULT_APP_SETTINGS,
      theme: params.get('theme') === 'system' ? 'system' : baseTheme,
      customTheme: { ...DEFAULT_APP_SETTINGS.customTheme, enabled: params.get('theme') === 'custom' },
    };
  });
  const savedSettingsRef = useRef(settings);
  const [workspaceElement, setWorkspaceElement] = useState<HTMLDivElement | null>(null);
  const [appInfo, setAppInfo] = useState<DesktopAppInfo | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [commandSurface, setCommandSurface] = useState<DesktopCommandSurface>(null);
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const closeSettingsFocusTimerRef = useRef<number | null>(null);
  const [mainStage, setMainStage] = useState<MainStage>('workspace');
  const [pluginMarketIntent, setPluginMarketIntent] = useState<{
    tab?: PluginsPaneTab;
    focusSection?: 'official' | 'local' | null;
    revision: number;
  } | null>(null);
  const [mainBoundaryKey, setMainBoundaryKey] = useState(0);
  const [mainCrashDiagnostics, setMainCrashDiagnostics] = useState<string | null>(null);
  const [mainCrashRecoverToNewSession, setMainCrashRecoverToNewSession] = useState(false);
  // 设置页停留位置：应用内保留 + 会话内持久（sessionStorage），不写入磁盘配置——
  // 「上次停在哪」属于会话态，落盘会让每次启动都进上次的设置页，变成另一种打扰。
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>(
    () => loadLastSettingsSection() ?? 'general',
  );
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  /** 会话内搜索是否打开（B-5）：Ctrl/Cmd+F 触发。 */
  const [findOpen, setFindOpen] = useState(false);
  /** 待跳转的消息 id（传给 TimelineList，跳完清空）。 */
  const [findJumpId, setFindJumpId] = useState<string | null>(null);
  /** 命中消息所属的会话 id（E-13 跨会话跳转）：与当前会话不对齐时 TimelineList 先不跳。 */
  const [findJumpSessionId, setFindJumpSessionId] = useState<string | null>(null);
  /** FindBar 精确命中目标（含区域/序号/seq），与消息级 findJumpId 互斥写入。 */
  const [findTarget, setFindTarget] = useState<FindTarget | null>(null);

  // 侧边对话是应用内浮层：只覆盖当前窗口，不创建 OS 窗口。
  // 浮层所属主会话：切走后立刻按新会话重算，避免新会话下短暂闪出旧父会话的面板。

  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [leftOverlayOpen, setLeftOverlayOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH);
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH);
  const [draggingHandle, setDraggingHandle] = useState<'left' | 'right' | null>(null);

  // 工作台页签的唯一状态源在主进程（布局快照）；本地只消费快照，不再各存一份。
  // 宿主未提供多窗能力时（如纯浏览器预览）回退到空布局，界面按「没有页签」呈现。
  const layout = useWorkbenchLayout();
  const layoutHost = hasWorkbenchLayoutHost();
  const workbenchTabs: WorkbenchTabState[] = layout?.main.tabs ?? [];
  const workbenchOpen = layout?.main.open ?? false;
  const workbenchFullscreen = layout?.main.fullscreen ?? false;
  const workbenchSplit = layout?.main.split ?? false;
  const activePrimaryTabId = layout?.main.activePrimaryTabId ?? null;
  const activeSecondaryTabId = layout?.main.activeSecondaryTabId ?? null;
  // 供无依赖回调读取最新页签：setState 的 updater 里不能派生别的更新，
  // 而 useCallback([]) 里直接读 state 会拿到旧值。
  const workbenchTabsRef = useRef<WorkbenchTabState[]>([]);
  workbenchTabsRef.current = workbenchTabs;

  return {
    settings, setSettings, savedSettingsRef, workspaceElement, setWorkspaceElement, appInfo,
    commandSurface, setCommandSurface,
    setAppInfo, settingsOpen, setSettingsOpen, settingsOpenRef, closeSettingsFocusTimerRef,
    mainStage, setMainStage, setPluginMarketIntent,
    pluginMarketIntent, mainBoundaryKey, setMainBoundaryKey, mainCrashDiagnostics,
    setMainCrashDiagnostics, setMainCrashRecoverToNewSession, mainCrashRecoverToNewSession,
    setSettingsSection, settingsSection, setSettingsError, settingsError, restoreFocusRef,
    setFindOpen, findOpen, setFindJumpId, findJumpId, setFindJumpSessionId, findJumpSessionId, findTarget, setFindTarget,
    setViewportWidth, viewportWidth,
    leftCollapsed, setLeftCollapsed, setLeftOverlayOpen, leftOverlayOpen, setLeftWidth,
    leftWidth, rightWidth, setRightWidth, draggingHandle, setDraggingHandle, layout,
    layoutHost, workbenchTabs, workbenchOpen, workbenchFullscreen, workbenchSplit,
    activePrimaryTabId, activeSecondaryTabId, workbenchTabsRef,
  };
}

/** 外观设置的最终落点：所有窗口（主窗 / 独立对话窗 / 独立工作台窗）都走这一份。
 *
 * 为什么必须抽出来：三处窗口各自抄一段主题写入，只要漏掉一个字段就会「主窗换了字体、
 * 独立窗还是老字体」这种跨窗不一致——用户看不出是哪一处实现漏了，只觉得设置不生效。
 * 这里一次性消费主题、基底、强调色、自定义外观、字号、**正文字体/等宽字体** 与语言，
 * 谁调谁一致。
 *
 * @param root  写入目标（通常是 `document.documentElement`）。
 * @param settings 应用设置快照。
 * @param options.resolvedBaseTheme 已解析的基底（跟随系统时由调用方按系统偏好折算）。
 * @param options.locale 已解析的语言（缺省沿用当前文档语言，由 `applyDocumentLocale` 判定）。
 * @param options.detached 独立窗口：标题走独立窗文案。
 */
export function applyAppearanceSettings(
  root: HTMLElement,
  settings: AppSettings,
  options: { resolvedBaseTheme: 'light' | 'dark'; locale?: Locale; detached?: boolean },
): void {
  const { resolvedBaseTheme, locale, detached = false } = options;
  const effectiveTheme = settings.customTheme.enabled ? 'custom' : resolvedBaseTheme;
  const wallpaperActive = Boolean(
    !detached && settings.customTheme.enabled &&
    (settings.customTheme.backgroundImageUrl || settings.customTheme.backgroundVideoToken),
  );

  root.dataset.theme = effectiveTheme;
  root.dataset.baseTheme = resolvedBaseTheme;
  root.dataset.pack = 'neutral';
  root.dataset.hasWallpaper = wallpaperActive ? 'true' : 'false';
  root.dataset.workingStyle = settings.workingStatusStyle ?? 'lively';
  root.dataset.reducedMotion = String(prefersStillness(settings.reducedMotion));
  root.style.setProperty('--user-font-size', `${settings.fontSize}px`);

  // 字体真正落到页面上：设置项存了却没人读，等于「换了字体没反应」。空串视为「跟随内置字体」。
  const fontStack = (value: string | null | undefined, fallback: string) => {
    const picked = value?.trim();
    const quoted = picked?.replace(/["\\]/g, '\\$&');
    return quoted ? `"${quoted}", ${fallback}` : '';
  };
  const sansStack = fontStack(settings.fontFamily, 'var(--font-sans-default)');
  const monoStack = fontStack(settings.monoFontFamily, 'var(--font-mono-default)');
  if (sansStack) root.style.setProperty('--font-sans', sansStack);
  else root.style.removeProperty('--font-sans');
  if (monoStack) root.style.setProperty('--font-mono', monoStack);
  else root.style.removeProperty('--font-mono');

  const { accentColor, surfaceColor, foregroundColor } = resolveAppearanceColors(
    settings, resolvedBaseTheme, resolveAccentColor(settings),
  );
  const accentForeground = accentColor ? getAccentForeground(accentColor) : null;
  if (accentColor && accentForeground) {
    root.style.setProperty('--accent', accentColor);
    root.style.setProperty('--accent-fg', accentForeground);
    root.style.setProperty('--accent-press-shade', accentForeground === '#ffffff' ? '#000000' : '#ffffff');
  } else {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-fg');
    root.style.removeProperty('--accent-press-shade');
  }

  const customProps = [
    '--custom-accent',
    '--custom-accent-fg',
    '--custom-surface-base',
    '--custom-subtle-base',
    '--custom-elevated-base',
    '--custom-fg',
    '--custom-fg-secondary',
    '--custom-fg-muted',
    '--custom-bg-pos-x',
    '--custom-bg-pos-y',
    '--custom-bg-zoom',
    '--custom-blur-pad',
    '--custom-overlay-opacity',
    '--custom-blur-px',
    '--custom-saturation',
    '--custom-surface-alpha',
  ];

  if (effectiveTheme === 'custom') {
    const ct = settings.customTheme;
    const packSwatches = (THEME_PACKS[ct.packId] ?? THEME_PACKS.neutral)[resolvedBaseTheme];
    const surfaceRef = surfaceColor ?? packSwatches.island;

    if (accentColor && accentForeground) {
      root.style.setProperty('--custom-accent', accentColor);
      root.style.setProperty('--custom-accent-fg', accentForeground);
    }

    if (surfaceColor) {
      root.style.setProperty('--custom-surface-base', surfaceColor);
      root.style.setProperty(
        '--custom-subtle-base',
        mixHex(surfaceColor, resolvedBaseTheme === 'dark' ? '#f2eeee' : '#1f1c1e', 0.04),
      );
      root.style.setProperty('--custom-elevated-base', surfaceColor);
    } else {
      root.style.removeProperty('--custom-surface-base');
      root.style.removeProperty('--custom-subtle-base');
      root.style.removeProperty('--custom-elevated-base');
    }

    if (foregroundColor) {
      root.style.setProperty('--custom-fg', foregroundColor);
      root.style.setProperty(
        '--custom-fg-secondary',
        mixHex(foregroundColor, surfaceRef, 0.28),
      );
      root.style.setProperty(
        '--custom-fg-muted',
        mixHex(foregroundColor, surfaceRef, 0.46),
      );
    } else {
      root.style.removeProperty('--custom-fg');
      root.style.removeProperty('--custom-fg-secondary');
      root.style.removeProperty('--custom-fg-muted');
    }

    root.style.setProperty('--custom-bg-pos-x', `${ct.wallpaperPositionX}%`);
    root.style.setProperty('--custom-bg-pos-y', `${ct.wallpaperPositionY}%`);
    root.style.setProperty('--custom-bg-zoom', String(ct.wallpaperZoom));
    root.style.setProperty('--custom-blur-pad', ct.blurPx > 0 ? '0.04' : '0');
    root.style.setProperty('--custom-overlay-opacity', String(ct.overlayOpacity));
    root.style.setProperty('--custom-blur-px', `${ct.blurPx}px`);
    root.style.setProperty('--custom-saturation', `${ct.saturation}%`);
    root.style.setProperty('--custom-surface-alpha', String(ct.surfaceOpacity));
  } else {
    for (const prop of customProps) {
      root.style.removeProperty(prop);
    }
  }

  // 语言是外观的一部分：独立窗也必须跟着主窗切，否则中英混排。
  if (locale) applyDocumentLocale(locale, detached);

  const custom = settings.customTheme.enabled ? settings.customTheme : null;
  notifyEffectiveThemeApplied(root, buildEffectiveThemeSignature({
    effectiveTheme, resolvedBaseTheme, accentColor, wallpaperActive,
    surfaceColor, foregroundColor,
    surfaceOpacity: custom?.surfaceOpacity ?? 1,
    packId: custom?.packId ?? 'neutral',
    fontFamily: sansStack || null,
    monoFontFamily: monoStack || null,
    fontSize: settings.fontSize,
    reducedMotion: settings.reducedMotion,
  }));
}
export function useThemeAndWindowSync(
  windowState: ReturnType<typeof useWindowState>,
) {
  const { settings, appInfo, savedSettingsRef, settingsOpen, setViewportWidth, workbenchOpen, mainStage, workbenchFullscreen } = windowState;
  const savedLocale = savedSettingsRef.current.locale;
  useRootMotion(settings.reducedMotion);

  useLayoutEffect(() => {
    if (getBridgeOrNull()?.onThemeSettingsChanged) return;
    applyDocumentLocale(resolveLocale(savedLocale, appInfo?.systemLocale));
  }, [savedLocale, appInfo?.systemLocale]);

  const [systemPrefersDark, setSystemPrefersDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolvedBaseTheme: 'light' | 'dark' =
    settings.theme === 'system' ? (systemPrefersDark ? 'dark' : 'light') : settings.theme;
  const effectiveTheme: 'light' | 'dark' | 'custom' = settings.customTheme.enabled
    ? 'custom'
    : resolvedBaseTheme;

  // 壁纸归「启用自定义外观」管辖（2026-11-15 产品裁决口径①）：
  // 关闭自定义外观时壁纸一并撤销，图片/视频本身仍保留在配置里，重新开启即恢复。
  const wallpaperActive = Boolean(
    settings.customTheme.enabled &&
      (settings.customTheme.backgroundImageUrl || settings.customTheme.backgroundVideoToken),
  );

  const themeInitialized = useRef(false);
  useEffect(() => {
    const root = document.documentElement;
    const changed = themeInitialized.current &&
      (root.dataset.theme !== effectiveTheme || root.dataset.baseTheme !== resolvedBaseTheme);
    themeInitialized.current = true;
    let current = true;
    let rafId: number | undefined;
    let transition: ViewTransition | undefined;
    const syncTitleBarOverlay = () => {
      const overlayColors = resolveTitleBarOverlayColors({ resolvedBaseTheme });
      void getBridgeOrNull()?.setTitleBarOverlayColors?.(overlayColors);
    };
    const apply = () => {
      if (!current) return;
      // 主题、字体、强调色、自定义外观与语言全部交给共用函数，保证三个窗口写同一套值。
      applyAppearanceSettings(root, settings, {
        resolvedBaseTheme,
        locale: getBridgeOrNull()?.onThemeSettingsChanged ? getLocale() : resolveLocale(savedLocale, appInfo?.systemLocale),
      });
      // 在样式写入的同一帧同步原生三键，不等待过渡完成。
      syncTitleBarOverlay();
      rafId = window.requestAnimationFrame(syncTitleBarOverlay);
    };
    if (changed && !settings.reducedMotion && !window.matchMedia('(prefers-reduced-motion: reduce)').matches &&
      typeof document.startViewTransition === 'function') {
      try {
        transition = document.startViewTransition(apply);
        // 浏览器可能因窗口隐藏或上一帧被中断而跳过采样，仍会调用 apply。
        void transition.ready.catch(() => undefined);
        void transition.finished.catch(() => undefined);
      } catch {
        apply();
      }
    } else {
      apply();
    }
    return () => {
      current = false;
      transition?.skipTransition();
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
    };
  }, [effectiveTheme, resolvedBaseTheme, settings, settingsOpen, systemPrefersDark, wallpaperActive, workbenchOpen, mainStage, workbenchFullscreen, savedLocale, appInfo?.systemLocale]);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return {
    resolvedBaseTheme, systemPrefersDark, wallpaperActive,
  };
}

export function useWindowActions(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  modelState: ReturnType<typeof useComposerModel>,
) {
  const {
    setSettings, savedSettingsRef, setAppInfo, setSettingsOpen,
    settingsOpen, settingsOpenRef, closeSettingsFocusTimerRef, mainStage, setMainStage, commandSurface,
    setPluginMarketIntent, mainCrashDiagnostics,
    setSettingsSection, setSettingsError, restoreFocusRef, viewportWidth,
    leftCollapsed, setLeftCollapsed, leftOverlayOpen, setLeftOverlayOpen, setLeftWidth, leftWidth, rightWidth,
    setRightWidth, draggingHandle, setDraggingHandle, workbenchFullscreen, workspaceElement,
  } = windowState;
  const paneWidths = useRef({ left: leftWidth, right: rightWidth });
  paneWidths.current = { left: leftWidth, right: rightWidth };
  const { hostError, setHostErrorState, setHostError, activeSessionId, activeSessionIdRef } = sessionState;
  const workspaceActive = mainStage === 'workspace';
  const workbenchOpen = workspaceActive && activeSessionId !== null && windowState.workbenchOpen;
  const {
    setSelectedProviderId, setSelectedModelId, setNewSessionPermission,
  } = modelState;

  const handleUpdateSettings = useCallback(
    async (next: AppSettings): Promise<boolean> => {
      setSettingsError(null);
      const prevSettings = savedSettingsRef.current;
      setSettings(next);
      try {
        const saved = await persistSettingsOrThrow(next, prevSettings);
        savedSettingsRef.current = saved;
        setSettings(saved);
        if (saved.defaultWorkspaceDir !== prevSettings.defaultWorkspaceDir) {
          void getBridgeOrNull()
            ?.getAppInfo?.()
            .then((info) => setAppInfo(info))
            .catch(() => undefined);
        }
        if (
          saved.defaultProviderId !== prevSettings.defaultProviderId ||
          saved.defaultModelId !== prevSettings.defaultModelId
        ) {
          if (saved.defaultProviderId) setSelectedProviderId(saved.defaultProviderId);
          if (saved.defaultModelId) setSelectedModelId(saved.defaultModelId);
        }
        if (
          !activeSessionIdRef.current &&
          (saved.defaultPermissionMode !== prevSettings.defaultPermissionMode ||
            saved.rememberPermissionMode !== prevSettings.rememberPermissionMode)
        ) {
          setNewSessionPermission(resolveInitialPermissionMode(saved));
        }
        return true;
      } catch (err) {
        setSettings(prevSettings);
        setSettingsError(err);
        setHostError(err);
        return false;
      }
    },
    [],
  );

  /**
   * 打开设置。显式传入 section 表示「跳到指定页」（输入台的配置入口仍直达供应商页）；
   * 不传表示从侧栏/快捷键进入，恢复上次停留的位置而不是回到初始页。
   */
  const handleOpenSettings = useCallback((section?: SettingsSectionId) => {
    if (closeSettingsFocusTimerRef.current !== null) {
      window.clearTimeout(closeSettingsFocusTimerRef.current);
      closeSettingsFocusTimerRef.current = null;
    }
    if (!settingsOpenRef.current) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !active.closest('[role="dialog"]')) {
        restoreFocusRef.current = active;
      }
    }
    setSettingsError(null);
    setSettingsSection((prev) => {
      const next = section ?? loadLastSettingsSection() ?? prev;
      saveLastSettingsSection(next);
      return next;
    });
    const before = savedSettingsRef.current;
    void getBridgeOrNull()?.getSettings?.().then((current) => {
      if (savedSettingsRef.current !== before) return;
      const refreshed = sanitizeSettings(current);
      savedSettingsRef.current = refreshed;
      setSettings((visible) => visible === before ? refreshed : visible);
    }).catch(setSettingsError);
    setSettingsOpen(true);
  }, []);

  const handleOpenPluginMarket = useCallback((tab: PluginsPaneTab = 'market', focusSection: 'official' | 'local' | null = tab === 'market' ? 'official' : null) => {
    setSettingsOpen(false);
    setLeftOverlayOpen(false);
    setPluginMarketIntent((previous) => ({ tab, focusSection, revision: (previous?.revision ?? 0) + 1 }));
    setMainStage('plugins');
  }, []);

  const handleSettingsSectionChange = useCallback((section: SettingsSectionId) => {
    saveLastSettingsSection(section);
    setSettingsSection(section);
  }, []);

  const handleCloseSettings = useCallback(() => {
    const closingSettingsEl = document.querySelector('[data-settings-overlay]');
    setSettingsOpen(false);
    if (closeSettingsFocusTimerRef.current !== null) {
      window.clearTimeout(closeSettingsFocusTimerRef.current);
    }
    closeSettingsFocusTimerRef.current = window.setTimeout(() => {
      closeSettingsFocusTimerRef.current = null;
      if (settingsOpenRef.current) return;
      restoreFocusSafely(restoreFocusRef.current, undefined, closingSettingsEl);
      restoreFocusRef.current = null;
    }, 20);
  }, []);

  useEffect(() => () => {
    if (closeSettingsFocusTimerRef.current !== null) {
      window.clearTimeout(closeSettingsFocusTimerRef.current);
      closeSettingsFocusTimerRef.current = null;
    }
  }, []);

  const handleOpenSchedules = useCallback(() => {
    setMainStage('schedules');
    setLeftOverlayOpen(false);
  }, []);

  const handleOpenScratchpad = useCallback(() => {
    setMainStage('scratchpad');
    setLeftOverlayOpen(false);
  }, []);

  const overlayModalOpen = settingsOpen || leftOverlayOpen || commandSurface !== null || mainCrashDiagnostics !== null;
  const nativeBrowserHidden = overlayModalOpen || !workspaceActive;

  // UX-23：Electron 的 WebContentsView 是浮在 DOM 之上的原生子视图；
  // 隐藏原生视图后再展示其他舞台或浮层，回到会话时重新同步显示与坐标。
  useLayoutEffect(() => {
    const bBridge = getBrowserBridge();
    if (!bBridge) return;
    if (nativeBrowserHidden) {
      let active = true;
      void bBridge
        .listPages()
        .then((pages) => {
          if (!active) return;
          for (const page of pages) {
            void bBridge
              .setBounds(page.pageId, { x: 0, y: 0, width: 0, height: 0 })
              .catch(() => undefined);
            void bBridge.setVisible(page.pageId, false).catch(() => undefined);
          }
        })
        .catch(() => undefined);
      return () => { active = false; };
    }
    const raf = window.requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [nativeBrowserHidden]);

  // UX-26：非粘滞顶部错误横幅——真实错误展示 6 秒后自动收起，切换会话时立即清空。
  useEffect(() => {
    if (!hostError) return;
    const timer = window.setTimeout(() => {
      setHostErrorState(null);
    }, 6_000);
    return () => window.clearTimeout(timer);
  }, [hostError]);

  /**
   * 会话切换后把焦点交给新会话的输入台（U-09 规格 4）。
   * 为什么需要：新会话页发首条消息后视图从 NewSessionView 切到会话视图，
   * 原输入台已卸载，`focus()` 落在死实例上；用户接着打字会全部落空。
   */
  useEffect(() => {
    if (!activeSessionId || settingsOpen || !workspaceActive || closeSettingsFocusTimerRef.current !== null) return;
    const timer = window.setTimeout(() => {
      if (typeof document === 'undefined') return;
      const editor = document.querySelector<HTMLElement>('.inline-markdown-editor');
      if (!editor) return;
      const active = document.activeElement;
      // 已经有焦点在输入类元素上时不抢（例如用户正在设置页或侧边对话里打字）。
      if (active && (active === editor || editor.contains(active))) return;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
      editor.focus({ preventScroll: true });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [activeSessionId, settingsOpen, workspaceActive]);

  useEffect(() => {
    if (!workbenchOpen || !workbenchFullscreen || overlayModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && e.key === 'Escape' &&
          !document.querySelector('[role="dialog"]:not([inert]), [role="menu"]')) {
        e.preventDefault();
        void layoutPatchMain({ fullscreen: false }).catch(() => {
          // 退出全屏失败不阻断键盘操作
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workbenchOpen, workbenchFullscreen, overlayModalOpen]);

  useLayoutEffect(() => {
    if (!draggingHandle || !workspaceElement) return;
    const inlineLeft = !leftCollapsed && viewportWidth >= 760 && !(workbenchOpen && viewportWidth <= 920);
    const inlineRight = workbenchOpen && !workbenchFullscreen;
    const chrome = canvasChromeWidth({ inlineLeft, workbench: inlineRight });
    let frame: number | undefined;
    let nextWidth: number | undefined;
    let finished = false;

    const onMove = ({ clientX }: MouseEvent) => {
      if (finished) return;
      const { left, right } = paneWidths.current;
      if (draggingHandle === 'left') {
        const rightReserve = inlineRight ? right : 0;
        const maxLeft = Math.max(
          MIN_LEFT_WIDTH,
          Math.min(MAX_LEFT_WIDTH, viewportWidth - rightReserve - MIN_MAIN_WIDTH - chrome),
        );
        nextWidth = Math.min(maxLeft, Math.max(MIN_LEFT_WIDTH, clientX - 6));
      } else {
        const leftReserve = inlineLeft ? left : 0;
        const maxRight = Math.max(
          MIN_RIGHT_WIDTH,
          viewportWidth - leftReserve - MIN_MAIN_WIDTH - chrome,
        );
        nextWidth = Math.min(
          maxRight,
          Math.max(MIN_RIGHT_WIDTH, viewportWidth - clientX - 6),
        );
      }
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        workspaceElement.style.setProperty('--shell-drag-width', `${nextWidth}px`);
        workspaceElement.dataset.resizingPane = draggingHandle;
      });
    };
    const onEnd = () => {
      if (finished) return;
      finished = true;
      if (nextWidth !== undefined) {
        const commitWidth = draggingHandle === 'left' ? setLeftWidth : setRightWidth;
        commitWidth(nextWidth);
      }
      setDraggingHandle(null);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd, { once: true });
    window.addEventListener('blur', onEnd, { once: true });
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      delete workspaceElement.dataset.resizingPane;
      workspaceElement.style.removeProperty('--shell-drag-width');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('blur', onEnd);
    };
  }, [
    draggingHandle,
    workbenchOpen,
    workbenchFullscreen,
    leftCollapsed,
    viewportWidth,
    workspaceElement,
    setLeftWidth,
    setRightWidth,
    setDraggingHandle,
  ]);

  const isNarrowWindow = viewportWidth <= 920;
  const useOverlayLeft = viewportWidth < 760;

  const showInlineLeft = !leftCollapsed && !useOverlayLeft && !(workbenchOpen && isNarrowWindow);
  const narrowOverlayMode = useOverlayLeft || (workbenchOpen && isNarrowWindow);

  useEffect(() => {
    if (!narrowOverlayMode) {
      setLeftOverlayOpen(false);
    }
  }, [narrowOverlayMode]);

  const handleExpandLeft = useCallback(() => {
    if (narrowOverlayMode) {
      setLeftOverlayOpen(true);
    } else {
      setLeftCollapsed(false);
    }
  }, [narrowOverlayMode]);

  const canvasChrome = canvasChromeWidth({
    inlineLeft: showInlineLeft,
    workbench: workbenchOpen && !workbenchFullscreen,
  });
  const effectiveRightWidth = workbenchFullscreen
    ? undefined
    : Math.min(
        rightWidth,
        Math.max(
          MIN_RIGHT_WIDTH,
          viewportWidth - (showInlineLeft ? leftWidth : 0) - MIN_MAIN_WIDTH - canvasChrome,
        ),
      );

  return {
    handleUpdateSettings, handleOpenSettings, handleOpenPluginMarket,
    handleSettingsSectionChange, handleCloseSettings, handleOpenSchedules, handleOpenScratchpad,
    overlayModalOpen, showInlineLeft, narrowOverlayMode,
    handleExpandLeft, effectiveRightWidth,
  };
}
