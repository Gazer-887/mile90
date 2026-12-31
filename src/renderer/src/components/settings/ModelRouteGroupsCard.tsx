import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import type { ModelRouteGroup, ModelRouteMember, ModelRouteMemberStatus, ProviderConfigPublic } from '@shared/contracts';
import { loadReference } from '@shared/model-config/reference';
import type { ModelReference } from '@shared/model-config/types';
import type { ModelMetadata } from '@renderer/types/bridge';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { resolveSupportedEfforts } from '@renderer/services/model-efforts';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { buildMemberModelRows } from './ProviderDraft';
import { FIELD_INPUT, ISLAND_CARD, SECTION_LABEL } from './utils/settings-prefs';

export function routeHealthDisplay(status: ModelRouteMemberStatus | undefined, now: number, t: typeof translateSetting) {
  const remaining = Math.max(0, (status?.cooldownUntil ?? now) - now);
  const state = status?.state ?? (remaining ? 'cooling' : 'ready');
  const cooling = state === 'cooling' && remaining > 0;
  const probing = state === 'probing';
  const text = cooling ? t('settings.b.modelRouteGroupsCard.coolingDownS', { p1: Math.ceil(remaining / 1000) })
    : probing ? t('settings.b.modelRouteGroupsCard.memberProbing')
      : state !== 'ready' ? t('settings.b.modelRouteGroupsCard.memberHalfOpen') : null;
  return {
    text, probing, cooling, reason: text ? status?.lastFailureReason ?? undefined : undefined,
    dot: cooling || probing ? 'bg-[var(--status-warning)]' : text ? 'bg-[var(--text-secondary)]' : 'bg-[var(--status-success)]',
  };
}

type Draft = Omit<ModelRouteGroup, 'cooldownSec'> & { cooldownSec: string; isNew: boolean };
type Choice = { member: ModelRouteMember; label: string; levels: string[] };
const MAX_MEMBERS = 8;
const memberKey = ({ providerId, modelId }: ModelRouteMember) => JSON.stringify([providerId, modelId]);
const NOTE = 'text-[length:var(--fs-xs)] text-[var(--text-secondary)]';
const ALERT = 'text-[length:var(--fs-xs)] text-[var(--status-danger)]';
const EFFORT_NAMES: Record<string, string> = {
  get none() { return translateSetting('settings.b.modelRouteGroupsCard.noReasoning'); }, get disabled() { return translateSetting('settings.b.modelRouteGroupsCard.noReasoning'); }, get off() { return translateSetting('settings.b.modelRouteGroupsCard.off'); }, get minimal() { return translateSetting('settings.b.modelRouteGroupsCard.minimal'); }, get low() { return translateSetting('settings.b.modelRouteGroupsCard.low'); },
  get medium() { return translateSetting('settings.b.modelRouteGroupsCard.medium'); }, get high() { return translateSetting('settings.b.modelRouteGroupsCard.high'); }, get xhigh() { return translateSetting('settings.b.modelRouteGroupsCard.veryHigh'); }, get max() { return translateSetting('settings.b.modelRouteGroupsCard.maximum'); }, get auto() { return translateSetting('settings.b.modelRouteGroupsCard.auto'); }, get enabled() { return translateSetting('settings.b.modelRouteGroupsCard.on'); },
};

