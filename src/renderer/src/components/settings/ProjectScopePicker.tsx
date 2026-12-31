import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React from 'react';
import { ChevronDown, FolderOpen, FolderPlus, Globe, Layers } from 'lucide-react';
import type { Project } from '@shared/contracts';
import {
  DropdownGroupLabel,
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
} from '@renderer/components/ui/DropdownMenu';
import { Button } from '@renderer/components/ui/Button';
import { usePrivacyMask } from './usage/privacy-mask';

export interface ProjectScopeSelection {
  scope: 'all' | 'global' | 'project';
  projectId: string | null;
}

export function resolveProjectScopeLabel(
  selection: ProjectScopeSelection,
  projects: readonly Project[],
  activeProjectId?: string | null,
): string {
  if (selection.scope === 'all') return translateSetting('settings.b.projectScopePicker.allScopes');
  if (selection.scope === 'global') return translateSetting('settings.b.projectScopePicker.global');
  const target = projects.find((p) => p.id === selection.projectId);
  if (target) {
    return target.id === activeProjectId ? translateSetting('settings.b.projectScopePicker.current', { p1: target.name }) : target.name;
  }
  if (activeProjectId) {
    const active = projects.find((p) => p.id === activeProjectId);
    if (active) return translateSetting('settings.b.projectScopePicker.current', { p1: active.name });
  }
  return translateSetting('settings.b.projectScopePicker.selectedProject');
}

export function getUnaddedProjectRoots(
  projects: readonly Project[],
  existingPaths: readonly string[],
): Project[] {
  const existingSet = new Set(
    existingPaths.map((p) => p.trim().replace(/\\/g, '/').toLowerCase()).filter(Boolean),
  );
  return projects.filter((project) => {
    const norm = project.rootPath.trim().replace(/\\/g, '/').toLowerCase();
    return norm.length > 0 && !existingSet.has(norm);
  });
}

export interface ProjectScopePickerProps {
  value: ProjectScopeSelection;
  onChange: (next: ProjectScopeSelection) => void;
  projects: readonly Project[];
  activeProjectId?: string | null;
  ariaLabel?: string;
}

/**
 * 内联范围与项目选择器：在设置页直接识别并切换本软件已登记的项目，无需返回工作台切目录。
 */
export const ProjectScopePicker: React.FC<ProjectScopePickerProps> = ({
  value,
  onChange,
  projects,
  activeProjectId = null,
  ariaLabel = translateSetting('settings.b.projectScopePicker.filterByScopeAndProject'),
}) => {
  const { t } = useI18n();
  // 遮罩开启时不显示真实绝对路径（R46 E#58）。
  const privacy = usePrivacyMask();
  const displayLabel = resolveProjectScopeLabel(value, projects, activeProjectId);
  const sortedProjects = React.useMemo(() => {
    if (!activeProjectId) return projects;
    return [...projects].sort((a, b) => {
      if (a.id === activeProjectId) return -1;
      if (b.id === activeProjectId) return 1;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });
  }, [projects, activeProjectId]);

  return (
    <DropdownMenu
      align="start"
      trigger={
        <button
          type="button"
          aria-label={ariaLabel}
          className="inline-flex items-center justify-between gap-2 min-w-[156px] max-w-[260px] min-h-[32px] px-2.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer hover:border-[var(--border-strong)] focus:border-[var(--focus-ring)] focus:outline-none"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            {value.scope === 'global' ? (
              <Globe className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            ) : value.scope === 'project' ? (
              <FolderOpen className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            ) : (
              <Layers className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            )}
            <span className="truncate">{displayLabel}</span>
          </span>
          <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        </button>
      }
    >
      <DropdownItem
        selected={value.scope === 'all'}
        icon={<Layers className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />}
        title={t('settings.b.projectScopePicker.allScopes')}
        subtitle={t('settings.b.projectScopePicker.showGlobalAndProjectEntries')}
        onSelect={() => onChange({ scope: 'all', projectId: null })}
      />
      <DropdownItem
        selected={value.scope === 'global'}
        icon={<Globe className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />}
        title={t('settings.b.projectScopePicker.global')}
        subtitle={t('settings.b.projectScopePicker.sharedAcrossProjectsAndNewSessions')}
        onSelect={() => onChange({ scope: 'global', projectId: null })}
      />
      {sortedProjects.length > 0 ? (
        <>
          <DropdownSeparator />
          <DropdownGroupLabel>{t('settings.b.projectScopePicker.registeredProjects')}</DropdownGroupLabel>
          {sortedProjects.map((project) => {
            const isCurrent = project.id === activeProjectId;
            return (
              <DropdownItem
                key={project.id}
                selected={value.scope === 'project' && value.projectId === project.id}
                icon={<FolderOpen className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />}
                title={project.name}
                subtitle={privacy.path(project.rootPath)}
                rightText={isCurrent ? t('settings.b.projectScopePicker.current2') : undefined}
                onSelect={() => onChange({ scope: 'project', projectId: project.id })}
              />
            );
          })}
        </>
      ) : null}
    </DropdownMenu>
  );
};

export interface QuickAddProjectRootButtonProps {
  projects: readonly Project[];
  existingPaths: readonly string[];
  onSelectProject: (project: Project) => void;
}

/**
 * 行为与工具 → 可访问目录：直接从软件已登记项目中一键加入，无需在系统目录框重找路径。
 */
export const QuickAddProjectRootButton: React.FC<QuickAddProjectRootButtonProps> = ({
  projects,
  existingPaths,
  onSelectProject,
}) => {
  const { t } = useI18n();
  const privacy = usePrivacyMask();
  const candidates = getUnaddedProjectRoots(projects, existingPaths);
  const disabled = projects.length === 0 || candidates.length === 0;

  if (disabled) {
    return (
      <Button
        size="sm"
        variant="secondary"
        disabled
        leftIcon={<FolderPlus className="icon-14" aria-hidden="true" />}
      >
        {projects.length === 0 ? t('settings.b.projectScopePicker.addFromExistingProjects') : t('settings.b.projectScopePicker.allExistingProjectsHaveBeenAdded')}
      </Button>
    );
  }

  return (
    <DropdownMenu
      align="start"
      trigger={
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<FolderPlus className="icon-14" aria-hidden="true" />}
        >
          {t('settings.b.projectScopePicker.addFromExistingProjects')}
        </Button>
      }
    >
      <DropdownGroupLabel>{t('settings.b.projectScopePicker.chooseFromExistingProjects')}</DropdownGroupLabel>
      {candidates.map((project) => (
        <DropdownItem
          key={project.id}
          icon={<FolderOpen className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />}
          title={project.name}
          subtitle={privacy.path(project.rootPath)}
          onSelect={() => onSelectProject(project)}
        />
      ))}
    </DropdownMenu>
  );
};
