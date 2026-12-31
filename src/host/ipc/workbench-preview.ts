import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { isCoreError, unsupported, validationError } from '../../core/errors.js';
import type { PathEvaluation } from '../../core/security/index.js';
import { previewOfficeDocument } from '../../core/tools/office-preview.js';
import { previewSqliteDatabase } from '../../core/tools/sqlite-preview.js';
import {
  compressToArchive,
  extractArchive,
  listArchiveEntries,
} from '../../core/tools/workbench-archive.js';
import type { WorkbenchMediaPreview, WorkbenchMediaPreviewKind } from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  workbenchArchiveCompressInputSchema,
  workbenchArchiveExtractInputSchema,
  workbenchResolveInlineMediaInputSchema,
  workbenchServeHtmlInputSchema,
  workbenchSqlitePreviewInputSchema,
  workbenchTargetPathInputSchema,
} from '../ipc-schemas.js';
import type { DesktopHostActions } from '../ipc-router.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';
import type { WorkbenchContext } from './workbench-context.js';
import { isPathInsideWorkspace } from './workbench-files.js';

export function registerWorkbenchMediaPreviewHandler(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: true; allowUserSqlitePreview: true },
  ) => { canonicalPath: string; authorizedRoot: string; ev: Pick<PathEvaluation, 'targetStat'> },
  hostActions: { registerMediaFile?: (absPath: string, authorizedRoot?: string) => string },
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_READ_MEDIA_PREVIEW, (_wc, raw): WorkbenchMediaPreview => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
      allowUserSqlitePreview: true,
    });
    if (!target.ev.targetStat?.isFile) {
      throw validationError(t('errors.host.previewNotFile'));
    }
    const sizeBytes = Number(target.ev.targetStat.size);
    const ext = path.extname(target.canonicalPath).toLowerCase();
    const IMAGE_MIMES: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.bmp': 'image/bmp',
      '.ico': 'image/x-icon',
    };
    const VIDEO_MIMES: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.ogv': 'video/ogg',
      '.m4v': 'video/mp4',
      '.mov': 'video/quicktime',
    };
    const AUDIO_MIMES: Record<string, string> = {
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.flac': 'audio/flac',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.opus': 'audio/opus',
    };
    const FONT_MIMES: Record<string, string> = {
      '.ttf': 'font/ttf',
      '.otf': 'font/otf',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
    };
    const OFFICE_MIMES: Record<string, string> = {
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.doc': 'application/msword',
      '.xls': 'application/vnd.ms-excel',
      '.ppt': 'application/vnd.ms-powerpoint',
    };
    const ARCHIVE_MIMES: Record<string, string> = {
      '.zip': 'application/zip',
      '.jar': 'application/java-archive',
    };
    let kind: WorkbenchMediaPreviewKind = 'binary';
    let mimeType = 'application/octet-stream';
    if (ext in IMAGE_MIMES) {
      kind = 'image';
      mimeType = IMAGE_MIMES[ext]!;
    } else if (ext in VIDEO_MIMES) {
      kind = 'video';
      mimeType = VIDEO_MIMES[ext]!;
    } else if (ext in AUDIO_MIMES) {
      kind = 'audio';
      mimeType = AUDIO_MIMES[ext]!;
    } else if (ext === '.pdf') {
      kind = 'pdf';
      mimeType = 'application/pdf';
    } else if (ext in FONT_MIMES) {
      kind = 'font';
      mimeType = FONT_MIMES[ext]!;
    } else if (ext in OFFICE_MIMES) {
      kind = 'office';
      mimeType = OFFICE_MIMES[ext]!;
    } else if (ext === '.db' || ext === '.sqlite' || ext === '.sqlite3') {
      kind = 'sqlite';
      mimeType = 'application/vnd.sqlite3';
    } else if (ext in ARCHIVE_MIMES) {
      kind = 'archive';
      mimeType = ARCHIVE_MIMES[ext]!;
    }

    const STREAMABLE_KINDS = new Set<WorkbenchMediaPreviewKind>([
      'image',
      'video',
      'audio',
      'pdf',
      'font',
    ]);
    const mediaUrl =
      hostActions.registerMediaFile && STREAMABLE_KINDS.has(kind)
        ? hostActions.registerMediaFile(
            target.canonicalPath,
            target.authorizedRoot,
          )
        : null;

    const INLINE_MAX_BYTES = 2 * 1024 * 1024;
    const FALLBACK_MAX_BYTES = 25 * 1024 * 1024;
    const maxDataUrlBytes = hostActions.registerMediaFile ? INLINE_MAX_BYTES : FALLBACK_MAX_BYTES;
    let dataUrl: string | null = null;
    if ((kind === 'image' || kind === 'video') && sizeBytes <= maxDataUrlBytes) {
      const buf = fs.readFileSync(target.canonicalPath);
      dataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
    }
    return {
      path: target.canonicalPath,
      kind,
      mimeType,
      sizeBytes,
      dataUrl,
      mediaUrl,
    };
  });
}

export function registerWorkbenchOfficeAndSqlitePreviewHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: true; allowUserSqlitePreview?: true },
  ) => { canonicalPath: string },
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_PREVIEW_OFFICE, (_wc, raw) => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    return previewOfficeDocument(target.canonicalPath);
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_PREVIEW_SQLITE, (_wc, raw) => {
    const input = parseWithSchema(workbenchSqlitePreviewInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
      allowUserSqlitePreview: true,
    });
    return previewSqliteDatabase({
      filePath: target.canonicalPath,
      table: input.table,
      limit: input.limit,
      offset: input.offset,
    });
  });
}

export function registerWorkbenchArchiveHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: boolean; writable?: boolean },
  ) => { canonicalPath: string },
): void {
  const makeArchiveValidator =
    (sessionId: string) =>
    (targetPath: string, opts?: { writable?: boolean; mustExist?: boolean }) => {
      evaluateWorkspaceTarget(sessionId, targetPath, {
        mustExist: opts?.mustExist ?? false,
        writable: opts?.writable ?? false,
      });
    };

  registerHandler(IPC_CHANNELS.WORKBENCH_LIST_ARCHIVE, (_wc, raw) => {
    const input = parseWithSchema(workbenchTargetPathInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    return listArchiveEntries({
      archivePath: target.canonicalPath,
      validateTarget: makeArchiveValidator(input.sessionId),
    });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_EXTRACT_ARCHIVE, (_wc, raw) => {
    const input = parseWithSchema(workbenchArchiveExtractInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    return extractArchive({
      archivePath: target.canonicalPath,
      mode: input.mode,
      validateTarget: makeArchiveValidator(input.sessionId),
    });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_COMPRESS_ARCHIVE, (_wc, raw) => {
    const input = parseWithSchema(workbenchArchiveCompressInputSchema, raw);
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    return compressToArchive({
      sourcePath: target.canonicalPath,
      validateTarget: makeArchiveValidator(input.sessionId),
    });
  });
}

export interface WorkbenchHtmlPreviewHostActions {
  /** 将本地 HTML 及所属工作区挂载至 127.0.0.1 只读静态服务供内置浏览器打开。 */
  serveHtmlForBrowser?: (input: {
    rootDir: string;
    filePath: string;
    tabId?: string;
    sessionId?: string;
  }) => Promise<{ url: string; title: string }>;
}

export function registerWorkbenchHtmlPreviewHandler(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  evaluateWorkspaceTarget: (
    sessionId: string,
    rawTargetPath: string,
    options: { mustExist: true },
  ) => { canonicalPath: string; ev: Pick<PathEvaluation, 'targetStat' | 'workspaceRootReal'> },
  hostActions: WorkbenchHtmlPreviewHostActions,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_SERVE_HTML_FOR_BROWSER, async (_wc, raw) => {
    const input = parseWithSchema(workbenchServeHtmlInputSchema, raw);
    if (!hostActions.serveHtmlForBrowser) {
      throw unsupported(t('errors.host.htmlPreviewUnavailable'));
    }
    const target = evaluateWorkspaceTarget(input.sessionId, input.targetPath, {
      mustExist: true,
    });
    if (!target.ev.targetStat?.isFile) {
      throw validationError(t('errors.host.htmlBrowserNotFile'));
    }
    const ext = path.extname(target.canonicalPath).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      throw validationError(t('errors.host.htmlPreviewExtension'));
    }
    const rootDir = isPathInsideWorkspace(target.canonicalPath, target.ev.workspaceRootReal!)
      ? target.ev.workspaceRootReal!
      : path.dirname(target.canonicalPath);
    const served = await hostActions.serveHtmlForBrowser({
      rootDir,
      filePath: target.canonicalPath,
      tabId: input.tabId,
      sessionId: input.sessionId,
    });
    return {
      path: target.canonicalPath,
      url: served.url,
      title: served.title,
    };
  });
}

/**
 * 正文工作台行内媒体解析（把工作区内图片等媒体解析成可显示的流式地址）。
 *
 * 口径：目标不存在 → 返回 `exists=false`（不是错误）；
 * 命中受保护/越界等安全判定 → 原样抛出（不吞）；
 * 其余不可读或非图片 → 记警告并返回 `mediaUrl=null` 但 `exists=true`
 * （文件确实在，只是不给显示）。
 */
export function registerInlineMediaHandler(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: Pick<DesktopHostActions, 'registerInlineMediaFile'>,
  evaluateWorkspaceTarget: WorkbenchContext['evaluateWorkspaceTarget'],
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_RESOLVE_INLINE_MEDIA, (_wc, raw) => {
    const input = parseWithSchema(workbenchResolveInlineMediaInputSchema, raw);
    if (!hostActions.registerInlineMediaFile) {
      throw unsupported(t('errors.host.inlineMediaUnavailable'));
    }
    const target = evaluateWorkspaceTarget(input.sessionId, input.path, {
      mustExist: false,
    });
    const name = path.basename(target.canonicalPath);
    if (!target.ev.exists || !target.ev.targetStat?.isFile) {
      return {
        mediaUrl: null,
        name,
        exists: false,
      };
    }
    try {
      const mediaUrl = hostActions.registerInlineMediaFile(
        target.canonicalPath,
        target.authorizedRoot,
      );
      return {
        mediaUrl,
        name,
        exists: true,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return {
          mediaUrl: null,
          name,
          exists: false,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (isCoreError(err) || /安全策略|受保护|越界|拒绝|security policy|protected path|outside (?:the )?(?:workspace|allowed)|\bdenied\b/i.test(msg)) {
        throw err;
      }
      console.warn('[ipc-router] resolveInlineMedia skipped non-image/unreadable target:', msg);
      return {
        mediaUrl: null,
        name,
        exists: true,
      };
    }
  });
}
