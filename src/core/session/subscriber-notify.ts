import type { RunEvent } from '../../shared/contracts.js';
import type { SessionRuntimeState } from './session-state.js';

export function notifySubscribers(state: SessionRuntimeState, sessionId: string, events: readonly RunEvent[]): void {
  if (events.length === 0) return;
  if (state.allSubscribers.size > 0) {
    for (const evt of events) {
      for (const listener of state.allSubscribers) {
        try {
          listener(evt);
        } catch {
          // 全局监听者（如桌面通知）失败不影响会话本身
        }
      }
    }
  }
  const listeners = state.subscribers.get(sessionId);
  if (!listeners) return;
  for (const evt of events) {
    for (const listener of listeners) {
      listener(evt);
    }
  }
}
