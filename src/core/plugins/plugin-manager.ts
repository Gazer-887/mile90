import { t } from '../../shared/i18n/index.js';
import { redactSensitiveText } from '../security/redactor.js';
import crypto from 'node:crypto';
import { addAbortListener } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { CoreError, storageIsolationError, validationError } from '../errors.js';
import { isPathSameOrInside, resolveCanonicalPath } from '../paths.js';
import {
  classifyProtectedPath,
  detectDangerousPathSyntax,
  type PathPolicyConfig,
} from '../security/path-guard.js';
import {
  summarizeProvides,
  validatePluginManifest,
  type PluginActivateContext,
  type PluginAgentToolDeclaration,
  type PluginConfigField,
  type PluginConfigSnapshot,
  type PluginManifest,
  type PluginProvides,
  type PluginRevocationEntry,
  type PluginScope,
  type PluginSlot,
  type PluginSummary,
  type PluginTrustState,
  type PluginUiSlotDeclaration,
} from '../../shared/plugin.js';
import {
  computePluginContentSha256,
  hasGitPathSegment,
  PluginTrustStore,
} from './plugin-trust.js';

const PROJECT_BUNDLE_ONLY_ERROR =
  '项目级插件仅支持纯声明组合包（bundle），禁止携带入口脚本 entry';
const GLOBAL_TRUST_REQUIRED_ERROR =
  '全局代码插件尚未经过信任授权（或内容已变更），请先核验并信任当前版本';

function globalTrustRequiredError(): CoreError {
  return new CoreError('VALIDATION_ERROR', GLOBAL_TRUST_REQUIRED_ERROR, {
    recoverable: true,
    displayMessage: () => t('errors.coreExt.plugin.globalTrustRequired'),
  });
}

/** 插件入口模块可导出的钩子（全部可选，缺省即空实现）。 */
export interface PluginModule {
  activate?(context: PluginActivateContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export type { PluginActivateContext };

const PLUGIN_TOOL_TIMEOUT_DEFAULT_MS = 15_000;
const PLUGIN_TOOL_TIMEOUT_MIN_MS = 1_000;
const PLUGIN_TOOL_TIMEOUT_MAX_MS = 120_000;

/**
 * 插件工具单次调用超时归一化（与 `ToolExecutor` 同口径）。
 *
 * 执行器已按清单声明做过一次 1s–120s 收敛；这里再收敛一次，
 * 是为了覆盖绕过执行器直接 `invokePluginTool` 的调用方，避免插件工具无限挂起。
 */
function resolvePluginToolTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return PLUGIN_TOOL_TIMEOUT_DEFAULT_MS;
  }
  return Math.min(
    PLUGIN_TOOL_TIMEOUT_MAX_MS,
    Math.max(PLUGIN_TOOL_TIMEOUT_MIN_MS, Math.trunc(raw)),
  );
}

export interface PluginCredentialPort {
  hasSecret(key: string): boolean | Promise<boolean>;
  getSecret?(key: string): string | null | Promise<string | null>;
  setSecret(key: string, value: string): void | Promise<void>;
  deleteSecret(key: string): void | Promise<void>;
}

export interface PluginInvokeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PluginActiveAgentTool {
  pluginId: string;
  pluginName: string;
  tool: PluginAgentToolDeclaration;
  permissions: string[];
}

export type PluginDeactivateReason =
  | 'disabled'
  | 'revoked'
  | 'uninstalled'
  | 'untrusted'
  | 'replaced';

export type PluginDeactivateListener = (event: {
  pluginId: string;
  scope: PluginScope;
  dir: string;
  reason: PluginDeactivateReason;
}) => void | Promise<void>;

export interface PluginManagerOptions {
  /**
   * 插件搜索根目录，按顺序扫描；同名 id 以靠前的为准。
   */
  pluginsDirs: string[];
  /** 可选显式内置插件目录（优先于 `pluginsDirs` 扫描，scope 固定为 `builtin`）。 */
  builtinPluginsDir?: string | null;
  /** 独立于安装目录的持久化插件数据根（如 `<baseDataDir>/plugin-data`）。 */
  pluginDataRoot?: string;
  appVersion: string;
  clock?: ClockPort;
  readEnabled: (pluginId: string) => boolean | undefined;
  writeEnabled: (pluginId: string, enabled: boolean) => void;
  readState?: (key: string) => unknown;
  writeState?: (key: string, val: unknown) => void;
  /** 是否对全局 `capability` 代码插件强制要求 SHA-256 信任授权，默认 `true`。 */
  requireCapabilityTrust?: boolean;
  credentialPort?: PluginCredentialPort | null;
  storageDir?: string | null;
  baseDataDir?: string | null;
  /** 宿主不可触碰的受保护根（应用数据、存储、凭证、日志等），注入插件 `activate()`。 */
  protectedRoots?: string[];
  /** 宿主回收站能力（Electron `shell.trashItem`），注入插件 `activate()`；缺省时插件不得直删。 */
  trashPath?: (absPath: string) => Promise<void>;
  pathPolicy?: PathPolicyConfig | null;
  extraRevocations?: () => PluginRevocationEntry[];
}

export interface PluginActiveBundle {
  pluginId: string;
  pluginName: string;
  scope: PluginScope;
  dir: string;
  provides: PluginProvides;
}

export interface PluginUiSlotEntry {
  pluginId: string;
  pluginName: string;
  scope: PluginScope;
  declaration: PluginUiSlotDeclaration;
}

interface LoadedPlugin {
  manifest: PluginManifest;
  dir: string;
  scope: PluginScope;
  module: PluginModule | null;
  loadError: string | (() => string) | null;
  activated: boolean;
  contentSha256: string | null;
  trustState: PluginTrustState;
  revocationReason: string | null;
}

interface StoredConfigFile {
  values?: Record<string, unknown>;
  updatedAt?: string | null;
}

function getSystemProtectedRoots(): string[] {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const drive = path.parse(sysRoot).root || 'C:\\';
    return [
      sysRoot,
      path.join(drive, 'Program Files'),
      path.join(drive, 'Program Files (x86)'),
      path.join(drive, 'ProgramData'),
    ];
  }
  return ['/bin', '/sbin', '/usr', '/etc', '/var', '/System', '/Library', '/private/etc', '/private/var'];
}

function atomicWriteUtf8(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8' });
  fs.renameSync(tmpPath, targetPath);
}

export class PluginManager {
  private readonly pluginsDirs: string[];
  private readonly builtinPluginsDir: string | null;
  private readonly pluginDataRoot: string | null;
  private readonly appVersion: string;
  private readonly clock: ClockPort;
  private readonly readEnabled: (id: string) => boolean | undefined;
  private readonly writeEnabled: (id: string, enabled: boolean) => void;
  private readonly requireCapabilityTrust: boolean;
  private readonly credentialPort: PluginCredentialPort | null;
  private readonly storageDir: string | null;
  private readonly baseDataDir: string | null;
  private readonly protectedRoots: string[];
  private readonly trashPath: ((absPath: string) => Promise<void>) | null;
  private readonly pathPolicy: PathPolicyConfig | null;
  private readonly trustStore: PluginTrustStore;
  private readonly loaded = new Map<string, LoadedPlugin>();
  private readonly supersededActive = new Map<string, LoadedPlugin[]>();
  private readonly activatingPromises = new Map<string, Promise<void>>();
  private readonly deactivateListeners = new Set<PluginDeactivateListener>();
  private workspaceRoot: string | null = null;

