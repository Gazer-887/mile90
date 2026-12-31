import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionDetail } from '@shared/contracts';
import { getBridgeOrNull, saveNewSessionDraft, setLiveNewSessionDraftSnapshot } from '@renderer/services/host-bridge';
import { type ComposerHandle } from '@renderer/components/chat/Composer';
import {
  setLiveFullNewSessionDraftSnapshot,
  loadInitialNewSessionDraft,
  NEW_SESSION_RECOVERY_KEY,
  setLiveSessionDraftSnapshot,
  getLiveSessionDraftSnapshot,
  getLiveSessionDraftRevision,
  bumpLiveSessionDraftRevision,
  loadInitialSessionDrafts,
  claimPendingInitialSendFailureRecovery,
  syncClaimedPendingInitialSendFailureRecoveryPaths,
  syncClaimedPendingInitialSendFailureRecoveryDraft,
  completePendingInitialSendFailureRecovery,
  releasePendingInitialSendFailureRecoveryClaim,
  markPendingInitialRecoveryErrorNotified,
  peekPendingInitialSendFailureErrorEntry,
  setLiveMountedNewSessionAttachments,
  clearLiveMountedNewSessionAttachments,
  setLivePendingNewSessionDraftAttachments,
  hasLivePendingNewSessionDraftAttachments,
  claimLivePendingNewSessionDraftAttachments,
  completeLivePendingNewSessionDraftAttachments,
  releaseLivePendingNewSessionDraftAttachmentsClaim,
  syncClaimedLivePendingNewSessionDraftAttachments,
  syncClaimedLivePendingNewSessionDraftText,
  claimPendingNewSessionSendFailureRecovery,
  completePendingNewSessionSendFailureRecovery,
  releasePendingNewSessionSendFailureRecoveryClaim,
  syncClaimedPendingNewSessionSendFailureRecoveryPaths,
  syncClaimedPendingNewSessionSendFailureRecoveryDraft,
  markPendingNewSessionRecoveryErrorNotified,
  hasInFlightNewSessionFailureRecoveryClaim,
  peekPendingNewSessionSendFailureErrorEntry,
  subscribePendingInitialDraftReconcile,
  reconcilePendingInitialDraft,
  createSessionDraftFlushCoordinator,
} from '../services/initial-send-recovery';

type DraftErrorOwner = { scope: 'new' | 'initial'; entryId: number; sessionId?: string };
interface ComposerDraftInputs {
  appInstanceTokenRef: React.RefObject<object>;
  setHostErrorState: React.Dispatch<unknown>;
  hostErrorRef: React.RefObject<unknown>;
  hostErrorOwnerRef: React.RefObject<DraftErrorOwner | null>;
  setHostError: (error: unknown, owner?: DraftErrorOwner | null) => void;
  activeSessionId: string | null;
  activeDetail: SessionDetail | null;
  activeDetailRef: React.RefObject<SessionDetail | null>;
  newSessionWorkspaceRoot: string | null;
  composerHandleRef: React.RefObject<ComposerHandle | null>;
  newSessionComposerHandleRef: React.RefObject<ComposerHandle | null>;
  activeSessionIdRef: React.RefObject<string | null>;
  appMountedRef: React.RefObject<boolean>;
}

