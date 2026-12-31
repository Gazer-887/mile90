import { z } from 'zod';
import { CoreError, localizedValidationError, notFound, unsupported } from '../../core/errors.js';
import type { CodeReviewService } from '../../core/review/review-service.js';
import type { AppSettings } from '../../shared/desktop.js';
import type {
  ReviewFindingStatus,
  ReviewGitContext,
  ReviewGitDiffBundle,
  ReviewProgressEvent,
  ReviewReplyLocale,
  ReviewStartBridgeInput,
  ReviewTarget,
} from '../../shared/contracts.js';
import { getLocale, t, translate } from '../../shared/i18n/index.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export const reviewSessionIdSchema = z.string().min(1).max(200);

export const reviewStartSchema = z.strictObject({
  sessionId: reviewSessionIdSchema,
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('uncommitted') }),
    z.strictObject({ kind: z.literal('baseBranch'), baseBranch: z.string().min(1).max(256) }),
    z.strictObject({ kind: z.literal('commit'), sha: z.string().min(1).max(128) }),
    z.strictObject({
      kind: z.literal('custom'),
      instructions: z.string().min(1).max(16_000),
      includeUncommittedDiff: z.boolean().optional(),
    }),
  ]),
  model: z.strictObject({
    providerId: z.string().min(1).max(128),
    modelId: z.string().min(1).max(256),
  }).optional(),
  replyLocale: z.enum(['zh-CN', 'en-US']).optional(),
});

export const reviewCancelSchema = z.strictObject({ sessionId: reviewSessionIdSchema });
export const reviewGetReportsSchema = z.strictObject({ sessionId: reviewSessionIdSchema });
export const reviewGetGitContextSchema = z.strictObject({ sessionId: reviewSessionIdSchema });
export const reviewUpdateFindingStatusSchema = z.strictObject({
  sessionId: reviewSessionIdSchema,
  reportId: z.string().min(1).max(128),
  findingId: z.string().min(1).max(128),
  status: z.enum(['open', 'sent_to_fix', 'dismissed']),
});

export interface DesktopReviewActions {
  service: CodeReviewService;
  getSession(sessionId: string): {
    workspaceRoot: string;
    providerId: string | null;
    modelId: string | null;
    deletedAt?: string | null;
  } | null;
  getSettings(): AppSettings;
  getGitContext(workspaceRoot: string): Promise<ReviewGitContext>;
  collectGitDiff(input: { workspaceRoot: string; target: ReviewTarget; signal: AbortSignal }): Promise<ReviewGitDiffBundle>;
  dispose?(): void;
}

function requireSession(actions: DesktopReviewActions, sessionId: string): NonNullable<ReturnType<DesktopReviewActions['getSession']>> {
  const session = actions.getSession(sessionId);
  if (!session || session.deletedAt) throw notFound('Session', sessionId);
  return session;
}

function resolveStartInput(
  input: ReviewStartBridgeInput,
  actions: DesktopReviewActions,
  session: NonNullable<ReturnType<DesktopReviewActions['getSession']>>,
): { sessionId: string; workspaceRoot: string; target: ReviewTarget; model: { providerId: string; modelId: string }; replyLocale: ReviewReplyLocale } {
  const settings = actions.getSettings();
  const providerId = input.model?.providerId ?? session.providerId ?? settings.defaultProviderId;
  const modelId = input.model?.modelId ?? session.modelId ?? settings.defaultModelId;
  if (!providerId || !modelId) {
    throw localizedValidationError((locale) => translateReviewValidation(locale));
  }
  return {
    sessionId: input.sessionId,
    workspaceRoot: session.workspaceRoot,
    target: input.target,
    model: { providerId, modelId },
    replyLocale: input.replyLocale ?? (getLocale() === 'zh-CN' ? 'zh-CN' : 'en-US'),
  };
}

function translateReviewValidation(locale: 'zh-CN' | 'en-US'): string {
  return translate(locale, 'errors.hostStage.reviewModelRequired');
}

export function registerReviewHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  resolvedReview: DesktopReviewActions | undefined,
  getWindowWebContents: () => IpcTargetWebContents | IpcTargetWebContents[] | null,
): { cleanupWindow(webContentsId: number): void; dispose(): void } {
  const subscribers = new Set<number>();
  let unsubscribeReviewEvents: (() => void) | null = null;
  const requireReview = (): DesktopReviewActions => {
    if (!resolvedReview) throw unsupported(t('errors.host.reviewUnavailable'));
    return resolvedReview;
  };
  const queueReviewEvent = (event: ReviewProgressEvent): void => {
    if (subscribers.size === 0) return;
    const windows = getWindowWebContents();
    const authorized = Array.isArray(windows) ? windows : windows ? [windows] : [];
    for (const wc of authorized) {
      if (!wc || !subscribers.has(wc.id) || wc.isDestroyed?.()) continue;
      try {
        wc.send(IPC_CHANNELS.REVIEW_EVENT, { events: [event] });
      } catch {
        // 关窗与投递交错时静默跳过，不能中断审查生命周期。
      }
    }
  };
  if (resolvedReview) unsubscribeReviewEvents = resolvedReview.service.subscribe(queueReviewEvent);

  registerHandler(IPC_CHANNELS.REVIEW_SUBSCRIBE, (wc) => {
    requireReview();
    subscribers.add(wc.id);
    return { subscribed: true };
  });
  registerHandler(IPC_CHANNELS.REVIEW_UNSUBSCRIBE, (wc) => {
    subscribers.delete(wc.id);
    return { subscribed: false };
  });
  registerHandler(IPC_CHANNELS.REVIEW_START, async (_wc, raw) => {
    const input = parseWithSchema(reviewStartSchema, raw);
    const actions = requireReview();
    const session = requireSession(actions, input.sessionId);
    try {
      return await actions.service.startReview(resolveStartInput(input, actions, session));
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new CoreError('ABORTED', t('errors.coreExt.provider.aborted'), {
          recoverable: true,
          displayMessage: () => t('errors.coreExt.provider.aborted'),
        });
      }
      throw error;
    }
  });
  registerHandler(IPC_CHANNELS.REVIEW_CANCEL, (_wc, raw) => {
    const input = parseWithSchema(reviewCancelSchema, raw);
    return { cancelled: requireReview().service.cancelReview(input.sessionId) };
  });
  registerHandler(IPC_CHANNELS.REVIEW_GET_REPORTS, (_wc, raw) => {
    const input = parseWithSchema(reviewGetReportsSchema, raw);
    return requireReview().service.listReports(input.sessionId);
  });
  registerHandler(IPC_CHANNELS.REVIEW_UPDATE_FINDING_STATUS, (_wc, raw) => {
    const input = parseWithSchema(reviewUpdateFindingStatusSchema, raw);
    const status: ReviewFindingStatus = input.status;
    return {
      updated: requireReview().service.updateFindingStatus(input.sessionId, input.reportId, input.findingId, status),
    };
  });
  registerHandler(IPC_CHANNELS.REVIEW_GET_GIT_CONTEXT, async (_wc, raw) => {
    const input = parseWithSchema(reviewGetGitContextSchema, raw);
    const actions = requireReview();
    const session = requireSession(actions, input.sessionId);
    return actions.getGitContext(session.workspaceRoot);
  });

  return {
    cleanupWindow(webContentsId) {
      subscribers.delete(webContentsId);
    },
    dispose() {
      unsubscribeReviewEvents?.();
      unsubscribeReviewEvents = null;
      subscribers.clear();
    },
  };
}
