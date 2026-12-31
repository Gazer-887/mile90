import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { storageIsolationError, validationError } from '../errors.js';
import { isPathSameOrInside } from '../paths.js';
import {
  validatePluginManifest,
  type OfficialPluginCatalogItem,
  type PluginManifest,
  type PluginSummary,
} from '../../shared/plugin.js';
import { uninstallUserPlugin } from './jsllpack.js';
import { compareSemver } from './local-marketplace.js';
import {
  assertSafeVersionedPluginPaths,
  createPluginStaging,
  discardPluginStaging,
  ensureSafeVersionedPluginDirs,
  publishNewPluginVersion,
  withPluginLifecycleLock,
} from './plugin-lifecycle-lock.js';
import type { PluginManager } from './plugin-manager.js';
import { computePluginContentSha256 } from './plugin-trust.js';

/** 官方可选装插件目录拷贝配额（允许 voice-input 等原生二进制库 ~150MB 正常安装）。 */
export const DEFAULT_OFFICIAL_COPY_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_OFFICIAL_COPY_MAX_ENTRIES = 8192;

/**
 * 历史随安装包正式发布的官方 0.1.0 插件 `v2` 内容 SHA-256 指纹，
 * 用于在早期未写 `.active.json` 或未写 `source` 字段时安全识别真实官方旧版，防止误接管用户自制同名插件。
 */
export const KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256: Readonly<Record<string, ReadonlySet<string>>> = {
  'sticker-pack': new Set([
    '27a8917452924bdb2f8a4171fa1d0763001086a18c630db292af55b527c45712',
    '595ab6729ff0fc4f68940553da51e2997b22f6f326340d318eee1e079c8aac63',
    'e1185eb6e3a905b09c7b50a5d64f239b240dccfbb9d595ff5d4996dd1eabf268',
    'f88a1572469263fde0ca07103d88341bd3f51521228c98cd0238d75830397ae7',
    '89a89b717445d7f63a666fe5f72d1f1a99f63191e23e1fe7da623b7948edaff9',
  ]),
};

export interface OfficialPluginCatalogServiceOptions {
  officialPluginsDir: string;
  pluginHost: PluginManager;
  pluginDataRoot?: string | null;
  maxCopyTotalBytes?: number;
  maxCopyEntries?: number;
  legacyOfficialHashes?: Record<string, readonly string[]>;
}

interface DiscoveredOfficialPlugin {
  dirReal: string;
  manifest: PluginManifest;
}

function normalizeOfficialPluginId(pluginId: string): string {
  const cleanId = pluginId.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(cleanId)) {
    throw validationError(t('errors.coreExt.official.invalidId', { id: pluginId }));
  }
  return cleanId;
}

function copyOfficialDirSafe(
  srcRootReal: string,
  destRoot: string,
  maxBytes: number,
  maxEntries: number,
): void {
  let totalBytes = 0;
  let totalEntries = 0;

  const walk = (currSrc: string, currDest: string): void => {
    const entries = fs.readdirSync(currSrc, { withFileTypes: true });
    fs.mkdirSync(currDest, { recursive: true });

    for (const entry of entries) {
      if (entry.name === '.git') continue;
      totalEntries += 1;
      if (totalEntries > maxEntries) {
        throw validationError(t('errors.coreExt.official.tooManyFiles', { limit: maxEntries }));
      }

      const srcPath = path.join(currSrc, entry.name);
      const destPath = path.join(currDest, entry.name);
      if (!isPathSameOrInside(destPath, destRoot)) {
        throw storageIsolationError(t('errors.coreExt.official.targetOutsideRoot', { path: entry.name }));
      }

      if (entry.isSymbolicLink()) {
        const targetReal = fs.realpathSync.native(srcPath);
        if (!isPathSameOrInside(targetReal, srcRootReal)) {
          throw storageIsolationError(t('errors.coreExt.official.symlinkOutsideRoot', { path: entry.name }));
        }
        const st = fs.statSync(targetReal);
        if (st.isDirectory()) {
          walk(targetReal, destPath);
        } else if (st.isFile()) {
          totalBytes += st.size;
          if (totalBytes > maxBytes) {
            throw validationError(t('errors.coreExt.official.sizeLimit', { bytes: maxBytes }));
          }
          fs.copyFileSync(targetReal, destPath);
        }
        continue;
      }

      if (entry.isDirectory()) {
        walk(srcPath, destPath);
        continue;
      }

      if (entry.isFile()) {
        const st = fs.statSync(srcPath);
        totalBytes += st.size;
        if (totalBytes > maxBytes) {
          throw validationError(t('errors.coreExt.official.sizeLimit', { bytes: maxBytes }));
        }
        fs.copyFileSync(srcPath, destPath);
      }
    }
  };

  walk(srcRootReal, destRoot);
}

