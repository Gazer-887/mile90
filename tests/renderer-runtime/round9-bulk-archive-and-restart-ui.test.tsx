import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TURN_CONTINUATION_REQUEST_PREFIX, type Message, type RunEvent, type Session, type Turn, type TurnContinuationCheckpoint } from '../../src/shared/contracts';
import type { TurnRecoveryBar } from '../../src/renderer/src/components/chat/GoalRecoveryBar';
import {
  collectQuickArchiveIds,
  collectSelectableIds,
  computeShiftRangeSelection,
  isSessionArchiveBlocked,
} from '../../src/renderer/src/components/sidebar/session-bulk-archive';
import {
  SESSION_WORKSPACE_STORAGE_KEY,
  loadPersistedSessionWorkspace,
  persistSessionWorkspace,
  reconcilePersistedSessionWorkspace,
} from '../../src/renderer/src/services/session-workspace-restore';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

afterEach(() => {
  vi.useRealTimers();
});

function makeMiniSession(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    projectId: 'proj-1',
    title: `会话 ${id}`,
    workspaceRoot: 'F:/demo',
    status: 'idle',
    permissionMode: 'ask',
    activeTurnId: null,
    draftText: '',
    draftUpdatedAt: null,
    kind: 'main',
    parentSessionId: null,
    providerId: null,
    modelId: null,
    workMode: 'chat',
    archivedAt: null,
    pinnedAt: null,
    starredAt: null,
    sectionId: null,
    deletedAt: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...patch,
  };
}

function makeTurnCheckpoint(
  sessionId: string,
  patch: Partial<TurnContinuationCheckpoint> = {},
): TurnContinuationCheckpoint {
  return {
    sessionId,
    turnId: 'turn-1',
    workMode: 'chat',
    userPrompt: '继续完善批量归档和重启接续',
    assistantPartial: '已完成后端接通',
    touchedFiles: ['src/core/session-service.ts'],
    todosSummary: ['[进行中] 补齐前端 UI'],
    goalObjective: null,
    reason: 'explicit_restart',
    autoResume: true,
    interrupted: true,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T08:00:00.000Z',
    ...patch,
  };
}

describe('Round 9 纯函数：批量归档守卫与工作区布局恢复', () => {
  it('一键归档空闲会话跳过运行中、等待审批与置顶会话；Shift 连选自动跳过受保护项', () => {
    const s1 = makeMiniSession('s1');
    const s2 = makeMiniSession('s2', { status: 'running' });
    const s3 = makeMiniSession('s3', { pinnedAt: '2026-12-08T01:00:00.000Z' });
    const s4 = makeMiniSession('s4', { status: 'waitingApproval' });
    const s5 = makeMiniSession('s5');

    expect(isSessionArchiveBlocked(s1)).toBe(false);
    expect(isSessionArchiveBlocked(s2)).toBe(true);
    expect(isSessionArchiveBlocked(s4)).toBe(true);

    // 一键清理：跳过 running / waitingApproval 和 pinned
    expect(collectQuickArchiveIds([s1, s2, s3, s4, s5])).toEqual(['s1', 's5']);
    // 批量多选：允许手动选 pinned，但仍禁选 running / waitingApproval
    expect(collectSelectableIds([s1, s2, s3, s4, s5], 'active')).toEqual(['s1', 's3', 's5']);
    expect(collectSelectableIds([s1, s2], 'archived')).toEqual(['s1', 's2']);

    // Shift 连选从 s1 到 s5：选中 s1, s3, s5，自动跳过 s2, s4
    const ordered = ['s1', 's2', 's3', 's4', 's5'];
    const blocked = new Set(['s2', 's4']);
    const rangeSelected = computeShiftRangeSelection(ordered, blocked, 's1', 's5', new Set(['s1']));
    expect([...rangeSelected].sort()).toEqual(['s1', 's3', 's5']);
    // 再次 Shift 点击已选中的 s5 -> 区间取消选中
    const rangeCleared = computeShiftRangeSelection(ordered, blocked, 's1', 's5', rangeSelected);
    expect([...rangeCleared]).toEqual([]);
  });

  it('工作区布局持久化与对账：剔除已删/归档/拆窗/重复主会话分栏并收敛比例', () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    persistSessionWorkspace(
      {
        sessionTabs: ['s1', 's2', 's3', 's1'],
        secondaryPane: { id: 's2', edge: 'right' },
        splitRatio: 0.95,
      },
      fakeStorage,
    );
    expect(store.has(SESSION_WORKSPACE_STORAGE_KEY)).toBe(true);
    const loaded = loadPersistedSessionWorkspace(fakeStorage);
    expect(loaded).toEqual({
      sessionTabs: ['s1', 's2', 's3'],
      secondaryPane: { id: 's2', edge: 'right' },
      splitRatio: 0.8,
    });

    // 对账：s3 已归档、s2 已拆窗 -> 自动剔除
    const reconciled = reconcilePersistedSessionWorkspace(
      loaded,
      new Set(['s1', 's2']),
      's1',
      new Set(['s2']),
    );
    expect(reconciled).toEqual({
      sessionTabs: ['s1'],
      secondaryPane: null,
      splitRatio: 0.8,
    });
  });
});

