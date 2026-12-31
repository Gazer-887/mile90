import type {
  ModelOrRouteTarget, OrchestratorHandoff, OrchestratorPhase, OrchestratorSettings, Session,
  SessionOrchestratorState, SetSessionOrchestratorInput, WorkMode,
} from '../../shared/contracts.js';
import { resolveOrchestrationWorkMode } from '../../shared/contracts/routing.js';
import { isLocalLoopbackUrl } from '../provider/config.js';
import { unsupported, validationError } from '../errors.js';
import type { PlanTeamApproval } from './pending-plan-team.js';
import type { ActiveRunState, SessionRuntimeState } from './session-state.js';

const keyFor = (id: string) => `session:orchestrator:${id}`;

interface PendingHandoff {
  turnId: string;
  phase: OrchestratorPhase;
  handoff: OrchestratorHandoff;
  mode: WorkMode;
  planTeamApproval?: PlanTeamApproval | null;
}

interface StoredOrchestration {
  enabled: boolean;
  /** 旧记录与轮次自动写入都缺此标记，继续使用全局默认。 */
  explicitSelection?: true;
  phase: OrchestratorPhase;
  consecutiveExecutorFailures: number;
  handoff: OrchestratorHandoff | null;
  originalMode?: WorkMode;
  pending?: PendingHandoff;
}

export interface OrchestratedTurn {
  phase: OrchestratorPhase;
  target: ModelOrRouteTarget;
  maxFailures: number;
  handoff: OrchestratorHandoff | null;
}

const DEFAULT_STATE: StoredOrchestration = { enabled: true, phase: 'plan', consecutiveExecutorFailures: 0, handoff: null };

function read(state: SessionRuntimeState, id: string): StoredOrchestration {
  return (state.storage.getAppState?.(keyFor(id)) as StoredOrchestration | null | undefined) ?? DEFAULT_STATE;
}

function write(state: SessionRuntimeState, id: string, value: StoredOrchestration): void {
  state.storage.setAppState?.(keyFor(id), value);
}

export function hasOrchestrationTarget(state: SessionRuntimeState, target: ModelOrRouteTarget | null): boolean {
  if (!target) return false;
  const members = 'routeGroupId' in target ? state.modelRouter.getGroup(target.routeGroupId)?.members ?? [] : [target];
  return members.some(({ providerId, modelId }) => {
    const provider = state.storage.getProviderConfig(providerId);
    return provider?.defaultModelId === modelId || provider?.models?.includes(modelId) === true;
  });
}

function isOrchestrationAvailable(state: SessionRuntimeState, settings: OrchestratorSettings): boolean {
  return Boolean(state.storage.setAppState && state.storage.getAppState &&
    hasOrchestrationTarget(state, settings.planner) && hasOrchestrationTarget(state, settings.executor));
}

export function getSessionOrchestration(
  state: SessionRuntimeState, session: Session, settings = state.readSettings().orchestrator,
): SessionOrchestratorState | null {
  if (session.kind !== 'main') return null;
  const { enabled, explicitSelection, phase, handoff, consecutiveExecutorFailures } = read(state, session.id);
  if (!explicitSelection && !settings.enabled) return null;
  return { enabled, phase, handoff, consecutiveExecutorFailures, available: isOrchestrationAvailable(state, settings) };
}

/** 槽位是否真的可发：模型属于供应商清单，且已有密钥或为本机回环端点（与输入台判定一致）。 */
async function hasUsableTarget(
  state: SessionRuntimeState, target: ModelOrRouteTarget | null,
): Promise<boolean> {
  if (!target) return false;
  const members = 'routeGroupId' in target ? state.modelRouter.getGroup(target.routeGroupId)?.members ?? [] : [target];
  for (const member of members) {
    const provider = state.storage.getProviderConfig(member.providerId);
    if (!provider || (provider.defaultModelId !== member.modelId && provider.models?.includes(member.modelId) !== true)) continue;
    if (isLocalLoopbackUrl(provider.baseUrl) || await state.credentialPort.hasKey(member.providerId)) return true;
  }
  return false;
}

export async function resolveOrchestratedTurn(
  state: SessionRuntimeState, session: Session,
): Promise<OrchestratedTurn | null> {
  const { orchestrator } = state.readSettings();
  const view = getSessionOrchestration(state, session, orchestrator);
  if (!view?.enabled || !view.available) return null;
  const target = view.phase === 'plan' ? orchestrator.planner : orchestrator.executor;
  if (!target || !await hasUsableTarget(state, orchestrator.planner) ||
      !await hasUsableTarget(state, orchestrator.executor)) return null;
  return { phase: view.phase, target, maxFailures: orchestrator.maxConsecutiveExecutorFailures, handoff: view.handoff };
}

/** 轮次租约或会话写事务内同步实际的计划锁。 */
function synchronizeMode(state: SessionRuntimeState, session: Session, active: boolean, stored: StoredOrchestration): Session {
  const originalMode = active ? stored.originalMode ?? session.workMode : undefined;
  let mode = active
    ? resolveOrchestrationWorkMode(stored.phase, session.workMode)
    : stored.originalMode ?? session.workMode;
  if (!active && stored.originalMode === 'goal') {
    const goal = state.storage.getSessionGoal(session.id);
    if (!goal || goal.status === 'paused') mode = 'chat';
  }
  if (stored.pending || originalMode !== stored.originalMode) {
    write(state, session.id, { ...stored, originalMode, pending: undefined });
  }
  return mode === session.workMode ? session : state.storage.setWorkMode(session.id, mode);
}

