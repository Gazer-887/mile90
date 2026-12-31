import { useI18n } from '@renderer/i18n';
import { t, translate } from '@shared/i18n/index.js';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FolderOpen, Pencil, Plus, RefreshCw, Search, Trash2, Check, X } from 'lucide-react';
import type { Project } from '@shared/contracts';
import type { DesktopBridge, ProjectSessionCounts } from '@shared/desktop';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { extractBaseName, formatRelativeTime } from '@renderer/utils/format';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { usePrivacyMask } from './usage/privacy-mask';

export interface ProjectManagerPaneProps {
  activeProjectId?: string | null;
  onSelectProject?: (projectId: string | null) => void | Promise<void>;
  onProjectsChanged?: () => void | Promise<void>;
  /** 以下 props 仅用于 SSR / 单测预注入状态；生产环境默认由宿主桥接实时加载。 */
  initialProjects?: Project[];
  initialCounts?: ProjectSessionCounts[];
  initialQuery?: string;
  initialRenamingProjectId?: string | null;
  initialRemoveTarget?: Project | null;
  initialError?: unknown;
}

export function deriveProjectNameFromPath(dirPath: string): string {
  const trimmed = dirPath.trim().replace(/[\\/]+$/, '');
  // 缺省名称会作为真实项目名保存，不能随界面语言变动。
  if (!trimmed) return translate('zh-CN', 'settings.a.projects.untitled');
  const base = extractBaseName(trimmed).trim();
  return base || translate('zh-CN', 'settings.a.projects.untitled');
}

export function filterProjects(projects: Project[], query: string): Project[] {
  const q = query.trim().toLowerCase();
  if (!q) return projects;
  return projects.filter(
    (project) =>
      project.name.toLowerCase().includes(q) || project.rootPath.toLowerCase().includes(q),
  );
}

export function buildProjectCountsMap(
  counts: ProjectSessionCounts[],
): Map<string, ProjectSessionCounts> {
  const map = new Map<string, ProjectSessionCounts>();
  for (const item of counts) {
    map.set(item.projectId, item);
  }
  return map;
}

export async function addProjectFromDirectoryPicker(
  bridge: Partial<Pick<DesktopBridge, 'pickDirectory' | 'createProject'>>,
  onProjectsChanged?: () => void | Promise<void>,
): Promise<{ added: Project | null; canceled: boolean }> {
  if (!bridge.pickDirectory || !bridge.createProject) {
    throw new Error(t('settings.a.projects.addUnsupported'));
  }
  const picked = await bridge.pickDirectory({ title: t('settings.a.projects.picker') });
  if (picked.canceled || !picked.path) {
    return { added: null, canceled: true };
  }
  const name = deriveProjectNameFromPath(picked.path);
  const added = await bridge.createProject({ name, rootPath: picked.path });
  await onProjectsChanged?.();
  return { added, canceled: false };
}

export async function switchActiveProject(
  bridge: Partial<Pick<DesktopBridge, 'selectProject'>>,
  projectId: string | null,
  onSelectProject?: (projectId: string | null) => void | Promise<void>,
  onProjectsChanged?: () => void | Promise<void>,
): Promise<void> {
  if (!bridge.selectProject) {
    throw new Error(t('settings.a.projects.switchUnsupported'));
  }
  await bridge.selectProject(projectId);
  await onSelectProject?.(projectId);
  await onProjectsChanged?.();
}

export async function renameProjectEntry(
  bridge: Partial<Pick<DesktopBridge, 'renameProject'>>,
  projectId: string,
  nextName: string,
  onProjectsChanged?: () => void | Promise<void>,
): Promise<Project> {
  if (!bridge.renameProject) {
    throw new Error(t('settings.a.projects.renameUnsupported'));
  }
  const trimmed = nextName.trim();
  if (!trimmed) {
    throw new Error(t('settings.a.projects.nameRequired'));
  }
  const updated = await bridge.renameProject({ projectId, name: trimmed });
  await onProjectsChanged?.();
  return updated;
}

export async function removeProjectEntry(
  bridge: Partial<Pick<DesktopBridge, 'removeProject'>>,
  projectId: string,
  onProjectsChanged?: () => void | Promise<void>,
): Promise<{ removed: boolean }> {
  if (!bridge.removeProject) {
    throw new Error(t('settings.a.projects.removeUnsupported'));
  }
  const res = await bridge.removeProject({ projectId });
  await onProjectsChanged?.();
  return res;
}

