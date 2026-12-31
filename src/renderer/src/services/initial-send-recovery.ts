import type { SessionDetail } from '@shared/contracts';
import { getLiveNewSessionDraftSnapshot, setLiveNewSessionDraftSnapshot } from '@renderer/services/host-bridge';
import { loadInitialActiveSessionId } from '@renderer/services/active-selection';

const liveSessionDraftSnapshots = new Map<string, string>();
const liveSessionDraftRevisions = new Map<string, number>();
let liveFullNewSessionDraftSnapshot: string | null = null;

export function setLiveFullNewSessionDraftSnapshot(text: string): void {
  liveFullNewSessionDraftSnapshot = typeof text === 'string' ? text : '';
}

export function hasLiveFullNewSessionDraftSnapshot(): boolean {
  return liveFullNewSessionDraftSnapshot !== null;
}

export function loadInitialNewSessionDraft(): string {
  if (liveFullNewSessionDraftSnapshot !== null) {
    return liveFullNewSessionDraftSnapshot;
  }
  return getLiveNewSessionDraftSnapshot();
}

interface PendingInitialDraftSeedEntry {
  seed: string;
  requestId: string | null;
  accepted: boolean;
  draftRevision: number;
  /**
   * 这次首发是否投向主会话本身。单独派活时活儿在子会话跑，主会话不会有轮次收尾，
   * 因此主输入台的后续消息不能自动转引导入队（否则永久滞留且无「继续」入口）。
   */
  targetsMainSession: boolean;
}

export interface PendingInitialSendFailureRecovery {
  text?: string;
  attachmentPaths: string[];
  error: unknown;
  requestId?: string | null;
  errorNotified?: boolean;
  errorDismissed?: boolean;
}

export interface PendingNewSessionSendFailureRecovery {
  text: string;
  attachmentPaths: string[];
  error: unknown;
  errorNotified?: boolean;
  errorDismissed?: boolean;
}

export interface ClaimedInitialSendFailureRecovery extends PendingInitialSendFailureRecovery {
  id: number;
  claimToken: object;
}

export interface ClaimedNewSessionSendFailureRecovery extends PendingNewSessionSendFailureRecovery {
  id: number;
  claimToken: object;
}

interface QueuedInitialSendFailureRecovery extends PendingInitialSendFailureRecovery {
  id: number;
  matchesSeededDraft: boolean;
  seedDraftRevision?: number;
  claimToken: object | null;
}

interface QueuedNewSessionFailureRecovery extends PendingNewSessionSendFailureRecovery {
  id: number;
  matchesBackfilledSnapshot: boolean;
  claimToken: object | null;
}

export const NEW_SESSION_RECOVERY_KEY = '__new_session__';
const livePendingInitialDraftSeeds = new Map<string, PendingInitialDraftSeedEntry>();
const liveAcceptedInitialKeys = new Set<string>();
const liveAcceptedSendRequestKeys = new Set<string>();
const livePendingInitialFailureRecoveries = new Map<string, QueuedInitialSendFailureRecovery>();
const livePendingNewSessionFailureRecoveries: QueuedNewSessionFailureRecovery[] = [];
const livePendingInitialDraftListeners = new Set<(sessionId: string) => void>();
let initialSendRequestSeq = 0;
let directSendRequestSeq = 0;
let initialRecoverySeq = 0;
let newSessionRecoverySeq = 0;
let livePendingNewSessionDraftAttachments: {
  paths: string[];
  draftText?: string;
  claimToken: object | null;
} = {
  paths: [],
  claimToken: null,
};
let liveMountedNewSessionAttachments: {
  ownerToken: object | null;
  paths: string[];
} = {
  ownerToken: null,
  paths: [],
};

function makeInitialAcceptanceKey(sessionId: string, requestId?: string | null): string {
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  return req ? `${sessionId}::${req}` : sessionId;
}

