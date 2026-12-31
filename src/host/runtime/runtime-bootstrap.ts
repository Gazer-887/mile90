import { t } from '../../shared/i18n/index.js';
import { FIRECRAWL_CREDENTIAL_ID } from '../../core/tools/web-tools.js';
import fs from 'node:fs';
import path from 'node:path';
import { systemClock } from '../../core/clock.js';
import { storageIsolationError, unsupported, validationError } from '../../core/errors.js';
import { resolveCanonicalPath } from '../../core/paths.js';
import { ProviderAccountStore } from './provider-account-store.js';
import type { CredentialPort } from '../../core/ports.js';
import type { GenericMultiProtocolProvider } from '../../core/provider/index.js';
import type { PathPolicyConfig } from '../../core/security/index.js';
import type { SessionService } from '../../core/session-service.js';
import { SqliteStorage } from '../../core/sqlite-storage.js';
import { BackgroundTaskManager } from '../../core/tools/background-tasks.js';
import { EnvCredentialPort } from '../credential-cli.js';
import { deleteLegacyCredential, SafeStorageCredentialPort } from '../credential-desktop.js';
import {
  CompositeCredentialPort,
  SharedWin32CredentialPort,
  Win32CredManCredentialPort,
} from '../credential-win32.js';
import {
  assertDataDirMatchesLocalConfigIdentity,
  assertDataDirWritableForRuntime,
  ensureHostDirectories,
  getDefaultLocalConfigPath,
  resolveHostDataLayout,
  validateHostLayoutSeparation,
  withPinnedLocalConfigDataDir,
  type PinnedDataDirContext,
} from '../data-dir.js';
import { AppSettingsStore } from '../app-settings-schema.js';
import { DEFAULT_PROTECTED_VAULT_PATHS, type HostAppRuntimeOptions } from './runtime-options.js';
import type { HostAppRuntime } from '../app-runtime.js';

function resolveProtectedVaultPaths(
  explicitVaultPaths: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  const candidates: string[] = [
    ...(explicitVaultPaths ?? DEFAULT_PROTECTED_VAULT_PATHS),
  ];
  const envVaultPaths = env.JIUSHILILU_VAULT_PATHS?.trim();
  if (envVaultPaths) {
    for (const seg of envVaultPaths.split(path.delimiter)) {
      if (seg.trim()) {
        candidates.push(seg.trim());
      }
    }
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const item of candidates) {
    const abs = path.resolve(item);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(abs);
    }
  }
  return resolved;
}

/** 先注册审批与事件回调，再在各服务创建后绑定到同一个实例。 */
export interface RuntimeBindings {
  serviceRef: SessionService | null;
  genericProviderRef: GenericMultiProtocolProvider | null;
  runtimeRef: HostAppRuntime | null;
}

