import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  pluginGetConfigInputSchema,
  pluginInvokeInputSchema,
  pluginListInputSchema,
  pluginMarketAddSourceInputSchema,
  pluginMarketRemoveSourceInputSchema,
  pluginOfficialIdInputSchema,
  pluginOfficialUninstallInputSchema,
  pluginPackExportInputSchema,
  pluginPackInspectInputSchema,
  pluginPackInstallInputSchema,
  pluginPickExportPathInputSchema,
  pluginResolveStickerMediaInputSchema,
  pluginSaveConfigInputSchema,
  pluginSetEnabledInputSchema,
  pluginSetRevokedInputSchema,
  pluginSetTrustInputSchema,
  pluginSigningTrustSignerInputSchema,
  pluginUninstallInputSchema,
} from '../ipc-schemas.js';
import type { DesktopHostActions } from '../ipc-router.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

/**
 * 插件能力宿主动作（全部可选：缺项即「当前宿主未提供插件能力」）。
 *
 * 用 `Pick` 取根路由既有公开类型，避免同一组方法在两处各写一份声明后漂移。
 */
export type PluginHostActions = Pick<
  DesktopHostActions,
  | 'listPlugins'
  | 'setPluginEnabled'
  | 'invokePlugin'
  | 'setPluginTrust'
  | 'getPluginConfig'
  | 'savePluginConfig'
  | 'setPluginRevoked'
  | 'exportPluginPack'
  | 'inspectPluginPack'
  | 'installPluginPack'
  | 'uninstallPlugin'
  | 'getPluginSigningStatus'
  | 'generatePluginSigningKeypair'
  | 'trustPluginSigner'
  | 'listPluginMarket'
  | 'addPluginMarketSource'
  | 'removePluginMarketSource'
  | 'pickPluginPackFile'
  | 'pickPluginExportPath'
  | 'listOfficialPlugins'
  | 'installOfficialPlugin'
  | 'uninstallOfficialPlugin'
  | 'resolveStickerMedia'
>;

/**
 * 插件 IPC 门面。
 *
 * 口径：宿主未提供对应能力时一律报 UNSUPPORTED（而不是返回空数据或假成功）——
 * 界面据此如实显示「当前宿主未提供插件能力」，与「真的没有插件」是两件不同的事。
 */
