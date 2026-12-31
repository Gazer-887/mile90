import { useI18n } from '@renderer/i18n';
import { usePrivacyMask } from '@renderer/components/settings/usage/privacy-mask';
import React from 'react';
import { ChevronDown, Folder, GitBranch, PanelLeftOpen, X } from 'lucide-react';
import type {
  BuiltinCommandActionId,
  CollaborationComposerOptions,
  AttachmentInput,
  PermissionMode,
  Project,
  ProviderConfigPublic,
  SessionHandoff,
  SlashCommandEntry,
  SubagentProfile,
  WorkMode,
} from '@shared/contracts';
import type { ReasoningSliderEffect } from '@shared/desktop';
import type { PluginSummary } from '@shared/plugin';
import type { ModelMetadata } from '@renderer/types/bridge';
import type { OrchestratorPickerProps, RoutePickerProps } from './ModelPicker';
import { useBrandSlogan } from '@renderer/components/common/brand-copy';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { Composer, type ComposerHandle } from '@renderer/components/chat/Composer';
import { HandoffBanner } from '@renderer/components/chat/HandoffBanner';
import {
  DropdownGroupLabel,
  DropdownItem,
  DropdownMenu,
} from '@renderer/components/ui/DropdownMenu';
import { IconButton } from '@renderer/components/ui/IconButton';
import { extractBaseName } from '@renderer/utils/format';
import emblemLightUrl from '../../assets/brand/emblem-b-light.png';
import emblemDarkUrl from '../../assets/brand/emblem-b-dark.png';
import { WindowFrame } from '@renderer/components/common/WindowFrame';

export interface NewSessionViewProps {
  quickNote?: React.ReactNode;
  collaboration?: CollaborationComposerOptions;
  leftCollapsed: boolean;
  onExpandLeft: () => void;
  projects: Project[];
  selectedProjectId: string | null;
  onSelectProject: (projectId: string | null) => void;
  defaultWorkspaceDir?: string | null;
  draft: string;
  onDraftChange: (text: string) => void;
  /** 发送并创建会话；带附件时第二参数是附件清单（U-07 草稿态附件随首条消息提交）。 */
  onCreateAndSend: (text: string, attachments?: AttachmentInput[]) => Promise<void>;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  /** 新建会话页选中的工作模式：必须随创建会话一起交给宿主（D3）。 */
  workMode: WorkMode;
  onWorkModeChange: (mode: WorkMode) => void;
  /** 是否开启「持续推进 / Goal」护航开关，与计划模式正交独立。 */
  goalContinuationEnabled?: boolean;
  onGoalContinuationEnabledChange?: (next: boolean) => void;
  providers: ProviderConfigPublic[];
  modelMetadata: ModelMetadata[];
  selectedProviderId: string | null;
  selectedModelId: string | null;
  onSelectModel: (providerId: string, modelId: string) => void;
  routePicker?: RoutePickerProps;
  orchestratorPicker?: OrchestratorPickerProps;
  reasoningEffort: string | null;
  onReasoningEffortChange: (effort: string) => void;
  reasoningSliderEffect: ReasoningSliderEffect;
  reducedMotion: boolean;
  onOpenProviderSettings: () => void;
  onOpenUsage?: () => void;
  subagentProfiles?: readonly SubagentProfile[];
  onOpenSubagentsSettings?: () => void;
  slashCommands?: readonly SlashCommandEntry[];
  onExecuteSlashAction?: (
    actionId: BuiltinCommandActionId,
    args: string,
  ) => Promise<boolean | void> | boolean | void;
  onOpenCommandsSettings?: () => void;
  openHandoffs?: readonly SessionHandoff[];
  skippedHandoffIds?: readonly string[];
  claimingHandoffId?: string | null;
  handoffNotice?: string | null;
  onDismissHandoffNotice?: () => void;
  onPeekHandoff?: (handoffId: string) => Promise<SessionHandoff | null>;
  onSkipHandoff?: (handoffId: string) => void;
  onClaimHandoff?: (handoff: SessionHandoff) => Promise<void>;
  error: unknown;
  onDismissError: () => void;
  plugins?: readonly PluginSummary[];
  onAskAi?: (diagnostics: string) => void;
  composerRef?: React.Ref<ComposerHandle>;
  onAttachmentsCountChange?: (count: number) => void;
  onAttachmentPathsChange?: (paths: string[]) => void;
  /**
   * 独立 Worktree 入口（B3-2）：只有所选项目异步探测为 Git 仓库时才出现。
   * 弹窗只定分支名，副本与会话在首条消息提交时才建。
   */
  worktreeEntryAvailable?: boolean;
  worktreePendingBranch?: string | null;
  onOpenWorktreeDialog?: () => void;
  onCancelWorktreePending?: () => void;
}

