import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS } from '../host/ipc-channels.js';
import { decodeIpcEnvelope } from '../shared/bridge-error.js';
import type { BackgroundTaskChangeEvent, MemoryEvent, ReviewProgressEvent, SubagentEvent, TeamEvent } from '../shared/contracts.js';
import type { DesktopBridge, HardwareSnapshot } from '../shared/desktop.js';

export async function invokeIpc<T>(channel: string, arg?: unknown): Promise<T> {
  const envelope = await ipcRenderer.invoke(channel, arg);
  return decodeIpcEnvelope<T>(envelope);
}

const hardwareListeners = new Set<(snapshot: HardwareSnapshot) => void>();
const relayHardwareSnapshot = (_event: IpcRendererEvent, snapshot: HardwareSnapshot): void => {
  for (const listener of hardwareListeners) {
    try {
      listener(snapshot);
    } catch {
      // 单个订阅回调的异常不影响其他订阅者。
    }
  }
};

/**
 * 团队事件监听者（M4）。
 *
 * 与 session 事件不同，团队事件不按 id 分桶：`TeamEvent` 自己带 teamId，渲染层按需筛。
 * 主进程那侧已经按窗口节流批量投递（`TEAM_EVENT` 一次带一批 events），这里逐条分发。
 */
const teamEventListeners = new Set<(event: TeamEvent) => void>();
let teamEventsSubscribed = false;

/**
 * 惰性订阅：第一个监听者出现时才让主进程开始推。
 * 为什么不是 preload 加载即订阅：没打开团队看板的窗口不该被每条留言推醒。
 */
function ensureTeamEvents(): void {
  if (teamEventsSubscribed) return;
  teamEventsSubscribed = true;
  void invokeIpc(IPC_CHANNELS.TEAM_SUBSCRIBE).catch(() => {
    // 宿主未接团队能力：订阅失败静默，订阅方仍可走 TEAM_STATUS 轮询状态的降级路径
    teamEventsSubscribed = false;
  });
}

ipcRenderer.on(
  IPC_CHANNELS.TEAM_EVENT,
  (_event: IpcRendererEvent, payload: { events?: TeamEvent[] } | undefined) => {
    const events = payload?.events;
    if (!Array.isArray(events) || events.length === 0) return;
    for (const item of events) {
      if (!item || typeof item.type !== 'string' || typeof item.teamId !== 'string') continue;
      for (const listener of teamEventListeners) {
        try {
          listener(item);
        } catch {
          // 单个监听器报错不影响后续事件投递
        }
      }
    }
  },
);

const subagentEventListeners = new Set<(event: SubagentEvent) => void>();
let subagentEventsSubscribed = false;

function ensureSubagentEvents(): void {
  if (subagentEventsSubscribed) return;
  subagentEventsSubscribed = true;
  void invokeIpc(IPC_CHANNELS.SUBAGENT_SUBSCRIBE).catch(() => {
    subagentEventsSubscribed = false;
  });
}

ipcRenderer.on(
  IPC_CHANNELS.SUBAGENT_EVENT,
  (_event: IpcRendererEvent, payload: { events?: SubagentEvent[] } | undefined) => {
    const events = payload?.events;
    if (!Array.isArray(events) || events.length === 0) return;
    for (const item of events) {
      if (!item || typeof item.type !== 'string') continue;
      for (const listener of subagentEventListeners) {
        try {
          listener(item);
        } catch {
          // 单个监听器报错不影响后续事件投递
        }
      }
    }
  },
);

const memoryEventListeners = new Set<(event: MemoryEvent) => void>();
let memoryEventsSubscribed = false;

function ensureMemoryEvents(): void {
  if (memoryEventsSubscribed) return;
  memoryEventsSubscribed = true;
  void invokeIpc(IPC_CHANNELS.MEMORY_SUBSCRIBE).catch(() => {
    memoryEventsSubscribed = false;
  });
}

ipcRenderer.on(
  IPC_CHANNELS.MEMORY_EVENT,
  (_event: IpcRendererEvent, payload: { events?: MemoryEvent[] } | undefined) => {
    const events = payload?.events;
    if (!Array.isArray(events) || events.length === 0) return;
    for (const item of events) {
      if (!item || typeof item.type !== 'string') continue;
      for (const listener of memoryEventListeners) {
        try {
          listener(item);
        } catch {
          // 单个监听器报错不影响后续事件投递
        }
      }
    }
  },
);

const reviewEventListeners = new Set<(event: ReviewProgressEvent) => void>();
let reviewEventsSubscribed = false;

function ensureReviewEvents(): void {
  if (reviewEventsSubscribed) return;
  reviewEventsSubscribed = true;
  void invokeIpc(IPC_CHANNELS.REVIEW_SUBSCRIBE).catch(() => {
    reviewEventsSubscribed = false;
  });
}

