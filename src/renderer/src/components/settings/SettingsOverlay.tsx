import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { Project, ProviderConfigPublic } from '@shared/contracts';
import type { AppSettings, DesktopAppInfo, ModelMetadata } from '@renderer/types/bridge';
import { BrandIcon } from '@renderer/components/common/BrandIcon';
import { usePanelPresence } from '@renderer/hooks/useWorkspaceMotion';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { ErrorBoundary } from '@renderer/components/common/ErrorBoundary';
import { MemorySettingsPane } from '@renderer/components/settings/MemorySettingsPane';
import { ModelSettingsPane } from '@renderer/components/settings/ModelSettingsPane';
import { PersonalProfileSettingsPane } from '@renderer/components/settings/PersonalProfileSettingsPane';
import { PluginsPane, type OpenPluginMarket } from '@renderer/components/settings/PluginsPane';
import { SkillsSettingsPane } from '@renderer/components/settings/SkillsSettingsPane';
import { CommandsSettingsPane } from '@renderer/components/settings/CommandsSettingsPane';
import { HooksSettingsPane } from '@renderer/components/settings/HooksSettingsPane';
import { McpSettingsPane } from '@renderer/components/settings/McpSettingsPane';
import { SubagentSettingsPane } from '@renderer/components/settings/SubagentSettingsPane';
import { ToolModelSettingsPane } from '@renderer/components/settings/ToolModelSettingsPane';
import { UsageStatsPane } from '@renderer/components/settings/UsageStatsPane';
import { ProjectManagerPane } from '@renderer/components/settings/ProjectManagerPane';
import { VaultSettingsPane } from './VaultSettingsPane';
import { ArchiveManagerPane } from '@renderer/components/settings/ArchiveManagerPane';
import { SettingsNavigation, type SettingsSectionId } from './sections/SettingsNavigation';
import { EcosystemDoctorPane } from './sections/EcosystemDoctorPane';
import { TeamSettingsPane } from './sections/TeamSettingsPane';
import { ShortcutsSettingsPane } from './ShortcutsSettingsPane';
import { shouldYieldEscapeForLayer, shouldYieldTabForLayer } from '@renderer/services/overlay-escape';
import { BehaviorSettingsPane } from './sections/BehaviorSettingsPane';
import { ExternalCliSettingsPane } from './sections/ExternalCliSettingsPane';
import { DesktopAutomationSettingsPane } from './sections/DesktopAutomationSettingsPane';
import { BrowserSettingsPane } from './BrowserSettingsPane';
import { GeneralSettingsPane } from './sections/GeneralSettingsPane';
import { AppearanceSettingsPane } from './sections/AppearanceSettingsPane';
import { DataSettingsPane } from './sections/DataSettingsPane';
import { resetWorkspacePeek, useWorkspacePeek } from './utils/workspace-peek';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import type { AppearanceDraftGuard } from './sections/appearance-draft';

export type { SettingsSectionId } from './sections/SettingsNavigation';
export {
  DataDirMigrationCard,
  executeDataDirMigration,
  runDataDirMigrationPreview,
  type DataDirMigrationCardProps,
} from './sections/DataDirMigrationCard';

