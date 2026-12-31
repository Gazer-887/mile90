import { useI18n } from '@renderer/i18n';
import React from 'react';
import { Folder, GitBranch, PanelLeftOpen, PanelRight } from 'lucide-react';
import type { Project, Session } from '@shared/contracts';
import type { PluginSummary } from '@shared/plugin';
import { IconButton } from '@renderer/components/ui/IconButton';
import { SessionGrantsCapsule } from '@renderer/components/chat/SessionGrantsCapsule';
import { WorktreeBadge } from '@renderer/components/chat/WorktreeBadge';
import { QuickNotePopover } from '@renderer/components/scratchpad/QuickNotePopover';
import type { ScratchpadAttachmentNote, useScratchpad } from '@renderer/hooks/useScratchpad';
import type {
  SessionWorktreeInfo,
  WorktreeCleanupOutcome,
} from '@renderer/hooks/useSessionWorktree';
import type { SessionPathGrants } from '@renderer/hooks/useSessionPathGrants';
import { PluginSlotRenderer } from '@renderer/components/plugins/PluginSlotRenderer';
import { extractBaseName } from '@renderer/utils/format';
import { handleHorizontalWheel } from '@renderer/utils/horizontal-wheel';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';

export interface ChatHeaderProps {
  session: Session;
  project: Project | null;
  pathGrants?: SessionPathGrants;
  leftCollapsed: boolean;
  workbenchOpen: boolean;
  reserveWindowControls?: boolean;
  hasTabStrip?: boolean;
  onExpandLeft: () => void;
  onOpenWorkbench: () => void;
  /**
   * 分叉来源会话（A-4）：后端 parentSessionId 一直完整，但渲染层从没展示过，
   * 用户分叉之后看不出这条会话是从哪儿派生的。
   */
  derivedFrom?: { title: string } | null;
  /** 点击派生来源：切到父会话。 */
  onOpenDerivedFrom?: () => void;
  plugins?: readonly PluginSummary[];
  onAskAi?: (diagnostics: string) => void;
  /** 独立 Worktree 微标（B3-2）：有副本时显示分支与路径，可清理。 */
  worktree?: SessionWorktreeInfo | null;
  onCleanupWorktree?: (input: {
    sessionId: string;
    force: boolean;
  }) => Promise<WorktreeCleanupOutcome>;
  onWorktreeCleaned?: (worktree: SessionWorktreeInfo | null) => void;
  /** 工作台入口被禁用时的原因：副本已清理后不再允许写入。 */
  workbenchDisabledReason?: string | null;
  /** 便签速记（M12-2）；缺省则顶栏不显示入口。 */
  scratchpad?: ReturnType<typeof useScratchpad>;
  /** 把速记内容**追加**进当前输入框草稿（不覆盖既有内容与胶囊）。 */
  onFillDraftFromNote?: (content: string) => void;
  /** 无活跃会话时为 false：没有「当前输入框」可填，按钮禁用。 */
  canFillDraftFromNote?: boolean;
  /** 把速记作为附件导入当前会话；未传 = 没有可接收的会话。 */
  onAttachNote?: (note: ScratchpadAttachmentNote, targetSessionId: string) => void;
  quickNoteOpen?: boolean;
  onQuickNoteOpenChange?: (open: boolean) => void;
  onSetGoalFromNote?: (objective: string) => Promise<void>;
}

