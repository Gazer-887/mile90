import {
  createEmptyWorkbenchLayout,
  type WorkbenchAddTabInput,
  type WorkbenchFileRename,
  type WorkbenchLayoutSnapshot,
  type WorkbenchMainPatch,
  type WorkbenchPane,
  type WorkbenchTabState,
  type WorkbenchWindowInfo,
  type WindowBounds,
} from '@shared/workbench-window';
import { t } from '@shared/i18n';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

/**
 * 工作台布局的渲染层入口。
 *
 * 关键约束：这里**不保存**布局真源。主进程是唯一状态源，本模块只缓存最近一次快照用于渲染，
 * 任何写入都走 IPC 并把返回快照覆盖缓存。这样主窗与拖出窗口看到的永远是同一份布局。
 */

let snapshot: WorkbenchLayoutSnapshot = createEmptyWorkbenchLayout();
let windowInfo: WorkbenchWindowInfo | null = null;
const listeners = new Set<(next: WorkbenchLayoutSnapshot) => void>();
const renameListeners = new Set<(rename: WorkbenchFileRename) => void>();
let unsubscribeBridge: (() => void) | null = null;
let initPromise: Promise<void> | null = null;

function emit(next: WorkbenchLayoutSnapshot): void {
  if (next.revision < snapshot.revision) return;
  snapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener(snapshot);
    } catch {
      // 单个订阅者异常不影响其他视图
    }
  }
}

function applySnapshot(next: WorkbenchLayoutSnapshot | null | undefined): void {
  if (!next) return;
  emit(next);
}

/** 首次使用时挂上广播并拉一次全量；宿主未提供多窗能力时保持空布局。 */
export function initWorkbenchLayout(): Promise<void> {
  if (initPromise) return initPromise;
  const bridge = getBridgeOrNull();
  const getLayout = bridge?.workbenchLayoutGet;
  const onLayout = bridge?.onWorkbenchLayout;
  if (!bridge || !getLayout || !onLayout) {
    initPromise = Promise.resolve();
    return initPromise;
  }
  initPromise = (async () => {
    if (!unsubscribeBridge) {
      unsubscribeBridge = onLayout((next, rename) => {
        // 先迁移缓冲，再让布局订阅者看到新的活动文件路径。
        if (rename) {
          for (const listener of [...renameListeners]) {
            try {
              listener(rename);
            } catch {
              // 单个编辑器监听失效时仍同步其余缓冲与窗口布局。
            }
          }
        }
        applySnapshot(next);
      });
    }
    try {
      const infoCall = bridge.workbenchLayoutGetWindowInfo;
      const [initial, info] = await Promise.all([
        getLayout(),
        infoCall ? infoCall().catch(() => null) : Promise.resolve(null),
      ]);
      applySnapshot(initial);
      windowInfo = info ?? null;
    } catch {
      // 宿主异常时保留空布局，界面按「没有页签」呈现，不伪造状态
    }
  })();
  return initPromise;
}

export function getLayoutSnapshot(): WorkbenchLayoutSnapshot {
  return snapshot;
}

export function getWindowInfo(): WorkbenchWindowInfo | null {
  return windowInfo;
}

/** 本窗口是否为拖出窗口；是则返回其承载的页签 id。 */
export function getDetachedTabId(): string | null {
  return windowInfo?.role === 'detached' ? windowInfo.tabId : null;
}

export function findTab(tabId: string | null | undefined): WorkbenchTabState | null {
  if (!tabId) return null;
  return snapshot.main.tabs.find((tab) => tab.id === tabId) ?? null;
}

export function subscribeWorkbenchLayout(
  listener: (next: WorkbenchLayoutSnapshot) => void,
): () => void {
  listeners.add(listener);
  listener(snapshot);
  void initWorkbenchLayout();
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeWorkbenchFileRenames(listener: (rename: WorkbenchFileRename) => void): () => void {
  renameListeners.add(listener);
  return () => { renameListeners.delete(listener); };
}

export function hasWorkbenchLayoutHost(): boolean {
  const bridge = getBridgeOrNull();
  return Boolean(bridge?.workbenchLayoutGet && bridge.onWorkbenchLayout);
}

async function dispatch<T>(
  action: (bridge: NonNullable<ReturnType<typeof getBridgeOrNull>>) => Promise<T>,
): Promise<WorkbenchLayoutSnapshot> {
  const bridge = getBridgeOrNull();
  if (!bridge?.workbenchLayoutGet) {
    return snapshot;
  }
  const result = await action(bridge);
  if (result && typeof result === 'object' && 'main' in (result as object)) {
    applySnapshot(result as unknown as WorkbenchLayoutSnapshot);
  }
  return snapshot;
}

export function patchMain(patch: WorkbenchMainPatch): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutPatchMain!(patch));
}

export function addTab(input: WorkbenchAddTabInput): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutAddTab!(input));
}

export function detachConversation(sessionId: string, bounds?: WindowBounds): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => {
    if (!bridge.workbenchDetachConversation) return Promise.reject(new Error(t('workbench.sessionWindowHostUnavailable')));
    return bridge.workbenchDetachConversation({ sessionId, bounds });
  });
}

export function closeTab(tabId: string): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutCloseTab!(tabId));
}

export function selectTab(
  tabId: string,
  pane: WorkbenchPane,
): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutSelectTab!(tabId, pane));
}

export function setTabDirty(
  tabId: string,
  dirty: boolean,
): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutSetTabDirty!(tabId, dirty));
}

/** 登记页签归属的 PTY：拖出/回嵌只换订阅者，shell 不重建。 */
export function setTabPty(
  tabId: string,
  ptyId: string | null,
): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutSetTabPty!(tabId, ptyId));
}

/** 编辑器内层活动文件切换时，同步外层工作台大标签标题与路径（F-01）。 */
export function setTabFile(
  tabId: string,
  filePath: string | null,
  title?: string | null,
): Promise<WorkbenchLayoutSnapshot> {
  const bridge = getBridgeOrNull();
  if (!bridge?.workbenchLayoutSetTabFile) {
    return Promise.resolve(snapshot);
  }
  return dispatch((b) =>
    b.workbenchLayoutSetTabFile!({
      tabId,
      filePath,
      ...(title !== undefined ? { title } : {}),
    }),
  );
}

export function detachTab(input: {
  tabId: string;
  sessionId: string;
  bounds?: WindowBounds | null;
}): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutDetachTab!(input));
}

export function reattach(windowId: string): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutReattach!(windowId));
}

export function focusWindow(windowId: string): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutFocusWindow!(windowId));
}

export function focusMain(): Promise<WorkbenchLayoutSnapshot> {
  return dispatch((bridge) => bridge.workbenchLayoutFocusMain!());
}

/** 测试用：重置模块级缓存，避免用例之间互相污染。 */
export function __resetWorkbenchLayoutForTests(): void {
  snapshot = createEmptyWorkbenchLayout();
  windowInfo = null;
  listeners.clear();
  unsubscribeBridge?.();
  unsubscribeBridge = null;
  initPromise = null;
}