export interface SettingsOverlayProps {
  open: boolean;
  initialSection?: SettingsSectionId;
  settings: AppSettings;
  settingsError?: unknown;
  onClearSettingsError?: () => void;
  onUpdateSettings: (next: AppSettings) => Promise<boolean>;
  onOpenOnboarding?: () => void;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  appInfo: DesktopAppInfo | null;
  workspaceRoot?: string | null;
  activeProjectId?: string | null;
  activeSessionId?: string | null;
  newSessionDraft?: string;
  projects?: Project[];
  onRefreshProviders: () => Promise<void>;
  onRefreshModels: (providerId?: string) => Promise<void>;
  /** 切换分组时回写，供下次打开恢复上次位置。 */
  onSectionChange?: (section: SettingsSectionId) => void;
  onProjectsChanged?: () => void | Promise<void>;
  onSessionsChanged?: () => void | Promise<void>;
  onSelectProjectFromSettings?: (projectId: string | null) => void | Promise<void>;
  onOpenSessionFromSettings?: (sessionId: string) => void | Promise<void>;
  /** 从用量请求页定位到指定轮次：切会话、关设置并滚到该轮。 */
  onJumpToSessionTurn?: (sessionId: string, turnId: string) => void | Promise<void>;
  onAskAiDiagnostics?: (diagnostics: string) => void;
  /** 由主工作区关闭设置并打开指定的市场页签。 */
  onOpenPluginMarket?: OpenPluginMarket;
  configRecovery?: { visible: boolean; ready: boolean; onReturnAndContinue: () => void };
  onClose: () => void;
}

export {
  TEAM_ROLE_LABELS,
  TEAM_WORKSPACE_MODE_HINTS,
  TEAM_WORKSPACE_MODE_LABELS,
  TEMPLATE_ROLE_OPTIONS,
  draftToSaveTeamTemplateInput,
  isTeamRevisionConflict,
  newTeamMemberDraft,
  newTeamTemplateDraft,
  summarizeTemplateMembers,
  teamTemplateDraftReducer,
  teamTemplateToDraft,
  validateTeamTemplateDraft,
  type TeamTemplateDraft,
  type TeamTemplateDraftAction,
  type TeamTemplateMemberDraft,
} from './sections/team-template-draft';

export {
  TOOL_CAPABILITIES,
  defaultToolCapabilityPrefs,
  resolveToolCapabilityPrefs,
  toToolCapabilityPrefsPatch,
  type ToolCapability,
  type ToolCapabilityPrefs,
} from '@shared/tool-capabilities';

export {
  upsertPermanentExternalRoot,
  type SmartApprovalTuning,
  DEFAULT_SMART_APPROVAL_TUNING,
  clampSmartApprovalTuning,
  SMART_APPROVAL_RULES,
  teamTokenTotal,
  TEAM_PREF_SETTINGS_KEYS,
  readToolCapabilityPrefs,
  patchToolCapabilityPrefs,
  readSmartApprovalTuning,
  patchSmartApprovalTuning,
} from './utils/settings-prefs';
export {
  TeamSettingsPane, TeamTemplateEditor, filterTeamTemplates, filterTeamTemplatesForView, type TeamScopeFilter,
} from './sections/TeamSettingsPane';
export { DEFAULT_PERMISSION_OPTIONS } from './sections/BehaviorSettingsPane';

