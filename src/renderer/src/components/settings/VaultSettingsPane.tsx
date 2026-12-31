import React, { useEffect, useRef, useState } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import type { VaultEntry, VaultPatch, VaultResult, VaultStatus, VaultUsagePolicy } from '@renderer/types/bridge';
import { Button } from '@renderer/components/ui/Button';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { MasterDetailLayout } from './MasterDetailLayout';

const policies: VaultUsagePolicy[] = ['ask', 'autofill', 'manual_only'];
const box = 'divide-y divide-[var(--border-hairline)] rounded-[var(--radius-control)] border border-[var(--border-hairline)] px-4';
const row = 'flex flex-wrap items-center justify-between gap-2 py-3';
const heading = 'mb-2 font-medium text-[var(--text-secondary)]';

export function VaultSettingsPane() {
  const { t } = useI18n();
  const bridge = typeof window === 'undefined' ? undefined : window.jiushililu;
  const [status, setStatus] = useState<VaultStatus>();
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const [selected, select] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ id: string; alias: string }>();
  const [added, setAdded] = useState<string>();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [reload, retry] = useState(0);
  const [working, setBusy] = useState(false);
  const busy = working || loading;
  const [notice, setNotice] = useState('');
  const [deleting, setDeleting] = useState<VaultEntry>();
  const lock = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const failed = t('settings.a.vault.failed');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setNotice('');
    void (async () => {
      try {
        if (typeof bridge?.vaultGetStatus !== 'function' || typeof bridge.vaultList !== 'function') {
          if (active) setNotice(failed);
          return;
        }
        const state = await bridge.vaultGetStatus();
        const items = state.available ? await bridge.vaultList() : [];
        if (active) {
          setStatus(state);
          setEntries(items);
        }
      } catch {
        if (active) setNotice(failed);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [bridge, failed, reload]);

  const run = async (work: () => Promise<void>) => {
    if (lock.current || loading) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    try {
      await work();
    } catch {
      setNotice(failed);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const accept = (entry: VaultEntry) => {
    setEntries(old => [entry, ...old.filter(item => item.id !== entry.id)]);
    setNotice(t('settings.a.vault.saved'));
  };
  const focusList = () => {
    window.requestAnimationFrame(() => {
      const host = root.current;
      const current = host?.querySelector<HTMLElement>('[data-master-item][aria-current="true"]');
      const first = host?.querySelector<HTMLElement>('[data-master-item]');
      (current ?? first ?? addButton.current)?.focus();
    });
  };
  const prompt = (id?: string) => run(async () => {
    let result: VaultResult;
    if (id) {
      if (typeof bridge?.vaultReplaceViaPrompt !== 'function') {
        setNotice(failed);
        return;
      }
      result = await bridge.vaultReplaceViaPrompt(id);
    } else {
      if (typeof bridge?.vaultAddViaPrompt !== 'function') {
        setNotice(failed);
        return;
      }
      result = await bridge.vaultAddViaPrompt();
    }
    if (result.status !== 'saved') {
      setNotice(t(`settings.a.vault.${result.status}`));
      return;
    }
    accept(result.entry);
    select(result.entry.id);
    setDraft(undefined);
    setQuery('');
    if (!id && window.innerWidth < 880) setAdded(result.entry.id);
  });
  const ready = status?.available && status.promptAvailable;
  const feedbackVisible = !loading && Boolean(!status?.available || !ready || notice);
  const showRetry = feedbackVisible && (!ready || notice === failed);
  const feedback = feedbackVisible ? (
    <div className="flex flex-wrap items-center gap-2 text-[length:var(--fs-sm)]" role="status">
      {status && !ready ? <span>{status.available ? t('settings.a.vault.notReady') : t('settings.a.vault.unavailable')}</span> : null}
      {notice}
      {showRetry && <Button variant="ghost" disabled={busy} onClick={() => retry(n => n + 1)}>{t('settings.a.vault.retry')}</Button>}
    </div>
  ) : null;

  return (
    <div data-vault="" ref={root} className="space-y-3 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold text-[length:var(--fs-lg)]">{t('settings.a.nav.data-vault')}</h2>
        <span className="inline-flex items-center gap-1 text-[var(--status-auto)]"><ShieldCheck className="icon-16" />{t('settings.a.vault.local')}</span>
      </div>
      {feedback}
      <MasterDetailLayout
        className={showRetry ? 'h-[max(420px,calc(100vh-184px))]' : 'h-[max(420px,calc(100vh-168px))]'}
        listLabel={t('settings.a.nav.data-vault')} searchPlaceholder={t('settings.a.vault.search')}
        loading={loading} query={query} onQueryChange={setQuery}
        emptyListLabel={status?.available ? t('settings.a.vault.empty') : null}
        items={entries.map(e => ({
          id: e.id, label: e.alias || e.origin.replace(/^(?:https|app):\/\//, ''), description: e.maskedAccount,
          keywords: e.origin, icon: <KeyRound className="icon-14" />,
        }))}
        selectedId={selected} onSelect={select} detailOpen={!!added && added === selected}
        onDetailClose={() => {
          setAdded(undefined);
          window.requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[data-master-item][aria-current="true"]')?.focus());
        }}
        listFooter={
          <div className="shrink-0 border-t border-[var(--border-hairline)] pt-2">
            <Button ref={addButton} variant="primary" className="w-full justify-center" disabled={!ready || busy} onClick={() => void prompt()}>
              {t('settings.a.vault.add')}
            </Button>
          </div>
        }
        renderDetail={id => {
          const entry = entries.find(item => item.id === id);
          if (!entry) return null;
          const alias = draft?.id === id ? draft.alias : entry.alias;
          const update = (patch: VaultPatch) => run(async () => {
            if (typeof bridge?.vaultUpdateMeta !== 'function') {
              setNotice(failed);
              return;
            }
            accept(await bridge.vaultUpdateMeta(id, patch));
            if (patch.alias !== undefined) setDraft(undefined);
          });
          return (
            <div className="space-y-5">
              <section>
                <h3 className={heading}>{t('settings.a.vault.site')}</h3>
                <div className={box}>
                  <div className={row}>{t('settings.a.vault.origin')}<b className="break-all">{entry.origin}</b></div>
                  <div className={row}>{t('settings.a.vault.account')}<bdi>{entry.maskedAccount}</bdi></div>
                  <div className={row}>
                    <label className="flex min-w-0 flex-1 items-center gap-3">{t('settings.a.vault.alias')}
                      <input className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1.5"
                        maxLength={80} value={alias} disabled={busy} onChange={e => setDraft({ id, alias: e.currentTarget.value })} />
                    </label>
                    <Button variant="ghost" disabled={busy || alias.trim() === entry.alias} onClick={() => void update({ alias })}>{t('settings.a.vault.save')}</Button>
                  </div>
                  <div className={row}>{t('settings.a.vault.password')}
                    <Button variant="secondary" disabled={busy || !ready} onClick={() => void prompt(id)}>{t('settings.a.vault.replace')}</Button>
                  </div>
                </div>
              </section>
              <section>
                <h3 className={heading}>{t('settings.a.vault.scope')}</h3>
                <div className={box}>
                  <div className={row}>{t('settings.a.vault.policy')}
                    <SelectMenu disabled={busy} ariaLabel={t('settings.a.vault.policy')} value={entry.policy}
                      options={policies.map(value => ({ value, label: t(`settings.a.vault.${value}`) }))}
                      onValueChange={value => void update({ policy: value as VaultUsagePolicy })} />
                  </div>
                  {entry.policy === 'autofill' && <p className="py-2 text-[var(--status-ask)]">{t('settings.a.vault.hint')}</p>}
                  <label className={row}>{t('settings.a.vault.exact')}
                    <input type="checkbox" role="switch" className="accent-[var(--accent)]" checked={entry.exactOriginOnly}
                      disabled={busy} onChange={e => void update({ exactOriginOnly: e.currentTarget.checked })} />
                  </label>
                </div>
              </section>
              <section>
                <h3 className={heading}>{t('settings.a.vault.recent')}</h3>
                <div className={box}>
                  {!entry.recentUsage.length && <p className="py-3 text-[var(--text-muted)]">{t('settings.a.vault.unused')}</p>}
                  {entry.recentUsage.map((use, i) => <div className={row} key={`${use.at}-${i}`}>
                    <time>{new Date(use.at).toLocaleString()}</time>
                    {t(`settings.a.vault.${use.action}`)} · {t(`settings.a.vault.outcome.${use.outcome}`)}
                  </div>)}
                </div>
              </section>
              <div className={row}>
                <Button variant="ghost-danger" disabled={busy} onClick={() => setDeleting(entry)}>{t('settings.a.vault.delete')}</Button>
                <Button variant="secondary" disabled={busy} onClick={() => void run(async () => {
                  if (typeof bridge?.vaultRevokeGrants !== 'function') {
                    setNotice(failed);
                    return;
                  }
                  accept(await bridge.vaultRevokeGrants(id));
                  setNotice(t('settings.a.vault.revoked'));
                })}>{t('settings.a.vault.revoke')}</Button>
              </div>
            </div>
          );
        }}
      />
      {deleting && <ModalDialog open title={t('settings.a.vault.delete')} description={t('settings.a.vault.confirm')}
        onOpenChange={open => { if (!open && !busy) setDeleting(undefined); }}
        footer={<>
          <Button variant="secondary" disabled={busy} onClick={() => setDeleting(undefined)}>{t('settings.a.vault.cancel')}</Button>
          <Button variant="danger" disabled={busy} onClick={() => void run(async () => {
            if (typeof bridge?.vaultDelete !== 'function') {
              setNotice(failed);
              return;
            }
            const removed = deleting.id;
            await bridge.vaultDelete(removed);
            setEntries(old => old.filter(e => e.id !== removed));
            setDraft(old => (old?.id === removed ? undefined : old));
            setAdded(old => (old === removed ? undefined : old));
            setDeleting(undefined);
            select(null);
            focusList();
          })}>{t('settings.a.vault.remove')}</Button>
        </>}>
        <p className="break-all">{deleting.origin} · {deleting.maskedAccount}</p>
        {notice === failed && <p role="alert">{failed}</p>}
      </ModalDialog>}
    </div>
  );
}
