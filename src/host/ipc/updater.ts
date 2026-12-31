import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type { AppUpdateApplyResult, AppUpdateStatus } from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import { updaterApplyInputSchema } from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export interface DesktopUpdaterActions {
  getStatus(): Promise<AppUpdateStatus> | AppUpdateStatus;
  checkForUpdates(): Promise<AppUpdateStatus>;
  downloadUpdate(): Promise<AppUpdateStatus>;
  cancelDownload(): AppUpdateStatus | Promise<AppUpdateStatus>;
  applyUpdate(input?: { force?: boolean }): Promise<AppUpdateApplyResult>;
  onStatusChange(listener: (status: AppUpdateStatus) => void): () => void;
}

export function registerUpdaterHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: { updater?: DesktopUpdaterActions },
  getWindowWebContents: () => IpcTargetWebContents | IpcTargetWebContents[] | null,
): (() => void) | undefined {
  registerHandler(IPC_CHANNELS.UPDATER_GET_STATUS, () => {
    if (!hostActions.updater) {
      throw unsupported(t('errors.desktop.updatesCheck'));
    }
    return hostActions.updater.getStatus();
  });

  registerHandler(IPC_CHANNELS.UPDATER_CHECK, () => {
    if (!hostActions.updater) {
      throw unsupported(t('errors.desktop.updatesCheck'));
    }
    return hostActions.updater.checkForUpdates();
  });

  registerHandler(IPC_CHANNELS.UPDATER_DOWNLOAD, () => {
    if (!hostActions.updater) {
      throw unsupported(t('errors.desktop.updatesDownload'));
    }
    return hostActions.updater.downloadUpdate();
  });

  registerHandler(IPC_CHANNELS.UPDATER_CANCEL_DOWNLOAD, () => {
    if (!hostActions.updater) {
      throw unsupported(t('errors.desktop.updatesDownload'));
    }
    return hostActions.updater.cancelDownload();
  });

  registerHandler(IPC_CHANNELS.UPDATER_APPLY, (_wc, raw) => {
    if (!hostActions.updater) {
      throw unsupported(t('errors.desktop.updatesInstall'));
    }
    const input = parseWithSchema(updaterApplyInputSchema, raw);
    return hostActions.updater.applyUpdate(input);
  });

  return hostActions.updater?.onStatusChange((status) => {
    const rawTargets = getWindowWebContents();
    const targets = Array.isArray(rawTargets) ? rawTargets : rawTargets ? [rawTargets] : [];
    for (const target of targets) {
      if (target.isDestroyed?.()) continue;
      try {
        target.send(IPC_CHANNELS.UPDATER_STATUS_EVENT, status);
      } catch {
        // 关窗与状态推送交错时静默跳过
      }
    }
  });
}
