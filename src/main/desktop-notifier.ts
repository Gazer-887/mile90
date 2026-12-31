/**
 * 桌面通知（M6-5 第 4b 项 · 候选池 E-15）：窗口没在前台时，长任务完成 / 出错、等待审批、模型提问，
 * 发 Windows 原生通知；点通知恢复窗口并切到对应会话。
 *
 * 只做「该不该发、发什么」的判断与节流，真正弹通知、聚焦窗口由主进程注入，便于单测。
 * 正文只写会话标题与状态，不带消息原文或参数（锁屏可见）。
 */
import type { BackgroundTaskChangeEvent, RunEvent, Session } from '../shared/contracts.js';
import { t } from '../shared/i18n/index.js';

export type DesktopNoticeKind = 'completed' | 'failed' | 'denied' | 'approval' | 'question' | 'vault' | 'backgroundTaskFailed';

export interface DesktopNoticeSettings {
  desktopNotifications: boolean;
  desktopNotificationSound: boolean;
}

export interface DesktopNotifierDeps {
  /** 主窗口此刻是否在前台（有焦点且未最小化）。 */
  isWindowFocused: () => boolean;
  getSettings: () => DesktopNoticeSettings;
  getSession: (sessionId: string) => Pick<Session, 'id' | 'title' | 'kind' | 'parentSessionId'> | null;
  show: (input: { title: string; body: string; silent: boolean; onClick: () => void }) => void;
  /** 点通知：恢复并聚焦主窗口，切到这个会话。 */
  openSession: (sessionId: string) => void;
  nowMs: () => number;
  /** 同一会话同一类别的最短间隔，默认 10 秒。 */
  throttleMs?: number;
}

/** 事件 → 通知类别；不需要通知的事件返回 null。 */
export function classifyRunEvent(event: Pick<RunEvent, 'type'> & { payload?: unknown }): DesktopNoticeKind | null {
  switch (event.type) {
    case 'turn.completed':
      return 'completed';
    case 'turn.failed': {
      const code = (event.payload as { error?: { code?: unknown } } | null | undefined)?.error?.code;
      // 主动取消不打扰；审批拒绝单独提示「已拒绝，未执行」，避免误报成出错中止
      if (code === 'ABORTED') return null;
      if (code === 'APPROVAL_DENIED') return 'denied';
      return 'failed';
    }
    case 'approval.requested':
      return 'approval';
    case 'vault.requested':
      return 'vault';
    case 'question.requested':
      return 'question';
    default:
      return null;
  }
}

function clip(text: string, max: number): string {
  const clean = text.replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : clean;
}

export function buildNoticeBody(sessionTitle: string, kind: DesktopNoticeKind): string {
  const title = clip(sessionTitle || t('errors.noticeUntitledSession'), 40);
  return t(`errors.notice.${kind}`, { title });
}

export function createDesktopNotifier(deps: DesktopNotifierDeps) {
  const throttleMs = deps.throttleMs ?? 10_000;
  const lastShown = new Map<string, number>();
  const seen = new Set<string>();

  function notify(sessionId: string, kind: DesktopNoticeKind, id?: string) {
    try {
      const settings = deps.getSettings();
      if (!settings.desktopNotifications || deps.isWindowFocused()) return;
      const session = deps.getSession(sessionId);
      if (!session) return;
      const request = kind === 'approval' || kind === 'question' || kind === 'vault';
      if (session.kind !== 'main' && !request && kind !== 'backgroundTaskFailed') return;
      const target = session.kind !== 'main' && session.parentSessionId
        ? deps.getSession(session.parentSessionId) ?? session : session;
      // 有规范请求/任务标识时只按标识去重：相邻的不同请求或不同失败任务不得被 10 秒节流吞掉。
      // 只有缺标识的旧载荷才退到「会话 + 类别」节流，且必须在确认弹出后才落去重/节流状态。
      const identity = id ? kind + ':' + id : '';
      if (identity && seen.has(identity)) return;
      const throttleKey = id ? '' : (request ? sessionId : target.id) + ':' + kind;
      const now = throttleKey ? deps.nowMs() : 0;
      if (throttleKey) {
        const previous = lastShown.get(throttleKey);
        if (previous !== undefined && now - previous < throttleMs) return;
      }
      deps.show({
        title: t('common.brandName'),
        body: buildNoticeBody(target.title, kind),
        silent: !settings.desktopNotificationSound,
        onClick: () => deps.openSession(target.id),
      });
      if (identity) {
        seen.add(identity);
        if (seen.size > 500) seen.delete(seen.values().next().value!);
      } else if (throttleKey) {
        lastShown.set(throttleKey, now);
        if (lastShown.size > 500) lastShown.delete(lastShown.keys().next().value!);
      }
    } catch {
      // 系统通知失败不影响会话。
    }
  }

  return {
    handle(event: RunEvent) {
      // 请求结算后释放去重键：既避免未结算键被 FIFO 挤出后重报，也允许同一标识在未来合法复用。
      if (event.type === 'approval.resolved') {
        seen.delete('approval:' + event.payload.audit.approvalId);
        return;
      }
      if (event.type === 'question.resolved') {
        seen.delete('question:' + event.payload.requestId);
        return;
      }
      if (event.type === 'vault.resolved') {
        seen.delete('vault:' + event.payload.requestId);
        return;
      }
      const kind = classifyRunEvent(event);
      if (!kind) return;
      const id = event.type === 'approval.requested' || event.type === 'question.requested' ||
        event.type === 'vault.requested' ? event.payload?.request?.id : undefined;
      notify(event.sessionId, kind, id);
    },
    handleBackgroundTask(event: BackgroundTaskChangeEvent) {
      if (event.type === 'finished' && event.status === 'exited' && event.exitCode !== 0 && event.sessionId) {
        notify(event.sessionId, 'backgroundTaskFailed', event.taskId);
      }
    },
  };
}
