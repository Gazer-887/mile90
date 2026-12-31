import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { storageIsolationError, validationError } from '../errors.js';
import { isPathSameOrInside } from '../paths.js';
import type {
  PluginKind,
  PluginRevocationEntry,
  PluginScope,
  PluginTrustRecord,
  PluginTrustState,
} from '../../shared/plugin.js';

export const PLUGIN_TRUST_STATE_KEY = 'plugin_trust_v1';
export const PLUGIN_REVOCATIONS_STATE_KEY = 'plugin_revocations_v1';
export const PLUGIN_MARKET_REVOCATIONS_STATE_KEY = 'plugin_market_revocations_v1';
export const PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY = 'plugin_market_revocations_by_source_v1';
export const PLUGIN_HASH_VERSION = 2;

const SKIPPED_HASH_DIRS = new Set<string>();

/** 判断相对路径是否包含 `.git` 路径段（S02 双保险：禁止加载与解析 `.git`）。 */
export function hasGitPathSegment(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return normalized
    .split('/')
    .some((seg) => seg.trim().toLowerCase() === '.git');
}

/** 内置吊销黑名单（随客户端发布更新，与本地持久化吊销列表合并生效）。 */
export const BUILTIN_PLUGIN_REVOCATIONS: readonly PluginRevocationEntry[] = [];

/**
 * 计算插件目录的确定性内容 SHA-256 哈希（v2 定长格式）。
 *
 * 按 POSIX 相对路径字典序遍历 `pluginDir`（覆盖目录内全部常规文件，含 `node_modules`、`data` 与 `.git`，零豁免），
 * 拒绝重复路径与大小写别名碰撞，以 `v2\n<count>\n` + `<pathByteLen>:<relPath>\0<dataByteLen>:<bytes>`
 * 依次喂入 SHA-256；若存在逃逸或悬空符号链接则抛出 `storageIsolationError`。
 */
export function computePluginContentSha256(pluginDir: string): string {
  const absRoot = path.resolve(pluginDir);
  let rootReal: string;
  try {
    rootReal = fs.realpathSync.native(absRoot);
  } catch (err) {
    throw storageIsolationError(
      t('errors.coreExt.plugin.directoryRealPath', { path: pluginDir }),
      err instanceof Error ? err.message : String(err),
    );
  }

  const files: Array<{ relPath: string; fullPath: string }> = [];
  const seenLowerPaths = new Set<string>();
  const visitedDirs = new Set<string>([
    process.platform === 'win32' ? rootReal.toLowerCase() : rootReal,
  ]);

  const pushFile = (relPath: string, fullPath: string): void => {
    const normRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lowerKey = normRel.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw validationError(t('errors.coreExt.plugin.duplicatePath', { path: normRel }));
    }
    seenLowerPaths.add(lowerKey);
    files.push({ relPath: normRel, fullPath });
  };

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = fs.realpathSync.native(fullPath);
        } catch (err) {
          throw storageIsolationError(
            t('errors.coreExt.plugin.danglingSymlink', { path: relPath }),
            err instanceof Error ? err.message : String(err),
          );
        }
        if (!isPathSameOrInside(targetReal, rootReal)) {
          throw storageIsolationError(
            t('errors.coreExt.plugin.outsideSymlink', { path: relPath, target: targetReal }),
          );
        }
        const st = fs.statSync(targetReal);
        if (st.isDirectory()) {
          if (SKIPPED_HASH_DIRS.has(entry.name)) continue;
          const key = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
          if (visitedDirs.has(key)) continue;
          visitedDirs.add(key);
          walk(fullPath, relPath);
        } else if (st.isFile()) {
          pushFile(relPath, fullPath);
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (SKIPPED_HASH_DIRS.has(entry.name)) continue;
        const dirReal = fs.realpathSync.native(fullPath);
        const key = process.platform === 'win32' ? dirReal.toLowerCase() : dirReal;
        if (!visitedDirs.has(key)) {
          visitedDirs.add(key);
          walk(fullPath, relPath);
        }
        continue;
      }

      if (entry.isFile()) {
        pushFile(relPath, fullPath);
      }
    }
  };

  walk(absRoot, '');
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const hash = crypto.createHash('sha256');
  hash.update(`v2\n${files.length}\n`, 'utf8');
  for (const file of files) {
    const pathBuf = Buffer.from(file.relPath, 'utf8');
    const dataBuf = fs.readFileSync(file.fullPath);
    hash.update(`${pathBuf.length}:`, 'utf8');
    hash.update(pathBuf);
    hash.update('\0', 'utf8');
    hash.update(`${dataBuf.length}:`, 'utf8');
    hash.update(dataBuf);
  }
  return hash.digest('hex');
}

