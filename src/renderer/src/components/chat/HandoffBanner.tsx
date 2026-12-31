import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Eye, GitCommitHorizontal, X } from 'lucide-react';
import type { ClaimHandoffResult, Session, SessionHandoff } from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { formatRelativeTime } from '@renderer/utils/format';

export function selectVisibleOpenHandoffs(
  handoffs: readonly SessionHandoff[],
  skippedHandoffIds: readonly string[],
): SessionHandoff[] {
  const skipped = new Set(skippedHandoffIds);
  return handoffs.filter((h) => h.state === 'open' && !skipped.has(h.id));
}

export interface ClaimHandoffFlowResult {
  ok: boolean;
  session: Session | null;
  handoff: SessionHandoff | null;
  reason: string | null;
}

/**
 * 原子交接认领流程（Offer-not-Claim）：
 * 1. 先创建目标新会话；
 * 2. 再以新会话 ID 调用 memoryClaimHandoff；
 * 3. 若已被他处认领（claimed === false），清理空会话并如实回报原因；
 * 4. 成功则返回新会话与交接包供外层切入。
 */
export async function executeClaimHandoffFlow(opts: {
  handoff: SessionHandoff;
  createSession: () => Promise<Session>;
  claimHandoff: (input: { id: string; targetSessionId: string }) => Promise<ClaimHandoffResult>;
  cleanupSession?: (sessionId: string) => Promise<void>;
}): Promise<ClaimHandoffFlowResult> {
  const session = await opts.createSession();
  const claimRes = await opts.claimHandoff({
    id: opts.handoff.id,
    targetSessionId: session.id,
  });
  if (!claimRes.claimed) {
    if (opts.cleanupSession) {
      await opts.cleanupSession(session.id).catch(() => undefined);
    }
    return {
      ok: false,
      session: null,
      handoff: claimRes.handoff,
      reason: claimRes.reason || t('team.handoffAlreadyClaimed'),
    };
  }
  return {
    ok: true,
    session,
    handoff: claimRes.handoff ?? opts.handoff,
    reason: null,
  };
}

export interface HandoffBannerProps {
  handoffs: readonly SessionHandoff[];
  skippedHandoffIds: readonly string[];
  claimingHandoffId: string | null;
  handoffNotice?: string | null;
  onDismissNotice?: () => void;
  onPeek: (handoffId: string) => Promise<SessionHandoff | null>;
  onSkip: (handoffId: string) => void;
  onClaim: (handoff: SessionHandoff) => Promise<void>;
}

type HandoffPreview =
  | { id: string; status: 'loading' | 'error' }
  | { id: string; status: 'ready'; detail: SessionHandoff };

