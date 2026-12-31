import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { unsupported, validationError } from '../../core/errors.js';
import { computeContentSha256, evaluatePath, safeWriteFileWithHandle, type PathEvaluation, type PathPolicyConfig } from '../../core/security/index.js';
import { detectImageMime } from '../../core/attachments.js';
import { MARKDOWN_IMAGE_EXTENSIONS } from '../../shared/contracts/workbench.js';
import type { WorkbenchContext } from './workbench-context.js';
import type { StoragePort } from '../../core/ports.js';
import { recordAppliedManualFileChange } from '../../core/tools/workbench-fs.js';
import type { SessionService } from '../../core/session-service.js';
import {
  remapWorkbenchFilePath,
  type WorkbenchFileRename,
  type WorkbenchLayoutSnapshot,
  type WorkbenchWindowInfo,
} from '../../shared/workbench-window.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  workbenchCreateDirInputSchema,
  workbenchCreateFileInputSchema,
  workbenchDiffInputSchema,
  workbenchImportCancelInputSchema,
  workbenchImportPathsInputSchema,
  workbenchReadFileInputSchema,
  workbenchReadTreeInputSchema,
  workbenchRenamePathInputSchema,
  workbenchRestoreChangeInputSchema,
  workbenchStartDragInputSchema,
  workbenchTargetPathInputSchema,
  workbenchWriteFileInputSchema,
  workbenchPasteMarkdownImageInputSchema,
} from '../ipc-schemas.js';
import {
  MAX_WORKBENCH_DRAG_BYTES,
  WorkbenchDragStager,
} from '../workbench-drag-stage.js';
import { importExternalPaths } from '../workbench-import.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

/** 按规范路径比较工作区归属，工作区自身也算在内。 */
export function isPathInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = normalize(targetPath);
  const root = normalize(workspaceRoot);
  if (target === root) return true;
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(rootWithSep);
}

/** 改名不能搬走已进入保存端口、尚未完成写入的文件。 */
export class WorkbenchSaveGuard {
  private readonly inflight = new Set<{ path: string }>();

  begin(canonicalPath: string): () => void {
    const save = { path: canonicalPath };
    this.inflight.add(save);
    return () => { this.inflight.delete(save); };
  }

  findConflict(rename: WorkbenchFileRename): string | null {
    const reverse = { ...rename, fromPath: rename.toPath, toPath: rename.fromPath };
    for (const save of this.inflight) {
      if (remapWorkbenchFilePath(save.path, rename) || remapWorkbenchFilePath(save.path, reverse)) {
        return save.path;
      }
    }
    return null;
  }
}

