import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { storageIsolationError, validationError } from '../errors.js';
import { isPathSameOrInside, resolveCanonicalPath } from '../paths.js';
import {
  classifyProtectedPath,
  detectDangerousPathSyntax,
  type PathPolicyConfig,
} from '../security/path-guard.js';
import {
  isSafePluginRelativePath,
  type LocalMarketOverview,
  type LocalMarketPackageItem,
  type LocalMarketSource,
  type PluginKind,
  type PluginRevocationEntry,
} from '../../shared/plugin.js';
import { inspectJsllPackMetadata, MAX_PACK_FILE_BYTES } from './jsllpack.js';
import type { PluginSigningStore } from './pack-signing.js';
import type { PluginManager } from './plugin-manager.js';

export const PLUGIN_MARKET_SOURCES_STATE_KEY = 'plugin_market_sources_v1';

export interface LocalMarketIndexPackage {
  id: string;
  name?: string;
  version: string;
  kind?: PluginKind;
  description?: string;
  file: string;
  sha256?: string;
  signed?: boolean;
  signerKeyId?: string | null;
  permissions?: string[];
}

export interface LocalMarketIndexDocument {
  schemaVersion: 1;
  name?: string;
  packages: LocalMarketIndexPackage[];
  revoked?: PluginRevocationEntry[];
}

export interface LocalMarketplaceServiceOptions {
  pluginHost: PluginManager;
  signingStore: PluginSigningStore;
  pathPolicy?: PathPolicyConfig | null;
  readState?: (key: string) => unknown;
  writeState?: (key: string, value: unknown) => void;
  clock?: ClockPort;
}

function isUncPath(p: string): boolean {
  const trimmed = p.trim();
  return trimmed.startsWith('\\\\') || trimmed.startsWith('//');
}

function assertLocalNonUncRealPath(targetPath: string, label: string): string {
  if (isUncPath(targetPath)) {
    throw storageIsolationError(t('errors.coreExt.marketplace.uncPath', { label, path: targetPath }));
  }
  const real = fs.realpathSync.native(targetPath);
  if (isUncPath(real)) {
    throw storageIsolationError(t('errors.coreExt.marketplace.uncRealPath', { label, path: real }));
  }
  return real;
}

export function compareSemver(a: string, b: string): number {
  const parse = (
    v: string,
  ): { core: [number, number, number]; pre: string[] } => {
    const withoutBuild = v.trim().split('+')[0] ?? '0.0.0';
    const dashIdx = withoutBuild.indexOf('-');
    const coreStr = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
    const preStr = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';
    const parts = coreStr.split('.').map((n) => Number.parseInt(n, 10));
    const pre = preStr ? preStr.split('.').filter(Boolean) : [];
    return {
      core: [
        Number.isFinite(parts[0]) ? parts[0]! : 0,
        Number.isFinite(parts[1]) ? parts[1]! : 0,
        Number.isFinite(parts[2]) ? parts[2]! : 0,
      ],
      pre,
    };
  };

  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! > pb.core[i]!) return 1;
    if (pa.core[i]! < pb.core[i]!) return -1;
  }

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) {
      if (na > nb) return 1;
      if (na < nb) return -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else {
      if (ia > ib) return 1;
      if (ia < ib) return -1;
    }
  }
  return 0;
}

