import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileBarChart,
  FolderOpen,
  Newspaper,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  PermissionMode,
  PersonalScheduleKind,
  PersonalScheduleOverview,
  PersonalScheduleSpec,
  PersonalScheduleTask,
  Project,
  ProviderConfigPublic,
  SavePersonalScheduleInput,
} from '@shared/contracts';
import { PERSONAL_SCHEDULE_KINDS } from '@shared/contracts';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';
import { CollapsibleSection } from '@renderer/components/ui/CollapsibleSection';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { MasterDetailLayout } from '@renderer/components/settings/MasterDetailLayout';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { formatRelativeTime, formatUpcomingTime } from '@renderer/utils/format';
import {
  SCHEDULE_STATUS_FILTERS,
  SCHEDULE_TEMPLATES,
  describeScheduleSummary,
  filterScheduleTasks,
  resolveScheduleLifecycle,
  type ScheduleStatusFilter,
  type ScheduleTemplate,
} from '@renderer/components/settings/schedule-view-model';

export interface ScheduledTasksPaneProps {
  hideTitle?: boolean;
  keepAwake?: boolean;
  onKeepAwakeChange?: (enabled: boolean) => Promise<boolean>;
  projects?: Project[];
  providers?: ProviderConfigPublic[];
  defaultWorkspaceRoot?: string | null;
  defaultPermissionMode?: PermissionMode;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  surface?: 'stage' | 'embedded';
  /** 仅用于 SSR / 单测预注入初始状态 */
  initialOverview?: PersonalScheduleOverview;
  /** 仅用于测试覆盖模板不可用态；生产环境始终有内置模板。 */
  templates?: readonly ScheduleTemplate[];
}

const SCHEDULE_KIND_LABELS: Record<PersonalScheduleKind, string> = {
  get interval() { return t('settings.c.schedule.fixedInterval'); },
  get daily() { return t('settings.c.schedule.daily'); },
  get weekly() { return t('settings.c.schedule.weekly'); },
  get cron() { return t('settings.c.schedule.cronExpression'); },
};

const WEEKDAY_LABELS = () => [t('settings.c.schedule.sun'), t('settings.c.schedule.mon'), t('settings.c.schedule.tue'), t('settings.c.schedule.wed'), t('settings.c.schedule.thu'), t('settings.c.schedule.fri'), t('settings.c.schedule.sat')] as const;

const PERMISSION_LABELS: Record<PermissionMode, string> = {
  get ask() { return t('settings.c.schedule.alwaysAsk'); },
  get autoEdit() { return t('settings.c.schedule.autoEdit'); },
  get smart() { return t('settings.c.schedule.smartApproval'); },
  get full() { return t('settings.c.schedule.fullAccess'); },
  get readOnly() { return t('settings.c.schedule.readOnly'); },
};

const FILTER_LABELS: Record<ScheduleStatusFilter, string> = {
  get all() { return t('settings.c.schedule.all'); },
  get inProgress() { return t('settings.c.schedule.inProgress'); },
  get completed() { return t('settings.c.schedule.completed'); },
  get failed() { return t('settings.c.schedule.failed'); },
};

const LIFECYCLE_PRESENTATION = {
  inProgress: { get label() { return t('settings.c.schedule.inProgress'); }, className: 'text-[var(--status-success)]', icon: Play },
  completed: { get label() { return t('settings.c.schedule.completed'); }, className: 'text-[var(--text-secondary)]', icon: CheckCircle2 },
  failed: { get label() { return t('settings.c.schedule.failed'); }, className: 'text-[var(--status-danger)]', icon: CircleAlert },
} as const;

const TEMPLATE_ICONS = {
  news: Newspaper,
  build: Wrench,
  report: FileBarChart,
  cleanup: CalendarClock,
} as const;

/** 宿主能力缺失时给出可操作的说明，而不是只抛原始错误。 */
function capabilityMessage(capability: string): string {
  return t('settings.c.schedule.thisVersionDoesNotSupportFor', { capability });
}

const TASK_NOT_FOUND = () => t('settings.c.schedule.theTaskIsMissingOrHas');

function describeOperationError(action: string, err: unknown): string {
  const formatted = formatErrorMessage(err);
  if (formatted.code === 'NOT_FOUND' && formatted.message.includes('PersonalScheduleTask')) {
    return t('settings.c.schedule.failed2', { action, reason: TASK_NOT_FOUND() });
  }
  return t('settings.c.schedule.failed2', { action, reason: formatted.message });
}

const RUN_STATUS_LABELS = {
  get running() { return t('settings.c.schedule.running'); },
  get completed() { return t('settings.c.schedule.completed'); },
  get failed() { return t('settings.c.schedule.failed'); },
  get stopped() { return t('settings.c.schedule.stopped'); },
};

export { describeScheduleSummary as formatScheduleSummary } from '@renderer/components/settings/schedule-view-model';

interface TaskFormState {
  id?: string;
  name: string;
  enabled: boolean;
  prompt: string;
  projectId: string;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  providerId: string;
  modelId: string;
  kind: PersonalScheduleKind;
  intervalMinutes: number;
  timeOfDay: string;
  daysOfWeek: number[];
  cronExpr: string;
}

function createEmptyForm(
  defaultWorkspaceRoot?: string | null,
  defaultPermissionMode: PermissionMode = 'smart',
  defaultModel?: { providerId: string; modelId: string } | null,
): TaskFormState {
  return {
    name: '',
    enabled: true,
    prompt: '',
    projectId: '',
    workspaceRoot: defaultWorkspaceRoot ?? '',
    permissionMode: defaultPermissionMode,
    providerId: defaultModel?.providerId ?? '',
    modelId: defaultModel?.modelId ?? '',
    kind: 'daily',
    intervalMinutes: 60,
    timeOfDay: '09:00',
    daysOfWeek: [1, 2, 3, 4, 5],
    cronExpr: '0 9 * * 1-5',
  };
}

