import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Plus, Route } from 'lucide-react';
import type { ModelRouteGroup, ProviderConfigPublic, ProviderFacePublic, ProviderProtocol } from '@shared/contracts';
import type { ModelOptionConfig } from '@shared/model-config/types';
import { getProviderPreset } from '@shared/provider-presets';
import type {
  AppSettings,
  ModelMetadata,
  ProbeProviderProtocolsResult,
  TestProviderConnectionResult,
} from '@renderer/types/bridge';
import {
  getBridgeOrNull,
  probeProviderProtocols,
  requireBridge,
  runConnectionTest,
} from '@renderer/services/host-bridge';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { BrandLogo, brandOf } from '@renderer/components/settings/BrandLogo';
import { ModelCatalogGrid } from '@renderer/components/settings/ModelCatalogGrid';
import { ModelRouteGroupDetailPane } from './ModelRouteGroupDetailPane';
import { MasterDetailLayout } from './MasterDetailLayout';
import { ProviderDetailPane } from '@renderer/components/settings/ProviderDetailPane';
import { ProviderFormFields } from '@renderer/components/settings/ProviderFormFields';
import {
  applyProtocolChange,
  applyRefreshChanges,
  buildDraftConnectionTestInput,
  buildDraftProbeProtocolsInput,
  buildMemberModelRows,
  buildModelProtocols,
  buildProviderPatchInput,
  buildProviderSaveInput,
  computeRefreshDiff,
  defaultRetireSelection,
  fromProviderRecord,
  isLocalEndpoint,
  modelsOfProvider,
  newCustomDraft,
  newDraftFromPreset,
  validateDraft,
  withFaceAdded,
  withFaceRemoved,
  withFaceUpdated,
  withManualFaceAdded,
  type ConnState,
  type DraftFieldErrors,
  type MergedModelRow,
  type ProviderDraft,
  type ProviderFacePatch,
  type RefreshDiff,
} from '@renderer/components/settings/ProviderDraft';
import type { ProviderPreset } from '@shared/provider-presets';

export interface ModelSettingsPaneProps {
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  settings: AppSettings;
  onSaveRouteGroups?: (groups: ModelRouteGroup[]) => Promise<boolean>;
  onSetDefaultModel: (providerId: string, modelId: string) => Promise<boolean>;
  onRefreshProviders: () => Promise<void>;
  onRefreshModels: (providerId?: string) => Promise<void>;
}

type PaneView = 'catalog' | 'providers' | 'form';

/** 等待用户点头的高危动作：确认前一律不执行，取消或关掉弹窗都保持现状。 */
type PendingConfirm =
  | { kind: 'discard'; action: () => void }
  | { kind: 'clearKey'; provider: ProviderConfigPublic }
  | { kind: 'deleteProvider'; provider: ProviderConfigPublic };

const BADGE =
  'px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent-soft)] text-[length:var(--fs-count)] text-[var(--text-primary)] shrink-0';

const draftFingerprint = (draft: ProviderDraft) => JSON.stringify({ ...draft, trialModelId: '' });
const sameDraft = (draft: ProviderDraft | null, snapshot: string | null): boolean =>
  !draft || snapshot === null ? true : draftFingerprint(draft) === snapshot;

export function shouldInvalidateProbeOnDraftPatch(patch: Partial<ProviderDraft>): boolean {
  return (
    patch.baseUrl !== undefined ||
    patch.modelsUrl !== undefined ||
    patch.authMode !== undefined ||
    patch.protocol !== undefined ||
    patch.trialModelId !== undefined ||
    patch.customHeaders !== undefined ||
    patch.faces !== undefined
  );
}

export function shouldInvalidateProbeOnFacePatch(patch: ProviderFacePatch): boolean {
  return (
    patch.baseUrl !== undefined ||
    patch.modelsUrl !== undefined ||
    patch.authMode !== undefined ||
    patch.pathMode !== undefined
  );
}

export async function executeDraftProtocolProbe(
  draft: ProviderDraft,
  apiKeyInput: string,
): Promise<{ ok: true; result: ProbeProviderProtocolsResult } | { ok: false; error: string }> {
  const built = buildDraftProbeProtocolsInput(draft, { apiKeyInput });
  if (!built.ok) return built;
  const res = await probeProviderProtocols(built.input);
  return {
    ok: true,
    result: {
      ok: res.ok,
      message: res.message,
      faces: Array.isArray(res.faces) ? res.faces : [],
    },
  };
}

export async function executeDraftConnectionTest(
  draft: ProviderDraft,
  options: { apiKeyInput: string; keyConfigured: boolean },
): Promise<
  | { ok: true; result: TestProviderConnectionResult }
  | { ok: false; fieldErrors: DraftFieldErrors }
  | { ok: false; error: string }
> {
  const fieldErrors = validateDraft(draft, {
    keyInput: options.apiKeyInput,
    keyConfigured: options.keyConfigured,
    requireKey: true,
    requireDefaultModel: false,
    requireName: false,
  });
  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }
  const built = buildDraftConnectionTestInput(draft, {
    apiKeyInput: options.apiKeyInput,
    persistCache: !draft.isNew,
  });
  if (!built.ok) return built;
  const result = await runConnectionTest(built.input);
  return { ok: true, result };
}

export async function executeDraftFetchModels(
  draft: ProviderDraft,
  options: { apiKeyInput: string; keyConfigured: boolean },
): Promise<
  | { ok: true; models: ModelMetadata[]; selected: string[] }
  | { ok: false; fieldErrors: DraftFieldErrors }
  | { ok: false; error: string }
> {
  const tested = await executeDraftConnectionTest(draft, options);
  if (!tested.ok) return tested;
  if (!tested.result.ok) {
    return {
      ok: false,
      error: tested.result.message || translateSetting('settings.b.modelSettingsPane.couldNotFetchModelsCheckTheBase'),
    };
  }
  const models = Array.isArray(tested.result.models) ? tested.result.models : [];
  if (models.length === 0) {
    return { ok: false, error: translateSetting('settings.b.modelSettingsPane.theEndpointReturnedNoModelListEnter') };
  }
  const known = new Set(models.map((model) => model.modelId));
  return {
    ok: true,
    models,
    selected: draft.models.filter((modelId) => known.has(modelId)),
  };
}

export function resolveConfirmedDraftModels(
  draft: ProviderDraft,
  selected: string[],
): { nextDraft: ProviderDraft; defaultModelId: string; needsName: boolean } {
  const defaultModelId = selected.includes(draft.defaultModelId)
    ? draft.defaultModelId
    : (selected[0] ?? '');
  const nextDraft: ProviderDraft = {
    ...draft,
    models: selected,
    defaultModelId,
  };
  return {
    nextDraft,
    defaultModelId,
    needsName: !nextDraft.name.trim(),
  };
}

