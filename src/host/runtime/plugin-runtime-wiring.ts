import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PluginHost } from '../plugin-host.js';
import { restrictedSearchRoots } from '../../core/security/path-guard.js';
import {
  LocalMarketplaceService,
  OfficialPluginCatalogService,
  PluginSigningStore,
} from '../../core/plugins/index.js';
import type { HostAppRuntimeOptions } from './runtime-options.js';
import type { openRuntimeStorage } from './runtime-bootstrap.js';
import { buildPathPolicy } from './path-permissions.js';

export function createPluginRuntime(
  options: HostAppRuntimeOptions,
  base: ReturnType<typeof openRuntimeStorage>,
) {
  const { layout, credentialPort, storage, clock, pathPolicy, settingsStore } = base;

  // 本地插件宿主：桌面端才加载；CLI 不碰插件（插件可能带 GUI 依赖）。
  // 必须在 6 大注册表之前创建，以便把活跃组合包按命名空间注入。
  const toPluginCredId = (key: string): string =>
    `plg_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 24)}`;
  const toPluginSigningCredId = (key: string): string =>
    `plgsig_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 24)}`;
  const pluginSecretKeys = new Set<string>();
  const pluginCredentialPort = {
    hasSecret: (key: string): boolean => {
      if (pluginSecretKeys.has(key)) return true;
      return fs.existsSync(path.join(layout.credentialsDir, `${toPluginCredId(key)}.cred.json`));
    },
    getSecret: (key: string): Promise<string | null> =>
      credentialPort.getKey(toPluginCredId(key)),
    setSecret: (key: string, value: string): Promise<void> => {
      pluginSecretKeys.add(key);
      return credentialPort.setKey(toPluginCredId(key), value).catch((err) => {
        pluginSecretKeys.delete(key);
        throw err;
      });
    },
    deleteSecret: async (key: string): Promise<void> => {
      const hadKey = pluginSecretKeys.has(key);
      pluginSecretKeys.delete(key);
      try {
        await credentialPort.deleteKey(toPluginCredId(key));
      } catch (err) {
        if (hadKey) {
          pluginSecretKeys.add(key);
        }
        throw err;
      }
    },
  };
  const canUseCredentialPortForSigning =
    Boolean(options.credentialPort) ||
    (options.kind === 'desktop' && Boolean(options.safeStorage?.isEncryptionAvailable()));
  const pluginSigningStore =
    options.kind === 'desktop'
      ? new PluginSigningStore({
          baseDataDir: layout.baseDataDir,
          readState: (k) => storage.getAppState(k),
          writeState: (k, v) => storage.setAppState(k, v),
          allowPlaintextFallback: layout.isTestMode,
          ...(canUseCredentialPortForSigning
            ? {
                secretStore: {
                  getSecret: (key: string) =>
                    credentialPort.getKey(toPluginSigningCredId(key)),
                  setSecret: (key: string, val: string) =>
                    credentialPort.setKey(toPluginSigningCredId(key), val),
                  deleteSecret: (key: string) =>
                    credentialPort.deleteKey(toPluginSigningCredId(key)),
                },
              }
            : {}),
          clock,
        })
      : null;
  let localMarketplace: LocalMarketplaceService | null = null;
  const pluginHost =
    options.kind === 'desktop'
      ? new PluginHost({
          // 内置插件在前（Plan 18 默认不传），用户插件在后（数据目录，可覆盖同名）。
          pluginsDirs: [
            ...(options.builtinPluginsDir ? [options.builtinPluginsDir] : []),
            layout.pluginsDir,
          ],
          builtinPluginsDir: options.builtinPluginsDir ?? null,
          // 持久化插件数据落在用户数据目录，与安装目录解耦（重装升级不丢语音模型等大文件，T-25）。
          pluginDataRoot: path.join(layout.baseDataDir, 'plugin-data'),
          appVersion: options.appVersion ?? '0.0.0',
          clock,
          // 三态：未设置返回 undefined（内置插件默认启用、用户插件默认关闭）。
          readEnabled: (pluginId) => {
            const saved = storage.getAppState(`plugin:${pluginId}:enabled`);
            return typeof saved === 'boolean' ? saved : undefined;
          },
          writeEnabled: (pluginId, enabled) => {
            storage.setAppState(`plugin:${pluginId}:enabled`, enabled);
          },
          credentialPort: pluginCredentialPort,
          storageDir: layout.storageDir,
          baseDataDir: layout.baseDataDir,
          protectedRoots: options.protectedRoots,
          getDiskCleanupProtectedRoots: () => [
            ...options.protectedRoots ?? [],
            ...restrictedSearchRoots('', buildPathPolicy(pathPolicy, settingsStore.load())),
          ],
          trashPath: options.trashPath,
          pathPolicy,
          readState: (k) => storage.getAppState(k),
          writeState: (k, v) => storage.setAppState(k, v),
          extraRevocations: () => localMarketplace?.collectAllRevocations() ?? [],
          requireCapabilityTrust: true,
        })
      : null;
  const officialCatalog =
    options.kind === 'desktop' && options.officialPluginsDir && pluginHost
      ? new OfficialPluginCatalogService({
          officialPluginsDir: options.officialPluginsDir,
          pluginHost,
          pluginDataRoot: path.join(layout.baseDataDir, 'plugin-data'),
        })
      : null;
  localMarketplace =
    pluginHost && pluginSigningStore
      ? new LocalMarketplaceService({
          pluginHost,
          signingStore: pluginSigningStore,
          pathPolicy,
          readState: (k) => storage.getAppState(k),
          writeState: (k, v) => storage.setAppState(k, v),
          clock,
        })
      : null;
  let pluginsReadyPromise: Promise<void> = Promise.resolve();
  if (pluginHost) {
    // 扫描失败不影响启动：插件是可选能力，不能拖住主程序。
    // 同步读清单（快）先把列表建出来，界面能立刻显示「装了什么」。
    try {
      pluginHost.scanAndLoadSync();
    } catch {
      // 插件目录不可读等情况：当作没有插件
    }
    // 先同步升级已安装的官方推荐插件（保留禁用偏好与既有数据），再激活已启用插件。
    pluginsReadyPromise = (async () => {
      if (officialCatalog) {
        await officialCatalog.syncInstalledOfficialPlugins().catch(() => undefined);
      }
      await pluginHost.activateEnabled().catch(() => undefined);
    })();
  }

  return {
    pluginHost, localMarketplace, pluginSigningStore, officialCatalog, pluginsReadyPromise,
  };
}
