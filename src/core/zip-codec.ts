import fs from 'node:fs';
import path from 'node:path';
import { crc32 as zlibCrc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { validationError } from './errors.js';

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;
export const ZIP_UTF8_FLAG = 0x0800;

export const DEFAULT_ZIP_MAX_ENTRIES = 4096;
export const DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_ZIP_MAX_COMPRESSION_RATIO = 100;
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 1024 * 1024;

export interface ZipWriteEntry {
  name: string;
  data?: Buffer | Uint8Array;
  isDirectory?: boolean;
  method?: 0 | 8;
  modifiedAt?: Date;
}

export interface ZipWriteOptions {
  /** 按 POSIX 路径字典序排序并固定 DOS 时间戳，用于确定性打包。 */
  deterministic?: boolean;
  /** 默认压缩方法：0 = STORE，8 = DEFLATE（默认 8）。 */
  defaultMethod?: 0 | 8;
}

export interface ZipReadOptions {
  maxEntries?: number;
  maxSingleFileBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxCompressionRatio?: number;
  overwrite?: boolean;
}

export interface ZipParsedEntry {
  name: string;
  isDirectory: boolean;
  method: number;
  crc32: number;
  compressedBytes: number;
  uncompressedBytes: number;
  modifiedAt: string | null;
  extractBytes(): Buffer;
}

export interface ZipExtractResult {
  extractedFiles: number;
  extractedDirs: number;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function fromDosDateTime(dosTime: number, dosDate: number): string | null {
  if (dosDate === 0 && dosTime === 0) return null;
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = (dosDate >> 5) & 0x0f;
  const day = dosDate & 0x1f;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day, hours, minutes, seconds);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * 校验归档条目路径，拦截 Zip-Slip、绝对路径、盘符、NUL 字节与 `..` 段。
 */
export function normalizeAndValidateZipEntryName(rawName: string): string {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw validationError('归档包含空路径条目');
  }
  if (rawName.includes('\0')) {
    throw validationError(`归档条目包含非法 NUL 字节：${rawName}`);
  }
  const posix = rawName.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    throw validationError(`归档包含绝对路径条目（已拦截）：${rawName}`);
  }
  const segments = posix.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      if (seg === '..') {
        throw validationError(`归档包含路径穿越段 ".."（已拦截）：${rawName}`);
      }
      if (seg === '.') {
        throw validationError(`归档包含非法相对路径段 "."：${rawName}`);
      }
    }
  }
  const trimmed = posix.replace(/\/+$/, '');
  if (!trimmed) {
    throw validationError(`归档包含无效路径条目：${rawName}`);
  }
  return posix;
}

function assertResolvedInsideDest(destDir: string, entryName: string): string {
  const destRoot = path.resolve(destDir);
  const rel = entryName.replace(/\/+$/, '');
  const resolved = path.resolve(destRoot, rel);
  const relBack = path.relative(destRoot, resolved);
  if (
    !relBack ||
    relBack === '..' ||
    relBack.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relBack)
  ) {
    throw validationError(`归档条目越出目标目录（Zip-Slip 已拦截）：${entryName}`);
  }
  return resolved;
}

/**
 * 写入磁盘前检查从 destDir 到 targetPath 沿途每一级已存在路径均非逃逸符号链接。
 * 当 targetPath 恰等于已核验的 destRootReal（例如解压根级文件时的父目录）时合法放行。
 */
function assertNoSymlinkEscape(destRootReal: string, targetPath: string): void {
  const rel = path.relative(destRootReal, targetPath);
  if (rel === '') {
    if (fs.existsSync(destRootReal) && fs.lstatSync(destRootReal).isSymbolicLink()) {
      throw validationError(`解压根目录命中符号链接，拒绝写入：${destRootReal}`);
    }
    return;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw validationError(`目标路径越出解压根目录：${targetPath}`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = destRootReal;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) {
      continue;
    }
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw validationError(`解压路径命中符号链接，拒绝写入：${cursor}`);
    }
    const real = fs.realpathSync(cursor);
    const realRel = path.relative(destRootReal, real);
    if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw validationError(`解压路径真实位置逃逸出目标目录：${cursor}`);
    }
  }
}

/**
 * 将内存条目编码为标准 ZIP（支持 STORE/DEFLATE 与 UTF-8 文件名标志位 0x0800）。
 */
