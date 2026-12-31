import type { RespondVaultRequestInput } from '@shared/vault';
import { t } from '@shared/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileChange, SubmitApprovalInput, TimeTravelResult } from '@shared/contracts';
import { COMPOSER_ATTACHMENT_MAX } from '@renderer/components/chat/composer-model';
import type { UserMessageEdit } from '@renderer/components/chat/UserMessageActions';
import { notifySessionPathGrantsChanged } from './useSessionPathGrants';
import type { PluginComposerInsertPayload } from '@renderer/components/plugins/PluginSlotRenderer';
import { formatErrorMessage, getBridgeOrNull, requireBridge, setLiveNewSessionDraftSnapshot } from '@renderer/services/host-bridge';
import { decodeComposerDraft, encodeComposerDraft, encodeQuoteChip, type QuoteChipInput, type AnnotationChipItem } from '@shared/composer-chips';
import { collectApprovalNotices, partitionApprovals } from '@renderer/utils/approval';
import { extractBaseName } from '@renderer/utils/format';
import { redactDiagnosticText } from '@renderer/components/common/ErrorBoundary';
import type { BrowserCaptureAttachment } from '@shared/browser';
import {
  setLiveFullNewSessionDraftSnapshot,
  setLiveSessionDraftSnapshot,
  getLiveSessionDraftRevision,
  getLiveSessionDraftSnapshot,
  isLivePendingInitialDraftSeedOwned,
} from '../services/initial-send-recovery';
import type { useComposerDrafts } from './useComposerDrafts';
import { type useWindowState } from './useThemeAndWindowSync';
import { type useSessionState, type useSessionOrganization } from './useSessionController';
import { type useComposerModel } from './useComposerModel';
import { type useComposerPipeline } from './useComposerPipeline';

