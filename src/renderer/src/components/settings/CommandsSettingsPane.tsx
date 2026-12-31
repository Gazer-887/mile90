import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Copy,
  Eye,
  Pencil,
  Save,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CommandSourceKind,
  CommandsConfig,
  CommandsOverviewSnapshot,
  SaveCommandInput,
  SlashCommandDetail,
  SlashCommandEntry,
  UpdateCommandsConfigInput,
} from '@shared/contracts';
import {
  BUILTIN_COMMAND_DISPLAY_KEYS as COMMAND_PRESET_KEYS,
  commandDelete,
  commandListOverview,
  commandReadContent,
  commandSave,
  commandUpdateConfig,
  hasCommandHost,
  notifyCommandsChanged,
} from '@renderer/services/command-host';
import { PaneSwitch } from './PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { MasterDetailLayout } from './MasterDetailLayout';

function commandPresetText(id: string | null | undefined, field: 0 | 1 | 2 | 3, fallback: string): string {
  const keys = id && Object.hasOwn(COMMAND_PRESET_KEYS, id)
    ? COMMAND_PRESET_KEYS[id as keyof typeof COMMAND_PRESET_KEYS]
    : undefined;
  const key = keys?.[field];
  return key ? t(key) : fallback;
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

const COMMAND_NAME_PATTERN = /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff_-]{0,63}$/;

export const COMMAND_SOURCE_LABELS: Record<CommandSourceKind, string> = {
  get project() { return t('settings.c.command.projectCommands'); },
  get 'project-external'() { return t('settings.c.command.externalProjectCommandsClaudeCommands'); },
  get global() { return t('settings.c.command.globalCommands'); },
  get builtin() { return t('settings.c.command.builtInCommands'); },
  get skill() { return t('settings.c.command.skillMappings'); },
  get mcp() { return t('settings.c.command.externalServerPrompts'); },
};

const SOURCE_PRIORITY: Record<CommandSourceKind, number> = {
  builtin: 0,
  project: 1,
  'project-external': 2,
  global: 3,
  skill: 4,
  mcp: 5,
};

const BUILTIN_RESERVED_COMMANDS = new Set([
  'plan',
  'goal',
  'compact',
  'team',
  'model',
  'clear',
  'skills',
  'mcp',
  'commands',
]);

export const DEFAULT_COMMANDS_CONFIG: CommandsConfig = {
  disabledCommandIds: [],
  autoDiscoverExternal: {
    projectClaudeCommands: true,
  },
};

export interface CommandDraft {
  isNew: boolean;
  readonlyPreview: boolean;
  originalCommand?: string;
  originalScope?: 'project' | 'global';
  sourceLabel?: string;
  source?: CommandSourceKind;
  command: string;
  title: string;
  description: string;
  argumentHint: string;
  body: string;
  scope: 'project' | 'global';
}

