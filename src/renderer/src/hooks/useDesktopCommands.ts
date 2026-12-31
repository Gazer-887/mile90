import { translate, type TranslationKey } from '@shared/i18n';
import { useI18n } from '@renderer/i18n';
import { createPrivacyMask } from '@renderer/components/settings/usage/privacy-mask';
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { CollaborationCatalog, CollaborationSelection, BuiltinCommandActionId } from '@shared/contracts';
import { SHORTCUTS, getEffectiveShortcuts, type ShortcutId } from '@shared/shortcuts';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import type { ProductHelpMode } from '@renderer/components/common/ProductHelpDrawer';
import type { SettingsSectionId } from '@renderer/components/settings/sections/SettingsNavigation';
import { indexPaletteFiles, type PaletteEntry } from '@renderer/services/command-palette-index';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { useShortcutEngine, usesMacShortcuts } from '@renderer/services/shortcut-engine';
import { formatRelativeTime } from '@renderer/utils/format';
import type { useCollaborationState } from './useCollaborationController';
import type { useComposerCommands } from './useComposerCommands';
import type { useComposerModel } from './useComposerModel';
import type { useSessionOrganization, useSessionState } from './useSessionController';
import type { useWindowActions, useWindowState } from './useThemeAndWindowSync';
import type { useWorkbenchActions } from './useWorkbenchActions';

export type DesktopCommandSurface = 'palette' | 'cheat' | null;

interface Input {
  surface: DesktopCommandSurface;
  setSurface: Dispatch<SetStateAction<DesktopCommandSurface>>;
  windowState: ReturnType<typeof useWindowState>;
  windowActions: ReturnType<typeof useWindowActions>;
  sessionState: ReturnType<typeof useSessionState>;
  organization: ReturnType<typeof useSessionOrganization>;
  workbench: ReturnType<typeof useWorkbenchActions>;
  composer: ReturnType<typeof useComposerCommands>;
  modelState: ReturnType<typeof useComposerModel>;
  collaboration: ReturnType<typeof useCollaborationState>;
  onOpenQuickNote?: () => void;
  onRestartAndContinue?: () => void | Promise<void>;
  onOpenHelpDrawer: (mode: ProductHelpMode) => void;
  resolvedBaseTheme: 'light' | 'dark';
}

const SETTINGS_ENTRIES = [
  ['appearance', 'errors.commandAppearance', 'navigation', 'errors.commandAppearanceKeywords'],
  ['models', 'errors.commandProviders', 'navigation', 'errors.commandProvidersKeywords'],
  ['tools', 'errors.commandToolModels', 'navigation', 'errors.commandToolModelsKeywords'],
  ['data-stats', 'errors.commandUsage', 'navigation', 'errors.commandUsageKeywords'],
  ['shortcuts', 'errors.commandShortcuts', 'navigation', 'errors.commandShortcutsKeywords'],
  ['agents-behavior', 'errors.commandBehavior', 'navigation', 'errors.commandBehaviorKeywords'],
  ['agents-memory', 'errors.commandMemory', 'extension', 'errors.commandMemoryKeywords'],
  ['agents-skills', 'errors.commandSkills', 'extension', 'errors.commandSkillsKeywords'],
  ['agents-mcp', 'errors.commandMcp', 'extension', 'errors.commandMcpKeywords'],
  ['agents-hooks', 'errors.commandHooks', 'extension', 'errors.commandHooksKeywords'],
] as const satisfies readonly [SettingsSectionId, TranslationKey, PaletteEntry['group'], TranslationKey][];

function bilingualKeywords(key: Extract<TranslationKey,
  `errors.command${string}` | `settings.shortcut.${ShortcutId}.label` | 'errors.hostStage.helpCommandTitle' | 'errors.hostStage.guideCommandTitle'
>): string[] {
  return [translate('zh-CN', key), translate('en-US', key)].flatMap(value => value.split('|'));
}

const SLASH_ALIASES: Partial<Record<ShortcutId, string>> = {
  'app.newSession': '/clear', 'session.togglePlan': '/plan', 'session.toggleGoal': '/goal',
  'session.openModelPicker': '/model', 'session.openBtw': '/btw', 'session.openTeam': '/team',
};
const FEATURED = new Set<ShortcutId>(['app.newSession', 'app.openSchedules', 'app.openPluginMarket', 'app.openSettings', 'app.shortcutCheatSheet']);

