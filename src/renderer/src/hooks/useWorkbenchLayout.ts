import { useEffect, useState } from 'react';
import type { WorkbenchLayoutSnapshot } from '@shared/workbench-window';
import {
  getLayoutSnapshot,
  initWorkbenchLayout,
  subscribeWorkbenchLayout,
} from '@renderer/services/workbench-layout-client';

/**
 * 订阅主进程广播的工作台布局快照。
 *
 * 渲染层不持有布局真源：这里拿到的永远是最新快照，写入一律走 workbench-layout-client。
 * 宿主未提供多窗能力时返回 null，调用方据此回退到本地页签状态。
 */
export function useWorkbenchLayout(): WorkbenchLayoutSnapshot | null {
  const [snapshot, setSnapshot] = useState<WorkbenchLayoutSnapshot | null>(() => {
    const current = getLayoutSnapshot();
    return current.revision > 0 ? current : null;
  });

  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribeWorkbenchLayout((next) => {
      if (alive) setSnapshot(next);
    });
    void initWorkbenchLayout();
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  return snapshot;
}
