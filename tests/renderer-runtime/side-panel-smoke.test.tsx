import type * as ReactModule from 'react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  SideConversationPanel,
  clampFloatingPanelOffset,
} from '../../src/renderer/src/components/chat/SideConversationPanel';
import { TimelineJumpButton } from '../../src/renderer/src/components/chat/TimelineList';
import type { RunEvent, SendMessageInput, Session, SessionGoal } from '../../src/shared/contracts';
import { createEmptyDetail } from '../../src/renderer/src/services/app-session-helpers';
import { SESSION_PANEL_SHORTCUT_EVENT } from '../../src/renderer/src/services/shortcut-engine';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';
import {
  createHookRuntime,
  findElementNode,
  getActiveHookRuntime,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});
const parent: Session = {
  id: 'sess_main',
  projectId: null,
  title: '主会话标题',
  workspaceRoot: 'D:/ws',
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
  createdAt: '2026-11-17T00:00:00.000Z',
  updatedAt: '2026-11-17T00:00:00.000Z',
};

describe('SideConversationPanel smoke', () => {
  it('支线加载自己的用量和批注，跳过主会话的子代理快照', async () => {
    const branch: Session = { ...parent, id: 'branch', kind: 'side', parentSessionId: parent.id };
    const detail = { ...createEmptyDetail(branch), btwPrefixTurnSeq: 0 };
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const listRuns = vi.fn(async (_sid: string) => []);
    const listUsage = vi.fn(async (_sid: string) => null);
    const teamBySession = vi.fn(async (_sid: string) => null);
    globalThis.window = {
      jiushililu: {
        listSideSessions: async () => [branch],
        getSession: async (sid: string) => sid === branch.id ? detail : null,
        subagentListRuns: listRuns,
        subagentListUsage: listUsage,
        listSessions: async () => [parent, branch],
        teamGetBySession: teamBySession,
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as Window & typeof globalThis;
    const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
      parentSession: parent, embedded: true,
      providers: [], modelMetadata: [], modelReference: null,
      initialProviderId: null, initialModelId: null, initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
    };
    const render = () => {
      harness.beginRender();
      const tree = (SideConversationPanel as unknown as { render: (p: typeof props, ref: null) => ReactModule.ReactNode }).render(props, null);
      harness.flushEffects();
      return tree;
    };
    try {
      setActiveHookRuntime(harness.runtime);
      render();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      render();
      await Promise.resolve();
      expect(listRuns).toHaveBeenCalledExactlyOnceWith(branch.id);
      expect(listUsage).toHaveBeenCalledExactlyOnceWith(branch.id);
      expect(teamBySession).toHaveBeenCalledExactlyOnceWith(branch.id);
      const tree = render();
      const timeline = findElementNode(tree, el => typeof el.props.onCreateAnnotation === 'function');
      expect(timeline?.props.sessionId).toBe(branch.id);
      expect(timeline?.props.annotations).toEqual([]);
      const renderJump = timeline?.props.renderJumpButton as (
        visible: boolean, onJump: () => void, meta?: { direction: 'up' | 'down'; label: string },
      ) => React.ReactNode;
      expect(renderJump(false, () => {})).toBeNull();
      const onJump = vi.fn();
      const jump = renderJump(true, onJump, { direction: 'up', label: '跳到上一条消息' });
      const jumpButtonEl = findElementNode(jump, el => el.type === TimelineJumpButton);
      expect(jumpButtonEl).not.toBeNull();
      expect(jumpButtonEl?.props.variant).toBeUndefined();
      expect(jumpButtonEl?.props.direction).toBe('up');
      expect(jumpButtonEl?.props.label).toBe('跳到上一条消息');
      (jumpButtonEl?.props.onJump as () => void)();
      expect(onJump).toHaveBeenCalledTimes(1);
      const jumpHtml = renderToString(jump);
      expect(jumpHtml).toContain('rounded-full');
      expect(jumpHtml).toContain('bg-[var(--bg-elevated)]');
      expect(jumpHtml).toContain('aria-label="跳到上一条消息"');
      expect(jumpHtml).not.toContain('control-info');
      expect(jumpHtml).not.toContain('--status-info');
      const defaultDown = findElementNode(renderJump(true, onJump), el => el.type === TimelineJumpButton);
      expect(defaultDown?.props.direction).toBe('down');
      expect(defaultDown?.props.label).toBe('回到底部');
      const closeConfirm = findElementNode(tree, el => typeof el.props.open === 'boolean' && el.props.title === '收起侧边对话？');
      expect(closeConfirm).not.toBeNull();
      expect(findElementNode(closeConfirm?.props.footer as React.ReactNode, el => el.props.children === '继续对话')?.props.variant).toBe('ghost');
    } finally {
      harness.cleanupEffects();
      setActiveHookRuntime(originalRuntime);
      globalThis.window = originalWindow;
    }
  });


  it('主会话分栏顶栏按 reserveWindowControls 在顶行避让与子顶栏无拖拽间切换', async () => {
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    globalThis.window = {
      jiushililu: {
        getSession: async () => createEmptyDetail(parent),
        listSessions: async () => [parent],
        listSideSessions: async () => [],
      },
      addEventListener: () => undefined, removeEventListener: () => undefined,
      setTimeout: () => 1, clearTimeout: () => undefined,
    } as unknown as Window & typeof globalThis;
    const headerOf = (reserveWindowControls: boolean) => {
      const harness = createHookRuntime();
      try {
        const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
          parentSession: parent, embedded: true, mainConversation: true, reserveWindowControls,
          providers: [], modelMetadata: [], modelReference: null,
          initialProviderId: null, initialModelId: null, initialReasoningEffort: null,
          reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
          onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
        };
        setActiveHookRuntime(harness.runtime);
        harness.beginRender();
        const tree = (SideConversationPanel as unknown as { render: (p: typeof props, ref: null) => ReactModule.ReactNode }).render(props, null);
        harness.flushEffects();
        return findElementNode(tree, el => el.type === 'div' &&
          String(el.props.className ?? '').includes('justify-between') &&
          String(el.props.className ?? '').includes('px-3'));
      } finally {
        harness.cleanupEffects();
      }
    };
    try {
      const topRow = headerOf(true);
      expect(topRow).not.toBeNull();
      expect(String(topRow!.props.className)).toContain('window-topbar');
      expect(String(topRow!.props.className)).not.toContain('chat-sub-header');
      expect(topRow!.props['data-window-controls']).toBe('');
      expect(String(topRow!.props.className)).not.toContain('py-1.5');

      const subRow = headerOf(false);
      expect(subRow).not.toBeNull();
      expect(String(subRow!.props.className)).toContain('chat-sub-header');
      expect(String(subRow!.props.className)).not.toContain('window-topbar');
      expect(subRow!.props['data-window-controls']).toBeUndefined();
      expect(String(subRow!.props.className)).not.toContain('py-1.5');
    } finally {
      setActiveHookRuntime(originalRuntime);
      globalThis.window = originalWindow;
    }
  });

  it('分栏 /team 不发空消息，叠加 /goal 和技能时沿真实发送入口保留两者', async () => {
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const send = vi.fn(async (_input: SendMessageInput) => ({}));
    const start = vi.fn(async () => ({ status: 'ready', session: parent }));
    const open = vi.fn(async () => ({}));
    const stage = vi.fn(async () => null);
    let session = parent;
    globalThis.window = {
      jiushililu: {
        getSession: async () => createEmptyDetail(session),
        commandListOverview: async () => ({ commands: [
          { id: 'builtin:team', command: 'team', source: 'builtin', executionKind: 'action', actionId: 'open_team', enabled: true, shadowedBy: null },
          { id: 'builtin:goal', command: 'goal', source: 'builtin', executionKind: 'action', actionId: 'set_goal', enabled: true, shadowedBy: null },
          { id: 'skill:check', command: 'check', source: 'skill', executionKind: 'skill', skillSlug: 'check', enabled: true, shadowedBy: null },
        ], issues: [] }),
        send, collaborationStart: start, workbenchLayoutAddTab: open, setPendingPlanTeam: stage,
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as Window & typeof globalThis;
    const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
      parentSession: parent, mainConversation: true, embedded: true,
      providers: [{ id: 'p', hasApiKey: true, baseUrl: 'https://example.test' }] as typeof props.providers,
      modelMetadata: [], modelReference: null, initialProviderId: 'p', initialModelId: 'm', initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
    };
    const render = () => {
      harness.beginRender();
      const tree = (SideConversationPanel as unknown as { render: (p: typeof props, ref: null) => ReactModule.ReactNode }).render(props, null);
      harness.flushEffects();
      return findElementNode(tree, (el) => typeof el.props.onSend === 'function');
    };
    try {
      setActiveHookRuntime(harness.runtime);
      render();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      const submit = (render()!.props.onSend as (text: string) => Promise<void>);
      await submit('/team');
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'team', sessionId: parent.id }));
      expect(start).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      await submit('/goal /team /check 完成校对');
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: parent.id }));
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: parent.id, modeIntent: { mode: 'goal', objective: '完成校对' }, forcedSkillSlugs: ['check'],
      }));

      session = { ...parent, workMode: 'plan' };
      await submit('/goal /team /check 等待批准');
      expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: parent.id }));
      expect(start).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ modeIntent: { mode: 'plan', objective: '等待批准' } }));
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      setActiveHookRuntime(originalRuntime);
      harness.cleanupEffects();
      globalThis.window = originalWindow;
    }
  });

  it('分栏 Goal 控制词保留目标正文，无模型时也能暂停、继续与清除', async () => {
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    let session: Session = { ...parent, workMode: 'goal' };
    let goal = { objective: '完成文档校对', status: 'active', continuation: true } as SessionGoal | null;
    const send = vi.fn();
    const setSessionGoal = vi.fn(async (input: { objective: string | null; status?: SessionGoal['status']; continuation?: boolean }) => {
      goal = input.objective === null ? null : { ...goal!, ...input, objective: input.objective };
      return goal;
    });
    const setWorkMode = vi.fn(async (input: { mode: Session['workMode'] }) => {
      session = { ...session, workMode: input.mode };
      return session;
    });
    globalThis.window = {
      jiushililu: {
        getSession: async () => ({ ...createEmptyDetail(session), goal }),
        commandListOverview: async () => ({ commands: [{
          command: 'goal', source: 'builtin', executionKind: 'action', actionId: 'set_goal', enabled: true, shadowedBy: null,
        }], issues: [] }),
        send, setSessionGoal, setWorkMode,
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as Window & typeof globalThis;
    const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
      parentSession: parent, mainConversation: true, embedded: true,
      providers: [], modelMetadata: [], modelReference: null,
      initialProviderId: null, initialModelId: null, initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
    };
    const render = () => {
      harness.beginRender();
      const tree = (SideConversationPanel as unknown as { render: (p: typeof props, ref: null) => ReactModule.ReactNode }).render(props, null);
      harness.flushEffects();
      return findElementNode(tree, el => typeof el.props.onSend === 'function');
    };
    try {
      setActiveHookRuntime(harness.runtime);
      render();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      const composer = render();
      expect(composer?.props.goal).toMatchObject({ status: 'active', objective: '完成文档校对' });
      const submit = (text: string) => (render()!.props.onSend as (text: string) => Promise<void>)(text);
      await submit('/goal pause');
      expect(goal).toMatchObject({ objective: '完成文档校对', status: 'paused', continuation: false });
      await submit('/goal resume');
      expect(goal).toMatchObject({ objective: '完成文档校对', status: 'active', continuation: true });
      await submit('/goal pause');
      (render()!.props.onToggleGoalContinuation as (next: boolean) => void)(true);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(setSessionGoal).toHaveBeenLastCalledWith({
        sessionId: parent.id, objective: '完成文档校对', status: 'active', continuation: true,
      });
      expect(goal).toMatchObject({ objective: '完成文档校对', status: 'active', continuation: true });
      await submit('/goal clear');
      expect(goal).toBeNull();
      expect(setWorkMode).toHaveBeenCalledExactlyOnceWith({ sessionId: parent.id, mode: 'chat' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      setActiveHookRuntime(originalRuntime);
      harness.cleanupEffects();
      globalThis.window = originalWindow;
    }
  });

  it('分栏收到异步 session.goal_changed 立即退场且不被慢返回 turn.completed 旧快照回卷，同模式出队新目标即时可见', async () => {
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    let listener: ((event: Record<string, unknown>) => void) | null = null;
    const activeGoal: SessionGoal = {
      objective: '分栏异步目标',
      status: 'active',
      continuation: true,
      rounds: 1,
      maxRounds: 10,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z',
    };
    const session: Session = { ...parent, workMode: 'goal' };
    let resolveStaleRefresh: (() => void) | null = null;
    let getSessionCalls = 0;
    globalThis.window = {
      jiushililu: {
        getSession: async () => {
          getSessionCalls += 1;
          if (getSessionCalls === 1) return { ...createEmptyDetail(session), goal: activeGoal };
          await new Promise<void>((resolve) => { resolveStaleRefresh = resolve; });
          // 故意返回异步验证器完成前的旧快照（active + goal）。
          return { ...createEmptyDetail(session), goal: activeGoal };
        },
        ensureSessionEvents: async () => undefined,
        subscribe: (_id: string, cb: (event: Record<string, unknown>) => void) => {
          listener = cb;
          return () => { listener = null; };
        },
        commandListOverview: async () => ({ commands: [], issues: [] }),
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as Window & typeof globalThis;
    const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
      parentSession: parent, mainConversation: true, embedded: true,
      providers: [], modelMetadata: [], modelReference: null,
      initialProviderId: null, initialModelId: null, initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
    };
    const render = () => {
      harness.beginRender();
      const tree = (SideConversationPanel as unknown as { render: (p: typeof props, ref: null) => ReactModule.ReactNode }).render(props, null);
      harness.flushEffects();
      return findElementNode(tree, (el) => typeof el.props.onSend === 'function');
    };
    try {
      setActiveHookRuntime(harness.runtime);
      render();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(render()?.props).toMatchObject({ workMode: 'goal', goal: expect.objectContaining({ status: 'active' }) });
      expect(listener).toBeTypeOf('function');

      // 1. 先触发 turn.completed 发起慢 getSession，随后宿主推送异步验证完成后的 session.goal_changed。
      listener!({
        id: 'evt_done_turn', seq: 1, sessionId: parent.id, turnId: 'turn_1', callId: null,
        owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:01Z',
        type: 'turn.completed',
        payload: { turn: { id: 'turn_1', sessionId: parent.id, seq: 1, status: 'completed', providerId: 'p', modelId: 'm', createdAt: '', startedAt: '', endedAt: '' } },
      });
      listener!({
        id: 'evt_goal_done', seq: 2, sessionId: parent.id, turnId: null, callId: null,
        owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:02Z',
        type: 'session.goal_changed',
        payload: { goal: { ...activeGoal, status: 'done' }, workMode: 'chat' },
      });
      expect(render()?.props).toMatchObject({ workMode: 'chat', goal: expect.objectContaining({ status: 'done' }) });

      // 2. 放行先发的旧 getSession 回执，确认不会把已完成目标回卷为 active + goal。
      expect(resolveStaleRefresh).toBeTypeOf('function');
      resolveStaleRefresh!();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(render()?.props).toMatchObject({ workMode: 'chat', goal: expect.objectContaining({ status: 'done' }) });

      // 3. 同模式下（已在 plan）排队出队新目标时，轮次仍在运行中就应同步出目标正文。
      listener!({
        id: 'evt_plan_mode', seq: 3, sessionId: parent.id, turnId: null, callId: null,
        owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:03Z',
        type: 'session.goal_changed',
        payload: { goal: null, workMode: 'plan' },
      });
      listener!({
        id: 'evt_plan_goal_queued', seq: 4, sessionId: parent.id, turnId: 'turn_2', callId: null,
        owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:04Z',
        type: 'session.goal_changed',
        payload: { goal: { ...activeGoal, objective: '同模式出队新目标' }, workMode: 'plan' },
      });
      expect(render()?.props).toMatchObject({
        workMode: 'plan',
        goal: expect.objectContaining({ objective: '同模式出队新目标', status: 'active', continuation: true }),
      });
    } finally {
      setActiveHookRuntime(originalRuntime);
      harness.cleanupEffects();
      globalThis.window = originalWindow;
    }
  });

  it('分栏通过真实发送入口收尾时，挂起的 refreshDetail 旧快照不会复活已退场的 Goal 仪表盘', async () => {
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    let listener: ((event: Record<string, unknown>) => void) | null = null;
    const activeGoal: SessionGoal = {
      objective: '发送收尾竞态目标',
      status: 'active',
      continuation: true,
      rounds: 0,
      maxRounds: 10,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z',
    };
    const session: Session = { ...parent, workMode: 'goal' };
    let resolveFinallyRefresh: (() => void) | null = null;
    let getSessionCalls = 0;
    const send = vi.fn(async () => ({ accepted: true }));
    globalThis.window = {
      jiushililu: {
        getSession: async () => {
          getSessionCalls += 1;
          if (getSessionCalls === 1) return { ...createEmptyDetail(session), goal: activeGoal };
          await new Promise<void>((resolve) => { resolveFinallyRefresh = resolve; });
          return { ...createEmptyDetail(session), goal: activeGoal };
        },
        ensureSessionEvents: async () => undefined,
        subscribe: (_id: string, cb: (event: Record<string, unknown>) => void) => {
          listener = cb;
          return () => { listener = null; };
        },
        commandListOverview: async () => ({ commands: [], issues: [] }),
        send,
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as Window & typeof globalThis;
    const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
      parentSession: parent, mainConversation: true, embedded: true,
      providers: [{ id: 'p1', name: 'P1', protocol: 'openai-compatible', baseUrl: 'https://x.invalid/v1', defaultModelId: 'm1', models: ['m1'], hasApiKey: true, updatedAt: '' }],
      modelMetadata: [], modelReference: null,
      initialProviderId: 'p1', initialModelId: 'm1', initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
    };
    const render = () => {
      harness.beginRender();
      const tree = (SideConversationPanel as unknown as { render: (p: typeof props, ref: null) => ReactModule.ReactNode }).render(props, null);
      harness.flushEffects();
      return findElementNode(tree, (el) => typeof el.props.onSend === 'function');
    };
    try {
      setActiveHookRuntime(harness.runtime);
      render();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(render()?.props).toMatchObject({ workMode: 'goal', goal: expect.objectContaining({ status: 'active' }) });
      const submitPromise = (render()!.props.onSend as (text: string) => Promise<void>)('继续推进');
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(1);
      // 此时 handleSend 的 finally 已发起 refreshDetail(id) 并挂在 getSession 上。
      expect(resolveFinallyRefresh).toBeTypeOf('function');

      // 在慢回执返回前，宿主发出异步验证完成后的 session.goal_changed(done + chat)。
      listener!({
        id: 'evt_side_goal_done', seq: 9, sessionId: parent.id, turnId: null, callId: null,
        owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T00:00:09Z',
        type: 'session.goal_changed',
        payload: { goal: { ...activeGoal, status: 'done' }, workMode: 'chat' },
      });
      expect(render()?.props).toMatchObject({ workMode: 'chat', goal: expect.objectContaining({ status: 'done' }) });

      // 放行 finally 里的旧 refreshDetail 回执，验证不会复活 active + goal 仪表盘。
      resolveFinallyRefresh!();
      await submitPromise;
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(render()?.props).toMatchObject({ workMode: 'chat', goal: expect.objectContaining({ status: 'done' }) });
    } finally {
      setActiveHookRuntime(originalRuntime);
      harness.cleanupEffects();
      globalThis.window = originalWindow;
    }
  });

  it('renders dialog shell with title, close button and loading state', () => {
    const html = renderToString(
      React.createElement(SideConversationPanel, {
        parentSession: parent,
        providers: [],
        modelMetadata: [],
        modelReference: null,
        initialProviderId: null,
        initialModelId: null,
        initialReasoningEffort: null,
        reasoningSliderEffect: 'minimal',
        reducedMotion: false,
        viewportWidth: 1280,
        onOpenProviderSettings: () => undefined,
        onOpenFileDiff: () => undefined,
        onRequestClose: () => undefined,
      }),
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('侧边对话');
    expect(html).toContain('关闭侧边对话');
    expect(html).toContain('正在准备侧边对话');
    expect(html).toContain('跟随「主会话标题」');
    expect(html).toContain('aria-modal="true"');
  });

  it('renders the side panel in English with the original parent title', () => {
    const previousLocale = getLocale();
    try {
      setActiveLocale('en-US');
      const html = renderToString(
        <SideConversationPanel
          parentSession={parent}
          providers={[]}
          modelMetadata={[]}
          modelReference={null}
          initialProviderId={null}
          initialModelId={null}
          initialReasoningEffort={null}
          reasoningSliderEffect="minimal"
          reducedMotion={false}
          viewportWidth={1280}
          onOpenProviderSettings={() => undefined}
          onOpenFileDiff={() => undefined}
          onRequestClose={() => undefined}
        />,
      );
      expect(html).toContain('role="dialog"');
      expect(html).toContain('Close side conversation');
      expect(html).toContain('Preparing side conversation…');
      expect(html).toContain('Follows “主会话标题”');
    } finally {
      setActiveLocale(previousLocale);
    }
  });

  it('fills available width in narrow viewport and drops the drag handle', () => {
    const html = renderToString(
      React.createElement(SideConversationPanel, {
        parentSession: parent,
        providers: [],
        modelMetadata: [],
        modelReference: null,
        initialProviderId: null,
        initialModelId: null,
        initialReasoningEffort: null,
        reasoningSliderEffect: 'minimal',
        reducedMotion: false,
        viewportWidth: 560,
        onOpenProviderSettings: () => undefined,
        onOpenFileDiff: () => undefined,
        onRequestClose: () => undefined,
      }),
    );
    expect(html).toContain('left:8px');
    expect(html).toContain('right:8px');
    expect(html).not.toContain('调整侧边对话宽度');
    expect(html).not.toContain('拖动侧边对话');
  });

  it('keeps a resizable, draggable island on wide viewports and stays below the native controls band', () => {
    const html = renderToString(
      React.createElement(SideConversationPanel, {
        parentSession: parent,
        providers: [],
        modelMetadata: [],
        modelReference: null,
        initialProviderId: null,
        initialModelId: null,
        initialReasoningEffort: null,
        reasoningSliderEffect: 'minimal',
        reducedMotion: false,
        viewportWidth: 1280,
        onOpenProviderSettings: () => undefined,
        onOpenFileDiff: () => undefined,
        onRequestClose: () => undefined,
      }),
    );
    expect(html).toContain('width:420px');
    // 顶框与顶栏高度之下起浮，不压原生三键覆盖区（138×34）。
    expect(html).toContain('calc(var(--topbar-h) + 8px)');
    expect(html).toContain('调整侧边对话宽度');
    expect(html).toContain('拖动侧边对话位置');
  });

  it('clamps floating drag and keyboard movement strictly below the window frame', () => {
    const up = clampFloatingPanelOffset({
      baseLeft: 852,
      baseTop: 82,
      width: 420,
      height: 732,
      viewportWidth: 1280,
      viewportHeight: 822,
      frameHeight: 34,
      nextX: 0,
      nextY: -500,
    });
    expect(up.y).toBe(-40);
    expect(82 + up.y).toBe(42);

    const tallerFrameUp = clampFloatingPanelOffset({
      baseLeft: 852,
      baseTop: 84,
      width: 420,
      height: 730,
      viewportWidth: 1280,
      viewportHeight: 822,
      frameHeight: 36,
      nextX: 0,
      nextY: -500,
    });
    expect(tallerFrameUp.y).toBe(-40);
    expect(84 + tallerFrameUp.y).toBe(44);

    const downRight = clampFloatingPanelOffset({
      baseLeft: 852,
      baseTop: 82,
      width: 420,
      height: 732,
      viewportWidth: 1280,
      viewportHeight: 822,
      frameHeight: 34,
      nextX: 500,
      nextY: 500,
    });
    expect(downRight).toEqual({ x: 0, y: 0 });

    const farLeft = clampFloatingPanelOffset({
      baseLeft: 852,
      baseTop: 82,
      width: 420,
      height: 732,
      viewportWidth: 1280,
      viewportHeight: 822,
      frameHeight: 34,
      nextX: -1200,
      nextY: 0,
    });
    expect(852 + farLeft.x).toBe(8);
  });

  it('支线草稿写失败时仍停在原页签，保存成功后才切签', async () => {
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const side = (id: string, title: string): Session => ({
      ...parent, id, title, kind: 'side', parentSessionId: parent.id, permissionMode: 'readOnly',
    });
    const first = side('first', '支线一');
    const second = side('second', '支线二');
    const getSession = vi.fn(async (id: string) => ({ ...createEmptyDetail(id === first.id ? first : second), btwPrefixTurnSeq: 0 }));
    const saveDraft = vi.fn().mockRejectedValueOnce(new Error('write failed')).mockResolvedValue(undefined);
    const listeners = new Map<string, Set<(event: RunEvent) => void>>();
    const send = vi.fn().mockResolvedValue(undefined);
    const resolveBtwHandback = vi.fn().mockResolvedValue(undefined);
    const onHandbackInserted = vi.fn();
    globalThis.window = {
      jiushililu: {
        listSideSessions: async () => [first, second], getSession, saveDraft, send, resolveBtwHandback,
        subscribe: (id: string, listener: (event: RunEvent) => void) => {
          const group = listeners.get(id) ?? new Set();
          listeners.set(id, group);
          group.add(listener);
          return () => group.delete(listener);
        },
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: vi.fn(),
    } as unknown as Window & typeof globalThis;
    const view = {
      parentSession: parent, request: { sessionId: first.id }, embedded: true,
      providers: [{ id: 'p', hasApiKey: true, defaultModelId: 'm' }] as ReactModule.ComponentProps<typeof SideConversationPanel>['providers'],
      modelMetadata: [], modelReference: null, initialProviderId: 'p', initialModelId: 'm', initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal' as const, reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {}, onHandbackInserted,
    };
    const render = () => {
      harness.beginRender();
      const tree = (SideConversationPanel as unknown as { render: (props: typeof view, ref: null) => ReactModule.ReactNode }).render(view, null);
      harness.flushEffects();
      return tree;
    };
    const drain = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const composer = (tree: ReactModule.ReactNode) => findElementNode(tree, el => typeof el.props.onDraftChange === 'function');
    const click = (tree: ReactModule.ReactNode, predicate: Parameters<typeof findElementNode>[1]) => {
      const button = findElementNode(tree, el => typeof el.props.onClick === 'function' && predicate(el));
      expect(button).not.toBeNull();
      (button!.props.onClick as () => void)();
    };
    try {
      setActiveHookRuntime(harness.runtime);
      render();
      await drain();
      const initial = render();
      const input = composer(initial)!;
      expect(input.props.sessionId).toBe(first.id);
      expect(input.props.allowReadOnlyPermission).toBe(true);
      (input.props.onDraftChange as (value: string) => void)('未保存的支线草稿');
      click(initial, el => el.props.title === second.title);
      await drain();
      const failed = render();
      expect(saveDraft).toHaveBeenCalledWith({ sessionId: first.id, text: '未保存的支线草稿' });
      expect(composer(failed)?.props.draft).toBe('未保存的支线草稿');
      expect(getSession).not.toHaveBeenCalledWith(second.id);
      expect(findElementNode(failed, el => String(el.props.children).includes('草稿保存失败'))).not.toBeNull();

      click(failed, el => el.props.title === second.title);
      await drain();
      render();
      await drain();
      const switched = render();
      expect(composer(switched)?.props.sessionId).toBe(second.id);
      click(switched, el => el.props.title === '下次直接发送时携带主对话最新进展');
      const synced = render();
      const sendFromSide = composer(synced)!.props.onSend as (text: string) => Promise<void>;
      await sendFromSide('跟进主线');
      const nextInput = composer(render())!;
      await (nextInput.props.onSend as (text: string) => Promise<void>)('普通追问');
      expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({ sessionId: second.id, includeBtwParentProgress: true }));
      expect(send.mock.calls[1]?.[0]).not.toHaveProperty('includeBtwParentProgress');

      const proposal = { id: 'proposal-1', parentSessionId: parent.id, title: '回传建议', summary: '主对话需要核对权限', nextStep: null };
      for (const listener of listeners.get(second.id) ?? []) {
        listener({ type: 'btw.handback_proposed', payload: proposal } as RunEvent);
      }
      const proposed = render();
      expect(findElementNode(proposed, el => el.props.children === proposal.summary)).not.toBeNull();
      click(proposed, el => Array.isArray(el.props.children) && el.props.children.includes('带回主对话'));
      await drain();
      expect(resolveBtwHandback).toHaveBeenCalledExactlyOnceWith({ sessionId: second.id, proposalId: proposal.id, decision: 'insert_draft' });
      expect(onHandbackInserted).toHaveBeenCalledExactlyOnceWith(proposal);
      expect(window.dispatchEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'jsll:composer-handback' }));
      expect(findElementNode(render(), el => el.props.children === proposal.summary)).toBeNull();
    } finally {
      harness.cleanupEffects();
      setActiveHookRuntime(originalRuntime);
      globalThis.window = originalWindow;
    }
  });

  it('键盘方向键与鼠标拖拽事件均真实走顶框限位，不会压入 40px 顶栏', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    const windowListeners = new Map<string, Set<(e: unknown) => void>>();
    let frame: (() => void) | undefined;
    const requestAnimationFrame = vi.fn((callback: () => void) => { frame = callback; return 1; });
    let simulatedX = 0;
    let simulatedY = 0;
    const panel = Object.assign(new EventTarget(), {
      getBoundingClientRect: () => ({ left: 852 + simulatedX, top: 88 + simulatedY, width: 420, height: 732 }),
      querySelector: () => null,
    });
    const shortcut = new CustomEvent(SESSION_PANEL_SHORTCUT_EVENT, { detail: 'session.toggleVoice' });
    const readShortcut = vi.spyOn(shortcut, 'detail', 'get');

    (globalThis as { window?: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 822,
      requestAnimationFrame,
      cancelAnimationFrame: () => { frame = undefined; },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        windowListeners.get(type)?.delete(fn);
      },
      getComputedStyle: () => ({
        getPropertyValue: (prop: string) => (prop === '--topbar-h' ? '40px' : ''),
      }),
      setTimeout: () => 0,
      clearTimeout: () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined,
    };
    (globalThis as { document?: unknown }).document = {
      querySelector: (selector: string) =>
        selector === '.window-topbar[data-window-controls]' ? { getBoundingClientRect: () => ({ height: 40 }) } : null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const props = {
      parentSession: parent,
      providers: [],
      modelMetadata: [],
      modelReference: null,
      initialProviderId: null,
      initialModelId: null,
      initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal' as const,
      reducedMotion: false,
      viewportWidth: 1280,
      onOpenProviderSettings: () => undefined,
      onOpenFileDiff: () => undefined,
      onRequestClose: () => undefined,
    };

    try {
      setActiveHookRuntime(harness.runtime);
      const renderTree = () => {
        harness.beginRender();
        const tree = (
          SideConversationPanel as unknown as {
            render: (p: typeof props, r: unknown) => ReactModule.ReactElement<Record<string, unknown>>;
          }
        ).render(props, null);
        const section = findElementNode(tree, (el) => el.type === 'section');
        expect(section).not.toBeNull();
        const style = section!.props?.style as Record<string, unknown> | undefined;
        const transform = typeof style?.transform === 'string' ? style.transform : '';
        const match = /translate\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px\)/.exec(transform);
        if (match) {
          simulatedX = Number(match[1]);
          simulatedY = Number(match[2]);
        }
        if (section?.props?.ref && typeof section.props.ref === 'object') {
          (section.props.ref as { current: unknown }).current = panel;
        }
        harness.flushEffects();
        return { tree, section: section!, transform };
      };

      const first = renderTree();
      expect(first.transform).toBe('translate(0px, 0px)');
      panel.dispatchEvent(shortcut);
      expect(readShortcut).toHaveBeenCalledTimes(1);

      const handle1 = findElementNode(
        first.tree,
        (el) => el.props?.['aria-label'] === '拖动侧边对话位置，可用方向键移动',
      );
      expect(handle1).not.toBeNull();

      // 连续用 Shift+ArrowUp 上移（单步 -64px），若未走限位会算出 translate(0px, -64px) 压进 40px 顶栏
      (handle1!.props.onKeyDown as (e: unknown) => void)({
        key: 'ArrowUp',
        shiftKey: true,
        preventDefault: vi.fn(),
      });
      const afterKey1 = renderTree();
      expect(afterKey1.transform).toBe('translate(0px, -40px)');

      const handle2 = findElementNode(
        afterKey1.tree,
        (el) => el.props?.['aria-label'] === '拖动侧边对话位置，可用方向键移动',
      );
      (handle2!.props.onKeyDown as (e: unknown) => void)({
        key: 'ArrowUp',
        shiftKey: true,
        preventDefault: vi.fn(),
      });
      const afterKey2 = renderTree();
      expect(afterKey2.transform).toBe('translate(0px, -40px)');

      // 按鼠标向下拖回初始态，再向上大幅度越界拖拽验证鼠标 onMove 同样严格锁在 40+8=48px 下
      const handle3 = findElementNode(
        afterKey2.tree,
        (el) => el.props?.['aria-label'] === '拖动侧边对话位置，可用方向键移动',
      );
      (handle3!.props.onMouseDown as (e: unknown) => void)({
        clientX: 900,
        clientY: 120,
        preventDefault: vi.fn(),
      });
      renderTree();
      const moveListeners = [...(windowListeners.get('mousemove') ?? [])];
      expect(moveListeners.length).toBeGreaterThanOrEqual(1);
      for (const listener of moveListeners) {
        listener({ clientX: 120, clientY: 200 });
        listener({ clientX: 900, clientY: -200 });
      }
      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
      frame?.();
      const afterDrag = renderTree();
      expect(afterDrag.transform).toBe('translate(0px, -40px)');

      for (const listener of [...(windowListeners.get('mouseup') ?? [])]) {
        listener({});
      }
      harness.cleanupEffects();
      panel.dispatchEvent(shortcut);
      expect(readShortcut).toHaveBeenCalledTimes(1);
    } finally {
      setActiveHookRuntime(prevRuntime);
      harness.cleanupEffects();
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });

  it('侧聊真实渲染把 outputMotion 与三项阅读偏好原样传给内部 TimelineList', async () => {
    const branch: Session = { ...parent, id: 'branch-motion', kind: 'side', parentSessionId: parent.id };
    const detail = { ...createEmptyDetail(branch), btwPrefixTurnSeq: 0 };
    const originalWindow = globalThis.window;
    const originalRuntime = getActiveHookRuntime();
    const harness = createHookRuntime();
    globalThis.window = {
      jiushililu: {
        getSession: async () => detail,
        listSideSessions: async () => [branch],
        listSessions: async () => [parent, branch],
        teamGetBySession: async () => null,
      },
      setTimeout: () => 1, clearTimeout: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as Window & typeof globalThis;
    const base: ReactModule.ComponentProps<typeof SideConversationPanel> = {
      parentSession: parent, embedded: true,
      providers: [], modelMetadata: [], modelReference: null,
      initialProviderId: null, initialModelId: null, initialReasoningEffort: null,
      reasoningSliderEffect: 'minimal', reducedMotion: true, viewportWidth: 1280,
      onOpenProviderSettings: () => {}, onOpenFileDiff: () => {}, onRequestClose: () => {},
    };
    const motion = {
      preset: 'custom', bubbleEnter: 'none', waitingIndicator: 'dot', streamTextFade: 'soft', artifactReady: 'glow',
    } as const;
    try {
      setActiveHookRuntime(harness.runtime);
      harness.beginRender();
      (SideConversationPanel as unknown as { render: (p: typeof base, ref: null) => unknown }).render(base, null);
      harness.flushEffects();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      const variants = [
        { outputMotion: motion, workingStatusStyle: 'minimal' as const, showTodoCardInTimeline: false, reducedMotion: false },
        { outputMotion: { preset: 'minimal' as const, bubbleEnter: 'none' as const, waitingIndicator: 'none' as const,
          streamTextFade: 'none' as const, artifactReady: 'none' as const },
          workingStatusStyle: 'lively' as const, showTodoCardInTimeline: true, reducedMotion: true },
      ];
      for (const variant of variants) {
        harness.beginRender();
        const tree = (SideConversationPanel as unknown as {
          render: (p: typeof base, ref: null) => ReactModule.ReactNode;
        }).render({ ...base, ...variant }, null);
        harness.flushEffects();
        const timeline = findElementNode(tree, el => typeof el.props.onCreateAnnotation === 'function');
        expect(timeline).not.toBeNull();
        expect(timeline!.props.outputMotion).toEqual(variant.outputMotion);
        expect(timeline!.props.workingStatusStyle).toBe(variant.workingStatusStyle);
        expect(timeline!.props.showTodoCardInTimeline).toBe(variant.showTodoCardInTimeline);
        expect(timeline!.props.reducedMotion).toBe(variant.reducedMotion);
      }
    } finally {
      harness.cleanupEffects();
      setActiveHookRuntime(originalRuntime);
      globalThis.window = originalWindow;
    }
  });
});
