import { t } from '../../shared/i18n/index.js';
import { z } from 'zod';
import { unsupported } from '../../core/errors.js';
import type { AppSettings, AppSettingsPatch, ProxyConnectionResult, ProxyStatus } from '../../shared/desktop.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import { updateSettingsInputSchema } from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

const firecrawlKeySchema = z.string().trim().min(1).max(4096).regex(/^[!-~]+$/).nullable();

export interface DesktopSettingsActions {
  hasFirecrawlKey?(): Promise<boolean>;
  setFirecrawlKey?(key: string | null): Promise<boolean>;
  getSettings(): Promise<AppSettings> | AppSettings;
  updateSettings(patch: AppSettingsPatch): Promise<AppSettings> | AppSettings;
  getProxyStatus?(): Promise<ProxyStatus>;
  testProxyConnection?(): Promise<ProxyConnectionResult>;
}

export function registerSettingsHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: DesktopSettingsActions,
): void {
  registerHandler(IPC_CHANNELS.SETTINGS_GET, () => hostActions.getSettings());
  registerHandler(IPC_CHANNELS.SETTINGS_PROXY_STATUS, () => {
    if (!hostActions.getProxyStatus) throw unsupported(t('settings.proxyUnsupportedTransport'));
    return hostActions.getProxyStatus();
  });
  registerHandler(IPC_CHANNELS.SETTINGS_PROXY_TEST, () => {
    if (!hostActions.testProxyConnection) throw unsupported(t('settings.proxyUnsupportedTransport'));
    return hostActions.testProxyConnection();
  });
  registerHandler(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_STATUS, () => {
    if (!hostActions.hasFirecrawlKey) throw unsupported(t('errors.desktop.firecrawlKeySettings'));
    return hostActions.hasFirecrawlKey();
  });
  registerHandler(IPC_CHANNELS.SETTINGS_FIRECRAWL_KEY_SET, (_wc, raw) => {
    if (!hostActions.setFirecrawlKey) throw unsupported(t('errors.desktop.firecrawlKeySettings'));
    return hostActions.setFirecrawlKey(parseWithSchema(firecrawlKeySchema, raw));
  });
  registerHandler(IPC_CHANNELS.SETTINGS_UPDATE, (_wc, raw) => {
    const patch = parseWithSchema(updateSettingsInputSchema, raw);
    return hostActions.updateSettings(patch);
  });
}
