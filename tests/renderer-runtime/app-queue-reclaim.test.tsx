import type * as ReactModule from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SideConversationPanel } from '../../src/renderer/src/components/chat/SideConversationPanel';
import type {
  CollaborationSelection,
  ProviderConfigPublic,
  QueuedMessageRecord,
  RunEvent,
  SessionDetail,
} from '../../src/shared/contracts';
import { extractUserMessageMeta } from '@shared/composer-chips';
import { createEmptyWorkbenchLayout } from '@shared/workbench-window';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import {
  createHookRuntime,
  findElementNode,
  setActiveHookRuntime,
} from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

describe('App 输入守卫、引导排队与两阶段取回', () => {
  it('空白页 /team 直发以真实组队结果建立会话，保留预选团队并打开看板', async () => {
    for (const preset of [false, true]) {
      await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const session = makeSession('team-first-send', '团队首发');
        const start = vi.fn(async () => ({ status: 'ready', session }));
        const create = vi.fn(async () => session);
        const send = vi.fn(async (_input: { text: string }) => ({}));
        const layout = createEmptyWorkbenchLayout();
        const open = vi.fn(async () => layout);
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [session], getSession: async () => makeEmptyDetail(session),
          createSession: create, collaborationStart: start, send, workbenchLayoutAddTab: open,
          workbenchLayoutGet: async () => layout,
          onWorkbenchLayout: () => () => {},
          workbenchLayoutPatchMain: async () => layout,
          commandListOverview: async () => ({ commands: [{
            id: 'builtin:team', command: 'team', source: 'builtin', executionKind: 'action', actionId: 'open_team', enabled: true, shadowedBy: null,
          }], issues: [] }),
        });
        await app.drain();
        const selection: CollaborationSelection = { kind: 'team', title: '指定团队', templateId: 'selected-team' };
        if (preset) {
          const collaboration = app.findNewSessionComposer()!.props.collaboration as { onSelect: (value: CollaborationSelection) => void };
          collaboration.onSelect(selection);
          await app.drain();
        }
        (app.findNewSessionInlineInput()!.props.onChange as (value: string) => void)('/team 做个测试');
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await app.drain();
        expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          selection: preset ? selection : expect.objectContaining({ kind: 'team', mode: 'auto' }),
          createSession: expect.objectContaining({ workspaceRoot: '/ws' }),
        }));
        expect(create).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: session.id }));
        expect(extractUserMessageMeta(send.mock.calls[0]![0].text).body).toBe('做个测试');
        expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'team' }));
      });
    }
  });

  it('空白页组队期间切换会话，旧请求仍发向创建的会话且不抢走当前会话', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const created = makeSession('created-by-team', '团队首发');
      const other = makeSession('other-session', '用户选中的会话');
      const result = createDeferred<{ status: 'ready'; session: typeof created }>();
      const start = vi.fn(() => result.promise);
      const send = vi.fn(async () => ({}));
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [other],
        getSession: async (id: string) => makeEmptyDetail(id === other.id ? other : created),
        collaborationStart: start, send,
        commandListOverview: async () => ({ commands: [{
          id: 'builtin:team', command: 'team', source: 'builtin', executionKind: 'action', actionId: 'open_team', enabled: true, shadowedBy: null,
        }], issues: [] }),
      });
      await app.drain();
      (app.findNewSessionInlineInput()!.props.onChange as (value: string) => void)('/team 后台任务');
      await app.drain();
      (app.findNewSessionSendButton()!.props.onClick as () => void)();
      await app.drain();
      expect(start).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();

      app.triggerSelectSessionFromSidebar(other.id);
      await app.drain();
      expect(app.findActiveTimeline()?.props.sessionId).toBe(other.id);
      result.resolve({ status: 'ready', session: created });
      await app.drain();
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: created.id }));
      expect(app.findActiveTimeline()?.props.sessionId).toBe(other.id);
      expect(app.getLeftSidebarProps()?.sessions.some(({ id }) => id === created.id)).toBe(true);
    });
  });

  it('切会话后丢弃旧订阅回调，新批次按顺序只写入当前会话', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const old = makeSession('batch-old');
      const current = makeSession('batch-current');
      const listeners = new Map<string, (events: RunEvent[]) => void>();
      const unsubscribe = vi.fn();
      const subscribe = vi.fn();
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [old, current],
        getSession: async (id: string) => makeEmptyDetail(id === old.id ? old : current),
        subscribe,
        onEventBatch: (id: string, callback: (events: RunEvent[]) => void) => {
          listeners.set(id, callback);
          return () => unsubscribe(id);
        },
      });
      const delta = (sessionId: string, contentDelta: string): RunEvent<'message.delta'> => ({
        sessionId, turnId: 'turn', id: contentDelta, seq: 0, callId: null,
        owner: { kind: 'main', id: null, label: null }, createdAt: '2026-12-08T08:00:00.000Z', type: 'message.delta',
        payload: { messageId: 'same-message-id', role: 'assistant', contentDelta, reasoningDelta: null },
      });
      await app.drain();
      app.triggerSelectSessionFromSidebar(old.id);
      await app.drain();
      const emitOld = listeners.get(old.id)!;
      emitOld([delta(old.id, '旧会话正文')]);
      await app.drain();
      expect(app.findActiveTimeline()?.props.messages).toMatchObject([{ content: '旧会话正文' }]);

      app.triggerSelectSessionFromSidebar(current.id);
      await app.drain();
      expect(app.findActiveTimeline()?.props.messages).toEqual([]);
      expect(unsubscribe).toHaveBeenCalledWith(old.id);
      expect(subscribe).not.toHaveBeenCalled();
      emitOld([delta(old.id, '迟到的旧会话')]);
      listeners.get(current.id)!([delta(current.id, '甲'), delta(old.id, '串会话'), delta(current.id, '乙')]);
      await app.drain();
      expect(app.findActiveTimeline()?.props.messages).toMatchObject([{ sessionId: current.id, content: '甲乙' }]);
    });
  });

  it('首发挂起期间连续两次普通 Enter 被提交锁消费不插换行也不重复发送，引导通道与运行中 Enter 共享同一守卫', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_double_enter_lock', 'double-enter');
        const deferredEnsure = createDeferred<void>();
        const sendSpy = vi.fn().mockResolvedValue({});
        const listenerBox: { emit: ((event: RunEvent) => void) | null } = { emit: null };
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => makeEmptyDetail(sess),
          createSession: async () => sess,
          ensureSessionEvents: async () => deferredEnsure.promise,
          subscribe: (_sid: string, cb: (event: RunEvent) => void) => {
            listenerBox.emit = cb;
            return () => undefined;
          },
          send: sendSpy,
        });
        await app.drain();
        (app.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '首发回车防重正文',
        );
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app.drain();

        expect(app.findActiveInlineInput()!.props.value).toBe('首发回车防重正文');
        expect(mods.getLiveSessionDraftRevision(sess.id)).toBe(0);

        const simulateProseMirrorEnter = (shiftKey = false) => {
          const inputEl = app.findActiveInlineInput()!;
          const onKeyDown = inputEl.props.onKeyDown as (ev: KeyboardEvent) => boolean;
          const onChange = inputEl.props.onChange as (next: string) => void;
          const preventDefault = vi.fn();
          const fakeEvent = {
            key: 'Enter',
            shiftKey,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            isComposing: false,
            keyCode: 13,
            preventDefault,
            stopPropagation: vi.fn(),
          } as unknown as KeyboardEvent;
          const handled = onKeyDown(fakeEvent);
          if (!handled) {
            const currentVal = String(inputEl.props.value ?? '');
            onChange(`\n${currentVal}`);
          }
          return { handled, preventDefault };
        };

        const firstEnter = simulateProseMirrorEnter(false);
        await app.drain();
        const secondEnter = simulateProseMirrorEnter(false);
        await app.drain();
        await flushMicrotasks(12);

        expect(firstEnter.handled).toBe(true);
        expect(firstEnter.preventDefault).toHaveBeenCalledTimes(1);
        expect(secondEnter.handled).toBe(true);
        expect(secondEnter.preventDefault).toHaveBeenCalledTimes(1);
        expect(app.findActiveInlineInput()!.props.value).toBe('首发回车防重正文');
        expect(mods.getLiveSessionDraftRevision(sess.id)).toBe(0);
        expect(sendSpy).not.toHaveBeenCalled();

        // 运行态 isRunning=true 且首发锁仍命中同一正文时，引导按钮与运行中普通 Enter 同步被提交前守卫拦截
        listenerBox.emit?.({
          id: 'evt-run-lock',
          seq: 1,
          sessionId: sess.id,
          turnId: null,
          callId: null,
          owner: { kind: 'main', id: 'main', label: null },
          type: 'session.status',
          payload: { status: 'running', reason: null },
          createdAt: '2026-11-28T00:00:01.000Z',
        } as unknown as RunEvent);
        await app.drain();
        expect(app.findActiveQueueButton()).toBeNull();
        const runningEnter = simulateProseMirrorEnter(false);
        await app.drain();
        expect(runningEnter.handled).toBe(true);
        expect(runningEnter.preventDefault).toHaveBeenCalledTimes(1);
        expect(sendSpy).not.toHaveBeenCalled();

        // Shift+Enter 不得被首发提交锁拦截，保持换行能力
        const shiftEnter = simulateProseMirrorEnter(true);
        await app.drain();
        expect(shiftEnter.handled).toBe(false);
        expect(shiftEnter.preventDefault).not.toHaveBeenCalled();
        expect(app.findActiveInlineInput()!.props.value).toBe('\n首发回车防重正文');

        // 放行订阅后首发请求仅带着原正文与首发 requestId 发送一次
        deferredEnsure.resolve();
        await flushMicrotasks(20);
        await app.drain();
        expect(sendSpy).toHaveBeenCalledTimes(1);
        expect(sendSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: sess.id,
            text: '首发回车防重正文',
            requestId: expect.any(String),
          }),
        );
        app.unmount();
      },
    );
  });

  it('首发订阅共享等待期间第二条带附件消息按引导排队且首发失败可恢复，直发租约冲突时按请求标识精确复原正文与附件', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        // 2a：共享同一个 ensureSessionEvents Promise，首发 A 挂载后在挂起期间提交带附件的 B
        const mods2a = await loadFreshAppModules();
        const sess2a = makeSession('sess_shared_sub_2a', 'shared-sub-2a');
        const deferredEnsure2a = createDeferred<void>();
        const sharedEnsureCalls2a: string[] = [];
        const sendCalls2a: Array<Record<string, unknown>> = [];
        const sendSpy2a = vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
          sendCalls2a.push(input);
          return {};
        });
        const app2a = mountHeadlessApp(mods2a, {
          listSessions: async () => [sess2a],
          getSession: async () => makeEmptyDetail(sess2a),
          createSession: async () => sess2a,
          ensureSessionEvents: async (sid: string) => {
            sharedEnsureCalls2a.push(sid);
            return deferredEnsure2a.promise;
          },
          send: sendSpy2a,
        });
        await app2a.drain();
        (app2a.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('并发首发A');
        await app2a.drain();
        (app2a.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app2a.drain();

        await app2a.getActiveComposerHandle()!.addAttachmentPaths(['/ws/second-msg-b.txt']);
        await app2a.drain();
        (app2a.findActiveInlineInput()!.props.onChange as (next: string) => void)('并发次发B');
        await app2a.drain();
        const sendBtnB2a = app2a.findActiveSendButton()!;
        expect(sendBtnB2a.props.disabled).toBe(false);
        (sendBtnB2a.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app2a.drain();
        expect(sendCalls2a).toHaveLength(0);

        deferredEnsure2a.resolve();
        await flushMicrotasks(24);
        await app2a.drain();
        expect(sharedEnsureCalls2a).toEqual([sess2a.id, sess2a.id]);
        const initCall2a = sendCalls2a.find((c) => c.text === '并发首发A');
        const queuedCall2a = sendCalls2a.find((c) => c.text === '并发次发B');
        expect(initCall2a).toEqual(
          expect.objectContaining({
            sessionId: sess2a.id,
            text: '并发首发A',
            requestId: expect.any(String),
          }),
        );
        expect(initCall2a?.sendMode).toBeUndefined();
        // 带附件的自动入队必须走 queue（本轮结束后正常发送）而非 inject：注入器契约是纯文本，
        // 附件在 inject 路径下只退化成文件名提示、模型收不到真实内容，且校验失败会直接移除条目
        // 导致正文与附件都无恢复入口。queue 走完整发送路径并带暂停/继续入口。
        expect(queuedCall2a).toEqual(
          expect.objectContaining({
            sessionId: sess2a.id,
            text: '并发次发B',
            sendMode: 'queue',
            attachments: [expect.objectContaining({ path: '/ws/second-msg-b.txt' })],
          }),
        );
        expect(queuedCall2a?.requestId).toBeUndefined();
        app2a.unmount();

        // 2a-fail：共享等待期间 B 入队后若 A 在受理前失败，详情刷新后呈现错误态暂停队列而非搁浅
        const mods2af = await loadFreshAppModules();
        const sess2af = makeSession('sess_shared_sub_fail', 'shared-sub-fail');
        const deferredEnsure2af = createDeferred<void>();
        const storedQueue: QueuedMessageRecord[] = [];
        const app2af = mountHeadlessApp(mods2af, {
          listSessions: async () => [sess2af],
          getSession: async () => ({
            ...makeEmptyDetail(sess2af),
            queuedMessages: [...storedQueue],
          }),
          createSession: async () => sess2af,
          ensureSessionEvents: async () => deferredEnsure2af.promise,
          send: async (input: {
            text: string;
            sendMode?: 'queue' | 'inject';
            attachments?: Array<{ path: string }>;
          }) => {
            if (input.sendMode === 'inject' || input.sendMode === 'queue') {
              storedQueue.push({
                id: 'qm-stranded-b',
                sessionId: sess2af.id,
                seq: 1,
                mode: input.sendMode,
                text: input.text,
                attachments: input.attachments ?? [],
                createdAt: '2026-11-28T00:00:02.000Z',
              } as unknown as QueuedMessageRecord);
              return { queued: { id: 'qm-stranded-b', seq: 1 } };
            }
            throw new Error('Simulated initial preflight failure before acceptance');
          },
        });
        await app2af.drain();
        (app2af.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('会失败的首发A');
        await app2af.drain();
        (app2af.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app2af.drain();

        await app2af.getActiveComposerHandle()!.addAttachmentPaths(['/ws/queued-b.txt']);
        await app2af.drain();
        (app2af.findActiveInlineInput()!.props.onChange as (next: string) => void)('排队等待的B');
        await app2af.drain();
        (app2af.findActiveSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app2af.drain();

        deferredEnsure2af.resolve();
        await flushMicrotasks(28);
        await app2af.drain();
        const activePropsAfterFail = app2af.getActiveComposerProps();
        expect(activePropsAfterFail?.queuedMessages).toHaveLength(1);
        expect(activePropsAfterFail?.queuePaused).toEqual({
          reason: 'error',
          pendingCount: 1,
        });
        app2af.unmount();

        // 2b：无首发锁直发带附件 B 期间他轮 A 触发 session.status=running 与另一 requestId 的 turn.started，
        // B 因租约冲突被拒时仍精确恢复正文与附件（不因 isRunning=true 误吞）
        const mods2b = await loadFreshAppModules();
        const sess2b = makeSession('sess_direct_lease_conflict', 'direct-lease-conflict');
        const deferredDirectB = createDeferred<unknown>();
        const listenerBox2b: { emit: ((event: RunEvent) => void) | null } = { emit: null };
        let capturedReqIdB: string | undefined;
        const app2b = mountHeadlessApp(mods2b, {
          listSessions: async () => [sess2b],
          getSession: async () => makeEmptyDetail(sess2b),
          subscribe: (_sid: string, cb: (event: RunEvent) => void) => {
            listenerBox2b.emit = cb;
            return () => undefined;
          },
          send: async (input: { requestId?: string }) => {
            capturedReqIdB = input.requestId;
            return deferredDirectB.promise;
          },
        });
        await app2b.drain();
        app2b.triggerSelectSessionFromSidebar(sess2b.id);
        await app2b.drain();

        await app2b.getActiveComposerHandle()!.addAttachmentPaths(['/ws/race-b.txt']);
        await app2b.drain();
        (app2b.findActiveInlineInput()!.props.onChange as (next: string) => void)('直发竞争消息B');
        await app2b.drain();
        (app2b.findActiveSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app2b.drain();
        expect(capturedReqIdB).toEqual(expect.any(String));
        expect(app2b.findActiveInlineInput()!.props.value).toBe('');
        expect(app2b.getActiveAttachmentPaths()).toEqual([]);

        listenerBox2b.emit?.({
          id: 'evt-other-run',
          seq: 1,
          sessionId: sess2b.id,
          turnId: 'turn-other-a',
          callId: null,
          owner: { kind: 'main', id: 'main', label: null },
          type: 'session.status',
          payload: { status: 'running', reason: null },
          createdAt: '2026-11-28T00:00:03.000Z',
        } as unknown as RunEvent);
        listenerBox2b.emit?.({
          id: 'evt-other-start',
          seq: 2,
          sessionId: sess2b.id,
          turnId: 'turn-other-a',
          callId: null,
          owner: { kind: 'main', id: 'main', label: null },
          type: 'turn.started',
          payload: {
            turn: {
              id: 'turn-other-a',
              sessionId: sess2b.id,
              seq: 1,
              status: 'running',
              providerId: 'prov1',
              modelId: 'model1',
              startedAt: '2026-11-28T00:00:03.000Z',
              endedAt: null,
              error: null,
            },
            requestId: 'req_other_turn_A',
          },
          createdAt: '2026-11-28T00:00:03.000Z',
        } as unknown as RunEvent);
        await app2b.drain();

        deferredDirectB.reject(new Error('LEASE_CONFLICT'));
        await flushMicrotasks(16);
        await app2b.drain();
        expect(app2b.findActiveInlineInput()!.props.value).toBe('直发竞争消息B');
        expect(app2b.getActiveAttachmentPaths()).toEqual(['/ws/race-b.txt']);
        app2b.unmount();

        // 2c：直发带附件 C 自身 requestId 真实收到 turn.started 后流式中途报错，不误把旧正文/附件写回
        const mods2c = await loadFreshAppModules();
        const sess2c = makeSession('sess_midstream_accepted', 'midstream-accepted');
        const listenerBox2c: { emit: ((event: RunEvent) => void) | null } = { emit: null };
        const app2c = mountHeadlessApp(mods2c, {
          listSessions: async () => [sess2c],
          getSession: async () => makeEmptyDetail(sess2c),
          subscribe: (_sid: string, cb: (event: RunEvent) => void) => {
            listenerBox2c.emit = cb;
            return () => undefined;
          },
          send: async (input: { requestId?: string }) => {
            listenerBox2c.emit?.({
              id: 'evt-own-run',
              seq: 1,
              sessionId: sess2c.id,
              turnId: 'turn-own-c',
              callId: null,
              owner: { kind: 'main', id: 'main', label: null },
              type: 'session.status',
              payload: { status: 'running', reason: null },
              createdAt: '2026-11-28T00:00:04.000Z',
            } as unknown as RunEvent);
            listenerBox2c.emit?.({
              id: 'evt-own-start',
              seq: 2,
              sessionId: sess2c.id,
              turnId: 'turn-own-c',
              callId: null,
              owner: { kind: 'main', id: 'main', label: null },
              type: 'turn.started',
              payload: {
                turn: {
                  id: 'turn-own-c',
                  sessionId: sess2c.id,
                  seq: 1,
                  status: 'running',
                  providerId: 'prov1',
                  modelId: 'model1',
                  startedAt: '2026-11-28T00:00:04.000Z',
                  endedAt: null,
                  error: null,
                },
                requestId: input.requestId,
              },
              createdAt: '2026-11-28T00:00:04.000Z',
            } as unknown as RunEvent);
            throw new Error('HTTP 500 stream broken after acceptance');
          },
        });
        await app2c.drain();
        app2c.triggerSelectSessionFromSidebar(sess2c.id);
        await app2c.drain();

        await app2c.getActiveComposerHandle()!.addAttachmentPaths(['/ws/accepted-c.txt']);
        await app2c.drain();
        (app2c.findActiveInlineInput()!.props.onChange as (next: string) => void)(
          '已受理中途失败C',
        );
        await app2c.drain();
        (app2c.findActiveSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(20);
        await app2c.drain();
        expect(app2c.findActiveInlineInput()!.props.value).toBe('');
        expect(app2c.getActiveAttachmentPaths()).toEqual([]);
        app2c.unmount();
      },
    );
  });

  it('单独派活挂起期间主输入台的第二条消息不得自动入队（主会话无轮次消费，须普通发送以便按请求标识恢复）', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_subagent_no_queue', 'subagent-no-queue');
        // 派活在子会话运行且始终不收尾：主会话不会有任何轮次来消费引导队列。
        const deferredRun = createDeferred<{ ok: boolean; childSessionId: string; output: string }>();
        const sendCalls: Array<Record<string, unknown>> = [];
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => makeEmptyDetail(sess),
          createSession: async () => sess,
          send: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
            sendCalls.push(input);
            return {};
          }),
          collaborationRun: async () => deferredRun.promise,
        });
        await app.drain();

        // 选「单独派活」并提交首发
        const collab = app.findNewSessionComposer()!.props.collaboration as {
          onSelect: (sel: CollaborationSelection | null) => void;
        };
        collab.onSelect({ kind: 'subagent', profileId: 'prof_1' });
        await app.drain();
        (app.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('派给专员的活');
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(20);
        await app.drain();

        // 派活仍挂起时，在主输入台提交第二条（无附件）。派活后协作选择会留在会话输入台，
        // 先清空它，模拟用户改回「直接发给主会话」而不是继续派活。
        const activeCollab = app.findActiveComposer()!.props.collaboration as {
          onSelect: (sel: CollaborationSelection | null) => void;
        };
        activeCollab.onSelect(null);
        await app.drain();
        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)('主会话第二条');
        await app.drain();
        const btn = app.findActiveSendButton()!;
        expect(btn.props.disabled).toBe(false);
        (btn.props.onClick as () => void)();
        await flushMicrotasks(20);
        await app.drain();

        const second = sendCalls.find((c) => c.text === '主会话第二条');
        expect(second).toBeDefined();
        // 关键：不得带 sendMode（既不能 inject 也不能 queue）——主会话没有轮次会消费它。
        expect(second?.sendMode).toBeUndefined();
        // 普通发送必须带本次 requestId，供受理判定与失败恢复精确关联。
        expect(second?.requestId).toEqual(expect.any(String));
        app.unmount();
      },
    );
  });

  it('主会话自身首发挂起期间的无附件第二条仍按引导入队（派活判据不得误伤正常场景）', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_main_still_inject', 'main-still-inject');
        const deferredEnsure = createDeferred<void>();
        const sendCalls: Array<Record<string, unknown>> = [];
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => makeEmptyDetail(sess),
          createSession: async () => sess,
          ensureSessionEvents: async () => deferredEnsure.promise,
          send: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
            sendCalls.push(input);
            return {};
          }),
        });
        await app.drain();
        (app.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('主会话首发');
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app.drain();

        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)('主会话次发无附件');
        await app.drain();
        (app.findActiveSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app.drain();

        deferredEnsure.resolve();
        await flushMicrotasks(24);
        await app.drain();
        const second = sendCalls.find((c) => c.text === '主会话次发无附件');
        expect(second).toEqual(
          expect.objectContaining({ sessionId: sess.id, text: '主会话次发无附件', sendMode: 'inject' }),
        );
        expect(second?.requestId).toBeUndefined();
        app.unmount();
      },
    );
  });

  it('运行中点发送引导按钮提交带附件消息：显式 inject 必须被降为 queue（附件不得退化成文件名）', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const sess = { ...makeSession('sess_running_attach', 'running-attach'), status: 'running' as const };
        const sendCalls: Array<Record<string, unknown>> = [];
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => makeEmptyDetail(sess),
          send: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
            sendCalls.push(input);
            return {};
          }),
        });
        await app.drain();
        app.triggerSelectSessionFromSidebar(sess.id);
        await app.drain();

        // 前提校准：会话夹具处于运行态且输入台有内容时，「发送引导」按钮必须真的出现，
        // 否则断言 sendMode 会因为走了普通直发分支而恒真。
        await app.getActiveComposerHandle()!.addAttachmentPaths(['/ws/running-attach.png']);
        await app.drain();
        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)('运行中带图');
        await app.drain();
        expect(
          app.findActiveQueueButton(),
          '运行态有内容时必须出现「发送引导」按钮（它硬传 inject）',
        ).not.toBeNull();
        (app.findActiveQueueButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app.drain();

        const sent = sendCalls.find((c) => c.text === '运行中带图');
        expect(sent, '带附件的引导发送必须真的到达宿主').toBeDefined();
        expect(sent?.sendMode).toBe('queue');
        expect(sent?.attachments).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: '/ws/running-attach.png' })]),
        );
        app.unmount();
      },
    );
  });

  it('解析技能命令时剥离发送元数据，宿主收到技能与双模式徽标', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp, flushMicrotasks }) => {
      const mods = await loadFreshAppModules();
      const session = { ...makeSession('main-skill'), workMode: 'plan' as const };
      const getSession = async () => ({
        ...makeEmptyDetail(session),
        goal: {
          objective: '检查日志', status: 'active' as const, continuation: true,
          createdAt: session.createdAt, updatedAt: session.updatedAt,
        },
      });
      const resolve = vi.fn(async () => ({
        matched: true, kind: 'skill', command: 'review', skillSlug: 'review', userText: '检查日志',
      }));
      const send = vi.fn().mockResolvedValue({});
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [session], getSession, commandResolve: resolve, send,
      });
      await app.drain();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      (app.findActiveInlineInput()!.props.onChange as (text: string) => void)('/review 检查日志');
      await app.drain();
      const button = app.findActiveSendButton();
      expect(button?.props.disabled).toBe(false);
      (button!.props.onClick as () => void)();
      await flushMicrotasks(24);
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ text: '/review 检查日志' }));
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: session.id, forcedSkillSlugs: ['review'] }));
      expect(extractUserMessageMeta(send.mock.calls[0]![0].text)).toEqual({
        body: '/review 检查日志', meta: { badges: ['plan', 'goal'], command: '/review' },
      });
      app.unmount();
    });
  });

  it('运行中输入 /btw 时等新支线的事件订阅完成才发首问', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp, flushMicrotasks }) => {
      const mods = await loadFreshAppModules();
      const main = { ...makeSession('main-running'), status: 'running' as const };
      const side = makeSession('side-btw');
      const ready = createDeferred<void>();
      const ensureSessionEvents = vi.fn(async (id: string) => { if (id === side.id) await ready.promise; });
      const send = vi.fn().mockResolvedValue({});
      const app = mountHeadlessApp(mods, {
        listSessions: async () => [main], getSession: async () => makeEmptyDetail(main),
        commandResolve: async () => ({ matched: true, kind: 'action', actionId: 'open_btw', args: '旁问' }),
        createSideSession: async () => side, ensureSessionEvents, send,
      });
      await app.drain();
      app.triggerSelectSessionFromSidebar(main.id);
      await app.drain();
      (app.findActiveInlineInput()!.props.onChange as (text: string) => void)('/btw 旁问');
      await app.drain();
      const enter = { key: 'Enter', isComposing: false, preventDefault: vi.fn() } as unknown as KeyboardEvent;
      expect((app.findActiveInlineInput()!.props.onKeyDown as (event: KeyboardEvent) => boolean)(enter)).toBe(true);
      expect(enter.preventDefault).toHaveBeenCalled();
      await flushMicrotasks(30);
      expect(ensureSessionEvents).toHaveBeenCalledWith(side.id);
      expect(send).not.toHaveBeenCalled();
      ready.resolve();
      await flushMicrotasks(30);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: side.id, text: '旁问' }));
      expect(send.mock.calls[0]?.[0].sendMode).toBeUndefined();
      app.unmount();
    });
  });

  it('运行中无附件点发送引导仍走 inject（附件降级不得误伤纯文本插话）', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const sess = { ...makeSession('sess_running_text', 'running-text'), status: 'running' as const };
        const sendCalls: Array<Record<string, unknown>> = [];
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => makeEmptyDetail(sess),
          send: vi.fn().mockImplementation(async (input: Record<string, unknown>) => {
            sendCalls.push(input);
            return {};
          }),
        });
        await app.drain();
        app.triggerSelectSessionFromSidebar(sess.id);
        await app.drain();

        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)('运行中纯文字');
        await app.drain();
        expect(app.findActiveQueueButton()).not.toBeNull();
        (app.findActiveQueueButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app.drain();

        const sent = sendCalls.find((c) => c.text === '运行中纯文字');
        expect(sent).toBeDefined();
        expect(sent?.sendMode).toBe('inject');
        app.unmount();
      },
    );
  });

  it('取回两阶段：预读后输入台被占用则不出队，队列条目原样保留（防丢稿）', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_reclaim_race', 'reclaim-race');
        const detail = {
          ...makeEmptyDetail(sess),
          queuedMessages: [
            { id: 'mq_race_1', sessionId: sess.id, seq: 1, text: '排队正文', attachments: null,
              createdAt: '2026-11-28T00:00:00.000Z', mode: 'queue' as const, attachmentCount: 0 },
          ],
        };
        const peekCalls: string[] = [];
        const reclaimCalls: string[] = [];
        let releasePeek: (() => void) | null = null;
        const peekGate = new Promise<void>((resolve) => { releasePeek = resolve; });
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => detail,
          peekQueuedMessage: async ({ messageId }: { messageId: string }) => {
            peekCalls.push(messageId);
            await peekGate;
            return { found: true, text: '排队正文', attachments: [], claimed: true };
          },
          reclaimQueuedMessage: async ({ messageId }: { messageId: string }) => {
            reclaimCalls.push(messageId);
            return { reclaimed: true, text: '排队正文', attachments: [], remaining: [] };
          },
          send: vi.fn().mockResolvedValue({}),
        });
        await app.drain();
        app.triggerSelectSessionFromSidebar(sess.id);
        await app.drain();

        const props = app.getActiveComposerProps()!;
        expect(typeof props.onReclaimQueuedMessage).toBe('function');
        (props.onReclaimQueuedMessage as (id: string) => void)('mq_race_1');
        await flushMicrotasks(8);
        await app.drain();
        // 前提校准：预读真的发出去了，且此刻还没出队。
        expect(peekCalls).toEqual(['mq_race_1']);
        expect(reclaimCalls).toEqual([]);

        // 回执返回前用户继续打字 → 输入台被占用。
        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)('用户正在写的');
        await app.drain();
        releasePeek!();
        await flushMicrotasks(20);
        await app.drain();

        // 关键：接收失败就绝不能出队，否则内容两头都不落地。
        expect(reclaimCalls).toEqual([]);
        expect(app.findActiveInlineInput()!.props.value).toBe('用户正在写的');
        app.unmount();
      },
    );
  });

  it('取回两阶段：输入台空着且未切会话时，确认接收后才出队', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_reclaim_ok', 'reclaim-ok');
        const detail = {
          ...makeEmptyDetail(sess),
          queuedMessages: [
            { id: 'mq_ok_1', sessionId: sess.id, seq: 1, text: '取回我', attachments: null,
              createdAt: '2026-11-28T00:00:00.000Z', mode: 'queue' as const, attachmentCount: 0 },
          ],
        };
        const order: string[] = [];
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => detail,
          peekQueuedMessage: async () => {
            order.push('peek');
            return { found: true, text: '取回我', attachments: [], claimed: true };
          },
          reclaimQueuedMessage: async () => {
            order.push('reclaim');
            return { reclaimed: true, text: '取回我', attachments: [], remaining: [] };
          },
          send: vi.fn().mockResolvedValue({}),
        });
        await app.drain();
        app.triggerSelectSessionFromSidebar(sess.id);
        await app.drain();
        (app.getActiveComposerProps()!.onReclaimQueuedMessage as (id: string) => void)('mq_ok_1');
        await flushMicrotasks(24);
        await app.drain();

        // 顺序必须是「先预读、后出队」，且正文真的进了输入台（成对断言）。
        expect(order).toEqual(['peek', 'reclaim']);
        expect(app.findActiveInlineInput()!.props.value).toBe('取回我');
        app.unmount();
      },
    );
  });

  it('侧边发送回执晚到时保留用户正在写的下一份草稿', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, createDeferred, flushMicrotasks, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const side = { ...makeSession('sess_side_late'), kind: 'side' as const, providerId: 'p', modelId: 'm' };
      // 这条支线带 /btw 继承边界，面板据此加载既有会话而不是等待新提问。
      const btwDetail = () => ({ ...makeEmptyDetail(side), btwPrefixTurnSeq: 0 });
      const pendingSend = createDeferred<void>();
      const send = vi.fn(() => pendingSend.promise);
      const saveDraft = vi.fn().mockResolvedValue(null);
      const reclaimQueuedMessage = vi.fn(async () => ({ reclaimed: true }));
      const releaseQueuedReclaim = vi.fn(async () => ({ released: true }));
      const sideEvents: { emit?: (event: RunEvent) => void } = {};
      const empty = btwDetail();
      const snapshots: Array<Promise<SessionDetail>> = [];
      const getQueueSnapshot = vi.fn(async () => snapshots.shift() ?? empty);
      const getSession = vi.fn(async () => btwDetail());
      const app = mountHeadlessApp(mods, {
        listSideSessions: async () => [side],
        createSideSession: vi.fn(),
        getSession, getQueueSnapshot, send, saveDraft, reclaimQueuedMessage, releaseQueuedReclaim,
        subscribe: (id: string, emit: (event: RunEvent) => void) => {
          if (id === side.id) sideEvents.emit = emit;
          return () => undefined;
        },
        peekQueuedMessage: async () => ({ found: true, claimed: true, text: '待取回', attachments: [] }),
      });
      const harness = createHookRuntime();
      const parent = makeSession('sess_main', '主会话标题');
      const props: ReactModule.ComponentProps<typeof SideConversationPanel> = {
        parentSession: parent, providers: [{ id: 'p', hasApiKey: true, defaultModelId: 'm' } as ProviderConfigPublic],
        modelMetadata: [], modelReference: null, initialProviderId: 'p', initialModelId: 'm',
        initialReasoningEffort: null, reasoningSliderEffect: 'minimal', reducedMotion: false, viewportWidth: 1280,
        onOpenProviderSettings: () => undefined, onOpenFileDiff: () => undefined, onRequestClose: () => undefined,
        embedded: true,
      };
      const renderSide = () => {
        setActiveHookRuntime(harness.runtime);
        harness.beginRender();
        const { render } = SideConversationPanel as unknown as { render(p: typeof props, ref: null): ReactModule.ReactNode };
        const tree = render(props, null);
        harness.flushEffects();
        return findElementNode(tree, (el) => el.props?.sessionId === side.id && typeof el.props?.onSend === 'function');
      };
      let composerHarness = createHookRuntime();
      const mountComposer = () => {
        const composer = renderSide()!;
        setActiveHookRuntime(composerHarness.runtime);
        composerHarness.beginRender();
        const { render } = composer.type as unknown as {
          render(p: Record<string, unknown>, ref: unknown): ReactModule.ReactNode;
        };
        render(composer.props, composer.props.ref);
        composerHarness.flushEffects();
        return composer.props;
      };
      try {
        renderSide();
        await flushMicrotasks(16);
        const composer = renderSide()!;
        expect(composer).not.toBeNull();
        const sending = (composer.props.onSend as (text: string) => Promise<void>)('上一条发送');
        await flushMicrotasks(8);
        expect(send.mock.calls.length).toBe(1);
        (composer.props.onDraftChange as (text: string) => void)('还没发的新草稿');
        expect(renderSide()?.props.draft).toBe('还没发的新草稿');
        pendingSend.resolve(undefined);
        await sending;
        expect(renderSide()?.props.draft).toBe('还没发的新草稿');

        (renderSide()!.props.onDraftChange as (text: string) => void)('');
        const mounted = mountComposer();
        const draftFlush = createDeferred<null>();
        saveDraft.mockImplementationOnce(() => draftFlush.promise);
        (mounted.onReclaimQueuedMessage as (id: string) => void)('mq_side_restore');
        await flushMicrotasks(12);
        expect(saveDraft).toHaveBeenCalledWith({ sessionId: side.id, text: '' });
        expect(reclaimQueuedMessage).not.toHaveBeenCalled();
        composerHarness.cleanupEffects();
        composerHarness = createHookRuntime();
        mountComposer();
        draftFlush.resolve(null);
        await flushMicrotasks(24);
        expect(releaseQueuedReclaim).toHaveBeenCalledWith({ sessionId: side.id, messageId: 'mq_side_restore' });
        expect(reclaimQueuedMessage).not.toHaveBeenCalled();
        (mountComposer().onReclaimQueuedMessage as (id: string) => void)('mq_side_restore');
        await flushMicrotasks(24);
        expect(reclaimQueuedMessage).toHaveBeenCalledExactlyOnceWith({ sessionId: side.id, messageId: 'mq_side_restore' });
        expect(renderSide()?.props.draft).toBe('待取回');

        const stale = createDeferred<SessionDetail>();
        snapshots.push(stale.promise, Promise.resolve(empty));
        const fullReads = getSession.mock.calls.length;
        const emit = (type: 'queue.paused' | 'queue.resumed', seq: number) => {
          const event = {
            id: `side-queue-${seq}`, seq, sessionId: side.id, turnId: null, callId: null,
            owner: { kind: 'main' as const, id: 'queue', label: null }, createdAt: '2026-11-28T00:00:00.000Z',
          };
          sideEvents.emit?.(type === 'queue.paused'
            ? { ...event, type, payload: { reason: 'error', pendingCount: 1 } }
            : { ...event, type, payload: { pendingCount: 1 } });
        };
        emit('queue.paused', 1);
        emit('queue.resumed', 2);
        await flushMicrotasks(16);
        expect(getQueueSnapshot).toHaveBeenCalledTimes(2);
        expect(getSession.mock.calls.length).toBe(fullReads);
        stale.resolve({ ...empty, queuePaused: { reason: 'error', pendingCount: 1 } });
        await flushMicrotasks(16);
        expect(renderSide()?.props.queuePaused).toBeNull();
      } finally {
        pendingSend.resolve(undefined);
        composerHarness.cleanupEffects();
        harness.cleanupEffects();
        app.unmount();
      }
    });
  });

  it('输入台移除已取回附件或粘贴新图时独立保存，不重写正文', async () => {
    await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, createDeferred, flushMicrotasks, mountHeadlessApp }) => {
      const mods = await loadFreshAppModules();
      const session = { ...makeSession('sess_draft_attachment'), draftText: '还在编辑的正文' };
      const detail = { ...makeEmptyDetail(session), draftAttachments: [{ path: '/ws/reclaimed.txt', kind: 'text' as const }] };
      const saveDraft = vi.fn().mockResolvedValue(null);
      const imageSave = createDeferred<{ path: string }>();
      const savePastedImage = vi.fn(() => imageSave.promise);
      const app = mountHeadlessApp(mods, { listSessions: async () => [session], getSession: async () => detail, saveDraft, savePastedImage });
      await app.drain();
      app.triggerSelectSessionFromSidebar(session.id);
      await app.drain();
      expect(app.getActiveAttachmentPaths()).toEqual(['/ws/reclaimed.txt']);
      app.removeActiveAttachment();
      await app.drain();
      expect(app.getActiveAttachmentPaths()).toEqual([]);
      expect(app.findActiveInlineInput()?.props.value).toBe('还在编辑的正文');
      expect(saveDraft).toHaveBeenCalledWith({ sessionId: session.id, attachments: [] });

      vi.stubGlobal('FileReader', class {
        result = 'data:image/png;base64,cG5n';
        onload?: () => void;
        readAsDataURL() { this.onload?.(); }
      });
      try {
        saveDraft.mockClear();
        const input = app.findActiveInlineInput()!;
        (input.props.onPasteImages as (files: File[]) => void)([new File(['png'], 'paste.png', { type: 'image/png' })]);
        await flushMicrotasks(14);
        expect(savePastedImage).toHaveBeenCalledOnce();
        expect(saveDraft).not.toHaveBeenCalled();
        imageSave.resolve({ path: '/ws/paste.png' });
        await app.drain();
        expect(app.getActiveAttachmentPaths()).toEqual(['/ws/paste.png']);
        expect(saveDraft).toHaveBeenCalledWith({ sessionId: session.id, attachments: [expect.objectContaining({ path: '/ws/paste.png' })] });
      } finally {
        imageSave.resolve({ path: '/ws/paste.png' });
        vi.unstubAllGlobals();
        app.unmount();
      }
    });
  });

  it('主窗收到继续后的空队列快照，迟到的暂停快照不能恢复旧按钮', async () => {
    await runHeadlessAppScenario(
      async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, flushMicrotasks, mountHeadlessApp }) => {
        const mods = await loadFreshAppModules();
        const session = makeSession('sess_queue_snapshot', 'queue-snapshot');
        const detail = makeEmptyDetail(session);
        const old = createDeferred<typeof detail>();
        const pending: Array<Promise<typeof detail>> = [];
        const listener: { emit?: (event: RunEvent) => void } = {};
        const snapshotReads = vi.fn(async () => pending.shift() ?? detail);
        const fullReads = vi.fn(async () => detail);
        const app = mountHeadlessApp(mods, {
          listSessions: async () => [session],
          getSession: fullReads,
          getQueueSnapshot: snapshotReads,
          subscribe: (_sid: string, cb: (event: RunEvent) => void) => {
            listener.emit = cb;
            return () => undefined;
          },
        });
        await app.drain();
        app.triggerSelectSessionFromSidebar(session.id);
        await app.drain();

        const event = (type: 'queue.paused' | 'queue.resumed', seq: number) => ({
          id: `evt-queue-${seq}`, seq, sessionId: session.id, turnId: null, callId: null,
          owner: { kind: 'main', id: 'queue', label: null }, type,
          payload: { reason: 'error', pendingCount: 1 }, createdAt: '2026-11-28T00:00:00.000Z',
        } as RunEvent);
        const queued = {
          id: 'mq_old', sessionId: session.id, seq: 1, text: '早先的内容', mode: 'queue' as const,
          attachments: null, attachmentCount: 0, createdAt: '2026-11-28T00:00:00.000Z',
        };
        const fullReadsBefore = fullReads.mock.calls.length;
        const snapshotReadsBefore = snapshotReads.mock.calls.length;
        pending.push(old.promise, Promise.resolve(detail));
        expect(listener.emit).toBeTypeOf('function');
        listener.emit!(event('queue.paused', 1));
        listener.emit!(event('queue.resumed', 2));
        await flushMicrotasks(16);
        expect(snapshotReads.mock.calls.length).toBe(snapshotReadsBefore + 2);
        expect(fullReads.mock.calls.length).toBe(fullReadsBefore);
        old.resolve({ ...detail, queuedMessages: [queued], queuePaused: { reason: 'error', pendingCount: 1 } });
        await flushMicrotasks(16);
        await app.drain();
        expect(app.getActiveComposerProps()?.queuedMessages).toEqual([]);
        expect(app.getActiveComposerProps()?.queuePaused).toBeNull();
        app.unmount();
      },
    );
  });
});
