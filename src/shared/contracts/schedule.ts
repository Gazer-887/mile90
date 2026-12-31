/**
 * 轻量个人定时任务契约（Plan 18 · #4，原子 JSON 文件落盘，不改动 SQLite v21）。
 */
import type { PermissionMode } from './session.js';

/** 轻量个人定时任务 v1（Plan 18 · #4，采用原子 JSON 文件落盘，不改动 SQLite v21）。 */
export const PERSONAL_SCHEDULE_KINDS = ['interval', 'daily', 'weekly', 'cron'] as const;
export type PersonalScheduleKind = (typeof PERSONAL_SCHEDULE_KINDS)[number];

export interface PersonalScheduleSpec {
  kind: PersonalScheduleKind;
  intervalMinutes?: number;
  timeOfDay?: string;
  daysOfWeek?: number[];
  cronExpr?: string;
}

export interface PersonalScheduleTask {
  id: string;
  name: string;
  enabled: boolean;
  projectId: string | null;
  workspaceRoot: string | null;
  prompt: string;
  providerId: string | null;
  modelId: string | null;
  permissionMode: PermissionMode;
  schedule: PersonalScheduleSpec;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: 'idle' | PersonalScheduleRun['status'];
  lastSessionId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalScheduleRun {
  id: string;
  taskId: string;
  taskName: string;
  sessionId: string | null;
  trigger: 'schedule' | 'manual';
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
}

export interface SavePersonalScheduleInput {
  id?: string;
  name: string;
  enabled?: boolean;
  projectId?: string | null;
  workspaceRoot?: string | null;
  prompt: string;
  providerId?: string | null;
  modelId?: string | null;
  permissionMode: PermissionMode;
  schedule: PersonalScheduleSpec;
}

export interface PersonalScheduleOverview {
  keepAwakeActive?: boolean;
  tasks: PersonalScheduleTask[];
  runs: PersonalScheduleRun[];
}