export function registerWorkbenchFileHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  service: Pick<SessionService, 'getWorkbenchPort' | 'recordManualFileChange'> & {
    storage?: Pick<StoragePort, 'getFileSnapshot'>;
  },
  evaluateWorkspaceTarget: WorkbenchContext['evaluateWorkspaceTarget'],
  saveGuard: WorkbenchSaveGuard,
  assertReadyForSession?: (sessionId: string) => void,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_READ_FILE, (_wc, raw) => {
    const input = parseWithSchema(workbenchReadFileInputSchema, raw);
    return service.getWorkbenchPort().readFile(input);
  });
  registerHandler(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, (_wc, raw) => {
    const input = parseWithSchema(workbenchReadFileInputSchema, raw);
    return service.getWorkbenchPort().readFileRaw(input);
  });
  registerHandler(IPC_CHANNELS.WORKBENCH_PASTE_MARKDOWN_IMAGE, async (_wc, raw) => {
    const input = parseWithSchema(workbenchPasteMarkdownImageInputSchema, raw);
    assertReadyForSession?.(input.sessionId);
    const invalid = () => validationError(t('errors.host.markdownImageInvalid'));
    if (!/\.(?:md|markdown)$/i.test(input.markdownPath) ||
        /^[\\/]|:/.test(input.markdownPath) ||
        input.markdownPath.split(/[\\/]/).includes('..')) throw invalid();
    const bytes = Buffer.from(input.bytes);
    const mime = detectImageMime(bytes);
    // Node 的 ascii 解码会清掉高位，文件签名需要逐字节匹配。
    if (mime !== input.mimeType ||
        (mime === 'image/gif' && !/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) ||
        (mime === 'image/webp' &&
          (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP'))) throw invalid();

    const source = evaluateWorkspaceTarget(input.sessionId, input.markdownPath, { mustExist: true, writable: true });
    if (!source.ev.targetStat?.isFile || source.session.permissionMode === 'readOnly') throw invalid();
    const parent = path.dirname(source.canonicalPath);
    const hash = computeContentSha256(bytes).slice(0, 8);
    const filename = `${Date.now()}-${hash}-${randomBytes(4).toString('hex')}.${MARKDOWN_IMAGE_EXTENSIONS[mime]}`;
    const relative = `.assets/${filename}`;
    const fullPath = path.join(parent, relative);
    const target = evaluateWorkspaceTarget(input.sessionId, fullPath, { mustExist: false, writable: true });
    if (target.ev.isCrossWorkspace || path.relative(fullPath, target.canonicalPath) !== '') throw invalid();
    const releaseSource = saveGuard.begin(source.canonicalPath);
    const releaseTarget = saveGuard.begin(target.canonicalPath);
    try {
      await safeWriteFileWithHandle(target.ev, bytes, {
        expectedBeforeHash: null,
        allowCreateDirsInsideWorkspace: true,
      });
      return relative;
    } finally {
      releaseTarget();
      releaseSource();
    }
  });
  registerHandler(IPC_CHANNELS.WORKBENCH_WRITE_FILE, async (_wc, raw) => {
    const input = parseWithSchema(workbenchWriteFileInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.path, {
      mustExist: false,
      writable: true,
    });
    const release = saveGuard.begin(target.canonicalPath);
    try {
      const change = await service.getWorkbenchPort().writeFile(input);
      return recordAppliedManualFileChange(service, change);
    } finally {
      release();
    }
  });
  registerHandler(IPC_CHANNELS.WORKBENCH_READ_TREE, (_wc, raw) => {
    const input = parseWithSchema(workbenchReadTreeInputSchema, raw);
    return service.getWorkbenchPort().readTree(input);
  });
  registerHandler(IPC_CHANNELS.WORKBENCH_GET_DIFF, (_wc, raw) => {
    const input = parseWithSchema(workbenchDiffInputSchema, raw);
    return service.getWorkbenchPort().getDiff(input);
  });
  registerHandler(IPC_CHANNELS.WORKBENCH_RESTORE_CHANGE, async (_wc, raw) => {
    const input = parseWithSchema(workbenchRestoreChangeInputSchema, raw);
    const port = service.getWorkbenchPort();
    if (!port.restoreFileChange) {
      throw unsupported(t('errors.host.snapshotUnavailable'));
    }
    return port.restoreFileChange(input);
  });
}

export function registerWorkbenchEntryHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: boolean; forbidWorkspaceRoot?: boolean; writable: true },
  ) => { canonicalPath: string; ev: Pick<PathEvaluation, 'exists' | 'targetStat'> },
  hostActions: {
    trashPath?: (absPath: string) => Promise<void> | void;
    onWorkbenchFileRenamed?: (rename: WorkbenchFileRename) => void;
  },
  saveGuard: WorkbenchSaveGuard,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_CREATE_FILE, (_wc, raw) => {
    const input = parseWithSchema(workbenchCreateFileInputSchema, raw);
    const parent = evaluateWorkspaceTarget(input.sessionId, input.dirPath, {
      mustExist: true,
      writable: true,
    });
    if (!parent.ev.targetStat?.isDirectory) {
      throw validationError(t('errors.host.invalidParent'));
    }
    const candidatePath = path.join(parent.canonicalPath, input.name.trim());
    const target = evaluateWorkspaceTarget(input.sessionId, candidatePath, {
      mustExist: false,
      forbidWorkspaceRoot: true,
      writable: true,
    });
    if (target.ev.exists) {
      throw validationError(t('errors.host.entryExists', { name: input.name.trim() }));
    }
    fs.writeFileSync(target.canonicalPath, '', { encoding: 'utf8', flag: 'wx' });
    return { path: target.canonicalPath };
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_CREATE_DIR, (_wc, raw) => {
    const input = parseWithSchema(workbenchCreateDirInputSchema, raw);
    const parent = evaluateWorkspaceTarget(input.sessionId, input.dirPath, {
      mustExist: true,
      writable: true,
    });
    if (!parent.ev.targetStat?.isDirectory) {
      throw validationError(t('errors.host.invalidParent'));
    }
    const candidatePath = path.join(parent.canonicalPath, input.name.trim());
    const target = evaluateWorkspaceTarget(input.sessionId, candidatePath, {
      mustExist: false,
      forbidWorkspaceRoot: true,
      writable: true,
    });
    if (target.ev.exists) {
      throw validationError(t('errors.host.entryExists', { name: input.name.trim() }));
    }
    fs.mkdirSync(target.canonicalPath, { recursive: false });
    return { path: target.canonicalPath };
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_RENAME_PATH, (_wc, raw) => {
    const input = parseWithSchema(workbenchRenamePathInputSchema, raw);
    const src = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
      forbidWorkspaceRoot: true,
      writable: true,
    });
    const nextName = input.newName.trim();
    const destCandidate = path.join(path.dirname(src.canonicalPath), nextName);
    if (destCandidate === src.canonicalPath) {
      return { path: src.canonicalPath };
    }
    const dest = evaluateWorkspaceTarget(input.sessionId, destCandidate, {
      mustExist: false,
      forbidWorkspaceRoot: true,
      writable: true,
    });
    const windows = process.platform === 'win32';
    const caseOnly = windows && dest.canonicalPath === src.canonicalPath &&
      destCandidate.toLowerCase() === src.canonicalPath.toLowerCase();
    if (dest.ev.exists && !caseOnly) {
      throw validationError(t('errors.host.renameExists', { name: nextName }));
    }
    // Windows 路径校验可能把仅大小写不同的目标解析回源拼写。
    const nextPath = caseOnly ? destCandidate : dest.canonicalPath;
    const rename: WorkbenchFileRename = {
      fromPath: src.canonicalPath,
      toPath: nextPath,
      isDirectory: src.ev.targetStat?.isDirectory === true,
      windows,
    };
    const conflict = saveGuard.findConflict(rename);
    if (conflict) {
      throw validationError(
        t('errors.host.renameSaveConflict', { name: nextName, saving: path.basename(conflict) }),
      );
    }
    fs.renameSync(src.canonicalPath, nextPath);
    hostActions.onWorkbenchFileRenamed?.(rename);
    return { path: nextPath };
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_TRASH_PATH, async (_wc, raw) => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
      forbidWorkspaceRoot: true,
      writable: true,
    });
    if (!hostActions.trashPath) {
      throw unsupported(t('errors.host.recycleUnavailable'));
    }
    await hostActions.trashPath(target.canonicalPath);
    return { trashed: true, path: target.canonicalPath };
  });
}

export function registerWorkbenchExternalPathHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: true },
  ) => { canonicalPath: string; ev: Pick<PathEvaluation, 'targetStat' | 'workspaceRootReal'> },
  hostActions: {
    revealInFolder?: (absPath: string) => Promise<void> | void;
    openExternalPath?: (absPath: string) => Promise<string | void> | string | void;
  },
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_RESOLVE_FILE, async (_wc, raw) => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const { ev, canonicalPath } = evaluateWorkspaceTarget(input.sessionId, input.targetPath, { mustExist: true });
    // 对话中的相对引用仅限本会话工作区，不能借用额外只读目录。
    if (!ev.workspaceRootReal || !isPathInsideWorkspace(canonicalPath, ev.workspaceRootReal)) {
      throw validationError(t('errors.host.pathOutsideWorkspace'));
    }
    return {
      path: canonicalPath,
      relativePath: path.relative(ev.workspaceRootReal, canonicalPath).split(path.sep).join('/') || '.',
      isDirectory: Boolean(ev.targetStat?.isDirectory),
    };
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_REVEAL_IN_FOLDER, async (_wc, raw) => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    if (!hostActions.revealInFolder) {
      throw unsupported(t('errors.host.revealUnavailable'));
    }
    await hostActions.revealInFolder(target.canonicalPath);
    return { revealed: true, path: target.canonicalPath };
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_OPEN_EXTERNAL_PATH, async (_wc, raw) => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    if (!hostActions.openExternalPath) {
      throw unsupported(t('errors.host.openDefaultUnavailable'));
    }
    const errMsg = await hostActions.openExternalPath(target.canonicalPath);
    if (typeof errMsg === 'string' && errMsg.trim().length > 0) {
      throw validationError(t('errors.host.openDefaultFailed', { detail: errMsg }));
    }
    return { opened: true, path: target.canonicalPath };
  });
}