export function encodeZip(entries: readonly ZipWriteEntry[], options: ZipWriteOptions = {}): Buffer {
  const deterministic = options.deterministic === true;
  const defaultMethod = options.defaultMethod ?? ZIP_METHOD_DEFLATE;
  const fixedDate = new Date(Date.UTC(1980, 0, 1, 0, 0, 0));

  const normalized = entries.map((entry) => {
    const isDirectory = Boolean(entry.isDirectory) || entry.name.endsWith('/');
    let posix = normalizeAndValidateZipEntryName(entry.name);
    if (isDirectory && !posix.endsWith('/')) {
      posix = `${posix}/`;
    } else if (!isDirectory && posix.endsWith('/')) {
      posix = posix.replace(/\/+$/, '');
    }
    const rawBuf = isDirectory
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : entry.data
          ? Buffer.from(entry.data)
          : Buffer.alloc(0);
    const method: 0 | 8 = isDirectory || rawBuf.length === 0 ? ZIP_METHOD_STORE : (entry.method ?? defaultMethod);
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw validationError(`不支持的 ZIP 压缩方法：${String(method)}`);
    }
    const modifiedAt = deterministic ? fixedDate : (entry.modifiedAt ?? new Date());
    return { posix, isDirectory, rawBuf, method, modifiedAt };
  });

  if (deterministic) {
    normalized.sort((a, b) => (a.posix < b.posix ? -1 : a.posix > b.posix ? 1 : 0));
  }

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const item of normalized) {
    const nameBuf = Buffer.from(item.posix, 'utf8');
    const crc = zlibCrc32(item.rawBuf) >>> 0;
    const compressedBuf =
      item.method === ZIP_METHOD_DEFLATE ? deflateRawSync(item.rawBuf) : item.rawBuf;
    const { dosTime, dosDate } = toDosDateTime(item.modifiedAt);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(item.method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(item.rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(item.method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(item.rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(item.isDirectory ? 0x10 : 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compressedBuf);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralDirSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw validationError('无效的 ZIP 归档：未找到中央目录结束记录（EOCD）');
}

/**
 * 解析 ZIP 缓冲区，执行 Zip-Slip、Zip Bomb 与压缩方法校验，返回可按需校验 CRC-32 解压的条目列表。
 */
export function parseZip(buf: Buffer, options: ZipReadOptions = {}): ZipParsedEntry[] {
  const maxEntries = options.maxEntries ?? DEFAULT_ZIP_MAX_ENTRIES;
  const maxSingleFileBytes = options.maxSingleFileBytes ?? DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES;
  const maxTotalUncompressedBytes =
    options.maxTotalUncompressedBytes ?? DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES;
  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_ZIP_MAX_COMPRESSION_RATIO;

  if (buf.length < 22) {
    throw validationError('无效的 ZIP 归档：文件过小');
  }
  const eocdOffset = findEocdOffset(buf);
  const diskNo = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  if (diskNo !== 0 || cdDisk !== 0) {
    throw validationError('不支持分卷 ZIP 归档');
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > maxEntries) {
    throw validationError(`归档条目数超出安全上限（${totalEntries} > ${maxEntries}）`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw validationError('ZIP 中央目录偏移或大小越界');
  }

  const entries: ZipParsedEntry[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw validationError('ZIP 中央目录记录截断');
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== 0x02014b50) {
      throw validationError('ZIP 中央目录记录签名无效');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const dosTime = buf.readUInt16LE(cursor + 12);
    const dosDate = buf.readUInt16LE(cursor + 14);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedBytes = buf.readUInt32LE(cursor + 20);
    const uncompressedBytes = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw validationError('ZIP 中央目录变长字段越界');
    }

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const name = normalizeAndValidateZipEntryName(rawName);
    const isDirectory = name.endsWith('/') || (externalAttrs & 0x10) !== 0;

    if ((flags & 0x0001) !== 0) {
      throw validationError(`不支持加密的 ZIP 条目：${name}`);
    }
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw validationError(`不支持的 ZIP 压缩方法（${method}）：${name}`);
    }
    if (uncompressedBytes > maxSingleFileBytes) {
      throw validationError(
        `归档单文件大小超出上限（${uncompressedBytes} > ${maxSingleFileBytes}）：${name}`,
      );
    }
    totalUncompressed += uncompressedBytes;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw validationError(
        `归档解压总大小超出安全上限（>${maxTotalUncompressedBytes} 字节）`,
      );
    }
    if (
      compressedBytes > 0 &&
      uncompressedBytes > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
      uncompressedBytes / compressedBytes > maxCompressionRatio
    ) {
      throw validationError(`归档压缩比异常（疑似 Zip Bomb）：${name}`);
    }

    const extractBytes = (): Buffer => {
      if (localHeaderOffset + 30 > cdOffset) {
        throw validationError(`ZIP 本地文件头越界：${name}`);
      }
      if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw validationError(`ZIP 本地文件头签名无效：${name}`);
      }
      const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedBytes;
      if (dataEnd > cdOffset) {
        throw validationError(`ZIP 压缩数据越界：${name}`);
      }
      const compressedSlice = buf.subarray(dataStart, dataEnd);
      let out: Buffer;
      if (method === ZIP_METHOD_STORE) {
        if (compressedSlice.length !== uncompressedBytes) {
          throw validationError(`STORE 条目长度不一致：${name}`);
        }
        out = Buffer.from(compressedSlice);
      } else {
        const maxOutputLength = Math.min(uncompressedBytes, maxSingleFileBytes);
        try {
          out = inflateRawSync(compressedSlice, { maxOutputLength });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw validationError(`DEFLATE 解压失败或超出声明大小（${msg}）：${name}`);
        }
        if (out.length !== uncompressedBytes) {
          throw validationError(
            `归档条目解压后大小与声明不符（${out.length} !== ${uncompressedBytes}）：${name}`,
          );
        }
      }
      const actualCrc = zlibCrc32(out) >>> 0;
      if (actualCrc !== expectedCrc >>> 0) {
        throw validationError(
          `归档条目 CRC-32 校验失败（期望 ${expectedCrc >>> 0}，实际 ${actualCrc}）：${name}`,
        );
      }
      return out;
    };

    entries.push({
      name,
      isDirectory,
      method,
      crc32: expectedCrc >>> 0,
      compressedBytes,
      uncompressedBytes,
      modifiedAt: fromDosDateTime(dosTime, dosDate),
      extractBytes,
    });
    cursor = nextCursor;
  }

  return entries;
}

function ensureDirWithTracking(
  destRootReal: string,
  dirPath: string,
  createdDirs: string[],
): number {
  const rel = path.relative(destRootReal, dirPath);
  if (rel === '') return 0;
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = destRootReal;
  let newDirCount = 0;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) {
      fs.mkdirSync(cursor);
      createdDirs.push(cursor);
      newDirCount += 1;
    } else {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw validationError(`解压路径存在冲突文件或符号链接：${cursor}`);
      }
    }
  }
  return newDirCount;
}

