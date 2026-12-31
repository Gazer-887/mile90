import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import { useI18n } from '@renderer/i18n';
import React, { useState } from 'react';
import { AlertCircle, Check, ChevronDown, ChevronRight, Copy, X } from 'lucide-react';
import { formatErrorMessage } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { IconButton } from '@renderer/components/ui/IconButton';
import { copyTextToClipboard } from '@renderer/services/host-bridge';
import { extractRateLimit, isRateLimitError, RateLimitActionBar } from './RateLimitActionBar';

export interface ErrorBannerProps {
  error: unknown;
  onDismiss?: () => void;
  onAction?: () => void;
  actionLabel?: string;
  className?: string;
  /**
   * 调用方比通用错误映射更懂这个场景时，可覆盖标题与建议文案。
   * 内置浏览器的加载失败分类（DNS/证书/离线…）走这两个口。
   */
  title?: string;
  hint?: string | null;
  /** 429/限流时提供的快捷切模入口。 */
  onSwitchModel?: () => void;
}

export const ErrorBanner: React.FC<ErrorBannerProps> = ({
  error,
  onDismiss,
  onAction,
  actionLabel,
  className = '',
  title,
  hint,
  onSwitchModel,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copyState, copy] = useTemporaryCopy();
  if (!error) return null;
  const info = formatErrorMessage(error);
  const rateLimit = extractRateLimit(error);
  const displayTitle = title ?? info.title;
  const displayHint = hint !== undefined ? hint : (rateLimit.kind === 'route_group_cooling' ? null : info.actionHint);

  /**
   * 复制完整报错（B-1）：标题 + 原因 + 细节 + 代码。
   * 提供完整错误复制入口，便于排查时一次性粘贴全部上下文。
   */
  const handleCopy = async (): Promise<void> => {
    const lines = [displayTitle, info.message];
    if (displayHint) lines.push(t('workbench.errorBannerHint', { value: displayHint }));
    if (info.detail) lines.push(t('workbench.errorBannerDetail', { value: info.detail }));
    if (info.code) lines.push(t('workbench.errorBannerCode', { value: info.code }));
    await copy(() => copyTextToClipboard(lines.join(String.fromCharCode(10))));
  };

  return (
    <div
      role="alert"
      className={[
        'flex items-start gap-2.5 px-3.5 py-2.5 rounded-[var(--radius-panel)]',
        'border border-[var(--status-danger)]/40 bg-[var(--bg-subtle)] text-[var(--text-primary)]',
        'text-[length:var(--fs-sm)]',
        className,
      ].join(' ')}
    >
      <AlertCircle className="icon-18 text-[var(--status-danger)] mt-0.5" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5 select-text">
        <div className="font-medium text-[var(--status-danger)]">{displayTitle}</div>
        <div className="text-[var(--text-primary)] break-words">{info.message}</div>
        {displayHint ? (
          <div className="text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{displayHint}</div>
        ) : null}
        {isRateLimitError(error) ? (
          <div className="pt-1">
            <RateLimitActionBar error={error} onSwitchModel={onSwitchModel} />
          </div>
        ) : null}
        {/* 原始细节（B-1）：宿主给的 detail 此前一律丢弃，用户看不到真正原因。
            默认折叠（多数情况下概括文案已够），需要排查时展开。 */}
        {info.detail ? (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="select-none inline-flex items-center gap-1 bg-transparent border-0 p-0 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {expanded ? (
                <ChevronDown className="icon-12" aria-hidden="true" />
              ) : (
                <ChevronRight className="icon-12" aria-hidden="true" />
              )}
              {expanded ? t('workbench.errorBannerCollapseDetails') : t('workbench.errorBannerExpandDetails')}
            </button>
            {expanded ? (
              <pre className="m-0 mt-1 max-h-[160px] overflow-auto thin-scrollbar whitespace-pre-wrap break-words rounded-[var(--radius-tag)] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2 font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                {info.detail}
              </pre>
            ) : null}
          </div>
        ) : null}
        {onAction && actionLabel ? (
          <div className="pt-1">
            <Button size="sm" variant="secondary" onClick={onAction}>
              {actionLabel}
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 select-none">
        {copyState === 'failed' ? (
          <span role="status" className="text-[length:var(--fs-count)] text-[var(--status-danger)]">
            {t('workbench.errorBannerCopyFailed')}
          </span>
        ) : null}
        <IconButton
          label={copyState === 'failed' ? t('workbench.errorBannerCopyFailed')
            : copyState === 'copied' ? t('workbench.errorBannerCopied') : t('workbench.errorBannerCopyError')}
          size="sm"
          onClick={() => void handleCopy()}
        >
          {copyState === 'failed' ? (
            <AlertCircle className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />
          ) : copyState === 'copied' ? (
            <Check className="icon-14 text-[var(--status-success)]" aria-hidden="true" />
          ) : (
            <Copy className="icon-14" aria-hidden="true" />
          )}
        </IconButton>
        {onDismiss ? (
          <IconButton label={t('workbench.errorBannerDismiss')} size="sm" onClick={onDismiss}>
            <X className="icon-14" aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>
    </div>
  );
};