export function useConversationActions(
  windowState: ReturnType<typeof useWindowState>,
  sessionState: ReturnType<typeof useSessionState>,
  modelState: ReturnType<typeof useComposerModel>,
  drafts: ReturnType<typeof useComposerDrafts>,
  organization: ReturnType<typeof useSessionOrganization>,
  sending: ReturnType<typeof useComposerPipeline>,
) {
  const {
    setSettingsOpen, settingsOpenRef, setMainCrashDiagnostics,
    setMainCrashRecoverToNewSession,
  } = windowState;
  const {
    setHostError, setSessions, activeDetailRef, setForkingMessageId,
    setPendingApprovals, toast, setPendingQuestions, restoringChangeId, setRestoringChangeId,
    activeSessionIdRef, applyDetailFor, refreshQueueSnapshot, appMountedRef,
  } = sessionState;
  const { composerTextareaRef, composerHandleRef } = modelState;
  const {
    sessionDraftCoordinatorRef, sessionDraftsRef, setSessionDrafts, handleActiveDraftChange,
    handleActiveDraftChangeRef, newSessionDraftRef, newSessionDraftTouchedRef,
    newSessionDraftPendingFlushRef, setNewSessionDraft,
  } = drafts;
  const { handleSelectSession } = organization;
  const { handleSendInActiveSession } = sending;

  // GenUI 组件动作回传：按上游协议模板拼为普通用户消息，触发新一轮。
  const handleGenuiAction = (action: string, payload: Record<string, unknown>) => {
    const text = `[genui-action] ${action}。用户刚刚在界面中触发了动作 "${action}"，请根据组件数据执行相应操作，并用 dsh-ui 输出更新后的界面。 组件数据: ${JSON.stringify(payload)}`;
    // 内部输入：模型看到这条动作，但界面不把它显示成「用户发的源码」（T-11）。
    void handleSendInActiveSession(text, undefined, undefined, true).catch(
      () => undefined,
    );
  };

  /** 撤销一条排队中的消息。 */
  const handleRemoveQueuedMessage = async (messageId: string) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    try {
      const res = await requireBridge().removeQueuedMessage({ sessionId, messageId });
      await refreshQueueSnapshot(sessionId);
      if (activeSessionIdRef.current === sessionId) {
        toast?.show(res.removed
          ? { tone: 'success', message: t('errors.hookQueuedMessageRemoved') }
          : { tone: 'info', message: t('errors.hookQueuedMessageBusyOrGone') });
      }
    } catch (err) {
      if (activeSessionIdRef.current === sessionId) setHostError(err);
    }
  };

  const handleReclaimQueuedMessage = async (messageId: string) => {
    const sessionId = activeSessionIdRef.current;
    const composer = composerHandleRef.current;
    if (!sessionId || !composer?.restoreDraft) return;
    const composerToken = composer.getInstanceToken?.();
    const blocked = t('errors.hookReclaimComposerOccupied');
    if (!composer.canRestoreDraft?.()) {
      toast?.show({ tone: 'error', message: blocked });
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge) return;
    const input = { sessionId, messageId };
    let claimed = false;
    try {
      const peeked = await bridge.peekQueuedMessage?.({ ...input, claim: true });
      if (!peeked) return;
      claimed = peeked.claimed;
      if (activeSessionIdRef.current !== sessionId) return;
      if (!peeked.found || !claimed) {
        toast?.show({
          tone: 'error',
          message: peeked.found ? t('errors.hookQueuedMessageBusy') : t('errors.hookQueuedMessageGone'),
        });
        return;
      }
      const accepted = await composer.restoreDraft(peeked.text, peeked.attachments, async () => {
        if (bridge.saveDraft) {
          await sessionDraftCoordinatorRef.current.flushSession(sessionId, bridge.saveDraft.bind(bridge));
        }
        if (activeSessionIdRef.current !== sessionId ||
          composerHandleRef.current?.getInstanceToken?.() !== composerToken) return false;
        const result = await bridge.reclaimQueuedMessage?.(input);
        if (!result?.reclaimed) throw new Error(t('errors.hookQueuedMessageGone'));
        setLiveSessionDraftSnapshot(sessionId, result.text);
        sessionDraftsRef.current = { ...sessionDraftsRef.current, [sessionId]: result.text };
        setSessionDrafts((prev) => ({ ...prev, [sessionId]: result.text }));
        return true;
      });
      if (activeSessionIdRef.current === sessionId) {
        toast?.show(accepted
          ? { tone: 'success', message: t('errors.hookQueuedMessageReclaimed') }
          : { tone: 'error', message: blocked });
      }
    } catch (err) {
      if (activeSessionIdRef.current === sessionId) {
        toast?.show({ tone: 'error', message: formatErrorMessage(err).message });
      }
    } finally {
      if (claimed) await bridge.releaseQueuedReclaim?.(input).catch(() => undefined);
      await refreshQueueSnapshot(sessionId);
    }
  };

  /** 恢复请求取所选改动的会话归属，提示留在发起操作的工作台。 */
  const handleRestoreChange = async (change: FileChange) => {
    const foregroundSessionId = activeSessionIdRef.current;
    if (!foregroundSessionId || restoringChangeId) return;
    const { sessionId } = change;
    setRestoringChangeId(change.id);
    setHostError(null);
    try {
      const bridge = requireBridge();
      const restored = await bridge.workbenchRestoreChange({
        sessionId,
        changeId: change.id,
      });
      if (activeSessionIdRef.current === foregroundSessionId) {
        toast?.show({
          tone: 'success',
          message: t('errors.hookFileRestored', { file: extractBaseName(change.path) || t('errors.hookFile') }),
        });
        applyDetailFor(sessionId, (detail) => ({
          ...detail,
          fileChanges: [restored, ...detail.fileChanges.filter((item) => item.id !== restored.id)],
        }));
      }
      return restored;
    } catch (err) {
      if (activeSessionIdRef.current === foregroundSessionId) setHostError(err);
    } finally {
      setRestoringChangeId(null);
    }
  };

  const handleEditUserMessage = async (content: string, edit?: UserMessageEdit) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || (edit && edit.message.sessionId !== sessionId)) return;
    const composer = composerHandleRef.current;
    const attachments = edit?.message.attachments?.map(({ id, path, kind, name, sha256 }) =>
      ({ id, path, kind, name, sha256 })) ?? [];
    if (edit && edit.action !== 'copy') {
      const bridge = requireBridge();
      if (!bridge.rewriteSessionMessage) throw new Error(t('errors.desktop.timeTravel'));
      const result = await bridge.rewriteSessionMessage({
        sessionId, messageId: edit.message.id, text: content, resend: false,
      });
      let attachmentError: unknown;
      if (attachments.length) {
        try {
          await bridge.saveDraft({ sessionId: result.session.id, attachments });
        } catch (error) {
          attachmentError = error;
        }
      }
      if (appMountedRef.current && activeSessionIdRef.current === sessionId) {
        handleSelectSession(result.session.id);
        if (attachmentError) setHostError(attachmentError);
      }
      void bridge.listSessions(null).then((sessions) => {
        if (appMountedRef.current) setSessions(sessions);
      }).catch((error) => {
        if (activeSessionIdRef.current === result.session.id && !attachmentError) setHostError(error);
      });
      if (edit.action === 'resend' && !attachmentError) {
        try {
          await bridge.send({ sessionId: result.session.id, text: content, attachments, clearDraft: true });
          await refreshSessionDetail(result.session.id);
        } catch (error) {
          if (activeSessionIdRef.current === result.session.id) setHostError(error);
        }
      }
      return;
    }

    if (composer?.restoreDraft && composer.canRestoreDraft?.()) {
      if (!await composer.restoreDraft(content, attachments)) throw new Error(t('team.editDraftUnavailable'));
      return;
    }
    const current = sessionDraftsRef.current[sessionId] ?? activeDetailRef.current?.session.draftText ?? '';
    if ((current.trim() || composer?.hasAttachments?.()) && !window.confirm(t('team.replaceEditedDraft'))) return;
    if (attachments.length && (!composer || !await composer.addAttachmentPaths(attachments.map(({ path }) => path)))) {
      throw new Error(t('team.editDraftUnavailable'));
    }
    if (activeSessionIdRef.current !== sessionId) return;
    handleActiveDraftChange(content);
    window.requestAnimationFrame(() => {
      if (activeSessionIdRef.current === sessionId) composerHandleRef.current?.focus();
    });
  };

  /** 继续被暂停的队列（P0）：解除暂停并按序恢复自动发送。 */
  const handleResumeQueue = async () => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    setHostError(null);
    try {
      const bridge = requireBridge();
      const res = await bridge.resumeQueue({ sessionId });
      const detail = await refreshQueueSnapshot(sessionId);
      if (activeSessionIdRef.current === sessionId && detail && !detail.queuePaused) {
        toast?.show({
          tone: 'success',
          message: res.pendingCount > 0 ? t('errors.hookQueueResumedSending') : t('errors.hookQueueResumed'),
        });
      }
    } catch (err) {
      if (activeSessionIdRef.current === sessionId) setHostError(err);
      toast?.show({
        tone: 'error',
        message: t('errors.hookQueueResumeFailed', { detail: err instanceof Error ? err.message : String(err) }),
      });
    }
  };

  const [stoppingSessions, setStoppingSessions] = useState<ReadonlySet<string>>(() => new Set());
  const stopsInFlight = useRef(new Set<string>());
  const handleStopSession = async () => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || stopsInFlight.current.has(sessionId)) return;
    stopsInFlight.current.add(sessionId);
    setStoppingSessions(new Set(stopsInFlight.current));
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bridge = requireBridge();
      let onStopped!: () => void;
      const stopped = new Promise<'event'>((resolve) => {
        onStopped = () => resolve('event');
      });
      unsubscribe = bridge.subscribe(sessionId, (event) => {
        if (event.type === 'turn.stopped' || (event.type === 'session.status' && event.payload.status === 'idle')) {
          onStopped();
        }
      });
      await bridge.stop(sessionId);
      const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), 800); });
      if (await Promise.race([stopped, deadline]) === 'timeout') {
        const previous = activeDetailRef.current;
        const detail = await bridge.getSession(sessionId);
        if (detail && appMountedRef.current && activeSessionIdRef.current === sessionId) {
          applyDetailFor(sessionId, (current) => current === previous ? detail : current);
        }
      }
    } catch (err) {
      if (appMountedRef.current && activeSessionIdRef.current === sessionId) setHostError(err);
    } finally {
      unsubscribe?.();
      clearTimeout(timer);
      stopsInFlight.current.delete(sessionId);
      if (appMountedRef.current) setStoppingSessions(new Set(stopsInFlight.current));
    }
  };
  const stopping = sessionState.activeSessionId !== null && stoppingSessions.has(sessionState.activeSessionId);

  /**
   * 浏览器页签把核对通过的截图与批注交给输入台：只填草稿，不直接发送。
   * 截图文件路径与批注文字已经写在 payload.text 里；图片进多模态需要附件链路，
   * 当前先把文字与路径交回用户，由用户决定是否发送。
   */
  /**
   * 浏览器页签把核对通过的截图与批注交给输入台：
   * 文本并入草稿，截图作为附件直接注入（与用户拖入同一路径，走同一套校验）。
   */
  const handleInsertBrowserCapture = (payload: {
    sessionId: string;
    text: string;
    attachments: BrowserCaptureAttachment[];
  }) => {
    const targetId = activeSessionIdRef.current;
    const composer = composerHandleRef.current;
    if (!targetId || targetId !== payload.sessionId || (payload.attachments.length > 0 && !composer)) return false;
    const paths = payload.attachments.map((attachment) => attachment.path).filter(Boolean);
    if (paths.length && composer) {
      const combined = new Set([...(composer.getAttachmentPaths?.() ?? []), ...paths].map((path) => path.trim().toLowerCase()));
      const oversized = payload.attachments.some(({ sizeBytes }) => sizeBytes > 10 * 1024 * 1024);
      if (combined.size > COMPOSER_ATTACHMENT_MAX || oversized || composer.canAcceptAttachments?.() === false) {
        toast?.show({ tone: 'error', message: oversized ? t('team.captureTooLarge') :
          t('chat.composerAttachmentLimit', { count: COMPOSER_ATTACHMENT_MAX }) });
        return false;
      }
      void composer.addAttachmentPaths(paths).then((accepted) => {
        if (!accepted && activeSessionIdRef.current === targetId) setHostError(new Error(t('team.editDraftUnavailable')));
      }).catch(setHostError);
    }
    const current = decodeComposerDraft(sessionDraftsRef.current[targetId] ?? activeDetailRef.current?.session.draftText ?? '');
    handleActiveDraftChange(encodeComposerDraft({
      ...current, text: [current.text, payload.text].filter((text) => text.trim()).join('\n\n'),
    }));
    return true;
  };

  const quoteDraft = (current: string, quote: QuoteChipInput) => {
    const draft = decodeComposerDraft(current);
    const chip = encodeQuoteChip(quote);
    return encodeComposerDraft({ ...draft, text: draft.text.trim() ? draft.text + ' ' + chip : chip });
  };

  const insertQuoteInMain = async (quote: QuoteChipInput, parentId?: string): Promise<boolean> => {
    const targetId = parentId ?? activeSessionIdRef.current;
    if (!targetId) return false;
    const insert = (fallback: string) => {
      const isActive = activeSessionIdRef.current === targetId;
      const composer = isActive ? composerHandleRef.current : null;
      // 回传提案追加到草稿，保留输入台当前选区中的文字。
      if (composer?.insertQuoteChip && (!parentId || quote.side)) {
        composer.insertQuoteChip(quote);
      } else {
        const current = sessionDraftsRef.current[targetId] ?? getLiveSessionDraftSnapshot(targetId) ?? fallback;
        handleActiveDraftChange(quoteDraft(current, quote), targetId);
      }
      if (!isActive) return;
      window.requestAnimationFrame(() => {
        if (activeSessionIdRef.current === targetId) composerHandleRef.current?.focus();
      });
    };

    try {
      if (activeSessionIdRef.current === targetId) {
        const session = activeDetailRef.current?.session;
        insert(session?.id === targetId ? session.draftText : '');
      } else {
        const bridge = requireBridge();
        const detail = await bridge.getSession(targetId);
        if (!detail || detail.session.deletedAt || detail.session.archivedAt) throw new Error(t('team.handbackUnavailable'));
        insert(detail.session.draftText);
        await sessionDraftCoordinatorRef.current.flushSession(targetId, bridge.saveDraft.bind(bridge));
      }
      if (parentId) toast?.show({ tone: 'success', message: t('team.broughtBackToMain') });
      return true;
    } catch (error) {
      toast?.show({ tone: 'error', message: formatErrorMessage(error).message });
      return false;
    }
  };

  const handleQuoteOrAnnotateSelection = (mode: 'quote' | 'annotate', rawText: string) => {
    if (mode === 'quote' && rawText.trim()) void insertQuoteInMain({ excerpt: rawText.trim() });
  };

  const handleOpenDiagnosticsPreview = useCallback((diagnostics: string) => {
    const cleaned = redactDiagnosticText(diagnostics).trim();
    if (!cleaned) return;
    setMainCrashRecoverToNewSession(false);
    setMainCrashDiagnostics(cleaned);
  }, []);

  const handleOpenMainCrashPreview = useCallback((diagnostics: string) => {
    const cleaned = redactDiagnosticText(diagnostics).trim();
    if (!cleaned) return;
    setMainCrashRecoverToNewSession(true);
    setMainCrashDiagnostics(cleaned);
  }, []);

  const handleAskAiDiagnostics = useCallback((diagnostics: string) => {
    const cleaned = redactDiagnosticText(diagnostics).trim();
    if (!cleaned) return;
    if (settingsOpenRef.current) {
      setSettingsOpen(false);
    }
    const targetId = activeSessionIdRef.current;
    if (targetId) {
      const current =
        sessionDraftsRef.current[targetId] ?? activeDetailRef.current?.session.draftText ?? '';
      const decoded = decodeComposerDraft(current);
      const nextBody = decoded.text.trim()
        ? decoded.text.endsWith('\n')
          ? `${decoded.text}\n${cleaned}`
          : `${decoded.text}\n\n${cleaned}`
        : cleaned;
      handleActiveDraftChangeRef.current(
        encodeComposerDraft({
          text: nextBody,
          annotations: decoded.annotations,
          topLongTexts: decoded.topLongTexts,
        }),
      );
    } else {
      const prev = newSessionDraftRef.current;
      const next = !prev.trim()
        ? cleaned
        : prev.endsWith('\n')
          ? `${prev}\n${cleaned}`
          : `${prev}\n\n${cleaned}`;
      newSessionDraftTouchedRef.current = true;
      newSessionDraftPendingFlushRef.current = true;
      newSessionDraftRef.current = next;
      setLiveFullNewSessionDraftSnapshot(next);
      setLiveNewSessionDraftSnapshot(next);
      setNewSessionDraft(next);
    }
    window.requestAnimationFrame(() => {
      if (composerHandleRef.current) {
        composerHandleRef.current.focus();
      } else {
        composerTextareaRef.current?.focus();
      }
    });
  }, []);

  const handlePluginComposerInsert = useCallback((payload: PluginComposerInsertPayload) => {
    if (composerHandleRef.current?.insertFromPlugin) {
      composerHandleRef.current.insertFromPlugin(payload);
      return;
    }
    const hasImagePayload =
      typeof payload.imageDataUrl === 'string' &&
      /^data:image\/[a-zA-Z0-9.+-]+;base64,/u.test(payload.imageDataUrl);
    const hasFilePath = typeof payload.filePath === 'string' && payload.filePath.trim().length > 0;
    const mode: 'text' | 'attach' =
      payload.mode ??
      (typeof payload.text === 'string' && payload.text.trim().length > 0 && !hasImagePayload && !hasFilePath
        ? 'text'
        : 'attach');
    const targetId = activeSessionIdRef.current;

    if (mode === 'text') {
      if (typeof payload.text === 'string' && payload.text.trim().length > 0) {
        if (targetId) {
          const current =
            sessionDraftsRef.current[targetId] ?? activeDetailRef.current?.session.draftText ?? '';
          const decoded = decodeComposerDraft(current);
          const nextBody = decoded.text.trim()
            ? decoded.text.endsWith('\n')
              ? `${decoded.text}\n${payload.text}`
              : `${decoded.text}\n\n${payload.text}`
            : payload.text;
          handleActiveDraftChangeRef.current(
            encodeComposerDraft({
              text: nextBody,
              annotations: decoded.annotations,
              topLongTexts: decoded.topLongTexts,
            }),
          );
        } else {
          const prev = newSessionDraftRef.current;
          const next = !prev.trim()
            ? payload.text
            : prev.endsWith('\n')
              ? `${prev}\n${payload.text}`
              : `${prev}\n\n${payload.text}`;
          newSessionDraftTouchedRef.current = true;
          newSessionDraftPendingFlushRef.current = true;
          newSessionDraftRef.current = next;
          setLiveFullNewSessionDraftSnapshot(next);
          setLiveNewSessionDraftSnapshot(next);
          setNewSessionDraft(next);
        }
        window.requestAnimationFrame(() => {
          if (composerHandleRef.current) {
            composerHandleRef.current.focus();
          } else {
            composerTextareaRef.current?.focus();
          }
        });
      }
      return;
    }

    if (hasFilePath && payload.filePath) {
      void composerHandleRef.current?.addAttachmentPaths([payload.filePath.trim()]);
    }
  }, []);

  /** 助手消息反馈：乐观更新，失败回滚并提示。 */
  const handleMessageFeedback = async (
    messageId: string,
    next: 'like' | 'dislike' | null,
  ) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    const previous = activeDetailRef.current?.messageFeedback ?? {};
    applyDetailFor(sessionId, (prev) => ({
      ...prev,
      messageFeedback: next
        ? { ...prev.messageFeedback, [messageId]: next }
        : Object.fromEntries(
            Object.entries(prev.messageFeedback).filter(([id]) => id !== messageId),
          ),
    }));
    try {
      const bridge = requireBridge();
      const updated = await bridge.setMessageFeedback({ sessionId, messageId, feedback: next });
      applyDetailFor(sessionId, (prev) => ({ ...prev, messageFeedback: updated }));
    } catch (err) {
      applyDetailFor(sessionId, (prev) => ({ ...prev, messageFeedback: previous }));
      if (activeSessionIdRef.current === sessionId) setHostError(err);
    }
  };

  /**
   * 从某条助手消息分叉：以它为锚点复制出一个子会话。
   * 只复制消息与文件改动归属，不复制用量计费行（计费归原会话）。
   */
  const handleForkFromMessage = async (messageId: string) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    setForkingMessageId(messageId);
    try {
      const bridge = requireBridge();
      const created = await bridge.forkSession({ sessionId, atMessageId: messageId });
      if (!appMountedRef.current) return;
      const list = await bridge.listSessions(null);
      if (!appMountedRef.current) return;
      setSessions(list);
      handleSelectSession(created.id);
    } catch (err) {
      if (appMountedRef.current && activeSessionIdRef.current === sessionId) {
        setHostError(err);
      }
    } finally {
      if (appMountedRef.current) setForkingMessageId(null);
    }
  };

  const refreshSessionDetail = useCallback(async (sessionId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.getSession) return;
    const previous = activeDetailRef.current;
    try {
      const detail = await bridge.getSession(sessionId);
      if (!appMountedRef.current || activeSessionIdRef.current !== sessionId || !detail) return;
      applyDetailFor(sessionId, (current) => current === previous ? detail : current);
    } catch {
      // 刷新失败时保留现有状态，不伪造
    }
  }, []);

  const approvalsInFlight = useRef(new Set<string>());
  const handleRespondApproval = async (
    sessionId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    reason?: string | null,
    grantScope?: SubmitApprovalInput['grantScope'],
  ) => {
    if (activeSessionIdRef.current !== sessionId || approvalsInFlight.current.has(approvalId)) {
      throw new Error(t('errors.hookApprovalBusyOrGone'));
    }
    approvalsInFlight.current.add(approvalId);
    try {
      await requireBridge().respondApproval({
        sessionId,
        approvalId,
        decision,
        ...(reason ? { reason } : {}),
        ...(grantScope ? { grantScope } : {}),
      });
      if (!appMountedRef.current) return;
      setPendingApprovals((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).filter((r) => r.id !== approvalId),
      }));
      if (grantScope === 'session' || grantScope === 'permanent') notifySessionPathGrantsChanged();
      if (activeSessionIdRef.current === sessionId) await refreshSessionDetail(sessionId);
    } finally {
      approvalsInFlight.current.delete(approvalId);
    }
  };

  const handleRespondVaultRequest = async (input: RespondVaultRequestInput) => {
    const respond = requireBridge().vaultRespondRequest;
    if (!respond) throw new Error(t('errors.vaultUnavailable'));
    return respond(input);
  };
  const handleRespondQuestion = async (
    requestId: string,
    answers: Record<string, string>,
    cancelled?: boolean,
  ) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) throw new Error(t('team.questionSubmitFailed'));
    await requireBridge().respondQuestion({
      sessionId, requestId, answers, ...(cancelled ? { cancelled: true } : {}),
    });
    setPendingQuestions((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] ?? []).filter((r) => r.id !== requestId),
    }));
  };

  useEffect(() => {
    const onTravelApplied = (event: Event) => {
      const { sourceSessionId, result, select } = (event as CustomEvent<{
        sourceSessionId: string; result: TimeTravelResult; select: boolean;
      }>).detail;
      if (result.session.id === sourceSessionId) {
        if (activeSessionIdRef.current === sourceSessionId) void refreshSessionDetail(sourceSessionId);
        return;
      }
      void requireBridge().listSessions(null).then((list) => {
        if (!appMountedRef.current) return;
        setSessions(list);
        if (select && activeSessionIdRef.current === sourceSessionId) handleSelectSession(result.session.id);
        if (select && result.mode === 'branch_only') {
          toast?.show({ tone: 'success', message: t('team.travelSummaryBranchOnly') });
        }
      }).catch(setHostError);
    };
    window.addEventListener('jsll:time-travel-applied', onTravelApplied);
    return () => window.removeEventListener('jsll:time-travel-applied', onTravelApplied);
  }, [handleSelectSession, refreshSessionDetail, toast]);

  return {
    handleGenuiAction, handleRemoveQueuedMessage, handleReclaimQueuedMessage,
    handleRestoreChange, handleEditUserMessage, handleResumeQueue, handleStopSession, stopping,
    handleInsertBrowserCapture, handleQuoteOrAnnotateSelection, insertQuoteInMain, handleOpenDiagnosticsPreview,
    handleOpenMainCrashPreview, handleAskAiDiagnostics, handlePluginComposerInsert,
    handleMessageFeedback, handleForkFromMessage, handleRespondApproval,
    handleRespondVaultRequest, handleRespondQuestion,
  };
}

