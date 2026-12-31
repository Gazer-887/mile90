import type { BuiltinCommandActionId, SendMessageInput, SessionDetail } from '@shared/contracts';
import { t, translate } from '@shared/i18n';
import { inlineSlashTokens, isChatSlashCommand } from '@renderer/components/chat/composer-slash';
import { commandListOverview, commandResolve } from './command-host';
import type { requireBridge } from './host-bridge';

export interface ComposerSlashIntent {
  text: string;
  commands: string[];
  forcedSkillSlugs: string[];
  planForTurn: boolean;
  goal: boolean;
  action: BuiltinCommandActionId | null;
}

type ModeControl = 'toggle-plan' | 'clear' | 'pause' | 'resume';

export function readComposerModeControl(intent: ComposerSlashIntent): ModeControl | null {
  if (intent.action || intent.commands.length !== 1) return null;
  const word = intent.text.trim().toLowerCase();
  if (intent.planForTurn && !word) return 'toggle-plan';
  if (!intent.goal) return null;
  if (word === 'clear' || word === translate('zh-CN', 'chat.goalControlClear')) return 'clear';
  if (word === 'pause' || word === translate('zh-CN', 'chat.goalControlPause') || word === 'off') return 'pause';
  if (word === 'resume' || word === translate('zh-CN', 'chat.goalControlResume') || word === 'on') return 'resume';
  return null;
}

export function composerModeIntent(intent: ComposerSlashIntent): SendMessageInput['modeIntent'] {
  const objective = intent.text.trim();
  if (intent.planForTurn) return { mode: 'plan', ...(intent.goal && objective ? { objective } : {}) };
  if (intent.goal && objective) return { mode: 'goal', objective };
  return undefined;
}

export async function applyComposerModeControl(
  bridge: Partial<Pick<ReturnType<typeof requireBridge>, 'setSessionGoal' | 'setWorkMode'>>,
  detail: Pick<SessionDetail, 'session' | 'goal' | 'orchestrator'>,
  control: ModeControl,
): Promise<Pick<SessionDetail, 'session' | 'goal'>> {
  let { session, goal } = detail;
  const { id: sessionId, workMode } = session;
  if (control === 'toggle-plan') {
    if (detail.orchestrator?.enabled && detail.orchestrator.available) {
      throw new Error(t('errors.hookSwitchOrchestratorPhase'));
    }
    if (!bridge.setWorkMode) throw new Error(t('chat.sideSendUnavailable'));
    const next = workMode !== 'plan' ? 'plan' : goal?.status === 'active' && goal.continuation ? 'goal' : 'chat';
    session = await bridge.setWorkMode({ sessionId, mode: next });
    return { session, goal };
  }
  if (!bridge.setSessionGoal || !bridge.setWorkMode) throw new Error(t('chat.sideSendUnavailable'));
  if (control === 'clear') {
    goal = await bridge.setSessionGoal({ sessionId, objective: null });
    if (workMode === 'goal') session = await bridge.setWorkMode({ sessionId, mode: 'chat' });
  } else if (goal && goal.status !== 'done') {
    const resume = control === 'resume';
    goal = await bridge.setSessionGoal({
      sessionId, objective: goal.objective, status: resume ? 'active' : 'paused', continuation: resume,
    });
    if (resume && goal?.status === 'active' && workMode === 'chat') session = await bridge.setWorkMode({ sessionId, mode: 'goal' });
  }
  return { session, goal };
}

export async function readComposerSlashIntent(text: string, workspaceRoot: string | null): Promise<ComposerSlashIntent | null> {
  // 示例中的命令只显示为普通文本。以同长度占位，保留剩余命令的原文偏移。
  const plain = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, (code) => code.replace(/[^\n]/g, ' '));
  if (!/(^|\s)\//u.test(plain)) return null;
  const overview = await commandListOverview(workspaceRoot);
  if (!overview.ok || !overview.data) return null;
  const enabled = new Map(overview.data.commands
    .filter(entry => entry.enabled && entry.shadowedBy === null && isChatSlashCommand(entry))
    .map(entry => [entry.command.toLowerCase(), entry]));
  const tokens = inlineSlashTokens(plain, enabled);
  if (!tokens.length) return null;
  const recognized = tokens.flatMap(token => {
    const entry = enabled.get(token.command);
    return entry ? [{ ...token, entry }] : [];
  });
  if (!recognized.length) return null;
  let cursor = 0;
  const parts: string[] = [];
  for (const token of recognized) {
    parts.push(text.slice(cursor, token.from));
    cursor = token.to;
  }
  parts.push(text.slice(cursor));
  const body = parts.join('').trim();
  let action: BuiltinCommandActionId | null = null;
  let planForTurn = false;
  let goal = false;
  const skills = new Set<string>();
  const commands = new Set<string>();
  const expansions = new Set<string>();
  for (const { command, entry } of recognized) {
    commands.add(command);
    if (entry.executionKind === 'action' && entry.actionId) {
      if (entry.actionId === 'toggle_plan') planForTurn = true;
      else if (entry.actionId === 'set_goal') goal = true;
      else if (action !== null) throw new Error(t('chat.slashOneAction'));
      else action = entry.actionId;
    } else if (entry.executionKind === 'skill' && entry.skillSlug) {
      skills.add(entry.skillSlug);
    } else if (!expansions.has(command)) {
      expansions.add(command);
    }
  }
  if (action && action !== 'open_team' && (planForTurn || goal || skills.size || expansions.size)) {
    throw new Error(t('chat.slashSeparateAction'));
  }
  if (action === 'open_team' && planForTurn) {
    throw new Error(t('chat.slashTeamAfterPlan'));
  }
  const expanded: string[] = [];
  for (const command of expansions) {
    const result = await commandResolve({ text: `/${command} ${body}`.trimEnd(), workspaceRoot });
    if (!result.ok || !result.data?.matched || result.data.kind !== 'prompt') {
      throw new Error(result.message ?? t('chat.slashCheckArguments', { command }));
    }
    expanded.push(result.data.expandedPrompt);
  }
  return {
    text: expanded.length ? expanded.join('\n\n') : body,
    commands: [...commands].map(command => `/${command}`),
    forcedSkillSlugs: [...skills],
    planForTurn,
    goal,
    action,
  };
}
