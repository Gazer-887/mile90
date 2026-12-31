import { IPC_CHANNELS } from '../ipc-channels.js';
import { setTitleBarOverlayInputSchema } from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

/** 按调用方 webContents 生效的窗口控制。 */
export interface WindowControlsActions {
  minimize(webContentsId: number): void;
  toggleMaximize(webContentsId: number): boolean;
  close(webContentsId: number): void;
  isMaximized(webContentsId: number): boolean;
  setTitleBarOverlayColors(
    webContentsId: number,
    colors: { color: string; symbolColor: string },
  ): void;
}

export interface WindowControlsHostActions {
  /** 优先使用多窗宿主，缺少该能力时调用单窗方法。 */
  windowControls?: WindowControlsActions;
  minimizeWindow(): Promise<void> | void;
  toggleMaximizeWindow(): Promise<boolean> | boolean;
  closeWindow(): Promise<void> | void;
  isWindowMaximized(): Promise<boolean> | boolean;
  setTitleBarOverlayColors(input: { color: string; symbolColor: string }): Promise<void> | void;
}

export function registerWindowControlHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  hostActions: WindowControlsHostActions,
): void {
  registerHandler(IPC_CHANNELS.APP_WINDOW_MINIMIZE, (wc) => {
    if (hostActions.windowControls) {
      hostActions.windowControls.minimize(wc.id);
      return null;
    }
    return hostActions.minimizeWindow();
  });
  registerHandler(IPC_CHANNELS.APP_WINDOW_TOGGLE_MAXIMIZE, (wc) => {
    if (hostActions.windowControls) {
      return hostActions.windowControls.toggleMaximize(wc.id);
    }
    return hostActions.toggleMaximizeWindow();
  });
  registerHandler(IPC_CHANNELS.APP_WINDOW_CLOSE, (wc) => {
    if (hostActions.windowControls) {
      hostActions.windowControls.close(wc.id);
      return null;
    }
    return hostActions.closeWindow();
  });
  registerHandler(IPC_CHANNELS.APP_WINDOW_IS_MAXIMIZED, (wc) => {
    if (hostActions.windowControls) {
      return hostActions.windowControls.isMaximized(wc.id);
    }
    return hostActions.isWindowMaximized();
  });
  registerHandler(IPC_CHANNELS.APP_WINDOW_SET_TITLEBAR_OVERLAY, (wc, raw) => {
    const input = parseWithSchema(setTitleBarOverlayInputSchema, raw);
    const colors = {
      color: input?.color ?? '#f4f0ee',
      symbolColor: input?.symbolColor ?? '#1f1c1e',
    };
    if (hostActions.windowControls) {
      hostActions.windowControls.setTitleBarOverlayColors(wc.id, colors);
      return null;
    }
    return hostActions.setTitleBarOverlayColors(colors);
  });
}
