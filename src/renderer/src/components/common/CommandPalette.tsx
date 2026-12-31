import { useI18n } from '@renderer/i18n';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import type { EffectiveShortcuts } from '@shared/shortcuts';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { SlidingIndicator } from '@renderer/components/ui/SlidingIndicator';
import { isShortcutComposing } from '@renderer/services/shortcut-engine';
import { PALETTE_CATEGORIES, readPaletteRecent, rememberPaletteEntry, searchPalette, type PaletteCategory, type PaletteEntry } from '@renderer/services/command-palette-index';
import { ShortcutKeycaps } from './ShortcutKeycaps';

interface FileSource {
  key: string;
  load: () => Promise<PaletteEntry[]>;
}

/**
 * 跨会话消息正文搜索源（E-13）。
 *
 * 为什么必须**绕过 `searchPalette` 的二次过滤**：那条路按 `label` / `detail` / `keywords`
 * 做同步打分，而消息正文命中是 FTS5 在库里按切词算的——把已经在库里筛过一遍的结果
 * 再按标题打一次分，等于用「会话标题里有没有这个词」去否决「正文里有这个词」，
 * 中文短查询会大面积假阴性。所以异步段独立成组，不进同步打分。
 */
export interface MessageSource {
  /** 查询键：query 变了就重新搜。 */
  key: string;
  load: (query: string) => Promise<PaletteEntry[]>;
}

interface Props {
  open: boolean;
  entries: readonly PaletteEntry[];
  shortcuts: EffectiveShortcuts;
  fileSource?: FileSource;
  messageSource?: MessageSource;
  onClose(): void;
  onActionError?(error: unknown): void;
  getReturnFocus?: () => HTMLElement | null;
}