ipcRenderer.on(
  IPC_CHANNELS.REVIEW_EVENT,
  (_event: IpcRendererEvent, payload: { events?: ReviewProgressEvent[] } | undefined) => {
    const events = payload?.events;
    if (!Array.isArray(events) || events.length === 0) return;
    for (const item of events) {
      if (!item || typeof item.reviewId !== 'string' || typeof item.phase !== 'string') continue;
      for (const listener of reviewEventListeners) {
        try {
          listener(item);
        } catch {
          // 单个订阅回调异常不影响后续事件投递。
        }
      }
    }
  },
);

export const reviewSubscribe: NonNullable<DesktopBridge['reviewSubscribe']> = (listener) => {
  reviewEventListeners.add(listener);
  ensureReviewEvents();
  return () => {
    reviewEventListeners.delete(listener);
    if (reviewEventListeners.size === 0 && reviewEventsSubscribed) {
      reviewEventsSubscribed = false;
      void invokeIpc(IPC_CHANNELS.REVIEW_UNSUBSCRIBE).catch(() => {});
    }
  };
};

export const subscribeHardware: NonNullable<DesktopBridge['subscribeHardware']> = (listener) => {
  const relay = (snapshot: HardwareSnapshot) => listener(snapshot);
  hardwareListeners.add(relay);
  if (hardwareListeners.size === 1) {
    ipcRenderer.on(IPC_CHANNELS.HARDWARE_SNAPSHOT_EVENT, relayHardwareSnapshot);
    void invokeIpc(IPC_CHANNELS.HARDWARE_SUBSCRIBE).catch(() => {});
  }
  return () => {
    if (hardwareListeners.delete(relay) && hardwareListeners.size === 0) {
      ipcRenderer.removeListener(IPC_CHANNELS.HARDWARE_SNAPSHOT_EVENT, relayHardwareSnapshot);
      void invokeIpc(IPC_CHANNELS.HARDWARE_UNSUBSCRIBE).catch(() => {});
    }
  };
};

export const onTeamEvent: NonNullable<DesktopBridge['onTeamEvent']> = (listener: (event: TeamEvent) => void) => {
  teamEventListeners.add(listener);
  ensureTeamEvents();
  return () => {
    teamEventListeners.delete(listener);
    // 最后一个监听者离开就让主进程停下：没有消费者的窗口不该继续收广播。
    // 退订失败无所谓（主进程那边清理窗口订阅时也会删），所以不 catch 回来重试。
    if (teamEventListeners.size === 0 && teamEventsSubscribed) {
      teamEventsSubscribed = false;
      void invokeIpc(IPC_CHANNELS.TEAM_UNSUBSCRIBE).catch(() => {});
    }
  };
};

export const onSubagentEvent: NonNullable<DesktopBridge['onSubagentEvent']> = (listener: (event: SubagentEvent) => void) => {
  subagentEventListeners.add(listener);
  ensureSubagentEvents();
  return () => {
    subagentEventListeners.delete(listener);
    if (subagentEventListeners.size === 0 && subagentEventsSubscribed) {
      subagentEventsSubscribed = false;
      void invokeIpc(IPC_CHANNELS.SUBAGENT_UNSUBSCRIBE).catch(() => {});
    }
  };
};

export const memorySubscribe: NonNullable<DesktopBridge['memorySubscribe']> = (listener: (event: MemoryEvent) => void) => {
  memoryEventListeners.add(listener);
  ensureMemoryEvents();
  return () => {
    memoryEventListeners.delete(listener);
    if (memoryEventListeners.size === 0 && memoryEventsSubscribed) {
      memoryEventsSubscribed = false;
      void invokeIpc(IPC_CHANNELS.MEMORY_UNSUBSCRIBE).catch(() => {});
    }
  };
};

const backgroundListeners = new Set<(event: BackgroundTaskChangeEvent) => void>();
ipcRenderer.on(IPC_CHANNELS.BACKGROUND_TASKS_EVENT, (_, payload: { events: BackgroundTaskChangeEvent[] }) => {
  for (const event of payload.events) {
    for (const listener of backgroundListeners) {
      try { listener(event); } catch { /* 独立分发 */ }
    }
  }
});

export const subscribeBackgroundTasks: NonNullable<DesktopBridge['subscribeBackgroundTasks']> = listener => {
  if (!backgroundListeners.size) void invokeIpc(IPC_CHANNELS.BACKGROUND_TASKS_SUBSCRIBE).catch(() => undefined);
  backgroundListeners.add(listener);
  return () => {
    if (backgroundListeners.delete(listener) && !backgroundListeners.size) {
      void invokeIpc(IPC_CHANNELS.BACKGROUND_TASKS_UNSUBSCRIBE).catch(() => undefined);
    }
  };
};
