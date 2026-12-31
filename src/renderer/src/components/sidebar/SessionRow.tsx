import { useI18n } from '@renderer/i18n';
import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  CornerDownRight,
  FolderInput,
  ListChecks,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Copy,
  Star,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { Project, Session, SessionSection } from '@shared/contracts';
import {
  IconButton,
} from '@renderer/components/ui/IconButton';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuTrigger,
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
  DropdownSub,
} from '@renderer/components/ui/DropdownMenu';
import { formatRelativeTime } from '@renderer/utils/format';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';

export type SessionRowVariant = 'default' | 'archived' | 'deleted';

export interface SessionRowActions {
  onSelect(sessionId: string): void;
  onRename(sessionId: string, title: string): Promise<void>;
  onSetPinned(sessionId: string, pinned: boolean): Promise<void>;
  onSetStarred(sessionId: string, starred: boolean): Promise<void>;
  onSetArchived(sessionId: string, archived: boolean): Promise<void>;
  onMoveToSection(sessionId: string, sectionId: string | null): Promise<void>;
  onRequestDelete(session: Session): void;
  onRestore(sessionId: string): Promise<void>;
  onCopy(text: string, label: string): Promise<void>;
  onOpenTab?(sessionId: string): void;
  onOpenSplit?(sessionId: string): void;
  onOpenWindow?(sessionId: string): void;
}

export interface SessionRowProps {
  pendingCount?: number;
  unread?: boolean;
  session: Session;
  selected: boolean;
  actions: SessionRowActions;
  variant: SessionRowVariant;
  sections: SessionSection[];
  /** 搜索结果里的来源标注（项目名 / 分组名）。 */
  sourceLabel?: string;
  /** 搜索高亮词。 */
  query?: string;
  container?: string;
  onSessionPointerDown?: (event: React.PointerEvent<HTMLDivElement>, title: string) => void;
  wasDragged?: () => boolean;
  /** 批量选择模式（仅当前作用域列表启用）。 */
  bulkSelectable?: boolean;
  bulkChecked?: boolean;
  bulkDisabled?: boolean;
  onBulkToggle?: (sessionId: string, shiftKey: boolean) => void;
  onStartBulkSelect?: (sessionId: string, variant: 'default' | 'archived') => void;
}

function statusDotClass(status: Session['status']): string | null {
  switch (status) {
    case 'running':
      return 'bg-[var(--status-readonly)] animate-pulse-subtle';
    case 'waitingApproval':
      return 'bg-[var(--status-ask)]';
    case 'failed':
      return 'bg-[var(--status-danger)]';
    case 'stopped':
      return 'bg-[var(--status-warning)]';
    default:
      return null;
  }
}

/** 命中词高亮：不用 <mark> 默认黄底，保持中性；用加重 + 主色下划线点缀。 */
function renderHighlighted(text: string, query?: string): React.ReactNode {
  const q = query?.trim() ?? '';
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <span className="font-semibold underline decoration-[var(--status-auto)] decoration-2 underline-offset-2">
        {text.slice(idx, idx + q.length)}
      </span>
      {text.slice(idx + q.length)}
    </>
  );
}

const ROW_BASE =
  'group/sess relative flex w-full items-center gap-2 pl-2 pr-2 h-[32px] min-w-0 rounded-[var(--radius-control)] cursor-pointer select-none ' +
  'transition-[background-color,color] duration-[var(--duration-micro)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-inset';

