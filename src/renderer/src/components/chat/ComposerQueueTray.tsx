import React from 'react';
import { ArrowUp, ListPlus, Pause, X } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import type { QueuedMessageRecord } from '@shared/contracts';
import { unwrapLongTextChips } from '@shared/long-text-chip';
import { summarizeQueuedText } from './composer-twin-rail';

/**
 * 输入框外沿正上方的排队托盘（3.0-R2-3）。
 *
 * 为什么必须在 `.composer-surface` **外面**：发完追问后输入框要立刻清空恢复可打字态，
 * 队列若还挤在输入台壳内，就会和正文区抢高度并把「队列」伪装成输入内容的一部分。
 *
 * 三键齐备：`↑` 立即发送（中断当前阻塞轮并作为新轮发出）、`取回编辑`、`×` 移除。
 */
export interface ComposerQueueTrayProps {
  queuedMessages: readonly QueuedMessageRecord[];
  queuePaused?: { reason: 'stopped' | 'error'; pendingCount: number } | null;
  onSendQueuedNow?: (messageId: string) => void;
  onReclaimQueuedMessage?: (messageId: string) => void;
  onRemoveQueuedMessage?: (messageId: string) => void;
  onResumeQueue?: () => void;
  /** 立即发送在途（禁用同一条目的重复点击）。 */
  sendingId?: string | null;
}

export const ComposerQueueTray: React.FC<ComposerQueueTrayProps> = ({
  queuedMessages,
  queuePaused = null,
  onSendQueuedNow,
  onReclaimQueuedMessage,
  onRemoveQueuedMessage,
  onResumeQueue,
  sendingId = null,
}) => {
  const { t } = useI18n();
  if (queuedMessages.length === 0 && !queuePaused) return null;

  return (
    <div className="composer-queue-tray" data-composer-queue-tray="true">
      {queuePaused ? (
        <div
          role="status"
          className="flex items-start gap-1.5 rounded-[var(--radius-control)] border border-[var(--status-warning)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)]"
        >
          <Pause className="icon-14 shrink-0 mt-0.5 text-[var(--status-warning)]" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-[var(--text-secondary)]">
            {queuePaused.reason === 'stopped'
              ? t('chat.composerQueueStopped')
              : t('chat.composerQueueFailed')}
            {queuePaused.pendingCount > 0
              ? t('chat.composerQueuePreserved', { count: queuePaused.pendingCount })
              : ''}
          </span>
          {onResumeQueue ? (
            <button
              type="button"
              onClick={onResumeQueue}
              className="shrink-0 h-6 px-2 rounded-[var(--radius-control)] border border-[var(--border-strong)] text-[length:var(--fs-xs)] text-[var(--text-primary)] cursor-pointer hover:bg-[var(--bg-hover)]"
            >
              {t('chat.composerResume')}
            </button>
          ) : null}
        </div>
      ) : null}

      {queuedMessages.map((item, index) => {
        const label = item.mode === 'inject'
          ? t('chat.composerQueuedSteer')
          : t('chat.composerQueued', { index: index + 1 });
        const summary = summarizeQueuedText(
          unwrapLongTextChips(item.text),
          t('chat.composerOnlyAttachments'),
        );
        return (
          <div
            key={item.id}
            data-queued-message-id={item.id}
            className="flex items-start gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-secondary)]"
          >
            <ListPlus className="icon-14 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="shrink-0 text-[var(--text-muted)]">{label}</span>
                <span className="min-w-0 truncate text-[var(--text-primary)]">{summary}</span>
              </div>
              {item.attachmentCount && item.attachmentCount > 0 ? (
                <div className="text-[var(--text-muted)]">
                  {t('chat.composerQueuedAttachmentCount', { count: item.attachmentCount })}
                </div>
              ) : null}
            </div>
            {onSendQueuedNow ? (
              <button
                type="button"
                data-queued-send-now={item.id}
                onClick={() => onSendQueuedNow(item.id)}
                disabled={sendingId != null}
                aria-label={t('chat.composerQueuedSendNowAt', { index: index + 1 })}
                title={t('chat.composerQueuedSendNowHint')}
                className="shrink-0 inline-flex h-5 w-5 items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-transparent text-[var(--text-secondary)] cursor-pointer hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-40"
              >
                <ArrowUp className="icon-12" aria-hidden="true" />
              </button>
            ) : null}
            {onReclaimQueuedMessage ? (
              <button
                type="button"
                disabled={sendingId === item.id}
                onClick={() => onReclaimQueuedMessage(item.id)}
                data-queued-reclaim={item.id}
                className="shrink-0 h-5 px-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-transparent text-[length:var(--fs-xs)] text-[var(--text-secondary)] cursor-pointer hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                aria-label={t('chat.composerReclaimAt', { index: index + 1 })}
                title={t('chat.composerReclaimHint')}
              >
                {t('chat.composerReclaim')}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => onRemoveQueuedMessage?.(item.id)}
              disabled={!onRemoveQueuedMessage || sendingId === item.id}
              className="shrink-0 bg-transparent border-0 p-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--status-danger)] disabled:cursor-default disabled:opacity-40"
              aria-label={t('chat.composerRemoveQueued', { index: index + 1 })}
              title={t('chat.composerRemoveQueued', { index: index + 1 })}
            >
              <X className="icon-12" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
