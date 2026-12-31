import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HOST_APP_SETTINGS,
  type AppSettings,
  type DataDirMigrationPreview,
  type DataDirMigrationResult,
  type DesktopAppInfo,
  type ProjectSessionCounts,
} from '../../src/shared/desktop.js';
import { getLocale, setActiveLocale, translate } from '../../src/shared/i18n/index.js';
import { UsageStatsPane, buildHeatmapGrid, formatCompactCnTokens, formatDurationCn } from '../../src/renderer/src/components/settings/UsageStatsPane';
import type { Project, Session } from '../../src/shared/contracts.js';
import {
  DataDirMigrationCard,
  SettingsOverlay,
  executeDataDirMigration,
  runDataDirMigrationPreview,
} from '../../src/renderer/src/components/settings/SettingsOverlay';
import {
  ProjectManagerPane,
  addProjectFromDirectoryPicker,
  deriveProjectNameFromPath,
  filterProjects,
  removeProjectEntry,
  renameProjectEntry,
  switchActiveProject,
} from '../../src/renderer/src/components/settings/ProjectManagerPane';
import {
  ArchiveManagerPane,
  emptyDeletedSessions,
  filterArchiveSessions,
  permanentlyDeleteSessionEntry,
  restoreDeletedSessionEntry,
  softDeleteSessionEntry,
  unarchiveSessionEntry,
} from '../../src/renderer/src/components/settings/ArchiveManagerPane';

function makeAppSettings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_HOST_APP_SETTINGS,
    updatedAt: null,
    ...patch,
  } as AppSettings;
}

function makeAppInfo(patch: Partial<DesktopAppInfo> = {}): DesktopAppInfo {
  return {
    name: 'jiushililu',
    version: '0.1.0',
    isTestMode: true,
    dataDir: 'D:/AppData/jiushililu',
    dataDirSource: 'platform-default',
    defaultWorkspace: 'D:/Workspace',
    defaultWorkspaceDir: 'D:/Workspace',
    shells: [],
    versions: { app: '0.1.0', electron: '44.9.3', node: '22.12.0', chrome: null, v8: '12.0' },
    commandAvailability: {
      available: true,
      isolated: false,
      reason: '命令以当前登录用户权限执行，请对高风险命令保持确认',
      capabilities: {
        processTreeTermination: true,
        blocksCrossDriveFs: false,
        blocksNetwork: false,
      },
    },
    credentialBoundaryNote: '桌面端凭证使用系统级加密存储',
    ...patch,
  };
}

function makeProject(patch: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'AlphaRepo',
    rootPath: 'D:/Repos/AlphaRepo',
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
    ...patch,
  };
}

function makeSession(patch: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    projectId: 'proj-1',
    title: '重构路由模块',
    workspaceRoot: 'D:/Repos/AlphaRepo',
    status: 'idle',
    permissionMode: 'full',
    activeTurnId: null,
    draftText: '',
    draftUpdatedAt: null,
    kind: 'main',
    parentSessionId: null,
    providerId: null,
    modelId: null,
    workMode: 'chat',
    archivedAt: null,
    pinnedAt: null,
    starredAt: null,
    sectionId: null,
    deletedAt: null,
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
    ...patch,
  };
}

function installWindowStub(bridgePatch: Record<string, unknown> = {}) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    jiushililu: {
      listAvailableShells: async () => ['powershell'],
      updaterGetStatus: async () => ({
        state: 'unconfigured',
        currentVersion: '0.1.0',
        availableVersion: null,
        releaseNotes: null,
        downloadProgress: null,
        installerPath: null,
        sha256: null,
        feedUrl: null,
        lastCheckedAt: null,
        message: '尚未配置上游发布源',
      }),
      onUpdaterStatus: () => () => {},
      ...bridgePatch,
    },
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  };
}

function renderHtml(element: React.ReactElement): string {
  return renderToString(element).replace(/<!--\s*-->/g, '');
}

let restoreWindow: (() => void) | null = null;
afterEach(() => {
  restoreWindow?.();
  restoreWindow = null;
});

