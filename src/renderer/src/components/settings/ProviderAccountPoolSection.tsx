import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, KeyRound, Plus, Power, RotateCcw, Trash2 } from 'lucide-react';
import type { ProviderAccountPublic, ProviderConfigPublic } from '@shared/contracts';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import {
  saveProviderAccount, setProviderAccountKey, deleteProviderAccount, resetProviderAccountCooldown,
} from '@renderer/services/host-bridge';

interface Props {
  provider: Pick<ProviderConfigPublic, 'id' | 'accounts'>;
  onRefreshProviders?: () => Promise<void>;
}

const field = 'min-w-0 w-full flex-1 basis-36 min-h-[32px] px-2 py-1 rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)]';

export function ProviderAccountPoolSection({ provider, onRefreshProviders }: Props) {
  const { t } = useI18n();
  const providerId = provider.id;
  const accounts = [...(provider.accounts ?? [])].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const [editing, setEditing] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  const [visible, setVisible] = useState(false);
  const [removing, setRemoving] = useState<ProviderAccountPublic | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const epoch = useRef(0);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const cooling = accounts.some(a => (a.cooldownUntil ?? 0) > now);

  useEffect(() => {
    // 不依赖调用方传 key：跨供应商复用实例时同步清掉草稿、明文态与弹窗，并作废旧在途回调。
    epoch.current += 1;
    pending.current = false;
    setEditing(null);
    setLabel('');
    setKey('');
    setVisible(false);
    setRemoving(null);
    setBusy(false);
    setError('');
  }, [providerId]);

  useEffect(() => {
    if (!cooling) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [cooling]);

  function edit(id: string | null) {
    setEditing(id);
    setKey('');
    setLabel('');
    setVisible(false);
    setError('');
  }

  function openRemove(account: ProviderAccountPublic) {
    setError('');
    setRemoving(account);
  }

  function closeRemove() {
    if (busy) return;
    setRemoving(null);
    setError('');
  }

  async function apply(action: () => Promise<unknown>, closeEditor = false) {
    if (pending.current) return;
    const currentEpoch = epoch.current;
    pending.current = true;
    setBusy(true);
    setError('');
    let saved = false;
    try {
      await action();
      saved = true;
      if (epoch.current === currentEpoch) {
        if (closeEditor) edit(null);
        setRemoving(null);
      }
      await onRefreshProviders?.();
    } catch {
      if (epoch.current !== currentEpoch) return;
      setVisible(false);
      setError(t(saved ? 'settings.providerAccounts.refresh' : 'settings.providerAccounts.failed'));
    } finally {
      if (epoch.current === currentEpoch) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  const adding = editing === 'new';
  const valid = key.trim() && (!adding || label.trim());
  const submit = () => {
    if (!valid || !editing) return;
    return apply(() => adding
      ? saveProviderAccount({ providerId, label: label.trim(), apiKey: key.trim() })
      : setProviderAccountKey({ providerId, accountId: editing, apiKey: key.trim() }), true);
  };
  const editor = (
    <form className="flex flex-wrap items-center gap-2 py-2" onSubmit={event => {
      event.preventDefault();
      void submit();
    }}>
      {adding && <input className={field} maxLength={64} disabled={busy} value={label}
        aria-label={t('settings.providerAccounts.label')} placeholder={t('settings.providerAccounts.label')}
        onChange={e => setLabel(e.target.value)} />}
      <div className="min-w-0 flex flex-1 basis-36 items-center gap-1">
        <input className={field} type={visible ? 'text' : 'password'} autoComplete="new-password" spellCheck={false}
          aria-label={t('settings.providerAccounts.key')} placeholder={t('settings.providerAccounts.key')}
          value={key} disabled={busy} onChange={e => setKey(e.target.value)} />
        <IconButton size="sm" variant="ghost" label={t(visible ? 'settings.providerAccounts.hide' : 'settings.providerAccounts.show')}
          aria-pressed={visible} disabled={busy} onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff className="icon-16" aria-hidden="true" /> : <Eye className="icon-16" aria-hidden="true" />}
        </IconButton>
      </div>
      <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => edit(null)}>
        {t('settings.providerAccounts.cancel')}
      </Button>
      <Button size="sm" type="submit" variant="secondary" disabled={!valid || busy}>{t('settings.providerAccounts.save')}</Button>
    </form>
  );
  const alert = error ? <p role="alert" className="m-0 text-[var(--status-danger)]">{error}</p> : null;
  return (
    <section className="min-w-0 space-y-2 border-t border-[var(--border-hairline)] pt-3 text-[length:var(--fs-xs)]">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="m-0 mr-auto text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]">{t('settings.providerAccounts.title')}</h4>
        <Button size="sm" variant="secondary" disabled={busy || !!editing} onClick={() => edit('new')}
          leftIcon={<Plus className="icon-14" aria-hidden="true" />}>
          {t('settings.providerAccounts.add')}
        </Button>
      </div>
      {adding && editor}
      {accounts.map(a => {
        const target = { providerId, accountId: a.id };
        const seconds = Math.max(0, Math.ceil(((a.cooldownUntil ?? 0) - now) / 1000));
        const probing = a.healthState === 'probing';
        const inactive = !a.enabled || !a.hasApiKey;
        const status = !a.enabled ? t('settings.providerAccounts.disabled')
          : !a.hasApiKey ? t('settings.providerAccounts.missing')
            : probing ? t('settings.providerAccounts.probing')
              : seconds ? t('settings.providerAccounts.cooling', { seconds }) : t('settings.providerAccounts.ready');
        const toggleLabel = t(a.enabled ? 'settings.providerAccounts.disable' : 'settings.providerAccounts.enable');
        const updateLabel = t('settings.providerAccounts.update');
        const resetLabel = t('settings.providerAccounts.reset');
        const removeLabel = t('settings.providerAccounts.remove');
        return (
          <div key={a.id} role="group" aria-label={a.label} className="min-w-0 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-all font-medium">{a.label}</span>
              <span className="shrink-0 text-[var(--text-secondary)]">{a.hasApiKey ? a.keyFingerprint || '••••' : t('settings.providerAccounts.unconfigured')}</span>
              <span className={'shrink-0 tabular-nums ' + (inactive ? 'text-[var(--text-muted)]' : seconds || probing
                ? 'text-[var(--status-warning)]' : 'text-[var(--status-success)]')}>{status}</span>
              {!!a.usage?.calls && <span className="tabular-nums text-[var(--text-secondary)]">
                {t('settings.providerAccounts.usage', { calls: a.usage.calls, tokens: a.usage.totalTokens })}
              </span>}
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <IconButton size="sm" variant="ghost" label={`${toggleLabel} · ${a.label}`} aria-label={`${toggleLabel} · ${a.label}`} disabled={busy}
                  onClick={() => apply(() => saveProviderAccount({ ...target, label: a.label, enabled: !a.enabled }))}>
                  <Power className="icon-16" aria-hidden="true" />
                </IconButton>
                <IconButton size="sm" variant="ghost" label={`${updateLabel} · ${a.label}`} aria-label={`${updateLabel} · ${a.label}`} disabled={busy || !!editing}
                  onClick={() => edit(a.id)}>
                  <KeyRound className="icon-16" aria-hidden="true" />
                </IconButton>
                {(seconds > 0 || probing) && <IconButton size="sm" variant="ghost" label={`${resetLabel} · ${a.label}`} aria-label={`${resetLabel} · ${a.label}`} disabled={busy}
                  onClick={() => apply(() => resetProviderAccountCooldown(target))}>
                  <RotateCcw className="icon-16" aria-hidden="true" />
                </IconButton>}
                <IconButton size="sm" variant="ghost-danger" label={`${removeLabel} · ${a.label}`} aria-label={`${removeLabel} · ${a.label}`} disabled={busy}
                  onClick={() => openRemove(a)}>
                  <Trash2 className="icon-16" aria-hidden="true" />
                </IconButton>
              </div>
            </div>
            {editing === a.id && editor}
          </div>
        );
      })}
      {!removing && alert}
      <ModalDialog open={!!removing} onOpenChange={open => { if (!open) closeRemove(); }}
        title={t('settings.providerAccounts.confirm', { label: removing?.label ?? '' })}
        description={t('settings.providerAccounts.warning')}
        footer={<>
          <Button size="sm" variant="ghost" disabled={busy} onClick={closeRemove}>
            {t('settings.providerAccounts.cancel')}
          </Button>
          <Button size="sm" variant="danger" loading={busy} disabled={busy}
            onClick={() => removing && apply(() => deleteProviderAccount({ providerId, accountId: removing.id }), editing === removing.id)}>
            {t('settings.providerAccounts.remove')}
          </Button>
        </>}>
        {alert}
      </ModalDialog>
    </section>
  );
}
