import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { validationError } from '../../core/errors.js';
import type { DataDirMigrationPreview, DataDirMigrationResult } from '../../shared/desktop.js';
import { assertDataDirWritableForRuntime, getDefaultLocalConfigPath } from '../data-dir.js';
import {
  executeDataDirMigration,
  previewDataDirMigration as previewDataDirMigrationImpl,
} from '../data-dir-migration.js';
import type { HostAppRuntime } from '../app-runtime.js';
import { NEW_SESSION_DRAFT_STATE_KEY } from './runtime-options.js';

const NEW_SESSION_DRAFT_MAX_LENGTH = 200_000;

export function getDefaultWorkspaceDir(
  host: HostAppRuntime,
): string {
  const configured = host.settingsStore.load().defaultWorkspaceDir;
  if (configured && configured.trim()) {
    const resolved = path.resolve(configured.trim());
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch {
      // 目录不可访问时回退到宿主默认工作区
    }
  }
  return host.layout.defaultWorkspaceDir;
}

export function getActiveTaskSummary(
  host: HostAppRuntime,
): {
  activeSessions: number;
  runningSubagents: number;
  activeTeamMembers: number;
  runningBackgroundTasks: number;
  total: number;
} {
  const activeSessions = host.storage
    .listAllSessions()
    .filter((s) => Boolean(s.activeTurnId) || s.status === 'running').length;
  const runningSubagents = host.storage.listRunningSubagentRuns().length;
  let activeTeamMembers = 0;
  for (const team of host.teamService.listTeams(false)) {
    if (team.archivedAt) continue;
    const status = host.teamService.getStatus(team.id);
    activeTeamMembers += status.members.filter((m) => m.state === 'working').length;
  }
  const runningBackgroundTasks = host.backgroundTasks
    .list()
    .filter((t) => t.status === 'running').length;
  return {
    activeSessions,
    runningSubagents,
    activeTeamMembers,
    runningBackgroundTasks,
    total: activeSessions + runningSubagents + activeTeamMembers + runningBackgroundTasks,
  };
}

function getDataDirMigrationContext(
  host: HostAppRuntime,
): {
  localConfigPath: string;
  workspaceRoots: string[];
  activeTaskCount: number;
} {
  const localConfigPath = host.layout.isTestMode
    ? path.join(host.layout.baseDataDir, '.test-local-config.json')
    : getDefaultLocalConfigPath();
  const roots = new Set<string>();
  const defaultWorkspace = host.getDefaultWorkspaceDir();
  if (defaultWorkspace.trim()) {
    roots.add(defaultWorkspace.trim());
  }
  for (const project of host.storage.listProjects()) {
    if (project.rootPath.trim()) {
      roots.add(project.rootPath.trim());
    }
  }
  for (const session of host.storage.listAllSessions()) {
    if (session.workspaceRoot.trim()) {
      roots.add(session.workspaceRoot.trim());
    }
  }
  return {
    localConfigPath,
    workspaceRoots: Array.from(roots),
    activeTaskCount:
      host.getActiveTaskSummary().total + host.personalScheduleService.getActiveRunCount(),
  };
}

export function getNewSessionDraft(
  host: HostAppRuntime,
): string {
  const raw = host.storage.getAppState(NEW_SESSION_DRAFT_STATE_KEY);
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.slice(0, NEW_SESSION_DRAFT_MAX_LENGTH);
}

export function saveNewSessionDraft(
  host: HostAppRuntime,
  isFrozen: boolean,
  text: string,
): { saved: boolean } {
  if (isFrozen) {
    throw validationError(t('errors.hostStage.draftFrozen'));
  }
  assertDataDirWritableForRuntime(host.layout.baseDataDir, t('errors.desktop.draftWrite'));
  const normalized =
    typeof text === 'string' ? text.slice(0, NEW_SESSION_DRAFT_MAX_LENGTH) : '';
  host.storage.setAppState(NEW_SESSION_DRAFT_STATE_KEY, normalized);
  return { saved: true };
}

export function previewDataDirMigration(
  host: HostAppRuntime,
  targetDir: string,
): DataDirMigrationPreview {
  const ctx = getDataDirMigrationContext(host);
  return previewDataDirMigrationImpl({
    layout: host.layout,
    targetDir,
    localConfigPath: ctx.localConfigPath,
    workspaceRoots: ctx.workspaceRoots,
    activeTaskCount: ctx.activeTaskCount,
  });
}

export function migrateDataDir(
  host: HostAppRuntime,
  isFrozen: boolean,
  setFrozen: (frozen: boolean) => void,
  startSchedules: () => void,
  targetDir: string,
  options?: {
    newSessionDraft?: string;
    testFailFinishCommitPendingDelete?: boolean;
  },
): DataDirMigrationResult {
  if (isFrozen) {
    throw validationError(t('errors.runtime.settingsFrozen'));
  }
  assertDataDirWritableForRuntime(
    host.layout.baseDataDir,
    t('errors.desktop.migration'),
    host.layout.source === 'local-config'
      ? {
          localConfigPath: host.layout.localConfigPath,
          expectedLocalConfigIdentity: host.layout.localConfigIdentity,
          requireLocalConfigMatch: true,
        }
      : undefined,
  );
  if (typeof options?.newSessionDraft === 'string') {
    host.storage.setAppState(
      NEW_SESSION_DRAFT_STATE_KEY,
      options.newSessionDraft.slice(0, NEW_SESSION_DRAFT_MAX_LENGTH),
    );
  }
  const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const ctx = getDataDirMigrationContext(host);
  return executeDataDirMigration({
    layout: host.layout,
    targetDir,
    localConfigPath: ctx.localConfigPath,
    workspaceRoots: ctx.workspaceRoots,
    activeTaskCount: ctx.activeTaskCount,
    walCheckpoint: () => host.storage.walCheckpointTruncate(),
    freezeWrites: () => {
      setFrozen(true);
      host.personalScheduleService.freezeWrites();
      const activeScheduleRuns = host.personalScheduleService.getActiveRunCount();
      if (activeScheduleRuns > 0) {
        throw validationError(
          t('errors.hostStage.migrationScheduleRunning', { count: activeScheduleRuns }),
        );
      }
    },
    lockStorageReadOnly: () => {
      setFrozen(true);
      host.storage.setQueryOnly(true);
    },
    unfreezeWrites: () => {
      host.storage.setQueryOnly(false);
      setFrozen(false);
      host.personalScheduleService.unfreezeWrites();
      if (host.kind === 'desktop') {
        startSchedules();
      }
    },
    onLocalConfigSwitched: () => {
      setFrozen(true);
      host.storage.setQueryOnly(true);
    },
    onMigrationCommitted: () => {
      setFrozen(true);
      host.storage.setQueryOnly(true);
    },
    testFailFinishCommitPendingDelete: isTestEnv
      ? options?.testFailFinishCommitPendingDelete
      : undefined,
  });
}