export function registerPluginHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: PluginHostActions,
): void {
  registerHandler(IPC_CHANNELS.PLUGIN_LIST, (_wc, raw) => {
    const input = parseWithSchema(pluginListInputSchema, raw);
    return hostActions.listPlugins
      ? hostActions.listPlugins(input)
      : { plugins: [], pluginsDir: '', workspacePluginsDir: null };
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SET_ENABLED, (_wc, raw) => {
    const input = parseWithSchema(pluginSetEnabledInputSchema, raw);
    if (!hostActions.setPluginEnabled) {
      throw unsupported(t('errors.host.pluginToggle'));
    }
    return hostActions.setPluginEnabled(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_INVOKE, (_wc, raw) => {
    const input = parseWithSchema(pluginInvokeInputSchema, raw);
    if (!hostActions.invokePlugin) {
      throw unsupported(t('errors.host.pluginInvoke'));
    }
    return hostActions.invokePlugin(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SET_TRUST, (_wc, raw) => {
    const input = parseWithSchema(pluginSetTrustInputSchema, raw);
    if (!hostActions.setPluginTrust) {
      throw unsupported(t('errors.host.pluginTrust'));
    }
    return hostActions.setPluginTrust(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_GET_CONFIG, (_wc, raw) => {
    const input = parseWithSchema(pluginGetConfigInputSchema, raw);
    if (!hostActions.getPluginConfig) {
      throw unsupported(t('errors.host.pluginConfigRead'));
    }
    return hostActions.getPluginConfig(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SAVE_CONFIG, (_wc, raw) => {
    const input = parseWithSchema(pluginSaveConfigInputSchema, raw);
    if (!hostActions.savePluginConfig) {
      throw unsupported(t('errors.host.pluginConfigSave'));
    }
    return hostActions.savePluginConfig(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SET_REVOKED, (_wc, raw) => {
    const input = parseWithSchema(pluginSetRevokedInputSchema, raw);
    if (!hostActions.setPluginRevoked) {
      throw unsupported(t('errors.host.pluginRevocation'));
    }
    return hostActions.setPluginRevoked(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_PACK_EXPORT, (_wc, raw) => {
    const input = parseWithSchema(pluginPackExportInputSchema, raw);
    if (!hostActions.exportPluginPack) {
      throw unsupported(t('errors.host.pluginExport'));
    }
    return hostActions.exportPluginPack(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_PACK_INSPECT, (_wc, raw) => {
    const input = parseWithSchema(pluginPackInspectInputSchema, raw);
    if (!hostActions.inspectPluginPack) {
      throw unsupported(t('errors.host.pluginInspect'));
    }
    return hostActions.inspectPluginPack(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_PACK_INSTALL, (_wc, raw) => {
    const input = parseWithSchema(pluginPackInstallInputSchema, raw);
    if (!hostActions.installPluginPack) {
      throw unsupported(t('errors.host.pluginInstall'));
    }
    return hostActions.installPluginPack(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_UNINSTALL, (_wc, raw) => {
    const input = parseWithSchema(pluginUninstallInputSchema, raw);
    if (!hostActions.uninstallPlugin) {
      throw unsupported(t('errors.host.pluginUninstall'));
    }
    return hostActions.uninstallPlugin(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SIGNING_STATUS, () => {
    if (!hostActions.getPluginSigningStatus) {
      throw unsupported(t('errors.host.pluginSigning'));
    }
    return hostActions.getPluginSigningStatus();
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SIGNING_GENERATE, () => {
    if (!hostActions.generatePluginSigningKeypair) {
      throw unsupported(t('errors.host.pluginKey'));
    }
    return hostActions.generatePluginSigningKeypair();
  });
  registerHandler(IPC_CHANNELS.PLUGIN_SIGNING_TRUST_SIGNER, (_wc, raw) => {
    const input = parseWithSchema(pluginSigningTrustSignerInputSchema, raw);
    if (!hostActions.trustPluginSigner) {
      throw unsupported(t('errors.host.pluginTrustedSigners'));
    }
    return hostActions.trustPluginSigner(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_MARKET_LIST, () => {
    if (!hostActions.listPluginMarket) {
      throw unsupported(t('errors.host.pluginMarket'));
    }
    return hostActions.listPluginMarket();
  });
  registerHandler(IPC_CHANNELS.PLUGIN_MARKET_ADD_SOURCE, (_wc, raw) => {
    const input = parseWithSchema(pluginMarketAddSourceInputSchema, raw);
    if (!hostActions.addPluginMarketSource) {
      throw unsupported(t('errors.host.pluginSourceAdd'));
    }
    return hostActions.addPluginMarketSource(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_MARKET_REMOVE_SOURCE, (_wc, raw) => {
    const input = parseWithSchema(pluginMarketRemoveSourceInputSchema, raw);
    if (!hostActions.removePluginMarketSource) {
      throw unsupported(t('errors.host.pluginSourceRemove'));
    }
    return hostActions.removePluginMarketSource(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_PICK_PACK_FILE, () => {
    if (!hostActions.pickPluginPackFile) {
      throw unsupported(t('errors.host.pluginPickPackage'));
    }
    return hostActions.pickPluginPackFile();
  });
  registerHandler(IPC_CHANNELS.PLUGIN_PICK_EXPORT_PATH, (_wc, raw) => {
    const input = parseWithSchema(pluginPickExportPathInputSchema, raw);
    if (!hostActions.pickPluginExportPath) {
      throw unsupported(t('errors.host.pluginPickExport'));
    }
    return hostActions.pickPluginExportPath(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_OFFICIAL_LIST, () => {
    if (!hostActions.listOfficialPlugins) {
      return [];
    }
    return hostActions.listOfficialPlugins();
  });
  registerHandler(IPC_CHANNELS.PLUGIN_OFFICIAL_INSTALL, (_wc, raw) => {
    const input = parseWithSchema(pluginOfficialIdInputSchema, raw);
    if (!hostActions.installOfficialPlugin) {
      throw unsupported(t('errors.host.pluginOfficialInstall'));
    }
    return hostActions.installOfficialPlugin(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_OFFICIAL_UNINSTALL, (_wc, raw) => {
    const input = parseWithSchema(pluginOfficialUninstallInputSchema, raw);
    if (!hostActions.uninstallOfficialPlugin) {
      throw unsupported(t('errors.host.pluginOfficialUninstall'));
    }
    return hostActions.uninstallOfficialPlugin(input);
  });
  registerHandler(IPC_CHANNELS.PLUGIN_RESOLVE_STICKER_MEDIA, (_wc, raw) => {
    const input = parseWithSchema(pluginResolveStickerMediaInputSchema, raw);
    if (!hostActions.resolveStickerMedia) {
      throw unsupported(t('errors.host.pluginStickerMedia'));
    }
    return hostActions.resolveStickerMedia(input);
  });
}
