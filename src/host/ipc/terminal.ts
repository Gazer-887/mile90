import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type { WorkbenchPort } from '../../core/ports.js';
import type { DesktopShellId } from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  ptyIdInputSchema,
  ptySubscriptionInputSchema,
  workbenchPtyCreateInputSchema,
  workbenchPtyResizeInputSchema,
  workbenchPtyWriteInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export interface DesktopShellActions {
  listAvailableShells(): Promise<DesktopShellId[]> | DesktopShellId[];
}

export function registerShellListHandler(
  registerHandler: IpcHandlerRegistrar,
  hostActions: DesktopShellActions,
): void {
  registerHandler(IPC_CHANNELS.SHELLS_LIST, () =>
    hostActions.listAvailableShells(),
  );
}

export function registerTerminalHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  getWorkbenchPort: () => WorkbenchPort,
): { cleanupWindow(webContentsId: number): void; subscribedWindowIds(): number[] } {
  type Subscription = { subscriptionId: string | null; unsub: () => void; wc: IpcTargetWebContents };
  const ptySubscriptions = new Map<number, Map<string, Subscription>>();

  function pruneDestroyedForPty(ptyId: string) {
    for (const [id, entries] of ptySubscriptions) {
      const entry = entries.get(ptyId);
      if (entry?.wc.isDestroyed?.()) {
        entry.unsub();
        entries.delete(ptyId);
        if (!entries.size) ptySubscriptions.delete(id);
      }
    }
  }

  registerHandler(IPC_CHANNELS.PTY_CREATE, (_wc, raw) => {
    const input = parseWithSchema(workbenchPtyCreateInputSchema, raw);
    return getWorkbenchPort().ptyCreate(input);
  });
  registerHandler(IPC_CHANNELS.PTY_WRITE, (_wc, raw) => {
    const input = parseWithSchema(workbenchPtyWriteInputSchema, raw);
    return getWorkbenchPort().ptyWrite(input.ptyId, input.data);
  });
  registerHandler(IPC_CHANNELS.PTY_RESIZE, (_wc, raw) => {
    const input = parseWithSchema(workbenchPtyResizeInputSchema, raw);
    return getWorkbenchPort().ptyResize(input.ptyId, input.cols, input.rows);
  });
  registerHandler(IPC_CHANNELS.PTY_CLOSE, (_wc, raw) => {
    const input = parseWithSchema(ptyIdInputSchema, raw);
    return getWorkbenchPort().ptyClose(input.ptyId);
  });
  registerHandler(IPC_CHANNELS.PTY_TAKEOVER_START, (_wc, raw) => {
    const { ptyId } = parseWithSchema(ptyIdInputSchema, raw);
    const port = getWorkbenchPort();
    if (!port.ptyStartTakeover) {
      throw unsupported(t('errors.ipcHost.terminalTakeover'));
    }
    return port.ptyStartTakeover(ptyId);
  });
  registerHandler(IPC_CHANNELS.PTY_TAKEOVER_END, (_wc, raw) => {
    const { ptyId } = parseWithSchema(ptyIdInputSchema, raw);
    const port = getWorkbenchPort();
    if (!port.ptyEndTakeover) {
      throw unsupported(t('errors.ipcHost.terminalTakeover'));
    }
    return port.ptyEndTakeover(ptyId);
  });
  registerHandler(IPC_CHANNELS.PTY_SUBSCRIBE, (wc, raw) => {
    const { ptyId, subscriptionId } = parseWithSchema(ptySubscriptionInputSchema, raw);
    pruneDestroyedForPty(ptyId);
    const wcMap = ptySubscriptions.get(wc.id) ?? new Map<string, Subscription>();
    const existing = wcMap.get(ptyId);
    if (existing && (!subscriptionId || subscriptionId === existing.subscriptionId)) {
      return { subscribed: true, ptyId };
    }
    if (existing) {
      existing.unsub();
      wcMap.delete(ptyId);
      if (!wcMap.size) ptySubscriptions.delete(wc.id);
    }
    const unsub = getWorkbenchPort().ptySubscribe(ptyId, (event) => {
      if (event.ptyId !== ptyId || wc.isDestroyed?.()) return;
      try {
        wc.send(IPC_CHANNELS.PTY_EVENT, subscriptionId ? { ptyId, subscriptionId, event } : { ptyId, event });
      } catch {
        // 关窗与事件投递交错时静默跳过
      }
    });
    wcMap.set(ptyId, { subscriptionId: subscriptionId ?? null, unsub, wc });
    ptySubscriptions.set(wc.id, wcMap);
    return { subscribed: true, ptyId };
  });
  registerHandler(IPC_CHANNELS.PTY_UNSUBSCRIBE, (wc, raw) => {
    const { ptyId, subscriptionId } = parseWithSchema(ptySubscriptionInputSchema, raw);
    const wcMap = ptySubscriptions.get(wc.id);
    const existing = wcMap?.get(ptyId);
    if (subscriptionId && existing?.subscriptionId && existing.subscriptionId !== subscriptionId) {
      return { subscribed: true, ptyId };
    }
    if (existing && wcMap) {
      existing.unsub();
      wcMap.delete(ptyId);
      if (!wcMap.size) ptySubscriptions.delete(wc.id);
    }
    return { subscribed: false, ptyId };
  });

  return {
    cleanupWindow(webContentsId) {
      const ptyMap = ptySubscriptions.get(webContentsId);
      if (ptyMap) {
        for (const entry of ptyMap.values()) {
          entry.unsub();
        }
        ptySubscriptions.delete(webContentsId);
      }
    },
    subscribedWindowIds: () => [...ptySubscriptions.keys()],
  };
}
