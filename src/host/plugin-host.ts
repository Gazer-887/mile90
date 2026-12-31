import {
  PluginManager,
  type PluginActivateContext,
  type PluginActiveBundle,
  type PluginCredentialPort,
  type PluginManagerOptions,
  type PluginModule,
  type PluginUiSlotEntry,
} from '../core/plugins/index.js';
import { DISK_CLEANUP_PLUGIN_ID } from '../shared/plugin.js';

export type {
  PluginActivateContext,
  PluginActiveBundle,
  PluginCredentialPort,
  PluginModule,
  PluginUiSlotEntry,
};

const DISK_CLEANUP_PROTECTED_ROOTS = Symbol.for('jiushililu.diskCleanup.protectedRoots');

export interface PluginHostOptions extends PluginManagerOptions {
  getDiskCleanupProtectedRoots?: () => readonly string[];
}

/**
 * 本地插件宿主（薄壳包装 `PluginManager`）。
 *
 * 向后兼容：当调用方未传 `readState` 且未显式指定 `requireCapabilityTrust` 时，
 * 默认 `requireCapabilityTrust = false` 以兼容既有单元测试；
 * 当宿主注入 `readState` 或显式设置 `requireCapabilityTrust: true` 时，严格开启 SHA-256 信任闸。
 */
export class PluginHost extends PluginManager {
  private readonly getDiskCleanupProtectedRoots: PluginHostOptions['getDiskCleanupProtectedRoots'];

  constructor(options: PluginHostOptions) {
    super({
      ...options,
      requireCapabilityTrust: options.requireCapabilityTrust ?? Boolean(options.readState),
    });
    this.getDiskCleanupProtectedRoots = options.getDiskCleanupProtectedRoots;
  }

  override invoke(...[pluginId, method, args, options]: Parameters<PluginManager['invoke']>): Promise<unknown> {
    if (pluginId !== DISK_CLEANUP_PLUGIN_ID || !this.getDiskCleanupProtectedRoots) {
      return super.invoke(pluginId, method, args, options);
    }
    const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
    return super.invoke(pluginId, method, {
      ...input,
      [DISK_CLEANUP_PROTECTED_ROOTS]: this.getDiskCleanupProtectedRoots,
    }, options);
  }
}