function parseMarketIndex(dirPath: string): {
  sourceReal: string;
  doc: LocalMarketIndexDocument;
} {
  const sourceReal = assertLocalNonUncRealPath(dirPath, t('errors.coreExt.marketplace.root'));
  const indexPath = path.join(sourceReal, 'index.json');
  if (!fs.existsSync(indexPath)) {
    throw validationError(t('errors.coreExt.marketplace.missingIndex', { path: dirPath }));
  }
  const indexReal = assertLocalNonUncRealPath(indexPath, t('errors.coreExt.marketplace.index'));
  if (!isPathSameOrInside(indexReal, sourceReal)) {
    throw storageIsolationError(t('errors.coreExt.marketplace.indexOutsideRoot', { path: indexReal }));
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(indexReal, 'utf8'));
  } catch (err) {
    throw validationError(
      t('errors.coreExt.marketplace.indexParse'),
      err instanceof Error ? err.message : String(err),
    );
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError(t('errors.coreExt.marketplace.indexObject'));
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw validationError(t('errors.coreExt.marketplace.indexVersion', { version: String(obj.schemaVersion) }));
  }
  if (!Array.isArray(obj.packages)) {
    throw validationError(t('errors.coreExt.marketplace.indexPackages'));
  }
  if (obj.revoked !== undefined && !Array.isArray(obj.revoked)) {
    throw validationError(t('errors.coreExt.marketplace.indexRevoked'));
  }

  const packages: LocalMarketIndexPackage[] = [];
  for (const item of obj.packages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    if (
      typeof p.id === 'string' &&
      p.id.trim() &&
      typeof p.version === 'string' &&
      p.version.trim() &&
      typeof p.file === 'string' &&
      p.file.trim()
    ) {
      packages.push({
        id: p.id.trim(),
        name: typeof p.name === 'string' ? p.name.trim() : undefined,
        version: p.version.trim(),
        kind: p.kind === 'capability' || p.kind === 'bundle' ? p.kind : undefined,
        description: typeof p.description === 'string' ? p.description.trim() : undefined,
        file: p.file.trim(),
        sha256: typeof p.sha256 === 'string' ? p.sha256.trim().toLowerCase() : undefined,
        signed: typeof p.signed === 'boolean' ? p.signed : undefined,
        signerKeyId: typeof p.signerKeyId === 'string' ? p.signerKeyId : null,
        permissions: Array.isArray(p.permissions)
          ? p.permissions.filter((x): x is string => typeof x === 'string')
          : undefined,
      });
    }
  }

  const revoked: PluginRevocationEntry[] = [];
  if (Array.isArray(obj.revoked)) {
    for (const r of obj.revoked) {
      if (typeof r !== 'object' || r === null || Array.isArray(r)) continue;
      const rec = r as Partial<PluginRevocationEntry>;
      const scope = rec.scope === 'plugin' ? 'plugin' : rec.scope === 'version' ? 'version' : undefined;
      if (typeof rec.sha256 === 'string' && rec.sha256.trim()) {
        revoked.push({
          ...(typeof rec.pluginId === 'string' && rec.pluginId.trim()
            ? { pluginId: rec.pluginId.trim() }
            : {}),
          sha256: rec.sha256.trim().toLowerCase(),
          ...(scope ? { scope } : {}),
          reason: typeof rec.reason === 'string' ? rec.reason : '市场源安全吊销',
          revokedAt: typeof rec.revokedAt === 'string' ? rec.revokedAt : '',
        });
      }
    }
  }

  return {
    sourceReal,
    doc: {
      schemaVersion: 1,
      ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim() } : {}),
      packages,
      revoked,
    },
  };
}

/**
 * 纯本地离线插件市场服务（协议前向兼容未来 HTTPS 源）。
 */
export class LocalMarketplaceService {
  private readonly pluginHost: PluginManager;
  private readonly signingStore: PluginSigningStore;
  private readonly pathPolicy: PathPolicyConfig | null;
  private readonly readState?: (key: string) => unknown;
  private readonly writeState?: (key: string, value: unknown) => void;
  private readonly clock: ClockPort;
  private memorySources: LocalMarketSource[] = [];
  private readonly overviewInspectCache = new Map<
    string,
    {
      size: number;
      mtimeMs: number;
      signersKey: string;
      revocationsKey: string;
      item: Omit<LocalMarketPackageItem, 'sourceId' | 'sourceName' | 'file' | 'packPath' | 'installedVersion' | 'updateAvailable'>;
    }
  >();

  constructor(options: LocalMarketplaceServiceOptions) {
    this.pluginHost = options.pluginHost;
    this.signingStore = options.signingStore;
    this.pathPolicy = options.pathPolicy ?? null;
    this.readState = options.readState;
    this.writeState = options.writeState;
    this.clock = options.clock ?? systemClock;
  }