export function useComposerDrafts({
  appInstanceTokenRef, setHostErrorState, hostErrorRef, hostErrorOwnerRef, setHostError,
  activeSessionId, activeDetail, activeDetailRef, newSessionWorkspaceRoot, composerHandleRef,
  newSessionComposerHandleRef, activeSessionIdRef, appMountedRef,
}: ComposerDraftInputs) {
  const [newSessionDraft, setNewSessionDraft] = useState<string>(() => {
    const initial = loadInitialNewSessionDraft();
    if (initial.length > 0) {
      setLiveFullNewSessionDraftSnapshot(initial);
      setLiveNewSessionDraftSnapshot(initial);
    }
    return initial;
  });
  const [, setInitialSeedStateVersion] = useState(0);
  const newSessionDraftRef = useRef(newSessionDraft);
  newSessionDraftRef.current = newSessionDraft;
  const newSessionDraftTouchedRef = useRef(false);
  const newSessionDraftPendingFlushRef = useRef(false);
  const handleNewSessionDraftChange = useCallback((next: string) => {
    newSessionDraftTouchedRef.current = true;
    newSessionDraftPendingFlushRef.current = true;
    newSessionDraftRef.current = next;
    setLiveFullNewSessionDraftSnapshot(next);
    setLiveNewSessionDraftSnapshot(next);
    setNewSessionDraft(next);
    const activeRec = activeNewSessionRecoveryClaimRef.current;
    if (activeRec !== null) {
      syncClaimedPendingNewSessionSendFailureRecoveryDraft(
        activeRec.entryId,
        activeRec.claimToken,
        next,
      );
    }
    const activeDraftAtt = activeNewSessionDraftAttClaimRef.current;
    if (activeDraftAtt !== null) {
      syncClaimedLivePendingNewSessionDraftText(activeDraftAtt, next);
    }
  }, []);

  const [sessionDrafts, setSessionDrafts] = useState<Record<string, string>>(loadInitialSessionDrafts);
  const newDraftTimerRef = useRef<number | null>(null);
  const sessionDraftCoordinatorRef = useRef(createSessionDraftFlushCoordinator(300));

  const newSessionWorkspaceRootRef = useRef<string | null>(newSessionWorkspaceRoot);
  newSessionWorkspaceRootRef.current = newSessionWorkspaceRoot;
  const [newSessionAttachmentCount, setNewSessionAttachmentCount] = useState(0);
  const [activeSessionAttachmentCount, setActiveSessionAttachmentCount] = useState(0);

  const liveNewSessionDraftAttachmentPathsRef = useRef<string[]>([]);
  const newSessionCreatingCountRef = useRef(0);
  const activeInitialRecoveryClaimRef = useRef<{
    sessionId: string;
    entryId: number;
    claimToken: object;
  } | null>(null);
  const activeNewSessionRecoveryClaimRef = useRef<{ entryId: number; claimToken: object } | null>(
    null,
  );
  const activeNewSessionDraftAttClaimRef = useRef<object | null>(null);
  const handleNewSessionAttachmentPathsChange = useCallback((paths: string[]) => {
    if (!appMountedRef.current || activeSessionIdRef.current !== null) return;
    const cleaned = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
    const activeRec = activeNewSessionRecoveryClaimRef.current;
    if (activeRec !== null) {
      syncClaimedPendingNewSessionSendFailureRecoveryPaths(
        activeRec.entryId,
        activeRec.claimToken,
        cleaned,
      );
      return;
    }
    const activeDraftAtt = activeNewSessionDraftAttClaimRef.current;
    if (activeDraftAtt !== null) {
      syncClaimedLivePendingNewSessionDraftAttachments(
        activeDraftAtt,
        cleaned,
        newSessionDraftRef.current,
      );
      return;
    }
    liveNewSessionDraftAttachmentPathsRef.current = cleaned;
    setLiveMountedNewSessionAttachments(appInstanceTokenRef.current, cleaned);
  }, []);
  const handleActiveSessionAttachmentPathsChange = useCallback((paths: string[]) => {
    if (!appMountedRef.current) return;
    const activeClaim = activeInitialRecoveryClaimRef.current;
    if (!activeClaim || activeSessionIdRef.current !== activeClaim.sessionId) {
      return;
    }
    const cleaned = Array.from(new Set(paths.map((p) => p.trim()).filter(Boolean)));
    syncClaimedPendingInitialSendFailureRecoveryPaths(
      activeClaim.sessionId,
      activeClaim.claimToken,
      cleaned,
    );
  }, []);

  useEffect(() => {
    if (!newSessionDraftTouchedRef.current) {
      return;
    }
    if (newDraftTimerRef.current !== null) {
      window.clearTimeout(newDraftTimerRef.current);
    }
    newDraftTimerRef.current = window.setTimeout(() => {
      saveNewSessionDraft(newSessionDraft);
      newSessionDraftPendingFlushRef.current = false;
      newDraftTimerRef.current = null;
    }, 300);
    return () => {
      if (newDraftTimerRef.current !== null) {
        window.clearTimeout(newDraftTimerRef.current);
        newDraftTimerRef.current = null;
      }
    };
  }, [newSessionDraft]);

  useEffect(() => {
    for (const [sid, txt] of Object.entries(sessionDrafts)) {
      setLiveSessionDraftSnapshot(sid, txt);
    }
  }, [sessionDrafts]);

  const prevActiveSessionIdForErrorRef = useRef(activeSessionId);
  useEffect(() => {
    if (prevActiveSessionIdForErrorRef.current !== activeSessionId) {
      prevActiveSessionIdForErrorRef.current = activeSessionId;
      hostErrorRef.current = null;
      hostErrorOwnerRef.current = null;
      setHostErrorState(null);
      setActiveSessionAttachmentCount(0);
    }
  }, [activeSessionId]);

  const releaseActiveInitialRecoveryClaim = useCallback(() => {
    const active = activeInitialRecoveryClaimRef.current;
    if (active) {
      activeInitialRecoveryClaimRef.current = null;
      const liveDraft =
        sessionDraftsRef.current[active.sessionId] ??
        getLiveSessionDraftSnapshot(active.sessionId) ??
        '';
      syncClaimedPendingInitialSendFailureRecoveryDraft(
        active.sessionId,
        active.claimToken,
        liveDraft,
        getLiveSessionDraftRevision(active.sessionId),
      );
      const restoreErrorNotification =
        hostErrorRef.current !== null &&
        hostErrorOwnerRef.current?.scope === 'initial' &&
        hostErrorOwnerRef.current.entryId === active.entryId;
      releasePendingInitialSendFailureRecoveryClaim(
        active.sessionId,
        active.claimToken,
        restoreErrorNotification,
      );
    }
  }, []);

  const releaseActiveNewSessionClaims = useCallback(() => {
    const activeRec = activeNewSessionRecoveryClaimRef.current;
    if (activeRec) {
      activeNewSessionRecoveryClaimRef.current = null;
      syncClaimedPendingNewSessionSendFailureRecoveryDraft(
        activeRec.entryId,
        activeRec.claimToken,
        newSessionDraftRef.current,
      );
      const restoreErrorNotification =
        hostErrorRef.current !== null &&
        hostErrorOwnerRef.current?.scope === 'new' &&
        hostErrorOwnerRef.current.entryId === activeRec.entryId;
      releasePendingNewSessionSendFailureRecoveryClaim(
        activeRec.entryId,
        activeRec.claimToken,
        restoreErrorNotification,
      );
    }
    const activeDraftAtt = activeNewSessionDraftAttClaimRef.current;
    if (activeDraftAtt) {
      activeNewSessionDraftAttClaimRef.current = null;
      releaseLivePendingNewSessionDraftAttachmentsClaim(activeDraftAtt, newSessionDraftRef.current);
    }
  }, []);

  const flushPendingInitialRecoveryFor = useCallback(
    (sid: string) => {
      if (
        !appMountedRef.current ||
        activeSessionIdRef.current !== sid ||
        prevActiveSessionIdForErrorRef.current !== sid ||
        !composerHandleRef.current ||
        composerHandleRef.current.isSubmitting?.()
      ) {
        return;
      }
      const currentDraft =
        sessionDraftsRef.current[sid] ??
        getLiveSessionDraftSnapshot(sid) ??
        activeDetailRef.current?.session.draftText ??
        '';
      const hasCurrentAttachments = Boolean(composerHandleRef.current.hasAttachments?.());
      const claimToken = {};
      const rec = claimPendingInitialSendFailureRecovery(
        sid,
        Boolean(composerHandleRef.current),
        claimToken,
        {
          currentDraft,
          hasCurrentAttachments,
          draftRevision: getLiveSessionDraftRevision(sid),
        },
      );
      if (!rec) {
        if (hostErrorRef.current === null && !activeInitialRecoveryClaimRef.current) {
          const deferred = peekPendingInitialSendFailureErrorEntry(sid);
          if (deferred) {
            setHostError(deferred.error, {
              scope: 'initial',
              sessionId: sid,
              entryId: deferred.id,
            });
          }
        }
        return;
      }
      if (!rec.errorNotified && !rec.errorDismissed) {
        markPendingInitialRecoveryErrorNotified(sid, rec.id);
        setHostError(rec.error, {
          scope: 'initial',
          sessionId: sid,
          entryId: rec.id,
        });
      }
      if (rec.text && currentDraft !== rec.text) {
        sessionDraftsRef.current = { ...sessionDraftsRef.current, [sid]: rec.text };
        setLiveSessionDraftSnapshot(sid, rec.text);
        setSessionDrafts((prev) => ({ ...prev, [sid]: rec.text! }));
      }
      if (rec.attachmentPaths.length > 0) {
        activeInitialRecoveryClaimRef.current = {
          sessionId: sid,
          entryId: rec.id,
          claimToken: rec.claimToken,
        };
        const restoreComposerToken = composerHandleRef.current?.getInstanceToken?.() ?? null;
        void Promise.resolve(composerHandleRef.current?.addAttachmentPaths(rec.attachmentPaths))
          .then((completed) => {
            if (activeInitialRecoveryClaimRef.current?.claimToken === rec.claimToken) {
              activeInitialRecoveryClaimRef.current = null;
            }
            const stillSameComposer =
              completed !== false &&
              appMountedRef.current &&
              activeSessionIdRef.current === sid &&
              (restoreComposerToken === null ||
                composerHandleRef.current?.getInstanceToken?.() === restoreComposerToken);
            if (stillSameComposer) {
              completePendingInitialSendFailureRecovery(sid, rec.claimToken);
            } else {
              const restoreErr =
                hostErrorRef.current !== null &&
                hostErrorOwnerRef.current?.scope === 'initial' &&
                hostErrorOwnerRef.current.entryId === rec.id;
              releasePendingInitialSendFailureRecoveryClaim(sid, rec.claimToken, restoreErr);
            }
          })
          .catch(() => {
            if (activeInitialRecoveryClaimRef.current?.claimToken === rec.claimToken) {
              activeInitialRecoveryClaimRef.current = null;
            }
            const restoreErr =
              hostErrorRef.current !== null &&
              hostErrorOwnerRef.current?.scope === 'initial' &&
              hostErrorOwnerRef.current.entryId === rec.id;
            releasePendingInitialSendFailureRecoveryClaim(sid, rec.claimToken, restoreErr);
          });
      }
    },
    [setHostError],
  );

  const flushPendingNewSessionRecovery = useCallback(() => {
    if (
      !appMountedRef.current ||
      activeSessionIdRef.current !== null ||
      newSessionCreatingCountRef.current > 0 ||
      newSessionComposerHandleRef.current?.isSubmitting?.()
    ) {
      return;
    }
    const currentDraft = newSessionDraftRef.current;
    const hasCurrentAttachments = Boolean(
      newSessionComposerHandleRef.current?.hasAttachments?.(),
    );
    const attachmentsReady = Boolean(
      newSessionWorkspaceRootRef.current &&
        newSessionComposerHandleRef.current?.canAcceptAttachments?.() !== false,
    );
    if (hasLivePendingNewSessionDraftAttachments()) {
      const draftToken = {};
      const claimedPaths = claimLivePendingNewSessionDraftAttachments(
        Boolean(newSessionComposerHandleRef.current),
        attachmentsReady,
        draftToken,
        currentDraft,
      );
      if (claimedPaths && claimedPaths.length > 0) {
        activeNewSessionDraftAttClaimRef.current = draftToken;
        const restoreComposerToken =
          newSessionComposerHandleRef.current?.getInstanceToken?.() ?? null;
        void Promise.resolve(
          newSessionComposerHandleRef.current?.addAttachmentPaths(claimedPaths),
        )
          .then((completed) => {
            if (activeNewSessionDraftAttClaimRef.current === draftToken) {
              activeNewSessionDraftAttClaimRef.current = null;
            }
            const stillSameComposer =
              completed !== false &&
              appMountedRef.current &&
              activeSessionIdRef.current === null &&
              (restoreComposerToken === null ||
                newSessionComposerHandleRef.current?.getInstanceToken?.() ===
                  restoreComposerToken);
            if (stillSameComposer) {
              completeLivePendingNewSessionDraftAttachments(draftToken);
              const committedPaths =
                newSessionComposerHandleRef.current?.getAttachmentPaths?.() ?? claimedPaths;
              liveNewSessionDraftAttachmentPathsRef.current = committedPaths;
              setLiveMountedNewSessionAttachments(appInstanceTokenRef.current, committedPaths);
            } else {
              releaseLivePendingNewSessionDraftAttachmentsClaim(draftToken);
            }
          })
          .catch(() => {
            if (activeNewSessionDraftAttClaimRef.current === draftToken) {
              activeNewSessionDraftAttClaimRef.current = null;
            }
            releaseLivePendingNewSessionDraftAttachmentsClaim(draftToken);
          });
      }
      if (hostErrorRef.current === null && !hasInFlightNewSessionFailureRecoveryClaim()) {
        const deferred = peekPendingNewSessionSendFailureErrorEntry();
        if (deferred) {
          setHostError(deferred.error, { scope: 'new', entryId: deferred.id });
        }
      }
      return;
    }
    if (hasInFlightNewSessionFailureRecoveryClaim()) {
      return;
    }
    const claimToken = {};
    const rec = claimPendingNewSessionSendFailureRecovery(
      Boolean(newSessionComposerHandleRef.current),
      currentDraft,
      hasCurrentAttachments,
      attachmentsReady,
      claimToken,
    );
    if (!rec) {
      const waitingStartupWorkspaceOnly =
        !attachmentsReady && !hasCurrentAttachments && currentDraft.length === 0;
      if (!waitingStartupWorkspaceOnly && hostErrorRef.current === null) {
        const deferred = peekPendingNewSessionSendFailureErrorEntry();
        if (deferred) {
          setHostError(deferred.error, { scope: 'new', entryId: deferred.id });
        }
      }
      return;
    }
    if (!rec.errorNotified && !rec.errorDismissed) {
      markPendingNewSessionRecoveryErrorNotified(rec.id);
      setHostError(rec.error, { scope: 'new', entryId: rec.id });
    }
    if (rec.text && currentDraft !== rec.text) {
      newSessionDraftTouchedRef.current = true;
      newSessionDraftPendingFlushRef.current = true;
      newSessionDraftRef.current = rec.text;
      setLiveFullNewSessionDraftSnapshot(rec.text);
      setLiveNewSessionDraftSnapshot(rec.text);
      setNewSessionDraft(rec.text);
    }
    if (rec.attachmentPaths.length > 0) {
      activeNewSessionRecoveryClaimRef.current = {
        entryId: rec.id,
        claimToken: rec.claimToken,
      };
      const restoreComposerToken =
        newSessionComposerHandleRef.current?.getInstanceToken?.() ?? null;
      void Promise.resolve(
        newSessionComposerHandleRef.current?.addAttachmentPaths(rec.attachmentPaths),
      )
        .then((completed) => {
          if (activeNewSessionRecoveryClaimRef.current?.claimToken === rec.claimToken) {
            activeNewSessionRecoveryClaimRef.current = null;
          }
          const stillSameComposer =
            completed !== false &&
            appMountedRef.current &&
            activeSessionIdRef.current === null &&
            (restoreComposerToken === null ||
              newSessionComposerHandleRef.current?.getInstanceToken?.() === restoreComposerToken);
          if (stillSameComposer) {
            completePendingNewSessionSendFailureRecovery(rec.id, rec.claimToken);
            const committedPaths =
              newSessionComposerHandleRef.current?.getAttachmentPaths?.() ?? rec.attachmentPaths;
            liveNewSessionDraftAttachmentPathsRef.current = committedPaths;
            setLiveMountedNewSessionAttachments(appInstanceTokenRef.current, committedPaths);
          } else {
            const restoreErr =
              hostErrorRef.current !== null &&
              hostErrorOwnerRef.current?.scope === 'new' &&
              hostErrorOwnerRef.current.entryId === rec.id;
            releasePendingNewSessionSendFailureRecoveryClaim(rec.id, rec.claimToken, restoreErr);
          }
        })
        .catch(() => {
          if (activeNewSessionRecoveryClaimRef.current?.claimToken === rec.claimToken) {
            activeNewSessionRecoveryClaimRef.current = null;
          }
          const restoreErr =
            hostErrorRef.current !== null &&
            hostErrorOwnerRef.current?.scope === 'new' &&
            hostErrorOwnerRef.current.entryId === rec.id;
          releasePendingNewSessionSendFailureRecoveryClaim(rec.id, rec.claimToken, restoreErr);
        });
    }
  }, [setHostError]);

  useEffect(() => {
    appMountedRef.current = true;
    const unsubscribeInitialDraftReconcile = subscribePendingInitialDraftReconcile((sid) => {
      if (sid === NEW_SESSION_RECOVERY_KEY) {
        flushPendingNewSessionRecovery();
        return;
      }
      const currentDraft = sessionDraftsRef.current[sid] ?? getLiveSessionDraftSnapshot(sid);
      const reconciled = reconcilePendingInitialDraft(sid, currentDraft, false);
      if (reconciled.cleared) {
        sessionDraftsRef.current = { ...sessionDraftsRef.current, [sid]: '' };
        setSessionDrafts((prev) => ({ ...prev, [sid]: '' }));
      }
      if (appMountedRef.current && activeSessionIdRef.current === sid) {
        setInitialSeedStateVersion((v) => v + 1);
      }
      flushPendingInitialRecoveryFor(sid);
    });
    return () => {
      unsubscribeInitialDraftReconcile();
      appMountedRef.current = false;
      const hadActiveNewSessionRecoveryClaim = activeNewSessionRecoveryClaimRef.current !== null;
      const hadActiveDraftAttClaim = activeNewSessionDraftAttClaimRef.current !== null;
      releaseActiveNewSessionClaims();
      releaseActiveInitialRecoveryClaim();
      if (
        activeSessionIdRef.current === null &&
        !hadActiveNewSessionRecoveryClaim &&
        !hadActiveDraftAttClaim
      ) {
        const livePaths =
          newSessionComposerHandleRef.current?.getAttachmentPaths?.() ??
          liveNewSessionDraftAttachmentPathsRef.current;
        if (livePaths.length > 0 && !hasLivePendingNewSessionDraftAttachments()) {
          setLivePendingNewSessionDraftAttachments(livePaths, newSessionDraftRef.current);
        }
      }
      clearLiveMountedNewSessionAttachments(appInstanceTokenRef.current);
      if (newSessionDraftPendingFlushRef.current) {
        newSessionDraftPendingFlushRef.current = false;
        saveNewSessionDraft(newSessionDraftRef.current);
      }
      sessionDraftCoordinatorRef.current.flushPendingOnUnmount(
        () => getBridgeOrNull()?.saveDraft,
        (sessionId) => sessionDraftsRef.current[sessionId] ?? '',
      );
    };
  }, [
    flushPendingInitialRecoveryFor,
    flushPendingNewSessionRecovery,
    releaseActiveInitialRecoveryClaim,
    releaseActiveNewSessionClaims,
  ]);

  const activeSessionDraftForRecovery = activeSessionId
    ? (sessionDrafts[activeSessionId] ?? activeDetail?.session.draftText ?? '')
    : '';
  useEffect(() => {
    if (activeSessionId && activeDetail) {
      flushPendingInitialRecoveryFor(activeSessionId);
    } else if (activeSessionId === null) {
      flushPendingNewSessionRecovery();
    }
  }, [
    activeSessionId,
    activeDetail,
    activeSessionDraftForRecovery,
    activeSessionAttachmentCount,
    newSessionDraft,
    newSessionWorkspaceRoot,
    newSessionAttachmentCount,
    flushPendingInitialRecoveryFor,
    flushPendingNewSessionRecovery,
  ]);

  const handleActiveDraftChange = (nextText: string, targetId = activeSessionIdRef.current) => {
    if (!targetId) return;
    const prevText =
      sessionDraftsRef.current[targetId] ??
      getLiveSessionDraftSnapshot(targetId) ??
      (activeDetailRef.current?.session.id === targetId ? activeDetailRef.current.session.draftText : undefined) ??
      '';
    if (nextText !== prevText) {
      bumpLiveSessionDraftRevision(targetId);
    }
    const activeInitialClaim = activeInitialRecoveryClaimRef.current;
    if (activeInitialClaim?.sessionId === targetId) {
      syncClaimedPendingInitialSendFailureRecoveryDraft(
        activeInitialClaim.sessionId,
        activeInitialClaim.claimToken,
        nextText,
        getLiveSessionDraftRevision(targetId),
      );
    }
    sessionDraftsRef.current = { ...sessionDraftsRef.current, [targetId]: nextText };
    setLiveSessionDraftSnapshot(targetId, nextText);
    setSessionDrafts((prev) => ({ ...prev, [targetId]: nextText }));
    sessionDraftCoordinatorRef.current.scheduleSave(
      targetId,
      nextText,
      () => getBridgeOrNull()?.saveDraft,
      (sid) => sessionDraftsRef.current[sid] ?? '',
    );
  };

  const sessionDraftsRef = useRef(sessionDrafts);
  sessionDraftsRef.current = sessionDrafts;
  const handleActiveDraftChangeRef = useRef(handleActiveDraftChange);
  handleActiveDraftChangeRef.current = handleActiveDraftChange;

  return {
    setNewSessionDraft, newSessionDraft, newSessionDraftRef, newSessionDraftTouchedRef,
    newSessionDraftPendingFlushRef, handleNewSessionDraftChange, setSessionDrafts,
    sessionDrafts, sessionDraftCoordinatorRef, setNewSessionAttachmentCount,
    activeSessionAttachmentCount, setActiveSessionAttachmentCount,
    liveNewSessionDraftAttachmentPathsRef, newSessionCreatingCountRef,
    activeInitialRecoveryClaimRef, activeNewSessionRecoveryClaimRef,
    activeNewSessionDraftAttClaimRef, handleNewSessionAttachmentPathsChange,
    handleActiveSessionAttachmentPathsChange, releaseActiveInitialRecoveryClaim,
    releaseActiveNewSessionClaims, handleActiveDraftChange, sessionDraftsRef,
    handleActiveDraftChangeRef,
  };
}
