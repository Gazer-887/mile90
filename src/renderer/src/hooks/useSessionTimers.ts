import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SessionTimerSnapshot } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

/**
 * 主会话定时唤醒倒计时条（M12-1）。
 *
 * 平时**整条隐身**：没有待触发定时器时不占输入台上方任何空间——
 * 这是一条只在「模型自己定了闹钟」时才出现的提示，不该常驻在界面上。
 *
 * 轮询而不是订阅：定时器状态变化没有推送通道（它由内核在轮次边界与扫描时改），
 * 可见时按有无任务切换轮询周期，倒计时单独用本地时钟更新。
 */
export interface SessionTimersState {
  /** 宿主是否提供定时唤醒能力；false = 整条隐藏。 */
  available: boolean;
  /** 当前待触发的定时器；没有则 null。 */
  pending: SessionTimerSnapshot | null;
  /** 距离触发的剩余秒数（已到点为 0）。 */
  remainingSeconds: number;
  busy: boolean;
  cancel: () => Promise<void>;
  wakeNow: () => Promise<void>;
  refresh: () => Promise<void>;
}

const ACTIVE_POLL_INTERVAL_MS = 3_000;
const IDLE_POLL_INTERVAL_MS = 10_000;

export function useSessionTimers(sessionId: string | null): SessionTimersState {
  const [available, setAvailable] = useState(false);
  const [pending, setPending] = useState<SessionTimerSnapshot | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [busy, setBusy] = useState(false);
  // 异步回执防串台：切会话后旧回执不得覆盖新会话的定时器。
  const requestSeq = useRef(0);
  const sessionRef = useRef<{ id: string | null } | null>(null);

  useLayoutEffect(() => {
    sessionRef.current = { id: sessionId };
    setAvailable(false);
    setPending(null);
    setRemainingSeconds(0);
    setBusy(false);
    return () => {
      sessionRef.current = null;
      requestSeq.current += 1;
    };
  }, [sessionId]);

  const refresh = useCallback(async () => {
    if (sessionRef.current?.id !== sessionId) return;
    const bridge = getBridgeOrNull();
    if (!sessionId || !bridge?.listSessionTimers) {
      setAvailable(false);
      setPending(null);
      return;
    }
    const seq = ++requestSeq.current;
    try {
      const timers = await bridge.listSessionTimers(sessionId);
      if (seq !== requestSeq.current) return;
      setAvailable(true);
      const next = timers.find((timer) => timer.status === 'pending') ?? null;
      setPending(next);
    } catch {
      if (seq !== requestSeq.current) return;
      // 读取失败按「没有定时器」处理：倒计时条是辅助信息，不该因它弹错误。
      setPending(null);
    }
  }, [sessionId]);

  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => {
      const shown = document.visibilityState !== 'hidden';
      setVisible(shown);
      if (shown && sessionId) void refresh();
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [sessionId, refresh]);

  const interval = pending ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
  useEffect(() => {
    if (!sessionId || !visible) return;
    const handle = setInterval(() => void refresh(), interval);
    return () => clearInterval(handle);
  }, [sessionId, refresh, visible, interval]);

  // 倒计时按本地时钟走：轮询只负责发现「定时器没了」，不走动显示。
  useEffect(() => {
    if (!pending) {
      setRemainingSeconds(0);
      return;
    }
    if (!visible) return;
    const tick = () => {
      const fireMs = Date.parse(pending.fireAt);
      setRemainingSeconds(Number.isFinite(fireMs) ? Math.max(0, Math.ceil((fireMs - Date.now()) / 1000)) : 0);
    };
    tick();
    const handle = setInterval(tick, 1_000);
    return () => clearInterval(handle);
  }, [pending, visible]);

  const cancel = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!pending || !bridge?.cancelSessionTimer) return;
    const owner = sessionRef.current;
    if (owner?.id !== sessionId) return;
    setBusy(true);
    try {
      await bridge.cancelSessionTimer(pending.id);
    } finally {
      if (sessionRef.current === owner) {
        setBusy(false);
        await refresh();
      }
    }
  }, [pending, refresh, sessionId]);

  const wakeNow = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!pending || !bridge?.wakeSessionNow) return;
    const owner = sessionRef.current;
    if (owner?.id !== sessionId) return;
    setBusy(true);
    try {
      await bridge.wakeSessionNow(pending.id);
    } finally {
      if (sessionRef.current === owner) {
        setBusy(false);
        await refresh();
      }
    }
  }, [pending, refresh, sessionId]);

  return { available, pending, remainingSeconds, busy, cancel, wakeNow, refresh };
}