export function createInitialSendRequestId(): string {
  return `init_${Date.now().toString(36)}_${(++initialSendRequestSeq).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createDirectSendRequestId(): string {
  return `send_${Date.now().toString(36)}_${(++directSendRequestSeq).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function recordAcceptedSendRequestId(sessionId: string, requestId?: string | null): void {
  const id = sessionId.trim();
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  if (!id || !req) return;
  if (liveAcceptedSendRequestKeys.size >= 500) {
    const oldest = liveAcceptedSendRequestKeys.values().next().value;
    if (oldest !== undefined) {
      liveAcceptedSendRequestKeys.delete(oldest);
    }
  }
  liveAcceptedSendRequestKeys.add(`${id}::${req}`);
}

export function isSendRequestIdAccepted(sessionId: string, requestId?: string | null): boolean {
  const id = sessionId.trim();
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  if (!id || !req) return false;
  return liveAcceptedSendRequestKeys.has(`${id}::${req}`);
}

function notifyPendingInitialDraftListeners(sessionId: string): void {
  if (livePendingInitialDraftListeners.size > 0) {
    for (const listener of [...livePendingInitialDraftListeners]) {
      listener(sessionId);
    }
  }
}

export function setLiveSessionDraftSnapshot(sessionId: string, text: string): void {
  const id = sessionId.trim();
  if (!id) return;
  liveSessionDraftSnapshots.set(id, typeof text === 'string' ? text : '');
}

export function getLiveSessionDraftSnapshot(sessionId: string): string | undefined {
  const id = sessionId.trim();
  if (!id) return undefined;
  return liveSessionDraftSnapshots.get(id);
}

export function getLiveSessionDraftRevision(sessionId: string): number {
  const id = sessionId.trim();
  if (!id) return 0;
  return liveSessionDraftRevisions.get(id) ?? 0;
}

export function bumpLiveSessionDraftRevision(sessionId: string): number {
  const id = sessionId.trim();
  if (!id) return 0;
  const next = (liveSessionDraftRevisions.get(id) ?? 0) + 1;
  liveSessionDraftRevisions.set(id, next);
  return next;
}

export function loadInitialSessionDrafts(): Record<string, string> {
  return Object.fromEntries(liveSessionDraftSnapshots.entries());
}

export function setLivePendingInitialDraftSeed(
  sessionId: string,
  text: string,
  requestId?: string | null,
  draftRevision?: number,
  targetsMainSession = true,
): void {
  const id = sessionId.trim();
  if (!id) return;
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  const rev = typeof draftRevision === 'number' ? draftRevision : getLiveSessionDraftRevision(id);
  liveAcceptedInitialKeys.delete(makeInitialAcceptanceKey(id, req));
  livePendingInitialFailureRecoveries.delete(id);
  if (typeof text === 'string' && text.length > 0) {
    livePendingInitialDraftSeeds.set(id, {
      seed: text,
      requestId: req,
      accepted: false,
      draftRevision: rev,
      targetsMainSession,
    });
  } else if (req) {
    livePendingInitialDraftSeeds.set(id, {
      seed: '',
      requestId: req,
      accepted: false,
      draftRevision: rev,
      targetsMainSession,
    });
  } else {
    livePendingInitialDraftSeeds.delete(id);
  }
  notifyPendingInitialDraftListeners(id);
}

export function isLivePendingInitialDraftSeedOwned(
  sessionId: string,
  requestId?: string | null,
  currentDraft?: string,
  currentDraftRevision?: number,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  const entry = livePendingInitialDraftSeeds.get(id);
  if (!entry || entry.accepted) {
    return false;
  }
  if (req && entry.requestId && entry.requestId !== req) {
    return false;
  }
  const rev =
    typeof currentDraftRevision === 'number'
      ? currentDraftRevision
      : getLiveSessionDraftRevision(id);
  if (rev !== entry.draftRevision) {
    return false;
  }
  if (currentDraft !== undefined && currentDraft !== entry.seed) {
    return false;
  }
  return true;
}

export function hasLivePendingInitialDraftSeed(sessionId: string): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialDraftSeeds.get(id);
  return Boolean(entry && !entry.accepted);
}

/**
 * 待受理的首发是否投向主会话本身。单独派活（专员在子会话运行）时为 false：
 * 主会话不会有轮次收尾来消费引导队列，后续消息必须保持普通发送而不是自动入队。
 * 没有待受理种子时返回 true，交由调用方的其他条件决定。
 */
export function pendingInitialSeedTargetsMainSession(sessionId: string): boolean {
  const id = sessionId.trim();
  if (!id) return true;
  const entry = livePendingInitialDraftSeeds.get(id);
  if (!entry || entry.accepted) return true;
  return entry.targetsMainSession;
}

export function getPendingInitialDraftRequestId(sessionId: string): string | null {
  const id = sessionId.trim();
  if (!id) return null;
  return (
    livePendingInitialDraftSeeds.get(id)?.requestId ??
    livePendingInitialFailureRecoveries.get(id)?.requestId ??
    null
  );
}

export function hasAcceptedInitialTurnInDetail(
  detail: Pick<SessionDetail, 'turns' | 'events'>,
  expectedRequestId: string | null,
): boolean {
  if (expectedRequestId) {
    return (
      Array.isArray(detail.events) &&
      detail.events.some(
        (ev) => ev.type === 'turn.started' && ev.payload.requestId === expectedRequestId,
      )
    );
  }
  return detail.turns.length > 0;
}

export function clearLivePendingInitialDraftSeed(
  sessionId: string,
  requestId?: string | null,
): void {
  const id = sessionId.trim();
  if (!id) return;
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  if (isLivePendingInitialDraftAccepted(id, req)) {
    return;
  }
  const entry = livePendingInitialDraftSeeds.get(id);
  if (entry) {
    if (req && entry.requestId && entry.requestId !== req) {
      return;
    }
    if (entry.accepted) {
      return;
    }
  }
  if (livePendingInitialDraftSeeds.delete(id)) {
    notifyPendingInitialDraftListeners(id);
  }
}

export function isLivePendingInitialDraftAccepted(
  sessionId: string,
  requestId?: string | null,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  const entry = livePendingInitialDraftSeeds.get(id);
  if (req) {
    return (
      liveAcceptedInitialKeys.has(makeInitialAcceptanceKey(id, req)) ||
      (entry?.requestId === req && entry.accepted === true)
    );
  }
  return (
    liveAcceptedInitialKeys.has(id) ||
    (entry
      ? entry.accepted ||
        (entry.requestId !== null &&
          liveAcceptedInitialKeys.has(makeInitialAcceptanceKey(id, entry.requestId)))
      : false)
  );
}

export function markLivePendingInitialDraftAccepted(
  sessionId: string,
  requestId?: string | null,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  const entry = livePendingInitialDraftSeeds.get(id);
  if (entry?.requestId && req !== entry.requestId) {
    return false;
  }
  const effectiveReq = req ?? entry?.requestId ?? null;
  liveAcceptedInitialKeys.add(makeInitialAcceptanceKey(id, effectiveReq));
  const existingRec = livePendingInitialFailureRecoveries.get(id);
  if (existingRec && (!existingRec.requestId || !req || existingRec.requestId === req)) {
    livePendingInitialFailureRecoveries.delete(id);
  }
  if (!entry) return false;
  entry.accepted = true;
  if (
    getLiveSessionDraftSnapshot(id) === entry.seed &&
    getLiveSessionDraftRevision(id) === entry.draftRevision
  ) {
    setLiveSessionDraftSnapshot(id, '');
  }
  notifyPendingInitialDraftListeners(id);
  return true;
}

export function queuePendingInitialSendFailureRecovery(
  sessionId: string,
  attachmentPaths: readonly string[],
  error: unknown,
  requestId?: string | null,
  options?: { text?: string; matchesSeededDraft?: boolean; seedDraftRevision?: number },
): number | null {
  const id = sessionId.trim();
  const req = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null;
  if (!id || isLivePendingInitialDraftAccepted(id, req)) return null;
  const cleanedPaths = attachmentPaths.map((p) => p.trim()).filter(Boolean);
  const entryId = ++initialRecoverySeq;
  livePendingInitialFailureRecoveries.set(id, {
    id: entryId,
    ...(options?.text !== undefined ? { text: options.text } : {}),
    attachmentPaths: cleanedPaths,
    error,
    ...(req ? { requestId: req } : {}),
    matchesSeededDraft: options?.matchesSeededDraft ?? true,
    ...(options?.seedDraftRevision !== undefined
      ? { seedDraftRevision: options.seedDraftRevision }
      : {}),
    claimToken: null,
  });
  notifyPendingInitialDraftListeners(id);
  return entryId;
}

export function claimPendingInitialSendFailureRecovery(
  sessionId: string,
  composerReady: boolean,
  claimToken: object = {},
  options?: { currentDraft?: string; hasCurrentAttachments?: boolean; draftRevision?: number },
): ClaimedInitialSendFailureRecovery | null {
  const id = sessionId.trim();
  if (!id) return null;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || !composerReady || entry.claimToken !== null) {
    return null;
  }
  if (options) {
    const currentDraft = options.currentDraft ?? '';
    const hasCurrentAttachments = Boolean(options.hasCurrentAttachments);
    const currentDraftRevision = options.draftRevision ?? getLiveSessionDraftRevision(id);
    const expectedText = entry.text ?? '';
    const revisionMatches =
      entry.seedDraftRevision === undefined ||
      currentDraftRevision === entry.seedDraftRevision;
    const draftMatchesSeeded =
      entry.matchesSeededDraft && revisionMatches && currentDraft === expectedText;
    if (
      hasCurrentAttachments ||
      (currentDraft.length > 0 && !draftMatchesSeeded)
    ) {
      return null;
    }
  }
  if (entry.attachmentPaths.length === 0) {
    livePendingInitialFailureRecoveries.delete(id);
    return {
      id: entry.id,
      ...(entry.text !== undefined ? { text: entry.text } : {}),
      attachmentPaths: [],
      error: entry.error,
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      ...(entry.errorNotified ? { errorNotified: true } : {}),
      ...(entry.errorDismissed ? { errorDismissed: true } : {}),
      claimToken,
    };
  }
  entry.claimToken = claimToken;
  entry.matchesSeededDraft = true;
  if (options) {
    entry.seedDraftRevision = options.draftRevision ?? getLiveSessionDraftRevision(id);
  }
  return {
    id: entry.id,
    ...(entry.text !== undefined ? { text: entry.text } : {}),
    attachmentPaths: [...entry.attachmentPaths],
    error: entry.error,
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    ...(entry.errorNotified ? { errorNotified: true } : {}),
    ...(entry.errorDismissed ? { errorDismissed: true } : {}),
    claimToken,
  };
}

