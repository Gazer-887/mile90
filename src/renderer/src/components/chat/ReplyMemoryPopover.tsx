import React, { useEffect, useRef, useState } from 'react';
import { Brain } from 'lucide-react';
import type { TurnMemoryActivityItem, TurnMemoryActivityRecord } from '@shared/contracts';
import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { IconButton } from '@renderer/components/ui/IconButton';
import { Button } from '@renderer/components/ui/Button';
import { Popover } from '@renderer/components/ui/Popover';
import { memoryRevokeEntry, memoryUpdateEntry } from '@renderer/services/host-bridge';
import { MessageActions, type MessageActionsProps } from './MessageActions';

interface MemoryProps {
  activity?: TurnMemoryActivityRecord;
  onMarkRead?: () => void;
  onRefresh?: () => void;
  onOpenMemorySettings?: () => void;
  extraSections?: React.ReactNode;
  hasExtraUnread?: boolean;
}

function EntryDetails({ item, onRefresh }: { item: TurnMemoryActivityItem; onRefresh?: () => void }) {
  const [draft, setDraft] = useState<{ title: string; summary: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const pendingRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const editing = Boolean(draft);
  useEffect(() => {
    rootRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [editing]);
  const change = async () => {
    if (pendingRef.current) return;
    if (draft && (!draft.title.trim() || !draft.summary.trim())) return;
    pendingRef.current = true;
    setPending(true);
    setError('');
    try {
      const result = draft
        ? await memoryUpdateEntry({ id: item.id, title: draft.title.trim(), summary: draft.summary.trim() })
        : await memoryRevokeEntry({ id: item.id });
      if (!result.ok || (result.data && 'revokedIds' in result.data && !result.data.revokedIds.includes(item.id))) {
        setError(result.message || t('team.replyMemory.failed'));
        return;
      }
      setDraft(null);
      onRefresh?.();
    } catch {
      setError(t('team.replyMemory.failed'));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };
  const field = 'w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-transparent p-1.5';
  return (
    <div ref={rootRef} className="space-y-1 px-2 pb-2 break-words">
      {draft && item.status === 'active' ? (
        <>
          <input autoFocus className={field} aria-label={t('team.replyMemory.title')} maxLength={200}
            disabled={pending} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} />
          <textarea className={field} aria-label={t('team.replyMemory.summary')} maxLength={4000} rows={4}
            disabled={pending} value={draft.summary} onChange={e => setDraft({ ...draft, summary: e.target.value })} />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button size="sm" disabled={pending || !draft.title.trim() || !draft.summary.trim()}
              onClick={() => void change()}>{t('team.replyMemory.save')}</Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => { setDraft(null); setError(''); }}>
              {t('team.replyMemory.cancel')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="whitespace-pre-wrap">{item.summary}</p>
          {item.triggerCondition && <p className="text-[var(--text-muted)]">{item.triggerCondition}</p>}
          {item.status === 'active' && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button size="sm" variant="ghost" disabled={pending}
                onClick={() => setDraft({ title: item.title, summary: item.summary })}>
                {t('team.replyMemory.edit')}
              </Button>
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => void change()}>
                {t('team.replyMemory.revoke')}
              </Button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="text-[var(--status-danger)]">{error}</p>}
    </div>
  );
}

interface OpenState { focusId?: string }

export function ReplyMemoryPopover({
  activity, onMarkRead, onRefresh, onOpenMemorySettings, extraSections, hasExtraUnread,
  state, onStateChange,
}: MemoryProps & { state?: OpenState | null; onStateChange?: (next: OpenState | null) => void }) {
  useI18n();
  const [local, setLocal] = useState<OpenState | null>(null);
  const [expanded, setExpanded] = useState<string | null | undefined>();
  const focus = useRef<HTMLButtonElement>(null);
  const open = state === undefined ? local : state;
  const setOpen = onStateChange ?? setLocal;
  const unread = activity?.unread || hasExtraUnread;
  if (!activity?.recalled.length && !activity?.saved.length && !hasExtraUnread) return null;

  const hasActiveLine = Boolean(activity?.saved.some(item => item.origin === 'active' && item.status === 'active'));
  const section = (key: 'recalled' | 'saved') => {
    const items = activity?.[key] ?? [];
    return (
      <section className="space-y-1">
        <h3 className="font-medium">{t(`team.replyMemory.${key}`)}</h3>
        {!items.length && <p className="text-[var(--text-muted)]">{t('team.replyMemory.empty')}</p>}
        {items.map(item => {
          const id = key + ':' + item.id;
          const initial = key === 'saved' && open?.focusId === item.id;
          const visible = expanded === undefined ? initial : expanded === id;
          return (
            <div key={item.id}>
              <button type="button" aria-expanded={visible} ref={initial ? focus : undefined}
                className="block w-full rounded-[var(--radius-control)] p-2 text-left break-words hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
                onClick={() => setExpanded(visible ? null : id)}>
                <span className="block text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                  {[t(`team.replyMemory.${item.layer}`), t(`team.replyMemory.${item.scope}`),
                    item.origin && t(`team.replyMemory.${item.origin}`),
                    item.status !== 'active' && t(`team.replyMemory.${item.status}`)].filter(Boolean).join(' · ')}
                </span>
                <span className="block font-medium">{item.title}</span>
                {!visible && <span className="line-clamp-2 text-[var(--text-secondary)]">{item.summary}</span>}
              </button>
              {visible && <EntryDetails item={item} onRefresh={onRefresh} />}
            </div>
          );
        })}
      </section>
    );
  };
  return (
    <Popover open={!!open} onOpenChange={next => {
      setExpanded(undefined);
      setOpen(next ? {} : null);
      if (next) onMarkRead?.();
    }} onOpenAutoFocus={() => focus.current?.focus()}
      ariaLabel={t('team.replyMemory.label')} align="start"
      sideOffset={hasActiveLine ? 28 : 8} collisionPadding={16}
      className="twin-rail-popover w-80 !p-0 !overflow-hidden text-[length:var(--fs-sm)]"
      trigger={
        <IconButton label={t(unread ? 'team.replyMemory.unread' : 'team.replyMemory.label')}
          data-memory-trigger size="sm" className="w-7 h-7 relative">
          <Brain className="icon-14" aria-hidden="true" />
          {unread && <span data-memory-unread-dot aria-hidden="true"
            className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
        </IconButton>
      }>
      <div className="twin-rail-popover-layout flex flex-col"
        style={{ maxHeight: 'min(62vh, 420px, var(--radix-popover-content-available-height, 420px))' }}>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto thin-scrollbar p-3">
          {section('recalled')}
          {section('saved')}
          {extraSections}
        </div>
        {onOpenMemorySettings && (
          <div className="shrink-0 border-t border-[var(--border-hairline)] px-3 py-2">
            <Button size="sm" variant="ghost" onClick={() => { setExpanded(undefined); setOpen(null); onOpenMemorySettings(); }}>
              {t('team.replyMemory.manage')}
            </Button>
          </div>
        )}
      </div>
    </Popover>
  );
}

export function ReplyMemoryActions({
  activity, onMarkRead, onRefresh, onOpenMemorySettings, extraSections, hasExtraUnread, ...actions
}: MemoryProps & MessageActionsProps) {
  useI18n();
  const [state, setState] = useState<OpenState | null>(null);
  if (!activity && !hasExtraUnread) return <MessageActions {...actions} />;
  const active = activity?.saved.filter(item => item.origin === 'active' && item.status === 'active') ?? [];
  return (
    <>
      <MessageActions {...actions} memorySlot={
        <ReplyMemoryPopover activity={activity} state={state} onStateChange={setState}
          onMarkRead={onMarkRead} onRefresh={onRefresh} onOpenMemorySettings={onOpenMemorySettings}
          extraSections={extraSections} hasExtraUnread={hasExtraUnread} />
      } />
      {active.length > 0 && (
        <button type="button" data-memory-active-save-line
          className="flex max-w-full items-center gap-1 text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          onClick={() => { setState({ focusId: active[0].id }); onMarkRead?.(); }}>
          <Brain className="icon-14 shrink-0" aria-hidden="true" />
          <span className="truncate">{active.length === 1
            ? t('team.replyMemory.single', { title: active[0].title })
            : t('team.replyMemory.line', { count: active.length })}</span>
        </button>
      )}
    </>
  );
}