describe('Round 9 头部恢复条与批量归档集成（Headless App）', () => {
  it('持续更新活跃回复时，时间线的 20 个历史轮保持 memo 命中', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules }) => {
      await loadFreshAppModules();
      const { TimelineList } = await import('../../src/renderer/src/components/chat/TimelineList');
      const hooks = createHookRuntime();
      const now = '2026-12-08T08:00:00.000Z';
      const sessionId = 'timeline-streaming';
      const turns: Turn[] = Array.from({ length: 21 }, (_, i) => ({
        id: `turn-${i}`, sessionId, seq: i + 1, status: i === 20 ? 'running' : 'completed',
        providerId: null, modelId: null, startedAt: now, endedAt: i === 20 ? null : now, error: null,
      }));
      const messages: Message[] = turns.map((turn) => ({
        id: `message-${turn.id}`, sessionId, turnId: turn.id, seq: turn.seq, role: 'assistant',
        status: turn.status === 'running' ? 'running' : 'completed', content: '```ts\nconst a = 1;\n```\n',
        reasoning: null, reasoningVisible: false, toolCallId: null, toolName: null, createdAt: now, updatedAt: now,
      }));
      const onOpenFileDiff = vi.fn();
      const render = (chunk: number) => {
        setActiveHookRuntime(hooks.runtime);
        hooks.beginRender();
        const tree = TimelineList({
          sessionId, turns, fileChanges: [], approvalAudits: [], onOpenFileDiff,
          messages: [...messages.slice(0, 20), { ...messages[20]!, content: `即时输出 ${chunk}` }],
        });
        return turns.map(({ id }) => findElementNode(tree, (el) =>
          typeof el.props.render === 'function' && (el.props.group as { turn?: Turn } | undefined)?.turn?.id === id)!);
      };
      try {
        let previous = render(0);
        for (let chunk = 1; chunk <= 20; chunk += 1) {
          const current = render(chunk);
          expect(current.every(Boolean)).toBe(true);
          const checks = current.map((row, index) => {
            const memo = row.type as unknown as { compare: (a: unknown, b: unknown) => boolean };
            return memo.compare(previous[index]!.props, row.props);
          });
          expect(checks.slice(0, 20)).toEqual(Array.from({ length: 20 }, () => true));
          expect(checks[20]).toBe(false);
          previous = current;
        }
      } finally {
        hooks.cleanupEffects();
      }
    });
  });

  it('时间线只有在关联的接续轮完成后才收起中断轮的重试入口', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules }) => {
      await loadFreshAppModules();
      const { TimelineList } = await import('../../src/renderer/src/components/chat/TimelineList');
      const hooks = createHookRuntime();
      const now = '2026-12-08T08:00:00.000Z';
      const interrupted: Turn = {
        id: 'interrupted', sessionId: 'timeline', seq: 1, status: 'failed', providerId: null, modelId: null,
        startedAt: now, endedAt: now,
        error: { code: 'INTERNAL_ERROR', detail: 'CRASH_RECOVERY', message: 'internal lease detail', recoverable: true },
      };
      const unrelated: Turn = { ...interrupted, id: 'unrelated', seq: 2, status: 'completed', error: null };
      const continuation: Turn = { ...unrelated, id: 'continuation', seq: 3 };
      const linked: RunEvent<'turn.started'> = {
        id: 'evt-3', sessionId: interrupted.sessionId, turnId: continuation.id, callId: null,
        seq: 3, createdAt: now, owner: { kind: 'main', id: null, label: null }, type: 'turn.started',
        payload: { turn: continuation, requestId: `${TURN_CONTINUATION_REQUEST_PREFIX}${interrupted.id}` },
      };
      const retry = vi.fn();
      const renderNotice = (status: Turn['status'], error = interrupted.error) => {
        setActiveHookRuntime(hooks.runtime);
        hooks.beginRender();
        const tree = TimelineList({
          sessionId: interrupted.sessionId,
          turns: [{ ...interrupted, error }, unrelated, { ...continuation, status }],
          events: [linked], messages: [], fileChanges: [], approvalAudits: [],
          onOpenFileDiff: vi.fn(), onRetryFailedTurn: retry,
        });
        const row = findElementNode(tree, (el) =>
          typeof el.props.render === 'function' && (el.props.group as { turn?: Turn } | undefined)?.turn?.id === interrupted.id);
        expect(row).not.toBeNull();
        const renderTurn = row!.props.render as (group: unknown, index: unknown) => ReactModule.ReactNode;
        return findElementNode(renderTurn(row!.props.group, row!.props.index), (el) => el.props['data-testid'] === 'turn-crash-recovery-notice');
      };
      for (const status of ['failed', 'stopped'] as const) {
        const notice = renderNotice(status);
        expect(notice).not.toBeNull();
        const retryButton = findElementNode(notice, (el) => typeof el.props.onClick === 'function');
        (retryButton!.props.onClick as () => void)();
        expect(retry).toHaveBeenLastCalledWith(interrupted.id);
        expect(findElementNode(notice, (el) => el.props.children === 'internal lease detail')).toBeNull();
      }
      expect(findElementNode(renderNotice('completed'), (el) => typeof el.props.onClick === 'function')).toBeNull();
      expect(renderNotice('completed', { ...interrupted.error!, detail: 'different_error' })).toBeNull();
      hooks.cleanupEffects();
    });
  });

  it('侧栏在 React 延后更新时按可见顺序 Shift 连选，并跳过运行中的会话', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const { LeftSidebar } = await import('../../src/renderer/src/components/sidebar/LeftSidebar');
      const { SessionRow } = await import('../../src/renderer/src/components/sidebar/SessionRow');
      const sessions = ['first', 'middle', 'protected', 'last'].map((id) => makeSession(id));
      sessions[2]!.status = 'running';
      const app = mountHeadlessApp(mods, {
        listSessions: async () => sessions,
        getSession: async (id: string) => makeEmptyDetail(sessions.find((session) => session.id === id)!),
      });
      await app.drain();
      const hooks = createHookRuntime();
      const deferred: Array<() => void> = [];
      const immediateUseState = hooks.runtime.useState;
      hooks.runtime.useState = function <T>(initial: T | (() => T)) {
        const [value, setValue] = immediateUseState<T>(initial);
        const deferUpdate = (next: T | ((prev: T) => T)) => {
          if (value instanceof Set && typeof next === 'function') deferred.push(() => setValue(next));
          else setValue(next);
        };
        return [value, deferUpdate];
      };
      const render = () => {
        for (const update of deferred.splice(0)) update();
        setActiveHookRuntime(hooks.runtime);
        hooks.beginRender();
        const tree = LeftSidebar({ ...app.getLeftSidebarProps()!, sessions });
        hooks.flushEffects();
        return tree;
      };
      const row = (tree: unknown, id: string) => findElementNode(tree,
        (el) => el.type === SessionRow && (el.props.session as Session).id === id,
      )!.props;
      const initial = render();
      expect(row(initial, 'first').bulkSelectable).toBe(false);
      const toggle = findElementNode(initial, (el) => el.props['data-testid'] === 'sidebar-bulk-select-toggle');
      (toggle!.props.onClick as () => void)();
      const selecting = render();
      const ids = ['first', 'middle', 'protected', 'last'];
      expect(row(selecting, 'protected').bulkDisabled).toBe(true);
      for (const [id, shift] of [['first', false], ['last', true]] as const) {
        (row(selecting, id).onBulkToggle as (sessionId: string, shiftKey: boolean) => void)(id, shift);
      }
      const selected = render();
      expect(ids.filter((id) => row(selected, id).bulkChecked)).toEqual(['first', 'middle', 'last']);

      const bulkBar = findElementNode(selected, (el) => el.props['data-testid'] === 'sidebar-bulk-action-bar');
      expect(bulkBar).not.toBeNull();
      const controlLayer = findElementNode(bulkBar!, (el) => el.props['data-testid'] === 'sidebar-bulk-control-layer');
      const actionLayer = findElementNode(bulkBar!, (el) => el.props['data-testid'] === 'sidebar-bulk-action-layer');
      expect(controlLayer).not.toBeNull();
      expect(actionLayer?.props.className).toMatch(/\bgrid\b.*\bgrid-cols-2\b/);
      expect(actionLayer?.props.className).not.toContain('flex');
      expect(findElementNode(controlLayer!, (el) => el.props['data-testid'] === 'sidebar-bulk-select-all')).not.toBeNull();
      expect(findElementNode(controlLayer!, (el) => el.props['data-testid'] === 'sidebar-bulk-select-short')).not.toBeNull();
      expect(findElementNode(actionLayer!, (el) => el.props['data-testid'] === 'sidebar-bulk-confirm')?.props.variant).toBe('info');
      expect(findElementNode(actionLayer!, (el) => el.props['data-testid'] === 'sidebar-bulk-delete')?.props.variant).toBe('danger');
      expect(findElementNode(controlLayer!, (el) => typeof el.props.className === 'string'
        && el.props.className.includes('grid-cols-2')
        && findElementNode(el, (child) => child.props['data-testid'] === 'sidebar-bulk-select-short') !== null)).not.toBeNull();
      expect(actionLayer?.props.className).toContain('[&_button>span]:whitespace-normal');
      expect(findElementNode(bulkBar!, (el) => typeof el.props.className === 'string' && el.props.className.includes('flex-1 min-w-0 justify-center'))).toBeNull();
      hooks.cleanupEffects();
      app.unmount();
    });
  });

  it('显式重启 autoResume=true 展示 3 秒倒计时条，可取消转为手动，归零自动触发一次接续；shutdown 永不自动发送', async () => {
    vi.useFakeTimers();
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const { TurnRecoveryBar: Bar } = await import('../../src/renderer/src/components/chat/GoalRecoveryBar');
      const renderBar = (tree: unknown) => {
        const node = findElementNode(tree, (el) => el.type === Bar);
        return node ? Bar(node.props as ReactModule.ComponentProps<typeof TurnRecoveryBar>) : null;
      };

      const sRestart = makeSession('sess-restart', '重启任务');
      const sShutdown = makeSession('sess-shutdown', '普通退出任务');
      const sAuto = makeSession('sess-auto', '自动接续任务');
      const cpRestart = makeTurnCheckpoint(sRestart.id, { reason: 'explicit_restart', autoResume: true });
      const cpShutdown = makeTurnCheckpoint(sShutdown.id, { reason: 'shutdown', autoResume: false });
      const cpAuto = makeTurnCheckpoint(sAuto.id);

      const resumeSpy = vi.fn().mockResolvedValue(cpAuto);
      const dismissSpy = vi.fn().mockResolvedValue(undefined);
      const listTurnContinuations = vi.fn().mockResolvedValue([cpRestart, cpShutdown, cpAuto]);

      const app = mountHeadlessApp(mods, {
        listSessions: async () => [sRestart, sShutdown, sAuto],
        getSession: async (id: string) =>
          makeEmptyDetail(id === sRestart.id ? sRestart : id === sAuto.id ? sAuto : sShutdown),
        listTurnContinuations,
        resumeTurnContinuation: resumeSpy,
        dismissTurnContinuation: dismissSpy,
        listInterruptedGoals: async () => [],
      });

      await app.drain();
      // 显式重启会话自动被选定（或切入）并启动 3 秒倒计时
      app.triggerSelectSessionFromSidebar(sRestart.id);
      await app.drain();

      const bar1 = renderBar(app.tree());
      const html1 = renderToStaticMarkup(bar1 as ReactModule.ReactElement);
      expect(html1).toContain('data-auto-resume="true"');
      expect(html1).toContain('立即继续');

      // 点击「取消」停止倒计时 -> 切换为手动恢复条，即使再过 5 秒也绝不自动触发
      const cancelBtn = findElementNode(bar1, (el) => el.props['data-testid'] === 'turn-recovery-cancel-countdown');
      expect(cancelBtn?.props.onClick).toBeTypeOf('function');
      (cancelBtn!.props.onClick as () => void)();
      await app.drain();
      await vi.advanceTimersByTimeAsync(5_000);
      await app.drain();
      expect(resumeSpy).not.toHaveBeenCalled();

      const barCanceled = renderBar(app.tree());
      expect(renderToStaticMarkup(barCanceled as ReactModule.ReactElement)).toContain('data-auto-resume="false"');

      // 切到普通退出会话（autoResume=false）：等 10 秒也不自动发送
      app.triggerSelectSessionFromSidebar(sShutdown.id);
      await app.drain();
      await vi.advanceTimersByTimeAsync(10_000);
      await app.drain();
      expect(resumeSpy).not.toHaveBeenCalled();
      const barShutdown = renderBar(app.tree());
      expect(renderToStaticMarkup(barShutdown as ReactModule.ReactElement)).toContain('继续未完任务');

      // 切回已经取消的会话仍然手动接续，另一会话的倒计时互不影响。
      app.triggerSelectSessionFromSidebar(sRestart.id);
      await app.drain();
      await vi.advanceTimersByTimeAsync(3_200);
      await app.drain();
      expect(resumeSpy).not.toHaveBeenCalled();
      app.triggerSelectSessionFromSidebar(sAuto.id);
      await app.drain();
      await vi.advanceTimersByTimeAsync(3_200);
      await app.drain();
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      expect(resumeSpy).toHaveBeenCalledWith(sAuto.id);

      app.unmount();
    });
  });

  it('恢复条在倒计时期间开始打字自动暂停，且预存草稿不会误触发暂停', async () => {
    vi.useFakeTimers();
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const { TurnRecoveryBar: Bar } = await import('../../src/renderer/src/components/chat/GoalRecoveryBar');
      const renderBar = (tree: unknown) => {
        const node = findElementNode(tree, (el) => el.type === Bar);
        return node ? Bar(node.props as ReactModule.ComponentProps<typeof TurnRecoveryBar>) : null;
      };

      const s = makeSession('sess-typing', '打字暂停');
      const cp = makeTurnCheckpoint(s.id, { reason: 'explicit_restart', autoResume: true });
      const resumeSpy = vi.fn().mockResolvedValue(cp);
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [s],
        getSession: async () => ({
          ...makeEmptyDetail(s),
          session: { ...s, draftText: '重启前就存在的草稿' },
        }),
        listTurnContinuations: async () => [cp],
        resumeTurnContinuation: resumeSpy,
        dismissTurnContinuation: async () => undefined,
        listInterruptedGoals: async () => [],
      });

      await app.drain();
      app.triggerSelectSessionFromSidebar(s.id);
      await app.drain();

      // 预存草稿未变动时仍处于倒计时态
      const initialBar = renderBar(app.tree());
      expect(renderToStaticMarkup(initialBar as ReactModule.ReactElement)).toContain('data-auto-resume="true"');

      // 模拟用户在输入台新敲字符 -> 立刻暂停自动倒计时，即使过 5 秒也不自动发送
      const composerProps = app.getActiveComposerProps();
      expect(typeof composerProps?.onDraftChange).toBe('function');
      (composerProps!.onDraftChange as (next: string) => void)('先等一下，我补充个条件');
      await app.drain();
      await vi.advanceTimersByTimeAsync(5_000);
      await app.drain();
      expect(resumeSpy).not.toHaveBeenCalled();

      const pausedBar = renderBar(app.tree());
      const pausedHtml = renderToStaticMarkup(pausedBar as ReactModule.ReactElement);
      expect(pausedHtml).toContain('data-auto-resume="false"');
      expect(pausedHtml).toContain('正在输入，已暂停自动接续');

      app.unmount();
    });
  });

  it('App 批量归档同步清空活动会话并经 batchSetSessionArchived 提交', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const s1 = makeSession('sess-a', '会话 A');
      const s2 = makeSession('sess-b', '会话 B');
      const archived = new Set<string>();
      const batchSpy = vi.fn().mockImplementation(async (input: { sessionIds: string[]; archived: boolean }) => {
        for (const id of input.sessionIds) {
          if (input.archived) archived.add(id);
          else archived.delete(id);
        }
        return {
          archived: input.archived,
          updatedIds: [...input.sessionIds],
          skippedRunningIds: [],
          skippedMissingIds: [],
          failedIds: [],
        };
      });

      const app = mountHeadlessApp(mods, {
        listSessions: async () => [s1, s2].filter((s) => !archived.has(s.id)),
        getSession: async (id: string) => makeEmptyDetail(id === s1.id ? s1 : s2),
        batchSetSessionArchived: batchSpy,
      });

      await app.drain();
      app.triggerSelectSessionFromSidebar(s1.id);
      await app.drain();
      expect(app.getLeftSidebarProps()?.activeSessionId).toBe(s1.id);

      const res = await app.getLeftSidebarProps()!.org.batchSetArchived!([s1.id, s2.id], true);
      await app.drain();
      expect(batchSpy).toHaveBeenCalledWith({ sessionIds: [s1.id, s2.id], archived: true });
      expect(res?.updatedIds).toEqual([s1.id, s2.id]);
      expect(app.getLeftSidebarProps()?.activeSessionId).toBeNull();
      expect(app.getLeftSidebarProps()?.sessions).toEqual([]);

      app.unmount();
    });
  });

  it('超过 200 条分片批量归档时，若后续分片抛错仍刷新列表并保留已成功分片的撤销入口', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const allSessions = Array.from({ length: 201 }, (_, idx) => makeSession(`sess-chunk-${idx}`, `会话 ${idx}`));
      const archived = new Set<string>();
      const batchSpy = vi.fn().mockImplementation(async (input: { sessionIds: string[]; archived: boolean; undoToken?: string }) => {
        if (input.archived && input.sessionIds.length === 1) {
          throw new Error('模拟第二片 IPC 异常');
        }
        for (const id of input.sessionIds) {
          if (input.archived) archived.add(id);
          else archived.delete(id);
        }
        return {
          archived: input.archived,
          undoToken: 'undo-chunk-1',
          updatedIds: [...input.sessionIds],
          skippedRunningIds: [],
          skippedMissingIds: [],
          failedIds: [],
        };
      });

      const app = mountHeadlessApp(mods, {
        listSessions: async () => allSessions.filter((s) => !archived.has(s.id)),
        getSession: async (id: string) => makeEmptyDetail(allSessions.find((s) => s.id === id) ?? allSessions[0]!),
        batchSetSessionArchived: batchSpy,
      });

      await app.drain();
      const result = await app.getLeftSidebarProps()!.org.batchSetArchived!(
        allSessions.map((s) => s.id),
        true,
      );
      await app.drain();

      expect(result?.updatedIds.length).toBe(200);
      expect(result?.failedIds).toEqual(['sess-chunk-200']);
      expect(result?.undoToken).toBe('undo-chunk-1');
      // 即使第二片抛错，来源窗口列表也必须刷新，只剩失败的那 1 条
      expect(app.getLeftSidebarProps()?.sessions.map((s) => s.id)).toEqual(['sess-chunk-200']);

      app.unmount();
    });
  });

  it('实时 turn.started 携带接续 requestId 时写入 detail.events，续跑完成即刻联动降噪', async () => {
    const { applyRunEventToDetail } = await import('../../src/renderer/src/utils/events');
    const { TURN_CONTINUATION_REQUEST_PREFIX } = await import('../../src/shared/contracts');
    const s = makeMiniSession('sess-live-evt');
    const baseDetail = {
      session: s,
      turns: [],
      messages: [],
      events: [],
      usage: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      approvalAudits: [],
      fileChanges: [],
      todos: [],
      goal: null,
      orchestrator: null,
      pendingPlanTeam: null,
      queuedMessages: [],
      draftAttachments: [],
      genuiPanels: [],
      messageFeedback: {},
    };
    const startedTurn = {
      id: 'turn-resumed-2',
      sessionId: s.id,
      seq: 2,
      status: 'running' as const,
      providerId: 'deepseek',
      modelId: 'gpt-4o',
      startedAt: '2026-12-08T08:05:00.000Z',
      endedAt: null,
      error: null,
    };
    const startEvent: RunEvent<'turn.started'> = {
      id: 'evt-start-cont',
      sessionId: s.id,
      turnId: startedTurn.id,
      seq: 1,
      callId: null,
      owner: { kind: 'main', id: null, label: null },
      type: 'turn.started',
      payload: {
        turn: startedTurn,
        requestId: `${TURN_CONTINUATION_REQUEST_PREFIX}turn-origin-1`,
      },
      createdAt: '2026-12-08T08:05:00.000Z',
    };
    const next = applyRunEventToDetail(baseDetail as never, startEvent);
    expect(next.turns.map((t) => t.id)).toEqual(['turn-resumed-2']);
    expect(next.events.some((e) => e.id === 'evt-start-cont' && e.type === 'turn.started')).toBe(true);
    // 幂等去重：重复事件不追加两次
    const deduped = applyRunEventToDetail(next, startEvent);
    expect(deduped.events.length).toBe(1);
  });

  it('命令面板点击「重启并接续」先落盘当前草稿与工作区布局，再调用 relaunchApp({ continueActiveRuns: true })', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const { CommandPalette } = await import('../../src/renderer/src/components/common/CommandPalette');
      const s1 = makeSession('sess-relaunch-order', '重启落盘顺序');
      const callOrder: string[] = [];
      const saveDraft = vi.fn().mockImplementation(async (input: { sessionId: string; text: string }) => {
        callOrder.push(`saveDraft:${input.sessionId}:${input.text}`);
        return { sessionId: input.sessionId, text: input.text, updatedAt: '2026-12-08T08:10:00.000Z' };
      });
      const relaunchApp = vi.fn().mockImplementation(async (input?: { continueActiveRuns?: boolean }) => {
        callOrder.push(`relaunchApp:${String(input?.continueActiveRuns)}`);
        return { relaunched: true };
      });

      const app = mountHeadlessApp(mods, {
        listSessions: async () => [s1],
        getSession: async () => makeEmptyDetail(s1),
        saveDraft,
        relaunchApp,
      });

      await app.drain();
      app.triggerSelectSessionFromSidebar(s1.id);
      await app.drain();

      const composerProps = app.getActiveComposerProps();
      expect(typeof composerProps?.onDraftChange).toBe('function');
      (composerProps!.onDraftChange as (text: string) => void)('重启前尚未发送的草稿');
      await app.drain();

      app.getLeftSidebarProps()?.onOpenCommandPalette?.({} as HTMLElement);
      await app.drain();

      const palette = findElementNode(app.tree(), (el) => el.type === CommandPalette);
      const entries = (palette?.props.entries ?? []) as Array<{ id: string; run: () => Promise<void> | void }>;
      const restartEntry = entries.find((item) => item.id === 'action:restart-continue');
      expect(restartEntry).toBeDefined();
      await restartEntry!.run();
      await app.drain();

      const saveIdx = callOrder.findIndex((item) => item.startsWith(`saveDraft:${s1.id}:重启前尚未发送的草稿`));
      const relaunchIdx = callOrder.indexOf('relaunchApp:true');
      expect(saveIdx).toBeGreaterThanOrEqual(0);
      expect(relaunchIdx).toBeGreaterThan(saveIdx);

      app.unmount();
    });
  });
});
