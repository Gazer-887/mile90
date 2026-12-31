import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkbenchArchiveCompressResult,
  WorkbenchArchiveEntry,
  WorkbenchArchiveExtractResult,
  WorkbenchArchiveListResult,
} from '../../shared/contracts.js';
import { CoreError } from '../errors.js';
import {
  DEFAULT_ZIP_MAX_ENTRIES,
  DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES,
  DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  encodeZip,
  extractZipToDir,
  parseZip,
  type ZipWriteEntry,
} from '../zip-codec.js';

export type ArchiveTargetValidator = (
  targetPath: string,
  opts?: { writable?: boolean; mustExist?: boolean },
) => void;

const MAX_LIST_RETURNED_ENTRIES = 500;
const MAX_ARCHIVE_READ_BYTES = 128 * 1024 * 1024;

function readArchiveBuffer(archivePath: string): { buf: Buffer; sizeBytes: number } {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new CoreError('VALIDATION_ERROR', '目标归档路径不是文件', {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.archiveNotFile'),
      });
    }
    if (stat.size > MAX_ARCHIVE_READ_BYTES) {
      throw new CoreError('VALIDATION_ERROR', `归档文件过大（>${MAX_ARCHIVE_READ_BYTES} 字节），拒绝读取`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.archiveTooLarge', { limit: MAX_ARCHIVE_READ_BYTES }),
      });
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { buf: offset === stat.size ? buf : buf.subarray(0, offset), sizeBytes: offset };
  } finally {
    fs.closeSync(fd);
  }
}

function resolveAvailableExtractDir(archivePath: string): string {
  const parentDir = path.dirname(archivePath);
  const ext = path.extname(archivePath);
  const baseName = path.basename(archivePath, ext) || 'extracted';
  const candidate = path.join(parentDir, baseName);

  const isAvailable = (dirPath: string): boolean => {
    if (!fs.existsSync(dirPath)) return true;
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory()) return false;
    return fs.readdirSync(dirPath).length === 0;
  };

  if (isAvailable(candidate)) return candidate;
  for (let idx = 2; idx <= 999; idx += 1) {
    const next = path.join(parentDir, `${baseName}-${idx}`);
    if (isAvailable(next)) return next;
  }
  throw new CoreError('VALIDATION_ERROR', '无法生成可用的解压目标子目录', {
    recoverable: true,
    displayMessage: () => t('errors.coreTools.archiveNoExtractDirectory'),
  });
}

function resolveAvailableZipPath(sourcePath: string): string {
  const parentDir = path.dirname(sourcePath);
  const baseName = path.basename(sourcePath) || 'archive';
  const first = path.join(parentDir, `${baseName}.zip`);
  if (!fs.existsSync(first)) return first;
  for (let idx = 2; idx <= 999; idx += 1) {
    const next = path.join(parentDir, `${baseName}-${idx}.zip`);
    if (!fs.existsSync(next)) return next;
  }
  throw new CoreError('VALIDATION_ERROR', '无法生成可用的压缩包文件名', {
    recoverable: true,
    displayMessage: () => t('errors.coreTools.archiveNoOutputName'),
  });
}

export function listArchiveEntries(input: {
  archivePath: string;
  validateTarget: ArchiveTargetValidator;
}): WorkbenchArchiveListResult {
  input.validateTarget(input.archivePath, { mustExist: true });
  const { buf, sizeBytes } = readArchiveBuffer(input.archivePath);
  const parsed = parseZip(buf);

  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;
  for (const entry of parsed) {
    totalCompressedBytes += entry.compressedBytes;
    totalUncompressedBytes += entry.uncompressedBytes;
  }

  const truncated = parsed.length > MAX_LIST_RETURNED_ENTRIES;
  const entries: WorkbenchArchiveEntry[] = parsed
    .slice(0, MAX_LIST_RETURNED_ENTRIES)
    .map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory,
      compressedBytes: entry.compressedBytes,
      uncompressedBytes: entry.uncompressedBytes,
      modifiedAt: entry.modifiedAt,
    }));

  return {
    path: input.archivePath,
    sizeBytes,
    totalEntries: parsed.length,
    totalCompressedBytes,
    totalUncompressedBytes,
    truncated,
    entries,
  };
}

