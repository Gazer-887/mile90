import React, { useState } from 'react';
import { ChevronDown, Pin, PinOff } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { renderSlotIcon, type PluginSlotItem } from '@renderer/components/plugins/PluginSlotRenderer';
import {
  DEFAULT_WORKBENCH_PINNED_CARDS, normalizeWorkbenchPinnedCards, workbenchTabDisplayTitle,
  type WorkbenchStarterTabKind,
} from '@shared/workbench-window';
import { STARTER_TAB_KINDS, TAB_KIND_META } from './tab-meta';

export interface WorkbenchHomeCardsProps {
  pinnedCards: readonly WorkbenchStarterTabKind[];
  onOpenKind: (kind: WorkbenchStarterTabKind) => void;
  onUpdatePinnedCards?: (next: WorkbenchStarterTabKind[]) => void;
  pluginSlots?: readonly PluginSlotItem[];
  onOpenPluginTab?: (item: PluginSlotItem) => void;
}

const grid = 'grid grid-cols-1 @[420px]:grid-cols-2 gap-2';
const card = 'group relative flex min-w-0 rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]';
const open = 'flex min-w-0 flex-1 items-start gap-2 rounded-[var(--radius-panel)] p-3 text-left hover:bg-[var(--bg-hover)] cursor-pointer';
const action = 'inline-flex items-center gap-1 rounded-[var(--radius-control)] p-1.5 hover:bg-[var(--bg-hover)] cursor-pointer disabled:opacity-50 disabled:cursor-default';

export function WorkbenchHomeCards({
  pinnedCards, onOpenKind, onUpdatePinnedCards, pluginSlots = [], onOpenPluginTab,
}: WorkbenchHomeCardsProps) {
  const { t } = useI18n();
  const pins = normalizeWorkbenchPinnedCards(pinnedCards);
  const remaining = STARTER_TAB_KINDS.filter((kind) => !pins.includes(kind));
  const [expanded, setExpanded] = useState(false);
  const isDefault = pins.join() === DEFAULT_WORKBENCH_PINNED_CARDS.join();

  const renderKind = (kind: WorkbenchStarterTabKind) => {
    const pinned = pins.includes(kind);
    const label = workbenchTabDisplayTitle(kind);
    const hint = pinned ? t('workbench.homeUnpin') : t('workbench.homePin');
    const Icon = pinned ? PinOff : Pin;
    return (
      <div key={kind} className={card}>
        <button type="button" className={open} onClick={() => onOpenKind(kind)}>
          <span className="mt-0.5 shrink-0">{TAB_KIND_META[kind].icon}</span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="block font-medium">{label}</span>
            <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">
              {t(TAB_KIND_META[kind].description)}
            </span>
          </span>
        </button>
        {onUpdatePinnedCards && (
          <button
            type="button" title={hint} aria-label={`${hint} · ${label}`} aria-pressed={pinned}
            className={`${action} mt-1 mr-1 self-start text-[var(--text-secondary)] ${pinned ? '[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus:opacity-100' : ''}`}
            onClick={() => onUpdatePinnedCards(pinned ? pins.filter((item) => item !== kind) : [...pins, kind])}
          >
            <Icon className="icon-14" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="h-full overflow-y-auto thin-scrollbar p-4 flex flex-col">
      <div className="@container my-auto w-full max-w-[680px] mx-auto space-y-3 text-[length:var(--fs-sm)] text-[var(--text-primary)]">
        <div className="font-medium">{t('workbench.startHere')}</div>
        {pins.length ? <div className={grid}>{pins.map(renderKind)}</div> : (
          <p className="text-[var(--text-secondary)]">{t('workbench.homeEmpty')}</p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-1">
          <button type="button" aria-expanded={expanded} className={`${action} text-[var(--accent)]`}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? t('workbench.homeLess') : t('workbench.homeMore')}
            <ChevronDown aria-hidden="true" className={expanded ? 'icon-14 rotate-180' : 'icon-14'} />
          </button>
          {onUpdatePinnedCards && (
            <button type="button" className={action} disabled={isDefault}
              onClick={() => onUpdatePinnedCards([...DEFAULT_WORKBENCH_PINNED_CARDS])}>
              {t('workbench.homeReset')}
            </button>
          )}
        </div>
        {expanded && (
          <>
            {remaining.length ? <div className={grid}>{remaining.map(renderKind)}</div> : (
              <p className="text-[var(--text-muted)]">{t('workbench.homeAllPinned')}</p>
            )}
            {pluginSlots.length > 0 && (
              <>
                <div className="font-medium">{t('workbench.pluginExtensions')}</div>
                <div className={grid}>
                  {pluginSlots.map((item) => (
                    <div key={`${item.plugin.manifest.id}:${item.declaration.id}`} className={card}>
                      <button type="button" className={open} onClick={() => onOpenPluginTab?.(item)}>
                        {renderSlotIcon(item.declaration.icon ?? item.plugin.manifest.icon)}
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {item.declaration.title}
                          <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                            {item.declaration.description ?? item.plugin.manifest.name}
                          </span>
                        </span>
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
