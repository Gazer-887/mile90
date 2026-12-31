interface TurnPlanPolicy {
  turnId: string;
  goalAfterPlan: boolean;
  approved: boolean;
}

const turnPlans = new WeakMap<object, Map<string, TurnPlanPolicy>>();

export function beginTurnPlan(storage: object, sessionId: string, turnId: string, goalAfterPlan: boolean): void {
  let sessions = turnPlans.get(storage);
  if (!sessions) {
    sessions = new Map();
    turnPlans.set(storage, sessions);
  }
  sessions.set(sessionId, { turnId, goalAfterPlan, approved: false });
}

export function getTurnPlan(storage: object, sessionId: string, turnId: string | null | undefined) {
  const plan = turnPlans.get(storage)?.get(sessionId);
  return plan?.turnId === turnId ? plan : undefined;
}

export function isTurnPlanning(storage: object, sessionId: string, turnId: string | null | undefined): boolean {
  return getTurnPlan(storage, sessionId, turnId)?.approved === false;
}

export function approveTurnPlan(storage: object, sessionId: string, turnId: string): void {
  const plan = getTurnPlan(storage, sessionId, turnId);
  if (plan) plan.approved = true;
}

export function finishTurnPlan(storage: object, sessionId: string, turnId: string): void {
  if (getTurnPlan(storage, sessionId, turnId)) turnPlans.get(storage)?.delete(sessionId);
}