export const HandoffBanner: React.FC<HandoffBannerProps> = ({
  handoffs,
  skippedHandoffIds,
  claimingHandoffId,
  handoffNotice = null,
  onDismissNotice,
  onPeek,
  onSkip,
  onClaim,
}) => {
  useI18n();
  const visible = selectVisibleOpenHandoffs(handoffs, skippedHandoffIds);
  const current = visible[0] ?? null;

  const bannerRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const activePreview = preview?.id === current?.id ? preview : null;
  const peeked = activePreview?.status === 'ready' ? activePreview.detail : null;

  useEffect(() => {
    setPreview((previous) => previous?.id === current?.id ? previous : null);
  }, [current?.id]);
  const isClaiming = claimingHandoffId !== null;

  const handlePeek = async (id: string) => {
    const request: HandoffPreview = { id, status: 'loading' };
    setPreview(request);
    try {
      const detail = await onPeek(id);
      setPreview((previous) => previous !== request ? previous :
        detail ? { id, status: 'ready', detail } : { id, status: 'error' });
    } catch {
      setPreview((previous) => previous === request ? { id, status: 'error' } : previous);
    }
  };

  return (
    <div ref={bannerRef} hidden={!current && !handoffNotice} className="space-y-2">
      {handoffNotice ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--status-warning)] bg-[var(--bg-island)] px-3.5 py-2 text-[length:var(--fs-xs)] text-[var(--status-warning)]"
        >
          <span>{handoffNotice}</span>
          {onDismissNotice ? (
            <Button size="sm" variant="ghost" aria-label={t('team.closeNotice')} onClick={onDismissNotice}>
              <X className="icon-14" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {current ? (
        <div
          role="region"
          aria-label={t('team.pendingHandoffs')}
          className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-40 overflow-hidden space-y-1">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <GitCommitHorizontal
                  className="icon-14 shrink-0 text-[var(--status-readonly)]"
                  aria-hidden="true"
                />
                <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate max-w-full" title={current.title}>
                  {t('team.handoffPendingTitle', { title: current.title })}
                </span>
                {current.commitBaseline ? (
                  <span
                    title={current.commitBaseline}
                    className="min-w-0 max-w-full truncate px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-muted)]"
                  >
                    {current.commitBaseline}
                  </span>
                ) : null}
                {visible.length > 1 ? (
                  <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
                    {t('team.handoffCount', { count: visible.length })}
                  </span>
                ) : null}
                <span className="text-[length:var(--fs-count)] text-[var(--text-muted)] tabular-nums">
                  {formatRelativeTime(current.createdAt)}
                </span>
              </div>
              <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)] line-clamp-2 break-words">
                {current.completedSummary}
              </p>
            </div>

            <div className="flex max-w-full flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={isClaiming}
                leftIcon={<Eye className="icon-14" aria-hidden="true" />}
                onClick={() => void handlePeek(current.id)}
              >
                {t('team.handoffDetail')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={isClaiming}
                onClick={() => onSkip(current.id)}
              >
                {t('team.handoffSkip')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={claimingHandoffId === current.id}
                disabled={isClaiming}
                rightIcon={<ArrowRight className="icon-14" aria-hidden="true" />}
                onClick={() => void onClaim(current)}
              >
                {t('team.handoffClaim')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <ModalDialog
        open={activePreview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
        variant="light"
        getReturnFocus={() => bannerRef.current?.parentElement?.querySelector<HTMLElement>(
          `[data-composer-input] [aria-label=${JSON.stringify(t('chat.composerAddCapabilities'))}]`,
        ) ?? null}
        title={current ? t('team.handoffPreviewTitle', { title: peeked?.title ?? current.title }) : t('team.handoffPreview')}
        description={peeked?.state === 'open' ? t('team.handoffCreatesSession') : undefined}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setPreview(null)}>
              {t('team.close')}
            </Button>
            {peeked && peeked.state === 'open' ? (
              <Button
                variant="primary"
                size="sm"
                disabled={isClaiming}
                loading={claimingHandoffId === peeked.id}
                onClick={() => {
                  const target = peeked;
                  setPreview(null);
                  void onClaim(target);
                }}
              >
                {t('team.handoffClaim')}
              </Button>
            ) : null}
          </>
        }
      >
        {activePreview?.status === 'loading' ? <p role="status">{t('team.handoffLoading')}</p> : null}
        {activePreview?.status === 'error' ? (
          <div role="alert">
            {t('team.handoffUnavailable')}
            <Button variant="secondary" size="sm" className="ml-2"
              onClick={(event) => {
                event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
                void handlePeek(activePreview.id);
              }}>{t('team.retry')}</Button>
          </div>
        ) : null}
        {peeked ? (
          <div className="space-y-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
            <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-1">
              <div className="font-medium text-[var(--text-primary)]">{t('team.completed')}</div>
              <div className="break-words whitespace-pre-wrap">{peeked.completedSummary}</div>
              {peeked.commitBaseline ? (
                <div className="font-[family-name:var(--font-mono)] text-[var(--text-muted)] break-words whitespace-pre-wrap">
                  {t('team.handoffBaseline', { commit: peeked.commitBaseline })}
                </div>
              ) : null}
            </div>

            <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-1">
              <div className="font-medium text-[var(--text-primary)]">{t('team.nextSteps')}</div>
              {peeked.nextSteps.length === 0 ? (
                <div className="text-[var(--text-muted)]">{t('team.noRecords')}</div>
              ) : (
                <ul className="m-0 pl-4 list-disc space-y-0.5">
                  {peeked.nextSteps.map((step, i) => (
                    <li key={`peek-next-${i}`}>{step}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-1">
              <div className="font-medium text-[var(--text-primary)]">{t('team.handoffNotes')}</div>
              {peeked.verifiedPitfalls.length === 0 ? (
                <div className="text-[var(--text-muted)]">{t('team.noRecords')}</div>
              ) : (
                <ul className="m-0 pl-4 list-disc space-y-0.5">
                  {peeked.verifiedPitfalls.map((pit, i) => (
                    <li key={`peek-pit-${i}`}>{pit}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-1">
              <div className="font-medium text-[var(--text-primary)]">{t('team.handoffFiles')}</div>
              {peeked.touchedFiles.length === 0 ? (
                <div className="text-[var(--text-muted)]">{t('team.noRecords')}</div>
              ) : (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {peeked.touchedFiles.map((file) => (
                    <span
                      key={file}
                      className="min-w-0 max-w-full px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-island)] border border-[var(--border-hairline)] font-[family-name:var(--font-mono)] text-[length:var(--fs-count)]"
                    >
                      {file}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 space-y-1">
              <div className="font-medium text-[var(--text-primary)]">{t('team.handoffUnresolved')}</div>
              {peeked.blockers.length === 0 ? (
                <div className="text-[var(--text-muted)]">{t('team.handoffNoIssues')}</div>
              ) : (
                <ul className="m-0 pl-4 list-disc space-y-0.5 text-[var(--status-warning)]">
                  {peeked.blockers.map((b, i) => (
                    <li key={`peek-blk-${i}`}>{b}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </ModalDialog>
    </div>
  );
};
