import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React from 'react';
import { DropdownMenu as RadixDropdown } from 'radix-ui';
import { Check, ChevronDown, ChevronRight, FolderOpen, Globe, Layers, Search } from 'lucide-react';
import type { Project } from '@shared/contracts';
import { PortalContainerContext } from '@renderer/components/ui/PortalContainerContext';

export interface ScopeFilterValue {
  mode: 'all' | 'global' | 'projects';
  projectIds: string[];
}

export const DEFAULT_SCOPE_FILTER: ScopeFilterValue = {
  mode: 'all',
  projectIds: [],
};

export function isScopeFilterActive(value: ScopeFilterValue): boolean {
  return value.mode !== 'all';
}

export function filterScopeProjects(
  projects: readonly Project[],
  query: string,
): Project[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...projects];
  return projects.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      p.rootPath.toLowerCase().includes(q) ||
      p.id.toLowerCase().includes(q),
  );
}

export function toggleProjectInScopeFilter(
  current: ScopeFilterValue,
  projectId: string,
): ScopeFilterValue {
  if (current.mode !== 'projects') {
    return { mode: 'projects', projectIds: [projectId] };
  }
  if (current.projectIds.includes(projectId)) {
    const nextIds = current.projectIds.filter((id) => id !== projectId);
    if (nextIds.length === 0) {
      return { mode: 'all', projectIds: [] };
    }
    return { mode: 'projects', projectIds: nextIds };
  }
  return { mode: 'projects', projectIds: [...current.projectIds, projectId] };
}

export function resolveScopeFilterLabel(
  value: ScopeFilterValue,
  projects: readonly Project[],
): string {
  if (value.mode === 'all') {
    return translateSetting('settings.b.scopeFilterDropdown.allScopes');
  }
  if (value.mode === 'global') {
    return translateSetting('settings.b.scopeFilterDropdown.scopeGlobal');
  }
  if (value.projectIds.length === 0) {
    return translateSetting('settings.b.scopeFilterDropdown.scopeAllProjects');
  }
  if (value.projectIds.length === 1) {
    const pid = value.projectIds[0]!;
    const matched = projects.find((p) => p.id === pid);
    return translateSetting('settings.b.scopeFilterDropdown.project', { p1: matched?.name ?? pid });
  }
  return translateSetting('settings.b.scopeFilterDropdown.selectedProjects', { p1: value.projectIds.length });
}

export interface ScopeFilterDropdownProps {
  value: ScopeFilterValue;
  onChange: (next: ScopeFilterValue) => void;
  projects: readonly Project[];
  ariaLabel?: string;
  testId?: string;
}

/**
 * 作用域筛选下拉框（U11）：
 * - 「全局」严格仅展示全局条目，不混入项目专属条目；
 * - 「项目」提供带实时搜索的可多选二级子菜单。
 */
