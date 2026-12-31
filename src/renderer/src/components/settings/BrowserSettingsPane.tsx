import { useI18n } from '@renderer/i18n';
import React, { useEffect, useId, useRef, useState } from 'react';
import { FolderOpen, Globe, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { DEFAULT_BROWSER_SETTINGS, type AppSettings, type BrowserSearchEngine } from '@shared/desktop';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { PaneSwitch } from './PaneSwitch';
import {
  FIELD_INPUT,
  ISLAND_CARD,
  SECTION_LABEL,
  patchToolCapabilityPrefs,
  readToolCapabilityPrefs,
  type SettingsUpdater,
} from './utils/settings-prefs';

/**
 * 「内置浏览器」专页（R49#1）。
 *
 * 三条安全边界必须在这个页面上看得见：
 * ① 绝不接管系统默认浏览器，只决定「点链接时用内置还是系统」；
 * ② 绝不做全局「忽略证书校验」，自签名放行**仅限 localhost / 127.0.0.1**，默认关闭；
 * ③ 清理浏览数据一律二次确认，桥不可用就如实说不可用，不假装已经清掉。
 */

type ClearScope = 'cache' | 'history' | 'all';
type ClearCallable = (scope: ClearScope) => Promise<{ cleared: boolean; scope: ClearScope }>;

/** 宿主两代浏览器桥的容错读取：新命名空间优先，旧字段兜底。 */
function resolveClearData(): ClearCallable | null {
  if (typeof window === 'undefined') return null;
  const modern = (window as unknown as { jiushililuBrowser?: { clearData?: ClearCallable } })
    .jiushililuBrowser?.clearData;
  if (typeof modern === 'function') return modern;
  // 旧桥位置按契约直取（`window.jiushililu.browser.clearData` 是约定入口；
  // 渲染层类型未声明该命名空间，这里做结构化读取，不伪造全局类型）。
  const legacy = (window as unknown as {
    jiushililu?: { browser?: { clearData?: ClearCallable } };
  }).jiushililu?.browser?.clearData;
  return typeof legacy === 'function' ? legacy : null;
}

const SEARCH_ENGINES: BrowserSearchEngine[] = ['bing', 'google', 'baidu', 'duckduckgo', 'custom'];

const SEARCH_ENGINE_LABEL_KEYS = {
  bing: 'settings.a.browser.searchEngine.bing',
  google: 'settings.a.browser.searchEngine.google',
  baidu: 'settings.a.browser.searchEngine.baidu',
  duckduckgo: 'settings.a.browser.searchEngine.duckduckgo',
} as const;

const PRESET_SEARCH_URLS: Record<Exclude<BrowserSearchEngine, 'custom'>, string> = {
  bing: 'https://www.bing.com/search?q={query}',
  google: 'https://www.google.com/search?q={query}',
  baidu: 'https://www.baidu.com/s?wd={query}',
  duckduckgo: 'https://duckduckgo.com/?q={query}',
};

function normalizeDomain(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (!text || text.length > 253) return null;
  if (!/^[a-z0-9*](?:[a-z0-9.*-]*[a-z0-9*])?$/.test(text)) return null;
  return text;
}

const DomainEditor: React.FC<{
  legend: string;
  hint: string;
  values: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
}> = ({ legend, hint, values, placeholder, onChange }) => {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  const add = () => {
    const domain = normalizeDomain(draft);
    if (!domain) {
      setError(t('settings.a.browser.invalidDomain'));
      return;
    }
    if (values.includes(domain)) {
      setDraft('');
      setError(null);
      return;
    }
    setError(null);
    setDraft('');
    onChange([...values, domain]);
  };

  return (
    <div role="group" aria-label={legend} className="space-y-1.5">
      <div className="text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">{legend}</div>
      <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">{hint}</p>
      {values.length > 0 ? (
        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {values.map((domain) => (
            <li key={domain}>
              <span className="inline-flex items-center gap-1 rounded-[var(--radius-badge)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[length:var(--fs-count)] font-[family-name:var(--font-mono)] text-[var(--text-primary)]">
                {domain}
                <button
                  type="button"
                  aria-label={t('settings.a.browser.removeDomain', { domain })}
                  className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                  onClick={() => onChange(values.filter((entry) => entry !== domain))}
                >
                  <Trash2 className="icon-12" aria-hidden="true" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <label htmlFor={inputId} className="sr-only">{legend}</label>
        <input
          id={inputId}
          className={`${FIELD_INPUT} min-w-0 flex-1`}
          value={draft}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setError(null);
            setDraft(event.target.value);
          }}
        />
        <Button type="submit" size="sm" variant="secondary" disabled={!draft.trim()}>
          <Plus className="icon-14" aria-hidden="true" />
          {t('settings.a.browser.addDomain')}
        </Button>
      </form>
      {error ? (
        <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
};

export const BrowserSettingsPane: React.FC<{
  settings: AppSettings;
  onUpdateSettings: SettingsUpdater;
}> = ({ settings, onUpdateSettings }) => {
  const { t } = useI18n();
  const browser = settings.browser ?? DEFAULT_BROWSER_SETTINGS;
  const prefs = readToolCapabilityPrefs(settings);
  const browserEnabled = prefs.browser !== false;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingClear, setPendingClear] = useState<ClearScope | null>(null);
  const [customUrlDraft, setCustomUrlDraft] = useState(browser.customSearchUrl);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setCustomUrlDraft(browser.customSearchUrl);
  }, [browser.customSearchUrl]);

  const persist = async (patch: Partial<typeof DEFAULT_BROWSER_SETTINGS>) => {
    setError(null);
    setNotice(null);
    const ok = await onUpdateSettings((current) => ({
      ...current,
      browser: { ...(current.browser ?? DEFAULT_BROWSER_SETTINGS), ...patch },
    })).catch(() => false);
    if (!ok) setError(t('settings.a.browser.saveFailed'));
    return ok;
  };

  const toggleBrowserCapability = async () => {
    setError(null);
    setNotice(null);
    const next = { ...prefs, browser: !browserEnabled };
    const ok = await onUpdateSettings((current) => patchToolCapabilityPrefs(current, next))
      .catch(() => false);
    if (!ok) setError(t('settings.a.browser.saveFailed'));
  };

  const pickDownloadDir = async () => {
    setError(null);
    setNotice(null);
    const bridge = getBridgeOrNull();
    if (!bridge?.pickDirectory) {
      setError(t('settings.a.browser.directoryPickerUnavailable'));
      return;
    }
    setBusy(true);
    try {
      const picked = await bridge.pickDirectory({ title: t('settings.a.browser.chooseDownloadDir') });
      if (picked.error) setError(picked.error);
      else if (!picked.canceled && picked.path) await persist({ downloadDir: picked.path });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const commitCustomSearchUrl = async () => {
    const url = customUrlDraft.trim();
    if (!url) {
      if (browser.customSearchUrl) await persist({ customSearchUrl: '' });
      return;
    }
    if (!/^https:\/\/[^\s]+$/.test(url) || !url.includes('{query}')) {
      setError(t('settings.a.browser.invalidSearchUrl'));
      return;
    }
    if (url !== browser.customSearchUrl) await persist({ customSearchUrl: url });
  };

  const confirmClear = async () => {
    const scope = pendingClear;
    if (!scope) return;
    setPendingClear(null);
    setError(null);
    setNotice(null);
    const clearData = resolveClearData();
    if (!clearData) {
      setError(t('settings.a.browser.clearUnavailable'));
      return;
    }
    setBusy(true);
    try {
      const result = await clearData(scope);
      if (mounted.current) {
        if (result?.cleared) setNotice(t('settings.a.browser.cleared'));
        else setError(t('settings.a.browser.clearFailed'));
      }
    } catch (failure) {
      if (mounted.current) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const clearMeta: Record<ClearScope, { label: string; description: string }> = {
    cache: {
      label: t('settings.a.browser.clearCache'),
      description: t('settings.a.browser.clearCacheConfirm'),
    },
    history: {
      label: t('settings.a.browser.clearHistory'),
      description: t('settings.a.browser.clearHistoryConfirm'),
    },
    all: {
      label: t('settings.a.browser.clearAll'),
      description: t('settings.a.browser.clearAllConfirm'),
    },
  };

  const searchEngineOptions = SEARCH_ENGINES.map((value) => ({
    value,
    label: value === 'custom'
      ? t('settings.a.browser.searchEngineCustom')
      : t(SEARCH_ENGINE_LABEL_KEYS[value]),
  }));

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-[length:var(--fs-lg)] font-semibold">{t('settings.a.browser.title')}</h2>
        </div>
        <div className="inline-flex min-h-8 shrink-0 items-center gap-2">
          <span className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {t('settings.a.browser.enable')}
          </span>
          <PaneSwitch
            label={t('settings.a.browser.enable')}
            checked={browserEnabled}
            onToggle={() => void toggleBrowserCapability()}
          />
        </div>
      </div>

      {error ? (
        <div role="alert" className="rounded-[var(--radius-tag)] border border-[var(--status-danger)]/40 bg-[var(--bg-island)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {notice}
        </div>
      ) : null}

      <fieldset disabled={!browserEnabled} className="min-w-0 space-y-5 disabled:opacity-60">
        <div className="space-y-2.5">
          <div className={SECTION_LABEL}>{t('settings.a.browser.openAndSearch')}</div>
          <div className={`${ISLAND_CARD} space-y-3`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.browser.externalLink')}</div>
                <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.browser.externalLinkHint')}
                </p>
              </div>
              <SelectMenu
                ariaLabel={t('settings.a.browser.externalLink')}
                className="min-w-[11rem]"
                value={browser.externalLinkBehavior}
                options={[
                  { value: 'builtin', label: t('settings.a.browser.openBuiltin') },
                  { value: 'system', label: t('settings.a.browser.openSystem') },
                ]}
                onValueChange={(value) =>
                  void persist({ externalLinkBehavior: value === 'system' ? 'system' : 'builtin' })
                }
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.browser.htmlFilePreview')}</div>
                <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.browser.htmlFilePreviewHint')}
                </p>
              </div>
              <PaneSwitch
                label={t('settings.a.browser.htmlFilePreview')}
                checked={browser.htmlFileClickPreview}
                onToggle={() => void persist({ htmlFileClickPreview: !browser.htmlFileClickPreview })}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.browser.searchEngine')}</div>
                <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.browser.searchEngineHint')}
                </p>
              </div>
              <SelectMenu
                ariaLabel={t('settings.a.browser.searchEngine')}
                className="min-w-[11rem]"
                value={browser.searchEngine}
                options={searchEngineOptions}
                onValueChange={(value) => {
                  const next = value as BrowserSearchEngine;
                  void persist({
                    searchEngine: next,
                    ...(next !== 'custom' && !browser.customSearchUrl
                      ? { customSearchUrl: PRESET_SEARCH_URLS[next] }
                      : {}),
                  });
                }}
              />
            </div>
            {browser.searchEngine === 'custom' ? (
              <div className="space-y-1.5 border-t border-[var(--border-hairline)] pt-3">
                <label className="block text-[length:var(--fs-xs)] font-medium text-[var(--text-secondary)]">
                  {t('settings.a.browser.customSearchUrl')}
                  <input
                    className={`${FIELD_INPUT} mt-1 block`}
                    value={customUrlDraft}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="https://example.com/search?q={query}"
                    onChange={(event) => setCustomUrlDraft(event.target.value)}
                    onBlur={() => void commitCustomSearchUrl()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                </label>
                <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.browser.customSearchUrlHint')}
                </p>
              </div>
            ) : null}
          </div>
        </div>

        <div className="space-y-2.5">
          <div className={SECTION_LABEL}>{t('settings.a.browser.downloadAndData')}</div>
          <div className={`${ISLAND_CARD} space-y-3`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.browser.downloadDir')}</div>
                <p className="m-0 mt-0.5 break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {browser.downloadDir ?? t('settings.a.browser.downloadDirDefault')}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busy}
                  leftIcon={<FolderOpen className="icon-14" aria-hidden="true" />}
                  onClick={() => void pickDownloadDir()}
                >
                  {t('settings.a.browser.chooseDir')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!browser.downloadDir}
                  onClick={() => void persist({ downloadDir: null })}
                >
                  {t('settings.a.browser.reset')}
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.browser.sessionPersistence')}</div>
                <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {browser.sessionPersistence === 'persist'
                    ? t('settings.a.browser.sessionPersistHint')
                    : t('settings.a.browser.sessionEphemeralHint')}
                </p>
              </div>
              <SelectMenu
                ariaLabel={t('settings.a.browser.sessionPersistence')}
                className="min-w-[11rem]"
                value={browser.sessionPersistence}
                options={[
                  { value: 'persist', label: t('settings.a.browser.sessionPersist') },
                  { value: 'ephemeral', label: t('settings.a.browser.sessionEphemeral') },
                ]}
                onValueChange={(value) =>
                  void persist({ sessionPersistence: value === 'ephemeral' ? 'ephemeral' : 'persist' })
                }
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.a.browser.clearData')}</div>
                <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.browser.clearDataHint')}
                </p>
              </div>
              <div className="flex flex-wrap shrink-0 items-center gap-1.5">
                {(['cache', 'history', 'all'] as const).map((scope) => (
                  <Button
                    key={scope}
                    size="sm"
                    variant={scope === 'all' ? 'danger' : 'warning'}
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setPendingClear(scope);
                    }}
                  >
                    {clearMeta[scope].label}
                  </Button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-2.5">
          <div className={SECTION_LABEL}>{t('settings.a.browser.accessAndSecurity')}</div>
          <div className={`${ISLAND_CARD} space-y-4`}>
            <DomainEditor
              legend={t('settings.a.browser.allowlist')}
              hint={t('settings.a.browser.allowlistHint')}
              values={browser.allowlistDomains}
              placeholder={t('settings.a.browser.domainPlaceholder')}
              onChange={(allowlistDomains) => void persist({ allowlistDomains })}
            />
            <DomainEditor
              legend={t('settings.a.browser.blocklist')}
              hint={t('settings.a.browser.blocklistHint')}
              values={browser.blocklistDomains}
              placeholder={t('settings.a.browser.domainPlaceholder')}
              onChange={(blocklistDomains) => void persist({ blocklistDomains })}
            />
            <div className="flex flex-wrap items-start justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[length:var(--fs-sm)] font-medium">
                  <ShieldCheck className="icon-14 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
                  {t('settings.a.browser.selfSigned')}
                </div>
                <p className="m-0 mt-0.5 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {t('settings.a.browser.selfSignedHint')}
                </p>
              </div>
              <PaneSwitch
                label={t('settings.a.browser.selfSigned')}
                checked={browser.allowLocalhostSelfSigned}
                onToggle={() =>
                  void persist({ allowLocalhostSelfSigned: !browser.allowLocalhostSelfSigned })
                }
              />
            </div>
          </div>
        </div>
      </fieldset>

      {!browserEnabled ? (
        <div className="flex items-start gap-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/55 px-3.5 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <Globe className="icon-16 mt-0.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <span>{t('settings.a.browser.disabledHint')}</span>
        </div>
      ) : null}

      <ModalDialog
        open={pendingClear !== null}
        onOpenChange={(open) => {
          if (!open) setPendingClear(null);
        }}
        title={pendingClear ? clearMeta[pendingClear].label : ''}
        description={pendingClear ? clearMeta[pendingClear].description : undefined}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setPendingClear(null)}>
              {t('settings.a.cancel')}
            </Button>
            <Button
              size="sm"
              variant={pendingClear === 'all' ? 'danger' : 'warning'}
              onClick={() => void confirmClear()}
            >
              {t('settings.a.browser.confirmClear')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </section>
  );
};