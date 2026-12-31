import '@renderer/styles/scratchpad.css';
import { useI18n } from '@renderer/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  GripVertical,
  Palette,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { Popover } from '@renderer/components/ui/Popover';
import { SegmentedControl } from '@renderer/components/ui/SegmentedControl';
import { formatCompactStamp, formatStampDetail } from '@renderer/utils/format';
import {
  SCRATCHPAD_COLORS,
  type ScratchpadColor,
  type ScratchpadNote,
} from '@shared/contracts';
import type { ScratchpadAttachmentNote, useScratchpad } from '@renderer/hooks/useScratchpad';

/** 色点的可访问名称按稳定色值查字典。 */
const COLOR_LABEL_KEY = {
  butter: 'workbench.scratchpadButter',
  sakura: 'workbench.scratchpadSakura',
  mint: 'workbench.scratchpadMint',
  sky: 'workbench.scratchpadSky',
  lavender: 'workbench.scratchpadLavender',
  ivory: 'workbench.scratchpadIvory',
  apricot: 'workbench.scratchpadApricot',
  mist: 'workbench.scratchpadMist',
  moss: 'workbench.scratchpadMoss',
  coral: 'workbench.scratchpadCoral',
  clay: 'workbench.scratchpadClay',
  stone: 'workbench.scratchpadStone',
} as const satisfies Record<ScratchpadColor, string>;

const TAG_PATTERN = /#(?!#)([\p{L}\p{N}_-]+)/gu;

/** 从正文提取 `#标签`；保留首次出现的大小写，比较时忽略大小写。 */
export function extractScratchpadTags(content: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const match of content.matchAll(TAG_PATTERN)) {
    const tag = match[1]?.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

function collectTags(notes: readonly ScratchpadNote[]): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const note of notes) {
    for (const tag of extractScratchpadTags(note.content)) {
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
    }
  }
  return tags;
}

