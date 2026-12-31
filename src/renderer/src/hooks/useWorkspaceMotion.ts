import { useLayoutEffect, useRef, useState } from 'react';

const INPUT = '[data-workspace-content] [data-composer-input]';
const HANDOFF_MS = 800;
const CLEANUP_MS = 320;

export function prefersStillness(reducedMotion: boolean): boolean {
  return reducedMotion || typeof window === 'undefined' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

export function useStillness(reducedMotion: boolean): boolean {
  const [systemStill, setSystemStill] = useState(() => prefersStillness(false));
  useLayoutEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!query) return;
    const sync = () => setSystemStill(query.matches);
    sync();
    query.addEventListener?.('change', sync);
    return () => query.removeEventListener?.('change', sync);
  }, []);
  return reducedMotion || systemStill;
}

export function useRootMotion(reducedMotion: boolean): void {
  const still = useStillness(reducedMotion);
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement?.dataset) return;
    document.documentElement.dataset.reducedMotion = String(still);
  }, [still]);
}

export function moveComposerToDock(element: HTMLElement, deltaY: number): () => void {
  element.style.transition = 'none';
  element.style.transform = `translateY(${deltaY}px)`;
  element.getBoundingClientRect();
  const frame = window.requestAnimationFrame(() => {
    element.style.transition = 'transform var(--duration-flip) var(--ease-standard)';
    element.style.transform = 'translateY(0px)';
  });
  const timeout = window.setTimeout(cleanup, CLEANUP_MS);

  function onTransitionEnd(event: TransitionEvent) {
    if (event.target === element && event.propertyName === 'transform') cleanup();
  }
  function cleanup() {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(timeout);
    element.removeEventListener('transitionend', onTransitionEnd);
    element.removeEventListener('pointerdown', cleanup, true);
    element.style.removeProperty('transition');
    element.style.removeProperty('transform');
  }
  element.addEventListener('transitionend', onTransitionEnd);
  element.addEventListener('pointerdown', cleanup, true);
  return cleanup;
}

export function useInitialSendMotion(
  workspace: HTMLElement | null, activeSessionId: string | null, visible: boolean, reducedMotion: boolean,
) {
  const pending = useRef<{ sessionId: string; top: number; expiresAt: number } | null>(null);
  const [revealFor, setRevealFor] = useState<string | null>(null);
  const capture = () => {
    if (!visible || activeSessionId || prefersStillness(reducedMotion)) return;
    const composer = workspace?.querySelector<HTMLElement>(INPUT);
    if (!composer) return;
    const top = composer.getBoundingClientRect().top;
    const expiresAt = performance.now() + HANDOFF_MS;
    return (sessionId: string) => {
      pending.current = { sessionId, top, expiresAt };
      setRevealFor(sessionId);
    };
  };

  useLayoutEffect(() => {
    if (!activeSessionId) return;
    const handoff = pending.current;
    pending.current = null;
    if (!visible || handoff?.sessionId !== activeSessionId || handoff.expiresAt < performance.now() || prefersStillness(reducedMotion)) return;
    const composer = workspace?.querySelector<HTMLElement>(INPUT);
    if (!composer) return;
    const deltaY = handoff.top - composer.getBoundingClientRect().top;
    return Math.abs(deltaY) > 16 ? moveComposerToDock(composer, deltaY) : undefined;
  }, [activeSessionId, visible, reducedMotion, workspace]);

  useLayoutEffect(() => {
    if (!revealFor) return;
    if (!visible || activeSessionId !== revealFor || prefersStillness(reducedMotion)) {
      setRevealFor(null);
      return;
    }
    const timer = window.setTimeout(() => setRevealFor(null), 1600);
    return () => window.clearTimeout(timer);
  }, [activeSessionId, revealFor, visible, reducedMotion]);

  return { capture, revealFirstMessage: revealFor !== null && revealFor === activeSessionId };
}

export function usePanelPresence(open: boolean, reducedMotion: boolean): boolean {
  const [present, setPresent] = useState(open);
  useLayoutEffect(() => {
    if (open || prefersStillness(reducedMotion)) {
      setPresent(open);
      return;
    }
    if (present) {
      const timer = window.setTimeout(() => setPresent(false), 180);
      return () => window.clearTimeout(timer);
    }
  }, [open, present, reducedMotion]);
  return open || present;
}
