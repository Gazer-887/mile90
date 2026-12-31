import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Plus, Search, X } from 'lucide-react';
import type {
  ModelRouteGroup,
  ModelRouteMember,
  ModelRouteMemberStatus,
  ProviderConfigPublic,
} from '@shared/contracts';
import { loadReference } from '@shared/model-config/reference';
import type { ModelReference } from '@shared/model-config/types';
import type { ModelMetadata } from '@renderer/types/bridge';
import { getBridgeOrNull, runConnectionTest } from '@renderer/services/host-bridge';
import { resolveSupportedEfforts } from '@renderer/services/model-efforts';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { BrandLogo, brandOf } from '@renderer/components/settings/BrandLogo';
import { routeHealthDisplay } from './ModelRouteGroupsCard';
import { buildMemberModelRows } from './ProviderDraft';

type RouteDraft = Omit<ModelRouteGroup, 'cooldownSec'> & { cooldownSec: string };

interface MemberChoice {
  member: ModelRouteMember;
  label: string;
  levels: string[];
  providerName: string;
  providerId: string;
  provider: ProviderConfigPublic;
}

type MemberTestState =
  | { state: 'testing' }
  | { state: 'ok'; latencyMs: number | null }
  | { state: 'failed'; message: string };

const MAX_MEMBERS = 8;
const NOTE = 'text-[length:var(--fs-xs)] text-[var(--text-secondary)]';
const BADGE_TAG =
  'shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-muted)]';
const DEFAULT_COOLDOWN = '180';
const COOLDOWN_PRESETS = [60, 180, 300] as const;
const EFFORT_NAMES: Record<string, string> = {
  get none() { return translateSetting('settings.b.modelRouteGroupsCard.noReasoning'); },
  get disabled() { return translateSetting('settings.b.modelRouteGroupsCard.noReasoning'); },
  get off() { return translateSetting('settings.b.modelRouteGroupsCard.off'); },
  get minimal() { return translateSetting('settings.b.modelRouteGroupsCard.minimal'); },
  get low() { return translateSetting('settings.b.modelRouteGroupsCard.low'); },
  get medium() { return translateSetting('settings.b.modelRouteGroupsCard.medium'); },
  get high() { return translateSetting('settings.b.modelRouteGroupsCard.high'); },
  get xhigh() { return translateSetting('settings.b.modelRouteGroupsCard.veryHigh'); },
  get max() { return translateSetting('settings.b.modelRouteGroupsCard.maximum'); },
  get auto() { return translateSetting('settings.b.modelRouteGroupsCard.auto'); },
  get enabled() { return translateSetting('settings.b.modelRouteGroupsCard.on'); },
};

const memberKey = ({ providerId, modelId }: ModelRouteMember) => JSON.stringify([providerId, modelId]);

function memberReasoningLevel(member: ModelRouteMember): string {
  return member.reasoningEffort ?? '';
}

/**
 * 模型路由组的宽幅详情编辑器（R5 方案 A）。
 *
 * 原先它横躺在供应商列表底部、编辑还要挤进窄弹窗；这里彻底并入右主区：
 * 成员单行紧凑卡片（拖拽 / ↑↓ / 移除）、可搜索按供应商分组的成员添加器、
 * 冷却预设与逐顺位探活都在同一张画布上完成。宿主持久化仍只走既有 `onSave`。
 */
