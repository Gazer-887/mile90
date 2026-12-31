import type {
  ApprovalAuditRecord,
  FileChange,
  Message,
  SessionGoal,
  TodoItem,
  WorkMode,
} from '@shared/contracts';
import { resolveComposerModeDashboardState } from './composer-model';

/**
 * 输入台双轨状态条的纯逻辑。
 *
 * 为什么把判断抽出来：上栏要在「轻聊全空严格 0px」与「四种降级口径」
 * （目标 / 计划 / 运行中 / 有资产）之间切换，还要在 `490px` 窄分屏退让。
 * 这些都只跟输入有关，抽成纯函数后可在 node 环境直接断言，不必上真窗。
 */

/** 目标轮次兜底：与核心 `DEFAULT_GOAL_MAX_ROUNDS` 同值（20），界面不再自说 10 轮。 */
export const COMPOSER_GOAL_FALLBACK_MAX_ROUNDS = 20;

export interface TwinRailCounts {
  todosDone: number;
  todosTotal: number;
  changeFiles: number;
  changeAdded: number | null;
  changeRemoved: number | null;
  artifactCount: number;
  attachmentCount: number;
  skillCount: number;
  assetCount: number;
  teamMembers: number;
  subagentRuns: number;
  pendingApprovals: number;
}

export type TwinRailLeftKind = 'goal' | 'plan' | 'status';

export interface TwinRailModel {
  /** 是否浮出上栏：任一项存在才显示，纯轻聊严格 0px。 */
  visible: boolean;
  left: {
    kind: TwinRailLeftKind;
    /** 左轨主词（Goal/Plan 为模式名，status 为运行态）。 */
    label: 'goal' | 'plan' | 'running' | 'waitingApproval' | 'changes' | 'team' | 'subagents' | 'idle' | 'failed' | 'stopped' | 'completed';
    rounds: number;
    maxRounds: number;
    /** 0..1；无目标/计划时 null（不画进度条）。 */
    progress: number | null;
    paused: boolean;
  };
  right: {
    todos: boolean;
    /** 0 文件变更但有资产时右轨改称「资料」。 */
    assets: boolean;
    assetsAreFiles: boolean;
    team: boolean;
    background: boolean;
  };
  counts: TwinRailCounts;
}

export function collectUsedSkillSlugs(messages: readonly Message[]): string[] {
  const slugs = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'tool' || message.toolName !== 'activate_skill') continue;
    try {
      const data = JSON.parse(message.content) as { skillSlug?: unknown } | null;
      if (typeof data?.skillSlug === 'string' && data.skillSlug) slugs.add(data.skillSlug);
    } catch {
      // 工具返回纯文本时没有可登记的技能。
    }
  }
  return [...slugs];
}

export function summarizeTwinRailCounts(input: {
  todos: readonly TodoItem[];
  fileChanges: readonly FileChange[];
  messages: readonly Message[];
  usedSkills: readonly string[];
  teamMembers: number;
  subagentRuns: number;
  pendingApprovals: number;
}): TwinRailCounts {
  const todosTotal = input.todos.length;
  const todosDone = input.todos.filter((item) => item.status === 'completed').length;
  const knownLines = input.fileChanges.every(
    (change) => change.addedLines !== null && change.removedLines !== null,
  );
  const artifactCount = input.fileChanges.filter((change) => change.path.toLowerCase().endsWith('.html')).length;
  const attachmentKeys = new Set<string>();
  for (const message of input.messages) {
    for (const attachment of message.attachments ?? []) {
      attachmentKeys.add(`${attachment.path}|${attachment.sha256 ?? ''}`);
    }
  }
  return {
    todosDone,
    todosTotal,
    changeFiles: input.fileChanges.length,
    changeAdded: knownLines
      ? input.fileChanges.reduce((sum, change) => sum + (change.addedLines ?? 0), 0)
      : null,
    changeRemoved: knownLines
      ? input.fileChanges.reduce((sum, change) => sum + (change.removedLines ?? 0), 0)
      : null,
    artifactCount,
    attachmentCount: attachmentKeys.size,
    skillCount: input.usedSkills.length,
    assetCount: artifactCount + attachmentKeys.size + input.usedSkills.length,
    teamMembers: input.teamMembers,
    subagentRuns: input.subagentRuns,
    pendingApprovals: input.pendingApprovals,
  };
}

/**
 * 解析上栏模型。
 *
 * 优先显示当前工作模式，再显示运行、变更或协作状态。
 * 全空返回 `visible: false`，调用方据此给出 `height: 0; margin: 0; border: 0` 的零占位。
 */
