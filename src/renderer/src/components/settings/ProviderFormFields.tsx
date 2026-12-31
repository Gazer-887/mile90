import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { usePrivacyMask } from './usage/privacy-mask';
import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  ExternalLink,
  Plus,
  Radar,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import type { ProviderFacePublic, ProviderProtocol } from '@shared/contracts';
import type { ProviderPreset } from '@shared/provider-presets';
import type { ProbeProviderProtocolsResult } from '@renderer/types/bridge';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { FieldNote } from '@renderer/components/settings/FieldNote';
import { brandOf, describeProviderEndpoint, type ProviderAccessKind } from './BrandLogo';
import { CustomHeadersEditor } from './CustomHeadersEditor';
import { ProviderIconPicker } from './ProviderIconPicker';
import {
  PROTOCOL_LABEL,
  PROTOCOL_OPTIONS,
  customHeaderRecord,
  draftFaces,
  firstErrorField,
  isLocalEndpoint,
  protocolSupportLabel,
  type DraftFieldErrors,
  type ProviderDraft,
  type ProviderFacePatch,
} from '@renderer/components/settings/ProviderDraft';

export type ProbeFace = ProbeProviderProtocolsResult['faces'][number];

export interface ProviderFormFieldsProps {
  draft: ProviderDraft;
  preset?: ProviderPreset;
  errors: DraftFieldErrors;
  apiKeyInput: string;
  keyVisible: boolean;
  keyConfigured: boolean;
  testing: boolean;
  saving: boolean;
  testResult: { ok: boolean; state: 'testing' | 'connected' | 'failed'; text: string; message?: string } | null;
  /** 协议检测结果；null 表示本次编辑还没检测过。候选项只在检测区出现。 */
  probe: { ok: boolean; message: string; faces: ProbeFace[] } | null;
  probing: boolean;
  onPatch: (patch: Partial<ProviderDraft>) => void;
  onApiKeyInput: (value: string) => void;
  onToggleKeyVisible: () => void;
  onProtocolChange: (protocol: ProviderProtocol) => void;
  onTest: () => void;
  onSave: () => void;
  /** 拉取最新模型清单并交给用户多选；不直接写入可用模型。 */
  onFetchModels: () => void;
  fetchingModels: boolean;
  onProbe: () => void;
  /** 把检测到的协议面加入草稿；默认面已承担该协议时不会重复加入。 */
  onAddFace: (face: ProviderFacePublic) => void;
  onRemoveFace: (protocol: ProviderProtocol) => void;
  onFaceAddress: (protocol: ProviderProtocol, baseUrl: string) => void;
  onFaceUpdate?: (protocol: ProviderProtocol, patch: ProviderFacePatch) => void;
  onAddManualFace?: (protocol: ProviderProtocol) => void;
}

const FIELD_BASE =
  'w-full min-h-[36px] px-3 py-1.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border text-[length:var(--fs-sm)] text-[var(--text-primary)] focus:outline-none';

const fieldClass = (invalid: boolean): string =>
  [
    FIELD_BASE,
    invalid
      ? 'border-[var(--status-danger)] focus:border-[var(--status-danger)]'
      : 'border-[var(--border-hairline)] focus:border-[var(--border-strong)]',
  ].join(' ');

const FIELD_LABEL = 'block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]';

const SECTION_SUMMARY =
  'cursor-pointer select-none text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] py-1';

const ACCESS_KIND_KEY: Readonly<Record<ProviderAccessKind,
  | 'settings.providerExtras.endpointAccessOfficialPreset'
  | 'settings.providerExtras.endpointAccessOfficialHost'
  | 'settings.providerExtras.endpointAccessLocal'
  | 'settings.providerExtras.endpointAccessCustom'
  | 'settings.providerExtras.endpointAccessInvalid'
  | 'settings.providerExtras.endpointAccessUnset'>> = {
  'official-preset': 'settings.providerExtras.endpointAccessOfficialPreset',
  'official-host': 'settings.providerExtras.endpointAccessOfficialHost',
  'local-gateway': 'settings.providerExtras.endpointAccessLocal',
  'custom-endpoint': 'settings.providerExtras.endpointAccessCustom',
  'invalid-endpoint': 'settings.providerExtras.endpointAccessInvalid',
  unset: 'settings.providerExtras.endpointAccessUnset',
};