export function beginOrchestrationInTx(state: SessionRuntimeState, session: Session, run: OrchestratedTurn | null): Session {
  return synchronizeMode(state, session, run !== null, read(state, session.id));
}

export function initializeSessionOrchestrationInTx(
  state: SessionRuntimeState, session: Session, enabled: boolean, phase: OrchestratorPhase = 'plan',
): Session {
  if (!state.storage.setAppState || !state.storage.getAppState) throw unsupported('会话双模型编排');
  if (enabled && !isOrchestrationAvailable(state, state.readSettings().orchestrator)) {
    throw validationError('请先为规划与执行配置可用模型');
  }
  const stored: StoredOrchestration = { ...DEFAULT_STATE, enabled, phase, explicitSelection: true };
  if (enabled) stored.originalMode = session.workMode;
  write(state, session.id, stored);
  return synchronizeMode(state, session, enabled, stored);
}

export function updateSessionOrchestrationInTx(
  state: SessionRuntimeState, session: Session, input: Omit<SetSessionOrchestratorInput, 'sessionId'>,
): Session {
  if (!state.storage.setAppState || !state.storage.getAppState) throw unsupported('会话双模型编排');
  if (session.kind !== 'main') throw validationError('双模型编排仅可用于主会话');
  const { orchestrator } = state.readSettings();
  const current = read(state, session.id);
  const enabled = input.enabled ?? current.enabled;
  const explicitSelection = input.enabled !== undefined ? true : current.explicitSelection;
  const active = enabled && Boolean(explicitSelection || orchestrator.enabled);
  const available = active && isOrchestrationAvailable(state, orchestrator);
  if ((input.enabled === true || input.phase !== undefined) && !available) {
    throw validationError('请先为规划与执行配置可用模型，并选择编排器');
  }
  const wasActive = current.enabled && Boolean(current.explicitSelection || orchestrator.enabled);
  const resetPhase = input.enabled === false || (input.enabled === true && !wasActive);
  const next: StoredOrchestration = {
    ...current, enabled, explicitSelection, phase: input.phase ?? (resetPhase ? 'plan' : current.phase),
    pending: undefined, consecutiveExecutorFailures: 0,
    ...(resetPhase || input.phase !== undefined ? { handoff: null } : {}),
  };
  write(state, session.id, next);
  return synchronizeMode(state, session, available, next);
}

export function pendingOrchestration(state: SessionRuntimeState, id: string, run: ActiveRunState): PendingHandoff | null {
  if (!run.orchestration) return null;
  const pending = read(state, id).pending;
  return pending?.turnId === run.turnId ? pending : null;
}

export function requestOrchestrationHandoff(
  state: SessionRuntimeState, sessionId: string, turnId: string, phase: OrchestratorPhase,
  handoff: OrchestratorHandoff, mode: WorkMode, planTeamApproval?: PlanTeamApproval | null,
): boolean {
  const run = state.activeRuns.get(sessionId);
  if (!run?.orchestration || run.turnId !== turnId) return false;
  if (run.orchestration.phase === phase) throw validationError('当前编排阶段无法交接到该阶段');
  run.controller.signal.throwIfAborted();
  state.storage.withSessionLease(sessionId, run.leaseToken, () => {
    const current = read(state, sessionId);
    if (!current.pending) write(state, sessionId, { ...current, pending: { phase, handoff, mode, turnId, planTeamApproval } });
  });
  return true;
}

export function recordExecutorOutcomeInTx(state: SessionRuntimeState, sessionId: string, turnId: string, tool: string, failed: boolean): void {
  const run = state.activeRuns.get(sessionId);
  if (run?.turnId !== turnId || run.orchestration?.phase !== 'execute') return;
  const current = read(state, sessionId);
  if (current.pending) return;
  const count = failed ? current.consecutiveExecutorFailures + 1 : 0;
  if (count === current.consecutiveExecutorFailures) return;
  write(state, sessionId, {
    ...current, consecutiveExecutorFailures: count,
    ...(count >= run.orchestration.maxFailures ? { pending: {
      phase: 'plan', mode: 'plan', turnId,
      handoff: { summary: `执行阶段工具连续失败 ${count} 次，最后失败工具为 ${tool}。`, reason: '连续工具失败，交回规划复核' },
    } } : {}),
  });
}

export function finishOrchestrationInTx(state: SessionRuntimeState, session: Session, run: ActiveRunState): PendingHandoff | null {
  const pending = pendingOrchestration(state, session.id, run);
  if (!pending) return null;
  const current = read(state, session.id);
  const view = getSessionOrchestration(state, session);
  if (!view?.enabled || !view.available) {
    synchronizeMode(state, session, false, current);
    return null;
  }
  state.storage.setWorkMode(session.id, pending.mode);
  write(state, session.id, { ...current, phase: pending.phase, handoff: pending.handoff, pending: undefined, consecutiveExecutorFailures: 0 });
  return pending;
}

export function buildOrchestrationHandoffText(phase: OrchestratorPhase, handoff: OrchestratorHandoff): string {
  const instruction = phase === 'execute'
    ? '执行用户已批准的计划。按计划连续完成相关步骤，遇到需要重新决策的情况调用 handoff_to_planner。'
    : '根据执行交接内容和实际证据进行只读复核。需要继续施工时，先提交新计划等待用户批准。';
  return `[编排交接]\n${instruction}\n${JSON.stringify(handoff)}`;
}