export function normalizeCommandDraftName(raw: string): string {
  return raw
    .trim()
    .replace(/^\/+/, '')
    .trim()
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

export function newCommandDraft(scope: 'project' | 'global' = 'global'): CommandDraft {
  return {
    isNew: true,
    readonlyPreview: false,
    command: '',
    title: '',
    description: '',
    argumentHint: '',
    body: '',
    scope,
  };
}

export function commandDetailToDraft(detail: SlashCommandDetail, asCopy = false): CommandDraft {
  const { entry, body } = detail;
  if (asCopy) {
    const safeCommand = entry.command.replace(/:/g, '-');
    return {
      isNew: true,
      readonlyPreview: false,
      command: `${safeCommand}-copy`,
      title: entry.title ? t('settings.c.command.custom', { title: entry.title }) : '',
      description: entry.description,
      argumentHint: entry.argumentHint ?? '',
      body,
      scope: entry.source === 'project' ? 'project' : 'global',
    };
  }
  const editableScope: 'project' | 'global' = entry.source === 'project' ? 'project' : 'global';
  return {
    isNew: false,
    readonlyPreview: entry.readonly,
    originalCommand: entry.command,
    originalScope: editableScope,
    sourceLabel: entry.sourceLabel || COMMAND_SOURCE_LABELS[entry.source],
    source: entry.source,
    command: entry.command,
    title: entry.title,
    description: entry.description,
    argumentHint: entry.argumentHint ?? '',
    body,
    scope: editableScope,
  };
}

export function validateCommandDraft(
  draft: CommandDraft,
  existing: readonly SlashCommandEntry[],
  hasWorkspace: boolean,
): string | null {
  const cmd = normalizeCommandDraftName(draft.command);
  if (!cmd) return t('settings.c.command.enterACommandName');
  if (cmd.includes('/') || cmd.includes('\\') || cmd.includes('..')) {
    return t('settings.c.command.commandNamesCannotContainPathSeparators');
  }
  if (!COMMAND_NAME_PATTERN.test(cmd)) {
    return t('settings.c.command.use164LowercaseLettersDigits');
  }

  const desc = draft.description.trim();
  if (!desc) return t('settings.c.command.enterAShortDescription');
  if (desc.length > 240) return t('settings.c.command.descriptionsCanContainUpTo240');

  if (!draft.body.trim()) return t('settings.c.command.enterACommandTemplate');

  if (draft.scope === 'project' && !hasWorkspace) {
    return t('settings.c.command.openAWorkspaceToSaveA');
  }

  const isBuiltinReserved =
    BUILTIN_RESERVED_COMMANDS.has(cmd) ||
    existing.some((item) => item.source === 'builtin' && item.command === cmd);
  if (isBuiltinReserved) {
    return t('settings.c.command.builtInCommandNamesAreReserved');
  }

  const conflict = existing.some((item) => {
    if (item.source !== draft.scope) return false;
    if (item.command !== cmd) return false;
    if (
      !draft.isNew &&
      item.command === draft.originalCommand &&
      item.source === draft.originalScope
    ) {
      return false;
    }
    return true;
  });
  if (conflict) {
    return t('settings.c.command.alreadyContains', { source: COMMAND_SOURCE_LABELS[draft.scope], command: cmd });
  }

  return null;
}

export function commandDraftToSaveInput(
  draft: CommandDraft,
  workspaceRoot?: string | null,
): SaveCommandInput {
  const command = normalizeCommandDraftName(draft.command);
  const title = draft.title.trim();
  const argumentHint = draft.argumentHint.trim();
  return {
    command,
    ...(!draft.isNew && draft.originalCommand && draft.originalCommand !== command
      ? { previousCommand: draft.originalCommand }
      : {}),
    ...(title ? { title } : {}),
    description: draft.description.trim(),
    argumentHint: argumentHint || null,
    body: draft.body,
    scope: draft.scope,
    ...(draft.scope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
  };
}

export function formatCommandOverrideBadge(
  entry: Pick<SlashCommandEntry, 'overridesSource' | 'shadowedBy'>,
): { text: string; kind: 'override' | 'shadowed' } | null {
  if (entry.shadowedBy) {
    const shadowedTextMap: Record<CommandSourceKind, string> = {
      project: t('settings.c.command.overriddenByACustomProjectCommand'),
      'project-external': t('settings.c.command.overriddenByAnExternalProjectCommand'),
      global: t('settings.c.command.overriddenByACustomGlobalCommand'),
      builtin: t('settings.c.command.overriddenByABuiltInCommand'),
      skill: t('settings.c.command.overriddenByASkillMapping'),
      mcp: t('settings.c.command.overriddenByAnExternalServerPrompt'),
    };
    return {
      text: shadowedTextMap[entry.shadowedBy] ?? t('settings.c.command.overriddenByAHigherPrioritySource'),
      kind: 'shadowed',
    };
  }
  if (entry.overridesSource) {
    const overrideTextMap: Record<CommandSourceKind, string> = {
      builtin: t('settings.c.command.overridesABuiltInCommand'),
      global: t('settings.c.command.overridesAGlobalCommand'),
      'project-external': t('settings.c.command.overridesAnExternalProjectCommand'),
      project: t('settings.c.command.overridesAProjectCommand'),
      skill: t('settings.c.command.overridesASkillMapping'),
      mcp: t('settings.c.command.overridesAnExternalServerPrompt'),
    };
    return {
      text: overrideTextMap[entry.overridesSource] ?? t('settings.c.command.overridesALowerPrioritySource'),
      kind: 'override',
    };
  }
  return null;
}

export function filterCommandsByQuery(
  commands: readonly SlashCommandEntry[],
  query: string,
): SlashCommandEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...commands];
  return commands.filter((item) => {
    const haystacks = [
      item.command,
      `/${item.command}`,
      item.title,
      item.description,
      commandPresetText(item.source === 'builtin' ? item.command : null, 0, item.title),
      commandPresetText(item.source === 'builtin' ? item.command : null, 1, item.description),
      item.argumentHint ?? '',
      item.sourceLabel,
    ];
    return haystacks.some((val) => val && val.toLowerCase().includes(needle));
  });
}

