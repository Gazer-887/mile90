import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useState } from 'react';
import { Plus, RotateCcw, X } from 'lucide-react';
import type { ProviderConfigPublic } from '@shared/contracts';
import {
  clearAllOverrides,
  clearOverride,
  defaultModelOptionConfig,
  effectiveModelOptions,
  freezeRecommendationToManual,
  hasOverride,
  unfreezeRecommendation,
} from '@shared/model-config/options';
import { protocolToModelApiFormat } from '@shared/model-config/protocol-map';
import { loadReference, resolveModelConfig } from '@shared/model-config/reference';
import type {
  ModelCapabilityKey,
  ModelInputModality,
  ModelOptionConfig,
  ModelOptionField,
  ModelReference,
  ResolvedModelConfig,
} from '@shared/model-config/types';
import { MODEL_INPUT_MODALITIES } from '@shared/model-config/types';
import type { ModelPricingOverride, PricingSnapshot } from '@shared/model-pricing';
import { ModelPricingFields, hasPricingOverrideContent, isValidPricingOverride, type useModelPricing } from './ModelPricingFields';
import { effectiveModelFace } from './ProviderDraft';
import { PaneSwitch } from './PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';

export interface ModelOptionsEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider: ProviderConfigPublic;
  modelId: string;
  onSave: (config: ModelOptionConfig) => Promise<void>;
  pricing?: {
    status: ReturnType<typeof useModelPricing>['status'];
    apiPricing: PricingSnapshot | null;
    override: ModelPricingOverride | null;
    onRetry: () => void;
    onSave: (override: ModelPricingOverride | null) => Promise<void>;
  };
}

const CAPABILITY_LABELS: Array<{ key: ModelCapabilityKey; label: string }> = [
  { key: 'toolCall', get label() { return translateSetting('settings.b.modelOptionsEditor.toolCalling'); } },
  { key: 'jsonSchemaOutput', get label() { return translateSetting('settings.b.modelOptionsEditor.jsonOutput'); } },
  { key: 'nativeWebSearch', get label() { return translateSetting('settings.b.modelOptionsEditor.nativeWebSearch'); } },
  { key: 'midConversationSystem', get label() { return translateSetting('settings.b.modelOptionsEditor.midConversationSystemMessages'); } },
];

const MODALITY_LABELS: Record<ModelInputModality, string> = {
  get text() { return translateSetting('settings.b.modelOptionsEditor.text'); },
  get image() { return translateSetting('settings.b.modelOptionsEditor.image'); },
  get video() { return translateSetting('settings.b.modelOptionsEditor.video'); },
  get audio() { return translateSetting('settings.b.modelOptionsEditor.audio'); },
  pdf: 'PDF',
};

const FIELD_LABELS: Record<string, string> = {
  get contextWindow() { return translateSetting('settings.b.modelOptionsEditor.contextWindow'); },
  get maxOutputTokens() { return translateSetting('settings.b.modelOptionsEditor.outputLimit'); },
};

const SECTION_SUMMARY =
  'cursor-pointer select-none text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] py-1';
const INPUT_CLASS =
  'min-h-[32px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 text-[length:var(--fs-sm)] text-[var(--text-primary)] resize-none thin-scrollbar focus:border-[var(--focus-ring)] focus:outline-none';

function sourceTag(
  draft: ModelOptionConfig,
  recommendation: ResolvedModelConfig | null,
  field: ModelOptionField,
): string {
  if (hasOverride(draft.overrides, field)) return translateSetting('settings.b.modelOptionsEditor.manual');
  if (draft.smart && recommendation?.[field] != null) return translateSetting('settings.b.modelOptionsEditor.recommended');
  return translateSetting('settings.b.modelOptionsEditor.notSet');
}