export const NewSessionView: React.FC<NewSessionViewProps> = ({
  leftCollapsed,
  onExpandLeft,
  projects,
  selectedProjectId,
  onSelectProject,
  defaultWorkspaceDir,
  draft,
  onDraftChange,
  onCreateAndSend,
  permissionMode,
  onPermissionModeChange,
  workMode,
  onWorkModeChange,
  goalContinuationEnabled = false,
  onGoalContinuationEnabledChange,
  providers,
  modelMetadata,
  selectedProviderId,
  selectedModelId,
  onSelectModel,
  routePicker,
  orchestratorPicker,
  reasoningEffort,
  onReasoningEffortChange,
  reasoningSliderEffect,
  reducedMotion,
  onOpenProviderSettings,
  onOpenUsage,
  subagentProfiles,
  onOpenSubagentsSettings,
  slashCommands,
  onExecuteSlashAction,
  onOpenCommandsSettings,
  collaboration,
  openHandoffs = [],
  skippedHandoffIds = [],
  claimingHandoffId = null,
  handoffNotice = null,
  onDismissHandoffNotice,
  onPeekHandoff,
  onSkipHandoff,
  onClaimHandoff,
  error,
  onDismissError,
  plugins,
  onAskAi,
  composerRef,
  onAttachmentsCountChange,
  onAttachmentPathsChange,
  worktreeEntryAvailable = false,
  worktreePendingBranch = null,
  onOpenWorktreeDialog,
  onCancelWorktreePending,
  quickNote,
}) => {
  const { t } = useI18n();
  const privacy = usePrivacyMask();
  const activeProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const slogan = useBrandSlogan();

  return (
    <div className="h-full flex flex-col">
      <WindowFrame reserveControls label={t('chat.newSessionWindowTitleBar')}>
        {leftCollapsed ? (
          <IconButton data-sidebar-expand-trigger label={t('chat.headerOpenSidebar')} size="sm" onClick={onExpandLeft}>
            <PanelLeftOpen className="icon-18" aria-hidden="true" />
          </IconButton>
        ) : null}
        {quickNote}
      </WindowFrame>

      <div className="huaxin-new-session-body flex-1 min-h-0 overflow-y-auto timeline-scroll flex flex-col items-center px-6">
        <div className="huaxin-hero-stage" aria-hidden="true">
          <div className="huaxin-hero-canvas">
            <img
              src={emblemLightUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="huaxin-emblem huaxin-emblem-light"
            />
            <img
              src={emblemDarkUrl}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="huaxin-emblem huaxin-emblem-dark"
            />
          </div>
        </div>

        <div className="huaxin-bottom-dock w-full max-w-[720px] shrink-0 flex flex-col gap-2">
          {error ? <ErrorBanner error={error} onDismiss={onDismissError} /> : null}

          {onPeekHandoff && onSkipHandoff && onClaimHandoff ? (
            <HandoffBanner
              handoffs={openHandoffs}
              skippedHandoffIds={skippedHandoffIds}
              claimingHandoffId={claimingHandoffId}
              handoffNotice={handoffNotice}
              onDismissNotice={onDismissHandoffNotice}
              onPeek={onPeekHandoff}
              onSkip={onSkipHandoff}
              onClaim={onClaimHandoff}
            />
          ) : null}

          <div className="flex justify-start flex-wrap items-center gap-2">
            <DropdownMenu
              side="top"
              align="start"
              trigger={
                <button
                  type="button"
                  aria-label={t('chat.newSessionWorkingDirectorySelect')}
                  title={privacy.path(activeProject?.rootPath ?? defaultWorkspaceDir) || undefined}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)] cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-micro)] max-w-[320px]"
                >
                  <Folder className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span className="truncate">
                    {activeProject
                      ? privacy.title(activeProject.name)
                      : defaultWorkspaceDir
                        ? privacy.title(extractBaseName(defaultWorkspaceDir))
                        : t('chat.newSessionDefaultWorkspace')}
                  </span>
                  <ChevronDown className="icon-12 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                </button>
              }
            >
              <DropdownGroupLabel>{t('chat.newSessionWorkingDirectory')}</DropdownGroupLabel>
              <DropdownItem
                selected={selectedProjectId === null}
                title={t('chat.newSessionDefaultWorkspace')}
                subtitle={privacy.path(defaultWorkspaceDir) || undefined}
                onSelect={() => onSelectProject(null)}
              />
              {projects.map((p) => (
                <DropdownItem
                  key={p.id}
                  selected={selectedProjectId === p.id}
                  title={privacy.title(p.name)}
                  subtitle={privacy.path(p.rootPath)}
                  onSelect={() => onSelectProject(p.id)}
                />
              ))}
            </DropdownMenu>

            {worktreeEntryAvailable && onOpenWorktreeDialog ? (
              <button
                type="button"
                onClick={onOpenWorktreeDialog}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[length:var(--fs-xs)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)] cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-micro)]"
              >
                <GitBranch className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                <span>{t('chat.newSessionNewWorktree')}</span>
              </button>
            ) : null}

            {worktreePendingBranch ? (
              <span className="inline-flex max-w-[320px] items-center gap-1.5 px-3 py-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-active)] text-[length:var(--fs-xs)] text-[var(--text-primary)]">
                <GitBranch className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                <span className="truncate" title={worktreePendingBranch}>
                  {t('chat.newSessionPendingWorktree', { branch: worktreePendingBranch })}
                </span>
                {onCancelWorktreePending ? (
                  <button
                    type="button"
                    aria-label={t('chat.newSessionCancelWorktree')}
                    title={t('chat.newSessionCancelWorktree')}
                    onClick={onCancelWorktreePending}
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <X className="icon-12" aria-hidden="true" />
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>

          <Composer
            ref={composerRef}
            collaboration={collaboration}
            onAttachmentsCountChange={onAttachmentsCountChange}
            onAttachmentPathsChange={onAttachmentPathsChange}
            draft={draft}
            onDraftChange={onDraftChange}
            onSend={onCreateAndSend}
            onSendAttachments={onCreateAndSend}
            // 草稿态没有会话：附件按所选工作区走路径守卫预检（U-07）。
            workspaceRoot={
              activeProject?.rootPath ?? defaultWorkspaceDir ?? null
            }
            permissionMode={permissionMode}
            onPermissionModeChange={onPermissionModeChange}
            workMode={workMode}
            onWorkModeChange={onWorkModeChange}
            goalContinuationEnabled={goalContinuationEnabled}
            onGoalContinuationEnabledChange={onGoalContinuationEnabledChange}
            providers={providers}
            modelMetadata={modelMetadata}
            selectedProviderId={selectedProviderId}
            selectedModelId={selectedModelId}
            onSelectModel={onSelectModel}
            routePicker={routePicker}
            orchestratorPicker={orchestratorPicker}
            reasoningEffort={reasoningEffort}
            onReasoningEffortChange={onReasoningEffortChange}
            reasoningSliderEffect={reasoningSliderEffect}
            reducedMotion={reducedMotion}
            onOpenProviderSettings={onOpenProviderSettings}
            onOpenUsage={onOpenUsage}
            subagentProfiles={subagentProfiles}
            onOpenSubagentsSettings={onOpenSubagentsSettings}
            slashCommands={slashCommands}
            onExecuteSlashAction={onExecuteSlashAction}
            onOpenCommandsSettings={onOpenCommandsSettings}
            plugins={plugins}
            onAskAi={onAskAi}
            />
        </div>
        <p className="huaxin-new-session-signature huaxin-signature pointer-events-none select-none text-center">
          {slogan}
        </p>
      </div>
    </div>
  );
};