export const ScopeFilterDropdown: React.FC<ScopeFilterDropdownProps> = ({
  value,
  onChange,
  projects,
  ariaLabel = translateSetting('settings.b.scopeFilterDropdown.filterByScope'),
  testId = 'scope-filter-dropdown',
}) => {
  const { t } = useI18n();
  const portalContainer = React.useContext(PortalContainerContext);
  const [projectQuery, setProjectQuery] = React.useState('');
  const displayLabel = resolveScopeFilterLabel(value, projects);
  const selectedSet = new Set(value.mode === 'projects' ? value.projectIds : []);
  const filteredProjects = React.useMemo(
    () => filterScopeProjects(projects, projectQuery),
    [projects, projectQuery],
  );

  return (
    <RadixDropdown.Root
      onOpenChange={(open) => {
        if (!open) setProjectQuery('');
      }}
    >
      <RadixDropdown.Trigger asChild>
        <button
          type="button"
          data-testid={testId}
          aria-label={ariaLabel}
          className="inline-flex items-center justify-between gap-2 min-w-[148px] max-w-[240px] min-h-[32px] px-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer hover:border-[var(--border-strong)] focus:border-[var(--focus-ring)] focus:outline-none shrink-0"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            {value.mode === 'all' ? (
              <Layers className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            ) : value.mode === 'global' ? (
              <Globe className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            ) : (
              <FolderOpen className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            )}
            <span className="truncate">{displayLabel}</span>
          </span>
          <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        </button>
      </RadixDropdown.Trigger>

      <RadixDropdown.Portal container={portalContainer}>
        <RadixDropdown.Content
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={12}
          className="z-[65] min-w-[220px] max-w-[min(320px,calc(100vw-24px))] overflow-y-auto thin-scrollbar overlay-anim bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-hairline)] rounded-[var(--radius-panel)] shadow-[var(--shadow-popover)] p-1.5 focus:outline-none"
        >
          <RadixDropdown.Item
            data-testid="scope-filter-option-all"
            onSelect={() => onChange({ mode: 'all', projectIds: [] })}
            className={[
              'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
              'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
              'data-[highlighted]:bg-[var(--bg-hover)]',
              value.mode === 'all' ? 'bg-[var(--bg-active)] font-medium' : '',
            ].join(' ')}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Layers className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <div className="min-w-0">
                <div className="truncate text-[var(--text-primary)]">{t('settings.b.scopeFilterDropdown.allScopes')}</div>
                <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.b.scopeFilterDropdown.globalAndProjectEntries')}
                </div>
              </div>
            </div>
            {value.mode === 'all' ? (
              <Check className="icon-14 shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
            ) : null}
          </RadixDropdown.Item>

          <RadixDropdown.Item
            data-testid="scope-filter-option-global"
            onSelect={() => onChange({ mode: 'global', projectIds: [] })}
            className={[
              'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
              'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
              'data-[highlighted]:bg-[var(--bg-hover)]',
              value.mode === 'global' ? 'bg-[var(--bg-active)] font-medium' : '',
            ].join(' ')}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Globe className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <div className="min-w-0">
                <div className="truncate text-[var(--text-primary)]">{t('settings.b.scopeFilterDropdown.global')}</div>
                <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.b.scopeFilterDropdown.showOnlyGlobalEntries')}
                </div>
              </div>
            </div>
            {value.mode === 'global' ? (
              <Check className="icon-14 shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
            ) : null}
          </RadixDropdown.Item>

          <RadixDropdown.Separator className="my-1 h-px bg-[var(--border-hairline)]" />

          <RadixDropdown.Sub>
            <RadixDropdown.SubTrigger
              data-testid="scope-filter-projects-subtrigger"
              className={[
                'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
                'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
                'data-[highlighted]:bg-[var(--bg-hover)] data-[state=open]:bg-[var(--bg-hover)]',
                value.mode === 'projects' ? 'bg-[var(--bg-active)] font-medium' : '',
              ].join(' ')}
            >
              <div className="flex items-center gap-2 min-w-0">
                <FolderOpen className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="truncate text-[var(--text-primary)]">{t('settings.b.scopeFilterDropdown.projects')}</div>
                  <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                    {t('settings.b.scopeFilterDropdown.searchAndSelectProjectsToFilter')}
                  </div>
                </div>
              </div>
              <ChevronRight className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            </RadixDropdown.SubTrigger>

            <RadixDropdown.Portal container={portalContainer}>
              <RadixDropdown.SubContent
                data-testid="scope-filter-projects-subcontent"
                sideOffset={6}
                alignOffset={-4}
                collisionPadding={12}
                className="z-[66] min-w-[260px] max-w-[min(340px,calc(100vw-24px))] max-h-[min(360px,calc(100vh-48px))] flex flex-col overlay-anim bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-hairline)] rounded-[var(--radius-panel)] shadow-[var(--shadow-popover)] p-1.5 focus:outline-none"
              >
                <div className="px-1 pb-1.5 shrink-0">
                  <div className="relative">
                    <Search
                      className="icon-14 pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      data-testid="scope-filter-project-search"
                      value={projectQuery}
                      onChange={(e) => setProjectQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key !== 'Escape') {
                          e.stopPropagation();
                        }
                      }}
                      placeholder={t('settings.b.scopeFilterDropdown.searchProjectNamesOrPaths')}
                      aria-label={t('settings.b.scopeFilterDropdown.searchProjects')}
                      className="w-full h-[30px] pl-7 pr-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--focus-ring)] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto thin-scrollbar">
                  {!projectQuery.trim() && projects.length > 0 ? (
                    <>
                      <RadixDropdown.Item
                        data-testid="scope-filter-option-all-projects"
                        onSelect={(e) => {
                          e.preventDefault();
                          onChange({ mode: 'projects', projectIds: [] });
                        }}
                        className={[
                          'flex items-center justify-between gap-2 px-2 py-1.5 rounded-[var(--radius-control)]',
                          'text-[length:var(--fs-xs)] cursor-pointer select-none outline-none',
                          'data-[highlighted]:bg-[var(--bg-hover)]',
                          value.mode === 'projects' && value.projectIds.length === 0
                            ? 'bg-[var(--bg-active)] font-medium'
                            : '',
                        ].join(' ')}
                      >
                        <span className="truncate">{t('settings.b.scopeFilterDropdown.allProjectSpecificEntries')}</span>
                        {value.mode === 'projects' && value.projectIds.length === 0 ? (
                          <Check className="icon-14 shrink-0 text-[var(--text-primary)]" aria-hidden="true" />
                        ) : null}
                      </RadixDropdown.Item>
                      <RadixDropdown.Separator className="my-1 h-px bg-[var(--border-hairline)]" />
                    </>
                  ) : null}

                  {projects.length === 0 ? (
                    <div className="px-2.5 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      {t('settings.b.scopeFilterDropdown.noRegisteredProjects')}
                    </div>
                  ) : filteredProjects.length === 0 ? (
                    <div className="px-2.5 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      {t('settings.b.scopeFilterDropdown.noMatchingProjects')}
                    </div>
                  ) : (
                    filteredProjects.map((project) => {
                      const checked = selectedSet.has(project.id);
                      return (
                        <RadixDropdown.CheckboxItem
                          key={project.id}
                          data-testid={`scope-filter-project-item-${project.id}`}
                          checked={checked}
                          onSelect={(e) => {
                            e.preventDefault();
                            onChange(toggleProjectInScopeFilter(value, project.id));
                          }}
                          className={[
                            'flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)]',
                            'text-[length:var(--fs-sm)] cursor-pointer select-none outline-none',
                            'data-[highlighted]:bg-[var(--bg-hover)]',
                            checked ? 'bg-[var(--bg-active)]/60 font-medium' : '',
                          ].join(' ')}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              aria-hidden="true"
                              className={[
                                'inline-flex items-center justify-center w-4 h-4 rounded-[3px] border shrink-0 transition-colors',
                                checked
                                  ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                                  : 'border-[var(--border-strong)] bg-[var(--bg-subtle)]',
                              ].join(' ')}
                            >
                              {checked ? <Check className="w-3 h-3" strokeWidth={2.5} /> : null}
                            </span>
                            <div className="min-w-0">
                              <div className="truncate text-[var(--text-primary)]">{project.name}</div>
                              <div className="truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                                {project.rootPath}
                              </div>
                            </div>
                          </div>
                        </RadixDropdown.CheckboxItem>
                      );
                    })
                  )}
                </div>
              </RadixDropdown.SubContent>
            </RadixDropdown.Portal>
          </RadixDropdown.Sub>
        </RadixDropdown.Content>
      </RadixDropdown.Portal>
    </RadixDropdown.Root>
  );
};