export interface PluginTrustStoreOptions {
  readState?: (key: string) => unknown;
  writeState?: (key: string, value: unknown) => void;
  extraRevocations?: () => PluginRevocationEntry[];
  clock?: ClockPort;
}

export interface TrustEvaluation {
  trustState: PluginTrustState;
  revocationReason: string | null;
}

function normalizeSha256(sha: string): string {
  return sha.trim().toLowerCase();
}

interface StoredPluginTrustRecord extends PluginTrustRecord {
  hashVersion?: number;
}

export class PluginTrustStore {
  private readonly readState?: (key: string) => unknown;
  private readonly writeState?: (key: string, value: unknown) => void;
  private readonly extraRevocations?: () => PluginRevocationEntry[];
  private readonly clock: ClockPort;
  private memoryTrust: Record<string, StoredPluginTrustRecord> = {};
  private memoryRevocations: PluginRevocationEntry[] = [];
  private memoryMarketRevocations: PluginRevocationEntry[] = [];
  private memoryMarketRevocationsBySource: Record<string, PluginRevocationEntry[]> = {};
  private hasMemoryMarketRevocationsBySource = false;

  constructor(options: PluginTrustStoreOptions = {}) {
    this.readState = options.readState;
    this.writeState = options.writeState;
    this.extraRevocations = options.extraRevocations;
    this.clock = options.clock ?? systemClock;
  }

