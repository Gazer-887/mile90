import { classifyBackgroundTaskTone } from '@renderer/utils/attention-state';
import type { ScopedBackgroundTaskDetail, ScopedBackgroundTaskSummary } from '@shared/contracts';
import { useTemporaryCopy } from '@renderer/components/chat/use-temporary-copy';
import React, { useMemo } from 'react';
import { Bot, Check, Circle, FileDiff, Lightbulb, Loader2, Paperclip, RefreshCw, StickyNote, Target, Terminal, Users } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
import { toolDisplayName } from '@renderer/utils/tool-display-name';
import { Button } from '@renderer/components/ui/Button';
import type {
  ApprovalAuditRecord,
  FileChange,
  Message,
  SessionGoal,
  TodoItem,
  Turn,
  SubagentRunRecord,
  WorkMode,
} from '@shared/contracts';
import { isApprovalDeniedTurn } from './TimelineList';
import { resolveCapsuleVisualState, summarizeLiveSubagentRuns } from './WorkspacePanel';
import { StatusCapsuleSections } from './StatusCapsuleSections';
import { TwinRailPopover } from './TwinRailPopover';
import {
  buildTwinRailModel,
  summarizeTwinRailCounts,
  visibleTwinRailRightKeys,
} from './composer-twin-rail';

/**
 * 输入台上栏：左右双轨状态条。
 *
 * 只取上下两栏，**中段输入台本体 100% 保留原一体化圆角单壳**（不拆双框）。
 * 左轨主任务 / 状态锚点 ↔ 中间弹性留白 ↔ 右轨副轨指标组，底部一整条发丝线。
 *
 * 纯轻聊全空时整条 `data-empty="1"`，CSS 侧给出 `height: 0; margin: 0; border: 0`，严格 0px。
 */
export interface ComposerTwinRailProps {
  workMode?: WorkMode;
  goal?: SessionGoal | null;
  goalContinuationEnabled?: boolean;
  isRunning?: boolean;
  turnCount?: number;
  latestTurn?: Turn | null;
  railSubagentRuns?: readonly SubagentRunRecord[];
  sessionStatus?: 'idle' | 'running' | 'waitingApproval' | 'stopped' | 'failed' | 'completed';
  todos?: readonly TodoItem[];
  onPinTodo?: (todo: TodoItem) => void;
  isTodoPinned?: (todo: TodoItem) => boolean;
  isTodoPinning?: (todo: TodoItem) => boolean;
  fileChanges?: readonly FileChange[];
  messages?: readonly Message[];
  usedSkills?: readonly string[];
  approvalAudits?: readonly ApprovalAuditRecord[];
  teamMembers?: number;
  subagentRuns?: number;
  pendingApprovals?: number;
  backgroundTasks?: readonly ScopedBackgroundTaskSummary[];
  onLoadBackgroundTaskTail?: (taskId: string) => Promise<ScopedBackgroundTaskDetail>;
  modelName?: string | null;
  workspaceRoot?: string | null;
  /** 右轨「团队」浮层的真实内容由外层注入（团队卡 / 子代理区）。 */
  teamPanel?: React.ReactNode;
  teamFooter?: React.ReactNode;
  /** 底栏动作：Goal 暂停/继续、结束目标；Plan 取消串联、退出规划。 */
  onToggleGoalActive?: (next: boolean) => void;
  onClearGoal?: () => void;
  onExitPlan?: () => void;
  planExitDisabled?: boolean;
  hasPendingPlanApproval?: boolean;
  onOpenFileDiff?: (change: FileChange) => void;
  onOpenAttachment?: (path: string, sha256: string | null) => void;
  /** 打开任一条文件/产物/附件前先关浮层（防 z-index 遮挡）。 */
  onBeforeOpenItem?: () => void;
  /** 单卡互斥宿主：外层统一托管 openKey。 */
  controller: {
    isOpen: (key: string) => boolean;
    onOpenChange: (key: string) => (open: boolean) => void;
  };
  onCopyWorkspaceRoot?: (root: string) => Promise<boolean>;
}