export const ChatHeader: React.FC<ChatHeaderProps> = ({
  session,
  project,
  pathGrants,
  leftCollapsed,
  workbenchOpen,
  reserveWindowControls,
  hasTabStrip = false,
  onExpandLeft,
  onOpenWorkbench,
  derivedFrom = null,
  onOpenDerivedFrom,
  plugins,
  onAskAi,
  worktree = null,
  onCleanupWorktree,
  onWorktreeCleaned,
  workbenchDisabledReason = null,
  scratchpad,
  onFillDraftFromNote,
  canFillDraftFromNote = false,
  onAttachNote,
  quickNoteOpen,
  onQuickNoteOpenChange,
  onSetGoalFromNote,
}) => {
  const { t } = useI18n();
  const privacy = usePrivacyMask();
  return (
    <header
      data-window-controls={(reserveWindowControls ?? !workbenchOpen) ? '' : undefined}
      className={`${hasTabStrip ? 'chat-sub-header' : 'window-topbar'} @container/chat-header flex min-w-0 shrink-0 items-center justify-between gap-2 px-4`}
    >
      <div className="flex min-w-[96px] flex-1 items-center gap-2">
        {leftCollapsed ? (
          <IconButton data-sidebar-expand-trigger label={t('chat.headerOpenSidebar')} size="sm" onClick={onExpandLeft}>
            <PanelLeftOpen className="icon-18" aria-hidden="true" />
          </IconButton>
        ) : null}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className="inline-flex items-center gap-1 min-w-0 max-w-[38%] text-[length:var(--fs-xs)] text-[var(--text-muted)]"
            title={privacy.enabled ? undefined : session.workspaceRoot}
          >
            <Folder className="icon-12 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {privacy.title(project ? project.name : extractBaseName(session.workspaceRoot))}
            </span>
          </span>
          <span className="text-[var(--text-muted)] opacity-60 shrink-0" aria-hidden="true">
            ·
          </span>
          {/*
            U-10：标题降视觉权重到 caption 档（13px / 500）。
            为什么不用 --fs-sm：它是 clamp(12px, 0.928×根字号)，默认 14px 根字号下算出来
            是 12.99px（受 subpixel 影响实测非 13px），与规格「13px」不符。
            这里用 13px 作下限、随用户字号等比放大，保持字号设置真实生效。
          */}
          <h1 title={privacy.enabled ? undefined : session.title ?? undefined} className="m-0 min-w-0 flex-1 text-[length:clamp(13px,calc(var(--user-font-size)*0.93),19px)] font-medium text-[var(--text-primary)] truncate leading-[var(--lh-tight)]">
            {privacy.title(session.title) || t('chat.headerNewSession')}
          </h1>
          {derivedFrom ? (
            <span className="inline-flex items-center gap-1 min-w-0 max-w-[min(25%,140px)] text-[length:var(--fs-count)] text-[var(--text-muted)]">
              <GitBranch className="icon-12 shrink-0" aria-hidden="true" />
              <span className="shrink-0 @max-[660px]/chat-header:hidden">{t('chat.headerDerivedFrom')}</span>
              {onOpenDerivedFrom ? (
                <button
                  type="button"
                  onClick={onOpenDerivedFrom}
                  title={t('chat.headerJumpToSource', { title: privacy.title(derivedFrom.title) })}
                  className="min-w-0 truncate bg-transparent border-0 p-0 text-left text-[var(--text-secondary)] underline underline-offset-2 cursor-pointer hover:text-[var(--text-primary)]"
                >
                  {privacy.title(derivedFrom.title)}
                </button>
              ) : (
                <span className="min-w-0 truncate">{privacy.title(derivedFrom.title)}</span>
              )}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex min-w-0 items-center gap-1.5">
        <div
          onWheel={handleHorizontalWheel}
          className="min-w-7 max-w-[72px] max-h-9 overflow-x-auto no-scrollbar-x empty:hidden [-webkit-app-region:no-drag]"
        >
          <PluginSlotRenderer
            slot="header.status"
            plugins={plugins ?? []}
            compactIconOnly
            className="flex w-max items-center gap-1.5"
            onAskAi={onAskAi}
          />
        </div>
        {pathGrants?.sessionId === session.id ? <SessionGrantsCapsule key={session.id} controller={pathGrants} /> : null}
        {scratchpad ? (
          <QuickNotePopover
            scratchpad={scratchpad}
            onFillDraft={onFillDraftFromNote}
            canFillDraft={canFillDraftFromNote}
            controlledOpen={quickNoteOpen}
            onOpenChange={onQuickNoteOpenChange}
            onSetGoal={onSetGoalFromNote}
            onAttachNote={onAttachNote ? (note) => onAttachNote(note, session.id) : undefined}
          />
        ) : null}
        {worktree && onCleanupWorktree ? (
          <WorktreeBadge
            worktree={worktree}
            onCleanup={onCleanupWorktree}
            onCleaned={onWorktreeCleaned}
          />
        ) : null}

        {!workbenchOpen ? (
          workbenchDisabledReason ? (
            <span title={workbenchDisabledReason} className="inline-flex shrink-0">
              <IconButton label={t('chat.headerOpenWorkbench')} size="sm" disabled onClick={onOpenWorkbench}>
                <PanelRight className="icon-18" aria-hidden="true" />
              </IconButton>
            </span>
          ) : (
            <IconButton label={t('chat.headerOpenWorkbench')} size="sm" onClick={onOpenWorkbench}>
              <PanelRight className="icon-18" aria-hidden="true" />
            </IconButton>
          )
        ) : null}

        {/* 侧边对话入口已统一进右侧工作台空态菜单（U-01 用户裁决「完全移除」顶栏按钮）。 */}
      </div>
    </header>
  );
};