  constructor(options: PluginManagerOptions) {
    this.pluginsDirs = options.pluginsDirs.filter((d) => typeof d === 'string' && d.length > 0);
    this.builtinPluginsDir =
      typeof options.builtinPluginsDir === 'string' && options.builtinPluginsDir.trim().length > 0
        ? options.builtinPluginsDir.trim()
        : null;
    this.pluginDataRoot =
      typeof options.pluginDataRoot === 'string' && options.pluginDataRoot.trim().length > 0
        ? options.pluginDataRoot.trim()
        : null;
    this.appVersion = options.appVersion;
    this.clock = options.clock ?? systemClock;
    this.readEnabled = options.readEnabled;
    this.writeEnabled = options.writeEnabled;
    this.requireCapabilityTrust = options.requireCapabilityTrust ?? true;
    this.credentialPort = options.credentialPort ?? null;
    this.storageDir =
      typeof options.storageDir === 'string' && options.storageDir.trim().length > 0
        ? options.storageDir.trim()
        : null;
    this.baseDataDir =
      typeof options.baseDataDir === 'string' && options.baseDataDir.trim().length > 0
        ? options.baseDataDir.trim()
        : null;
    this.protectedRoots = Array.isArray(options.protectedRoots)
      ? options.protectedRoots
          .filter((root): root is string => typeof root === 'string' && root.trim().length > 0)
          .map((root) => root.trim())
      : [];
    this.trashPath = typeof options.trashPath === 'function' ? options.trashPath : null;
    this.pathPolicy = options.pathPolicy ?? null;
    this.trustStore = new PluginTrustStore({
      readState: options.readState,
      writeState: options.writeState,
      extraRevocations: options.extraRevocations,
      clock: this.clock,
    });
  }

  setWorkspaceRoot(workspaceRoot: string | null): void {
    this.workspaceRoot =
      typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
        ? workspaceRoot.trim()
        : null;
  }

  getWorkspacePluginsDir(workspaceRoot?: string | null): string | null {
    const target =
      workspaceRoot !== undefined
        ? typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
          ? workspaceRoot.trim()
          : null
        : this.workspaceRoot;
    return target ? path.join(target, '.jiushililu', 'plugins') : null;
  }

  getPluginsDir(): string {
    return this.pluginsDirs[this.pluginsDirs.length - 1] ?? '';
  }

  getPluginsDirs(): string[] {
    return [...this.pluginsDirs];
  }

  now(): string {
    return this.clock.nowIso();
  }

  isActivated(pluginId: string): boolean {
    return this.loaded.get(pluginId)?.activated ?? false;
  }

  onDeactivate(listener: PluginDeactivateListener): () => void {
    this.deactivateListeners.add(listener);
    return () => {
      this.deactivateListeners.delete(listener);
    };
  }

  private async emitDeactivate(
    plugin: LoadedPlugin,
    reason: PluginDeactivateReason,
  ): Promise<void> {
    for (const listener of this.deactivateListeners) {
      try {
        await listener({
          pluginId: plugin.manifest.id,
          scope: plugin.scope,
          dir: plugin.dir,
          reason,
        });
      } catch {
        // 监听器异常不阻断停用/吊销主流程
      }
    }
  }

  private getInstanceEnabledKey(plugin: {
    scope: PluginScope;
    manifest: { id: string };
  }): string {
    if (plugin.scope === 'project') {
      let wsReal = this.workspaceRoot ?? '';
      if (wsReal) {
        try {
          wsReal = fs.realpathSync.native(wsReal);
        } catch {
          wsReal = path.resolve(wsReal);
        }
        if (process.platform === 'win32') {
          wsReal = wsReal.toLowerCase();
        }
      }
      return `project:${wsReal}:${plugin.manifest.id}`;
    }
    return plugin.manifest.id;
  }

  private readInstanceEnabled(plugin: {
    scope: PluginScope;
    manifest: { id: string };
  }): boolean | undefined {
    if (plugin.scope === 'project') {
      const instanceKey = this.getInstanceEnabledKey(plugin);
      const scopedVal = this.readEnabled(instanceKey);
      if (scopedVal !== undefined) return scopedVal;
    }
    return this.readEnabled(plugin.manifest.id);
  }

  private writeInstanceEnabled(
    plugin: { scope: PluginScope; manifest: { id: string } },
    enabled: boolean,
  ): void {
    const key = this.getInstanceEnabledKey(plugin);
    this.writeEnabled(key, enabled);
  }

  /** 同步扫描三级作用域（builtin -> global -> project）；同名 id 靠前优先不覆盖。 */
  scanAndLoadSync(workspaceRoot?: string | null): PluginSummary[] {
    if (workspaceRoot !== undefined) {
      this.setWorkspaceRoot(workspaceRoot);
    }

    const prevLoaded = new Map(this.loaded);
    this.loaded.clear();

    if (this.builtinPluginsDir) {
      this.scanOneRoot(this.builtinPluginsDir, 'builtin', prevLoaded);
      for (const root of this.pluginsDirs) {
        if (root === this.pluginsDirs[this.pluginsDirs.length - 1]) {
          try {
            fs.mkdirSync(root, { recursive: true });
          } catch {
            // 建不出来就跳过
          }
        }
        if (path.resolve(root) === path.resolve(this.builtinPluginsDir)) continue;
        this.scanOneRoot(root, 'global', prevLoaded);
      }
    } else {
      for (const [index, root] of this.pluginsDirs.entries()) {
        if (root === this.pluginsDirs[this.pluginsDirs.length - 1]) {
          try {
            fs.mkdirSync(root, { recursive: true });
          } catch {
            // 建不出来就跳过
          }
        }
        const scope: PluginScope =
          index === 0 && this.pluginsDirs.length > 1 ? 'builtin' : 'global';
        this.scanOneRoot(root, scope, prevLoaded);
      }
    }

    const projectDir = this.getWorkspacePluginsDir();
    if (projectDir && this.workspaceRoot) {
      try {
        const wsReal = fs.realpathSync.native(this.workspaceRoot);
        if (fs.existsSync(projectDir)) {
          const projReal = fs.realpathSync.native(projectDir);
          if (isPathSameOrInside(projReal, wsReal)) {
            this.scanOneRoot(projReal, 'project', prevLoaded);
          }
        }
      } catch {
        // 工作区或项目插件目录不可解析或越界时安全跳过
      }
    }

    // S14：保留被换版或下线替换掉的旧激活实例引用，待新版本提交后显式停用回收其能力与资源
    for (const prev of prevLoaded.values()) {
      if (!prev.activated) continue;
      const next = this.loaded.get(prev.manifest.id);
      const stillSameActiveInstance =
        next !== undefined &&
        next.activated &&
        next.dir === prev.dir &&
        next.scope === prev.scope &&
        next.contentSha256 === prev.contentSha256 &&
        next.module === prev.module;
      if (!stillSameActiveInstance) {
        const list = this.supersededActive.get(prev.manifest.id) ?? [];
        if (!list.includes(prev)) {
          list.push(prev);
          this.supersededActive.set(prev.manifest.id, list);
        }
      }
    }

    return this.list();
  }