export function openRuntimeStorage(
  options: HostAppRuntimeOptions,
  getAppVersion: () => string,
) {
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const layout = (() => {
    if (options.preResolvedLayout) {
      if (options.testMode === true && !options.preResolvedLayout.isTestMode) {
        throw storageIsolationError(
          t('errors.hostStage.testLayoutRequired'),
        );
      }
      if (
        options.explicitDataDir?.trim() &&
        resolveCanonicalPath(options.explicitDataDir.trim()) !==
          resolveCanonicalPath(options.preResolvedLayout.baseDataDir)
      ) {
        throw storageIsolationError(
          t('errors.hostStage.layoutMismatch', { layout: options.preResolvedLayout.baseDataDir, explicit: options.explicitDataDir }),
        );
      }
      return options.preResolvedLayout;
    }
    return resolveHostDataLayout({
      env,
      explicitDataDir: options.explicitDataDir,
      localConfigPath: options.localConfigPath,
      testMode: options.testMode === true,
    });
  })();
  const extraRoots = options.workspaceRoots ?? [];
  validateHostLayoutSeparation(layout, extraRoots);
  const localCfgCheckOpts =
    layout.source === 'local-config'
      ? {
          localConfigPath:
            layout.localConfigPath ?? options.localConfigPath ?? getDefaultLocalConfigPath({ env }),
          expectedLocalConfigIdentity: layout.localConfigIdentity,
          requireLocalConfigMatch: true,
        }
      : undefined;
  const {
    storage,
    existingProjectRoots,
    ownedCreatedSubdirs,
    pinnedRuntimeDirFd,
  } = withPinnedLocalConfigDataDir(
    layout.baseDataDir,
    localCfgCheckOpts?.expectedLocalConfigIdentity ?? layout.observedDataDirIdentity,
    t('errors.hostStage.startRuntime'),
    (ctx: PinnedDataDirContext) => {
      assertDataDirWritableForRuntime(
        layout.baseDataDir,
        t('errors.hostStage.startRuntime'),
        localCfgCheckOpts,
      );
      const { createdSubdirs } = ensureHostDirectories(layout, {
        pinnedBasePath: !layout.isTestMode ? ctx.pinnedBasePath : undefined,
      });
      const storageDirForOpen = !layout.isTestMode
        ? path.join(ctx.pinnedBasePath, 'storage')
        : layout.storageDir;
      const dbPathForOpen = path.join(storageDirForOpen, path.basename(layout.dbPath));

      const openedStorage = new SqliteStorage({
        dataDir: storageDirForOpen,
        dbPath: dbPathForOpen,
        workspaceRoots: [layout.defaultWorkspaceDir, ...extraRoots],
        requireTestMarker: layout.isTestMode,
        clock,
      });
      try {
        // 启动即巡检：把没有活租约却仍停在 running 的轮次收敛为终态，
        // 避免界面长期显示「正在执行 N 分钟」而实际没有任何进程在跑。
        openedStorage.reconcileOrphanRunsOnStartup();

        const projectRoots = openedStorage.listProjects().map((p) => p.rootPath);
        if (projectRoots.length > 0) {
          validateHostLayoutSeparation(layout, projectRoots);
        }
        if (localCfgCheckOpts) {
          assertDataDirMatchesLocalConfigIdentity(
            layout.baseDataDir,
            localCfgCheckOpts.localConfigPath,
            t('errors.hostStage.startRuntime'),
            {
              expectedIdentity: localCfgCheckOpts.expectedLocalConfigIdentity,
              requireConfigMatch: true,
            },
          );
        }
        return {
          storage: openedStorage,
          existingProjectRoots: projectRoots,
          ownedCreatedSubdirs: createdSubdirs,
          pinnedRuntimeDirFd:
            !layout.isTestMode && process.platform === 'linux' ? ctx.dirFd : null,
        };
      } catch (err) {
        try {
          openedStorage.close();
        } catch {
          // preserve primary startup error
        }
        throw err;
      }
    },
    {
      pinIfExistingWithoutConfigIdentity: layout.source === 'local-config',
      keepDirFdOpenOnSuccess: process.platform === 'linux' && !layout.isTestMode,
      testOnPinnedBeforeWrite: options.testOnPinnedLocalConfigBeforeWrite,
      onPostCheckError: ({ storage: s, pinnedRuntimeDirFd: fdToClose }, postDirFd) => {
        try {
          s.close();
        } catch {
          // preserve post-check failure
        }
        const resolvedFd = postDirFd ?? fdToClose;
        if (typeof resolvedFd === 'number') {
          try {
            fs.closeSync(resolvedFd);
          } catch {
            // ignore fd close error
          }
        }
      },
    },
  );
  void existingProjectRoots;
  const settingsStore = new AppSettingsStore(layout.configPath);
  storage.setDefaultPermissionMode(() => {
    const s = settingsStore.load();
    return s.rememberPermissionMode && s.lastPermissionMode
      ? s.lastPermissionMode
      : s.defaultPermissionMode;
  });
  const resolvedAppVersion = options.appVersion ?? getAppVersion();
  const backgroundTasks = new BackgroundTaskManager({ clock });
  /**
   * 测试模式保留各宿主的隔离凭证适配器。
   */
  const createWin32CredentialStore = (): Win32CredManCredentialPort | null => {
    if (process.platform !== 'win32' || options.testMode === true || layout.isTestMode) {
      return null;
    }
    return new Win32CredManCredentialPort({ baseDataDir: layout.baseDataDir });
  };
  let credentialPort: CredentialPort;
  let cliEnvCredentialPort: CredentialPort | null = null;
  if (options.credentialPort) {
    credentialPort = options.credentialPort;
  } else if (options.kind === 'desktop' && options.safeStorage) {
    const legacy = new SafeStorageCredentialPort({
      credentialsDir: layout.credentialsDir,
      safeStorage: options.safeStorage,
    });
    const win32Store = createWin32CredentialStore();
    credentialPort = win32Store ? new SharedWin32CredentialPort(win32Store, legacy) : legacy;
  } else if (options.kind === 'cli') {
    const envPort = new EnvCredentialPort(env);
    cliEnvCredentialPort = envPort;
    const win32Store = createWin32CredentialStore();
    if (win32Store) {
      const shared = new SharedWin32CredentialPort(win32Store, {
        deleteKey: (providerId) => deleteLegacyCredential(layout.credentialsDir, providerId),
      });
      credentialPort = new CompositeCredentialPort({ readPorts: [envPort, shared], writePort: shared });
    } else {
      credentialPort = envPort;
    }
  } else {
    credentialPort = new SafeStorageCredentialPort({
      credentialsDir: layout.credentialsDir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw unsupported(t('errors.credential.encryptionUnavailable'));
        },
        decryptString: () => {
          throw unsupported(t('errors.credential.decryptionUnavailable'));
        },
      },
    });
  }
  const trackedCredentialSecrets = new Map<string, string>();
  const trackSecret = (id: string, value: string | null): string | null => {
    const normalized = typeof value === 'string' ? value.trim() : '';
    if (normalized.length >= 6) {
      trackedCredentialSecrets.set(id, normalized);
    } else {
      trackedCredentialSecrets.delete(id);
    }
    return value;
  };
  const rawCredentialPort = credentialPort;
  credentialPort = {
    hasKey: (id) => rawCredentialPort.hasKey(id),
    async getKey(id) {
      return trackSecret(id, await rawCredentialPort.getKey(id));
    },
    async setKey(id, apiKey) {
      await rawCredentialPort.setKey(id, apiKey);
      trackSecret(id, apiKey);
    },
    async deleteKey(id) {
      await rawCredentialPort.deleteKey(id);
      trackedCredentialSecrets.delete(id);
    },
  };
  const allowTestEnvCredentialFallback =
    options.kind === 'desktop' &&
    layout.isTestMode &&
    env.JIUSHILILU_TEST_ENV_CREDENTIAL === '1';
  const readTestEnvFallbackKey = (providerId: string): string | null => {
    if (!allowTestEnvCredentialFallback) {
      return null;
    }
    if (providerId !== 'deepseek' && providerId !== 'default') {
      return null;
    }
    const envKey = env.DEEPSEEK_API_KEY;
    if (typeof envKey !== 'string') {
      return null;
    }
    const trimmed = envKey.trim();
    return trimmed.length > 0 ? trimmed : null;
  };
  const assertNonReservedProviderId = (providerId: string): void => {
    const normalized = providerId.trim().toLowerCase();
    if (normalized === FIRECRAWL_CREDENTIAL_ID || normalized === 'firecrawl_api_key') throw validationError(t('errors.hostStage.searchCredentialId'));
    if (normalized.startsWith('plg_') || normalized.startsWith('plgsig_')) {
      throw validationError(t('errors.hostStage.providerReservedPrefix', { id: providerId }));
    }
  };
  const providerAccountStore = new ProviderAccountStore(storage, credentialPort);
  const allowDeepseekFallback = (id: string) => id.trim() === 'default'
    && !storage.getProviderConfig('default') && !providerAccountStore.isLegacyRetired('default');
  const providerCredentials: CredentialPort = {
    async hasKey(providerId: string): Promise<boolean> {
      assertNonReservedProviderId(providerId);
      // CLI 环境变量不是持久槽位，保持 EnvCredentialPort 在 readPorts 首位的直读优先级，不受池 legacyRetired 屏蔽。
      if (cliEnvCredentialPort && await cliEnvCredentialPort.hasKey(providerId)) {
        return true;
      }
      if (await providerAccountStore.hasAnyKey(providerId)) {
        return true;
      }
      if (allowDeepseekFallback(providerId)) {
        if (cliEnvCredentialPort && await cliEnvCredentialPort.hasKey('deepseek')) {
          return true;
        }
        if (await providerAccountStore.hasAnyKey('deepseek')) {
          return true;
        }
      }
      return trackSecret(providerId, readTestEnvFallbackKey(providerId)) !== null;
    },
    async getKey(providerId: string): Promise<string | null> {
      assertNonReservedProviderId(providerId);
      if (cliEnvCredentialPort) {
        const envKey = await cliEnvCredentialPort.getKey(providerId);
        if (envKey !== null) return trackSecret(providerId, envKey);
      }
      const direct = await providerAccountStore.getPrimaryKey(providerId);
      if (direct !== null) {
        return direct;
      }
      if (allowDeepseekFallback(providerId)) {
        if (cliEnvCredentialPort) {
          const envDeepseekKey = await cliEnvCredentialPort.getKey('deepseek');
          if (envDeepseekKey !== null) return trackSecret(providerId, envDeepseekKey);
        }
        const deepseekKey = await providerAccountStore.getPrimaryKey('deepseek');
        if (deepseekKey !== null) {
          return deepseekKey;
        }
      }
      return trackSecret(providerId, readTestEnvFallbackKey(providerId));
    },
    setKey: (providerId, apiKey) => {
      assertNonReservedProviderId(providerId);
      return providerAccountStore.setDefaultAccountKey(providerId, apiKey);
    },
    deleteKey: (providerId) => {
      assertNonReservedProviderId(providerId);
      return providerAccountStore.deleteDefaultAccountKey(providerId);
    },
  };
  const vaultPaths = resolveProtectedVaultPaths(options.vaultPaths, env);
  const pathPolicy: PathPolicyConfig = {
    storageDir: layout.storageDir,
    dbPath: layout.dbPath,
    logsDir: layout.logsDir,
    configPath: layout.configPath,
    credentialsDir: layout.credentialsDir,
    vaultPaths,
    appProtectedRoots: options.protectedRoots,
    // 应用自己生成的多媒体允许作为附件读取（否则「截图发给模型」会被 storageDir 闸整轮拒掉）。
    // 只登记这两个用途；db / logs / credentials / vault 仍全拒。
    attachmentRoots: ['browser/captures', 'pasted-images'],
    protectUserSsh: true,
    blockVaultPaths: true,
  };

  return {
    storage, settingsStore, clock, pathPolicy, layout, credentialPort, env, backgroundTasks,
    resolvedAppVersion, providerCredentials, providerAccountStore, ownedCreatedSubdirs, pinnedRuntimeDirFd,
    getTrackedSecrets: (): string[] => [...new Set(trackedCredentialSecrets.values())],
    clearTrackedSecrets: (): void => trackedCredentialSecrets.clear(),
  };
}
