import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { useEffect, useState } from 'react';
import { ArrowRight, CircleAlert, CircleCheck, Copy, RotateCw, TriangleAlert } from 'lucide-react';
import type { EcosystemDoctorCheck, EcosystemDoctorReport } from '@shared/desktop';
import { Button } from '@renderer/components/ui/Button';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { isSettingsSectionId, type SettingsSectionId } from './SettingsNavigation';

const CATEGORIES = {
  get models() { return t('settings.a.nav.models'); },
  get mcp() { return t('settings.a.doctor.mcp'); },
  get hooks() { return t('settings.a.doctor.hooks'); },
  get extensions() { return t('settings.a.doctor.extensions'); },
  get permissions() { return t('settings.a.doctor.permissions'); },
  get environment() { return t('settings.a.doctor.environment'); },
} as const satisfies Record<EcosystemDoctorCheck['category'], string>;

const STATUSES = {
  ok: { get label() { return t('settings.a.doctor.ok'); }, icon: CircleCheck, tone: 'text-[var(--status-success)]' },
  warn: { get label() { return t('settings.a.doctor.warn'); }, icon: TriangleAlert, tone: 'text-[var(--status-warning)]' },
  error: { get label() { return t('settings.a.doctor.error'); }, icon: CircleAlert, tone: 'text-[var(--status-danger)]' },
} as const satisfies Record<EcosystemDoctorCheck['status'], { label: string; icon: typeof CircleCheck; tone: string }>;

const categoryKeys = Object.keys(CATEGORIES) as EcosystemDoctorCheck['category'][];
const statusKeys = Object.keys(STATUSES) as EcosystemDoctorCheck['status'][];
const CHECK_TIMEOUT_MS = 15_000;

function countStatuses(checks: EcosystemDoctorCheck[]) {
  const counts = { ok: 0, warn: 0, error: 0 };
  for (const check of checks) counts[check.status] += 1;
  return counts;
}

function makeClipboardSummary(checks: EcosystemDoctorCheck[]) {
  // 只导出固定文案和计数，剪贴板不会收到报告中的自由文本。
  const format = (items: EcosystemDoctorCheck[]) => {
    const counts = countStatuses(items);
    return statusKeys.map((status) => t('settings.a.doctor.countStatus', { status: STATUSES[status].label, count: counts[status] })).join(' · ');
  };
  return [
    t('settings.a.doctor.summaryTitle'),
    format(checks),
    ...categoryKeys.map((category) => {
      const items = checks.filter((check) => check.category === category);
      return t('settings.a.doctor.summaryCategory', {
        category: CATEGORIES[category], summary: items.length ? format(items) : t('settings.a.doctor.noResult'),
      });
    }),
  ].join('\n');
}

type ReportState =
  | { kind: 'loading' | 'unavailable' | 'failed' | 'timed-out' }
  | { kind: 'ready'; report: EcosystemDoctorReport };

interface EcosystemDoctorPaneProps {
  sessionId?: string;
  onNavigateSection: (section: SettingsSectionId) => void;
}

