import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ClockPort } from './clock.js';
import { systemClock } from './clock.js';
import { validationError } from './errors.js';
import { computeContentSha256, evaluatePath, safeReadFileWithHandle, type PathPolicyConfig } from './security/path-guard.js';
import type { FileChange } from '../shared/contracts.js';
import { t } from '../shared/i18n/index.js';

/**
 * 文件内容快照：回滚所需的原文备份。
 *
 * 设计约束（E-07 全类型回滚）：
 * - 工具写入或删除前备份原始字节，空文件也有记录。
 * - 单文件上限 2 MiB，超限不保存，调用方负责停止不安全操作。
 * - 只在本地数据目录保存，保留期 30 天。
 */
export const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
export const SNAPSHOT_RETENTION_DAYS = 30;

export interface SnapshotRef {
  /** 快照文件相对路径（相对快照根目录）。 */
  relPath: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

// 旧删除记录的 beforeHash 与快照可能来自同一个读取片段，两者相等也不能证明完整。
export function verifiedOriginal(
  change: Pick<FileChange, 'operation' | 'beforeHash'>,
  ref: SnapshotRef | null | undefined,
  store?: Pick<FileSnapshotStore, 'read'>,
): Buffer | null {
  if (change.operation === 'create' || !change.beforeHash) return null;
  if (!ref) {
    // 旧版未给空文件保存快照。只有完整覆写前的空摘要可以独立证明原件为空。
    return change.operation === 'modify' && change.beforeHash === computeContentSha256(Buffer.alloc(0))
      ? Buffer.alloc(0) : null;
  }
  if (ref.sha256 !== change.beforeHash || ref.sizeBytes > SNAPSHOT_MAX_BYTES || ref.sizeBytes < 0) return null;
  const marker = /\.full-(\d+)\.bin$/.exec(ref.relPath);
  if (marker ? marker[1] !== String(ref.sizeBytes) : change.operation === 'delete') return null;
  // 单条快照路径非法或读取异常只代表本条不可信，不得让整批预览失败。
  let bytes: Buffer | null | undefined;
  try { bytes = store?.read(ref.relPath); } catch { return null; }
  return bytes && bytes.length === ref.sizeBytes && computeContentSha256(bytes) === change.beforeHash ? bytes : null;
}

// 写入时的摘要可能由待写缓冲区计算。回读目标之后才允许返回成功或分叉。
export async function verifyRestoredFile(
  target: string, workspaceRoot: string, policy: PathPolicyConfig | undefined, original: Buffer,
): Promise<void> {
  const ev = evaluatePath(target, workspaceRoot, policy);
  if (ev.ok && ev.canonicalRealPath === target && !ev.isVaultPath && !ev.isHardHostBoundary) {
    const current = await safeReadFileWithHandle(ev, SNAPSHOT_MAX_BYTES);
    if (!current.truncated && current.sizeBytes === original.length && current.buffer.equals(original)) return;
  }
  throw validationError(t('errors.coreTools.restoreUnverified'));
}

export class FileSnapshotStore {
  private readonly rootDir: string;
  private readonly clock: ClockPort;

  constructor(options: { dataDir: string; clock?: ClockPort }) {
    this.rootDir = path.join(options.dataDir, 'snapshots');
    this.clock = options.clock ?? systemClock;
  }

  private ensureRoot(): void {
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  /** 只接受整份原件，空文件保留显式的零字节记录。 */
  save(buffer: Buffer, hint: string): SnapshotRef | null {
    if (buffer.length > SNAPSHOT_MAX_BYTES) {
      return null;
    }
    this.ensureRoot();
    const day = this.clock.nowIso().slice(0, 10);
    const dir = path.join(this.rootDir, day);
    fs.mkdirSync(dir, { recursive: true });
    const safeHint = hint.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || 'snap';
    const name = `${safeHint}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}.full-${buffer.length}.bin`;
    const absPath = path.join(dir, name);
    let fd: number | null = null;
    let created = false;
    try {
      // 只有排他打开成功拿到句柄，才证明 absPath 由本次调用新建；
      // 排他创建被拒（如 EEXIST/EACCES/EISDIR）时绝不删除既有路径。
      fd = fs.openSync(absPath, 'wx');
      created = true;
      let offset = 0;
      while (offset < buffer.length) {
        offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      if (!fs.readFileSync(absPath).equals(buffer)) throw validationError(t('errors.coreTools.snapshotFailed'));
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* 关闭失败不掩盖原始备份错误 */ }
      }
      if (created) {
        try { fs.rmSync(absPath, { force: true }); } catch { /* 清理失败不掩盖原始备份错误 */ }
      }
      throw error;
    }
    return {
      relPath: path.posix.join(day, name),
      sizeBytes: buffer.length,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      createdAt: this.clock.nowIso(),
    };
  }

  /** 读回快照原字节；不存在或损坏返回 null。 */
  read(relPath: string): Buffer | null {
    const absPath = this.resolveInside(relPath);
    if (absPath === null || !fs.existsSync(absPath)) {
      return null;
    }
    try {
      if (fs.statSync(absPath).size > SNAPSHOT_MAX_BYTES) return null;
      return fs.readFileSync(absPath);
    } catch {
      return null;
    }
  }

  /** 清理超过保留期的快照目录。 */
  pruneExpired(): number {
    if (!fs.existsSync(this.rootDir)) {
      return 0;
    }
    const cutoff = this.clock.nowMs() - SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const entry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(this.rootDir, entry.name);
      let expired: boolean;
      try {
        expired = fs.statSync(dirPath).mtimeMs < cutoff;
      } catch {
        continue;
      }
      if (!expired) continue;
      try {
        fs.rmSync(dirPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        // 清理失败不影响主流程
      }
    }
    return removed;
  }

  private resolveInside(relPath: string): string | null {
    const normalized = path.normalize(relPath);
    if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
      throw validationError('快照路径非法');
    }
    const absPath = path.join(this.rootDir, normalized);
    const rel = path.relative(this.rootDir, absPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    return absPath;
  }
}