export const ProjectManagerPane: React.FC<ProjectManagerPaneProps> = ({
  activeProjectId = null,
  onSelectProject,
  onProjectsChanged,
  initialProjects,
  initialCounts,
  initialQuery = '',
  initialRenamingProjectId = null,
  initialRemoveTarget = null,
  initialError = null,
}) => {
  const { t } = useI18n();
  // 隐私/演示遮罩开启时，项目绝对路径一律脱敏（R46 E#58）。
  const privacy = usePrivacyMask();
  const [projects, setProjects] = useState<Project[]>(initialProjects ?? []);
  const [counts, setCounts] = useState<ProjectSessionCounts[]>(initialCounts ?? []);
  const [loading, setLoading] = useState<boolean>(initialProjects === undefined);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adding, setAdding] = useState<boolean>(false);
  const [query, setQuery] = useState<string>(initialQuery);
  const [error, setError] = useState<unknown>(initialError);

  const [renamingId, setRenamingId] = useState<string | null>(initialRenamingProjectId);
  const [renameDraft, setRenameDraft] = useState<string>(() => {
    if (!initialRenamingProjectId || !initialProjects) return '';
    return initialProjects.find((p) => p.id === initialRenamingProjectId)?.name ?? '';
  });
  const [removeTarget, setRemoveTarget] = useState<Project | null>(initialRemoveTarget);

  const loadData = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.listProjects) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [projectList, countList] = await Promise.all([
        bridge.listProjects(),
        bridge.getProjectSessionCounts ? bridge.getProjectSessionCounts() : Promise.resolve([]),
      ]);
      setProjects(projectList);
      setCounts(countList);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialProjects !== undefined) return;
    void loadData();
  }, [initialProjects, loadData]);

  const countsMap = useMemo(() => buildProjectCountsMap(counts), [counts]);
  const filteredProjects = useMemo(() => filterProjects(projects, query), [projects, query]);

  const handleAddProject = async () => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setAdding(true);
    setError(null);
    try {
      const res = await addProjectFromDirectoryPicker(bridge, onProjectsChanged);
      if (!res.canceled) {
        await loadData();
      }
    } catch (err) {
      setError(err);
    } finally {
      setAdding(false);
    }
  };

  const handleSwitchProject = async (projectId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setBusyId(projectId);
    setError(null);
    try {
      await switchActiveProject(bridge, projectId, onSelectProject, onProjectsChanged);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const startRename = (project: Project) => {
    setRenamingId(project.id);
    setRenameDraft(project.name);
    setError(null);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameDraft('');
  };

  const commitRename = async (projectId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    setBusyId(projectId);
    setError(null);
    try {
      const updated = await renameProjectEntry(bridge, projectId, renameDraft, onProjectsChanged);
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setRenamingId(null);
      setRenameDraft('');
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const handleRevealFolder = async (projectId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.revealProjectFolder) return;
    setError(null);
    try {
      await bridge.revealProjectFolder({ projectId });
    } catch (err) {
      setError(err);
    }
  };

  const confirmRemove = async () => {
    if (!removeTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    const targetId = removeTarget.id;
    setBusyId(targetId);
    setError(null);
    try {
      await removeProjectEntry(bridge, targetId, onProjectsChanged);
      setProjects((prev) => prev.filter((p) => p.id !== targetId));
      setRemoveTarget(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const errorMessage = error ? formatErrorMessage(error).message : null;

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold text-[var(--text-primary)]">
            {t('settings.a.nav.data-projects')}
          </h2>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={() => void loadData()}
            disabled={loading}
          >
            {t('settings.a.refresh')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            leftIcon={<Plus className="icon-14" aria-hidden="true" />}
            onClick={() => void handleAddProject()}
            loading={adding}
          >
            {t('settings.a.projects.add')}
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <ErrorBanner
          error={errorMessage}
          onDismiss={() => setError(null)}
        />
      ) : null}

      <div className="relative">
        <Search
          className="icon-14 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
          aria-hidden="true"
        />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('settings.a.projects.searchPlaceholder')}
          aria-label={t('settings.a.projects.search')}
          className="w-full pl-9 pr-3 py-2 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
        />
      </div>

      {loading ? (
        <div className="p-6 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">
          {t('settings.a.projects.loading')}
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="p-6 rounded-[var(--radius-panel)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-subtle)]/30 text-center space-y-2">
          <div className="text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">
            {projects.length === 0 ? t('settings.a.projects.empty') : t('settings.a.projects.noMatches')}
          </div>
        </div>
      ) : (
        <ul className="m-0 p-0 list-none space-y-2.5">
          {filteredProjects.map((project) => {
            const c = countsMap.get(project.id);
            const activeCount = c?.activeCount ?? 0;
            const archivedCount = c?.archivedCount ?? 0;
            const deletedCount = c?.deletedCount ?? 0;
            const isCurrent = project.id === activeProjectId;
            const isRenaming = renamingId === project.id;
            const isBusy = busyId === project.id;

            return (
              <li
                key={project.id}
                className="p-3.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 space-y-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    {isRenaming ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={renameDraft}
                          data-settings-inline-edit="true"
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            // 中文输入法选词回车不提交（R46 A#7）。
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              void commitRename(project.id);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelRename();
                            }
                          }}
                          aria-label={t('settings.a.projects.newName')}
                          autoFocus
                          className="px-2.5 py-1 rounded-[var(--radius-control)] bg-[var(--bg-elevated)] border border-[var(--border-strong)] text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:outline-none min-w-[200px]"
                        />
                        <Button
                          size="sm"
                          variant="primary"
                          leftIcon={<Check className="icon-14" aria-hidden="true" />}
                          onClick={() => void commitRename(project.id)}
                          disabled={isBusy}
                        >
                          {t('settings.a.projects.save')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          leftIcon={<X className="icon-14" aria-hidden="true" />}
                          onClick={cancelRename}
                          disabled={isBusy}
                        >
                          {t('settings.a.cancel')}
                        </Button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
                          {project.name}
                        </span>
                        {isCurrent ? (
                          <span className="px-2 py-0.5 rounded-full text-[length:var(--fs-count)] font-medium bg-[var(--accent)]/12 text-[var(--accent)] border border-[var(--accent)]/25">
                            {t('settings.a.projects.current')}
                          </span>
                        ) : null}
                      </div>
                    )}

                    <div className="font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-all">
                      {privacy.path(project.rootPath)}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      <span>
                        {t('settings.a.projects.counts', { active: activeCount, archived: archivedCount, deleted: deletedCount })}
                      </span>
                      {c?.lastActivityAt ? (
                        <span>{t('settings.a.projects.lastActivity', { time: formatRelativeTime(c.lastActivityAt) })}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Button
                      size="sm"
                      variant={isCurrent ? 'ghost' : 'secondary'}
                      disabled={isCurrent || isBusy}
                      onClick={() => void handleSwitchProject(project.id)}
                    >
                      {t('settings.a.projects.switch')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
                      disabled={isBusy || isRenaming}
                      onClick={() => startRename(project)}
                    >
                      {t('settings.a.projects.rename')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
                      disabled={isBusy}
                      onClick={() => void handleRevealFolder(project.id)}
                    >
                      {t('settings.a.projects.openDir')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-[var(--status-danger)] hover:text-[var(--status-danger)]"
                      leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                      disabled={isBusy}
                      onClick={() => setRemoveTarget(project)}
                    >
                      {t('settings.a.projects.remove')}
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <ModalDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title={removeTarget ? t('settings.a.projects.removeNamed', { name: removeTarget.name }) : t('settings.a.projects.removeTitle')}
        description={t('settings.a.projects.removeDescription')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setRemoveTarget(null)}
              disabled={removeTarget !== null && busyId === removeTarget.id}
            >
              {t('settings.a.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => void confirmRemove()}
              loading={removeTarget !== null && busyId === removeTarget.id}
            >
              {t('settings.a.projects.removeConfirm')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-sm)] text-[var(--text-secondary)] space-y-2">
          <p className="m-0">
            {t('settings.a.projects.removeHint')}
          </p>
          {removeTarget ? (
            <div className="p-2.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] break-all">
              {privacy.path(removeTarget.rootPath)}
            </div>
          ) : null}
        </div>
      </ModalDialog>
    </section>
  );
};