export interface WorkbenchDragHostActions {
  startWorkbenchDrag?(sender: IpcTargetWebContents, realFilePath: string): void;
  dragStagingDir?: string;
  stageWorkbenchDragFile?(input: {
    canonicalPath: string;
    workspaceRootReal: string;
  }): Promise<string>;
  releaseWorkbenchDragFile?(stagedPath: string): Promise<void>;
}

export function registerWorkbenchDragHandler(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  service: { storage: Pick<SessionService['storage'], 'getSession'> },
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: true },
  ) => { canonicalPath: string; ev: Pick<PathEvaluation, 'targetStat' | 'workspaceRootReal'> },
  hostActions: WorkbenchDragHostActions & {
    workbenchLayout?: {
      getSnapshot(): WorkbenchLayoutSnapshot;
      getWindowInfo(webContentsId: number): WorkbenchWindowInfo | null;
    };
  },
  fallbackDragStagers: Map<string, WorkbenchDragStager>,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_START_DRAG, async (wc, raw) => {
    const input = parseWithSchema(workbenchStartDragInputSchema, raw);
    if (!hostActions.startWorkbenchDrag) throw validationError(t('errors.host.dragUnavailable'));
    const assertDragWindowOwnsSession = () => {
      if (wc.isDestroyed?.()) {
        throw validationError(t('errors.host.dragWindowClosed'));
      }
      const layout = hostActions.workbenchLayout;
      const windowInfo = layout?.getWindowInfo(wc.id);
      const currentSessionId = windowInfo?.role === 'main'
        ? layout?.getSnapshot().main.sessionId
        : windowInfo?.sessionId;
      if (currentSessionId !== input.sessionId) {
        throw validationError(t('errors.host.dragWrongSession'));
      }
      const active = service.storage.getSession(input.sessionId);
      if (!active || active.deletedAt) throw validationError(t('errors.host.dragSessionUnavailable'));
    };
    assertDragWindowOwnsSession();
    if (!path.isAbsolute(input.path)) throw validationError(t('errors.host.dragAbsolutePath'));
    const target = evaluateWorkspaceTarget(input.sessionId, input.path, { mustExist: true });
    if (!isPathInsideWorkspace(target.canonicalPath, target.ev.workspaceRootReal!)) {
      throw validationError(t('errors.host.dragOutsideWorkspace'));
    }
    if (!target.ev.targetStat?.isFile) throw validationError(t('errors.host.dragFileOnly'));
    if (target.ev.targetStat.nlink !== 1n) throw validationError(t('errors.host.dragHardlink'));
    if (target.ev.targetStat.size > BigInt(MAX_WORKBENCH_DRAG_BYTES)) {
      throw validationError(t('errors.host.dragSize'));
    }
    let stagedPath: string;
    let fallbackStager: WorkbenchDragStager | null = null;
    if (hostActions.stageWorkbenchDragFile) {
      stagedPath = await hostActions.stageWorkbenchDragFile({
        canonicalPath: target.canonicalPath,
        workspaceRootReal: target.ev.workspaceRootReal!,
      });
    } else {
      if (!hostActions.dragStagingDir) {
        throw validationError(t('errors.host.dragStagingUnavailable'));
      }
      let stager = fallbackDragStagers.get(hostActions.dragStagingDir);
      if (!stager) {
        stager = new WorkbenchDragStager(hostActions.dragStagingDir, { cleanExisting: false });
        fallbackDragStagers.set(hostActions.dragStagingDir, stager);
      }
      fallbackStager = stager;
      const staged = await stager.stageFile({
        targetCanonical: target.canonicalPath,
        workspaceRootReal: target.ev.workspaceRootReal!,
      });
      stagedPath = staged.stagedPath;
    }
    try {
      assertDragWindowOwnsSession();
    } catch (err) {
      if (fallbackStager) {
        await fallbackStager.releaseStagedPath(stagedPath).catch(() => undefined);
      } else {
        await hostActions.releaseWorkbenchDragFile?.(stagedPath).catch(() => undefined);
      }
      throw err;
    }
    hostActions.startWorkbenchDrag(wc, stagedPath);
  });
}

