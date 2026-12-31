import { useI18n } from '@renderer/i18n';
import React from 'react';
import { Check, Workflow } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';

export interface OrchestratorPickerProps {
  active: boolean;
  phase: 'plan' | 'execute';
  planner: string | null;
  executor: string | null;
  busy?: boolean;
  onSelect: () => void;
  onSwitchPhase: () => void;
  onOpenSettings: () => void;
}

interface OrchestratorMenuProps {
  picker: OrchestratorPickerProps;
  onClose: () => void;
}

export function OrchestratorPhaseActions({ picker, onClose }: OrchestratorMenuProps) {
  const { t } = useI18n();
  return (
    <div className="flex gap-1 border-b border-[var(--border-hairline)] p-1">
      <Button size="sm" variant="ghost" disabled={picker.busy || !picker.planner || !picker.executor} onClick={() => { picker.onSwitchPhase(); onClose(); }}>
        {picker.phase === 'plan' ? t('chat.orchestratorSwitchExecute') : t('chat.orchestratorSwitchPlan')}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => { onClose(); picker.onOpenSettings(); }}>
        {t('chat.orchestratorSettings')}
      </Button>
    </div>
  );
}

export function OrchestratorChoice({ picker, onClose }: OrchestratorMenuProps) {
  const { t } = useI18n();
  const summary = picker.planner && picker.executor ? `${picker.planner} / ${picker.executor}` : null;
  return (
    <button type="button" aria-label={t('chat.orchestratorTitle')} aria-pressed={picker.active} disabled={picker.busy}
      onClick={() => {
        onClose();
        if (summary) picker.onSelect();
        else picker.onOpenSettings();
      }}
      className="mb-1.5 flex w-full items-center gap-2 rounded-[var(--radius-tag)] px-1.5 py-1 text-left hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)]">
      <Workflow className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
      <span className="shrink-0 text-[length:var(--fs-sm)]">{t('chat.orchestratorTitle')}</span>
      <span className="min-w-0 flex-1 truncate text-[length:var(--fs-xs)] text-[var(--text-muted)]" title={summary ?? undefined}>
        {summary ?? t('chat.orchestratorConfigure')}
      </span>
      {picker.active ? <Check className="icon-14 shrink-0" aria-hidden="true" /> : null}
    </button>
  );
}