export function useComposerAnnotations(
  sessionState: ReturnType<typeof useSessionState>,
  drafts: ReturnType<typeof useComposerDrafts>,
) {
  const { activeDetailRef, activeSessionIdRef, activeSession } = sessionState;
  const {
    sessionDrafts, activeSessionAttachmentCount, sessionDraftsRef, handleActiveDraftChangeRef,
  } = drafts;

  const activeSessionRawDraft = activeSession
    ? (sessionDrafts[activeSession.id] ?? activeSession.draftText ?? '')
    : '';
  const isActiveInitialSendPendingSameDraft = Boolean(
    activeSession &&
      activeSessionAttachmentCount === 0 &&
      isLivePendingInitialDraftSeedOwned(
        activeSession.id,
        null,
        activeSessionRawDraft,
        getLiveSessionDraftRevision(activeSession.id),
      ),
  );
  const activeSessionAnnotations = useMemo(
    () => decodeComposerDraft(activeSessionRawDraft).annotations,
    [activeSessionRawDraft],
  );
  const updateActiveSessionAnnotations = useCallback(
    (updater: (prev: AnnotationChipItem[]) => AnnotationChipItem[]) => {
      const targetId = activeSessionIdRef.current;
      if (!targetId) return;
      const currentRaw =
        sessionDraftsRef.current[targetId] ?? activeDetailRef.current?.session.draftText ?? '';
      const decoded = decodeComposerDraft(currentRaw);
      const nextAnnotations = updater(decoded.annotations).map((item, idx) => ({
        ...item,
        index: idx + 1,
      }));
      const encoded = encodeComposerDraft({
        text: decoded.text,
        annotations: nextAnnotations,
        topLongTexts: decoded.topLongTexts,
      });
      handleActiveDraftChangeRef.current(encoded);
    },
    [],
  );
  const handleCreateActiveAnnotation = useCallback(
    (item: Omit<AnnotationChipItem, 'id' | 'index'>) => {
      updateActiveSessionAnnotations((prev) => [
        ...prev,
        {
          ...item,
          id: `ann_${Date.now().toString(36)}_${prev.length + 1}`,
          index: prev.length + 1,
        },
      ]);
    },
    [updateActiveSessionAnnotations],
  );
  const handleUpdateActiveAnnotation = useCallback(
    (id: string, comment: string) => {
      updateActiveSessionAnnotations((prev) =>
        prev.map((a) => (a.id === id ? { ...a, comment } : a)),
      );
    },
    [updateActiveSessionAnnotations],
  );
  const handleDeleteActiveAnnotation = useCallback(
    (id: string) => {
      updateActiveSessionAnnotations((prev) => prev.filter((a) => a.id !== id));
    },
    [updateActiveSessionAnnotations],
  );
  const handleClearActiveAnnotations = useCallback(() => {
    updateActiveSessionAnnotations(() => []);
  }, [updateActiveSessionAnnotations]);

  return {
    isActiveInitialSendPendingSameDraft, activeSessionAnnotations,
    handleCreateActiveAnnotation, handleUpdateActiveAnnotation, handleDeleteActiveAnnotation,
    handleClearActiveAnnotations,
  };
}

