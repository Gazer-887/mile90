import { t } from '../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validationError } from '../core/errors.js';
import {
  win32CleanStagedNonceDir,
  win32LockedStageFile,
  win32ReleaseStagedFilePin,
} from '../core/security/index.js';

export const MAX_WORKBENCH_DRAG_BYTES = 64 * 1024 * 1024;
const DEFAULT_DRAG_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_DRAG_ENTRIES = 8;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;
const NONCE_DIR_RE = /^[a-f0-9]{32}$/;

async function awaitWithDeadline(promise: Promise<unknown>, deadlineMs: number): Promise<boolean> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return false;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const STAGING_MANIFEST_FILE = '.drag-staging-manifest.json';
const MAX_MANIFEST_BYTES = 256 * 1024;

interface StagedDragRecord {
  nonce: string;
  fileName: string;
  stagedPath: string;
  stagedDev: string;
  stagedIno: string;
  nonceDirDev: string;
  nonceDirIno: string;
  sourceCanonical: string;
  workspaceRootReal: string;
  createdAt: number;
}

interface PersistedStagedEntry {
  nonce: string;
  fileName: string;
  stagedDev: string;
  stagedIno: string;
  nonceDirDev: string;
  nonceDirIno: string;
}

type ManifestReadResult =
  | { status: 'missing'; entries: [] }
  | { status: 'ok'; entries: PersistedStagedEntry[] }
  | { status: 'unreadable'; reason: string };

interface NonceCleanupResult {
  cleaned: boolean;
  retryable: boolean;
  reason?: string;
}

function pathsEqualPlatform(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isSafeLeafName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/\0]/.test(name)
  );
}

function assertNoReparseAncestors(absTarget: string): void {
  const parsed = path.parse(absTarget);
  const root = parsed.root;
  const rel = absTarget.slice(root.length);
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw validationError(t('errors.drag.stagingContainsLink'));
    }
  }
}