export function syncClaimedPendingInitialSendFailureRecoveryPaths(
  sessionId: string,
  claimToken: object,
  paths: readonly string[],
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.claimToken !== claimToken) {
    return false;
  }
  entry.attachmentPaths = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
  return true;
}

export function syncClaimedPendingInitialSendFailureRecoveryDraft(
  sessionId: string,
  claimToken: object,
  nextText: string,
  nextDraftRevision?: number,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.claimToken !== claimToken) {
    return false;
  }
  entry.text = nextText;
  entry.matchesSeededDraft = true;
  entry.seedDraftRevision =
    typeof nextDraftRevision === 'number'
      ? nextDraftRevision
      : getLiveSessionDraftRevision(id);
  return true;
}

export function completePendingInitialSendFailureRecovery(
  sessionId: string,
  claimToken: object,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.claimToken !== claimToken) {
    return false;
  }
  livePendingInitialFailureRecoveries.delete(id);
  return true;
}

export function releasePendingInitialSendFailureRecoveryClaim(
  sessionId: string,
  claimToken: object,
  restoreErrorNotification = false,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.claimToken !== claimToken) {
    return false;
  }
  entry.claimToken = null;
  if (restoreErrorNotification && !entry.errorDismissed) {
    delete entry.errorNotified;
  }
  return true;
}