export function partitionCommandsForDisplay(commands: readonly SlashCommandEntry[]): {
  customAndExternal: SlashCommandEntry[];
  builtin: SlashCommandEntry[];
  enabledSkillCount: number;
} {
  const customAndExternal = commands
    .filter(
      (item) =>
        item.source === 'project' ||
        item.source === 'project-external' ||
        item.source === 'global',
    )
    .sort((a, b) => {
      const diff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
      if (diff !== 0) return diff;
      return a.command.localeCompare(b.command, 'zh-Hans-CN');
    });

  const builtin = commands.filter((item) => item.source === 'builtin');
  const enabledSkillCount = commands.filter(
    (item) => item.source === 'skill' && item.enabled && item.shadowedBy === null,
  ).length;

  return {
    customAndExternal,
    builtin,
    enabledSkillCount,
  };
}

export function toggleCommandEnabledPatch(
  entry: SlashCommandEntry,
  config: CommandsConfig,
): UpdateCommandsConfigInput {
  const disabledSet = new Set(config.disabledCommandIds);
  if (entry.enabled) {
    disabledSet.add(entry.id);
  } else {
    disabledSet.delete(entry.id);
  }
  return { disabledCommandIds: Array.from(disabledSet) };
}


const CommandCardRow: React.FC<{
  entry: SlashCommandEntry;
  busy: boolean;
  onToggleEnabled: () => void;
  onOpenDetail: () => void;
  onCopyCustomize: () => void;
  onDelete: () => void;
}> = ({ entry, busy, onToggleEnabled, onOpenDetail, onCopyCustomize, onDelete }) => {
  useI18n();
  const overrideBadge = formatCommandOverrideBadge(entry);
  const sourceText = entry.sourceLabel || COMMAND_SOURCE_LABELS[entry.source];
  const isShadowed = Boolean(entry.shadowedBy);

  return (
    <div
      className={[
        ISLAND_CARD,
        'transition-opacity',
        !entry.enabled || isShadowed ? 'opacity-75' : '',
      ].join(' ')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <code className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
              /{entry.command}
            </code>
            {entry.argumentHint ? (
              <span className="font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {commandPresetText(entry.source === 'builtin' ? entry.command : null, 2, entry.argumentHint ?? '')}
              </span>
            ) : null}
            {entry.title && entry.title !== entry.command ? (
              <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)] truncate">
                {commandPresetText(entry.source === 'builtin' ? entry.command : null, 0, entry.title)}
              </span>
            ) : null}
            <span className={BADGE_TAG}>{sourceText}</span>
            {overrideBadge ? (
              <span
                className={[
                  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] text-[length:var(--fs-count)]',
                  overrideBadge.kind === 'override'
                    ? 'bg-[var(--accent)]/12 text-[var(--accent)]'
                    : 'bg-[var(--bg-subtle)] text-[var(--text-muted)] line-through',
                ].join(' ')}
              >
                {overrideBadge.text}
              </span>
            ) : null}
          </div>

          <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-[var(--lh-base)]">
            {commandPresetText(entry.source === 'builtin' ? entry.command : null, 1, entry.description) || t('settings.c.command.noDescription')}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <PaneSwitch
            checked={entry.enabled}
            label={t('settings.c.command.enable', { command: entry.command })}
            disabled={busy}
            onToggle={onToggleEnabled}
          />
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-hairline)] pt-2">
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
          {entry.readonly ? t('settings.c.command.view') : t('settings.c.command.edit')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Copy className="icon-14" aria-hidden="true" />}
          disabled={busy}
          onClick={onCopyCustomize}
        >
          {t('settings.c.command.customizeCopy')}
        </Button>
        {!entry.readonly ? (
          <Button
            size="sm"
            variant="ghost-danger"
            leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
            disabled={busy}
            onClick={onDelete}
          >
            {t('settings.c.command.delete')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

const CommandDetailSubpage: React.FC<{
  draft: CommandDraft;
  error: string | null;
  busy: boolean;
  hasWorkspace: boolean;
  onChange: (next: CommandDraft) => void;
  onSave: () => void;
  onCopyToCustom: () => void;
  onBack: () => void;
}> = ({
  draft,
  error,
  busy,
  hasWorkspace,
  onChange,
  onSave,
  onCopyToCustom,
  onBack,
}) => {
  useI18n();
  const previewCommand = normalizeCommandDraftName(draft.command) || t('settings.c.command.commands');
  const previewArgs = draft.argumentHint.trim();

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
          {t('settings.c.command.backToCommands')}
        </Button>
        <h2 className="m-0 flex-1 min-w-0 text-[length:var(--fs-lg)] font-semibold truncate">
          {draft.readonlyPreview ? t('settings.c.command.viewCommand') : draft.isNew ? t('settings.c.command.newCommand') : t('settings.c.command.editCommand')}
        </h2>
      </div>

      {draft.readonlyPreview ? (
        <div className={`${ISLAND_CARD} space-y-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <code className="rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-2 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
                /{draft.command}
              </code>
              {draft.argumentHint ? (
                <span className="font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {commandPresetText(draft.source === 'builtin' ? draft.command : null, 2, draft.argumentHint ?? '')}
                </span>
              ) : null}
              {draft.title && draft.title !== draft.command ? (
                <span className="text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
                  {commandPresetText(draft.source === 'builtin' ? draft.command : null, 0, draft.title)}
                </span>
              ) : null}
              {draft.sourceLabel ? <span className={BADGE_TAG}>{draft.sourceLabel}</span> : null}
              <span className={BADGE_TAG}>{t('settings.c.command.readOnlySource')}</span>
            </div>
            {draft.source !== 'builtin' ? (
              <Button
                size="sm"
                variant="primary"
                leftIcon={<Copy className="icon-14" aria-hidden="true" />}
                onClick={onCopyToCustom}
              >
                {t('settings.c.command.copyAsCustomCommand')}
              </Button>
            ) : null}
          </div>

          <div className="space-y-1">
            <div className={SECTION_LABEL}>{t('settings.c.command.commandDescription')}</div>
            <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
              {commandPresetText(draft.source === 'builtin' ? draft.command : null, 1, draft.description) || t('settings.c.command.noDescription')}
            </p>
          </div>

          <div className="space-y-1">
            <div className={SECTION_LABEL}>
              {draft.source === 'builtin' ? t('settings.c.command.builtInBehavior') : t('settings.c.command.commandTemplate')}
            </div>
            <pre className="m-0 max-h-[380px] overflow-auto rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)] whitespace-pre-wrap break-words thin-scrollbar">
              {commandPresetText(draft.source === 'builtin' ? draft.command : null, 3, draft.body) || t('settings.c.command.noContent')}
            </pre>
          </div>
        </div>
      ) : (
        <div className={`${ISLAND_CARD} space-y-3.5`}>
          <div className="space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.command.availability')}</span>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: 'global', label: t('settings.c.command.globalAllProjects'), disabled: false },
                  { id: 'project', label: t('settings.c.command.currentProjectOnly'), disabled: !hasWorkspace },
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
            <span className={SECTION_LABEL}>{t('settings.c.command.commandName')}</span>
            <div className="flex items-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] focus-within:border-[var(--focus-ring)]">
              <span className="pl-2.5 pr-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)] text-[var(--text-muted)] select-none">
                /
              </span>
              <input
                value={draft.command}
                onChange={(e) => onChange({ ...draft, command: e.target.value })}
                placeholder={t('settings.c.command.eGReviewPr')}
                aria-label={t('settings.c.command.commandName')}
                className="min-h-[32px] w-full bg-transparent pr-2.5 font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:outline-none"
              />
            </div>
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.command.displayTitleOptional')}</span>
              <input
                value={commandPresetText(draft.source === 'builtin' ? draft.command : null, 0, draft.title)}
                onChange={(e) => onChange({ ...draft, title: e.target.value })}
                placeholder={t('settings.c.command.eGReviewAPullRequest')}
                aria-label={t('settings.c.command.displayTitleOptional')}
                className={FIELD_INPUT}
              />
            </label>

            <label className="block space-y-1">
              <span className={SECTION_LABEL}>{t('settings.c.command.argumentHintOptional')}</span>
              <input
                value={commandPresetText(draft.source === 'builtin' ? draft.command : null, 2, draft.argumentHint ?? '')}
                onChange={(e) => onChange({ ...draft, argumentHint: e.target.value })}
                placeholder={t('settings.c.command.eGFilePath')}
                aria-label={t('settings.c.command.argumentHintOptional')}
                className={`${FIELD_INPUT} font-[family-name:var(--font-mono)]`}
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span className={SECTION_LABEL}>{t('settings.c.command.shortDescription')}</span>
            <input
              value={commandPresetText(draft.source === 'builtin' ? draft.command : null, 1, draft.description)}
              onChange={(e) => onChange({ ...draft, description: e.target.value })}
              placeholder={t('settings.c.command.describeTheCommandForTheSlash')}
              aria-label={t('settings.c.command.shortDescription')}
              className={FIELD_INPUT}
            />
          </label>

          <label className="block space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={SECTION_LABEL}>{t('settings.c.command.commandTemplate2')}</span>
              <span className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('settings.c.command.use')}{' '} <code className="font-[family-name:var(--font-mono)]">$ARGUMENTS</code>{' '}
                {t('settings.c.command.asAPlaceholderForArguments')}
              </span>
            </div>
            <textarea
              rows={8}
              value={draft.body}
              onChange={(e) => onChange({ ...draft, body: e.target.value })}
              placeholder={t('settings.c.command.enterInstructionsForTheAssistantE')}
              aria-label={t('settings.c.command.commandTemplate2')}
              className={FIELD_TEXTAREA}
            />
          </label>

          <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3 py-2">
            <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">
              {t('settings.c.command.composerPreview')}
            </div>
            <div className="mt-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)]">
              /{previewCommand}
              {previewArgs ? ` ${previewArgs}` : ''}
            </div>
          </div>

          {error ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<X className="icon-14" aria-hidden="true" />}
              onClick={onBack}
            >
              {t('settings.c.command.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Save className="icon-14" aria-hidden="true" />}
              loading={busy}
              onClick={onSave}
            >
              {t('settings.c.command.saveCommand')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
};

export interface CommandsSettingsPaneProps {
  workspaceRoot?: string | null;
}

export const CommandsSettingsPane: React.FC<CommandsSettingsPaneProps> = ({
  workspaceRoot = null,
}) => {
  const { locale } = useI18n();
  const [snapshot, setSnapshot] = useState<CommandsOverviewSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCommandId, setSelectedCommandId] = useState<string | null>(null);
  const [builtinExpanded, setBuiltinExpanded] = useState<boolean | null>(null);
  const [draft, setDraft] = useState<CommandDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SlashCommandEntry | null>(null);

  const hasWorkspace = Boolean(workspaceRoot && workspaceRoot.trim());
  const config = snapshot?.config ?? DEFAULT_COMMANDS_CONFIG;
  const commands = snapshot?.commands ?? [];

  const refreshOverview = useCallback(async () => {
    if (!hasCommandHost()) return;
    setLoading(true);
    setError(null);
    const res = await commandListOverview(workspaceRoot);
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

  const { customAndExternal, builtin, enabledSkillCount } = useMemo(
    () => partitionCommandsForDisplay(commands),
    [commands],
  );

  const showBuiltinExpanded = builtinExpanded ?? (customAndExternal.length === 0 && builtin.length > 0);

  const mapCommandToItem = useCallback((entry: SlashCommandEntry) => {
    const sourceText = entry.sourceLabel || COMMAND_SOURCE_LABELS[entry.source];
    return {
      id: entry.id,
      label: `/${entry.command}`,
      description: [entry.title || entry.description, sourceText].filter(Boolean).join(' · '),
      icon: entry.source === 'skill'
        ? <Sparkles className="icon-14" aria-hidden="true" />
        : <Terminal className="icon-14" aria-hidden="true" />,
      keywords: `${entry.command} ${entry.title} ${entry.description} ${entry.argumentHint ?? ''} ${sourceText}`,
    };
  }, [locale]);

  const sections = useMemo(() => {
    const draftItem = draft
      ? [{
        id: '__draft__',
        label: draft.isNew ? t('settings.c.command.newCommand') : `/${draft.command}`,
        description: draft.isNew ? '' : t('settings.c.command.editCommand'),
        icon: <Pencil className="icon-14" aria-hidden="true" />,
        keywords: draft.command,
      }]
      : [];
    return [
      {
        id: 'custom',
        label: t('settings.c.command.customAndExternalCommandsCount', { count: customAndExternal.length }),
        items: [...draftItem, ...customAndExternal.map(mapCommandToItem)],
        keepWhenEmpty: true,
      },
      {
        id: 'builtin',
        label: t('settings.c.command.builtInCommands2Count', { count: builtin.length }),
        items: builtin.map(mapCommandToItem),
        collapsible: true,
        collapsed: !showBuiltinExpanded,
        onToggleCollapsed: (nextCollapsed: boolean) => setBuiltinExpanded(!nextCollapsed),
        keepWhenEmpty: true,
      },
    ];
  }, [customAndExternal, builtin, draft, showBuiltinExpanded, mapCommandToItem]);

  const applyConfigPatch = async (patch: UpdateCommandsConfigInput) => {
    setBusy(true);
    setError(null);
    const res = await commandUpdateConfig({ ...patch, workspaceRoot });
    setBusy(false);
    if (res.ok && res.data) {
      setSnapshot(res.data);
      notifyCommandsChanged();
      return;
    }
    if (res.message) {
      setError(res.message);
    }
  };

  const handleOpenDetail = async (entry: SlashCommandEntry, asCopy = false) => {
    setSelectedCommandId(entry.id);
    setBusy(true);
    setError(null);
    const res = await commandReadContent({ commandId: entry.id, workspaceRoot });
    setBusy(false);
    if (res.ok && res.data) {
      setDraftError(null);
      setDraft(commandDetailToDraft(res.data, asCopy));
      return;
    }
    setError(res.message ?? t('settings.c.command.couldNotLoadTheCommandTry'));
  };

  const handleSaveDraft = async () => {
    if (!draft) return;
    const validationErr = validateCommandDraft(draft, commands, hasWorkspace);
    if (validationErr) {
      setDraftError(validationErr);
      return;
    }
    setBusy(true);
    setDraftError(null);
    const input = commandDraftToSaveInput(draft, workspaceRoot);
    const res = await commandSave(input);
    setBusy(false);
    if (res.ok) {
      setDraft(null);
      notifyCommandsChanged();
      await refreshOverview();
      return;
    }
    setDraftError(res.message ?? t('settings.c.command.couldNotSaveTheCommandCheck'));
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const targetScope: 'project' | 'global' =
      deleteTarget.source === 'project' ? 'project' : 'global';
    setBusy(true);
    setError(null);
    const res = await commandDelete({
      command: deleteTarget.command,
      scope: targetScope,
      ...(targetScope === 'project' && workspaceRoot ? { workspaceRoot } : {}),
    });
    setBusy(false);
    if (res.ok) {
      setDeleteTarget(null);
      notifyCommandsChanged();
      await refreshOverview();
      return;
    }
    setError(res.message ?? t('settings.c.command.couldNotDeleteTheCommandTry'));
  };

  const autoDiscoverClaude = config.autoDiscoverExternal.projectClaudeCommands;

  const closeDraft = () => {
    setDraft(null);
    setDraftError(null);
    if (selectedCommandId === '__draft__') setSelectedCommandId(null);
  };

  const renderCommandDetail = (id: string) => {
    const entry = commands.find((item) => item.id === id);
    if (!entry && !draft) {
      return (
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.command.noCommandsYet')}
        </p>
      );
    }
    if (draft) {
      return (
        <CommandDetailSubpage
          draft={draft}
          error={draftError}
          busy={busy}
          hasWorkspace={hasWorkspace}
          onChange={setDraft}
          onSave={() => void handleSaveDraft()}
          onCopyToCustom={() => {
            setDraft({
              ...draft,
              isNew: true,
              readonlyPreview: false,
              originalCommand: undefined,
              originalScope: undefined,
              source: undefined,
              command: `${draft.command.replace(/:/g, '-')}-copy`,
              title: draft.title ? t('settings.c.command.custom', { title: draft.title }) : '',
              scope: 'global',
            });
            setDraftError(null);
          }}
          onBack={closeDraft}
        />
      );
    }
    if (!entry) return null;
    return (
      <CommandCardRow
        entry={entry}
        busy={busy}
        onToggleEnabled={() => void applyConfigPatch(toggleCommandEnabledPatch(entry, config))}
        onOpenDetail={() => void handleOpenDetail(entry, false)}
        onCopyCustomize={() => void handleOpenDetail(entry, true)}
        onDelete={() => setDeleteTarget(entry)}
      />
    );
  };

  return (
    <section className="space-y-5">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.command.commands')}</h2>
      </div>

      {error ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error}
        </div>
      ) : null}

      <MasterDetailLayout
        className="min-[880px]:max-h-[460px]"
        listLabel={t('settings.c.command.commands')}
        searchPlaceholder={t('settings.c.command.searchNamesDescriptionsOrArgumentHints')}
        loading={loading}
        loadingLabel={t('settings.c.command.loading')}
        items={[]}
        sections={sections}
        selectedId={draft ? '__draft__' : selectedCommandId}
        hideList={Boolean(draft)}
        onSelect={(id) => {
          if (id === '__draft__') {
            setSelectedCommandId(id);
            return;
          }
          setDraft(null);
          setDraftError(null);
          setSelectedCommandId(id);
        }}
        createAction={{
          label: t('settings.c.command.newCommand'),
          disabled: busy,
          onClick: () => {
            setDraftError(null);
            setDraft(newCommandDraft(hasWorkspace ? 'project' : 'global'));
            setSelectedCommandId('__draft__');
          },
        }}
        renderDetail={renderCommandDetail}
        emptyDetail={
          <div className={`${ISLAND_CARD} text-[length:var(--fs-xs)] text-[var(--text-muted)]`}>
            {t('settings.c.command.noCommandsYet')}
          </div>
        }
      />

      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.c.command.externalSources')}</div>
        <div className={ISLAND_CARD}>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                {t('settings.c.command.discoverReadOnlyCommandsInClaude')}
              </div>
              <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.c.command.looksForCommandTemplatesInClaude')}
              </div>
            </div>
            <PaneSwitch
              checked={autoDiscoverClaude}
              label={t('settings.c.command.discoverReadOnlyCommandsInClaude')}
              disabled={busy}
              onToggle={() =>
                void applyConfigPatch({
                  autoDiscoverExternal: {
                    ...config.autoDiscoverExternal,
                    projectClaudeCommands: !autoDiscoverClaude,
                  },
                })
              }
            />
          </div>
        </div>
      </div>

      <div className={`${ISLAND_CARD} space-y-1.5`}>
        <div className="flex items-center gap-1.5 text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
          <Sparkles className="icon-14 text-[var(--accent)]" aria-hidden="true" />
          {t('settings.c.command.skillShortcuts')}
        </div>
        <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)] leading-[var(--lh-base)]">
          {t('settings.c.command.thereAre')}{' '} {enabledSkillCount} {' '}{t('settings.c.command.enabledSkillsAvailableAsSlashCommands')}
        </p>
      </div>

      <ModalDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t('settings.c.command.deleteCommand')}
        description={
          deleteTarget
            ? t('settings.c.command.deleteTheCommandWillBePermanently', { command: deleteTarget.command })
            : undefined
        }
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t('settings.c.command.cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              loading={busy}
              onClick={() => void handleConfirmDelete()}
            >
              {t('settings.c.command.confirmDeletion')}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
          {t('settings.c.command.ifThisCommandOverridesALower')}
        </p>
      </ModalDialog>
    </section>
  );
};
