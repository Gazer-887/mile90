import { useI18n } from '@renderer/i18n';
import { useEffect, useState } from 'react';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { FIELD_INPUT, ISLAND_CARD, SECTION_LABEL } from '../utils/settings-prefs';

export function WebSearchSettingsCard() {
  const { t } = useI18n();
  const bridge = getBridgeOrNull();
  const [key, setKey] = useState('');
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    void bridge?.hasFirecrawlKey?.().then((value) => {
      if (active) setConfigured(value);
    }).catch(() => {
      if (active) setMessage(t('settings.b.webSearchSettingsCard.couldNotReadTheKeyStatus'));
    });
    return () => { active = false; };
  }, [bridge]);

  async function save(value: string | null) {
    if (!bridge?.setFirecrawlKey || saving) return;
    setSaving(true);
    setMessage('');
    try {
      setConfigured(await bridge.setFirecrawlKey(value));
      setKey('');
      setMessage(value === null ? t('settings.b.webSearchSettingsCard.keyRemoved') : t('settings.b.webSearchSettingsCard.keyEncryptedAndSaved'));
    } catch {
      setMessage(t('settings.b.webSearchSettingsCard.couldNotSaveCheckTheKeyAnd'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2.5">
      <div className={SECTION_LABEL}>{t('settings.b.webSearchSettingsCard.webSearch')}</div>
      <div className={`${ISLAND_CARD} space-y-2.5`}>
        <div className="text-[length:var(--fs-sm)] font-medium">{t('settings.b.webSearchSettingsCard.firecrawlApiKey')}</div>
        <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('settings.b.webSearchSettingsCard.webSearchAndPageFetchingConnectDirectly')}
        </p>
        {bridge?.setFirecrawlKey ? (
          <div className="flex flex-wrap items-center gap-2">
            <input aria-label={t('settings.b.webSearchSettingsCard.firecrawlApiKey')} className={`${FIELD_INPUT} min-w-0 flex-1`} type="password"
              autoComplete="off" placeholder={configured ? t('settings.b.webSearchSettingsCard.configuredEnterANewKeyToReplace') : t('settings.b.webSearchSettingsCard.enterAKeyOptional')}
              value={key} maxLength={4096} disabled={saving} onChange={(event) => setKey(event.target.value)} />
            <Button size="sm" disabled={!key.trim() || saving} onClick={() => void save(key.trim())}>{t('settings.b.webSearchSettingsCard.saveKey')}</Button>
            {configured ? <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(null)}>{t('settings.b.webSearchSettingsCard.removeKey')}</Button> : null}
          </div>
        ) : <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.b.webSearchSettingsCard.theDesktopAppCanStoreAnOptional')}</p>}
        {message ? <p role="status" className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{message}</p> : null}
      </div>
    </div>
  );
}