export function markPendingInitialRecoveryErrorNotified(
  sessionId: string,
  entryId: number,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.id !== entryId) return false;
  entry.errorNotified = true;
  return true;
}

export function markPendingInitialRecoveryErrorDismissed(
  sessionId: string,
  entryId: number,
): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.id !== entryId) return false;
  entry.errorDismissed = true;
  entry.errorNotified = true;
  return true;
}

export function peekPendingInitialSendFailureErrorEntry(
  sessionId: string,
): { id: number; error: unknown } | null {
  const id = sessionId.trim();
  if (!id) return null;
  const entry = livePendingInitialFailureRecoveries.get(id);
  if (!entry || entry.errorNotified || entry.errorDismissed) {
    return null;
  }
  entry.errorNotified = true;
  return { id: entry.id, error: entry.error };
}

export function consumePendingInitialSendFailureRecovery(
  sessionId: string,
  composerReady: boolean,
): PendingInitialSendFailureRecovery | null {
  const claimed = claimPendingInitialSendFailureRecovery(sessionId, composerReady);
  if (!claimed) return null;
  completePendingInitialSendFailureRecovery(sessionId, claimed.claimToken);
  return {
    ...(claimed.text !== undefined ? { text: claimed.text } : {}),
    attachmentPaths: claimed.attachmentPaths,
    error: claimed.error,
    ...(claimed.requestId ? { requestId: claimed.requestId } : {}),
  };
}

