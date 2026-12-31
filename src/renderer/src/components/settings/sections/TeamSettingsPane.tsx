import { getSubagentDisplayName } from '../SubagentSettingsPane';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useId, useMemo, useReducer, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Gauge,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type {
  ArchiveTeamTemplateInput,
  Project,
  ProviderConfigPublic,
  SubagentProfile,
  Team,
  TeamMemberRole,
  TeamStatus,
  TeamTemplate,
  TeamWorkspaceMode,
} from '@shared/contracts';
import { TEAM_WORKSPACE_MODES } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { formatWorkspaceMode } from '@renderer/components/team/team-view-model';
import { formatCompactCount, formatRelativeTime } from '@renderer/utils/format';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { CollaborationScopePicker } from '@renderer/components/settings/CollaborationScopePicker';
import { DEFAULT_SCOPE_FILTER, ScopeFilterDropdown, isScopeFilterActive, type ScopeFilterValue } from '@renderer/components/settings/ScopeFilterDropdown';
import {
  TEAM_ROLE_LABELS,
  TEAM_WORKSPACE_MODE_LABELS,
  TEMPLATE_ROLE_OPTIONS,
  draftToSaveTeamTemplateInput,
  isTeamRevisionConflict,
  newTeamTemplateDraft,
  summarizeTemplateMembers,
  teamTemplateDraftReducer,
  teamTemplateToDraft,
  validateTeamTemplateDraft,
  type TeamTemplateDraft,
  type TeamTemplateDraftAction,
} from './team-template-draft';
import { teamTokenTotal, ISLAND_CARD, SECTION_LABEL, FIELD_INPUT, PLANNED_TAG } from '../utils/settings-prefs';

// ---------------------------------------------------------------- 子智能体

