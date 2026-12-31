import { resolveHandbackActions } from '@renderer/utils/recovery-semantics';
import React, { useEffect, useRef, useState } from 'react';
import { Check, Hand, KeyRound, X } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import type { BrowserPageSummary } from '@shared/browser';
import type { VaultQuickFillInput, VaultQuickFillListResult } from '@shared/vault';

interface Props {
  page: BrowserPageSummary;
  refresh: number;
  onCollapse: () => void;
  onHandback: (resume: boolean) => Promise<void>;
  onClose: () => Promise<void>;
}

/** 空白页或被拦截的地址没有合法 origin；渲染头部不能因此抛错。 */
function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

export function BrowserVaultStrip({ page, refresh, onCollapse, onHandback, onClose }: Props) {
  const { t } = useI18n();
  const [list, setList] = useState<VaultQuickFillListResult>();
  const [selected, select] = useState('');
  const [failed, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, reload] = useState(0);
  const pending = useRef(false);
  const { pageId, takenOver, vaultHandover, ephemeral } = page;
  useEffect(() => {
    if (takenOver) return;
    let live = true;
    setList(undefined);
    fail(false);
    window.jiushililu?.vaultListForPage?.(pageId).then(data => {
      if (!live) return;
      setList(data);
      select(id => data.accounts.some(a => a.id === id) ? id : data.accounts[0]?.id ?? '');
    }).catch(() => { if (live) fail(true); });
    return () => { live = false; };
  }, [pageId, takenOver, refresh, revision]);

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    fail(false);
    try { await task(); } catch { fail(true); }
    finally { pending.current = false; setBusy(false); }
  }
  function invoke(mode: VaultQuickFillInput['mode'], action: 'fill' | 'login' = 'fill') {
    if (!list) return;
    const base = { pageId, documentId: list.documentId };
    const input: VaultQuickFillInput = mode === 'add' ? { ...base, mode, action } :
      mode === 'replace' ? { ...base, mode, entryId: selected } : { ...base, mode, entryId: selected, action };
    void run(async () => {
      const result = await window.jiushililu?.vaultQuickFill?.(input);
      if (!result?.ok) fail(result?.status !== 'cancelled');
      else if (mode === 'replace') reload(v => v + 1);
    });
  }
  const shell = 'shrink-0 max-h-[45%] overflow-auto border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[length:var(--fs-xs)] text-[var(--text-primary)]';
  const row = 'flex items-center flex-wrap gap-2';
  const handback = resolveHandbackActions();
  if (takenOver) return (
    <div className={shell + ' ' + row}>
      <Hand className="icon-16" aria-hidden="true" />
      <span className="flex-1 min-w-0" role="status">{vaultHandover === 'filled' ? t('workbench.vaultFilled') :
        vaultHandover === 'submitted' ? t('workbench.vaultSubmitted') : vaultHandover === 'reentry' ?
          t('workbench.vaultReentry') : t('workbench.browserTakeoverActive')}</span>
      {ephemeral && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(onClose)}>{t('workbench.vaultCloseTemp')}</Button>}
      {handback.showHandbackOnly && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(() => onHandback(false))}>{t('workbench.vaultReturn')}</Button>}
      <Button variant={handback.primaryVariant} size="sm" disabled={busy} onClick={() => void run(() => onHandback(true))}>{t('workbench.vaultContinue')}</Button>
    </div>
  );
  return (
    <section className={shell} aria-busy={busy} onKeyDown={event => {
      if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCollapse(); }
    }}>
      <div className={row}>
        <KeyRound className="icon-14 shrink-0 text-[var(--accent)]" aria-hidden="true" />
        <strong className="break-all flex-1 min-w-0 font-semibold">{list?.origin || originOf(page.url)}</strong>
        {ephemeral && <span className="shrink-0 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-1.5 py-0.5 text-[var(--text-secondary)]">{t('workbench.vaultTempTab')}</span>}
        <IconButton autoFocus size="sm" label={t('workbench.vaultCollapse')} disabled={busy} onClick={onCollapse}><X className="icon-14" aria-hidden="true" /></IconButton>
      </div>
      {failed && <p role="alert" className="mt-1.5 text-[var(--status-danger)]">{t('workbench.vaultFailed')}</p>}
      {list && list.accounts.length > 0 && (
        <div className="mt-2 space-y-1">
          {list.accounts.map(a => {
            const active = a.id === selected;
            return (
              <button key={a.id} type="button" disabled={busy} aria-pressed={active} onClick={() => select(a.id)}
                className={[
                  'w-full flex items-center gap-2.5 rounded-[var(--radius-control)] border px-2.5 py-1.5 text-left transition-colors cursor-pointer disabled:opacity-55',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                  active
                    ? 'border-[var(--accent)] bg-[var(--bg-island)] text-[var(--text-primary)]'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-island)]/60 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]',
                ].join(' ')}>
                <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]">
                  {(a.alias || a.maskedAccount).slice(0, 1).toUpperCase()}
                </span>
                <span className="truncate font-medium text-[var(--text-primary)]">{a.alias}</span>
                <span className="truncate flex-1 min-w-0 text-[var(--text-muted)]">{a.maskedAccount}</span>
                {active && <Check className="icon-14 shrink-0 text-[var(--accent)]" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
      {list && <div className="mt-2 flex items-center justify-end flex-wrap gap-2">
        {!selected && <span className="flex-1 min-w-0 text-[var(--text-muted)]">{t('workbench.vaultEmpty')}</span>}
        <Button variant={selected ? 'ghost' : 'primary'} size="sm" disabled={busy || !list.promptAvailable}
          onClick={() => invoke('add')}>{t('workbench.vaultAddAccount')}</Button>
        {selected && <>
          <Button variant="ghost" size="sm" disabled={busy || !list.promptAvailable} onClick={() => invoke('replace')}>{t('workbench.vaultReplaceAccount')}</Button>
          <Button variant="ghost" size="sm" className="border-[var(--border-strong)]! text-[var(--text-primary)]!" disabled={busy} onClick={() => invoke('select', 'login')}>{t('workbench.vaultFillLogin')}</Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => invoke('select')}>{t('workbench.vaultFillOnly')}</Button>
        </>}
      </div>}
    </section>
  );
}