export function setLiveMountedNewSessionAttachments(
  ownerToken: object,
  paths: readonly string[],
): void {
  const cleaned = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
  liveMountedNewSessionAttachments = {
    ownerToken,
    paths: cleaned,
  };
}

export function clearLiveMountedNewSessionAttachments(ownerToken: object): void {
  if (liveMountedNewSessionAttachments.ownerToken === ownerToken) {
    liveMountedNewSessionAttachments = {
      ownerToken: null,
      paths: [],
    };
  }
}

export function setLivePendingNewSessionDraftAttachments(
  paths: readonly string[],
  draftText?: string,
): void {
  const cleaned = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
  livePendingNewSessionDraftAttachments = {
    paths: cleaned,
    ...(draftText !== undefined ? { draftText } : {}),
    claimToken: null,
  };
  if (cleaned.length > 0) {
    notifyPendingInitialDraftListeners(NEW_SESSION_RECOVERY_KEY);
  }
}

export function clearLivePendingNewSessionDraftAttachments(): void {
  livePendingNewSessionDraftAttachments = {
    paths: [],
    claimToken: null,
  };
}

export function hasLivePendingNewSessionDraftAttachments(): boolean {
  return livePendingNewSessionDraftAttachments.paths.length > 0;
}

export function claimLivePendingNewSessionDraftAttachments(
  composerReady: boolean,
  attachmentsReady: boolean,
  claimToken: object = {},
  currentDraft?: string,
): string[] | null {
  if (
    !composerReady ||
    !attachmentsReady ||
    livePendingNewSessionDraftAttachments.paths.length === 0 ||
    livePendingNewSessionDraftAttachments.claimToken !== null
  ) {
    return null;
  }
  if (
    livePendingNewSessionDraftAttachments.draftText !== undefined &&
    currentDraft !== undefined &&
    currentDraft !== livePendingNewSessionDraftAttachments.draftText
  ) {
    livePendingNewSessionDraftAttachments = { paths: [], claimToken: null };
    return null;
  }
  livePendingNewSessionDraftAttachments.claimToken = claimToken;
  return [...livePendingNewSessionDraftAttachments.paths];
}

export function completeLivePendingNewSessionDraftAttachments(claimToken: object): boolean {
  if (livePendingNewSessionDraftAttachments.claimToken !== claimToken) {
    return false;
  }
  livePendingNewSessionDraftAttachments = { paths: [], claimToken: null };
  return true;
}

export function releaseLivePendingNewSessionDraftAttachmentsClaim(
  claimToken: object,
  nextDraftText?: string,
): boolean {
  if (livePendingNewSessionDraftAttachments.claimToken !== claimToken) {
    return false;
  }
  if (livePendingNewSessionDraftAttachments.paths.length === 0) {
    livePendingNewSessionDraftAttachments = { paths: [], claimToken: null };
    return true;
  }
  livePendingNewSessionDraftAttachments.claimToken = null;
  if (nextDraftText !== undefined) {
    livePendingNewSessionDraftAttachments.draftText = nextDraftText;
  }
  return true;
}

export function syncClaimedLivePendingNewSessionDraftAttachments(
  claimToken: object,
  paths: readonly string[],
  draftText?: string,
): boolean {
  if (livePendingNewSessionDraftAttachments.claimToken !== claimToken) {
    return false;
  }
  livePendingNewSessionDraftAttachments.paths = Array.from(
    new Set(paths.map((p) => p.trim()).filter(Boolean)),
  );
  if (draftText !== undefined) {
    livePendingNewSessionDraftAttachments.draftText = draftText;
  }
  return true;
}

export function syncClaimedLivePendingNewSessionDraftText(
  claimToken: object,
  draftText: string,
): boolean {
  if (livePendingNewSessionDraftAttachments.claimToken !== claimToken) {
    return false;
  }
  livePendingNewSessionDraftAttachments.draftText = draftText;
  return true;
}

