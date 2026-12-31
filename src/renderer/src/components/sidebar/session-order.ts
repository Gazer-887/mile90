import type { Session } from '@shared/contracts';

export function sessionContainer(session: Pick<Session, 'pinnedAt' | 'sectionId' | 'projectId'>): string {
  if (session.pinnedAt !== null) return 'pinned';
  if (session.sectionId !== null) return `section:${session.sectionId}`;
  return session.projectId ? `project:${session.projectId}` : 'unassigned';
}

export function orderSessions<T extends { id: string }>(sessions: readonly T[], order?: readonly string[]): T[] {
  if (!order) return [...sessions];
  const byId = new Map(sessions.map(session => [session.id, session]));
  const saved: T[] = [];
  for (const id of order) {
    const session = byId.get(id);
    if (!session) continue;
    saved.push(session);
    byId.delete(id);
  }
  return [...byId.values(), ...saved];
}

export function moveSession(
  order: readonly string[],
  id: string,
  targetId: string,
  side: 'before' | 'after',
): string[] | null {
  if (id === targetId || !order.includes(id) || !order.includes(targetId)) return null;
  const next = order.filter(item => item !== id);
  const insertAt = next.indexOf(targetId) + (side === 'after' ? 1 : 0);
  next.splice(insertAt, 0, id);
  return next.every((item, index) => item === order[index]) ? null : next;
}

export type SessionCanvasDrop = 'left' | 'right' | 'tab' | 'replace' | 'window';

export function sessionCanvasDrop(relativeX: number, canvasWidth: number): Exclude<SessionCanvasDrop, 'window'> {
  if (relativeX >= 0.35 && relativeX <= 0.65) return 'tab';
  if (canvasWidth < 726) return 'replace';
  return relativeX < 0.35 ? 'left' : 'right';
}
