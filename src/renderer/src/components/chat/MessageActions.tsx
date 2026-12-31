import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import React from 'react';
import { AlertCircle, Check, Copy, CornerDownLeft, GitBranch, History, RotateCcw, ThumbsDown, ThumbsUp } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import { copyTextToClipboard } from '@renderer/services/host-bridge';

export interface MessageActionsProps {
  memorySlot?: React.ReactNode;
  /** 助手消息正文（复制取原文，不取渲染后的文本）。 */
  content: string;
  /** 消息创建时间（ISO）；显示为本地时分。 */
  createdAt: string;
  feedback: 'like' | 'dislike' | null;
  onFeedback: (next: 'like' | 'dislike' | null) => void;
  /** 分叉：以这条消息为锚点复制出一个子会话。 */
  onFork?: () => void;
  onInsertToMain?: () => void;
  onRegenerate?: () => void;
  /** 分叉进行中，防止重复点。 */
  forking?: boolean;
  /** 从该消息锚点预览文件回溯并新建分叉。 */
  onTimeTravel?: () => void;
  timeTravelDisabled?: boolean;
  timeTravelDisabledReason?: string;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * 助手消息操作条：复制 / 点赞 / 点踩 / 分叉 / 时间戳。
 *
 * 口径：
 * - 反馈是可空状态：再点一次同一按钮即撤销，不出现「赞了就不能取消」。
 * - 复制取原始正文，不受渲染影响。
 * - 时间戳用消息自身的创建时间，不猜。
 */
export const MessageActions: React.FC<MessageActionsProps> = ({
  memorySlot,
  content,
  createdAt,
  feedback,
  onFeedback,
  onFork,
  onInsertToMain,
  onRegenerate,
  forking = false,
  onTimeTravel,
  timeTravelDisabled = false,
  timeTravelDisabledReason = t('team.conversationRunning'),
}) => {
  useI18n();
  const [copyState, copy] = useTemporaryCopy();

  const toggle = (target: 'like' | 'dislike'): void => {
    onFeedback(feedback === target ? null : target);
  };

  return (
    <div data-message-actions="true" className="flex items-center gap-0.5 pt-0.5 text-[var(--text-muted)]">
      <IconButton
        label={
          copyState === 'copied'
            ? t('team.messageCopied')
            : copyState === 'failed'
              ? t('team.messageCopyFailed')
              : t('team.copyReply')
        }
        size="sm"
        className="w-7 h-7"
        onClick={() => void copy(() => copyTextToClipboard(content))}
      >
        {copyState === 'copied' ? (
          <Check className="icon-14 text-[var(--status-success)]" aria-hidden="true" />
        ) : copyState === 'failed' ? (
          <AlertCircle className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />
        ) : (
          <Copy className="icon-14" aria-hidden="true" />
        )}
      </IconButton>
      {onInsertToMain ? (
        <Button variant="info" size="sm" onClick={onInsertToMain}>
          <CornerDownLeft className="icon-14" aria-hidden="true" />
          {t('team.bringBackToMain')}
        </Button>
      ) : null}
      {onRegenerate ? (
        <IconButton label={t('team.regenerateReply')} size="sm" className="w-7 h-7" onClick={onRegenerate}>
          <RotateCcw className="icon-14" aria-hidden="true" />
        </IconButton>
      ) : null}
      {copyState === 'failed' ? (
        <span role="status" className="text-[length:var(--fs-count)] text-[var(--status-danger)] pr-1">
          {t('team.messageCopyFailed')}
        </span>
      ) : null}
      <IconButton
        label={feedback === 'like' ? t('team.undoLike') : t('team.likeReply')}
        size="sm"
        className="w-7 h-7"
        active={feedback === 'like'}
        onClick={() => toggle('like')}
      >
        <ThumbsUp
          className={[
            'icon-14',
            feedback === 'like' ? 'text-[var(--status-success)]' : '',
          ].join(' ')}
          aria-hidden="true"
        />
      </IconButton>
      <IconButton
        label={feedback === 'dislike' ? t('team.undoDislike') : t('team.dislikeReply')}
        size="sm"
        className="w-7 h-7"
        active={feedback === 'dislike'}
        onClick={() => toggle('dislike')}
      >
        <ThumbsDown
          className={[
            'icon-14',
            feedback === 'dislike' ? 'text-[var(--status-danger)]' : '',
          ].join(' ')}
          aria-hidden="true"
        />
      </IconButton>
      {onFork ? (
        <IconButton
          label={forking ? t('team.forking') : t('team.forkFromHere')}
          size="sm"
          className="w-7 h-7"
          disabled={forking}
          onClick={() => onFork()}
        >
          <GitBranch className="icon-14" aria-hidden="true" />
        </IconButton>
      ) : null}
      {onTimeTravel ? (
        <IconButton
          label={timeTravelDisabled ? timeTravelDisabledReason : t('team.reviewAndFork')}
          size="sm"
          className="w-7 h-7"
          disabled={timeTravelDisabled}
          onClick={onTimeTravel}
        >
          <History className="icon-14" aria-hidden="true" />
        </IconButton>
      ) : null}
      {memorySlot}
      <span className="ml-1 text-[length:var(--fs-count)] tabular-nums select-none">
        {formatTime(createdAt)}
      </span>
    </div>
  );
};