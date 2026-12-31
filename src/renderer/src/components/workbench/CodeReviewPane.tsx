import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CircleAlert,
  CornerDownLeft,
  EyeOff,
  MapPin,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
} from 'lucide-react';
import type { FileChange } from '@shared/contracts';
import type {
  CodeReviewReport,
  ReviewFinding,
  ReviewGitContext,
  ReviewProgressEvent,
  ReviewProgressPhase,
  ReviewTarget,
} from '@shared/contracts/review';
import { t, type TranslationKey } from '@shared/i18n';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import {
  reviewCancel,
  reviewGetGitContext,
  reviewGetReports,
  reviewStart,
  reviewSubscribe,
  reviewUpdateFindingStatus,
} from '@renderer/services/review-bridge';

export interface CodeReviewPaneProps {
  sessionId: string;
  workspaceRoot: string;
  availableModels: Array<{ providerId: string; modelId: string; label: string }>;
  defaultModel: { providerId: string; modelId: string } | null;
  initialCustomInstructions?: string | null;
  initialInstructionsNonce?: number;
  canSendDirectly: boolean;
  cannotSendReason?: string | null;
  workspaceChangeSignal?: string;
  sessionFileChanges?: readonly FileChange[];
  onJumpToLocation: (filePath: string, startLine: number, endLine?: number) => void;
  onInsertToDraft: (promptText: string) => void | Promise<void>;
  onSendDirectly?: (promptText: string) => void | Promise<void>;
}

type TargetKind = ReviewTarget['kind'];

const TARGET_OPTIONS = [
  { kind: 'uncommitted', label: 'workbench.reviewTargetUncommitted' },
  { kind: 'baseBranch', label: 'workbench.reviewTargetBaseBranch' },
  { kind: 'commit', label: 'workbench.reviewTargetCommit' },
  { kind: 'custom', label: 'workbench.reviewTargetCustom' },
] as const satisfies ReadonlyArray<{ kind: TargetKind; label: TranslationKey }>;

const PRIORITY_ORDER: Record<ReviewFinding['priority'], number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const MAX_REPORTS = 5;

const PROGRESS_LABELS = {
  collecting_diff: 'workbench.reviewProgressCollecting',
  inspecting: 'workbench.reviewProgressInspecting',
  finalizing: 'workbench.reviewProgressFinalizing',
  completed: 'workbench.reviewProgressCompleted',
  failed: 'workbench.reviewProgressFailed',
  cancelled: 'workbench.reviewProgressCancelled',
} as const satisfies Record<ReviewProgressPhase, TranslationKey>;

const VERDICT_LABELS = {
  pass: 'workbench.reviewVerdictPass',
  comment: 'workbench.reviewVerdictComment',
  request_changes: 'workbench.reviewVerdictRequestChanges',
} as const satisfies Record<CodeReviewReport['overallVerdict'], TranslationKey>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sortReports(reports: readonly CodeReviewReport[]): CodeReviewReport[] {
  return [...reports]
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, MAX_REPORTS);
}

function findingLocation(finding: ReviewFinding): string | null {
  const location = finding.codeLocation;
  if (!location) return null;
  return `${location.filePath}:${location.startLine}-${location.endLine}`;
}

export function reviewWorkspaceSignal(changes: readonly Pick<FileChange, 'id' | 'path' | 'operation' | 'patch' | 'beforeHash' | 'afterHash' | 'createdAt'>[]): string {
  return JSON.stringify(changes.map((change) => [
    change.id,
    change.path,
    change.operation,
    change.patch,
    change.beforeHash,
    change.afterHash,
    change.createdAt,
  ]));
}

function priorityClass(priority: ReviewFinding['priority']): string {
  if (priority === 'P0') return 'border-[var(--status-danger)] text-[var(--status-danger)]';
  if (priority === 'P1') return 'border-[var(--status-warning)] text-[var(--status-warning)]';
  return 'border-[var(--border-hairline)] text-[var(--text-muted)]';
}

