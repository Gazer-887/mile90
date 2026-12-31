import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionPathGrant } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

const PATH_GRANTS_CHANGED = 'jsll:session-path-grants-changed';
const NO_GRANTS: SessionPathGrant[] = [];

export function notifySessionPathGrantsChanged(): void {
  window.dispatchEvent(new Event(PATH_GRANTS_CHANGED));
}

export function useSessionPathGrants(sessionId: string | null, policyVersion?: string) {
  const bridge = getBridgeOrNull();
  const list = bridge?.listSessionGrants;
  const inspect = bridge?.inspectExternalPaths;
  const grant = bridge?.grantSessionPath;
  const revoke = bridge?.revokeSessionGrant;
  const clear = bridge?.clearSessionGrants;
  const scope = useMemo(() => ({ sequence: 0, busy: false, dirty: false }), [sessionId, bridge]);
  const activeScope = useRef<typeof scope | null>(scope);
  activeScope.current = scope;
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; grants: SessionPathGrant[] }>();
  const [loadError, setLoadError] = useState<typeof scope | null>(null);
  const [busyScope, setBusyScope] = useState<typeof scope | null>(null);
  const [revision, setRevision] = useState(0);

  const refresh = useMemo(() => {
    if (!sessionId || !list) return undefined;
    return async () => {
      if (activeScope.current !== scope) return;
      if (scope.busy) {
        scope.dirty = true;
        return;
      }
      const sequence = ++scope.sequence;
      try {
        const grants = await list(sessionId);
        if (activeScope.current === scope && scope.sequence === sequence) {
          setSnapshot({ scope, grants });
          setLoadError(null);
        }
      } catch {
        if (activeScope.current === scope && scope.sequence === sequence) setLoadError(scope);
      }
    };
  }, [sessionId, list, scope]);

  useEffect(() => {
    activeScope.current = scope;
    const invalidate = () => {
      setRevision((value) => value + 1);
      void refresh?.();
    };
    if (sessionId && (refresh || inspect)) {
      void refresh?.();
      window.addEventListener('focus', invalidate);
      window.addEventListener(PATH_GRANTS_CHANGED, invalidate);
    }
    return () => {
      if (activeScope.current === scope) activeScope.current = null;
      scope.sequence += 1;
      if (sessionId && (refresh || inspect)) {
        window.removeEventListener('focus', invalidate);
        window.removeEventListener(PATH_GRANTS_CHANGED, invalidate);
      }
    };
  }, [sessionId, refresh, inspect, scope]);

  const change = async (operation: () => Promise<SessionPathGrant[]>) => {
    if (activeScope.current !== scope || scope.busy) return false;
    scope.busy = true;
    scope.sequence += 1;
    setBusyScope(scope);
    try {
      const grants = await operation();
      if (activeScope.current === scope) {
        setSnapshot({ scope, grants });
        setLoadError(null);
      }
      notifySessionPathGrantsChanged();
      return true;
    } catch (error) {
      scope.dirty = true;
      throw error;
    } finally {
      scope.busy = false;
      if (activeScope.current === scope) {
        setBusyScope(null);
        if (scope.dirty) {
          scope.dirty = false;
          void refresh?.();
        }
      }
    }
  };

  return {
    sessionId,
    grants: snapshot?.scope === scope ? snapshot.grants : NO_GRANTS,
    loadError: loadError === scope,
    busy: busyScope === scope,
    revision,
    policyVersion,
    refresh,
    revoke: sessionId && revoke ? (item: SessionPathGrant) => change(() => revoke({
      sessionId, root: item.root, inheritedFrom: item.inheritedFrom,
      ...(item.commandPrefix ? { commandPrefix: item.commandPrefix } : {}),
    })) : undefined,
    clear: sessionId && clear ? () => change(() => clear(sessionId)) : undefined,
    grant: sessionId && grant ? (targetPath: string, access: 'ro' | 'rw') => change(() => grant({ sessionId, targetPath, access })) : undefined,
    inspect,
  };
}

export type SessionPathGrants = ReturnType<typeof useSessionPathGrants>;