export interface WorkbenchImportJob {
  webContentsId: number;
  controller: AbortController;
}

export function registerWorkbenchImportHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: true; writable: true },
  ) => {
    session: { workspaceRoot: string };
    canonicalPath: string;
    ev: Pick<PathEvaluation, 'targetStat'>;
  },
  getPathPolicy: () => PathPolicyConfig,
  hostActions: Pick<WorkbenchDragHostActions, 'dragStagingDir'> & {
    workbenchLayout?: { getWindowInfo(webContentsId: number): WorkbenchWindowInfo | null };
  },
  fileImports: Map<string, WorkbenchImportJob>,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_IMPORT_PATHS, async (wc, raw) => {
    const input = parseWithSchema(workbenchImportPathsInputSchema, raw);
    // 独立窗口的会话归属和渲染入口在建窗时取自同一份页签记录。
    const windowInfo = hostActions.workbenchLayout?.getWindowInfo(wc.id);
    if (windowInfo?.role === 'detached' && windowInfo.sessionId !== input.sessionId) {
      throw validationError(t('errors.host.importOutsideWorkspace'));
    }
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetDir, {
      mustExist: true,
      writable: true,
    });
    if (!target.ev.targetStat?.isDirectory) throw validationError(t('errors.host.importFolder'));
    if (fileImports.has(input.requestId)) throw validationError(t('errors.host.importDuplicate'));
    const controller = new AbortController();
    fileImports.set(input.requestId, { webContentsId: wc.id, controller });
    const evaluate = (filePath: string) => evaluatePath(filePath, target.session.workspaceRoot, getPathPolicy());
    try {
      return await importExternalPaths({
        destDir: target.canonicalPath,
        sourcePaths: input.sourcePaths,
        dragStagingDir: hostActions.dragStagingDir,
        evaluateSource: evaluate,
        evaluateDest: evaluate,
        signal: controller.signal,
        onProgress: (progress) => {
          if (wc.isDestroyed?.()) return;
          try {
            wc.send(IPC_CHANNELS.WORKBENCH_IMPORT_PROGRESS, { requestId: input.requestId, ...progress });
          } catch {
            // 关闭窗口时，进度通知可能和销毁交错。磁盘结果由导入请求统一收口。
          }
        },
      });
    } finally {
      fileImports.delete(input.requestId);
    }
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_IMPORT_CANCEL, (wc, raw) => {
    const { requestId } = parseWithSchema(workbenchImportCancelInputSchema, raw);
    const job = fileImports.get(requestId);
    if (job?.webContentsId !== wc.id) return false;
    job.controller.abort();
    return true;
  });
}
