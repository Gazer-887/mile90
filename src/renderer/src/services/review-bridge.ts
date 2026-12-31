import { t } from '@shared/i18n/index.js';
import type {
  CodeReviewReport,
  ReviewFindingStatus,
  ReviewGitContext,
  ReviewProgressEvent,
  ReviewStartBridgeInput,
} from '@shared/contracts';
import { getBridgeOrNull } from './host-bridge';

type BridgeResult<T> = { ok: true; data: T; message: null } | { ok: false; data: null; message: string; code?: string };

function reviewUnavailable(): BridgeResult<never> {
  return { ok: false, data: null, message: t('errors.hostStage.reviewBridgeUnavailable') };
}

async function invokeReview<T>(call: (bridge: NonNullable<ReturnType<typeof getBridgeOrNull>>) => Promise<T>): Promise<BridgeResult<T>> {
  const bridge = getBridgeOrNull();
  if (!bridge) return reviewUnavailable();
  try {
    return { ok: true, data: await call(bridge), message: null };
  } catch (error) {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    return { ok: false, data: null, message: error instanceof Error ? error.message : String(error), code };
  }
}

export function reviewStart(input: ReviewStartBridgeInput): Promise<BridgeResult<CodeReviewReport>> {
  return invokeReview((bridge) => {
    if (!bridge.reviewStart) return Promise.reject(new Error(t('errors.hostStage.reviewBridgeUnavailable')));
    return bridge.reviewStart(input);
  });
}

export function reviewCancel(input: { sessionId: string }): Promise<BridgeResult<{ cancelled: boolean }>> {
  return invokeReview((bridge) => {
    if (!bridge.reviewCancel) return Promise.reject(new Error(t('errors.hostStage.reviewBridgeUnavailable')));
    return bridge.reviewCancel(input);
  });
}

export function reviewGetReports(input: { sessionId: string }): Promise<BridgeResult<CodeReviewReport[]>> {
  return invokeReview((bridge) => {
    if (!bridge.reviewGetReports) return Promise.reject(new Error(t('errors.hostStage.reviewBridgeUnavailable')));
    return bridge.reviewGetReports(input);
  });
}

export function reviewUpdateFindingStatus(input: {
  sessionId: string;
  reportId: string;
  findingId: string;
  status: ReviewFindingStatus;
}): Promise<BridgeResult<{ updated: boolean }>> {
  return invokeReview((bridge) => {
    if (!bridge.reviewUpdateFindingStatus) return Promise.reject(new Error(t('errors.hostStage.reviewBridgeUnavailable')));
    return bridge.reviewUpdateFindingStatus(input);
  });
}

export function reviewGetGitContext(input: { sessionId: string }): Promise<BridgeResult<ReviewGitContext>> {
  return invokeReview((bridge) => {
    if (!bridge.reviewGetGitContext) return Promise.reject(new Error(t('errors.hostStage.reviewBridgeUnavailable')));
    return bridge.reviewGetGitContext(input);
  });
}

export function reviewSubscribe(listener: (event: ReviewProgressEvent) => void): () => void {
  const bridge = getBridgeOrNull();
  if (!bridge?.reviewSubscribe) return () => {};
  return bridge.reviewSubscribe(listener);
}
