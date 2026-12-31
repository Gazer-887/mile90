import { t } from '../../shared/i18n/index.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ConfirmTimeTravelInput,
  FileChange,
  Session,
  TimeTravelEntry,
  TimeTravelInput,
  TimeTravelOutcomeEntry,
  TimeTravelPreview,
  TimeTravelResult,
} from '../../shared/contracts.js';
import { CoreError, notFound, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { type FileSnapshotStore, SNAPSHOT_MAX_BYTES, verifiedOriginal, verifyRestoredFile } from '../snapshots.js';
import {
  computeContentSha256,
  evaluatePath,
  safeReadFileWithHandle,
  safeWriteFileWithHandle,
  type PathEvaluation,
  type PathPolicyConfig,
} from '../security/path-guard.js';

/** 宿主注入：快照读取、回收站与当前生效的路径策略。 */
export interface TimeTravelPorts {
  snapshots: Pick<FileSnapshotStore, 'read'>;
  trashPath?: (absPath: string) => Promise<void> | void;
  pathPolicy?: PathPolicyConfig;
}

export const TIME_TRAVEL_WORKTREE_KEY_PREFIX = 'session:worktree:';

const MAX_VERIFY_BYTES = SNAPSHOT_MAX_BYTES;

interface PlannedEntry extends TimeTravelEntry {
  evaluation: PathEvaluation | null;
  diskHash: string | null;
  content: Buffer | null;
}

function pathKey(target: string): string {
  const normalized = path.normalize(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 手工编辑挂在占位轮次上，没有真实轮次序号，只按时间分界。 */
function isPlaceholderTurn(turnId: string, sessionId: string): boolean {
  return turnId === `n${sessionId}` || turnId.startsWith('manual_');
}

function isLinkedWorktreeRoot(storage: StoragePort, session: Session): boolean {
  const metadata = storage.getAppState?.(`${TIME_TRAVEL_WORKTREE_KEY_PREFIX}${session.id}`);
  if (metadata !== null && metadata !== undefined) return true;
  for (let cursor = path.resolve(session.workspaceRoot); ; cursor = path.dirname(cursor)) {
    const marker = path.join(cursor, '.git');
    try {
      if (fs.lstatSync(marker).isFile()) return true;
    } catch {
      // 没有 .git 继续向上找；到盘符根为止。
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return false;
  }
}

function collectChanges(
  storage: StoragePort, sessionId: string, anchorTurnSeq: number, anchorCreatedAt: string,
): FileChange[] {
  const seqByTurn = new Map(storage.listTurns(sessionId).map((turn) => [turn.id, turn.seq]));
  return storage.listFileChanges(sessionId).filter((change) => {
    if (isPlaceholderTurn(change.turnId, sessionId)) return change.createdAt > anchorCreatedAt;
    const seq = seqByTurn.get(change.turnId);
    if (seq === undefined) return false;
    return seq > anchorTurnSeq || (seq === anchorTurnSeq && change.createdAt > anchorCreatedAt);
  });
}

async function planEntry(
  storage: StoragePort, session: Session, ports: TimeTravelPorts,
  earliest: FileChange, latest: FileChange, worktreeBlocked: boolean,
): Promise<PlannedEntry> {
  const action: TimeTravelEntry['action'] = earliest.operation === 'create' ? 'trash' : 'restore';
  const expectedDiskHash = latest.operation === 'delete' ? null : latest.afterHash;
  const base: PlannedEntry = {
    path: earliest.path, action, status: 'ready', evaluation: null, diskHash: null, content: null,
  };
  if (worktreeBlocked) return { ...base, status: 'blocked' };
  const evaluation = evaluatePath(earliest.path, session.workspaceRoot, ports.pathPolicy);
  if (!evaluation.ok || !evaluation.canonicalRealPath || evaluation.isVaultPath || evaluation.isHardHostBoundary) {
    return { ...base, status: 'blocked' };
  }
  let diskHash: string | null = null;
  if (evaluation.exists) {
    const read = await safeReadFileWithHandle(evaluation, MAX_VERIFY_BYTES);
    if (read.truncated || read.buffer.length !== read.sizeBytes) return { ...base, status: 'blocked', evaluation };
    diskHash = read.sha256;
  }
  const planned = { ...base, evaluation, diskHash };
  if (expectedDiskHash === null ? diskHash !== null : diskHash !== expectedDiskHash) {
    return { ...planned, status: 'conflict' };
  }
  if (action === 'trash') {
    return ports.trashPath ? planned : { ...planned, status: 'blocked' };
  }
  const content = verifiedOriginal(earliest, storage.getFileSnapshot?.(earliest.id), ports.snapshots);
  if (!content) {
    return { ...planned, status: 'missingSnapshot' };
  }
  return { ...planned, content };
}

async function plan(
  storage: StoragePort, input: TimeTravelInput, ports: TimeTravelPorts, isBusy: (id: string) => boolean,
): Promise<{ preview: TimeTravelPreview; planned: PlannedEntry[]; worktreeBlocked: boolean }> {
  const session = storage.getSession(input.sessionId);
  if (!session) throw notFound('Session', input.sessionId);
  if (isBusy(session.id)) throw validationError(t('errors.session.travelBusy'));
  const anchor = storage.listMessages(session.id).find((message) => message.id === input.messageId);
  if (!anchor) throw notFound('Message', input.messageId);
  const anchorTurn = storage.getTurn(anchor.turnId);
  if (!anchorTurn) throw notFound('Turn', anchor.turnId);

  const worktreeBlocked = isLinkedWorktreeRoot(storage, session);
  const groups = new Map<string, FileChange[]>();
  for (const change of collectChanges(storage, session.id, anchorTurn.seq, anchor.createdAt)) {
    const key = pathKey(change.path);
    const group = groups.get(key);
    if (group) group.push(change);
    else groups.set(key, [change]);
  }
  const planned: PlannedEntry[] = [];
  for (const group of groups.values()) {
    planned.push(await planEntry(storage, session, ports, group[0]!, group[group.length - 1]!, worktreeBlocked));
  }
  const entries = planned.map(({ path: target, action, status }) => ({ path: target, action, status }));
  const hashes = planned.map(entry => [entry.diskHash, entry.content ? computeContentSha256(entry.content) : null]);
  const revision = createHash('sha256')
    .update(JSON.stringify({ sessionId: session.id, messageId: input.messageId, entries, worktreeBlocked, hashes }))
    .digest('hex');
  return {
    preview: { entries, revision, ...(worktreeBlocked ? { blockedReason: t('errors.session.travelWorktreeBlocked') } : {}) },
    planned, worktreeBlocked,
  };
}

export async function previewTimeTravel(
  storage: StoragePort, input: TimeTravelInput, ports: TimeTravelPorts, isBusy: (id: string) => boolean,
): Promise<TimeTravelPreview> {
  return (await plan(storage, input, ports, isBusy)).preview;
}

/** 先按预览把磁盘写回锚点状态，全部成功后才分叉；原会话的记录一条都不改。 */
export async function applyTimeTravel(
  storage: StoragePort, input: ConfirmTimeTravelInput, ports: TimeTravelPorts, isBusy: (id: string) => boolean,
): Promise<TimeTravelResult> {
  const { preview, planned, worktreeBlocked } = await plan(storage, input, ports, isBusy);
  if (preview.revision !== input.revision) {
    throw validationError(t('errors.session.travelPreviewStale'));
  }
  if (worktreeBlocked) throw validationError(t('errors.session.travelWorktreeBlocked'));
  const readyTotal = planned.filter(entry => entry.status === 'ready').length;
  const skippedTotal = planned.length - readyTotal;
  const completedPaths: string[] = [];
  const outcomes: TimeTravelOutcomeEntry[] = [];
  const formatOutcomeSummary = (aborted?: string) => [
    `completed=${completedPaths.length}/${readyTotal}`,
    ...(aborted ? [`aborted=${aborted}`] : []),
    `skipped=${skippedTotal}`,
  ].join('; ');
  for (const entry of planned) {
    if (entry.status !== 'ready') {
      outcomes.push({
        path: entry.path,
        action: entry.action,
        outcome: entry.status === 'conflict'
          ? 'skippedConflict'
          : entry.status === 'missingSnapshot'
            ? 'skippedMissingSnapshot'
            : 'skippedBlocked',
      });
      continue;
    }
    const evaluation = entry.evaluation!;
    try {
      if (entry.action === 'restore') {
        const written = await safeWriteFileWithHandle(evaluation, entry.content!, {
          expectedBeforeHash: entry.diskHash,
          allowCreateDirsInsideWorkspace: false,
        });
        await verifyRestoredFile(written.canonicalRealPath, evaluation.workspaceRootReal!, ports.pathPolicy, entry.content!);
        outcomes.push({ path: entry.path, action: entry.action, outcome: 'restored' });
      } else if (evaluation.exists) {
        const original = storage.getSession(input.sessionId)!;
        const latest = evaluatePath(entry.path, original.workspaceRoot, ports.pathPolicy);
        if (!latest.ok || latest.isVaultPath || latest.isHardHostBoundary ||
            latest.canonicalRealPath !== evaluation.canonicalRealPath) {
          throw validationError(t('errors.session.travelPathChanged'));
        }
        const checked = await safeReadFileWithHandle(latest, MAX_VERIFY_BYTES);
        if (checked.truncated || checked.sha256 !== entry.diskHash) {
          throw validationError(t('errors.session.travelFileChanged'));
        }
        await ports.trashPath!(evaluation.canonicalRealPath!);
        outcomes.push({ path: entry.path, action: entry.action, outcome: 'trashed' });
      } else {
        outcomes.push({ path: entry.path, action: entry.action, outcome: 'unchanged' });
      }
      completedPaths.push(entry.path);
    } catch (error) {
      const rawDetail = error instanceof Error ? error.message : String(error);
      const detail = `${rawDetail} (${formatOutcomeSummary(path.basename(entry.path))})`;
      throw new CoreError('VALIDATION_ERROR', t(
        completedPaths.length > 0 ? 'errors.coreTools.travelPartialFailed' : 'errors.coreTools.travelStoppedBeforeAnyComplete',
        {
          done: completedPaths.length, total: readyTotal, name: path.basename(entry.path), detail,
        },
      ), { recoverable: false, detail, cause: error });
    }
  }
  try {
    const session = storage.forkSession({ sessionId: input.sessionId, atMessageId: input.messageId });
    return {
      session,
      entries: preview.entries,
      outcomes,
      branched: session.id !== input.sessionId,
    };
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);
    const detail = `${rawDetail} (${formatOutcomeSummary()})`;
    throw new CoreError('VALIDATION_ERROR', t('errors.coreTools.travelForkFailedAfterFiles', {
      done: completedPaths.length, detail,
    }), { recoverable: false, detail, cause: error });
  }
}