export const ModelRouteGroupDetailPane: React.FC<{
  groups: readonly ModelRouteGroup[];
  group: ModelRouteGroup | null;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  onSave: (groups: ModelRouteGroup[]) => Promise<boolean>;
  onSaved: (groupId: string) => void;
  onDeleted: () => void;
}> = ({ groups, group, providers, modelMetadata, onSave, onSaved, onDeleted }) => {
  const { t } = useI18n();
  const [draft, setDraft] = useState<RouteDraft>(() => group
    ? { ...group, cooldownSec: String(group.cooldownSec) }
    : {
        id: crypto.randomUUID(),
        name: '',
        members: [],
        cooldownSec: DEFAULT_COOLDOWN,
        strategy: 'priority-fallback',
      });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [adderOpen, setAdderOpen] = useState(false);
  const [adderQuery, setAdderQuery] = useState('');
  const [reference, setReference] = useState<ModelReference | null>(null);
  const [tests, setTests] = useState<Record<string, MemberTestState>>({});
  const [testingGroup, setTestingGroup] = useState(false);
  const [routeStatus, setRouteStatus] = useState<ModelRouteMemberStatus[] | null | undefined>(undefined);
  const [statusNow, setStatusNow] = useState(Date.now);
  const [statusVisible, setStatusVisible] = useState(true);
  const [statusPending, setStatusPending] = useState<'read' | 'reset' | null>(null);
  const [resetFailed, setResetFailed] = useState(false);
  const statusRequest = useRef<{ reset: boolean } | null>(null);
  const dragIndex = useRef<number | null>(null);

  // 选中项被删除或切到新组时，草稿必须跟着走；同一 id 的保存回执由父级刷新 props。
  useEffect(() => {
    setDraft(group
      ? { ...group, cooldownSec: String(group.cooldownSec) }
      : {
          id: crypto.randomUUID(),
          name: '',
          members: [],
          cooldownSec: DEFAULT_COOLDOWN,
          strategy: 'priority-fallback',
        });
    setError('');
    setTests({});
    setDeleteOpen(false);
  }, [group?.id]);

  useEffect(() => {
    let active = true;
    void loadReference().then((value) => { if (active) setReference(value); }, () => {});
    return () => { active = false; };
  }, []);

  const refreshStatus = useCallback(async (reset = false, background = false) => {
    if (!group) return;
    if (statusRequest.current && (!reset || statusRequest.current.reset)) return;
    const current = { reset };
    statusRequest.current = current;
    if (!background) {
      setStatusPending(reset ? 'reset' : 'read');
      setResetFailed(false);
    }
    let next: ModelRouteMemberStatus[] | null = null;
    try {
      next = await getBridgeOrNull()?.getModelRouteStatus?.({ groupId: group.id, reset }) ?? null;
    } catch {
      // 读取失败时显示可手动刷新的状态，不阻断编辑。
    }
    if (statusRequest.current !== current) return;
    statusRequest.current = null;
    setStatusNow(Date.now());
    if (background) {
      if (next !== null) setRouteStatus(next);
      return;
    }
    setRouteStatus(next);
    setResetFailed(reset && next === null);
    setStatusPending(null);
  }, [group]);

  useEffect(() => {
    setRouteStatus(undefined);
    if (!group) return;
    let active = true;
    queueMicrotask(() => { if (active) void refreshStatus(); });
    const syncClock = () => {
      const nextVisible = !document.hidden;
      if (nextVisible) setStatusNow(Date.now());
      setStatusVisible(nextVisible);
    };
    syncClock();
    document.addEventListener('visibilitychange', syncClock);
    window.addEventListener('focus', syncClock);
    return () => {
      active = false;
      statusRequest.current = null;
      document.removeEventListener('visibilitychange', syncClock);
      window.removeEventListener('focus', syncClock);
    };
  }, [group?.id, refreshStatus]);

  const statusRows = draft.members.map(member => {
    const key = memberKey(member);
    const item = routeStatus?.find(row => memberKey(row) === key);
    return { key, item, ...routeHealthDisplay(item, statusNow, t) };
  });
  const cooling = statusRows.some(row => row.cooling);
  const probing = statusRows.some(row => row.probing);
  useEffect(() => {
    if (!statusVisible || (!cooling && !probing)) return;
    const timer = window.setInterval(() => {
      setStatusNow(Date.now());
      if (probing) void refreshStatus(false, true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [statusVisible, cooling, probing, refreshStatus]);

  const choices = useMemo(() => {
    const available = new Map<string, MemberChoice>();
    for (const provider of providers) {
      for (const { modelId, meta } of buildMemberModelRows(provider, modelMetadata)) {
        if (!modelId.trim() || modelId.length > 128 || provider.id.length > 64) continue;
        const member = { providerId: provider.id, modelId };
        const levels = meta?.supportsReasoning === false ? [] : (
          provider.modelOptions?.[modelId]?.overrides.reasoningLevels ?? meta?.reasoningEfforts
          ?? resolveSupportedEfforts({ provider, modelId, meta, reference }) ?? []
        );
        available.set(memberKey(member), {
          member,
          label: `${meta?.displayName || modelId} · ${provider.name}`,
          levels: [...new Set(levels.map((level) => level.trim()).filter((level) => level && level.length <= 64))],
          providerName: provider.name,
          providerId: provider.id,
          provider,
        });
      }
    }
    return available;
  }, [providers, modelMetadata, reference]);

  const label = (member: ModelRouteMember) =>
    choices.get(memberKey(member))?.label ?? t('settings.b.modelRouteGroupsCard.unavailable', { p1: member.modelId });

  const remaining = useMemo(
    () => Array.from(choices).filter(([key]) => !draft.members.some((member) => memberKey(member) === key)),
    [choices, draft.members],
  );

  const remainingGroups = useMemo(() => {
    const query = adderQuery.trim().toLowerCase();
    const grouped = new Map<string, MemberChoice[]>();
    for (const [, choice] of remaining) {
      if (query && !`${choice.label} ${choice.member.modelId}`.toLowerCase().includes(query)) continue;
      const list = grouped.get(choice.providerId) ?? [];
      list.push(choice);
      grouped.set(choice.providerId, list);
    }
    return providers
      .filter((provider) => grouped.has(provider.id))
      .map((provider) => ({ provider, items: grouped.get(provider.id) ?? [] }));
  }, [remaining, providers, adderQuery]);

  const cooldownSec = Number(draft.cooldownSec);
  const activePreset = COOLDOWN_PRESETS.find((preset) => preset === cooldownSec) ?? null;

  const setMembers = (members: ModelRouteMember[]) => setDraft((prev) => ({ ...prev, members }));

  const move = (from: number, to: number) => {
    if (to < 0 || to >= draft.members.length) return;
    const members = [...draft.members];
    const [picked] = members.splice(from, 1);
    if (!picked) return;
    members.splice(to, 0, picked);
    setMembers(members);
  };

  const addMember = (choice: MemberChoice) => {
    if (draft.members.length >= MAX_MEMBERS) return;
    if (draft.members.some((member) => memberKey(member) === memberKey(choice.member))) return;
    setMembers([...draft.members, choice.member]);
    setAdderQuery('');
  };

  const validate = (): RouteDraft | null => {
    const name = draft.name.trim();
    if (!name) {
      setError(t('settings.b.modelRouteGroupsCard.enterARoutingGroupName'));
      return null;
    }
    const seconds = Number(draft.cooldownSec);
    if (!Number.isInteger(seconds) || seconds < 15 || seconds > 3600) {
      setError(t('settings.b.modelRouteGroupsCard.enterAWholeNumberFrom15To'));
      return null;
    }
    const keys = draft.members.map(memberKey);
    if (!keys.length || keys.length > MAX_MEMBERS || new Set(keys).size !== keys.length) {
      setError(t('settings.b.modelRouteGroupsCard.select1To8DistinctModels'));
      return null;
    }
    if (keys.some((key) => !choices.has(key))) {
      setError(t('settings.b.modelRouteGroupsCard.removeUnavailableModelsBeforeSaving'));
      return null;
    }
    if (draft.members.some((member) => memberReasoningLevel(member)
      && !choices.get(memberKey(member))?.levels.includes(memberReasoningLevel(member)))) {
      setError(t('settings.b.modelRouteGroupsCard.aMemberSReasoningLevelIsUnavailable'));
      return null;
    }
    return { ...draft, name, cooldownSec: String(seconds) };
  };

  const persist = async (next: ModelRouteGroup[]) => {
    if (saving) return;
    setSaving(true);
    setError('');
    let saved = false;
    try {
      saved = await onSave(next);
    } catch {
      // 保存中断保留草稿与错误入口。
    }
    setSaving(false);
    if (!saved) setError(t('settings.b.modelRouteGroupsCard.couldNotSaveTryAgain'));
    return saved;
  };

  const save = async () => {
    const valid = validate();
    if (!valid) return;
    const { ...fields } = valid;
    const savedGroup: ModelRouteGroup = { ...fields, cooldownSec: Number(fields.cooldownSec) };
    const exists = groups.some((item) => item.id === savedGroup.id);
    const next = exists
      ? groups.map((item) => (item.id === savedGroup.id ? savedGroup : item))
      : [...groups, savedGroup];
    if (await persist(next)) onSaved(savedGroup.id);
  };

  const confirmDelete = async () => {
    if (!group) return;
    const next = groups.filter((item) => item.id !== group.id);
    if (await persist(next)) {
      setDeleteOpen(false);
      onDeleted();
    }
  };

  const testGroup = async () => {
    if (testingGroup || draft.members.length === 0) return;
    setTestingGroup(true);
    setTests((prev) => {
      const next = { ...prev };
      for (const member of draft.members) next[memberKey(member)] = { state: 'testing' };
      return next;
    });
    for (const member of draft.members) {
      const provider = choices.get(memberKey(member))?.provider;
      if (!provider) {
        setTests((prev) => ({ ...prev, [memberKey(member)]: { state: 'failed', message: t('settings.b.modelRouteGroupsCard.unavailable', { p1: member.modelId }) } }));
        continue;
      }
      try {
        const result = await runConnectionTest({
          providerId: provider.id,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          modelId: member.modelId,
          authMode: provider.authMode ?? null,
          requestIdentity: provider.requestIdentity ?? 'default',
          ...(provider.faces && provider.faces.length > 0 ? { faces: provider.faces } : {}),
        });
        setTests((prev) => ({
          ...prev,
          [memberKey(member)]: result.ok
            ? { state: 'ok', latencyMs: result.latencyMs ?? null }
            : { state: 'failed', message: result.message || t('settings.b.modelRouteGroupsCard.connectionFailed') },
        }));
      } catch (err) {
        setTests((prev) => ({
          ...prev,
          [memberKey(member)]: { state: 'failed', message: err instanceof Error ? err.message : String(err) },
        }));
      }
    }
    setTestingGroup(false);
  };

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="m-0 text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)]">
            {group
              ? t('settings.b.modelRouteGroupsCard.editRoutingGroup2')
              : t('settings.b.modelRouteGroupsCard.newRoutingGroup')}
          </h3>
          <p className={`m-0 mt-0.5 ${NOTE}`}>{t('settings.b.modelRouteGroupsCard.ifAModelFailsTryTheNext')}</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {group ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={statusPending !== null || routeStatus === undefined}
                loading={statusPending === 'read' && routeStatus !== undefined}
                onClick={() => void refreshStatus()}
              >
                {t('settings.b.modelRouteGroupsCard.refreshCooldownStatus')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={statusPending === 'reset'}
                onClick={() => void refreshStatus(true)}
              >
                {t('settings.b.modelRouteGroupsCard.resetCooldown')}
              </Button>
            </>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            loading={testingGroup}
            disabled={draft.members.length === 0}
            onClick={() => void testGroup()}
          >
            {t('settings.b.modelRouteGroupsCard.testGroup')}
          </Button>
          {group ? (
            <Button
              size="sm"
              variant="ghost"
              className="text-[var(--status-danger)]"
              onClick={() => setDeleteOpen(true)}
            >
              {t('settings.b.modelRouteGroupsCard.delete')}
            </Button>
          ) : null}
        </div>
      </div>

      {error ? (
        <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">{error}</p>
      ) : null}

      <div className="grid grid-cols-1 gap-3 min-[700px]:grid-cols-2">
        <label className="block space-y-1">
          <span className={NOTE}>{t('settings.b.modelRouteGroupsCard.routingGroupName')}</span>
          <input
            value={draft.name}
            maxLength={80}
            required
            onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
            className="min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </label>
        <div className="space-y-1">
          <span className={NOTE}>{t('settings.b.modelRouteGroupsCard.cooldownSeconds')}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {COOLDOWN_PRESETS.map((preset) => (
              <Button
                key={preset}
                size="sm"
                variant={activePreset === preset ? 'primary' : 'ghost'}
                aria-pressed={activePreset === preset}
                onClick={() => setDraft((prev) => ({ ...prev, cooldownSec: String(preset) }))}
              >
                {t(`settings.b.modelRouteGroupsCard.cooldownPreset${preset}`)}
              </Button>
            ))}
            {activePreset === null ? (
              <input
                type="number"
                min={15}
                max={3600}
                step={1}
                required
                aria-label={t('settings.b.modelRouteGroupsCard.customCooldown')}
                value={draft.cooldownSec}
                onChange={(event) => setDraft((prev) => ({ ...prev, cooldownSec: event.target.value }))}
                className="w-24 min-h-[32px] rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            ) : null}
            <Button
              size="sm"
              variant={activePreset === null ? 'primary' : 'ghost'}
              aria-pressed={activePreset === null}
              onClick={() => setDraft((prev) => ({
                ...prev,
                cooldownSec: COOLDOWN_PRESETS.includes(Number(prev.cooldownSec) as 60 | 180 | 300)
                  ? '15'
                  : prev.cooldownSec,
              }))}
            >
              {t('settings.b.modelRouteGroupsCard.customCooldown')}
            </Button>
          </div>
        </div>
      </div>

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className={NOTE}>{t('settings.b.modelRouteGroupsCard.memberPriority')}</span>
          <span className={`${BADGE_TAG} tabular-nums`}>{draft.members.length}/{MAX_MEMBERS}</span>
        </div>
        {draft.members.length === 0 ? (
          <p className={`m-0 ${NOTE}`}>{t('settings.b.modelRouteGroupsCard.addAnAvailableModelInModelSettings')}</p>
        ) : (
          <ul className="m-0 list-none space-y-1.5 p-0">
            {draft.members.map((member, index) => {
              const key = memberKey(member);
              const choice = choices.get(key);
              const name = label(member);
              const level = memberReasoningLevel(member);
              const test = tests[key];
              const provider = choice?.provider;
              const runtimeStatus = statusRows.find((row) => row.key === key);
              const dotClass = test?.state === 'failed'
                ? 'bg-[var(--status-danger)]'
                : test?.state === 'ok'
                  ? 'bg-[var(--status-success)]'
                  : test?.state === 'testing'
                    ? 'bg-[var(--status-warning)]'
                    : runtimeStatus?.item ? runtimeStatus.dot : 'bg-[var(--text-muted)]';
              const statusText = test?.state === 'testing'
                ? t('settings.b.modelRouteGroupsCard.memberTesting')
                : test?.state === 'ok'
                  ? (test.latencyMs !== null
                      ? t('settings.b.modelRouteGroupsCard.memberTestOk', { p1: test.latencyMs })
                      : t('settings.b.modelRouteGroupsCard.memberTestOkNoLatency'))
                  : test?.state === 'failed'
                    ? t('settings.b.modelRouteGroupsCard.memberTestFailed')
                    : runtimeStatus?.text ?? (runtimeStatus?.item
                      ? t('settings.b.modelRouteGroupsCard.ready')
                      : t('settings.b.modelRouteGroupsCard.memberUntested'));
              return (
                <li
                  key={key}
                  draggable
                  onDragStart={() => { dragIndex.current = index; }}
                  onDragEnd={() => { dragIndex.current = null; }}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={() => {
                    const from = dragIndex.current;
                    if (from !== null) move(from, index);
                    dragIndex.current = null;
                  }}
                  className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1.5"
                >
                  <GripVertical className="icon-14 shrink-0 cursor-grab text-[var(--text-muted)]" aria-hidden="true" />
                  <span className={`${BADGE_TAG} tabular-nums`}>{index + 1}</span>
                  {provider ? (
                    <span className="flex shrink-0 items-center" title={provider.name}>
                      <BrandLogo
                        brand={brandOf({
                          baseUrl: provider.baseUrl,
                          name: provider.name,
                          presetId: provider.presetId,
                          protocol: provider.protocol,
                        })}
                        customIcon={provider.customIcon}
                        size={15}
                      />
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1 basis-32 truncate text-[length:var(--fs-sm)] text-[var(--text-primary)]" title={name}>
                    {name}
                  </span>
                  {choice && (choice.levels.length > 0 || level) ? (
                    <SelectMenu
                      ariaLabel={t('settings.b.modelRouteGroupsCard.reasoningLevelFor', { p1: name })}
                      className="w-[128px] shrink-0"
                      value={level}
                      onValueChange={(next) => setMembers(draft.members.map((item, itemIndex) =>
                        itemIndex === index ? { ...item, reasoningEffort: next || null } : item))}
                      options={[
                        { value: '', label: t('settings.b.modelRouteGroupsCard.defaultReasoningLevel') },
                        ...(level && !choice.levels.includes(level)
                          ? [{ value: level, label: t('settings.b.modelRouteGroupsCard.previousReasoningLevelUnavailable'), disabled: true }]
                          : []),
                        ...choice.levels.map((effort, effortIndex) => ({
                          value: effort,
                          label: EFFORT_NAMES[effort.toLowerCase()] ?? t('settings.b.modelRouteGroupsCard.level', { p1: effortIndex + 1 }),
                        })),
                      ]}
                    />
                  ) : null}
                  <span className="inline-flex shrink-0 items-center gap-1 text-[length:var(--fs-count)] text-[var(--text-secondary)]" role="status" title={runtimeStatus?.reason}>
                    <span aria-hidden="true" className={['inline-block h-1.5 w-1.5 rounded-full', dotClass].join(' ')} />
                    {statusText}
                  </span>
                  <IconButton
                    size="sm"
                    label={t('settings.b.modelRouteGroupsCard.moveUp', { p1: name })}
                    disabled={index === 0}
                    onClick={() => move(index, index - 1)}
                  >
                    <ArrowUp className="icon-14" aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    size="sm"
                    label={t('settings.b.modelRouteGroupsCard.moveDown', { p1: name })}
                    disabled={index === draft.members.length - 1}
                    onClick={() => move(index, index + 1)}
                  >
                    <ArrowDown className="icon-14" aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    size="sm"
                    label={t('settings.b.modelRouteGroupsCard.remove', { p1: name })}
                    onClick={() => setMembers(draft.members.filter((item) => memberKey(item) !== key))}
                  >
                    <X className="icon-14" aria-hidden="true" />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}

        {draft.members.length < MAX_MEMBERS ? (
          <div className="space-y-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Plus className="icon-14" aria-hidden="true" />}
              disabled={remaining.length === 0}
              aria-expanded={adderOpen}
              onClick={() => setAdderOpen((open) => !open)}
            >
              {t('settings.b.modelRouteGroupsCard.addMembers')}
            </Button>
            {adderOpen ? (
              <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] p-2">
                <div className="relative">
                  <Search
                    className="icon-14 pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={adderQuery}
                    onChange={(event) => setAdderQuery(event.target.value)}
                    placeholder={t('settings.b.modelRouteGroupsCard.searchModelsToAdd')}
                    aria-label={t('settings.b.modelRouteGroupsCard.searchModelsToAdd')}
                    className="w-full min-h-[32px] rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] pl-8 pr-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                  />
                </div>
                <div className="max-h-48 space-y-2 overflow-y-auto thin-scrollbar">
                  {remainingGroups.length === 0 ? (
                    <p className={`m-0 px-1 py-2 ${NOTE}`}>{t('settings.b.modelRouteGroupsCard.noMatchingModels')}</p>
                  ) : remainingGroups.map(({ provider, items }) => (
                    <div key={provider.id} className="space-y-1">
                      <div className="px-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">{provider.name}</div>
                      {items.map((choice) => (
                        <button
                          key={memberKey(choice.member)}
                          type="button"
                          onClick={() => addMember(choice)}
                          className="flex w-full items-center gap-2 rounded-[var(--radius-control)] px-2 py-1 text-left text-[length:var(--fs-sm)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                        >
                          <Plus className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                          <span className="min-w-0 truncate">{choice.label}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <p className={`m-0 ${NOTE}`}>{t('settings.b.modelRouteGroupsCard.8ModelsAdded')}</p>
        )}
      </section>

      {/* 冷却状态读取失败时给出可刷新入口，不阻断编辑。 */}
      {group && resetFailed ? (
        <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {t('settings.b.modelRouteGroupsCard.couldNotResetCooldownTryAgain')}
        </p>
      ) : group && routeStatus === null && statusPending === null ? (
        <p role="status" className={`m-0 ${NOTE}`}>
          {t('settings.b.modelRouteGroupsCard.cooldownStatusUnavailableTryRefreshing')}
        </p>
      ) : group && routeStatus === undefined && statusPending === 'read' ? (
        <p className={`m-0 ${NOTE}`}>{t('settings.b.modelRouteGroupsCard.readingCooldownStatus')}</p>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>
          {t('settings.b.modelRouteGroupsCard.saveRoutingGroup')}
        </Button>
      </div>

      <ModalDialog
        open={deleteOpen}
        onOpenChange={(open) => { if (!open && !saving) setDeleteOpen(false); }}
        title={t('settings.b.modelRouteGroupsCard.deleteRoutingGroup2')}
        description={group ? t('settings.b.modelRouteGroupsCard.deleteDescription', { name: group.name }) : undefined}
        footer={
          <>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDeleteOpen(false)}>
              {t('settings.b.modelRouteGroupsCard.cancel')}
            </Button>
            <Button size="sm" variant="danger" loading={saving} onClick={() => void confirmDelete()}>
              {t('settings.b.modelRouteGroupsCard.confirmDeletion')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </div>
  );
};

export default ModelRouteGroupDetailPane;