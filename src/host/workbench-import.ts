import { t } from '../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { isCoreError } from '../core/errors.js';
import { isSameOrSubPathCanonical, revalidateAncestors, type PathEvaluation } from '../core/security/index.js';
import type { WorkbenchImportProgress, WorkbenchImportResult } from '../shared/contracts.js';

const MAX_ENTRIES = 5_000;
const MAX_BYTES = 2 * 1024 ** 3;
const COPY_CHUNK_BYTES = 1024 ** 2;
const reservedDestinations = new Set<string>();

interface ImportPathsOptions {
  destDir: string;
  sourcePaths: readonly string[];
  dragStagingDir?: string;
  evaluateSource: (filePath: string) => PathEvaluation;
  evaluateDest: (filePath: string) => PathEvaluation;
  signal: AbortSignal;
  onProgress?: (progress: Omit<WorkbenchImportProgress, 'requestId'>) => void;
}

interface Entry {
  source: PathEvaluation;
  relativePath: string;
}

function checkSource(source: PathEvaluation): NonNullable<PathEvaluation['targetStat']> {
  if (source.isProtectedPath || source.isVaultPath) {
    throw new Error(source.protectedReason
      ? t('errors.hostStage.importSourceProtectedReason', { reason: source.protectedReason })
      : t('errors.hostStage.importSourceProtected'));
  }
  const stat = source.targetStat;
  if (source.reason === 'symlink_or_junction_detected') throw new Error(t('errors.fileImport.sourceLink'));
  if (!source.ok || !source.canonicalRealPath || !stat) throw new Error(t('errors.fileImport.sourceUnavailable'));
  if (!stat.isDirectory && (!stat.isFile || stat.nlink !== 1n)) throw new Error(t('errors.fileImport.regularEntriesOnly'));
  return stat;
}

function checkDestination(target: PathEvaluation): string {
  if (target.isProtectedPath || target.isVaultPath) throw new Error(t('errors.fileImport.targetProtected'));
  if (!target.ok || !target.canonicalRealPath || target.isCrossWorkspace) {
    throw new Error(t('errors.fileImport.targetWritable'));
  }
  return target.canonicalRealPath;
}

function reserveDestination(dir: string, name: string, directory: boolean) {
  const ext = directory ? '' : path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let suffix = 0; suffix < 1_000; suffix += 1) {
    const candidate = suffix === 0 ? name : `${stem} (${suffix})${ext}`;
    const targetPath = path.join(dir, candidate);
    const key = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    if (reservedDestinations.has(key) || fs.lstatSync(targetPath, { throwIfNoEntry: false })) continue;
    reservedDestinations.add(key);
    return { name: candidate, path: targetPath, release: () => reservedDestinations.delete(key) };
  }
  throw new Error(t('errors.fileImport.nameExhausted'));
}

