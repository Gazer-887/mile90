import { useI18n } from '@renderer/i18n';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, Handshake, RefreshCw, UserRound, UsersRound, Workflow, X } from 'lucide-react';
import { Tabs } from 'radix-ui';
import type {
  CollaborationCatalog,
  CollaborationComposerOptions,
  CollaborationModelChoice,
  CollaborationSelection,
  ProviderConfigPublic,
  SubagentProfile,
  TeamTemplateMember,
} from '@shared/contracts';
import { createAutomaticTeamSelection } from '@renderer/services/auto-team';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { isLocalEndpoint } from '@renderer/components/settings/ProviderDraft';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';

const field = 'min-h-8 w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[var(--text-primary)]';
const hint = 'text-[length:var(--fs-xs)] text-[var(--text-secondary)]';
const teamRow = 'w-full justify-start text-left [&>span]:min-w-0 [&>span]:flex-1';
const EMPTY_CATALOG: CollaborationCatalog = { profiles: [], teams: [] };
const TEAM_TITLE_LIMIT = 200;
const TEAM_MEMBER_LIMIT = 64;
const CATALOG_TIMEOUT_MS = 10_000;
const TEAM_TABS = [
  { id: 'saved', labelKey: 'chat.collaborationSaved', icon: UsersRound },
  { id: 'manual', labelKey: 'chat.collaborationManual', icon: UserRound },
  { id: 'recommended', labelKey: 'chat.collaborationRecommended', icon: Handshake },
] as const;

type PickerKind = 'subagent' | 'team' | null;
type TeamTab = (typeof TEAM_TABS)[number]['id'];
type PickerChoice = { mode: 'auto' | 'manual' } | { mode: 'template' | 'subagent'; id: string };
type PickerDraft = {
  choice: PickerChoice;
  title: string | null;
  memberIds: string[];
  modelKey: string;
  tab: TeamTab | null;
  tag: string | null;
};
type CatalogState =
  | { status: 'loading' }
  | { status: 'ready'; catalog: CollaborationCatalog }
  | { status: 'error'; messageKey: 'chat.collaborationCatalogFailed' | 'chat.collaborationCatalogTimeout' };

function modelChoiceKey(model?: CollaborationModelChoice) {
  if (!model) return '';
  return 'preference' in model ? model.preference : JSON.stringify([model.providerId, model.modelId]);
}

function restorePickerDraft(kind: PickerKind, selection: CollaborationSelection | null): PickerDraft {
  const draft: PickerDraft = {
    choice: { mode: 'auto' }, title: null, memberIds: [], modelKey: '', tab: null, tag: null,
  };
  if (kind === 'subagent') {
    draft.choice = { mode: 'subagent', id: selection?.kind === 'subagent' ? selection.profileId ?? '' : '' };
  }
  if (kind === 'team' && selection?.kind === 'team' && selection.mode !== 'auto') {
    if (selection.templateId) {
      draft.choice = { mode: 'template', id: selection.templateId };
    } else {
      draft.choice = { mode: 'manual' };
      draft.title = selection.title || null;
      draft.memberIds = (selection.members ?? []).map((member) => member.profileId ?? '');
    }
  }
  if (selection?.kind === kind) draft.modelKey = modelChoiceKey(selection.model);
  return draft;
}

export function buildPickerModelOptions(providers: readonly ProviderConfigPublic[]): Array<{
  key: string;
  provider: ProviderConfigPublic;
  modelId: string;
}> {
  const rows: Array<{ key: string; provider: ProviderConfigPublic; modelId: string }> = [];
  for (const provider of providers) {
    if (!provider.hasApiKey && !isLocalEndpoint(provider.baseUrl)) continue;
    const seen = new Set<string>();
    for (const candidate of [provider.defaultModelId, ...(provider.models ?? [])]) {
      const modelId = typeof candidate === 'string' ? candidate.trim() : '';
      if (!modelId || seen.has(modelId)) continue;
      seen.add(modelId);
      rows.push({
        key: JSON.stringify([provider.id, modelId]),
        provider,
        modelId,
      });
    }
  }
  return rows;
}