/**
 * 官方可选装插件目录服务（#4）：
 * 管理随安装包附带的 `official-plugins/`（如 `voice-input`、`sticker-pack`），
 * 支持列出目录、一键安装至 `<pluginsDir>/<id>/.versions/<ver>-<sha12>/`、
 * 以及一键卸载并完整保留 `<dataDir>/plugin-data/<id>/`。
 */
export class OfficialPluginCatalogService {
  private readonly officialPluginsDir: string;
  private readonly pluginHost: PluginManager;
  private readonly pluginDataRoot: string | null;
  private readonly maxCopyTotalBytes: number;
  private readonly maxCopyEntries: number;
  private readonly legacyHashesByPlugin: Map<string, Set<string>>;

  constructor(options: OfficialPluginCatalogServiceOptions) {
    this.officialPluginsDir = options.officialPluginsDir;
    this.pluginHost = options.pluginHost;
    this.pluginDataRoot =
      typeof options.pluginDataRoot === 'string' && options.pluginDataRoot.trim().length > 0
        ? options.pluginDataRoot.trim()
        : null;
    this.maxCopyTotalBytes = options.maxCopyTotalBytes ?? DEFAULT_OFFICIAL_COPY_MAX_BYTES;
    this.maxCopyEntries = options.maxCopyEntries ?? DEFAULT_OFFICIAL_COPY_MAX_ENTRIES;
    this.legacyHashesByPlugin = new Map<string, Set<string>>();
    for (const [pluginId, hashes] of Object.entries(KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256)) {
      this.legacyHashesByPlugin.set(
        pluginId,
        new Set([...hashes].map((h) => h.trim().toLowerCase()).filter(Boolean)),
      );
    }
    if (options.legacyOfficialHashes) {
      for (const [pluginId, hashes] of Object.entries(options.legacyOfficialHashes)) {
        const bucket = this.legacyHashesByPlugin.get(pluginId) ?? new Set<string>();
        for (const h of hashes) {
          const normalized = h.trim().toLowerCase();
          if (normalized) {
            bucket.add(normalized);
          }
        }
        this.legacyHashesByPlugin.set(pluginId, bucket);
      }
    }
  }

