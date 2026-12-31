import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storageIsolationError, validationError } from '../errors.js';
import { isPathSameOrInside } from '../paths.js';
import {
  classifyProtectedPath,
  detectDangerousPathSyntax,
  type PathPolicyConfig,
} from '../security/path-guard.js';
import type { ZipParsedEntry, ZipWriteEntry } from '../zip-codec.js';
import { encodeZip, parseZip } from '../zip-codec.js';
import type { HookEngine } from '../hooks/hook-engine.js';
import type { McpClientManager } from '../mcp/client-manager.js';
import {
  isSafePluginRelativePath,
  summarizeProvides,
  validatePluginManifest,
  type JsllPackExportResult,
  type JsllPackInspection,
  type JsllPackInstallResult,
  type PluginManifest,
  type PluginRevocationEntry,
  type PluginSummary,
  type PluginTrustTier,
} from '../../shared/plugin.js';
import { resolvePluginAssetPath } from './bundle-bridge.js';
import {
  assertSafeVersionedPluginPaths,
  createPluginStaging,
  discardPluginStaging,
  ensureSafeVersionedPluginDirs,
  publishNewPluginVersion,
  withPluginLifecycleLock,
} from './plugin-lifecycle-lock.js';
import type { PluginManager } from './plugin-manager.js';
import { computePluginContentSha256, hasGitPathSegment } from './plugin-trust.js';
import { verifySignatureDocument, signContentSha256, type PluginSigningStore } from './pack-signing.js';

const SKIPPED_EXPORT_DIRS = new Set(['data', 'node_modules', '.git']);
const SKIPPED_HASH_DIRS = new Set<string>();

export const MAX_PACK_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PACK_ENTRIES = 2048;
export const MAX_PACK_SINGLE_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_PACK_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

const MAX_PREVIEW_SNAPSHOTS = 64;
export const MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES = 64 * 1024 * 1024;
const PREVIEW_TTL_MS = 15 * 60 * 1000;

const TEXT_REDACT_EXTENSIONS = new Set([
  '.json',
  '.md',
  '.txt',
  '.yml',
  '.yaml',
  '.mjs',
  '.js',
  '.ts',
]);

const SAFE_NON_TEXT_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.node',
  '.wasm',
  '.onnx',
]);

const REDACT_RULES: ReadonlyArray<{
  category: string;
  pattern: RegExp;
  replacement: string;
}> = [
  { category: 'secret-ref', pattern: /\$\{SECRET:[^}]+\}/g, replacement: '<REDACTED>' },
  { category: 'api-key', pattern: /sk-[A-Za-z0-9_-]{8,}/g, replacement: '<REDACTED>' },
  { category: 'github-token', pattern: /ghp_[A-Za-z0-9]{16,}/g, replacement: '<REDACTED>' },
  { category: 'aws-key', pattern: /AKIA[0-9A-Z]{16}/g, replacement: '<REDACTED>' },
  { category: 'bearer-token', pattern: /Bearer\s+[^\s"'`]+/g, replacement: '<REDACTED>' },
  { category: 'user-home-path', pattern: /C:\\+Users\\+[^\\/\s"'`]+/gi, replacement: '<USER_HOME>' },
  { category: 'user-home-path', pattern: /C:\/Users\/[^/\s"'`]+/gi, replacement: '<USER_HOME>' },
  { category: 'user-home-path', pattern: /\/Users\/[^/\s"'`]+/g, replacement: '<USER_HOME>' },
  { category: 'user-home-path', pattern: /\/home\/[^/\s"'`]+/g, replacement: '<USER_HOME>' },
];

function shouldStripExportFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  const base = path.posix.basename(norm).toLowerCase();
  if (norm.toLowerCase() === 'signature.json') return true;
  if (base === 'config.json') return true;
  if (base === '.env' || base.endsWith('.env') || base.startsWith('.env.')) return true;
  if (base.endsWith('.key') || base.endsWith('.pem')) return true;
  return false;
}

function shouldSkipHashRelPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  if (norm.toLowerCase() === 'signature.json') return true;
  const segments = norm.split('/').filter(Boolean);
  return segments.some((seg) => SKIPPED_HASH_DIRS.has(seg));
}

function redactTextContent(
  _relPath: string,
  rawText: string,
): { text: string; categories: string[] } {
  let next = rawText;
  const hitCategories = new Set<string>();
  for (const rule of REDACT_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(next)) {
      hitCategories.add(rule.category);
      rule.pattern.lastIndex = 0;
      next = next.replace(rule.pattern, rule.replacement);
    }
  }
  return {
    text: next,
    categories: [...hitCategories],
  };
}

/**
 * 与 `computePluginContentSha256(dir)` 完全对齐的内存条目哈希计算（v2 定长格式）：
 * 仅跳过根级 `signature.json`（不跳过 `.git/`），拒绝重复路径与大小写别名碰撞，
 * 以 `v2\n<count>\n` + `<pathByteLen>:<relPath>\0<dataByteLen>:<bytes>` 依次喂入 SHA-256。
 */
export function computePackEntriesSha256(
  entries: ReadonlyArray<{ relPath: string; data: Buffer }>,
): string {
  const seenLowerPaths = new Set<string>();
  const filtered: Array<{ relPath: string; data: Buffer }> = [];

  for (const e of entries) {
    const normRel = e.relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lowerKey = normRel.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw validationError(t('errors.coreExt.pack.duplicatePath', { path: normRel }));
    }
    seenLowerPaths.add(lowerKey);
    if (shouldSkipHashRelPath(normRel)) continue;
    filtered.push({ relPath: normRel, data: e.data });
  }

  filtered.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const hash = crypto.createHash('sha256');
  hash.update(`v2\n${filtered.length}\n`, 'utf8');
  for (const item of filtered) {
    const pathBuf = Buffer.from(item.relPath, 'utf8');
    hash.update(`${pathBuf.length}:`, 'utf8');
    hash.update(pathBuf);
    hash.update('\0', 'utf8');
    hash.update(`${item.data.length}:`, 'utf8');
    hash.update(item.data);
  }
  return hash.digest('hex');
}

function collectExportFiles(pluginDir: string): Array<{ relPath: string; fullPath: string }> {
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
  if (!fs.statSync(rootReal).isDirectory()) {
    throw validationError(t('errors.coreExt.pack.pluginNotDirectory', { path: pluginDir }));
  }

  const files: Array<{ relPath: string; fullPath: string }> = [];
  const visitedDirs = new Set<string>([
    process.platform === 'win32' ? rootReal.toLowerCase() : rootReal,
  ]);

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (!isSafePluginRelativePath(relPath)) {
        throw validationError(t('errors.coreExt.pack.invalidRelativePath', { path: relPath }));
      }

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
        const targetRel = path.relative(rootReal, targetReal).replace(/\\/g, '/');
        if (st.isDirectory()) {
          if (
            SKIPPED_EXPORT_DIRS.has(entry.name.toLowerCase()) ||
            targetRel.split('/').some((s) => SKIPPED_EXPORT_DIRS.has(s.toLowerCase()))
          ) {
            continue;
          }
          const key = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
          if (visitedDirs.has(key)) continue;
          visitedDirs.add(key);
          walk(fullPath, relPath);
        } else if (st.isFile()) {
          // S16：文件符号链接与目录统一按真实路径（大小写不敏感）排除 SKIPPED_EXPORT_DIRS 及敏感文件
          const hitsExcludedDir =
            relPath.split('/').some((s) => SKIPPED_EXPORT_DIRS.has(s.toLowerCase())) ||
            targetRel.split('/').some((s) => SKIPPED_EXPORT_DIRS.has(s.toLowerCase()));
          if (!hitsExcludedDir && !shouldStripExportFile(relPath) && !shouldStripExportFile(targetRel)) {
            files.push({ relPath, fullPath });
          }
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (SKIPPED_EXPORT_DIRS.has(entry.name.toLowerCase())) continue;
        const dirReal = fs.realpathSync.native(fullPath);
        const key = process.platform === 'win32' ? dirReal.toLowerCase() : dirReal;
        if (!visitedDirs.has(key)) {
          visitedDirs.add(key);
          walk(fullPath, relPath);
        }
        continue;
      }

      if (entry.isFile() && !shouldStripExportFile(relPath)) {
        files.push({ relPath, fullPath });
      }
    }
  };

  walk(absRoot, '');
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return files;
}

export interface ExportJsllPackInput {
  pluginDir: string;
  outputPath: string;
  sign?: boolean;
  signingStore?: PluginSigningStore | null;
  pathPolicy?: PathPolicyConfig | null;
}

function resolveCanonicalAllowingMissingTail(targetAbs: string): string {
  if (fs.existsSync(targetAbs)) {
    return fs.realpathSync.native(targetAbs);
  }
  const missingParts: string[] = [];
  let cursor = targetAbs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return targetAbs;
    }
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync.native(cursor), ...missingParts);
}

function assertNoSymlinkInExportPath(absOut: string): void {
  const parsed = path.parse(absOut);
  const rel = absOut.slice(parsed.root.length);
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = parsed.root;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        break;
      }
      throw err;
    }
    const isLast = i === segments.length - 1;
    if (st.isSymbolicLink()) {
      const isPosixSystemAlias =
        process.platform !== 'win32' && !isLast && (cursor === '/tmp' || cursor === '/var');
      if (!isPosixSystemAlias) {
        throw storageIsolationError(
          isLast
            ? t('errors.coreExt.pack.exportSymlink', { path: absOut })
            : t('errors.coreExt.pack.exportParentSymlink', { path: cursor }),
        );
      }
    }
    if (isLast && !st.isFile()) {
      throw validationError(t('errors.coreExt.pack.exportNotOrdinaryFile', { path: absOut }));
    }
    if (!isLast && !st.isDirectory() && !st.isSymbolicLink()) {
      throw validationError(t('errors.coreExt.pack.exportParentInvalid', { path: cursor }));
    }
  }
}

