import { useI18n } from '@renderer/i18n';
import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { Popover } from '@renderer/components/ui/Popover';
import type { SessionPathGrant } from '@shared/contracts';
import type { SessionPathGrants } from '@renderer/hooks/useSessionPathGrants';

export function SessionGrantsCapsule({ controller, compact = false }: {
  controller: SessionPathGrants;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const { grants, busy, loadError, refresh, revoke, clear } = controller;
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<SessionPathGrant | 'all' | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const refreshingRef = useRef(false);
  const count = grants.length;
  const hasInherited = grants.some((item) => item.inheritedFrom !== null);

  useEffect(() => {
    if (count === 0 && !loadError) {
      setOpen(false);
      setConfirm(null);
    }
  }, [count, loadError]);
  useEffect(() => {
    if (open) headingRef.current?.focus();
  }, [open, confirm]);

  const reload = async () => {
    if (!refresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  };
  const revokeGrants = async (item: SessionPathGrant | 'all') => {
    setFailed(false);
    try {
      const applied = item === 'all' ? await clear?.() : await revoke?.(item);
      if (applied) setConfirm(null);
    } catch {
      setFailed(true);
    }
  };
  const requestConfirmation = (item: SessionPathGrant | 'all' | null) => {
    setFailed(false);
    setConfirm(item);
  };
  const heading = confirm === 'all' ? t('chat.grantsRevokeAllTitle') : confirm ? t('chat.grantsRevokeInheritedTitle') : t('chat.grantsTitle');
  const label = count > 0 ? t('chat.grantsCount', { count }) : t('chat.grantsRefreshTitle');
  if (count === 0 && !loadError) return null;

  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        if (!value && busy && confirm) return;
        setOpen(value);
        if (value) void reload();
        else requestConfirmation(null);
      }}
      side="bottom"
      align="end"
      onOpenAutoFocus={() => headingRef.current?.focus()}
      ariaLabel={t('chat.grantsTitle')}
      className="w-[22rem] max-h-[var(--radix-popover-content-available-height)] space-y-2"
      trigger={(
        <Button
          size="sm"
          variant="ghost"
          title={label}
          aria-label={label}
          className="shrink-0 whitespace-nowrap rounded-full px-2 [-webkit-app-region:no-drag]"
          leftIcon={<ShieldCheck className="icon-14 shrink-0 text-[var(--status-readonly)]" aria-hidden="true" />}
        >
          {!compact && <span className="@max-[660px]/chat-header:hidden">{label}</span>}
          {count > 0 ? <span className={compact ? undefined : '@min-[660px]/chat-header:hidden'}>{count}</span> : null}
        </Button>
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h2 ref={headingRef} tabIndex={-1} className="m-0 text-[length:var(--fs-sm)] font-medium">{heading}</h2>
        {!confirm && refresh ? <Button size="sm" variant="ghost" disabled={busy} loading={refreshing} onClick={() => void reload()}>{loadError ? t('chat.grantsRetry') : t('chat.grantsRefresh')}</Button> : null}
      </div>
      {loadError ? <p role="status" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('chat.grantsLoadFailed')}</p> : null}
      {failed ? <p role="alert" className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t('chat.grantsRevokeFailed')}</p> : null}
      {confirm ? (
        <>
          {confirm !== 'all' ? <p className="m-0 break-all text-[length:var(--fs-xs)]">{confirm.root}</p> : null}
          <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
            {confirm === 'all' && !hasInherited ? t('chat.grantsRevokeAllNote') : t('chat.grantsRevokeInheritedNote')}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" disabled={busy} onClick={() => requestConfirmation(null)}>{t('chat.grantsCancel')}</Button>
            <Button size="sm" variant="danger" loading={busy} onClick={() => void revokeGrants(confirm)}>{t('chat.grantsConfirmRevoke')}</Button>
          </div>
        </>
      ) : (
        <>
          {count > 0 ? (
            <ul className="m-0 list-none space-y-1 p-0">
              {grants.map((item) => (
                <li key={JSON.stringify([item.inheritedFrom, item.root, item.commandPrefix])} className="flex min-w-0 items-center gap-2 border-t border-[var(--border-hairline)] pt-1">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[length:var(--fs-xs)]" title={item.root}>{item.root}</div>
                    <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                      {item.commandPrefix === 'git' ? t('chat.approvalReadonlyGit') :
                        item.commandPrefix ?? (item.access === 'rw' ? t('chat.grantsReadWrite') : t('chat.grantsReadOnly'))}
                      {item.singleTarget ? t('chat.grantsSingleTarget') : ''}{item.inheritedFrom ? t('chat.grantsInherited') : ''}
                    </div>
                  </div>
                  {revoke ? (
                    <Button size="sm" variant="ghost" disabled={busy || refreshing} className="shrink-0" aria-label={t('chat.grantsRevokeTarget', {
                      target: item.commandPrefix ? `${item.commandPrefix} · ${item.root}` : item.root,
                    })} onClick={() => {
                      if (item.inheritedFrom) requestConfirmation(item);
                      else void revokeGrants(item);
                    }}>
                      {t('chat.grantsRevoke')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {count > 0 && clear ? (
            <div className="flex justify-end border-t border-[var(--border-hairline)] pt-1">
              <Button size="sm" variant="secondary" disabled={busy || refreshing} onClick={() => requestConfirmation('all')}>{t('chat.grantsRevokeAll')}</Button>
            </div>
          ) : null}
        </>
      )}
    </Popover>
  );
}