function normalizeTag(value: string): string {
  return value.trim().replace(/^#+/, '').replace(/\s+/g, '-').slice(0, 40);
}

function appendTag(content: string, tag: string): string {
  if (extractScratchpadTags(content).some((existing) => existing.toLowerCase() === tag.toLowerCase())) {
    return content;
  }
  const base = content.replace(/\s+$/, '');
  return base ? `${base} #${tag}` : `#${tag}`;
}

function noteClass(color: ScratchpadColor): string {
  return `note-paper note-${color}`;
}

/**
 * 一张便签。
 *
 * 就地编辑用受控 textarea 而不是 contenteditable：便签内容是纯文本，
 * contenteditable 会带进一堆富文本节点与粘贴样式，保存时还得清洗。
 *
 * 保存期间不全局禁用整卡按钮（R46 A#3）：失焦自动保存会先触发，
 * 若此刻把颜色/置顶键都设为 disabled，用户紧接着的那一次点击就被吞掉。
 * 因此只把 `aria-busy` 挂到卡片上，动作照常受理。
 */
function NoteCard({
  note,
  busy,
  archived,
  dragEnabled,
  dropEnabled,
  dragging,
  dropTarget,
  onChange,
  onColor,
  onPin,
  onArchive,
  onRemove,
  onAttach,
  onTagFilter,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: {
  note: ScratchpadNote;
  busy: boolean;
  archived: boolean;
  dragEnabled: boolean;
  dropEnabled: boolean;
  dragging: boolean;
  dropTarget: boolean;
  onChange: (id: string, content: string) => Promise<ScratchpadNote | null>;
  onColor: (id: string, color: ScratchpadColor) => void;
  onPin: (id: string) => void;
  onArchive: (id: string) => void;
  onRemove: (id: string) => void;
  onAttach?: (note: ScratchpadAttachmentNote) => void;
  onTagFilter: (tag: string) => void;
  onDragStart: (id: string) => void;
  onDragEnd: () => void;
  onDragOver: (id: string) => void;
  onDrop: (id: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(note.content);
  const editRevision = useRef(0);
  const savedRevision = useRef(0);
  const pendingRevision = useRef<number | null>(null);
  const [addingTag, setAddingTag] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const tagInputRef = useRef<HTMLInputElement | null>(null);
  const tagFinishedRef = useRef(false);
  const tags = extractScratchpadTags(note.content);

  // 宿主回读只更新未被继续编辑的正文。
  useEffect(() => {
    if (editRevision.current === savedRevision.current) setDraft(note.content);
  }, [note.content]);

  useEffect(() => {
    if (addingTag) tagInputRef.current?.focus();
  }, [addingTag]);

  const editDraft = (content: string) => {
    editRevision.current += 1;
    setDraft(content);
  };

  const saveDraft = (content = draft) => {
    const revision = editRevision.current;
    if (revision === savedRevision.current || revision === pendingRevision.current) return;
    pendingRevision.current = revision;
    void onChange(note.id, content).then((saved) => {
      if (saved && pendingRevision.current === revision) savedRevision.current = revision;
    }, () => undefined).finally(() => {
      if (pendingRevision.current === revision) pendingRevision.current = null;
    });
  };

  const commitTag = () => {
    if (tagFinishedRef.current) return;
    tagFinishedRef.current = true;
    const tag = normalizeTag(tagDraft);
    setAddingTag(false);
    setTagDraft('');
    if (!tag) return;
    const next = appendTag(draft, tag);
    if (next === draft) return;
    editDraft(next);
    saveDraft(next);
  };

  const cancelTag = () => {
    tagFinishedRef.current = true;
    setAddingTag(false);
    setTagDraft('');
  };

  return (
    <article
      className={[
        noteClass(note.color),
        note.pinned ? 'is-pinned' : '',
        dragging ? 'is-dragging' : '',
        dropTarget ? 'is-drop-target' : '',
      ].filter(Boolean).join(' ')}
      data-note-id={note.id}
      aria-busy={busy || undefined}
      onDragOver={(event) => {
        if (!dropEnabled) return;
        if (!event.dataTransfer.types.includes('application/x-jsll-note')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        onDragOver(note.id);
      }}
      onDragLeave={() => {
        if (dropTarget) onDragOver('');
      }}
      onDrop={(event) => {
        if (!dropEnabled) return;
        const moving = event.dataTransfer.getData('application/x-jsll-note');
        if (!moving) return;
        event.preventDefault();
        onDrop(note.id);
      }}
    >
      <span className="note-tape" aria-hidden="true" />
      {note.pinned ? (
        <span className="note-pin-badge" role="img" aria-label={t('workbench.scratchpadPinnedBadge')}>
          <Pin className="icon-12" fill="currentColor" aria-hidden="true" />
        </span>
      ) : null}
      <div className="note-head">
        <IconButton
          label={note.pinned ? t('workbench.scratchpadUnpin') : t('workbench.scratchpadPin')}
          size="sm"
          active={note.pinned}
          onClick={() => { saveDraft(); onPin(note.id); }}
        >
          {note.pinned
            ? <PinOff className="icon-14" aria-hidden="true" />
            : <Pin className="icon-14" aria-hidden="true" />}
        </IconButton>
        <Popover
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          align="end"
          side="bottom"
          ariaLabel={t('workbench.scratchpadColors')}
          className="note-palette"
          trigger={(
            <button
              type="button"
              className="note-palette-trigger"
              aria-label={t('workbench.scratchpadPalette')}
              title={t(COLOR_LABEL_KEY[note.color])}
            >
              <Palette className="icon-12" aria-hidden="true" />
            </button>
          )}
        >
          {SCRATCHPAD_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              className={`note-swatch note-swatch-${color}${color === note.color ? ' is-active' : ''}`}
              aria-label={t(COLOR_LABEL_KEY[color])}
              aria-pressed={color === note.color}
              onClick={() => {
                saveDraft();
                onColor(note.id, color);
                setPaletteOpen(false);
              }}
            />
          ))}
        </Popover>
      </div>
      <textarea
        className="note-body select-text"
        value={draft}
        placeholder={t('workbench.scratchpadPlaceholder')}
        aria-label={t('workbench.scratchpadContent')}
        disabled={archived}
        onChange={(event) => editDraft(event.target.value)}
        onBlur={() => saveDraft()}
      />
      {tags.length > 0 || !archived ? (
        <div className="note-tags" aria-label={t('workbench.scratchpadTags')}>
          {tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="note-tag"
              title={t('workbench.scratchpadFilterTag', { tag })}
              onClick={() => onTagFilter(tag)}
            >
              #{tag}
            </button>
          ))}
          {!archived ? (
            addingTag ? (
              <input
                ref={tagInputRef}
                className="note-tag-input"
                value={tagDraft}
                placeholder={t('workbench.scratchpadTagPlaceholder')}
                aria-label={t('workbench.scratchpadAddTag')}
                onChange={(event) => setTagDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitTag();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelTag();
                  }
                }}
                onBlur={commitTag}
              />
            ) : (
              <button
                type="button"
                className="note-tag note-tag-add"
                onClick={() => {
                  tagFinishedRef.current = false;
                  setAddingTag(true);
                }}
              >
                + {t('workbench.scratchpadAddTag')}
              </button>
            )
          ) : null}
        </div>
      ) : null}
      <div className="note-foot">
        <span
          className="note-stamp"
          title={t('workbench.scratchpadStampTooltip', {
            created: formatStampDetail(note.createdAt),
            updated: formatStampDetail(note.updatedAt),
          })}
        >
          {formatCompactStamp(note.updatedAt || note.createdAt)}
        </span>
        <div className="flex items-center gap-0.5">
          {dragEnabled ? (
            <button
              type="button"
              className="note-drag-handle"
              aria-label={t('workbench.scratchpadReorder')}
              draggable
              onDragStart={(event) => {
                saveDraft();
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('application/x-jsll-note', note.id);
                onDragStart(note.id);
              }}
              onDragEnd={onDragEnd}
            >
              <GripVertical className="icon-14" aria-hidden="true" />
            </button>
          ) : null}
          <span title={onAttach ? undefined : t('workbench.scratchpadAttachUnavailable')} className="inline-flex">
            <IconButton
              label={t('workbench.scratchpadAttach')}
              size="sm"
              disabled={!onAttach}
              onClick={() => {
                if (!onAttach) return;
                saveDraft();
                onAttach({ id: note.id, content: draft, color: note.color });
              }}
            >
              <Paperclip className="icon-14" aria-hidden="true" />
            </IconButton>
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          <IconButton
            label={archived ? t('workbench.scratchpadRestoreToDesktop') : t('workbench.scratchpadArchive')}
            size="sm"
            onClick={() => { saveDraft(); onArchive(note.id); }}
          >
            {archived
              ? <ArchiveRestore className="icon-14" aria-hidden="true" />
              : <Archive className="icon-14" aria-hidden="true" />}
          </IconButton>
          <IconButton
            label={t('workbench.scratchpadDeletePermanently')}
            size="sm"
            onClick={() => onRemove(note.id)}
          >
            <Trash2 className="icon-14" aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    </article>
  );
}

