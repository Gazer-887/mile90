import { t } from '../../shared/i18n/index.js';
import { validationError } from '../../core/errors.js';
import type {
  WorkbenchAddTabInput,
  WorkbenchLayoutCommand,
  WorkbenchLayoutSnapshot,
  WorkbenchMainPatch,
  WorkbenchPane,
  WorkbenchWindowInfo,
  WindowBounds,
} from '../../shared/workbench-window.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  workbenchAddTabInputSchema,
  workbenchCloseTabInputSchema,
  workbenchDetachTabInputSchema,
  workbenchDetachConversationInputSchema,
  workbenchFocusWindowInputSchema,
  workbenchMainPatchInputSchema,
  workbenchReattachInputSchema,
  workbenchSelectTabInputSchema,
  workbenchSetTabDirtyInputSchema,
  workbenchSetTabFileInputSchema,
  workbenchSetTabPtyInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

/** 布局宿主执行窗口操作，提供共享快照和调用窗口身份。 */
export interface WorkbenchLayoutActions {
  getSnapshot(): WorkbenchLayoutSnapshot;
  dispatch(
    command: WorkbenchLayoutCommand,
    senderWebContentsId: number,
  ): WorkbenchLayoutSnapshot;
  getWindowInfo(webContentsId: number): WorkbenchWindowInfo | null;
}

export function registerWorkbenchLayoutQueryHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  requireLayout: () => Pick<WorkbenchLayoutActions, 'getSnapshot' | 'getWindowInfo'>,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_GET, () => requireLayout().getSnapshot());

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_GET_WINDOW_INFO, (wc) => {
    const layout = requireLayout();
    const info = layout.getWindowInfo(wc.id);
    if (!info) {
      throw validationError(t('errors.ipcHost.windowNotRegistered'));
    }
    return info;
  });
}

export function registerWorkbenchLayoutMainAndTabHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  dispatchLayout: (wc: IpcTargetWebContents, command: WorkbenchLayoutCommand) => WorkbenchLayoutSnapshot,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_PATCH_MAIN, (wc, raw) => {
    const patch = parseWithSchema(workbenchMainPatchInputSchema, raw) as WorkbenchMainPatch;
    return dispatchLayout(wc, { type: 'main-patch', patch });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_ADD_TAB, (wc, raw) => {
    const input = parseWithSchema(workbenchAddTabInputSchema, raw) as WorkbenchAddTabInput;
    return dispatchLayout(wc, { type: 'add-tab', input });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_CLOSE_TAB, (wc, raw) => {
    const { tabId } = parseWithSchema(workbenchCloseTabInputSchema, raw);
    return dispatchLayout(wc, { type: 'close-tab', tabId });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_SELECT_TAB, (wc, raw) => {
    const { tabId, pane } = parseWithSchema(workbenchSelectTabInputSchema, raw) as {
      tabId: string;
      pane: WorkbenchPane;
    };
    return dispatchLayout(wc, { type: 'select-tab', tabId, pane });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_DIRTY, (wc, raw) => {
    const { tabId, dirty } = parseWithSchema(workbenchSetTabDirtyInputSchema, raw);
    return dispatchLayout(wc, { type: 'set-tab-dirty', tabId, dirty });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_PTY, (wc, raw) => {
    const { tabId, ptyId } = parseWithSchema(workbenchSetTabPtyInputSchema, raw);
    return dispatchLayout(wc, { type: 'set-tab-pty', tabId, ptyId });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_SET_TAB_FILE, (wc, raw) => {
    const { tabId, filePath, title } = parseWithSchema(workbenchSetTabFileInputSchema, raw);
    return dispatchLayout(wc, {
      type: 'set-tab-file',
      tabId,
      filePath,
      ...(title !== undefined ? { title } : {}),
    });
  });
}

export function registerWorkbenchLayoutWindowHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  dispatchLayout: (wc: IpcTargetWebContents, command: WorkbenchLayoutCommand) => WorkbenchLayoutSnapshot,
): void {
  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_TAB, (wc, raw) => {
    const input = parseWithSchema(workbenchDetachTabInputSchema, raw) as {
      tabId: string;
      sessionId: string;
      bounds?: WindowBounds | null;
    };
    return dispatchLayout(wc, {
      type: 'detach',
      tabId: input.tabId,
      sessionId: input.sessionId,
      bounds: input.bounds ?? null,
    });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_REATTACH, (wc, raw) => {
    const { windowId, closeOnly } = parseWithSchema(workbenchReattachInputSchema, raw);
    return dispatchLayout(wc, { type: 'reattach', windowId, ...(closeOnly ? { closeOnly } : {}) });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_DETACH_CONVERSATION, (wc, raw) => {
    const { sessionId, bounds } = parseWithSchema(workbenchDetachConversationInputSchema, raw);
    return dispatchLayout(wc, { type: 'detach-conversation', sessionId, bounds: bounds ?? null });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_WINDOW, (wc, raw) => {
    const { windowId } = parseWithSchema(workbenchFocusWindowInputSchema, raw);
    return dispatchLayout(wc, { type: 'focus-window', windowId });
  });

  registerHandler(IPC_CHANNELS.WORKBENCH_LAYOUT_FOCUS_MAIN, (wc) =>
    dispatchLayout(wc, { type: 'focus-main' }),
  );
}