export function EcosystemDoctorPane({ sessionId, onNavigateSection }: EcosystemDoctorPaneProps) {
  const { locale, t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ReportState>({ kind: 'loading' });
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const bridge = getBridgeOrNull();

  useEffect(() => {
    const host = getBridgeOrNull();
    const runDoctor = host?.runEcosystemDoctor?.bind(host);
    if (!runDoctor) {
      setState({ kind: 'unavailable' });
      return;
    }

    let active = true;
    const timeout = window.setTimeout(() => {
      active = false;
      setState({ kind: 'timed-out' });
    }, CHECK_TIMEOUT_MS);
    const run = async () => {
      try {
        const report = await runDoctor(sessionId);
        if (active) setState({ kind: 'ready', report });
      } catch {
        if (active) setState({ kind: 'failed' });
      } finally {
        window.clearTimeout(timeout);
      }
    };
    void run();
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [attempt, locale, sessionId]);

  const checks = state.kind === 'ready' ? state.report.checks : [];
  const counts = countStatuses(checks);
  const loading = state.kind === 'loading';
  const copying = copyState === 'copying';
  const canCopy = Boolean(bridge?.copyText);

  const rerun = () => {
    setCopyState('idle');
    setState({ kind: 'loading' });
    setAttempt((current) => current + 1);
  };

  const copySummary = async () => {
    if (!bridge?.copyText || !checks.length || copying) return;
    setCopyState('copying');
    try {
      await bridge.copyText(makeClipboardSummary(checks));
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  const reportMessage = {
    loading: t('settings.a.doctor.loading'),
    unavailable: t('settings.a.doctor.unavailable'),
    failed: t('settings.a.doctor.failed'),
    'timed-out': t('settings.a.doctor.timeout'),
    ready: t('settings.a.doctor.noChecks'),
  }[state.kind];

  return (
    <section data-testid="ecosystem-doctor-pane" className="min-w-0 space-y-4">
      <h1 className="text-[length:var(--fs-lg)] font-semibold leading-[var(--lh-tight)]">{t('settings.a.nav.ecosystem-doctor')}</h1>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="ecosystem-doctor-rerun"
          variant="primary"
          size="md"
          disabled={state.kind === 'unavailable' || copying}
          loading={loading}
          leftIcon={<RotateCw className="icon-16" aria-hidden="true" />}
          onClick={rerun}
        >
          {t('settings.a.doctor.rerun')}
        </Button>
        <Button
          data-testid="ecosystem-doctor-copy"
          variant="secondary"
          size="md"
          disabled={!checks.length || !canCopy}
          loading={copying}
          leftIcon={<Copy className="icon-16" aria-hidden="true" />}
          onClick={() => void copySummary()}
        >
          {t('settings.a.doctor.copySummary')}
        </Button>
      </div>
      {copyState === 'copied' ? <p role="status" className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">{t('settings.a.doctor.copied')}</p> : null}
      {copyState === 'failed' ? <p role="alert" className="text-[length:var(--fs-sm)] text-[var(--status-danger)]">{t('settings.a.doctor.copyFailed')}</p> : null}
      {checks.length === 0 ? (
        <p role={state.kind === 'failed' || state.kind === 'timed-out' ? 'alert' : 'status'} className="text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {reportMessage}
        </p>
      ) : (
        <>
          <ul data-testid="ecosystem-doctor-counts" aria-label={t('settings.a.doctor.counts')} className="flex flex-wrap gap-x-4 gap-y-1 text-[length:var(--fs-sm)] text-[var(--text-secondary)] tabular-nums">
            {statusKeys.map((status) => {
              const { icon: Icon, label, tone } = STATUSES[status];
              return (
                <li key={status} className="inline-flex items-center gap-1.5">
                  <Icon className={`icon-14 shrink-0 ${tone}`} aria-hidden="true" />
                  <span>{t('settings.a.doctor.countStatus', { status: label, count: counts[status] })}</span>
                </li>
              );
            })}
          </ul>
          <ul aria-label={t('settings.a.doctor.checks')} className="space-y-3">
            {categoryKeys.flatMap((category) => checks.filter((check) => check.category === category).map((check) => {
              const { icon: Icon, label, tone } = STATUSES[check.status];
              const target = check.fixAction?.targetSettingsSection;
              const canNavigate = check.status !== 'ok' && isSettingsSectionId(target) && target !== 'ecosystem-doctor';
              return (
                <li
                  key={check.id}
                  data-doctor-category={category}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3"
                >
                  <div className="min-w-0 flex-[1_1_14rem] space-y-1">
                    <h2 className="break-words text-[length:var(--fs-sm)] font-medium">{check.title}</h2>
                    <p className="break-words text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{check.summary}</p>
                    {check.detail ? <p className="break-words text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{check.detail}</p> : null}
                  </div>
                  <div className="flex max-w-full flex-wrap items-center gap-3">
                    <span className="inline-flex items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                      <Icon className={`icon-14 shrink-0 ${tone}`} aria-hidden="true" />
                      {label}
                    </span>
                    {canNavigate ? (
                      <Button
                        data-doctor-target={target}
                        size="sm"
                        className="min-w-0 break-words"
                        rightIcon={<ArrowRight className="icon-14 shrink-0" aria-hidden="true" />}
                        onClick={() => onNavigateSection(target)}
                      >
                        {check.fixAction?.label}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            }))}
          </ul>
        </>
      )}
    </section>
  );
}