const EMPTY_TODOS: readonly TodoItem[] = [];
const EMPTY_CHANGES: readonly FileChange[] = [];
const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_SKILLS: readonly string[] = [];
const EMPTY_AUDITS: readonly ApprovalAuditRecord[] = [];

export const ComposerTwinRail: React.FC<ComposerTwinRailProps> = ({
  workMode = 'chat',
  goal = null,
  goalContinuationEnabled = false,
  isRunning = false,
  sessionStatus,
  turnCount,
  latestTurn,
  railSubagentRuns,
  todos = EMPTY_TODOS,
  onPinTodo,
  isTodoPinned,
  isTodoPinning,
  fileChanges = EMPTY_CHANGES,
  messages = EMPTY_MESSAGES,
  usedSkills = EMPTY_SKILLS,
  approvalAudits = EMPTY_AUDITS,
  teamMembers = 0,
  subagentRuns = 0,
  pendingApprovals = 0,
  backgroundTasks, onLoadBackgroundTaskTail,
  modelName = null,
  workspaceRoot = null,
  teamPanel = null,
  teamFooter = null,
  onToggleGoalActive,
  onClearGoal,
  onExitPlan,
  planExitDisabled = false,
  hasPendingPlanApproval = false,
  onOpenFileDiff,
  onOpenAttachment,
  onBeforeOpenItem,
  controller,
  onCopyWorkspaceRoot,
}) => {
  const { t } = useI18n();
  const [copyState, copy] = useTemporaryCopy();
  const [showAllAudits, setShowAllAudits] = React.useState(false);
  const counts = useMemo(
    () => summarizeTwinRailCounts({
      todos,
      fileChanges,
      messages,
      usedSkills,
      teamMembers,
      subagentRuns,
      pendingApprovals,
    }),
    [todos, fileChanges, messages, usedSkills, teamMembers, subagentRuns, pendingApprovals],
  );

  const model = useMemo(
    () => buildTwinRailModel({
      workMode,
      goal,
      goalContinuationEnabled,
      isRunning,
      sessionStatus,
      counts,
      backgroundCount: backgroundTasks?.length,
      fileChangeCount: fileChanges.length,
      approvalAuditCount: approvalAudits.length,
      turnCount,
    }),
    [workMode, goal, goalContinuationEnabled, isRunning, sessionStatus, counts, backgroundTasks?.length, fileChanges.length, approvalAudits.length, turnCount],
  );

  const denied = latestTurn?.status === 'failed' && isApprovalDeniedTurn(latestTurn);
  const subagents = summarizeLiveSubagentRuns(railSubagentRuns ?? [], latestTurn);
  const subagentSummary = subagents.runningCount && subagents.failedCount
    ? t('team.subagentRunningFailed', { running: subagents.runningCount, failed: subagents.failedCount })
    : subagents.runningCount ? t('team.subagentRunning', { count: subagents.runningCount })
      : subagents.failedCount ? t('team.subagentFailed', { count: subagents.failedCount }) : null;
  const statusTone = resolveCapsuleVisualState({
    sessionStatus: sessionStatus ?? (isRunning ? 'running' : 'idle'),
    isDeniedStatus: denied,
    pendingCount: pendingApprovals,
    runningSubagentCount: subagents.runningCount,
    failedSubagentCount: subagents.failedCount,
  });
  const rightKeys = visibleTwinRailRightKeys(model);
  const running = backgroundTasks?.filter(task => task.status === 'running').length ?? 0;
  const backgroundTone = running ? 'running' : backgroundTasks?.some(task => classifyBackgroundTaskTone(task) === 'failed')
    ? 'failed' : backgroundTasks?.some(task => task.status === 'exited') ? 'settled' : 'killed';
  const inProgress = todos.filter((item) => item.status === 'in_progress').length;

  if (!model.visible) {
    return <div className="composer-twin-rail" data-empty="1" aria-hidden="true" />;
  }

  const isPlan = model.left.kind === 'plan';
  const isGoal = model.left.kind === 'goal';
  const showTurn = isPlan || model.left.label === 'running' || model.left.label === 'waitingApproval';
  const rounds = isPlan ? turnCount ?? model.left.rounds : model.left.rounds;
  const roundLabel = isGoal
    ? t('chat.twinRailRound', { round: model.left.rounds, max: model.left.maxRounds })
    : showTurn && rounds > 0 ? t('chat.twinRailTurn', { count: rounds }) : '';
  const statusLabels = {
    idle: 'chat.twinRailStatus',
    completed: 'chat.twinRailStatus',
    stopped: 'chat.twinRailStopped',
    failed: 'chat.twinRailFailed',
  } as const;
  const leftLabel = isGoal
    ? t('chat.twinRailGoal')
    : isPlan
      ? (hasPendingPlanApproval ? t('chat.modeDashboardPlanAwaitingApproval') : t('chat.twinRailPlan'))
      : denied
        ? t('team.approvalDenied')
        : model.left.label === 'waitingApproval'
        ? t('team.waitingApproval')
        : model.left.label === 'changes'
          ? t('chat.twinRailChanges')
          : model.left.label === 'team'
            ? t('chat.twinRailTeam')
            : model.left.label === 'subagents'
              ? t('chat.twinRailSubagents')
              : model.left.label in statusLabels
                ? t(statusLabels[model.left.label as keyof typeof statusLabels])
                : t('chat.twinRailRunning');

  const progress = model.left.progress ?? (isPlan ? Number(hasPendingPlanApproval) : null);
  const leftTrigger = (
    <button
      type="button"
      data-testid="composer-mode-dashboard"
      data-mode={isPlan ? 'plan' : isGoal ? 'goal' : 'status'}
      data-goal-status={isGoal ? (goal?.status ?? 'active') : undefined}
      data-twin-rail-left="true"
      data-twin-rail-status={statusTone}
      className={[
        'composer-twin-rail-item composer-twin-rail-main',
        isPlan ? 'composer-twin-rail-tone-pine' : isGoal ? 'composer-twin-rail-tone-amber' : '',
      ].join(' ')}
      aria-label={[leftLabel, roundLabel, !isGoal && !isPlan ? subagentSummary : null].filter(Boolean).join(' · ')}
    >
      {isPlan ? (
        <Lightbulb className="composer-twin-rail-ico" aria-hidden="true" />
      ) : isGoal ? (
        <Target className="composer-twin-rail-ico" aria-hidden="true" />
      ) : (
        <span className="composer-twin-rail-dot" aria-hidden="true" />
      )}
      <span className="composer-twin-rail-lbl">{leftLabel}</span>
      {roundLabel ? (
        <span className="composer-twin-rail-val">{roundLabel}</span>
      ) : null}
      {progress !== null ? (
        <span className="composer-twin-rail-progress" aria-hidden="true">
          <span
            className="composer-twin-rail-progress-fill"
            style={{ transform: `scaleX(${progress})` }}
          />
        </span>
      ) : null}
      {model.left.paused ? (
        <span className="composer-twin-rail-paused" aria-hidden="true" />
      ) : null}
    </button>
  );

  const goalBody = isGoal && goal ? (
    <div className="space-y-2">
      <div className="max-h-[96px] overflow-y-auto thin-scrollbar rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[length:var(--fs-xs)] leading-5 text-[var(--text-primary)] whitespace-pre-wrap break-words">
        {goal.objective}
      </div>
      <div className="flex items-center gap-2">
        <span className="composer-twin-rail-progress composer-twin-rail-progress-wide composer-twin-rail-tone-amber" aria-hidden="true">
          <span
            className="composer-twin-rail-progress-fill"
            style={{ transform: `scaleX(${model.left.progress ?? 0})` }}
          />
        </span>
        <span className="shrink-0 tabular-nums text-[var(--text-muted)]">{roundLabel}</span>
      </div>
      {goal.blockedReason ? (
        <div role="status" className="text-[length:var(--fs-xs)] text-[var(--status-warning)] break-words">
          {goal.blockedReason}
        </div>
      ) : null}
    </div>
  ) : isPlan ? (
    <div className="space-y-2">
      <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
        {t('chat.modeDashboardPlanReadOnly')}
      </p>
      {goal?.objective ? (
        <div className="rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[length:var(--fs-xs)] text-[var(--text-primary)] break-words">
          <span className="text-[var(--ink-amber)]">{t('chat.modeDashboardPlanToGoal')}</span>
          <span className="ml-1">{goal.objective}</span>
        </div>
      ) : null}
    </div>
  ) : (
    <p className="m-0 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">{leftLabel}</p>
  );

  const leftFooter = isGoal ? (
    <>
      {onToggleGoalActive ? (
        <Button
          size="sm"
          variant={model.left.paused ? 'primary' : 'secondary'}
          onClick={() => onToggleGoalActive(model.left.paused)}
        >
          {model.left.paused ? t('chat.modeDashboardResumeGoal') : t('chat.modeDashboardPauseGoal')}
        </Button>
      ) : null}
      {onClearGoal ? (
        <Button size="sm" variant="ghost" leftIcon={<Check className="icon-12" aria-hidden="true" />} onClick={onClearGoal}>
          {t('chat.modeDashboardEndGoal')}
        </Button>
      ) : null}
    </>
  ) : isPlan ? (
    <>
      {onClearGoal && goal?.objective ? (
        <Button size="sm" variant="ghost" onClick={onClearGoal}>
          {t('chat.modeDashboardCancelQueuedGoal')}
        </Button>
      ) : null}
      {onExitPlan && !planExitDisabled ? (
        <Button
          size="sm"
          variant="secondary"
          data-testid="composer-mode-dashboard-exit"
          onClick={onExitPlan}
        >
          {t('chat.composerExitPlan')}
        </Button>
      ) : null}
    </>
  ) : null;

  const audits = showAllAudits ? approvalAudits : approvalAudits.slice(0, 4);
  const decisions = {
    approved: 'team.approvalApproved', denied: 'team.approvalDenied', pending: 'team.approvalPending',
    timedOut: 'team.approvalTimedOut', aborted: 'team.approvalCancelled',
  } as const;

  return (
    <div className="composer-twin-rail" data-empty="0" data-twin-rail="true">
      {/* 左轨：主任务 / 会话状态锚点 */}
      <TwinRailPopover
        open={controller.isOpen('left')}
        onOpenChange={controller.onOpenChange('left')}
        ariaLabel={leftLabel}
        align="start"
        testId="twin-rail-popover-left"
        trigger={leftTrigger}
        header={(
          <>
            <span className="shrink-0 whitespace-nowrap font-medium">{leftLabel}</span>
            <span className="min-w-0 truncate whitespace-nowrap tabular-nums text-[var(--text-muted)]" title={modelName ?? undefined}>
              {[roundLabel, modelName].filter(Boolean).join(' · ')}
            </span>
          </>
        )}
        footer={leftFooter}
      >
        <div className="space-y-2.5">
          {goalBody}
          {subagentSummary ? <p className="m-0 text-[var(--text-secondary)]">{subagentSummary}</p> : null}
          {workspaceRoot ? (
            <div className="flex items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--bg-subtle)] px-2 py-1.5 text-[var(--text-secondary)]">
              <span className="min-w-0 flex-1 select-text truncate font-[family-name:var(--font-mono)]" title={workspaceRoot}>
                {workspaceRoot}
              </span>
              {onCopyWorkspaceRoot ? (
                <button
                  type="button"
                  data-twin-rail-copy="true"
                  aria-label={t('chat.twinRailCopyWorkspace')}
                  title={copyState === 'copied' ? t('chat.composerCopied') : t('chat.twinRailCopyWorkspace')}
                  onClick={() => void copy(() => onCopyWorkspaceRoot(workspaceRoot))}
                  className="shrink-0 bg-transparent border-0 p-0 text-[length:var(--fs-count)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {copyState === 'failed' ? (
                    <span role="status" className="text-[var(--status-danger)]">{t('chat.composerCopyFailed')}</span>
                  ) : copyState === 'copied' ? t('chat.composerCopied') : t('chat.twinRailCopy')}
                </button>
              ) : null}
            </div>
          ) : null}
          {audits.length > 0 ? (
            <div className="space-y-1">
              <div className="text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)]">
                {t('team.auditCount', { count: approvalAudits.length })}
              </div>
              <ul className="m-0 p-0 list-none space-y-1">
                {audits.map((audit) => {
                  const tool = toolDisplayName(audit.toolName);
                  const includesTool = [tool, audit.toolName].some((name) => name &&
                    audit.summary.trimStart().toLowerCase().startsWith(name.toLowerCase()));
                  const summary = includesTool ? audit.summary : [tool, audit.summary].filter(Boolean).join(' · ');
                  return (
                  <li
                    key={audit.id}
                    className="flex items-center justify-between gap-2 text-[length:var(--fs-count)] text-[var(--text-secondary)]"
                  >
                    <span className="min-w-0 truncate" title={summary}>{summary}</span>
                    <span
                      className={[
                        'shrink-0',
                        audit.decision === 'denied' || audit.decision === 'timedOut' || audit.decision === 'aborted'
                          ? 'text-[var(--status-danger)]'
                          : 'text-[var(--text-muted)]',
                      ].join(' ')}
                    >
                      {audit.decision in decisions ? t(decisions[audit.decision as keyof typeof decisions]) : audit.decision}
                    </span>
                  </li>
                  );
                })}
              </ul>
              {approvalAudits.length > 4 ? (
                <Button size="sm" variant="ghost" aria-expanded={showAllAudits} onClick={() => setShowAllAudits(!showAllAudits)}>
                  {showAllAudits ? t('team.collapse') : t('team.showAllItems', { count: approvalAudits.length })}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </TwinRailPopover>

      <span className="composer-twin-rail-spacer" aria-hidden="true" />

      {/* 右轨：待办 | 变更与资料 | 团队 | 后台任务。相邻可见项之间才有竖线。 */}
      <div className="composer-twin-rail-right">
        {rightKeys.includes('todos') ? (
          <TwinRailPopover
            open={controller.isOpen('todos')}
            onOpenChange={controller.onOpenChange('todos')}
            ariaLabel={t('chat.twinRailTodosLabel', { done: counts.todosDone, total: counts.todosTotal })}
            align="end"
            testId="twin-rail-popover-todos"
            trigger={(
              <button
                type="button"
                data-twin-rail-item="todos"
                className="composer-twin-rail-item"
                aria-label={t('chat.twinRailTodosLabel', { done: counts.todosDone, total: counts.todosTotal })}
              >
                <Check className="composer-twin-rail-ico" aria-hidden="true" />
                <span className="composer-twin-rail-lbl">{t('chat.twinRailTodos')}</span>
                <span className="composer-twin-rail-val">
                  {counts.todosDone}/{counts.todosTotal}
                </span>
              </button>
            )}
            header={(
              <>
                <span className="shrink-0 whitespace-nowrap font-medium">
                  {t('chat.twinRailTodosLabel', { done: counts.todosDone, total: counts.todosTotal })}
                </span>
                <span className="shrink-0 whitespace-nowrap text-[var(--text-muted)]">
                  {counts.todosDone === counts.todosTotal
                    ? t('chat.twinRailTodosAllDone')
                    : t('chat.twinRailTodosInProgress', {
                      count: inProgress,
                    })}
                </span>
              </>
            )}
            footer={(
              <span className="mr-auto text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {t('chat.twinRailTodosFootnote')}
              </span>
            )}
          >
            <div className="composer-todo-meter" role="progressbar" aria-label={t('chat.twinRailTodos')}
              aria-valuemin={0} aria-valuemax={counts.todosTotal} aria-valuenow={counts.todosDone}>
              <span className="composer-todo-meter-fill" data-in-progress="true"
                style={{ transform: `scaleX(${(counts.todosDone + inProgress) / counts.todosTotal})` }} />
              <span className="composer-todo-meter-fill"
                style={{ transform: `scaleX(${counts.todosDone / counts.todosTotal})` }} />
            </div>
            <ul className="m-0 p-0 list-none space-y-1">
              {todos.map((todo) => (
                <li key={todo.id} className={`group flex items-start gap-1.5 rounded-[var(--radius-tag)] px-1 ${todo.status === 'in_progress' ? 'bg-[var(--bg-subtle)]' : ''}`}>
                  <span className="mt-0.5 shrink-0">
                    {todo.status === 'completed' ? (
                      <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />
                    ) : todo.status === 'in_progress' ? (
                      <Loader2 className="icon-12 text-[var(--status-readonly)]" aria-hidden="true" />
                    ) : (
                      <Circle className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />
                    )}
                  </span>
                  <span
                    className={[
                      'min-w-0 flex-1 break-words',
                      todo.status === 'completed'
                        ? 'text-[var(--text-muted)] line-through'
                        : todo.status === 'in_progress'
                          ? 'font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)]',
                    ].join(' ')}
                  >
                    {todo.content}
                  </span>
                  {onPinTodo ? (
                    <button type="button" className="composer-todo-note"
                      aria-label={t(isTodoPinned?.(todo) ? 'chat.todoNoteSaved' : 'chat.todoPinNote')}
                      title={t(isTodoPinned?.(todo) ? 'chat.todoNoteSaved' : 'chat.todoPinNote')}
                      data-saved={isTodoPinned?.(todo) || undefined}
                      disabled={isTodoPinned?.(todo) || isTodoPinning?.(todo)}
                      onClick={() => onPinTodo(todo)}>
                      {isTodoPinned?.(todo) ? <Check className="icon-14" aria-hidden="true" /> : <StickyNote className="icon-14" aria-hidden="true" />}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </TwinRailPopover>
        ) : null}

        {rightKeys.includes('assets') ? (
          <TwinRailPopover
            open={controller.isOpen('assets')}
            onOpenChange={controller.onOpenChange('assets')}
            ariaLabel={t('chat.twinRailAssetsTitle')}
            align="end"
            testId="twin-rail-popover-assets"
            trigger={(
              <button
                type="button"
                data-twin-rail-item="assets"
                className="composer-twin-rail-item"
                aria-label={t('chat.twinRailAssetsTitle')}
              >
                {model.right.assetsAreFiles ? (
                  <FileDiff className="composer-twin-rail-ico" aria-hidden="true" />
                ) : (
                  <Paperclip className="composer-twin-rail-ico" aria-hidden="true" />
                )}
                <span className="composer-twin-rail-lbl">
                  {model.right.assetsAreFiles ? t('chat.twinRailChanges') : t('chat.twinRailAssets')}
                </span>
                {model.right.assetsAreFiles ? (
                  <span className="composer-twin-rail-x">
                    <span className="text-[var(--diff-add)]">
                      {counts.changeAdded === null ? '+—' : `+${counts.changeAdded}`}
                    </span>
                    <span className="text-[var(--diff-del)]">
                      {counts.changeRemoved === null ? '-—' : `-${counts.changeRemoved}`}
                    </span>
                  </span>
                ) : (
                  <span className="composer-twin-rail-val">{counts.assetCount}</span>
                )}
              </button>
            )}
            header={(
              <>
                <span className="shrink-0 whitespace-nowrap font-medium">{t('chat.twinRailAssetsTitle')}</span>
                <span className="shrink-0 whitespace-nowrap tabular-nums text-[var(--text-muted)]">
                  {model.right.assetsAreFiles
                    ? t('chat.twinRailAssetsFiles', {
                      files: counts.changeFiles,
                      added: counts.changeAdded ?? 0,
                      removed: counts.changeRemoved ?? 0,
                    })
                    : t('chat.twinRailAssetsCount', { count: counts.assetCount })}
                </span>
              </>
            )}
          >
            <StatusCapsuleSections
              fileChanges={fileChanges}
              messages={messages}
              usedSkills={usedSkills}
              onOpenFileDiff={(change) => onOpenFileDiff?.(change)}
              onOpenAttachment={onOpenAttachment}
              onBeforeOpenItem={onBeforeOpenItem}
            />
          </TwinRailPopover>
        ) : null}

        {rightKeys.includes('team') ? (
          <TwinRailPopover
            open={controller.isOpen('team')}
            onOpenChange={controller.onOpenChange('team')}
            ariaLabel={t('chat.twinRailTeamTitle')}
            align="end"
            testId="twin-rail-popover-team"
            trigger={(
              <button
                type="button"
                data-twin-rail-item="team"
                className="composer-twin-rail-item"
                aria-label={[t('chat.twinRailTeamTitle'), subagentSummary, counts.pendingApprovals ? t('chat.twinRailPending', { count: counts.pendingApprovals }) : null].filter(Boolean).join(' · ')}
              >
                {counts.teamMembers > 0 ? (
                  <Users className="composer-twin-rail-ico" aria-hidden="true" />
                ) : (
                  <Bot className="composer-twin-rail-ico" aria-hidden="true" />
                )}
                <span className="composer-twin-rail-lbl">
                  {counts.teamMembers > 0 ? t('chat.twinRailTeam') : t('chat.twinRailSubagents')}
                </span>
                {counts.teamMembers > 0 || counts.subagentRuns > 0 ? (
                  <span className="composer-twin-rail-val">{counts.teamMembers || counts.subagentRuns}</span>
                ) : null}
                {counts.pendingApprovals > 0 ? (
                  <span className="composer-twin-rail-badge" data-twin-rail-pending="true">
                    {t('chat.twinRailPending', { count: counts.pendingApprovals })}
                  </span>
                ) : null}
              </button>
            )}
            header={(
              <>
                <span className="shrink-0 whitespace-nowrap font-medium">
                  {counts.teamMembers > 0
                    ? t('chat.twinRailTeamMembers', { count: counts.teamMembers })
                    : t('chat.twinRailSubagentsCount', { count: counts.subagentRuns })}
                </span>
                <span className="shrink-0 whitespace-nowrap text-[var(--text-muted)]">
                  {counts.pendingApprovals > 0
                    ? t('chat.twinRailPending', { count: counts.pendingApprovals })
                    : t('chat.twinRailNoPending')}
                </span>
              </>
            )}
            footer={teamFooter}
          >
            {teamPanel}
          </TwinRailPopover>
        ) : null}

        {rightKeys.includes('background') ? (
          <TwinRailPopover
            open={controller.isOpen('background')}
            onOpenChange={controller.onOpenChange('background')}
            ariaLabel={t('chat.backgroundTasks')}
            header={t('chat.backgroundTasks')}
            testId="twin-rail-popover-background"
            trigger={(
              <button type="button" data-twin-rail-item="background" data-tone={backgroundTone}
                className="composer-twin-rail-item" style={{ color: taskColors[backgroundTone] }}>
                {running ? <Loader2 className="composer-twin-rail-ico animate-spin" aria-hidden="true" />
                  : <Terminal className="composer-twin-rail-ico" aria-hidden="true" />}
                {t('chat.backgroundTasks')} {running || backgroundTasks?.length}
              </button>
            )}
          >
            {backgroundTasks?.map(task => (
              <BackgroundRow key={task.taskId} task={task} load={onLoadBackgroundTaskTail} />
            ))}
          </TwinRailPopover>
        ) : null}
      </div>
    </div>
  );
};

const taskColors = {
  running: 'var(--status-readonly)', failed: 'var(--status-danger)',
  settled: 'var(--status-success)', killed: 'var(--text-muted)',
};

function BackgroundRow({ task, load }: {
  task: ScopedBackgroundTaskSummary;
  load: ComposerTwinRailProps['onLoadBackgroundTaskTail'];
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [tail, setTail] = React.useState<ScopedBackgroundTaskDetail | null | 'error'>(null);
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    if (task.endedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task.endedAt]);
  const tone = classifyBackgroundTaskTone(task);
  const elapsed = (task.endedAt ? Date.parse(task.endedAt) : now) - Date.parse(task.startedAt);
  const status = {
    running: t('chat.backgroundRunning'), failed: t('chat.backgroundFailed'),
    settled: t('chat.backgroundSettled'), killed: t('chat.backgroundKilled'),
  };
  const seq = React.useRef(0);
  const refresh = () => {
    if (!load) return;
    const request = ++seq.current;
    setTail(null);
    void load(task.taskId).then(result => {
      if (request === seq.current) setTail(result);
    }).catch(() => { if (request === seq.current) setTail('error'); });
  };
  return (
    <div className="min-w-0 py-1">
      <button
        type="button"
        disabled={!load}
        aria-expanded={open}
        className="w-full rounded-[var(--radius-control)] border-0 bg-transparent px-2 py-1.5 text-left transition-colors duration-[var(--duration-micro)] hover:bg-[var(--bg-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] cursor-pointer disabled:cursor-default disabled:hover:bg-transparent"
        onClick={() => { if (!open) refresh(); setOpen(!open); }}
      >
        <span className="block truncate font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] text-[var(--text-primary)]" title={task.command}>{task.command}</span>
        <span className="mt-0.5 flex items-center gap-2 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          <span className="min-w-0 flex-1 truncate">{task.sourceKind === 'session'
            ? t('chat.backgroundSelf') : task.sourceLabel || t('chat.backgroundAgent')}</span>
          <span className="rounded-[var(--radius-tag)] border border-current px-1.5 py-0.5 leading-none" style={{ color: taskColors[tone] }}>{status[tone]}</span>
          <span className="tabular-nums">{t('chat.backgroundDuration', { seconds: Math.max(0, Math.floor(elapsed / 1000)) })}</span>
        </span>
      </button>
      {open ? (
        <div className="mt-1.5 rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-2">
          {!tail ? (
            <div className="text-[length:var(--fs-count)] text-[var(--text-muted)]">{t('chat.backgroundLoading')}</div>
          ) : tail === 'error' ? (
            <div className="text-[length:var(--fs-count)] text-[var(--status-danger)]">{t('chat.backgroundError')}</div>
          ) : (
            <div className="max-h-48 space-y-2 overflow-auto thin-scrollbar">
              {tail.stdoutTail.trim().length > 0 || tail.stderrTail.trim().length === 0 ? (
                <div className="space-y-0.5">
                  <div className="text-[length:var(--fs-count)] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                    stdout{tail.stdoutTruncated ? ' · …' : ''}
                  </div>
                  <pre className="m-0 whitespace-pre-wrap break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--text-primary)]">
                    {tail.stdoutTail || '—'}
                  </pre>
                </div>
              ) : null}
              {tail.stderrTail.trim().length > 0 ? (
                <div className="space-y-0.5">
                  <div className="text-[length:var(--fs-count)] font-medium uppercase tracking-wide text-[var(--status-danger)]">
                    stderr{tail.stderrTruncated ? ' · …' : ''}
                  </div>
                  <pre className="m-0 whitespace-pre-wrap break-all font-[family-name:var(--font-mono)] text-[length:var(--fs-count)] text-[var(--status-danger)]">
                    {tail.stderrTail}
                  </pre>
                </div>
              ) : null}
            </div>
          )}
          <div className="mt-2 flex justify-end border-t border-[var(--border-hairline)] pt-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<RefreshCw className="icon-12" aria-hidden="true" />}
              onClick={refresh}
            >
              {t('chat.backgroundRefresh')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