interface TeamTemplateCardProps {
  template: TeamTemplate;
  editing: boolean;
  renaming: boolean;
  renameText: string;
  busy: boolean;
  onStartRename: () => void;
  onRenameText: (text: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onEdit: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
}

const TEAM_PRESET_NAME_KEYS = {
  'builtin:engineering': 'settings.c.team.preset.engineering.name',
  'builtin:diagnosis': 'settings.c.team.preset.diagnosis.name',
  'builtin:creative': 'settings.c.team.preset.creative.name',
} as const;

function getTeamTemplateName(template: TeamTemplate): string {
  const key = template.builtin && Object.hasOwn(TEAM_PRESET_NAME_KEYS, template.id)
    ? TEAM_PRESET_NAME_KEYS[template.id as keyof typeof TEAM_PRESET_NAME_KEYS]
    : undefined;
  return key ? t(key) : template.name;
}

const TeamTemplateCard: React.FC<TeamTemplateCardProps> = ({
  template,
  editing,
  renaming,
  renameText,
  busy,
  onStartRename,
  onRenameText,
  onCommitRename,
  onCancelRename,
  onEdit,
  onArchive,
  onRestore,
  onDelete,
}) => {
  useI18n();
  const archived = template.archivedAt !== null;
  return (
    <div
      className={[
        '@container/team-template',
        ISLAND_CARD,
        archived ? 'opacity-60' : '',
        editing ? 'border-[var(--border-strong)]' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-template-id={template.id}
    >
      {renaming ? (
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={renameText}
            data-settings-inline-edit="true"
            onChange={(e) => onRenameText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onCommitRename();
              if (e.key === 'Escape') onCancelRename();
            }}
            aria-label={t('settings.c.team.newTemplateName')}
            className={FIELD_INPUT}
          />
          <Button
            size="sm"
            variant="primary"
            leftIcon={<Save className="icon-14" aria-hidden="true" />}
            disabled={busy || !renameText.trim()}
            onClick={onCommitRename}
          >
            {t('settings.c.team.saveName')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<X className="icon-14" aria-hidden="true" />}
            onClick={onCancelRename}
          >
            {t('settings.c.team.cancel')}
          </Button>
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-1 items-start gap-3 @min-[44rem]/team-template:grid-cols-[minmax(0,1fr)_25.5rem]">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
                {getTeamTemplateName(template)}
              </span>
              <span className={PLANNED_TAG}>{template.members.length} {' '}{t('settings.c.team.members')}</span>
              {template.defaultReadonly ? (
                <span className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  <Lock className="icon-12" aria-hidden="true" />
                  {t('settings.c.team.readOnlyOnLaunch')}
                </span>
              ) : null}
              {archived ? <span className={PLANNED_TAG}>{t('settings.c.team.archived')}</span> : null}
            </div>
            <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {summarizeTemplateMembers(template.members)}
            </div>
          </div>
          <div
            data-template-actions=""
            className="flex flex-wrap items-center gap-1.5 @min-[44rem]/team-template:grid @min-[44rem]/team-template:grid-cols-[6rem_8.5rem_6rem_5rem]"
          >
            {archived ? (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />}
                disabled={busy}
                onClick={onRestore}
              >
                {t('settings.c.team.restore')}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
                  disabled={busy || template.builtin}
                  onClick={onStartRename}
                >
                  {t('settings.c.team.rename')}
                </Button>
                <Button
                  size="sm"
                  variant={editing ? 'primary' : 'secondary'}
                  leftIcon={<Users className="icon-14" aria-hidden="true" />}
                  aria-expanded={editing}
                  disabled={busy}
                  onClick={onEdit}
                >
                  {editing ? t('settings.c.team.editing') : t('settings.c.team.editMembers')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  leftIcon={<Archive className="icon-14" aria-hidden="true" />}
                  disabled={busy || template.builtin}
                  onClick={onArchive}
                >
                  {t('settings.c.team.archive')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost-danger"
                  leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
                  disabled={busy || template.builtin}
                  onClick={onDelete}
                >
                  {t('settings.c.team.delete')}
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

interface TeamTemplateEditorProps {
  draft: TeamTemplateDraft;
  error: string | null;
  busy: boolean;
  providers: ProviderConfigPublic[];
  profiles: SubagentProfile[];
  projects: Project[];
  dispatch: React.Dispatch<TeamTemplateDraftAction>;
  onSave: () => void;
  onCancel: () => void;
}

export const TeamTemplateEditor: React.FC<TeamTemplateEditorProps> = ({
  draft,
  error,
  busy,
  providers,
  profiles,
  projects,
  dispatch,
  onSave,
  onCancel,
}) => {
  useI18n();
  // 成员默认只露一行概览（名字、职责、角色/工作区/模型短标），点行再展开细节。
  // 展开态按序号存：增删成员后同步重排，避免「删了上一条，下一条莫名展开」。
  const [expandedMembers, setExpandedMembers] = useState<ReadonlySet<number>>(() => new Set());
  const memberIdPrefix = useId();
  const toggleMemberExpanded = useCallback((index: number) => {
    setExpandedMembers((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }, []);
  const removeMemberAt = useCallback(
    (index: number) => {
      setExpandedMembers((prev) => {
        const next = new Set<number>();
        for (const item of prev) {
          if (item < index) next.add(item);
          else if (item > index) next.add(item - 1);
        }
        return next;
      });
      dispatch({ type: 'removeMember', index });
    },
    [dispatch],
  );

  // 概览行的问题角标：与 validateTeamTemplateDraft 同一口径，只报「名字本身不合规」。
  // 名字空着不在这里再喊一遍——标题位已经以「未命名成员」写在那儿，同一件事不说两遍。
  const memberIssues = useMemo(() => {
    const seenRef = new Map<string, boolean>();
    return draft.members.map((member) => {
      const name = member.name.trim();
      if (!name) return '';
      if (name.length > 64) return t('settings.c.team.nameIsTooLong');
      if (/[\s@#]/.test(name)) return t('settings.c.team.containsSpacesOr');
      if (seenRef.has(name)) return t('settings.c.team.duplicateName');
      seenRef.set(name, true);
      return '';
    });
  }, [draft.members]);

  // 候选模型来自每个供应商的 defaultModelId + models（去重保留顺序）。
  const modelOptions = useMemo(() => {
    const rows: Array<{ modelId: string; providerId: string; providerName: string }> = [];
    for (const provider of providers) {
      const seen = new Set<string>();
      for (const candidate of [provider.defaultModelId, ...(provider.models ?? [])]) {
        const modelId = typeof candidate === 'string' ? candidate.trim() : '';
        if (!modelId || seen.has(modelId)) continue;
        seen.add(modelId);
        rows.push({ modelId, providerId: provider.id, providerName: provider.name });
      }
    }
    return rows;
  }, [providers]);

  return (
    <div className="space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-4">
      <div className="space-y-1.5">
        <label className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
          {t('settings.c.team.templateName')}
        </label>
        <input
          value={draft.name}
          onChange={(e) => dispatch({ type: 'rename', name: e.target.value })}
          aria-label={t('settings.c.team.templateName')}
          placeholder={t('settings.c.team.eGTwoPersonFrontendTeam')}
          className={FIELD_INPUT}
        />
      </div>

      <CollaborationScopePicker value={draft.scope ?? { kind: 'global' }} projects={projects}
        onChange={(scope) => dispatch({ type: 'scope', scope })} />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-3 py-2">
        <div className="min-w-0 text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.c.team.makeTheTeamReadOnlyOn')}</div>
        <PaneSwitch
          checked={draft.defaultReadonly}
          label={t('settings.c.team.makeTheTeamReadOnlyOn')}
          onToggle={() => dispatch({ type: 'defaultReadonly', value: !draft.defaultReadonly })}
        />
      </div>

      <div className="space-y-2">
        {draft.members.map((member, index) => {
          const expanded = expandedMembers.has(index);
          const issue = memberIssues[index];
          const matchedModel = member.modelId
            ? member.providerId
              ? modelOptions.find(
                  (item) =>
                    item.providerId === member.providerId && item.modelId === member.modelId,
                ) ?? null
              : modelOptions.find((item) => item.modelId === member.modelId) ?? null
            : null;
          const modelLabel = member.modelId ? matchedModel?.modelId ?? member.modelId : t('settings.c.team.useSessionModel');
          const panelId = `${memberIdPrefix}-member-${index}`;
          return (
            <div
              key={index}
              className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)]"
              data-member-index={index}
            >
              <div className="flex items-center gap-1 pr-1">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={expanded ? panelId : undefined}
                  onClick={() => toggleMemberExpanded(index)}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  {expanded ? (
                    <ChevronDown className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`truncate text-[length:var(--fs-sm)] ${
                          member.name.trim()
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {member.name.trim() || t('settings.c.team.unnamedMember')}
                      </span>
                      <span className={PLANNED_TAG}>{TEAM_ROLE_LABELS[member.role]}</span>
                      <span className={PLANNED_TAG}>{formatWorkspaceMode(member.workspaceMode)}</span>
                      <span className={`${PLANNED_TAG} max-w-[160px] truncate`}>{modelLabel}</span>
                      {/* 只对「本可写却被关掉」的角色补这一枚：复核员/叙述者/监哨本来就只读，
                          再挂一枚「只读」等于把同一件事说两遍。 */}
                      {member.role === 'executor' && !member.enableWrite ? (
                        <span className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                          <Lock className="icon-12" aria-hidden="true" />
                          {t('settings.c.team.cannotEditFiles')}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[length:var(--fs-xs)]">
                      <span className="min-w-0 flex-1 truncate text-[var(--text-muted)]">
                        {member.duty?.trim() || t('settings.c.team.noDutySpecified')}
                      </span>
                      {issue ? (
                        <span className="shrink-0 text-[var(--status-danger)]">{issue}</span>
                      ) : null}
                    </span>
                  </span>
                </button>
                <IconButton
                  label={t('settings.c.team.removeMember', { index: index + 1 })}
                  size="sm"
                  onClick={() => removeMemberAt(index)}
                >
                  <Trash2 className="icon-14" aria-hidden="true" />
                </IconButton>
              </div>

              {expanded ? (
                <div id={panelId} className="space-y-2.5 border-t border-[var(--border-hairline)] p-3">
                  <label className="block space-y-1">{t('settings.c.team.name')}
                    <input
                      value={member.name}
                      onChange={(e) =>
                        dispatch({ type: 'patchMember', index, patch: { name: e.target.value } })
                      }
                      aria-label={t('settings.c.team.nameOfMember', { index: index + 1 })}
                      placeholder={t('settings.c.team.memberNameEGFrontend')}
                      className={FIELD_INPUT}
                    />
                  </label>

                  <label className="block space-y-1">{t('settings.c.team.specialistProfile')}
                    <SelectMenu ariaLabel={t('settings.c.team.specialistProfileForMember', { index: index + 1 })} value={member.profileId ?? ''}
                      onValueChange={(raw) => {
                        const profile = profiles.find((item) => (item.assetId ?? item.slug) === raw);
                        dispatch({ type: 'patchMember', index, patch: profile ? {
                          profileId: profile.assetId ?? profile.slug,
                          name: profile.name.trim().replace(/[\s@#]+/g, '-'),
                          duty: profile.description,
                          modelId: profile.modelId,
                          providerId: profile.providerId ?? null,
                        } : { profileId: null } });
                      }}
                      options={[
                        { value: '', label: t('settings.c.team.temporaryMember') },
                        ...profiles.map((profile) => ({ value: profile.assetId ?? profile.slug, label: getSubagentDisplayName(profile) })),
                      ]} />
                  </label>
                  <label className="block space-y-1">{t('settings.c.team.duty')}
                    <input aria-label={t('settings.c.team.dutyOfMember', { index: index + 1 })} className={FIELD_INPUT} value={member.duty ?? ''}
                      onChange={(e) => dispatch({ type: 'patchMember', index, patch: { duty: e.target.value } })} />
                  </label>
                  <label className="block space-y-1">{t('settings.c.team.brief')}
                    <textarea
                      rows={2}
                      aria-label={t('settings.c.team.briefOfMember', { index: index + 1 })}
                      className={`${FIELD_INPUT} resize-none thin-scrollbar`}
                      value={member.brief ?? ''}
                      maxLength={2000}
                      placeholder={t('settings.c.team.briefPlaceholder')}
                      onChange={(e) => dispatch({ type: 'patchMember', index, patch: { brief: e.target.value } })}
                    />
                  </label>

                  <div className="grid grid-cols-1 gap-2.5 min-[560px]:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                        {t('settings.c.team.role')}
                      </span>
                      <SelectMenu
                        value={member.role}
                        onValueChange={(next) =>
                          dispatch({
                            type: 'patchMember',
                            index,
                            patch: { role: next as TeamMemberRole },
                          })
                        }
                        ariaLabel={t('settings.c.team.roleOfMember', { index: index + 1 })}
                        options={TEMPLATE_ROLE_OPTIONS.map((role) => ({
                          value: role,
                          label: TEAM_ROLE_LABELS[role],
                        }))}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                        {t('settings.c.team.model')}
                      </span>
                      {(() => {
                        const orphanValue =
                          member.modelId && !matchedModel
                            ? JSON.stringify([member.providerId ?? '', member.modelId])
                            : '';
                        const selectValue = matchedModel
                          ? JSON.stringify([matchedModel.providerId, matchedModel.modelId])
                          : orphanValue;
                        return (
                          <SelectMenu
                            value={selectValue}
                            onValueChange={(raw) => {
                              if (!raw) {
                                dispatch({
                                  type: 'patchMember',
                                  index,
                                  patch: { modelId: null, providerId: null },
                                });
                                return;
                              }
                              const row = modelOptions.find(
                                (item) => JSON.stringify([item.providerId, item.modelId]) === raw,
                              );
                              if (row) {
                                dispatch({
                                  type: 'patchMember',
                                  index,
                                  patch: { modelId: row.modelId, providerId: row.providerId },
                                });
                              }
                            }}
                            ariaLabel={t('settings.c.team.modelForMember', { index: index + 1 })}
                            options={[
                              { value: '', label: t('settings.c.team.useSessionModelDefault') },
                              ...(orphanValue
                                ? [{
                                  value: orphanValue,
                                  label: member.providerId
                                    ? `${member.providerId} · ${member.modelId}`
                                    : (member.modelId ?? ''),
                                }]
                                : []),
                              ...modelOptions.map((row) => ({
                                value: JSON.stringify([row.providerId, row.modelId]),
                                label: `${row.providerName} · ${row.modelId}`,
                              })),
                            ]}
                          />
                        );
                      })()}
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="block text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                      {t('settings.c.team.workspace')}
                    </span>
                    <SelectMenu
                      value={member.workspaceMode}
                      onValueChange={(next) =>
                        dispatch({
                          type: 'patchMember',
                          index,
                          patch: { workspaceMode: next as TeamWorkspaceMode },
                        })
                      }
                      ariaLabel={t('settings.c.team.workspaceForMember', { index: index + 1 })}
                      options={TEAM_WORKSPACE_MODES.map((mode) => ({
                        value: mode,
                        label: TEAM_WORKSPACE_MODE_LABELS[mode],
                      }))}
                    />
                  </label>

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.c.team.allowFileEdits')}</div>
                      </div>
                      <PaneSwitch
                        checked={member.enableWrite}
                        label={t('settings.c.team.allowMemberToEditFiles', { index: index + 1 })}
                        onToggle={() =>
                          dispatch({ type: 'patchMember', index, patch: { enableWrite: !member.enableWrite } })
                        }
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                          {t('settings.c.team.allowMcpTools')}
                        </div>
                        <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                          {t('settings.c.team.externalToolsCanModifyDataUse')}
                        </div>
                      </div>
                      <PaneSwitch
                        checked={member.enableMcp}
                        label={t('settings.c.team.allowMemberToUseMcpTools', { index: index + 1 })}
                        onToggle={() =>
                          dispatch({ type: 'patchMember', index, patch: { enableMcp: !member.enableMcp } })
                        }
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                          {t('settings.c.team.allowRecruitingHelpers')}
                        </div>
                      </div>
                      <PaneSwitch
                        checked={member.enableSubagent}
                        label={t('settings.c.team.allowMemberToRecruitHelpers', { index: index + 1 })}
                        onToggle={() =>
                          dispatch({
                            type: 'patchMember',
                            index,
                            patch: { enableSubagent: !member.enableSubagent },
                          })
                        }
                      />
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Plus className="icon-14" aria-hidden="true" />}
          onClick={() => {
            setExpandedMembers((prev) => new Set(prev).add(draft.members.length));
            dispatch({ type: 'addMember' });
          }}
          disabled={draft.members.length >= 64}
        >
          {t('settings.c.team.addAMember')}
        </Button>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<X className="icon-14" aria-hidden="true" />}
            onClick={onCancel}
          >
            {t('settings.c.team.cancel')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            leftIcon={<Save className="icon-14" aria-hidden="true" />}
            loading={busy}
            onClick={onSave}
          >
            {t('settings.c.team.saveTemplate')}
          </Button>
        </div>
      </div>

      {error ? (
        <div role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</div>
      ) : null}
    </div>
  );
};

export function filterTeamTemplatesForView(
  teams: readonly TeamTemplate[],
  includeArchived: boolean,
): TeamTemplate[] {
  return includeArchived ? [...teams] : teams.filter((team) => team.archivedAt === null);
}

export type TeamScopeFilter = 'all' | 'global' | 'projects';

export function filterTeamTemplates(
  teams: readonly TeamTemplate[],
  options: {
    query?: string;
    scopeFilter?: ScopeFilterValue | TeamScopeFilter;
    profiles?: readonly SubagentProfile[];
    projects?: readonly Project[];
  },
): TeamTemplate[] {
  const { query = '', scopeFilter = DEFAULT_SCOPE_FILTER, profiles = [], projects = [] } = options;
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const profileMap = new Map<string, SubagentProfile>();
  for (const profile of profiles) {
    if (profile.assetId) profileMap.set(profile.assetId, profile);
    if (profile.slug) profileMap.set(profile.slug, profile);
  }
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const resolvedScope: ScopeFilterValue =
    typeof scopeFilter === 'string'
      ? scopeFilter === 'projects'
        ? { mode: 'projects', projectIds: [] }
        : { mode: 'global', projectIds: [] }
      : scopeFilter;
  const selectedProjectSet = new Set(resolvedScope.projectIds);

  return teams.filter((template) => {
    if (resolvedScope.mode === 'global') {
      const isGlobalScoped =
        Boolean(template.builtin) ||
        !template.scope ||
        template.scope.kind === 'global';
      if (!isGlobalScoped) return false;
    } else if (resolvedScope.mode === 'projects') {
      const isProjectScoped = !template.builtin && template.scope?.kind === 'projects';
      if (!isProjectScoped) return false;
      if (selectedProjectSet.size > 0) {
        const templateProjectIds = template.scope?.kind === 'projects' ? template.scope.projectIds : [];
        if (!templateProjectIds.some((id) => selectedProjectSet.has(id))) return false;
      }
    }

    if (tokens.length === 0) return true;

    const projectTerms: string[] = [];
    if (template.scope?.kind === 'projects') {
      for (const pid of template.scope.projectIds) {
        projectTerms.push(pid);
        const proj = projectMap.get(pid);
        if (proj) {
          projectTerms.push(proj.name, proj.rootPath);
        }
      }
    } else {
      projectTerms.push(t('settings.c.team.global'), 'global');
    }

    const memberTerms: string[] = [];
    for (const member of template.members) {
      memberTerms.push(
        member.name,
        member.role,
        TEAM_ROLE_LABELS[member.role] ?? '',
        member.brief ?? '',
        member.workspaceMode,
        TEAM_WORKSPACE_MODE_LABELS[member.workspaceMode] ?? '',
      );
      if (member.profileId) {
        memberTerms.push(member.profileId, `@${member.profileId}`);
        const prof = profileMap.get(member.profileId);
        if (prof) {
          memberTerms.push(prof.name, prof.slug, `@${prof.slug}`);
        }
      }
    }

    const haystack = [
      template.name,
      getTeamTemplateName(template),
      template.id,
      `@${template.id}`,
      ...projectTerms,
      ...memberTerms,
    ]
      .join(' ')
      .toLowerCase();

    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * 设置 → 团队。
 *
 * 管理团队模板并查看历史团队与用量。
 * 明确**不做**的事：不设金额、不设用量阈值——产品裁决「计价模糊易变，用量只记真实 token」。
 */
const TeamSettingsPane: React.FC<{
  providers: ProviderConfigPublic[];
  initialTemplates?: readonly TeamTemplate[];
  initialEditorOpen?: boolean;
  initialDraft?: TeamTemplateDraft;
  /** 历史团队跳转：打开该队的协调会话（由设置覆盖层提供，缺省不显示入口）。 */
  onOpenSession?: (sessionId: string) => void;
}> = ({
  providers,
  initialTemplates,
  initialEditorOpen = false,
  initialDraft,
  onOpenSession,
}) => {
  useI18n();
  const [templates, setTemplates] = useState<TeamTemplate[]>(() =>
    initialTemplates ? [...initialTemplates] : [],
  );
  const [profiles, setProfiles] = useState<SubagentProfile[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [loadingTemplates, setLoadingTemplates] = useState(!initialTemplates);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, dispatch] = useReducer(
    teamTemplateDraftReducer,
    initialDraft ?? newTeamTemplateDraft(),
  );
  const [editorOpen, setEditorOpen] = useState(initialEditorOpen);
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilterValue>(DEFAULT_SCOPE_FILTER);
  const [builtinExpanded, setBuiltinExpanded] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<TeamTemplate | null>(null);

  const [history, setHistory] = useState<Array<{ team: Team; status: TeamStatus }>>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyDisbandTarget, setHistoryDisbandTarget] = useState<Team | null>(null);
  const [historyBusyId, setHistoryBusyId] = useState<string | null>(null);

  const refreshTemplates = useCallback(
    async (withArchived: boolean): Promise<TeamTemplate[]> => {
      const bridge = getBridgeOrNull();
      if (!bridge?.collaborationCatalog && !bridge?.teamTemplateList) {
        setTemplateError(t('settings.c.team.thisVersionDoesNotSupportTeam'));
        setLoadingTemplates(false);
        return [];
      }
      setLoadingTemplates(true);
      setTemplateError(null);
      try {
        const catalog = bridge.collaborationCatalog ? await bridge.collaborationCatalog({ all: true }) : null;
        const list = catalog ? catalog.teams : await bridge.teamTemplateList!(withArchived);
        if (catalog) setProfiles(catalog.profiles);
        if (bridge.listProjects) setProjects(await bridge.listProjects());
        const allTeams = Array.isArray(list) ? list : [];
        setTemplates(filterTeamTemplatesForView(allTeams, withArchived));
        // 把读到的全量名单交回调用方：冲突恢复要拿最新修订号（哪怕刚好被归档）。
        return allTeams;
      } catch (err) {
        setTemplateError(err instanceof Error ? err.message : String(err));
        return [];
      } finally {
        setLoadingTemplates(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (initialTemplates) return;
    void refreshTemplates(includeArchived);
  }, [includeArchived, initialTemplates, refreshTemplates]);

  /**
   * 历史团队：**必须有 `teamList`**，否则整块不显示（verifier P1-d 修法）。
   *
   * 为什么不退回「扫最近 N 个主会话」：那条路会漏掉挂在已归档/更老会话上的团队，
   * 而界面看起来和全量一模一样——用户看到的是「历史团队」但里面不全，属于半真话。
   * 只靠一句脚注兜不住（看板若复用同一路径就会一起错）。所以宁可不显示，也不显示残缺。
   *
   * 口径：`includeArchived: true`——历史回溯本来就要看解散归档过的队。
   */
  useEffect(() => {
    let alive = true;
    const bridge = getBridgeOrNull();
    const listTeams = bridge?.teamList;
    const teamStatusOf = bridge?.teamStatus;
    if (!listTeams) {
      setHistoryError(t('settings.c.team.thisVersionDoesNotSupportTeam2'));
      setLoadingHistory(false);
      return () => {
        alive = false;
      };
    }

    void (async () => {
      try {
        const teams: Team[] = await listTeams({ includeArchived: true });

        if (!teamStatusOf) {
          // 没有状态快照就不硬凑一行（人数/token 都没有，列表只剩队名，等于骗人）。
          if (alive) setHistory([]);
          return;
        }
        const resolved = await Promise.all(
          teams.map(async (team) => {
            try {
              const status = await teamStatusOf(team.id);
              return status ? { team, status } : null;
            } catch {
              return null;
            }
          }),
        );
        if (!alive) return;
        setHistory(resolved.filter((row): row is { team: Team; status: TeamStatus } => row !== null));
      } catch (err) {
        if (alive) setHistoryError(err instanceof Error ? err.message : String(err));
      } finally {
        if (alive) setLoadingHistory(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const startCreate = () => {
    dispatch({ type: 'reset', draft: newTeamTemplateDraft() });
    setDraftError(null);
    setEditorOpen(true);
  };

  const startEdit = (template: TeamTemplate) => {
    const next = teamTemplateToDraft(template);
    dispatch({ type: 'reset', draft: template.builtin ? { ...next, id: undefined, name: t('settings.c.team.copy', { name: next.name }) } : next });
    setDraftError(null);
    setEditorOpen(true);
    setRenamingId(null);
  };

  const saveDraft = async () => {
    const message = validateTeamTemplateDraft(draft);
    if (message) {
      setDraftError(message);
      return;
    }
    const bridge = getBridgeOrNull();
    if (!bridge?.teamTemplateSave) {
      setDraftError(t('settings.c.team.thisVersionCannotSaveTemplates'));
      return;
    }
    setBusy(true);
    setDraftError(null);
    try {
      await bridge.teamTemplateSave(draftToSaveTeamTemplateInput(draft));
      setEditorOpen(false);
      dispatch({ type: 'reset', draft: newTeamTemplateDraft() });
      await refreshTemplates(includeArchived);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 版本冲突不是普通错误：重读最新名单，并把草稿的版本号对齐到最新版。
      // 只对齐版本、不覆盖用户正在编辑的字段——否则「草稿已保留」就成了空话。
      if (isTeamRevisionConflict(err)) {
        const latest = await refreshTemplates(includeArchived).catch(() => [] as TeamTemplate[]);
        const current = draft.id ? latest.find((item) => item.id === draft.id) : undefined;
        if (current?.archivedAt) {
          setDraftError(t('settings.c.team.teamWasArchivedInAnotherWindow', { name: current.name }));
          return;
        }
        if (current?.revision !== undefined) {
          dispatch({ type: 'revision', revision: current.revision });
        }
      }
      setDraftError(message);
    } finally {
      setBusy(false);
    }
  };

  const commitRename = async () => {
    if (!renamingId) return;
    const target = templates.find((t) => t.id === renamingId);
    const name = renameText.trim();
    if (!target || !name) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.teamTemplateSave) {
      setTemplateError(t('settings.c.team.thisVersionCannotSaveTemplates'));
      return;
    }
    setBusy(true);
    try {
      // 只换名字：成员、默认只读按原样带上，避免「改名把成员洗掉」；必须带修订号防覆盖。
      await bridge.teamTemplateSave({
        id: target.id,
        ...(target.revision !== undefined ? { expectedRevision: target.revision } : {}),
        name,
        members: target.members,
        defaultReadonly: target.defaultReadonly,
        scope: target.scope,
      });
      setRenamingId(null);
      await refreshTemplates(includeArchived);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 改名同样会撞版本：不重读列表的话，用户对着旧版本号反复点、反复失败。
      if (isTeamRevisionConflict(err)) {
        await refreshTemplates(includeArchived).catch(() => [] as TeamTemplate[]);
      }
      setTemplateError(message);
    } finally {
      setBusy(false);
    }
  };

  const setArchived = async (templateId: string, archived: boolean) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.teamTemplateArchive) {
      setTemplateError(t('settings.c.team.thisVersionCannotArchiveTemplates'));
      return;
    }
    setBusy(true);
    try {
      const input: ArchiveTeamTemplateInput = { templateId, archived };
      await bridge.teamTemplateArchive(input);
      if (draft.id === templateId) setEditorOpen(false);
      await refreshTemplates(includeArchived);
    } catch (err) {
      setTemplateError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const deleteTemplate = (template: TeamTemplate) => {
    setDeleteTarget(template);
  };

  const handleConfirmDeleteTemplate = async () => {
    if (!deleteTarget) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.teamTemplateDelete) {
      setTemplateError(t('settings.c.team.thisVersionCannotDeleteTeams'));
      setDeleteTarget(null);
      return;
    }
    setBusy(true);
    try {
      await bridge.teamTemplateDelete(deleteTarget.id);
      if (draft.id === deleteTarget.id) setEditorOpen(false);
      setDeleteTarget(null);
      await refreshTemplates(includeArchived);
    } catch (err) {
      setTemplateError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveRoster = async (teamId: string) => {
    const bridge = getBridgeOrNull();
    if (!bridge?.teamRosterDraft) { setHistoryError(t('settings.c.team.thisVersionCannotSaveTeams')); return; }
    try {
      const roster = await bridge.teamRosterDraft(teamId);
      dispatch({ type: 'reset', draft: { ...roster, defaultReadonly: roster.defaultReadonly ?? false } });
      setDraftError(null);
      setEditorOpen(true);
    } catch (err) { setHistoryError(err instanceof Error ? err.message : String(err)); }
  };

  const handleDisbandHistoryTeam = async () => {
    const target = historyDisbandTarget;
    if (!target) return;
    const bridge = getBridgeOrNull();
    if (!bridge?.teamDisband) {
      setHistoryError(t('settings.c.team.thisVersionDoesNotSupportTeam2'));
      return;
    }
    setHistoryBusyId(target.id);
    setHistoryError(null);
    try {
      const archived = await bridge.teamDisband({ teamId: target.id });
      setHistory((prev) => prev.map((row) => (
        row.team.id === target.id ? { ...row, team: archived } : row
      )));
      setHistoryDisbandTarget(null);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : String(err));
    } finally {
      setHistoryBusyId(null);
    }
  };

  const renderTemplateCard = (template: TeamTemplate) => (
    <TeamTemplateCard
      key={template.id}
      template={template}
      editing={editorOpen && draft.id === template.id}
      renaming={renamingId === template.id}
      renameText={renameText}
      busy={busy}
      onStartRename={() => {
        setRenamingId(template.id);
        setRenameText(template.name);
      }}
      onRenameText={setRenameText}
      onCommitRename={() => void commitRename()}
      onCancelRename={() => setRenamingId(null)}
      onEdit={() => startEdit(template)}
      onArchive={() => void setArchived(template.id, true)}
      onRestore={() => void setArchived(template.id, false)}
      onDelete={() => void deleteTemplate(template)}
    />
  );

  const visibleTemplates = useMemo(
    () =>
      filterTeamTemplates(templates, {
        query: searchQuery,
        scopeFilter,
        profiles,
        projects,
      }),
    [templates, searchQuery, scopeFilter, profiles, projects],
  );
  const customTemplates = visibleTemplates.filter((template) => !template.builtin);
  const builtinTemplates = visibleTemplates.filter((template) => template.builtin);
  const hasSearchOrFilter = searchQuery.trim().length > 0 || isScopeFilterActive(scopeFilter);
  const showBuiltinExpanded =
    builtinExpanded || (hasSearchOrFilter && builtinTemplates.length > 0);

  if (editorOpen) {
    return (
      <section className="space-y-4">
        <div className="flex items-center gap-2 min-h-[36px]">
          <Button
            size="md"
            variant="secondary"
            leftIcon={<ArrowLeft className="icon-16" aria-hidden="true" />}
            onClick={() => {
              setEditorOpen(false);
              setDraftError(null);
            }}
            className="min-h-[36px] shrink-0"
          >
            {t('settings.c.team.backToTeams')}
          </Button>
          <h2 className="m-0 flex-1 min-w-0 text-[length:var(--fs-lg)] font-semibold truncate">
            {draft.id ? t('settings.c.team.editTeamTemplate') : t('settings.c.team.newTeamTemplate')}
          </h2>
        </div>

        <TeamTemplateEditor
          draft={draft}
          error={draftError}
          busy={busy}
          providers={providers}
          profiles={profiles}
          projects={projects}
          dispatch={dispatch}
          onSave={() => void saveDraft()}
          onCancel={() => {
            setEditorOpen(false);
            setDraftError(null);
          }}
        />
      </section>
    );
  }

  return (
    <section className="space-y-6">
      <div>
        <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.c.team.teams')}</h2>
      </div>

      {templateError ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--status-danger)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {templateError}
        </div>
      ) : null}

      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className={SECTION_LABEL}>{t('settings.c.team.teamTemplates')}</div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="aria-pressed:bg-[var(--bg-active)]"
              leftIcon={<Archive className="icon-14" aria-hidden="true" />}
              aria-pressed={includeArchived}
              onClick={() => setIncludeArchived((v) => !v)}
            >
              {includeArchived ? t('settings.c.team.hideArchived') : t('settings.c.team.showArchived')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              leftIcon={<Plus className="icon-14" aria-hidden="true" />}
              onClick={startCreate}
            >
              {t('settings.c.team.newTemplate')}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 icon-14 text-[var(--text-muted)]"
              aria-hidden="true"
            />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('settings.c.team.searchNamesIdentifiersMembersDutiesProjects')}
              aria-label={t('settings.c.team.searchTeamTemplates')}
              className={`${FIELD_INPUT} pl-8 ${searchQuery ? 'pr-7' : ''}`}
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label={t('settings.c.team.clearTeamSearch')}
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="icon-14" aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <ScopeFilterDropdown
            value={scopeFilter}
            onChange={setScopeFilter}
            projects={projects}
            ariaLabel={t('settings.c.team.filterTeamsByAvailability')}
            testId="team-scope-filter"
          />
        </div>

        {loadingTemplates ? (
          <div className={ISLAND_CARD}>
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.c.team.loadingTemplates')}</div>
          </div>
        ) : customTemplates.length > 0 ? (
          <div className="space-y-2">{customTemplates.map(renderTemplateCard)}</div>
        ) : hasSearchOrFilter && builtinTemplates.length > 0 ? null : (
          <div className={ISLAND_CARD}>
            <div className="flex items-center gap-2 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
              <Users className="icon-16 text-[var(--text-muted)]" aria-hidden="true" />
              {hasSearchOrFilter ? t('settings.c.team.noMatchingTemplates') : t('settings.c.team.noCustomTemplatesYet')}
            </div>
          </div>
        )}

        {!loadingTemplates && builtinTemplates.length > 0 ? (
          <div className="pt-1 space-y-2">
            <button
              type="button"
              aria-expanded={showBuiltinExpanded}
              onClick={() => setBuiltinExpanded((prev) => !prev)}
              className="flex w-full items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-2 text-left text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              {showBuiltinExpanded ? (
                <ChevronDown className="icon-14" aria-hidden="true" />
              ) : (
                <ChevronRight className="icon-14" aria-hidden="true" />
              )}
              {t('settings.c.team.builtInPresetsCount', { count: builtinTemplates.length })}
            </button>
            {showBuiltinExpanded ? (
              <div className="space-y-2">{builtinTemplates.map(renderTemplateCard)}</div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="space-y-2.5">
        <div className={SECTION_LABEL}>{t('settings.c.team.teamHistoryAndUsage')}</div>
        <div className="space-y-2">
          {loadingHistory ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.c.team.loadingTeamHistory')}</div>
          ) : historyError ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{historyError}</div>
          ) : history.length === 0 ? (
            <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              {t('settings.c.team.noTeamsHaveBeenStartedYet')}
            </div>
          ) : (
            <div className="@container/team-history">
              {history.map(({ team, status }) => (
                <div
                  key={team.id}
                  className="grid min-w-0 grid-cols-1 items-center gap-2 border-b border-[var(--border-hairline)] px-1 py-2.5 last:border-b-0 @min-[44rem]/team-history:grid-cols-[minmax(0,1fr)_26rem_7rem]"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 break-words text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                        {team.title}
                      </span>
                      {team.teamReadonly ? <span className={PLANNED_TAG}>{t('settings.c.team.readOnly')}</span> : null}
                      <span className={PLANNED_TAG}>
                        {team.archivedAt ? t('settings.c.team.archived') : t('settings.c.team.running')}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)] tabular-nums">
                      {status.members.filter((m) => m.state !== 'killed').length} {' '}{t('settings.c.team.people')}{' '}
                      {formatRelativeTime(team.createdAt)}{t('settings.c.team.started')}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 @min-[44rem]/team-history:grid @min-[44rem]/team-history:grid-cols-[9.5rem_7rem_minmax(0,1fr)]">
                    {onOpenSession ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        leftIcon={<ExternalLink className="icon-14" aria-hidden="true" />}
                        onClick={() => onOpenSession(team.coordinatorSessionId)}
                      >
                        {t('settings.c.team.openTeamSession')}
                      </Button>
                    ) : null}
                    <Button size="sm" variant="slate" className="col-start-2 justify-self-start" onClick={() => void saveRoster(team.id)}>{t('settings.c.team.saveAsTeam')}</Button>
                    {!team.archivedAt ? (
                      <Button
                        size="sm"
                        variant="ghost-danger"
                        className="col-start-3 justify-self-start"
                        disabled={historyBusyId === team.id}
                        loading={historyBusyId === team.id}
                        onClick={() => setHistoryDisbandTarget(team)}
                      >
                        {t('settings.c.team.disbandAndArchive')}
                      </Button>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)] @min-[44rem]/team-history:justify-end">
                    <Gauge className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                    <span className="font-[family-name:var(--font-mono)] tabular-nums">
                      {formatCompactCount(teamTokenTotal(status))}
                    </span>
                    <span className="text-[var(--text-muted)]">token</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <ModalDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleteTarget(null);
        }}
        title={deleteTarget ? t('settings.c.team.deleteTeam', { name: deleteTarget.name }) : t('settings.c.team.deleteTeam2')}
        description={t('settings.c.team.thisPermanentlyRemovesTheSavedTeam')}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)} disabled={busy}>
              {t('settings.c.team.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={busy}
              onClick={() => void handleConfirmDeleteTemplate()}
            >
              {t('settings.c.team.confirmDeletion')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('settings.c.team.members2')}{deleteTarget ? summarizeTemplateMembers(deleteTarget.members) : ''}
        </div>
      </ModalDialog>

      <ModalDialog
        open={historyDisbandTarget !== null}
        onOpenChange={(open) => {
          if (!open && historyBusyId === null) setHistoryDisbandTarget(null);
        }}
        title={historyDisbandTarget
          ? t('settings.c.team.historyDisbandTitle', { name: historyDisbandTarget.title })
          : t('settings.c.team.disbandAndArchive')}
        description={t('settings.c.team.historyDisbandDescription')}
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={historyBusyId !== null}
              onClick={() => setHistoryDisbandTarget(null)}
            >
              {t('settings.c.team.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={historyBusyId !== null}
              onClick={() => void handleDisbandHistoryTeam()}
            >
              {t('settings.c.team.historyDisbandConfirm')}
            </Button>
          </>
        }
      >
        <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {historyDisbandTarget?.title ?? ''}
        </div>
      </ModalDialog>
    </section>
  );
};

export { TeamSettingsPane };