  private normalizePathForCompare(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    let resolved: string;
    try {
      resolved = fs.realpathSync.native(path.resolve(raw.trim()));
    } catch {
      resolved = resolveCanonicalPath(raw.trim());
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  /**
   * 换版回滚保活旧实例（S14）：在恢复旧目录并 `scanAndLoadSync()` 后，
   * 若 `supersededActive` 中存在指向当前恢复后旧目录/同一规范化路径的已激活旧实例，
   * 直接将其原样移回 `loaded`（恢复激活态）而不触发 `deactivate()` 再重新 `activate()`。
   */
  restoreSupersededInstances(pluginId: string): boolean {
    const current = this.loaded.get(pluginId);
    if (!current) return false;
    if (current.activated) return true;

    const list = this.supersededActive.get(pluginId);
    if (!list || list.length === 0) return false;

    this.refreshPluginTrust(current);
    if (current.loadError !== null || current.trustState === 'revoked') {
      return false;
    }
    if (
      current.scope === 'global' &&
      current.manifest.kind === 'capability' &&
      this.requireCapabilityTrust &&
      current.trustState !== 'trusted'
    ) {
      return false;
    }

    const currentDirNorm = this.normalizePathForCompare(current.dir);
    if (!currentDirNorm) return false;

    let matchIdx = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const candidate = list[i]!;
      if (!candidate.activated) continue;
      if (candidate.scope !== current.scope) continue;
      if (this.normalizePathForCompare(candidate.dir) !== currentDirNorm) continue;
      if (
        current.contentSha256 !== null &&
        candidate.contentSha256 !== null &&
        candidate.contentSha256 !== current.contentSha256
      ) {
        continue;
      }
      if (current.manifest.kind === 'capability' && candidate.module === null) {
        continue;
      }
      matchIdx = i;
      break;
    }

    if (matchIdx < 0) return false;

    const restored = list.splice(matchIdx, 1)[0]!;
    if (list.length === 0) {
      this.supersededActive.delete(pluginId);
    }

    restored.manifest = current.manifest;
    restored.dir = current.dir;
    restored.contentSha256 = current.contentSha256;
    restored.trustState = current.trustState;
    restored.revocationReason = current.revocationReason;
    restored.loadError = null;
    restored.activated = true;

    this.loaded.set(pluginId, restored);
    this.writeInstanceEnabled(restored, true);
    return true;
  }

  /**
   * 显式停用并回收被换版/下线替换掉的旧激活实例（调用其 `deactivate()` 并广播卸载事件撤销旧能力，S14）。
   */
  async retireSupersededInstances(
    pluginId?: string,
    reason: PluginDeactivateReason = 'replaced',
  ): Promise<number> {
    const keys = pluginId ? [pluginId] : [...this.supersededActive.keys()];
    let retired = 0;
    for (const key of keys) {
      const list = this.supersededActive.get(key);
      if (!list || list.length === 0) continue;
      this.supersededActive.delete(key);
      for (const old of list) {
        if (old.activated) {
          await this.deactivate(old, reason);
          retired += 1;
        }
      }
    }
    return retired;
  }

  private resolveVersionedPluginDir(
    pluginBaseDir: string,
    pluginBaseReal: string,
  ): { dir: string; error: (() => string) | null } {
    const activeMarkerPath = path.join(pluginBaseDir, '.active.json');
    if (!fs.existsSync(activeMarkerPath)) {
      return { dir: pluginBaseDir, error: null };
    }
    try {
      const markerRaw = JSON.parse(fs.readFileSync(activeMarkerPath, 'utf8')) as {
        dirName?: unknown;
      };
      const dirName = typeof markerRaw?.dirName === 'string' ? markerRaw.dirName.trim() : '';
      if (
        !dirName ||
        dirName.includes('/') ||
        dirName.includes('\\') ||
        dirName === '.' ||
        dirName === '..'
      ) {
        return { dir: pluginBaseDir, error: () => t('errors.coreExt.plugin.invalidActiveDirectory') };
      }
      const candidate = path.join(pluginBaseDir, '.versions', dirName);
      if (!fs.existsSync(candidate)) {
        return { dir: pluginBaseDir, error: () => t('errors.coreExt.plugin.activeDirectoryMissing', { name: dirName }) };
      }
      const candidateReal = fs.realpathSync.native(candidate);
      if (!isPathSameOrInside(candidateReal, pluginBaseReal)) {
        return { dir: pluginBaseDir, error: () => t('errors.coreExt.plugin.activeDirectoryOutsideRoot') };
      }
      return { dir: candidateReal, error: null };
    } catch (err) {
      return {
        dir: pluginBaseDir,
        error: () => t('errors.coreExt.plugin.activeMarkerParse', { detail: err instanceof Error ? err.message : String(err) }),
      };
    }
  }

  private scanOneRoot(
    root: string,
    scope: PluginScope,
    prevLoaded: Map<string, LoadedPlugin>,
  ): void {
    let rootReal: string;
    let entries: fs.Dirent[];
    try {
      rootReal = fs.realpathSync.native(root);
      entries = fs.readdirSync(rootReal, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      if (this.loaded.has(entry.name)) continue;

      const baseDir = path.join(rootReal, entry.name);
      try {
        const baseReal = fs.realpathSync.native(baseDir);
        if (!isPathSameOrInside(baseReal, rootReal)) {
          continue;
        }

        const resolvedVersion =
          scope === 'global'
            ? this.resolveVersionedPluginDir(baseDir, baseReal)
            : { dir: baseReal, error: null };
        const dir = resolvedVersion.dir;

        const manifestPath = path.join(dir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) {
          if (resolvedVersion.error) {
            this.loaded.set(entry.name, {
              manifest: {
                id: entry.name,
                name: entry.name,
                version: '0.0.0',
                kind: 'capability',
                slots: [],
                entry: '',
                description: '',
              },
              dir,
              scope,
              module: null,
              loadError: resolvedVersion.error,
              activated: false,
              contentSha256: null,
              trustState: 'untrusted',
              revocationReason: null,
            });
          }
          continue;
        }

        const manifestReal = fs.realpathSync.native(manifestPath);
        if (!isPathSameOrInside(manifestReal, dir)) {
          continue;
        }

        let raw: unknown;
        try {
          raw = JSON.parse(fs.readFileSync(manifestReal, 'utf8'));
        } catch {
          continue;
        }

        const rawObj =
          typeof raw === 'object' && raw !== null && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;

        // 项目级插件硬性拦截：禁止 capability 与任何非空 entry
        if (
          scope === 'project' &&
          rawObj &&
          (rawObj.kind === 'capability' ||
            (rawObj.entry !== undefined &&
              rawObj.entry !== null &&
              (typeof rawObj.entry !== 'string' || rawObj.entry.trim() !== '')))
        ) {
          const fallbackId =
            typeof rawObj.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(rawObj.id.trim())
              ? rawObj.id.trim()
              : entry.name;
          this.loaded.set(entry.name, {
            manifest: {
              id: fallbackId,
              name:
                typeof rawObj.name === 'string' && rawObj.name.trim()
                  ? rawObj.name.trim()
                  : entry.name,
              version: typeof rawObj.version === 'string' ? rawObj.version : '0.0.0',
              kind: rawObj.kind === 'bundle' ? 'bundle' : 'capability',
              description:
                typeof rawObj.description === 'string' ? rawObj.description : '',
            },
            dir,
            scope,
            module: null,
            loadError: PROJECT_BUNDLE_ONLY_ERROR,
            activated: false,
            contentSha256: null,
            trustState: 'untrusted',
            revocationReason: null,
          });
          continue;
        }

        let contentSha256: string | null = null;
        let hashError: LoadedPlugin['loadError'] = resolvedVersion.error;
        if (!hashError) {
          try {
            contentSha256 = computePluginContentSha256(dir);
          } catch (err) {
            hashError = err instanceof Error ? err.message : String(err);
          }
        }

        const validated = validatePluginManifest(raw);
        if (!validated.ok) {
          this.loaded.set(entry.name, {
            manifest: {
              id: entry.name,
              name: entry.name,
              version: '0.0.0',
              kind: 'capability',
              slots: [],
              entry: '',
              description: '',
            },
            dir,
            scope,
            module: null,
            loadError: hashError ?? validated.reason,
            activated: false,
            contentSha256,
            trustState: 'untrusted',
            revocationReason: null,
          });
          continue;
        }

        const manifest = validated.manifest;
        if (manifest.id !== entry.name) {
          this.loaded.set(entry.name, {
            manifest,
            dir,
            scope,
            module: null,
            loadError: hashError ?? (() => t('errors.coreExt.plugin.manifestIdMismatch', { id: manifest.id, name: entry.name })),
            activated: false,
            contentSha256,
            trustState: 'untrusted',
            revocationReason: null,
          });
          continue;
        }

        // S02 双保险：清单入口与所有声明资源路径一律禁止穿越或落入 `.git`
        const declaredRelPaths = [
          manifest.entry,
          manifest.provides?.skillsDir,
          manifest.provides?.commandsDir,
          manifest.provides?.agentsDir,
          manifest.provides?.hooksFile,
          manifest.provides?.mcpFile,
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        const gitPathHit = declaredRelPaths.find((p) => hasGitPathSegment(p));
        if (gitPathHit) {
          this.loaded.set(manifest.id, {
            manifest,
            dir,
            scope,
            module: null,
            loadError: () => t('errors.coreExt.plugin.manifestGitPath', { path: gitPathHit }),
            activated: false,
            contentSha256,
            trustState: 'untrusted',
            revocationReason: null,
          });
          continue;
        }

        const trust = this.trustStore.evaluateTrust(
          manifest.id,
          contentSha256,
          scope,
          manifest.kind,
        );

        const prev = prevLoaded.get(manifest.id);
        const canPreserveActive =
          prev !== undefined &&
          prev.activated &&
          prev.dir === dir &&
          prev.scope === scope &&
          prev.contentSha256 !== null &&
          prev.contentSha256 === contentSha256 &&
          hashError === null &&
          trust.trustState !== 'revoked' &&
          !(
            scope === 'global' &&
            manifest.kind === 'capability' &&
            this.requireCapabilityTrust &&
            trust.trustState !== 'trusted'
          );

        this.loaded.set(manifest.id, {
          manifest,
          dir,
          scope,
          module: canPreserveActive ? prev.module : null,
          loadError: hashError,
          activated: canPreserveActive,
          contentSha256,
          trustState: trust.trustState,
          revocationReason: trust.revocationReason,
        });
      } catch (err) {
        this.loaded.set(entry.name, {
          manifest: {
            id: entry.name,
            name: entry.name,
            version: '0.0.0',
            kind: 'capability',
            slots: [],
            entry: '',
            description: '',
          },
          dir: baseDir,
          scope,
          module: null,
          loadError: () => t('errors.coreExt.plugin.loadFailed', { detail: err instanceof Error ? err.message : String(err) }),
          activated: false,
          contentSha256: null,
          trustState: 'untrusted',
          revocationReason: null,
        });
      }
    }
  }

  /** 激活所有已启用的插件（应用启动后异步调用，失败不影响主程序）。 */
  async activateEnabled(): Promise<void> {
    for (const plugin of this.loaded.values()) {
      if (plugin.loadError !== null) continue;
      if (plugin.trustState === 'revoked') continue;
      const saved = this.readInstanceEnabled(plugin);
      const shouldEnable = saved ?? plugin.scope === 'builtin';
      if (!shouldEnable) continue;
      await this.activate(plugin);
    }
  }

  /** 扫描插件目录并加载全部已启用的插件；单插件失败只记录不抛出。 */
  async scanAndLoad(workspaceRoot?: string | null): Promise<PluginSummary[]> {
    this.scanAndLoadSync(workspaceRoot);
    await this.activateEnabled();
    return this.list();
  }

  list(workspaceRoot?: string | null): PluginSummary[] {
    if (workspaceRoot !== undefined) {
      const nextWs =
        typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
          ? workspaceRoot.trim()
          : null;
      if (nextWs !== this.workspaceRoot) {
        this.scanAndLoadSync(nextWs);
      }
    }
    return [...this.loaded.values()].map((p) => this.toSummary(p));
  }

  private loadErrorForDisplay(error: LoadedPlugin['loadError']): string | null {
    if (error === PROJECT_BUNDLE_ONLY_ERROR) return t('errors.coreExt.plugin.projectBundleOnly');
    if (error === GLOBAL_TRUST_REQUIRED_ERROR) return t('errors.coreExt.plugin.globalTrustRequired');
    return typeof error === 'function' ? error() : error;
  }

  private toSummary(p: LoadedPlugin): PluginSummary {
    return {
      manifest: p.manifest,
      dir: p.dir,
      enabled: p.activated,
      loadError: p.loadError === null ? null : redactSensitiveText(this.loadErrorForDisplay(p.loadError) ?? '', { redactEnvAssignments: true }).text,
      scope: p.scope,
      contentSha256: p.contentSha256,
      trustState: p.trustState,
      revocationReason: p.revocationReason,
      hasConfigSchema: Boolean(p.manifest.configSchema && p.manifest.configSchema.length > 0),
      providesSummary: summarizeProvides(p.manifest.provides),
    };
  }

  private refreshPluginTrust(plugin: LoadedPlugin): void {
    if (
      plugin.scope === 'project' &&
      plugin.loadError === PROJECT_BUNDLE_ONLY_ERROR
    ) {
      return;
    }
    try {
      plugin.contentSha256 = computePluginContentSha256(plugin.dir);
    } catch (err) {
      plugin.contentSha256 = null;
      plugin.loadError = err instanceof Error ? err.message : String(err);
      plugin.trustState = 'untrusted';
      return;
    }
    const trust = this.trustStore.evaluateTrust(
      plugin.manifest.id,
      plugin.contentSha256,
      plugin.scope,
      plugin.manifest.kind,
    );
    plugin.trustState = trust.trustState;
    plugin.revocationReason = trust.revocationReason;
  }

  listSlot(slot: PluginSlot): Array<{ pluginId: string; manifest: PluginManifest }> {
    return [...this.loaded.values()]
      .filter((p) => p.activated && (p.manifest.slots ?? []).includes(slot))
      .map((p) => ({ pluginId: p.manifest.id, manifest: p.manifest }));
  }

  listUiSlots(slot?: PluginSlot): PluginUiSlotEntry[] {
    const out: PluginUiSlotEntry[] = [];
    for (const p of this.loaded.values()) {
      if (!p.activated || p.loadError !== null || p.trustState === 'revoked') continue;
      for (const decl of p.manifest.uiSlots ?? []) {
        if (slot !== undefined && decl.slot !== slot) continue;
        out.push({
          pluginId: p.manifest.id,
          pluginName: p.manifest.name,
          scope: p.scope,
          declaration: decl,
        });
      }
    }
    return out;
  }

  listActiveBundles(workspaceRoot?: string | null): PluginActiveBundle[] {
    if (workspaceRoot !== undefined) {
      const nextWs =
        typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0
          ? workspaceRoot.trim()
          : null;
      if (nextWs !== this.workspaceRoot) {
        this.scanAndLoadSync(nextWs);
      }
    }
    const out: PluginActiveBundle[] = [];
    for (const p of this.loaded.values()) {
      if (!p.activated || p.loadError !== null || p.trustState === 'revoked') continue;
      const provides = p.manifest.provides;
      if (!provides || !Object.values(provides).some(Boolean)) continue;
      out.push({
        pluginId: p.manifest.id,
        pluginName: p.manifest.name,
        scope: p.scope,
        dir: p.dir,
        provides,
      });
    }
    return out;
  }

  async setEnabled(
    pluginId: string,
    enabled: boolean,
    expectedInstance?: { scope?: PluginScope; workspaceRoot?: string | null; dir?: string },
  ): Promise<PluginSummary> {
    if (expectedInstance?.workspaceRoot !== undefined) {
      const expectedWs = this.normalizePathForCompare(expectedInstance.workspaceRoot);
      const currentWs = this.normalizePathForCompare(this.workspaceRoot);
      if (expectedWs !== currentWs) {
        throw validationError(t('errors.coreExt.plugin.workspaceChanged'));
      }
    }
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw validationError(t('errors.coreExt.plugin.notFound', { id: pluginId }));
    }
    if (expectedInstance?.scope && plugin.scope !== expectedInstance.scope) {
      throw validationError(t('errors.coreExt.plugin.scopeChanged', { id: pluginId }));
    }
    if (expectedInstance?.dir) {
      const expectedDir = this.normalizePathForCompare(expectedInstance.dir);
      const actualDir = this.normalizePathForCompare(plugin.dir);
      if (!expectedDir || expectedDir !== actualDir) {
        throw validationError(t('errors.coreExt.plugin.pathChanged', { id: pluginId }));
      }
    }
    this.refreshPluginTrust(plugin);

    if (enabled) {
      if (plugin.trustState === 'revoked') {
        await this.deactivate(plugin, 'revoked');
        throw validationError(
          t('errors.coreExt.plugin.enableRevoked', { id: pluginId, reason: plugin.revocationReason ?? t('errors.coreExt.plugin.enableProhibited') }),
        );
      }
      if (plugin.loadError !== null && plugin.loadError !== GLOBAL_TRUST_REQUIRED_ERROR) {
        throw validationError(t('errors.coreExt.plugin.enableFailed', { id: pluginId, detail: this.loadErrorForDisplay(plugin.loadError) ?? '' }));
      }
      if (
        plugin.scope === 'global' &&
        plugin.manifest.kind === 'capability' &&
        this.requireCapabilityTrust &&
        plugin.trustState !== 'trusted'
      ) {
        const entryPath = plugin.manifest.entry
          ? path.resolve(plugin.dir, plugin.manifest.entry)
          : '';
        if (entryPath && fs.existsSync(entryPath)) {
          await this.deactivate(plugin, 'untrusted');
          throw globalTrustRequiredError();
        }
      }
      await this.activate(plugin);
      if (plugin.activated) {
        this.writeInstanceEnabled(plugin, true);
      }
    } else {
      await this.deactivate(plugin, 'disabled');
      this.writeInstanceEnabled(plugin, false);
    }

    return this.toSummary(plugin);
  }

  async setTrust(
    pluginId: string,
    contentSha256: string,
    trusted: boolean,
  ): Promise<PluginSummary> {
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw validationError(t('errors.coreExt.plugin.notFound', { id: pluginId }));
    }
    this.refreshPluginTrust(plugin);

    if (plugin.trustState === 'revoked') {
      throw validationError(
        t('errors.coreExt.plugin.trustRevoked', { id: pluginId, reason: plugin.revocationReason ?? '' }),
      );
    }

    if (trusted) {
      if (!plugin.contentSha256) {
        throw validationError(t('errors.coreExt.plugin.contentHashFailed', { id: pluginId }));
      }
      if (plugin.contentSha256.toLowerCase() !== contentSha256.trim().toLowerCase()) {
        throw validationError(t('errors.coreExt.plugin.contentHashChanged', { id: pluginId }));
      }
      this.trustStore.setTrusted(pluginId, plugin.contentSha256, plugin.scope);
      if (plugin.loadError === GLOBAL_TRUST_REQUIRED_ERROR) {
        plugin.loadError = null;
      }
    } else {
      this.trustStore.removeTrust(pluginId);
      if (
        plugin.activated &&
        plugin.scope === 'global' &&
        plugin.manifest.kind === 'capability' &&
        this.requireCapabilityTrust
      ) {
        await this.deactivate(plugin, 'untrusted');
      }
    }

    this.refreshPluginTrust(plugin);
    return this.toSummary(plugin);
  }

  async setRevoked(input: {
    sha256: string;
    pluginId?: string;
    scope?: 'version' | 'plugin';
    reason?: string;
    revoked: boolean;
  }): Promise<{ revoked: boolean }> {
    const res = this.trustStore.setRevoked(input);
    for (const plugin of this.loaded.values()) {
      this.refreshPluginTrust(plugin);
      if (plugin.trustState === 'revoked' && plugin.activated) {
        await this.deactivate(plugin, 'revoked');
      }
    }
    return res;
  }

  async syncMarketplaceRevocations(entries: readonly PluginRevocationEntry[]): Promise<void> {
    this.trustStore.syncMarketplaceRevocations(entries);
    for (const plugin of this.loaded.values()) {
      this.refreshPluginTrust(plugin);
      if (plugin.trustState === 'revoked' && plugin.activated) {
        await this.deactivate(plugin, 'revoked');
      }
    }
  }

  async syncMarketplaceSourceRevocations(
    sourceId: string,
    entries: readonly PluginRevocationEntry[],
  ): Promise<void> {
    this.trustStore.syncMarketplaceSourceRevocations(sourceId, entries);
    for (const plugin of this.loaded.values()) {
      this.refreshPluginTrust(plugin);
      if (plugin.trustState === 'revoked' && plugin.activated) {
        await this.deactivate(plugin, 'revoked');
      }
    }
  }

  async removeMarketplaceSourceRevocations(sourceId: string): Promise<void> {
    this.trustStore.removeMarketplaceSourceRevocations(sourceId);
    for (const plugin of this.loaded.values()) {
      this.refreshPluginTrust(plugin);
      if (plugin.trustState === 'revoked' && plugin.activated) {
        await this.deactivate(plugin, 'revoked');
      }
    }
  }

  finalizeLegacyMarketplaceRevocationsIfAllSynced(
    configuredSourceIds: readonly string[],
  ): boolean {
    const finalized =
      this.trustStore.finalizeLegacyMarketplaceRevocationsIfAllSynced(configuredSourceIds);
    if (finalized) {
      for (const plugin of this.loaded.values()) {
        this.refreshPluginTrust(plugin);
      }
    }
    return finalized;
  }

  listPersistedMarketRevocations(): PluginRevocationEntry[] {
    return this.trustStore.listPersistedMarketRevocations();
  }

  listRevocations(): PluginRevocationEntry[] {
    return this.trustStore.listRevocations();
  }

  private getPluginDataDir(plugin: LoadedPlugin): string {
    return this.pluginDataRoot
      ? path.join(this.pluginDataRoot, plugin.manifest.id)
      : path.join(plugin.dir, 'data');
  }

  private getPluginConfigPath(plugin: LoadedPlugin): string {
    return path.join(this.getPluginDataDir(plugin), 'config.json');
  }

  getPluginConfig(pluginId: string): PluginConfigSnapshot {
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw validationError(t('errors.coreExt.plugin.notFound', { id: pluginId }));
    }

    const configPath = this.getPluginConfigPath(plugin);
    let storedValues: Record<string, unknown> = {};
    let updatedAt: string | null = null;
    if (fs.existsSync(configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as StoredConfigFile;
        if (parsed && typeof parsed.values === 'object' && parsed.values !== null) {
          storedValues = parsed.values;
        }
        if (typeof parsed?.updatedAt === 'string') {
          updatedAt = parsed.updatedAt;
        }
      } catch {
        storedValues = {};
      }
    }

    const values: Record<string, unknown> = {};
    const secretKeysSet: string[] = [];
    for (const field of plugin.manifest.configSchema ?? []) {
      if (field.type === 'secret') {
        const secretKey = `plugin:${pluginId}:${field.key}`;
        if (this.credentialPort?.hasSecret(secretKey)) {
          secretKeysSet.push(field.key);
        }
        continue;
      }
      if (
        Object.prototype.hasOwnProperty.call(storedValues, field.key) &&
        storedValues[field.key] !== undefined
      ) {
        values[field.key] = storedValues[field.key];
      } else if (field.defaultValue !== undefined) {
        values[field.key] = field.defaultValue;
      }
    }

    return {
      pluginId,
      values,
      secretKeysSet,
      updatedAt,
    };
  }

