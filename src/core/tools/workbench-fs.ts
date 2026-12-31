import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FileChange,
  WorkbenchDiffInput,
  WorkbenchFileContent,
  WorkbenchReadFileInput,
  WorkbenchReadFileRawInput,
  WorkbenchReadTreeInput,
  WorkbenchTreeNode,
  WorkbenchWriteFileInput,
} from '../../shared/contracts.js';
import { CoreError, isCoreError, validationError } from '../errors.js';
import type { StoragePort, WorkbenchPort } from '../ports.js';
import {
  ExecutionGate,
  classifyProtectedPath,
  evaluatePath,
  isWorkspaceSqlitePreviewAllowed,
  redactSensitiveText,
  safeReadFileWithHandle,
  safeWriteFileWithHandle,
  type PathPolicyConfig,
} from '../security/index.js';
import { computeBoundedLineDiff, isBinaryBuffer } from './diff.js';
import { SNAPSHOT_MAX_BYTES, verifiedOriginal, verifyRestoredFile, type SnapshotRef } from '../snapshots.js';

export type WorkbenchFsPort = Pick<
  WorkbenchPort,
  'readFile' | 'readFileRaw' | 'writeFile' | 'readTree' | 'getDiff' | 'restoreFileChange'
>;

export interface CreateWorkbenchFsOptions {
  storage: Pick<
    StoragePort,
    'getSession' | 'listFileChanges' | 'listTurns' | 'createTurn' | 'updateTurn' | 'recordFileSnapshot'
  > & {
    getFileSnapshot?: (changeId: string) => {
      relPath: string;
      sizeBytes: number;
      sha256: string;
      createdAt: string;
    } | null;
  };
  gate?: ExecutionGate;
  policy?: PathPolicyConfig;
  maxReadBytes?: number;
  maxTreeEntries?: number;
  /** 内容快照读写（回滚与恢复前备份用）；仅注入 read 的旧夹具仍兼容。 */
  snapshots?: {
    read(relPath: string): Buffer | null;
    save?: (buffer: Buffer, hint: string) => SnapshotRef | null;
  };
  /** 恢复后回调（宿主用来落库 + 发事件）。 */
  onFileChange?: (change: FileChange) => void;
}

const DEFAULT_WORKBENCH_MAX_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_WORKBENCH_MAX_TREE_ENTRIES = 2_000;
const DEFAULT_WORKBENCH_MAX_DEPTH = 3;
const HARD_MAX_WORKBENCH_DEPTH = 12;

/**
 * 手工编辑没有 Agent 轮次，但 file_changes.turn_id 是 NOT NULL 外键。
 *
 * 关键在于：这条轮次**只是外键载体，不代表任何运行中的工作**，
 * 所以创建后立即置为 completed——绝不留一条长期 running 的记录。
 * （曾用常驻 running 占位，导致界面显示「正在执行 700+ 分钟」且停止键无效；
 *  running 是有语义的状态，不能拿来当占位符。）
 * 复用同一条，避免每次保存都堆轮次污染会话历史。
 */
function manualEditTurnId(
  storage: Pick<StoragePort, 'listTurns' | 'createTurn' | 'updateTurn'>,
  sessionId: string,
  nowIso: string,
): string {
  const id = `manual_${sessionId}`;
  const existing = storage.listTurns(sessionId).find((turn) => turn.id === id);
  if (existing) {
    // 历史版本可能留下了 running 状态的载体轮次，读取时顺手收敛为终态。
    if (existing.status === 'running' || existing.status === 'waitingApproval') {
      storage.updateTurn(id, { status: 'completed', endedAt: nowIso, error: null });
    }
    return id;
  }
  storage.createTurn({ id, sessionId, providerId: null, modelId: null });
  // createTurn 建出来是 running，立即收口：它不是一次真实执行。
  storage.updateTurn(id, { status: 'completed', endedAt: nowIso, error: null });
  return id;
}

