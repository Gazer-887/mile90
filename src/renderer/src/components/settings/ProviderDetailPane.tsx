import { ProviderAccountPoolSection } from './ProviderAccountPoolSection';
import { t as translateSetting } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { ProviderConfigPublic, ProviderProtocol } from '@shared/contracts';
import { getProviderPreset } from '@shared/provider-presets';
import type { ModelOptionConfig } from '@shared/model-config/types';
import { resolveModelPricing } from '@shared/model-pricing';
import type { ProviderModelVerifyItem } from '@shared/desktop';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { DropdownGroupLabel, DropdownItem, DropdownMenu } from '@renderer/components/ui/DropdownMenu';
import { BrandLogo, brandOf, describeProviderEndpoint, type ProviderAccessKind } from '@renderer/components/settings/BrandLogo';
import { FieldNote } from '@renderer/components/settings/FieldNote';
import { ModelOptionsEditor } from '@renderer/components/settings/ModelOptionsEditor';
import { apiModelPricing, ModelPricingHint, useModelPricing } from './ModelPricingFields';
import { verifyProviderModels } from '@renderer/services/host-bridge';
import { formatCount } from '@renderer/utils/format';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';
import {
  PROTOCOL_LABEL,
  PROTOCOL_OPTIONS,
  PROTOCOL_SHORT,
  declaredProtocols,
  effectiveModelProtocol,
  isLocalEndpoint,
  modelsOfProvider,
  protocolSupportLabel,
  type ConnState,
  type MergedModelRow,
} from '@renderer/components/settings/ProviderDraft';

export interface ProviderDetailPaneProps {
  provider: ProviderConfigPublic;
  isCurrentDefault: boolean;
  models: MergedModelRow[];
  conn: ConnState | undefined;
  refreshing: boolean;
  testing: boolean;
  deleting: boolean;
  clearingKey: boolean;
  manualOnly: boolean;
  helpUrl: string | null;
  refreshMessage: string | null;
  /** 最近一次刷新发现的待处理变更数（新增 + 退役）；0 表示没有可处理项。 */
  pendingChangeCount: number;
  onReviewRefreshChanges: () => void;
  onAddAnotherPreset?: () => void;
  onEdit: () => void;
  onTest: () => void;
  onDelete: () => void;
  onClearKey: () => void;
  onSetDefaultProvider: () => void;
  onRefreshProviders?: () => Promise<void>;
  onRefreshModels: () => void;
  onAddModel: (modelId: string) => void;
  onRemoveModel: (modelId: string) => void;
  onSetDefaultModel: (modelId: string) => void;
  /** 设置模型生效协议；null 表示跟随默认面（删掉模型级覆盖）。 */
  onSetModelProtocol: (modelId: string, protocol: ProviderProtocol | null) => void;
  onSaveModelOptions: (modelId: string, config: ModelOptionConfig) => Promise<void>;
}

const BADGE =
  'px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--accent-soft)] text-[length:var(--fs-count)] text-[var(--text-primary)]';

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

const FACT_ROW = 'grid grid-cols-[88px_minmax(0,1fr)] sm:grid-cols-[104px_minmax(0,1fr)] gap-3 items-baseline py-2.5 border-b border-[var(--border-hairline)]';

type Verification = {
  providerId: string;
  updatedAt: string;
  phase: 'running' | 'stopping' | 'stopped' | 'failed' | 'complete';
  modelIds: Set<string>;
  results: Map<string, ProviderModelVerifyItem>;
};

function ModelVerificationPill({ result, pending }: { result?: ProviderModelVerifyItem; pending: boolean }) {
  const { t } = useI18n();
  const authFailed = result?.status === 401 || result?.status === 403;
  const label = result
    ? t(result.ok ? 'settings.providerExtras.verifiedAvailable'
      : authFailed ? 'settings.providerExtras.verifiedAuthFailed' : 'settings.providerExtras.verifiedUnavailable')
    : pending ? t('settings.providerExtras.verifying') : null;
  if (!label) return null;
  const tone = result?.ok ? 'text-[var(--status-success)]'
    : authFailed ? 'text-[var(--status-warning)]'
      : result ? 'text-[var(--status-danger)]' : 'text-[var(--text-secondary)]';
  return (
    <span
      role="status"
      title={result?.errorMessage}
      className={'px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] tabular-nums ' + tone}
    >
      {label}{result ? ' · ' + t('settings.providerExtras.verificationLatency', { latency: result.latencyMs }) : null}
    </span>
  );
}