export function queuePendingNewSessionSendFailureRecovery(
  text: string,
  attachmentPaths: readonly string[],
  error: unknown,
  options?: { allowSnapshotBackfill?: boolean; errorNotified?: boolean },
): number {
  const cleanedPaths = attachmentPaths.map((p) => p.trim()).filter(Boolean);
  const shouldBackfillSnapshot =
    options?.allowSnapshotBackfill !== false &&
    livePendingNewSessionFailureRecoveries.length === 0 &&
    livePendingNewSessionDraftAttachments.paths.length === 0 &&
    liveMountedNewSessionAttachments.paths.length === 0 &&
    text.length > 0 &&
    !liveFullNewSessionDraftSnapshot;
  const entryId = ++newSessionRecoverySeq;
  livePendingNewSessionFailureRecoveries.push({
    id: entryId,
    text,
    attachmentPaths: cleanedPaths,
    error,
    ...(options?.errorNotified ? { errorNotified: true } : {}),
    matchesBackfilledSnapshot: shouldBackfillSnapshot,
    claimToken: null,
  });
  if (shouldBackfillSnapshot) {
    setLiveFullNewSessionDraftSnapshot(text);
    setLiveNewSessionDraftSnapshot(text);
  }
  notifyPendingInitialDraftListeners(NEW_SESSION_RECOVERY_KEY);
  return entryId;
}

export function claimPendingNewSessionSendFailureRecovery(
  composerReady: boolean,
  currentDraft = '',
  hasCurrentAttachments = false,
  attachmentsReady = true,
  claimToken: object = {},
): ClaimedNewSessionSendFailureRecovery | null {
  if (livePendingNewSessionDraftAttachments.paths.length > 0) {
    return null;
  }
  const head = livePendingNewSessionFailureRecoveries[0];
  if (!head || !composerReady || head.claimToken !== null) {
    return null;
  }
  if (head.attachmentPaths.length > 0 && !attachmentsReady) {
    return null;
  }
  const draftMatchesBackfilledHead =
    head.matchesBackfilledSnapshot && currentDraft === head.text;
  if (
    hasCurrentAttachments ||
    (currentDraft.length > 0 && !draftMatchesBackfilledHead)
  ) {
    return null;
  }
  if (head.attachmentPaths.length === 0) {
    livePendingNewSessionFailureRecoveries.shift();
    return {
      id: head.id,
      text: head.text,
      attachmentPaths: [],
      error: head.error,
      ...(head.errorNotified ? { errorNotified: true } : {}),
      ...(head.errorDismissed ? { errorDismissed: true } : {}),
      claimToken,
    };
  }
  head.claimToken = claimToken;
  head.matchesBackfilledSnapshot = true;
  return {
    id: head.id,
    text: head.text,
    attachmentPaths: [...head.attachmentPaths],
    error: head.error,
    ...(head.errorNotified ? { errorNotified: true } : {}),
    ...(head.errorDismissed ? { errorDismissed: true } : {}),
    claimToken,
  };
}

export function completePendingNewSessionSendFailureRecovery(
  entryId: number,
  claimToken: object,
): boolean {
  const idx = livePendingNewSessionFailureRecoveries.findIndex(
    (entry) => entry.id === entryId && entry.claimToken === claimToken,
  );
  if (idx < 0) {
    return false;
  }
  livePendingNewSessionFailureRecoveries.splice(idx, 1);
  return true;
}

export function releasePendingNewSessionSendFailureRecoveryClaim(
  entryId: number,
  claimToken: object,
  restoreErrorNotification = false,
): boolean {
  const entry = livePendingNewSessionFailureRecoveries.find(
    (item) => item.id === entryId && item.claimToken === claimToken,
  );
  if (!entry) {
    return false;
  }
  entry.claimToken = null;
  if (restoreErrorNotification && !entry.errorDismissed) {
    delete entry.errorNotified;
  }
  return true;
}

export function syncClaimedPendingNewSessionSendFailureRecoveryPaths(
  entryId: number,
  claimToken: object,
  paths: readonly string[],
): boolean {
  const entry = livePendingNewSessionFailureRecoveries.find(
    (item) => item.id === entryId && item.claimToken === claimToken,
  );
  if (!entry) {
    return false;
  }
  entry.attachmentPaths = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
  return true;
}

export function syncClaimedPendingNewSessionSendFailureRecoveryDraft(
  entryId: number,
  claimToken: object,
  nextText: string,
): boolean {
  const entry = livePendingNewSessionFailureRecoveries.find(
    (item) => item.id === entryId && item.claimToken === claimToken,
  );
  if (!entry) {
    return false;
  }
  entry.text = nextText;
  entry.matchesBackfilledSnapshot = true;
  return true;
}

export function markPendingNewSessionRecoveryErrorNotified(entryId: number): boolean {
  const entry = livePendingNewSessionFailureRecoveries.find((item) => item.id === entryId);
  if (!entry) return false;
  entry.errorNotified = true;
  return true;
}