  private discoverOfficialPlugins(): DiscoveredOfficialPlugin[] {
    if (!this.officialPluginsDir || !fs.existsSync(this.officialPluginsDir)) {
      return [];
    }
    let rootReal: string;
    try {
      rootReal = fs.realpathSync.native(this.officialPluginsDir);
      if (!fs.statSync(rootReal).isDirectory()) return [];
    } catch {
      return [];
    }

    const out: DiscoveredOfficialPlugin[] = [];
    for (const entry of fs.readdirSync(rootReal, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const candidate = path.join(rootReal, entry.name);
      try {
        const dirReal = fs.realpathSync.native(candidate);
        if (!isPathSameOrInside(dirReal, rootReal)) continue;
        const manifestPath = path.join(dirReal, 'manifest.json');
        if (!fs.existsSync(manifestPath)) continue;
        const manifestReal = fs.realpathSync.native(manifestPath);
        if (!isPathSameOrInside(manifestReal, dirReal)) continue;
        const raw = JSON.parse(fs.readFileSync(manifestReal, 'utf8')) as unknown;
        const verdict = validatePluginManifest(raw);
        if (!verdict.ok || verdict.manifest.id !== entry.name) continue;
        out.push({ dirReal, manifest: verdict.manifest });
      } catch {
        // 单个官方源目录异常不影响其余项
      }
    }
    out.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
    return out;
  }

  private hasExistingPluginData(pluginId: string): boolean {
    if (!this.pluginDataRoot) return false;
    const dataDir = path.join(this.pluginDataRoot, pluginId);
    if (!isPathSameOrInside(dataDir, this.pluginDataRoot)) return false;
    return fs.existsSync(dataDir);
  }

  listCatalog(): OfficialPluginCatalogItem[] {
    const discovered = this.discoverOfficialPlugins();
    const globalPluginsDir = this.pluginHost.getPluginsDir();
    const installedById = new Map(
      this.pluginHost.list().map((p) => [p.manifest.id, p]),
    );

    return discovered.map(({ manifest }) => {
      const existing = installedById.get(manifest.id);
      const installConflict = this.hasInstallationConflict(globalPluginsDir, manifest.id, existing);
      const installed = installConflict ? undefined : existing;
      const installedVersion = installed?.manifest.version ?? null;
      const updateAvailable = installedVersion
        ? compareSemver(manifest.version, installedVersion) > 0
        : false;
      return {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        kind: manifest.kind,
        description: manifest.description,
        ...(manifest.icon ? { icon: manifest.icon } : {}),
        permissions: manifest.permissions ?? [],
        installed: Boolean(installed),
        installedVersion,
        updateAvailable,
        ...(installConflict ? { installConflict: true } : {}),
        hasExistingData: this.hasExistingPluginData(manifest.id),
      };
    });
  }

  async installOfficialPlugin(
    pluginId: string,
    options?: { preserveEnabledState?: boolean },
  ): Promise<{ plugin: PluginSummary; preservedDataDir: boolean; cleanupWarnings?: string[] }> {
    const cleanId = normalizeOfficialPluginId(pluginId);
    const globalPluginsDir = this.pluginHost.getPluginsDir();
    if (!globalPluginsDir) {
      throw validationError(t('errors.coreExt.official.installDirectoryMissing'));
    }
    return withPluginLifecycleLock(globalPluginsDir, cleanId, () => {
      const existing = this.pluginHost.scanAndLoadSync().find((p) => p.manifest.id === cleanId);
      this.assertNoInstallationConflict(globalPluginsDir, cleanId, existing);
      return this.installOfficialPluginInner(cleanId, globalPluginsDir, options);
    });
  }

  private hasInstallationConflict(
    globalPluginsDir: string,
    pluginId: string,
    existing: PluginSummary | undefined,
  ): boolean {
    try {
      if (existing) {
        return existing.scope !== 'global' || !globalPluginsDir ||
          !this.isConfirmedOfficialGlobalInstall(globalPluginsDir, pluginId, existing);
      }
      if (!globalPluginsDir) return false;
      // 清单损坏可能使插件未被收录。空的版本目录允许首次安装失败后重试。
      const installDir = path.join(globalPluginsDir, pluginId);
      const stat = fs.lstatSync(installDir, { throwIfNoEntry: false });
      if (!stat) return false;
      if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
      return fs.readdirSync(installDir, { withFileTypes: true }).some((entry) =>
        entry.name !== '.versions' ||
        !entry.isDirectory() ||
        fs.readdirSync(path.join(installDir, entry.name)).length > 0,
      );
    } catch {
      return true;
    }
  }

  private assertNoInstallationConflict(
    globalPluginsDir: string,
    pluginId: string,
    existing: PluginSummary | undefined,
  ): void {
    if (this.hasInstallationConflict(globalPluginsDir, pluginId, existing)) {
      throw validationError(t('errors.coreExt.official.duplicateId', { id: pluginId }));
    }
  }

  private isConfirmedOfficialGlobalInstall(
    globalPluginsDir: string,
    pluginId: string,
    existing: PluginSummary,
  ): boolean {
    const normalizeDirCompare = (p: string): string => {
      try {
        const resolved = fs.realpathSync.native(path.resolve(p));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      } catch {
        const resolved = path.resolve(p);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
    };

    const matchesLegacyHash = (): boolean => {
      const allowed = this.legacyHashesByPlugin.get(pluginId);
      if (!allowed || allowed.size === 0) {
        return false;
      }
      try {
        const actualHash = computePluginContentSha256(existing.dir).toLowerCase();
        return allowed.has(actualHash);
      } catch {
        return false;
      }
    };

    if (!fs.existsSync(globalPluginsDir)) return false;
    const checked = assertSafeVersionedPluginPaths(globalPluginsDir, pluginId);
    if (!isPathSameOrInside(normalizeDirCompare(existing.dir), normalizeDirCompare(checked.pluginBaseDir))) {
      return false;
    }
    let markerStat: fs.BigIntStats;
    try {
      markerStat = fs.lstatSync(checked.activeMarkerPath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return matchesLegacyHash();
      }
      return false;
    }
    if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink !== 1n) {
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(checked.activeMarkerPath, 'utf8'));
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const doc = parsed as {
      pluginId?: unknown;
      source?: unknown;
      version?: unknown;
      dirName?: unknown;
      contentSha256?: unknown;
    };
    if (doc.pluginId !== pluginId) {
      return false;
    }
    if (Object.hasOwn(doc, 'source')) {
      if (doc.source !== 'official-catalog') {
        return false;
      }
      if (typeof doc.version !== 'string' || doc.version !== existing.manifest.version) {
        return false;
      }
      if (
        typeof doc.dirName !== 'string' ||
        doc.dirName.length === 0 ||
        doc.dirName !== doc.dirName.trim()
      ) {
        return false;
      }
      let checkedVerDir: string | null;
      try {
        checkedVerDir = assertSafeVersionedPluginPaths(
          globalPluginsDir,
          pluginId,
          doc.dirName,
        ).versionDir;
      } catch {
        return false;
      }
      if (!checkedVerDir || normalizeDirCompare(existing.dir) !== normalizeDirCompare(checkedVerDir)) {
        return false;
      }
      if (
        typeof doc.contentSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(doc.contentSha256)
      ) {
        return false;
      }
      let liveSha256: string;
      try {
        liveSha256 = computePluginContentSha256(existing.dir);
      } catch {
        return false;
      }
      if (!/^[a-f0-9]{64}$/.test(liveSha256) || liveSha256 !== doc.contentSha256) {
        return false;
      }
      if (
        typeof existing.contentSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(existing.contentSha256) ||
        existing.contentSha256 !== liveSha256
      ) {
        return false;
      }
      return true;
    }
    return matchesLegacyHash();
  }

  /**
   * 启动阶段同步升级已安装的官方推荐插件（全部来源/版本校验与安装切换均在同一把插件生命周期锁内完成，
   * 仅升级经标记或历史内容 SHA-256 确认为官方来源的低版本全局插件，绝不接管未确认的同名自制插件；
   * 保留禁用偏好与既有 `plugin-data` 数据；单个失败仅记录并返回，绝不阻断宿主启动）。
   */
  async syncInstalledOfficialPlugins(): Promise<{
    upgraded: string[];
    failed: Array<{ pluginId: string; error: string }>;
  }> {
    const globalPluginsDir = this.pluginHost.getPluginsDir();
    if (!globalPluginsDir) {
      return { upgraded: [], failed: [] };
    }
    const discovered = this.discoverOfficialPlugins();
    const upgraded: string[] = [];
    const failed: Array<{ pluginId: string; error: string }> = [];

    for (const { manifest } of discovered) {
      try {
        const didUpgrade = await withPluginLifecycleLock(globalPluginsDir, manifest.id, async () => {
          this.pluginHost.scanAndLoadSync();
          const existing = this.pluginHost.list().find((p) => p.manifest.id === manifest.id);
          if (
            !existing ||
            existing.scope !== 'global' ||
            compareSemver(manifest.version, existing.manifest.version) <= 0
          ) {
            return false;
          }
          if (!this.isConfirmedOfficialGlobalInstall(globalPluginsDir, manifest.id, existing)) {
            return false;
          }
          await this.installOfficialPluginInner(manifest.id, globalPluginsDir, {
            preserveEnabledState: true,
          });
          return true;
        });
        if (didUpgrade) {
          upgraded.push(manifest.id);
        }
      } catch (err) {
        failed.push({
          pluginId: manifest.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { upgraded, failed };
  }

  private async installOfficialPluginInner(
    cleanId: string,
    globalPluginsDir: string,
    options?: { preserveEnabledState?: boolean },
  ): Promise<{ plugin: PluginSummary; preservedDataDir: boolean; cleanupWarnings?: string[] }> {
    const preserveEnabledState = options?.preserveEnabledState === true;
    const found = this.discoverOfficialPlugins().find((p) => p.manifest.id === cleanId);
    if (!found) {
      throw validationError(t('errors.coreExt.official.notFound', { id: cleanId }));
    }

    const existing = this.pluginHost.list().find((p) => p.manifest.id === cleanId);
    // S11：写入、切换、清理前一律验证 `.versions` 与目标插件目录的真实边界
    const basePaths = ensureSafeVersionedPluginDirs(globalPluginsDir, cleanId);
    const { globalRootReal, versionsRoot, activeMarkerPath } = basePaths;

    const rand = crypto.randomBytes(4).toString('hex');
    const stagingDir = path.join(globalRootReal, `.official-staging-${cleanId}-${rand}`);
    const prevActiveMarkerRaw = fs.existsSync(activeMarkerPath)
      ? fs.readFileSync(activeMarkerPath, 'utf8')
      : null;
    const prevEnabled = existing?.scope === 'global' ? existing.enabled : false;
    const prevSha256 = existing?.scope === 'global' ? existing.contentSha256 ?? null : null;
    const prevWasTrusted = existing?.scope === 'global' && existing.trustState === 'trusted';

    const normalizeDirCompare = (p: string): string => {
      try {
        const resolved = fs.realpathSync.native(path.resolve(p));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      } catch {
        const resolved = path.resolve(p);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
    };
    let prevActiveDirName: string | null = null;
    if (prevActiveMarkerRaw !== null) {
      try {
        const parsedPrev = JSON.parse(prevActiveMarkerRaw) as { dirName?: unknown };
        if (typeof parsedPrev?.dirName === 'string' && parsedPrev.dirName.trim()) {
          prevActiveDirName = parsedPrev.dirName.trim();
        }
      } catch {
        prevActiveDirName = null;
      }
    }

    let contentSha256: string;
    let versionDirName: string;
    let versionDir: string;
    let existingVersionBackup: string | null = null;

    let staging: ReturnType<typeof createPluginStaging> | undefined;
    try {
      staging = createPluginStaging(stagingDir);
      copyOfficialDirSafe(
        found.dirReal,
        stagingDir,
        this.maxCopyTotalBytes,
        this.maxCopyEntries,
      );
      contentSha256 = computePluginContentSha256(stagingDir);
      versionDirName = `${found.manifest.version}-${contentSha256.slice(0, 12)}`;
      const checkedVer = assertSafeVersionedPluginPaths(globalRootReal, cleanId, versionDirName);
      versionDir = checkedVer.versionDir!;
      if (fs.existsSync(versionDir)) {
        existingVersionBackup = path.join(versionsRoot, `.backup-${versionDirName}-${rand}`);
        fs.renameSync(versionDir, existingVersionBackup);
        fs.renameSync(stagingDir, versionDir);
      } else {
        const retry = publishNewPluginVersion({
          staging, globalRootReal, pluginId: cleanId, versionDirName, versionDir, contentSha256,
          activeMarkerBefore: prevActiveMarkerRaw, previous: existing,
          readCurrent: () => this.pluginHost.list().find((plugin) => plugin.manifest.id === cleanId),
          revalidate: (current) => this.assertNoInstallationConflict(globalPluginsDir, cleanId, current),
        });
        if (retry) await retry;
      }
    } catch (err) {
      discardPluginStaging(staging, globalRootReal);
      if (existingVersionBackup && fs.existsSync(existingVersionBackup) && !fs.existsSync(versionDir!)) {
        fs.renameSync(existingVersionBackup, versionDir!);
      }
      throw err;
    }

    let trustMutationAttempted = false;
    const rollback = async (): Promise<void> => {
      const sameVersionDir =
        Boolean(existingVersionBackup) &&
        (prevActiveDirName === versionDirName ||
          (existing?.scope === 'global' &&
            normalizeDirCompare(existing.dir) === normalizeDirCompare(versionDir)));
      let failedNewDirToCleanup: string = versionDir;
      let restoredSameVersionBackup = false;

      let previousStateRestored = false;

      // S14 阶段 1：最高优先恢复旧版 .active.json、同目录旧备份、信任与保活旧实例；仅确认旧态完全恢复后才清理新版目录
      try {
        assertSafeVersionedPluginPaths(globalRootReal, cleanId, versionDirName);
        if (prevActiveMarkerRaw !== null) {
          fs.writeFileSync(activeMarkerPath, prevActiveMarkerRaw, 'utf8');
        } else if (fs.existsSync(activeMarkerPath)) {
          fs.rmSync(activeMarkerPath, { force: true });
        }

        if (sameVersionDir && existingVersionBackup && fs.existsSync(existingVersionBackup)) {
          if (fs.existsSync(versionDir)) {
            const failedBackupDir = path.join(versionsRoot, `.failed-${versionDirName}-${rand}`);
            fs.renameSync(versionDir, failedBackupDir);
            failedNewDirToCleanup = failedBackupDir;
          }
          fs.renameSync(existingVersionBackup, versionDir);
          restoredSameVersionBackup = true;
        }

        const isCapability =
          found.manifest.kind === 'capability' || existing?.manifest.kind === 'capability';
        if (isCapability) {
          if (prevWasTrusted && prevSha256) {
            this.pluginHost.scanAndLoadSync();
            await this.pluginHost.setTrust(cleanId, prevSha256, true);
          } else if (trustMutationAttempted) {
            await this.pluginHost.setTrust(cleanId, contentSha256, false);
          }
        }
        this.pluginHost.scanAndLoadSync();
        if (isCapability) {
          const postTrustSummary = this.pluginHost
            .list()
            .find((item) => item.manifest.id === cleanId);
          if (prevWasTrusted && prevSha256) {
            if (
              !postTrustSummary ||
              postTrustSummary.trustState !== 'trusted' ||
              postTrustSummary.contentSha256 !== prevSha256
            ) {
              throw new Error(t('errors.coreExt.plugin.rollbackTrust', { id: cleanId }));
            }
          } else if (
            trustMutationAttempted &&
            postTrustSummary &&
            postTrustSummary.trustState === 'trusted'
          ) {
            throw new Error(t('errors.coreExt.plugin.rollbackRevokeTrust', { id: cleanId }));
          }
        }
        if (prevEnabled) {
          const restoredLive = this.pluginHost.restoreSupersededInstances(cleanId);
          if (!restoredLive) {
            await this.pluginHost.setEnabled(cleanId, true);
          }
          const verifiedSummary = this.pluginHost
            .list()
            .find((item) => item.manifest.id === cleanId);
          if (!verifiedSummary || !verifiedSummary.enabled || verifiedSummary.loadError !== null) {
            throw new Error(t('errors.coreExt.plugin.rollbackEnablement', { id: cleanId }));
          }
        }
        if (prevActiveMarkerRaw !== null) {
          if (!fs.existsSync(activeMarkerPath) || fs.readFileSync(activeMarkerPath, 'utf8') !== prevActiveMarkerRaw) {
            throw new Error(t('errors.coreExt.plugin.rollbackMarker', { id: cleanId }));
          }
        } else if (fs.existsSync(activeMarkerPath)) {
          throw new Error(t('errors.coreExt.plugin.rollbackRemoveMarker', { id: cleanId }));
        }
        // S14：清理回滚后仍残留在 supersededActive 中的半途激活失败新版实例（v1 若已保活复原已被摘出，0 次 deactivate）
        await this.pluginHost.retireSupersededInstances(cleanId, 'replaced');
        previousStateRestored = true;
      } catch {
        // 旧态未确认恢复时严禁进入阶段 2 删除新版目录，避免留下指向已删目录的 .active.json
      }

      // S14 阶段 2：仅当确认旧版活动标记与旧实例均已恢复后，再独立清理失败新版目录
      if (previousStateRestored) {
        try {
          if (!sameVersionDir || restoredSameVersionBackup) {
            assertSafeVersionedPluginPaths(
              globalRootReal,
              cleanId,
              path.basename(failedNewDirToCleanup),
            );
            if (fs.existsSync(failedNewDirToCleanup)) {
              fs.rmSync(failedNewDirToCleanup, { recursive: true, force: true });
            }
          }
          if (!sameVersionDir && existingVersionBackup && fs.existsSync(existingVersionBackup)) {
            assertSafeVersionedPluginPaths(
              globalRootReal,
              cleanId,
              path.basename(existingVersionBackup),
            );
            fs.rmSync(existingVersionBackup, { recursive: true, force: true });
          }
        } catch {
          // 清理失败不破坏阶段 1 已恢复的旧版活动状态与保活实例
        }
      }
      try {
        this.pluginHost.scanAndLoadSync();
      } catch {
        // ignore rollback re-sync error
      }
    };

    let activatedCommitted = false;
    let plugin: PluginSummary;
    const tmpMarker = `${activeMarkerPath}.tmp.${process.pid}.${rand}`;

    try {
      assertSafeVersionedPluginPaths(globalRootReal, cleanId, versionDirName);
      const markerPayload = {
        schemaVersion: 1,
        pluginId: cleanId,
        version: found.manifest.version,
        contentSha256,
        dirName: versionDirName,
        source: 'official-catalog',
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(tmpMarker, JSON.stringify(markerPayload, null, 2), 'utf8');
      fs.renameSync(tmpMarker, activeMarkerPath);

      this.pluginHost.scanAndLoadSync();
      const shouldEnableAfterCommit = !(
        preserveEnabledState &&
        existing?.scope === 'global' &&
        !prevEnabled
      );
      if (shouldEnableAfterCommit) {
        if (found.manifest.kind === 'capability') {
          trustMutationAttempted = true;
          await this.pluginHost.setTrust(cleanId, contentSha256, true);
        }
        const enabledSummary = await this.pluginHost.setEnabled(cleanId, true);
        if (!enabledSummary.enabled || enabledSummary.loadError !== null) {
          throw validationError(
            enabledSummary.loadError || t('errors.coreExt.official.activationFailed', { id: cleanId }),
          );
        }
      } else if (found.manifest.kind === 'capability' && prevWasTrusted) {
        trustMutationAttempted = true;
        await this.pluginHost.setTrust(cleanId, contentSha256, true);
      }

      const loadedSummary = this.pluginHost.list().find((p) => p.manifest.id === cleanId);
      if (!loadedSummary) {
        throw validationError(t('errors.coreExt.official.notRecognized', { id: cleanId }));
      }

      // S12：以新版成功激活作为提交点；提交后绝不再回滚活动标记
      activatedCommitted = true;
      plugin = loadedSummary;
    } catch (err) {
      if (!activatedCommitted) {
        await rollback();
        try {
          fs.rmSync(tmpMarker, { force: true });
        } catch {
          // 保留导致安装失败的原始错误。
        }
      }
      throw err;
    }

    // S14：新版本提交成功后，显式停用并回收被替换掉的旧激活实例
    await this.pluginHost.retireSupersededInstances(cleanId, 'replaced');

    // S12：旧版本与备份目录清理移出回滚事务块，部分失败仅独立告警报告
    const cleanupWarnings: string[] = [];
    try {
      assertSafeVersionedPluginPaths(globalRootReal, cleanId, versionDirName);
      if (existingVersionBackup && fs.existsSync(existingVersionBackup)) {
        try {
          fs.rmSync(existingVersionBackup, { recursive: true, force: true });
        } catch (err) {
          cleanupWarnings.push(
            t('errors.coreExt.plugin.cleanupBackup', { item: path.basename(existingVersionBackup), detail: err instanceof Error ? err.message : String(err) }),
          );
        }
      }
      for (const entry of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
        if (entry.name !== versionDirName) {
          const stalePath = path.join(versionsRoot, entry.name);
          try {
            const st = fs.lstatSync(stalePath);
            if (st.isSymbolicLink() || !isPathSameOrInside(fs.realpathSync.native(stalePath), versionsRoot)) {
              cleanupWarnings.push(t('errors.coreExt.plugin.cleanupSkip', { item: entry.name }));
              continue;
            }
            fs.rmSync(stalePath, { recursive: true, force: true });
          } catch (err) {
            cleanupWarnings.push(
              t('errors.coreExt.plugin.cleanupVersion', { item: entry.name, detail: err instanceof Error ? err.message : String(err) }),
            );
          }
        }
      }
    } catch (err) {
      cleanupWarnings.push(
        t('errors.coreExt.plugin.cleanupCheck', { detail: err instanceof Error ? err.message : String(err) }),
      );
    }

    return {
      plugin,
      preservedDataDir: this.hasExistingPluginData(cleanId),
      ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
    };
  }

  async uninstallOfficialPlugin(
    pluginId: string,
  ): Promise<{ uninstalled: boolean; preservedDataDir: boolean; cleanupWarnings?: string[] }> {
    const cleanId = normalizeOfficialPluginId(pluginId);
    // 直接复用 uninstallUserPlugin 内置的统一 `(installRoot, pluginId)` 生命周期锁（S10），避免重入死锁
    return uninstallUserPlugin({
      pluginId: cleanId,
      pluginHost: this.pluginHost,
      pluginDataRoot: this.pluginDataRoot,
      removeData: false,
    }, (target, globalPluginsDir) => {
      this.assertNoInstallationConflict(globalPluginsDir, cleanId, target);
    });
  }
}
