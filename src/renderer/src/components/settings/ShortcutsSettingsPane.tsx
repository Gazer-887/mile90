import { useI18n } from '@renderer/i18n';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import { SHORTCUTS, SHORTCUT_GROUPS, detectShortcutConflicts, getEffectiveShortcuts, shortcutGroupLabel, type ShortcutId, type ShortcutOverrides } from '@shared/shortcuts';
import { isShortcutComposing, shortcutFromEvent, usesMacShortcuts } from '@renderer/services/shortcut-engine';
import { ShortcutKeycaps } from '@renderer/components/common/ShortcutKeycaps';
import { Button } from '@renderer/components/ui/Button';

interface Props {
  overrides: ShortcutOverrides;
  onSave: (overrides: ShortcutOverrides) => Promise<boolean>;
}

interface Change {
  id: ShortcutId;
  next: ShortcutOverrides;
  conflicts: ShortcutId[];
}

const searchClass = 'h-8 min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] pl-8 pr-2 text-[length:var(--fs-sm)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]';

export function ShortcutsSettingsPane({ overrides, onSave }: Props) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState('');
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const [candidate, setCandidate] = useState<Change | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const buttons = useRef(new Map<ShortcutId, HTMLButtonElement>());
  const confirmRef = useRef<HTMLButtonElement>(null);
  const resetRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const isMac = usesMacShortcuts();
  const effective = getEffectiveShortcuts(overrides, isMac);
  const needle = query.trim().toLowerCase();
  const matches = SHORTCUTS.filter(({ id, label, description, group }) =>
    [label, description, shortcutGroupLabel(group), effective[id] ?? t('settings.a.shortcuts.disabled')].some(text => text.toLowerCase().includes(needle)),
  );

  useEffect(() => {
    if (candidate) confirmRef.current?.focus();
  }, [candidate]);

  const returnFocus = (id: ShortcutId | null) => {
    // 等等待状态、确认条更新后，才把焦点送回可操作的控件。
    requestAnimationFrame(() => {
      const button = id ? buttons.current.get(id) : resetRef.current;
      (button && !button.disabled ? button : searchRef.current)?.focus();
    });
  };

  const save = async (next: ShortcutOverrides, id: ShortcutId | null) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    let ok = false;
    try {
      ok = await onSave(next);
    } catch {
      // 失败时保留操作位置，可以再次尝试。
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    if (ok) {
      setRecording(null);
      setCandidate(null);
      returnFocus(id);
    } else {
      setNotice(t('settings.a.shortcuts.saveFailed'));
      if (id) setCandidate({ id, next, conflicts: [] });
      else returnFocus(null);
    }
  };

  const propose = (id: ShortcutId, key: string | null | undefined) => {
    const next = { ...overrides };
    if (key === undefined) delete next[id];
    else next[id] = key;
    const conflicts = detectShortcutConflicts(getEffectiveShortcuts(next, isMac)).flatMap(({ first, second }) =>
      first === id ? [second] : second === id ? [first] : [],
    );
    setRecording(null);
    setNotice(null);
    if (conflicts.length > 0) {
      for (const other of conflicts) next[other] = null;
      setCandidate({ id, next, conflicts });
      return;
    }
    void save(next, id);
  };

  const cancel = (id: ShortcutId) => {
    setRecording(null);
    setCandidate(null);
    setNotice(null);
    returnFocus(id);
  };

  const record = (event: KeyboardEvent<HTMLButtonElement>, id: ShortcutId) => {
    const key = event.key;
    if (isShortcutComposing(event.nativeEvent) || event.nativeEvent.getModifierState('AltGraph')) return;
    if (key === 'Tab') {
      setRecording(null);
      setNotice(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || ['Control', 'Alt', 'Meta', 'Shift'].includes(key)) return;
    if (key === 'Escape') return cancel(id);
    if (key === 'Backspace' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) return propose(id, null);
    const binding = shortcutFromEvent(event.nativeEvent);
    if (!binding) {
      const editing = (event.ctrlKey || event.metaKey) && /^[cvxazy]$/i.test(key);
      setNotice(editing ? t('settings.a.shortcuts.reserved') : t('settings.a.shortcuts.invalid'));
      return;
    }
    propose(id, binding === getEffectiveShortcuts({}, isMac)[id] ? undefined : binding);
  };

  return (
    <section aria-labelledby="shortcut-settings-title" className="space-y-4">
      <h2 id="shortcut-settings-title" className="text-[length:var(--fs-lg)] font-semibold">{t('settings.a.nav.shortcuts')}</h2>
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative flex min-w-[150px] flex-1 items-center">
          <Search className="icon-14 pointer-events-none absolute left-2.5 text-[var(--text-muted)]" aria-hidden="true" />
          <input ref={searchRef} type="search" aria-label={t('settings.a.shortcuts.filter')} placeholder={t('settings.a.shortcuts.filter')} value={query} className={searchClass}
            onChange={event => {
              setQuery(event.target.value);
              setRecording(null);
              setCandidate(null);
              setNotice(null);
            }} />
        </label>
        <Button ref={resetRef} size="sm" disabled={saving || Object.keys(overrides).length === 0}
          onClick={() => { setRecording(null); setCandidate(null); void save({}, null); }}>{t('settings.a.shortcuts.resetAll')}</Button>
      </div>
      {notice && !recording ? <p role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{notice}</p> : null}
      {matches.length === 0 ? <p role="status" className="text-[length:var(--fs-sm)] text-[var(--text-muted)]">{t('settings.a.shortcuts.noMatches')}</p> : null}
      {SHORTCUT_GROUPS.map(group => {
        const rows = matches.filter(row => row.group === group);
        if (!rows.length) return null;
        return (
          <section key={group} aria-label={shortcutGroupLabel(group)} className="space-y-2">
            <h3 className="text-[length:var(--fs-sm)] font-medium text-[var(--text-secondary)]">{shortcutGroupLabel(group)}</h3>
            {rows.map(({ id, label, description }) => (
              <div key={id} data-shortcut-id={id} className="space-y-2 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-island)] px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-1 basis-[190px]">
                    <p className="text-[length:var(--fs-sm)] font-medium">{label}</p>
                    <p className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{description}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button ref={button => { if (button) buttons.current.set(id, button); else buttons.current.delete(id); }}
                      size="sm" aria-label={t('settings.a.shortcuts.editBinding', { label })} aria-describedby={recording === id ? `record-${id}` : undefined}
                      data-shortcut-recording={recording === id ? 'true' : undefined} disabled={saving}
                      className={recording === id ? 'outline-2 outline-offset-1 outline-[var(--focus-ring)]' : ''}
                      onClick={() => { setRecording(id); setCandidate(null); setNotice(null); }}
                      onBlur={() => { if (recording === id) { setRecording(null); setNotice(null); } }}
                      onKeyDown={event => { if (recording === id) record(event, id); }}>
                      {recording === id ? t('settings.a.shortcuts.record') : <ShortcutKeycaps binding={effective[id]} />}
                    </Button>
                    {Object.hasOwn(overrides, id) ? <Button size="sm" variant="ghost" disabled={saving}
                      aria-label={t('settings.a.shortcuts.resetBinding', { label })} onClick={() => propose(id, undefined)}>{t('settings.a.resetDefault')}</Button> : null}
                  </div>
                </div>
                {/* 录键提示常驻占位：出现/消失不再把下面的行整体顶下去。 */}
                <p
                  id={`record-${id}`}
                  role={recording === id ? 'status' : undefined}
                  aria-hidden={recording === id ? undefined : true}
                  className={`min-h-[calc(var(--fs-xs)*var(--lh-base))] text-[length:var(--fs-xs)] text-[var(--text-secondary)]${recording === id ? '' : ' invisible'}`}
                >
                  {recording === id ? notice ?? t('settings.a.shortcuts.recordHint') : ''}
                </p>
                {candidate?.id === id ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2">
                    {candidate.conflicts.length > 0 ? <p role="status" className="text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                      {t('settings.a.shortcuts.conflicts', {
                        labels: new Intl.ListFormat(locale).format(candidate.conflicts.map(
                          other => SHORTCUTS.find(row => row.id === other)?.label ?? other,
                        )),
                      })}
                    </p> : null}
                    <div className="flex gap-1.5">
                      <Button ref={confirmRef} size="sm" disabled={saving} onClick={() => void save(candidate.next, id)}>
                        {candidate.conflicts.length > 0 ? t('settings.a.shortcuts.replace') : t('settings.a.retry')}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={saving} onClick={() => cancel(id)}>{t('settings.a.cancel')}</Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </section>
        );
      })}
    </section>
  );
}
