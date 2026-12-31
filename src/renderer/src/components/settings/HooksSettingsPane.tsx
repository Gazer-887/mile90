import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  Lock,
  Pencil,
  Play,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import {
  HOOK_EVENTS,
  type HookDecision,
  type HookEntry,
  type HookEventName,
  type HookExecutionStatus,
  type HookKind,
  type HookProjectFileTrustInfo,
  type HookSourceKind,
  type HookTemplate,
  type HookTrustStatus,
  type HooksConfig,
  type HooksOverviewSnapshot,
  type SaveHookInput,
  type TestHookResult,
  type UpdateHooksConfigInput,
} from '@shared/contracts';
import {
  hasHookHost,
  hookClearLogs,
  hookDelete,
  hookListOverview,
  hookSave,
  hookSetProjectTrust,
  hookTest,
  hookUpdateConfig,
  notifyHooksChanged,
} from '@renderer/services/hook-host';
import { PaneSwitch } from './PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { MasterDetailLayout } from './MasterDetailLayout';

const HOOK_PRESET_KEYS = {
  'post-edit-lint-reminder': ['settings.c.hook.preset.post-edit-lint-reminder.name', 'settings.c.hook.preset.post-edit-lint-reminder.description'],
  'pre-commit-secret-scan': ['settings.c.hook.preset.pre-commit-secret-scan.name', 'settings.c.hook.preset.pre-commit-secret-scan.description'],
  'pre-compact-progress-note': ['settings.c.hook.preset.pre-compact-progress-note.name', 'settings.c.hook.preset.pre-compact-progress-note.description'],
  'prompt-semantic-guard': ['settings.c.hook.preset.prompt-semantic-guard.name', 'settings.c.hook.preset.prompt-semantic-guard.description'],
} as const;

function hookPresetText(id: string | null | undefined, field: 0 | 1, fallback: string): string {
  const keys = id && Object.hasOwn(HOOK_PRESET_KEYS, id)
    ? HOOK_PRESET_KEYS[id as keyof typeof HOOK_PRESET_KEYS]
    : undefined;
  return keys ? t(keys[field]) : fallback;
}

const ISLAND_CARD =
  'rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-4 py-3.5';
const SECTION_LABEL = 'text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]';
const FIELD_INPUT =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--focus-ring)] focus:outline-none';
const FIELD_TEXTAREA =
  'w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-sm)] text-[var(--text-primary)] leading-[var(--lh-base)] focus:border-[var(--focus-ring)] focus:outline-none thin-scrollbar resize-y';
const BADGE_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';

export const HOOK_EVENT_LABELS: Record<HookEventName, string> = {
  get PreToolUse() { return t('settings.c.hook.beforeAToolRuns'); },
  get PostToolUse() { return t('settings.c.hook.afterAToolRuns'); },
  get PermissionRequest() { return t('settings.c.hook.onPermissionRequest'); },
  get UserPromptSubmit() { return t('settings.c.hook.beforeSendingAMessage'); },
  get TurnStart() { return t('settings.c.hook.beforeATurnStarts'); },
  get TurnEnd() { return t('settings.c.hook.afterATurnEnds'); },
  get PreCompact() { return t('settings.c.hook.beforeContextCompaction'); },
  get SubagentStart() { return t('settings.c.hook.beforeASubagentStarts'); },
  get SubagentStop() { return t('settings.c.hook.afterASubagentFinishes'); },
  get SessionEnd() { return t('settings.c.hook.whenASessionEnds'); },
};

export const HOOK_EVENT_DESCRIPTIONS: Record<HookEventName, string> = {
  get PreToolUse() { return t('settings.c.hook.runsBeforeTheModelCallsA'); },
  get PostToolUse() { return t('settings.c.hook.runsAfterAToolReturnsUse'); },
  get PermissionRequest() { return t('settings.c.hook.runsBeforeAToolRequestsYour'); },
  get UserPromptSubmit() { return t('settings.c.hook.checksAMessageBeforeItEnters'); },
  get TurnStart() { return t('settings.c.hook.runsBeforeEachTurnUseIt'); },
  get TurnEnd() { return t('settings.c.hook.runsAfterTheCurrentResponseUse'); },
  get PreCompact() { return t('settings.c.hook.runsBeforeContextIsSummarizedUse'); },
  get SubagentStart() { return t('settings.c.hook.runsBeforeASubagentStartsUse'); },
  get SubagentStop() { return t('settings.c.hook.runsBeforeASubagentReturnsUse'); },
  get SessionEnd() { return t('settings.c.hook.runsWhenTheSessionClosesOr'); },
};

export const HOOK_SOURCE_LABELS: Record<HookSourceKind, string> = {
  get global() { return t('settings.c.hook.globalConfiguration'); },
  get project() { return t('settings.c.hook.projectConfiguration'); },
  get 'project-external'() { return t('settings.c.hook.externalProjectConfigurationClaude'); },
};

export const HOOK_STATUS_LABELS: Record<HookExecutionStatus, string> = {
  get ok() { return t('settings.c.hook.passed'); },
  get blocked() { return t('settings.c.hook.blocked'); },
  get timeout() { return t('settings.c.hook.timedOut'); },
  get error() { return t('settings.c.hook.executionError'); },
  get skipped_untrusted() { return t('settings.c.hook.skippedBecauseUntrusted'); },
  get invalid_json_ignored() { return t('settings.c.hook.ignoredInvalidOutput'); },
};

const HOOK_DECISION_LABELS: Record<HookDecision, string> = {
  get allow() { return t('settings.c.hook.allow'); },
  get deny() { return t('settings.c.hook.deny'); },
  get block() { return t('settings.c.hook.block'); },
  get ask() { return t('settings.c.hook.askForApproval'); },
};

export const DEFAULT_HOOKS_CONFIG: HooksConfig = {
  disabledHookIds: [],
  autoDiscoverExternal: {
    projectClaudeHooks: false,
  },
  trustedProjectFiles: {},
};

