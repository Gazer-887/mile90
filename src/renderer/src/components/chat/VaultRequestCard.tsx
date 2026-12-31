import { useRef, useState } from 'react';
import { Check, KeyRound, ShieldCheck, User } from 'lucide-react';
import type { RespondVaultRequestInput, RespondVaultRequestResult, VaultCredentialRequest, VaultCredentialResolution } from '@shared/vault';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';

interface Props {
  request: VaultCredentialRequest;
  resolution?: VaultCredentialResolution | null;
  readOnly?: boolean;
  onRespond?: (input: RespondVaultRequestInput) => Promise<RespondVaultRequestResult | void>;
}

export function VaultRequestCard({ request, resolution, readOnly, onRespond }: Props) {
  useI18n();
  const accounts = request.accounts.filter(a => a.policy !== 'manual_only');
  const [selected, select] = useState(accounts[0]?.id);
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState('');
  const lock = useRef(false);
  const done = readOnly || !!resolution;
  const changed = /^(window|page)_/.test(resolution?.reason ?? '');
  const hasSelection = accounts.some(a => a.id === selected);
  const submit = async (mode: RespondVaultRequestInput['mode']) => {
    if (lock.current || done || !onRespond) return;
    if (mode === 'select' && !hasSelection) return;
    lock.current = true;
    setSubmitting(mode);
    setMessage('');
    try {
      const base = { sessionId: request.sessionId, requestId: request.id };
      const result = await onRespond(mode === 'select' ? { ...base, mode, entryId: selected! } : { ...base, mode });
      if (result?.settled) return;
      setMessage(result?.status === 'busy' ? t('chat.vaultBusy') :
        result?.status === 'cancelled' ? t('chat.vaultRetry') : result ? t('chat.vault_failed') : '');
    } catch { setMessage(t('chat.vault_failed')); }
    lock.current = false;
    setSubmitting('');
  };
  const disabled = !!submitting || !onRespond;
  const add = <Button size="sm" variant={accounts.length ? 'ghost' : 'primary'}
    leftIcon={<KeyRound aria-hidden="true" className="icon-16" />}
    disabled={disabled || !request.promptAvailable} loading={submitting === 'add'} onClick={() => void submit('add')}>
    {accounts.length ? t('chat.vaultMore') : t('chat.vaultAdd')}
  </Button>;
  return (
    <section data-vault-card-readonly={done ? 'true' : undefined}
      className="my-3 min-w-0 space-y-3 break-words rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-4 text-[length:var(--fs-sm)] text-[var(--text-primary)] shadow-[var(--shadow-island)]">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-panel)] bg-[color-mix(in_srgb,var(--status-success)_12%,transparent)] text-[var(--status-success)]">
          <ShieldCheck aria-hidden="true" className="icon-18" />
        </span>
        <div className="min-w-0 flex-1"><strong>{t('chat.vaultTitle')}</strong>
          <div className="break-all text-[var(--text-secondary)]">{request.origin}</div>
        </div>
        {done && <span className="shrink-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{t(`chat.vault_${resolution?.status ?? 'expired'}`)}</span>}
      </div>
      {done ? <div className="text-[var(--text-secondary)]">
        {[resolution?.alias, resolution?.maskedAccount, resolution?.temporary && t('chat.vaultTemporary'),
          resolution?.saved && t('chat.vaultSaved'), changed && t('chat.vaultChanged')].filter(Boolean).join(' · ')}
      </div> : <>
        {accounts.length > 0 && <div role="radiogroup" aria-label={t('chat.vaultAccount')} className="max-h-[30vh] space-y-1 overflow-y-auto">
          {accounts.map(a => {
            const active = selected === a.id;
            return <label key={a.id} className={[
              'flex min-w-0 cursor-pointer items-center gap-2 rounded-[var(--radius-control)] border p-2',
              active
                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                : 'border-transparent bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)]',
              'focus-within:border-[var(--accent)] focus-within:ring-1 focus-within:ring-[var(--focus-ring)]',
            ].join(' ')}>
              <input className="sr-only" type="radio" name={request.id} checked={active}
                disabled={disabled} onChange={() => select(a.id)} />
              <User aria-hidden="true" className="icon-16 shrink-0" />
              <span className="min-w-0 flex-1 break-all">{a.alias || a.maskedAccount}
                {a.alias && <span className="ml-2 text-[var(--text-secondary)]">{a.maskedAccount}</span>}</span>
              {active && <Check aria-hidden="true" className="icon-16 shrink-0 text-[var(--accent)]" />}
            </label>;
          })}
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 grow text-[var(--text-secondary)]">{!accounts.length ? t('chat.vaultEmpty') :
            request.action === 'login' ? t('chat.vaultNeed') : t('chat.vaultOnce')}</span>
          {!!accounts.length && add}
          <Button size="sm" variant="ghost" disabled={disabled} loading={submitting === 'cancel'}
            onClick={() => void submit('cancel')}>{t('chat.vaultCancel')}</Button>
          {accounts.length ? <Button size="sm" variant="primary" loading={submitting === 'select'}
            disabled={disabled || !hasSelection} onClick={() => void submit('select')}>
            {request.action === 'login' ? t('chat.vaultLogin') : t('chat.vaultFill')}</Button> : add}
        </div>
        {(!request.promptAvailable || message) && <div role="status" className="text-[var(--text-secondary)]">
          {message || t('chat.vaultNoPrompt')}</div>}
      </>}
    </section>
  );
}