function getProtectedExportRoots(policy?: PathPolicyConfig | null): string[] {
  const roots: string[] = [];
  if (policy?.storageDir?.trim()) {
    roots.push(policy.storageDir);
  }
  const home = os.homedir();
  if (home) {
    roots.push(path.join(home, '.config'));
  }
  if (process.platform === 'win32') {
    const candidates = [
      process.env.SystemRoot,
      process.env.WINDIR,
      'C:\\Windows',
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramW6432,
      process.env.ProgramData,
      process.env.APPDATA,
      home ? path.join(home, 'AppData', 'Roaming') : undefined,
    ];
    for (const c of candidates) {
      if (c?.trim()) roots.push(c);
    }
  } else {
    roots.push(
      '/etc',
      '/usr',
      '/bin',
      '/sbin',
      '/lib',
      '/lib64',
      '/boot',
      '/dev',
      '/proc',
      '/sys',
      '/System',
      '/Library',
    );
  }
  return roots;
}

/**
 * 校验 `.jsllpack` 导出目标路径：拒绝空路径/空字节/UNC/危险语法、非 `.jsllpack` 扩展名、
 * 符号链接或目录联接分量，以及受保护的系统/程序/配置/凭证/应用数据目录。
 */
export function validateJsllPackExportOutputPath(
  rawOutputPath: string,
  policy?: PathPolicyConfig | null,
): string {
  if (typeof rawOutputPath !== 'string' || rawOutputPath.length === 0 || rawOutputPath.includes('\0')) {
    throw validationError(t('errors.coreExt.pack.exportEmptyPath'));
  }
  if (rawOutputPath.startsWith('\\\\') || rawOutputPath.startsWith('//')) {
    throw validationError(t('errors.coreExt.pack.exportUnc', { path: rawOutputPath }));
  }
  const syntaxIssue = detectDangerousPathSyntax(rawOutputPath);
  if (syntaxIssue) {
    throw validationError(t('errors.coreExt.pack.exportPathSyntax', { detail: syntaxIssue, path: rawOutputPath }));
  }
  if (!path.isAbsolute(rawOutputPath) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(rawOutputPath))) {
    throw validationError(t('errors.coreExt.pack.exportAbsolutePath'));
  }

  const absOut = path.resolve(rawOutputPath);
  if (absOut.startsWith('\\\\') || absOut.startsWith('//')) {
    throw validationError(t('errors.coreExt.pack.exportUnc', { path: rawOutputPath }));
  }

  const baseName = path.basename(absOut);
  if (path.extname(baseName).toLowerCase() !== '.jsllpack' || baseName.length <= '.jsllpack'.length) {
    throw validationError(t('errors.coreExt.pack.exportExtension', { path: rawOutputPath }));
  }

  assertNoSymlinkInExportPath(absOut);
  const canonicalOut = resolveCanonicalAllowingMissingTail(absOut);

  const protectedCls = classifyProtectedPath(canonicalOut, policy ?? undefined);
  if (protectedCls.isProtected) {
    throw storageIsolationError(
      t('errors.coreExt.pack.exportProtected', { reason: protectedCls.reason ?? t('errors.coreExt.pack.protectedPath'), path: canonicalOut }),
    );
  }

  for (const root of getProtectedExportRoots(policy)) {
    let canonicalRoot: string;
    try {
      canonicalRoot = resolveCanonicalAllowingMissingTail(path.resolve(root));
    } catch {
      canonicalRoot = path.resolve(root);
    }
    if (isPathSameOrInside(canonicalOut, canonicalRoot)) {
      throw storageIsolationError(
        t('errors.coreExt.pack.exportProtectedSystem', { path: canonicalOut }),
      );
    }
  }

  return canonicalOut;
}

