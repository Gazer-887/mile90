import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { GoalCheckpoint } from '../../src/shared/contracts';
import type { GoalRecoveryBar } from '../../src/renderer/src/components/chat/GoalRecoveryBar';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

function makeCheckpoint(sessionId: string, summary: string): GoalCheckpoint {
  return {
    sessionId,
    summary,
    objective: '整理工作区',
    rounds: 2,
    lastTurnId: 'turn-2',
    touchedFiles: ['文档.md'],
    interrupted: true,
    updatedAt: '2026-12-04T00:00:00.000Z',
  };
}

async function loadRecoveryBar() {
  const { GoalRecoveryBar: Bar } = await import('../../src/renderer/src/components/chat/GoalRecoveryBar');
  return (tree: unknown) => {
    const node = findElementNode(tree, (element) => element.type === Bar);
    return node ? Bar(node.props as ReactModule.ComponentProps<typeof GoalRecoveryBar>) : null;
  };
}

function button(tree: unknown, label: string) {
  return findElementNode(tree, (element) =>
    element.props.children === label && typeof element.props.onClick === 'function');
}

function click(tree: unknown, label: string) {
  const target = button(tree, label);
  expect(target?.props.disabled).not.toBe(true);
  expect(target?.props.onClick).toBeTypeOf('function');
  (target!.props.onClick as () => void)();
}

