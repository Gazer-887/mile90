import { t } from '@shared/i18n/index.js';
import type { PersonalScheduleSpec, PersonalScheduleTask } from '@shared/contracts';

export type ScheduleStatusFilter = 'all' | 'inProgress' | 'completed' | 'failed';

export const SCHEDULE_STATUS_FILTERS: readonly ScheduleStatusFilter[] = [
  'all',
  'inProgress',
  'completed',
  'failed',
];

export function resolveScheduleLifecycle(
  task: Pick<PersonalScheduleTask, 'enabled' | 'lastStatus'>,
): Exclude<ScheduleStatusFilter, 'all'> {
  if (task.lastStatus === 'failed') return 'failed';
  // 当前只有单次执行状态。首次运行前暂停和成功后继续排程的任务都还可继续。
  if (!task.enabled && task.lastStatus === 'completed') return 'completed';
  return 'inProgress';
}

export function filterScheduleTasks<T extends Pick<PersonalScheduleTask, 'enabled' | 'lastStatus'>>(
  tasks: readonly T[],
  filter: ScheduleStatusFilter,
): T[] {
  if (filter === 'all') return [...tasks];
  return tasks.filter((task) => resolveScheduleLifecycle(task) === filter);
}

/** 卡片频次摘要：运行中/已暂停的任务仍展示原计划，但由状态标签承担语义。 */
export function describeScheduleSummary(spec: PersonalScheduleSpec): string {
  switch (spec.kind) {
    case 'interval':
      return t('settings.c.schedule.everyMin', { minutes: spec.intervalMinutes ?? 60 });
    case 'daily':
      return t('settings.c.schedule.dailyAt', { time: spec.timeOfDay ?? '09:00' });
    case 'weekly': {
      const days = (spec.daysOfWeek ?? [1]).map((d) => WEEKDAY_SHORT_LABELS()[d] ?? t('settings.c.schedule.weekday', { day: d })).join(t('settings.c.schedule.weekdaySeparator'));
      return t('settings.c.schedule.weeklyOnAt', { days: days || t('settings.c.schedule.mon'), time: spec.timeOfDay ?? '09:00' });
    }
    case 'cron':
      return `Cron: ${spec.cronExpr ?? '0 9 * * *'}`;
  }
}

const WEEKDAY_SHORT_LABELS = () => [t('settings.c.schedule.sun'), t('settings.c.schedule.mon'), t('settings.c.schedule.tue'), t('settings.c.schedule.wed'), t('settings.c.schedule.thu'), t('settings.c.schedule.fri'), t('settings.c.schedule.sat')] as const;

export interface ScheduleTemplate {
  id: string;
  title: string;
  description: string;
  prompt: string;
  schedule: PersonalScheduleSpec;
  /** 图标在组件层映射，避免数据文件依赖渲染层。 */
  icon: 'news' | 'build' | 'report' | 'cleanup';
}

/** 内置模板用于一键预填表单；只提供起点，提交前仍需用户确认名称、工作区与权限。 */
export const SCHEDULE_TEMPLATES: readonly ScheduleTemplate[] = [
  {
    id: 'daily-digest',
    get title() { return t('settings.c.schedule.dailyNewsBrief'); },
    get description() { return t('settings.c.schedule.summarizeNewDevelopmentsInYourAreas'); },
    get prompt() { return t('settings.c.schedule.findRecentDevelopmentsInMyAreas'); },
    schedule: { kind: 'daily', timeOfDay: '09:00' },
    icon: 'news',
  },
  {
    id: 'weekday-build-watch',
    get title() { return t('settings.c.schedule.weekdayBuildCheck'); },
    get description() { return t('settings.c.schedule.checkBuildAndTestResultsEach'); },
    get prompt() { return t('settings.c.schedule.checkTheLatestBuildAndTest'); },
    schedule: { kind: 'weekly', daysOfWeek: [1, 2, 3, 4, 5], timeOfDay: '09:30' },
    icon: 'build',
  },
  {
    id: 'weekly-progress',
    get title() { return t('settings.c.schedule.weeklyProgressSummary'); },
    get description() { return t('settings.c.schedule.summarizeChangesAndOpenTasksBefore'); },
    get prompt() { return t('settings.c.schedule.summarizeMajorWorkspaceChangesCompletedChecks'); },
    schedule: { kind: 'weekly', daysOfWeek: [5], timeOfDay: '17:30' },
    icon: 'report',
  },
  {
    id: 'hourly-tidy',
    get title() { return t('settings.c.schedule.temporaryFileReview'); },
    get description() { return t('settings.c.schedule.checkTemporaryFoldersEveryHourAnd'); },
    get prompt() { return t('settings.c.schedule.checkTheWorkspaceForTemporaryFiles'); },
    schedule: { kind: 'interval', intervalMinutes: 60 },
    icon: 'cleanup',
  },
];