function importFailureReason(error: unknown): string {
  if (isCoreError(error)) {
    return error.code === 'APPROVAL_MISMATCH' ? t('errors.fileImport.directoryMoved') : t('errors.fileImport.pathRejected');
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EEXIST') return t('errors.fileImport.nameConflict');
  if (code === 'ENOSPC') return t('errors.fileImport.noSpace');
  if (code === 'EACCES' || code === 'EPERM') return t('errors.fileImport.permissionDenied');
  return code || !(error instanceof Error) ? t('errors.fileImport.itemUnavailable') : error.message;
}

async function copyFile(
  source: PathEvaluation,
  target: PathEvaluation,
  signal: AbortSignal,
  onCreated: () => void,
  onBytes: (bytes: number) => void,
): Promise<void> {
  const stat = checkSource(source);
  const sourcePath = source.canonicalRealPath!;
  const targetPath = checkDestination(target);
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const read = await fs.promises.open(sourcePath, readFlags);
  try {
    const opened = await read.stat({ bigint: true });
    revalidateAncestors(source.ancestors);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
        opened.nlink !== 1n || opened.size !== stat.size) {
      throw new Error(t('errors.fileImport.sourceChanged'));
    }

    revalidateAncestors(target.ancestors);
    signal.throwIfAborted();
    const write = await fs.promises.open(targetPath, 'wx');
    try {
      onCreated();
      const openedTarget = await write.stat({ bigint: true });
      const namedTarget = await fs.promises.lstat(targetPath, { bigint: true });
      revalidateAncestors(target.ancestors);
      if (!namedTarget.isFile() || namedTarget.nlink !== 1n || namedTarget.dev !== openedTarget.dev ||
          namedTarget.ino !== openedTarget.ino || fs.realpathSync.native(targetPath) !== targetPath) {
        throw new Error(t('errors.fileImport.targetChanged'));
      }
      const buffer = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Number(stat.size)));
      let remaining = Number(stat.size);
      while (remaining > 0) {
        signal.throwIfAborted();
        const { bytesRead } = await read.read(buffer, 0, Math.min(buffer.length, remaining), null);
        if (bytesRead === 0) throw new Error(t('errors.fileImport.sourceChanged'));
        let offset = 0;
        while (offset < bytesRead) {
          signal.throwIfAborted();
          const { bytesWritten } = await write.write(buffer, offset, bytesRead - offset, null);
          if (bytesWritten === 0) throw new Error(t('errors.fileImport.writeStopped'));
          offset += bytesWritten;
          onBytes(bytesWritten);
        }
        remaining -= bytesRead;
      }
      await write.sync();
      const finished = await read.stat({ bigint: true });
      if (finished.size !== opened.size || finished.mtimeNs !== opened.mtimeNs || finished.ctimeNs !== opened.ctimeNs) {
        throw new Error(t('errors.fileImport.sourceModified'));
      }
    } finally {
      await write.close();
    }
  } finally {
    await read.close();
  }
}

