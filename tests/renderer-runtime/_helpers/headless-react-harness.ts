import React from 'react';
import type * as ReactModule from 'react';

export interface HookRuntime {
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useRef: <T>(initial: T) => { current: T };
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => T;
  useMemo: <T>(fn: () => T, deps: unknown[]) => T;
  useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useLayoutEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useId: () => string;
  useContext: <T>(ctx: ReactModule.Context<T>) => T;
  useImperativeHandle: (ref: unknown, init: () => unknown, deps?: unknown[]) => void;
  useSyncExternalStore: <T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ) => T;
}

const ACTIVE_RUNTIME_KEY = Symbol.for('jsll.test.activeHookRuntime');

export function getActiveHookRuntime(): Partial<HookRuntime> | null {
  return (globalThis as Record<symbol, Partial<HookRuntime> | null | undefined>)[ACTIVE_RUNTIME_KEY] ?? null;
}

export function setActiveHookRuntime(runtime: Partial<HookRuntime> | null): void {
  (globalThis as Record<symbol, Partial<HookRuntime> | null | undefined>)[ACTIVE_RUNTIME_KEY] = runtime;
}

export function createMockedReactModule(actual: typeof ReactModule): Record<string, unknown> {
  const hooks = {
    useState: ((initial: unknown) => {
      const rt = getActiveHookRuntime();
      return rt?.useState ? rt.useState(initial) : actual.useState(initial);
    }) as typeof actual.useState,
    useRef: ((initial: unknown) => {
      const rt = getActiveHookRuntime();
      return rt?.useRef ? rt.useRef(initial) : actual.useRef(initial);
    }) as typeof actual.useRef,
    useCallback: ((fn: (...args: never[]) => unknown, deps: unknown[]) => {
      const rt = getActiveHookRuntime();
      return rt?.useCallback ? rt.useCallback(fn, deps) : actual.useCallback(fn, deps);
    }) as typeof actual.useCallback,
    useMemo: ((fn: () => unknown, deps: unknown[]) => {
      const rt = getActiveHookRuntime();
      return rt?.useMemo ? rt.useMemo(fn, deps) : actual.useMemo(fn, deps);
    }) as typeof actual.useMemo,
    useEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) => {
      const rt = getActiveHookRuntime();
      return rt?.useEffect ? rt.useEffect(run, deps) : actual.useEffect(run, deps);
    }) as typeof actual.useEffect,
    useLayoutEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) => {
      const rt = getActiveHookRuntime();
      return rt?.useLayoutEffect
        ? rt.useLayoutEffect(run, deps)
        : actual.useLayoutEffect(run, deps);
    }) as typeof actual.useLayoutEffect,
    useId: (() => {
      const rt = getActiveHookRuntime();
      return rt?.useId ? rt.useId() : actual.useId();
    }) as typeof actual.useId,
    useContext: ((ctx: ReactModule.Context<unknown>) => {
      const rt = getActiveHookRuntime();
      return rt?.useContext ? rt.useContext(ctx) : actual.useContext(ctx);
    }) as typeof actual.useContext,
    useImperativeHandle: ((ref: unknown, init: () => unknown, deps?: unknown[]) => {
      const rt = getActiveHookRuntime();
      return rt?.useImperativeHandle
        ? rt.useImperativeHandle(ref, init, deps)
        : actual.useImperativeHandle(ref as never, init, deps);
    }) as typeof actual.useImperativeHandle,
    useSyncExternalStore: ((
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => unknown,
      getServerSnapshot?: () => unknown,
    ) => {
      const rt = getActiveHookRuntime();
      return rt?.useSyncExternalStore
        ? rt.useSyncExternalStore(subscribe, getSnapshot)
        : actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
    }) as typeof actual.useSyncExternalStore,
  };
  const actualDefault =
    (actual as { default?: Record<string, unknown> }).default ?? (actual as Record<string, unknown>);
  return {
    ...actual,
    ...hooks,
    default: {
      ...actualDefault,
      ...hooks,
    },
  };
}

export function createHookRuntime(): {
  runtime: HookRuntime;
  beginRender: () => void;
  flushEffects: () => void;
  cleanupEffects: () => void;
} {
  const states: unknown[] = [];
  const depsList: Array<unknown[] | undefined> = [];
  const cleanups: Array<(() => void) | undefined> = [];
  const pendingEffects: Array<{ idx: number; run: () => (() => void) | undefined }> = [];
  let cursor = 0;

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  };

  const runtime: HookRuntime = {
    useState<T>(initial: T | (() => T)) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = { current: initial };
      }
      return states[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) {
      const idx = cursor++;
      if (!(idx in states) || depsChanged(depsList[idx], deps)) {
        states[idx] = fn;
        depsList[idx] = deps;
      }
      return states[idx] as T;
    },
    useMemo<T>(fn: () => T, deps: unknown[]) {
      const idx = cursor++;
      if (!(idx in states) || depsChanged(depsList[idx], deps)) {
        states[idx] = fn();
        depsList[idx] = deps;
      }
      return states[idx] as T;
    },
    useEffect(run: () => (() => void) | undefined, deps?: unknown[]) {
      const idx = cursor++;
      if (!(idx in depsList) || deps === undefined || depsChanged(depsList[idx], deps)) {
        depsList[idx] = deps;
        pendingEffects.push({ idx, run });
      }
    },
    useLayoutEffect(run: () => (() => void) | undefined, deps?: unknown[]) {
      const idx = cursor++;
      if (!(idx in depsList) || deps === undefined || depsChanged(depsList[idx], deps)) {
        depsList[idx] = deps;
        pendingEffects.push({ idx, run });
      }
    },
    useId() {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = `:r${idx}:`;
      return states[idx] as string;
    },
    useContext<T>(ctx: ReactModule.Context<T>) {
      return (ctx as unknown as { _currentValue?: T })._currentValue as T;
    },
    useImperativeHandle(ref: unknown, init: () => unknown, deps?: unknown[]) {
      const idx = cursor++;
      if (!(idx in depsList) || depsChanged(depsList[idx], deps)) {
        depsList[idx] = deps;
        const val = init();
        if (typeof ref === 'function') (ref as (v: unknown) => void)(val);
        else if (ref && typeof ref === 'object') (ref as { current: unknown }).current = val;
      }
    },
    useSyncExternalStore<T>(
      _subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
    ) {
      return getSnapshot();
    },
  };

  return {
    runtime,
    beginRender() {
      cursor = 0;
    },
    flushEffects() {
      const batch = pendingEffects.splice(0, pendingEffects.length);
      for (const eff of batch) {
        cleanups[eff.idx]?.();
        cleanups[eff.idx] = eff.run();
      }
    },
    cleanupEffects() {
      for (let i = 0; i < cleanups.length; i += 1) {
        cleanups[i]?.();
        cleanups[i] = undefined;
      }
    },
  };
}

export function findElementNode(
  node: unknown,
  predicate: (el: ReactModule.ReactElement<Record<string, unknown>>) => boolean,
): ReactModule.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElementNode(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) return node;
    const direct = findElementNode(node.props?.children, predicate);
    if (direct) return direct;
    if (typeof node.props?.renderJumpButton === 'function') {
      const footer = (
        node.props.renderJumpButton as (visible: boolean, onJump: () => void) => unknown
      )(false, () => undefined);
      return findElementNode(footer, predicate);
    }
    return null;
  }
  return null;
}