export function CommandPalette({ open, entries, shortcuts, fileSource, messageSource, onClose, onActionError, getReturnFocus }: Props) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<PaletteCategory>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const [recent, setRecent] = useState(readPaletteRecent);
  const [files, setFiles] = useState<{ key: string; entries: PaletteEntry[]; failed: boolean } | null>(null);
  const [messages, setMessages] = useState<{ key: string; entries: PaletteEntry[]; failed: boolean } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<PaletteEntry | null>(null);
  const currentSource = useRef(fileSource);
  const currentMessageSource = useRef(messageSource);
  currentMessageSource.current = messageSource;
  const pendingFiles = useRef<{ key: string; promise: Promise<PaletteEntry[]> } | null>(null);
  currentSource.current = fileSource;
  const listId = useId();
  const sourceKey = fileSource?.key;
  const needFiles = Boolean(open && sourceKey && (category === 'file' || (category === 'all' && query.trim())));
  const readyFiles = sourceKey && files?.key === sourceKey ? files : null;

  useEffect(() => {
    if (open) return;
    setQuery('');
    setCategory('all');
    setActiveIndex(0);
    setFiles(null);
    setMessages(null);
    pendingFiles.current = null;
  }, [open]);

  useEffect(() => {
    if (!needFiles || !sourceKey || readyFiles) return;
    let current = true;
    const timer = window.setTimeout(() => {
      const source = currentSource.current;
      if (!source || source.key !== sourceKey) return;
      const request = pendingFiles.current?.key === sourceKey ? pendingFiles.current.promise : source.load();
      pendingFiles.current = { key: sourceKey, promise: request };
      void request.then(
        entries => { if (current) setFiles({ key: sourceKey, entries, failed: false }); },
        () => { if (current) setFiles({ key: sourceKey, entries: [], failed: true }); },
      );
    }, 120);
    return () => { current = false; window.clearTimeout(timer); };
  }, [needFiles, query, readyFiles, sourceKey]);

  const trimmedQuery = query.trim();
  const messageKey = messageSource ? `${messageSource.key}|${trimmedQuery}` : null;
  const readyMessages = messageKey && messages?.key === messageKey ? messages : null;

  // 消息正文只在「全部」分类里搜：切到文件/动作分类后仍偷偷打库既慢又会让结果混进别的分类（R16三#6）。
  const wantMessages = category === 'all';
  useEffect(() => {
    if (!open || !wantMessages || !messageKey || trimmedQuery.length === 0) return;
    if (readyMessages) return;
    let current = true;
    const timer = window.setTimeout(() => {
      const source = currentMessageSource.current;
      if (!source) return;
      void source.load(trimmedQuery).then(
        entries => { if (current) setMessages({ key: messageKey, entries, failed: false }); },
        () => { if (current) setMessages({ key: messageKey, entries: [], failed: true }); },
      );
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [open, wantMessages, messageKey, trimmedQuery, readyMessages]);

  const sections = useMemo(() => searchPalette(
    readyFiles?.entries.length ? [...entries, ...readyFiles.entries] : entries, query, category, recent,
  ), [entries, readyFiles, query, category, recent, locale]);
  // 异步消息段独立追加，不参与上面的同步打分。
  const messageBodyLabel = t('workbench.paletteMessageBody');
  const mergedSections = useMemo(() => {
    const extra = wantMessages && readyMessages?.entries.length
      ? [{ id: 'message-body', label: messageBodyLabel, entries: readyMessages.entries }]
      : [];
    return [...sections, ...extra];
  }, [sections, wantMessages, readyMessages, messageBodyLabel]);
  const results = mergedSections.flatMap(section => section.entries);
  const index = Math.min(activeIndex, results.length - 1);
  const activeId = index < 0 ? undefined : `${listId}-${index}`;

  useEffect(() => {
    if (activeId) resultRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  const selectCategory = (next: PaletteCategory) => {
    setCategory(next);
    setActiveIndex(0);
    searchRef.current?.focus();
  };

  const choose = (entry: PaletteEntry) => {
    if (selectedRef.current) return;
    selectedRef.current = entry;
    setRecent(rememberPaletteEntry(recent, entry.id));
    onClose();
  };

  const execute = () => {
    const entry = selectedRef.current;
    selectedRef.current = null;
    if (entry) void Promise.resolve().then(() => entry.run()).catch(error => onActionError?.(error));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isShortcutComposing(event.nativeEvent) || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      const from = PALETTE_CATEGORIES.findIndex(item => item.id === category);
      const next = (from + (event.shiftKey ? -1 : 1) + PALETTE_CATEGORIES.length) % PALETTE_CATEGORIES.length;
      selectCategory(PALETTE_CATEGORIES[next]!.id);
    } else if (results.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setActiveIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
    } else if (event.key === 'Enter' && index >= 0 && !event.repeat) {
      event.preventDefault();
      choose(results[index]!);
    }
  };

  const empty = category === 'file' && !sourceKey
    ? t('workbench.paletteOpenSessionFirst')
    : needFiles && !readyFiles
      ? t('workbench.paletteLoadingFiles')
      : category === 'file' && readyFiles?.failed
        ? t('workbench.paletteFileLoadFailed')
        : t('workbench.paletteNoResults');
  let position = 0;
  return (
    <ModalDialog open={open} title={t('workbench.paletteTitle')} maxWidthClass="max-w-[580px]" placement="top" hideTitle
      onOpenChange={next => { if (!next) onClose(); }} getReturnFocus={getReturnFocus} onAfterClose={execute}
      initialFocus={() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      }}>
      <div className="flex min-w-0 flex-col gap-3">
        <label className="relative flex w-full items-center">
          <Search className="icon-16 pointer-events-none absolute left-3 text-[var(--text-muted)]" aria-hidden="true" />
          <input ref={searchRef} role="combobox" aria-label={t('workbench.paletteSearch')} placeholder={t('workbench.paletteSearch')} value={query}
            aria-expanded="true" aria-autocomplete="list" aria-controls={listId} aria-activedescendant={activeId}
            onChange={event => { setQuery(event.target.value); setActiveIndex(0); }} onKeyDown={onKeyDown}
            className="h-10 w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] pl-9 pr-3 text-[length:var(--fs-base)] focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]" />
        </label>
        <div role="group" aria-label={t('workbench.paletteCategories')} className="relative isolate flex flex-wrap gap-0.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] p-0.5">
          <SlidingIndicator />
          {PALETTE_CATEGORIES.map(({ id, label }) => (
            <button key={id} type="button" aria-pressed={id === category} data-sliding-active={id === category || undefined}
              onClick={() => selectCategory(id)} className="relative z-10 min-h-7 rounded-[var(--radius-control)] px-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] aria-pressed:font-semibold aria-pressed:text-[var(--text-primary)]">
              {label}
            </button>
          ))}
        </div>
        <div className="min-w-0">
          <div ref={resultRef} id={listId} role="listbox" aria-label={t('workbench.paletteResults')} className="max-h-[min(420px,60vh)] space-y-2 overflow-y-auto thin-scrollbar">
            {mergedSections.map(section => {
              const hasDetailRow = section.entries.some(entry => Boolean(entry.detail));
              const rowHeightClass = hasDetailRow ? 'h-[48px]' : 'h-[34px]';
              return (
              <div key={section.id} role="group" aria-label={section.label}>
                <p aria-hidden="true" className="px-2 py-1 text-[length:var(--fs-xs)] font-medium text-[var(--text-muted)]">{section.label}</p>
                {section.entries.map(entry => {
                  const at = position++;
                  const binding = entry.shortcutId ? shortcuts[entry.shortcutId] : null;
                  return (
                    <button type="button" key={entry.id} id={`${listId}-${at}`} role="option" tabIndex={-1} aria-selected={index === at}
                      onPointerMove={() => setActiveIndex(at)} onMouseDown={event => event.preventDefault()} onClick={() => choose(entry)}
                      className={`flex ${rowHeightClass} w-full min-w-0 items-center justify-between gap-2 rounded-[var(--radius-control)] px-2.5 py-0 text-left aria-selected:bg-[var(--bg-active)]`}>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[length:var(--fs-sm)] leading-tight">{entry.label}</span>
                        {entry.detail ? <span className="mt-0.5 block truncate text-[length:var(--fs-xs)] leading-tight text-[var(--text-muted)]">{entry.detail}</span> : null}
                      </span>
                      {binding ? <span className="shrink-0"><ShortcutKeycaps binding={binding} /></span> : null}
                    </button>
                  );
                })}
              </div>
              );
            })}
          </div>
          {results.length === 0 ? <p role="status" className="px-2 py-5 text-center text-[length:var(--fs-sm)] text-[var(--text-muted)]">{empty}</p> : null}
          {wantMessages && readyMessages?.failed ? (
            <p role="alert" className="px-2 py-1 text-center text-[length:var(--fs-xs)] text-[var(--status-warning)]">
              {t('workbench.paletteMessageSearchFailed')}
            </p>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