export interface HookDraft {
  isNew: boolean;
  readonlyPreview: boolean;
  id?: string;
  source?: HookSourceKind;
  sourceLabel?: string;
  trustStatus?: HookTrustStatus;
  scope: 'global' | 'project';
  name: string;
  description: string;
  event: HookEventName;
  kind: HookKind;
  matcher: string;
  command: string;
  prompt: string;
  timeoutMs: number;
  enabled: boolean;
  templateId?: string | null;
}

export function newHookDraft(scope: 'global' | 'project' = 'global'): HookDraft {
  return {
    isNew: true,
    readonlyPreview: false,
    scope,
    name: '',
    description: '',
    event: 'PreToolUse',
    kind: 'command',
    matcher: '',
    command: '',
    prompt: '',
    timeoutMs: 10000,
    enabled: true,
    templateId: null,
  };
}

export function hookEntryToDraft(entry: HookEntry): HookDraft {
  const scope: 'global' | 'project' = entry.source === 'global' ? 'global' : 'project';
  return {
    isNew: false,
    readonlyPreview: entry.readonly,
    id: entry.id,
    source: entry.source,
    sourceLabel: entry.sourceLabel || HOOK_SOURCE_LABELS[entry.source],
    trustStatus: entry.trustStatus,
    scope,
    name: entry.name,
    description: entry.description,
    event: entry.event,
    kind: entry.kind,
    matcher: entry.matcher ?? '',
    command: entry.command ?? '',
    prompt: entry.prompt ?? '',
    timeoutMs: entry.timeoutMs,
    enabled: entry.enabled,
    templateId: entry.templateId ?? null,
  };
}

