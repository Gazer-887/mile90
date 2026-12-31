export type DesktopSessionAction =
  | { kind: 'new-session' }
  | { kind: 'open-session'; sessionId: string };

export function isDesktopSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !/[^A-Za-z0-9_-]/.test(value);
}

export function parseDesktopSessionAction(value: unknown): DesktopSessionAction | null {
  if (!value || typeof value !== 'object' || !('kind' in value)) return null;
  if (value.kind === 'new-session') return { kind: 'new-session' };
  if (value.kind === 'open-session' && 'sessionId' in value && isDesktopSessionId(value.sessionId)) {
    return { kind: 'open-session', sessionId: value.sessionId };
  }
  return null;
}
