import { useI18n } from '@renderer/i18n';
import { formatShortcutForDisplay } from '@shared/shortcuts';
import { usesMacShortcuts } from '@renderer/services/shortcut-engine';

export function ShortcutKeycaps({ binding, compact = false }: { binding: string | null; compact?: boolean }) {
  const { t } = useI18n();
  if (!binding) return <span className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">{t('workbench.shortcutsDisabled')}</span>;
  const keys = formatShortcutForDisplay(binding, usesMacShortcuts());
  if (compact) {
    const separator = usesMacShortcuts() ? '' : '+';
    return <kbd className="text-[var(--text-primary)] font-mono whitespace-nowrap">{keys.join(separator)}</kbd>;
  }
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-0.5">
      {keys.map((key, index) => (
        <span key={`${index}:${key}`} className="inline-flex items-center gap-0.5">
          {index > 0 ? <span className="text-[length:var(--fs-count)] text-[var(--text-secondary)]">+</span> : null}
          <kbd className="text-[var(--text-primary)] whitespace-nowrap rounded-[var(--radius-tag)] border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[length:var(--fs-xs)] shadow-[inset_0_-1px_0_var(--border-strong)]">{key}</kbd>
        </span>
      ))}
    </span>
  );
}