export function removeNonceDirFallback(
  rootReal: string,
  expectedRootIdentity: string,
  dirName: string,
  expectedFileName: string,
  expected?: { fileDev?: string; fileIno?: string; dirDev?: string; dirIno?: string },
): NonceCleanupResult {
  if (!NONCE_DIR_RE.test(dirName) || !isSafeLeafName(expectedFileName)) {
    return { cleaned: false, retryable: false, reason: 'INVALID_FALLBACK_TARGET' };
  }
  if (
    !expected ||
    typeof expected.dirDev !== 'string' ||
    expected.dirDev.length === 0 ||
    typeof expected.dirIno !== 'string' ||
    expected.dirIno.length === 0 ||
    typeof expected.fileDev !== 'string' ||
    expected.fileDev.length === 0 ||
    typeof expected.fileIno !== 'string' ||
    expected.fileIno.length === 0
  ) {
    return { cleaned: false, retryable: false, reason: 'MISSING_FALLBACK_IDENTITY' };
  }
  try {
    const rootStat = fs.lstatSync(rootReal, { bigint: true });
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      `${rootStat.dev}:${rootStat.ino}` !== expectedRootIdentity
    ) {
      return { cleaned: false, retryable: false, reason: 'CLEAN_ROOT_IDENTITY_MISMATCH' };
    }
    const nonceDir = path.join(rootReal, dirName);
    let dirStat: fs.BigIntStats;
    try {
      dirStat = fs.lstatSync(nonceDir, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { cleaned: true, retryable: false };
      }
      return { cleaned: false, retryable: true, reason: err instanceof Error ? err.message : String(err) };
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { cleaned: false, retryable: false, reason: 'NONCE_DIR_NOT_PLAIN_DIR' };
    }
    if (`${dirStat.dev}:${dirStat.ino}` !== `${expected.dirDev}:${expected.dirIno}`) {
      return { cleaned: false, retryable: false, reason: 'NONCE_DIR_IDENTITY_MISMATCH' };
    }
    const childPath = path.join(nonceDir, expectedFileName);
    try {
      const childStat = fs.lstatSync(childPath, { bigint: true });
      if (childStat.isSymbolicLink() || !childStat.isFile() || childStat.nlink !== 1n) {
        return { cleaned: false, retryable: false, reason: 'STAGE_FILE_NOT_PLAIN_SINGLE_LINK' };
      }
      if (`${childStat.dev}:${childStat.ino}` !== `${expected.fileDev}:${expected.fileIno}`) {
        return { cleaned: false, retryable: false, reason: 'STAGE_FILE_IDENTITY_MISMATCH' };
      }
      fs.unlinkSync(childPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        return { cleaned: false, retryable: true, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    fs.rmdirSync(nonceDir);
    return { cleaned: true, retryable: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { cleaned: true, retryable: false };
    }
    return { cleaned: false, retryable: true, reason: err instanceof Error ? err.message : String(err) };
  }
}

function assertSafeLeafName(filePath: string): string {
  const leaf = path.basename(filePath);
  if (!isSafeLeafName(leaf)) {
    throw validationError(t('errors.drag.nameUnknown'));
  }
  return leaf;
}

/**
 * 为 Win32 `webContents.startDrag` 维护应用私有的只读暂存副本：
 * 在内核祖先目录锁与独占读取校验后落盘，并持续保持只读驻留句柄锁定（仅允许 `FILE_SHARE_READ`）与 SHA-256 校验，
 * 且在启动清理、过期淘汰、超时回收与退出时均通过受控清单与预期文件身份锁执行无竞态清理。
 */
export class WorkbenchDragStager {
  readonly rootReal: string;
  private readonly rootDev: string;
  private readonly rootIno: string;
  private readonly rootIdentity: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly stageTimeoutMs?: number;
  private readonly disposeTimeoutMs: number;
  private readonly stageHoldCopyMs?: number;
  private readonly records: StagedDragRecord[] = [];
  private readonly persistedEntries = new Map<string, PersistedStagedEntry>();
  private manifestUnreadable = false;
  private pruneTimer: NodeJS.Timeout | null = null;
  private pruneInFlight: Promise<void> | null = null;
  private readonly startupCleanPromise: Promise<void> | null = null;
  private startupCleanInFlight = false;
  private startupManifestHydrated = false;
  private readonly inFlightStageOps = new Set<Promise<void>>();
  private readonly inFlightReleaseOps = new Set<Promise<void>>();
  private readonly pendingLateStageOps = new Set<Promise<void>>();
  private disposed = false;

  constructor(
    stagingRootDir: string,
    options?: {
      ttlMs?: number;
      maxEntries?: number;
      cleanExisting?: boolean;
      stageTimeoutMs?: number;
      disposeTimeoutMs?: number;
      stageHoldCopyMs?: number;
    },
  ) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_DRAG_TTL_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_DRAG_ENTRIES;
    this.stageTimeoutMs = options?.stageTimeoutMs;
    this.disposeTimeoutMs = options?.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS;
    this.stageHoldCopyMs = options?.stageHoldCopyMs;
    const absRoot = path.resolve(stagingRootDir);
    assertNoReparseAncestors(absRoot);
    fs.mkdirSync(absRoot, { recursive: true });
    assertNoReparseAncestors(absRoot);
    const lstat = fs.lstatSync(absRoot, { bigint: true });
    const rootReal = fs.realpathSync.native(absRoot);
    const matchesAbs = pathsEqualPlatform(rootReal, absRoot);
    if (!lstat.isDirectory() || lstat.isSymbolicLink() || !matchesAbs) {
      throw validationError(t('errors.drag.stagingRootInvalid'));
    }
    this.rootReal = rootReal;
    this.rootDev = lstat.dev.toString();
    this.rootIno = lstat.ino.toString();
    this.rootIdentity = `${this.rootDev}:${this.rootIno}`;
    if (options?.cleanExisting !== false) {
      this.startupCleanInFlight = true;
      this.startupCleanPromise = this.cleanExistingAsync().catch(() => undefined);
    } else {
      this.startupManifestHydrated = true;
    }
  }

  private assertRootStillMatches(): void {
    const rootStat = fs.lstatSync(this.rootReal, { bigint: true });
    const liveReal = fs.realpathSync.native(this.rootReal);
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      `${rootStat.dev}:${rootStat.ino}` !== this.rootIdentity ||
      !pathsEqualPlatform(liveReal, this.rootReal)
    ) {
      throw validationError(t('errors.drag.stagingRootChanged'));
    }
  }

  private readManifestSafe(): ManifestReadResult {
    try {
      this.assertRootStillMatches();
      const manifestPath = path.join(this.rootReal, STAGING_MANIFEST_FILE);
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(manifestPath, { bigint: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { status: 'missing', entries: [] };
        }
        return { status: 'unreadable', reason: err instanceof Error ? err.message : String(err) };
      }
      if (
        st.isSymbolicLink() ||
        !st.isFile() ||
        st.nlink !== 1n ||
        st.size > BigInt(MAX_MANIFEST_BYTES)
      ) {
        return { status: 'unreadable', reason: 'MANIFEST_INVALID_STAT' };
      }
      const realManifest = fs.realpathSync.native(manifestPath);
      if (!pathsEqualPlatform(realManifest, manifestPath)) {
        return { status: 'unreadable', reason: 'MANIFEST_REALPATH_MISMATCH' };
      }
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 'unreadable', reason: 'MANIFEST_INVALID_JSON_OBJECT' };
      }
      const doc = parsed as { version?: unknown; rootIdentity?: unknown; entries?: unknown };
      if (doc.version !== 1 || doc.rootIdentity !== this.rootIdentity || !Array.isArray(doc.entries)) {
        return { status: 'unreadable', reason: 'MANIFEST_INVALID_SCHEMA' };
      }
      const out: PersistedStagedEntry[] = [];
      for (const item of doc.entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const candidate = item as Record<string, unknown>;
        if (
          typeof candidate.nonce !== 'string' ||
          !NONCE_DIR_RE.test(candidate.nonce) ||
          typeof candidate.fileName !== 'string' ||
          !isSafeLeafName(candidate.fileName)
        ) {
          continue;
        }
        const stagedDev =
          typeof candidate.stagedDev === 'string' && candidate.stagedDev.length > 0
            ? candidate.stagedDev
            : undefined;
        const stagedIno =
          typeof candidate.stagedIno === 'string' && candidate.stagedIno.length > 0
            ? candidate.stagedIno
            : undefined;
        const nonceDirDev =
          typeof candidate.nonceDirDev === 'string' && candidate.nonceDirDev.length > 0
            ? candidate.nonceDirDev
            : undefined;
        const nonceDirIno =
          typeof candidate.nonceDirIno === 'string' && candidate.nonceDirIno.length > 0
            ? candidate.nonceDirIno
            : undefined;
        if (!stagedDev || !stagedIno || !nonceDirDev || !nonceDirIno) {
          continue;
        }
        out.push({
          nonce: candidate.nonce,
          fileName: candidate.fileName,
          stagedDev,
          stagedIno,
          nonceDirDev,
          nonceDirIno,
        });
      }
      return { status: 'ok', entries: out };
    } catch (err) {
      return { status: 'unreadable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private syncManifestSafe(): void {
    this.assertRootStillMatches();
    if (this.startupCleanInFlight && !this.startupManifestHydrated) {
      if (this.persistedEntries.size === 0) {
        return;
      }
      const preRead = this.readManifestSafe();
      if (preRead.status === 'unreadable') {
        this.manifestUnreadable = true;
        throw validationError(t('errors.drag.stagingManifestUnreadable'));
      }
      if (preRead.status === 'ok') {
        for (const existingEntry of preRead.entries) {
          if (!this.persistedEntries.has(existingEntry.nonce)) {
            this.persistedEntries.set(existingEntry.nonce, existingEntry);
          }
        }
      }
      this.startupManifestHydrated = true;
    }
    if (this.manifestUnreadable) {
      if (this.persistedEntries.size === 0) {
        return;
      }
      const reread = this.readManifestSafe();
      if (reread.status === 'unreadable') {
        throw validationError(t('errors.drag.stagingManifestUnreadable'));
      }
      if (reread.status === 'ok') {
        for (const existingEntry of reread.entries) {
          if (!this.persistedEntries.has(existingEntry.nonce)) {
            this.persistedEntries.set(existingEntry.nonce, existingEntry);
          }
        }
      }
      this.manifestUnreadable = false;
    }
    const manifestPath = path.join(this.rootReal, STAGING_MANIFEST_FILE);
    if (this.persistedEntries.size === 0) {
      try {
        const st = fs.lstatSync(manifestPath, { bigint: true });
        if (!st.isSymbolicLink() && st.isFile() && st.nlink === 1n) {
          fs.unlinkSync(manifestPath);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
      return;
    }
    try {
      const existingStat = fs.lstatSync(manifestPath, { bigint: true });
      if (existingStat.isSymbolicLink() || !existingStat.isFile() || existingStat.nlink !== 1n) {
        throw validationError(t('errors.drag.stagingManifestInvalid'));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    const tmpPath = path.join(
      this.rootReal,
      `.drag-staging-manifest.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    const payload = JSON.stringify({
      version: 1,
      rootIdentity: this.rootIdentity,
      entries: [...this.persistedEntries.values()],
    });
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tmpPath, manifestPath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
      throw err;
    }
  }

  private syncManifestBestEffort(): void {
    try {
      this.syncManifestSafe();
    } catch {
      // ignore best-effort manifest cleanup errors
    }
  }

  async waitUntilReady(): Promise<void> {
    if (this.startupCleanPromise) {
      await this.startupCleanPromise;
    }
  }

  hasPendingCleanupWork(): boolean {
    return (
      this.records.length > 0 ||
      this.inFlightStageOps.size > 0 ||
      this.inFlightReleaseOps.size > 0 ||
      this.pendingLateStageOps.size > 0 ||
      this.pruneInFlight !== null ||
      this.startupCleanInFlight
    );
  }

  private async cleanExistingAsync(): Promise<void> {
    try {
      const manifestRead = this.readManifestSafe();
      if (manifestRead.status === 'unreadable') {
        this.manifestUnreadable = true;
        this.startupManifestHydrated = true;
        return;
      }
      this.manifestUnreadable = false;
      if (manifestRead.status === 'missing') {
        this.startupManifestHydrated = true;
        if (this.persistedEntries.size > 0) {
          this.syncManifestBestEffort();
        }
        return;
      }
      for (const entry of manifestRead.entries) {
        if (!this.persistedEntries.has(entry.nonce)) {
          this.persistedEntries.set(entry.nonce, entry);
        }
      }
      this.startupManifestHydrated = true;
      for (const entry of manifestRead.entries) {
        if (this.disposed) {
          break;
        }
        let res: NonceCleanupResult = { cleaned: true, retryable: false };
        if (process.platform === 'win32') {
          if (entry.stagedDev && entry.stagedIno && entry.nonceDirDev && entry.nonceDirIno) {
            res = await win32CleanStagedNonceDir(this.rootReal, entry.nonce, this.rootDev, this.rootIno, {
              fileName: entry.fileName,
              dev: entry.stagedDev,
              ino: entry.stagedIno,
              dirDev: entry.nonceDirDev,
              dirIno: entry.nonceDirIno,
            });
          } else {
            res = { cleaned: false, retryable: false, reason: 'MISSING_PERSISTED_IDENTITY' };
          }
        } else {
          res = removeNonceDirFallback(this.rootReal, this.rootIdentity, entry.nonce, entry.fileName, {
            fileDev: entry.stagedDev,
            fileIno: entry.stagedIno,
            dirDev: entry.nonceDirDev,
            dirIno: entry.nonceDirIno,
          });
        }
        if (res.cleaned || !res.retryable) {
          this.persistedEntries.delete(entry.nonce);
        }
      }
      if (!this.disposed) {
        this.syncManifestBestEffort();
      }
    } finally {
      this.startupCleanInFlight = false;
    }
  }

  private clearPruneTimer(): void {
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer);
      this.pruneTimer = null;
    }
  }

  private scheduleNextPrune(): void {
    this.clearPruneTimer();
    if (this.disposed || this.records.length === 0) return;
    const delay = Math.max(1, this.records[0]!.createdAt + this.ttlMs - Date.now());
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      void this.pruneExpiredAsync();
    }, delay);
    this.pruneTimer.unref?.();
  }

  private async releaseAndRemove(
    record: Pick<
      StagedDragRecord,
      'nonce' | 'fileName' | 'stagedDev' | 'stagedIno' | 'nonceDirDev' | 'nonceDirIno'
    >,
  ): Promise<void> {
    let cleanupResult: NonceCleanupResult = { cleaned: true, retryable: false };
    try {
      await win32ReleaseStagedFilePin(record.nonce).catch(() => undefined);
      if (process.platform === 'win32') {
        if (
          record.fileName &&
          record.stagedDev &&
          record.stagedIno &&
          record.nonceDirDev &&
          record.nonceDirIno
        ) {
          cleanupResult = await win32CleanStagedNonceDir(
            this.rootReal,
            record.nonce,
            this.rootDev,
            this.rootIno,
            {
              fileName: record.fileName,
              dev: record.stagedDev,
              ino: record.stagedIno,
              dirDev: record.nonceDirDev,
              dirIno: record.nonceDirIno,
            },
          );
        } else {
          cleanupResult = { cleaned: false, retryable: false, reason: 'MISSING_STAGE_IDENTITY' };
        }
      } else if (
        record.fileName &&
        record.stagedDev &&
        record.stagedIno &&
        record.nonceDirDev &&
        record.nonceDirIno
      ) {
        cleanupResult = removeNonceDirFallback(
          this.rootReal,
          this.rootIdentity,
          record.nonce,
          record.fileName,
          {
            fileDev: record.stagedDev,
            fileIno: record.stagedIno,
            dirDev: record.nonceDirDev,
            dirIno: record.nonceDirIno,
          },
        );
      } else {
        cleanupResult = { cleaned: false, retryable: false, reason: 'MISSING_STAGE_IDENTITY' };
      }
    } finally {
      if (cleanupResult.cleaned || !cleanupResult.retryable) {
        this.persistedEntries.delete(record.nonce);
      }
      this.syncManifestBestEffort();
    }
  }

  private async pruneExpiredAsync(): Promise<void> {
    if (this.pruneInFlight) {
      await this.pruneInFlight;
      return;
    }
    const run = async () => {
      const nowMs = Date.now();
      while (this.records.length > 0 && nowMs - this.records[0]!.createdAt >= this.ttlMs) {
        const oldest = this.records.shift()!;
        await this.releaseAndRemove(oldest);
      }
      this.scheduleNextPrune();
    };
    this.pruneInFlight = run();
    try {
      await this.pruneInFlight;
    } finally {
      this.pruneInFlight = null;
    }
  }

  private async trimToLimitAsync(): Promise<void> {
    while (this.records.length > this.maxEntries) {
      const oldest = this.records.shift()!;
      await this.releaseAndRemove(oldest);
    }
  }

  async stageFile(options: {
    targetCanonical: string;
    workspaceRootReal: string;
  }): Promise<{ stagedPath: string; sizeBytes: number }> {
    if (this.disposed) {
      throw validationError(t('errors.drag.stagingStopped'));
    }
    let releaseOp!: () => void;
    const opPromise = new Promise<void>((resolve) => {
      releaseOp = resolve;
    });
    this.inFlightStageOps.add(opPromise);
    try {
      await this.waitUntilReady();
      if (this.disposed) {
        throw validationError(t('errors.drag.stagingStopped'));
      }
      await this.pruneExpiredAsync();
      if (this.disposed) {
        throw validationError(t('errors.drag.stagingStopped'));
      }
      const nowMs = Date.now();
      const nonce = crypto.randomUUID().replace(/-/g, '');
      const fileName = assertSafeLeafName(options.targetCanonical);
      let stagedResult: {
        stagedPath: string;
        sizeBytes: number;
        stagedDev: string;
        stagedIno: string;
        nonceDirDev: string;
        nonceDirIno: string;
      } | null = null;
      let committedRecord: StagedDragRecord | null = null;
      let hasPendingLate = false;
      let earlyIdentity: {
        stagedDev: string;
        stagedIno: string;
        nonceDirDev: string;
        nonceDirIno: string;
      } | null = null;
      try {
        const staged = await win32LockedStageFile({
          targetCanonical: options.targetCanonical,
          workspaceRootReal: options.workspaceRootReal,
          isCrossWorkspace: false,
          destRootCanonical: this.rootReal,
          destRootDev: this.rootDev,
          destRootIno: this.rootIno,
          destRelSegments: [nonce, fileName],
          maxBytes: MAX_WORKBENCH_DRAG_BYTES,
          pinId: nonce,
          timeoutMs: this.stageTimeoutMs,
          holdCopyMs: this.stageHoldCopyMs,
          onEarlyStageIdentity: (id) => {
            if (this.disposed) {
              throw validationError(t('errors.drag.stagingStopped'));
            }
            this.persistedEntries.set(nonce, {
              nonce,
              fileName,
              stagedDev: id.stagedDev,
              stagedIno: id.stagedIno,
              nonceDirDev: id.nonceDirDev,
              nonceDirIno: id.nonceDirIno,
            });
            try {
              this.syncManifestSafe();
              earlyIdentity = id;
            } catch (manifestErr) {
              this.persistedEntries.delete(nonce);
              throw manifestErr;
            }
          },
          onLateStagePending: (lateDone) => {
            hasPendingLate = true;
            this.pendingLateStageOps.add(lateDone);
            void lateDone.finally(() => {
              this.pendingLateStageOps.delete(lateDone);
            });
          },
          onLateStageComplete: async (late) => {
            this.persistedEntries.set(nonce, {
              nonce,
              fileName,
              stagedDev: late.stagedDev,
              stagedIno: late.stagedIno,
              nonceDirDev: late.nonceDirDev,
              nonceDirIno: late.nonceDirIno,
            });
            this.syncManifestBestEffort();
            let finishLate!: () => void;
            const latePromise = new Promise<void>((resolve) => {
              finishLate = resolve;
            });
            this.inFlightReleaseOps.add(latePromise);
            try {
              await this.releaseAndRemove({
                nonce,
                fileName,
                stagedDev: late.stagedDev,
                stagedIno: late.stagedIno,
                nonceDirDev: late.nonceDirDev,
                nonceDirIno: late.nonceDirIno,
              });
            } finally {
              this.inFlightReleaseOps.delete(latePromise);
              finishLate();
            }
          },
          onLateStageFailed: async () => {
            if (earlyIdentity) {
              const failedEarly: {
                stagedDev: string;
                stagedIno: string;
                nonceDirDev: string;
                nonceDirIno: string;
              } = earlyIdentity;
              await this.releaseAndRemove({
                nonce,
                fileName,
                stagedDev: failedEarly.stagedDev,
                stagedIno: failedEarly.stagedIno,
                nonceDirDev: failedEarly.nonceDirDev,
                nonceDirIno: failedEarly.nonceDirIno,
              });
            }
          },
        });
        stagedResult = {
          stagedPath: staged.stagedPath,
          sizeBytes: staged.sizeBytes,
          stagedDev: staged.stagedDev,
          stagedIno: staged.stagedIno,
          nonceDirDev: staged.nonceDirDev,
          nonceDirIno: staged.nonceDirIno,
        };
        this.persistedEntries.set(nonce, {
          nonce,
          fileName,
          stagedDev: staged.stagedDev,
          stagedIno: staged.stagedIno,
          nonceDirDev: staged.nonceDirDev,
          nonceDirIno: staged.nonceDirIno,
        });
        this.syncManifestSafe();
        if (this.disposed) {
          throw validationError(t('errors.drag.stagingStopped'));
        }
        committedRecord = {
          nonce,
          fileName,
          stagedPath: staged.stagedPath,
          stagedDev: staged.stagedDev,
          stagedIno: staged.stagedIno,
          nonceDirDev: staged.nonceDirDev,
          nonceDirIno: staged.nonceDirIno,
          sourceCanonical: options.targetCanonical,
          workspaceRootReal: options.workspaceRootReal,
          createdAt: nowMs,
        };
        this.records.push(committedRecord);
        await this.trimToLimitAsync();
        if (this.disposed) {
          throw validationError(t('errors.drag.stagingStopped'));
        }
        this.scheduleNextPrune();
        return { stagedPath: staged.stagedPath, sizeBytes: staged.sizeBytes };
      } catch (err) {
        if (committedRecord) {
          const recIdx = this.records.indexOf(committedRecord);
          if (recIdx >= 0) {
            this.records.splice(recIdx, 1);
          }
        }
        if (stagedResult !== null) {
          await this.releaseAndRemove({
            nonce,
            fileName,
            stagedDev: stagedResult.stagedDev,
            stagedIno: stagedResult.stagedIno,
            nonceDirDev: stagedResult.nonceDirDev,
            nonceDirIno: stagedResult.nonceDirIno,
          });
        } else if (!hasPendingLate) {
          if (earlyIdentity !== null) {
            const earlyForCleanup: {
              stagedDev: string;
              stagedIno: string;
              nonceDirDev: string;
              nonceDirIno: string;
            } = earlyIdentity;
            await this.releaseAndRemove({
              nonce,
              fileName,
              stagedDev: earlyForCleanup.stagedDev,
              stagedIno: earlyForCleanup.stagedIno,
              nonceDirDev: earlyForCleanup.nonceDirDev,
              nonceDirIno: earlyForCleanup.nonceDirIno,
            });
          } else {
            await win32ReleaseStagedFilePin(nonce).catch(() => undefined);
          }
        }
        throw err;
      }
    } finally {
      this.inFlightStageOps.delete(opPromise);
      releaseOp();
    }
  }

  resolveStagedSourcePath(
    rawPath: string,
  ): { sourceCanonical: string; workspaceRootReal: string } | null {
    const trimmed = rawPath.trim();
    if (!trimmed || this.records.length === 0) return null;
    let candidate = path.resolve(trimmed);
    try {
      candidate = fs.realpathSync.native(trimmed);
    } catch {
      // fall back to path.resolve when staged file is already missing/unreadable
    }
    const needle = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const rec = this.records[i]!;
      const stagedNorm =
        process.platform === 'win32' ? rec.stagedPath.toLowerCase() : rec.stagedPath;
      if (stagedNorm === needle) {
        return {
          sourceCanonical: rec.sourceCanonical,
          workspaceRootReal: rec.workspaceRootReal,
        };
      }
    }
    return null;
  }

  async releaseStagedPath(stagedPath: string): Promise<void> {
    const normalized = process.platform === 'win32' ? stagedPath.toLowerCase() : stagedPath;
    const idx = this.records.findIndex(
      (r) => (process.platform === 'win32' ? r.stagedPath.toLowerCase() : r.stagedPath) === normalized,
    );
    if (idx < 0) return;
    const [removed] = this.records.splice(idx, 1);
    this.scheduleNextPrune();
    if (!removed) return;
    let finishRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      finishRelease = resolve;
    });
    this.inFlightReleaseOps.add(releasePromise);
    try {
      await this.releaseAndRemove(removed);
    } finally {
      this.inFlightReleaseOps.delete(releasePromise);
      finishRelease();
    }
  }

  async disposeAsync(options?: { timeoutMs?: number }): Promise<void> {
    this.disposed = true;
    this.clearPruneTimer();
    const budgetMs = Math.max(1, options?.timeoutMs ?? this.disposeTimeoutMs);
    const deadline = Date.now() + budgetMs;
    if (this.startupCleanPromise) {
      const withinBudget = await awaitWithDeadline(
        this.startupCleanPromise.catch(() => undefined),
        deadline,
      );
      if (!withinBudget) {
        this.syncManifestBestEffort();
        return;
      }
    }
    while (
      Date.now() < deadline &&
      (this.inFlightStageOps.size > 0 ||
        this.inFlightReleaseOps.size > 0 ||
        this.pendingLateStageOps.size > 0 ||
        this.pruneInFlight !== null ||
        this.records.length > 0)
    ) {
      if (this.inFlightStageOps.size > 0) {
        if (!(await awaitWithDeadline(Promise.allSettled([...this.inFlightStageOps]), deadline))) {
          break;
        }
      }
      if (this.pendingLateStageOps.size > 0) {
        if (!(await awaitWithDeadline(Promise.allSettled([...this.pendingLateStageOps]), deadline))) {
          break;
        }
      }
      if (this.inFlightReleaseOps.size > 0) {
        if (!(await awaitWithDeadline(Promise.allSettled([...this.inFlightReleaseOps]), deadline))) {
          break;
        }
      }
      if (this.pruneInFlight) {
        if (!(await awaitWithDeadline(this.pruneInFlight.catch(() => undefined), deadline))) {
          break;
        }
      }
      while (this.records.length > 0 && Date.now() < deadline) {
        const item = this.records.pop()!;
        if (!(await awaitWithDeadline(this.releaseAndRemove(item), deadline))) {
          break;
        }
      }
    }
    this.syncManifestBestEffort();
  }

  dispose(): void {
    void this.disposeAsync();
  }
}