/**
 * 安全解压 ZIP 到目标目录（先全量校验路径、重复项、磁盘冲突与解压字节预算，再逐个防符号链接逃逸落盘；
 * 任一步失败自动回滚本次新建文件与目录，保证零残留）。
 */
export function extractZipToDir(
  buf: Buffer,
  destDir: string,
  options: ZipReadOptions = {},
): ZipExtractResult {
  const maxTotalUncompressedBytes =
    options.maxTotalUncompressedBytes ?? DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES;
  const overwrite = options.overwrite === true;
  const entries = parseZip(buf, options);
  const resolvedDest = path.resolve(destDir);
  const destExistedBefore = fs.existsSync(resolvedDest);
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];

  try {
    if (!destExistedBefore) {
      fs.mkdirSync(resolvedDest, { recursive: true });
    }
    const destRootReal = fs.realpathSync(resolvedDest);
    assertNoSymlinkEscape(destRootReal, destRootReal);

    const seenTargets = new Set<string>();
    const planned: Array<{ entry: ZipParsedEntry; targetPath: string; content: Buffer | null }> = [];
    let actualTotalBytes = 0;

    for (const entry of entries) {
      const targetPath = assertResolvedInsideDest(destRootReal, entry.name);
      const targetKey = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
      if (seenTargets.has(targetKey)) {
        throw validationError(`归档内存在重复或大小写冲突的路径条目：${entry.name}`);
      }
      seenTargets.add(targetKey);

      const content = entry.isDirectory ? null : entry.extractBytes();
      if (content) {
        actualTotalBytes += content.length;
        if (actualTotalBytes > maxTotalUncompressedBytes) {
          throw validationError(
            `归档实际解压总大小超出安全上限（>${maxTotalUncompressedBytes} 字节）`,
          );
        }
      }
      planned.push({ entry, targetPath, content });
    }

    // 写盘前预检磁盘已有同名文件/冲突，拒绝静默覆盖
    for (const item of planned) {
      if (item.entry.isDirectory) {
        if (fs.existsSync(item.targetPath)) {
          const st = fs.lstatSync(item.targetPath);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw validationError(`目标路径已存在非目录文件或符号链接：${item.entry.name}`);
          }
        }
      } else if (!overwrite && fs.existsSync(item.targetPath)) {
        throw validationError(`目标位置已存在同名文件，拒绝覆盖：${item.entry.name}`);
      }
    }

    let extractedDirs = 0;
    let extractedFiles = 0;
    for (const item of planned) {
      if (item.entry.isDirectory) {
        assertNoSymlinkEscape(destRootReal, item.targetPath);
        extractedDirs += ensureDirWithTracking(destRootReal, item.targetPath, createdDirs);
        continue;
      }
      const parentDir = path.dirname(item.targetPath);
      assertNoSymlinkEscape(destRootReal, parentDir);
      ensureDirWithTracking(destRootReal, parentDir, createdDirs);
      assertNoSymlinkEscape(destRootReal, item.targetPath);
      // S27：独占创建成功后、写内容前即登记回滚归属，写盘中途异常也能完整清除当前半成品
      const existedBefore = overwrite && fs.existsSync(item.targetPath);
      const fd = fs.openSync(item.targetPath, overwrite ? 'w' : 'wx');
      if (!existedBefore) {
        createdFiles.push(item.targetPath);
      }
      try {
        fs.writeFileSync(fd, item.content!);
      } finally {
        fs.closeSync(fd);
      }
      extractedFiles += 1;
    }

    return { extractedFiles, extractedDirs };
  } catch (err) {
    for (const filePath of createdFiles.reverse()) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore rollback error
      }
    }
    for (const dirPath of createdDirs.reverse()) {
      try {
        if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
          fs.rmdirSync(dirPath);
        }
      } catch {
        // ignore rollback error
      }
    }
    if (!destExistedBefore) {
      try {
        if (fs.existsSync(resolvedDest) && fs.readdirSync(resolvedDest).length === 0) {
          fs.rmdirSync(resolvedDest);
        }
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }
}