export const SessionRow: React.FC<SessionRowProps> = ({
  session,
  pendingCount = 0, unread = false,
  selected,
  actions,
  variant,
  sections,
  sourceLabel,
  query,
  container,
  onSessionPointerDown,
  wasDragged,
  bulkSelectable = false,
  bulkChecked = false,
  bulkDisabled = false,
  onBulkToggle,
  onStartBulkSelect,
}) => {
  const { t } = useI18n();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(session.title);
  // 受控菜单：Portal 打开后指针离开行，group-hover 立刻失效；
  // 若动作条跟着隐藏，Radix 锚点就会塌缩到 (0,0)。打开期间强制保持可见。
  const [menuOpen, setMenuOpen] = useState(false);
  const privacy = usePrivacyMask();
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renaming) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [renaming]);

  const startRename = () => {
    if (variant !== 'default') return;
    setDraft(session.title);
    setRenaming(true);
  };

  const commitRename = async () => {
    if (!renaming) return;
    const next = draft.trim();
    setRenaming(false);
    if (!next || next === session.title) return;
    await actions.onRename(session.id, next);
  };

  const cancelRename = () => {
    setRenaming(false);
    setDraft(session.title);
  };

  const dot = statusDotClass(session.status);
  const pinned = session.pinnedAt !== null;
  const starred = session.starredAt !== null;
  const title = privacy.title(session.title || t('workbench.sessionUntitled'));

  const rowClass = [
    ROW_BASE,
    bulkSelectable && bulkDisabled
      ? 'opacity-60 cursor-not-allowed text-[var(--text-muted)]'
      : bulkSelectable && bulkChecked
        ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
        : selected && !bulkSelectable
          ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
  ].join(' ');

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (renaming || e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (bulkSelectable) {
        if (!bulkDisabled) onBulkToggle?.(session.id, e.shiftKey);
        return;
      }
      actions.onSelect(session.id);
    }
    if (e.key === 'F2' && !bulkSelectable) {
      e.preventDefault();
      startRename();
    }
  };

  const copyId = () => void actions.onCopy(session.id, t('workbench.sessionIdCopied'));
  const copyPath = () => void actions.onCopy(session.workspaceRoot, t('workbench.sessionWorkspaceCopied'));
  const canDrag = !bulkSelectable && container !== undefined && !renaming && !menuOpen;

  const renameItem = (
    <ContextMenuItem icon={<Pencil className="icon-14" aria-hidden="true" />} title={t('workbench.sessionRename')} onSelect={startRename} />
  );
  const pinItem = (
    <ContextMenuItem
      icon={pinned ? <PinOff className="icon-14" aria-hidden="true" /> : <Pin className="icon-14" aria-hidden="true" />}
      title={pinned ? t('workbench.sessionUnpin') : t('workbench.sessionPin')}
      onSelect={() => void actions.onSetPinned(session.id, !pinned)}
    />
  );
  const starItem = (
    <ContextMenuItem
      icon={<Star className="icon-14" aria-hidden="true" />}
      title={starred ? t('workbench.sessionUnstar') : t('workbench.sessionStar')}
      onSelect={() => void actions.onSetStarred(session.id, !starred)}
    />
  );
  const moveItem = (
    <ContextMenuSub
      title={t('workbench.sessionMoveToGroup')}
      icon={<FolderInput className="icon-14" aria-hidden="true" />}
      disabled={sections.length === 0 && session.sectionId === null}
    >
      <ContextMenuItem
        title={t('workbench.sessionUngrouped')}
        onSelect={() => void actions.onMoveToSection(session.id, null)}
      />
      {sections.map((section) => (
        <ContextMenuItem
          key={section.id}
          title={section.name}
          onSelect={() => void actions.onMoveToSection(session.id, section.id)}
        />
      ))}
    </ContextMenuSub>
  );
  const copyItems = (
    <>
      <ContextMenuItem icon={<Copy className="icon-14" aria-hidden="true" />} title={t('workbench.sessionCopyId')} onSelect={copyId} />
      <ContextMenuItem icon={<Copy className="icon-14" aria-hidden="true" />} title={t('workbench.sessionCopyWorkspace')} onSelect={copyPath} />
    </>
  );

  return (
    <ContextMenuRoot>
      <ContextMenuTrigger>
        <div
          role={bulkSelectable ? 'checkbox' : 'button'}
          tabIndex={0}
          aria-current={!bulkSelectable && selected ? 'page' : undefined}
          aria-checked={bulkSelectable ? bulkChecked : undefined}
          aria-disabled={bulkSelectable && bulkDisabled ? true : undefined}
          aria-label={[title, sourceLabel, pendingCount > 0 && t('workbench.sessionPending', { count: pendingCount }),
            unread && t('workbench.sessionUnread')].filter(Boolean).join(' · ')}
          title={
            bulkSelectable && bulkDisabled
              ? t('workbench.sessionBulkRunningProtected')
              : privacy.enabled
                ? t('workbench.usageV2MaskedTitle')
                : variant === 'default'
                  ? `${title}\n${session.workspaceRoot}`
                  : title
          }
          className={rowClass}
          data-session-row-id={session.id}
          onClick={(event) => {
            if (renaming || wasDragged?.()) return;
            if (bulkSelectable) {
              if (!bulkDisabled) onBulkToggle?.(session.id, event.shiftKey);
              return;
            }
            if (variant === 'default' && event.ctrlKey && actions.onOpenTab) actions.onOpenTab(session.id);
            else actions.onSelect(session.id);
          }}
          onAuxClick={(event) => {
            if (bulkSelectable) return;
            if (event.button === 1 && variant === 'default' && actions.onOpenTab) {
              event.preventDefault();
              actions.onOpenTab(session.id);
            }
          }}
          onDoubleClick={(e) => {
            if (bulkSelectable) return;
            e.preventDefault();
            startRename();
          }}
          onKeyDown={handleKeyDown}
          data-session-sort-id={container === undefined ? undefined : session.id}
          data-session-container={container}
          onPointerDown={canDrag ? (event) => onSessionPointerDown?.(event, title) : undefined}
        >
          {bulkSelectable ? (
            <span
              aria-hidden="true"
              data-testid={`session-bulk-checkbox-${session.id}`}
              className={[
                'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] transition-colors duration-[var(--duration-micro)]',
                bulkDisabled
                  ? 'border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                  : bulkChecked
                    ? 'border-[1.5px] border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'border-[1.5px] border-[var(--text-muted)] bg-[var(--bg-elevated)]',
              ].join(' ')}
            >
              {bulkDisabled ? (
                <Lock className="h-2.5 w-2.5 stroke-[2.2]" />
              ) : bulkChecked ? (
                <Check className="h-3 w-3 stroke-[2.5]" />
              ) : null}
            </span>
          ) : (
            <>
              {starred ? (
                <Star
                  className="icon-12 shrink-0 text-[var(--status-ask)]"
                  fill="currentColor"
                  aria-label={t('workbench.sessionStarred')}
                />
              ) : null}
              <MessageSquare
                className={[
                  'icon-14 shrink-0',
                  selected ? 'text-[var(--status-readonly)]' : 'text-[var(--text-muted)]',
                ].join(' ')}
                aria-hidden="true"
              />
            </>
          )}
          {renaming ? (
            <input
              ref={inputRef}
              type={privacy.enabled ? 'password' : 'text'}
              autoComplete="off"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelRename();
                }
              }}
              onBlur={() => void commitRename()}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.stopPropagation()}
              aria-label={t('workbench.sessionRenameSession')}
              placeholder={t('workbench.sessionUntitled')}
              maxLength={200}
              className="flex-1 min-w-0 px-1 py-0 text-[length:var(--fs-sm)] bg-[var(--bg-elevated)] border border-[var(--border-strong)] rounded-[var(--radius-tag)] focus:outline-none"
            />
          ) : (
            <div className="flex-1 min-w-0 flex items-baseline gap-1.5">
              <span className="truncate text-[length:var(--fs-sm)]">
                {renderHighlighted(title, query)}
              </span>
              {sourceLabel ? (
                <span className="shrink-0 truncate text-[length:var(--fs-count)] text-[var(--text-faint)]">
                  {sourceLabel}
                </span>
              ) : null}
            </div>
          )}

          {/* 时间：悬停或键盘焦点进入时让位给动作条；菜单打开时保持让位；批量模式下保持可见 */}
          <span className={[
            'shrink-0 text-[length:var(--fs-count)] text-[var(--text-faint)]',
            bulkSelectable ? '' : menuOpen ? 'hidden' : 'group-hover/sess:hidden group-focus-within/sess:hidden',
          ].join(' ')}>
            {formatRelativeTime(session.updatedAt)}
          </span>
          {pendingCount > 0 ? (
            <span data-session-pending-count={pendingCount} className="shrink-0 rounded-full px-1 text-[length:var(--fs-count)] font-semibold text-[var(--status-ask)]">
              {pendingCount}
            </span>
          ) : null}
          {unread ? <span data-session-unread="1" className="size-1.5 shrink-0 rounded-full bg-[var(--accent)]" /> : null}
          {dot ? (
            <span className={[
              'w-1.5 h-1.5 rounded-full shrink-0',
              bulkSelectable ? '' : menuOpen ? 'hidden' : 'group-hover/sess:hidden group-focus-within/sess:hidden',
              dot,
            ].join(' ')} />
          ) : null}

          {/* 悬停 / 焦点动作条：行内让位布局，截断标题而非遮挡重叠；30×30 点击区，键盘 Tab 可达 */}
          {!bulkSelectable ? (
          <div className={[
            'items-center gap-0 shrink-0 -mr-1',
            menuOpen ? 'flex' : 'hidden group-hover/sess:flex group-focus-within/sess:flex',
          ].join(' ')}>
            {variant === 'default' ? (
              <>
                <IconButton
                  label={pinned ? t('workbench.sessionUnpinNamed', { title }) : t('workbench.sessionPinNamed', { title })}
                  size="sm"
                  className="w-[30px] h-[30px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.onSetPinned(session.id, !pinned);
                  }}
                >
                  {pinned ? (
                    <PinOff className="icon-14" aria-hidden="true" />
                  ) : (
                    <Pin className="icon-14" aria-hidden="true" />
                  )}
                </IconButton>
                <IconButton
                  label={t('workbench.sessionArchiveNamed', { title })}
                  size="sm"
                  className="w-[30px] h-[30px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.onSetArchived(session.id, true);
                  }}
                >
                  <Archive className="icon-14" aria-hidden="true" />
                </IconButton>
                <DropdownMenu
                  align="end"
                  open={menuOpen}
                  onOpenChange={setMenuOpen}
                  trigger={
                    <IconButton
                      label={t('workbench.sessionMoreActionsNamed', { title })}
                      size="sm"
                      className="w-[30px] h-[30px]"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <MoreHorizontal className="icon-14" aria-hidden="true" />
                    </IconButton>
                  }
                >
                  <DropdownItem title={t('workbench.sessionRename')} icon={<Pencil className="icon-14" aria-hidden="true" />} onSelect={startRename} />
                  <DropdownItem
                    title={pinned ? t('workbench.sessionUnpin') : t('workbench.sessionPin')}
                    icon={pinned ? <PinOff className="icon-14" aria-hidden="true" /> : <Pin className="icon-14" aria-hidden="true" />}
                    onSelect={() => void actions.onSetPinned(session.id, !pinned)}
                  />
                  <DropdownItem
                    title={starred ? t('workbench.sessionUnstar') : t('workbench.sessionStar')}
                    icon={<Star className="icon-14" aria-hidden="true" />}
                    onSelect={() => void actions.onSetStarred(session.id, !starred)}
                  />
                  <DropdownSub title={t('workbench.sessionMoveToGroup')} icon={<FolderInput className="icon-14" aria-hidden="true" />}>
                    <DropdownItem title={t('workbench.sessionUngrouped')} onSelect={() => void actions.onMoveToSection(session.id, null)} />
                    {sections.map((section) => (
                      <DropdownItem
                        key={section.id}
                        title={section.name}
                        onSelect={() => void actions.onMoveToSection(session.id, section.id)}
                      />
                    ))}
                  </DropdownSub>
                  {actions.onOpenSplit ? <DropdownItem title={t('workbench.sessionOpenSplit')} onSelect={() => actions.onOpenSplit?.(session.id)} /> : null}
                  {actions.onOpenWindow ? <DropdownItem title={t('workbench.sessionOpenWindow')} onSelect={() => actions.onOpenWindow?.(session.id)} /> : null}
                  <DropdownSeparator />
                  <DropdownItem title={t('workbench.sessionCopyId')} icon={<Copy className="icon-14" aria-hidden="true" />} onSelect={copyId} />
                  <DropdownItem title={t('workbench.sessionCopyWorkspace')} icon={<Copy className="icon-14" aria-hidden="true" />} onSelect={copyPath} />
                  <DropdownSeparator />
                  {onStartBulkSelect ? (
                    <DropdownItem
                      title={t('workbench.sessionBulkSelect')}
                      icon={<ListChecks className="icon-14" aria-hidden="true" />}
                      onSelect={() => onStartBulkSelect(session.id, 'default')}
                    />
                  ) : null}
                  <DropdownItem
                    title={t('workbench.sessionArchive')}
                    icon={<Archive className="icon-14" aria-hidden="true" />}
                    onSelect={() => void actions.onSetArchived(session.id, true)}
                  />
                  <DropdownItem
                    title={t('workbench.sessionDelete')}
                    icon={<Trash2 className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />}
                    onSelect={() => actions.onRequestDelete(session)}
                  />
                </DropdownMenu>
              </>
            ) : null}
            {variant === 'archived' ? (
              <>
                <IconButton
                  label={t('workbench.sessionUnarchiveNamed', { title })}
                  size="sm"
                  className="w-[30px] h-[30px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.onSetArchived(session.id, false);
                  }}
                >
                  <ArchiveRestore className="icon-14" aria-hidden="true" />
                </IconButton>
                <IconButton
                  label={t('workbench.sessionDeleteNamed', { title })}
                  size="sm"
                  className="w-[30px] h-[30px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    actions.onRequestDelete(session);
                  }}
                >
                  <Trash2 className="icon-14" aria-hidden="true" />
                </IconButton>
              </>
            ) : null}
            {variant === 'deleted' ? (
              <>
                <IconButton
                  label={t('workbench.sessionRestoreNamed', { title })}
                  size="sm"
                  className="w-[30px] h-[30px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.onRestore(session.id);
                  }}
                >
                  <Undo2 className="icon-14" aria-hidden="true" />
                </IconButton>
                <IconButton
                  label={t('workbench.sessionDeletePermanentlyNamed', { title })}
                  size="sm"
                  className="w-[30px] h-[30px]"
                  onClick={(e) => {
                    e.stopPropagation();
                    actions.onRequestDelete(session);
                  }}
                >
                  <Trash2 className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />
                </IconButton>
              </>
            ) : null}
          </div>
          ) : null}
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent>
        <ContextMenuLabel>
          {variant === 'deleted' ? t('workbench.sessionDeleted') : variant === 'archived' ? t('workbench.sessionArchived') : t('workbench.sessionLabel')}
          {variant === 'default' && sourceLabel ? ` · ${sourceLabel}` : ''}
        </ContextMenuLabel>
        {variant === 'default' ? (
          <>
            <ContextMenuItem key="select" icon={<CornerDownRight className="icon-14" aria-hidden="true" />} title={t('workbench.sessionOpen')} onSelect={() => actions.onSelect(session.id)} />
            {renameItem}
            {pinItem}
            {starItem}
            {moveItem}
            {actions.onOpenSplit ? <ContextMenuItem title={t('workbench.sessionOpenSplit')} onSelect={() => actions.onOpenSplit?.(session.id)} /> : null}
            {actions.onOpenWindow ? <ContextMenuItem title={t('workbench.sessionOpenWindow')} onSelect={() => actions.onOpenWindow?.(session.id)} /> : null}
            <ContextMenuSeparator />
            {copyItems}
            <ContextMenuSeparator />
            {onStartBulkSelect ? (
              <ContextMenuItem
                icon={<ListChecks className="icon-14" aria-hidden="true" />}
                title={t('workbench.sessionBulkSelect')}
                onSelect={() => onStartBulkSelect(session.id, 'default')}
              />
            ) : null}
            <ContextMenuItem
              icon={<Archive className="icon-14" aria-hidden="true" />}
              title={t('workbench.sessionArchive')}
              onSelect={() => void actions.onSetArchived(session.id, true)}
            />
            <ContextMenuItem
              tone="danger"
              icon={<Trash2 className="icon-14" aria-hidden="true" />}
              title={t('workbench.sessionDelete')}
              onSelect={() => actions.onRequestDelete(session)}
            />
          </>
        ) : null}
        {variant === 'archived' ? (
          <>
            <ContextMenuItem
              icon={<ArchiveRestore className="icon-14" aria-hidden="true" />}
              title={t('workbench.sessionUnarchive')}
              onSelect={() => void actions.onSetArchived(session.id, false)}
            />
            {onStartBulkSelect ? (
              <ContextMenuItem
                icon={<ListChecks className="icon-14" aria-hidden="true" />}
                title={t('workbench.sessionBulkSelect')}
                onSelect={() => onStartBulkSelect(session.id, 'archived')}
              />
            ) : null}
            <ContextMenuSeparator />
            {copyItems}
            <ContextMenuSeparator />
            <ContextMenuItem
              tone="danger"
              icon={<Trash2 className="icon-14" aria-hidden="true" />}
              title={t('workbench.sessionDelete')}
              onSelect={() => actions.onRequestDelete(session)}
            />
          </>
        ) : null}
        {variant === 'deleted' ? (
          <>
            <ContextMenuItem
              icon={<Undo2 className="icon-14" aria-hidden="true" />}
              title={t('workbench.sessionRestore')}
              onSelect={() => void actions.onRestore(session.id)}
            />
            <ContextMenuSeparator />
            <ContextMenuItem
              tone="danger"
              icon={<Trash2 className="icon-14" aria-hidden="true" />}
              title={t('workbench.sessionDeletePermanently')}
              onSelect={() => actions.onRequestDelete(session)}
            />
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenuRoot>
  );
};

/** 搜索结果里给会话标出来源（项目名 / 分组名）。 */
export function resolveSourceLabel(
  session: Session,
  projects: Project[],
  sections: SessionSection[],
): string | undefined {
  if (session.sectionId) {
    const section = sections.find((s) => s.id === session.sectionId);
    if (section) return section.name;
  }
  if (session.projectId) {
    const project = projects.find((p) => p.id === session.projectId);
    if (project) return project.name;
  }
  return undefined;
}