export const ModelSettingsPane: React.FC<ModelSettingsPaneProps> = ({
  providers,
  modelMetadata,
  settings,
  onSetDefaultModel,
  onSaveRouteGroups,
  onRefreshProviders,
  onRefreshModels,
}) => {
  const { locale, t } = useI18n();
  const [view, setView] = useState<PaneView>(() => (providers.length > 0 ? 'providers' : 'catalog'));
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const def = settings.defaultProviderId;
    if (def && providers.some((p) => p.id === def)) return def;
    return providers[0]?.id ?? null;
  });
  // 模型路由组与供应商是左栏平级实体（R5 方案 A）；新建草稿占用一个虚拟选中项。
  const [selectedRouteGroupId, setSelectedRouteGroupId] = useState<string | null>(null);
  const [routeCreating, setRouteCreating] = useState(false);

  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [draftSnapshot, setDraftSnapshot] = useState<string | null>(null);
  const [returnView, setReturnView] = useState<'catalog' | 'providers'>('providers');
  const [errors, setErrors] = useState<DraftFieldErrors>({});

  const [apiKeyInput, setApiKeyInput] = useState('');
  const [keyVisible, setKeyVisible] = useState(false);

  const [saving, setSaving] = useState(false);
  const persistInFlightRef = useRef(false);
  const [savingKey, setSavingKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connStatus, setConnStatus] = useState<Record<string, ConnState>>({});
  // 协议检测结果：只在表单里回显，加入后由用户自己保存才落库（检测本身不写库）。
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    message: string;
    faces: ProbeProviderProtocolsResult['faces'];
  } | null>(null);
  const [probing, setProbing] = useState(false);
  const [fetchedModelsMap, setFetchedModelsMap] = useState<Record<string, ModelMetadata[]>>({});
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelChoices, setModelChoices] = useState<{
    saved: ProviderDraft;
    models: ModelMetadata[];
    selected: string[];
  } | null>(null);
  const [refreshMessages, setRefreshMessages] = useState<Record<string, string>>({});
  // 刷新变更面板：候选与退役只在这里出现，成员列表保持干净。
  // open 与 diff 分开：关掉面板不等于丢弃差异，刷新入口旁的「处理 N 项变更」还能再打开。
  const [changePanel, setChangePanel] = useState<{
    provider: ProviderConfigPublic;
    diff: RefreshDiff;
    addSelected: string[];
    retireSelected: string[];
    open: boolean;
  } | null>(null);
  // 二次确认统一走弹窗：原生确认框会阻塞主线程且样式不可控。
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  useEffect(() => {
    setSelectedId((prev) => {
      if (prev && providers.some((p) => p.id === prev)) return prev;
      const def = settings.defaultProviderId;
      if (def && providers.some((p) => p.id === def)) return def;
      return providers[0]?.id ?? null;
    });
    if (providers.length === 0) {
      setView((prev) => (prev === 'form' ? prev : 'catalog'));
    }
  }, [providers, settings.defaultProviderId]);

  useEffect(() => {
    if (selectedRouteGroupId && !settings.modelRouteGroups.some((group) => group.id === selectedRouteGroupId)) {
      setSelectedRouteGroupId(null);
    }
  }, [selectedRouteGroupId, settings.modelRouteGroups]);

  const selectedRouteGroup = useMemo(
    () => settings.modelRouteGroups.find((group) => group.id === selectedRouteGroupId) ?? null,
    [selectedRouteGroupId, settings.modelRouteGroups],
  );
  const routeDetailActive = routeCreating || selectedRouteGroupId !== null;
  const masterSelectedId = routeDetailActive
    ? `route:${routeCreating ? '__new__' : selectedRouteGroupId}`
    : selectedId
      ? `provider:${selectedId}`
      : null;

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === selectedId) ?? null,
    [providers, selectedId],
  );

  const draftRecord = useMemo(
    () => (draft && !draft.isNew ? providers.find((p) => p.id === draft.id) ?? null : null),
    [draft, providers],
  );

  // 只输入了待保存的 Key 也算未保存更改，返回时不能悄悄丢掉。
  const isDirty =
    Boolean(draft) && (!sameDraft(draft, draftSnapshot) || apiKeyInput.trim().length > 0);

  const resetMessages = () => {
    setError(null);
    setNotice(null);
  };

  const guardDirty = (action: () => void) => {
    if (!isDirty) {
      action();
      return;
    }
    // 有未保存更改时先问一句：点头前不执行动作，取消或关掉弹窗都留在原地、草稿原样保留。
    setPendingConfirm({ kind: 'discard', action });
  };

  const openForm = (
    next: ProviderDraft,
    origin: 'catalog' | 'providers',
  ) => {
    resetMessages();
    setErrors({});
    setApiKeyInput('');
    setKeyVisible(false);
    setProbeResult(null);
    setDraft(next);
    setDraftSnapshot(draftFingerprint(next));
    setReturnView(origin);
    setView('form');
  };

  const startFromPreset = (preset: ProviderPreset, faceIndex: number) => {
    openForm(newDraftFromPreset(preset, faceIndex, providers), 'catalog');
  };

  const pickCatalogPreset = (preset: ProviderPreset) => {
    // 中间「选择 API 格式」页已撤掉：直接进表单，协议在表单里选。
    startFromPreset(preset, 0);
  };

  const openExistingProvider = (providerId: string) => {
    guardDirty(() => {
      setSelectedId(providerId);
      setSelectedRouteGroupId(null);
      setRouteCreating(false);
      setView('providers');
      resetMessages();
    });
  };

  const closeForm = () => {
    setApiKeyInput('');
    setKeyVisible(false);
    setErrors({});
    setProbeResult(null);
    setDraft(null);
    setDraftSnapshot(null);
    resetMessages();
    setView(providers.length > 0 ? returnView : 'catalog');
  };

  const handleBack = () => guardDirty(closeForm);

  const handleSelectProvider = (provider: ProviderConfigPublic) => {
    guardDirty(() => {
      setSelectedId(provider.id);
      setSelectedRouteGroupId(null);
      setRouteCreating(false);
      setView('providers');
      resetMessages();
    });
  };

  const handleSelectRouteGroup = (groupId: string) => {
    guardDirty(() => {
      setSelectedRouteGroupId(groupId);
      setRouteCreating(false);
      setView('providers');
      resetMessages();
    });
  };

  const startRouteGroupCreate = () => {
    guardDirty(() => {
      setRouteCreating(true);
      setSelectedRouteGroupId(null);
      setView('providers');
      resetMessages();
    });
  };

  const handleAddProvider = () => {
    resetMessages();
    setRouteCreating(false);
    setSelectedRouteGroupId(null);
    setView('catalog');
  };

  const patchDraft = (patch: Partial<ProviderDraft>) => {
    if (shouldInvalidateProbeOnDraftPatch(patch)) setProbeResult(null);
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setErrors({});
    setNotice(null);
  };

  const handleApiKeyInput = (value: string) => {
    setProbeResult(null);
    setApiKeyInput(value);
    setErrors({});
    setNotice(null);
  };

  const handleProtocolChange = (nextProtocol: ProviderProtocol) => {
    if (!draft) return;
    const preset = draft.presetId ? getProviderPreset(draft.presetId) : undefined;
    setProbeResult(null);
    setDraft(applyProtocolChange(draft, preset, nextProtocol));
    setErrors({});
    setNotice(null);
  };

  /**
   * 协议检测：只回显候选面，不写库。透传草稿逐面配置（含 A 面认证方式），
   * 未保存的 Key 与模型 ID 仅用于本次探测、不落盘。
   */
  const handleProbeProtocols = async () => {
    if (!draft) return;
    resetMessages();
    setProbing(true);
    try {
      const outcome = await executeDraftProtocolProbe(draft, apiKeyInput);
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      setProbeResult(outcome.result);
    } catch (err) {
      setProbeResult(null);
      setError(err);
    } finally {
      setProbing(false);
    }
  };

  const handleAddFace = (face: ProviderFacePublic) => {
    setDraft((prev) => (prev ? withFaceAdded(prev, face) : prev));
    setErrors({});
    setNotice(null);
  };

  const handleRemoveFace = (protocol: ProviderProtocol) => {
    setDraft((prev) => (prev ? withFaceRemoved(prev, protocol) : prev));
    setErrors({});
    setNotice(null);
  };

  const handleFaceUpdate = (protocol: ProviderProtocol, patch: ProviderFacePatch) => {
    if (shouldInvalidateProbeOnFacePatch(patch)) setProbeResult(null);
    setDraft((prev) => (prev ? withFaceUpdated(prev, protocol, patch) : prev));
    setErrors({});
    setNotice(null);
  };

  const handleFaceAddress = (protocol: ProviderProtocol, baseUrl: string) => {
    handleFaceUpdate(protocol, { baseUrl });
  };

  const handleAddManualFace = (protocol: ProviderProtocol) => {
    setProbeResult(null);
    setDraft((prev) => (prev ? withManualFaceAdded(prev, protocol) : prev));
    setErrors({});
    setNotice(null);
  };

  const persistDraft = async (target: ProviderDraft): Promise<ProviderDraft | null> => {
    if (persistInFlightRef.current) return null;
    persistInFlightRef.current = true;
    try {
      const check = buildProviderSaveInput(target);
      if (!check.ok) {
        setError(check.error);
        return null;
      }

      const bridge = requireBridge();
      const saved = await bridge.saveProviderConfig(check.input);

      const nextDraft = fromProviderRecord(saved);
      setSelectedId(saved.id);
      setDraft(nextDraft);
      setDraftSnapshot(draftFingerprint(nextDraft));

      const pendingKey = apiKeyInput.trim();
      try {
        if (pendingKey) {
          await bridge.setProviderKey({ providerId: saved.id, apiKey: pendingKey });
          setApiKeyInput('');
        }
      } catch {
        setError(t('settings.providerExtras.keyFailed', { name: saved.name }));
        return null;
      } finally {
        try {
          await onRefreshProviders();
        } catch {
          // 刷新失败不能覆盖配置和密钥各自的保存结果。
        }
      }
      return nextDraft;
    } finally {
      persistInFlightRef.current = false;
    }
  };

  const handleSave = async () => {
    if (!draft || persistInFlightRef.current) return;
    resetMessages();
    const fieldErrors = validateDraft(draft, {
      keyInput: apiKeyInput,
      keyConfigured: Boolean(draftRecord?.hasApiKey),
      requireKey: true,
    });
    if (Object.keys(fieldErrors).length > 0) {
      setErrors(fieldErrors);
      return;
    }

    setSaving(true);
    try {
      const savedDraft = await persistDraft(draft);
      if (savedDraft) {
        setNotice(t('settings.b.modelSettingsPane.settingsSaved'));
        setErrors({});
        setDraft(null);
        setDraftSnapshot(null);
        setApiKeyInput('');
        setView('providers');
      }
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const setConnState = (providerId: string, next: ConnState | null) => {
    setConnStatus((prev) => {
      const clone = { ...prev };
      if (next) clone[providerId] = next;
      else delete clone[providerId];
      return clone;
    });
  };

  const applyConnectionTestOutcome = async (
    target: ProviderDraft,
    res: TestProviderConnectionResult,
    options: { refreshStoredModels: boolean },
  ) => {
    if (res.ok) {
      const latest = Array.isArray(res.models) ? res.models : [];
      const latestIds = new Set(latest.map((meta) => meta.modelId));
      const missing = target.models.filter(
        (modelId) => latest.length > 0 && !latestIds.has(modelId),
      );
      if (missing.length > 0) {
        setConnState(target.id, {
          state: 'failed',
          text: t('settings.b.modelSettingsPane.addedModelsUnavailable', { p1: new Intl.ListFormat(locale, { style: 'narrow' }).format(missing.slice(0, 2)), p2: missing.length > 2 ? t('settings.b.modelSettingsPane.andOthers') : '' }),
          message: t('settings.b.modelSettingsPane.theseModelsAreMissingFromTheLatest'),
          latencyMs: res.latencyMs,
        });
      } else {
        setConnState(target.id, {
          state: 'connected',
          text: res.latencyMs !== null ? t('settings.b.modelSettingsPane.connectedMs', { p1: res.latencyMs }) : t('settings.b.modelSettingsPane.connected'),
          message: res.message,
          latencyMs: res.latencyMs,
        });
      }
      if (latest.length > 0) {
        setFetchedModelsMap((prev) => ({ ...prev, [target.id]: latest }));
      }
      if (options.refreshStoredModels) {
        await onRefreshModels(target.id);
      }
    } else {
      setConnState(target.id, {
        state: res.status === 'denied' ? 'denied' : 'failed',
        text: res.status === 'denied' ? t('settings.b.modelSettingsPane.connectionRefused') : t('settings.b.modelSettingsPane.connectionFailed'),
        message: res.message,
      });
    }
  };

  const handleTestDraft = async () => {
    if (!draft) return;
    resetMessages();
    setTesting(true);
    setConnState(draft.id, { state: 'testing', text: t('settings.b.modelSettingsPane.testing') });
    try {
      const outcome = await executeDraftConnectionTest(draft, {
        apiKeyInput,
        keyConfigured: Boolean(draftRecord?.hasApiKey),
      });
      if ('fieldErrors' in outcome) {
        setConnState(draft.id, null);
        setErrors(outcome.fieldErrors);
        return;
      }
      if (!outcome.ok) {
        setConnState(draft.id, null);
        setError(outcome.error);
        return;
      }
      await applyConnectionTestOutcome(draft, outcome.result, {
        refreshStoredModels: !draft.isNew,
      });
    } catch (err) {
      setError(err);
      setConnState(draft.id, null);
    } finally {
      setTesting(false);
    }
  };

  const handleFetchDraftModels = async () => {
    if (!draft) return;
    resetMessages();
    setFetchingModels(true);
    try {
      const outcome = await executeDraftFetchModels(draft, {
        apiKeyInput,
        keyConfigured: Boolean(draftRecord?.hasApiKey),
      });
      if ('fieldErrors' in outcome) {
        setErrors(outcome.fieldErrors);
        return;
      }
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      setFetchedModelsMap((prev) => ({ ...prev, [draft.id]: outcome.models }));
      setModelChoices({
        saved: draft,
        models: outcome.models,
        selected: outcome.selected,
      });
      if (!draft.isNew) {
        await onRefreshModels(draft.id);
      }
    } catch (err) {
      setError(err);
    } finally {
      setFetchingModels(false);
    }
  };

  const confirmFetchedModels = async () => {
    if (!modelChoices) return;
    if (modelChoices.selected.length === 0) {
      setError(t('settings.b.modelSettingsPane.selectAtLeastOneModel'));
      return;
    }
    // R46 B#19：拉取是异步的，期间用户可能已切到另一家供应商并改了草稿。
    // 只要当前草稿不是发起这次拉取的那一份，就丢弃这份清单——绝不把 A 的模型并进 B。
    if (!draft || draft.id !== modelChoices.saved.id || draft.baseUrl !== modelChoices.saved.baseUrl) {
      setModelChoices(null);
      setNotice(t('settings.b.modelSettingsPane.catalogDiscardedAfterProviderSwitch'));
      return;
    }
    const baseDraft = draft ?? modelChoices.saved;
    const { nextDraft, defaultModelId, needsName } = resolveConfirmedDraftModels(
      baseDraft,
      modelChoices.selected,
    );

    if (nextDraft.isNew) {
      setDraft(nextDraft);
      setModelChoices(null);
      if (needsName) {
        setErrors({ name: t('settings.b.modelSettingsPane.enterTheProviderName') });
        setNotice(
          t('settings.b.modelSettingsPane.addedModelsDefaultEnterTheProviderName', { p1: modelChoices.selected.length, p2: defaultModelId }),
        );
      } else {
        setErrors({});
        setNotice(
          t('settings.b.modelSettingsPane.addedModelsDefaultReviewAndSelectSave', { p1: modelChoices.selected.length, p2: defaultModelId }),
        );
      }
      return;
    }

    const input = buildProviderSaveInput(nextDraft);
    if (!input.ok) {
      setDraft(nextDraft);
      setModelChoices(null);
      setError(input.error);
      return;
    }
    try {
      const savedDraft = await persistDraft(nextDraft);
      if (!savedDraft) return;
      setModelChoices(null);
      setNotice(t('settings.b.modelSettingsPane.addedModelsSaveToAccessAdvancedModel', { p1: modelChoices.selected.length }));
    } catch (err) {
      setError(err);
    }
  };

  const handleTestSaved = async (provider: ProviderConfigPublic) => {
    resetMessages();
    setTesting(true);
    setConnState(provider.id, { state: 'testing', text: t('settings.b.modelSettingsPane.testing') });
    try {
      const recordDraft = fromProviderRecord(provider);
      const built = buildDraftConnectionTestInput(recordDraft, { persistCache: true });
      if (!built.ok) {
        setConnState(provider.id, null);
        setError(built.error);
        return;
      }
      const res = await runConnectionTest(built.input);
      await applyConnectionTestOutcome(recordDraft, res, { refreshStoredModels: true });
    } catch (err) {
      setError(err);
      setConnState(provider.id, null);
    } finally {
      setTesting(false);
    }
  };

  const handleDeleteKey = (provider: ProviderConfigPublic) => {
    if (!provider.hasApiKey) return;
    setPendingConfirm({ kind: 'clearKey', provider });
  };

  const confirmDeleteKey = async (provider: ProviderConfigPublic) => {
    resetMessages();
    setSavingKey(true);
    try {
      const bridge = requireBridge();
      await bridge.deleteProviderKey(provider.id);
      await onRefreshProviders();
      setConnState(provider.id, null);
      setNotice(t('settings.b.modelSettingsPane.theSavedApiKeyWasCleared'));
    } catch (err) {
      setError(err);
    } finally {
      setSavingKey(false);
    }
  };

  const handleDeleteProvider = (provider: ProviderConfigPublic) => {
    setPendingConfirm({ kind: 'deleteProvider', provider });
  };

  const confirmDeleteProvider = async (provider: ProviderConfigPublic) => {
    resetMessages();
    setDeleting(true);
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.deleteProviderConfig) {
        setError(t('settings.b.modelSettingsPane.couldNotRemoveThisProvider'));
        return;
      }
      await bridge.deleteProviderConfig(provider.id);
      setConnState(provider.id, null);
      setSelectedId(null);
      await onRefreshProviders();
      setNotice(t('settings.b.modelSettingsPane.providerDeleted'));
    } catch (err) {
      setError(err);
    } finally {
      setDeleting(false);
    }
  };

  const patchSavedProvider = async (
    provider: ProviderConfigPublic,
    patch: {
      models?: string[];
      defaultModelId?: string;
      modelOptions?: Record<string, ModelOptionConfig>;
    },
  ) => {
    resetMessages();
    try {
      const bridge = requireBridge();
      await bridge.saveProviderConfig(buildProviderPatchInput(provider, patch));
      await onRefreshProviders();
    } catch (err) {
      setError(err);
    }
  };

  // 高级配置保存：错误向上抛给编辑器（保留可恢复的编辑内容），不走面板吞错。
  const handleSaveModelOptions = async (
    provider: ProviderConfigPublic,
    modelId: string,
    config: ModelOptionConfig,
  ) => {
    resetMessages();
    const bridge = requireBridge();
    const nextOptions = { ...(provider.modelOptions ?? {}), [modelId]: config };
    await bridge.saveProviderConfig(buildProviderPatchInput(provider, { modelOptions: nextOptions }));
    await onRefreshProviders();
  };

  const handleSetProviderDefault = async (provider: ProviderConfigPublic) => {
    resetMessages();
    const ok = await onSetDefaultModel(provider.id, provider.defaultModelId.trim());
    if (ok) {
      setNotice(t('settings.b.modelSettingsPane.setAsTheDefaultProvider'));
    } else {
      setError(t('settings.b.modelSettingsPane.couldNotSetTheDefaultTryAgain'));
    }
  };

  const handleSetDefaultModel = async (provider: ProviderConfigPublic, modelId: string) => {
    // 「设为默认」只对成员开放；不在可用列表里的模型必须先显式加入，不能在这里偷写 models。
    const current = modelsOfProvider(provider);
    if (!current.includes(modelId)) {
      setError(t('settings.b.modelSettingsPane.addThisModelToYourAvailableList'));
      return;
    }
    await patchSavedProvider(provider, { defaultModelId: modelId });
    // 与原有「设为默认」一致：同时把该供应商与模型记为当前默认。
    const ok = await onSetDefaultModel(provider.id, modelId);
    if (!ok) setError(t('settings.b.modelSettingsPane.couldNotSetTheDefaultTryAgain'));
  };

  const handleRemoveModel = async (provider: ProviderConfigPublic, modelId: string) => {
    const current = modelsOfProvider(provider);
    const remaining = current.filter((m) => m !== modelId);
    if (provider.defaultModelId === modelId && remaining.length === 0) {
      setError(t('settings.b.modelSettingsPane.keepAtLeastOneModelSetA'));
      return;
    }
    await patchSavedProvider(provider, {
      models: remaining,
      defaultModelId:
        provider.defaultModelId === modelId ? (remaining[0] ?? '') : provider.defaultModelId,
    });
  };

  const handleAddManualModel = async (provider: ProviderConfigPublic, modelId: string) => {
    const current = modelsOfProvider(provider);
    if (current.includes(modelId)) return;
    await patchSavedProvider(provider, { models: [...current, modelId] });
  };

  /**
   * 模型生效协议：只写 modelProtocols（整体替换语义），选默认面即删掉覆盖。
   * 补丁不带 faces，存储层保留原有协议面，避免这里误删供应商的多面配置。
   */
  const handleSetModelProtocol = async (
    provider: ProviderConfigPublic,
    modelId: string,
    protocol: ProviderProtocol | null,
  ) => {
    resetMessages();
    try {
      const bridge = requireBridge();
      const nextProtocols = buildModelProtocols(provider, modelId, protocol);
      await bridge.saveProviderConfig({
        ...buildProviderPatchInput(provider, {}),
        // 清空时显式传空对象：存储层用 COALESCE，省略字段会保留旧归属。
        modelProtocols: nextProtocols,
      });
      await onRefreshProviders();
    } catch (err) {
      setError(err);
    }
  };

  // 变更面板确认：按勾选加入/退役，一次写库，面板随即关闭；写库规则集中在纯净函数里可单测。
  const handleConfirmRefreshChanges = async () => {
    if (!changePanel) return;
    const { provider, addSelected, retireSelected } = changePanel;
    const next = applyRefreshChanges(provider, addSelected, retireSelected);
    if (!next) {
      setError(t('settings.b.modelSettingsPane.keepAtLeastOneModelThisSelection'));
      return;
    }
    await patchSavedProvider(provider, next);
    setChangePanel(null);
    setNotice(
      addSelected.length + retireSelected.length === 0
        ? t('settings.b.modelSettingsPane.noChangesSelected')
        : t('settings.b.modelSettingsPane.addedModelsAndRetired', { p1: addSelected.length, p2: retireSelected.length }),
    );
  };

  const handleRefreshModels = async (provider: ProviderConfigPublic) => {
    resetMessages();
    setRefreshingId(provider.id);
    setRefreshMessages((prev) => {
      const clone = { ...prev };
      delete clone[provider.id];
      return clone;
    });

    // 刷新结果统一收口：成员列表不动，差异交给变更面板；只有真出现新增/退役才弹。
    const applyFetched = async (fetched: ModelMetadata[], fallbackMessage?: string) => {
      if (fetched.length > 0) {
        setFetchedModelsMap((prev) => ({ ...prev, [provider.id]: fetched }));
      }
      await onRefreshModels(provider.id);
      const diff = computeRefreshDiff(provider, fetched);
      const total = diff.added.length + diff.retired.length;
      setRefreshMessages((prev) => ({
        ...prev,
        [provider.id]:
          fetched.length === 0
            ? (fallbackMessage ?? t('settings.b.modelSettingsPane.connectionSucceededButTheEndpointReturnedNo'))
            : total > 0
              ? t('settings.b.modelSettingsPane.theEndpointReportedModelsNewAndRetired', { p1: fetched.length, p2: diff.added.length, p3: diff.retired.length })
              : t('settings.b.modelSettingsPane.theEndpointReportedModelsMatchingYourAvailable', { p1: fetched.length }),
      }));
      if (total > 0) {
        setChangePanel({
          provider,
          diff,
          addSelected: [],
          retireSelected: defaultRetireSelection(provider, diff.retired),
          open: true,
        });
      } else {
        // 无变更时清掉上一次的待处理差异，避免入口指向过期数据。
        setChangePanel((prev) => (prev?.provider.id === provider.id ? null : prev));
      }
    };

    try {
      // 宿主接口优先；宿主未装该能力时降级到连接测试的拉取路径。
      const bridge = getBridgeOrNull();
      if (typeof bridge?.refreshProviderModels === 'function') {
        const res = await bridge.refreshProviderModels(provider.id);
        if (res.ok) {
          await applyFetched(Array.isArray(res.models) ? res.models : []);
        } else {
          setRefreshMessages((prev) => ({
            ...prev,
            [provider.id]: res.message?.trim() || t('settings.b.modelSettingsPane.couldNotRefreshModelsYourExistingModels'),
          }));
        }
        return;
      }

      // 宿主未提供 refreshProviderModels 时，沿用连接测试的拉取路径。
      if (!provider.hasApiKey && !isLocalEndpoint(provider.baseUrl)) {
        setRefreshMessages((prev) => ({
          ...prev,
          [provider.id]: t('settings.b.modelSettingsPane.setAnApiKeyForThisEndpoint'),
        }));
        return;
      }
      const res = await runConnectionTest({
        providerId: provider.id,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        ...(provider.defaultModelId.trim() ? { modelId: provider.defaultModelId.trim() } : {}),
        authMode: provider.authMode ?? null,
        requestIdentity: provider.requestIdentity ?? 'default',
        ...(provider.faces && provider.faces.length > 0 ? { faces: provider.faces } : {}),
      });
      if (res.ok) {
        await applyFetched(Array.isArray(res.models) ? res.models : []);
      } else {
        setRefreshMessages((prev) => ({
          ...prev,
          [provider.id]: t('settings.b.modelSettingsPane.couldNotRefreshModels', { p1: res.message }),
        }));
      }
    } catch (err) {
      setError(err);
      setRefreshMessages((prev) => ({
        ...prev,
        [provider.id]: t('settings.b.modelSettingsPane.couldNotRefreshModelsYourExistingModels'),
      }));
    } finally {
      setRefreshingId(null);
    }
  };

  // 「模型」列表只放用户选中的成员：未选中的候选一律不进入这个列表（避免视觉污染）。
  const mergedModelsFor = (provider: ProviderConfigPublic): MergedModelRow[] =>
    buildMemberModelRows(provider, modelMetadata, fetchedModelsMap[provider.id] ?? []);

  const existingByPreset = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const { presetId, id } of providers) {
      if (!presetId) continue;
      const ids = map.get(presetId);
      if (ids) ids.push(id);
      else map.set(presetId, [id]);
    }
    return map;
  }, [providers]);

  const formPreset = draft?.presetId ? getProviderPreset(draft.presetId) : undefined;
  const formTestConn = draft ? connStatus[draft.id] : undefined;

  const renderHeader = () => (
    // 返回入口统一放在标题左侧；整页设置已收于全站纯净顶框之下。
    <div className="flex items-center gap-2 min-h-[36px]">
      {view === 'catalog' && providers.length > 0 ? (
        <Button
          size="md"
          variant="secondary"
          leftIcon={<ArrowLeft className="icon-16" aria-hidden="true" />}
          onClick={() => setView('providers')}
          className="min-h-[36px] shrink-0"
        >
          {t('settings.b.modelSettingsPane.backToProviders')}
        </Button>
      ) : null}
      {view === 'form' ? (
        <Button
          size="md"
          variant="secondary"
          leftIcon={<ArrowLeft className="icon-16" aria-hidden="true" />}
          onClick={handleBack}
          className="min-h-[36px] shrink-0"
        >
          {returnView === 'catalog' ? t('settings.b.modelSettingsPane.backToCatalog') : t('settings.b.modelSettingsPane.backToProviders')}
        </Button>
      ) : null}
      <h2 className="m-0 flex-1 min-w-0 text-[length:var(--fs-lg)] font-semibold truncate">{t('settings.b.modelSettingsPane.modelsAndProviders')}</h2>
    </div>
  );

  const renderMessages = () => (
    <>
      {error ? <ErrorBanner error={error} onDismiss={() => setError(null)} /> : null}
      {notice ? (
        <div
          role="status"
          className="px-3 py-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-primary)]"
        >
          {notice}
        </div>
      ) : null}
    </>
  );

  const renderCatalog = () => {

    return (
      <ModelCatalogGrid
        existingByPreset={existingByPreset}
        onPickPreset={pickCatalogPreset}
        onOpenExisting={openExistingProvider}
        onPickCustom={() => openForm(newCustomDraft(providers), 'catalog')}
      />
    );
  };

  const renderProviderList = () => {
    const providerItems = providers.map((provider) => ({
      id: `provider:${provider.id}`,
      label: provider.name,
      description: [provider.defaultModelId, provider.protocol].filter(Boolean).join(' · '),
      icon: (
        <BrandLogo
          brand={brandOf({
            baseUrl: provider.baseUrl,
            name: provider.name,
            presetId: provider.presetId,
            protocol: provider.protocol,
          })}
          customIcon={provider.customIcon}
          size={18}
        />
      ),
      badge: settings.defaultProviderId === provider.id
        ? <span className={BADGE}>{t('settings.b.modelSettingsPane.default')}</span>
        : null,
      keywords: `${provider.name} ${provider.baseUrl} ${provider.presetId ?? ''} ${provider.protocol}`,
    }));
    const routeItems = settings.modelRouteGroups.map((group) => ({
      id: `route:${group.id}`,
      label: group.name,
      description: t('settings.b.modelRouteGroupsCard.routeGroupSummary', {
        p1: group.members.length,
        p2: group.cooldownSec,
      }),
      icon: <Route className="icon-16 text-[var(--status-auto)]" aria-hidden="true" />,
      keywords: `${group.name} ${group.members.map((member) => member.modelId).join(' ')}`,
    }));
    const sections = [
      {
        id: 'providers',
        label: t('settings.b.modelSettingsPane.connectedProviders'),
        items: providerItems,
      },
      {
        id: 'route-groups',
        label: t('settings.b.modelSettingsPane.routeGroupsSection'),
        action: onSaveRouteGroups ? (
          <Button
            size="sm"
            variant="ghost"
            leftIcon={<Plus className="icon-12" aria-hidden="true" />}
            onClick={startRouteGroupCreate}
          >
            {t('settings.b.modelSettingsPane.newRouteGroup')}
          </Button>
        ) : undefined,
        items: routeItems,
      },
    ];

    return (
      <MasterDetailLayout
        listLabel={t('settings.b.modelSettingsPane.modelsAndProviders')}
        searchPlaceholder={t('settings.b.modelSettingsPane.searchProvidersOrRouteGroups')}
        items={[]}
        sections={sections}
        selectedId={masterSelectedId}
        detailOpen={routeCreating}
        onDetailClose={() => setRouteCreating(false)}
        listWidthClassName="min-[880px]:w-[296px]"
        onSelect={(id) => {
          if (id.startsWith('provider:')) {
            const provider = providers.find((item) => `provider:${item.id}` === id);
            if (provider) handleSelectProvider(provider);
            return;
          }
          if (id.startsWith('route:')) handleSelectRouteGroup(id.slice('route:'.length));
        }}
        createAction={{
          label: t('settings.b.modelSettingsPane.addProvider'),
          variant: 'primary',
          onClick: handleAddProvider,
        }}
        renderDetail={() => {
          if (routeDetailActive && onSaveRouteGroups) {
            return (
              <ModelRouteGroupDetailPane
                key={routeCreating ? '__new__' : selectedRouteGroup?.id}
                groups={settings.modelRouteGroups}
                group={routeCreating ? null : selectedRouteGroup}
                providers={providers}
                modelMetadata={modelMetadata}
                onSave={onSaveRouteGroups}
                onSaved={(groupId) => {
                  setRouteCreating(false);
                  setSelectedRouteGroupId(groupId);
                  setNotice(t('settings.b.modelRouteGroupsCard.routeGroupSaved'));
                }}
                onDeleted={() => {
                  setRouteCreating(false);
                  setSelectedRouteGroupId(null);
                  setNotice(t('settings.b.modelRouteGroupsCard.routeGroupDeleted'));
                }}
              />
            );
          }
          if (!selectedProvider) {
            return (
              <div className="py-6 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                {t('settings.b.modelSettingsPane.selectAProviderToViewItsSettings')}
              </div>
            );
          }
          return (
            <ProviderDetailPane
              onRefreshProviders={onRefreshProviders}
              key={selectedProvider.id}
              provider={selectedProvider}
              isCurrentDefault={
                settings.defaultProviderId === selectedProvider.id &&
                (!settings.defaultModelId || settings.defaultModelId === selectedProvider.defaultModelId)
              }
              models={mergedModelsFor(selectedProvider)}
              conn={connStatus[selectedProvider.id]}
              refreshing={refreshingId === selectedProvider.id}
              testing={testing}
              deleting={deleting}
              clearingKey={savingKey}
              manualOnly={getProviderPreset(selectedProvider.presetId ?? '')?.catalogPolicy === 'manual-only'}
              helpUrl={
                (() => {
                  // 帮助文档可能是外链，非 https 不渲染，避免出现假链接。
                  const raw = getProviderPreset(selectedProvider.presetId ?? '')?.helpUrl;
                  if (!raw) return null;
                  try {
                    return new URL(raw).protocol === 'https:' ? raw : null;
                  } catch {
                    return null;
                  }
                })()
              }
              refreshMessage={refreshMessages[selectedProvider.id] ?? null}
              pendingChangeCount={
                changePanel && changePanel.provider.id === selectedProvider.id
                  ? changePanel.diff.added.length + changePanel.diff.retired.length
                  : 0
              }
              onReviewRefreshChanges={() =>
                setChangePanel((prev) => (prev ? { ...prev, open: true } : prev))
              }
              onAddAnotherPreset={() => {
                const preset = getProviderPreset(selectedProvider.presetId ?? '');
                if (preset) openForm(newDraftFromPreset(preset, 0, providers), 'providers');
              }}
              onEdit={() =>
                openForm(fromProviderRecord(selectedProvider), 'providers')
              }
              onTest={() => void handleTestSaved(selectedProvider)}
              onDelete={() => void handleDeleteProvider(selectedProvider)}
              onClearKey={() => void handleDeleteKey(selectedProvider)}
              onSetDefaultProvider={() => void handleSetProviderDefault(selectedProvider)}
              onRefreshModels={() => void handleRefreshModels(selectedProvider)}
              onAddModel={(modelId) => void handleAddManualModel(selectedProvider, modelId)}
              onRemoveModel={(modelId) => void handleRemoveModel(selectedProvider, modelId)}
              onSetDefaultModel={(modelId) => void handleSetDefaultModel(selectedProvider, modelId)}
              onSetModelProtocol={(modelId, protocol) =>
                void handleSetModelProtocol(selectedProvider, modelId, protocol)
              }
              onSaveModelOptions={(modelId, config) =>
                handleSaveModelOptions(selectedProvider, modelId, config)
              }
            />
          );
        }}
        emptyDetail={
          <div className="py-6 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
            {t('settings.b.modelSettingsPane.selectAProviderToViewItsSettings')}
          </div>
        }
      />
    );
  };

  const renderForm = () => {
    if (!draft) return null;
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <BrandLogo
            brand={brandOf({
              baseUrl: draft.baseUrl,
              name: draft.name,
              presetId: draft.presetId,
              protocol: draft.protocol,
            })}
            customIcon={draft.customIcon}
            size={18}
          />
          <h3 className="m-0 text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)] truncate">
            {draft.isNew ? t('settings.b.modelSettingsPane.connectProvider') : t('settings.b.modelSettingsPane.editProvider')}
          </h3>
        </div>
        <ProviderFormFields
          draft={draft}
          preset={formPreset}
          errors={errors}
          apiKeyInput={apiKeyInput}
          keyVisible={keyVisible}
          keyConfigured={Boolean(draftRecord?.hasApiKey)}
          testing={testing}
          saving={saving}
          testResult={
            formTestConn
              ? {
                  ok: formTestConn.state === 'connected',
                  state:
                    formTestConn.state === 'connected'
                      ? 'connected'
                      : formTestConn.state === 'testing'
                        ? 'testing'
                        : 'failed',
                  text: formTestConn.text,
                  message: formTestConn.message,
                }
              : null
          }
          onPatch={patchDraft}
          onApiKeyInput={handleApiKeyInput}
          onToggleKeyVisible={() => setKeyVisible((v) => !v)}
          onProtocolChange={handleProtocolChange}
          onTest={() => void handleTestDraft()}
          onSave={() => void handleSave()}
          onFetchModels={() => void handleFetchDraftModels()}
          fetchingModels={fetchingModels}
          probe={probeResult}
          probing={probing}
          onProbe={() => void handleProbeProtocols()}
          onAddFace={handleAddFace}
          onRemoveFace={handleRemoveFace}
          onFaceAddress={handleFaceAddress}
          onFaceUpdate={handleFaceUpdate}
          onAddManualFace={handleAddManualFace}
        />
      </div>
    );
  };

  const allModelsSelected = Boolean(
    modelChoices && modelChoices.selected.length === modelChoices.models.length,
  );

  // 三处高危动作共用一个确认弹窗：文案与后果说明沿用原提示语，取消/关闭即维持现状。
  const confirmMeta = (() => {
    if (!pendingConfirm) return null;
    if (pendingConfirm.kind === 'discard') {
      const { action } = pendingConfirm;
      return {
        title: t('settings.b.modelSettingsPane.discardUnsavedChanges'),
        description: t('settings.b.modelSettingsPane.discardYourUnsavedChangesAndLeave'),
        confirmLabel: t('settings.b.modelSettingsPane.discardChanges'),
        onConfirm: () => {
          setPendingConfirm(null);
          action();
        },
      };
    }
    const { provider } = pendingConfirm;
    if (pendingConfirm.kind === 'clearKey') {
      return {
        title: t('settings.b.modelSettingsPane.clearApiKey'),
        description: t('settings.b.modelSettingsPane.clearTheSavedApiKeyForThis', { p1: provider.name || provider.id }),
        confirmLabel: t('settings.b.modelSettingsPane.clear'),
        onConfirm: () => {
          setPendingConfirm(null);
          void confirmDeleteKey(provider);
        },
      };
    }
    return {
      title: t('settings.b.modelSettingsPane.deleteProvider'),
      description: t('settings.b.modelSettingsPane.deleteAndItsSavedApiKeyThis', { p1: provider.name || provider.id }),
      confirmLabel: t('settings.b.modelSettingsPane.delete'),
      onConfirm: () => {
        setPendingConfirm(null);
        void confirmDeleteProvider(provider);
      },
    };
  })();

  return (
    <section className="space-y-4">
      {renderHeader()}
      {renderMessages()}
      {view === 'catalog' ? renderCatalog() : null}
      {view === 'providers' ? renderProviderList() : null}
      {view === 'form' ? renderForm() : null}

      <ModalDialog
        open={Boolean(modelChoices)}
        onOpenChange={(open) => {
          if (!open) setModelChoices(null);
        }}
        title={t('settings.b.modelSettingsPane.chooseModelsToAdd')}
        maxWidthClass="max-w-[560px]"
        footer={
          <>
            <Button size="sm" variant="secondary" onClick={() => setModelChoices(null)}>
              {t('settings.b.modelSettingsPane.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => void confirmFetchedModels()}
            >
              {t('settings.b.modelSettingsPane.addSelectedModels')}
            </Button>
          </>
        }
      >
        {modelChoices ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <span>
                {t('settings.b.modelSettingsPane.catalogModelCounts', { count: modelChoices.models.length, selected: modelChoices.selected.length })}
              </span>
              <button
                type="button"
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer px-1 py-0.5"
                onClick={() =>
                  setModelChoices((prev) =>
                    prev
                      ? {
                          ...prev,
                          selected: allModelsSelected ? [] : prev.models.map((m) => m.modelId),
                        }
                      : prev,
                  )
                }
              >
                {allModelsSelected ? t('settings.b.modelSettingsPane.deselectAll') : t('settings.b.modelSettingsPane.selectAll')}
              </button>
            </div>
            <div className="max-h-[360px] overflow-y-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
              {modelChoices.models.map((model) => {
                const checked = modelChoices.selected.includes(model.modelId);
                return (
                  <label
                    key={model.modelId}
                    className="flex items-start gap-2 px-3 py-2 cursor-pointer hover:bg-[var(--bg-hover)]"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) =>
                        setModelChoices((prev) => {
                          if (!prev) return prev;
                          const selected = event.target.checked
                            ? [...prev.selected, model.modelId]
                            : prev.selected.filter((id) => id !== model.modelId);
                          return { ...prev, selected };
                        })
                      }
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                        {model.displayName}
                      </span>
                      {model.displayName !== model.modelId ? (
                        <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)] font-[family-name:var(--font-mono)] break-all">
                          {model.modelId}
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={Boolean(changePanel?.open)}
        onOpenChange={(open) => {
          if (!open) setChangePanel((prev) => (prev ? { ...prev, open: false } : prev));
        }}
        title={t('settings.b.modelSettingsPane.reviewModelChanges')}
        maxWidthClass="max-w-[560px]"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setChangePanel((prev) => (prev ? { ...prev, open: false } : prev))}
            >
              {t('settings.b.modelSettingsPane.later')}
            </Button>
            <Button size="sm" variant="primary" onClick={() => void handleConfirmRefreshChanges()}>
              {t('settings.b.modelSettingsPane.applyChanges')}
            </Button>
          </>
        }
      >
        {changePanel ? (
          <div className="space-y-4">
            {changePanel.diff.added.length > 0 ? (
              <section aria-label={t('settings.b.modelSettingsPane.newModels')} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  <span>
                    {t('settings.b.modelSettingsPane.newModelCounts', { count: changePanel.diff.added.length, selected: changePanel.addSelected.length })}
                  </span>
                  <button
                    type="button"
                    className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer px-1 py-0.5"
                    onClick={() =>
                      setChangePanel((prev) =>
                        prev
                          ? {
                              ...prev,
                              addSelected:
                                prev.addSelected.length === prev.diff.added.length
                                  ? []
                                  : prev.diff.added.map((meta) => meta.modelId),
                            }
                          : prev,
                      )
                    }
                  >
                    {changePanel.addSelected.length === changePanel.diff.added.length
                      ? t('settings.b.modelSettingsPane.deselectAll')
                      : t('settings.b.modelSettingsPane.selectAll')}
                  </button>
                </div>
                <div className="max-h-[260px] overflow-y-auto thin-scrollbar rounded-[var(--radius-panel)] border border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                  {changePanel.diff.added.map((meta) => {
                    const checked = changePanel.addSelected.includes(meta.modelId);
                    return (
                      <label
                        key={meta.modelId}
                        className="flex items-start gap-2 px-3 py-2 cursor-pointer hover:bg-[var(--bg-hover)]"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) =>
                            setChangePanel((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    addSelected: event.target.checked
                                      ? [...prev.addSelected, meta.modelId]
                                      : prev.addSelected.filter((id) => id !== meta.modelId),
                                  }
                                : prev,
                            )
                          }
                          className="mt-0.5"
                        />
                        <span className="min-w-0">
                          <span className="block text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                            {meta.displayName}
                          </span>
                          {meta.displayName !== meta.modelId ? (
                            <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)] font-[family-name:var(--font-mono)] break-all">
                              {meta.modelId}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {changePanel.diff.retired.length > 0 ? (
              <section aria-label={t('settings.b.modelSettingsPane.retiredModels')} className="space-y-1.5">
                <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                  {t('settings.b.modelSettingsPane.retiredModelCount', { count: changePanel.diff.retired.length })}
                </div>
                <div className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]">
                  {changePanel.diff.retired.map((modelId) => {
                    const isDefault = modelId === changePanel.provider.defaultModelId;
                    const checked = changePanel.retireSelected.includes(modelId);
                    return (
                      <label
                        key={modelId}
                        className={[
                          'flex items-start gap-2 px-3 py-2',
                          isDefault
                            ? 'opacity-70 cursor-not-allowed'
                            : 'cursor-pointer hover:bg-[var(--bg-hover)]',
                        ].join(' ')}
                      >
                        <input
                          type="checkbox"
                          checked={checked && !isDefault}
                          disabled={isDefault}
                          onChange={(event) =>
                            setChangePanel((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    retireSelected: event.target.checked
                                      ? [...prev.retireSelected, modelId]
                                      : prev.retireSelected.filter((id) => id !== modelId),
                                  }
                                : prev,
                            )
                          }
                          className="mt-0.5"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-[length:var(--fs-sm)] font-[family-name:var(--font-mono)] text-[var(--text-primary)] break-all">
                            {modelId}
                          </span>
                          {isDefault ? (
                            <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                              {t('settings.b.modelSettingsPane.setADifferentDefaultBeforeRetiringThis')}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>
            ) : null}
          </div>
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={Boolean(confirmMeta)}
        onOpenChange={(open) => {
          if (!open) setPendingConfirm(null);
        }}
        title={confirmMeta?.title ?? ''}
        description={confirmMeta?.description}
        footer={
          <>
            <Button size="sm" variant="secondary" onClick={() => setPendingConfirm(null)}>
              {t('settings.b.modelSettingsPane.cancel')}
            </Button>
            <Button size="sm" variant="danger" onClick={() => confirmMeta?.onConfirm()}>
              {confirmMeta?.confirmLabel ?? t('settings.b.modelSettingsPane.confirm')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </section>
  );
};