export function extractArchive(input: {
  archivePath: string;
  mode: 'here' | 'subfolder';
  validateTarget: ArchiveTargetValidator;
}): WorkbenchArchiveExtractResult {
  input.validateTarget(input.archivePath, { mustExist: true });
  const { buf } = readArchiveBuffer(input.archivePath);
  const parsed = parseZip(buf);

  const outputDir =
    input.mode === 'here'
      ? path.dirname(input.archivePath)
      : resolveAvailableExtractDir(input.archivePath);

  input.validateTarget(outputDir, { writable: true, mustExist: false });
  for (const entry of parsed) {
    const rel = entry.name.replace(/\/+$/, '');
    const targetPath = path.resolve(outputDir, rel);
    input.validateTarget(targetPath, { writable: true, mustExist: false });
  }

  const result = extractZipToDir(buf, outputDir);
  return {
    archivePath: input.archivePath,
    outputDir,
    extractedFiles: result.extractedFiles,
    extractedDirs: result.extractedDirs,
  };
}

export function compressToArchive(input: {
  sourcePath: string;
  validateTarget: ArchiveTargetValidator;
}): WorkbenchArchiveCompressResult {
  input.validateTarget(input.sourcePath, { mustExist: true });
  const stat = fs.lstatSync(input.sourcePath);
  if (stat.isSymbolicLink()) {
    throw new CoreError('VALIDATION_ERROR', '不支持直接压缩符号链接', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.archiveSymlink'),
    });
  }

  const archivePath = resolveAvailableZipPath(input.sourcePath);
  input.validateTarget(archivePath, { writable: true, mustExist: false });

  const entries: ZipWriteEntry[] = [];
  let totalBytes = 0;

  const pushEntry = (entry: ZipWriteEntry, byteLength: number) => {
    if (entries.length >= DEFAULT_ZIP_MAX_ENTRIES) {
      throw new CoreError('VALIDATION_ERROR', `压缩条目数超出上限（${DEFAULT_ZIP_MAX_ENTRIES}）`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.archiveTooManyEntries', { limit: DEFAULT_ZIP_MAX_ENTRIES }),
      });
    }
    if (byteLength > DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES) {
      throw new CoreError('VALIDATION_ERROR', `单个文件过大（>${DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES} 字节）：${entry.name}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.archiveEntryTooLarge', { name: entry.name, limit: DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES }),
      });
    }
    totalBytes += byteLength;
    if (totalBytes > DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new CoreError('VALIDATION_ERROR', `压缩源总大小超出上限（>${DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES} 字节）`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.archiveSourceTooLarge', { limit: DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES }),
      });
    }
    entries.push(entry);
  };

  if (stat.isFile()) {
    const data = fs.readFileSync(input.sourcePath);
    pushEntry(
      {
        name: path.basename(input.sourcePath),
        data,
        modifiedAt: stat.mtime,
      },
      data.length,
    );
  } else if (stat.isDirectory()) {
    const rootName = path.basename(input.sourcePath);
    const walk = (dirAbs: string, relPrefix: string) => {
      const dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) continue;
        const childAbs = path.join(dirAbs, dirent.name);
        // 避免将正在生成的目标压缩包自身打进去，并跳过受保护路径（如 .git / .env）
        if (path.resolve(childAbs) === path.resolve(archivePath)) continue;
        try {
          input.validateTarget(childAbs, { mustExist: true });
        } catch {
          continue;
        }
        const childRel = `${relPrefix}/${dirent.name}`;
        const childStat = fs.lstatSync(childAbs);
        if (childStat.isSymbolicLink()) continue;
        if (childStat.isDirectory()) {
          pushEntry({ name: `${childRel}/`, isDirectory: true, modifiedAt: childStat.mtime }, 0);
          walk(childAbs, childRel);
        } else if (childStat.isFile()) {
          const data = fs.readFileSync(childAbs);
          pushEntry({ name: childRel, data, modifiedAt: childStat.mtime }, data.length);
        }
      }
    };
    pushEntry({ name: `${rootName}/`, isDirectory: true, modifiedAt: stat.mtime }, 0);
    walk(input.sourcePath, rootName);
  } else {
    throw new CoreError('VALIDATION_ERROR', '仅支持压缩普通文件或目录', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.archiveUnsupportedSource'),
    });
  }

  const zipBuffer = encodeZip(entries);
  fs.writeFileSync(archivePath, zipBuffer);

  return {
    sourcePath: input.sourcePath,
    archivePath,
    entryCount: entries.length,
    sizeBytes: zipBuffer.length,
  };
}
