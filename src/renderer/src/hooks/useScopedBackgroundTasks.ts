import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScopedBackgroundTaskSummary } from '@shared/contracts';
import { getBackgroundTaskTail, listBackgroundTasks, subscribeBackgroundTasks } from '@renderer/services/host-bridge';
import { classifyBackgroundTaskTone } from '@renderer/utils/attention-state';

export function useScopedBackgroundTasks(sessionId: string | null, onTaskFailed: (task: ScopedBackgroundTaskSummary) => void) {
  const [tasks, setTasks] = useState<ScopedBackgroundTaskSummary[]>([]);
  const notifiedFailedIdsRef = useRef(new Set<string>());
  const failed = useRef(onTaskFailed);
  failed.current = onTaskFailed;
  useEffect(() => {
    setTasks([]);
    if (!sessionId) return;
    let disposed = false;
    let requestSeq = 0;
    const finishedIds = new Set<string>();
    const refresh = async (seq: number) => {
      const rows = await listBackgroundTasks(sessionId).catch(() => null);
      if (!rows || disposed || seq !== requestSeq) return;
      setTasks(rows);
      const seen = notifiedFailedIdsRef.current;
      for (const row of rows) {
        // 只消费已在本次快照里确认进入终态的记录：漏列或仍在运行的项留待下次快照核对，绝不整集清空。
        if (!finishedIds.has(row.taskId) || row.status === 'running') continue;
        finishedIds.delete(row.taskId);
        if (classifyBackgroundTaskTone(row) !== 'failed' || seen.has(row.taskId)) continue;
        seen.add(row.taskId);
        if (seen.size > 500) seen.delete(seen.values().next().value!);
        failed.current(row);
      }
      while (finishedIds.size > 500) {
        const oldest = finishedIds.values().next().value;
        if (oldest === undefined) break;
        finishedIds.delete(oldest);
      }
    };
    let scheduled = false;
    const unsubscribe = subscribeBackgroundTasks(event => {
      // 事件到达即作废在途旧序号：旧列表回执即使在微任务刷新前返回，也不能碰新到的 finished 记录。
      requestSeq += 1;
      if (event.type === 'finished') finishedIds.add(event.taskId);
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!disposed) void refresh(requestSeq);
      });
    });
    void refresh(++requestSeq);
    return () => { disposed = true; unsubscribe?.(); };
  }, [sessionId]);

  const loadTail = useCallback(async (taskId: string) => {
    if (!sessionId) throw new Error('NOT_FOUND');
    return getBackgroundTaskTail(sessionId, taskId);
  }, [sessionId]);
  return { backgroundTasks: tasks.filter(task => task.ownerSessionId === sessionId), loadTail };
}