export function markPendingNewSessionRecoveryErrorDismissed(entryId: number): boolean {
  const entry = livePendingNewSessionFailureRecoveries.find((item) => item.id === entryId);
  if (!entry) return false;
  entry.errorDismissed = true;
  entry.errorNotified = true;
  return true;
}

export function hasInFlightNewSessionFailureRecoveryClaim(): boolean {
  return livePendingNewSessionFailureRecoveries.some((entry) => entry.claimToken !== null);
}

export function consumePendingNewSessionSendFailureRecovery(
  composerReady: boolean,
  currentDraft = '',
  hasCurrentAttachments = false,
  attachmentsReady = true,
): PendingNewSessionSendFailureRecovery | null {
  const claimed = claimPendingNewSessionSendFailureRecovery(
    composerReady,
    currentDraft,
    hasCurrentAttachments,
    attachmentsReady,
  );
  if (!claimed) {
    return null;
  }
  if (claimed.attachmentPaths.length > 0) {
    completePendingNewSessionSendFailureRecovery(claimed.id, claimed.claimToken);
  }
  return {
    text: claimed.text,
    attachmentPaths: claimed.attachmentPaths,
    error: claimed.error,
    ...(claimed.errorNotified ? { errorNotified: true } : {}),
    ...(claimed.errorDismissed ? { errorDismissed: true } : {}),
  };
}

export function peekPendingNewSessionSendFailureErrorEntry(): { id: number; error: unknown } | null {
  const next = livePendingNewSessionFailureRecoveries.find(
    (entry) => !entry.errorNotified && !entry.errorDismissed,
  );
  if (!next) {
    return null;
  }
  next.errorNotified = true;
  return { id: next.id, error: next.error };
}

export function peekPendingNewSessionSendFailureError(): unknown | null {
  return peekPendingNewSessionSendFailureErrorEntry()?.error ?? null;
}

export function subscribePendingInitialDraftReconcile(
  listener: (sessionId: string) => void,
): () => void {
  livePendingInitialDraftListeners.add(listener);
  for (const [id, entry] of [...livePendingInitialDraftSeeds.entries()]) {
    if (entry.accepted) {
      listener(id);
    }
  }
  for (const id of [...livePendingInitialFailureRecoveries.keys()]) {
    listener(id);
  }
  if (
    livePendingNewSessionFailureRecoveries.length > 0 ||
    livePendingNewSessionDraftAttachments.paths.length > 0
  ) {
    listener(NEW_SESSION_RECOVERY_KEY);
  }
  return () => {
    livePendingInitialDraftListeners.delete(listener);
  };
}

export function reconcilePendingInitialDraft(
  sessionId: string,
  currentDraft: string | undefined,
  acceptedByHost: boolean,
  eventRequestId?: string | null,
): { cleared: boolean; nextDraft: string | undefined } {
  const id = sessionId.trim();
  if (!id) {
    return { cleared: false, nextDraft: currentDraft };
  }
  const req =
    typeof eventRequestId === 'string' && eventRequestId.trim() ? eventRequestId.trim() : null;
  const entry = livePendingInitialDraftSeeds.get(id);
  const existingRec = livePendingInitialFailureRecoveries.get(id);
  const matchesEntryRequest = !entry?.requestId || (req !== null && req === entry.requestId);
  const matchesRecRequest =
    !existingRec?.requestId || (req !== null && req === existingRec.requestId);
  const effectiveAcceptedByHost = acceptedByHost && matchesEntryRequest;
  if (acceptedByHost && (req !== null || (!entry?.requestId && !existingRec?.requestId))) {
    liveAcceptedInitialKeys.add(makeInitialAcceptanceKey(id, req ?? entry?.requestId ?? null));
    if (existingRec && matchesRecRequest) {
      livePendingInitialFailureRecoveries.delete(id);
    }
  }
  if (!entry) {
    return { cleared: false, nextDraft: currentDraft };
  }
  if (!effectiveAcceptedByHost && !entry.accepted) {
    return { cleared: false, nextDraft: currentDraft };
  }
  liveAcceptedInitialKeys.add(makeInitialAcceptanceKey(id, entry.requestId));
  const seed = entry.seed;
  livePendingInitialDraftSeeds.delete(id);
  if (currentDraft === seed && getLiveSessionDraftRevision(id) === entry.draftRevision) {
    setLiveSessionDraftSnapshot(id, '');
    return { cleared: true, nextDraft: '' };
  }
  return { cleared: false, nextDraft: currentDraft };
}

