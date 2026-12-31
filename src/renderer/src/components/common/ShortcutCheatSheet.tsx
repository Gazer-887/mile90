import { useI18n } from '@renderer/i18n';
import { SHORTCUTS, SHORTCUT_GROUPS, shortcutGroupLabel, type EffectiveShortcuts } from '@shared/shortcuts';
import { shortcutFromEvent } from '@renderer/services/shortcut-engine';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { Button } from '@renderer/components/ui/Button';
import { ShortcutKeycaps } from './ShortcutKeycaps';

interface Props {
  open: boolean;
  shortcuts: EffectiveShortcuts;
  onClose: () => void;
  onCustomize: () => void;
  onAfterClose?: () => void;
  getReturnFocus?: () => HTMLElement | null;
}

export function ShortcutCheatSheet({ open, shortcuts, onClose, onCustomize, onAfterClose, getReturnFocus }: Props) {
  const { t } = useI18n();
  return (
    <ModalDialog open={open} title={t('workbench.shortcutsTitle')} maxWidthClass="max-w-[680px]" getReturnFocus={getReturnFocus}
      onAfterClose={onAfterClose}
      onOpenChange={next => { if (!next) onClose(); }}
      onKeyDown={event => {
        const binding = shortcuts['app.shortcutCheatSheet'];
        if (!binding || event.repeat || shortcutFromEvent(event.nativeEvent) !== binding) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      footer={<Button size="sm" onClick={onCustomize}>{t('workbench.shortcutsCustomize')}</Button>}>
      <div className="grid items-start gap-x-5 gap-y-4 sm:grid-cols-2">
        {SHORTCUT_GROUPS.map(group => (
          <section key={group} aria-label={shortcutGroupLabel(group)} className="min-w-0 space-y-1">
            <h3 className="mb-2 text-[length:var(--fs-xs)] font-semibold text-[var(--text-secondary)]">{shortcutGroupLabel(group)}</h3>
            <dl className="space-y-1">
              {SHORTCUTS.filter(shortcut => shortcut.group === group).map(({ id, label }) => (
                <div key={id} data-shortcut-id={id} className="flex min-h-7 items-center justify-between gap-2">
                  <dt className="min-w-0 text-[length:var(--fs-sm)]">{label}</dt>
                  <dd className="min-w-0 shrink-0"><ShortcutKeycaps binding={shortcuts[id]} /></dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </ModalDialog>
  );
}