export const ModelOptionsEditor: React.FC<ModelOptionsEditorProps> = ({
  open,
  onOpenChange,
  provider,
  modelId,
  onSave,
  pricing,
}) => {
  const { t } = useI18n();
  const [reference, setReference] = useState<ModelReference | null>(null);
  const [draft, setDraft] = useState<ModelOptionConfig>(defaultModelOptionConfig);
  const savedOptions = React.useRef(draft);
  const [pricingChange, setPricingChange] = useState<ModelPricingOverride | null>();
  const pricingValue = pricingChange === undefined ? pricing?.override ?? null : pricingChange;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newLevel, setNewLevel] = useState('');
  const [levelError, setLevelError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const errorRef = React.useRef<HTMLParagraphElement | null>(null);
  const [previewLevel, setPreviewLevel] = useState<string | null>(null);
  const [previewMax, setPreviewMax] = useState('');
  const [previewJson, setPreviewJson] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const initialOptions = provider.modelOptions?.[modelId] ?? defaultModelOptionConfig();
    setDraft(initialOptions);
    savedOptions.current = initialOptions;
    setPricingChange(undefined);
    setError(null);
    setNewLevel('');
    setLevelError(null);
    setConfirmClear(false);
    setPreviewJson(null);
    setPreviewError(null);
    setPreviewLevel(null);
    setPreviewMax('');
    let alive = true;
    loadReference()
      .then((ref) => {
        if (alive) setReference(ref);
      })
      .catch(() => {
        // 参考数据不可用时仅手动值可用。
      });
    return () => {
      alive = false;
    };
  }, [open, provider.id, modelId]);

  const face = effectiveModelFace(provider, modelId);
  const baseUrl = face?.baseUrl;
  const apiFormat = face ? protocolToModelApiFormat(face.protocol) : null;
  const recommendation = useMemo(
    () =>
      apiFormat && reference && baseUrl
        ? resolveModelConfig(reference, {
            modelId,
            baseUrl,
            apiFormat,
          })
        : null,
    [apiFormat, reference, modelId, baseUrl],
  );
  const effective = useMemo(
    () => effectiveModelOptions(draft, recommendation),
    [draft, recommendation],
  );

  const setOverride = (field: ModelOptionField, value: unknown) => {
    setDraft((prev) => ({
      ...prev,
      overrides: { ...prev.overrides, [field]: value },
    }));
  };

  const toggleSmart = () => {
    setError(null);
    if (draft.smart) {
      setDraft(freezeRecommendationToManual(draft, recommendation));
    } else {
      setDraft(unfreezeRecommendation(draft, recommendation));
    }
  };

  const toggleModality = (modality: ModelInputModality) => {
    const current = effective.inputModalities ?? [];
    const next = current.includes(modality)
      ? current.filter((m) => m !== modality)
      : [...current, modality];
    setOverride('inputModalities', next);
  };

  const toggleCapability = (key: ModelCapabilityKey) => {
    const current = effective.capabilities ?? {};
    setOverride('capabilities', { ...current, [key]: current[key] !== true });
  };

  const removeLevel = (level: string) => {
    const current = effective.reasoningLevels ?? [];
    setOverride(
      'reasoningLevels',
      current.filter((l) => l !== level),
    );
  };

  const addLevel = () => {
    const trimmed = newLevel.trim();
    if (!trimmed) {
      setLevelError(t('settings.b.modelOptionsEditor.enterALevel'));
      return;
    }
    if (trimmed.length > 128) {
      setLevelError(t('settings.b.modelOptionsEditor.aLevelCanBeUpTo128'));
      return;
    }
    const current = effective.reasoningLevels ?? [];
    if (current.includes(trimmed)) {
      setLevelError(t('settings.b.modelOptionsEditor.thisLevelAlreadyExists'));
      return;
    }
    setLevelError(null);
    setOverride('reasoningLevels', [...current, trimmed]);
    setNewLevel('');
  };

  const overrideCount = Object.keys(draft.overrides).length;

  // 错误出现在滚动区末尾时引导到视口并聚焦，保证保存失败可感知。
  useEffect(() => {
    if (error && errorRef.current) {
      errorRef.current.scrollIntoView({ block: 'nearest' });
      errorRef.current.focus();
    }
  }, [error]);

  const validateAndSave = async () => {
    setError(null);
    if (!isValidPricingOverride(pricingValue)) {
      setError(t('settings.modelPricing.invalid'));
      return;
    }
    for (const field of ['contextWindow', 'maxOutputTokens'] as const) {
      const value = draft.overrides[field];
      if (value !== undefined && value !== null) {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
          setError(t('settings.b.modelOptionsEditor.mustBeAPositiveInteger', { p1: FIELD_LABELS[field] }));
          return;
        }
      }
    }
    // 自定义映射保存前真实校验（引擎按需懒加载，不入首屏主包）。
    try {
      const { evaluateMapping } = await import('@shared/model-config/cel-mapping');
      const reasoningMap = draft.overrides.reasoningMap;
      if (typeof reasoningMap === 'string' && reasoningMap.trim()) {
        await evaluateMapping(reasoningMap, {
          reasoningLevel: effective.reasoningLevels?.[0] ?? 'high',
        });
      }
      const maxMap = draft.overrides.maxOutputTokensMap;
      if (typeof maxMap === 'string' && maxMap.trim()) {
        await evaluateMapping(maxMap, {
          maxOutputTokens: draft.overrides.maxOutputTokens ?? recommendation?.maxOutputTokens ?? 1024,
        });
      }
    } catch (err) {
      setError(t('settings.b.modelOptionsEditor.invalidMapping', { p1: err instanceof Error ? err.message : String(err) }));
      return;
    }
    setSaving(true);
    try {
      if (draft !== savedOptions.current) {
        await onSave(draft);
        savedOptions.current = draft;
      }
      if (pricing?.status === 'ready' && pricingChange !== undefined) {
        const next = pricingChange && hasPricingOverrideContent(pricingChange)
          ? { ...pricingChange, updatedAt: new Date().toISOString() } : null;
        if (next) {
          if (next.billingMode == null) delete next.billingMode;
          if (next.cacheWriteInputPerMillion == null) delete next.cacheWriteInputPerMillion;
        }
        try {
          await pricing.onSave(next);
          setPricingChange(undefined);
        } catch {
          setError(t('settings.modelPricing.saveFailed'));
          return;
        }
      }
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runPreview = async () => {
    setPreviewBusy(true);
    setPreviewError(null);
    setPreviewJson(null);
    try {
      const { buildRequestPreview } = await import('@shared/model-config/request');
      if (!apiFormat || !baseUrl) {
        setPreviewError(t('settings.b.modelOptionsEditor.thisProtocolDoesNotSupportParameterMapping'));
        return;
      }
      const maxTokens = previewMax.trim() ? Number(previewMax) : null;
      if (maxTokens !== null && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)) {
        setPreviewError(t('settings.b.modelOptionsEditor.theOutputLimitMustBeAPositive'));
        return;
      }
      const preview = await buildRequestPreview({
        apiFormat,
        baseUrl,
        modelId,
        reasoningLevel: previewLevel,
        maxOutputTokens: maxTokens,
        reasoningMap: effective.reasoningMap,
        maxOutputTokensMap: effective.maxOutputTokensMap,
        customHeaders: provider.customHeaders,
      });
      setPreviewJson(JSON.stringify(preview, null, 2));
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  const numericField = (field: 'contextWindow' | 'maxOutputTokens') => {
    const override = draft.overrides[field];
    const recommended = recommendation?.[field];
    return (
      <div className="flex items-center gap-2">
        <span className="w-24 shrink-0 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
          {FIELD_LABELS[field]}
        </span>
        <input
          type="number"
          min={1}
          className={INPUT_CLASS}
          value={override ?? ''}
          placeholder={recommended != null ? String(recommended) : t('settings.b.modelOptionsEditor.notSet')}
          aria-label={FIELD_LABELS[field]}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === '') {
              setDraft((prev) => clearOverride(prev, field));
            } else {
              setOverride(field, Number(raw));
            }
          }}
        />
        <span className="w-12 shrink-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {sourceTag(draft, recommendation, field)}
        </span>
        {hasOverride(draft.overrides, field) ? (
          <IconButton
            label={t('settings.b.modelOptionsEditor.restoreRecommendedValueFor', { p1: FIELD_LABELS[field] })}
            size="sm"
            onClick={() => setDraft((prev) => clearOverride(prev, field))}
          >
            <RotateCcw className="icon-16" aria-hidden="true" />
          </IconButton>
        ) : (
          <span className="w-[30px]" />
        )}
      </div>
    );
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={modelId}
      maxWidthClass="max-w-[640px]"
      footer={
        confirmClear ? (
          <>
            <span className="mr-auto text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {t('settings.b.modelOptionsEditor.resetOverrides', { count: overrideCount })}
            </span>
            <Button variant="secondary" size="sm" onClick={() => setConfirmClear(false)}>
              {t('settings.b.modelOptionsEditor.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => {
                setDraft((prev) => clearAllOverrides(prev));
                setConfirmClear(false);
              }}
            >
              {t('settings.b.modelOptionsEditor.confirmReset')}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="mr-auto"
              disabled={!draft.smart || overrideCount === 0}
              title={
                !draft.smart
                  ? t('settings.b.modelOptionsEditor.manualValuesApplyWhileSmartConfigurationIs')
                  : undefined
              }
              onClick={() => setConfirmClear(true)}
            >
              {t('settings.b.modelOptionsEditor.restoreAllRecommendations')}
            </Button>
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              {t('settings.b.modelOptionsEditor.cancel')}
            </Button>
            <Button variant="primary" loading={saving} onClick={() => void validateAndSave()}>
              {t('settings.b.modelOptionsEditor.save')}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]">
            {t('settings.b.modelOptionsEditor.smartConfiguration')}
          </span>
          <PaneSwitch label={t('settings.b.modelOptionsEditor.smartConfiguration')} checked={draft.smart} onToggle={toggleSmart} />
        </div>

        <div className="flex flex-col gap-2.5">
          {numericField('contextWindow')}
          {numericField('maxOutputTokens')}
        </div>

        {pricing ? (
          <ModelPricingFields
            providerId={provider.id}
            presetId={provider.presetId}
            modelId={modelId}
            value={pricingValue}
            savedOverride={pricing.override}
            status={pricing.status}
            saving={saving}
            apiPricing={pricing.apiPricing}
            onChange={setPricingChange}
            onRetry={pricing.onRetry}
          />
        ) : null}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.b.modelOptionsEditor.inputTypes')}</span>
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {sourceTag(draft, recommendation, 'inputModalities')}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {MODEL_INPUT_MODALITIES.map((modality) => (
              <label
                key={modality}
                className="flex items-center gap-1.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={effective.inputModalities?.includes(modality) ?? false}
                  onChange={() => toggleModality(modality)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                {MODALITY_LABELS[modality]}
              </label>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.b.modelOptionsEditor.capabilities')}</span>
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {sourceTag(draft, recommendation, 'capabilities')}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {CAPABILITY_LABELS.map(({ key, label }) => (
              <label
                key={key}
                className="flex items-center gap-1.5 text-[length:var(--fs-sm)] text-[var(--text-secondary)] cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={effective.capabilities?.[key] === true}
                  onChange={() => toggleCapability(key)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                {label}
              </label>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--fs-sm)] text-[var(--text-primary)]">{t('settings.b.modelOptionsEditor.reasoningLevels')}</span>
            <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {sourceTag(draft, recommendation, 'reasoningLevels')}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(effective.reasoningLevels ?? []).map((level) => (
              <span
                key={level}
                className="inline-flex items-center gap-1 rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] px-2 py-0.5 text-[length:var(--fs-xs)] text-[var(--text-primary)]"
              >
                {level}
                <button
                  type="button"
                  aria-label={t('settings.b.modelOptionsEditor.removeLevel', { p1: level })}
                  className="text-[var(--text-muted)] hover:text-[var(--status-danger)] cursor-pointer"
                  onClick={() => removeLevel(level)}
                >
                  <X className="icon-12" aria-hidden="true" />
                </button>
              </span>
            ))}
            <input
              className={`${INPUT_CLASS} !w-28`}
              value={newLevel}
              placeholder={t('settings.b.modelOptionsEditor.newLevel')}
              aria-label={t('settings.b.modelOptionsEditor.newReasoningLevel')}
              onChange={(e) => setNewLevel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addLevel();
                }
              }}
            />
            <IconButton label={t('settings.b.modelOptionsEditor.addLevel')} size="sm" onClick={addLevel}>
              <Plus className="icon-16" aria-hidden="true" />
            </IconButton>
          </div>
          {levelError ? (
            <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {levelError}
            </p>
          ) : null}
        </div>

        <details className="border-t border-[var(--border-hairline)] pt-2">
          <summary className={SECTION_SUMMARY}>{t('settings.b.modelOptionsEditor.advancedDetails')}</summary>
        <div className="mt-2 flex flex-col gap-3">
        <div>
          <div className={SECTION_SUMMARY}>{t('settings.b.modelOptionsEditor.recommendationSource')}</div>
          {recommendation?.matched ? (
            <div className="mt-1.5 flex flex-col gap-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
              <span>
                {t('settings.b.modelOptionsEditor.revision', { source: recommendation.source?.sourceId ?? t('settings.b.modelOptionsEditor.unknown'), revision: recommendation.source?.revision ?? t('settings.b.modelOptionsEditor.unknown') })}
                {recommendation.source?.templateId ? ` · ${recommendation.source.templateId}` : ''}
              </span>
              <span>
                {t('settings.b.modelOptionsEditor.verification')}
                {recommendation.source?.verifiedBy === 'template-listed' ? t('settings.b.modelOptionsEditor.publicTemplateCatalog') : t('settings.b.modelOptionsEditor.exactRule')}
              </span>
              {recommendation.source?.docUrl ? (
                <a
                  href={recommendation.source.docUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  data-testid="model-source-doc-url"
                  className="break-all text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--text-primary)]"
                >
                  {recommendation.source.docUrl}
                </a>
              ) : null}
              {recommendation.source?.rulePaths.map((path) => (
                <code key={path} className="break-all text-[var(--text-muted)]">
                  {path}
                </code>
              ))}
              <span className="text-[var(--text-muted)]">{recommendation.source?.note}</span>
            </div>
          ) : (
            <p className="mt-1.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.modelOptionsEditor.noPublicDefaultsMatched')}
            </p>
          )}
        </div>

        <div>
          <div className={SECTION_SUMMARY}>{t('settings.b.modelOptionsEditor.parameterMappings')}</div>
          <div className="mt-1.5 flex flex-col gap-2">
            {(
              [
                ['reasoningMap', t('settings.b.modelOptionsEditor.reasoningLevelMapping')],
                ['maxOutputTokensMap', t('settings.b.modelOptionsEditor.outputLimitMapping')],
              ] as const
            ).map(([field, label]) => {
              const override = draft.overrides[field];
              const value =
                override !== undefined
                  ? (override ?? '')
                  : (recommendation?.[field] ?? '');
              return (
                <label key={field} className="flex flex-col gap-1">
                  <span className="flex items-center justify-between text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                    {label}
                    <span className="text-[var(--text-muted)]">
                      {sourceTag(draft, recommendation, field)}
                    </span>
                  </span>
                  <textarea
                    className={`${INPUT_CLASS} min-h-[64px] font-mono text-[length:var(--fs-xs)] leading-normal`}
                    value={value}
                    aria-label={label}
                    spellCheck={false}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setOverride(field, raw === '' ? null : raw);
                    }}
                  />
                </label>
              );
            })}
          </div>
        </div>

        <div>
          <div className={SECTION_SUMMARY}>{t('settings.b.modelOptionsEditor.requestPreviewLocalUnsent')}</div>
          <div className="mt-1.5 flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <SelectMenu
                ariaLabel={t('settings.b.modelOptionsEditor.previewReasoningLevel')}
                className="!w-40"
                value={previewLevel ?? ''}
                options={[
                  { value: '', label: t('settings.b.modelOptionsEditor.noLevelSelected') },
                  ...(effective.reasoningLevels ?? []).map((level) => ({
                    value: level,
                    label: level,
                  })),
                ]}
                onValueChange={(value) => setPreviewLevel(value || null)}
              />
              <input
                type="number"
                min={1}
                className={`${INPUT_CLASS} !w-32`}
                value={previewMax}
                placeholder={t('settings.b.modelOptionsEditor.outputLimit')}
                aria-label={t('settings.b.modelOptionsEditor.previewOutputLimit')}
                onChange={(e) => setPreviewMax(e.target.value)}
              />
              <Button size="sm" loading={previewBusy} onClick={() => void runPreview()}>
                {t('settings.b.modelOptionsEditor.generatePreview')}
              </Button>
            </div>
            {previewError ? (
              <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                {previewError}
              </p>
            ) : null}
            {previewJson ? (
              <pre className="max-h-64 overflow-auto thin-scrollbar rounded-[var(--radius-panel)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] p-2.5 text-[length:var(--fs-xs)] font-mono leading-normal text-[var(--text-primary)]">
                {previewJson}
              </pre>
            ) : null}
          </div>
        </div>
        </div>
        </details>

        {error ? (
          <p
            ref={errorRef}
            tabIndex={-1}
            role="alert"
            className="text-[length:var(--fs-sm)] text-[var(--status-danger)] focus:outline-none"
          >
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
};