  private readTrustMap(): Record<string, StoredPluginTrustRecord> {
    const raw = this.readState ? this.readState(PLUGIN_TRUST_STATE_KEY) : this.memoryTrust;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {};
    }
    const result: Record<string, StoredPluginTrustRecord> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) continue;
      const rec = v as Partial<StoredPluginTrustRecord>;
      if (
        typeof rec.pluginId === 'string' &&
        typeof rec.contentSha256 === 'string' &&
        typeof rec.trustedAt === 'string' &&
        typeof rec.scope === 'string'
      ) {
        result[k] = {
          pluginId: rec.pluginId,
          contentSha256: normalizeSha256(rec.contentSha256),
          trustedAt: rec.trustedAt,
          scope: rec.scope as PluginScope,
          ...(typeof rec.hashVersion === 'number' ? { hashVersion: rec.hashVersion } : {}),
        };
      }
    }
    return result;
  }

  private writeTrustMap(map: Record<string, StoredPluginTrustRecord>): void {
    this.memoryTrust = { ...map };
    this.writeState?.(PLUGIN_TRUST_STATE_KEY, map);
  }

  private parseRevocationList(raw: unknown): PluginRevocationEntry[] {
    if (!Array.isArray(raw)) return [];
    const list: PluginRevocationEntry[] = [];
    for (const item of raw) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const rec = item as Partial<PluginRevocationEntry>;
      const scope = rec.scope === 'plugin' ? 'plugin' : rec.scope === 'version' ? 'version' : undefined;
      if (typeof rec.sha256 === 'string' && rec.sha256.trim()) {
        list.push({
          ...(typeof rec.pluginId === 'string' && rec.pluginId.trim()
            ? { pluginId: rec.pluginId.trim() }
            : {}),
          sha256: normalizeSha256(rec.sha256),
          ...(scope ? { scope } : {}),
          reason: typeof rec.reason === 'string' ? rec.reason : '已被安全吊销',
          revokedAt: typeof rec.revokedAt === 'string' ? rec.revokedAt : '',
        });
      }
    }
    return list;
  }

  private readPersistedRevocations(): PluginRevocationEntry[] {
    const raw = this.readState
      ? this.readState(PLUGIN_REVOCATIONS_STATE_KEY)
      : this.memoryRevocations;
    return this.parseRevocationList(raw);
  }

  private writePersistedRevocations(list: PluginRevocationEntry[]): void {
    this.memoryRevocations = [...list];
    this.writeState?.(PLUGIN_REVOCATIONS_STATE_KEY, list);
  }

  private readPersistedMarketRevocations(): PluginRevocationEntry[] {
    const raw = this.readState
      ? this.readState(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)
      : this.memoryMarketRevocations;
    return this.parseRevocationList(raw);
  }

  private readPersistedMarketRevocationsBySource(): Record<string, PluginRevocationEntry[]> {
    const raw = this.readState
      ? this.readState(PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY)
      : this.memoryMarketRevocationsBySource;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {};
    }
    const out: Record<string, PluginRevocationEntry[]> = {};
    for (const [sourceId, list] of Object.entries(raw as Record<string, unknown>)) {
      if (!sourceId.trim()) continue;
      out[sourceId] = this.parseRevocationList(list);
    }
    return out;
  }

  private hasPersistedMarketRevocationsBySource(): boolean {
    if (this.readState) {
      const raw = this.readState(PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY);
      return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
    }
    return this.hasMemoryMarketRevocationsBySource;
  }

  private writePersistedMarketRevocationsBySource(
    map: Record<string, PluginRevocationEntry[]>,
  ): void {
    this.memoryMarketRevocationsBySource = { ...map };
    this.hasMemoryMarketRevocationsBySource = true;
    this.writeState?.(PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY, map);
  }

  private clearLegacyPersistedMarketRevocations(): void {
    this.memoryMarketRevocations = [];
    this.writeState?.(PLUGIN_MARKET_REVOCATIONS_STATE_KEY, []);
  }

  syncMarketplaceRevocations(entries: readonly PluginRevocationEntry[]): void {
    const normalized = this.parseRevocationList(entries);
    this.memoryMarketRevocations = [...normalized];
    this.writeState?.(PLUGIN_MARKET_REVOCATIONS_STATE_KEY, normalized);
  }

  /**
   * 逐市场源持久化吊销记录（S15）：仅覆盖本次成功读取的 `sourceId`，
   * 其余暂不可读的离线源完整保留其上次成功读取的吊销条目，且在全部已配置源完成迁移前保留旧扁平键。
   */
  syncMarketplaceSourceRevocations(
    sourceId: string,
    entries: readonly PluginRevocationEntry[],
  ): void {
    const cleanId = sourceId.trim();
    if (!cleanId) return;
    const map = this.readPersistedMarketRevocationsBySource();
    map[cleanId] = this.parseRevocationList(entries);
    this.writePersistedMarketRevocationsBySource(map);
  }

  removeMarketplaceSourceRevocations(sourceId: string): void {
    const cleanId = sourceId.trim();
    if (!cleanId) return;
    const map = this.readPersistedMarketRevocationsBySource();
    if (cleanId in map) {
      delete map[cleanId];
      this.writePersistedMarketRevocationsBySource(map);
    } else if (this.hasPersistedMarketRevocationsBySource()) {
      this.writePersistedMarketRevocationsBySource(map);
    }
  }

  /**
   * 显式迁移收敛（S15）：仅当当前全部已配置市场源均已在逐源表中同步落盘（含源列表为空的场景），
   * 才安全清空旧版扁平吊销键；只要仍有离线未同步源，就保留旧记录并返回 `false`。
   */
  finalizeLegacyMarketplaceRevocationsIfAllSynced(
    configuredSourceIds: readonly string[],
  ): boolean {
    const normalizedIds = configuredSourceIds
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    const bySource = this.readPersistedMarketRevocationsBySource();
    const allSynced = normalizedIds.every((id) =>
      Object.prototype.hasOwnProperty.call(bySource, id),
    );
    if (!allSynced) {
      return false;
    }
    this.clearLegacyPersistedMarketRevocations();
    return true;
  }

  listPersistedMarketRevocations(): PluginRevocationEntry[] {
    const bySource = this.readPersistedMarketRevocationsBySource();
    const combined: PluginRevocationEntry[] = [
      ...this.readPersistedMarketRevocations(),
      ...Object.values(bySource).flat(),
    ];
    const seen = new Set<string>();
    const deduped: PluginRevocationEntry[] = [];
    for (const item of combined) {
      const key = `${item.scope ?? 'version'}|${item.pluginId ?? ''}|${item.sha256}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    return deduped;
  }

  listRevocations(): PluginRevocationEntry[] {
    const extra = this.extraRevocations?.() ?? [];
    const combined = [
      ...BUILTIN_PLUGIN_REVOCATIONS,
      ...this.readPersistedRevocations(),
      ...this.listPersistedMarketRevocations(),
      ...this.parseRevocationList(extra),
    ];
    const seen = new Set<string>();
    const deduped: PluginRevocationEntry[] = [];
    for (const item of combined) {
      const key = `${item.scope ?? 'version'}|${item.pluginId ?? ''}|${item.sha256}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    return deduped;
  }

  private findRevocation(pluginId: string, sha256?: string | null): PluginRevocationEntry | null {
    const normSha = sha256 ? normalizeSha256(sha256) : null;
    for (const entry of this.listRevocations()) {
      const scope = entry.scope ?? (entry.pluginId && (!entry.sha256 || entry.sha256 === '*') ? 'plugin' : 'version');
      if (scope === 'plugin') {
        if (entry.pluginId && entry.pluginId === pluginId) {
          return entry;
        }
        continue;
      }
      if (normSha && normalizeSha256(entry.sha256) === normSha) {
        if (!entry.pluginId || entry.pluginId === pluginId) {
          return entry;
        }
      }
    }
    return null;
  }

  isRevoked(pluginId: string, sha256?: string | null): boolean {
    return this.findRevocation(pluginId, sha256) !== null;
  }

  evaluateTrust(
    pluginId: string,
    sha256: string | null,
    scope: PluginScope,
    kind: PluginKind,
  ): TrustEvaluation {
    const revocation = this.findRevocation(pluginId, sha256);
    if (revocation) {
      return {
        trustState: 'revoked',
        revocationReason: revocation.reason || t('errors.coreExt.plugin.revokedVersion'),
      };
    }

    if (scope === 'builtin') {
      return { trustState: 'builtin', revocationReason: null };
    }

    if (kind === 'bundle') {
      return { trustState: 'not-required', revocationReason: null };
    }

    const trustMap = this.readTrustMap();
    const record = trustMap[pluginId];
    if (!record) {
      return { trustState: 'untrusted', revocationReason: null };
    }

    // 旧版无版本前缀信任（hashVersion !== 2）不得静默继承
    if (record.hashVersion !== PLUGIN_HASH_VERSION) {
      return { trustState: 'hash-changed', revocationReason: null };
    }

    if (sha256 && normalizeSha256(record.contentSha256) === normalizeSha256(sha256)) {
      return { trustState: 'trusted', revocationReason: null };
    }

    return { trustState: 'hash-changed', revocationReason: null };
  }

  setTrusted(pluginId: string, sha256: string, scope: PluginScope): PluginTrustRecord {
    const trustMap = this.readTrustMap();
    const record: StoredPluginTrustRecord = {
      pluginId,
      contentSha256: normalizeSha256(sha256),
      trustedAt: this.clock.nowIso(),
      scope,
      hashVersion: PLUGIN_HASH_VERSION,
    };
    trustMap[pluginId] = record;
    this.writeTrustMap(trustMap);
    return record;
  }

  removeTrust(pluginId: string): void {
    const trustMap = this.readTrustMap();
    if (pluginId in trustMap) {
      delete trustMap[pluginId];
      this.writeTrustMap(trustMap);
    }
  }

  setRevoked(input: {
    sha256: string;
    pluginId?: string;
    scope?: 'version' | 'plugin';
    reason?: string;
    revoked: boolean;
  }): { revoked: boolean } {
    const normSha = normalizeSha256(input.sha256);
    const pluginId = input.pluginId?.trim() || undefined;
    const scope: 'version' | 'plugin' = input.scope === 'plugin' ? 'plugin' : 'version';
    const list = this.readPersistedRevocations();

    if (input.revoked) {
      if (scope === 'plugin' && !pluginId) {
        throw validationError(t('errors.coreExt.plugin.revokeIdRequired'));
      }
      const idx = list.findIndex(
        (e) =>
          (e.scope ?? 'version') === scope &&
          normalizeSha256(e.sha256) === normSha &&
          (!pluginId || e.pluginId === pluginId),
      );
      const entry: PluginRevocationEntry = {
        ...(pluginId ? { pluginId } : {}),
        sha256: normSha,
        scope,
        reason: input.reason?.trim() || '已被安全吊销',
        revokedAt: this.clock.nowIso(),
      };
      if (idx >= 0) {
        list[idx] = entry;
      } else {
        list.push(entry);
      }
      this.writePersistedRevocations(list);
      return { revoked: true };
    }

    const filtered = list.filter(
      (e) =>
        !(
          normalizeSha256(e.sha256) === normSha &&
          (!pluginId || !e.pluginId || e.pluginId === pluginId)
        ),
    );
    this.writePersistedRevocations(filtered);
    return { revoked: false };
  }
}