function RouteCooldown({ group, label }: { group: ModelRouteGroup; label: (member: ModelRouteMember) => string }) {
  const { t } = useI18n();
  const groupId = group.id;
  const [status, setStatus] = useState<ModelRouteMemberStatus[] | null>();
  const [now, setNow] = useState(Date.now);
  const [visible, setVisible] = useState(true);
  const [pendingAction, setPendingAction] = useState<'read' | 'reset' | null>(null);
  const [resetFailed, setResetFailed] = useState(false);
  const request = useRef<{ reset: boolean } | null>(null);

  const refresh = React.useCallback(async (reset = false, background = false) => {
    if (request.current && (!reset || request.current.reset)) return;
    const current = { reset };
    request.current = current;
    if (!background) {
      setPendingAction(reset ? 'reset' : 'read');
      setResetFailed(false);
    }
    let next: ModelRouteMemberStatus[] | null = null;
    try {
      next = await getBridgeOrNull()?.getModelRouteStatus?.({ groupId, reset }) ?? null;
    } catch {
      // 显示读取失败，用户可手动刷新。
    }
    if (request.current !== current) return;
    request.current = null;
    setNow(Date.now());
    if (background) {
      if (next !== null) setStatus(next);
      return;
    }
    setStatus(next);
    setResetFailed(reset && next === null);
    setPendingAction(null);
  }, [groupId]);

  useEffect(() => {
    let active = true;
    // 等挂载稳定后再读取，避免开发模式重放副作用时重复请求。
    queueMicrotask(() => { if (active) void refresh(); });
    const syncClock = () => {
      const nextVisible = !document.hidden;
      if (nextVisible) setNow(Date.now());
      setVisible(nextVisible);
    };
    syncClock();
    document.addEventListener('visibilitychange', syncClock);
    window.addEventListener('focus', syncClock);
    return () => {
      active = false;
      request.current = null;
      document.removeEventListener('visibilitychange', syncClock);
      window.removeEventListener('focus', syncClock);
    };
  }, [refresh]);

  const rows = group.members.map((member) => {
    const key = memberKey(member);
    const item = status?.find((row) => memberKey(row) === key);
    return { key, member, item, ...routeHealthDisplay(item, now, t) };
  });
  const cooling = rows.some(row => row.cooling);
  const probing = rows.some(row => row.probing);
  useEffect(() => {
    if (!visible || (!cooling && !probing)) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (probing) void refresh(false, true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [visible, cooling, probing, refresh]);

  return (
    <div className="space-y-1.5">
      <ol aria-label={t('settings.b.modelRouteGroupsCard.memberPriority')} className={`${NOTE} space-y-1`}>
        {rows.map(({ key, member, item, dot, text, reason }, index) => {
          const name = label(member);
          return (
            <li key={key} className="flex flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 truncate" title={name}>{index + 1}. {name}</span>
              {item && <span title={reason} className="inline-flex shrink-0 items-center gap-1 tabular-nums">
                <span aria-hidden="true" className={['h-1.5 w-1.5 rounded-full', dot].join(' ')} />
                {text ?? t('settings.b.modelRouteGroupsCard.ready')}
              </span>}
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Button size="sm" variant="ghost" disabled={status === undefined || pendingAction === 'reset'}
          loading={pendingAction === 'read' && status !== undefined} onClick={() => void refresh()}>
          {t('settings.b.modelRouteGroupsCard.refreshCooldownStatus')}
        </Button>
        <Button size="sm" variant="ghost" loading={pendingAction === 'reset'} onClick={() => void refresh(true)}>
          {t('settings.b.modelRouteGroupsCard.resetCooldown')}
        </Button>
        {status === undefined && pendingAction !== 'reset' && <span className={NOTE}>{t('settings.b.modelRouteGroupsCard.readingCooldownStatus')}</span>}
        {status === null && pendingAction === null && !resetFailed && <span role="status" className={NOTE}>{t('settings.b.modelRouteGroupsCard.cooldownStatusUnavailableTryRefreshing')}</span>}
        {resetFailed && <span role="alert" className={ALERT}>{t('settings.b.modelRouteGroupsCard.couldNotResetCooldownTryAgain')}</span>}
      </div>
    </div>
  );
}

export function ModelRouteGroupsCard({ groups, providers, modelMetadata, onSave }: {
  groups: ModelRouteGroup[];
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  onSave: (groups: ModelRouteGroup[]) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const formId = useId();
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [candidate, setCandidate] = useState('');
  const [deleting, setDeleting] = useState<ModelRouteGroup | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reference, setReference] = useState<ModelReference | null>(null);

  useEffect(() => {
    let active = true;
    void loadReference().then((value) => { if (active) setReference(value); }, () => {});
    return () => { active = false; };
  }, []);

  const choices = useMemo(() => {
    const available = new Map<string, Choice>();
    for (const provider of providers) {
      for (const { modelId, meta } of buildMemberModelRows(provider, modelMetadata)) {
        if (!modelId.trim() || modelId.length > 128 || provider.id.length > 64) continue;
        const member = { providerId: provider.id, modelId };
        const levels = meta?.supportsReasoning === false ? [] : (
          provider.modelOptions?.[modelId]?.overrides.reasoningLevels ?? meta?.reasoningEfforts
          ?? resolveSupportedEfforts({ provider, modelId, meta, reference }) ?? []
        );
        available.set(memberKey(member), {
          member, label: `${meta?.displayName || modelId} · ${provider.name}`,
          levels: [...new Set(levels.map((level) => level.trim()).filter((level) => level && level.length <= 64))],
        });
      }
    }
    return available;
  }, [providers, modelMetadata, reference]);
  const label = (member: ModelRouteMember) => choices.get(memberKey(member))?.label ?? t('settings.b.modelRouteGroupsCard.unavailable', { p1: member.modelId });
  const remaining = Array.from(choices).filter(([key]) => !draft?.members.some((member) => memberKey(member) === key));
  const selected = remaining.find(([key]) => key === candidate)?.[1];

  function edit(button: HTMLButtonElement, group?: ModelRouteGroup) {
    trigger.current = button;
    setError('');
    setCandidate('');
    setDraft(group ? { ...group, cooldownSec: String(group.cooldownSec), isNew: false } : {
      id: crypto.randomUUID(), name: '', members: [], cooldownSec: '180', strategy: 'priority-fallback', isNew: true,
    });
  }

  function close() {
    setDraft(null);
    setDeleting(null);
  }

  async function persist(next: ModelRouteGroup[]) {
    if (saving) return;
    setSaving(true);
    setError('');
    let saved = false;
    try {
      saved = await onSave(next);
    } catch {
      // 保存中断时保留草稿和确认框。
    }
    setSaving(false);
    if (saved) close();
    else setError(deleting ? t('settings.b.modelRouteGroupsCard.couldNotDeleteTryAgain') : t('settings.b.modelRouteGroupsCard.couldNotSaveTryAgain'));
  }

  function saveDraft(event: React.FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    const { isNew, ...fields } = draft;
    const name = fields.name.trim();
    const cooldownSec = Number(fields.cooldownSec);
    if (!name) return setError(t('settings.b.modelRouteGroupsCard.enterARoutingGroupName'));
    if (!Number.isInteger(cooldownSec) || cooldownSec < 15 || cooldownSec > 3600) {
      return setError(t('settings.b.modelRouteGroupsCard.enterAWholeNumberFrom15To'));
    }
    const keys = fields.members.map(memberKey);
    if (!keys.length || keys.length > MAX_MEMBERS || new Set(keys).size !== keys.length) {
      return setError(t('settings.b.modelRouteGroupsCard.select1To8DistinctModels'));
    }
    if (keys.some((key) => !choices.has(key))) return setError(t('settings.b.modelRouteGroupsCard.removeUnavailableModelsBeforeSaving'));
    if (fields.members.some((member) => member.reasoningEffort && !choices.get(memberKey(member))?.levels.includes(member.reasoningEffort))) {
      return setError(t('settings.b.modelRouteGroupsCard.aMemberSReasoningLevelIsUnavailable'));
    }
    const exists = groups.some((group) => group.id === fields.id);
    if (!isNew && !exists) return setError(t('settings.b.modelRouteGroupsCard.thisRoutingGroupWasDeletedCloseThis'));
    const saved = { ...fields, name, cooldownSec };
    const next = exists ? groups.map((group) => group.id === saved.id ? saved : group) : [...groups, saved];
    void persist(next);
  }

  function setMembers(members: ModelRouteMember[]) {
    if (draft) setDraft({ ...draft, members });
  }

  function move(index: number, target: number) {
    if (!draft) return;
    const members = [...draft.members];
    [members[index], members[target]] = [members[target], members[index]];
    setMembers(members);
  }

  return (
    <section aria-labelledby={titleId} className={`${ISLAND_CARD} space-y-3`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 ref={titleRef} tabIndex={-1} id={titleId} className="text-[length:var(--fs-sm)] font-semibold">{t('settings.b.modelRouteGroupsCard.modelRoutingGroups')}</h3>
          <p className={NOTE}>{t('settings.b.modelRouteGroupsCard.ifAModelFailsTryTheNext')}</p>
        </div>
        <Button variant="secondary" disabled={!choices.size} onClick={(event) => edit(event.currentTarget)}
          leftIcon={<Plus className="icon-16" aria-hidden="true" />}>
          {t('settings.b.modelRouteGroupsCard.newRoutingGroup')}
        </Button>
      </div>
      {!choices.size && <p className={NOTE}>{providers.length ? t('settings.b.modelRouteGroupsCard.addAModelToAProviderFirst') : t('settings.b.modelRouteGroupsCard.addAProviderInModelSettingsFirst')}</p>}
      {groups.map((group) => (
        <article key={group.id} aria-label={t('settings.b.modelRouteGroupsCard.routingGroup', { p1: group.name })} className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5">
          <div className="flex flex-wrap items-center gap-x-2">
            <h4 className="min-w-0 flex-1 basis-24 truncate text-[length:var(--fs-sm)] font-medium" title={group.name}>{group.name}</h4>
            <Button size="sm" variant="ghost" aria-label={t('settings.b.modelRouteGroupsCard.editRoutingGroup', { p1: group.name })} onClick={(event) => edit(event.currentTarget, group)}>{t('settings.b.modelRouteGroupsCard.edit')}</Button>
            <Button size="sm" variant="ghost" aria-label={t('settings.b.modelRouteGroupsCard.deleteRoutingGroup', { p1: group.name })} onClick={(event) => {
              trigger.current = event.currentTarget;
              setError('');
              setDeleting(group);
            }}>{t('settings.b.modelRouteGroupsCard.delete')}</Button>
          </div>
          <RouteCooldown group={group} label={label} />
        </article>
      ))}
      <ModalDialog open={Boolean(draft || deleting)} onOpenChange={(open) => { if (!open && !saving) close(); }}
        title={deleting ? t('settings.b.modelRouteGroupsCard.deleteRoutingGroup2') : draft?.isNew ? t('settings.b.modelRouteGroupsCard.newRoutingGroup') : t('settings.b.modelRouteGroupsCard.editRoutingGroup2')}
        getReturnFocus={() => trigger.current?.isConnected ? trigger.current : titleRef.current}
        footer={<div className="flex w-full flex-wrap justify-end gap-2">
          {error && <p role="alert" className={`${ALERT} w-full`}>{error}</p>}
          <Button disabled={saving} onClick={close}>{t('settings.b.modelRouteGroupsCard.cancel')}</Button>
          {deleting ? (
            <Button variant="danger" loading={saving} onClick={() => void persist(groups.filter((group) => group.id !== deleting.id))}>
              {t('settings.b.modelRouteGroupsCard.confirmDeletion')}
            </Button>
          ) : (
            <Button type="submit" form={formId} variant="primary" loading={saving}>{t('settings.b.modelRouteGroupsCard.saveRoutingGroup')}</Button>
          )}
        </div>}>
        {deleting && <p className={`${NOTE} [overflow-wrap:anywhere]`}>{t('settings.b.modelRouteGroupsCard.deleteDescription', { name: deleting.name })}</p>}
        {draft && <form id={formId} noValidate onSubmit={saveDraft}>
          <fieldset disabled={saving} className="min-w-0 space-y-3">
            <label className={`block space-y-1 ${SECTION_LABEL}`}>
              {t('settings.b.modelRouteGroupsCard.routingGroupName')}
              <input className={FIELD_INPUT} value={draft.name} maxLength={80} required
                onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label className={`block space-y-1 ${SECTION_LABEL}`}>
              {t('settings.b.modelRouteGroupsCard.cooldownSeconds')}
              <input className={FIELD_INPUT} type="number" min={15} max={3600} step={1} required value={draft.cooldownSec}
                onChange={(event) => setDraft({ ...draft, cooldownSec: event.target.value })} />
            </label>
            <div className="space-y-2">
              <p className={SECTION_LABEL}>{t('settings.b.modelRouteGroupsCard.memberPriority')}</p>
              {draft.members.map((member, index) => {
                const key = memberKey(member);
                const name = label(member);
                const levels = choices.get(key)?.levels ?? [];
                const effort = member.reasoningEffort ?? '';
                return <div key={key} className="space-y-1 border-t border-[var(--border-hairline)] pt-1">
                  <div className="flex flex-wrap items-center gap-x-1">
                    <span className="min-w-0 flex-1 basis-24 truncate text-[length:var(--fs-sm)]" title={name}>{index + 1}. {name}</span>
                    <IconButton size="sm" label={t('settings.b.modelRouteGroupsCard.moveUp', { p1: name })} disabled={index === 0} onClick={() => move(index, index - 1)}><ArrowUp className="icon-16" aria-hidden="true" /></IconButton>
                    <IconButton size="sm" label={t('settings.b.modelRouteGroupsCard.moveDown', { p1: name })} disabled={index === draft.members.length - 1} onClick={() => move(index, index + 1)}><ArrowDown className="icon-16" aria-hidden="true" /></IconButton>
                    <IconButton size="sm" label={t('settings.b.modelRouteGroupsCard.remove', { p1: name })} onClick={() => setMembers(draft.members.filter((item) => memberKey(item) !== key))}><X className="icon-16" aria-hidden="true" /></IconButton>
                  </div>
                  {(levels.length > 0 || effort) && <label className={`flex flex-wrap items-center gap-2 ${SECTION_LABEL}`}>
                    {t('settings.b.modelRouteGroupsCard.reasoningLevel')}
                    <SelectMenu className="min-w-0 flex-1 basis-36" ariaLabel={t('settings.b.modelRouteGroupsCard.reasoningLevelFor', { p1: name })} value={effort}
                      onValueChange={(next) => setMembers(draft.members.map((item, i) => i === index ? { ...item, reasoningEffort: next || null } : item))}
                      options={[
                        { value: '', label: t('settings.b.modelRouteGroupsCard.defaultReasoningLevel') },
                        ...(effort && !levels.includes(effort)
                          ? [{ value: effort, label: t('settings.b.modelRouteGroupsCard.previousReasoningLevelUnavailable'), disabled: true }]
                          : []),
                        ...levels.map((level, i) => ({
                          value: level,
                          label: EFFORT_NAMES[level.toLowerCase()] ?? t('settings.b.modelRouteGroupsCard.level', { p1: i + 1 }),
                        })),
                      ]} />
                  </label>}
                </div>;
              })}
              {draft.members.length < MAX_MEMBERS && remaining.length > 0 && <div className="flex flex-wrap items-center gap-2">
                <SelectMenu ariaLabel={t('settings.b.modelRouteGroupsCard.chooseAModelToAdd')} className="min-w-0 flex-1 basis-36" value={selected ? candidate : ''}
                  onValueChange={(next) => setCandidate(next)}
                  options={[
                    { value: '', label: t('settings.b.modelRouteGroupsCard.chooseAModelToAdd') },
                    ...remaining.map(([key, choice]) => ({ value: key, label: choice.label })),
                  ]} />
                <Button size="sm" disabled={!selected} onClick={() => {
                  if (selected) setMembers([...draft.members, selected.member]);
                  setCandidate('');
                }}>{t('settings.b.modelRouteGroupsCard.addMember')}</Button>
              </div>}
              {draft.members.length === MAX_MEMBERS && <p className={NOTE}>{t('settings.b.modelRouteGroupsCard.8ModelsAdded')}</p>}
              {!choices.size && <p className={NOTE}>{t('settings.b.modelRouteGroupsCard.addAnAvailableModelInModelSettings')}</p>}
            </div>
          </fieldset>
        </form>}
      </ModalDialog>
    </section>
  );
}