export function useDesktopCommands(input: Input) {
  const { t, locale } = useI18n();
  const { surface, setSurface, windowState, windowActions, sessionState, organization, workbench, composer, modelState, collaboration, resolvedBaseTheme } = input;
  const { mainStage, settings, settingsOpen, mainCrashDiagnostics, workbenchOpen, workbenchFullscreen, setLeftCollapsed, setLeftOverlayOpen, setFindOpen } = windowState;
  const privacy = createPrivacyMask(settings.privacyMaskEnabled);
  const { handleOpenSettings, handleOpenSchedules, handleOpenPluginMarket, handleExpandLeft, narrowOverlayMode, showInlineLeft, handleUpdateSettings } = windowActions;
  const { activeSessionId, activeDetail, activeSessionIdRef, activeProjectId, sessions, projects, setHostError } = sessionState;
  const openedFrom = useRef<HTMLElement | null>(null);
  const shouldCustomize = useRef(false);
  const workspace = mainStage === 'workspace';
  const active = activeDetail?.session.id === activeSessionId ? activeDetail.session : null;
  const projectId = active ? active.projectId : activeProjectId;
  const target = activeSessionId ? 'active' : 'new';
  const composerAvailable = workspace && (!activeSessionId || Boolean(active)) && !workbenchFullscreen;
  const projectScope = projectId ?? '';
  const [catalog, setCatalog] = useState<{ scope: string; data: CollaborationCatalog } | null>(null);
  const shortcuts = useMemo(() => getEffectiveShortcuts(settings.shortcutOverrides, usesMacShortcuts()), [settings.shortcutOverrides]);

  useEffect(() => {
    const load = getBridgeOrNull()?.collaborationCatalog;
    if (surface !== 'palette' || !load) {
      setCatalog(null);
      return;
    }
    let current = true;
    void load({ projectId }).then(data => { if (current) setCatalog({ scope: projectScope, data }); }, () => undefined);
    return () => { current = false; };
  }, [surface, projectId, projectScope]);

  const open = (next: Exclude<DesktopCommandSurface, null>, origin?: HTMLElement) => {
    if (settingsOpen || mainCrashDiagnostics !== null) return;
    openedFrom.current = origin ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setLeftOverlayOpen(false);
    setSurface(next);
  };
  const close = () => setSurface(null);
  const returnFocus = () => {
    const origin = openedFrom.current;
    const canFocus = (element: HTMLElement) =>
      element.isConnected && !element.closest('[inert],[hidden]') && element.getClientRects().length > 0;
    if (origin && canFocus(origin)) return origin;
    for (const selector of [
      '[data-command-palette-trigger]',
      '[data-main-stage] [data-sidebar-expand-trigger]',
      '[data-main-stage] [data-composer-input] [contenteditable="true"]',
    ]) {
      const candidate = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(canFocus);
      if (candidate) return candidate;
    }
    return null;
  };
  const slash = async (action: BuiltinCommandActionId) => { await composer.executeSlashAction(action, '', target); };
  const actions: Partial<Record<ShortcutId, () => void | Promise<void>>> = {
    'app.commandPalette': () => open('palette'),
    'app.newSession': () => organization.handleNewSession(activeProjectId),
    'app.openSchedules': handleOpenSchedules,
    'app.openPluginMarket': () => handleOpenPluginMarket(),
    'app.openSettings': () => handleOpenSettings(),
    'app.toggleLeftSidebar': () => {
      if (narrowOverlayMode) setLeftOverlayOpen(open => !open);
      else if (showInlineLeft) setLeftCollapsed(true);
      else handleExpandLeft();
    },
    'app.shortcutCheatSheet': () => open('cheat'),
  };
  if (workspace && active) {
    actions['app.toggleWorkbench'] = workbenchOpen ? workbench.handleCloseWorkbench : workbench.handleOpenWorkbench;
    actions['session.openBtw'] = () => slash('open_btw');
    if (!workbenchFullscreen) actions['session.find'] = () => {
      setFindOpen(true);
      const bars = Array.from(document.querySelectorAll<HTMLElement>('[data-find-bar="true"]'));
      bars.find(bar => !bar.closest('[data-voice-composer-panel]'))?.querySelector('input')?.focus();
    };
  }
  if (composerAvailable) {
    const handle = () => target === 'active' ? modelState.composerHandleRef.current : modelState.newSessionComposerHandleRef.current;
    actions['session.toggleVoice'] = () => handle()?.toggleVoice?.();
    actions['session.focusComposer'] = () => handle()?.focus();
    actions['session.togglePlan'] = () => slash('toggle_plan');
    actions['session.toggleGoal'] = () => slash('set_goal');
    actions['session.openModelPicker'] = () => slash('open_model_picker');
    actions['session.openTeam'] = () => slash('open_team');
  }

  const keyActions: Partial<Record<ShortcutId, () => void>> = {};
  for (const { id } of SHORTCUTS) {
    const run = actions[id];
    if (run) keyActions[id] = () => { void Promise.resolve().then(() => run()).catch(setHostError); };
  }
  useShortcutEngine({ shortcuts, workspace, blocked: settingsOpen || mainCrashDiagnostics !== null || Boolean(surface), actions: keyActions });

  const fileSource = active?.workspaceRoot ? {
    key: JSON.stringify([active.id, active.workspaceRoot, privacy.enabled]),
    load: async () => {
      const read = getBridgeOrNull()?.workbenchReadTree;
      if (!read) throw new Error(t('errors.commandFilesUnavailable'));
      const nodes = await read({ sessionId: active.id, maxDepth: 4 });
      const files = indexPaletteFiles(nodes, active.id, path => {
        if (activeSessionIdRef.current !== active.id) return;
        organization.handleSelectSession(active.id);
        workbench.handleOpenWorkbenchFile(path, 'primary', active.id);
      });
      return privacy.enabled ? files.map((entry) => ({
        ...entry, detail: entry.detail ? privacy.path(entry.detail) : undefined, keywords: [],
      })) : files;
    },
  } : undefined;

  /**
   * 跨会话消息正文搜索源（E-13）。
   *
   * `key` 包含项目范围与显示语言。查询词由 CommandPalette 单独判重并防抖。
   */
  const messageSource = {
    key: JSON.stringify([active?.id ?? null, activeProjectId ?? null, locale, privacy.enabled]),
    load: async (query: string) => {
      const search = getBridgeOrNull()?.searchMessages;
      if (!search) throw new Error(t('errors.commandMessageSearchUnavailable'));
      const result = await search({ query, projectId: null, limit: 30 });
      const entries: PaletteEntry[] = [];
      for (const hit of result.messages) {
        entries.push({
          id: `msg:${hit.messageId}`,
          group: 'session',
          label: hit.snippet || t('errors.commandEmptyMessage'),
          detail: privacy.title(hit.sessionTitle) || t('errors.hookUntitledSession'),
          keywords: [],
          run: () => {
            organization.handleSelectSession(hit.sessionId);
            windowState.setFindTarget(null);
            windowState.setFindJumpSessionId(hit.sessionId);
            windowState.setFindJumpId(hit.messageId);
          },
        });
      }
      return entries;
    },
  };

  const entries: PaletteEntry[] = [];
  if (surface === 'palette') {
    for (const { id } of SHORTCUTS) {
      const run = actions[id];
      if (!run || id === 'app.commandPalette') continue;
      const labelKey = id === 'app.openSchedules' ? 'errors.commandSchedules'
        : id === 'app.openPluginMarket' ? 'errors.commandPluginMarket' : `settings.shortcut.${id}.label` as const;
      const name = t(labelKey);
      const alias = SLASH_ALIASES[id];
      entries.push({ id, group: id.startsWith('app.') ? 'navigation' : 'action', label: name,
        keywords: [...bilingualKeywords(labelKey), ...bilingualKeywords(`settings.shortcut.${id}.label`), ...(alias ? [alias] : [])], detail: alias, shortcutId: id, featured: FEATURED.has(id), run });
    }
    for (const [section, labelKey, group, keywordKey] of SETTINGS_ENTRIES) {
      entries.push({ id: `settings:${section}`, group, label: t(labelKey),
        keywords: [...bilingualKeywords(labelKey), ...bilingualKeywords(keywordKey)], run: () => handleOpenSettings(section) });
    }
    if (workspace && input.onOpenQuickNote) entries.push({ id: 'action:quick-note', group: 'action', label: t('errors.commandQuickNote'), keywords: bilingualKeywords('errors.commandQuickNote'), run: input.onOpenQuickNote });
    if (workspace) {
      for (const [mode, labelKey, keywordKey] of [
        ['help', 'errors.hostStage.helpCommandTitle', 'errors.commandHelpKeywords'],
        ['guide', 'errors.hostStage.guideCommandTitle', 'errors.commandGuideKeywords'],
      ] as const) {
        entries.push({
          id: `slash:${mode}`, group: 'action', label: t(labelKey), detail: `/${mode}`,
          keywords: [...bilingualKeywords(labelKey), ...bilingualKeywords(keywordKey)],
          run: () => input.onOpenHelpDrawer(mode),
        });
      }
    }
    const projectNames = new Map(projects.map(project => [project.id, project.name]));
    for (const session of sessions) {
      const project = session.projectId ? projectNames.get(session.projectId) : null;
      const group = privacy.title(project) || t('errors.commandDefaultWorkspace');
      entries.push({ id: `session:${session.id}`, group: 'session', label: privacy.title(session.title) || t('errors.hookUntitledSession'),
        detail: `${group} · ${formatRelativeTime(session.updatedAt)}`,
        keywords: privacy.enabled ? [group] : [group, session.workspaceRoot],
        run: () => organization.handleSelectSession(session.id) });
    }
    if (workspace && active) entries.push({ id: 'slash:compact', group: 'action', label: t('errors.commandCompact'), keywords: bilingualKeywords('errors.commandCompact'), detail: '/compact', run: () => slash('compact_session') });
    if (workspace && active) entries.push({
      id: 'action:code-review',
      group: 'action',
      label: t('workbench.reviewTitle'),
      keywords: [translate('zh-CN', 'workbench.reviewTitle'), translate('en-US', 'workbench.reviewTitle')],
      detail: '/review',
      run: () => workbench.handleOpenCodeReview(),
    });
    const themeKey = resolvedBaseTheme === 'dark' ? 'errors.commandLightTheme' : 'errors.commandDarkTheme';
    entries.push({ id: 'action:theme', group: 'action', label: t(themeKey), keywords: bilingualKeywords(themeKey),
      run: async () => { await handleUpdateSettings({ ...settings, theme: resolvedBaseTheme === 'dark' ? 'light' : 'dark' }); } });
    const motionKey = settings.reducedMotion ? 'errors.commandDisableReducedMotion' : 'errors.commandEnableReducedMotion';
    entries.push({ id: 'action:motion', group: 'action', label: t(motionKey), keywords: bilingualKeywords(motionKey),
      run: async () => { await handleUpdateSettings({ ...settings, reducedMotion: !settings.reducedMotion }); } });
    const privacyKey = settings.privacyMaskEnabled ? 'errors.commandPrivacyMaskOff' : 'errors.commandPrivacyMaskOn';
    entries.push({ id: 'action:privacy-mask', group: 'action', label: t(privacyKey), keywords: bilingualKeywords(privacyKey),
      run: async () => { await handleUpdateSettings({ ...settings, privacyMaskEnabled: !settings.privacyMaskEnabled }); } });
    if (input.onRestartAndContinue) {
      entries.push({
        id: 'action:restart-continue',
        group: 'action',
        label: t('errors.commandRestartContinue'),
        detail: t('errors.commandRestartContinueDetail'),
        keywords: [
          ...bilingualKeywords('errors.commandRestartContinue'),
          ...bilingualKeywords('errors.commandRestartContinueKeywords'),
        ],
        run: () => input.onRestartAndContinue?.(),
      });
    }

    if (composerAvailable) {
      for (const route of settings.modelRouteGroups) {
        entries.push({ id: `route:${route.id}`, group: 'model', label: route.name, detail: t('errors.commandRouteGroup'), keywords: bilingualKeywords('errors.commandRouteGroup'),
          run: () => composer.handleSelectRouteGroup(route.id) });
      }
      for (const provider of modelState.providers) {
        if (!provider.hasApiKey && !isLocalEndpoint(provider.baseUrl)) continue;
        const ids = new Set([provider.defaultModelId, ...(provider.models ?? [])].filter((id): id is string => Boolean(id?.trim())));
        for (const modelId of ids) {
          const name = modelState.modelMetadata.find(meta => meta.providerId === provider.id && meta.modelId === modelId)?.displayName;
          entries.push({ id: `model:${provider.id}:${modelId}`, group: 'model', label: name || modelId, detail: provider.name,
            keywords: [modelId], run: () => composer.handleSelectModel(provider.id, modelId) });
        }
      }
      const select = async (selection: CollaborationSelection) => {
        if (active) await collaboration.selectSessionCollaboration(selection, active.id);
        else collaboration.setCollaborationDraft(selection);
      };
      if (catalog && catalog.scope === projectScope) {
        for (const profile of catalog.data.profiles) {
          const profileId = profile.assetId ?? profile.slug;
          entries.push({ id: `profile:${profileId}`, group: 'collaboration', label: profile.name, detail: profile.description,
            keywords: [profile.slug, ...(profile.tags ?? [])], run: () => select({ kind: 'subagent', profileId }) });
        }
        for (const team of catalog.data.teams) {
          if (team.archivedAt) continue;
          entries.push({ id: `team:${team.id}`, group: 'collaboration', label: team.name, detail: t('errors.commandTeamTemplate'), keywords: bilingualKeywords('errors.commandTeamTemplate'),
            run: () => select({ kind: 'team', title: team.name, templateId: team.id }) });
        }
      }
    }
  }

  return {
    shortcuts, entries, fileSource, messageSource, close, returnFocus,
    openPalette: (origin: HTMLElement) => open('palette', origin),
    customize: () => { shouldCustomize.current = true; close(); },
    afterCheatClose: () => {
      if (!shouldCustomize.current) return;
      shouldCustomize.current = false;
      handleOpenSettings('shortcuts');
    },
    reportError: setHostError,
  };
}