/** 供应商没有持久化的启用位，这里只陈述真实可核对的状态。 */
function statusText(
  provider: ProviderConfigPublic,
  conn: ConnState | undefined,
): { text: string; tone: 'normal' | 'warn' | 'ok' | 'danger' } {
  if (conn) {
    if (conn.state === 'testing') return { text: conn.text, tone: 'normal' };
    if (conn.state === 'connected') return { text: conn.text, tone: 'ok' };
    return { text: conn.text, tone: 'danger' };
  }
  if (provider.hasApiKey) return { text: translateSetting('settings.b.providerDetailPane.configured'), tone: 'normal' };
  if (isLocalEndpoint(provider.baseUrl)) return { text: translateSetting('settings.b.providerDetailPane.noKeyNeededForLocalEndpoint'), tone: 'normal' };
  return { text: translateSetting('settings.b.providerDetailPane.apiKeyMissing'), tone: 'warn' };
}

/**
 * 模型行的生效协议徽章：默认显示所属面的协议简称，点开可选「跟随默认」或某个已声明面。
 * 只写 modelProtocols，不在这里暴露地址、modelsUrl 等后端参数。
 */
const ModelProtocolBadge: React.FC<{
  provider: ProviderConfigPublic;
  modelId: string;
  onSelect: (protocol: ProviderProtocol | null) => void;
}> = ({ provider, modelId, onSelect }) => {
  const { t } = useI18n();
  const declared = declaredProtocols(provider);
  const { protocol, overridden } = effectiveModelProtocol(provider, modelId);
  const undeclared = !declared.includes(protocol);
  const source = overridden
    ? t('settings.b.providerDetailPane.modelOverride', { p1: undeclared ? t('settings.b.providerDetailPane.protocolNoLongerConfigured') : '' })
    : t('settings.b.providerDetailPane.providerDefault');
  const title = t('settings.b.providerDetailPane.effectiveProtocol', { p1: PROTOCOL_LABEL[protocol], p2: source });

  return (
    <DropdownMenu
      align="end"
      trigger={
        <button
          type="button"
          aria-label={t('settings.b.providerDetailPane.effectiveProtocolForClickToChange', { p1: modelId, p2: PROTOCOL_LABEL[protocol], p3: source })}
          title={title}
          className="inline-flex items-center gap-1 shrink-0 min-h-[36px] px-2 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] text-[length:var(--fs-count)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <span className="font-medium">{PROTOCOL_SHORT[protocol]}</span>
          {undeclared ? (
            <span className="text-[var(--status-warning)]">{t('settings.b.providerDetailPane.notConfigured')}</span>
          ) : null}
          <ChevronDown className="icon-12" aria-hidden="true" />
        </button>
      }
    >
      <DropdownGroupLabel>{t('settings.b.providerDetailPane.effectiveProtocol2')}</DropdownGroupLabel>
      <DropdownItem
        title={t('settings.b.providerDetailPane.followDefault')}
        subtitle={t('settings.b.providerDetailPane.default', { p1: PROTOCOL_LABEL[provider.protocol] })}
        selected={!overridden}
        onSelect={() => onSelect(null)}
      />
      {declared
        .filter((item) => item !== provider.protocol)
        .map((item) => (
          <DropdownItem
            key={item}
            title={PROTOCOL_LABEL[item]}
            subtitle={t('settings.b.providerDetailPane.additionalProtocol')}
            selected={overridden && protocol === item}
            onSelect={() => onSelect(item)}
          />
        ))}
    </DropdownMenu>
  );
};

