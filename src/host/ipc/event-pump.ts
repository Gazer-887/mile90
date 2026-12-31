import type { RegisterDesktopIpcOptions } from './router-types.js';

const FLUSH_MS = 40;
const MAX_EVENTS = 16;

export interface EventPumpLifecycle {
  cleanupWindow(webContentsId: number): void;
  unsubscribe(): void;
  dispose(): void;
}

/** 团队与子代理各自持有一个缓冲，只向仍在订阅的受控窗口投递。 */
export function createEventPump<T>({ channel, getWindowWebContents, source }: {
  channel: string;
  getWindowWebContents: RegisterDesktopIpcOptions['getWindowWebContents'];
  source?: { subscribe(listener: (event: T) => void): () => void };
}) {
  const subscribers = new Set<number>();
  const buffer: T[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flush(): void {
    timer = null;
    if (buffer.length === 0) return;
    const events = buffer.splice(0);
    if (subscribers.size === 0) return;
    const windows = getWindowWebContents();
    for (const wc of Array.isArray(windows) ? windows : [windows]) {
      if (!wc || !subscribers.has(wc.id) || wc.isDestroyed?.()) continue;
      try {
        wc.send(channel, { events });
      } catch {
        // 投递与关窗交错时，该窗口下次读取状态即可补齐。
      }
    }
  }

  let unsubscribe = source?.subscribe((event) => {
    if (subscribers.size === 0) return;
    buffer.push(event);
    if (buffer.length >= MAX_EVENTS) {
      if (timer) clearTimeout(timer);
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, FLUSH_MS);
      timer.unref?.();
    }
  });

  return {
    subscribeWindow(id: number) {
      subscribers.add(id);
    },
    cleanupWindow(id: number) {
      subscribers.delete(id);
    },
    // 宿主退订与本地清理分别由组装根安排，保留和更新通知的既有顺序。
    unsubscribe() {
      unsubscribe?.();
      unsubscribe = undefined;
    },
    dispose() {
      subscribers.clear();
      buffer.length = 0;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
