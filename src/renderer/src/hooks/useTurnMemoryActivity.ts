import { useCallback, useEffect, useRef, useState } from 'react';
import type { TurnMemoryActivityRecord } from '@shared/contracts';
import { memoryGetTurnActivity, memoryMarkTurnActivityRead, memorySubscribe } from '@renderer/services/host-bridge';

type ActivityMap = Map<string, TurnMemoryActivityRecord>;
const empty: ReadonlyMap<string, TurnMemoryActivityRecord> = new Map();

export function useTurnMemoryActivity(sessionId: string | null) {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; records: ActivityMap } | null>(null);
  const generation = useRef(0);
  const current = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!sessionId || current.current !== sessionId) return;
    const version = ++generation.current;
    try {
      const rows = await memoryGetTurnActivity({ sessionId });
      if (version !== generation.current) return;
      const records: ActivityMap = new Map();
      for (const row of rows) {
        if (row.sessionId === sessionId) records.set(row.turnId, row);
      }
      setSnapshot({ sessionId, records });
    } catch {
      // 暂时断连时保留最近快照，下一次事件重试。
    }
  }, [sessionId]);

  useEffect(() => {
    current.current = sessionId;
    if (!sessionId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = memorySubscribe(event => {
      if (event.type !== 'entry.changed' &&
          !(event.type === 'turnActivity.changed' && event.sessionId === sessionId)) return;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 50);
    });
    void refresh();
    return () => {
      current.current = null;
      generation.current++;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [sessionId, refresh]);

  const markRead = useCallback(async (turnId: string) => {
    const target = snapshot?.sessionId === sessionId ? snapshot.records.get(turnId) : undefined;
    if (!sessionId || current.current !== sessionId || !target?.unread) return;
    generation.current++;
    setSnapshot(prev => {
      const record = prev?.records.get(turnId);
      if (!prev || prev.sessionId !== sessionId || !record?.unread) return prev;
      const records = new Map(prev.records);
      records.set(turnId, { ...record, unread: false });
      return { sessionId, records };
    });
    try {
      await memoryMarkTurnActivityRead({
        sessionId, turnId, seenSavedIds: target.saved.map(item => item.id),
      });
    } catch {
      setSnapshot(prev => {
        const record = prev?.records.get(turnId);
        if (!prev || prev.sessionId !== sessionId || !record) return prev;
        const records = new Map(prev.records);
        records.set(turnId, { ...record, unread: true });
        return { sessionId, records };
      });
    }
    await refresh();
  }, [sessionId, snapshot, refresh]);

  return { activity: snapshot?.sessionId === sessionId ? snapshot.records : empty, markRead, refresh };
}