describe('主会话的持续目标冷恢复', () => {
  it('从主会话轻条继续，读取和受理失败后可重试，等待回执时只提交一次', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const bar = await loadRecoveryBar();
      const session = makeSession('session-recover');
      const summary = '从上次完成的两轮继续整理文档'.repeat(12);
      const checkpoint = makeCheckpoint(session.id, summary);
      const response = createDeferred<GoalCheckpoint | null>();
      const latestList = vi.fn()
        .mockRejectedValueOnce(new Error('internal list error'))
        .mockResolvedValue([makeCheckpoint('another-session', '另一会话的目标'), checkpoint]);
      const resume = vi.fn()
        .mockReturnValueOnce(response.promise)
        .mockResolvedValue({ ...checkpoint, interrupted: false });
      const dismiss = vi.fn();
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [session],
        getSession: async () => makeEmptyDetail(session),
        listInterruptedGoals: latestList,
        resumeGoalCheckpoint: resume,
        dismissGoalCheckpoint: dismiss,
      });
      await app.drain();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      expect(latestList).toHaveBeenCalledWith();
      expect(renderToStaticMarkup(bar(app.tree()))).toContain('暂时无法查看上次中断的目标');
      click(bar(app.tree()), '重试');
      await app.drain();
      const ready = bar(app.tree());
      const markup = renderToStaticMarkup(ready);
      expect(markup).toContain(`title="上次中断的持续目标「${summary}」"`);
      expect(markup).toContain('truncate');
      expect(markup).not.toContain('另一会话的目标');

      click(ready, '从检查点继续');
      click(ready, '从检查点继续');
      click(ready, '忽略');
      await app.drain();
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith(session.id);
      expect(dismiss).not.toHaveBeenCalled();
      expect(button(bar(app.tree()), '正在继续')?.props['aria-busy']).toBe(true);
      expect(button(bar(app.tree()), '忽略')?.props.disabled).toBe(true);

      response.reject(new Error('internal resume error'));
      await app.drain();
      const failedMarkup = renderToStaticMarkup(bar(app.tree()));
      expect(failedMarkup).toContain('暂时无法继续，请重试');
      expect(failedMarkup).not.toContain('internal resume error');
      click(bar(app.tree()), '从检查点继续');
      await app.drain();
      expect(resume).toHaveBeenCalledTimes(2);
      expect(bar(app.tree())).toBeNull();
      app.unmount();
    });
  });

  it('切换只取消离开会话的定时重试，过期回执不会改写当前轻条，忽略失败后仍可操作', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const bar = await loadRecoveryBar();
      const oldSession = makeSession('session-old');
      const currentSession = makeSession('session-current');
      const old = makeCheckpoint(oldSession.id, '旧会话的恢复摘要');
      const current = makeCheckpoint(currentSession.id, '当前会话的恢复摘要');
      const response = createDeferred<GoalCheckpoint | null>();
      const cancelRetry = vi.fn().mockResolvedValue(true);
      const resume = vi.fn().mockReturnValue(response.promise);
      const dismiss = vi.fn().mockRejectedValueOnce(new Error('internal dismiss error')).mockResolvedValue(undefined);
      const stop = vi.fn();
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [oldSession, currentSession],
        getSession: async (id: string) => makeEmptyDetail(id === oldSession.id ? oldSession : currentSession),
        listInterruptedGoals: async () => [old, current],
        resumeGoalCheckpoint: resume,
        dismissGoalCheckpoint: dismiss,
        cancelGoalRetry: cancelRetry,
        stop,
      });
      await app.drain();
      app.triggerSelectSessionFromSidebar(oldSession.id);
      await app.drain();
      expect(cancelRetry).not.toHaveBeenCalled();
      click(bar(app.tree()), '从检查点继续');
      await app.drain();
      expect(resume).toHaveBeenCalledWith(oldSession.id);

      app.triggerSelectSessionFromSidebar(currentSession.id);
      await app.drain();
      expect(cancelRetry.mock.calls).toEqual([[oldSession.id]]);
      expect(stop).not.toHaveBeenCalled();
      expect(renderToStaticMarkup(bar(app.tree()))).toContain(current.summary);
      response.resolve({ ...old, interrupted: false });
      await app.drain();
      expect(renderToStaticMarkup(bar(app.tree()))).toContain(current.summary);
      expect(renderToStaticMarkup(bar(app.tree()))).not.toContain(old.summary);

      click(bar(app.tree()), '忽略');
      await app.drain();
      expect(renderToStaticMarkup(bar(app.tree()))).toContain('暂时无法忽略，请重试');
      click(bar(app.tree()), '忽略');
      await app.drain();
      expect(dismiss.mock.calls).toEqual([[currentSession.id], [currentSession.id]]);
      expect(bar(app.tree())).toBeNull();
      app.unmount();
    });
  });

  it('迟到的列表无法覆盖新会话，恢复记录已在别处处理时重新读取', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const bar = await loadRecoveryBar();
      const oldSession = makeSession('session-old-list');
      const currentSession = makeSession('session-current-list');
      const old = makeCheckpoint(oldSession.id, '迟到的恢复摘要');
      const current = makeCheckpoint(currentSession.id, '仍待处理的恢复摘要');
      const firstList = createDeferred<GoalCheckpoint[]>();
      const list = vi.fn().mockReturnValueOnce(firstList.promise).mockResolvedValueOnce([current]).mockResolvedValue([]);
      const resume = vi.fn().mockResolvedValue(null);
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [oldSession, currentSession],
        getSession: async (id: string) => makeEmptyDetail(id === oldSession.id ? oldSession : currentSession),
        listInterruptedGoals: list,
        resumeGoalCheckpoint: resume,
        dismissGoalCheckpoint: vi.fn(),
      });
      await app.drain();
      app.triggerSelectSessionFromSidebar(oldSession.id);
      await app.drain();
      expect(list).toHaveBeenCalledTimes(1);
      expect(bar(app.tree())).toBeNull();
      app.triggerSelectSessionFromSidebar(currentSession.id);
      await app.drain();
      expect(renderToStaticMarkup(bar(app.tree()))).toContain(current.summary);
      firstList.resolve([old]);
      await app.drain();
      expect(renderToStaticMarkup(bar(app.tree()))).toContain(current.summary);

      click(bar(app.tree()), '从检查点继续');
      await app.drain();
      expect(resume).toHaveBeenCalledWith(currentSession.id);
      expect(list).toHaveBeenCalledTimes(3);
      expect(bar(app.tree())).toBeNull();
      app.unmount();
    });
  });

  it('开发模式首次重放清理时保留定时重试，真正离开时清理', async () => {
    const { useGoalRecovery } = await import('../../src/renderer/src/hooks/useGoalRecovery');
    const cancelGoalRetry = vi.fn().mockResolvedValue(false);
    const listInterruptedGoals = vi.fn().mockResolvedValue([]);
    vi.stubGlobal('window', { jiushililu: {
      cancelGoalRetry, listInterruptedGoals, resumeGoalCheckpoint: vi.fn(), dismissGoalCheckpoint: vi.fn(),
    } });
    const { runtime, beginRender } = createHookRuntime();
    const effects: Parameters<typeof runtime.useLayoutEffect>[0][] = [];
    setActiveHookRuntime({ ...runtime, useLayoutEffect: (effect) => { effects.push(effect); } });
    try {
      beginRender();
      useGoalRecovery('session-replay');
      const cleanups = effects.map((effect) => effect());
      cleanups.forEach((cleanup) => cleanup?.());
      const replayedCleanups = effects.map((effect) => effect());
      await Promise.resolve();
      expect(listInterruptedGoals).toHaveBeenCalledTimes(1);
      expect(cancelGoalRetry).not.toHaveBeenCalled();
      replayedCleanups.forEach((cleanup) => cleanup?.());
      await Promise.resolve();
      expect(cancelGoalRetry.mock.calls).toEqual([['session-replay']]);
    } finally {
      setActiveHookRuntime(null);
      vi.unstubAllGlobals();
    }
  });
});
