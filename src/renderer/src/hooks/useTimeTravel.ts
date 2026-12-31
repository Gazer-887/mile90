import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { TimeTravelInput, TimeTravelPreview, TimeTravelResult } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

type TimeTravelView = { target: TimeTravelInput } & (
  | { phase: 'loading' }
  | { phase: 'ready' | 'applying'; preview: TimeTravelPreview }
  | { phase: 'previewFailed' | 'applyFailed' }
);

interface TimeTravelOptions {
  sessionId: string | null;
  activeSessionIdRef: RefObject<string | null>;
  running: boolean;
  isRunning: () => boolean;
  onApplied: (result: TimeTravelResult, select: boolean) => void;
}

export function useTimeTravel({ sessionId, activeSessionIdRef, running, isRunning, onApplied }: TimeTravelOptions) {
  const [view, setView] = useState<TimeTravelView | null>(null);
  const currentView = useRef<TimeTravelView | null>(null);
  const [applying, setApplying] = useState(false);
  const applyInFlight = useRef(false);
  const mounted = useRef(false);
  const bridge = getBridgeOrNull();
  const available = Boolean(bridge?.previewTimeTravel && bridge.applyTimeTravel);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useLayoutEffect(() => () => {
    currentView.current = null;
  }, [sessionId]);

  function update(next: TimeTravelView | null) {
    currentView.current = next;
    setView(next);
  }

  function isCurrent(request: TimeTravelView) {
    return mounted.current && currentView.current === request &&
      activeSessionIdRef.current === request.target.sessionId;
  }

  async function open(messageId: string) {
    if (!sessionId || !available || !bridge?.previewTimeTravel || running || isRunning() || applyInFlight.current ||
        activeSessionIdRef.current !== sessionId) return;
    const target = { sessionId, messageId };
    const request = { target, phase: 'loading' } as const;
    update(request);
    try {
      const preview = await bridge.previewTimeTravel(target);
      if (isCurrent(request)) update({ target, phase: 'ready', preview });
    } catch {
      if (isCurrent(request)) update({ target, phase: 'previewFailed' });
    }
  }

  function close() {
    if (currentView.current?.phase !== 'applying') update(null);
  }

  async function confirm() {
    const current = currentView.current;
    if (current?.phase !== 'ready' || !isCurrent(current) || !bridge?.applyTimeTravel ||
        running || isRunning() || applyInFlight.current) return;
    const { target, preview } = current;
    const request = { target, preview, phase: 'applying' } as const;
    applyInFlight.current = true;
    setApplying(true);
    update(request);
    try {
      let result: TimeTravelResult;
      try {
        result = await bridge.applyTimeTravel({ ...target, revision: preview.revision });
      } catch {
        if (isCurrent(request)) update({ target, phase: 'applyFailed' });
        return;
      }
      if (!mounted.current) return;
      const select = isCurrent(request);
      if (select) update(null);
      onApplied(result, select);
    } finally {
      applyInFlight.current = false;
      if (mounted.current) setApplying(false);
    }
  }

  // 会话切换时立即收起旧抽屉，切回原会话也不会重新打开。
  const visible = view && view === currentView.current && view.target.sessionId === sessionId ? view : null;
  return { available, applying, running, view: visible, open, close, confirm };
}