function taskToForm(task: PersonalScheduleTask): TaskFormState {
  return {
    id: task.id,
    name: task.name,
    enabled: task.enabled,
    prompt: task.prompt,
    projectId: task.projectId ?? '',
    workspaceRoot: task.workspaceRoot ?? '',
    permissionMode: task.permissionMode,
    providerId: task.providerId ?? '',
    modelId: task.modelId ?? '',
    kind: task.schedule.kind,
    intervalMinutes: task.schedule.intervalMinutes ?? 60,
    timeOfDay: task.schedule.timeOfDay ?? '09:00',
    daysOfWeek: task.schedule.daysOfWeek?.length ? [...task.schedule.daysOfWeek] : [1],
    cronExpr: task.schedule.cronExpr ?? '0 9 * * 1-5',
  };
}

export const ScheduledTasksPane: React.FC<ScheduledTasksPaneProps> = ({
  projects = [],
  providers = [],
  defaultWorkspaceRoot = null,
  defaultPermissionMode = 'smart',
  onOpenSession,
  surface = 'stage',
  hideTitle = false,
  initialOverview,
  keepAwake = true,
  onKeepAwakeChange,
  templates = SCHEDULE_TEMPLATES,
}) => {
  useI18n();
  const [overview, setOverview] = useState<PersonalScheduleOverview>(
    initialOverview ?? { tasks: [], runs: [] },
  );
  const [loading, setLoading] = useState(initialOverview === undefined);
  const [listError, setListError] = useState<string | null>(null);
  const latestRefresh = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [savingWake, setSavingWake] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(new Set());
  const busyTasksRef = useRef(new Set<string>());
  const [runningTaskIds, setRunningTaskIds] = useState<ReadonlySet<string>>(new Set());
  const runningTasksRef = useRef(new Set<string>());
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [pendingDeleteTask, setPendingDeleteTask] = useState<PersonalScheduleTask | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() =>
    initialOverview?.tasks[0]?.id ?? null,
  );
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(false);
  const [runsExpanded, setRunsExpanded] = useState(false);
  const paneTitleId = useId();
  const runListId = `${paneTitleId}-runs`;
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteOpenerRef = useRef<HTMLButtonElement | null>(null);
  const formNameRef = useRef<HTMLInputElement | null>(null);
  const formOpenerRef = useRef<HTMLElement | null>(null);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredTasks = useMemo(
    () =>
      filterScheduleTasks(
        overview.tasks.map((task) =>
          runningTaskIds.has(task.id)
            ? { ...task, lastStatus: 'running', lastError: null }
            : task,
        ),
        statusFilter,
      ).filter((task) => {
        if (!normalizedQuery) return true;
        return `${task.name} ${task.prompt} ${task.workspaceRoot ?? ''}`
          .toLowerCase()
          .includes(normalizedQuery);
      }),
    [overview.tasks, runningTaskIds, statusFilter, normalizedQuery],
  );
  const selectTask = (taskId: string) => {
    setSelectedTaskId(taskId);
    setNarrowDetailOpen(true);
    if (formOpen && !savingRef.current) setFormOpen(false);
  };
  useEffect(() => {
    setSelectedTaskId((prev) => {
      if (prev && overview.tasks.some((task) => task.id === prev)) return prev;
      return overview.tasks[0]?.id ?? null;
    });
  }, [overview.tasks]);

  const taskItems = filteredTasks.map((task) => ({
    id: task.id,
    label: task.name,
    description: task.prompt.replace(/\s+/g, ' ').trim().slice(0, 120),
    keywords: `${task.name} ${task.prompt}`,
  }));

  const runCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const run of overview.runs) {
      counts.set(run.taskId, (counts.get(run.taskId) ?? 0) + 1);
    }
    return counts;
  }, [overview.runs]);
  // 宿主按执行开始时间从新到旧返回记录。
  const latestRun = overview.runs[0];
  const hasAnyTask = overview.tasks.length > 0;

  // 新建任务默认继承「供应商声明的默认模型」：定时任务没人守着，落回空模型会直接失败（R16 三#6）。
  const defaultModelRef = useMemo(() => {
    const provider = providers.find((item) => item.defaultModelId && item.defaultModelId.trim());
    return provider?.defaultModelId
      ? { providerId: provider.id, modelId: provider.defaultModelId }
      : null;
  }, [providers]);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<TaskFormState>(() =>
    createEmptyForm(defaultWorkspaceRoot, defaultPermissionMode, defaultModelRef),
  );

  const refresh = useCallback(async (quiet = false) => {
    const request = ++latestRefresh.current;
    const bridge = getBridgeOrNull();
    if (!bridge?.scheduleList) {
      setListError(capabilityMessage(t('settings.c.schedule.listingTasks')));
      setLoading(false);
      return;
    }
    if (!quiet) {
      setLoading(true);
      setListError(null);
    }
    try {
      const next = await bridge.scheduleList();
      if (request === latestRefresh.current) setOverview(next);
    } catch (err) {
      if (!quiet && request === latestRefresh.current) {
        setListError(describeOperationError(t('settings.c.schedule.refreshTheTaskList'), err));
      }
    } finally {
      if (request === latestRefresh.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialOverview === undefined) {
      void refresh();
    }
  }, [initialOverview, refresh]);

  // 只有「防休眠确实在生效」时才需要每秒刷新剩余时长；
  // 其它情况（false / undefined）挂 1s 空轮询纯属白烧 CPU（R16 三#6）。
  useEffect(() => {
    if (overview.keepAwakeActive !== true) return;
    const timer = window.setInterval(() => { void refresh(true); }, 1000);
    return () => window.clearInterval(timer);
  }, [overview.keepAwakeActive, refresh]);

  useLayoutEffect(() => {
    if (saving) return;
    if (formOpen) {
      formNameRef.current?.focus();
    } else if (formOpenerRef.current) {
      const opener = formOpenerRef.current;
      formOpenerRef.current = null;
      if (opener.isConnected && !opener.matches(':disabled')) opener.focus();
      else createButtonRef.current?.focus();
    }
  }, [formOpen, saving]);

  const handlePaneKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    // 删除确认打开时，Esc 由模态框处理。门户中的事件仍可能冒泡到此处。
    if (event.key !== 'Escape' || !formOpen || pendingDeleteTask) return;
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (!savingRef.current) setFormOpen(false);
  };

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === form.providerId) ?? null,
    [form.providerId, providers],
  );


  const openForm = (next: TaskFormState) => {
    if (savingRef.current) return;
    const active = document.activeElement;
    if (active && active instanceof HTMLElement && !formNameRef.current?.form?.contains(active)) {
      formOpenerRef.current = active;
    }
    setForm(next);
    setFormOpen(true);
    setNarrowDetailOpen(true);
    setError(null);
    formNameRef.current?.focus();
  };

  const handleOpenCreate = () => {
    openForm(createEmptyForm(defaultWorkspaceRoot, defaultPermissionMode, defaultModelRef));
  };

  const handleOpenEdit = (task: PersonalScheduleTask) => {
    if (!busyTasksRef.current.has(task.id)) openForm(taskToForm(task));
  };

  const handleApplyTemplate = (template: ScheduleTemplate) => {
    const defaults = createEmptyForm(defaultWorkspaceRoot, defaultPermissionMode, defaultModelRef);
    openForm({
      ...defaults,
      name: template.title,
      prompt: template.prompt,
      ...template.schedule,
      daysOfWeek: template.schedule.daysOfWeek?.length
        ? [...template.schedule.daysOfWeek]
        : template.schedule.kind === 'weekly' ? [1] : defaults.daysOfWeek,
    });
  };

  const handleToggleDay = (day: number) => {
    setForm((prev) => {
      const exists = prev.daysOfWeek.includes(day);
      const nextDays = exists
        ? prev.daysOfWeek.filter((d) => d !== day)
        : [...prev.daysOfWeek, day].sort((a, b) => a - b);
      return { ...prev, daysOfWeek: nextDays.length > 0 ? nextDays : [day] };
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || savingRef.current) return;
    const name = form.name.trim();
    const prompt = form.prompt.trim();
    if (!name) {
      setError(t('settings.c.schedule.enterATaskName'));
      return;
    }
    if (!prompt) {
      setError(t('settings.c.schedule.enterTheInstructionsForTheTask'));
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.scheduleSave) {
      setError(capabilityMessage(t('settings.c.schedule.savingTasks')));
      return;
    }

    const schedule: PersonalScheduleSpec =
      form.kind === 'interval'
        ? { kind: 'interval', intervalMinutes: Math.max(1, Number(form.intervalMinutes) || 60) }
        : form.kind === 'daily'
          ? { kind: 'daily', timeOfDay: form.timeOfDay || '09:00' }
          : form.kind === 'weekly'
            ? {
                kind: 'weekly',
                daysOfWeek: form.daysOfWeek.length > 0 ? form.daysOfWeek : [1],
                timeOfDay: form.timeOfDay || '09:00',
              }
            : { kind: 'cron', cronExpr: form.cronExpr.trim() || '0 9 * * *' };

    const input: SavePersonalScheduleInput = {
      ...(form.id ? { id: form.id } : {}),
      name,
      enabled: form.enabled,
      projectId: form.projectId || null,
      workspaceRoot: form.workspaceRoot.trim() || null,
      prompt,
      providerId: form.providerId || null,
      modelId: form.modelId || null,
      permissionMode: form.permissionMode,
      schedule,
    };

    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await bridge.scheduleSave(input);
      setFormOpen(false);
      setStatusNote(form.id ? t('settings.c.schedule.updatedScheduledTask', { name }) : t('settings.c.schedule.createdScheduledTask', { name }));
      await refresh();
    } catch (err) {
      setError(describeOperationError(form.id ? t('settings.c.schedule.updatingTheTask') : t('settings.c.schedule.creatingTheTask'), err));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (task: PersonalScheduleTask) => {
    if (busyTasksRef.current.has(task.id)) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.scheduleToggle) {
      setError(capabilityMessage(t('settings.c.schedule.enablingOrDisablingTasks')));
      return;
    }
    busyTasksRef.current.add(task.id);
    setBusyTaskIds(new Set(busyTasksRef.current));
    setError(null);
    try {
      await bridge.scheduleToggle({ id: task.id, enabled: !task.enabled });
      await refresh();
    } catch (err) {
      setError(describeOperationError(task.enabled ? t('settings.c.schedule.disablingTheTask') : t('settings.c.schedule.enablingTheTask'), err));
    } finally {
      busyTasksRef.current.delete(task.id);
      setBusyTaskIds(new Set(busyTasksRef.current));
    }
  };

  const handleDelete = async (task: PersonalScheduleTask) => {
    if (busyTasksRef.current.has(task.id)) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.scheduleDelete) {
      setError(capabilityMessage(t('settings.c.schedule.deletingTasks')));
      setPendingDeleteTask(null);
      return;
    }
    busyTasksRef.current.add(task.id);
    setBusyTaskIds(new Set(busyTasksRef.current));
    setError(null);
    setStatusNote(null);
    try {
      const result = await bridge.scheduleDelete({ id: task.id });
      if (!result.deleted) {
        setError(t('settings.c.schedule.couldNotDeleteTheTask', { reason: TASK_NOT_FOUND() }));
        return;
      }
      setStatusNote(t('settings.c.schedule.deletedScheduledTask', { name: task.name }));
      await refresh();
    } catch (err) {
      setError(describeOperationError(t('settings.c.schedule.deletingTheTask'), err));
    } finally {
      busyTasksRef.current.delete(task.id);
      setBusyTaskIds(new Set(busyTasksRef.current));
      setPendingDeleteTask(null);
    }
  };

  const handleRunNow = async (task: PersonalScheduleTask) => {
    if (task.lastStatus === 'running' || runningTasksRef.current.has(task.id) || busyTasksRef.current.has(task.id)) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.scheduleRunNow) {
      setError(capabilityMessage(t('settings.c.schedule.runningTasksImmediately')));
      return;
    }
    runningTasksRef.current.add(task.id);
    setRunningTaskIds(new Set(runningTasksRef.current));
    setError(null);
    try {
      const run = await bridge.scheduleRunNow({ id: task.id });
      setStatusNote(
        run.status === 'failed'
          ? t('settings.c.schedule.taskFailed', { name: task.name, error: run.error ?? t('settings.c.schedule.unknownError') })
          : run.status === 'completed'
            ? t('settings.c.schedule.taskFinished', { name: task.name })
            : run.status === 'stopped'
              ? t('settings.c.schedule.taskStopped', { name: task.name })
              : t('settings.c.schedule.startedTask', { name: task.name }),
      );
      await refresh();
    } catch (err) {
      setError(describeOperationError(t('settings.c.schedule.runningTasksImmediately'), err));
    } finally {
      runningTasksRef.current.delete(task.id);
      setRunningTaskIds(new Set(runningTasksRef.current));
    }
  };

  const renderTaskCard = (task: PersonalScheduleTask) => {
    const busy = busyTaskIds.has(task.id);
    const runningNow = task.lastStatus === 'running';
    const lifecycle = resolveScheduleLifecycle(task);
    const pausedNow = !task.enabled && !runningNow && lifecycle === 'inProgress';
    const presentation = LIFECYCLE_PRESENTATION[lifecycle];
    const LifecycleIcon = pausedNow ? Pause : presentation.icon;
    const statusClassName = pausedNow ? 'text-[var(--text-muted)]' : presentation.className;
    const statusLabel = runningNow
      ? RUN_STATUS_LABELS.running
      : pausedNow
        ? t('settings.c.schedule.paused')
        : presentation.label;
    const statusKey = runningNow ? 'running' : pausedNow ? 'paused' : lifecycle;
    const selected = task.id === selectedTaskId;
    return (
      <article
        key={task.id}
        data-schedule-task-card=""
        data-schedule-task-id={task.id}
        data-schedule-lifecycle={lifecycle}
        tabIndex={0}
        aria-current={selected ? 'true' : undefined}
        onClick={() => selectTask(task.id)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          selectTask(task.id);
        }}
        className={[
          'flex min-w-0 flex-col gap-2 rounded-[var(--radius-panel)] border bg-[var(--bg-island)] p-3 cursor-pointer',
          selected
            ? 'border-[var(--border-strong)] shadow-[inset_0_0_0_1px_var(--border-strong)]'
            : 'border-[var(--border-hairline)] hover:border-[var(--border-strong)]',
        ].join(' ')}
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => handleOpenEdit(task)}
            disabled={busy || saving}
            title={t('settings.c.schedule.editScheduledTask2', { name: task.name })}
            className="min-w-0 flex-1 truncate rounded-[var(--radius-control)] text-left text-[length:var(--fs-sm)] font-medium leading-5 text-[var(--text-primary)] cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {task.name}
          </button>
          <div className="flex shrink-0 items-center gap-1">
            <PaneSwitch
              checked={task.enabled}
              disabled={busy}
              label={t('settings.c.schedule.enableOrDisableScheduledTask', { name: task.name })}
              onToggle={() => void handleToggleEnabled(task)}
            />
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('settings.c.schedule.editScheduledTask2', { name: task.name })}
              title={t('settings.c.schedule.editScheduledTask2', { name: task.name })}
              disabled={busy || saving}
              leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
              onClick={() => handleOpenEdit(task)}
            />
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('settings.c.schedule.deleteScheduledTask', { name: task.name })}
              title={t('settings.c.schedule.deleteScheduledTask', { name: task.name })}
              disabled={busy}
              leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
              onClick={(event) => {
                deleteOpenerRef.current = event.currentTarget;
                setPendingDeleteTask(task);
              }}
            />
          </div>
        </div>

        <p className="m-0 line-clamp-2 break-words text-[length:var(--fs-xs)] leading-5 text-[var(--text-secondary)]">
          {task.prompt.replace(/\s+/g, ' ').trim()}
        </p>

        <div className="mt-auto flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--fs-xs)] leading-5">
          <span
            data-schedule-status={statusKey}
            className={`inline-flex shrink-0 items-center gap-1 ${statusClassName}`}
          >
            <LifecycleIcon className="icon-14 shrink-0" aria-hidden="true" />
            {statusLabel}
          </span>
          <span className="inline-flex min-w-0 flex-[1_1_10rem] items-center gap-1 text-[var(--text-muted)]">
            <CalendarClock className="icon-14 shrink-0" aria-hidden="true" />
            <span className="truncate" title={`${describeScheduleSummary(task.schedule)}${task.enabled && task.nextRunAt ? t('settings.c.schedule.next', { time: formatUpcomingTime(task.nextRunAt) }) : ''}`}>
              {describeScheduleSummary(task.schedule)}
              {task.enabled && task.nextRunAt
                ? t('settings.c.schedule.next', { time: formatUpcomingTime(task.nextRunAt) })
                : ''}
            </span>
          </span>
          {task.lastRunAt ? (
            <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              {t('settings.c.schedule.lastRun', { time: formatRelativeTime(task.lastRunAt) })}
            </span>
          ) : null}
        </div>

        {task.lastError ? (
          <div className="select-text truncate text-[length:var(--fs-xs)] text-[var(--status-danger)]" title={task.lastError}>
            {t('settings.c.schedule.latestError')}{task.lastError}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2">
          <Button
            size="sm"
            variant="secondary"
            loading={runningTaskIds.has(task.id)}
            disabled={busy || runningNow}
            leftIcon={<Play className="icon-14" aria-hidden="true" />}
            onClick={() => void handleRunNow(task)}
          >
            {t('settings.c.schedule.runNow')}
          </Button>
          <span
            className="text-[length:var(--fs-count)] text-[var(--text-muted)]"
            title={t('settings.c.schedule.basedOnRetainedRunRecords')}
          >
            {t('settings.c.schedule.recentRunCount', { count: runCounts.get(task.id) ?? 0 })}
          </span>
          <span
            className="text-[length:var(--fs-count)] text-[var(--text-muted)]"
            title={t('settings.c.schedule.permissionMode2', { permission: PERMISSION_LABELS[task.permissionMode] })}
          >
            {PERMISSION_LABELS[task.permissionMode]}
          </span>
        </div>
      </article>
    );
  };

  return (
    <section
      aria-labelledby={hideTitle ? undefined : paneTitleId}
      data-scheduled-tasks-pane=""
      onKeyDown={handlePaneKeyDown}
      className={[
        '@container/schedules grid min-w-0 grid-cols-1 content-start gap-5 text-[var(--text-primary)]',
        surface === 'stage'
          ? 'mx-auto min-h-0 w-full max-w-[1280px] flex-1 overflow-x-hidden overflow-y-auto overscroll-contain thin-scrollbar px-6 pt-7 pb-12 sm:px-8 lg:px-12'
          : '',
      ].join(' ')}
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        {hideTitle ? null : (
          <h2 id={paneTitleId} className="m-0 min-w-0 text-[length:var(--fs-hero)] font-semibold leading-tight">{t('settings.c.schedule.scheduledTasks')}</h2>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            loading={loading}
            title={loading ? t('settings.c.schedule.refreshingScheduledTasks') : t('settings.c.schedule.refreshScheduledTasks')}
            leftIcon={<RefreshCw className="icon-16" aria-hidden="true" />}
            onClick={() => {
              setError(null);
              void refresh();
            }}
          >
            {loading ? t('settings.c.schedule.refreshing') : t('settings.c.schedule.refresh')}
          </Button>
          <Button
            ref={createButtonRef}
            size="lg"
            variant="primary"
            disabled={saving}
            leftIcon={<Plus className="icon-16" aria-hidden="true" />}
            onClick={handleOpenCreate}
          >
            {t('settings.c.schedule.creatingTheTask')}
          </Button>
        </div>
      </header>

      {hasAnyTask ? (
        <div role="group" aria-label={t('settings.c.schedule.filterTasksByStatus')} className="relative isolate flex flex-wrap items-center gap-1.5" data-schedule-status-filter="">
          <SlidingIndicator className="rounded-full forced-colors:hidden" />
          {SCHEDULE_STATUS_FILTERS.map((value) => {
            const active = statusFilter === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                data-sliding-active={active ? 'true' : undefined}
                onClick={() => setStatusFilter(value)}
                className={[
                  'relative z-10 min-h-8 rounded-full px-3 py-1 text-[length:var(--fs-xs)] font-medium transition-colors cursor-pointer',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  'forced-colors:focus-visible:[outline:2px_solid_Highlight] forced-colors:focus-visible:-outline-offset-2',
                  active
                    ? 'text-[var(--text-primary)] forced-colors:not-focus-visible:[outline:1px_solid_Highlight] forced-colors:not-focus-visible:-outline-offset-1'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                ].join(' ')}
              >
                {FILTER_LABELS[value]}
              </button>
            );
          })}
        </div>
      ) : null}

      {onKeepAwakeChange ? (
        <div className="flex items-center justify-between gap-4 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.c.schedule.keepTheComputerAwakeWhileRunning')}</div>
            {overview.keepAwakeActive ? (
              <p role="status" className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.c.schedule.theComputerIsBeingKeptAwake')}</p>
            ) : null}
          </div>
          <PaneSwitch label={t('settings.c.schedule.keepTheComputerAwakeWhileRunning')} checked={keepAwake} disabled={savingWake}
            onToggle={async () => {
              setSavingWake(true);
              setError(null);
              try {
                if (!(await onKeepAwakeChange(!keepAwake))) setError(t('settings.c.schedule.couldNotSaveTheWakeSetting'));
                else await refresh(true);
              } finally {
                setSavingWake(false);
              }
            }} />
        </div>
      ) : null}

      {listError ? <ErrorBanner error={listError} /> : null}
      {error ? <ErrorBanner error={error} onDismiss={() => setError(null)} /> : null}

      {statusNote ? (
        <div role="status" className="flex items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <span>{statusNote}</span>
          <button
            type="button"
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            onClick={() => setStatusNote(null)}
          >
            {t('settings.c.schedule.close')}
          </button>
        </div>
      ) : null}

      <MasterDetailLayout
        listLabel={t('settings.c.schedule.scheduledTasks')}
        searchPlaceholder={t('settings.c.schedule.searchTasks')}
        query={searchQuery}
        onQueryChange={setSearchQuery}
        detailOpen={narrowDetailOpen || formOpen}
        onDetailClose={() => {
          setNarrowDetailOpen(false);
          if (formOpen && !savingRef.current) setFormOpen(false);
        }}
        items={taskItems}
        selectedId={selectedTaskId}
        onSelect={(id) => selectTask(id)}
        listWidthClassName="min-[880px]:w-[280px]"
        scrollable={surface === 'stage'}
        listHeader={
          hasAnyTask ? (
            <h3 className="m-0 text-[length:var(--fs-md)] font-medium leading-5 text-[var(--text-primary)]">
              {t('settings.c.schedule.scheduledTasks2Count', { count: filteredTasks.length })}
            </h3>
          ) : null
        }
        listContent={
          !hasAnyTask && listError ? null : !hasAnyTask ? (
            <div
              data-schedule-empty-state=""
              className="flex min-h-24 flex-col items-center justify-center rounded-[var(--radius-panel)] border border-[var(--border-hairline)] px-4 py-4 text-center"
            >
              <p className="m-0 text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">
                {t('settings.c.schedule.noScheduledTasksYet')}
              </p>
            </div>
          ) : filteredTasks.length === 0 ? (
            normalizedQuery ? undefined : (
              <div
                data-schedule-filter-empty=""
                className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-3 text-[length:var(--fs-sm)] text-[var(--text-muted)]"
              >
                {t('settings.c.schedule.noMatchingTasks')}
              </div>
            )
          ) : (
            <div
              data-schedule-task-grid=""
              className="grid min-w-0 grid-cols-1 gap-3 @min-[32rem]/schedules:grid-cols-2"
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                event.preventDefault();
                const delta = event.key === 'ArrowDown' ? 1 : -1;
                const currentIndex = filteredTasks.findIndex((task) => task.id === selectedTaskId);
                const base = currentIndex >= 0 ? currentIndex : delta > 0 ? -1 : 0;
                const nextIndex = Math.min(filteredTasks.length - 1, Math.max(0, base + delta));
                const target = filteredTasks[nextIndex];
                if (!target) return;
                setSelectedTaskId(target.id);
                Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>('[data-schedule-task-card]'),
                ).find((node) => node.dataset.scheduleTaskId === target.id)?.focus();
              }}
            >
              {filteredTasks.map(renderTaskCard)}
            </div>
          )
        }
        createAction={{
          label: t('settings.c.schedule.newTaskShort'),
          disabled: saving,
          onClick: handleOpenCreate,
        }}
        detailHeader={
          <>
      {formOpen ? (
        <form
          onSubmit={(e) => void handleSave(e)}
          className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4"
        >
          <fieldset disabled={saving} className="m-0 min-w-0 space-y-3.5 border-0 p-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              {form.id ? t('settings.c.schedule.editScheduledTask') : t('settings.c.schedule.newScheduledTask')}
            </span>
            <label className="inline-flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm((prev) => ({ ...prev, enabled: e.target.checked }))}
              />
              {t('settings.c.schedule.enableAfterSaving')}
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 @min-[32rem]/schedules:grid-cols-2">
            <div className="space-y-1">
              <label
                htmlFor="schedule-name-input"
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.taskName')}
              </label>
              <input
                ref={formNameRef}
                id="schedule-name-input"
                type="text"
                value={form.name}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder={t('settings.c.schedule.eGDailyBuildCheck')}
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
              />
            </div>

            <div className="space-y-1">
              <label
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.scheduleType')}
              </label>
              <SelectMenu
                ariaLabel={t('settings.c.schedule.scheduleType')}
                value={form.kind}
                onValueChange={(next) =>
                  setForm((prev) => ({ ...prev, kind: next as PersonalScheduleKind }))
                }
                options={PERSONAL_SCHEDULE_KINDS.map((kind) => ({
                  value: kind,
                  label: SCHEDULE_KIND_LABELS[kind],
                }))}
                className="w-full"
              />
            </div>
          </div>

          {form.kind === 'interval' ? (
            <div className="space-y-1">
              <label
                htmlFor="schedule-interval-input"
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.intervalInMinutes')}
              </label>
              <input
                id="schedule-interval-input"
                type="number"
                min={1}
                value={form.intervalMinutes}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, intervalMinutes: Number(e.target.value) || 1 }))
                }
                className="w-40 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
              />
            </div>
          ) : null}

          {form.kind === 'daily' || form.kind === 'weekly' ? (
            <div className="flex flex-wrap items-end gap-4">
              <div className="space-y-1">
                <label
                  htmlFor="schedule-time-input"
                  className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
                >
                  {t('settings.c.schedule.startTime')}
                </label>
                <input
                  id="schedule-time-input"
                  type="time"
                  value={form.timeOfDay}
                  onChange={(e) => setForm((prev) => ({ ...prev, timeOfDay: e.target.value }))}
                  className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                />
              </div>
              {form.kind === 'weekly' ? (
                <div className="space-y-1">
                  <span className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                    {t('settings.c.schedule.repeatOn')}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {WEEKDAY_LABELS().map((label, idx) => {
                      const active = form.daysOfWeek.includes(idx);
                      return (
                        <button
                          key={label}
                          type="button"
                          aria-pressed={active}
                          onClick={() => handleToggleDay(idx)}
                          className={[
                            'rounded-[var(--radius-tag)] border px-2 py-1 text-[length:var(--fs-count)] cursor-pointer transition-colors',
                            active
                              ? 'border-[var(--border-strong)] bg-[var(--bg-hover)] text-[var(--text-primary)] font-medium'
                              : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)]',
                          ].join(' ')}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {form.kind === 'cron' ? (
            <div className="space-y-1">
              <label
                htmlFor="schedule-cron-input"
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.cronExpressionMinuteHourDayMonth')}
              </label>
              <input
                id="schedule-cron-input"
                type="text"
                value={form.cronExpr}
                onChange={(e) => setForm((prev) => ({ ...prev, cronExpr: e.target.value }))}
                placeholder="0 9 * * 1-5"
                className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
              />
            </div>
          ) : null}

          <div className="space-y-1">
            <label
              htmlFor="schedule-prompt-input"
              className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
            >
              {t('settings.c.schedule.instructions')}
            </label>
            <textarea
              id="schedule-prompt-input"
              rows={3}
              value={form.prompt}
              onChange={(e) => setForm((prev) => ({ ...prev, prompt: e.target.value }))}
              placeholder={t('settings.c.schedule.enterWhatTheAssistantShouldDo')}
              className="w-full resize-none thin-scrollbar rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 @min-[32rem]/schedules:grid-cols-2">
            <div className="space-y-1">
              <label
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.projectOptional')}
              </label>
              <SelectMenu
                ariaLabel={t('settings.c.schedule.projectOptional')}
                value={form.projectId}
                onValueChange={(projectId) => {
                  const proj = projects.find((p) => p.id === projectId);
                  setForm((prev) => ({
                    ...prev,
                    projectId,
                    workspaceRoot: proj?.rootPath ?? prev.workspaceRoot,
                  }));
                }}
                options={[
                  { value: '', label: t('settings.c.schedule.defaultWorkspace') },
                  ...projects.map((p) => ({ value: p.id, label: p.name })),
                ]}
                className="w-full"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="schedule-workspace-input"
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.workspacePathOptional')}
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="schedule-workspace-input"
                  type="text"
                  value={form.workspaceRoot}
                  onChange={(e) => setForm((prev) => ({ ...prev, workspaceRoot: e.target.value }))}
                  placeholder={t('settings.c.schedule.leaveBlankToUseTheDefault')}
                  className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[length:var(--fs-xs)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
                  onClick={() => {
                    const bridge = getBridgeOrNull();
                    if (!bridge?.pickDirectory) {
                      setError(t('settings.c.schedule.directoryPickerUnavailable'));
                      return;
                    }
                    void bridge
                      .pickDirectory({ title: t('settings.c.schedule.chooseWorkspace') })
                      .then((picked) => {
                        if (picked.error) setError(picked.error);
                        else if (!picked.canceled && picked.path) {
                          setForm((prev) => ({ ...prev, workspaceRoot: picked.path ?? '' }));
                        }
                      })
                      .catch((failure: unknown) => setError(formatErrorMessage(failure).message));
                  }}
                >
                  {t('settings.c.schedule.chooseDirectory')}
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <label
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.permissionMode')}
              </label>
              <SelectMenu
                ariaLabel={t('settings.c.schedule.permissionMode')}
                value={form.permissionMode}
                onValueChange={(next) =>
                  setForm((prev) => ({
                    ...prev,
                    permissionMode: next as PermissionMode,
                  }))
                }
                options={(['ask', 'autoEdit', 'smart', 'full', 'readOnly'] as PermissionMode[]).map(
                  (mode) => ({ value: mode, label: PERMISSION_LABELS[mode] }),
                )}
                className="w-full"
              />
            </div>

            <div className="space-y-1">
              <label
                className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.c.schedule.modelOptional')}
              </label>
              <div className="flex items-center gap-2">
                <SelectMenu
                  ariaLabel={t('settings.c.schedule.modelOptional')}
                  value={form.providerId}
                  onValueChange={(providerId) => {
                    const p = providers.find((item) => item.id === providerId);
                    setForm((prev) => ({
                      ...prev,
                      providerId,
                      modelId: p?.models?.[0] ?? '',
                    }));
                  }}
                  options={[
                    { value: '', label: t('settings.c.schedule.useDefaultProvider') },
                    ...providers.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  className="flex-1 min-w-0"
                />
                {selectedProvider && (selectedProvider.models?.length ?? 0) > 0 ? (
                  <SelectMenu
                    ariaLabel={t('settings.c.schedule.selectAModel')}
                    value={form.modelId}
                    onValueChange={(modelId) => setForm((prev) => ({ ...prev, modelId }))}
                    options={(selectedProvider.models ?? []).map((m) => ({ value: m, label: m }))}
                    placeholder={t('settings.c.schedule.noModelsAvailable')}
                    className="flex-1 min-w-0"
                  />
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" onClick={() => setFormOpen(false)}>
              {t('settings.c.schedule.cancel')}
            </Button>
            <Button size="sm" variant="primary" type="submit" loading={saving} disabled={saving}>
              {t('settings.c.schedule.saveTask')}
            </Button>
          </div>
          </fieldset>
        </form>
      ) : null}
      <section className="flex min-w-0 flex-col gap-3 border-t border-[var(--border-hairline)] pt-4" data-schedule-templates="">
        <h3 className="m-0 text-[length:var(--fs-md)] font-medium leading-5 text-[var(--text-primary)]">
          {t('settings.c.schedule.taskTemplates')}
        </h3>
        {templates.length === 0 ? (
          <div
            data-schedule-template-empty=""
            className="flex min-h-[114px] w-full items-center justify-center rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]"
          >
            {t('settings.c.schedule.noTemplatesAvailable')}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 @min-[24rem]/schedules:grid-cols-2">
            {templates.map((template) => {
              const TemplateIcon = TEMPLATE_ICONS[template.icon];
              return (
                <button
                  key={template.id}
                  type="button"
                  data-schedule-template={template.id}
                  disabled={saving}
                  onClick={() => handleApplyTemplate(template)}
                  className="flex h-full min-w-0 flex-col gap-1.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span className="flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                    <TemplateIcon className="icon-16 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                    {template.title}
                  </span>
                  <span className="text-[length:var(--fs-xs)] leading-5 text-[var(--text-secondary)]">
                    {template.description}
                  </span>
                  <span className="mt-auto text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {describeScheduleSummary(template.schedule)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)]">
        <button
          type="button"
          aria-expanded={runsExpanded}
          aria-controls={runListId}
          onClick={() => setRunsExpanded((expanded) => !expanded)}
          className="flex min-h-[34px] w-full items-center gap-2 rounded-[var(--radius-panel)] px-3 py-1.5 text-left text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          <ChevronRight className={`icon-14 shrink-0 transition-transform duration-[calc(var(--duration-fold)*0.75)] ${runsExpanded ? 'rotate-90' : ''}`} aria-hidden="true" />
          <span className="min-w-0 truncate">{t('settings.c.schedule.recentRuns2Count', { count: overview.runs.length })}</span>
          {latestRun ? (
            <span className="ml-auto shrink-0 text-[length:var(--fs-xs)] font-normal text-[var(--text-secondary)]">
              {t('settings.c.schedule.latest')}{' '}{RUN_STATUS_LABELS[latestRun.status]}
            </span>
          ) : null}
        </button>
        <CollapsibleSection id={runListId} open={runsExpanded}>
          {overview.runs.length === 0 ? (
            <p className="m-0 px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.c.schedule.noRunRecordsYet')}</p>
          ) : (
            <ul className="m-0 list-none divide-y divide-[var(--border-hairline)] p-0">
              {overview.runs.map((run) => {
                const sessionId = run.sessionId;
                return (
                  <li key={run.id} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                        <span className="min-w-0 font-medium text-[var(--text-primary)]">{run.taskName}</span>
                        <span>{run.trigger === 'manual' ? t('settings.c.schedule.manual') : t('settings.c.schedule.scheduled')}</span>
                        <span>{RUN_STATUS_LABELS[run.status]}</span>
                        <span className="text-[var(--text-muted)]">{formatRelativeTime(run.startedAt)}</span>
                      </div>
                      {run.summary ? (
                        <div className="break-words text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{run.summary}</div>
                      ) : null}
                      {run.error ? (
                        <div className="select-text break-words text-[length:var(--fs-xs)] text-[var(--status-danger)]">{run.error}</div>
                      ) : null}
                    </div>
                    {sessionId && onOpenSession ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                        onClick={() => void onOpenSession(sessionId)}
                      >
                        {t('settings.c.schedule.openResultSession')}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </CollapsibleSection>
      </div>
          </>
        }
        renderDetail={(id) => {
          const task = overview.tasks.find((item) => item.id === id);
          if (!task) return null;
          return (
            <div className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="m-0 min-w-0 truncate text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
                  {task.name}
                </h3>
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
                  disabled={saving || busyTaskIds.has(task.id)}
                  onClick={() => handleOpenEdit(task)}
                >
                  {t('settings.c.schedule.editScheduledTask')}
                </Button>
              </div>
              <p className="m-0 whitespace-pre-wrap break-words text-[length:var(--fs-sm)] leading-6 text-[var(--text-secondary)]">
                {task.prompt}
              </p>
              <dl className="m-0 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[length:var(--fs-xs)]">
                <dt className="text-[var(--text-muted)]">{t('settings.c.schedule.schedule')}</dt>
                <dd className="m-0 text-[var(--text-primary)]">{describeScheduleSummary(task.schedule)}</dd>
                <dt className="text-[var(--text-muted)]">{t('settings.c.schedule.permissionMode')}</dt>
                <dd className="m-0 text-[var(--text-primary)]">{PERMISSION_LABELS[task.permissionMode]}</dd>
                <dt className="text-[var(--text-muted)]">{t('settings.c.schedule.workspacePathOptional')}</dt>
                <dd className="m-0 break-all font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                  {task.workspaceRoot || t('settings.c.schedule.defaultWorkspace')}
                </dd>
                <dt className="text-[var(--text-muted)]">{t('settings.c.schedule.recentRunCount', { count: runCounts.get(task.id) ?? 0 })}</dt>
                <dd className="m-0 text-[var(--text-primary)]">
                  {task.lastRunAt ? formatRelativeTime(task.lastRunAt) : t('settings.c.schedule.noRunRecordsYet')}
                </dd>
              </dl>
              {task.lastError ? (
                <div className="select-text break-words text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                  {t('settings.c.schedule.latestError')}{task.lastError}
                </div>
              ) : null}
            </div>
          );
        }}
      />


      <ModalDialog
        open={pendingDeleteTask !== null}
        getReturnFocus={() => deleteOpenerRef.current?.isConnected ? deleteOpenerRef.current : createButtonRef.current}
        onOpenChange={(open) => {
          if (!open && pendingDeleteTask && !busyTasksRef.current.has(pendingDeleteTask.id)) {
            setPendingDeleteTask(null);
          }
        }}
        title={pendingDeleteTask ? t('settings.c.schedule.deleteScheduledTask2', { name: pendingDeleteTask.name }) : t('settings.c.schedule.deleteScheduledTask3')}
        description={t('settings.c.schedule.thisStopsTheScheduleAndPermanently')}
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={Boolean(pendingDeleteTask && busyTaskIds.has(pendingDeleteTask.id))}
              onClick={() => setPendingDeleteTask(null)}
            >
              {t('settings.c.schedule.cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={Boolean(pendingDeleteTask && busyTaskIds.has(pendingDeleteTask.id))}
              onClick={() => {
                if (!pendingDeleteTask) return;
                void handleDelete(pendingDeleteTask);
              }}
            >
              {t('settings.c.schedule.confirmDeletion')}
            </Button>
          </>
        }
      >
        {pendingDeleteTask ? (
          <div className="space-y-2 text-[length:var(--fs-sm)] text-[var(--text-secondary)] leading-relaxed">
            <p className="m-0">
              {t('settings.c.schedule.schedule')}
              <span className="font-medium text-[var(--text-primary)]">
                {describeScheduleSummary(pendingDeleteTask.schedule)}
              </span>
            </p>
            {pendingDeleteTask.lastStatus === 'running' ? (
              <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.schedule.theCurrentRunWillContinueFuture')}
              </p>
            ) : null}
            <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.c.schedule.sessionsCreatedByPastRunsWill')}
            </p>
          </div>
        ) : null}
      </ModalDialog>
    </section>
  );
};