export function useApprovalDisplay(
  sessionState: ReturnType<typeof useSessionState>,
  organization: ReturnType<typeof useSessionOrganization>,
) {
  const { activeSessionId, activeDetail, sessionLoading, pendingApprovals, pendingQuestions } = sessionState;
  const { scrollToActionOnNotifyRef, approvalAnchorRef } = organization;

  const currentApprovals = activeSessionId ? pendingApprovals[activeSessionId] ?? [] : [];
  const activeVaultRequests = activeSessionId ? sessionState.pendingVaultRequests[activeSessionId] ?? [] : [];
  const activeQuestions = activeSessionId ? pendingQuestions[activeSessionId] ?? [] : [];

  const [approvalClockMs, setApprovalClockMs] = useState(() => Date.now());
  useEffect(() => {
    if (currentApprovals.length === 0) return;
    setApprovalClockMs(Date.now());
    const timer = window.setInterval(() => setApprovalClockMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [currentApprovals.length]);

  const { active: activeApprovals, expired: expiredApprovals } = useMemo(
    () => partitionApprovals(currentApprovals, approvalClockMs),
    [currentApprovals, approvalClockMs],
  );
  useEffect(() => {
    if (sessionLoading || !activeSessionId) return;
    if (scrollToActionOnNotifyRef.current !== activeSessionId) return;
    if (activeVaultRequests.length > 0 || activeQuestions.length > 0 || activeApprovals.length > 0) {
      scrollToActionOnNotifyRef.current = null;
      window.requestAnimationFrame(() => {
        approvalAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      return;
    }
    if (activeDetail?.session.id === activeSessionId) {
      scrollToActionOnNotifyRef.current = null;
    }
  }, [
    activeSessionId,
    sessionLoading,
    currentApprovals.length,
    activeVaultRequests.length, activeQuestions.length,
    activeDetail?.session.id,
  ]);
  const activeApprovalIds = useMemo(
    () => new Set(activeApprovals.map((r) => r.id)),
    [activeApprovals],
  );
  const approvalNotices = useMemo(
    () =>
      collectApprovalNotices(
        expiredApprovals,
        activeDetail?.approvalAudits ?? [],
        activeApprovalIds,
      ),
    [expiredApprovals, activeDetail, activeApprovalIds],
  );

  return {
    activeVaultRequests, activeQuestions, activeApprovals, approvalNotices,
  };
}