export function buildReviewFixPrompt(findings: readonly ReviewFinding[]): string {
  const heading = t(findings.length > 1 ? 'workbench.reviewPromptBulkHeading' : 'workbench.reviewPromptHeading');
  const sections = findings.map((finding) => {
    const location = findingLocation(finding);
    return [
      `## ${finding.priority} · ${finding.title}`,
      location ? `${t('workbench.reviewPromptLocation')}: ${location}` : null,
      `${t('workbench.reviewPromptFinding')}: ${finding.body}`,
    ].filter(Boolean).join('\n');
  });
  return [
    heading,
    t('workbench.reviewPromptDataNotice'),
    sections.join('\n\n'),
    t('workbench.reviewPromptInstruction'),
  ].join('\n\n');
}

export const CodeReviewPane: React.FC<CodeReviewPaneProps> = ({
  sessionId,
  availableModels,
  defaultModel,
  initialCustomInstructions,
  initialInstructionsNonce,
  canSendDirectly,
  cannotSendReason,
  workspaceChangeSignal = '',
  sessionFileChanges = [],
  onJumpToLocation,
  onInsertToDraft,
  onSendDirectly,
}) => {
  const { locale } = useI18n();
  const [targetKind, setTargetKind] = useState<TargetKind>('uncommitted');
  const [baseBranch, setBaseBranch] = useState('');
  const [commitSha, setCommitSha] = useState('');
  const [customInstructions, setCustomInstructions] = useState('');
  const [includeUncommittedDiff, setIncludeUncommittedDiff] = useState(true);
  const [modelKey, setModelKey] = useState('');
  const [gitContext, setGitContext] = useState<ReviewGitContext | null>(null);
  const [contextLoading, setContextLoading] = useState(true);
  const [reports, setReports] = useState<CodeReviewReport[]>([]);
  const [activeReportId, setActiveReportId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ReviewProgressEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLowConfidence, setShowLowConfidence] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const mountedRef = useRef(true);
  const sessionRef = useRef(sessionId);
  const contextRequestRef = useRef(0);
  const pendingStartRef = useRef<{ cancelled: boolean } | null>(null);
  const lastWorkspaceSignalRef = useRef<string | undefined>(undefined);
  const reportSignalsRef = useRef(new Map<string, string>());
  sessionRef.current = sessionId;

  const isCurrentSession = useCallback(() => mountedRef.current && sessionRef.current === sessionId, [sessionId]);
  const selectedModel = availableModels.find((model) => `${model.providerId}\u0000${model.modelId}` === modelKey) ?? null;
  const activeReport = reports.find((report) => report.id === activeReportId) ?? null;
  const isGitRepo = gitContext?.isGitRepo === true;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!defaultModel) return;
    setModelKey(`${defaultModel.providerId}\u0000${defaultModel.modelId}`);
  }, [defaultModel?.providerId, defaultModel?.modelId]);

  useEffect(() => {
    if (!initialCustomInstructions?.trim()) return;
    setTargetKind('custom');
    setCustomInstructions(initialCustomInstructions);
  }, [initialCustomInstructions, initialInstructionsNonce]);

  const refreshGitContext = useCallback(async () => {
    const request = ++contextRequestRef.current;
    setRefreshing(true);
    try {
      const result = await reviewGetGitContext({ sessionId });
      if (!isCurrentSession() || request !== contextRequestRef.current) return;
      if (result.ok) {
        const next = result.data;
        setGitContext(next);
        setBaseBranch((current) => current || next.defaultBaseBranch || next.branches[0] || '');
        setCommitSha((current) => current || next.recentCommits[0]?.sha || '');
      } else {
        setError(t('workbench.reviewLoadFailed', { message: result.message ?? '' }));
      }
    } catch (cause) {
      if (isCurrentSession() && request === contextRequestRef.current) {
        setError(t('workbench.reviewLoadFailed', { message: errorMessage(cause) }));
      }
    } finally {
      if (isCurrentSession() && request === contextRequestRef.current) {
        setContextLoading(false);
        setRefreshing(false);
      }
    }
  }, [isCurrentSession, sessionId]);

  const loadReports = useCallback(async () => {
    try {
      const result = await reviewGetReports({ sessionId });
      if (!isCurrentSession()) return;
      if (!result.ok) {
        setError(t('workbench.reviewLoadFailed', { message: result.message ?? '' }));
        return;
      }
      const nextReports = sortReports(result.data);
      setReports(nextReports);
      setActiveReportId((current) => current && nextReports.some((report) => report.id === current)
        ? current
        : nextReports[0]?.id ?? null);
    } catch (cause) {
      if (isCurrentSession()) setError(t('workbench.reviewLoadFailed', { message: errorMessage(cause) }));
    }
  }, [isCurrentSession, sessionId]);

  useEffect(() => {
    contextRequestRef.current += 1;
    lastWorkspaceSignalRef.current = workspaceChangeSignal;
    reportSignalsRef.current.clear();
    setGitContext(null);
    setReports([]);
    setActiveReportId(null);
    setProgress(null);
    setRunning(false);
    pendingStartRef.current = null;
    setContextLoading(true);
    setError(null);
    void refreshGitContext();
    void loadReports();
  }, [refreshGitContext, loadReports]);

  useEffect(() => {
    if (lastWorkspaceSignalRef.current === undefined) {
      lastWorkspaceSignalRef.current = workspaceChangeSignal;
      return;
    }
    if (lastWorkspaceSignalRef.current === workspaceChangeSignal) return;
    lastWorkspaceSignalRef.current = workspaceChangeSignal;
    void refreshGitContext();
  }, [refreshGitContext, workspaceChangeSignal]);

  const upsertReport = useCallback((report: CodeReviewReport) => {
    if (!isCurrentSession() || report.sessionId !== sessionId) return;
    if (!reportSignalsRef.current.has(report.id)) {
      reportSignalsRef.current.set(report.id, workspaceChangeSignal);
    }
    setReports((current) => sortReports([report, ...current.filter((item) => item.id !== report.id)]));
    setActiveReportId(report.id);
  }, [isCurrentSession, sessionId, workspaceChangeSignal]);

  useEffect(() => reviewSubscribe((event) => {
    if (!isCurrentSession() || event.sessionId !== sessionId) return;
    setProgress(event);
    if (event.report) upsertReport(event.report);
    if (event.phase === 'cancelled' && pendingStartRef.current) {
      pendingStartRef.current.cancelled = true;
    }
    const terminal = event.phase === 'completed' || event.phase === 'failed' || event.phase === 'cancelled';
    if (!pendingStartRef.current) setRunning(!terminal);
    if (event.phase === 'failed') {
      setError(t('workbench.reviewFailed', { message: event.error || event.message || '' }));
    }
  }), [isCurrentSession, sessionId, upsertReport]);

  const buildTarget = (): ReviewTarget | null => {
    if (targetKind === 'baseBranch') {
      const branch = baseBranch.trim();
      return isGitRepo && branch ? { kind: 'baseBranch', baseBranch: branch } : null;
    }
    if (targetKind === 'commit') {
      const sha = commitSha.trim();
      return isGitRepo && sha ? { kind: 'commit', sha } : null;
    }
    if (targetKind === 'custom') {
      const instructions = customInstructions.trim();
      return instructions
        ? { kind: 'custom', instructions, includeUncommittedDiff }
        : null;
    }
    return { kind: 'uncommitted' };
  };

  const startReview = useCallback(async (override?: Pick<CodeReviewReport, 'target' | 'model'>) => {
    if (running || pendingStartRef.current) return;
    setError(null);
    const target = override?.target ?? buildTarget();
    if (!target) {
      setError(t(targetKind === 'custom' ? 'workbench.reviewCustomRequired' : 'workbench.reviewTargetRequired'));
      return;
    }
    const model = override?.model ?? (selectedModel ? {
      providerId: selectedModel.providerId,
      modelId: selectedModel.modelId,
    } : null);
    if (!sessionId) {
      setError(t('workbench.reviewNeedsSession'));
      return;
    }
    if (!model) {
      setError(t('workbench.reviewModelRequired'));
      return;
    }
    if (target.kind !== 'custom' && !isGitRepo) {
      setError(t('workbench.reviewNonGitBody'));
      return;
    }
    const pending = { cancelled: false };
    pendingStartRef.current = pending;
    setRunning(true);
    setProgress({ reviewId: '', sessionId, phase: 'collecting_diff', stepCount: 0 });
    try {
      const result = await reviewStart({ sessionId, target, model, replyLocale: locale });
      if (!isCurrentSession() || pending.cancelled) return;
      if (result.ok) {
        upsertReport(result.data);
        setProgress({ reviewId: result.data.id, sessionId, phase: 'completed', stepCount: 0, report: result.data });
      } else if (result.code === 'ABORTED') {
        setProgress({ reviewId: '', sessionId, phase: 'cancelled' });
      } else {
        setError(t('workbench.reviewFailed', { message: result.message ?? '' }));
        setProgress({ reviewId: '', sessionId, phase: 'failed', error: result.message ?? undefined });
      }
    } catch (cause) {
      if (isCurrentSession() && !pending.cancelled) {
        const message = errorMessage(cause);
        setError(t('workbench.reviewFailed', { message }));
        setProgress({ reviewId: '', sessionId, phase: 'failed', error: message });
      }
    } finally {
      if (isCurrentSession() && pendingStartRef.current === pending) {
        pendingStartRef.current = null;
        setRunning(false);
      }
    }
  }, [buildTarget, isGitRepo, isCurrentSession, locale, running, selectedModel, sessionId, targetKind, upsertReport]);

  const handleStart = () => startReview();

  const handleReReview = () => {
    if (!activeReport) return;
    void startReview(activeReport);
  };

  const handleCancel = async () => {
    const pending = pendingStartRef.current;
    try {
      const result = await reviewCancel({ sessionId });
      if (!isCurrentSession()) return;
      if (result.ok && result.data.cancelled) {
        if (pendingStartRef.current !== pending && pendingStartRef.current !== null) return;
        if (pending) pending.cancelled = true;
        if (!pendingStartRef.current) setRunning(false);
        setError(null);
        setProgress({ reviewId: progress?.reviewId ?? '', sessionId, phase: 'cancelled' });
      } else if (!result.ok) {
        setError(t('workbench.reviewActionFailed', { message: result.message ?? '' }));
      }
    } catch (cause) {
      if (isCurrentSession()) setError(t('workbench.reviewActionFailed', { message: errorMessage(cause) }));
    }
  };

  const updateStatus = async (finding: ReviewFinding, status: ReviewFinding['status']) => {
    if (!activeReport) return;
    setError(null);
    try {
      const result = await reviewUpdateFindingStatus({
        sessionId,
        reportId: activeReport.id,
        findingId: finding.id,
        status,
      });
      if (!isCurrentSession()) return;
      if (!result.ok || !result.data.updated) {
        setError(t('workbench.reviewActionFailed', { message: result.message ?? '' }));
        return;
      }
      setReports((current) => current.map((report) => report.id === activeReportId ? {
        ...report,
        findings: report.findings.map((item) => item.id === finding.id ? { ...item, status } : item),
      } : report));
    } catch (cause) {
      if (isCurrentSession()) setError(t('workbench.reviewActionFailed', { message: errorMessage(cause) }));
    }
  };

  const deliveringRef = useRef(false);
  const handleFix = async (findings: readonly ReviewFinding[], send: boolean) => {
    const deliver = send ? (canSendDirectly ? onSendDirectly : undefined) : onInsertToDraft;
    if (!findings.length || !deliver || deliveringRef.current) return;
    deliveringRef.current = true;
    const prompt = buildReviewFixPrompt(findings);
    try {
      await deliver(prompt);
      if (isCurrentSession()) {
        await Promise.all(findings.map((finding) => updateStatus(finding, 'sent_to_fix')));
      }
    } catch (cause) {
      if (isCurrentSession()) setError(t('workbench.reviewActionFailed', { message: errorMessage(cause) }));
    } finally {
      deliveringRef.current = false;
    }
  };

  const visibleFindings = useMemo(() => activeReport
    ? [...activeReport.findings]
      .sort((left, right) => PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
        || right.confidence - left.confidence)
      .filter((finding) => showLowConfidence || finding.confidence >= 0.5)
      .filter((finding) => showDismissed || finding.status !== 'dismissed')
    : [], [activeReport, showDismissed, showLowConfidence]);

  const openP0P1 = activeReport?.findings.filter((finding) =>
    finding.status === 'open' && (finding.priority === 'P0' || finding.priority === 'P1'),
  ) ?? [];

  const stale = useMemo(() => {
    if (!activeReport || activeReport.target.kind !== 'uncommitted') return false;
    const reviewedSignal = reportSignalsRef.current.get(activeReport.id);
    if (reviewedSignal !== undefined && reviewedSignal !== workspaceChangeSignal) return true;
    if (sessionFileChanges.some((change) => Date.parse(change.createdAt) > Date.parse(activeReport.createdAt))) return true;
    if (!gitContext) return false;
    const reviewedHead = activeReport.headSha;
    if (reviewedHead && gitContext.recentCommits[0]?.sha
      && reviewedHead !== gitContext.recentCommits[0].sha) return true;
    return Boolean(activeReport.dirtyDigest?.startsWith('v2:') && gitContext.dirtyDigest
      && activeReport.dirtyDigest !== gitContext.dirtyDigest);
  }, [activeReport, gitContext, sessionFileChanges, workspaceChangeSignal]);

  const modelDiffersFromDefault = Boolean(selectedModel && defaultModel
    && (selectedModel.providerId !== defaultModel.providerId || selectedModel.modelId !== defaultModel.modelId));
  const canStart = !running && !contextLoading && Boolean(selectedModel) && Boolean(sessionId);
  const disabledReason = !canSendDirectly ? cannotSendReason ?? t('workbench.reviewCannotSend') : undefined;

  return (
    <div data-review-pane="true" className="h-full min-h-0 min-w-0 overflow-y-auto thin-scrollbar @container/review">
      <div className="mx-auto flex w-full min-w-0 max-w-[760px] flex-col gap-3 p-3">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheck className="icon-16 shrink-0 text-[var(--status-readonly)]" aria-hidden="true" />
          <h2 className="min-w-0 flex-1 truncate text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
            {t('workbench.reviewTitle')}
          </h2>
          <button
            type="button"
            aria-label={t('workbench.reviewRefresh')}
            title={t('workbench.reviewRefresh')}
            disabled={refreshing || contextLoading}
            onClick={() => void refreshGitContext()}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45 disabled:cursor-default"
          >
            <RefreshCw className={`icon-14 ${refreshing || contextLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>

        {error ? (
          <div role="alert" className="flex min-w-0 items-start gap-2 border-b border-[var(--status-danger)]/40 pb-2 text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--status-danger)]">
            <AlertTriangle className="icon-14 mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        ) : null}

        {gitContext && !gitContext.isGitRepo ? (
          <div role="status" className="min-w-0 border-l-2 border-[var(--status-warning)] pl-2.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <div className="font-medium text-[var(--text-primary)]">{t('workbench.reviewNonGitTitle')}</div>
            <div className="mt-0.5 break-words text-[var(--text-muted)]">{t('workbench.reviewNonGitBody')}</div>
          </div>
        ) : null}

        <section aria-label={t('workbench.reviewTarget')} className="flex min-w-0 flex-col gap-1.5">
          <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{t('workbench.reviewTarget')}</div>
          <div role="radiogroup" aria-label={t('workbench.reviewTarget')} className="flex min-w-0 flex-col gap-0.5">
            {TARGET_OPTIONS.map((option) => {
              const selected = targetKind === option.kind;
              const disabled = option.kind !== 'custom' && Boolean(gitContext && !gitContext.isGitRepo);
              return (
                <button
                  key={option.kind}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={disabled}
                  onClick={() => setTargetKind(option.kind)}
                  className={`flex min-w-0 items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-[length:var(--fs-xs)] ${
                    selected ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  } disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  <span className={`flex size-3.5 shrink-0 items-center justify-center rounded-full border ${selected ? 'border-[var(--accent)]' : 'border-[var(--border-strong)]'}`}>
                    {selected ? <span className="size-1.5 rounded-full bg-[var(--accent)]" /> : null}
                  </span>
                  <span className="min-w-0 break-words">{t(option.label)}</span>
                </button>
              );
            })}
          </div>

          {targetKind === 'baseBranch' ? (
            <label className="flex min-w-0 flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              <span>{t('workbench.reviewBaseBranch')}</span>
              <SelectMenu
                value={baseBranch}
                onValueChange={setBaseBranch}
                disabled={!isGitRepo}
                ariaLabel={t('workbench.reviewBaseBranch')}
                options={[{ value: '', label: '—' }, ...Array.from(new Set([gitContext?.defaultBaseBranch, ...(gitContext?.branches ?? [])].filter((value): value is string => Boolean(value)))).map((branch) => ({ value: branch, label: branch }))]}
              />
            </label>
          ) : null}

          {targetKind === 'commit' ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <label className="flex min-w-0 flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                <span>{t('workbench.reviewCommit')}</span>
                <SelectMenu
                  value={gitContext?.recentCommits.some((commit) => commit.sha === commitSha) ? commitSha : ''}
                  onValueChange={setCommitSha}
                  disabled={!isGitRepo}
                  ariaLabel={t('workbench.reviewCommit')}
                  options={[{ value: '', label: '—' }, ...(gitContext?.recentCommits ?? []).map((commit) => ({ value: commit.sha, label: commit.shortSha + ' · ' + commit.subject }))]}
                />
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                <span>{t('workbench.reviewCommitManual')}</span>
                <input
                  value={commitSha}
                  onChange={(event) => setCommitSha(event.target.value)}
                  disabled={!isGitRepo}
                  spellCheck={false}
                  className="h-8 min-w-0 max-w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)] disabled:opacity-45"
                />
              </label>
            </div>
          ) : null}

          {targetKind === 'custom' ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <label className="flex min-w-0 flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                <span>{t('workbench.reviewCustomInstructions')}</span>
                <textarea
                  value={customInstructions}
                  onChange={(event) => setCustomInstructions(event.target.value)}
                  placeholder={t('workbench.reviewCustomPlaceholder')}
                  rows={4}
                  className="thin-scrollbar min-h-20 min-w-0 max-w-full resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-2 text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-primary)] placeholder:text-[var(--text-faint)]"
                />
              </label>
              <label className="flex min-w-0 items-start gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={includeUncommittedDiff}
                  onChange={(event) => setIncludeUncommittedDiff(event.target.checked)}
                  className="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]"
                />
                <span className="min-w-0 break-words">{t('workbench.reviewIncludeUncommitted')}</span>
              </label>
            </div>
          ) : null}
        </section>

        <section aria-label={t('workbench.reviewModel')} className="flex min-w-0 flex-col gap-1.5">
          <label className="flex min-w-0 flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <span>{t('workbench.reviewModel')}</span>
            <SelectMenu
              value={selectedModel ? `${selectedModel.providerId}\u0000${selectedModel.modelId}` : ''}
              onValueChange={setModelKey}
              ariaLabel={t('workbench.reviewModel')}
              options={[{ value: '', label: '—' }, ...availableModels.map((model) => ({ value: model.providerId + '\u0000' + model.modelId, label: model.label }))]}
            />
          </label>
          {modelDiffersFromDefault ? (
            <span className="self-start rounded-[var(--radius-tag)] border border-[var(--border-hairline)] px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
              {t('workbench.reviewCrossModel')}
            </span>
          ) : null}
          <Button
            variant={running ? 'secondary' : 'primary'}
            size="md"
            className="min-w-0 max-w-full whitespace-normal"
            disabled={!running && !canStart}
            leftIcon={running ? <Square className="icon-14" aria-hidden="true" /> : <Play className="icon-14" aria-hidden="true" />}
            onClick={() => running ? void handleCancel() : void handleStart()}
          >
            {t(running ? 'workbench.reviewCancel' : 'workbench.reviewStart')}
          </Button>
        </section>

        {progress ? (
          <div role="status" aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-y border-[var(--border-hairline)] py-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <span className="min-w-0 break-words">{t(PROGRESS_LABELS[progress.phase])}</span>
            {typeof progress.stepCount === 'number' && progress.stepCount > 0 ? (
              <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('workbench.reviewProgressSteps', { count: progress.stepCount })}
              </span>
            ) : null}
          </div>
        ) : null}

        {reports.length > 1 ? (
          <label className="flex min-w-0 flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            <span>{t('workbench.reviewHistory')}</span>
            <SelectMenu
              value={activeReportId ?? ''}
              onValueChange={(id) => {
                setActiveReportId(id);
                if (!reportSignalsRef.current.has(id)) reportSignalsRef.current.set(id, workspaceChangeSignal);
              }}
              ariaLabel={t('workbench.reviewHistory')}
              options={reports.map((report, index) => ({ value: report.id, label: (index === 0 ? t('workbench.reviewLatest') + ' · ' : '') + new Date(report.createdAt).toLocaleString(locale) }))}
            />
          </label>
        ) : null}

        {stale ? (
          <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 border-l-2 border-[var(--status-warning)] pl-2.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <AlertTriangle className="icon-14 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
            <span className="min-w-0 flex-1 basis-40 break-words">{t('workbench.reviewStale')}</span>
          </div>
        ) : null}

        {activeReport ? (
          <>
            <section aria-label={t('workbench.reviewTitle')} className="flex min-w-0 flex-col gap-2 border-t border-[var(--border-hairline)] pt-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button size="sm" variant="secondary" disabled={running} onClick={handleReReview} className="max-w-full whitespace-normal">
                  {t('workbench.reviewReReview')}
                </Button>
                <span className={`inline-flex max-w-full items-center rounded-[var(--radius-tag)] border px-1.5 py-0.5 text-[length:var(--fs-count)] ${priorityClass(activeReport.overallVerdict === 'request_changes' ? 'P0' : activeReport.overallVerdict === 'comment' ? 'P2' : 'P3')}`}>
                  <CircleAlert className="icon-14 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{t(VERDICT_LABELS[activeReport.overallVerdict])}</span>
                </span>
                <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {t('workbench.reviewConfidence', { value: Math.round(activeReport.overallConfidence * 100) })}
                </span>
              </div>
              {activeReport.overallExplanation ? (
                <p className="m-0 min-w-0 whitespace-pre-wrap break-words text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-secondary)]">
                  {activeReport.overallExplanation}
                </p>
              ) : null}
              {activeReport.truncatedFiles?.length ? (
                <p className="m-0 min-w-0 break-words text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {t('workbench.reviewTruncatedFiles', { count: activeReport.truncatedFiles.length, files: activeReport.truncatedFiles.join(', ') })}
                </p>
              ) : null}
              {activeReport.rawFallbackText ? (
                <details className="min-w-0">
                  <summary className="cursor-pointer text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('workbench.reviewRawFallback')}</summary>
                  <pre className="m-0 mt-1.5 max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] border border-[var(--border-hairline)] p-2 text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                    {activeReport.rawFallbackText}
                  </pre>
                </details>
              ) : null}
            </section>

            <section aria-label={t('workbench.reviewFindings')} className="flex min-w-0 flex-col gap-2 border-t border-[var(--border-hairline)] pt-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h3 className="mr-auto min-w-0 flex-1 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">{t('workbench.reviewFindings')}</h3>
                {openP0P1.length > 0 ? (
                  <Button size="sm" variant="secondary" onClick={() => void handleFix(openP0P1, false)} className="max-w-full whitespace-normal">
                    {t('workbench.reviewInsertAllP0P1')}
                  </Button>
                ) : null}
              </div>
              <label className="flex min-w-0 items-start gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                <input type="checkbox" checked={showLowConfidence} onChange={(event) => setShowLowConfidence(event.target.checked)} className="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]" />
                <span className="min-w-0 break-words">{t('workbench.reviewShowLowConfidence')}</span>
              </label>
              <label className="flex min-w-0 items-start gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                <input type="checkbox" checked={showDismissed} onChange={(event) => setShowDismissed(event.target.checked)} className="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]" />
                <span className="min-w-0 break-words">{t('workbench.reviewShowDismissed')}</span>
              </label>

              {visibleFindings.length === 0 ? (
                <p className="m-0 min-w-0 break-words text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t(activeReport.findings.length === 0 ? 'workbench.reviewNoFindings' : 'workbench.reviewNoVisibleFindings')}
                </p>
              ) : (
                <div className="flex min-w-0 flex-col">
                  {visibleFindings.map((finding) => {
                    const location = findingLocation(finding);
                    const dismissed = finding.status === 'dismissed';
                    return (
                      <article key={finding.id} data-finding-id={finding.id} className="flex min-w-0 flex-col gap-1.5 border-t border-[var(--border-hairline)] py-3 first:border-t-0 first:pt-0">
                        <div className="flex min-w-0 flex-wrap items-start gap-1.5">
                          <span className={`inline-flex shrink-0 items-center rounded-[var(--radius-tag)] border px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] ${priorityClass(finding.priority)}`}>
                            {finding.priority}
                          </span>
                          <h4 className="m-0 min-w-0 flex-1 basis-32 break-words text-[length:var(--fs-xs)] font-medium leading-[var(--lh-base)] text-[var(--text-primary)]">{finding.title}</h4>
                          <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                            {t('workbench.reviewConfidence', { value: Math.round(finding.confidence * 100) })}
                          </span>
                        </div>
                        {finding.status !== 'open' ? (
                          <span className="self-start text-[length:var(--fs-count)] text-[var(--text-muted)]">
                            {t(finding.status === 'dismissed' ? 'workbench.reviewStatusDismissed' : 'workbench.reviewStatusSentToFix')}
                          </span>
                        ) : null}
                        {finding.codeLocation ? (
                          <button
                            type="button"
                            title={location ?? undefined}
                            onClick={() => onJumpToLocation(finding.codeLocation!.filePath, finding.codeLocation!.startLine, finding.codeLocation!.endLine)}
                            className="flex min-w-0 max-w-full items-center gap-1 self-start rounded-[var(--radius-tag)] border border-[var(--border-hairline)] px-1.5 py-0.5 text-left font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--status-readonly)] hover:bg-[var(--bg-hover)]"
                          >
                            <MapPin className="icon-12 shrink-0" aria-hidden="true" />
                            <span className="min-w-0 truncate">{location}</span>
                          </button>
                        ) : null}
                        <p className="m-0 min-w-0 whitespace-pre-wrap break-words text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-secondary)]">{finding.body}</p>
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Button size="sm" variant="primary" onClick={() => void handleFix([finding], false)} className="max-w-full whitespace-normal">
                            <CornerDownLeft className="icon-14" aria-hidden="true" />
                            {t('workbench.reviewInsertToDraft')}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!canSendDirectly || !onSendDirectly}
                            title={disabledReason}
                            leftIcon={<Send className="icon-14" aria-hidden="true" />}
                            onClick={() => void handleFix([finding], true)}
                            className="max-w-full whitespace-normal"
                          >
                            {t('workbench.reviewSendNow')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            leftIcon={dismissed ? <RotateCcw className="icon-14" aria-hidden="true" /> : <EyeOff className="icon-14" aria-hidden="true" />}
                            onClick={() => void updateStatus(finding, dismissed ? 'open' : 'dismissed')}
                            className="max-w-full whitespace-normal"
                          >
                            {t(dismissed ? 'workbench.reviewReopen' : 'workbench.reviewDismiss')}
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
};
