import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React, { useState } from 'react';
import { AlertCircle, Check, Copy, Pencil } from 'lucide-react';
import { unwrapLongTextChips } from '@shared/long-text-chip';
import type { Message } from '@shared/contracts';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { IconButton } from '@renderer/components/ui/IconButton';
import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import { copyTextToClipboard } from '@renderer/services/host-bridge';

export interface UserMessageEdit {
  message: Message;
  action: 'copy' | 'resend' | 'reopen';
}

export interface UserMessageActionsProps {
  content: string;
  editContent?: string;
  createdAt: string;
  onEdit?: () => void | Promise<void>;
  onRewrite?: (text: string) => void | Promise<void>;
  latest?: boolean;
  running?: boolean;
  hasAttachments?: boolean;
  editDisabledReason?: string | null;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export const UserMessageActions: React.FC<UserMessageActionsProps> = ({
  content,
  editContent = content,
  createdAt,
  onEdit,
  onRewrite,
  latest = false,
  running = false,
  hasAttachments = false,
  editDisabledReason = null,
}) => {
  useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, copy] = useTemporaryCopy();

  const editBlocked = Boolean(editDisabledReason) && !onRewrite;
  const rewriteLabel = latest
    ? t(running ? 'team.stopAndRewrite' : 'team.rewriteAndResend')
    : t('team.rewriteAndReopen');

  const apply = async (action: () => void | Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setEditing(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('team.editDraftUnavailable'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div data-message-actions="true" className="flex items-center justify-end gap-0.5 text-[var(--text-muted)] opacity-0 group-hover/user:opacity-100 group-focus-within/user:opacity-100">
        {copyState === 'failed' ? (
          <span role="status" className="mr-1 text-[length:var(--fs-count)] text-[var(--status-danger)]">
            {t('team.messageCopyFailed')}
          </span>
        ) : null}
        <span className="mr-1 text-[length:var(--fs-count)] tabular-nums select-none">
          {formatTime(createdAt)}
        </span>
        <IconButton
          label={
            copyState === 'copied'
              ? t('team.messageCopied')
              : copyState === 'failed'
                ? t('team.messageCopyFailed')
                : t('team.copyMessage')
          }
          size="sm"
          className="w-7 h-7"
          onClick={() => void copy(() => copyTextToClipboard(unwrapLongTextChips(content)))}
        >
          {copyState === 'copied' ? (
            <Check className="icon-14 text-[var(--status-success)]" aria-hidden="true" />
          ) : copyState === 'failed' ? (
            <AlertCircle className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />
          ) : (
            <Copy className="icon-14" aria-hidden="true" />
          )}
        </IconButton>
        {onEdit || onRewrite ? (
          <IconButton
            label={editBlocked ? t('team.editBlocked', { reason: editDisabledReason ?? '' }) : t('team.editMessage')}
            size="sm"
            className="w-7 h-7"
            disabled={editBlocked}
            onClick={() => {
              setDraft(editContent);
              setError(null);
              setEditing(true);
            }}
          >
            <Pencil className="icon-14" aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>
      <ModalDialog
        open={editing}
        onOpenChange={(open) => { if (!busy) setEditing(open); }}
        title={t('team.editMessage')}
        description={onRewrite ? t('team.rewriteArchivesConversation') : undefined}
        variant="light"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setEditing(false)}>{t('team.cancel')}</Button>
            {onEdit ? <Button variant="secondary" disabled={busy || Boolean(editDisabledReason)} title={editDisabledReason ?? undefined} onClick={() => void apply(onEdit)}>{t('team.copyToComposer')}</Button> : null}
            {onRewrite ? (
              <Button loading={busy} variant="primary" disabled={!draft.trim() && !hasAttachments}
                onClick={() => void apply(() => onRewrite(draft))}>
                {rewriteLabel}
              </Button>
            ) : null}
          </>
        }
      >
        {onRewrite ? (
          <textarea
            aria-label={t('team.editMessage')}
            className="w-full min-h-28 resize-none rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-island)] p-3"
            disabled={busy}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        ) : null}
        {error ? <p role="alert" className="text-[var(--status-danger)]">{error}</p> : null}
      </ModalDialog>
    </>
  );
};
