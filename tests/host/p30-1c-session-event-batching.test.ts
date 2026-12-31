import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { registerSessionSubscriptionHandlers } from '../../src/host/ipc/session-execution.js';
import type { RunEvent } from '../../src/shared/contracts.js';
import type { DesktopBridge } from '../../src/shared/desktop.js';

const electron = vi.hoisted(() => ({
  listeners: new Map<string, (_event: unknown, payload: unknown) => void>(),
  exposed: new Map<string, unknown>(),
  invoke: vi.fn(async (_channel: string, _payload: unknown) => ({ ok: true, data: null })),
}));
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, fn: (_event: unknown, payload: unknown) => void) => electron.listeners.set(channel, fn),
    invoke: electron.invoke,
  },
  contextBridge: { exposeInMainWorld: (key: string, value: unknown) => electron.exposed.set(key, value) },
  webUtils: {},
}));

/**
 * 3.0-SWM-2：宿主按帧合批投递会话事件。
 *
 * 可证伪点：
 * - 20 条连续 delta 必须合成少量批次，而不是 20 次 IPC；
 * - 批内顺序 = 到达顺序，尾字不丢；
 * - 非 delta 事件（message.completed 等）必须**立即**发，不能被合帧延迟。
 */

function deltaEvent(sessionId: string, messageId: string, text: string): RunEvent {
  return {
    id: `evt-${Math.random().toString(36).slice(2)}`,
    seq: 0,
    sessionId,
    turnId: 'turn-1',
    callId: null,
    owner: { kind: 'main', id: 'main', label: null },
    type: 'message.delta',
    createdAt: '2026-12-08T00:00:00.000Z',
    payload: { messageId, role: 'assistant', contentDelta: text },
  } as unknown as RunEvent;
}

function completedEvent(sessionId: string, messageId: string, content: string): RunEvent {
  return {
    id: `evt-done-${Math.random().toString(36).slice(2)}`,
    seq: 0,
    sessionId,
    turnId: 'turn-1',
    callId: null,
    owner: { kind: 'main', id: 'main', label: null },
    type: 'message.completed',
    createdAt: '2026-12-08T00:00:01.000Z',
    payload: {
      message: {
        id: messageId,
        sessionId,
        turnId: 'turn-1',
        seq: 1,
        role: 'assistant',
        content,
        reasoning: null,
        reasoningVisible: false,
        toolCallId: null,
        toolName: null,
        status: 'completed',
        createdAt: '2026-12-08T00:00:01.000Z',
        updatedAt: '2026-12-08T00:00:01.000Z',
      },
    },
  } as unknown as RunEvent;
}

function setup() {
  const handlers = new Map<string, (sender: unknown, raw: unknown) => unknown>();
  const registerHandler = ((channel: string, handler: (sender: unknown, raw: unknown) => unknown) => {
    handlers.set(channel, handler);
  }) as never;
  const parseWithSchema = ((_schema: unknown, raw: unknown) => raw) as never;

  let emit: ((event: RunEvent) => void) | null = null;
  const service = {
    subscribe: (_sessionId: string, listener: (event: RunEvent) => void) => {
      emit = listener;
      return () => {
        emit = null;
      };
    },
  };

  const sent: Array<{ channel: string; payload: { sessionId: string; events: RunEvent[] } }> = [];
  const wc = {
    id: 7,
    send: (channel: string, payload: unknown) => {
      sent.push({ channel, payload: payload as { sessionId: string; events: RunEvent[] } });
    },
    isDestroyed: vi.fn(() => false),
  };

  const api = registerSessionSubscriptionHandlers(registerHandler, parseWithSchema, service as never);
  const subscribe = handlers.get(IPC_CHANNELS.SESSION_SUBSCRIBE)!;
  const unsubscribe = handlers.get(IPC_CHANNELS.SESSION_UNSUBSCRIBE)!;

  return { api, wc, sent, subscribe, unsubscribe, emit: (event: RunEvent) => emit!(event) };
}

