import React, { useId, useState } from 'react';
import { Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { CUSTOM_HEADER_LIMIT, customHeaderRowError, type CustomHeaderRow } from './ProviderDraft';

const INPUT = 'min-w-0 w-full min-h-[36px] px-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus:outline-none';

export const CustomHeadersEditor: React.FC<{
  rows: CustomHeaderRow[];
  onChange: (rows: CustomHeaderRow[]) => void;
}> = ({ rows, onChange }) => {
  const { t } = useI18n();
  const id = useId();
  const [visible, setVisible] = useState<number | null>(null);
  const [rejectedPaste, setRejectedPaste] = useState<{ rowId: number; field: 'name' | 'value' } | null>(null);

  const update = (rowId: number, field: 'name' | 'value', value: string) => {
    setRejectedPaste(null);
    onChange(rows.map(row => row.id === rowId ? { ...row, [field]: value } : row));
  };
  const handlePaste = (event: React.ClipboardEvent<HTMLInputElement>, rowId: number, field: 'name' | 'value') => {
    const pasted = event.clipboardData.getData('text');
    if (/[\r\n]/.test(pasted) || pasted.includes('\0')) {
      event.preventDefault();
      setRejectedPaste({ rowId, field });
    }
  };

  return (
    <details
      className="border-t border-[var(--border-hairline)] pt-2"
      onToggle={event => { if (!event.currentTarget.open) setVisible(null); }}
    >
      <summary className="cursor-pointer py-1 text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">
        {t('settings.providerExtras.customHeaders')}
      </summary>
      <div className="mt-2 space-y-2">
        {rows.map((row, index) => {
          const pasted = rejectedPaste?.rowId === row.id ? rejectedPaste.field : null;
          const error = pasted === 'name' ? 'settings.providerExtras.invalidHeaderName'
            : pasted === 'value' ? 'settings.providerExtras.invalidHeaderValue' : customHeaderRowError(row);
          const revealed = visible === row.id;
          const detailId = id + '-' + row.id;
          const number = index + 1;
          return (
            <div key={row.id} className="space-y-1">
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] gap-1.5 items-center">
                <input
                  value={row.name}
                  aria-label={t('settings.providerExtras.headerNameNumber', { number })}
                  aria-invalid={error && error !== 'settings.providerExtras.invalidHeaderValue' ? true : undefined}
                  aria-describedby={error ? detailId : undefined}
                  placeholder={t('settings.providerExtras.headerName')}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => update(row.id, 'name', event.target.value)}
                  onPaste={event => handlePaste(event, row.id, 'name')}
                  className={INPUT}
                />
                <input
                  value={row.value}
                  type={revealed ? 'text' : 'password'}
                  aria-label={t('settings.providerExtras.headerValueNumber', { number })}
                  aria-invalid={error === 'settings.providerExtras.invalidHeaderValue' ? true : undefined}
                  aria-describedby={error ? detailId : undefined}
                  placeholder={t('settings.providerExtras.headerValue')}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => update(row.id, 'value', event.target.value)}
                  onPaste={event => handlePaste(event, row.id, 'value')}
                  className={INPUT}
                />
                <IconButton
                  size="sm"
                  label={t(revealed ? 'settings.providerExtras.hideHeader' : 'settings.providerExtras.showHeader', { number })}
                  aria-pressed={revealed}
                  onClick={() => setVisible(revealed ? null : row.id)}
                >
                  {revealed ? <EyeOff className="icon-16" aria-hidden="true" /> : <Eye className="icon-16" aria-hidden="true" />}
                </IconButton>
                <IconButton
                  size="sm"
                  label={t('settings.providerExtras.removeHeader', { number })}
                  onClick={() => {
                    if (revealed) setVisible(null);
                    if (pasted) setRejectedPaste(null);
                    onChange(rows.filter(item => item.id !== row.id));
                  }}
                >
                  <Trash2 className="icon-16" aria-hidden="true" />
                </IconButton>
              </div>
              {error ? <p id={detailId} role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{t(error)}</p> : null}
            </div>
          );
        })}
        <Button
          size="sm"
          disabled={rows.length >= CUSTOM_HEADER_LIMIT}
          leftIcon={<Plus className="icon-14" aria-hidden="true" />}
          onClick={() => onChange([...rows, { id: (rows.at(-1)?.id ?? -1) + 1, name: '', value: '' }])}
        >
          {t('settings.providerExtras.addHeader')}
        </Button>
        {rows.length >= CUSTOM_HEADER_LIMIT ? (
          <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('settings.providerExtras.headerLimit')}</p>
        ) : null}
      </div>
    </details>
  );
};
