import type { ScopedBackgroundTaskDetail, ScopedBackgroundTaskSummary } from '@shared/contracts';
import React, { useState } from 'react';
import { Check, Circle, Loader2, Target } from 'lucide-react';
import { useI18n } from '@renderer/i18n';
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
import { COMPOSER_GOAL_FALLBACK_MAX_ROUNDS } from './composer-twin-rail';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { useToast } from '@renderer/components/ui/Toast';
import type { SaveScratchpadNoteInput, ScratchpadNote, Session } from '@shared/contracts';
import { ComposerTwinRail } from './ComposerTwinRail';

export interface ComposerWorkBarProps {
  goal: SessionGoal | null;
  todos: TodoItem[];
  /** 计划/目标模式下展开；对话模式默认折叠为一行摘要。 */
  expanded: boolean;
  onToggleExpanded: () => void;
  onClearGoal?: () => void;
  /**
   * 切换自动续行。不传时不渲染续行控件（无目标或调用方未接线）。
   * 续行会持续消耗模型调用，因此默认关闭、必须由用户显式开启。
   */
  onToggleContinuation?: (next: boolean) => void;
}

const GOAL_STATUS_LABEL = {
  active: 'chat.workbarActive',
  paused: 'chat.workbarPaused',
  done: 'chat.workbarDone',
} as const;

const TODO_STATUS_LABEL = {
  pending: 'chat.workbarPending',
  in_progress: 'chat.workbarActive',
  completed: 'chat.workbarDone',
} as const;

function TodoIcon({ status }: { status: TodoItem['status'] }) {
  if (status === 'completed') {
    return <Check className="icon-12 text-[var(--status-success)]" aria-hidden="true" />;
  }
  if (status === 'in_progress') {
    return <Loader2 className="icon-12 text-[var(--status-readonly)]" aria-hidden="true" />;
  }
  return <Circle className="icon-12 text-[var(--text-muted)]" aria-hidden="true" />;
}

/**
 * 输入框正上方的目标与待办（Design.md §100「进行中或暂停的目标与相关待办放在输入框正上方」）。
 * 目标与待办都来自核心存储（模型 todo_write 写入 / 用户设置目标），
 * 界面不根据正文猜状态。没有目标也没有待办时整块不占位。
 */