describe('3.0-SWM-2 宿主会话事件合批', () => {
  it('preload 共用一个宿主订阅，两种监听按独立生命周期接收新旧协议', async () => {
    await import('../../src/preload/index.js');
    type BatchBridge = DesktopBridge & { onEventBatch: (id: string, fn: (events: RunEvent[]) => void) => () => void };
    const bridge = electron.exposed.get('jiushililu') as BatchBridge;
    const single = vi.fn();
    const first = vi.fn();
    const last = vi.fn();
    const offSingle = bridge.subscribe!('sess-1', single);
    const offFirst = bridge.onEventBatch('sess-1', first);
    const offLast = bridge.onEventBatch('sess-1', last);
    expect(electron.invoke).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.SESSION_SUBSCRIBE, { sessionId: 'sess-1' });
    const deliver = electron.listeners.get(IPC_CHANNELS.SESSION_EVENT)!;
    const a = deltaEvent('sess-1', 'm', '甲');
    const b = deltaEvent('sess-1', 'm', '乙');
    const foreign = deltaEvent('sess-2', 'm', '另一个会话');
    deliver(null, { sessionId: 'sess-1', events: [a, foreign, b] });
    expect(single.mock.calls).toEqual([[a], [b]]);
    expect(first).toHaveBeenCalledExactlyOnceWith([a, b]);

    offSingle();
    offFirst();
    expect(electron.invoke).toHaveBeenCalledTimes(1);
    deliver(null, { sessionId: 'sess-1', event: b });
    expect(last.mock.calls).toEqual([[[a, b]], [[b]]]);
    expect(single.mock.calls).toEqual([[a], [b]]);
    expect(first).toHaveBeenCalledTimes(1);

    offLast();
    offLast();
    expect(electron.invoke).toHaveBeenCalledTimes(2);
    expect(electron.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SESSION_UNSUBSCRIBE, { sessionId: 'sess-1' });
  });

  it('20 条连续 delta 合批投递，批内严格保序且尾字不丢', () => {
    vi.useFakeTimers();
    try {
      const { wc, sent, subscribe, emit } = setup();
      subscribe(wc, { sessionId: 'sess-1' });

      const pieces = Array.from({ length: 20 }, (_, index) => `片段${index}；`);
      for (const piece of pieces) emit(deltaEvent('sess-1', 'msg-1', piece));
      // 合帧窗口未到：此时不应有任何投递。
      expect(sent).toHaveLength(0);
      vi.advanceTimersByTime(20);

      expect(sent).toHaveLength(1);
      expect(sent[0]!.channel).toBe(IPC_CHANNELS.SESSION_EVENT);
      const batch = sent[0]!.payload.events;
      expect(batch).toHaveLength(20);
      // 保序：批内顺序即到达顺序。
      expect(batch.map((event) => (event.payload as { contentDelta: string }).contentDelta)).toEqual(pieces);
      // 尾字不丢。
      expect(batch.map((event) => (event.payload as { contentDelta: string }).contentDelta).join('')).toBe(
        pieces.join(''),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['message.completed', 'turn.completed', 'turn.stopped', 'turn.failed', 'approval.requested', 'approval.resolved'] as const)(
    '%s 到达时立即冲刷，排在已缓冲 delta 之后', (type) => {
    vi.useFakeTimers();
    try {
      const { wc, sent, subscribe, emit } = setup();
      subscribe(wc, { sessionId: 'sess-1' });

      emit(deltaEvent('sess-1', 'msg-1', '甲'));
      emit(deltaEvent('sess-1', 'msg-1', '乙'));
      expect(sent).toHaveLength(0);

      emit({ ...completedEvent('sess-1', 'msg-1', '甲乙'), type } as RunEvent);
      // 未推进任何定时器：非 delta 事件必须已经发出去。
      expect(sent).toHaveLength(1);
      const types = sent[0]!.payload.events.map((event) => event.type);
      expect(types).toEqual(['message.delta', 'message.delta', type]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('退订前把缓冲尾巴发完，不丢最后一段增量', () => {
    vi.useFakeTimers();
    try {
      const { wc, sent, subscribe, unsubscribe, emit } = setup();
      subscribe(wc, { sessionId: 'sess-1' });
      emit(deltaEvent('sess-1', 'msg-1', '尾巴'));
      expect(sent).toHaveLength(0);

      unsubscribe(wc, { sessionId: 'sess-1' });
      expect(sent).toHaveLength(1);
      expect((sent[0]!.payload.events[0]!.payload as { contentDelta: string }).contentDelta).toBe('尾巴');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('清理订阅时先清掉已排定的定时器，窗口已销毁=%s', (destroyed) => {
    vi.useFakeTimers();
    try {
      const { api, wc, sent, subscribe, emit } = setup();
      subscribe(wc, { sessionId: 'sess-1' });
      emit(deltaEvent('sess-1', 'msg-1', '甲'));
      expect(vi.getTimerCount()).toBe(1);
      wc.isDestroyed.mockReturnValue(destroyed);
      api.cleanupWindow(wc.id);
      expect(vi.getTimerCount()).toBe(0);
      expect(sent).toHaveLength(destroyed ? 0 : 1);
      vi.advanceTimersByTime(50);
      expect(sent).toHaveLength(destroyed ? 0 : 1);
      expect(api.subscribedWindowIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