/**
 * 便签纸条墙（M12-2 / P2-D）。
 *
 * 永久删除必须走 ModalDialog 确认：便签是用户手写的，误点一次就没了，
 * 而回收站对便签没有意义（它不在文件系统里）。
 */
export function ScratchpadWall({
  scratchpad,
  onAttachNote,
}: {
  scratchpad: ReturnType<typeof useScratchpad>;
  /** 把便签作为附件导入当前会话；未传 = 没有可接收的会话，按钮禁用并提示。 */
  onAttachNote?: (note: ScratchpadAttachmentNote) => void;
}) {
  const { t } = useI18n();
  const {
    available, notes, archivedNotes, loading, saving,
    create, update, setColor, togglePin, archive, unarchive, remove, reorder,
  } = scratchpad;
  const [showArchived, setShowArchived] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [draggingNoteId, setDraggingNoteId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  useEffect(() => {
    setActiveTag(null);
  }, [showArchived]);

  const baseNotes = useMemo(() => {
    const source = showArchived ? archivedNotes : notes;
    return [...source].sort((a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      a.sortOrder - b.sortOrder ||
      a.createdAt.localeCompare(b.createdAt),
    );
  }, [showArchived, notes, archivedNotes]);

  const normalizedSearch = search.trim().toLowerCase();
  const filtering = normalizedSearch.length > 0 || activeTag !== null;
  const dragEnabled = !showArchived && !filtering;
  const allTags = useMemo(() => collectTags(baseNotes), [baseNotes]);

  useEffect(() => {
    if (activeTag !== null && !allTags.some((tag) => tag.toLowerCase() === activeTag.toLowerCase())) {
      setActiveTag(null);
    }
  }, [activeTag, allTags]);

  const visibleNotes = useMemo(() => baseNotes.filter((note) => {
    const tags = extractScratchpadTags(note.content);
    if (activeTag !== null && !tags.some((tag) => tag.toLowerCase() === activeTag.toLowerCase())) {
      return false;
    }
    if (normalizedSearch.length === 0) return true;
    const haystack = [note.content, ...tags.map((tag) => `#${tag}`)].join(' ').toLowerCase();
    return haystack.includes(normalizedSearch);
  }), [baseNotes, activeTag, normalizedSearch]);

  const draggingNote = baseNotes.find((note) => note.id === draggingNoteId) ?? null;

  const moveNote = (targetId: string) => {
    const moving = draggingNoteId;
    setDraggingNoteId(null);
    setDropTargetId(null);
    if (!moving || moving === targetId) return;
    const ids = baseNotes.map((note) => note.id);
    const from = ids.indexOf(moving);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, moving);
    void reorder(ids);
  };

  if (!available) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-[length:var(--fs-sm)] text-[var(--text-muted)]">
        {t('workbench.scratchpadUnavailable')}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] px-4 py-2">
        <SegmentedControl
          ariaLabel={t('workbench.scratchpadViews')}
          size="sm"
          className="tabular-nums"
          value={showArchived ? 'archived' : 'desktop'}
          options={[
            { value: 'desktop', label: `${t('workbench.scratchpadDesktop')}${notes.length > 0 ? ` · ${notes.length}` : ''}` },
            { value: 'archived', label: `${t('workbench.scratchpadArchived')}${archivedNotes.length > 0 ? ` · ${archivedNotes.length}` : ''}` },
          ]}
          onValueChange={(value) => setShowArchived(value === 'archived')}
        />

        <div className="relative ml-auto w-[min(220px,100%)] min-w-[140px] shrink-0">
          <Search
            className="icon-14 pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('workbench.scratchpadSearchPlaceholder')}
            aria-label={t('workbench.scratchpadSearchPlaceholder')}
            className="h-[30px] w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] pl-7 pr-7 text-[length:var(--fs-sm)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--border-strong)] [&::-webkit-search-cancel-button]:hidden"
          />
          {search ? (
            <button
              type="button"
              aria-label={t('workbench.scratchpadClearSearch')}
              onClick={() => setSearch('')}
              className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-[var(--radius-tag)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="icon-12" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {showArchived ? null : (
          <Button
            size="sm"
            className="shrink-0"
            disabled={saving}
            onClick={() => void create()}
            leftIcon={<Plus className="icon-14" aria-hidden="true" />}
          >
            {t('workbench.scratchpadNewNote')}
          </Button>
        )}
      </div>

      {allTags.length > 0 ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] px-4 py-1.5"
          role="group"
          aria-label={t('workbench.scratchpadTags')}
        >
          {allTags.map((tag) => {
            const active = activeTag?.toLowerCase() === tag.toLowerCase();
            return (
              <button
                key={tag}
                type="button"
                aria-pressed={active}
                onClick={() => setActiveTag(active ? null : tag)}
                className={[
                  'rounded-full border px-2 py-0.5 text-[length:var(--fs-count)] transition-[background-color,border-color] duration-[var(--duration-micro)]',
                  active
                    ? 'border-[var(--accent)] bg-[var(--bg-active)] text-[var(--text-primary)]'
                    : 'border-[var(--border-hairline)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                ].join(' ')}
              >
                #{tag}
              </button>
            );
          })}
          {activeTag !== null ? (
            <button
              type="button"
              onClick={() => setActiveTag(null)}
              className="px-1.5 py-0.5 text-[length:var(--fs-count)] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text-primary)]"
            >
              {t('workbench.scratchpadClearTag')}
            </button>
          ) : null}
        </div>
      ) : null}

      {visibleNotes.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-[length:var(--fs-sm)] text-[var(--text-muted)]">
          {loading
            ? t('workbench.scratchpadLoading')
            : filtering
              ? t('workbench.scratchpadSearchEmpty')
              : showArchived
                ? t('workbench.scratchpadArchivedEmpty')
                : t('workbench.scratchpadDesktopEmpty')}
        </div>
      ) : (
        <div className="note-wall">
          {visibleNotes.map((note) => {
            const canDrop = dragEnabled &&
              draggingNote !== null &&
              draggingNote.id !== note.id &&
              draggingNote.pinned === note.pinned;
            return (
              <NoteCard
                key={note.id}
                note={note}
                busy={saving}
                archived={showArchived}
                dragEnabled={dragEnabled}
                dropEnabled={canDrop}
                dragging={draggingNoteId === note.id}
                dropTarget={dropTargetId === note.id}
                onChange={(id, content) => update(id, { content })}
                onColor={(id, color) => void setColor(id, color)}
                onPin={(id) => void togglePin(id)}
                onArchive={(id) => void (showArchived ? unarchive(id) : archive(id))}
                onRemove={(id) => setPendingDelete(id)}
                onAttach={onAttachNote}
                onTagFilter={(tag) => setActiveTag((current) =>
                  current?.toLowerCase() === tag.toLowerCase() ? null : tag)}
                onDragStart={setDraggingNoteId}
                onDragEnd={() => {
                  setDraggingNoteId(null);
                  setDropTargetId(null);
                }}
                onDragOver={(id) => setDropTargetId(id || null)}
                onDrop={moveNote}
              />
            );
          })}
        </div>
      )}

      <ModalDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={t('workbench.scratchpadConfirmDelete')}
        description={t('workbench.scratchpadDeleteConsequences')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              {t('workbench.shellCancel')}
            </Button>
            <Button
              variant="danger"
              loading={saving}
              onClick={() => {
                const id = pendingDelete;
                setPendingDelete(null);
                if (id) void remove(id);
              }}
            >
              {t('workbench.scratchpadDeletePermanently')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </div>
  );
}
