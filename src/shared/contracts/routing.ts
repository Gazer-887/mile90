import type { WorkMode } from './session.js';

export interface ModelRouteMember {
  providerId: string;
  modelId: string;
  reasoningEffort?: string | null;
}

export interface ModelRouteGroup {
  id: string;
  name: string;
  members: ModelRouteMember[];
  strategy: 'priority-fallback';
  cooldownSec: number;
}

export type ModelRouteHealthState = 'ready' | 'cooling' | 'half_open' | 'probing';

export interface ModelRouteMemberStatus extends ModelRouteMember {
  state?: ModelRouteHealthState;
  consecutiveFailures?: number;
  lastFailureReason?: string | null;
  probingSince?: number | null;
  cooldownUntil: number | null;
}

export interface ModelSwitch {
  from: ModelRouteMember;
  to: ModelRouteMember;
  reason: string;
  mode: 'retry' | 'resume';
}

export type ModelOrRouteTarget = ModelRouteMember | { routeGroupId: string };
export type OrchestratorPhase = 'plan' | 'execute';

export function resolveOrchestrationWorkMode(phase: OrchestratorPhase, mode: WorkMode): WorkMode {
  if (phase === 'plan') return 'plan';
  return mode === 'plan' ? 'chat' : mode;
}

export interface OrchestratorSettings {
  /** 仅作为历史隐式会话的默认值。 */
  enabled: boolean;
  planner: ModelOrRouteTarget | null;
  executor: ModelOrRouteTarget | null;
  maxConsecutiveExecutorFailures: number;
}

export interface OrchestratorHandoff {
  summary: string;
  reason: string;
  blockedDetails?: string;
  plan?: string;
  planFile?: string;
}

export interface SessionOrchestratorState {
  enabled: boolean;
  available: boolean;
  phase: OrchestratorPhase;
  consecutiveExecutorFailures: number;
  handoff: OrchestratorHandoff | null;
}

export interface SetSessionOrchestratorInput {
  sessionId: string;
  enabled?: boolean;
  phase?: OrchestratorPhase;
}
