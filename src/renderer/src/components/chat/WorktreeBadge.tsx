import { useI18n } from '@renderer/i18n';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';
import React, { useState } from 'react';
import { GitBranch, Trash2 } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import {
  DropdownGroupLabel,
  DropdownItem,
  DropdownMenu,
  DropdownSeparator,
} from '@renderer/components/ui/DropdownMenu';
import type {
  SessionWorktreeInfo,
  WorktreeCleanupOutcome,
} from '@renderer/hooks/useSessionWorktree';

export interface WorktreeBadgeProps {
  worktree: SessionWorktreeInfo;
  /** 清理入口：先按 force=false 试，宿主因未提交改动拒绝时由本组件弹二次确认。 */
  onCleanup: (input: { sessionId: string; force: boolean }) => Promise<WorktreeCleanupOutcome>;
  onCleaned?: (worktree: SessionWorktreeInfo | null) => void;
}

/**
 * 会话顶栏的 Worktree 微标（B3-2）。
 *
 * 有副本时显示分支与路径；点开提供「清理 Worktree 副本」。
 * 副本里还有未提交改动时必须二次确认，force=true 只在用户点下确认键之后才发出。
 * 副本已清理（cleanedAt 非空）时只显示状态，不再提供清理入口。
 */
export const WorktreeBadge: React.FC<WorktreeBadgeProps> = ({
  worktree,
  onCleanup,
  onCleaned,
}) => {
  const { t } = useI18n();
  const path = usePrivacyMask().path(worktree.path);
  const cleaned = Boolean(worktree.cleanedAt);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const runCleanup = async (force: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await onCleanup({ sessionId: worktree.sessionId, force });
      if (outcome.status === 'cleaned') {
        setConfirmOpen(false);
        setMenuOpen(false);
        onCleaned?.(outcome.worktree);
        return;
      }
      if (outcome.status === 'dirty') {
        // 未提交改动：停下等用户拍板，绝不静默 force。
        setConfirmOpen(true);
        return;
      }
      setFailure(outcome.message);
      setMenuOpen(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DropdownMenu
        align="end"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        trigger={
          <button
            type="button"
            aria-label={cleaned ? t('chat.worktreeCleanedTooltip') : t('chat.worktreeBranchTooltip', { branch: worktree.branch })}
            title={cleaned ? t('chat.worktreeCleanedTooltip') : `${worktree.branch} · ${path}`}
            className={[
              'inline-flex min-w-0 max-w-[132px] items-center gap-1 px-2 h-7 rounded-full',
              'border border-[var(--border-hairline)] bg-[var(--bg-subtle)]',
              'text-[length:var(--fs-xs)] cursor-pointer',
              'transition-[background-color,border-color,color] duration-[var(--duration-micro)]',
              cleaned
                ? 'text-[var(--text-muted)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
            ].join(' ')}
          >
            <GitBranch className="icon-12 shrink-0" aria-hidden="true" />
            <span className="truncate hidden @min-[660px]/chat-header:inline">
              {cleaned ? t('chat.worktreeCleanedShort') : worktree.branch}
            </span>
          </button>
        }
      >
        <DropdownGroupLabel>{cleaned ? t('chat.worktreeCleaned') : t('chat.worktreeTitle')}</DropdownGroupLabel>
        <div className="px-2.5 py-1.5 space-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          <div className="truncate" title={worktree.branch}>
            {t('chat.worktreeBranch')} {worktree.branch}
          </div>
          <div className="truncate" title={path}>
            {t('chat.worktreeDirectory')} {path}
          </div>
        </div>
        {failure ? (
          <p
            role="alert"
            className="m-0 px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--status-danger)] leading-relaxed"
          >
            {failure}
          </p>
        ) : null}
        {cleaned ? null : (
          <>
            <DropdownSeparator />
            <DropdownItem
              title={busy ? t('chat.worktreeCleaning') : t('chat.worktreeClean')}
              icon={<Trash2 className="icon-14 text-[var(--status-danger)]" aria-hidden="true" />}
              disabled={busy}
              onSelect={() => void runCleanup(false)}
            />
          </>
        )}
      </DropdownMenu>

      <ModalDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (busy) return;
          setConfirmOpen(open);
        }}
        title={t('chat.worktreeConfirmTitle')}
        description={t('chat.worktreeConfirmDetail', { path })}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmOpen(false)}>
              {t('chat.worktreeKeep')}
            </Button>
            <Button
              variant="danger"
              loading={busy}
              onClick={() => void runCleanup(true)}
            >
              {t('chat.worktreeDiscard')}
            </Button>
          </>
        }
      >
        {null}
      </ModalDialog>
    </>
  );
};