export async function importExternalPaths(options: ImportPathsOptions): Promise<WorkbenchImportResult> {
  const { signal } = options;
  let stagingRootReal: string | null = null;
  if (options.dragStagingDir) {
    try {
      stagingRootReal = fs.realpathSync.native(options.dragStagingDir);
    } catch {
      stagingRootReal = path.resolve(options.dragStagingDir);
    }
  }
  const result: WorkbenchImportResult = { imported: [], skipped: [], skippedCount: 0, changed: false, canceled: false, partialNames: [] };
  const sources = [...new Set(options.sourcePaths)];
  const skip = (name: string, reason: string) => {
    result.skippedCount += 1;
    if (result.skipped.length < 50) result.skipped.push({ name, reason });
  };
  let scannedEntries = 0;
  let copiedBytes = 0;
  let lastProgress = 0;
  let processedItems = 0;
  const report = (force: boolean) => {
    const now = Date.now();
    if (!force && now - lastProgress < 200) return;
    lastProgress = now;
    options.onProgress?.({ processedItems, totalItems: sources.length, copiedBytes });
  };

  for (const rawPath of sources) {
    if (signal.aborted) break;
    const name = path.basename(rawPath) || t('errors.fileImport.droppedItem');
    let landedName = '';
    let releaseDestination: (() => void) | undefined;
    const skippedBefore = result.skippedCount;
    let started = false;
    const markCreated = () => {
      started = true;
      result.changed = true;
    };
    try {
      if (!path.isAbsolute(rawPath) || path.dirname(rawPath) === rawPath) {
        throw new Error(t('errors.fileImport.requiredItem'));
      }
      if (stagingRootReal) {
        let resolvedRaw: string | null = null;
        try {
          resolvedRaw = fs.realpathSync.native(rawPath);
        } catch {
          resolvedRaw = path.resolve(rawPath);
        }
        if (isSameOrSubPathCanonical(resolvedRaw, stagingRootReal)) continue;
      }
      const source = options.evaluateSource(rawPath);
      const stat = checkSource(source);
      const sourcePath = source.canonicalRealPath!;
      if (stat.isDirectory && isSameOrSubPathCanonical(options.destDir, sourcePath)) {
        throw new Error(t('errors.fileImport.recursive'));
      }
      const targetParent = options.evaluateDest(options.destDir);
      if (!targetParent.targetStat?.isDirectory) throw new Error(t('errors.fileImport.targetMissing'));
      const parentPath = checkDestination(targetParent);
      if (
        (!stat.isDirectory &&
          source.workspaceRootReal &&
          isSameOrSubPathCanonical(sourcePath, source.workspaceRootReal)) ||
        path.relative(parentPath, path.dirname(sourcePath)) === ''
      ) {
        continue;
      }
      const originalParent = { path: parentPath, dev: targetParent.targetStat.dev, ino: targetParent.targetStat.ino };
      const reservation = reserveDestination(parentPath, path.basename(sourcePath), stat.isDirectory);
      releaseDestination = reservation.release;
      landedName = reservation.name;
      const landedPath = reservation.path;
      checkDestination(options.evaluateDest(landedPath));

      const entries: Entry[] = [];
      let bytes = 0;
      const scan = async (current: PathEvaluation, relativePath: string) => {
        signal.throwIfAborted();
        const currentStat = checkSource(current);
        if (currentStat.isFile) {
          bytes += Number(currentStat.size);
          if (bytes + copiedBytes > MAX_BYTES) throw new Error(t('errors.fileImport.byteLimit'));
        }
        entries.push({ source: current, relativePath });
        if (!currentStat.isDirectory) return;

        revalidateAncestors(current.ancestors);
        const dir = await fs.promises.opendir(current.canonicalRealPath!);
        try {
          const rechecked = checkSource(options.evaluateSource(current.canonicalRealPath!));
          if (rechecked.dev !== currentStat.dev || rechecked.ino !== currentStat.ino) {
            throw new Error(t('errors.fileImport.sourceFolderMoved'));
          }
          for (let child = await dir.read(); child; child = await dir.read()) {
            signal.throwIfAborted();
            if (++scannedEntries > MAX_ENTRIES) throw new Error(t('errors.fileImport.entryLimit'));
            const childRel = path.join(relativePath, child.name);
            const childSource = options.evaluateSource(path.join(current.canonicalRealPath!, child.name));
            try {
              checkSource(childSource);
              checkDestination(options.evaluateDest(path.join(landedPath, childRel)));
            } catch (error) {
              skip(childRel, importFailureReason(error));
              continue;
            }
            await scan(childSource, childRel);
          }
        } finally {
          await dir.close();
        }
      };
      await scan(source, '');

      for (const entry of entries) {
        signal.throwIfAborted();
        revalidateAncestors([originalParent]);
        const target = options.evaluateDest(path.join(landedPath, entry.relativePath));
        if (entry.source.targetStat!.isDirectory) {
          const targetPath = checkDestination(target);
          revalidateAncestors(target.ancestors);
          fs.mkdirSync(targetPath);
          markCreated();
        } else {
          await copyFile(entry.source, target, signal, markCreated, (written) => {
            copiedBytes += written;
            report(false);
          });
        }
      }
      if (result.skippedCount > skippedBefore) {
        result.partialNames.push(landedName);
      } else {
        result.imported.push({ name: landedName, path: landedPath, kind: stat.isDirectory ? 'directory' : 'file' });
      }
    } catch (error) {
      if (signal.aborted) {
        result.canceled = true;
        if (!started) break;
      }
      const reason = result.canceled ? t('errors.fileImport.canceled') : importFailureReason(error);
      if (started) result.partialNames.push(landedName);
      skip(name, started ? t('errors.fileImport.partial', { reason: reason, name: landedName }) : reason);
    } finally {
      releaseDestination?.();
    }
    processedItems += 1;
    report(true);
  }
  result.canceled ||= signal.aborted && processedItems < sources.length;
  return result;
}
