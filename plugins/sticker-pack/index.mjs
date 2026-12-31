/**
 * 表情包插件入口（只读本地用户指定目录，不内置任何第三方版权图片）。
 * 支持分页、字节上限防 IPC OOM（P1-07）、图片魔数校验与互斥插入模式（P2-02）、
 * 以及离线文本索引与 Agent 检索工具（#9）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 24;
const MAX_PAGE_SIZE = 48;
const MAX_SCAN_CANDIDATES = 1000;
const HARD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MIN_RESPONSE_BYTES = 64 * 1024;
const MAX_SCAN_DEPTH = 4;

const IMAGE_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

const UNCONFIGURED_HINT = '请在「设置 → 插件 → 表情包」选择并保存可读取的本地文件夹。';
const EMPTY_DIR_HINT =
  `当前目录未找到可用图片。请检查文件权限和格式（支持向下扫描 ${MAX_SCAN_DEPTH} 层子目录，支持 png / jpg / jpeg / webp / gif，单张不超过 2 MiB）。`;
const TRUNCATION_HINT =
  `本次最多扫描 ${MAX_SCAN_CANDIDATES} 张图片；更多素材请缩小分组或目录范围后重试。`;
const EMPTY_TRUNCATION_HINT = '扫描达到上限，当前结果可能不完整；请缩小分组或目录范围后重试。';

let ctx = null;

export function activate(context) {
  ctx = context;
}

export function deactivate() {
  ctx = null;
}

function readConfig() {
  const defaults = { stickerDir: '', insertMode: 'attach' };
  if (!ctx?.dataDir) {
    return defaults;
  }
  const configPath = path.join(ctx.dataDir, 'config.json');
  try {
    if (!fs.existsSync(configPath)) {
      return defaults;
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const values = parsed && typeof parsed.values === 'object' && parsed.values !== null ? parsed.values : {};
    const stickerDir = typeof values.stickerDir === 'string' ? values.stickerDir.trim() : '';
    const insertMode = values.insertMode === 'markdown' ? 'markdown' : 'attach';
    return { stickerDir, insertMode };
  } catch {
    return defaults;
  }
}

function dirIdentityKey(stat) {
  return `${stat.dev.toString()}:${stat.ino.toString()}`;
}

function isEnoentCode(err) {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT');
}

function checkInsideRootDetailed(rootReal, candidateReal, rootIdentity = null) {
  let expectedRootId = rootIdentity;
  if (!expectedRootId) {
    try {
      const rootStat = fs.statSync(rootReal, { bigint: true });
      if (!rootStat.isDirectory()) return { status: 'outside' };
      expectedRootId = dirIdentityKey(rootStat);
    } catch (err) {
      return { status: isEnoentCode(err) ? 'outside' : 'unreadable' };
    }
  }
  let cur = path.resolve(candidateReal);
  for (let hop = 0; hop < 128; hop += 1) {
    let st;
    try {
      st = fs.lstatSync(cur, { bigint: true });
    } catch (err) {
      return { status: isEnoentCode(err) ? 'outside' : 'unreadable' };
    }
    if (!st.isSymbolicLink() && st.isDirectory() && dirIdentityKey(st) === expectedRootId) {
      return { status: 'inside' };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { status: 'outside' };
}

function isInsideRoot(rootReal, candidateReal, rootIdentity = null) {
  return checkInsideRootDetailed(rootReal, candidateReal, rootIdentity).status === 'inside';
}

function hasValidImageMagic(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (ext === '.png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === '.gif') {
    const head = buf.subarray(0, 6).toString('ascii');
    return head === 'GIF87a' || head === 'GIF89a';
  }
  if (ext === '.webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function pathsEqualPlatform(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function verifyBoundImageTargetDetailed(realPath, fdStat, maxBytes, expectedRoot) {
  if (!fdStat.isFile() || fdStat.size <= 0n || fdStat.size > BigInt(maxBytes) || fdStat.nlink !== 1n) {
    return { status: 'invalid' };
  }
  let pathLstat;
  try {
    pathLstat = fs.lstatSync(realPath, { bigint: true });
  } catch (err) {
    return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
  }
  if (
    pathLstat.isSymbolicLink() ||
    !pathLstat.isFile() ||
    pathLstat.dev !== fdStat.dev ||
    pathLstat.ino !== fdStat.ino
  ) {
    return { status: 'invalid' };
  }
  let liveReal;
  try {
    liveReal = fs.realpathSync.native(realPath);
  } catch (err) {
    return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
  }
  if (!pathsEqualPlatform(liveReal, realPath)) {
    return { status: 'invalid' };
  }
  if (expectedRoot && expectedRoot.rootReal && expectedRoot.rootIdentity) {
    let rootLstat;
    try {
      rootLstat = fs.lstatSync(expectedRoot.rootReal, { bigint: true });
    } catch (err) {
      return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
    }
    if (
      rootLstat.isSymbolicLink() ||
      !rootLstat.isDirectory() ||
      dirIdentityKey(rootLstat) !== expectedRoot.rootIdentity
    ) {
      return { status: 'invalid' };
    }
    const insideRes = checkInsideRootDetailed(expectedRoot.rootReal, liveReal, expectedRoot.rootIdentity);
    if (insideRes.status === 'unreadable') {
      return { status: 'unreadable' };
    }
    if (insideRes.status !== 'inside') {
      return { status: 'invalid' };
    }
  }
  return { status: 'ok' };
}

function readImageBoundedWithStatus(realPath, maxBytes, expectedRoot = null) {
  const openFlags =
    process.platform !== 'win32' && typeof fs.constants?.O_NOFOLLOW === 'number'
      ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
      : 'r';
  let fd;
  try {
    fd = fs.openSync(realPath, openFlags);
  } catch (err) {
    return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
  }
  try {
    let fdStat;
    try {
      fdStat = fs.fstatSync(fd, { bigint: true });
    } catch (err) {
      return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
    }
    const boundBefore = verifyBoundImageTargetDetailed(realPath, fdStat, maxBytes, expectedRoot);
    if (boundBefore.status !== 'ok') {
      return boundBefore;
    }
    const sizeNum = Number(fdStat.size);
    if (!Number.isSafeInteger(sizeNum) || sizeNum <= 0 || sizeNum > maxBytes) {
      return { status: 'invalid' };
    }
    const buf = Buffer.allocUnsafe(sizeNum);
    let offset = 0;
    try {
      while (offset < sizeNum) {
        const read = fs.readSync(fd, buf, offset, sizeNum - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
    } catch (err) {
      return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
    }
    if (offset !== sizeNum) {
      return { status: 'unreadable' };
    }
    let fdStatAfter;
    try {
      fdStatAfter = fs.fstatSync(fd, { bigint: true });
    } catch (err) {
      return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
    }
    if (
      fdStatAfter.dev !== fdStat.dev ||
      fdStatAfter.ino !== fdStat.ino ||
      fdStatAfter.size !== fdStat.size
    ) {
      return { status: 'unreadable' };
    }
    const boundAfter = verifyBoundImageTargetDetailed(realPath, fdStatAfter, maxBytes, expectedRoot);
    if (boundAfter.status !== 'ok') {
      return boundAfter;
    }
    return { status: 'ok', buffer: buf };
  } finally {
    fs.closeSync(fd);
  }
}

function readImageBounded(realPath, maxBytes, expectedRoot = null) {
  const res = readImageBoundedWithStatus(realPath, maxBytes, expectedRoot);
  return res.status === 'ok' ? res.buffer : null;
}

function readBoundStickerContentHash(rootReal, rootIdentity, relId) {
  if (typeof relId !== 'string') return { status: 'invalid' };
  const trimmed = relId.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return { status: 'invalid' };
  }
  const normalizedRel = trimmed.replace(/\\/gu, '/');
  if (normalizedRel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    return { status: 'invalid' };
  }
  let realPath;
  try {
    const candidate = path.resolve(rootReal, normalizedRel);
    realPath = fs.realpathSync.native(candidate);
  } catch (err) {
    return { status: isEnoentCode(err) ? 'invalid' : 'unreadable' };
  }
  const insideRes = checkInsideRootDetailed(rootReal, realPath, rootIdentity);
  if (insideRes.status === 'unreadable') {
    return { status: 'unreadable' };
  }
  if (insideRes.status !== 'inside') {
    return { status: 'invalid' };
  }
  const ext = path.extname(realPath).toLowerCase();
  if (!IMAGE_MIME_BY_EXT.has(ext)) {
    return { status: 'invalid' };
  }
  const imgRes = readImageBoundedWithStatus(realPath, MAX_IMAGE_BYTES, { rootReal, rootIdentity });
  if (imgRes.status !== 'ok') {
    return { status: imgRes.status };
  }
  if (!hasValidImageMagic(imgRes.buffer, ext)) {
    return { status: 'invalid' };
  }
  return { status: 'ok', sha256: createHash('sha256').update(imgRes.buffer).digest('hex') };
}

function resolveConfiguredRoot() {
  const { stickerDir, insertMode } = readConfig();
  if (!stickerDir) {
    return { configured: false, insertMode, rootReal: null, rootIdentity: null };
  }
  try {
    const rootReal = fs.realpathSync.native(stickerDir);
    const rootStat = fs.statSync(rootReal, { bigint: true });
    if (!rootStat.isDirectory()) {
      return { configured: false, insertMode, rootReal: null, rootIdentity: null };
    }
    return { configured: true, insertMode, rootReal, rootIdentity: dirIdentityKey(rootStat) };
  } catch {
    return { configured: false, insertMode, rootReal: null, rootIdentity: null };
  }
}

function stickerDirectoryKey(rootReal, rootIdentity = '') {
  return createHash('sha256').update(`${rootReal}\0${rootIdentity}`).digest('hex');
}

function scanCandidates(rootReal, rootIdentity = null) {
  const resolvedRootIdentity = rootIdentity ?? dirIdentityKey(fs.statSync(rootReal, { bigint: true }));
  const skipped = { skippedDepth: 0, skippedSize: 0, skippedFormat: 0, skippedVisited: 0, skippedUnavailable: 0, skippedHardlink: 0 };
  const candidates = [];
  const visitedDirs = new Set();
  const unverifiedPrefixes = new Set();
  const unverifiedExact = new Set();
  let truncated = false;

  const toRelSlash = (targetPath) => {
    const rel = path.relative(rootReal, targetPath);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return '';
    return rel.split(path.sep).join('/');
  };

  const markUnverifiedPath = (targetPath) => {
    const rel = toRelSlash(targetPath);
    if (rel) {
      unverifiedExact.add(rel);
      unverifiedPrefixes.add(`${rel}/`);
    }
  };

  const stripWinDevicePrefix = (rawTarget) => {
    if (typeof rawTarget !== 'string') return '';
    if (rawTarget.startsWith('\\\\?\\UNC\\') || rawTarget.startsWith('\\??\\UNC\\')) {
      return `\\\\${rawTarget.slice(8)}`;
    }
    if (rawTarget.startsWith('\\\\?\\') || rawTarget.startsWith('\\??\\')) {
      return rawTarget.slice(4);
    }
    return rawTarget;
  };

  const markUnverifiedLinkChain = (startPath) => {
    if (!startPath) return;
    const visited = new Set();
    const queue = [];
    const enqueue = (candidate) => {
      if (!candidate) return;
      const resolved = path.resolve(candidate);
      const normKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (!visited.has(normKey) && visited.size < 32) {
        visited.add(normKey);
        queue.push(resolved);
      }
    };
    enqueue(startPath);
    while (queue.length > 0) {
      const cur = queue.shift();
      markUnverifiedPath(cur);
      try {
        const realCur = stripWinDevicePrefix(fs.realpathSync.native(cur));
        markUnverifiedPath(realCur);
        enqueue(realCur);
      } catch {
        // continue walking readlink hops when realpath fails with EACCES
      }
      const parsed = path.parse(cur);
      const parts = cur.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
      let pref = parsed.root;
      for (let idx = 0; idx < parts.length; idx += 1) {
        pref = path.join(pref, parts[idx]);
        let rawLink;
        try {
          rawLink = fs.readlinkSync(pref);
        } catch {
          continue;
        }
        const cleanTarget = stripWinDevicePrefix(rawLink);
        if (!cleanTarget) continue;
        const resolvedBase = path.resolve(path.dirname(pref), cleanTarget);
        const remainder = parts.slice(idx + 1);
        const nextCandidate = remainder.length > 0 ? path.join(resolvedBase, ...remainder) : resolvedBase;
        enqueue(nextCandidate);
      }
    }
  };

  function scanDir(currentDir, dirId, depth) {
    if (candidates.length >= MAX_SCAN_CANDIDATES) {
      truncated = true;
      return;
    }
    if (visitedDirs.has(dirId)) {
      skipped.skippedVisited += 1;
      return;
    }
    visitedDirs.add(dirId);
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if (depth === 0) {
        const reason = err instanceof Error && err.message ? `（${err.message}）` : '';
        throw new Error(`无法读取表情包根目录，请检查文件夹读取权限${reason}`, { cause: err });
      }
      const relDir = toRelSlash(currentDir);
      if (relDir) {
        unverifiedPrefixes.add(`${relDir}/`);
      }
      skipped.skippedUnavailable += 1;
      return;
    }

    for (const entry of entries) {
      if (candidates.length >= MAX_SCAN_CANDIDATES) {
        truncated = true;
        break;
      }
      const fullPath = path.join(currentDir, entry.name);
      let realPath = '';
      let stat;
      try {
        realPath = fs.realpathSync.native(fullPath);
        stat = fs.statSync(realPath, { bigint: true });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code === 'ENOENT') {
          continue;
        }
        markUnverifiedLinkChain(fullPath);
        if (realPath) {
          markUnverifiedLinkChain(realPath);
        }
        skipped.skippedUnavailable += 1;
        continue;
      }

      const insideRes = checkInsideRootDetailed(rootReal, realPath, resolvedRootIdentity);
      if (insideRes.status !== 'inside') {
        if (insideRes.status === 'unreadable') {
          markUnverifiedLinkChain(fullPath);
          markUnverifiedLinkChain(realPath);
        }
        skipped.skippedUnavailable += 1;
        continue;
      }

      if (stat.isDirectory()) {
        if (depth < MAX_SCAN_DEPTH) {
          scanDir(realPath, dirIdentityKey(stat), depth + 1);
        } else {
          skipped.skippedDepth += 1;
        }
        continue;
      }

      if (!stat.isFile()) {
        continue;
      }

      if (stat.nlink !== 1n) {
        skipped.skippedHardlink += 1;
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT.get(ext);
      if (!mimeType) {
        skipped.skippedFormat += 1;
        continue;
      }

      if (stat.size <= 0n || stat.size > BigInt(MAX_IMAGE_BYTES)) {
        skipped.skippedSize += 1;
        continue;
      }

      // 读取前 12 字节魔数头校验真实图片格式，防止伪后缀进入索引；IO 读取受阻时保留既有标签而不误作格式不符
      let validMagic = false;
      let magicUnreadable = false;
      let magicDeleted = false;
      try {
        const fd = fs.openSync(realPath, 'r');
        try {
          const head = Buffer.allocUnsafe(12);
          const n = fs.readSync(fd, head, 0, 12, 0);
          validMagic = hasValidImageMagic(head.subarray(0, n), ext);
        } finally {
          fs.closeSync(fd);
        }
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code === 'ENOENT') {
          magicDeleted = true;
        } else {
          magicUnreadable = true;
          const relFile = toRelSlash(realPath);
          if (relFile) {
            unverifiedExact.add(relFile);
          }
        }
      }
      if (magicDeleted) {
        continue;
      }
      if (magicUnreadable) {
        skipped.skippedUnavailable += 1;
        continue;
      }
      if (!validMagic) {
        skipped.skippedFormat += 1;
        continue;
      }

      const relPath = path.relative(rootReal, realPath).split(path.sep).join('/');
      const segments = relPath.split('/');
      const pack = segments.length > 1 ? segments[0] : 'default';
      const label = path.basename(entry.name, ext);
      candidates.push({
        id: relPath,
        pack,
        relPath,
        realPath,
        ext,
        fileName: entry.name,
        label,
        mimeType,
      });
    }
  }

  scanDir(rootReal, resolvedRootIdentity, 0);
  candidates.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return {
    candidates,
    skippedCount: Object.values(skipped).reduce((total, count) => total + count, 0),
    diagnostics: { matched: candidates.length, ...skipped },
    truncated,
    unverifiedPrefixes: [...unverifiedPrefixes],
    unverifiedExact: [...unverifiedExact],
  };
}

function getIndexPath() {
  if (!ctx?.dataDir) return null;
  return path.join(ctx.dataDir, 'index.json');
}

function readStoredIndex() {
  const indexPath = getIndexPath();
  if (!indexPath || !fs.existsSync(indexPath)) {
    return { schemaVersion: 1, stickerDir: '', stickerDirIdentity: '', hasIdentityField: false, updatedAt: null, entries: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.entries === 'object' && parsed.entries !== null) {
      const hasIdentityField =
        typeof parsed.stickerDirIdentity === 'string' && parsed.stickerDirIdentity.trim().length > 0;
      return {
        schemaVersion: 1,
        stickerDir: typeof parsed.stickerDir === 'string' ? parsed.stickerDir : '',
        stickerDirIdentity: hasIdentityField ? parsed.stickerDirIdentity.trim() : '',
        hasIdentityField,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
        entries: parsed.entries,
      };
    }
  } catch {
    // ignore corrupt index
  }
  return { schemaVersion: 1, stickerDir: '', stickerDirIdentity: '', hasIdentityField: false, updatedAt: null, entries: {} };
}

function writeStoredIndex(indexDoc) {
  const indexPath = getIndexPath();
  if (!indexPath) return;
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  const tmpPath = `${indexPath}.tmp.${process.pid}`;
  const persisted = {
    schemaVersion: 1,
    stickerDir: typeof indexDoc.stickerDir === 'string' ? indexDoc.stickerDir : '',
    stickerDirIdentity: typeof indexDoc.stickerDirIdentity === 'string' ? indexDoc.stickerDirIdentity : '',
    updatedAt: indexDoc.updatedAt ?? null,
    entries: indexDoc.entries ?? {},
  };
  fs.writeFileSync(tmpPath, JSON.stringify(persisted, null, 2), 'utf8');
  fs.renameSync(tmpPath, indexPath);
}

function matchesStoredDirectoryForUpgrade(indexDoc, rootReal, rootIdentity) {
  return Boolean(
    rootReal &&
    rootIdentity &&
    indexDoc.stickerDir === rootReal &&
    (!indexDoc.hasIdentityField || indexDoc.stickerDirIdentity === rootIdentity),
  );
}

function matchesStoredDirectoryStrict(indexDoc, rootReal, rootIdentity) {
  return Boolean(
    rootReal &&
    rootIdentity &&
    indexDoc.stickerDir === rootReal &&
    indexDoc.hasIdentityField &&
    indexDoc.stickerDirIdentity === rootIdentity,
  );
}

function syncOfflineIndex(rootReal, rootIdentity, scan) {
  const prev = readStoredIndex();
  const sameDirectory = matchesStoredDirectoryForUpgrade(prev, rootReal, rootIdentity);
  const nextEntries = {};
  for (const c of scan.candidates) {
    const old = sameDirectory ? prev.entries[c.id] : undefined;
    const oldAiTags = Array.isArray(old?.aiTags) ? old.aiTags.filter((t) => typeof t === 'string') : [];
    const oldAiHash =
      typeof old?.aiTagContentSha256 === 'string' && /^[a-f0-9]{64}$/u.test(old.aiTagContentSha256)
        ? old.aiTagContentSha256
        : null;
    let nextAiTags = oldAiTags;
    let nextAiHash = oldAiHash;
    if (oldAiTags.length > 0) {
      if (!oldAiHash) {
        nextAiTags = [];
        nextAiHash = null;
      } else {
        const hashRes = readBoundStickerContentHash(rootReal, rootIdentity, c.id);
        if (hashRes.status === 'invalid' || (hashRes.status === 'ok' && hashRes.sha256 !== oldAiHash)) {
          nextAiTags = [];
          nextAiHash = null;
        }
      }
    }
    nextEntries[c.id] = {
      id: c.id,
      pack: c.pack,
      label: c.label,
      fileName: c.fileName,
      relPath: c.relPath,
      mimeType: c.mimeType,
      tags: Array.isArray(old?.tags) ? old.tags.filter((t) => typeof t === 'string') : [],
      aiTags: nextAiTags,
      ...(nextAiHash ? { aiTagContentSha256: nextAiHash } : {}),
    };
  }
  const hasPartialFailure =
    scan.truncated ||
    (Array.isArray(scan.unverifiedExact) && scan.unverifiedExact.length > 0) ||
    (Array.isArray(scan.unverifiedPrefixes) && scan.unverifiedPrefixes.length > 0);
  if (sameDirectory && hasPartialFailure) {
    const normalizeRelKey = (rel) => (process.platform === 'win32' ? rel.toLowerCase() : rel);
    const unverifiedExactSet = new Set(
      (scan.unverifiedExact ?? []).map((rel) => normalizeRelKey(rel)),
    );
    const prefixes = (Array.isArray(scan.unverifiedPrefixes) ? scan.unverifiedPrefixes : []).map((prefix) =>
      normalizeRelKey(prefix),
    );
    for (const [oldId, oldEntry] of Object.entries(prev.entries)) {
      if (nextEntries[oldId]) continue;
      const normOldId = normalizeRelKey(oldId);
      const shouldPreserve =
        scan.truncated ||
        unverifiedExactSet.has(normOldId) ||
        prefixes.some((prefix) => normOldId.startsWith(prefix));
      if (shouldPreserve && oldEntry && typeof oldEntry === 'object') {
        const oldHashValid =
          typeof oldEntry.aiTagContentSha256 === 'string' &&
          /^[a-f0-9]{64}$/u.test(oldEntry.aiTagContentSha256);
        const sanitizedTags = Array.isArray(oldEntry.tags)
          ? oldEntry.tags.filter((t) => typeof t === 'string')
          : [];
        if (oldHashValid) {
          const sanitizedAiTags = Array.isArray(oldEntry.aiTags)
            ? oldEntry.aiTags.filter((t) => typeof t === 'string')
            : [];
          nextEntries[oldId] = {
            ...oldEntry,
            tags: sanitizedTags,
            aiTags: sanitizedAiTags,
            aiTagContentSha256: oldEntry.aiTagContentSha256,
          };
        } else {
          const sanitized = {
            ...oldEntry,
            tags: sanitizedTags,
            aiTags: [],
          };
          delete sanitized.aiTagContentSha256;
          nextEntries[oldId] = sanitized;
        }
      }
    }
  }
  const doc = {
    schemaVersion: 1,
    stickerDir: rootReal,
    stickerDirIdentity: rootIdentity,
    updatedAt: new Date().toISOString(),
    entries: nextEntries,
  };
  writeStoredIndex(doc);
  return doc;
}

export function listStickers(args) {
  const { configured, insertMode, rootReal, rootIdentity } = resolveConfiguredRoot();
  if (!configured || !rootReal) {
    return {
      configured: false,
      items: [],
      skippedCount: 0,
      totalCount: 0,
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE,
      hasMore: false,
      emptyHint: UNCONFIGURED_HINT,
    };
  }

  const scan = scanCandidates(rootReal, rootIdentity);
  let skippedCount = scan.skippedCount;
  const indexDoc = syncOfflineIndex(rootReal, rootIdentity, scan);

  const rawQuery = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
  const rawPack = typeof args?.pack === 'string' ? args.pack.trim().toLowerCase() : '';
  const matched = scan.candidates.filter((item) => {
    if (rawPack && item.pack.toLowerCase() !== rawPack) return false;
    if (!rawQuery) return true;
    const idx = indexDoc.entries[item.id];
    const tagsText = [
      ...(Array.isArray(idx?.tags) ? idx.tags : []),
      ...(Array.isArray(idx?.aiTags) ? idx.aiTags : []),
    ].join(' ').toLowerCase();
    return (
      item.label.toLowerCase().includes(rawQuery) ||
      item.fileName.toLowerCase().includes(rawQuery) ||
      item.relPath.toLowerCase().includes(rawQuery) ||
      item.pack.toLowerCase().includes(rawQuery) ||
      tagsText.includes(rawQuery)
    );
  });

  const page = Math.max(1, Number.isFinite(Number(args?.page)) ? Math.floor(Number(args.page)) : 1);
  const rawPageSize = args?.pageSize ?? args?.limit;
  const hasRawPageSize =
    rawPageSize !== undefined && rawPageSize !== null && String(rawPageSize).trim() !== '';
  const requestedSize =
    hasRawPageSize && Number.isFinite(Number(rawPageSize))
      ? Math.floor(Number(rawPageSize))
      : DEFAULT_PAGE_SIZE;
  const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, requestedSize));
  // S18：调用方只能下调响应预算，绝不可抬高至超过宿主硬上限 HARD_MAX_RESPONSE_BYTES
  const requestedMaxBytes = Number.isFinite(Number(args?.maxTotalResponseBytes))
    ? Math.floor(Number(args.maxTotalResponseBytes))
    : DEFAULT_MAX_RESPONSE_BYTES;
  const maxResponseBytes = Math.min(
    HARD_MAX_RESPONSE_BYTES,
    Math.max(MIN_RESPONSE_BYTES, requestedMaxBytes),
  );

  // S19：支持基于实际消费游标 cursor 续翻（兼容旧 page 参数）
  const hasExplicitCursor =
    args?.cursor !== undefined && args?.cursor !== null && Number.isFinite(Number(args.cursor));
  const start = hasExplicitCursor
    ? Math.max(0, Math.min(matched.length, Math.floor(Number(args.cursor))))
    : Math.min(matched.length, (page - 1) * pageSize);

  const items = [];
  const itemIndexes = [];
  const itemEvictedBefore = [];
  let cumulativeBytes = 0;
  let consumedTo = start;
  let evictedMatchCount = 0;
  let staleIndexDirty = false;

  const totalCount = matched.length;
  const maxPossibleSkipped = scan.skippedCount + totalCount;
  // S18：将最终响应 JSON 外壳（含所有固定键、标点、cursor/nextCursor/totalCount/hasMore 等元数据）计入 4 MiB 硬上限
  const envelopeBaseBytes = Math.max(
    Buffer.byteLength(
      JSON.stringify({
        configured: true,
        insertMode,
        items: [],
        skippedCount: maxPossibleSkipped,
        diagnostics: scan.diagnostics,
        totalCount,
        page,
        pageSize,
        cursor: start,
        nextCursor: totalCount,
        hasMore: false,
        scanTruncated: scan.truncated,
        packFilter: rawPack || null,
        truncationHint: scan.truncated ? EMPTY_TRUNCATION_HINT : null,
      }),
      'utf8',
    ),
    Buffer.byteLength(
      JSON.stringify({
        configured: true,
        insertMode,
        items: [],
        skippedCount: maxPossibleSkipped,
        diagnostics: scan.diagnostics,
        totalCount,
        page,
        pageSize,
        cursor: start,
        nextCursor: null,
        hasMore: false,
        scanTruncated: scan.truncated,
        packFilter: rawPack || null,
        truncationHint: scan.truncated ? EMPTY_TRUNCATION_HINT : null,
      }),
      'utf8',
    ),
  );

  for (let i = start; i < matched.length && items.length < pageSize; i += 1) {
    const entry = matched[i];
    try {
      const readRes = readImageBoundedWithStatus(entry.realPath, MAX_IMAGE_BYTES, { rootReal, rootIdentity });
      if (readRes.status !== 'ok') {
        if (readRes.status === 'invalid') {
          evictedMatchCount += 1;
        }
        skippedCount += 1;
        consumedTo = i + 1;
        continue;
      }
      const buf = readRes.buffer;
      if (!hasValidImageMagic(buf, entry.ext)) {
        evictedMatchCount += 1;
        skippedCount += 1;
        consumedTo = i + 1;
        continue;
      }
      const previewSha256 = createHash('sha256').update(buf).digest('hex');
      const idx = indexDoc.entries[entry.id];
      const storedTags = Array.isArray(idx?.tags) ? idx.tags : [];
      const storedAiTags = Array.isArray(idx?.aiTags) ? idx.aiTags : [];
      const storedAiHash =
        typeof idx?.aiTagContentSha256 === 'string' && /^[a-f0-9]{64}$/u.test(idx.aiTagContentSha256)
          ? idx.aiTagContentSha256
          : null;
      let effectiveAiTags = storedAiTags;
      if (storedAiTags.length > 0 && (!storedAiHash || storedAiHash !== previewSha256)) {
        effectiveAiTags = [];
        if (idx && typeof idx === 'object') {
          const nextEntry = { ...idx, aiTags: [] };
          delete nextEntry.aiTagContentSha256;
          indexDoc.entries[entry.id] = nextEntry;
          staleIndexDirty = true;
        }
        if (rawQuery) {
          const liveHaystack = [
            entry.label,
            entry.fileName,
            entry.relPath,
            entry.pack,
            ...storedTags,
          ]
            .join(' ')
            .toLowerCase();
          if (!liveHaystack.includes(rawQuery)) {
            evictedMatchCount += 1;
            skippedCount += 1;
            consumedTo = i + 1;
            continue;
          }
        }
      }
      const previewDataUrl = `data:${entry.mimeType};base64,${buf.toString('base64')}`;
      const baseItem = {
        id: entry.id,
        pack: entry.pack,
        label: entry.label,
        previewDataUrl,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        tags: storedTags,
        aiTags: effectiveAiTags,
        insertMode,
      };
      const candidateItem =
        insertMode === 'markdown'
          ? {
              ...baseItem,
              insertText: `[表情:${entry.label}]`,
              insertPayload: {
                type: 'markdown',
                text: `[表情:${entry.label}]`,
              },
            }
          : {
              ...baseItem,
              filePath: entry.realPath,
              insertPayload: {
                type: 'attach',
                filePath: entry.realPath,
                fileName: entry.fileName,
                mimeType: entry.mimeType,
                label: entry.label,
                tags: storedTags,
                aiTags: effectiveAiTags,
              },
            };

      const serializedBytes = Buffer.byteLength(JSON.stringify(candidateItem), 'utf8');
      if (envelopeBaseBytes + serializedBytes > maxResponseBytes) {
        // S18：计入完整 JSON 外壳后即使首项也不允许突破响应硬上限，跳过单张超预算项并推进游标避免死循环
        skippedCount += 1;
        consumedTo = i + 1;
        continue;
      }
      const commaBytes = items.length > 0 ? 1 : 0;
      if (envelopeBaseBytes + cumulativeBytes + commaBytes + serializedBytes > maxResponseBytes) {
        // S19：本页提前触顶时保留 consumedTo 停在当前未消费项，下页从此处无缝续翻
        break;
      }

      cumulativeBytes += commaBytes + serializedBytes;
      items.push(candidateItem);
      itemIndexes.push(i);
      itemEvictedBefore.push(evictedMatchCount);
      consumedTo = i + 1;
    } catch {
      skippedCount += 1;
      consumedTo = i + 1;
    }
  }

  if (staleIndexDirty) {
    indexDoc.updatedAt = new Date().toISOString();
    writeStoredIndex(indexDoc);
  }

  if (items.length === 0 && Math.max(0, totalCount - evictedMatchCount) === 0) {
    return {
      configured: true,
      items: [],
      skippedCount,
      diagnostics: scan.diagnostics,
      totalCount: 0,
      page,
      pageSize,
      cursor: start,
      nextCursor: null,
      hasMore: false,
      scanTruncated: scan.truncated,
      packFilter: rawPack || null,
      truncationHint: scan.truncated ? EMPTY_TRUNCATION_HINT : null,
      emptyHint: scan.candidates.length
        ? (rawPack
            ? `分组「${typeof args?.pack === 'string' ? args.pack.trim() : rawPack}」中没有匹配的表情。`
            : '没有匹配的表情，请试试其他关键词。')
        : (scan.truncated ? EMPTY_TRUNCATION_HINT : EMPTY_DIR_HINT),
    };
  }

  const buildResponse = (curItems, curConsumedTo, curEvicted) => {
    const adjustedTotalCount = Math.max(0, totalCount - curEvicted);
    const hasMore = curConsumedTo < totalCount;
    const adjustedNextCursor = hasMore ? Math.max(0, curConsumedTo - curEvicted) : null;
    return {
      configured: true,
      insertMode,
      items: curItems,
      skippedCount,
      diagnostics: scan.diagnostics,
      totalCount: adjustedTotalCount,
      page,
      pageSize,
      cursor: start,
      nextCursor: adjustedNextCursor,
      hasMore,
      scanTruncated: scan.truncated,
      packFilter: rawPack || null,
      truncationHint: scan.truncated ? TRUNCATION_HINT : null,
    };
  };

  let finalEvicted = evictedMatchCount;
  let finalResponse = buildResponse(items, consumedTo, finalEvicted);
  while (
    items.length > 0 &&
    Buffer.byteLength(JSON.stringify(finalResponse), 'utf8') > maxResponseBytes
  ) {
    items.pop();
    const poppedIdx = itemIndexes.pop();
    const poppedEvicted = itemEvictedBefore.pop();
    if (typeof poppedIdx === 'number') {
      consumedTo = poppedIdx;
    }
    if (typeof poppedEvicted === 'number') {
      finalEvicted = poppedEvicted;
    }
    finalResponse = buildResponse(items, consumedTo, finalEvicted);
  }

  return finalResponse;
}

export function listStickerPacks() {
  const { configured, rootReal, rootIdentity } = resolveConfiguredRoot();
  if (!configured || !rootReal) {
    return { configured: false, packs: [], emptyHint: UNCONFIGURED_HINT };
  }
  const scan = scanCandidates(rootReal, rootIdentity);
  syncOfflineIndex(rootReal, rootIdentity, scan);
  const counts = new Map();
  for (const c of scan.candidates) {
    counts.set(c.pack, (counts.get(c.pack) ?? 0) + 1);
  }
  const packs = [...counts.entries()]
    .map(([pack, count]) => ({ pack, count }))
    .sort((a, b) => a.pack.localeCompare(b.pack));
  return { configured: true, packs };
}

export function searchStickers(args) {
  const { configured, rootReal, rootIdentity } = resolveConfiguredRoot();
  if (!configured || !rootReal) {
    return { configured: false, results: [], emptyHint: UNCONFIGURED_HINT };
  }
  const scan = scanCandidates(rootReal, rootIdentity);
  const indexDoc = syncOfflineIndex(rootReal, rootIdentity, scan);

  const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
  const packFilter = typeof args?.pack === 'string' ? args.pack.trim().toLowerCase() : '';
  const limit = Math.max(1, Math.min(30, Number.isFinite(Number(args?.limit)) ? Math.floor(Number(args.limit)) : 12));

  const results = [];
  for (const c of scan.candidates) {
    if (packFilter && c.pack.toLowerCase() !== packFilter) continue;
    const idx = indexDoc.entries[c.id];
    const tags = Array.isArray(idx?.tags) ? idx.tags : [];
    const hasValidAiHash =
      typeof idx?.aiTagContentSha256 === 'string' && /^[a-f0-9]{64}$/u.test(idx.aiTagContentSha256);
    const aiTags = hasValidAiHash && Array.isArray(idx?.aiTags) ? idx.aiTags : [];
    const haystack = [c.pack, c.label, c.fileName, c.relPath, ...tags, ...aiTags]
      .join(' ')
      .toLowerCase();
    if (query && !haystack.includes(query)) continue;

    const itemRel =
      c.pack !== 'default' && c.relPath.startsWith(`${c.pack}/`)
        ? c.relPath.slice(c.pack.length + 1)
        : c.relPath;
    const encodedPack = encodeURIComponent(c.pack);
    const encodedId = itemRel.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    results.push({
      id: c.id,
      pack: c.pack,
      label: c.label,
      tags,
      aiTags,
      markdown: `![${c.label}](jsll-sticker://${encodedPack}/${encodedId})`,
    });
    if (results.length >= limit) break;
  }

  return { configured: true, results };
}

export function listIndexedStickers(args) {
  const { configured, rootReal, rootIdentity } = resolveConfiguredRoot();
  if (!configured || !rootReal || !rootIdentity) {
    return { configured: false, entries: [], emptyHint: UNCONFIGURED_HINT };
  }
  const scan = scanCandidates(rootReal, rootIdentity);
  const { candidates, diagnostics } = scan;
  const indexDoc = syncOfflineIndex(rootReal, rootIdentity, scan);
  const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
  const packFilter = typeof args?.pack === 'string' ? args.pack.trim().toLowerCase() : '';
  const includePreview = args?.includePreview === true;
  const previewLimit = Math.max(1, Math.min(40, Number.isFinite(Number(args?.limit)) ? Math.floor(Number(args.limit)) : 20));

  let entries = Object.values(indexDoc.entries)
    .map((item) => {
      const hasValidAiHash =
        typeof item?.aiTagContentSha256 === 'string' && /^[a-f0-9]{64}$/u.test(item.aiTagContentSha256);
      if (hasValidAiHash) {
        return item;
      }
      const sanitized = { ...item, aiTags: [] };
      delete sanitized.aiTagContentSha256;
      return sanitized;
    })
    .filter((item) => {
      if (packFilter && item.pack.toLowerCase() !== packFilter) return false;
      if (!query) return true;
      const text = [item.relPath, item.pack, item.label, item.fileName, ...(item.tags ?? []), ...(item.aiTags ?? [])]
        .join(' ')
        .toLowerCase();
      return text.includes(query);
    });

  let previewTruncated = false;
  if (includePreview) {
    previewTruncated = entries.length > previewLimit;
    let previewBytes = 0;
    const PREVIEW_IMAGE_LIMIT = 512 * 1024;
    const PREVIEW_TOTAL_LIMIT = 8 * 1024 * 1024;
    entries = entries.slice(0, previewLimit).map((item) => {
      if (previewBytes >= PREVIEW_TOTAL_LIMIT) {
        previewTruncated = true;
        return item;
      }
      const resolved = resolveStickerFile({ id: item.id, includeDataBase64: true });
      if (!resolved?.dataBase64 || (typeof resolved.bytes === 'number' && resolved.bytes > PREVIEW_IMAGE_LIMIT)) {
        return item;
      }
      previewBytes += resolved.bytes;
      return {
        ...item,
        thumbnailDataUrl: `data:${resolved.mimeType};base64,${resolved.dataBase64}`,
        contentSha256: resolved.contentSha256,
      };
    });
  }

  return {
    configured: true,
    entries,
    diagnostics,
    directoryKey: stickerDirectoryKey(rootReal, rootIdentity),
    scanTruncated: scan.truncated,
    packFilter: packFilter || null,
    ...(includePreview ? { previewIncluded: true, previewTruncated } : {}),
    ...(scan.truncated ? { truncationHint: TRUNCATION_HINT } : {}),
    ...(candidates.length ? {} : { emptyHint: EMPTY_DIR_HINT }),
  };
}

export function updateStickerTags(args) {
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (!id) {
    throw new Error('缺少表情 id');
  }
  const expectedDirectoryKey =
    typeof args?.expectedDirectoryKey === 'string' ? args.expectedDirectoryKey.trim() : '';
  if (!expectedDirectoryKey) {
    throw new Error('缺少表情目录校验令牌，请刷新索引后再保存标签。');
  }
  const rawTags = Array.isArray(args?.tags) ? args.tags : [];
  const tags = [...new Set(rawTags.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean))];
  const indexDoc = readStoredIndex();
  const { rootReal, rootIdentity } = resolveConfiguredRoot();
  if (
    !matchesStoredDirectoryStrict(indexDoc, rootReal, rootIdentity) ||
    stickerDirectoryKey(rootReal, rootIdentity) !== expectedDirectoryKey
  ) {
    throw new Error('表情目录已变更，请刷新索引后再保存标签。');
  }
  if (!indexDoc.entries[id]) {
    throw new Error(`未找到表情索引项：${id}`);
  }
  indexDoc.stickerDirIdentity = rootIdentity;
  indexDoc.entries[id] = { ...indexDoc.entries[id], tags };
  indexDoc.updatedAt = new Date().toISOString();
  writeStoredIndex(indexDoc);
  return { updated: true, entry: indexDoc.entries[id] };
}

export function setAiTags(args) {
  const items = Array.isArray(args?.items) ? args.items : [];
  const expectedDirectoryKey =
    typeof args?.expectedDirectoryKey === 'string' ? args.expectedDirectoryKey.trim() : '';
  const requireContentHash = args?.requireContentHash === true;
  const mergeWithExisting = args?.merge === true;
  const indexDoc = readStoredIndex();
  const { rootReal, rootIdentity } = resolveConfiguredRoot();
  if (
    !expectedDirectoryKey ||
    !matchesStoredDirectoryStrict(indexDoc, rootReal, rootIdentity) ||
    stickerDirectoryKey(rootReal, rootIdentity) !== expectedDirectoryKey
  ) {
    return { updatedCount: 0, directoryChanged: true };
  }
  indexDoc.stickerDirIdentity = rootIdentity;
  let updatedCount = 0;
  let staleCount = 0;
  const pendingWrites = [];
  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || !indexDoc.entries[id]) continue;
    const expectedSha256 =
      typeof item?.expectedSha256 === 'string' ? item.expectedSha256.trim().toLowerCase() : '';
    let verifiedSha256;
    if (requireContentHash || expectedSha256.length > 0) {
      if (!/^[a-f0-9]{64}$/u.test(expectedSha256)) {
        staleCount += 1;
        continue;
      }
      const liveHashRes = readBoundStickerContentHash(rootReal, rootIdentity, id);
      if (liveHashRes.status !== 'ok' || liveHashRes.sha256 !== expectedSha256) {
        staleCount += 1;
        continue;
      }
      verifiedSha256 = expectedSha256;
    } else {
      const liveHashRes = readBoundStickerContentHash(rootReal, rootIdentity, id);
      if (liveHashRes.status !== 'ok') {
        staleCount += 1;
        continue;
      }
      verifiedSha256 = liveHashRes.sha256;
    }
    const rawAiTags = Array.isArray(item.aiTags) ? item.aiTags : [];
    const aiTags = [...new Set(rawAiTags.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean))];
    pendingWrites.push({ id, aiTags, expectedSha256: verifiedSha256 });
  }
  for (const writeItem of pendingWrites) {
    const commitHashRes = readBoundStickerContentHash(rootReal, rootIdentity, writeItem.id);
    if (commitHashRes.status !== 'ok' || commitHashRes.sha256 !== writeItem.expectedSha256) {
      staleCount += 1;
      continue;
    }
    const previousAiTags = Array.isArray(indexDoc.entries[writeItem.id]?.aiTags)
      ? indexDoc.entries[writeItem.id].aiTags.filter((tag) => typeof tag === 'string')
      : [];
    const nextAiTags = mergeWithExisting
      ? [...new Set([...previousAiTags, ...writeItem.aiTags])]
      : writeItem.aiTags;
    const nextEntry = {
      ...indexDoc.entries[writeItem.id],
      aiTags: nextAiTags,
      aiTagContentSha256: writeItem.expectedSha256,
    };
    indexDoc.entries[writeItem.id] = nextEntry;
    indexDoc.updatedAt = new Date().toISOString();
    writeStoredIndex(indexDoc);
    updatedCount += 1;
  }
  return { updatedCount, ...(staleCount > 0 ? { staleCount } : {}) };
}

function safeDecodeStickerPart(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * 表情 id 可能来自原始索引（含字面 `%20` 文件名），也可能来自一次 URI 解码后的链接。
 * 两种形态都保留并依次尝试；绝不把字面 `%20` 文件名误解码成空格导致找不到文件。
 */