export function buildTempRosterMembers(
  profiles: readonly SubagentProfile[],
  selectedIds: readonly string[],
): TeamTemplateMember[] {
  return profiles
    .filter((profile) => selectedIds.includes(profile.assetId ?? profile.slug))
    .map((profile) => ({
      name: profile.name.trim().replace(/[\s@#]+/g, '-'),
      role: profile.enableWrite ? 'executor' : 'verifier',
      profileId: profile.assetId ?? profile.slug,
      duty: profile.description,
      modelId: profile.modelId ?? null,
      providerId: profile.providerId ?? null,
      enableWrite: profile.enableWrite,
      enableMcp: profile.enableMcp,
      enableSubagent: false,
      workspaceMode: profile.workspaceMode,
      brief: null,
    }));
}

export const CollaborationPicker: React.FC<{
  kind: PickerKind;
  collaboration: CollaborationComposerOptions;
  providers: ProviderConfigPublic[];
  currentProviderId: string | null;
  currentModelId: string | null;
  onClose: () => void;
}> = ({ kind, collaboration, providers, currentProviderId, currentModelId, onClose }) => {
  const { locale, t } = useI18n();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const automaticHintId = useId();
  const { projectId, selection, onSelect } = collaboration;
  const [context, setContext] = useState({ kind, projectId });
  const [draft, setDraft] = useState(() => restorePickerDraft(kind, selection));
  const [catalogState, setCatalogState] = useState<CatalogState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // 在新抽屉或新项目首帧还原草稿，只在打开时读取外部选择。
  if (context.kind !== kind || context.projectId !== projectId) {
    setContext({ kind, projectId });
    setDraft(restorePickerDraft(kind, selection));
    setCatalogState({ status: 'loading' });
  }

  useEffect(() => {
    if (!kind) return;
    const load = getBridgeOrNull()?.collaborationCatalog;
    if (!load) {
      setCatalogState({ status: 'error', messageKey: 'chat.collaborationCatalogFailed' });
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      active = false;
      setCatalogState({ status: 'error', messageKey: 'chat.collaborationCatalogTimeout' });
    }, CATALOG_TIMEOUT_MS);
    void (async () => {
      try {
        const catalog = await load({ projectId });
        if (active) setCatalogState({ status: 'ready', catalog });
      } catch {
        if (active) setCatalogState({ status: 'error', messageKey: 'chat.collaborationCatalogFailed' });
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [kind, projectId, attempt]);

  const catalog = catalogState.status === 'ready' ? catalogState.catalog : EMPTY_CATALOG;
  const modelOptions = useMemo(() => buildPickerModelOptions(providers), [providers]);
  const availableTags = useMemo(() => {
    const tags = catalog.profiles.flatMap((profile) => (profile.tags ?? []).map((tag) => tag.trim()));
    return [...new Set(tags.filter(Boolean))];
  }, [catalog.profiles]);
  const filteredProfiles = draft.tag
    ? catalog.profiles.filter((profile) => (profile.tags ?? []).some((tag) => tag.trim() === draft.tag))
    : catalog.profiles;
  const teams = catalog.teams.filter((team) => !team.archivedAt);
  const choiceId = 'id' in draft.choice ? draft.choice.id : '';
  const chosenTeam = teams.find((team) => team.id === choiceId);
  const chosenProfile = catalog.profiles.find((profile) => (profile.assetId ?? profile.slug) === choiceId);
  const templateTab = chosenTeam?.builtin ? 'recommended' : 'saved';
  const tab = draft.tab ?? (draft.choice.mode === 'manual' ? 'manual' : templateTab);
  const autoSelected = kind === 'team' && draft.choice.mode === 'auto';

  const currentModel = currentModelId && currentProviderId
    ? { providerId: currentProviderId, modelId: currentModelId }
    : undefined;
  const currentModelKey = modelChoiceKey(currentModel);
  const chosenModel = modelOptions.find((item) => item.key === draft.modelKey);
  let model: CollaborationModelChoice | undefined;
  if (draft.modelKey === 'fast-affordable') model = { preference: 'fast-affordable' };
  else if (draft.modelKey === currentModelKey) model = currentModel;
  else if (chosenModel) model = { providerId: chosenModel.provider.id, modelId: chosenModel.modelId };
  const unavailableModel = Boolean(draft.modelKey) && !model;

  const title = (draft.title ?? t('chat.collaborationDefaultTeam')).trim();
  const titleError = !title ? t('chat.collaborationTitleRequired') : title.length > TEAM_TITLE_LIMIT ? t('chat.collaborationTitleTooLong', { limit: TEAM_TITLE_LIMIT }) : null;
  const selectedMembers = buildTempRosterMembers(catalog.profiles, draft.memberIds);
  const availableMemberIds = new Set(selectedMembers.map((member) => member.profileId));
  const unavailableMembers = draft.memberIds.some((id) => !availableMemberIds.has(id));
  const memberLimitReached = selectedMembers.length >= TEAM_MEMBER_LIMIT;
  const memberNames = selectedMembers.map((member) => member.name);
  const invalidMemberName = memberNames.some((name) => !name || name.length > 64);
  const duplicateMemberName = new Set(memberNames).size !== memberNames.length;
  const catalogReady = catalogState.status === 'ready';
  const unavailableChoice = catalogReady && Boolean(choiceId) && !(kind === 'team' ? chosenTeam : chosenProfile);
  const canApplyAdvanced = catalogReady && !unavailableChoice && (
    kind === 'subagent' ||
    (draft.choice.mode === 'template' && Boolean(chosenTeam) && tab === templateTab) ||
    (draft.choice.mode === 'manual' && tab === 'manual' && !titleError && !unavailableMembers &&
      !invalidMemberName && !duplicateMemberName && selectedMembers.length > 0 && selectedMembers.length <= TEAM_MEMBER_LIMIT)
  );
  const canApply = kind !== null && !unavailableModel && (autoSelected || canApplyAdvanced);

  const updateDraft = (patch: Partial<PickerDraft>) => setDraft((previous) => ({ ...previous, ...patch }));
  const selectAndClose = (next: CollaborationSelection) => {
    onSelect(next);
    onClose();
  };
  const applyAutomatic = () => {
    if (!unavailableModel) selectAndClose(createAutomaticTeamSelection(model));
  };
  const apply = () => {
    if (!canApply) return;
    const modelOverride = model ? { model } : {};
    if (autoSelected) applyAutomatic();
    else if (kind === 'subagent') selectAndClose({ kind: 'subagent', ...(choiceId ? { profileId: choiceId } : {}), ...modelOverride });
    else if (chosenTeam && draft.choice.mode === 'template') {
      selectAndClose({ kind: 'team', title: chosenTeam.name, templateId: chosenTeam.id, ...modelOverride });
    } else {
      selectAndClose({ kind: 'team', title, members: selectedMembers, ...modelOverride });
    }
  };

  const catalogNotice = catalogState.status === 'loading' ? (
    <div role="status" className={`space-y-2 ${hint}`}>
      <p>{t('chat.collaborationLoading')}</p>
      <div aria-hidden="true" className="h-8 rounded-[var(--radius-control)] bg-[var(--bg-subtle)]" />
    </div>
  ) : catalogState.status === 'error' ? (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className={hint}>{t(catalogState.messageKey)}</p>
      <Button size="sm" leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />} onClick={(event) => {
        event.currentTarget.closest<HTMLElement>('[role="tabpanel"], [role="dialog"]')?.focus();
        setCatalogState({ status: 'loading' });
        setAttempt((previous) => previous + 1);
      }}>{t('chat.collaborationRetry')}</Button>
    </div>
  ) : null;

  const tagFilters = availableTags.length > 0 ? (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('chat.collaborationFilterByTag')}>
      <Button size="sm" variant={draft.tag === null ? 'secondary' : 'ghost'} aria-pressed={draft.tag === null}
        onClick={() => updateDraft({ tag: null })}>{t('chat.collaborationAll')}</Button>
      {availableTags.map((tag) => (
        <Button key={tag} size="sm" variant={draft.tag === tag ? 'secondary' : 'ghost'} aria-pressed={draft.tag === tag}
          className="min-w-0 max-w-full [overflow-wrap:anywhere] [&>span]:min-w-0"
          onClick={() => updateDraft({ tag: draft.tag === tag ? null : tag })}>{tag}</Button>
      ))}
    </div>
  ) : null;

  const manualRoster = (
    <>
      <label className="block space-y-1">
        {t('chat.collaborationTeamName')}
        <input className={field} value={draft.title ?? t('chat.collaborationDefaultTeam')} maxLength={TEAM_TITLE_LIMIT} required aria-invalid={Boolean(titleError)}
          onChange={(event) => updateDraft({ title: event.target.value, choice: { mode: 'manual' } })} />
      </label>
      {titleError ? <p role="status" className={hint}>{titleError}</p> : null}
      {unavailableMembers ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className={hint}>{t('chat.collaborationMembersRemoved')}</p>
          <Button size="sm" leftIcon={<X className="icon-14" aria-hidden="true" />} onClick={(event) => {
            event.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus();
            updateDraft({ memberIds: draft.memberIds.filter((id) => availableMemberIds.has(id)) });
          }}>{t('chat.collaborationRemoveUnavailable')}</Button>
        </div>
      ) : null}
      {tagFilters}
      <fieldset className="min-w-0 space-y-1">
        <legend className={hint}>{t('chat.collaborationChooseMembers')}</legend>
        {draft.choice.mode === 'manual' && selectedMembers.length === 0 && !unavailableMembers && filteredProfiles.length > 0 ? (
          <p role="status" className={hint}>{t('chat.collaborationMemberRequired')}</p>
        ) : null}
        {memberLimitReached ? <p role="status" className={hint}>{t('chat.collaborationMemberLimit', { limit: TEAM_MEMBER_LIMIT })}</p> : null}
        {invalidMemberName || duplicateMemberName ? (
          <p role="status" className={hint}>{t('chat.collaborationMemberNamesInvalid')}</p>
        ) : null}
        {filteredProfiles.length === 0 ? (
          <p className={hint}>{draft.tag ? t('chat.collaborationNoTagMembers') : t('chat.collaborationNoMembers')}</p>
        ) : filteredProfiles.map((profile) => {
          const id = profile.assetId ?? profile.slug;
          const checked = draft.memberIds.includes(id);
          return (
            <label key={id} className="flex min-w-0 min-h-8 cursor-pointer items-start gap-2 rounded-[var(--radius-control)] px-2 py-1.5 hover:bg-[var(--bg-hover)]">
              <input type="checkbox" checked={checked} disabled={!checked && memberLimitReached} aria-label={profile.name}
                className="mt-1 shrink-0 accent-[var(--accent)]"
                onChange={(event) => {
                  const nextChecked = event.target.checked;
                  setDraft((previous) => ({
                    ...previous,
                    choice: { mode: 'manual' },
                    memberIds: nextChecked ? [...previous.memberIds, id] : previous.memberIds.filter((item) => item !== id),
                  }));
                }} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium" title={profile.name}>{profile.name}</span>
                {profile.description ? <span className={`block truncate ${hint}`} title={profile.description}>{profile.description}</span> : null}
              </span>
            </label>
          );
        })}
      </fieldset>
    </>
  );

  const visibleTeams = teams.filter((team) => Boolean(team.builtin) === (tab === 'recommended'));
  const templateRows = visibleTeams.length > 0 ? visibleTeams.map((team) => {
    const selected = draft.choice.mode === 'template' && team.id === choiceId;
    const names = new Intl.ListFormat(locale, { type: 'unit' }).format(team.members.map((member) => member.name));
    return (
      <Button key={team.id} className={`${teamRow}${selected ? ' border-[var(--focus-ring)]' : ''}`}
        aria-pressed={selected} aria-label={team.name}
        leftIcon={<UsersRound className="icon-16 shrink-0" aria-hidden="true" />}
        rightIcon={selected ? <Check className="icon-16 shrink-0" aria-hidden="true" /> : undefined}
        onClick={() => updateDraft({ choice: { mode: 'template', id: team.id } })}>
        <span className="block truncate" title={team.name}>{team.name}</span>
        {names ? <span className={`block truncate font-normal ${hint}`} title={names}>{names}</span> : null}
      </Button>
    );
  }) : <p className={hint}>{tab === 'recommended' ? t('chat.collaborationNoRecommended') : t('chat.collaborationNoSaved')}</p>;

  return (
    <>
      <span hidden ref={anchorRef} />
      <ModalDialog open={kind !== null} onOpenChange={(open) => { if (!open) onClose(); }}
        variant="light"
        getReturnFocus={() => anchorRef.current?.parentElement?.querySelector<HTMLButtonElement>(
          '[data-composer-add-capabilities]:not([disabled])',
        ) ?? anchorRef.current?.closest('[data-composer-input]')?.querySelector<HTMLElement>(
          '[contenteditable="true"]',
        ) ?? null}
        title={kind === 'team' ? t('chat.collaborationChooseTeam') : t('chat.collaborationChooseAgent')}
        footer={<>
          <Button variant="ghost" onClick={onClose}>{t('chat.collaborationCancel')}</Button>
          <Button variant="primary" leftIcon={<Check className="icon-16" aria-hidden="true" />}
            onClick={apply} disabled={!canApply}>{t('chat.collaborationConfirm')}</Button>
        </>}>
        <div className="min-w-0 max-w-full space-y-3 text-[length:var(--fs-sm)]">
          {kind === 'team' ? (
            <Button size="lg" className={`${teamRow} items-start${autoSelected ? ' border-[var(--focus-ring)]' : ''}`}
              aria-label={t('chat.collaborationAutomaticOption', { name: t('chat.collaborationAutomaticTitle') })} aria-describedby={automaticHintId} aria-pressed={autoSelected}
              disabled={unavailableModel} onClick={applyAutomatic}
              leftIcon={<Workflow className="icon-18 mt-0.5 shrink-0" aria-hidden="true" />}
              rightIcon={autoSelected ? <Check className="icon-16 mt-0.5 shrink-0" aria-hidden="true" /> : <ArrowRight className="icon-16 mt-0.5 shrink-0" aria-hidden="true" />}>
              <span className="block">{t('chat.collaborationAutomaticOption', { name: t('chat.collaborationAutomaticTitle') })}</span>
              <span id={automaticHintId} className={`mt-0.5 block font-normal ${hint}`}>
                {t('chat.collaborationAutomaticHint')}
              </span>
            </Button>
          ) : null}
          <label className="block space-y-1">
            {t('chat.collaborationModel')}
            <SelectMenu ariaLabel={t('chat.collaborationModelLabel')} value={draft.modelKey}
              onValueChange={(next) => updateDraft({ modelKey: next })}
              options={[
                { value: '', label: t('chat.collaborationModelInherit') },
                ...(currentModel ? [{ value: currentModelKey, label: t('chat.collaborationCurrentModel', { model: currentModel.modelId }) }] : []),
                ...(draft.modelKey === 'fast-affordable' ? [{ value: 'fast-affordable', label: t('chat.collaborationFastAffordable') }] : []),
                ...(unavailableModel ? [{ value: draft.modelKey, label: t('chat.collaborationModelUnavailable'), disabled: true }] : []),
                ...modelOptions.filter((item) => item.key !== currentModelKey).map((item) => (
                  { value: item.key, label: `${item.provider.name} · ${item.modelId}` }
                )),
              ]} />
          </label>
          {unavailableModel ? <p role="status" className={hint}>{t('chat.collaborationChooseAnotherModel')}</p> : null}
          {unavailableChoice ? <p role="status" className={hint}>{t('chat.collaborationChooseAgain')}</p> : null}
          {kind === 'team' ? (
            <Tabs.Root value={tab} onValueChange={(value) => updateDraft({ tab: value as TeamTab })} activationMode="manual">
              <Tabs.List aria-label={t('chat.collaborationAdvanced')} className="relative isolate flex flex-wrap gap-1 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1">
                <SlidingIndicator className="forced-colors:hidden" />
                {TEAM_TABS.map(({ id, labelKey, icon: Icon }) => (
                  <Tabs.Trigger key={id} value={id} data-sliding-active={id === tab ? 'true' : undefined}
                    className="relative z-10 flex min-h-8 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)] [flex-basis:max-content] hover:text-[var(--text-primary)] data-[state=active]:font-medium data-[state=active]:text-[var(--text-primary)] forced-colors:data-[state=active]:[outline:1px_solid_Highlight]">
                    <Icon className="icon-14 shrink-0" aria-hidden="true" />
                    <span className="min-w-0">{t(labelKey)}</span>
                  </Tabs.Trigger>
                ))}
              </Tabs.List>
              {TEAM_TABS.map(({ id }) => (
                <Tabs.Content key={id} value={id} className="mt-2 min-w-0 space-y-2">
                  {id === tab ? catalogNotice ?? (id === 'manual' ? manualRoster : templateRows) : null}
                </Tabs.Content>
              ))}
            </Tabs.Root>
          ) : catalogNotice ?? (
            <>
              {tagFilters}
              <label className="block space-y-1">
                {t('chat.collaborationSpecialist')}
                <SelectMenu ariaLabel={t('chat.collaborationChooseSpecialist')} value={choiceId}
                  onValueChange={(next) => updateDraft({ choice: { mode: 'subagent', id: next } })}
                  options={[
                    { value: '', label: t('chat.collaborationTemporaryAgent') },
                    ...(unavailableChoice ? [{ value: choiceId, label: t('chat.collaborationAgentUnavailable'), disabled: true }] : []),
                    ...(chosenProfile && !filteredProfiles.includes(chosenProfile)
                      ? [{ value: choiceId, label: chosenProfile.name }] : []),
                    ...filteredProfiles.map((profile) => (
                      { value: profile.assetId ?? profile.slug, label: profile.name }
                    )),
                  ]} />
              </label>
            </>
          )}
        </div>
      </ModalDialog>
    </>
  );
};