export function hookTemplateToSaveInput(
  template: HookTemplate,
  scope: 'global' | 'project' = 'global',
  workspaceRoot?: string | null,
): SaveHookInput {
  return {
    name: template.name,
    description: template.description,
    event: template.event,
    kind: template.kind,
    matcher: template.matcher,
    command: template.kind === 'command' ? template.command : null,
    prompt: template.kind === 'prompt' ? template.prompt : null,
    timeoutMs: template.timeoutMs,
    enabled: true,
    scope,
    ...(scope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    templateId: template.id,
  };
}

export function validateHookDraft(draft: HookDraft, hasWorkspace: boolean): string | null {
  const name = draft.name.trim();
  if (!name) return t('settings.c.hook.enterAHookName');
  if (name.length > 80) return t('settings.c.hook.hookNamesCanContainUpTo');

  if (draft.kind === 'command' && !draft.command.trim()) {
    return t('settings.c.hook.enterAScriptCommand');
  }
  if (draft.kind === 'prompt' && !draft.prompt.trim()) {
    return t('settings.c.hook.enterInstructionsForTheCheck');
  }

  if (!Number.isFinite(draft.timeoutMs) || draft.timeoutMs < 500 || draft.timeoutMs > 60000) {
    return t('settings.c.hook.setATimeoutBetween500And');
  }

  if (draft.scope === 'project' && !hasWorkspace) {
    return t('settings.c.hook.openAWorkspaceToSaveA');
  }

  return null;
}

export function hookDraftToSaveInput(
  draft: HookDraft,
  workspaceRoot?: string | null,
): SaveHookInput {
  const matcher = draft.matcher.trim();
  const description = draft.description.trim();
  return {
    ...(!draft.isNew && draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    ...(description ? { description } : { description: '' }),
    event: draft.event,
    kind: draft.kind,
    matcher: matcher || null,
    command: draft.kind === 'command' ? draft.command.trim() : null,
    prompt: draft.kind === 'prompt' ? draft.prompt.trim() : null,
    timeoutMs: Math.round(draft.timeoutMs),
    enabled: draft.enabled,
    scope: draft.scope,
    ...(draft.scope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    ...(draft.templateId ? { templateId: draft.templateId } : {}),
  };
}

export function filterHooksByEventAndQuery(
  hooks: readonly HookEntry[],
  eventFilter: HookEventName | 'all',
  query: string,
): HookEntry[] {
  const needle = query.trim().toLowerCase();
  return hooks.filter((item) => {
    if (eventFilter !== 'all' && item.event !== eventFilter) {
      return false;
    }
    if (!needle) return true;
    const haystacks = [
      item.name,
      item.description,
      item.matcher ?? '',
      item.command ?? '',
      item.prompt ?? '',
      item.sourceLabel,
      HOOK_EVENT_LABELS[item.event],
    ];
    return haystacks.some((val) => val && val.toLowerCase().includes(needle));
  });
}

export function partitionTrustBannerFiles(
  files: readonly HookProjectFileTrustInfo[],
): HookProjectFileTrustInfo[] {
  const pending: HookProjectFileTrustInfo[] = [];
  const trusted: HookProjectFileTrustInfo[] = [];
  for (const file of files) {
    if (file.trustStatus !== 'trusted') {
      pending.push(file);
    } else {
      trusted.push(file);
    }
  }
  return [...pending, ...trusted];
}

export function formatHookDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = (ms / 1000).toFixed(2).replace(/\.?0+$/, '');
  return `${seconds}s`;
}

export function toggleHookEnabledPatch(
  entry: HookEntry,
  config: HooksConfig,
): UpdateHooksConfigInput {
  const disabledSet = new Set(config.disabledHookIds);
  if (entry.enabled) {
    disabledSet.add(entry.id);
  } else {
    disabledSet.delete(entry.id);
  }
  return { disabledHookIds: Array.from(disabledSet) };
}

function getGlobalHookTemplateState(templateId: string, hooks: readonly HookEntry[]) {
  const matches = hooks.filter((hook) => hook.source === 'global' && hook.templateId?.trim() === templateId);
  const entry = matches.find((hook) => hook.enabled) ?? matches[0];
  if (entry?.enabled) return { entry, label: t('settings.c.hook.enabled'), disabled: true };
  if (entry) return { entry, label: t('settings.c.hook.reEnable'), disabled: false };
  return { entry, label: t('settings.c.hook.enable'), disabled: false };
}


const HookTestResultBox: React.FC<{ result: TestHookResult }> = ({ result }) => {
  useI18n();
  const statusLabel = HOOK_STATUS_LABELS[result.status] ?? result.status;
  const isDanger = result.blocked || result.status === 'error' || result.status === 'timeout';
  const isWarn = result.status === 'skipped_untrusted' || result.status === 'invalid_json_ignored';
  const decisionLabel = result.decision ? HOOK_DECISION_LABELS[result.decision] : null;
  const hasUpdatedInput =
    result.updatedInput !== null && Object.keys(result.updatedInput).length > 0;

  return (
    <div
      className={[
        'mt-2.5 rounded-[var(--radius-control)] border px-3 py-2.5 space-y-1.5 text-[length:var(--fs-xs)]',
        isDanger
          ? 'border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10'
          : isWarn
            ? 'border-[var(--status-warning)]/40 bg-[var(--status-warning)]/10'
            : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60',
      ].join(' ')}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-[var(--text-primary)]">{t('settings.c.hook.status')}{statusLabel}</span>
        <span className={BADGE_TAG}>{t('settings.c.hook.duration')}{formatHookDuration(result.durationMs)}</span>
        {decisionLabel ? (
          <span className={BADGE_TAG}>
            {t('settings.c.hook.decision')}{decisionLabel}
            {result.blocked ? t('settings.c.hook.blocked2') : ''}
          </span>
        ) : result.blocked ? (
          <span className={BADGE_TAG}>{t('settings.c.hook.decisionBlocked')}</span>
        ) : null}
      </div>

      {result.reason ? (
        <div className="text-[var(--text-secondary)]">{t('settings.c.hook.explanation')}{result.reason}</div>
      ) : null}

      {hasUpdatedInput || result.additionalContext ? (
        <div className="space-y-1 text-[var(--text-secondary)]">
          {hasUpdatedInput ? (
            <div>
              {t('settings.c.hook.adjustedArguments')}
              <code className="ml-1 font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                {JSON.stringify(result.updatedInput)}
              </code>
            </div>
          ) : null}
          {result.additionalContext ? (
            <div>{t('settings.c.hook.additionalContext')}{result.additionalContext}</div>
          ) : null}
        </div>
      ) : null}

      {result.stdoutPreview ? (
        <div>
          <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('settings.c.hook.standardOutputRedacted')}</div>
          <pre className="m-0 mt-0.5 max-h-[120px] overflow-auto rounded-[var(--radius-control)] bg-[var(--bg-island)] p-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-primary)] whitespace-pre-wrap break-words thin-scrollbar">
            {result.stdoutPreview}
          </pre>
        </div>
      ) : null}

      {result.stderrPreview ? (
        <div>
          <div className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{t('settings.c.hook.standardErrorRedacted')}</div>
          <pre className="m-0 mt-0.5 max-h-[120px] overflow-auto rounded-[var(--radius-control)] bg-[var(--bg-island)] p-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--status-danger)] whitespace-pre-wrap break-words thin-scrollbar">
            {result.stderrPreview}
          </pre>
        </div>
      ) : null}
    </div>
  );
};

const HookCardRow: React.FC<{
  entry: HookEntry;
  busy: boolean;
  testing: boolean;
  testResult: TestHookResult | null;
  onToggleEnabled: () => void;
  onTest: () => void;
  onOpenDetail: () => void;
  onDelete: () => void;
}> = ({ entry, busy, testing, testResult, onToggleEnabled, onTest, onOpenDetail, onDelete }) => {
  useI18n();
  const sourceText = entry.sourceLabel || HOOK_SOURCE_LABELS[entry.source];
  const eventText = HOOK_EVENT_LABELS[entry.event] ?? entry.event;
  const kindText = entry.kind === 'command' ? t('settings.c.hook.scriptCommand') : t('settings.c.hook.instructionCheck');
  const isUntrusted = entry.trustStatus !== 'trusted';
  const timeoutSec = Math.max(1, Math.round(entry.timeoutMs / 1000));

  return (
    <div
      className={[
        ISLAND_CARD,
        'transition-opacity',
        !entry.enabled || isUntrusted ? 'opacity-80' : '',
      ].join(' ')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
              {entry.name}
            </span>
            <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent)]/12 text-[length:var(--fs-count)] text-[var(--accent)]">
              {eventText}
            </span>
            <span className={BADGE_TAG}>{kindText}</span>
            <span className={BADGE_TAG}>{sourceText}</span>
            {isUntrusted ? (
              <span
                className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--status-warning)]/15 text-[length:var(--fs-count)] text-[var(--status-warning)]"
                title={t('settings.c.hook.hooksFromThisProjectFileAre')}
              >
                <Lock className="icon-12" aria-hidden="true" />
                {entry.trustStatus === 'changed' ? t('settings.c.hook.changedSkipped') : t('settings.c.hook.untrustedSkipped')}
              </span>
            ) : null}
          </div>

          {entry.description ? (
            <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-[var(--lh-base)]">
              {entry.description}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            <span>{t('settings.c.hook.match')}{entry.matcher?.trim() ? entry.matcher : t('settings.c.hook.allTools')}</span>
            <span>·</span>
            <span>{t('settings.c.hook.timeout')}{timeoutSec} {' '}{t('settings.c.hook.s')}</span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <PaneSwitch
            checked={entry.enabled}
            label={t('settings.c.hook.enableHook', { name: entry.name })}
            disabled={busy}
            onToggle={onToggleEnabled}
          />
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-hairline)] pt-2">
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Play className="icon-14" aria-hidden="true" />}
          loading={testing}
          disabled={busy || isUntrusted}
          title={isUntrusted ? t('settings.c.hook.trustTheProjectHookFileBefore') : undefined}
          onClick={onTest}
        >
          {t('settings.c.hook.testRun')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={
            entry.readonly ? (
              <Eye className="icon-14" aria-hidden="true" />
            ) : (
              <Pencil className="icon-14" aria-hidden="true" />
            )
          }
          disabled={busy}
          onClick={onOpenDetail}
        >
          {entry.readonly ? t('settings.c.hook.view') : t('settings.c.hook.edit')}
        </Button>
        {!entry.readonly ? (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
            disabled={busy}
            onClick={onDelete}
          >
            {t('settings.c.hook.delete')}
          </Button>
        ) : null}
      </div>

      {testResult ? <HookTestResultBox result={testResult} /> : null}
    </div>
  );
};

