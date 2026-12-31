import React, { useEffect, useId, useRef, useState } from 'react';
import { GitBranch } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import {
  generateWorktreeBranchName,
  validateWorktreeBranchName,
} from '@renderer/hooks/useSessionWorktree';

export interface WorktreeCreateDialogProps {
  open: boolean;
  projectName: string;
  /** 上次输入：宿主拒绝后回到弹窗时原样保留，不让用户重打一遍。 */
  initialBranch?: string;
  /** 宿主拒绝原因：就地在弹内提示。 */
  error?: string | null;
  /** 互斥原因（如已选协作队伍）：非空时说明原因并禁用确认。 */
  blockedReason?: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (branch: string) => void;
}

/**
 * 在独立 Worktree 中新建会话的分支名弹窗。
 *
 * 只记分支名，真正的副本与会话在首条消息提交时才建（延迟建仓）。
 * 校验失败或宿主拒绝都在弹内提示并保留输入，不关窗、不丢字。
 */
export const WorktreeCreateDialog: React.FC<WorktreeCreateDialogProps> = ({
  open,
  projectName,
  initialBranch = '',
  error = null,
  blockedReason = null,
  onOpenChange,
  onConfirm,
}) => {
  const { t } = useI18n();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [branch, setBranch] = useState(initialBranch);
  const [invalidBranch, setInvalidBranch] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setBranch(initialBranch);
    setInvalidBranch(null);
  }, [open, initialBranch]);

  const shownError = (invalidBranch === null ? null : validateWorktreeBranchName(invalidBranch)) ?? error;

  const handleConfirm = () => {
    if (blockedReason) return;
    const trimmed = branch.trim();
    // 留空即自动生成：不给用户「必须先点一下生成」的额外步骤。
    const resolved = trimmed.length > 0 ? trimmed : generateWorktreeBranchName();
    const invalid = validateWorktreeBranchName(resolved);
    if (invalid) {
      setInvalidBranch(resolved);
      return;
    }
    setInvalidBranch(null);
    onConfirm(resolved);
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      variant="light"
      title={t('chat.worktreeCreateTitle')}
      description={t('chat.worktreeCreateDescription', { project: projectName })}
      initialFocus={() => inputRef.current?.focus()}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('chat.worktreeCreateCancel')}
          </Button>
          <Button variant="primary" disabled={Boolean(blockedReason)} onClick={handleConfirm}>
            {t('chat.worktreeCreateConfirm')}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          handleConfirm();
        }}
      >
        <div className="space-y-1.5">
          <label
            htmlFor={inputId}
            className="block text-[length:var(--fs-sm)] font-medium text-[var(--text-primary)]"
          >
            {t('chat.worktreeCreateBranch')}
          </label>
          <div className="flex items-center gap-2">
            <input
              id={inputId}
              ref={inputRef}
              type="text"
              value={branch}
              onChange={(event) => {
                setBranch(event.target.value);
                if (invalidBranch !== null) setInvalidBranch(null);
              }}
              placeholder={t('chat.worktreeCreatePlaceholder')}
              aria-invalid={shownError ? true : undefined}
              aria-describedby={shownError ? `${inputId}-error` : undefined}
              className="flex-1 min-w-0 px-3 py-2 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            <Button
              variant="secondary"
              leftIcon={<GitBranch className="icon-16" aria-hidden="true" />}
              onClick={() => {
                setBranch(generateWorktreeBranchName());
                setInvalidBranch(null);
              }}
            >
              {t('chat.worktreeCreateGenerate')}
            </Button>
          </div>
        </div>

        {blockedReason ? (
          <p
            role="status"
            className="m-0 text-[length:var(--fs-xs)] text-[var(--status-warning)] leading-relaxed"
          >
            {blockedReason}
          </p>
        ) : null}

        {shownError ? (
          <p
            id={`${inputId}-error`}
            role="alert"
            className="m-0 text-[length:var(--fs-xs)] text-[var(--status-danger)] leading-relaxed"
          >
            {shownError}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
};