export async function exportJsllPack(input: ExportJsllPackInput): Promise<JsllPackExportResult> {
  const validatedOut = validateJsllPackExportOutputPath(input.outputPath, input.pathPolicy);
  const manifestPath = path.join(input.pluginDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw validationError(t('errors.coreExt.pack.manifestMissing'));
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw validationError(
      t('errors.coreExt.pack.manifestParseFailed'),
      err instanceof Error ? err.message : String(err),
    );
  }
  const manifestVerdict = validatePluginManifest(rawManifest);
  if (!manifestVerdict.ok) {
    throw validationError(t('errors.coreExt.pack.invalidManifest', { reason: manifestVerdict.reason }));
  }

  const collected = collectExportFiles(input.pluginDir);
  if (collected.length > MAX_PACK_ENTRIES) {
    throw validationError(t('errors.coreExt.pack.exportTooManyFiles', { count: collected.length, limit: MAX_PACK_ENTRIES }));
  }

  const redactedItems: string[] = [];
  const packFiles: Array<{ relPath: string; data: Buffer }> = [];
  let totalExportBytes = 0;

  // P1-02: 从已校验的 PluginManifest 重建纯净 manifest.json，剥除 secret defaultValue 与敏感字符串
  const sanitizedManifest = JSON.parse(JSON.stringify(manifestVerdict.manifest)) as PluginManifest;
  if (Array.isArray(sanitizedManifest.configSchema)) {
    sanitizedManifest.configSchema = sanitizedManifest.configSchema.map((field) => {
      if (field.type === 'secret') {
        const cleanSecret = { ...field } as Record<string, unknown>;
        delete cleanSecret.defaultValue;
        return cleanSecret as unknown as typeof field;
      }
      return field;
    });
  }
  const rebuiltManifestRaw = `${JSON.stringify(sanitizedManifest, null, 2)}\n`;
  const redactedManifest = redactTextContent('manifest.json', rebuiltManifestRaw);
  if (redactedManifest.categories.length > 0) {
    redactedItems.push(`manifest.json (${redactedManifest.categories.join(', ')})`);
  }
  const manifestData = Buffer.from(redactedManifest.text, 'utf8');
  totalExportBytes += manifestData.length;
  packFiles.push({ relPath: 'manifest.json', data: manifestData });

  for (const item of collected) {
    if (item.relPath.toLowerCase() === 'manifest.json') {
      continue;
    }
    const st = fs.statSync(item.fullPath);
    if (st.size > MAX_PACK_SINGLE_FILE_BYTES) {
      throw validationError(t('errors.coreExt.pack.exportFileTooLarge', { path: item.relPath, bytes: st.size }));
    }
    totalExportBytes += st.size;
    if (totalExportBytes > MAX_PACK_TOTAL_UNCOMPRESSED_BYTES) {
      throw validationError(t('errors.coreExt.pack.exportUncompressedLimit', { limit: MAX_PACK_TOTAL_UNCOMPRESSED_BYTES }));
    }

    const rawBuf = fs.readFileSync(item.fullPath);
    const ext = path.posix.extname(item.relPath).toLowerCase();
    if (TEXT_REDACT_EXTENSIONS.has(ext)) {
      const rawText = rawBuf.toString('utf8');
      const redacted = redactTextContent(item.relPath, rawText);
      if (redacted.categories.length > 0) {
        redactedItems.push(`${item.relPath} (${redacted.categories.join(', ')})`);
      }
      packFiles.push({ relPath: item.relPath, data: Buffer.from(redacted.text, 'utf8') });
    } else {
      if (!SAFE_NON_TEXT_EXTENSIONS.has(ext)) {
        redactedItems.push(t('errors.coreExt.pack.exportUnscanned', { path: item.relPath }));
      }
      packFiles.push({ relPath: item.relPath, data: rawBuf });
    }
  }

  const contentSha256 = computePackEntriesSha256(packFiles);
  const zipEntries: ZipWriteEntry[] = packFiles.map((f) => ({
    name: f.relPath,
    data: f.data,
  }));

  let signed = false;
  let signerKeyId: string | null = null;
  if (input.sign) {
    if (!input.signingStore) {
      throw validationError(t('errors.coreExt.pack.signerUnavailable'));
    }
    const keys = await input.signingStore.getLocalSigningKeys();
    if (!keys) {
      throw validationError(t('errors.coreExt.pack.signingKeyRequired'));
    }
    const sigDoc = signContentSha256(contentSha256, keys.privateKeyPem, keys.publicKeyPem);
    zipEntries.push({
      name: 'signature.json',
      data: Buffer.from(`${JSON.stringify(sigDoc, null, 2)}\n`, 'utf8'),
    });
    signed = true;
    signerKeyId = keys.keyId;
  }

  const zipBuf = encodeZip(zipEntries, { deterministic: true });
  if (zipBuf.length > MAX_PACK_FILE_BYTES) {
    throw validationError(t('errors.coreExt.pack.exportCompressedLimit', { bytes: zipBuf.length, limit: MAX_PACK_FILE_BYTES }));
  }
  const absOut = validatedOut;
  assertNoSymlinkInExportPath(absOut);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  assertNoSymlinkInExportPath(absOut);
  const tmpOut = path.join(path.dirname(absOut), `.jsllpack-${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(tmpOut, 'wx');
  try {
    try {
      fs.writeFileSync(fd, zipBuf);
    } finally {
      fs.closeSync(fd);
    }
    if (validateJsllPackExportOutputPath(absOut, input.pathPolicy) !== absOut) {
      throw storageIsolationError(t('errors.coreExt.pack.exportTargetChanged'));
    }
    fs.renameSync(tmpOut, absOut);
  } catch (err) {
    try {
      fs.unlinkSync(tmpOut);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }

  return {
    outputPath: absOut,
    sha256: contentSha256,
    signed,
    signerKeyId,
    fileCount: packFiles.length,
    redactedItems,
  };
}

type ParsedSignatureEntry =
  | { present: false }
  | { present: true; ok: true; rawSig: unknown }
  | { present: true; ok: false; error: string };

interface ParsedJsllPackMetadata {
  manifest: PluginManifest;
  contentSha256: string;
  entryCount: number;
  totalBytes: number;
  signature: ParsedSignatureEntry;
}

interface ParsedJsllPack {
  manifest: PluginManifest;
  fileEntries: Array<{ relPath: string; data: Buffer }>;
  contentSha256: string;
  signatureEntry: Buffer | null;
  totalBytes: number;
}

interface CollectedZipEntry {
  relPath: string;
  entry: ZipParsedEntry;
  skipHash: boolean;
}

interface CollectedZipPack {
  sortedFiles: CollectedZipEntry[];
  hashEntryCount: number;
  nonSignatureFileCount: number;
  relPathSet: Set<string>;
}

function collectZipPackEntries(packPath: string): CollectedZipPack {
  const absPack = path.resolve(packPath);
  if (!fs.existsSync(absPack)) {
    throw validationError(t('errors.coreExt.pack.fileMissing', { path: packPath }));
  }
  const st = fs.statSync(absPack);
  if (!st.isFile()) {
    throw validationError(t('errors.coreExt.pack.notOrdinaryFile', { path: packPath }));
  }
  if (st.size > MAX_PACK_FILE_BYTES) {
    throw validationError(
      t('errors.coreExt.pack.fileSizeLimit', { bytes: st.size, limit: MAX_PACK_FILE_BYTES, path: packPath }),
    );
  }
  const buf = fs.readFileSync(absPack);
  const parsed = parseZip(buf, {
    maxEntries: MAX_PACK_ENTRIES,
    maxSingleFileBytes: MAX_PACK_SINGLE_FILE_BYTES,
    maxTotalUncompressedBytes: MAX_PACK_TOTAL_UNCOMPRESSED_BYTES,
  });

  const sortedFiles: CollectedZipEntry[] = [];
  const seenLowerPaths = new Set<string>();
  const relPathSet = new Set<string>();
  let hasManifest = false;
  let hashEntryCount = 0;
  let nonSignatureFileCount = 0;

  for (const entry of parsed) {
    if (entry.isDirectory) {
      const dirRel = entry.name.replace(/\/+$/, '');
      if (dirRel && !isSafePluginRelativePath(dirRel)) {
        throw validationError(t('errors.coreExt.pack.invalidDirectoryEntry', { path: entry.name }));
      }
      continue;
    }
    if (!isSafePluginRelativePath(entry.name)) {
      throw validationError(t('errors.coreExt.pack.invalidFileEntry', { path: entry.name }));
    }
    const relPath = entry.name.replace(/\\/g, '/').replace(/^\.\//, '');
    if (hasGitPathSegment(relPath)) {
      throw validationError(t('errors.coreExt.pack.gitEntry', { path: relPath }));
    }
    const lowerKey = relPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw validationError(t('errors.coreExt.pack.duplicatePath', { path: relPath }));
    }
    seenLowerPaths.add(lowerKey);
    relPathSet.add(relPath);

    if (relPath === 'manifest.json') {
      hasManifest = true;
    }
    if (relPath !== 'signature.json') {
      nonSignatureFileCount += 1;
    }
    const skipHash = shouldSkipHashRelPath(relPath);
    if (!skipHash) {
      hashEntryCount += 1;
    }
    sortedFiles.push({ relPath, entry, skipHash });
  }

  if (!hasManifest) {
    throw validationError(t('errors.coreExt.pack.rootManifestMissing'));
  }

  sortedFiles.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return {
    sortedFiles,
    hashEntryCount,
    nonSignatureFileCount,
    relPathSet,
  };
}

function parseManifestBuffer(manifestBuf: Buffer): PluginManifest {
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch (err) {
    throw validationError(
      t('errors.coreExt.pack.packageManifestParseFailed'),
      err instanceof Error ? err.message : String(err),
    );
  }
  const verdict = validatePluginManifest(rawManifest);
  if (!verdict.ok) {
    throw validationError(t('errors.coreExt.pack.packageManifestInvalid', { reason: verdict.reason }));
  }
  return verdict.manifest;
}

function parseSignatureBuffer(signatureBuf: Buffer | null): ParsedSignatureEntry {
  if (!signatureBuf) {
    return { present: false };
  }
  try {
    const rawSig = JSON.parse(signatureBuf.toString('utf8')) as unknown;
    return { present: true, ok: true, rawSig };
  } catch (err) {
    return {
      present: true,
      ok: false,
      get error() { return t('errors.coreExt.pack.signatureParseFailed', { detail: err instanceof Error ? err.message : String(err) }); },
    };
  }
}

function validateCapabilityEntryPresent(manifest: PluginManifest, relPathSet: Set<string>): void {
  if (manifest.kind === 'capability' && manifest.entry) {
    const normalizedEntry = manifest.entry.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPathSet.has(normalizedEntry)) {
      throw validationError(t('errors.coreExt.pack.entryMissing', { path: manifest.entry }));
    }
  }
}

/**
 * S17：市场冷刷新专用的流式元数据读取。
 * 逐条目解压并立即喂入 SHA-256 随后丢弃条目 Buffer，仅保留 `manifest.json` 与 `signature.json` 解析结果，
 * 绝不在内存中同时持有整包全部解压 `Buffer` 数组。
 */
function readJsllPackMetadataOnly(packPath: string): ParsedJsllPackMetadata {
  const collected = collectZipPackEntries(packPath);
  const hash = crypto.createHash('sha256');
  hash.update(`v2\n${collected.hashEntryCount}\n`, 'utf8');

  let manifest: PluginManifest | null = null;
  let signature: ParsedSignatureEntry = { present: false };
  let totalBytes = 0;

  for (const item of collected.sortedFiles) {
    const data = item.entry.extractBytes();
    totalBytes += data.length;
    if (totalBytes > MAX_PACK_TOTAL_UNCOMPRESSED_BYTES) {
      throw validationError(
        t('errors.coreExt.pack.decompressedLimit', { limit: MAX_PACK_TOTAL_UNCOMPRESSED_BYTES }),
      );
    }

    if (item.relPath === 'manifest.json') {
      manifest = parseManifestBuffer(data);
    } else if (item.relPath === 'signature.json') {
      signature = parseSignatureBuffer(data);
    }

    if (!item.skipHash) {
      const pathBuf = Buffer.from(item.relPath, 'utf8');
      hash.update(`${pathBuf.length}:`, 'utf8');
      hash.update(pathBuf);
      hash.update('\0', 'utf8');
      hash.update(`${data.length}:`, 'utf8');
      hash.update(data);
    }
  }

  if (!manifest) {
    throw validationError(t('errors.coreExt.pack.rootManifestMissing'));
  }
  validateCapabilityEntryPresent(manifest, collected.relPathSet);

  return {
    manifest,
    contentSha256: hash.digest('hex'),
    entryCount: collected.nonSignatureFileCount,
    totalBytes,
    signature,
  };
}

function readAndParseJsllPack(packPath: string): ParsedJsllPack {
  const collected = collectZipPackEntries(packPath);
  const fileEntries: Array<{ relPath: string; data: Buffer }> = [];
  let manifestBuf: Buffer | null = null;
  let signatureBuf: Buffer | null = null;
  let totalBytes = 0;

  for (const item of collected.sortedFiles) {
    const data = item.entry.extractBytes();
    totalBytes += data.length;
    if (totalBytes > MAX_PACK_TOTAL_UNCOMPRESSED_BYTES) {
      throw validationError(t('errors.coreExt.pack.decompressedLimit', { limit: MAX_PACK_TOTAL_UNCOMPRESSED_BYTES }));
    }

    if (item.relPath === 'manifest.json') {
      manifestBuf = data;
    } else if (item.relPath === 'signature.json') {
      signatureBuf = data;
    }
    fileEntries.push({ relPath: item.relPath, data });
  }

  if (!manifestBuf) {
    throw validationError(t('errors.coreExt.pack.rootManifestMissing'));
  }
  const manifest = parseManifestBuffer(manifestBuf);
  validateCapabilityEntryPresent(manifest, collected.relPathSet);

  const contentSha256 = computePackEntriesSha256(fileEntries);
  return {
    manifest,
    fileEntries,
    contentSha256,
    signatureEntry: signatureBuf,
    totalBytes,
  };
}

function findMatchingRevocation(
  pluginId: string,
  contentSha256: string,
  revocations: readonly PluginRevocationEntry[],
): PluginRevocationEntry | null {
  const normSha = contentSha256.trim().toLowerCase();
  for (const r of revocations) {
    const scope = r.scope ?? (r.pluginId && (!r.sha256 || r.sha256 === '*') ? 'plugin' : 'version');
    if (scope === 'plugin') {
      if (r.pluginId && r.pluginId === pluginId) {
        return r;
      }
      continue;
    }
    if (r.sha256.trim().toLowerCase() === normSha) {
      if (!r.pluginId || r.pluginId === pluginId) {
        return r;
      }
    }
  }
  return null;
}

interface PreviewSnapshot {
  token: string;
  createdAtMs: number;
  packPath: string;
  parsed: ParsedJsllPack;
  inspection: JsllPackInspection;
  approxBytes: number;
}

const previewSnapshots = new Map<string, PreviewSnapshot>();
let inFlightPreviewSnapshotBytes = 0;

function getPreviewSnapshotPoolBytes(): number {
  let total = 0;
  for (const snap of previewSnapshots.values()) {
    total += snap.approxBytes;
  }
  return total;
}

function getTrackedPreviewTotalBytes(): number {
  return getPreviewSnapshotPoolBytes() + inFlightPreviewSnapshotBytes;
}

function prunePreviewSnapshots(nowMs: number, incomingBytes = 0): void {
  for (const [token, snap] of previewSnapshots.entries()) {
    if (nowMs - snap.createdAtMs > PREVIEW_TTL_MS) {
      previewSnapshots.delete(token);
    }
  }
  while (
    previewSnapshots.size >= MAX_PREVIEW_SNAPSHOTS ||
    (previewSnapshots.size > 0 &&
      getTrackedPreviewTotalBytes() + incomingBytes > MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES)
  ) {
    const oldestKey = previewSnapshots.keys().next().value;
    if (oldestKey === undefined) break;
    previewSnapshots.delete(oldestKey);
  }
}

export function clearPreviewSnapshotsForTest(): void {
  previewSnapshots.clear();
  inFlightPreviewSnapshotBytes = 0;
}

export function getPreviewSnapshotStatsForTest(): {
  count: number;
  totalBytes: number;
  pooledBytes: number;
  inFlightBytes: number;
} {
  const pooledBytes = getPreviewSnapshotPoolBytes();
  return {
    count: previewSnapshots.size,
    totalBytes: pooledBytes + inFlightPreviewSnapshotBytes,
    pooledBytes,
    inFlightBytes: inFlightPreviewSnapshotBytes,
  };
}

function buildInspectionFromMetadata(
  packPath: string,
  meta: ParsedJsllPackMetadata,
  pluginHost: PluginManager,
  signingStore: PluginSigningStore,
  extraRevocations?: readonly PluginRevocationEntry[],
): Omit<JsllPackInspection, 'previewToken'> {
  const { manifest, contentSha256, entryCount, totalBytes, signature: sigEntry } = meta;

  const allRevocations = [
    ...pluginHost.listRevocations(),
    ...(extraRevocations ?? []),
  ];
  const revocation = findMatchingRevocation(manifest.id, contentSha256, allRevocations);

  let signature: JsllPackInspection['signature'];
  if (!sigEntry.present) {
    signature = {
      present: false,
      valid: false,
      trustedSigner: false,
      keyId: null,
      publicKeyPem: null,
      error: null,
    };
  } else if (!sigEntry.ok) {
    signature = {
      present: true,
      valid: false,
      trustedSigner: false,
      keyId: null,
      publicKeyPem: null,
      get error() { return sigEntry.error; },
    };
  } else {
    try {
      const verified = verifySignatureDocument(
        sigEntry.rawSig,
        contentSha256,
        signingStore.getTrustedSigners(),
      );
      signature = {
        present: true,
        valid: verified.valid,
        trustedSigner: verified.trustedSigner,
        keyId: verified.keyId,
        publicKeyPem: verified.publicKeyPem,
        get error() { return verified.error; },
      };
    } catch (err) {
      signature = {
        present: true,
        valid: false,
        trustedSigner: false,
        keyId: null,
        publicKeyPem: null,
        get error() { return t('errors.coreExt.pack.signatureParseFailed', { detail: err instanceof Error ? err.message : String(err) }); },
      };
    }
  }

  let trustTier: PluginTrustTier;
  let trustReason: () => string;
  if (revocation) {
    trustTier = 'red';
    trustReason = () => t('errors.coreExt.pack.revokedList', { reason: revocation.reason || t('errors.coreExt.plugin.revokedShort') });
  } else if (signature.present && !signature.valid) {
    trustTier = 'red';
    trustReason = () => signature.error || t('errors.coreExt.pack.invalidSignature');
  } else if (signature.present && signature.valid && signature.trustedSigner) {
    trustTier = 'green';
    trustReason = () => t('errors.coreExt.pack.trustedSignature', { keyId: signature.keyId ?? '' });
  } else if (signature.present && signature.valid) {
    trustTier = 'yellow';
    trustReason = () => t('errors.coreExt.pack.untrustedSignature', { keyId: signature.keyId ?? '' });
  } else {
    trustTier = 'yellow';
    trustReason = () => t('errors.coreExt.pack.unsigned');
  }

  const installed = pluginHost.list().find((p) => p.manifest.id === manifest.id);

  return {
    packPath: path.resolve(packPath),
    manifest,
    contentSha256,
    entryCount,
    totalBytes,
    signature,
    trustTier,
    get trustReason() { return trustReason(); },
    revoked: Boolean(revocation),
    get revocationReason() { return revocation ? revocation.reason || t('errors.coreExt.plugin.revoked') : null; },
    permissions: manifest.permissions ?? [],
    providesSummary: summarizeProvides(manifest.provides),
    hasHooksOrMcp: Boolean(manifest.provides?.hooksFile || manifest.provides?.mcpFile),
    alreadyInstalled: Boolean(installed),
    installedVersion: installed?.manifest.version ?? null,
  };
}

function buildInspectionFromParsed(
  packPath: string,
  parsed: ParsedJsllPack,
  pluginHost: PluginManager,
  signingStore: PluginSigningStore,
  extraRevocations?: readonly PluginRevocationEntry[],
): Omit<JsllPackInspection, 'previewToken'> {
  return buildInspectionFromMetadata(
    packPath,
    {
      manifest: parsed.manifest,
      contentSha256: parsed.contentSha256,
      entryCount: parsed.fileEntries.filter((f) => f.relPath !== 'signature.json').length,
      totalBytes: parsed.totalBytes,
      signature: parseSignatureBuffer(parsed.signatureEntry),
    },
    pluginHost,
    signingStore,
    extraRevocations,
  );
}

export interface InspectJsllPackInput {
  packPath: string;
  pluginHost: PluginManager;
  signingStore: PluginSigningStore;
  extraRevocations?: readonly PluginRevocationEntry[];
}

/**
 * 市场冷刷新专用的有界元数据检查（S17）：逐条目流式计算 SHA-256 并立即丢弃条目字节，
 * 仅保留 `manifest.json`/`signature.json` 解析结果，不向 `previewSnapshots` 写入任何解压字节。
 */
export function inspectJsllPackMetadata(
  input: InspectJsllPackInput,
): Omit<JsllPackInspection, 'previewToken'> {
  const meta = readJsllPackMetadataOnly(input.packPath);
  return buildInspectionFromMetadata(
    input.packPath,
    meta,
    input.pluginHost,
    input.signingStore,
    input.extraRevocations,
  );
}

export function inspectJsllPack(input: InspectJsllPackInput): JsllPackInspection {
  const parsed = readAndParseJsllPack(input.packPath);
  const baseInspection = buildInspectionFromParsed(
    input.packPath,
    parsed,
    input.pluginHost,
    input.signingStore,
    input.extraRevocations,
  );

  const approxBytes = parsed.totalBytes + (parsed.signatureEntry?.length ?? 0);
  if (approxBytes > MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES) {
    throw validationError(
      t('errors.coreExt.pack.previewTooLarge', { bytes: approxBytes, limit: MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES }),
    );
  }

  const nowMs = Date.now();
  prunePreviewSnapshots(nowMs, approxBytes);
  if (getTrackedPreviewTotalBytes() + approxBytes > MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES) {
    throw validationError(
      t('errors.coreExt.pack.previewBudget', { bytes: getTrackedPreviewTotalBytes() + approxBytes, limit: MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES }),
    );
  }
  const previewToken = crypto.randomBytes(24).toString('hex');
  const inspection: JsllPackInspection = {
    ...baseInspection,
    previewToken,
  };
  previewSnapshots.set(previewToken, {
    token: previewToken,
    createdAtMs: nowMs,
    packPath: baseInspection.packPath,
    parsed,
    inspection,
    approxBytes,
  });
  return inspection;
}

export interface InstallJsllPackInput {
  packPath?: string;
  previewToken: string;
  pluginHost: PluginManager;
  signingStore: PluginSigningStore;
  hookEngine?: HookEngine | null;
  mcpManager?: McpClientManager | null;
  trustCapability?: boolean;
  trustBundleHooksMcp?: boolean;
  enableAfterInstall?: boolean;
  extraRevocations?: readonly PluginRevocationEntry[];
}

export async function installJsllPack(
  input: InstallJsllPackInput,
): Promise<JsllPackInstallResult> {
  // S01（P0-01）：宿主强制一次性消费预览凭据并使用绑定快照，彻底禁止仅凭 packPath 重读磁盘绕过
  const token = typeof input.previewToken === 'string' ? input.previewToken.trim() : '';
  if (!token) {
    throw validationError(t('errors.coreExt.pack.previewRequired'));
  }
  const snap = previewSnapshots.get(token);
  if (!snap || Date.now() - snap.createdAtMs > PREVIEW_TTL_MS) {
    previewSnapshots.delete(token);
    throw validationError(t('errors.coreExt.pack.previewExpired'));
  }
  previewSnapshots.delete(token);
  // S17：快照取出后在排队与安装期间继续计入在途预算，直至 finally 才释放
  inFlightPreviewSnapshotBytes += snap.approxBytes;

  try {
    if (input.packPath && input.packPath.trim() && path.resolve(input.packPath) !== snap.packPath) {
      throw validationError(t('errors.coreExt.pack.previewPathMismatch'));
    }
    const parsed = snap.parsed;
    // 基于预览快照重新核对最新吊销状态，绝不重读磁盘文件
    const freshBase = buildInspectionFromParsed(
      snap.packPath,
      parsed,
      input.pluginHost,
      input.signingStore,
      input.extraRevocations,
    );
    const inspection: JsllPackInspection = { ...freshBase, previewToken: token };

    if (inspection.trustTier === 'red') {
      throw validationError(t('errors.coreExt.pack.blockedInstall', { id: inspection.manifest.id, reason: inspection.trustReason }));
    }

    const { manifest } = inspection;

    const globalPluginsDir = input.pluginHost.getPluginsDir();
    if (!globalPluginsDir) {
      throw validationError(t('errors.coreExt.pack.installDirectoryMissing'));
    }

    return await withPluginLifecycleLock(globalPluginsDir, manifest.id, async () => {
    const existing = input.pluginHost.list().find((p) => p.manifest.id === manifest.id);
    if (existing?.scope === 'builtin') {
      throw validationError(t('errors.coreExt.pack.builtInProtected', { id: manifest.id }));
    }

    const versionDirName = `${manifest.version}-${inspection.contentSha256.slice(0, 12)}`;
    // S11：写入、切换、清理前一律验证 `.versions` 与目标版本目录的真实边界
    const safePaths = ensureSafeVersionedPluginDirs(globalPluginsDir, manifest.id, versionDirName);
    const { globalRootReal, pluginBaseDir, versionsRoot, activeMarkerPath } = safePaths;
    const versionDir = safePaths.versionDir!;

    const rand = crypto.randomBytes(4).toString('hex');
    const stagingDir = path.join(globalRootReal, `.staging-${manifest.id}-${rand}`);

    // 记录回滚所需旧状态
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
    const versionAlreadyExists = fs.existsSync(versionDir);
    const existingVersionBackup = versionAlreadyExists
      ? path.join(versionsRoot, `.backup-${versionDirName}-${rand}`)
      : null;

    let staging: ReturnType<typeof createPluginStaging> | undefined;
    try {
      staging = createPluginStaging(stagingDir);
      for (const file of parsed.fileEntries) {
        if (shouldSkipHashRelPath(file.relPath)) {
          continue;
        }
        const destFile = path.resolve(stagingDir, file.relPath);
        if (!isPathSameOrInside(destFile, stagingDir)) {
          throw validationError(t('errors.coreExt.pack.installPathEscape', { path: file.relPath }));
        }
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.writeFileSync(destFile, file.data);
      }

      const installedSha = computePluginContentSha256(stagingDir);
      if (installedSha !== inspection.contentSha256) {
        throw validationError(t('errors.coreExt.pack.installHashMismatch'));
      }

      assertSafeVersionedPluginPaths(globalRootReal, manifest.id, versionDirName);
      if (existingVersionBackup) {
        fs.renameSync(versionDir, existingVersionBackup);
        fs.renameSync(stagingDir, versionDir);
      } else {
        const retry = publishNewPluginVersion({
          staging, globalRootReal, pluginId: manifest.id, versionDirName, versionDir, contentSha256: installedSha,
          activeMarkerBefore: prevActiveMarkerRaw, previous: existing,
          readCurrent: () => input.pluginHost.list().find((plugin) => plugin.manifest.id === manifest.id),
          revalidate: () => {
            const fresh = buildInspectionFromParsed(snap.packPath, parsed, input.pluginHost, input.signingStore, input.extraRevocations);
            if (fresh.trustTier !== inspection.trustTier) {
              throw validationError(t('errors.coreExt.pack.installTrustChanged'));
            }
          },
        });
        if (retry) await retry;
      }
    } catch (err) {
      discardPluginStaging(staging, globalRootReal);
      if (existingVersionBackup && fs.existsSync(existingVersionBackup) && !fs.existsSync(versionDir)) {
        fs.renameSync(existingVersionBackup, versionDir);
      }
      throw err;
    }

    let trustMutationAttempted = false;
    const rollbackNewVersion = async (): Promise<void> => {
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
        assertSafeVersionedPluginPaths(globalRootReal, manifest.id, versionDirName);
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
          manifest.kind === 'capability' || existing?.manifest.kind === 'capability';
        if (isCapability) {
          if (prevWasTrusted && prevSha256) {
            input.pluginHost.scanAndLoadSync();
            await input.pluginHost.setTrust(manifest.id, prevSha256, true);
          } else if (trustMutationAttempted) {
            await input.pluginHost.setTrust(manifest.id, inspection.contentSha256, false);
          }
        }
        input.pluginHost.scanAndLoadSync();
        if (isCapability) {
          const postTrustSummary = input.pluginHost
            .list()
            .find((item) => item.manifest.id === manifest.id);
          if (prevWasTrusted && prevSha256) {
            if (
              !postTrustSummary ||
              postTrustSummary.trustState !== 'trusted' ||
              postTrustSummary.contentSha256 !== prevSha256
            ) {
              throw new Error(t('errors.coreExt.plugin.rollbackTrust', { id: manifest.id }));
            }
          } else if (
            trustMutationAttempted &&
            postTrustSummary &&
            postTrustSummary.trustState === 'trusted'
          ) {
            throw new Error(t('errors.coreExt.plugin.rollbackRevokeTrust', { id: manifest.id }));
          }
        }
        if (prevEnabled) {
          const restoredLive = input.pluginHost.restoreSupersededInstances(manifest.id);
          if (!restoredLive) {
            await input.pluginHost.setEnabled(manifest.id, true);
          }
          const verifiedSummary = input.pluginHost
            .list()
            .find((item) => item.manifest.id === manifest.id);
          if (!verifiedSummary || !verifiedSummary.enabled || verifiedSummary.loadError !== null) {
            throw new Error(t('errors.coreExt.plugin.rollbackEnablement', { id: manifest.id }));
          }
        }
        if (prevActiveMarkerRaw !== null) {
          if (!fs.existsSync(activeMarkerPath) || fs.readFileSync(activeMarkerPath, 'utf8') !== prevActiveMarkerRaw) {
            throw new Error(t('errors.coreExt.plugin.rollbackMarker', { id: manifest.id }));
          }
        } else if (fs.existsSync(activeMarkerPath)) {
          throw new Error(t('errors.coreExt.plugin.rollbackRemoveMarker', { id: manifest.id }));
        }
        // S14：清理回滚后仍残留在 supersededActive 中的半途激活失败新版实例（v1 若已保活复原已被摘出，0 次 deactivate）
        await input.pluginHost.retireSupersededInstances(manifest.id, 'replaced');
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
              manifest.id,
              path.basename(failedNewDirToCleanup),
            );
            if (fs.existsSync(failedNewDirToCleanup)) {
              fs.rmSync(failedNewDirToCleanup, { recursive: true, force: true });
            }
          }
          if (!sameVersionDir && existingVersionBackup && fs.existsSync(existingVersionBackup)) {
            assertSafeVersionedPluginPaths(
              globalRootReal,
              manifest.id,
              path.basename(existingVersionBackup),
            );
            fs.rmSync(existingVersionBackup, { recursive: true, force: true });
          }
        } catch {
          // 清理失败不破坏阶段 1 已恢复的旧版活动状态与保活实例
        }
      }
      try {
        input.pluginHost.scanAndLoadSync();
      } catch {
        // ignore rollback re-sync error
      }
    };

    const shouldEnable =
      inspection.trustTier === 'green'
        ? input.enableAfterInstall ?? true
        : input.enableAfterInstall === true;

    if (
      inspection.trustTier !== 'green' &&
      shouldEnable &&
      manifest.kind === 'capability' &&
      input.trustCapability !== true
    ) {
      await rollbackNewVersion();
      throw validationError(t('errors.coreExt.pack.untrustedAutoEnable'));
    }

    let activatedCommitted = false;
    let trustedCapability = false;
    let pluginSummary: JsllPackInstallResult['plugin'];

    try {
      assertSafeVersionedPluginPaths(globalRootReal, manifest.id, versionDirName);
      const markerPayload = {
        schemaVersion: 1,
        pluginId: manifest.id,
        version: manifest.version,
        contentSha256: inspection.contentSha256,
        dirName: versionDirName,
        updatedAt: new Date().toISOString(),
      };
      const tmpMarker = `${activeMarkerPath}.tmp.${process.pid}.${rand}`;
      fs.writeFileSync(tmpMarker, JSON.stringify(markerPayload, null, 2), 'utf8');
      fs.renameSync(tmpMarker, activeMarkerPath);

      input.pluginHost.scanAndLoadSync();

      if (inspection.trustTier === 'green') {
        if (manifest.kind === 'capability') {
          trustMutationAttempted = true;
          await input.pluginHost.setTrust(manifest.id, inspection.contentSha256, true);
          trustedCapability = true;
        }
      } else if (manifest.kind === 'capability' && input.trustCapability === true) {
        trustMutationAttempted = true;
        await input.pluginHost.setTrust(manifest.id, inspection.contentSha256, true);
        trustedCapability = true;
      }

      if (shouldEnable) {
        const enabledSummary = await input.pluginHost.setEnabled(manifest.id, true);
        if (!enabledSummary.enabled || enabledSummary.loadError !== null) {
          throw validationError(
            enabledSummary.loadError || t('errors.coreExt.pack.activationFailed', { id: manifest.id }),
          );
        }
      }

      if (input.trustBundleHooksMcp === true && manifest.kind === 'bundle') {
        if (!input.pluginHost.isActivated(manifest.id)) {
          await input.pluginHost.setEnabled(manifest.id, true);
        }
        if (manifest.provides?.hooksFile && input.hookEngine) {
          const hooksPath = resolvePluginAssetPath(versionDir, manifest.provides.hooksFile);
          if (hooksPath) {
            const sha256 = crypto.createHash('sha256').update(fs.readFileSync(hooksPath)).digest('hex');
            input.hookEngine.setProjectTrust({
              workspaceRoot: null,
              filePath: hooksPath,
              sha256,
              trusted: true,
            });
          }
        }
        if (manifest.provides?.mcpFile && input.mcpManager) {
          const mcpPath = resolvePluginAssetPath(versionDir, manifest.provides.mcpFile);
          if (mcpPath) {
            const sha256 = crypto.createHash('sha256').update(fs.readFileSync(mcpPath)).digest('hex');
            input.mcpManager.setProjectTrust({
              workspaceRoot: '',
              path: mcpPath,
              sha256,
              trusted: true,
            });
          }
        }
      }

      const loadedSummary = input.pluginHost.list().find((p) => p.manifest.id === manifest.id);
      if (!loadedSummary) {
        throw validationError(t('errors.coreExt.plugin.notRecognized', { id: manifest.id }));
      }

      // S12：以新版成功激活（或完成非启用态登记）为提交点，此后绝不再触发回滚
      activatedCommitted = true;
      pluginSummary = loadedSummary;
    } catch (err) {
      if (!activatedCommitted) {
        await rollbackNewVersion();
      }
      throw err;
    }

    // S14：新版本提交成功后，显式停用并回收被替换掉的旧激活实例
    await input.pluginHost.retireSupersededInstances(manifest.id, 'replaced');

    // S12：旧版目录及平铺遗留文件清理移出回滚事务块，部分失败仅独立告警报告
    const cleanupWarnings: string[] = [];
    try {
      assertSafeVersionedPluginPaths(globalRootReal, manifest.id, versionDirName);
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
              cleanupWarnings.push(t('errors.coreExt.pack.cleanupSkipVersion', { item: entry.name }));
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
      for (const entry of fs.readdirSync(pluginBaseDir, { withFileTypes: true })) {
        if (entry.name !== '.versions' && entry.name !== '.active.json') {
          const stalePath = path.join(pluginBaseDir, entry.name);
          try {
            const st = fs.lstatSync(stalePath);
            if (st.isSymbolicLink() || !isPathSameOrInside(fs.realpathSync.native(stalePath), pluginBaseDir)) {
              cleanupWarnings.push(t('errors.coreExt.plugin.cleanupSkip', { item: entry.name }));
              continue;
            }
            fs.rmSync(stalePath, { recursive: true, force: true });
          } catch (err) {
            cleanupWarnings.push(
              t('errors.coreExt.pack.cleanupLegacyFile', { item: entry.name, detail: err instanceof Error ? err.message : String(err) }),
            );
          }
        }
      }
    } catch (err) {
      cleanupWarnings.push(
        t('errors.coreExt.plugin.cleanupCheck', { detail: err instanceof Error ? err.message : String(err) }),
      );
    }

      const preservedDataDir = existing?.scope === 'global';
      return {
        plugin: pluginSummary,
        preservedDataDir,
        trustedCapability,
        trustTier: inspection.trustTier,
        ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
      };
    });
  } finally {
    inFlightPreviewSnapshotBytes = Math.max(0, inFlightPreviewSnapshotBytes - snap.approxBytes);
  }
}

export interface UninstallUserPluginInput {
  pluginId: string;
  pluginHost: PluginManager;
  pluginDataRoot?: string | null;
  removeData?: boolean;
}

export async function uninstallUserPlugin(
  input: UninstallUserPluginInput,
  assertTargetSource?: (target: PluginSummary | undefined, globalPluginsDir: string) => void,
): Promise<{ uninstalled: boolean; preservedDataDir: boolean; cleanupWarnings?: string[] }> {
  const globalPluginsDir = input.pluginHost.getPluginsDir();
  if (!globalPluginsDir) {
    throw validationError(t('errors.coreExt.pack.uninstallDirectoryMissing'));
  }

  // S10：通用卸载与官方装卸、包安装共用 `(installRoot, pluginId)` 排他锁
  return withPluginLifecycleLock(globalPluginsDir, input.pluginId, async () => {
    const plugins = assertTargetSource ? input.pluginHost.scanAndLoadSync() : input.pluginHost.list();
    const target = plugins.find((p) => p.manifest.id === input.pluginId);
    assertTargetSource?.(target, globalPluginsDir);
    if (!target) {
      throw validationError(t('errors.coreExt.plugin.notFound', { id: input.pluginId }));
    }
    if (target.scope !== 'global') {
      throw validationError(t('errors.coreExt.pack.uninstallScope', { scope: target.scope ?? 'unknown' }));
    }

    const safePaths = assertSafeVersionedPluginPaths(globalPluginsDir, input.pluginId);
    const { globalRootReal, pluginBaseDir } = safePaths;
    const targetReal = fs.existsSync(target.dir) ? fs.realpathSync.native(target.dir) : path.resolve(target.dir);
    if (!isPathSameOrInside(targetReal, globalRootReal)) {
      throw storageIsolationError(t('errors.coreExt.pack.uninstallPathEscape', { path: target.dir }));
    }

    const dirToRetire = fs.existsSync(pluginBaseDir) ? pluginBaseDir : targetReal;
    const wasEnabled = target.enabled;
    const expectedInstance = {
      scope: target.scope,
      dir: target.dir,
    };
    const rand = crypto.randomBytes(4).toString('hex');
    const retiredDir = path.join(globalRootReal, `.uninstall-retired-${input.pluginId}-${rand}`);

    // S13：先停用，再原子重命名至隔离退役目录完成可回滚的退役切换；失败则严格恢复启用且不吞异常
    if (wasEnabled) {
      await input.pluginHost.setEnabled(input.pluginId, false, expectedInstance);
    }

    if (fs.existsSync(dirToRetire)) {
      try {
        fs.renameSync(dirToRetire, retiredDir);
      } catch (err) {
        const retireErrMsg = err instanceof Error ? err.message : String(err);
        if (wasEnabled) {
          let restoreFailureReason: string | null = null;
          try {
            const restored = await input.pluginHost.setEnabled(
              input.pluginId,
              true,
              expectedInstance,
            );
            if (restored.enabled !== true || Boolean(restored.loadError)) {
              restoreFailureReason = restored.loadError || t('errors.coreExt.pack.restoreNotEnabled');
            }
          } catch (restoreErr) {
            restoreFailureReason =
              restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          }
          if (restoreFailureReason !== null) {
            throw validationError(
              t('errors.coreExt.pack.uninstallRollbackFailed', { retireError: retireErrMsg, restoreError: restoreFailureReason }),
            );
          }
        }
        throw validationError(
          t('errors.coreExt.pack.uninstallBusy', { detail: retireErrMsg }),
        );
      }
    }

    // 退役切换已提交：撤销信任、刷新宿主清单并回收旧实例
    if (target.contentSha256 && target.trustState === 'trusted') {
      try {
        await input.pluginHost.setTrust(input.pluginId, target.contentSha256, false);
      } catch {
        // 忽略清理信任失败（例如已吊销等）
      }
    }
    input.pluginHost.scanAndLoadSync();
    await input.pluginHost.retireSupersededInstances(input.pluginId, 'uninstalled');

    // 退役后再清理隔离目录，清理失败不破坏已下线的活动态，仅以 cleanupWarnings 报告
    const cleanupWarnings: string[] = [];
    if (fs.existsSync(retiredDir)) {
      try {
        fs.rmSync(retiredDir, { recursive: true, force: true });
      } catch (err) {
        cleanupWarnings.push(
          t('errors.coreExt.pack.cleanupRetired', { item: path.basename(retiredDir), detail: err instanceof Error ? err.message : String(err) }),
        );
      }
    }

    let preservedDataDir = true;
    if (input.removeData === true && input.pluginDataRoot) {
      const dataRootReal = fs.existsSync(input.pluginDataRoot)
        ? fs.realpathSync.native(input.pluginDataRoot)
        : path.resolve(input.pluginDataRoot);
      const dataDir = path.join(dataRootReal, input.pluginId);
      if (isPathSameOrInside(dataDir, dataRootReal) && fs.existsSync(dataDir)) {
        const st = fs.lstatSync(dataDir);
        if (st.isSymbolicLink() || !isPathSameOrInside(fs.realpathSync.native(dataDir), dataRootReal)) {
          cleanupWarnings.push(t('errors.coreExt.pack.cleanupSkipData', { path: dataDir }));
        } else {
          try {
            fs.rmSync(dataDir, { recursive: true, force: true });
            preservedDataDir = false;
          } catch (err) {
            cleanupWarnings.push(
              t('errors.coreExt.pack.cleanupData', { detail: err instanceof Error ? err.message : String(err) }),
            );
          }
        }
      }
    }

    return {
      uninstalled: true,
      preservedDataDir,
      ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
    };
  });
}
