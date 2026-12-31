export interface PendingEditorReveal {
  nonce: number;
  sessionId: string | null;
  path: string;
  line: number;
  endLine?: number;
  column: number;
  createdAt: number;
}

const REVEAL_TTL_MS = 15_000;
export const EDITOR_REVEAL_EVENT = 'jsll:editor-reveal-line';

let nextRevealNonce = 1;
const pending = new Map<string | null, PendingEditorReveal>();
const sourceId = Math.random().toString(36).slice(2);
let channel: BroadcastChannel | null = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('jsll:editor-reveal')
  : null;

function closeRevealChannel(): void {
  const current = channel;
  channel = null;
  if (!current) return;
  current.onmessage = null;
  try { current.close(); } catch { /* 已关闭的通道重复 close 忽略 */ }
}

function publishLocal(entry: PendingEditorReveal): void {
  for (const [owner, previous] of pending) {
    if (Date.now() - previous.createdAt > REVEAL_TTL_MS) pending.delete(owner);
  }
  pending.set(entry.sessionId, entry);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(EDITOR_REVEAL_EVENT, { detail: { ...entry } }));
  }
}

if (channel) {
  channel.onmessage = ({ data }) => {
    if (!data || typeof data.sourceId !== 'string' || data.sourceId === sourceId) return;
    const { nonce, sessionId, path, line, endLine, column, createdAt } = data;
    if (typeof sessionId !== 'string' || !sessionId.trim() || typeof path !== 'string' || !path ||
        ![nonce, line, column, endLine, createdAt].every(n => Number.isSafeInteger(n) && n >= 1) ||
        endLine < line || createdAt > Date.now() || Date.now() - createdAt > REVEAL_TTL_MS) return;
    const previous = pending.get(sessionId);
    if (previous && previous.createdAt > createdAt) return;
    publishLocal({ nonce, sessionId, path, line, endLine, column, createdAt });
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', closeRevealChannel, { once: true });
  }
  import.meta.hot?.dispose(() => closeRevealChannel());
}

export function normalizeRevealPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
}

export function revealPathsMatch(aRaw: string, bRaw: string): boolean {
  const a = normalizeRevealPath(aRaw);
  const b = normalizeRevealPath(bRaw);
  if (!a || !b) return false;
  return a === b || b.endsWith(`/${a}`) || a.endsWith(`/${b}`);
}

export function setPendingEditorReveal(input: {
  sessionId?: string | null;
  path: string;
  line: number;
  column?: number;
  endLine?: number;
}): PendingEditorReveal {
  const line = Math.max(1, Math.floor(input.line));
  const endLine = typeof input.endLine === 'number' && Number.isFinite(input.endLine)
    ? Math.max(line, Math.floor(input.endLine))
    : line;
  const entry: PendingEditorReveal = {
    nonce: nextRevealNonce++,
    sessionId: input.sessionId ?? null,
    path: input.path,
    line,
    endLine,
    column:
      typeof input.column === 'number' && Number.isFinite(input.column) && input.column >= 1
        ? Math.floor(input.column)
        : 1,
    createdAt: Date.now(),
  };
  publishLocal(entry);
  if (entry.sessionId && channel) {
    try { channel.postMessage({ sourceId, ...entry }); } catch { /* 通道关闭时本地定位仍然有效 */ }
  }
  return entry;
}

export function peekPendingEditorReveal(
  sessionId: string | null | undefined,
  filePath: string | null | undefined,
): PendingEditorReveal | null {
  const key = sessionId ?? null;
  let pendingReveal = pending.get(key);
  if (!pendingReveal && key !== null) pendingReveal = pending.get(null);
  if (!pendingReveal || !filePath) return null;
  if (Date.now() - pendingReveal.createdAt > REVEAL_TTL_MS) {
    if (pending.get(pendingReveal.sessionId) === pendingReveal) pending.delete(pendingReveal.sessionId);
    return null;
  }
  if (!revealPathsMatch(pendingReveal.path, filePath)) {
    return null;
  }
  return pendingReveal;
}

export function consumePendingEditorReveal(
  sessionId: string | null | undefined,
  filePath: string | null | undefined,
  expectedNonce?: number,
): PendingEditorReveal | null {
  const hit = peekPendingEditorReveal(sessionId, filePath);
  if (!hit) return null;
  if (typeof expectedNonce === 'number' && hit.nonce !== expectedNonce) {
    return null;
  }
  pending.delete(hit.sessionId);
  return hit;
}

export function clearPendingEditorReveal(): void {
  pending.clear();
}

export function subscribePendingEditorReveal(
  listener: (entry: PendingEditorReveal) => void,
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<Partial<PendingEditorReveal>>).detail;
    if (!detail || typeof detail.path !== 'string' || typeof detail.line !== 'number') return;
    const line = Math.max(1, Math.floor(detail.line));
    listener({
      nonce: typeof detail.nonce === 'number' ? detail.nonce : 0,
      sessionId: detail.sessionId ?? null,
      path: detail.path,
      line,
      endLine: typeof detail.endLine === 'number' && Number.isFinite(detail.endLine)
        ? Math.max(line, Math.floor(detail.endLine))
        : line,
      column: typeof detail.column === 'number' && detail.column >= 1 ? Math.floor(detail.column) : 1,
      createdAt: detail.createdAt ?? Date.now(),
    });
  };
  window.addEventListener(EDITOR_REVEAL_EVENT, handler);
  return () => window.removeEventListener(EDITOR_REVEAL_EVENT, handler);
}
