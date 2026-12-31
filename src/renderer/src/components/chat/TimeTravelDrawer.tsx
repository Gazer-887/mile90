import { t, type TranslationKey } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  FileChange,
  SessionDetail,
  TimeTravelEntry,
  TimeTravelInput,
  TimeTravelMode,
  TimeTravelOutcomeStatus,
  TimeTravelPreview,
  TimeTravelResult,
} from '@shared/contracts';
import { formatErrorMessage, getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import type { useTimeTravel } from '@renderer/hooks/useTimeTravel';

const ACTION_LABEL = {
  restore: 'team.restoreFile',
  trash: 'team.moveToTrash',
} as const satisfies Record<TimeTravelEntry['action'], TranslationKey>;

const STATUS_LABEL = {
  ready: 'team.travelReady',
  conflict: 'team.travelConflict',
  missingSnapshot: 'team.travelNoSnapshot',
  blocked: 'team.travelBlocked',
} as const satisfies Record<TimeTravelEntry['status'], TranslationKey>;

const MODE_LABEL = {
  files_only: 'team.travelFilesOnly',
  files_and_branch: 'team.confirmTravel',
  branch_only: 'team.forkOnly',
} as const satisfies Record<TimeTravelMode, TranslationKey>;

const OUTCOME_LABEL = {
  restored: 'team.travelOutcomeRestored',
  trashed: 'team.travelOutcomeTrashed',
  unchanged: 'team.travelOutcomeUnchanged',
  skippedConflict: 'team.travelOutcomeSkippedConflict',
  skippedMissingSnapshot: 'team.travelOutcomeSkippedNoSnapshot',
  skippedBlocked: 'team.travelOutcomeSkippedBlocked',
} as const satisfies Record<TimeTravelOutcomeStatus, TranslationKey>;

type Travel = ReturnType<typeof useTimeTravel>;
type LoadedPreview = { mode: TimeTravelMode; preview?: TimeTravelPreview; error?: string };

export function TimeTravelDrawer({ travel }: { travel: Travel }) {
  const view = travel.view;
  if (!view) return null;
  return <TravelTarget key={view.target.sessionId + ':' + view.target.messageId} target={view.target} travel={travel} />;
}

function changesAfter(detail: SessionDetail | null, target: TimeTravelInput): FileChange[] {
  const anchor = detail?.messages.find(({ id }) => id === target.messageId);
  const turns = new Map(detail?.turns.map(({ id, seq }) => [id, seq]));
  const anchorSeq = anchor && turns.get(anchor.turnId);
  if (!anchor || anchorSeq === undefined || !detail) return [];
  return detail.fileChanges.filter((change) => {
    if (change.turnId === 'n' + target.sessionId || change.turnId.startsWith('manual_')) {
      return change.createdAt > anchor.createdAt;
    }
    const seq = turns.get(change.turnId);
    return seq !== undefined && (seq > anchorSeq || (seq === anchorSeq && change.createdAt > anchor.createdAt));
  });
}

function pathKey(path: string): string {
  return /^(?:[A-Z]:[\\/]|[\\/]{2})/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path;
}

function travelError(failure: unknown): string {
  const { message, detail } = formatErrorMessage(failure);
  return detail && !message.includes(detail) ? `${message}\n${detail}` : message;
}

function TravelTarget({ target, travel }: { target: TimeTravelInput; travel: Travel }) {
  useI18n();
  const { view, running } = travel;
  const bridge = getBridgeOrNull();
  const base = view && 'preview' in view ? view.preview : undefined;
  const [mode, setMode] = useState<TimeTravelMode>('files_and_branch');
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [loaded, setLoaded] = useState<LoadedPreview | null>(null);
  const [unchecked, setUnchecked] = useState<string[]>([]);
  const [detail, setDetail] = useState<SessionDetail | null>();
  const [diffError, setDiffError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [appliedResult, setAppliedResult] = useState<TimeTravelResult | null>(null);
  const [applying, setApplying] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const useBase = mode === 'files_and_branch' && base && previewAttempt === 0;
  const preview = useBase ? base : loaded?.mode === mode ? loaded.preview : undefined;
  const loadError = loaded?.mode === mode ? loaded.error : undefined;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (useBase || running || !bridge?.previewTimeTravel || view?.phase === 'loading') return;
    let active = true;
    void bridge.previewTimeTravel({ ...target, mode }).then((result) => {
      if (active) setLoaded({ mode, preview: result });
    }).catch((error: unknown) => {
      if (active) setLoaded({ mode, error: travelError(error) });
    });
    return () => { active = false; };
  }, [bridge, mode, previewAttempt, running, target, useBase, view?.phase]);

  useEffect(() => {
    if (!bridge?.getSession) return;
    let active = true;
    void bridge.getSession(target.sessionId).then((result) => {
      if (active) setDetail(result);
    }).catch((error: unknown) => { if (active) setDiffError(travelError(error)); });
    return () => { active = false; };
  }, [bridge, target.sessionId]);

  const changeList = changesAfter(detail ?? null, target);
  const ready = preview?.entries.filter(({ status }) => status === 'ready') ?? [];
  const error = applyError ?? loadError ?? (!bridge && view?.phase === 'previewFailed' ? t('team.travelPreviewFailed') :
    !bridge && view?.phase === 'applyFailed' ? t('team.travelApplyFailed') : null);
  const legacy = !bridge?.applyTimeTravel && Boolean(base);
  const willWrite = mode !== 'branch_only' && ready.length > 0;
  const confirmDisabled = !preview || running || !!preview.blockedReason || unchecked.length > 0 ||
    (mode === 'files_only' && !willWrite);
  const retry = () => {
    setApplyError(null);
    setLoaded(null);
    setUnchecked([]);
    if (bridge?.previewTimeTravel) setPreviewAttempt((value) => value + 1);
    else void travel.open(target.messageId);
  };

  const apply = async () => {
    if (confirmDisabled || !preview || inFlight.current || !mounted.current) return;
    if (!bridge?.applyTimeTravel) {
      await travel.confirm();
      return;
    }
    inFlight.current = true;
    setApplying(true);
    try {
      const result = await bridge.applyTimeTravel({ ...target, mode, revision: preview.revision });
      const hasOutcomes = (result.outcomes?.length ?? 0) > 0;
      const shouldShowResult = mounted.current && result.mode !== 'branch_only' && hasOutcomes;
      if (shouldShowResult) {
        setAppliedResult(result);
        window.dispatchEvent(new CustomEvent('jsll:time-travel-applied', {
          detail: { sourceSessionId: target.sessionId, result, select: false },
        }));
        return;
      }
      const select = mounted.current;
      if (select) travel.close();
      window.dispatchEvent(new CustomEvent('jsll:time-travel-applied', {
        detail: { sourceSessionId: target.sessionId, result, select },
      }));
    } catch (failure) {
      if (mounted.current) setApplyError(travelError(failure));
    } finally {
      inFlight.current = false;
      if (mounted.current) setApplying(false);
    }
  };

  if (appliedResult) {
    const outcomes = appliedResult.outcomes ?? [];
    const appliedCount = outcomes.filter((item) => item.outcome === 'restored' || item.outcome === 'trashed').length;
    const skippedCount = outcomes.filter((item) => item.outcome.startsWith('skipped')).length;
    const branched = appliedResult.branched ?? appliedResult.session.id !== target.sessionId;
    const summaryText = branched
      ? t('team.travelSummaryBranched', { applied: appliedCount, skipped: skippedCount })
      : t('team.travelSummaryFilesOnly', { applied: appliedCount, skipped: skippedCount });
    const enterBranch = () => {
      travel.close();
      window.dispatchEvent(new CustomEvent('jsll:time-travel-applied', {
        detail: { sourceSessionId: target.sessionId, result: appliedResult, select: true },
      }));
    };
    return (
      <ModalDialog
        open
        onOpenChange={(open) => { if (!open) travel.close(); }}
        title={t('team.travelResultTitle')}
        description={summaryText}
        variant="light"
        footer={
          branched ? (
            <>
              <Button variant="ghost" onClick={travel.close}>{t('team.travelStayCurrent')}</Button>
              <Button variant="primary" onClick={enterBranch}>{t('team.travelEnterBranch')}</Button>
            </>
          ) : (
            <Button variant="primary" onClick={travel.close}>{t('team.travelDone')}</Button>
          )
        }
      >
        <div className="space-y-3 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          <ul className="m-0 max-h-[42vh] list-none divide-y divide-[var(--border-hairline)] overflow-y-auto border-y border-[var(--border-hairline)] p-0" aria-label={t('team.travelResultTitle')}>
            {outcomes.map(({ path, action, outcome }) => {
              const isSkipped = outcome.startsWith('skipped');
              const isApplied = outcome === 'restored' || outcome === 'trashed';
              return (
                <li key={path} className="min-w-0 space-y-1 py-2">
                  <label className="flex min-w-0 items-center gap-2 text-[var(--text-primary)]" title={path}>
                    <input type="checkbox" checked={isApplied} disabled readOnly />
                    <span className="truncate">{path}</span>
                  </label>
                  <div className="flex flex-wrap gap-x-2 gap-y-1 text-[length:var(--fs-xs)]">
                    <span>{t(ACTION_LABEL[action])}</span>
                    <span className={isSkipped ? 'text-[var(--status-warning)]' : isApplied ? 'text-[var(--status-success)]' : undefined}>
                      {t(OUTCOME_LABEL[outcome])}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </ModalDialog>
    );
  }

  return (
    <ModalDialog
      open
      onOpenChange={(open) => { if (!open && !applying) travel.close(); }}
      title={t('team.travelTitle')}
      description={mode === 'files_and_branch' ? t('team.travelDescription') : undefined}
      variant="light"
      footer={
        <>
          <Button variant="ghost" disabled={applying} onClick={travel.close}>{t('team.cancel')}</Button>
          {error ? (
            <Button variant="primary" disabled={running} onClick={retry}>{t('team.previewAgain')}</Button>
          ) : (
            <Button variant={willWrite ? 'danger' : 'primary'} disabled={confirmDisabled} loading={applying} onClick={() => void apply()}>
              {applying ? t('team.applyingTravel') : t(preview && mode === 'files_and_branch' && !willWrite ? 'team.forkOnly' : MODE_LABEL[mode])}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
        {!legacy ? (
          <fieldset className="m-0 flex flex-wrap gap-x-3 gap-y-1 border-0 p-0" disabled={applying}>
            <legend className="mb-1 font-medium text-[var(--text-primary)]">{t('team.travelMode')}</legend>
            {(Object.keys(MODE_LABEL) as TimeTravelMode[]).map((option) => (
              <label key={option} className="inline-flex items-center gap-1.5">
                <input type="radio" name="time-travel-mode" checked={mode === option} onChange={() => {
                  setMode(option);
                  setLoaded(null);
                  setApplyError(null);
                  setUnchecked([]);
                }} />
                {t(MODE_LABEL[option])}
              </label>
            ))}
          </fieldset>
        ) : null}
        {running && !applying ? <p role="status">{t('team.waitForTravel')}</p> : null}
        {!preview && !error && !running ? <p role="status">{t('team.checkingTravel')}</p> : null}
        {error ? <p role="alert" className="whitespace-pre-wrap text-[var(--status-danger)]">{error}</p> : null}
        {preview?.blockedReason ? <p role="alert">{preview.blockedReason}</p> : null}
        {preview?.commandSideEffectNotice ? <p role="note" className="text-[var(--ink-amber)]">{preview.commandSideEffectNotice}</p> : null}
        {preview && mode !== 'branch_only' && !preview.blockedReason && preview.entries.length === 0 ? <p>{t('team.travelNoChanges')}</p> : null}
        {unchecked.length > 0 ? <p role="status">{t('team.travelFileSelectionRequired')}</p> : null}
        {preview?.entries.length ? (
          <ul className="m-0 max-h-[42vh] list-none divide-y divide-[var(--border-hairline)] overflow-y-auto border-y border-[var(--border-hairline)] p-0" aria-label={t('team.travelFileList')}>
            {preview.entries.map(({ path, action, status }) => {
              const patches = changeList.filter((change) => pathKey(change.path) === pathKey(path))
                .flatMap(({ patch }) => patch ? [patch] : []);
              const checked = status === 'ready' && !unchecked.includes(path);
              return (
                <li key={path} className="min-w-0 space-y-1 py-2">
                  <label className="flex min-w-0 items-center gap-2 text-[var(--text-primary)]" title={path}>
                    <input type="checkbox" checked={checked} disabled={status !== 'ready' || applying}
                      onChange={({ target: input }) => setUnchecked((paths) =>
                        input.checked ? paths.filter((value) => value !== path) : [...paths, path])} />
                    <span className="truncate">{path}</span>
                  </label>
                  <div className="flex flex-wrap gap-x-2 gap-y-1 text-[length:var(--fs-xs)]">
                    <span>{t(ACTION_LABEL[action])}</span>
                    <span className={status === 'ready' ? undefined : 'text-[var(--status-warning)]'}>{t(STATUS_LABEL[status])}</span>
                  </div>
                  <details>
                    <summary className="cursor-pointer text-[length:var(--fs-xs)]">{t('team.travelDiffPreview')}</summary>
                    {patches.length ? patches.map((patch, index) => (
                      <pre key={index} className="max-h-48 overflow-auto whitespace-pre-wrap break-all bg-[var(--bg-subtle)] p-2 text-[length:var(--fs-xs)]">{patch}</pre>
                    )) : <p>{diffError ?? t(detail === undefined && bridge?.getSession ? 'team.checkingTravel' : 'team.travelDiffUnavailable')}</p>}
                  </details>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </ModalDialog>
  );
}