export function buildTwinRailModel(input: {
  workMode?: WorkMode;
  goal?: SessionGoal | null;
  goalContinuationEnabled?: boolean;
  isRunning?: boolean;
  sessionStatus?: 'idle' | 'running' | 'waitingApproval' | 'stopped' | 'failed' | 'completed';
  counts: TwinRailCounts;
  backgroundCount?: number;
  fileChangeCount: number;
  approvalAuditCount?: number;
  turnCount?: number;
}): TwinRailModel {
  const { counts } = input;
  const goal = input.goal ?? null;
  const mode = resolveComposerModeDashboardState(input);
  const goalActive = mode === 'goal-active' || mode === 'goal-paused';
  const planActive = mode === 'plan';
  const running = input.isRunning === true ||
    input.sessionStatus === 'running' ||
    input.sessionStatus === 'waitingApproval';
  const hasAssets = counts.assetCount > 0;
  const hasTeam = counts.teamMembers > 0;
  const hasSubagents = counts.subagentRuns > 0;

  const background = (input.backgroundCount ?? 0) > 0;
  const visible = background ||
    goalActive || planActive || running || counts.changeFiles > 0 || hasAssets ||
    hasTeam || hasSubagents || counts.pendingApprovals > 0 || counts.todosTotal > 0 ||
    (input.approvalAuditCount ?? 0) > 0 || input.sessionStatus === 'failed' || input.sessionStatus === 'stopped';
  if (!visible) {
    return {
      visible: false,
      left: { kind: 'status', label: 'running', rounds: 0, maxRounds: COMPOSER_GOAL_FALLBACK_MAX_ROUNDS, progress: null, paused: false },
      right: { todos: false, assets: false, assetsAreFiles: false, team: false, background },
      counts,
    };
  }

  const maxRounds = goal?.maxRounds ?? COMPOSER_GOAL_FALLBACK_MAX_ROUNDS;
  const rounds = goal?.rounds ?? 0;
  let left: TwinRailModel['left'];
  if (goalActive) {
    left = {
      kind: 'goal',
      label: 'goal',
      rounds,
      maxRounds,
      progress: maxRounds > 0 ? Math.min(1, Math.max(0, rounds / maxRounds)) : null,
      paused: goal?.status === 'paused',
    };
  } else if (planActive) {
    left = {
      kind: 'plan',
      label: 'plan',
      rounds,
      maxRounds,
      progress: goal ? (maxRounds > 0 ? Math.min(1, Math.max(0, rounds / maxRounds)) : null) : null,
      paused: false,
    };
  } else {
    const label = input.sessionStatus === 'waitingApproval'
      ? 'waitingApproval'
      : running
        ? 'running'
        : input.sessionStatus === 'failed' || input.sessionStatus === 'stopped'
          ? input.sessionStatus
          : hasTeam
          ? 'team'
          : hasSubagents
            ? 'subagents'
            : counts.changeFiles > 0
              ? 'changes'
              : input.sessionStatus === 'completed' ? 'completed' : 'idle';
    left = {
      kind: 'status',
      label,
      rounds: input.turnCount ?? 0,
      maxRounds,
      progress: null,
      paused: false,
    };
  }

  return {
    visible: true,
    left,
    right: {
      todos: counts.todosTotal > 0,
      assets: counts.changeFiles === 0 && hasAssets,
      assetsAreFiles: counts.changeFiles > 0,
      background,
      team: hasTeam || hasSubagents || counts.pendingApprovals > 0,
    },
    counts,
  };
}

/** 右轨可见项数量：用于「首项左侧不得出现孤立竖线」的断言与渲染。 */
export function visibleTwinRailRightKeys(model: TwinRailModel): Array<'todos' | 'assets' | 'team' | 'background'> {
  const keys: Array<'todos' | 'assets' | 'team' | 'background'> = [];
  if (model.right.todos) keys.push('todos');
  // 有文件变更或有产物/附件/技能，都落在同一个「变更与资料」浮层里。
  if (model.right.assets || model.right.assetsAreFiles) keys.push('assets');
  if (model.right.team) keys.push('team');
  if (model.right.background) keys.push('background');
  return keys;
}

/**
 * 排队条是否点亮「立即发送」：
 * 运行中仅输入未闭合 `/` 且斜杠菜单正打开时不点亮（避免把命令当成追问）。
 */
export function shouldEnableQueueSend(input: {
  text: string;
  isRunning: boolean;
  slashMenuOpen: boolean;
}): boolean {
  if (!input.isRunning) return false;
  if (input.text.trim().length === 0) return false;
  if (input.slashMenuOpen) {
    const trimmed = input.text.trimStart();
    if (/^\/[^\s]*$/.test(trimmed)) return false;
  }
  return true;
}

/** 队列条摘要：长文本与换行压成一行；纯附件给明确占位。 */
export function summarizeQueuedText(text: string, fallback: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 0 ? flat : fallback;
}

/** 最近授权记录去重：同工具名只留最新一条，避免列表被同一前缀刷满。 */
export function dedupeAuditsByTool(audits: readonly ApprovalAuditRecord[], limit = 4): ApprovalAuditRecord[] {
  const seen = new Set<string>();
  const out: ApprovalAuditRecord[] = [];
  for (const audit of audits) {
    const key = audit.toolName.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(audit);
    if (out.length >= limit) break;
  }
  return out;
}