/** 手工保存写盘成功后登记历史记录；落库失败时保留磁盘已生效语义并附快照线索。 */
export function recordAppliedManualFileChange(
  service: {
    recordManualFileChange: (change: FileChange) => FileChange;
    storage?: Pick<StoragePort, 'getFileSnapshot'>;
  },
  change: FileChange,
): FileChange {
  try {
    return service.recordManualFileChange(change);
  } catch (error) {
    let snapRelPath: string | null;
    try {
      snapRelPath = service.storage?.getFileSnapshot?.(change.id)?.relPath ?? null;
    } catch {
      snapRelPath = null;
    }
    const rawDetail = error instanceof Error ? error.message : String(error);
    const detail = snapRelPath ? `${rawDetail}; snapshot=${snapRelPath}` : rawDetail;
    throw new CoreError(
      'VALIDATION_ERROR',
      t('errors.coreTools.writeAppliedRecordFailed', { path: path.basename(change.path) }),
      { recoverable: false, detail, cause: error },
    );
  }
}

export function createWorkbenchFsPort(options: CreateWorkbenchFsOptions): WorkbenchFsPort {
  const gate =
    options.gate ??
    new ExecutionGate({
      service: {
        storage: options.storage,
        requestAndAuditApproval: async () => {
          throw validationError('工作台只读端口未绑定活跃轮次审批上下文');
        },
      },
      policy: options.policy,
    });
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_WORKBENCH_MAX_READ_BYTES;
  const maxTreeEntries = options.maxTreeEntries ?? DEFAULT_WORKBENCH_MAX_TREE_ENTRIES;
  const canSaveSnapshotRefs = () => typeof options.snapshots?.save === 'function' && typeof options.storage.recordFileSnapshot === 'function';
  const saveBackupBytes = (buffer: Buffer, hash: string, hint: string): SnapshotRef | null => {
    if (!canSaveSnapshotRefs()) return null;
    let saved: SnapshotRef | null;
    try { saved = options.snapshots!.save!(buffer, hint); }
    catch { throw validationError(t('errors.coreTools.snapshotFailed')); }
    if (!saved || saved.sizeBytes !== buffer.length || saved.sha256 !== hash) throw validationError(t('errors.coreTools.snapshotFailed'));
    return saved;
  };

  /** 共用读取实现：原文/脱敏两条通道只在是否脱敏上不同，路径守卫完全一致。 */
  const readWithRedaction = async (
    sessionId: string,
    rawPath: string,
    redact: boolean,
  ): Promise<WorkbenchFileContent> => {
    const auth = gate.authorizeWorkbenchRead({ sessionId, rawPath });
    const readRes = await safeReadFileWithHandle(auth.evaluation, maxReadBytes);
    if (isBinaryBuffer(readRes.buffer)) {
      return {
        path: readRes.canonicalRealPath,
        content: '',
        encoding: 'binary',
        truncated: readRes.truncated,
        sizeBytes: readRes.sizeBytes,
        sha256: readRes.sha256,
        redacted: false,
      };
    }
    const rawText = readRes.buffer.toString('utf8');
    const redaction = redact
      ? redactSensitiveText(rawText, { redactEnvAssignments: false })
      : { text: rawText, redactedCount: 0 };
    return {
      path: readRes.canonicalRealPath,
      content: redaction.text,
      encoding: 'utf-8',
      truncated: readRes.truncated,
      sizeBytes: readRes.sizeBytes,
      sha256: readRes.sha256,
      redacted: redaction.redactedCount > 0,
    };
  };

  return {
    async readFile(input: WorkbenchReadFileInput): Promise<WorkbenchFileContent> {
      // 默认通道服务界面预览与模型读取：内容做密钥脱敏。
      return readWithRedaction(input.sessionId, input.path, true);
    },

    async readFileRaw(input: WorkbenchReadFileRawInput): Promise<WorkbenchFileContent> {
      // 原文通道只给编辑器：不脱敏，否则保存会把真实密钥覆盖成占位符。
      // 路径守卫完全相同，Vault / 受保护 / 跨工作区照旧拦截。
      return readWithRedaction(input.sessionId, input.path, false);
    },

    async writeFile(input: WorkbenchWriteFileInput): Promise<FileChange> {
      const auth = gate.authorizeWorkbenchRead({
        sessionId: input.sessionId,
        rawPath: input.path,
      });
      const evaluation = auth.evaluation;
      if (!evaluation.canonicalRealPath) {
        throw new CoreError('VALIDATION_ERROR', '保存目标路径无法解析', {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.savePathUnresolved'),
        });
      }
      if (evaluation.isProtectedPath || evaluation.isVaultPath || evaluation.isCrossWorkspace) {
        throw new CoreError('VALIDATION_ERROR', '该路径不允许从编辑器保存，请走受控写入通道', {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.savePathDenied'),
        });
      }

      const before = await safeReadFileWithHandle(evaluation, maxReadBytes);
      if (isBinaryBuffer(before.buffer)) {
        throw new CoreError('VALIDATION_ERROR', '二进制文件不支持在编辑器中保存', {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.saveBinary'),
        });
      }
      if (before.truncated) {
        throw new CoreError('VALIDATION_ERROR', '文件超过编辑器读取上限，拒绝保存以免截断内容', {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.saveTruncated'),
        });
      }
      // 旧文本用于算差异；手工保存也要能在 Changes 里看清改了什么。
      const beforeText = before.buffer.toString('utf8');
      const contentBuf = Buffer.from(input.content, 'utf8');
      // 手工保存同样先备份原字节；Changes 面板对该记录展示恢复入口，不能只登记变更不留快照。
      const preSnap = saveBackupBytes(before.buffer, before.sha256, path.basename(input.path));
      let written: Awaited<ReturnType<typeof safeWriteFileWithHandle>>;
      try {
        written = await safeWriteFileWithHandle(evaluation, contentBuf, {
          expectedBeforeHash: input.expectedBeforeHash,
          allowCreateDirsInsideWorkspace: false,
        });
      } catch (error) {
        if (isCoreError(error) && (error.code === 'APPROVAL_MISMATCH' || error.code === 'APPROVAL_DENIED' || error.code === 'ABORTED')) {
          throw error;
        }
        let unchanged = false;
        try {
          const checkEv = evaluatePath(input.path, options.storage.getSession(input.sessionId)?.workspaceRoot ?? '', gate.getPathPolicy());
          if (checkEv.ok && checkEv.exists) {
            const readBack = await safeReadFileWithHandle(checkEv, Math.min(SNAPSHOT_MAX_BYTES, Math.max(1, before.buffer.length)));
            unchanged = !readBack.truncated && readBack.buffer.length === before.buffer.length && readBack.buffer.equals(before.buffer);
          }
        } catch {
          unchanged = false;
        }
        if (unchanged) throw error;
        const rawDetail = error instanceof Error ? error.message : String(error);
        const message = preSnap
          ? t('errors.coreTools.mutationFailedDiskUncertain', { detail: rawDetail, snap: preSnap.relPath })
          : t('errors.coreTools.mutationFailedDiskUncertainNoBackup', { detail: rawDetail });
        throw new CoreError('VALIDATION_ERROR', message, { recoverable: false, detail: rawDetail, cause: error });
      }

      // 与 Agent 写入用同一套有界 diff：patch 已在该函数内脱敏。
      const diff = computeBoundedLineDiff(input.path, beforeText, input.content, {
        isProtectedPath: false,
      });

      const result: FileChange = {
        id: `chg_manual_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        sessionId: input.sessionId,
        turnId: manualEditTurnId(
          options.storage,
          input.sessionId,
          new Date().toISOString(),
        ),
        callId: `manual:${new Date().toISOString()}`,
        path: written.canonicalRealPath,
        previousPath: null,
        operation: written.operation,
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        patch: diff.patch,
        beforeHash: written.beforeHash,
        afterHash: written.afterHash,
        isBinary: false,
        createdAt: new Date().toISOString(),
      };
      if (preSnap) {
        try {
          options.storage.recordFileSnapshot!({ changeId: result.id, ...preSnap });
        } catch {
          try {
            options.storage.recordFileSnapshot!({ changeId: result.id, ...preSnap });
          } catch (error) {
            const rawDetail = error instanceof Error ? error.message : String(error);
            const detail = `${rawDetail}; snapshot=${preSnap.relPath}`;
            throw new CoreError('VALIDATION_ERROR', t('errors.coreTools.writeAppliedRecordFailed', {
              path: path.basename(result.path),
            }), { recoverable: false, detail, cause: error });
          }
        }
      }
      return result;
    },

    async readTree(input: WorkbenchReadTreeInput): Promise<WorkbenchTreeNode[]> {
      const auth = gate.authorizeWorkbenchTree({
        sessionId: input.sessionId,
        rawRootPath: input.rootPath,
      });
      if (!auth.evaluation.exists || !auth.evaluation.targetStat?.isDirectory) {
        throw new CoreError('VALIDATION_ERROR', `目标目录不存在或不是目录：${auth.evaluation.canonicalRealPath ?? ''}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.treeNotDirectory', { path: auth.evaluation.canonicalRealPath ?? '' }),
        });
      }

      const maxDepth = Math.min(
        HARD_MAX_WORKBENCH_DEPTH,
        Math.max(1, input.maxDepth ?? DEFAULT_WORKBENCH_MAX_DEPTH),
      );
      const policy = gate.getPathPolicy();
      const counter = { count: 0 };

      const walkDir = (dirPath: string, depth: number): WorkbenchTreeNode[] => {
        if (depth > maxDepth || counter.count >= maxTreeEntries) {
          return [];
        }
        let dirents: fs.Dirent[];
        try {
          dirents = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch {
          return [];
        }

        dirents.sort((a, b) => {
          const aDir = a.isDirectory() ? 0 : 1;
          const bDir = b.isDirectory() ? 0 : 1;
          if (aDir !== bDir) return aDir - bDir;
          return a.name.localeCompare(b.name);
        });

        const nodes: WorkbenchTreeNode[] = [];
        for (const entry of dirents) {
          if (counter.count >= maxTreeEntries) {
            break;
          }
          const fullPath = path.join(dirPath, entry.name);
          let st: fs.Stats;
          try {
            st = fs.lstatSync(fullPath);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) {
            continue;
          }

          const cls = classifyProtectedPath(fullPath, policy);
          if (st.isDirectory()) {
            if (cls.isProtected || cls.isVault) {
              continue;
            }
            counter.count += 1;
            const canDescend = depth < maxDepth && counter.count < maxTreeEntries;
            const children = canDescend ? walkDir(fullPath, depth + 1) : [];
            nodes.push({
              name: entry.name,
              path: fullPath,
              kind: 'directory',
              childrenLoaded: canDescend,
              children,
            });
          } else if (st.isFile()) {
            if ((cls.isProtected || cls.isVault) && !isWorkspaceSqlitePreviewAllowed(fullPath, policy)) {
              continue;
            }
            counter.count += 1;
            nodes.push({
              name: entry.name,
              path: fullPath,
              kind: 'file',
              childrenLoaded: true,
              children: [],
            });
          }
        }
        return nodes;
      };

      return walkDir(auth.evaluation.canonicalRealPath!, 1);
    },

    async getDiff(input: WorkbenchDiffInput): Promise<FileChange[]> {
      const session = options.storage.getSession(input.sessionId);
      if (!session) {
        throw new CoreError('NOT_FOUND', `未找到 Session：${input.sessionId}`, {
          displayMessage: () => t('errors.coreTools.workbenchSessionMissing', { id: input.sessionId }),
        });
      }

      let changes = options.storage.listFileChanges(input.sessionId, input.turnId);
      const queryPath = input.path;
      if (queryPath && queryPath.trim().length > 0) {
        const ev = evaluatePath(queryPath, session.workspaceRoot, gate.getPathPolicy());
        if (!ev.ok || !ev.canonicalRealPath) {
          throw new CoreError('VALIDATION_ERROR', `无效差异查询路径（${ev.reason ?? 'invalid_path'}）：${queryPath}`, {
            recoverable: true,
            displayMessage: () => t('errors.coreTools.diffInvalidPath', { reason: ev.reason ?? 'invalid_path', path: queryPath }),
          });
        }
        const targetLower = ev.canonicalRealPath.toLowerCase();
        changes = changes.filter(
          (c) =>
            c.path.toLowerCase() === targetLower ||
            (c.previousPath !== null && c.previousPath.toLowerCase() === targetLower),
        );
      }

      return changes.map((c) => ({
        ...c,
        patch:
          c.patch === null
            ? null
            : redactSensitiveText(c.patch, { redactEnvAssignments: true }).text,
      }));
    },

    /**
     * 从内容快照恢复某次改动，沿用工作区路径守卫和写入前指纹校验。
     * 恢复成功后返回一条新的 FileChange。
     */
    async restoreFileChange(input: {
      sessionId: string;
      changeId: string;
    }): Promise<FileChange> {
      const session = options.storage.getSession(input.sessionId);
      if (!session) {
        throw new CoreError('NOT_FOUND', `未找到 Session：${input.sessionId}`, {
          displayMessage: () => t('errors.coreTools.workbenchSessionMissing', { id: input.sessionId }),
        });
      }
      const change = options.storage
        .listFileChanges(input.sessionId)
        .find((c) => c.id === input.changeId);
      if (!change) {
        throw new CoreError('NOT_FOUND', `未找到 FileChange：${input.changeId}`, {
          displayMessage: () => t('errors.coreTools.restoreChangeMissing', { id: input.changeId }),
        });
      }
      const snap = options.storage.getFileSnapshot?.(input.changeId) ?? null;
      const buffer = verifiedOriginal(change, snap, options.snapshots);
      if (!snap && !buffer) {
        throw new CoreError('VALIDATION_ERROR', '该改动没有可用的内容快照（超过 2MB 或已过期），无法恢复', {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.restoreMissingSnapshot'),
        });
      }
      if (!buffer) {
        throw new CoreError('VALIDATION_ERROR', t('errors.coreTools.restoreInvalidSnapshot'), {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.restoreInvalidSnapshot'),
        });
      }

      const ev = evaluatePath(change.path, session.workspaceRoot, gate.getPathPolicy());
      if (!ev.ok || !ev.canonicalRealPath) {
        throw new CoreError('VALIDATION_ERROR', `拒绝恢复到不安全路径（${ev.reason ?? 'invalid_path'}）`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.restoreUnsafePath', { reason: ev.reason ?? 'invalid_path' }),
        });
      }
      if (ev.isProtectedPath || ev.isVaultPath || ev.isCrossWorkspace) {
        throw new CoreError('VALIDATION_ERROR', '该路径不允许从工作台恢复，请走受控写入通道', {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.restorePathDenied'),
        });
      }

      const current = ev.exists
        ? await safeReadFileWithHandle(ev, options.maxReadBytes ?? DEFAULT_WORKBENCH_MAX_READ_BYTES)
        : null;
      if (current && (current.truncated || current.buffer.length !== current.sizeBytes)) {
        throw new CoreError('FILE_CHANGED_EXTERNALLY', t('errors.coreTools.restoreExternallyModified'));
      }
      const currentHash = current?.sha256 ?? null;
      const restoringDeleted = !ev.exists;

      /**
       * 外部修改预检（2026-11-19 修复，P1 数据安全）：
       *
       * 原实现把**刚读到的当前哈希**直接当作 expectedBeforeHash 传下去，
       * 等于只要读到就匹配——只防住了「读与写之间」的毫秒级竞态，
       * 完全挡不住「用户在这之前手动改过文件」的情况，会**静默覆盖用户的手改**。
       *
       * 正确判据：这条改动记录的 `afterHash` 是「我们上次让它变成的样子」。
       * 当前磁盘哈希 ≠ afterHash，说明有人（用户编辑器、外部工具、另一进程）动过，
       * 必须停下来告诉用户，由他决定是放弃还是先自行处理。
       * 变更原因枚举：文件在会话外被修改。
       */
      const expectedHash = change.afterHash;
      if (change.operation !== 'delete' && !expectedHash) {
        throw new CoreError('FILE_CHANGED_EXTERNALLY', t('errors.coreTools.restoreExternallyModified'));
      }
      if (expectedHash && currentHash && currentHash !== expectedHash) {
        throw new CoreError('FILE_CHANGED_EXTERNALLY', '该文件在这次改动之后又被外部修改过，恢复会覆盖那些修改。请先在编辑器里确认，或手动备份后再恢复。', {
          recoverable: true,
          detail: change.path,
          displayMessage: () => t('errors.coreTools.restoreExternallyModified'),
        });
      }
      if (expectedHash && currentHash === null) {
        throw new CoreError('FILE_CHANGED_EXTERNALLY', '该文件已不在原位置，无法安全恢复。请确认是否被移动或删除后再试。', {
          recoverable: true,
          detail: change.path,
          displayMessage: () => t('errors.coreTools.restoreMovedOrDeleted'),
        });
      }
      if (change.operation === 'delete' && currentHash !== null) {
        throw new CoreError('FILE_CHANGED_EXTERNALLY', '文件删除后，原路径出现了新文件。请先确认或备份新文件，再恢复。', {
          recoverable: true,
          detail: change.path,
          displayMessage: () => t('errors.coreTools.restoreNewFileInWay'),
        });
      }

      // 覆写类恢复记录本身也是 modify，备份恢复前现状使其可被再次恢复（撤销误恢复）。
      const preRestoreSnap = !restoringDeleted && current
        ? saveBackupBytes(current.buffer, current.sha256, path.basename(change.path))
        : null;
      const writeRes = await safeWriteFileWithHandle(ev, buffer, {
        expectedBeforeHash: currentHash,
        allowCreateDirsInsideWorkspace: true,
      });
      await verifyRestoredFile(writeRes.canonicalRealPath, session.workspaceRoot, gate.getPathPolicy(), buffer);

      const isBinary = isBinaryBuffer(buffer);
      const diff = isBinary
        ? { addedLines: 0, removedLines: 0, patch: '[binary file restored]', truncated: false }
        : computeBoundedLineDiff(
            change.path,
            current ? current.buffer.toString('utf8') : '',
            buffer.toString('utf8'),
            { isProtectedPath: false },
          );

      const now = new Date().toISOString();
      const recorded: FileChange = {
        id: `chg_${crypto.randomUUID().replace(/-/g, '')}`,
        sessionId: session.id,
        turnId: manualEditTurnId(options.storage, session.id, now),
        callId: `restore:${input.changeId}`,
        path: writeRes.canonicalRealPath,
        previousPath: null,
        operation: restoringDeleted ? 'create' : 'modify',
        addedLines: isBinary ? null : diff.addedLines,
        removedLines: isBinary ? null : diff.removedLines,
        patch: diff.patch,
        beforeHash: writeRes.beforeHash,
        afterHash: writeRes.afterHash,
        isBinary,
        createdAt: now,
      };
      try {
        if (preRestoreSnap) {
          try {
            options.storage.recordFileSnapshot!({ changeId: recorded.id, ...preRestoreSnap });
          } catch {
            options.storage.recordFileSnapshot!({ changeId: recorded.id, ...preRestoreSnap });
          }
        }
        options.onFileChange?.(recorded);
      } catch (error) {
        const rawDetail = error instanceof Error ? error.message : String(error);
        const detail = preRestoreSnap ? `${rawDetail}; snapshot=${preRestoreSnap.relPath}` : rawDetail;
        throw new CoreError('VALIDATION_ERROR', t('errors.coreTools.restoreHistoryRecordFailed', { detail }), {
          recoverable: false, detail, cause: error,
        });
      }
      return recorded;
    },
  };
}