export const ComposerWorkBar: React.FC<ComposerWorkBarProps> = ({
  goal,
  todos,
  expanded,
  onToggleExpanded,
  onClearGoal,
  onToggleContinuation,
}) => {
  const { t } = useI18n();
  if (!goal && todos.length === 0) return null;

  const completed = todos.filter((t) => t.status === 'completed').length;
  const current = todos.find((t) => t.status === 'in_progress') ?? null;
  const summaryParts: string[] = [];
  if (goal) {
    summaryParts.push(t('chat.workbarGoal', { goal: goal.objective }));
    // 续行开着才显示轮次：没开续行时报「第几轮」会让用户误以为在自动跑。
    if (goal.continuation) {
      summaryParts.push(t('chat.workbarRound', { round: goal.rounds ?? 0, max: goal.maxRounds ?? COMPOSER_GOAL_FALLBACK_MAX_ROUNDS }));
    }
  }
  if (todos.length > 0) {
    summaryParts.push(t('chat.workbarTodos', { completed, total: todos.length }));
  }
  if (current) {
    summaryParts.push(t('chat.workbarCurrent', { item: current.content }));
  }

  return (
    <section
      aria-label={t('chat.workbarLabel')}
      className="rounded-[var(--radius-panel)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]"
    >
      <button
        type="button"
        onClick={onToggleExpanded}
        aria-expanded={expanded}
        className="w-full flex items-start gap-2 px-2.5 py-1.5 text-left bg-transparent border-0 cursor-pointer rounded-[var(--radius-panel)] hover:bg-[var(--bg-hover)] transition-[background-color] duration-[var(--duration-micro)]"
      >
        <Target className="icon-14 shrink-0 mt-0.5 text-[var(--text-muted)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)] break-words">
          {summaryParts.join(' · ')}
        </span>
        <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
          {t(expanded ? 'chat.workbarCollapse' : 'chat.workbarExpand')}
        </span>
      </button>

      {expanded ? (
        <div className="px-2.5 pb-2 space-y-1.5">
          {goal ? (
            <div className="flex items-start gap-2">
              <span className="shrink-0 text-[length:var(--fs-count)] px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)] text-[var(--text-muted)]">
                {t(GOAL_STATUS_LABEL[goal.status])}
              </span>
              <span className="min-w-0 flex-1 text-[length:var(--fs-xs)] text-[var(--text-primary)] break-words">
                {goal.objective}
              </span>
              {onClearGoal ? (
                <button
                  type="button"
                  onClick={onClearGoal}
                  className="shrink-0 bg-transparent border-0 p-0 text-[length:var(--fs-count)] text-[var(--text-muted)] underline underline-offset-2 cursor-pointer hover:text-[var(--text-primary)]"
                >
                  {t('chat.workbarClear')}
                </button>
              ) : null}
            </div>
          ) : null}

          {goal && onToggleContinuation ? (
            <div className="flex items-start gap-2 pl-0.5">
              <label className="flex min-w-0 flex-1 items-center gap-2 cursor-pointer text-[length:var(--fs-count)] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={goal.continuation === true}
                  onChange={(e) => onToggleContinuation(e.target.checked)}
                  className="shrink-0 cursor-pointer accent-[var(--text-primary)]"
                />
                <span className="min-w-0">
                  {t('chat.workbarContinuation', { max: goal.maxRounds ?? COMPOSER_GOAL_FALLBACK_MAX_ROUNDS })}
                </span>
              </label>
              {goal.continuation ? (
                <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  {t('chat.workbarRound', { round: goal.rounds ?? 0, max: goal.maxRounds ?? COMPOSER_GOAL_FALLBACK_MAX_ROUNDS })}
                </span>
              ) : null}
            </div>
          ) : null}

          {goal?.blockedReason ? (
            <div
              role="status"
              className="text-[length:var(--fs-count)] text-[var(--status-warning)] break-words"
            >
              {goal.blockedReason}
            </div>
          ) : null}

          {todos.length > 0 ? (
            <ul className="m-0 p-0 list-none space-y-1">
              {todos.map((todo) => (
                <li key={todo.id} className="flex items-start gap-2">
                  <span className="shrink-0 mt-0.5">
                    <TodoIcon status={todo.status} />
                  </span>
                  <span
                    className={[
                      'min-w-0 flex-1 text-[length:var(--fs-xs)] break-words',
                      todo.status === 'completed'
                        ? 'text-[var(--text-muted)] line-through'
                        : todo.status === 'in_progress'
                          ? 'text-[var(--text-primary)] font-medium'
                          : 'text-[var(--text-secondary)]',
                    ].join(' ')}
                  >
                    {todo.content}
                  </span>
                  <span className="shrink-0 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                    {t(TODO_STATUS_LABEL[todo.status])}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
};

export interface TodoScratchpad {
  source: Pick<Session, 'id' | 'title' | 'projectId'>;
  create?: (input: SaveScratchpadNoteInput) => Promise<ScratchpadNote | null>;
  open?: () => void;
}

export interface ComposerModeDashboardProps {
  todoScratchpad?: TodoScratchpad;
  workMode?: WorkMode;
  goal?: SessionGoal | null;
  goalContinuationEnabled?: boolean;
  todos?: readonly TodoItem[];
  isRunning?: boolean;
  hasPendingPlanApproval?: boolean;
  planExitDisabled?: boolean;
  onExitPlan?: () => void;
  onToggleGoalActive?: (next: boolean) => void;
  onClearGoal?: () => void;
  /** 上栏右轨「变更与资料」浮层所需的真实数据（不传则不显示该项）。 */
  fileChanges?: readonly FileChange[];
  messages?: readonly Message[];
  usedSkills?: readonly string[];
  approvalAudits?: readonly ApprovalAuditRecord[];
  /** 右轨「团队 / 子代理」计数与浮层内容。 */
  teamMembers?: number;
  subagentRuns?: number;
  pendingApprovals?: number;
  backgroundTasks?: readonly ScopedBackgroundTaskSummary[];
  onLoadBackgroundTaskTail?: (taskId: string) => Promise<ScopedBackgroundTaskDetail>;
  teamPanel?: React.ReactNode;
  teamFooter?: React.ReactNode;
  modelName?: string | null;
  workspaceRoot?: string | null;
  turnCount?: number;
  latestTurn?: Turn | null;
  railSubagentRuns?: readonly SubagentRunRecord[];
  sessionStatus?: 'idle' | 'running' | 'waitingApproval' | 'stopped' | 'failed' | 'completed';
  onOpenFileDiff?: (change: FileChange) => void;
  onOpenAttachment?: (path: string, sha256: string | null) => void;
  onCopyWorkspaceRoot?: (root: string) => Promise<boolean>;
  /** 单卡互斥宿主由输入台托管，仪表盘与右轨共用同一份。 */
  popoverController?: {
    isOpen: (key: string) => boolean;
    onOpenChange: (key: string) => (open: boolean) => void;
  };
}

const EMPTY_FILE_CHANGES: readonly FileChange[] = [];
const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_SKILLS: readonly string[] = [];
const EMPTY_AUDITS: readonly ApprovalAuditRecord[] = [];

/**
 * 输入台上栏（左右双轨状态条）。
 *
 * 保留旧导出名与旧 props：顶栏旧大胶囊退休后，Plan / Goal 持续态、待办、
 * 变更与资料、团队与子代理**全部**收进这一条上栏，普通 / Plan / Goal 三模式
 * 待办一律固定在输入框正上方右轨首位（不再有「只有非计划态才显示」的分裂）。
 */
export const ComposerModeDashboard: React.FC<ComposerModeDashboardProps> = ({
  todoScratchpad,
  workMode = 'chat',
  goal = null,
  goalContinuationEnabled = false,
  todos = [],
  isRunning = false,
  hasPendingPlanApproval = false,
  planExitDisabled = false,
  onExitPlan,
  onToggleGoalActive,
  onClearGoal,
  fileChanges = EMPTY_FILE_CHANGES,
  messages = EMPTY_MESSAGES,
  usedSkills = EMPTY_SKILLS,
  approvalAudits = EMPTY_AUDITS,
  teamMembers = 0,
  subagentRuns = 0,
  pendingApprovals = 0,
  backgroundTasks, onLoadBackgroundTaskTail,
  teamPanel = null,
  teamFooter = null,
  modelName = null,
  workspaceRoot = null,
  sessionStatus,
  turnCount,
  latestTurn,
  railSubagentRuns,
  onOpenFileDiff,
  onOpenAttachment,
  onCopyWorkspaceRoot,
  popoverController,
}) => {
  const { t } = useI18n();
  const toast = useToast();
  const pending = React.useRef(new Set<string>());
  const posted = React.useRef(new Set<string>());
  const [posting, setPosting] = React.useState<ReadonlySet<string>>(() => new Set());
  const saveNote = todoScratchpad?.create ?? getBridgeOrNull()?.saveScratchpadNote;
  const noteKey = (todo: TodoItem) => JSON.stringify([todoScratchpad?.source.id, todo.id, todo.content]);
  const pinTodo = todoScratchpad && saveNote ? async (todo: TodoItem) => {
    const key = noteKey(todo);
    if (pending.current.has(key) || posted.current.has(key)) return;
    pending.current.add(key);
    setPosting(current => new Set(current).add(key));
    const { source, open } = todoScratchpad;
    try {
      const sourceTitle = source.title.trim().slice(0, 100) || t('workbench.sessionUntitled');
      const note = await saveNote({
        content: [todo.content, t('chat.todoNoteSource', { title: sourceTitle })].join('\n\n'),
        color: 'butter',
        sessionId: source.id,
        projectId: source.projectId,
      });
      if (!note) throw new Error(t('chat.todoNoteFailed'));
      posted.current.add(key);
      toast?.show({
        tone: 'success',
        message: t('chat.todoNoteSaved'),
        placement: 'top',
        action: open ? { label: t('workbench.harnessViewScratchpad'), onSelect: open } : undefined,
      });
    } catch {
      toast?.show({ tone: 'error', message: t('chat.todoNoteFailed') });
    } finally {
      pending.current.delete(key);
      setPosting(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  } : undefined;
  const fallbackController = useLocalRailController();
  const controller = popoverController ?? fallbackController;
  return (
    <ComposerTwinRail
      workMode={workMode}
      goal={goal}
      goalContinuationEnabled={goalContinuationEnabled}
      isRunning={isRunning}
      sessionStatus={sessionStatus}
        turnCount={turnCount}
        latestTurn={latestTurn}
        railSubagentRuns={railSubagentRuns}
      todos={todos}
      onPinTodo={pinTodo}
      isTodoPinned={todo => posted.current.has(noteKey(todo))}
      isTodoPinning={todo => posting.has(noteKey(todo))}
      fileChanges={fileChanges}
      messages={messages}
      usedSkills={usedSkills}
      approvalAudits={approvalAudits}
      teamMembers={teamMembers}
      subagentRuns={subagentRuns}
      pendingApprovals={pendingApprovals}
      backgroundTasks={backgroundTasks}
      onLoadBackgroundTaskTail={onLoadBackgroundTaskTail}
      modelName={modelName}
      workspaceRoot={workspaceRoot}
      teamPanel={teamPanel}
      teamFooter={teamFooter}
      onToggleGoalActive={onToggleGoalActive}
      onClearGoal={onClearGoal}
      onExitPlan={onExitPlan}
      planExitDisabled={planExitDisabled}
      hasPendingPlanApproval={hasPendingPlanApproval}
      onOpenFileDiff={onOpenFileDiff}
      onOpenAttachment={onOpenAttachment}
      onBeforeOpenItem={() => controller.onOpenChange('assets')(false)}
      controller={controller}
      onCopyWorkspaceRoot={onCopyWorkspaceRoot}
    />
  );
};

/** 未由输入台托管时的本地互斥控制器（独立挂载/单测/证据页使用）。 */
function useLocalRailController() {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return React.useMemo(() => ({
    isOpen: (key: string) => openKey === key,
    onOpenChange: (key: string) => (open: boolean) => setOpenKey(open ? key : null),
  }), [openKey]);
}