export const HookDetailSubpage: React.FC<{
  draft: HookDraft;
  error: string | null;
  busy: boolean;
  testing: boolean;
  testResult: TestHookResult | null;
  hasWorkspace: boolean;
  onChange: (next: HookDraft) => void;
  onTestDraft: () => void;
  onSave: () => void;
  onCopyToCustom: () => void;
  onBack: () => void;
}> = ({
  draft,
  error,
  busy,
  testing,
  testResult,
  hasWorkspace,
  onChange,
  onTestDraft,
  onSave,
  onCopyToCustom,
  onBack,
}) => {
  useI18n();
  const timeoutSeconds = Math.max(1, Math.min(60, Math.round(draft.timeoutMs / 1000)));

  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2 min-h-[36px]">
        <Button
          size="md"
          variant="secondary"
          leftIcon={<ArrowLeft className="icon-16" aria-hidden="true" />}
          onClick={onBack}
          className="min-h-[36px] shrink-0"
        >
          {t('settings.c.hook.backToHooks')}
        </Button>
        <h2 className="m-0 flex-1 min-w-0 text-[length:var(--fs-lg)] font-semibold truncate">
          {draft.readonlyPreview ? t('settings.c.hook.viewHook') : draft.isNew ? t('settings.c.hook.newHook') : t('settings.c.hook.editHook')}
        </h2>
      </div>

      {draft.readonlyPreview ? (
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
                {draft.name}
              </span>
              <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent)]/12 text-[length:var(--fs-count)] text-[var(--accent)]">
                {HOOK_EVENT_LABELS[draft.event]}
              </span>
              <span className={BADGE_TAG}>
                {draft.kind === 'command' ? t('settings.c.hook.scriptCommand') : t('settings.c.hook.instructionCheck')}
              </span>
              {draft.sourceLabel ? <span className={BADGE_TAG}>{draft.sourceLabel}</span> : null}
              <span className={BADGE_TAG}>{t('settings.c.hook.readOnlySource')}</span>
            </div>
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Copy className="icon-14" aria-hidden="true" />}
              onClick={onCopyToCustom}
            >
              {t('settings.c.hook.copyAsCustomHook')}
            </Button>
          </div>

          <div className="space-y-1">
            <div className={SECTION_LABEL}>{t('settings.c.hook.triggerAndMatch')}</div>
            <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {HOOK_EVENT_LABELS[draft.event]} {' '}{t('settings.c.hook.tools')}{draft.matcher || t('settings.c.hook.allTools')} {' '}{t('settings.c.hook.timeout2')}
              {timeoutSeconds} {' '}{t('settings.c.hook.s')}
            </p>
          </div>

          {draft.description ? (
            <div className="space-y-1">
              <div className={SECTION_LABEL}>{t('settings.c.hook.notes')}</div>
              <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                {draft.description}
              </p>
            </div>
          ) : null}

          <div className="space-y-1">
            <div className={SECTION_LABEL}>
              {draft.kind === 'command' ? t('settings.c.hook.scriptCommand2') : t('settings.c.hook.instructionsForTheCheck')}
            </div>
            <pre className="m-0 max-h-[320px] overflow-auto rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)] whitespace-pre-wrap break-words thin-scrollbar">
              {(draft.kind === 'command' ? draft.command : draft.prompt) || t('settings.c.hook.noContent')}
            </pre>
          </div>

          {error ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Play className="icon-14" aria-hidden="true" />}
              loading={testing}
              disabled={
                busy ||
                Boolean(draft.trustStatus && draft.trustStatus !== 'trusted')
              }
              title={
                draft.trustStatus && draft.trustStatus !== 'trusted'
                  ? t('settings.c.hook.trustTheProjectHookFileBefore')
                  : undefined
              }
              onClick={onTestDraft}
            >
              {t('settings.c.hook.dryRun')}
            </Button>
          </div>
          {testResult ? <HookTestResultBox result={testResult} /> : null}
        </div>
      ) : (
        <div className={`${ISLAND_CARD} space-y-3.5`}>
          <div className="space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.hook.availability')}</span>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: 'global', label: t('settings.c.hook.globalAllProjects'), disabled: false },
                  { id: 'project', label: t('settings.c.hook.currentProjectOnly'), disabled: !hasWorkspace },
                ] as const
              ).map((opt) => {
                const active = draft.scope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={!draft.isNew || opt.disabled}
                    onClick={() => onChange({ ...draft, scope: opt.id })}
                    className={[
                      'rounded-[var(--radius-control)] border px-3 py-1.5 text-[length:var(--fs-xs)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed',
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--text-primary)] font-medium'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                    ].join(' ')}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.hook.hookName')}</span>
            <input
              value={draft.name}
              onChange={(e) => onChange({ ...draft, name: e.target.value })}
              placeholder={t('settings.c.hook.eGBlockUnsafeDeletionCommands')}
              aria-label={t('settings.c.hook.hookName')}
              className={FIELD_INPUT}
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.hook.trigger')}</span>
              <SelectMenu
                ariaLabel={t('settings.c.hook.trigger')}
                value={draft.event}
                options={HOOK_EVENTS.map((ev) => ({ value: ev, label: HOOK_EVENT_LABELS[ev] }))}
                onValueChange={(value) => onChange({ ...draft, event: value as HookEventName })}
              />
              <span className="block text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {HOOK_EVENT_DESCRIPTIONS[draft.event]}
              </span>
            </label>

            <label className="block space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.hook.toolsToMatchOptional')}</span>
              <input
                value={draft.matcher}
                onChange={(e) => onChange({ ...draft, matcher: e.target.value })}
                placeholder={t('settings.c.hook.leaveBlankOrUseForAll')}
                aria-label={t('settings.c.hook.toolsToMatchOptional')}
                className={`${FIELD_INPUT} font-[family-name:var(--font-mono)]`}
              />
              <span className="block text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('settings.c.hook.enterAnExactToolNameOr')}
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.hook.executionType')}</span>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { id: 'command', label: t('settings.c.hook.scriptCommand') },
                    { id: 'prompt', label: t('settings.c.hook.instructionCheck') },
                  ] as const
                ).map((opt) => {
                  const active = draft.kind === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onChange({ ...draft, kind: opt.id })}
                      className={[
                        'rounded-[var(--radius-control)] border px-3 py-1.5 text-[length:var(--fs-xs)] transition-colors cursor-pointer',
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--text-primary)] font-medium'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                      ].join(' ')}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="block space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.hook.timeout160Seconds')}</span>
              <input
                type="number"
                min={1}
                max={60}
                value={timeoutSeconds}
                onChange={(e) => {
                  const raw = Number(e.target.value);
                  const clampedSec = Number.isFinite(raw) ? Math.max(1, Math.min(60, raw)) : 10;
                  onChange({ ...draft, timeoutMs: clampedSec * 1000 });
                }}
                aria-label={t('settings.c.hook.timeoutSeconds')}
                className={FIELD_INPUT}
              />
            </label>
          </div>

          {draft.kind === 'command' ? (
            <div className="space-y-1">
              <label className="block space-y-1">
                <span className={SECTION_LABEL}>{t('settings.c.hook.scriptCommand')}</span>
                <textarea
                  rows={6}
                  value={draft.command}
                  onChange={(e) => onChange({ ...draft, command: e.target.value })}
                  placeholder={t('settings.c.hook.enterALocalScriptCommand')}
                  aria-label={t('settings.c.hook.scriptCommand')}
                  className={`${FIELD_TEXTAREA} font-[family-name:var(--font-mono)]`}
                />
              </label>
              <details className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                <summary className="cursor-pointer">{t('settings.c.hook.technicalDetails')}</summary>
                <p className="my-1">{t('settings.c.hook.theScriptReadsEventJsonFrom')}</p>
              </details>
            </div>
          ) : (
            <label className="block space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.hook.instructionsForTheCheck2')}</span>
              <textarea
                rows={6}
                value={draft.prompt}
                onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
                placeholder={t('settings.c.hook.describeHowToCheckTheCurrent')}
                aria-label={t('settings.c.hook.instructionsForTheCheck2')}
                className={FIELD_TEXTAREA}
              />
            </label>
          )}

          <label className="block space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.hook.notesOptional')}</span>
            <input
              value={draft.description}
              onChange={(e) => onChange({ ...draft, description: e.target.value })}
              placeholder={t('settings.c.hook.describeThePurposeOfTheHook')}
              aria-label={t('settings.c.hook.notesOptional')}
              className={FIELD_INPUT}
            />
          </label>

          {error ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
          ) : null}

          {testResult ? <HookTestResultBox result={testResult} /> : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<Play className="icon-14" aria-hidden="true" />}
              loading={testing}
              disabled={busy}
              onClick={onTestDraft}
            >
              {t('settings.c.hook.dryRun')}
            </Button>

            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                leftIcon={<X className="icon-14" aria-hidden="true" />}
                onClick={onBack}
              >
                {t('settings.c.hook.cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                leftIcon={<Save className="icon-14" aria-hidden="true" />}
                loading={busy}
                onClick={onSave}
              >
                {t('settings.c.hook.save')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export interface HooksSettingsPaneProps {
  workspaceRoot?: string | null;
}

export const HooksSettingsPane: React.FC<HooksSettingsPaneProps> = ({
  workspaceRoot = null,
}) => {
  useI18n();
  const [snapshot, setSnapshot] = useState<HooksOverviewSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [eventFilter, setEventFilter] = useState<HookEventName | 'all'>('all');
  const [selectedHookId, setSelectedHookId] = useState<string | null>(null);
  const [templatesExpanded, setTemplatesExpanded] = useState(false);
  const [draft, setDraft] = useState<HookDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HookEntry | null>(null);
  const [testingHookId, setTestingHookId] = useState<string | null>(null);
  const [hookTestResults, setHookTestResults] = useState<Record<string, TestHookResult>>({});
  const [draftTesting, setDraftTesting] = useState(false);
  const [draftTestResult, setDraftTestResult] = useState<TestHookResult | null>(null);

  const hasWorkspace = Boolean(workspaceRoot && workspaceRoot.trim());
  const config = snapshot?.config ?? DEFAULT_HOOKS_CONFIG;
  const hooks = snapshot?.hooks ?? [];
  const templates = snapshot?.templates ?? [];
  const recentLogs = snapshot?.recentLogs ?? [];

  const trustFiles = useMemo(
    () => partitionTrustBannerFiles(snapshot?.projectTrustFiles ?? []),
    [snapshot?.projectTrustFiles],
  );

  const eventCounts = useMemo(() => {
    const counts = new Map<HookEventName, number>();
    for (const ev of HOOK_EVENTS) {
      counts.set(ev, 0);
    }
    for (const item of hooks) {
      counts.set(item.event, (counts.get(item.event) ?? 0) + 1);
    }
    return counts;
  }, [hooks]);

  const filteredHooks = useMemo(
    () => filterHooksByEventAndQuery(hooks, eventFilter, ''),
    [hooks, eventFilter],
  );

  const listItems = useMemo(
    () => [
      ...(draft
        ? [{
          id: '__draft__',
          label: draft.isNew ? t('settings.c.hook.newHook') : draft.name,
          description: draft.isNew ? '' : t('settings.c.hook.editHook'),
          icon: <Pencil className="icon-14" aria-hidden="true" />,
          keywords: draft.name,
        }]
        : []),
      ...filteredHooks.map((entry) => {
        const sourceText = entry.sourceLabel || HOOK_SOURCE_LABELS[entry.source];
        return {
          id: entry.id,
          label: entry.name,
          description: [HOOK_EVENT_LABELS[entry.event], sourceText, entry.description].filter(Boolean).join(' · '),
          badge: entry.trustStatus !== 'trusted' ? (
            <Lock className="icon-12 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
          ) : undefined,
          icon: <Webhook className="icon-14" aria-hidden="true" />,
          keywords: `${entry.name} ${entry.description} ${entry.matcher ?? ''} ${entry.command ?? ''} ${entry.prompt ?? ''} ${sourceText}`,
        };
      }),
    ],
    [draft, filteredHooks],
  );

  const refreshOverview = useCallback(async () => {
    if (!hasHookHost()) return;
    setLoading(true);
    setError(null);
    const res = await hookListOverview(workspaceRoot);
    if (res.ok && res.data) {
      setSnapshot(res.data);
    } else if (res.message) {
      setError(res.message);
    }
    setLoading(false);
  }, [workspaceRoot]);

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  const applyConfigPatch = async (patch: UpdateHooksConfigInput) => {
    setBusy(true);
    setError(null);
    const res = await hookUpdateConfig({ ...patch, workspaceRoot });
    setBusy(false);
    if (res.ok && res.data) {
      setSnapshot(res.data);
      notifyHooksChanged();
      return;
    }
    if (res.message) {
      setError(res.message);
    }
  };

  const handleSetProjectTrust = async (file: HookProjectFileTrustInfo, trusted: boolean) => {
    setBusy(true);
    setError(null);
    const res = await hookSetProjectTrust({
      filePath: file.filePath,
      sha256: file.sha256,
      trusted,
      workspaceRoot,
    });
    setBusy(false);
    if (res.ok && res.data) {
      setSnapshot(res.data);
      notifyHooksChanged();
      return;
    }
    if (res.message) {
      setError(res.message);
    }
  };

  const handleTestExistingHook = async (entry: HookEntry) => {
    setTestingHookId(entry.id);
    setError(null);
    const res = await hookTest({
      hookId: entry.id,
      workspaceRoot,
    });
    setTestingHookId(null);
    if (res.ok && res.data) {
      setHookTestResults((prev) => ({ ...prev, [entry.id]: res.data! }));
      await refreshOverview();
      return;
    }
    setError(res.message ?? t('settings.c.hook.couldNotTestTheHookTry'));
  };

  const handleTestDraft = async () => {
    if (!draft) return;
    if (draft.readonlyPreview && draft.trustStatus && draft.trustStatus !== 'trusted') {
      setDraftError(t('settings.c.hook.trustTheProjectHookFileBefore'));
      return;
    }
    if (!draft.readonlyPreview) {
      const validationErr = validateHookDraft(draft, hasWorkspace);
      if (validationErr) {
        setDraftError(validationErr);
        return;
      }
    }
    setDraftTesting(true);
    setDraftError(null);
    const res = await hookTest({
      draft: {
        name: draft.name.trim() || t('settings.c.hook.temporaryTestHook'),
        event: draft.event,
        kind: draft.kind,
        matcher: draft.matcher.trim() || null,
        command: draft.kind === 'command' ? draft.command.trim() : null,
        prompt: draft.kind === 'prompt' ? draft.prompt.trim() : null,
        timeoutMs: Math.round(draft.timeoutMs),
      },
      workspaceRoot,
    });
    setDraftTesting(false);
    if (res.ok && res.data) {
      setDraftTestResult(res.data);
      return;
    }
    setDraftError(res.message ?? t('settings.c.hook.theDryRunFailedCheckThe'));
  };

  const handleSaveDraft = async () => {
    if (!draft) return;
    const validationErr = validateHookDraft(draft, hasWorkspace);
    if (validationErr) {
      setDraftError(validationErr);
      return;
    }
    setBusy(true);
    setDraftError(null);
    const input = hookDraftToSaveInput(draft, workspaceRoot);
    const res = await hookSave(input);
    setBusy(false);
    if (res.ok) {
      setDraft(null);
      setDraftTestResult(null);
      notifyHooksChanged();
      await refreshOverview();
      return;
    }
    setDraftError(res.message ?? t('settings.c.hook.couldNotSaveTheHookCheck'));
  };

  const handleEnableTemplate = async (template: HookTemplate, entry?: HookEntry) => {
    if (busy || entry?.enabled) return;
    if (entry && config.disabledHookIds.includes(entry.id)) {
      await applyConfigPatch(toggleHookEnabledPatch(entry, config));
      return;
    }
    setBusy(true);
    setError(null);
    // 兼容仅在钩子文件内标记为停用的旧记录，按原 ID 恢复。
    const input = entry
      ? hookDraftToSaveInput({ ...hookEntryToDraft(entry), enabled: true }, workspaceRoot)
      : hookTemplateToSaveInput(template, 'global', workspaceRoot);
    const res = await hookSave(input);
    if (res.ok) {
      notifyHooksChanged();
      await refreshOverview();
      setBusy(false);
      return;
    }
    setBusy(false);
    setError(res.message ?? t('settings.c.hook.couldNotEnableThePresetTry'));
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const targetScope: 'project' | 'global' =
      deleteTarget.source === 'global' ? 'global' : 'project';
    setBusy(true);
    setError(null);
    const res = await hookDelete({
      id: deleteTarget.id,
      scope: targetScope,
      ...(targetScope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    });
    setBusy(false);
    if (res.ok) {
      setDeleteTarget(null);
      notifyHooksChanged();
      await refreshOverview();
      return;
    }
    setError(res.message ?? t('settings.c.hook.couldNotDeleteTheHookTry'));
  };

  const handleClearLogs = async () => {
    setBusy(true);
    setError(null);
    const res = await hookClearLogs(workspaceRoot);
    setBusy(false);
    if (res.ok && res.data) {
      setSnapshot(res.data);
      return;
    }
    if (res.message) {
      setError(res.message);
    }
  };

  const openHookDetail = (entry: HookEntry) => {
    setSelectedHookId(entry.id);
    setDraftError(null);
    setDraftTestResult(null);
    setDraft(hookEntryToDraft(entry));
  };

  const closeDraft = () => {
    setDraft(null);
    setDraftError(null);
    setDraftTestResult(null);
    if (selectedHookId === '__draft__') setSelectedHookId(null);
  };

  const renderHookDetail = (id: string) => {
    const entry = hooks.find((item) => item.id === id);
    if (!entry && !draft) {
      return (
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.hook.noHooksYet')}
        </p>
      );
    }
    if (draft) {
      return (
        <HookDetailSubpage
          draft={draft}
          error={draftError}
          busy={busy}
          testing={draftTesting}
          testResult={draftTestResult}
          hasWorkspace={hasWorkspace}
          onChange={setDraft}
          onTestDraft={() => void handleTestDraft()}
          onSave={() => void handleSaveDraft()}
          onCopyToCustom={() => {
            setDraft({
              ...draft,
              isNew: true,
              readonlyPreview: false,
              id: undefined,
              source: undefined,
              sourceLabel: undefined,
              trustStatus: undefined,
              name: t('settings.c.hook.custom', { name: draft.name }),
              scope: 'global',
            });
            setDraftError(null);
            setDraftTestResult(null);
          }}
          onBack={closeDraft}
        />
      );
    }
    if (!entry) return null;
    return (
      <HookCardRow
        entry={entry}
        busy={busy}
        testing={testingHookId === entry.id}
        testResult={hookTestResults[entry.id] ?? null}
        onToggleEnabled={() => void applyConfigPatch(toggleHookEnabledPatch(entry, config))}
        onTest={() => void handleTestExistingHook(entry)}
        onOpenDetail={() => openHookDetail(entry)}
        onDelete={() => setDeleteTarget(entry)}
      />
    );
  };

  const autoDiscoverClaude = config.autoDiscoverExternal.projectClaudeHooks;

  return (
    <section className="space-y-5">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.hook.hooks')}</h2>
      </div>

      {error ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error}
        </div>
      ) : null}

      {trustFiles.length > 0 ? (
        <div className="space-y-2.5">
          <div className={SECTION_LABEL}>{t('settings.c.hook.trustProjectHooks')}</div>
          {trustFiles.map((file) => {
            const isTrusted = file.trustStatus === 'trusted';
            const statusText =
              file.trustStatus === 'trusted'
                ? t('settings.c.hook.trusted')
                : file.trustStatus === 'changed'
                  ? t('settings.c.hook.changed')
                  : t('settings.c.hook.awaitingTrust');
            return (
              <div
                key={file.filePath}
                className={[
                  ISLAND_CARD,
                  'space-y-2',
                  !isTrusted ? 'border-[var(--status-warning)]/50' : '',
                ].join(' ')}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isTrusted ? (
                        <ShieldCheck
                          className="icon-14 text-[var(--status-auto)] shrink-0"
                          aria-hidden="true"
                        />
                      ) : (
                        <ShieldAlert
                          className="icon-14 text-[var(--status-warning)] shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <code className="font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)] break-all">
                        {file.displayPath || file.filePath}
                      </code>
                      <span
                        className={[
                          'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] text-[length:var(--fs-count)]',
                          isTrusted
                            ? 'bg-[var(--status-auto)]/12 text-[var(--status-auto)]'
                            : 'bg-[var(--status-warning)]/15 text-[var(--status-warning)]',
                        ].join(' ')}
                      >
                        {statusText}
                      </span>
                    </div>
                    <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                      {file.hookCount} {' '}{t('settings.c.hook.hooks2')}
                    </div>
                    <details className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                      <summary className="cursor-pointer">{t('settings.c.hook.technicalDetails')}</summary>
                      <div className="mt-1 font-mono">SHA-256 {file.sha256.slice(0, 12)}</div>
                    </details>
                  </div>

                  {isTrusted ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void handleSetProjectTrust(file, false)}
                    >
                      {t('settings.c.hook.revokeTrust')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void handleSetProjectTrust(file, true)}
                    >
                      {t('settings.c.hook.trustThisFile')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="space-y-2.5">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('settings.c.hook.filterByTrigger')}>
          <button
            type="button"
            onClick={() => setEventFilter('all')}
            className={[
              'rounded-[var(--radius-control)] border px-2.5 py-1 text-[length:var(--fs-xs)] transition-colors cursor-pointer',
              eventFilter === 'all'
                ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--text-primary)] font-medium'
                : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
            ].join(' ')}
          >
            {t('settings.c.hook.allCount', { count: hooks.length })}
          </button>
          {HOOK_EVENTS.map((ev) => {
            const active = eventFilter === ev;
            const count = eventCounts.get(ev) ?? 0;
            return (
              <button
                key={ev}
                type="button"
                onClick={() => setEventFilter(ev)}
                className={[
                  'rounded-[var(--radius-control)] border px-2.5 py-1 text-[length:var(--fs-xs)] transition-colors cursor-pointer',
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--text-primary)] font-medium'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                ].join(' ')}
              >
                {t('settings.c.hook.eventCount', { label: HOOK_EVENT_LABELS[ev], count })}
              </button>
            );
          })}
        </div>

        </div>

      <MasterDetailLayout
        listLabel={t('settings.c.hook.hooks')}
        searchPlaceholder={t('settings.c.hook.searchHookNamesToolMatchesOr')}
        items={listItems}
        selectedId={draft ? '__draft__' : selectedHookId}
        hideList={Boolean(draft)}
        loading={loading}
        loadingLabel={t('settings.c.hook.loading')}
        onSelect={(id) => {
          if (id === '__draft__') {
            setSelectedHookId(id);
            return;
          }
          setDraft(null);
          setDraftError(null);
          setDraftTestResult(null);
          setSelectedHookId(id);
        }}
        listHeader={
          <div className="flex flex-col gap-1.5">
            <span className={SECTION_LABEL}>{t('settings.c.hook.configuredHooksCount', { count: filteredHooks.length })}</span>
          </div>
        }
        createAction={{
          label: t('settings.c.hook.newHook'),
          disabled: busy,
          onClick: () => {
            setDraftError(null);
            setDraftTestResult(null);
            setDraft(newHookDraft(hasWorkspace ? 'project' : 'global'));
            setSelectedHookId('__draft__');
          },
        }}
        renderDetail={renderHookDetail}
        emptyDetail={
          <div className={`${ISLAND_CARD} text-[length:var(--fs-xs)] text-[var(--text-muted)]`}>
            {eventFilter !== 'all' ? t('settings.c.hook.noMatchingHooks') : t('settings.c.hook.noHooksYet')}
          </div>
        }
      />

      <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)]">
        <button
          type="button"
          aria-expanded={templatesExpanded}
          onClick={() => setTemplatesExpanded((prev) => !prev)}
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left cursor-pointer hover:bg-[var(--bg-subtle)]/50"
        >
          <span className="inline-flex items-center gap-2 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {templatesExpanded ? (
              <ChevronDown className="icon-14" aria-hidden="true" />
            ) : (
              <ChevronRight className="icon-14" aria-hidden="true" />
            )}
            <Sparkles className="icon-14 text-[var(--accent)]" aria-hidden="true" />
            {t('settings.c.hook.commonTemplatesCount', { count: templates.length })}
          </span>
          <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {templatesExpanded ? t('settings.c.hook.collapse') : t('settings.c.hook.expand')}
          </span>
        </button>

        {templatesExpanded ? (
          <div className="space-y-2.5 border-t border-[var(--border-hairline)] p-3.5">
            {templates.length === 0 ? (
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.hook.noTemplatesAvailable')}
              </div>
            ) : (
              templates.map((tpl) => {
                const templateState = getGlobalHookTemplateState(tpl.id, hooks);
                return (
                  <div
                    key={tpl.id}
                    className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 px-3 py-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                            {hookPresetText(tpl.id, 0, tpl.name)}
                          </span>
                          <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent)]/12 text-[length:var(--fs-count)] text-[var(--accent)]">
                            {HOOK_EVENT_LABELS[tpl.event]}
                          </span>
                          <span className={BADGE_TAG}>
                            {tpl.kind === 'command' ? t('settings.c.hook.scriptCommand') : t('settings.c.hook.instructionCheck')}
                          </span>
                        </div>
                        <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                          {hookPresetText(tpl.id, 1, tpl.description)}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy || templateState.disabled}
                        onClick={() => void handleEnableTemplate(tpl, templateState.entry)}
                      >
                        {templateState.label}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : null}
      </div>

      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.c.hook.externalSourcesAndRecentActivity')}</div>
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                {t('settings.c.hook.discoverProjectHooksInClaudeSettings')}
              </div>
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.hook.findsCompatibleWorkspaceConfigurationYouMust')}
              </div>
            </div>
            <PaneSwitch
              checked={autoDiscoverClaude}
              label={t('settings.c.hook.discoverProjectHooksInClaudeSettings')}
              disabled={busy}
              onToggle={() =>
                void applyConfigPatch({
                  autoDiscoverExternal: {
                    ...config.autoDiscoverExternal,
                    projectClaudeHooks: !autoDiscoverClaude,
                  },
                })
              }
            />
          </div>

          <div className="border-t border-[var(--border-hairline)] pt-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                <Webhook className="icon-14 text-[var(--accent)]" aria-hidden="true" />
                {t('settings.c.hook.recentActivityCount', { count: recentLogs.length })}
              </span>
              {recentLogs.length > 0 ? (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleClearLogs()}>
                  {t('settings.c.hook.clearLog')}
                </Button>
              ) : null}
            </div>

            {recentLogs.length === 0 ? (
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.hook.noRecordsYet')}
              </div>
            ) : (
              <div className="space-y-1.5">
                {recentLogs.map((log) => (
                  <div
                    key={log.id}
                    className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 px-2.5 py-2 text-[length:var(--fs-xs)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className="font-medium text-[var(--text-primary)] truncate">
                          {log.hookName}
                        </span>
                        <span className={BADGE_TAG}>{HOOK_EVENT_LABELS[log.event]}</span>
                        <span className={BADGE_TAG}>
                          {HOOK_STATUS_LABELS[log.status] ?? log.status}
                        </span>
                      </div>
                      <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                        {formatHookDuration(log.durationMs)}
                      </span>
                    </div>
                    {log.summary ? (
                      <div className="mt-1 text-[length:var(--fs-count)] text-[var(--text-muted)] break-words">
                        {log.summary}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <ModalDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t('settings.c.hook.deleteHook')}
        description={
          deleteTarget
            ? t('settings.c.hook.deleteHookItWillBePermanently', { name: deleteTarget.name })
            : undefined
        }
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t('settings.c.hook.cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={busy}
              onClick={() => void handleConfirmDelete()}
            >
              {t('settings.c.hook.confirmDeletion')}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.hook.thisHookWillStopRunningAt')}
        </p>
      </ModalDialog>
    </section>
  );
};
