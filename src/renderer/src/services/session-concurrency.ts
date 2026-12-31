import { useEffect, useState } from 'react';
import type { Session } from '@shared/contracts';
import type { WorkbenchLayoutSnapshot } from '@shared/workbench-window';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { getWindowInfo, initWorkbenchLayout } from '@renderer/services/workbench-layout-client';

const EMPTY_SESSIONS: readonly Session[] = [];

/** Windows 路径按大小写不敏感、统一分隔符并去掉尾部斜线；不跟随链接。 */
export function sessionWorkspaceKey(root: string | null | undefined, windows = true): string | null {
  const trimmed = root?.trim() ?? '';
  if (!trimmed) return null;
  const normalized = trimmed.split(String.fromCharCode(92)).join('/').replace(/\/{2,}/gu, '/').replace(/\/+$/u, '');
  if (!normalized) return windows ? '/' : null;
  return windows ? normalized.toLowerCase() : normalized;
}

export function sharedSessionWorkspace(input: {
  session: Pick<Session, 'id' | 'workspaceRoot'> | null;
  detachedSessionIds: readonly string[];
  peerSessions: readonly Pick<Session, 'id' | 'title' | 'workspaceRoot'>[];
  windows?: boolean;
}): Pick<Session, 'id' | 'title' | 'workspaceRoot'> | null {
  const windows = input.windows ?? true;
  const key = sessionWorkspaceKey(input.session?.workspaceRoot, windows);
  if (!input.session || !key) return null;
  return input.peerSessions.find(peer => input.detachedSessionIds.includes(peer.id) &&
    peer.id !== input.session!.id && sessionWorkspaceKey(peer.workspaceRoot, windows) === key) ?? null;
}

export function useSessionConcurrencyNotice(session: Session | null, layout: WorkbenchLayoutSnapshot | null, peers: readonly Session[] = EMPTY_SESSIONS) {
  const [peerSessions, setPeerSessions] = useState<readonly Session[]>(peers);
  void initWorkbenchLayout();
  const info = getWindowInfo();
  const detachedIds = Object.keys(layout?.conversationWindows ?? {});
  const detachedSessionIds = (info?.role === 'detached' && layout?.mainSessionId
    ? [layout.mainSessionId, ...detachedIds.filter(id => id !== session?.id)]
    : detachedIds);
  const signature = detachedSessionIds.join('\n');
  useEffect(() => {
    setPeerSessions(peers);
  }, [peers]);
  useEffect(() => {
    if (!signature || peers.length > 0) return;
    let active = true;
    const bridge = getBridgeOrNull();
    if (!bridge?.listSessions || !bridge.getSession) return;
    void bridge.listSessions(null).then(async () => {
      const details = await Promise.all(signature.split('\n').map(id => bridge.getSession!(id)));
      if (active) setPeerSessions(details.filter(detail => detail).map(detail => detail!.session));
    }).catch(() => { if (active) setPeerSessions([]); });
    return () => { active = false; };
  }, [signature, peers.length, session?.id, session?.workspaceRoot]);
  return sharedSessionWorkspace({ session, detachedSessionIds, peerSessions });
}