  savePluginConfig(pluginId: string, values: Record<string, unknown>): PluginConfigSnapshot {
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw validationError(t('errors.coreExt.plugin.notFound', { id: pluginId }));
    }

    const { configPath, nextNonSecretValues, secretOps } = this.prepareSavePluginConfig(
      plugin,
      values,
    );

    const rollbackOps: Array<() => void> = [];
    try {
      for (const op of secretOps) {
        if (op.action === 'delete') {
          const prev = this.credentialPort?.getSecret?.(op.secretKey);
          if (typeof prev === 'string') {
            rollbackOps.push(() => {
              void this.credentialPort?.setSecret(op.secretKey, prev);
            });
          }
          this.credentialPort?.deleteSecret(op.secretKey);
        } else {
          const prev = this.credentialPort?.getSecret?.(op.secretKey);
          if (typeof prev === 'string') {
            rollbackOps.push(() => {
              void this.credentialPort?.setSecret(op.secretKey, prev);
            });
          } else {
            rollbackOps.push(() => {
              void this.credentialPort?.deleteSecret(op.secretKey);
            });
          }
          this.credentialPort!.setSecret(op.secretKey, op.value);
        }
      }

      const payload: StoredConfigFile = {
        values: nextNonSecretValues,
        updatedAt: this.clock.nowIso(),
      };
      atomicWriteUtf8(configPath, JSON.stringify(payload, null, 2));
      return this.getPluginConfig(pluginId);
    } catch (err) {
      for (let i = rollbackOps.length - 1; i >= 0; i -= 1) {
        try {
          rollbackOps[i]!();
        } catch {
          // 尽力回滚凭证
        }
      }
      throw err;
    }
  }

  async savePluginConfigAsync(
    pluginId: string,
    values: Record<string, unknown>,
  ): Promise<PluginConfigSnapshot> {
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw validationError(t('errors.coreExt.plugin.notFound', { id: pluginId }));
    }

    const { configPath, nextNonSecretValues, secretOps } = this.prepareSavePluginConfig(
      plugin,
      values,
    );

    const rollbackOps: Array<() => Promise<void>> = [];
    try {
      for (const op of secretOps) {
        const prev = this.credentialPort?.getSecret
          ? await this.credentialPort.getSecret(op.secretKey)
          : null;
        if (op.action === 'delete') {
          if (typeof prev === 'string') {
            rollbackOps.push(async () => {
              await this.credentialPort?.setSecret(op.secretKey, prev);
            });
          }
          await this.credentialPort?.deleteSecret(op.secretKey);
        } else {
          if (typeof prev === 'string') {
            rollbackOps.push(async () => {
              await this.credentialPort?.setSecret(op.secretKey, prev);
            });
          } else {
            rollbackOps.push(async () => {
              await this.credentialPort?.deleteSecret(op.secretKey);
            });
          }
          await this.credentialPort!.setSecret(op.secretKey, op.value);
        }
      }

      const payload: StoredConfigFile = {
        values: nextNonSecretValues,
        updatedAt: this.clock.nowIso(),
      };
      atomicWriteUtf8(configPath, JSON.stringify(payload, null, 2));
      return this.getPluginConfig(pluginId);
    } catch (err) {
      for (let i = rollbackOps.length - 1; i >= 0; i -= 1) {
        try {
          await rollbackOps[i]!();
        } catch {
          // 尽力回滚凭证
        }
      }
      throw err;
    }
  }

  private prepareSavePluginConfig(
    plugin: LoadedPlugin,
    values: Record<string, unknown>,
  ): {
    configPath: string;
    nextNonSecretValues: Record<string, unknown>;
    secretOps: Array<
      | { action: 'delete'; secretKey: string }
      | { action: 'set'; secretKey: string; value: string }
    >;
  } {
    const pluginId = plugin.manifest.id;
    const schema = plugin.manifest.configSchema ?? [];
    const schemaByKey = new Map<string, PluginConfigField>();
    for (const field of schema) {
      schemaByKey.set(field.key, field);
    }

    for (const key of Object.keys(values)) {
      if (!schemaByKey.has(key)) {
        throw validationError(t('errors.coreExt.plugin.unknownConfig', { id: pluginId, key }));
      }
    }

    const configPath = this.getPluginConfigPath(plugin);
    let existingValues: Record<string, unknown> = {};
    if (fs.existsSync(configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as StoredConfigFile;
        if (parsed && typeof parsed.values === 'object' && parsed.values !== null) {
          existingValues = parsed.values;
        }
      } catch {
        existingValues = {};
      }
    }

    const nextNonSecretValues: Record<string, unknown> = {};
    const secretOps: Array<
      | { action: 'delete'; secretKey: string }
      | { action: 'set'; secretKey: string; value: string }
    > = [];

    // 先完成全字段校验（含 directory 合法性），再统一提交凭证与配置
    for (const field of schema) {
      const hasIncoming = Object.prototype.hasOwnProperty.call(values, field.key);
      const rawVal = hasIncoming ? values[field.key] : existingValues[field.key];

      if (field.type === 'secret') {
        if (!hasIncoming) continue;
        const secretKey = `plugin:${pluginId}:${field.key}`;
        if (values[field.key] === null || values[field.key] === '') {
          if (field.required) {
            throw validationError(t('errors.coreExt.plugin.requiredConfig', { label: field.label }));
          }
          secretOps.push({ action: 'delete', secretKey });
        } else if (typeof values[field.key] === 'string') {
          if (!this.credentialPort) {
            throw validationError(t('errors.coreExt.plugin.credentialStoreUnavailable'));
          }
          secretOps.push({ action: 'set', secretKey, value: values[field.key] as string });
        } else {
          throw validationError(t('errors.coreExt.plugin.configString', { label: field.label }));
        }
        continue;
      }

      if (rawVal === undefined) {
        if (field.required && field.defaultValue === undefined) {
          throw validationError(t('errors.coreExt.plugin.requiredConfig', { label: field.label }));
        }
        continue;
      }

      this.validateConfigFieldValue(field, rawVal);
      nextNonSecretValues[field.key] =
        field.type === 'directory' ? (rawVal as string).trim() : rawVal;
    }

    return { configPath, nextNonSecretValues, secretOps };
  }

  private validateConfigFieldValue(field: PluginConfigField, value: unknown): void {
    switch (field.type) {
      case 'string': {
        if (typeof value !== 'string') {
          throw validationError(t('errors.coreExt.plugin.configString', { label: field.label }));
        }
        if (field.required && value.trim().length === 0) {
          throw validationError(t('errors.coreExt.plugin.configEmpty', { label: field.label }));
        }
        break;
      }
      case 'boolean': {
        if (typeof value !== 'boolean') {
          throw validationError(t('errors.coreExt.plugin.configBoolean', { label: field.label }));
        }
        break;
      }
      case 'number': {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw validationError(t('errors.coreExt.plugin.configNumber', { label: field.label }));
        }
        break;
      }
      case 'select': {
        if (typeof value !== 'string' || !field.options.some((opt) => opt.value === value)) {
          throw validationError(t('errors.coreExt.plugin.configOption', { label: field.label }));
        }
        break;
      }
      case 'directory': {
        if (typeof value !== 'string') {
          throw validationError(t('errors.coreExt.plugin.configDirectoryString', { label: field.label }));
        }
        this.validateDirectoryConfigValue(field.label, value);
        break;
      }
    }
  }

  private validateDirectoryConfigValue(label: string, rawPath: string): void {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryEmpty', { label }));
    }
    const syntaxErr = detectDangerousPathSyntax(trimmed);
    if (syntaxErr) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryUnsafe', { label, detail: syntaxErr }));
    }
    if (!path.isAbsolute(trimmed)) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryAbsolute', { label }));
    }
    const resolved = path.resolve(trimmed);
    const parsed = path.parse(resolved);
    if (parsed.root === resolved) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryDriveRoot', { label }));
    }

    for (const sysRoot of getSystemProtectedRoots()) {
      if (isPathSameOrInside(resolved, sysRoot) || isPathSameOrInside(sysRoot, resolved)) {
        throw validationError(t('errors.coreExt.plugin.configDirectorySystem', { label, path: sysRoot }));
      }
    }

    const canonical = resolveCanonicalPath(resolved);
    const cls = classifyProtectedPath(canonical, this.pathPolicy ?? undefined);
    if (cls.isProtected) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryProtected', { label, path: cls.reason ?? canonical }));
    }

    if (
      this.storageDir &&
      (isPathSameOrInside(resolved, this.storageDir) ||
        isPathSameOrInside(this.storageDir, resolved))
    ) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryStorage', { label }));
    }
    if (
      this.baseDataDir &&
      (isPathSameOrInside(resolved, this.baseDataDir) ||
        isPathSameOrInside(this.baseDataDir, resolved))
    ) {
      throw validationError(t('errors.coreExt.plugin.configDirectoryAppData', { label }));
    }
  }

  async disposeAll(): Promise<void> {
    await this.retireSupersededInstances(undefined, 'disabled');
    for (const plugin of this.loaded.values()) {
      await this.deactivate(plugin);
    }
  }

  private async activate(plugin: LoadedPlugin): Promise<void> {
    if (plugin.activated) return;
    const id = plugin.manifest.id;
    const inflight = this.activatingPromises.get(id);
    if (inflight) {
      await inflight;
      return;
    }
    const run = this.activateOnce(plugin).finally(() => {
      this.activatingPromises.delete(id);
    });
    this.activatingPromises.set(id, run);
    await run;
  }

  private async activateOnce(plugin: LoadedPlugin): Promise<void> {
    if (plugin.activated) return;
    try {
      this.refreshPluginTrust(plugin);

      if (plugin.trustState === 'revoked') {
        throw new Error(t('errors.coreExt.plugin.runRevoked', { reason: plugin.revocationReason ?? t('errors.coreExt.plugin.runProhibited') }));
      }
      if (plugin.scope === 'project' && plugin.manifest.kind !== 'bundle') {
        throw new Error(PROJECT_BUNDLE_ONLY_ERROR);
      }
      if (plugin.manifest.kind === 'bundle') {
        if (plugin.manifest.entry) {
          throw new Error(t('errors.coreExt.plugin.bundleEntry'));
        }
        plugin.activated = true;
        plugin.loadError = null;
        return;
      }

      if (!plugin.module) {
        const pluginRoot = path.resolve(plugin.dir);
        const entryRel = plugin.manifest.entry ?? '';
        const entryPath = path.resolve(pluginRoot, entryRel);
        const rel = path.relative(pluginRoot, entryPath);
        if (!entryRel || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error(t('errors.coreExt.plugin.entryOutsideRoot', { path: entryRel }));
        }
        if (hasGitPathSegment(entryRel) || hasGitPathSegment(rel)) {
          throw new Error(t('errors.coreExt.plugin.entryInGit', { path: entryRel }));
        }
        if (!fs.existsSync(entryPath)) {
          throw new Error(t('errors.coreExt.plugin.entryMissing', { path: entryRel }));
        }
        const entryReal = fs.realpathSync.native(entryPath);
        const rootReal = fs.realpathSync.native(pluginRoot);
        if (
          !isPathSameOrInside(entryReal, rootReal) ||
          hasGitPathSegment(path.relative(rootReal, entryReal))
        ) {
          throw new Error(t('errors.coreExt.plugin.entryRealPathUnsafe', { path: entryRel }));
        }
        if (
          plugin.scope === 'global' &&
          this.requireCapabilityTrust &&
          plugin.trustState !== 'trusted'
        ) {
          throw new Error(GLOBAL_TRUST_REQUIRED_ERROR);
        }
        const mod = (await import(pathToFileURL(entryPath).href)) as PluginModule;
        plugin.module = mod;
      } else if (
        plugin.scope === 'global' &&
        this.requireCapabilityTrust &&
        plugin.trustState !== 'trusted'
      ) {
        throw new Error(GLOBAL_TRUST_REQUIRED_ERROR);
      }

      const dataDir = this.getPluginDataDir(plugin);
      fs.mkdirSync(dataDir, { recursive: true });
      const activateContext: PluginActivateContext = {
        pluginId: plugin.manifest.id,
        dataDir,
        appVersion: this.appVersion,
        ...(this.baseDataDir ? { baseDataDir: this.baseDataDir } : {}),
        ...(this.protectedRoots.length > 0
          ? { protectedRoots: [...this.protectedRoots] }
          : {}),
        ...(this.trashPath ? { trashPath: this.trashPath } : {}),
      };
      await plugin.module.activate?.(activateContext);
      plugin.activated = true;
      plugin.loadError = null;
      // 若异步 activate() 期间发生了并发 scanAndLoadSync()，将激活态同步回最新条目，防止覆盖成已停用
      const current = this.loaded.get(plugin.manifest.id);
      if (
        current &&
        current !== plugin &&
        current.dir === plugin.dir &&
        current.contentSha256 === plugin.contentSha256 &&
        current.trustState !== 'revoked'
      ) {
        current.module = plugin.module;
        current.activated = true;
        current.loadError = null;
      }
    } catch (err) {
      plugin.activated = false;
      plugin.loadError = err instanceof Error ? err.message : String(err);
    }
  }

  private async deactivate(
    plugin: LoadedPlugin,
    reason: PluginDeactivateReason = 'disabled',
  ): Promise<void> {
    if (!plugin.activated) return;
    try {
      await plugin.module?.deactivate?.();
    } catch {
      // 卸载失败不阻断
    }
    plugin.activated = false;
    await this.emitDeactivate(plugin, reason);
  }

  listActivePluginTools(): PluginActiveAgentTool[] {
    const out: PluginActiveAgentTool[] = [];
    for (const p of this.loaded.values()) {
      if (!p.activated || p.loadError !== null || p.trustState === 'revoked') continue;
      if (
        p.scope === 'global' &&
        p.manifest.kind === 'capability' &&
        this.requireCapabilityTrust &&
        p.trustState !== 'trusted'
      ) {
        continue;
      }
      if (p.manifest.kind !== 'capability') continue;
      if (!p.manifest.capabilities?.includes('agent:tools')) continue;
      if (!p.manifest.permissions || p.manifest.permissions.length === 0) continue;
      for (const tool of p.manifest.agentTools ?? []) {
        out.push({
          pluginId: p.manifest.id,
          pluginName: p.manifest.name,
          tool,
          permissions: p.manifest.permissions,
        });
      }
    }
    return out;
  }

  async invokePluginTool(
    pluginId: string, toolName: string, args?: unknown, options?: PluginInvokeOptions,
  ): Promise<unknown> {
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw validationError(`未找到插件：${pluginId}`);
    }
    this.refreshPluginTrust(plugin);
    if (plugin.trustState === 'revoked') {
      await this.deactivate(plugin, 'revoked');
      throw validationError(
        `插件 ${pluginId} 已被安全吊销：${plugin.revocationReason ?? '禁止调用'}`,
      );
    }
    if (
      plugin.scope === 'global' &&
      plugin.manifest.kind === 'capability' &&
      this.requireCapabilityTrust &&
      plugin.trustState !== 'trusted'
    ) {
      await this.deactivate(plugin, 'untrusted');
      throw globalTrustRequiredError();
    }
    if (!plugin.activated) {
      throw validationError(`插件 ${pluginId} 未启用`);
    }
    if (
      plugin.manifest.kind !== 'capability' ||
      !plugin.manifest.capabilities?.includes('agent:tools') ||
      !plugin.manifest.permissions?.length
    ) {
      throw validationError(`插件 ${pluginId} 未声明 agent:tools 权限`);
    }
    const tool = plugin.manifest.agentTools?.find((t) => t.name === toolName);
    if (!tool) {
      throw validationError(`插件 ${pluginId} 未声明工具 ${toolName}`);
    }
    // 执行器已按清单收敛；此处再归一化，覆盖直接调用宿主的路径并补上默认 15s。
    return this.invoke(pluginId, tool.invokeMethod, args, {
      ...options,
      timeoutMs: resolvePluginToolTimeoutMs(options?.timeoutMs),
    });
  }

  async invoke(pluginId: string, method: string, args?: unknown, options?: PluginInvokeOptions): Promise<unknown> {
    if (method === 'activate' || method === 'deactivate') {
      throw new CoreError('VALIDATION_ERROR', `禁止通过 invoke 直接调用插件生命周期钩子：${method}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreExt.plugin.lifecycleInvoke', { method }),
      });
    }
    const plugin = this.loaded.get(pluginId);
    if (!plugin) {
      throw new CoreError('VALIDATION_ERROR', `未找到插件：${pluginId}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreExt.plugin.notFound', { id: pluginId }),
      });
    }
    this.refreshPluginTrust(plugin);
    if (plugin.trustState === 'revoked') {
      await this.deactivate(plugin, 'revoked');
      throw new CoreError('VALIDATION_ERROR', `插件 ${pluginId} 已被安全吊销：${plugin.revocationReason ?? '禁止调用'}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreExt.plugin.invokeRevoked', {
          id: pluginId, reason: plugin.revocationReason ?? t('errors.coreExt.plugin.invokeProhibited'),
        }),
      });
    }
    if (
      plugin.scope === 'global' &&
      plugin.manifest.kind === 'capability' &&
      this.requireCapabilityTrust &&
      plugin.trustState !== 'trusted'
    ) {
      await this.deactivate(plugin, 'untrusted');
      throw globalTrustRequiredError();
    }
    if (!plugin.activated) {
      throw new CoreError('VALIDATION_ERROR', `插件 ${pluginId} 未启用`, {
        recoverable: true,
        displayMessage: () => t('errors.coreExt.plugin.notEnabled', { id: pluginId }),
      });
    }
    const fn = (plugin.module as Record<string, unknown> | null)?.[method];
    if (typeof fn !== 'function') {
      throw new CoreError('VALIDATION_ERROR', `插件 ${pluginId} 没有导出方法 ${method}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreExt.plugin.methodMissing', { id: pluginId, method }),
      });
    }
    const call = fn as (arg?: unknown, context?: { signal: AbortSignal }) => unknown;
    if (!options) return await call(args);

    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const timeoutMs = options.timeoutMs;
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
      controller.abort(new DOMException(`插件 ${pluginId} 调用 ${method} 超时（${timeoutMs} 毫秒）`, 'TimeoutError'));
    }, timeoutMs);
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
      // 在调用插件前挂好取消监听，插件不响应信号时也能结束宿主等待。
      const result = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return call(args, { signal });
      });
      return await Promise.race([cancelled, result]);
    } finally {
      listener?.[Symbol.dispose]();
      clearTimeout(timeout);
    }
  }
}

export { storageIsolationError };