const PROBE_STATE: Record<ProbeFace['state'], { label: string; tone: string }> = {
  available: { get label() { return translateSetting('settings.b.providerFormFields.available'); }, tone: 'text-[var(--status-success)]' },
  'auth-failed': { get label() { return translateSetting('settings.b.providerFormFields.authenticationFailed'); }, tone: 'text-[var(--status-warning)]' },
  absent: { get label() { return translateSetting('settings.b.providerFormFields.notFound'); }, tone: 'text-[var(--text-muted)]' },
  error: { get label() { return translateSetting('settings.b.providerFormFields.detectionFailed'); }, tone: 'text-[var(--status-danger)]' },
};

function probeBadge(face: ProbeFace): { label: string; tone: string } {
  switch (face.confidence) {
    case 'verified':
      return { label: translateSetting('settings.b.providerFormFields.availableVerified'), tone: 'text-[var(--status-success)]' };
    case 'route-hint':
      return { label: translateSetting('settings.b.providerFormFields.possibleRouteTestWithAModel'), tone: 'text-[var(--status-warning)]' };
    case 'auth-or-permission':
      return { label: translateSetting('settings.b.providerFormFields.rejectedByServer'), tone: 'text-[var(--status-warning)]' };
    case 'rate-limited':
      return { label: translateSetting('settings.b.providerFormFields.rateLimited'), tone: 'text-[var(--status-warning)]' };
    case 'absent':
      return { label: translateSetting('settings.b.providerFormFields.notFound'), tone: 'text-[var(--text-muted)]' };
    case 'error':
      return { label: translateSetting('settings.b.providerFormFields.failed'), tone: 'text-[var(--status-danger)]' };
    default:
      return PROBE_STATE[face.state];
  }
}

