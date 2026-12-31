import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import type {
  MemoryPromotionCandidate,
  MemoryPromotionDraft,
  MemoryPromotionKind,
} from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { toolDisplayName } from '@renderer/utils/tool-display-name';

/**
 * 记忆设置页「建议升格」（M6-5 · 复盘自生长）：反复用到的经验可一键变成技能、条件规则或防复发钩子。
 * 确认框里展示将写入的完整草稿；钩子只生成语义检查型，不运行任何命令。
 */
export const PROMOTION_KIND_LABELS: Record<MemoryPromotionKind, string> = {
  get skill() { return translateSetting('settings.b.memoryPromotionPanel.promoteToASkill'); },
  get rule() { return translateSetting('settings.b.memoryPromotionPanel.promoteToAConditionalRule'); },
  get hook() { return translateSetting('settings.b.memoryPromotionPanel.promoteToAPreventionHook'); },
};

const KIND_NOTES: Record<MemoryPromotionKind, string> = {
  get skill() { return translateSetting('settings.b.memoryPromotionPanel.theModelCanUseThisSkillWhen'); },
  get rule() { return translateSetting('settings.b.memoryPromotionPanel.thisRuleAppliesAutomaticallyWhenEditingMatching'); },
  get hook() { return translateSetting('settings.b.memoryPromotionPanel.eachMatchAsksTheModelToDecide'); },
};

export interface MemoryPromotionViewProps {
  candidates: MemoryPromotionCandidate[] | null;
  busy?: boolean;
  error?: string | null;
  notice?: string | null;
  untrustedHookNotice?: string | null;
  onOpenHooksSettings?: () => void;
  onPick?: (candidate: MemoryPromotionCandidate, draft: MemoryPromotionDraft) => void;
  onDismiss?: (candidate: MemoryPromotionCandidate) => void;
}

