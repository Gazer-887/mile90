import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import { notFound, unsupported, validationError } from '../../core/errors.js';
import type { StoragePort } from '../../core/ports.js';
import type { SessionService } from '../../core/session-service.js';
import type { ProjectSessionCounts } from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  createProjectInputSchema,
  removeProjectInputSchema,
  renameProjectInputSchema,
  revealProjectFolderInputSchema,
  selectProjectInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

export interface DesktopProjectActions {
  /** 在系统文件资源管理器中定位目标路径（Electron shell.showItemInFolder）。 */
  revealInFolder?: (absPath: string) => Promise<void> | void;
  getProjectSessionCounts?(): Promise<ProjectSessionCounts[]> | ProjectSessionCounts[];
}

type ProjectQueryService = Pick<SessionService, 'listProjects' | 'createProject' | 'selectProject' | 'getActiveProject'> & {
  storage: Pick<StoragePort, 'getProject'>;
};
type ProjectUpdateService = Pick<SessionService, 'renameProject' | 'removeProject'>;

export function registerProjectHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: ProjectQueryService,
  hostActions: DesktopProjectActions,
): void {
  registerHandler(IPC_CHANNELS.PROJECT_LIST, () => service.listProjects());
  registerHandler(IPC_CHANNELS.PROJECT_CREATE, (_wc, raw) => {
    const input = parseWithSchema(createProjectInputSchema, raw);
    return service.createProject(input);
  });
  registerHandler(IPC_CHANNELS.PROJECT_SELECT, (_wc, raw) => {
    const input = parseWithSchema(selectProjectInputSchema, raw);
    return service.selectProject(input.projectId);
  });
  registerHandler(IPC_CHANNELS.PROJECT_GET_ACTIVE, () =>
    service.getActiveProject(),
  );
  registerHandler(IPC_CHANNELS.PROJECT_GET_COUNTS, () => {
    if (!hostActions.getProjectSessionCounts) {
      throw unsupported(t('errors.desktop.projectCount'));
    }
    return hostActions.getProjectSessionCounts();
  });
  registerHandler(IPC_CHANNELS.PROJECT_REVEAL_FOLDER, async (_wc, raw) => {
    if (!hostActions.revealInFolder) {
      throw unsupported(t('errors.desktop.projectReveal'));
    }
    const input = parseWithSchema(revealProjectFolderInputSchema, raw);
    const project = service.storage.getProject(input.projectId);
    if (!project) {
      throw notFound('Project', input.projectId);
    }
    if (!fs.existsSync(project.rootPath)) {
      throw validationError(t('errors.desktop.projectDirectoryMissing', { path: project.rootPath }));
    }
    await hostActions.revealInFolder(project.rootPath);
  });
}

export function registerProjectUpdateHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: ProjectUpdateService,
): void {
  registerHandler(IPC_CHANNELS.PROJECT_RENAME, (_wc, raw) => {
    const input = parseWithSchema(renameProjectInputSchema, raw);
    return service.renameProject(input);
  });
  registerHandler(IPC_CHANNELS.PROJECT_REMOVE, (_wc, raw) => {
    const input = parseWithSchema(removeProjectInputSchema, raw);
    return service.removeProject(input);
  });
}