function probeMetaText(face: ProbeFace): string | null {
  const parts: string[] = [];
  if (face.authModeUsed) {
    parts.push(face.authModeUsed === 'bearer' ? 'Bearer' : face.authModeUsed);
  }
  if (face.endpoint) {
    parts.push(face.endpoint);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** 网络层失败的原生文案（fetch failed 之类）不进正文；原始信息放 title 供排查。 */
function probeMessage(face: ProbeFace): string {
  if (face.state === 'error' && face.httpStatus === null) {
    return translateSetting('settings.b.providerFormFields.couldNotReachTheEndpointCheckThe');
  }
  return face.message;
}

/** 官方 Key 管理页可能是外链；非 https 一律不渲染，避免放置假链接。 */
function safeApiKeyUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export const ProviderFormFields: React.FC<ProviderFormFieldsProps> = ({
  draft,
  preset,
  errors,
  apiKeyInput,
  keyVisible,
  keyConfigured,
  testing,
  saving,
  testResult,
  probe,
  probing,
  onPatch,
  onApiKeyInput,
  onToggleKeyVisible,
  onProtocolChange,
  onTest,
  onSave,
  onFetchModels,
  fetchingModels,
  onProbe,
  onAddFace,
  onRemoveFace,
  onFaceAddress,
  onFaceUpdate,
  onAddManualFace,
}) => {
  const { locale, t } = useI18n();
  const privacy = usePrivacyMask();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const authModeRef = useRef<HTMLButtonElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  const modelRef = useRef<HTMLInputElement | null>(null);
  const keyRef = useRef<HTMLInputElement | null>(null);
  const [iconBusy, setIconBusy] = useState(false);
  const authHeader = draft.protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key';

  // 每次校验都会生成新的 errors 对象，借此把焦点送回首个出错字段。
  useEffect(() => {
    const first = firstErrorField(errors);
    if (!first) return;
    const target =
      first === 'name'
        ? nameRef.current
        : first === 'baseUrl'
          ? urlRef.current
          : first === 'defaultModelId'
            ? modelRef.current
            : first === 'authMode'
              ? authModeRef.current
              : first === 'key'
                ? keyRef.current
                : null;
    target?.focus({ preventScroll: false });
  }, [errors]);

  const keyUrl = safeApiKeyUrl(preset?.apiKeyManagementUrl);
  const keyPlaceholder = keyConfigured
    ? t('settings.b.providerFormFields.configuredLeaveBlankToKeep')
    : isLocalEndpoint(draft.baseUrl)
      ? t('settings.b.providerFormFields.optionalForLocalEndpoints')
      : t('settings.b.providerFormFields.enterApiKey');

  const faces = draftFaces(draft);
  const declared = new Set(faces.map((face) => face.protocol));
  const supportLabel = protocolSupportLabel(faces);
  const extraFaces = faces.slice(1);
  const undeclaredProtocols = PROTOCOL_OPTIONS.filter((opt) => !declared.has(opt.value));
  const declaredProbeFaces = probe ? probe.faces.filter((face) => declared.has(face.protocol)) : [];
  const candidateProbeFaces = probe ? probe.faces.filter((face) => !declared.has(face.protocol)) : [];
  const endpointSummary = describeProviderEndpoint({
    baseUrl: draft.baseUrl,
    presetId: draft.presetId,
    presetCategory: preset?.category ?? null,
    protocol: draft.protocol,
    authMode: draft.authMode,
  });
  const effectiveAuthHeader =
    draft.authMode === 'x-goog-api-key' || draft.authMode === 'x-api-key'
      ? draft.authMode
      : draft.authMode === 'bearer'
        ? 'Bearer'
        : null;
  const endpointHostLabel = endpointSummary.host
    ? (privacy.enabled ? privacy.baseUrl(draft.baseUrl) : endpointSummary.host)
    : endpointSummary.accessKind === 'invalid-endpoint'
      ? t('settings.providerExtras.endpointHostInvalid')
      : t('settings.providerExtras.endpointHostUnset');
  const endpointCredentialLabel =
    endpointSummary.credentialKind === 'local-optional'
      ? t('settings.providerExtras.endpointCredLocal')
      : endpointSummary.credentialKind === 'subscription-key'
        ? t('settings.providerExtras.endpointCredSubscription')
        : effectiveAuthHeader
          ? t('settings.providerExtras.endpointCredApiKeyWithHeader', { header: effectiveAuthHeader })
          : t('settings.providerExtras.endpointCredApiKey');

  const handleFacePatch = (protocol: ProviderProtocol, patch: ProviderFacePatch) => {
    if (onFaceUpdate) {
      onFaceUpdate(protocol, patch);
      return;
    }
    if (protocol === draft.protocol) {
      const next: Partial<ProviderDraft> = {};
      if (patch.baseUrl !== undefined) next.baseUrl = patch.baseUrl;
      if (patch.modelsUrl !== undefined) next.modelsUrl = patch.modelsUrl ?? undefined;
      if (patch.authMode !== undefined) next.authMode = patch.authMode;
      onPatch(next);
      return;
    }
    if (patch.baseUrl !== undefined) {
      onFaceAddress(protocol, patch.baseUrl);
    }
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!iconBusy && !saving) onSave();
      }}
      className="space-y-4"
    >
      {preset?.notes && preset.notes.length > 0 ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--status-warning)]/30 bg-[var(--bg-subtle)] px-3 py-2 space-y-1">
          <div className="text-[length:var(--fs-xs)] font-medium text-[var(--status-warning)]">
            {t('settings.b.providerFormFields.officialTermsOfUse')}
          </div>
          {preset.notes.map((note) => (
            <p
              key={note}
              className="m-0 text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-secondary)]"
            >
              · {note}
            </p>
          ))}
        </div>
      ) : null}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1">
          <label htmlFor="provider-name" className={FIELD_LABEL}>
            {t('settings.b.providerFormFields.name')}
          </label>
          <input
            ref={nameRef}
            id="provider-name"
            type="text"
            autoComplete="off"
            value={draft.name}
            placeholder={t('settings.b.providerFormFields.providerName')}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? 'provider-name-error' : undefined}
            onChange={(e) => onPatch({ name: e.target.value })}
            className={fieldClass(Boolean(errors.name))}
          />
          {errors.name ? (
            <p id="provider-name-error" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {errors.name}
            </p>
          ) : null}
        </div>

        <div className="space-y-1">
          <div className={FIELD_LABEL}>
            {faces.length > 1 ? t('settings.b.providerFormFields.defaultApiFormat') : t('settings.b.providerFormFields.apiFormat')}
          </div>
          <SelectMenu
            ariaLabel={faces.length > 1 ? t('settings.b.providerFormFields.defaultApiFormat') : t('settings.b.providerFormFields.apiFormat')}
            value={draft.protocol}
            options={PROTOCOL_OPTIONS}
            onValueChange={(value) => onProtocolChange(value as ProviderProtocol)}
          />
          {supportLabel ? (
            <p
              className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
              title={new Intl.ListFormat(locale, { style: 'narrow' }).format(
                faces.map((face) => PROTOCOL_LABEL[face.protocol]),
              )}
            >
              {t('settings.b.providerFormFields.supported')} {supportLabel}
            </p>
          ) : null}
        </div>

        {draft.protocol === 'anthropic' || draft.protocol === 'gemini' ? (
          <div className="space-y-1 sm:col-span-2">
            <span className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
              {t('settings.b.providerFormFields.authentication')}
            </span>
            <div
              role="group"
              aria-label={t(draft.protocol === 'gemini' ? 'settings.providerExtras.geminiAuthentication'
                : 'settings.b.providerFormFields.anthropicAuthentication')}
              className="inline-flex items-center gap-1.5"
            >
              {(
                [
                  { value: authHeader, label: authHeader },
                  { value: 'bearer', label: 'Bearer' },
                ] as const
              ).map((option) => {
                const active = draft.authMode === option.value;
                return (
                  <Button
                    key={option.value}
                    ref={option.value === authHeader ? authModeRef : undefined}
                    size="sm"
                    variant={active ? 'primary' : 'secondary'}
                    aria-pressed={active}
                    aria-invalid={errors.authMode ? true : undefined}
                    aria-describedby={errors.authMode ? 'provider-auth-error' : undefined}
                    className="min-h-[36px]"
                    onClick={() => onPatch({ authMode: option.value })}
                  >
                    {option.label}
                  </Button>
                );
              })}
            </div>
            {errors.authMode ? (
              <p id="provider-auth-error" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
                {errors.authMode}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-1 sm:col-span-2">
          <div className="flex items-center gap-1">
            <label htmlFor="provider-base-url" className={FIELD_LABEL}>
              Base URL
            </label>
            {preset?.helpUrl ? (
              <a
                href={preset.helpUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {t('settings.b.providerFormFields.getBaseUrl')}
                <ExternalLink className="icon-12" aria-hidden="true" />
              </a>
            ) : null}
            <FieldNote label={t('settings.b.providerFormFields.aboutEndpointAddresses')}>
              <div>{t('settings.b.providerFormFields.useHttpsForRemoteEndpointsLocalLoopback')}</div>
              <div>{t('settings.b.providerFormFields.omitQueryParametersAndFragmentsRequestsAppend')}</div>
            </FieldNote>
          </div>
          <input
            ref={urlRef}
            id="provider-base-url"
            type={privacy.enabled ? 'password' : 'url'}
            autoComplete="off"
            spellCheck={false}
            value={draft.baseUrl}
            placeholder="https://api.example.com/v1"
            aria-invalid={errors.baseUrl ? true : undefined}
            aria-describedby={errors.baseUrl ? 'provider-base-url-error' : undefined}
            onChange={(e) => onPatch({ baseUrl: e.target.value })}
            className={`${fieldClass(Boolean(errors.baseUrl))} font-[family-name:var(--font-mono)]`}
          />
          {errors.baseUrl ? (
            <p
              id="provider-base-url-error"
              className="text-[length:var(--fs-xs)] text-[var(--status-danger)]"
            >
              {errors.baseUrl}
            </p>
          ) : null}
          <div
            data-testid="provider-endpoint-summary"
            aria-label={t('settings.providerExtras.endpointSummaryLabel')}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
          >
            <span className="min-w-0 truncate">
              <span className="text-[var(--text-muted)]">{t('settings.providerExtras.endpointHost')}：</span>
              <span className="font-[family-name:var(--font-mono)] text-[var(--text-primary)]">{endpointHostLabel}</span>
            </span>
            <span className="shrink-0">
              <span className="text-[var(--text-muted)]">{t('settings.providerExtras.endpointAccessType')}：</span>
              <span className={endpointSummary.accessKind === 'invalid-endpoint' ? 'text-[var(--status-danger)] font-medium' : 'text-[var(--text-primary)]'}>
                {t(ACCESS_KIND_KEY[endpointSummary.accessKind])}
              </span>
            </span>
            <span className="shrink-0">
              <span className="text-[var(--text-muted)]">{t('settings.providerExtras.endpointCredentialType')}：</span>
              <span className="text-[var(--text-primary)]">{endpointCredentialLabel}</span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={draft.trialModelId}
              maxLength={128}
              aria-label={t('settings.providerExtras.trialModel')}
              placeholder={t('settings.providerExtras.trialModelPlaceholder')}
              onChange={event => onPatch({ trialModelId: event.target.value })}
              className={fieldClass(false) + ' !w-auto min-w-0 max-w-full flex-1'}
            />
            <Button
              size="sm"
              variant="secondary"
              loading={probing}
              leftIcon={<Radar className="icon-14" aria-hidden="true" />}
              onClick={onProbe}
              className="min-h-[32px]"
            >
              {t('settings.b.providerFormFields.detectProtocols')}
            </Button>
            <span className="w-full text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.b.providerFormFields.detectionSendsOneMinimalRequestPerCandidate')}
            </span>
          </div>

          {probe ? (
            <section aria-label={t('settings.b.providerFormFields.protocolDetectionResults')} className="space-y-2 pt-1">
              <div
                role="status"
                aria-live="polite"
                className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
              >
                {probe.message}
              </div>
              {probe.ok && declaredProbeFaces.length > 0 ? (
                <div
                  aria-label={t('settings.b.providerFormFields.verifyConfiguredProtocols')}
                  className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3 py-2 space-y-1.5"
                >
                  <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                    {t('settings.b.providerFormFields.verifyConfiguredProtocols')}
                  </div>
                  {declaredProbeFaces.map((face) => {
                    const badge = probeBadge(face);
                    const meta = probeMetaText(face);
                    return (
                      <div key={face.protocol} className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="shrink-0 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]">
                          {PROTOCOL_LABEL[face.protocol]}
                        </span>
                        <span
                          className={`shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] ${badge.tone}`}
                        >
                          {badge.label}
                        </span>
                        <span
                          className="min-w-0 flex-1 text-[length:var(--fs-xs)] text-[var(--text-muted)] break-words"
                          title={face.message}
                        >
                          {probeMessage(face)}
                        </span>
                        {meta ? (
                          <span className="w-full text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-muted)] break-all">
                            {meta}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {probe.ok && candidateProbeFaces.length > 0 ? (
                <div
                  aria-label={t('settings.b.providerFormFields.protocolsAvailableToAdd')}
                  className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)]"
                >
                  {candidateProbeFaces.map((face) => {
                    const badge = probeBadge(face);
                    const meta = probeMetaText(face);
                    const canAdd =
                      face.state === 'available' ||
                      face.state === 'auth-failed' ||
                      face.confidence === 'rate-limited';
                    return (
                      <div
                        key={face.protocol}
                        className="flex flex-wrap items-center gap-2 px-3 py-2 min-w-0"
                      >
                        <span className="shrink-0 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                          {PROTOCOL_LABEL[face.protocol]}
                        </span>
                        <span
                          className={`shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] ${badge.tone}`}
                        >
                          {badge.label}
                        </span>
                        <span
                          className="min-w-0 flex-1 text-[length:var(--fs-xs)] text-[var(--text-muted)] break-words"
                          title={face.message}
                        >
                          {probeMessage(face)}
                        </span>
                        {canAdd ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={t('settings.b.providerFormFields.addProtocol', { p1: PROTOCOL_LABEL[face.protocol] })}
                            onClick={() => onAddFace(face)}
                            className="shrink-0 min-h-[32px]"
                          >
                            {t('settings.b.providerFormFields.add')}
                          </Button>
                        ) : face.state === 'absent' || face.confidence === 'absent' ? (
                          <span className="shrink-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                            {t('settings.b.providerFormFields.cannotAdd')}
                          </span>
                        ) : null}
                        {meta ? (
                          <span className="w-full text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-muted)] break-all">
                            {meta}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>

        <div className="space-y-1 sm:col-span-2">
          <label htmlFor="provider-default-model" className={FIELD_LABEL}>
            {t('settings.b.providerFormFields.defaultModelId')}
          </label>
          <input
            ref={modelRef}
            id="provider-default-model"
            type="text"
            autoComplete="off"
            value={draft.defaultModelId}
            placeholder={preset?.defaultModelPlaceholder ?? t('settings.b.providerFormFields.enterAModelId')}
            aria-invalid={errors.defaultModelId ? true : undefined}
            aria-describedby={errors.defaultModelId ? 'provider-default-model-error' : undefined}
            onChange={(e) => onPatch({ defaultModelId: e.target.value })}
            className={`${fieldClass(Boolean(errors.defaultModelId))} font-[family-name:var(--font-mono)]`}
          />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="sm"
              variant="secondary"
              loading={fetchingModels}
              leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
              onClick={onFetchModels}
            >
              {t('settings.b.providerFormFields.fetchModels')}
            </Button>
          </div>
          {errors.defaultModelId ? (
            <p
              id="provider-default-model-error"
              className="text-[length:var(--fs-xs)] text-[var(--status-danger)]"
            >
              {errors.defaultModelId}
            </p>
          ) : null}
        </div>

        <div className="space-y-1 sm:col-span-2">
          <label htmlFor="provider-api-key" className={FIELD_LABEL}>
            API Key
          </label>
          <div className="flex items-center gap-1.5">
            <input
              ref={keyRef}
              id="provider-api-key"
              type={keyVisible ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              value={apiKeyInput}
              placeholder={keyPlaceholder}
              aria-invalid={errors.key ? true : undefined}
              aria-describedby={errors.key ? 'provider-api-key-error' : undefined}
              onChange={(e) => onApiKeyInput(e.target.value)}
              className={`${fieldClass(Boolean(errors.key))} font-[family-name:var(--font-mono)]`}
            />
            <IconButton
              label={keyVisible ? t('settings.b.providerFormFields.hideApiKey') : t('settings.b.providerFormFields.showApiKey')}
              variant="secondary"
              active={keyVisible}
              aria-pressed={keyVisible}
              aria-controls="provider-api-key"
              onClick={onToggleKeyVisible}
            >
              {keyVisible ? (
                <EyeOff className="icon-16" aria-hidden="true" />
              ) : (
                <Eye className="icon-16" aria-hidden="true" />
              )}
            </IconButton>
          </div>
          {errors.key ? (
            <p id="provider-api-key-error" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">
              {errors.key}
            </p>
          ) : null}
          {keyUrl ? (
            <a
              href={keyUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 min-h-[36px] text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <span>{t('settings.b.providerFormFields.getApiKey')}</span>
              <ExternalLink className="icon-14" aria-hidden="true" />
            </a>
          ) : null}
        </div>
        <div className="sm:col-span-2 space-y-1.5">
          <div className={FIELD_LABEL}>{t('settings.providerExtras.providerIcon')}</div>
          <ProviderIconPicker
            brand={brandOf(draft)}
            baseUrl={draft.baseUrl}
            value={draft.customIcon}
            onChange={customIcon => onPatch({ customIcon })}
            onBusyChange={setIconBusy}
          />
        </div>
      </div>

      {faces[0] ? (
        <details className="border-t border-[var(--border-hairline)] pt-2">
          <summary className={SECTION_SUMMARY}>{t('settings.b.providerFormFields.advancedProtocolSettings')}</summary>
          <div className="mt-2 space-y-3">
            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline gap-2 text-[length:var(--fs-xs)]">
                <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                  {PROTOCOL_LABEL[faces[0].protocol]}
                </span>
                <span className="shrink-0 px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                  {t('settings.b.providerFormFields.default')}
                </span>
                <span className="min-w-0 flex-1 break-all font-[family-name:var(--font-mono)] text-[var(--text-muted)]">
                  {privacy.baseUrl(faces[0].baseUrl) || t('settings.b.providerFormFields.noAddressEntered')}
                </span>
              </div>
              <div className="space-y-1">
                <label htmlFor="provider-face-default-models-url" className={FIELD_LABEL}>
                  {t('settings.b.providerFormFields.modelCatalogUrlOptional')}
                </label>
                <input
                  id="provider-face-default-models-url"
                  type={privacy.enabled ? 'password' : 'url'}
                  autoComplete="off"
                  spellCheck={false}
                  value={draft.modelsUrl ?? ''}
                  placeholder={t('settings.b.providerFormFields.leaveBlankToDeriveModelsFromThe')}
                  onChange={(e) =>
                    handleFacePatch(faces[0].protocol, { modelsUrl: e.target.value })
                  }
                  className={`${fieldClass(false)} font-[family-name:var(--font-mono)]`}
                />
              </div>
            </div>

            {extraFaces.map((face) => {
              const rawFace = draft.faces.find((item) => item.protocol === face.protocol);
              const rawBaseUrl = rawFace?.baseUrl ?? face.baseUrl;
              const rawModelsUrl = rawFace?.modelsUrl ?? face.modelsUrl ?? '';
              return (
                <div
                  key={face.protocol}
                  className="space-y-2 pt-2 border-t border-[var(--border-hairline)]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor={`provider-face-${face.protocol}`} className={FIELD_LABEL}>
                      {PROTOCOL_LABEL[face.protocol]} {t('settings.b.providerFormFields.url')}
                    </label>
                    <div className="flex-1" />
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('settings.b.providerFormFields.removeProtocol', { p1: PROTOCOL_LABEL[face.protocol] })}
                      onClick={() => onRemoveFace(face.protocol)}
                      className="min-h-[32px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                    >
                      {t('settings.b.providerFormFields.remove')}
                    </Button>
                  </div>
                  <input
                    id={`provider-face-${face.protocol}`}
                    type={privacy.enabled ? 'password' : 'url'}
                    autoComplete="off"
                    spellCheck={false}
                    value={rawBaseUrl}
                    placeholder="https://api.example.com"
                    onChange={(e) =>
                      handleFacePatch(face.protocol, { baseUrl: e.target.value })
                    }
                    className={`${fieldClass(false)} font-[family-name:var(--font-mono)]`}
                  />
                  <div className="space-y-1">
                    <label
                      htmlFor={`provider-face-${face.protocol}-models-url`}
                      className={FIELD_LABEL}
                    >
                      {t('settings.b.providerFormFields.modelCatalogUrlOptional')}
                    </label>
                    <input
                      id={`provider-face-${face.protocol}-models-url`}
                      type={privacy.enabled ? 'password' : 'url'}
                      autoComplete="off"
                      spellCheck={false}
                      value={rawModelsUrl}
                      placeholder={t('settings.b.providerFormFields.leaveBlankToDeriveModelsFromThe')}
                      onChange={(e) =>
                        handleFacePatch(face.protocol, { modelsUrl: e.target.value })
                      }
                      className={`${fieldClass(false)} font-[family-name:var(--font-mono)]`}
                    />
                  </div>
                  {face.protocol === 'anthropic' || face.protocol === 'gemini' ? (
                    <div className="space-y-1">
                      <span className={FIELD_LABEL}>{t('settings.b.providerFormFields.authentication')}</span>
                      <div
                        role="group"
                        aria-label={t(face.protocol === 'gemini' ? 'settings.providerExtras.geminiAuthentication'
                          : 'settings.b.providerFormFields.additionalAnthropicProtocolAuthentication')}
                        className="inline-flex items-center gap-1.5"
                      >
                        {(
                          [
                            { value: face.protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key',
                              label: face.protocol === 'gemini' ? 'x-goog-api-key' : 'x-api-key' },
                            { value: 'bearer', label: 'Bearer' },
                          ] as const
                        ).map((option) => {
                          const active = face.authMode === option.value;
                          return (
                            <Button
                              key={option.value}
                              size="sm"
                              variant={active ? 'primary' : 'secondary'}
                              aria-pressed={active}
                              className="min-h-[32px]"
                              onClick={() =>
                                handleFacePatch(face.protocol, { authMode: option.value })
                              }
                            >
                              {option.label}
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}

            {undeclaredProtocols.length > 0 && onAddManualFace ? (
              <div className="space-y-1.5 pt-2 border-t border-[var(--border-hairline)]">
                <span className={FIELD_LABEL}>{t('settings.b.providerFormFields.addAProtocolManually')}</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {undeclaredProtocols.map((opt) => (
                    <Button
                      key={opt.value}
                      size="sm"
                      variant="secondary"
                      leftIcon={<Plus className="icon-14" aria-hidden="true" />}
                      aria-label={t('settings.b.providerFormFields.addProtocolManually', { p1: opt.label })}
                      onClick={() => onAddManualFace(opt.value)}
                      className="min-h-[32px]"
                    >
                      {opt.label}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            <CustomHeadersEditor
              rows={draft.customHeaderRows}
              onChange={rows => onPatch({ customHeaderRows: rows, customHeaders: customHeaderRecord(rows) })}
            />
          </div>
        </details>
      ) : null}

      {testResult ? (
        <div
          role="status"
          aria-live="polite"
          className={[
            'flex items-start gap-2 px-3 py-2 rounded-[var(--radius-control)] border bg-[var(--bg-subtle)] text-[length:var(--fs-xs)]',
            testResult.ok
              ? 'border-[var(--status-success)]/40'
              : testResult.state === 'testing'
                ? 'border-[var(--border-hairline)]'
                : 'border-[var(--status-danger)]/40',
          ].join(' ')}
        >
          {testResult.state === 'testing' ? null : testResult.ok ? (
            <CheckCircle2
              className="icon-16 text-[var(--status-success)] shrink-0 mt-0.5"
              aria-hidden="true"
            />
          ) : (
            <XCircle
              className="icon-16 text-[var(--status-danger)] shrink-0 mt-0.5"
              aria-hidden="true"
            />
          )}
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-[var(--text-primary)]">{testResult.text}</div>
            {testResult.message ? (
              <div className="text-[var(--text-secondary)] break-words">{testResult.message}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button size="sm" variant="ghost" loading={testing} onClick={onTest}>
          {t('settings.b.providerFormFields.testConnection')}
        </Button>
        <div className="flex-1" />
        <Button size="sm" variant="primary" type="submit" loading={saving} disabled={iconBusy}>
          {draft.isNew ? t('settings.b.providerFormFields.saveAndConnect') : t('settings.b.providerFormFields.saveChanges')}
        </Button>
      </div>
    </form>
  );
};
