import { useI18n } from '@renderer/i18n';
import { useEffect, useRef, useState } from 'react';
import {
  isValidAppProxyUrl,
  mergeAppProxySettings,
  type AppProxySettings,
  type AppSettings,
  type ProxyConnectionResult,
  type ProxyStatus,
} from '@shared/desktop';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { PaneSwitch } from '@renderer/components/settings/PaneSwitch';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { FIELD_INPUT, ISLAND_CARD, SECTION_LABEL, type SettingsUpdater } from '../utils/settings-prefs';

export function SystemSettingsCards({ settings, loginSupported, update }: {
  settings: AppSettings;
  loginSupported: boolean;
  update: SettingsUpdater;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState(settings.proxy.mode === 'custom' ? settings.proxy.url : '');
  const [busy, setBusy] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [addressError, setAddressError] = useState(false);
  const [proxyStatus, setProxyStatus] = useState<ProxyStatus | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProxyConnectionResult | null>(null);
  const [bypassDraft, setBypassDraft] = useState(settings.proxy.proxyBypassRules ?? '');
  const [bypassNotice, setBypassNotice] = useState<string | null>(null);
  const proxySaves = useRef(0);
  const proxyNoticeRequest = useRef(0);
  const pendingBypass = useRef<string | undefined>(undefined);
  const testRequest = useRef(0);
  const [providerNames, setProviderNames] = useState<Record<string, string>>({});
  const mode = editing ? 'custom' : settings.proxy.mode;
  const grantKey = settings.networkAllowedProviders.join('|');

  // 代理通道实显：模式变化后重新问一次宿主（跟随系统时实际可能是直连）。
  useEffect(() => {
    let active = true;
    void getBridgeOrNull()
      ?.getProxyStatus?.()
      .then((status) => {
        if (active) setProxyStatus(status);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [settings.proxy]);

  // 联网授权记录里存的是「供应商 id@生效面地址」，这里把 id 解析成人能看懂的供应商名。
  // 名称随供应商增删改变化：授权清单变化时重新读取，避免显示已删除供应商的旧名。
  useEffect(() => {
    let active = true;
    void getBridgeOrNull()
      ?.listProviderConfigs?.()
      .then((items) => {
        if (!active) return;
        const next: Record<string, string> = {};
        for (const item of items) next[item.id] = item.name;
        setProviderNames(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [grantKey]);

  const describeGrant = (id: string): { name: string; endpoint: string } => {
    const at = id.indexOf('@');
    const providerId = at >= 0 ? id.slice(0, at) : id;
    const endpoint = at >= 0 ? id.slice(at + 1) : '';
    if (providerId.startsWith('mcp:')) {
      return { name: t('settings.a.system.mcpProvider', { name: providerId.slice(4) }), endpoint };
    }
    return { name: providerNames[providerId] || providerId, endpoint };
  };

  useEffect(() => {
    setBypassDraft(settings.proxy.proxyBypassRules ?? '');
  }, [settings.proxy.proxyBypassRules]);

  async function saveProxy(updater: (current: AppProxySettings) => AppProxySettings, showSuccess: boolean) {
    const request = ++proxyNoticeRequest.current;
    proxySaves.current++;
    setBusy(true);
    setBypassNotice(null);
    let ok: boolean;
    try {
      ok = await update((current) => ({ ...current, proxy: updater(current.proxy) }));
    } catch {
      ok = false;
    } finally {
      if (--proxySaves.current === 0) setBusy(false);
    }
    if (request === proxyNoticeRequest.current) {
      setBypassNotice(!ok ? t('settings.a.system.proxyExtrasSaveFailed')
        : showSuccess ? t('settings.a.system.proxyExtrasSaved') : null);
    }
    return ok;
  }

  async function apply(proxy: AppProxySettings) {
    if (await saveProxy((current) => mergeAppProxySettings(current, proxy), false)) setEditing(false);
  }

  // 1 秒探测：宿主侧有 1s 超时，这里只用请求序号防止慢回执盖掉新结果。
  async function runProxyTest() {
    const bridge = getBridgeOrNull();
    if (!bridge?.testProxyConnection) {
      setTestResult({ ok: false, latencyMs: null, message: '' });
      return;
    }
    const request = ++testRequest.current;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await bridge.testProxyConnection();
      if (request === testRequest.current) setTestResult(result);
    } catch {
      if (request === testRequest.current) {
        setTestResult({ ok: false, latencyMs: null, message: '' });
      }
    } finally {
      if (request === testRequest.current) setTesting(false);
    }
  }

  async function saveBypassRules() {
    const value = bypassDraft.trim();
    if (value === (settings.proxy.proxyBypassRules ?? '') || value === pendingBypass.current) return;
    pendingBypass.current = value;
    try {
      await saveProxy((current) => ({ ...current, proxyBypassRules: value }), true);
    } finally {
      if (pendingBypass.current === value) pendingBypass.current = undefined;
    }
  }

  async function toggleLogin() {
    setLoginBusy(true);
    try {
      await update((current) => ({ ...current, openAtLogin: !current.openAtLogin }));
    } finally {
      setLoginBusy(false);
    }
  }

  return (
    <div className="space-y-2.5">
      <div className={SECTION_LABEL}>{t('settings.a.system.heading')}</div>
      <div className={`${ISLAND_CARD} space-y-2.5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.proxy')}</div>
            <p className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.a.system.proxyHint')}</p>
          </div>
          <SelectMenu
            ariaLabel={t('settings.a.system.proxy')}
            className="max-w-[12rem]"
            value={mode}
            disabled={busy}
            options={[
              { value: 'system', label: t('settings.a.system.systemProxy') },
              { value: 'direct', label: t('settings.a.system.direct') },
              { value: 'custom', label: t('settings.a.system.custom') },
            ]}
            onValueChange={(value) => {
              const next = value as AppProxySettings['mode'];
              setAddressError(false);
              if (next === 'custom') setEditing(true);
              else if (next === settings.proxy.mode) setEditing(false);
              else void apply({ mode: next });
            }}
          />
        </div>
        {mode === 'custom' ? (
          <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
            event.preventDefault();
            const url = address.trim();
            if (!isValidAppProxyUrl(url)) setAddressError(true);
            else if (!busy) void apply({ mode: 'custom', url });
          }}>
            <input aria-label={t('settings.a.system.proxyAddress')} aria-invalid={addressError} aria-describedby={addressError ? "desktop-proxy-error" : undefined} className={`${FIELD_INPUT} min-w-0 flex-1`} value={address}
              placeholder="http://127.0.0.1:7890" spellCheck={false} autoComplete="off" maxLength={2048}
              disabled={busy} onChange={(event) => { setAddressError(false); setAddress(event.target.value); }} />
            <Button type="submit" size="sm" loading={busy} disabled={!address.trim()}>{t('settings.a.system.applyProxy')}</Button>
            {addressError ? <p id="desktop-proxy-error" role="alert" className="basis-full text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t('settings.a.system.invalidProxy')}</p> : null}
          </form>
        ) : null}

        {/* 实显当前生效通道：跟随系统时「配置的是 system、实际可能是直连」必须让用户看见。 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5">
          <div className="min-w-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            <span className="text-[var(--text-muted)]">{t('settings.a.system.proxyStatus')}：</span>
            <span className="font-[family-name:var(--font-mono)]">
              {proxyStatus
                ? proxyStatus.configuredMode === 'system'
                  ? t('settings.a.system.proxyStatusSystem', {
                    mode: proxyStatus.effectiveMode === 'direct'
                      ? t('settings.a.system.proxyEffectiveDirect')
                      : t('settings.a.system.proxyEffectiveSystem'),
                  })
                  : proxyStatus.configuredMode === 'custom'
                    ? t('settings.a.system.proxyEffectiveCustom')
                    : t('settings.a.system.direct')
                : t('settings.a.system.proxyStatusLive')}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {testResult ? (
              <span
                role="status"
                className={testResult.ok
                  ? 'text-[length:var(--fs-xs)] text-[var(--status-success)]'
                  : 'text-[length:var(--fs-xs)] text-[var(--status-danger)]'}
              >
                {testResult.ok
                  ? t('settings.a.system.proxyTestOk', { ms: testResult.latencyMs ?? 0 })
                  : t('settings.a.system.proxyTestFailed')}
              </span>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              loading={testing}
              onClick={() => void runProxyTest()}
            >
              {testing ? t('settings.a.system.testingConnection') : t('settings.a.system.testConnection')}
            </Button>
          </div>
        </div>

        {/* 绕过分流：宿主按 mergeAppProxySettings 合并，直连规则与国内模型直连都能落库。 */}
        <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.bypassRules')}</div>
              <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {t('settings.a.system.bypassRulesHint')}
              </p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || bypassDraft === (settings.proxy.proxyBypassRules ?? '')}
              onClick={() => void saveBypassRules()}
            >
              {t('settings.a.system.applyProxy')}
            </Button>
          </div>
          <textarea
            aria-label={t('settings.a.system.bypassRules')}
            className={`${FIELD_INPUT} min-h-[56px] resize-none font-[family-name:var(--font-mono)]`}
            value={bypassDraft}
            spellCheck={false}
            disabled={busy}
            placeholder="localhost"
            onChange={(event) => {
              setBypassNotice(null);
              setBypassDraft(event.target.value);
            }}
            onBlur={() => void saveBypassRules()}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-2.5">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.directCnModels')}</div>
            <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.a.system.directCnModelsHint')}
            </p>
          </div>
          <PaneSwitch
            label={t('settings.a.system.directCnModels')}
            checked={Boolean(settings.proxy.directCnModels)}
            disabled={busy}
            onToggle={() => void saveProxy((current) => ({ ...current, directCnModels: !current.directCnModels }), true)}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-2.5">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.allowTunFakeIp')}</div>
            <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t('settings.a.system.allowTunFakeIpHint')}
            </p>
          </div>
          <PaneSwitch
            label={t('settings.a.system.allowTunFakeIp')}
            checked={Boolean(settings.proxy.allowTunFakeIp)}
            disabled={busy}
            onToggle={() => void saveProxy((current) => ({ ...current, allowTunFakeIp: !current.allowTunFakeIp }), true)}
          />
        </div>
        {bypassNotice ? (
          <p role="status" className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {bypassNotice}
          </p>
        ) : null}
      </div>
      <div className={`${ISLAND_CARD} space-y-2.5`}>
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.autoAllow')}</div>
            <p className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {settings.networkAutoApprove
                ? t('settings.a.system.autoAllowOn')
                : t('settings.a.system.autoAllowOff')}
            </p>
          </div>
          <PaneSwitch
            label={t('settings.a.system.autoAllow')}
            checked={settings.networkAutoApprove}
            onToggle={() => {
              void update((current) => ({
                ...current,
                networkAutoApprove: !current.networkAutoApprove,
              }));
            }}
          />
        </div>
      </div>
      <div className={`${ISLAND_CARD} space-y-2.5`}>
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.allowedProviders')}</div>
            <p className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {settings.networkAllowedProviders.length > 0
                ? t('settings.a.system.allowedProvidersHint')
                : t('settings.a.system.noGrants')}
            </p>
          </div>
        </div>
        {settings.networkAllowedProviders.length > 0 ? (
          <ul className="m-0 p-0 list-none space-y-1.5">
            {settings.networkAllowedProviders.map((id) => {
              const grant = describeGrant(id);
              return (
                <li key={id} className="flex flex-wrap items-center justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block text-[length:var(--fs-sm)] text-[var(--text-primary)]">
                      {grant.name}
                    </span>
                    {grant.endpoint ? (
                      <span className="block font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-muted)] break-all">
                        {grant.endpoint}
                      </span>
                    ) : null}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void update((current) => ({
                        ...current,
                        networkAllowedProviders: current.networkAllowedProviders.filter(
                          (entry) => entry !== id,
                        ),
                      }));
                    }}
                  >
                    {t('settings.a.system.revoke')}
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
      <div className={`${ISLAND_CARD} flex items-center justify-between gap-4`}>
        <div className="min-w-0">
          <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.system.launchAtLogin')}</div>
          <p className="mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
            {loginSupported ? t('settings.a.system.launchHint') : t('settings.a.system.launchUnavailable')}
          </p>
        </div>
        <PaneSwitch label={t('settings.a.system.launchAtLogin')} checked={loginSupported && settings.openAtLogin} disabled={!loginSupported || loginBusy}
          disabledClassName="opacity-50 cursor-not-allowed" onToggle={() => { void toggleLogin(); }} />
      </div>
    </div>
  );
}