export const ProviderDetailPane: React.FC<ProviderDetailPaneProps> = ({
  provider,
  isCurrentDefault,
  models,
  conn,
  refreshing,
  testing,
  deleting,
  clearingKey,
  manualOnly,
  helpUrl,
  refreshMessage,
  pendingChangeCount,
  onReviewRefreshChanges,
  onAddAnotherPreset,
  onEdit,
  onTest,
  onDelete,
  onClearKey,
  onSetDefaultProvider,
  onRefreshProviders,
  onRefreshModels,
  onAddModel,
  onRemoveModel,
  onSetDefaultModel,
  onSetModelProtocol,
  onSaveModelOptions,
}) => {
  const { locale, t } = useI18n();
  const privacy = usePrivacyMask();
  const [modelQuery, setModelQuery] = useState('');
  const [manualModelInput, setManualModelInput] = useState('');
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const pricing = useModelPricing();
  const [verification, setVerification] = useState<Verification | null>(null);
  const batch = useRef<AbortController | null>(null);
  const memberIds = provider.models?.length ? provider.models : modelsOfProvider(provider).filter(Boolean);
  const currentVerification = verification?.providerId === provider.id && verification.updatedAt === provider.updatedAt ? verification : null;
  const verifying = currentVerification?.phase === 'running';

  useEffect(() => () => {
    batch.current?.abort();
    batch.current = null;
  }, []);

  const verifyModels = async () => {
    if (batch.current || memberIds.length === 0) return;
    const controller = new AbortController();
    batch.current = controller;
    const state: Verification = {
      providerId: provider.id, updatedAt: provider.updatedAt, phase: 'running', modelIds: new Set(memberIds), results: new Map(),
    };
    setVerification(state);
    try {
      const { results } = await verifyProviderModels({ providerId: provider.id, modelIds: memberIds });
      if (!controller.signal.aborted) {
        setVerification({ ...state, phase: 'complete', results: new Map(results.map(result => [result.modelId, result])) });
      }
    } catch {
      if (!controller.signal.aborted) setVerification({ ...state, phase: 'failed' });
    } finally {
      if (batch.current === controller) {
        batch.current = null;
        if (controller.signal.aborted) setVerification({ ...state, phase: 'stopped' });
      }
    }
  };


  const brand = brandOf({
    baseUrl: provider.baseUrl,
    name: provider.name,
    presetId: provider.presetId,
    protocol: provider.protocol,
  });

  const keyFact = provider.hasApiKey
    ? t('settings.b.providerDetailPane.configured')
    : isLocalEndpoint(provider.baseUrl)
      ? t('settings.b.providerDetailPane.noKeyNeededForLocalEndpoint')
      : t('settings.b.providerDetailPane.notConfigured2');
  const status = statusText(provider, conn);
  const preset = getProviderPreset(provider.presetId ?? '');
  const presetNotes = preset?.notes ?? [];
  const endpointSummary = describeProviderEndpoint({
    baseUrl: provider.baseUrl,
    presetId: provider.presetId,
    presetCategory: preset?.category ?? null,
    protocol: provider.protocol,
    authMode: provider.authMode,
  });

  const filteredModels = useMemo(() => {
    const query = modelQuery.trim().toLowerCase();
    if (!query) return models;
    return models.filter((item) => item.modelId.toLowerCase().includes(query));
  }, [models, modelQuery]);

  const commitManualModel = () => {
    const id = manualModelInput.trim();
    if (!id) return;
    setManualModelInput('');
    onAddModel(id);
  };

  return (
    <div className="min-w-0 space-y-4">
      <header className="flex items-center gap-2.5 flex-wrap">
        <BrandLogo brand={brand} customIcon={provider.customIcon} size={22} />
        <h3 className="m-0 flex-1 min-w-0 text-[length:var(--fs-md)] font-semibold text-[var(--text-primary)] truncate">
          {provider.name}
        </h3>
        <span
          className={[
            'shrink-0 text-[length:var(--fs-xs)]',
            status.tone === 'ok'
              ? 'text-[var(--status-success)]'
              : status.tone === 'danger'
                ? 'text-[var(--status-danger)]'
                : status.tone === 'warn'
                  ? 'text-[var(--status-warning)]'
                  : 'text-[var(--text-secondary)]',
          ].join(' ')}
        >
          {status.text}
        </span>
        {isCurrentDefault ? <span className={BADGE}>{t('settings.b.providerDetailPane.defaultProvider')}</span> : null}
        {helpUrl ? (
          <a
            href={helpUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 shrink-0 min-h-[36px] px-1 text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <span>{t('settings.b.providerDetailPane.docs')}</span>
            <ExternalLink className="icon-14" aria-hidden="true" />
          </a>
        ) : null}
      </header>

      {presetNotes.length > 0 ? (
        <div className="rounded-[var(--radius-panel)] border border-[var(--status-warning)]/30 bg-[var(--bg-subtle)] px-3 py-2 space-y-1">
          <div className="text-[length:var(--fs-xs)] font-medium text-[var(--status-warning)]">
            {t('settings.b.providerDetailPane.officialTermsOfUse')}
          </div>
          {presetNotes.map((note) => (
            <p
              key={note}
              className="m-0 text-[length:var(--fs-xs)] leading-relaxed text-[var(--text-secondary)]"
            >
              · {note}
            </p>
          ))}
        </div>
      ) : null}

      <dl className="m-0">
        <div className={FACT_ROW}>
          <dt className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.b.providerDetailPane.protocol')}</dt>
          <dd
            className="m-0 min-w-0 flex flex-wrap items-center gap-1.5 text-[length:var(--fs-sm)]"
            title={new Intl.ListFormat(locale, { style: 'narrow' }).format(
              declaredProtocols(provider).map((item) => PROTOCOL_LABEL[item]),
            )}
          >
            <span className="sr-only">
              {t('settings.b.providerDetailPane.supported')} {protocolSupportLabel(provider.faces ?? [{ protocol: provider.protocol }])}
            </span>
            {declaredProtocols(provider).map((item) => (
              <span
                key={item}
                data-testid={`provider-protocol-pill-${item}`}
                className="inline-flex items-center rounded-[var(--radius-badge)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--fs-xs)] font-medium text-[var(--text-primary)]"
              >
                {PROTOCOL_SHORT[item]}
              </span>
            ))}
            {declaredProtocols(provider).length < PROTOCOL_OPTIONS.length ? (
              <button
                type="button"
                onClick={onEdit}
                className="inline-flex items-center rounded-[var(--radius-badge)] border border-dashed border-[var(--border-hairline)] px-2 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer transition-colors"
              >
                + {t('settings.b.providerDetailPane.addOrProbeProtocol')}
              </button>
            ) : null}
          </dd>
        </div>
        <div className={FACT_ROW}>
          <dt className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">Base URL</dt>
          <dd
            className="m-0 min-w-0 flex flex-wrap items-center gap-2 break-words font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)]"
            title={privacy.enabled ? undefined : provider.baseUrl}
          >
            <span className="min-w-0 break-all">{privacy.baseUrl(provider.baseUrl)}</span>
            <span
              data-testid="provider-access-kind"
              className={[
                'shrink-0 rounded-[var(--radius-badge)] border px-1.5 py-0.5 font-[family-name:var(--font-sans)] text-[length:var(--fs-count)]',
                endpointSummary.accessKind === 'invalid-endpoint'
                  ? 'border-[var(--status-danger)]/40 bg-[var(--bg-subtle)] text-[var(--status-danger)]'
                  : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
              ].join(' ')}
            >
              {t(ACCESS_KIND_KEY[endpointSummary.accessKind])}
            </span>
          </dd>
        </div>
        <div className={FACT_ROW}>
          <dt className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">API Key</dt>
          <dd className="m-0 min-w-0 flex items-center gap-2 text-[length:var(--fs-sm)]">
            <KeyRound className="icon-14 text-[var(--text-muted)]" aria-hidden="true" />
            <span>{keyFact}</span>
            {provider.hasApiKey ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={clearingKey}
                onClick={onClearKey}
                className="min-h-[36px] text-[var(--status-danger)]"
              >
                {t('settings.b.providerDetailPane.clear')}
              </Button>
            ) : null}
          </dd>
        </div>
        <div className={FACT_ROW}>
          <dt className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.b.providerDetailPane.defaultModel')}</dt>
          <dd className="m-0 min-w-0 break-words font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)]">
            {provider.defaultModelId || t('settings.b.providerDetailPane.notSet')}
          </dd>
        </div>
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={onEdit}
          leftIcon={<Pencil className="icon-14" aria-hidden="true" />}
        >
          {t('settings.b.providerDetailPane.edit')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          loading={testing}
          onClick={onTest}
        >
          {t('settings.b.providerDetailPane.testConnection')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={isCurrentDefault}
          onClick={onSetDefaultProvider}
        >
          {isCurrentDefault ? t('settings.b.providerDetailPane.currentDefault') : t('settings.b.providerDetailPane.setAsDefault')}
        </Button>
        <div className="flex-1" />
        <Button
          size="sm"
          variant="ghost-danger"
          loading={deleting}
          leftIcon={<Trash2 className="icon-14" aria-hidden="true" />}
          onClick={onDelete}
        >
          {t('settings.b.providerDetailPane.delete')}
        </Button>
      </div>

      {conn ? (
        <div
          role="status"
          aria-live="polite"
          className={[
            'flex items-start gap-2 px-3 py-2 rounded-[var(--radius-control)] border bg-[var(--bg-subtle)] text-[length:var(--fs-xs)]',
            conn.state === 'connected'
              ? 'border-[var(--status-success)]/40'
              : conn.state === 'testing'
                ? 'border-[var(--border-hairline)]'
                : 'border-[var(--status-danger)]/40',
          ].join(' ')}
        >
          {conn.state === 'testing' ? null : conn.state === 'connected' ? (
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
            <div className="font-medium text-[var(--text-primary)]">{conn.text}</div>
            {conn.message ? (
              <div className="text-[var(--text-secondary)] break-words">{conn.message}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      <ProviderAccountPoolSection key={provider.id} provider={provider} onRefreshProviders={onRefreshProviders} />

      <section className="pt-3 border-t border-[var(--border-hairline)] space-y-2.5">
        <div className="flex flex-wrap items-center gap-2 min-h-[36px]">
          <h4 className="m-0 mr-auto text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">
            {t('settings.b.providerDetailPane.models')}
          </h4>
          {manualOnly ? (
            <FieldNote label={t('settings.b.providerDetailPane.aboutTheModelCatalog')}>
              <div>{t('settings.b.providerDetailPane.tryRefreshingFirstEnterModelIdsManually')}</div>
            </FieldNote>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            loading={verifying}
            disabled={!memberIds.length || verification?.phase === 'running' || verification?.phase === 'stopping'}
            onClick={() => void verifyModels()}
          >
            {t('settings.providerExtras.verifyModels')}
          </Button>
          {verifying ? (
            <Button size="sm" variant="ghost" onClick={() => {
              batch.current?.abort();
              // 宿主返回后才重新开放检测，避免同一批请求重复计费。
              setVerification({ ...currentVerification, phase: 'stopping' });
            }}>
              {t('settings.providerExtras.stopWaiting')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            loading={refreshing}
            leftIcon={<RefreshCw className="icon-14" aria-hidden="true" />}
            onClick={onRefreshModels}
            className="min-h-[36px]"
          >
            {t('settings.b.providerDetailPane.refreshModels')}
          </Button>
        </div>

        {currentVerification?.phase === 'failed' ? (
          <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('settings.providerExtras.verificationFailed')}</p>
        ) : currentVerification?.phase === 'stopping' || currentVerification?.phase === 'stopped' ? (
          <p role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.providerExtras.verificationStopped')}</p>
        ) : null}

        {refreshMessage ? (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
          >
            <span className="min-w-0 flex-1">{refreshMessage}</span>
            {/* 候选不进成员列表：变更只在面板里处理，处理完这条入口一并消失。 */}
            {pendingChangeCount > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={onReviewRefreshChanges}
                className="shrink-0"
              >
                {t('settings.b.providerDetailPane.reviewChanges', { count: pendingChangeCount })}
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1 min-w-0">
            <Search
              className="icon-14 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
              placeholder={t('settings.b.providerDetailPane.searchModels')}
              aria-label={t('settings.b.providerDetailPane.searchModels')}
              className="w-full min-h-[36px] pl-8 pr-2.5 py-1 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus:outline-none"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={manualModelInput}
              placeholder={t('settings.b.providerDetailPane.modelId')}
              aria-label={t('settings.b.providerDetailPane.addModelIdManually')}
              onChange={(e) => setManualModelInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitManualModel();
                }
              }}
              className="flex-1 min-w-0 sm:w-[200px] min-h-[36px] px-2.5 py-1 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            <Button
              size="md"
              variant="secondary"
              leftIcon={<Plus className="icon-14" aria-hidden="true" />}
              onClick={commitManualModel}
              className="min-h-[36px]"
            >
              {t('settings.b.providerDetailPane.add')}
            </Button>
          </div>
        </div>

        {filteredModels.length === 0 ? (
          <div className="py-4 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {modelQuery.trim() ? t('settings.b.providerDetailPane.noMatchingModels') : t('settings.b.providerDetailPane.noModelsYetRefreshTheCatalogOr')}
          </div>
        ) : (
          <ul
            aria-label={t('settings.b.providerDetailPane.addedModels')}
            data-model-list="members"
            className="@container/provider-models m-0 p-0 list-none border-t border-[var(--border-hairline)]"
          >
            {filteredModels.map((item) => {
              const meta = item.meta;
              const hasContext = typeof meta?.contextWindowTokens === 'number';
              const hasReasoning = typeof meta?.supportsReasoning === 'boolean';
              const hasTools = typeof meta?.supportsToolCalling === 'boolean';
              const resolved = resolveModelPricing(provider.id, item.modelId, {
                presetId: provider.presetId,
                apiPricing: apiModelPricing(meta), override: pricing.overrideFor(provider.id, item.modelId),
              });
              return (
              <li
                key={item.modelId}
                data-model-id={item.modelId}
                data-member="true"
                className="flex min-h-[52px] flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] py-2 text-[length:var(--fs-xs)] @min-[36rem]/provider-models:grid @min-[36rem]/provider-models:grid-cols-[minmax(0,1fr)_6rem_10.625rem_6rem_2.25rem_4rem]"
              >
                <span className="min-w-0 flex-1 break-all font-[family-name:var(--font-mono)] font-medium text-[var(--text-primary)]">
                  {item.modelId}
                  {item.freshness === 'retired' ? (
                    <span className="ml-1.5 px-1.5 py-0.5 rounded-[var(--radius-badge)] text-[length:var(--fs-count)] text-[var(--status-warning)] bg-[var(--bg-subtle)]">
                      {t('settings.b.providerDetailPane.retire')}
                    </span>
                  ) : null}
                  {resolved.source === 'subscription-included' ? (
                    <span className="block break-normal break-words text-[length:var(--fs-count)] font-normal text-[var(--text-muted)]">{t('settings.catalog.included')}</span>
                  ) : resolved.effective ? (
                    <span className="block break-normal break-words font-normal"><ModelPricingHint pricing={resolved.effective} /></span>
                  ) : null}
                </span>

                <ModelProtocolBadge
                  provider={provider}
                  modelId={item.modelId}
                  onSelect={(protocol) => onSetModelProtocol(item.modelId, protocol)}
                />

                <span className="flex flex-wrap items-center gap-1.5 text-[var(--text-secondary)] tabular-nums">
                  <ModelVerificationPill
                    result={currentVerification?.results.get(item.modelId)}
                    pending={verifying && currentVerification.modelIds.has(item.modelId)}
                  />
                  {hasContext ? (
                    <span className="px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)]">
                      {t('settings.b.providerDetailPane.context')} {formatCount(meta.contextWindowTokens)}
                    </span>
                  ) : null}
                  {hasReasoning ? (
                    <span className="px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)]">
                      {t('settings.b.providerDetailPane.reasoning')} {meta.supportsReasoning ? t('settings.b.providerDetailPane.supported') : t('settings.b.providerDetailPane.none')}
                    </span>
                  ) : null}
                  {hasTools ? (
                    <span className="px-1.5 py-0.5 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)]">
                      {t('settings.b.providerDetailPane.tools')} {meta.supportsToolCalling ? t('settings.b.providerDetailPane.supported') : t('settings.b.providerDetailPane.none')}
                    </span>
                  ) : null}
                  {!hasContext && !hasReasoning && !hasTools ? (
                    <span className="px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                      {t('settings.b.providerDetailPane.capabilitiesNotReported')}
                    </span>
                  ) : null}
                </span>

                {item.isDefault ? (
                  <span className="inline-flex items-center gap-1 shrink-0 text-[var(--text-secondary)]">
                    <Check className="icon-14" aria-hidden="true" />
                    {t('settings.b.providerDetailPane.default2')}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('settings.b.providerDetailPane.setAsDefaultModel', { p1: item.modelId })}
                    onClick={() => onSetDefaultModel(item.modelId)}
                    className="min-h-[36px]"
                  >
                    {t('settings.b.providerDetailPane.setAsDefault')}
                  </Button>
                )}

                <IconButton
                  label={t('settings.b.providerDetailPane.advancedSettingsFor', { p1: item.modelId })}
                  size="sm"
                  onClick={() => setEditingModelId(item.modelId)}
                >
                  <Settings2 className="icon-16" aria-hidden="true" />
                </IconButton>
                {item.isDefault ? (
                  <span aria-hidden="true" className="hidden @min-[36rem]/provider-models:block" />
                ) : (
                  <Button
                    size="sm"
                    variant="ghost-danger"
                    aria-label={t('settings.b.providerDetailPane.model', { p1: item.freshness === 'retired' ? t('settings.b.providerDetailPane.retire') : t('settings.b.providerDetailPane.remove'), p2: item.modelId })}
                    title={
                      item.freshness === 'retired'
                        ? t('settings.b.providerDetailPane.thisModelIsMissingFromTheLatest')
                        : undefined
                    }
                    onClick={() => onRemoveModel(item.modelId)}
                  >
                    {item.freshness === 'retired' ? t('settings.b.providerDetailPane.retire') : t('settings.b.providerDetailPane.remove')}
                  </Button>
                )}
              </li>
              );
            })}
          </ul>
        )}
      </section>

      {editingModelId ? (
        <ModelOptionsEditor
          open={editingModelId !== null}
          onOpenChange={(next) => {
            if (!next) setEditingModelId(null);
          }}
          provider={provider}
          modelId={editingModelId}
          onSave={(config) => onSaveModelOptions(editingModelId, config)}
          pricing={{
            status: pricing.status,
            apiPricing: apiModelPricing(models.find(model => model.modelId === editingModelId)?.meta),
            override: pricing.overrideFor(provider.id, editingModelId),
            onRetry: pricing.retry,
            onSave: override => pricing.save(provider.id, editingModelId, override),
          }}
        />
      ) : null}
      {preset && onAddAnotherPreset ? (
        <div className="border-t border-[var(--border-hairline)] pt-3 flex flex-wrap items-center justify-between gap-2">
          <Button size="sm" variant="ghost" leftIcon={<Plus className="icon-14" aria-hidden="true" />} onClick={onAddAnotherPreset}>
            {t('settings.providerExtras.addAnother', { name: preset.displayName })}
          </Button>
        </div>
      ) : null}
    </div>
  );
};