export const MemoryPromotionView: React.FC<MemoryPromotionViewProps> = ({
  candidates,
  busy = false,
  error = null,
  notice = null,
  untrustedHookNotice = null,
  onOpenHooksSettings,
  onPick,
  onDismiss,
}) => {
  const { t } = useI18n();
  return (
    <>
      {error ? <p role="alert" className="m-0 break-words text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</p> : null}
      {notice ? <p role="status" className="m-0 break-words text-[length:var(--fs-xs)] text-[var(--status-success)]">{notice}</p> : null}
      {untrustedHookNotice ? (
        <div role="status" className="flex flex-wrap items-center gap-2">
          <p className="m-0 break-words text-[length:var(--fs-xs)] text-[var(--status-warning)]">{untrustedHookNotice}</p>
          {onOpenHooksSettings ? (
            <Button size="sm" variant="secondary" onClick={onOpenHooksSettings}>
              {t('settings.b.memoryPromotionPanel.trustInHooksSettings')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {candidates?.length ? (
        <section aria-label={t('settings.b.memoryPromotionPanel.suggestedPromotions')} className="space-y-2.5">
          <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{t('settings.b.memoryPromotionPanel.suggestedPromotions')}</div>
          <ul className="m-0 list-none space-y-2.5 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5">
            {candidates.map((candidate) => (
              <li key={candidate.memoryId} className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5 first:border-t-0 first:pt-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <ArrowUpCircle className="icon-14 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
                  <span className="min-w-0 break-words text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">{candidate.title}</span>
                  <span className="shrink-0 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {candidate.layer === 'negative' ? t('settings.b.memoryPromotionPanel.pitfall') : t('settings.b.memoryPromotionPanel.playbook')}
                  </span>
                  <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {candidate.mergedCount >= 3 ? t('settings.b.memoryPromotionPanel.mergedFromEntries', { p1: candidate.mergedCount }) : t('settings.b.memoryPromotionPanel.usedTimes', { p1: candidate.hitCount })}
                  </span>
                </div>
                <p className="m-0 break-words text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{candidate.summary}</p>
                <div className="flex flex-wrap gap-2">
                  {candidate.drafts.map((draft) => (
                    <Button key={draft.kind} size="sm" variant="secondary" disabled={busy || !onPick} onClick={() => onPick?.(candidate, draft)}>
                      {PROMOTION_KIND_LABELS[draft.kind]}
                    </Button>
                  ))}
                  <Button size="sm" variant="ghost" disabled={busy || !onDismiss} onClick={() => onDismiss?.(candidate)}>{t('settings.b.memoryPromotionPanel.dismiss')}</Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
};

export interface MemoryPromotionConfirmBodyProps {
  draft: MemoryPromotionDraft;
  error?: string | null;
}

/** 升格确认弹窗主体：展示目标类型说明、名称、钩子触发范围与生成草稿预览。 */
export const MemoryPromotionConfirmBody: React.FC<MemoryPromotionConfirmBodyProps> = ({
  draft,
  error = null,
}) => {
  const { locale, t } = useI18n();
  const listFormat = new Intl.ListFormat(locale, { style: 'narrow' });
  return (
    <div className="space-y-2 text-[length:var(--fs-sm)]">
      <p className="m-0 text-[var(--text-secondary)]">{KIND_NOTES[draft.kind]}</p>
      <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.b.memoryPromotionPanel.name')}{draft.name}</div>
      {draft.kind === 'hook' ? (
        <>
          <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('settings.b.memoryPromotionPanel.triggerBeforeAToolRuns')}
          </div>
          <div className="break-words text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {t('settings.b.memoryPromotionPanel.matchingTools')}{draft.hookMatcher
              ? listFormat.format(draft.hookMatcher.split('|').map((tool) => toolDisplayName(tool.trim())))
              : t('settings.b.memoryPromotionPanel.runCommandsWriteFilesEditFilesDelete')}
          </div>
        </>
      ) : null}
      {draft.globs.length > 0 ? (
        <div className="break-all text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.b.memoryPromotionPanel.matchingPaths')}{listFormat.format(draft.globs)}</div>
      ) : null}
      <pre className="m-0 max-h-56 overflow-y-auto thin-scrollbar whitespace-pre-wrap break-words rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
        {draft.body}
      </pre>
      {error ? <p role="alert" className="m-0 break-words text-[var(--status-danger)]">{error}</p> : null}
    </div>
  );
};

/** 设置页里挂载：取候选、确认后升格或不再提醒。 */
export const MemoryPromotionPanel: React.FC<{
  projectId?: string | null;
  onOpenHooksSettings?: () => void;
}> = ({ projectId, onOpenHooksSettings }) => {
  const { t } = useI18n();
  const [candidates, setCandidates] = useState<MemoryPromotionCandidate[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [untrustedHookNotice, setUntrustedHookNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ candidate: MemoryPromotionCandidate; draft: MemoryPromotionDraft } | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const bridge = getBridgeOrNull();
    if (!bridge?.memoryListPromotionCandidates) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setCandidates([]);
      }
      return;
    }
    try {
      const list = await bridge.memoryListPromotionCandidates({ projectId });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setCandidates(list);
    } catch (failure) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setError(formatErrorMessage(failure).message);
      setCandidates((prev) => (prev === null ? [] : prev));
    }
  }, [projectId]);

  useEffect(() => { void reload(); }, [reload]);

  const act = async (work: () => Promise<{ notice?: string; untrustedHook?: string }>) => {
    const seq = ++reqSeqRef.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    setUntrustedHookNotice(null);
    try {
      const outcome = await work();
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      if (outcome.untrustedHook) {
        setUntrustedHookNotice(outcome.untrustedHook);
      } else if (outcome.notice) {
        setNotice(outcome.notice);
      }
      setConfirm(null);
      await reload();
    } catch (failure) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setError(formatErrorMessage(failure).message);
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const bridge = getBridgeOrNull();
  return (
    <>
      <MemoryPromotionView
        candidates={candidates}
        busy={busy}
        error={confirm ? null : error}
        notice={notice}
        untrustedHookNotice={untrustedHookNotice}
        onOpenHooksSettings={onOpenHooksSettings}
        onPick={bridge?.memoryPromote ? (candidate, draft) => { setError(null); setConfirm({ candidate, draft }); } : undefined}
        onDismiss={bridge?.memoryDismissPromotion ? (candidate) => void act(async () => {
          await bridge.memoryDismissPromotion!({ memoryId: candidate.memoryId });
          return { notice: t('settings.b.memoryPromotionPanel.dismissed', { p1: candidate.title }) };
        }) : undefined}
      />
      <ModalDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setConfirm(null);
            setError(null);
          }
        }}
        title={confirm ? PROMOTION_KIND_LABELS[confirm.draft.kind] : ''}
        footer={<>
          <Button variant="secondary" disabled={busy} onClick={() => { setConfirm(null); setError(null); }}>{t('settings.b.memoryPromotionPanel.cancel')}</Button>
          <Button variant="primary" loading={busy} onClick={() => {
            if (!confirm || !bridge?.memoryPromote) return;
            const { candidate, draft } = confirm;
            void act(async () => {
              const result = await bridge.memoryPromote!({ memoryId: candidate.memoryId, kind: draft.kind });
              if (result.kind === 'hook' && result.trustStatus && result.trustStatus !== 'trusted') {
                return {
                  untrustedHook: t('settings.b.memoryPromotionPanel.createdPreventionHookToActivateItTrust', { p1: result.name }),
                };
              }
              return {
                notice: t('settings.b.memoryPromotionPanel.appliedToItTakesEffectNextTurn', { p1: PROMOTION_KIND_LABELS[draft.kind], p2: result.name }),
              };
            });
          }}>{t('settings.b.memoryPromotionPanel.confirmAndCreate')}</Button>
        </>}
      >
        {confirm ? <MemoryPromotionConfirmBody draft={confirm.draft} error={error} /> : null}
      </ModalDialog>
    </>
  );
};