describe('Slice 2 · DATA-HUB 设置与管理面板', () => {
  it('设置导航渲染完整 4 格「模型用量」，且保留数据页门禁文案', () => {
    restoreWindow = installWindowStub();

    const renderData = (isTestMode: boolean) => renderHtml(
      <SettingsOverlay
        open={true}
        initialSection="data"
        settings={makeAppSettings()}
        onUpdateSettings={async () => true}
        providers={[]}
        modelMetadata={[]}
        appInfo={makeAppInfo({ isTestMode })}
        onRefreshProviders={async () => {}}
        onRefreshModels={async () => {}}
        onClose={() => {}}
      />,
    );
    const html = renderData(false);

    expect(renderData(true)).toContain('数据目录来源');
    expect(html).toContain('模型用量');
    expect(html).toContain('数据与目录');
    expect(html).toContain('模型用量');
    expect(html).toContain('项目管理');
    expect(html).toContain('归档管理');
    expect(html).toContain('数据存储路径');
    expect(html).toContain('检查并迁移');
    expect(html).toContain('桌面端凭证使用系统级加密存储');
    expect(html).toContain('命令以当前登录用户的权限运行');
    expect(html).not.toContain('数据目录来源');
    expect(html).not.toContain('标准桌面模式');
  });

  it('ProjectManagerPane：渲染列表/计数/徽章/行内重命名，并覆盖添加/切换/重命名/移除逻辑', async () => {
    const projects: Project[] = [
      makeProject({ id: 'proj-1', name: 'AlphaRepo', rootPath: 'D:/Repos/AlphaRepo' }),
      makeProject({ id: 'proj-2', name: 'BetaApp', rootPath: 'D:/Repos/BetaApp' }),
    ];
    const counts: ProjectSessionCounts[] = [
      {
        projectId: 'proj-1',
        activeCount: 4,
        archivedCount: 2,
        deletedCount: 1,
        lastActivityAt: '2026-11-24T10:00:00.000Z',
      },
    ];

    const listHtml = renderHtml(
      <ProjectManagerPane
        activeProjectId="proj-1"
        initialProjects={projects}
        initialCounts={counts}
      />,
    );
    expect(listHtml).toContain('AlphaRepo');
    expect(listHtml).toContain('D:/Repos/AlphaRepo');
    expect(listHtml).toContain('当前项目');
    expect(listHtml).toContain('活跃 4 / 归档 2 / 回收站 1');
    expect(listHtml).toContain('打开目录');
    expect(listHtml).toContain('移除');

    const renameHtml = renderHtml(
      <ProjectManagerPane
        activeProjectId="proj-1"
        initialProjects={projects}
        initialCounts={counts}
        initialRenamingProjectId="proj-2"
      />,
    );
    expect(renameHtml).toContain('aria-label="新项目名称"');
    expect(renameHtml).toContain('保存');

    expect(filterProjects(projects, 'beta')).toHaveLength(1);
    expect(deriveProjectNameFromPath('D:/Workspace/my-app/')).toBe('my-app');

    const onProjectsChanged = vi.fn();
    const onSelectProject = vi.fn();
    const createdProject = makeProject({ id: 'proj-3', name: 'NewRepo', rootPath: 'D:/Repos/NewRepo' });
    const mockBridge = {
      pickDirectory: vi.fn().mockResolvedValue({ canceled: false, path: 'D:/Repos/NewRepo' }),
      createProject: vi.fn().mockResolvedValue(createdProject),
      selectProject: vi.fn().mockResolvedValue({ activeProject: createdProject }),
      renameProject: vi.fn().mockResolvedValue({ ...createdProject, name: 'RenamedRepo' }),
      removeProject: vi.fn().mockResolvedValue({ removed: true }),
    };

    const added = await addProjectFromDirectoryPicker(mockBridge, onProjectsChanged);
    expect(added.canceled).toBe(false);
    expect(mockBridge.createProject).toHaveBeenCalledWith({
      name: 'NewRepo',
      rootPath: 'D:/Repos/NewRepo',
    });

    await switchActiveProject(mockBridge, 'proj-3', onSelectProject, onProjectsChanged);
    expect(mockBridge.selectProject).toHaveBeenCalledWith('proj-3');
    expect(onSelectProject).toHaveBeenCalledWith('proj-3');

    await renameProjectEntry(mockBridge, 'proj-3', 'RenamedRepo', onProjectsChanged);
    expect(mockBridge.renameProject).toHaveBeenCalledWith({
      projectId: 'proj-3',
      name: 'RenamedRepo',
    });

    await removeProjectEntry(mockBridge, 'proj-3', onProjectsChanged);
    expect(mockBridge.removeProject).toHaveBeenCalledWith({ projectId: 'proj-3' });
    expect(onProjectsChanged).toHaveBeenCalledTimes(4);

    const paneSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/ProjectManagerPane.tsx'),
      'utf8',
    );
    expect(paneSource).toContain("description={t('settings.a.projects.removeDescription')}");
    expect(translate('zh-CN', 'settings.a.projects.removeDescription')).toContain('磁盘上的文件与会话都会保留');
    expect(paneSource).toContain('revealProjectFolder');
  });

  it('ArchiveManagerPane：渲染双页签与项目筛选，并覆盖取消归档/恢复会话/永久删除二次确认/清空回收站', async () => {
    const projects = [makeProject({ id: 'proj-1', name: 'AlphaRepo' })];
    const archived = [
      makeSession({
        id: 'sess-arch-1',
        title: '历史架构评审',
        projectId: 'proj-1',
        archivedAt: '2026-11-23T08:00:00.000Z',
      }),
    ];
    const deleted = [
      makeSession({
        id: 'sess-del-1',
        title: '临时草稿会话',
        projectId: null,
        deletedAt: '2026-11-24T06:00:00.000Z',
      }),
    ];

    const archivedHtml = renderHtml(
      <ArchiveManagerPane
        projects={projects}
        initialTab="archived"
        initialArchivedSessions={archived}
        initialDeletedSessions={deleted}
        onOpenSession={() => {}}
      />,
    );
    expect(archivedHtml).toContain('已归档会话 (1)');
    expect(archivedHtml).toContain('回收站（已删除） (1)');
    expect(archivedHtml).toContain('历史架构评审');
    expect(archivedHtml).toContain('AlphaRepo');
    expect(archivedHtml).toContain('取消归档');
    expect(archivedHtml).toContain('移入回收站');

    const deletedHtml = renderHtml(
      <ArchiveManagerPane
        projects={projects}
        initialTab="deleted"
        initialArchivedSessions={archived}
        initialDeletedSessions={deleted}
      />,
    );
    expect(deletedHtml).toContain('临时草稿会话');
    expect(deletedHtml).toContain('全局 / 未归属');
    expect(deletedHtml).toContain('恢复会话');
    expect(deletedHtml).toContain('永久删除');
    expect(deletedHtml).toContain('清空回收站');

    expect(filterArchiveSessions(archived, '架构', 'proj-1')).toHaveLength(1);
    expect(filterArchiveSessions(archived, '', 'proj-other')).toHaveLength(0);

    const onSessionsChanged = vi.fn();
    const mockBridge = {
      setSessionArchived: vi.fn().mockResolvedValue({ ...archived[0], archivedAt: null }),
      deleteSession: vi.fn().mockResolvedValue({ deleted: true, permanent: true }),
      batchPurgeSessions: vi.fn().mockResolvedValue({
        updatedIds: ['sess-del-1'], skippedRunningIds: [], skippedMissingIds: [], failedIds: [],
      }),
      restoreSession: vi.fn().mockResolvedValue({ ...deleted[0], deletedAt: null }),
    };

    await unarchiveSessionEntry(mockBridge, 'sess-arch-1', onSessionsChanged);
    expect(mockBridge.setSessionArchived).toHaveBeenCalledWith({
      sessionId: 'sess-arch-1',
      archived: false,
    });

    await softDeleteSessionEntry(mockBridge, 'sess-arch-1', onSessionsChanged);
    expect(mockBridge.deleteSession).toHaveBeenCalledWith({
      sessionId: 'sess-arch-1',
      permanent: false,
    });

    await restoreDeletedSessionEntry(mockBridge, 'sess-del-1', onSessionsChanged);
    expect(mockBridge.restoreSession).toHaveBeenCalledWith({ sessionId: 'sess-del-1' });

    await permanentlyDeleteSessionEntry(mockBridge, 'sess-del-1', onSessionsChanged);
    expect(mockBridge.deleteSession).toHaveBeenCalledWith({
      sessionId: 'sess-del-1',
      permanent: true,
    });

    const emptied = await emptyDeletedSessions(mockBridge, deleted, onSessionsChanged);
    expect(emptied).toBe(1);
    expect(mockBridge.batchPurgeSessions).toHaveBeenCalledWith({ sessionIds: ['sess-del-1'] });
    expect(onSessionsChanged).toHaveBeenCalledTimes(5);

    const archiveSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/ArchiveManagerPane.tsx'),
      'utf8',
    );
    expect(archiveSource).toContain("t('settings.a.archive.deleteConfirm')");
    expect(archiveSource).toContain("t('settings.a.archive.emptyTrashConfirm')");
    expect(translate('zh-CN', 'settings.a.archive.deleteConfirm')).toBe('确认永久删除');
    expect(translate('zh-CN', 'settings.a.archive.emptyTrashConfirm')).toBe('确认清空回收站');
  });

  it('数据与目录迁移：预检、阻塞提示、迁移成功摘要与立即重启生效', async () => {
    const previewData: DataDirMigrationPreview = {
      currentDataDir: 'D:/AppData/jiushililu',
      currentSource: 'platform-default',
      targetDataDir: 'C:/mock-data/Mile90Data',
      localConfigPath: 'C:/Users/Test/.jiushililu/config.json',
      canMigrate: true,
      blockedReasons: [],
      warnings: ['目标目录已存在 2 个文件'],
      activeTaskCount: 0,
      fileCount: 42,
      totalBytes: 2_048_576,
    };
    const migrationResult: DataDirMigrationResult = {
      migrated: true,
      previousDataDir: 'D:/AppData/jiushililu',
      targetDataDir: 'C:/mock-data/Mile90Data',
      localConfigPath: 'C:/Users/Test/.jiushililu/config.json',
      copiedFileCount: 42,
      copiedBytes: 2_048_576,
      dbSha256: 'abc123def456',
      dbVerified: true,
      needsRestart: true,
      warnings: [],
      message: 'ok',
    };

    const previewMock = vi.fn().mockResolvedValue(previewData);
    const migrateMock = vi.fn().mockResolvedValue(migrationResult);
    restoreWindow = installWindowStub({
      previewDataDirMigration: previewMock,
      migrateDataDir: migrateMock,
    });

    const preview = await runDataDirMigrationPreview('C:/mock-data/Mile90Data');
    expect(preview.fileCount).toBe(42);
    expect(previewMock).toHaveBeenCalledWith({ targetDir: 'C:/mock-data/Mile90Data' });

    const res = await executeDataDirMigration('C:/mock-data/Mile90Data');
    expect(res.dbVerified).toBe(true);
    expect(migrateMock).toHaveBeenCalledWith({ targetDir: 'C:/mock-data/Mile90Data' });

    const successHtml = renderHtml(
      <DataDirMigrationCard
        appInfo={makeAppInfo()}
        initialTargetDir="C:/mock-data/Mile90Data"
        initialResult={migrationResult}
      />,
    );
    expect(successHtml).toContain('数据目录迁移已完成');
    expect(successHtml).toContain('数据库校验通过');
    expect(successHtml).toContain('已复制 42 个文件');
    expect(successHtml).toContain('原目录已保留作备份');
    expect(successHtml).toContain('立即重启生效');

    const overlaySource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/sections/DataSettingsPane.tsx'),
      'utf8',
    );
    expect(overlaySource).toContain('<DataDirMigrationCard appInfo={appInfo} newSessionDraft={newSessionDraft} />');
    const cardSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/settings/sections/DataDirMigrationCard.tsx'),
      'utf8',
    );
    expect(cardSource).toContain('preview.blockedReasons');
    expect(cardSource).toContain('!preview?.canMigrate || migrating');
    expect(cardSource).toContain('relaunchApp');
  });

  it('模型用量按当前语言渲染，并保持热力图日期位置稳定', () => {
    const originalLocale = getLocale();
    try {
      setActiveLocale('zh-CN');
      const chinese = renderHtml(<UsageStatsPane initialUnsupported />);
      expect(chinese).toContain('统计不可用');
      const before = buildHeatmapGrid([], 'daily', '2026-11-24');
      expect(before.monthLabels.some(({ label }) => label === '11月')).toBe(true);
      expect(formatCompactCnTokens(125_000)).toBe('12.5 万');
      expect(formatDurationCn(45 * 60_000)).toBe('45 分钟');

      setActiveLocale('en-US');
      const english = renderHtml(<UsageStatsPane initialUnsupported />);
      expect(english).toContain('Statistics unavailable');
      expect(english).not.toContain('统计不可用');
      const after = buildHeatmapGrid([], 'daily', '2026-11-24');
      expect(after.monthLabels.some(({ label }) => label === 'Nov')).toBe(true);
      expect(after.monthLabels.map(({ weekIndex }) => weekIndex)).toEqual(before.monthLabels.map(({ weekIndex }) => weekIndex));
      expect(after.cells).toEqual(before.cells);
      expect(formatCompactCnTokens(125_000)).toBe('125K');
      expect(formatDurationCn((12 * 60 + 34) * 60_000)).toBe('12h 34m');
    } finally {
      setActiveLocale(originalLocale);
    }
  });
});