export const SettingsOverlay: React.FC<SettingsOverlayProps> = ({
  open,
  initialSection = 'general',
  settings,
  settingsError,
  onClearSettingsError,
  onUpdateSettings,
  onOpenOnboarding,
  providers,
  modelMetadata,
  appInfo,
  workspaceRoot = null,
  activeProjectId = null,
  activeSessionId = null,
  newSessionDraft,
  projects = [],
  onRefreshProviders,
  onRefreshModels,
  onSectionChange,
  onProjectsChanged,
  onSessionsChanged,
  onSelectProjectFromSettings,
  onOpenSessionFromSettings,
  onJumpToSessionTurn,
  onAskAiDiagnostics,
  onOpenPluginMarket,
  configRecovery,
  onClose,
}) => {
  const { t } = useI18n();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [searchQuery, setSearchQuery] = useState('');
  const [appearanceGuard, setAppearanceGuard] = useState<AppearanceDraftGuard | null>(null);
  const [pendingLeave, setPendingLeave] = useState<{ action: () => void } | null>(null);
  const latestSettingsRef = useRef(settings);
  const settingsPropRef = useRef(settings);
  const settingsSaveRef = useRef<Promise<boolean> | null>(null);
  if (settingsPropRef.current !== settings) {
    settingsPropRef.current = settings;
    if (!settingsSaveRef.current) latestSettingsRef.current = settings;
  }

  const updateSettingsLatest = useCallback((
    updater: (current: AppSettings) => AppSettings,
  ): Promise<boolean> => {
    const save = async () => {
      const next = updater(latestSettingsRef.current);
      try {
        const ok = await onUpdateSettings(next);
        if (ok) latestSettingsRef.current = next;
        return ok;
      } catch {
        return false;
      }
    };
    const pending = settingsSaveRef.current;
    const result = pending ? pending.then(save) : save();
    settingsSaveRef.current = result;
    return result.finally(() => {
      if (settingsSaveRef.current === result) settingsSaveRef.current = null;
    });
  }, [onUpdateSettings]);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setActiveSection(initialSection);
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 20);
    return () => window.clearTimeout?.(timer);
  }, [open, initialSection]);

  const requestLeave = (action: () => void) => {
    if (activeSection === 'appearance' && appearanceGuard?.dirty) {
      setPendingLeave({ action });
      return;
    }
    action();
  };

  const requestClose = () => requestLeave(onClose);

  // 切换分组时回写外层：下次打开恢复上次停留的位置，而不是每次回到初始页。
  // 焦点与滚动归属调用方（R46 D#51）：普通导航切页不抢焦点、不重置正文滚动位置，
  // 否则用户刚滚到一半的内容会在切页瞬间回到顶部、搜索框也被强行夺焦。
  const selectSection = (section: SettingsSectionId, options?: { focusSearch?: boolean; resetScroll?: boolean }) => {
    requestLeave(() => {
      setActiveSection(section);
      onSectionChange?.(section);
      if (options?.resetScroll && contentRef.current) contentRef.current.scrollTop = 0;
      if (options?.focusSearch) searchInputRef.current?.focus();
    });
  };

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.key !== 'Tab') return;
      if (e.key === 'Tab' && shouldYieldTabForLayer(e, dialogRef.current)) return;
      if (e.key === 'Escape' && shouldYieldEscapeForLayer(e, 'overlay', dialogRef.current)) return;
      if (e.key === 'Escape') {
        const back = dialogRef.current?.querySelector<HTMLButtonElement>(
          '[data-vault] [data-narrow-detail="true"] [data-master-back]',
        );
        e.preventDefault();
        e.stopPropagation();
        if (back && window.innerWidth < 880) back.click();
        else requestClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !dialogRef.current.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [open, requestClose]);

  const present = usePanelPresence(open, settings.reducedMotion);
  // 「按住透视工作区」：按住期间整层暂时退场，松手/失焦立即恢复（R24）。
  const peeking = useWorkspacePeek();
  useEffect(() => {
    if (!open) resetWorkspacePeek();
  }, [open]);
  if (!present) return null;

  // 主从布局与宽表面板需要更宽的画布：供应商表格、用量面板、左清单 + 右详情都放得下。
  const WIDE_SECTIONS: ReadonlySet<SettingsSectionId> = new Set([
    'models',
    'data-stats',
    'data-vault',
    'agents-browser',
    'agents-external-cli',
    'agents-desktop',
    'agents-behavior',
    'agents-plugins',
    'agents-memory',
    'agents-subagents',
    'agents-mcp',
    'agents-skills',
    'agents-commands',
    'agents-hooks',
  ]);
  const wideContent = WIDE_SECTIONS.has(activeSection);

  return (
    <>
    <div
      ref={dialogRef}
      data-settings-overlay=""
      role="dialog"
      aria-modal={open || undefined}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      data-state="open"
      data-panel-closing={!open || undefined}
      aria-label={t('settings.a.shell.title')}
      data-settings-peeking={peeking ? 'true' : undefined}
      className="settings-enter app-canvas-layer fixed inset-0 z-50 grid grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)] sm:grid-cols-[252px_minmax(0,1fr)] sm:grid-rows-[auto_minmax(0,1fr)] overflow-hidden text-[var(--text-primary)]"
      style={peeking ? { opacity: 0, pointerEvents: 'none' } : undefined}
    >
      <header
        data-window-controls=""
        className="window-topbar col-span-full flex items-center pl-3"
        style={{ backgroundColor: 'var(--pack-island)' }}
      >
        {/* 顶层拖拽栏彻底留白（R4#1-2）：返回入口下沉到左栏顶部，这里只保留可拖动区域。 */}
        <span className="sr-only">{t('settings.a.shell.title')}</span>
      </header>

      <aside className="shell-pane-settings-nav max-h-[38vh] sm:max-h-none px-2 pb-2 pt-3 sm:px-3 sm:pb-3 sm:pt-3 flex flex-col gap-1.5 sm:gap-3 overflow-y-auto sm:overflow-hidden thin-scrollbar">
        {/* 返回工作区：无框整行，与左栏菜单同宽；Esc 同样可返回。 */}
        <button
          type="button"
          onClick={requestClose}
          className="inline-flex min-h-[32px] w-full shrink-0 items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-[length:var(--fs-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)]"
        >
          <ArrowLeft className="icon-14 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{t('settings.a.shell.back')}</span>
          <kbd className="ml-auto shrink-0 rounded-[var(--radius-badge)] border border-[var(--border-hairline)] px-1 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            Esc
          </kbd>
        </button>
        {configRecovery?.visible && (
          <Button size="sm" variant={configRecovery.ready ? 'primary' : 'secondary'}
            data-testid="settings-return-and-continue"
            className={!configRecovery.ready ? 'opacity-55' : undefined}
            disabled={!configRecovery.ready} onClick={() => requestLeave(configRecovery.onReturnAndContinue)}>
            {t('settings.a.shell.returnAndContinue')}
          </Button>
        )}
        <SettingsNavigation
          activeSection={activeSection}
          searchInputRef={searchInputRef}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onSelectSection={selectSection}
        />
        <footer aria-label={t('settings.a.shell.about')} className="mt-auto flex shrink-0 items-center gap-2 border-t border-[var(--border-hairline)] pt-1.5 sm:pt-3">
          <span aria-hidden="true" className="shrink-0"><BrandIcon size={16} /></span>
          <div className="flex min-w-0 items-center text-[length:var(--fs-count)] text-[var(--text-muted)]">
            <span className="whitespace-nowrap select-text">{t('common.brandName')} v{appInfo?.version ?? '0.14.0-dev.1'}</span>
          </div>
        </footer>
      </aside>

      <main ref={contentRef} className="shell-pane-main min-w-0 min-h-0 overflow-y-auto thin-scrollbar px-5 pb-5 pt-5 sm:px-8 sm:pb-7 lg:px-12">
        <ErrorBoundary region={t('settings.a.shell.region')} onAskAi={onAskAiDiagnostics}>
        <div className={`mx-auto w-full space-y-6 ${wideContent ? 'max-w-[1160px]' : 'max-w-[840px]'}`}>
          {settingsError ? (
            <ErrorBanner error={settingsError} onDismiss={onClearSettingsError} />
          ) : null}

          <GeneralSettingsPane visible={open && activeSection === 'general'} open={open}
            settings={settings} appInfo={appInfo} updateSettingsLatest={updateSettingsLatest} />
          {activeSection === 'general' && onOpenOnboarding ? (
            <button type="button" className="cursor-pointer rounded-[var(--radius-control)] px-3 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]" onClick={onOpenOnboarding}>
              {t('settings.a.shell.replayOnboarding')}
            </button>
          ) : null}
          <AppearanceSettingsPane visible={open && activeSection === 'appearance'} open={open}
            initialSection={initialSection} settings={settings}
            onClearSettingsError={onClearSettingsError} updateSettingsLatest={updateSettingsLatest}
            onDraftGuardChange={setAppearanceGuard} />
          {activeSection === 'shortcuts' ? (
            <ShortcutsSettingsPane overrides={settings.shortcutOverrides}
              onSave={shortcutOverrides => updateSettingsLatest(current => ({ ...current, shortcutOverrides }))} />
          ) : null}
          {activeSection === 'models' ? (
            <ModelSettingsPane
              providers={providers}
              modelMetadata={modelMetadata}
              settings={settings}
              onSaveRouteGroups={(modelRouteGroups) => updateSettingsLatest((cur) => ({ ...cur, modelRouteGroups }))}
              onSetDefaultModel={(providerId, modelId) =>
                updateSettingsLatest((cur) => ({
                  ...cur,
                  defaultProviderId: providerId,
                  defaultModelId: modelId || null,
                }))
              }
              onRefreshProviders={onRefreshProviders}
              onRefreshModels={onRefreshModels}
            />
          ) : null}

          {activeSection === 'agents-personal' ? (
            <PersonalProfileSettingsPane
              activeProjectId={activeProjectId}
              activeSessionId={activeSessionId}
              projects={projects}
            />
          ) : null}

          {activeSection === 'agents-memory' ? (
            <MemorySettingsPane
              activeProjectId={activeProjectId}
              activeSessionId={activeSessionId}
              projects={projects}
              onNavigateSection={(section) => selectSection(section, { resetScroll: true })}
            />
          ) : null}

          {activeSection === 'agents-subagents' ? (
            <SubagentSettingsPane
              settings={settings}
              providers={providers}
              workspaceRoot={workspaceRoot}
              onUpdateSettings={onUpdateSettings}
            />
          ) : null}

          {activeSection === 'agents-team' ? (
            <TeamSettingsPane
              providers={providers}
              onOpenSession={onOpenSessionFromSettings
                ? (sessionId) => { void onOpenSessionFromSettings(sessionId); }
                : undefined}
            />
          ) : null}

          {activeSection === 'agents-behavior' ? (
            <BehaviorSettingsPane
              settingsError={settingsError}
              settings={settings}
              projects={projects}
              updateSettingsLatest={updateSettingsLatest}
            />
          ) : null}

          {activeSection === 'agents-browser' ? (
            <BrowserSettingsPane settings={settings} onUpdateSettings={updateSettingsLatest} />
          ) : null}

          {activeSection === 'agents-external-cli' ? (
            <ExternalCliSettingsPane settings={settings} onUpdateSettings={updateSettingsLatest} />
          ) : null}

          {activeSection === 'agents-desktop' ? (
            <DesktopAutomationSettingsPane
              settings={settings}
              activeSessionId={activeSessionId}
              onUpdateSettings={updateSettingsLatest}
            />
          ) : null}

          {activeSection === 'agents-plugins' ? (
            <PluginsPane
              surface="embedded"
              initialTab="installed"
              workspaceRoot={workspaceRoot}
              onAskAi={onAskAiDiagnostics}
              onOpenPluginMarket={onOpenPluginMarket}
            />
          ) : null}

          {activeSection === 'agents-mcp' ? (
            <McpSettingsPane key={workspaceRoot ?? 'global'} workspaceRoot={workspaceRoot} />
          ) : null}

          {activeSection === 'agents-skills' ? (
            <SkillsSettingsPane workspaceRoot={workspaceRoot} />
          ) : null}

          {activeSection === 'agents-commands' ? (
            <CommandsSettingsPane workspaceRoot={workspaceRoot} />
          ) : null}

          {activeSection === 'agents-hooks' ? (
            <HooksSettingsPane workspaceRoot={workspaceRoot} />
          ) : null}

          {activeSection === 'tools' ? (
            <ToolModelSettingsPane
              settings={settings}
              providers={providers}
              modelMetadata={modelMetadata}
              onSaveOrchestrator={patch => updateSettingsLatest(current => ({
                ...current,
                orchestrator: { ...current.orchestrator, ...patch },
              }))}
              // 工具模型页按「整份 settings + 改一个字段」交回：这里先探出相对传入快照变动的字段，
              // 再把这些字段套到序列化队列的最新值上，避免连点两处时用旧底抹掉前一次刚存的值。
              onUpdateSettings={next => {
                const changed = (Object.keys(next) as Array<keyof AppSettings>).filter(
                  key => next[key] !== settings[key],
                );
                return updateSettingsLatest(current => {
                  if (changed.length === 0) return current;
                  const merged: AppSettings = { ...current };
                  for (const key of changed) {
                    Object.assign(merged, { [key]: next[key] });
                  }
                  return merged;
                });
              }}
              workspaceRoot={workspaceRoot}
              onOpenPluginMarket={onOpenPluginMarket}
            />
          ) : null}

          <DataSettingsPane visible={open && activeSection === 'data'} settings={settings}
            appInfo={appInfo} newSessionDraft={newSessionDraft} settingsError={settingsError}
            updateSettingsLatest={updateSettingsLatest} />

          {activeSection === 'data-stats' ? (
            <UsageStatsPane
              settings={settings}
              projects={projects}
              providers={providers}
              activeSessionId={activeSessionId}
              onUpdateSettings={(patch) => updateSettingsLatest((current) => ({ ...current, ...patch }))}
              onJumpToSessionTurn={onJumpToSessionTurn
                ? (sessionId, turnId) => { void onJumpToSessionTurn(sessionId, turnId); }
                : undefined}
              onJumpToSession={onOpenSessionFromSettings
                ? (sessionId) => { void onOpenSessionFromSettings(sessionId); }
                : undefined}
              onNavigateSection={(section) => {
                // 从用量页跳到别的分组属于「明确的深链跳转」：滚到顶部合理，
                // 但不再把焦点拽回搜索框，避免打断用户接下来的操作。
                selectSection(section, { resetScroll: true });
              }}
            />
          ) : null}

          {open && activeSection === 'ecosystem-doctor' ? (
            <EcosystemDoctorPane
              key={activeSessionId}
              sessionId={activeSessionId ?? undefined}
              onNavigateSection={(section) => {
                setSearchQuery('');
                selectSection(section, { resetScroll: true });
              }}
            />
          ) : null}

          {activeSection === 'data-projects' ? (
            <ProjectManagerPane
              activeProjectId={activeProjectId}
              onSelectProject={onSelectProjectFromSettings}
              onProjectsChanged={onProjectsChanged}
            />
          ) : null}

          {activeSection === 'data-vault' ? <VaultSettingsPane /> : null}
          {activeSection === 'data-archive' ? (
            <ArchiveManagerPane
              projects={projects}
              onOpenSession={onOpenSessionFromSettings}
              onSessionsChanged={onSessionsChanged}
            />
          ) : null}
        </div>
        </ErrorBoundary>
      </main>
    </div>

    <ModalDialog
      open={pendingLeave !== null}
      onOpenChange={(open) => { if (!open) setPendingLeave(null); }}
      title={t('settings.a.appearance.unsavedLeaveTitle')}
      description={t('settings.a.appearance.unsavedLeaveDescription')}
      footer={
        <>
          <Button variant="ghost" onClick={() => setPendingLeave(null)}>
            {t('settings.a.appearance.continueEditing')}
          </Button>
          <Button
            variant="ghost-danger"
            onClick={() => {
              appearanceGuard?.discard();
              const action = pendingLeave?.action;
              setPendingLeave(null);
              action?.();
            }}
          >
            {t('settings.a.appearance.discardAndLeave')}
          </Button>
          <Button
            variant="primary"
            onClick={async () => {
              const ok = await appearanceGuard?.apply();
              if (!ok) return;
              const action = pendingLeave?.action;
              setPendingLeave(null);
              action?.();
            }}
          >
            {t('settings.a.appearance.applyAndLeave')}
          </Button>
        </>
      }
    >
      {null}
    </ModalDialog>
    </>
  );
};