export function stickerIdVariants(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return [];
  const decoded = safeDecodeStickerPart(trimmed);
  const variants = [];
  for (const candidate of [trimmed, decoded]) {
    const normalized = candidate.replace(/\\/gu, '/').replace(/^\/+/u, '');
    if (normalized && !variants.includes(normalized)) variants.push(normalized);
  }
  return variants;
}

export function resolveStickerFile(args) {
  const { configured, rootReal, rootIdentity } = resolveConfiguredRoot();
  if (!configured || !rootReal) {
    return null;
  }
  const hasExpectedKeyArg = Boolean(
    args &&
    Object.prototype.hasOwnProperty.call(args, 'expectedDirectoryKey') &&
    args.expectedDirectoryKey !== undefined,
  );
  if (hasExpectedKeyArg) {
    const expectedDirectoryKey =
      typeof args.expectedDirectoryKey === 'string' ? args.expectedDirectoryKey.trim() : '';
    const indexDoc = readStoredIndex();
    if (
      !expectedDirectoryKey ||
      !matchesStoredDirectoryStrict(indexDoc, rootReal, rootIdentity) ||
      stickerDirectoryKey(rootReal, rootIdentity) !== expectedDirectoryKey
    ) {
      return null;
    }
  }
  const rawId = typeof args?.id === 'string' ? args.id.trim() : '';
  const rawPack = typeof args?.pack === 'string' ? args.pack.trim() : '';
  const idVariants = stickerIdVariants(rawId);
  const packVariants = [...new Set([rawPack, safeDecodeStickerPart(rawPack).trim()].filter(Boolean))];
  if (
    idVariants.length === 0 ||
    idVariants.some((id) => id.includes('\0')) ||
    rawId.startsWith('/') ||
    rawId.startsWith('\\') ||
    idVariants.some((id) => id.split('/').some((seg) => seg === '..' || seg === '.'))
  ) {
    return null;
  }

  const candidateRelPaths = [];
  const pushCandidate = (value) => {
    if (value && !candidateRelPaths.includes(value)) candidateRelPaths.push(value);
  };
  for (const id of idVariants) {
    pushCandidate(id);
    if (id.startsWith('default/')) pushCandidate(id.slice('default/'.length));
    // 兼容旧版生成的 pack/pack/file 结构
    const slashIdx = id.indexOf('/');
    if (slashIdx > 0) {
      const head = id.slice(0, slashIdx);
      const tail = id.slice(slashIdx + 1);
      if (tail.startsWith(`${head}/`)) pushCandidate(tail);
    }
  }

  let resolvedRealPath = null;
  for (const relCandidate of candidateRelPaths) {
    const candidate = path.resolve(rootReal, relCandidate);
    try {
      const rp = fs.realpathSync.native(candidate);
      if (isInsideRoot(rootReal, rp, rootIdentity) && fs.statSync(rp).isFile()) {
        resolvedRealPath = rp;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  // 若未带扩展名（如 happy/smile），在合法索引候选内按 exact relPath 或 pack/label 精确匹配
  if (!resolvedRealPath) {
    const { candidates } = scanCandidates(rootReal, rootIdentity);
    const targetLowers = idVariants.map((id) => id.toLowerCase());
    const matched = candidates.find(
      (c) =>
        targetLowers.includes(c.relPath.toLowerCase()) ||
        targetLowers.includes(`${c.pack}/${c.label}`.toLowerCase()) ||
        (c.pack === 'default' && targetLowers.includes(c.label.toLowerCase())),
    );
    if (matched) {
      resolvedRealPath = matched.realPath;
    }
  }

  if (!resolvedRealPath) {
    return null;
  }

  try {
    if (!isInsideRoot(rootReal, resolvedRealPath, rootIdentity)) return null;
    const ext = path.extname(resolvedRealPath).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT.get(ext);
    if (!mimeType) return null;
    const buf = readImageBounded(resolvedRealPath, MAX_IMAGE_BYTES, { rootReal, rootIdentity });
    if (!buf || !hasValidImageMagic(buf, ext)) return null;
    const contentSha256 = createHash('sha256').update(buf).digest('hex');
    const relPath = path.relative(rootReal, resolvedRealPath).split(path.sep).join('/');
    const resolvedPack = relPath.includes('/') ? relPath.split('/')[0] : 'default';
    if (packVariants.length > 0 && !packVariants.includes(resolvedPack)) return null;
    return {
      id: relPath,
      pack: resolvedPack,
      filePath: resolvedRealPath,
      rootReal,
      rootIdentity,
      mimeType,
      bytes: buf.length,
      contentSha256,
      ...(args?.includeDataBase64 === true ? { dataBase64: buf.toString('base64') } : {}),
    };
  } catch {
    return null;
  }
}

export default {
  activate,
  deactivate,
  listStickers,
  listStickerPacks,
  searchStickers,
  listIndexedStickers,
  updateStickerTags,
  setAiTags,
  resolveStickerFile,
};