export interface SessionDraftSaveBridgeFn {
  (input: { sessionId: string; text: string }): Promise<unknown>;
}

export function createSessionDraftFlushCoordinator(debounceMs = 300) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pending = new Map<string, string>();

  const scheduleSave = (
    sessionId: string,
    text: string,
    getSaveDraft: () => SessionDraftSaveBridgeFn | undefined,
    getCurrentDraft: (sid: string) => string,
  ): void => {
    const id = sessionId.trim();
    if (!id) return;
    pending.set(id, text);
    const prevTimer = timers.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
    }
    const timerId = setTimeout(() => {
      timers.delete(id);
      if (pending.get(id) === text) {
        pending.delete(id);
      }
      if (getCurrentDraft(id) !== text) {
        return;
      }
      const saveFn = getSaveDraft();
      if (saveFn) {
        void enqueueFor(id, () => saveFn({ sessionId: id, text })).catch(() => {
          // 草稿防抖保存失败不打断输入
        });
      }
    }, debounceMs);
    timers.set(id, timerId);
  };

  /**
   * 同一会话的落盘必须串行：一次在途的旧文本不能晚于关闭/拆窗前的最新保存落盘。
   * 不同会话互不覆盖，仍各自立即发起，避免卸载兜底被排队拖到下一拍。
   */
  const tails = new Map<string, Promise<void>>();
  const enqueueFor = (sessionId: string, run: () => Promise<unknown>): Promise<void> => {
    const previous = tails.get(sessionId);
    let result: Promise<void>;
    if (previous) {
      result = previous.then(() => run()).then(() => undefined);
    } else {
      try {
        result = Promise.resolve(run()).then(() => undefined);
      } catch (error) {
        result = Promise.reject(error);
      }
    }
    const settled = result.catch(() => undefined);
    tails.set(sessionId, settled);
    void settled.then(() => { if (tails.get(sessionId) === settled) tails.delete(sessionId); });
    return result;
  };

  const flushPendingOnUnmount = (
    getSaveDraft: () => SessionDraftSaveBridgeFn | undefined,
    getCurrentDraft: (sid: string) => string,
  ): number => {
    for (const timerId of timers.values()) {
      clearTimeout(timerId);
    }
    timers.clear();
    const entries = Array.from(pending.entries());
    pending.clear();
    const saveFn = getSaveDraft();
    if (!saveFn) return 0;
    let flushed = 0;
    for (const [sessionId, text] of entries) {
      if (getCurrentDraft(sessionId) === text) {
        flushed += 1;
        void enqueueFor(sessionId, () => saveFn({ sessionId, text })).catch(() => undefined);
      }
    }
    return flushed;
  };

  const flushSession = async (sessionId: string, saveDraft: SessionDraftSaveBridgeFn): Promise<void> => {
    const id = sessionId.trim();
    const text = pending.get(id);
    if (text === undefined) {
      await tails.get(id);
      return;
    }
    const timer = timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(id);
    pending.delete(id);
    try {
      await enqueueFor(id, () => saveDraft({ sessionId: id, text }));
    } catch (error) {
      if (!pending.has(id)) pending.set(id, text);
      throw error;
    }
  };
  const flushCurrentSession = async (sessionId: string, saveDraft: SessionDraftSaveBridgeFn, text: string): Promise<void> => {
    pending.set(sessionId.trim(), text);
    await flushSession(sessionId, saveDraft);
  };

  const getPendingCount = (): number => pending.size;

  return {
    scheduleSave,
    flushSession,
    flushCurrentSession,
    flushPendingOnUnmount,
    getPendingCount,
  };
}

export function getLivePendingDraftSnapshot(): string | null {
  const activeId = loadInitialActiveSessionId();
  if (activeId) {
    return liveSessionDraftSnapshots.get(activeId) ?? '';
  }
  if (liveFullNewSessionDraftSnapshot !== null) {
    return liveFullNewSessionDraftSnapshot;
  }
  return getLiveNewSessionDraftSnapshot() || null;
}

export function resolveRootPendingDraftProvider(isDetached: boolean): () => string | null {
  return isDetached ? () => '' : getLivePendingDraftSnapshot;
}