  listSources(): LocalMarketSource[] {
    const raw = this.readState
      ? this.readState(PLUGIN_MARKET_SOURCES_STATE_KEY)
      : this.memorySources;
    if (!Array.isArray(raw)) return [];
    const out: LocalMarketSource[] = [];
    for (const item of raw) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const rec = item as Partial<LocalMarketSource>;
      if (
        typeof rec.id === 'string' &&
        rec.id.trim() &&
        typeof rec.dirPath === 'string' &&
        rec.dirPath.trim()
      ) {
        out.push({
          id: rec.id.trim(),
          name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : rec.dirPath,
          dirPath: rec.dirPath.trim(),
          addedAt: typeof rec.addedAt === 'string' ? rec.addedAt : '',
        });
      }
    }
    return out;
  }

  private saveSources(sources: LocalMarketSource[]): void {
    this.memorySources = [...sources];
    this.writeState?.(PLUGIN_MARKET_SOURCES_STATE_KEY, sources);
  }

  collectAllRevocations(): PluginRevocationEntry[] {
    const combined: PluginRevocationEntry[] = [
      ...this.pluginHost.listPersistedMarketRevocations(),
    ];
    for (const source of this.listSources()) {
      try {
        const { doc } = parseMarketIndex(source.dirPath);
        if (doc.revoked) {
          combined.push(...doc.revoked);
        }
      } catch {
        // 单个离线源损坏或不可读时不阻塞其余源，并保留已持久化的该源吊销记录（S15）
      }
    }
    const seen = new Set<string>();
    const out: PluginRevocationEntry[] = [];
    for (const item of combined) {
      const key = `${item.scope ?? 'version'}|${item.pluginId ?? ''}|${item.sha256}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  }

  private async syncHostWithRevocations(): Promise<void> {
    for (const source of this.listSources()) {
      try {
        const { doc } = parseMarketIndex(source.dirPath);
        await this.pluginHost.syncMarketplaceSourceRevocations(source.id, doc.revoked ?? []);
      } catch {
        // S15：源暂不可读时保留该源上次成功读取的持久化吊销记录，绝不清空覆盖
      }
    }
    this.pluginHost.finalizeLegacyMarketplaceRevocationsIfAllSynced(
      this.listSources().map((s) => s.id),
    );
    this.pluginHost.scanAndLoadSync();
  }

  async addSource(input: { dirPath: string; name?: string }): Promise<LocalMarketSource> {
    if (isUncPath(input.dirPath)) {
      throw storageIsolationError(t('errors.coreExt.marketplace.addUnc', { path: input.dirPath }));
    }
    const dangerous = detectDangerousPathSyntax(input.dirPath);
    if (dangerous) {
      throw validationError(t('errors.coreExt.marketplace.unsafeSource', { reason: dangerous }));
    }
    const canonical = resolveCanonicalPath(input.dirPath);
    const realDir = assertLocalNonUncRealPath(canonical, t('errors.coreExt.marketplace.root'));
    const cls = classifyProtectedPath(realDir, this.pathPolicy ?? undefined);
    if (cls.isProtected) {
      throw validationError(t('errors.coreExt.marketplace.protectedSource', { reason: cls.reason ?? realDir }));
    }
    if (!fs.existsSync(realDir) || !fs.statSync(realDir).isDirectory()) {
      throw validationError(t('errors.coreExt.marketplace.missingSource', { path: input.dirPath }));
    }

    const { doc: index } = parseMarketIndex(realDir);
    const sources = this.listSources();
    const comparePath = (p: string): string =>
      process.platform === 'win32' ? resolveCanonicalPath(p).toLowerCase() : resolveCanonicalPath(p);
    const normNew = comparePath(realDir);
    if (sources.some((s) => comparePath(s.dirPath) === normNew)) {
      throw validationError(t('errors.coreExt.marketplace.duplicateSource'));
    }

    const source: LocalMarketSource = {
      id: `mkt_${crypto.randomBytes(6).toString('hex')}`,
      name: input.name?.trim() || index.name || path.basename(realDir) || realDir,
      dirPath: realDir,
      addedAt: this.clock.nowIso(),
    };
    sources.push(source);
    this.saveSources(sources);
    await this.syncHostWithRevocations();
    return source;
  }

  async removeSource(sourceId: string): Promise<{ removed: boolean }> {
    const sources = this.listSources();
    const next = sources.filter((s) => s.id !== sourceId);
    if (next.length === sources.length) {
      return { removed: false };
    }
    this.saveSources(next);
    await this.pluginHost.removeMarketplaceSourceRevocations(sourceId);
    await this.syncHostWithRevocations();
    return { removed: true };
  }

  listOverview(): LocalMarketOverview {
    const sources = this.listSources();
    const items: LocalMarketPackageItem[] = [];
    const errors: LocalMarketOverview['errors'] = [];
    const installedById = new Map(
      this.pluginHost.list().map((p) => [p.manifest.id, p]),
    );
    const parsedBySourceId = new Map<
      string,
      { doc: LocalMarketIndexDocument; sourceReal: string }
    >();
    for (const source of sources) {
      try {
        const parsed = parseMarketIndex(source.dirPath);
        parsedBySourceId.set(source.id, parsed);
        void this.pluginHost.syncMarketplaceSourceRevocations(source.id, parsed.doc.revoked ?? []);
      } catch (err) {
        // S15：源读取失败时记录错误，但不清空该源已持久化的历史吊销记录
        errors.push({
          sourceId: source.id,
          sourceName: source.name,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.pluginHost.finalizeLegacyMarketplaceRevocationsIfAllSynced(
      sources.map((s) => s.id),
    );
    const extraRevocations = this.collectAllRevocations();

    const signersKey = this.signingStore
      .getTrustedSigners()
      .map((s) => s.keyId)
      .sort()
      .join(',');
    const revocationsKey = [...this.pluginHost.listRevocations(), ...extraRevocations]
      .map((r) => `${r.scope ?? 'version'}:${r.pluginId ?? ''}:${r.sha256}`)
      .sort()
      .join('|');

    for (const source of sources) {
      const parsed = parsedBySourceId.get(source.id);
      if (!parsed) continue;
      const index = parsed.doc;
      const sourceReal = parsed.sourceReal;

      for (const pkg of index.packages) {
        if (!isSafePluginRelativePath(pkg.file)) {
          errors.push({
            sourceId: source.id,
            sourceName: source.name,
            message: t('errors.coreExt.marketplace.packagePathUnsafe', { id: pkg.id, path: pkg.file }),
          });
          continue;
        }
        const candidatePack = path.resolve(sourceReal, pkg.file);
        if (!fs.existsSync(candidatePack)) {
          errors.push({
            sourceId: source.id,
            sourceName: source.name,
            message: t('errors.coreExt.marketplace.packageMissing', { path: pkg.file }),
          });
          continue;
        }
        let packReal: string;
        try {
          packReal = assertLocalNonUncRealPath(candidatePack, pkg.file);
        } catch (err) {
          errors.push({
            sourceId: source.id,
            sourceName: source.name,
            message: t('errors.coreExt.marketplace.packageRealPath', { path: pkg.file, detail: err instanceof Error ? err.message : String(err) }),
          });
          continue;
        }
        if (!isPathSameOrInside(packReal, sourceReal)) {
          errors.push({
            sourceId: source.id,
            sourceName: source.name,
            message: t('errors.coreExt.marketplace.packageOutsideSource', { path: pkg.file }),
          });
          continue;
        }

        try {
          const st = fs.statSync(packReal);
          if (!st.isFile()) {
            throw validationError(t('errors.coreExt.marketplace.packageNotFile', { path: pkg.file }));
          }
          if (st.size > MAX_PACK_FILE_BYTES) {
            throw validationError(t('errors.coreExt.marketplace.packageTooLarge', { bytes: st.size, limit: MAX_PACK_FILE_BYTES }));
          }

          const cached = this.overviewInspectCache.get(packReal);
          let meta: Omit<
            LocalMarketPackageItem,
            'sourceId' | 'sourceName' | 'file' | 'packPath' | 'installedVersion' | 'updateAvailable'
          >;

          if (
            cached &&
            cached.size === st.size &&
            cached.mtimeMs === st.mtimeMs &&
            cached.signersKey === signersKey &&
            cached.revocationsKey === revocationsKey
          ) {
            meta = cached.item;
          } else {
            // S17：市场冷刷新仅走有界元数据读取，绝不把全量解压快照常驻进 previewSnapshots
            const inspection = inspectJsllPackMetadata({
              packPath: packReal,
              pluginHost: this.pluginHost,
              signingStore: this.signingStore,
              extraRevocations,
            });
            if (pkg.sha256 && pkg.sha256 !== inspection.contentSha256) {
              throw validationError(t('errors.coreExt.marketplace.packageHashMismatch', { id: pkg.id }));
            }
            meta = {
              id: inspection.manifest.id,
              name: inspection.manifest.name,
              version: inspection.manifest.version,
              kind: inspection.manifest.kind,
              description: inspection.manifest.description,
              ...(inspection.manifest.icon ? { icon: inspection.manifest.icon } : {}),
              sha256: inspection.contentSha256,
              signed: inspection.signature.present && inspection.signature.valid,
              signerKeyId: inspection.signature.keyId,
              permissions: inspection.permissions,
              trustTier: inspection.trustTier,
              get trustReason() { return inspection.trustReason; },
              revoked: inspection.revoked,
              get revocationReason() { return inspection.revocationReason; },
            };
            this.overviewInspectCache.set(packReal, {
              size: st.size,
              mtimeMs: st.mtimeMs,
              signersKey,
              revocationsKey,
              item: meta,
            });
          }

          const installed = installedById.get(meta.id);
          const installedVersion = installed?.manifest.version ?? null;
          const updateAvailable = installedVersion
            ? compareSemver(meta.version, installedVersion) > 0
            : false;

          items.push({
            sourceId: source.id,
            sourceName: source.name,
            ...meta,
            file: pkg.file,
            packPath: packReal,
            installedVersion,
            updateAvailable,
          });
        } catch (err) {
          errors.push({
            sourceId: source.id,
            sourceName: source.name,
            message: t('errors.coreExt.marketplace.packageInspectionFailed', { id: pkg.id, path: pkg.file, detail: err instanceof Error ? err.message : String(err) }),
          });
        }
      }
    }

    return { sources, items, errors };
  }
}
