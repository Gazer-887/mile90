import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PROTECTED_NAME_PATTERNS,
  canonicalizePath,
  deleteItem,
  isProtectedPath,
  isSameOrInside,
  pathHash,
  listChildren,
  sameIdentity,
  scanTargets,
} from './win32-disk-ops.mjs';

const { AbortController, AbortSignal } = globalThis;
const HOST_PROTECTED_ROOTS = Symbol.for('jiushililu.diskCleanup.protectedRoots');

const MAX_PLANS = 20;
const PLAN_TTL_MS = 30 * 60 * 1000;
const MAX_SCAN_ITEMS = 400;
const STALE_TEMP_LIMIT = 32;
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DORMANT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 安全缓存目录名；命中即视为可回收缓存。 */
const SAFE_CACHE_NAMES = new Map([
  ['.cache', 'cache-dir'],
  ['tmp', 'temporary-dir'],
  ['temp', 'temporary-dir'],
  ['dist', 'build-output'],
  ['build', 'build-output'],
  ['out', 'build-output'],
  ['coverage', 'test-coverage'],
  ['.turbo', 'turbo-cache'],
  ['.next', 'next-cache'],
  ['.vite', 'vite-cache'],
  ['npm-cache', 'npm-cache'],
  ['_cacache', 'npm-cache'],
  ['pnpm', 'pnpm-cache'],
  ['yarn', 'yarn-cache'],
  ['pip', 'pip-cache'],
  ['uv', 'uv-cache'],
  ['conda', 'conda-cache'],
  ['electron', 'electron-cache'],
  ['electron-builder', 'electron-builder-cache'],
]);

/** 休眠开发目录：只有超过 `dormantDays` 未触碰才可回收。 */
const DORMANT_NAMES = new Map([
  ['node_modules', { recovery: 'npm install', reason: 'node-modules' }],
  ['target', { recovery: 'cargo build', reason: 'cargo-target' }],
  ['.venv', { recovery: 'uv sync', reason: 'python-venv' }],
  ['venv', { recovery: 'python -m venv .venv', reason: 'python-venv' }],
  ['.gradle', { recovery: 'gradle build', reason: 'gradle-cache' }],
  ['.m2', { recovery: 'mvn dependency:go-offline', reason: 'maven-cache' }],
]);

const INSTALLER_PATTERN = /\.(exe|msi|msix)$/i;

let context;
let lifetime = new AbortController();
const scanPlans = new Map();
let cleaning = false;
const SCAN_CANCEL_MESSAGE = '扫描已停止，保留已发现的结果。';
const MAX_SCAN_DEADLINE_MS = 120_000;
let activeScan = null;
let scanProgress = idleScanProgress();

function idleScanProgress() {
  return {
    active: false,
    phase: 'idle',
    candidates: 0,
    checked: 0,
    found: 0,
    startedAt: null,
    cancelled: false,
  };
}

export function activate(pluginContext) {
  context = pluginContext && typeof pluginContext === 'object' ? pluginContext : undefined;
  if (lifetime.signal.aborted) lifetime = new AbortController();
}

export function deactivate() {
  context = undefined;
  scanPlans.clear();
  activeScan?.controller.abort(new Error('磁盘体检与清理已停用。'));
  activeScan = null;
  scanProgress = idleScanProgress();
  lifetime.abort(new Error('磁盘体检与清理已停用。'));
}

function resolveOptions(ctx, args) {
  const base = context && typeof context === 'object' ? context : {};
  const options = { ...base, ...ctx, getProtectedRoots: args?.[HOST_PROTECTED_ROOTS] };
  const callArgs = args && typeof args === 'object' ? args : {};
  // 界面可以在参数里显式转发单次操作超时与取消信号；只接受有限正数，防止被任意放大。
  if (Number.isFinite(Number(callArgs.timeoutMs)) && Number(callArgs.timeoutMs) >= 1000) {
    options.timeoutMs = Math.min(120_000, Number(callArgs.timeoutMs));
  }
  if (Number.isFinite(Number(callArgs.deadlineMs)) && Number(callArgs.deadlineMs) >= 10_000) {
    options.deadlineMs = Math.min(MAX_SCAN_DEADLINE_MS, Number(callArgs.deadlineMs));
  }
  if (callArgs.signal && typeof callArgs.signal === 'object') options.signal = callArgs.signal;
  return options;
}

function abortSignal(options) {
  const signals = [lifetime.signal];
  if (options.signal) signals.push(options.signal);
  return AbortSignal.any(signals);
}

function protectedContext(options) {
  return {
    baseDataDir: options.baseDataDir,
    storageDir: options.storageDir,
    protectedRoots: [...options.protectedRoots ?? [], ...options.getProtectedRoots?.() ?? []],
    homedir: options.homedir || os.homedir(),
    platform: process.platform,
  };
}

function normalizeDormantDays(value) {
  return Number.isFinite(value) && value >= 0 ? Number(value) : DEFAULT_DORMANT_DAYS;
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * 盘符简写归一化：`D` / `D:` → `D:\`，`D:folder` → `D:\folder`。
 * 只做语法补全，不校验路径是否存在；非法输入原样交给后续校验。
 */
export function normalizeTargetDir(raw) {
  let value = text(raw).replace(/^"(.*)"$/u, '$1').replace(/^'(.*)'$/u, '$1').trim();
  if (/^[a-zA-Z]$/u.test(value)) return `${value.toUpperCase()}:\\`;
  if (/^[a-zA-Z]:$/u.test(value)) return `${value[0].toUpperCase()}:\\`;
  if (/^[a-zA-Z]:[^\\/]/u.test(value)) return `${value[0].toUpperCase()}:\\${value.slice(2)}`;
  return value;
}

function beginScan(options) {
  const controller = new AbortController();
  const merged = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const session = { controller, signal: merged, startedAt: Date.now() };
  activeScan = session;
  scanProgress = {
    active: true,
    phase: '准备中',
    candidates: 0,
    checked: 0,
    found: 0,
    startedAt: new Date().toISOString(),
    cancelled: false,
  };
  return session;
}

function finishScan(session, cancelled = false) {
  if (activeScan === session) activeScan = null;
  scanProgress = {
    ...scanProgress,
    active: false,
    phase: cancelled ? '已停止' : '完成',
    cancelled: scanProgress.cancelled || cancelled,
  };
}

function updateScanProgress(patch) {
  scanProgress = { ...scanProgress, ...patch };
}

function scanDeadlineExceeded(session, options) {
  const deadline = Number.isFinite(Number(options.deadlineMs))
    ? Math.max(10_000, Number(options.deadlineMs))
    : MAX_SCAN_DEADLINE_MS;
  return Date.now() - session.startedAt > deadline;
}

async function* scanCandidates(candidates, session, { deadlineMs, ...options }) {
  const { signal } = session;
  // 每个候选独立返回结果，停止时仍可使用已完成的快照。限制同时启动的探测进程数。
  const concurrency = 4;
  for (let start = 0; start < candidates.length; start += concurrency) {
    if (!signal.aborted && scanDeadlineExceeded(session, { deadlineMs })) {
      session.controller.abort(new Error('扫描时间过长，已保留已发现的结果。'));
    }
    signal.throwIfAborted();
    const batch = candidates.slice(start, start + concurrency);
    const scans = await Promise.allSettled(batch.map(({ path }) => scanTargets([path], { ...options, signal })));
    for (const [offset, scan] of scans.entries()) {
      if (scan.status === 'fulfilled') yield [batch[offset], scan.value[0], start + offset + 1];
    }
    signal.throwIfAborted();
    const failed = scans.find((scan) => scan.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

function isAbortError(error) {
  return Boolean(error) && (
    error.name === 'AbortError' ||
    error.code === 'ABORT_ERR' ||
    error.code === 'ERR_ABORTED'
  );
}

function cancelledPlan(mode, items, extra = {}) {
  return storePlan(mode, items, {
    ...extra,
    cancelled: true,
    message: SCAN_CANCEL_MESSAGE,
  });
}

/** 取消正在进行的扫描；结果会以“已保留已扫描到的项目”返回。 */
export function cancelScan() {
  if (!activeScan) return { cancelled: false };
  scanProgress = { ...scanProgress, cancelled: true, phase: '正在停止' };
  activeScan.controller.abort(new Error(SCAN_CANCEL_MESSAGE));
  return { cancelled: true };
}

/** 实时扫描进度（供界面轮询；不阻塞主流程）。 */
export function scanStatus() {
  return { ...scanProgress };
}

function makePlanId() {
  return `dc-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
}

function makeItemId(canonicalPath, index) {
  return `${pathHash(canonicalPath).slice(0, 16)}-${index}`;
}

function makeItem(fields) {
  const eligible = fields.eligible === true;
  const tier = fields.tier || 'protected';
  return {
    id: fields.id,
    path: fields.path,
    name: fields.name,
    rootType: fields.rootType || 'directory',
    tier,
    reason: fields.reason ?? null,
    recoveryCommand: fields.recoveryCommand ?? null,
    eligible,
    selectable: eligible && tier !== 'protected',
    logicalBytes: fields.aggregate?.logicalBytes ?? fields.logicalBytes ?? 0,
    reclaimableBytes: eligible
      ? (fields.aggregate?.reclaimableBytes ?? fields.reclaimableBytes ?? 0)
      : 0,
    externalLinkBytes: fields.aggregate?.externalLinkBytes ?? 0,
    fileCount: fields.aggregate?.fileCount ?? 0,
    uniqueFiles: fields.aggregate?.uniqueFiles ?? 0,
    skippedReparsePoints: fields.aggregate?.skippedReparsePoints ?? 0,
    skippedProtected: fields.aggregate?.skippedProtected ?? 0,
    truncated: fields.aggregate?.truncated ?? false,
    fingerprint: fields.aggregate?.fingerprint ?? null,
    lastActivityMs: Number.isFinite(fields.lastActivityMs) ? fields.lastActivityMs : null,
    identity: fields.identity ?? null,
    isReparse: fields.isReparse === true,
    protectionReason: fields.protectionReason ?? null,
  };
}

function computeTotals(items) {
  const eligible = items.filter((item) => item.eligible && item.tier !== 'protected');
  return {
    itemCount: items.length,
    eligibleCount: eligible.length,
    logicalBytes: eligible.reduce((sum, item) => sum + item.logicalBytes, 0),
    reclaimableBytes: eligible.reduce((sum, item) => sum + item.reclaimableBytes, 0),
    fileCount: eligible.reduce((sum, item) => sum + item.fileCount, 0),
  };
}

function prunePlans(now) {
  for (const [planId, plan] of scanPlans) {
    if (now - plan.createdAt > PLAN_TTL_MS) scanPlans.delete(planId);
  }
  while (scanPlans.size >= MAX_PLANS) {
    const oldest = scanPlans.keys().next().value;
    if (oldest === undefined) break;
    scanPlans.delete(oldest);
  }
}

function storePlan(mode, items, extra = {}) {
  const createdAt = Date.now();
  prunePlans(createdAt);
  const planId = makePlanId();
  const totals = computeTotals(items);
  scanPlans.set(planId, {
    createdAt,
    mode,
    itemsById: new Map(items.map((item) => [item.id, { ...item }])),
    directConfirmIds: new Set(),
    totals,
    cancelled: extra.cancelled === true,
  });
  return {
    ok: true,
    status: 'ok',
    planId,
    createdAt,
    mode,
    items: items.map((item) => {
      const publicItem = { ...item };
      delete publicItem.fingerprint;
      return publicItem;
    }),
    totals,
    skippedReparsePoints: extra.skippedReparsePoints ?? 0,
    skippedProtected: extra.skippedProtected ?? 0,
    truncated: extra.truncated === true,
    cancelled: extra.cancelled === true,
    ...(extra.message ? { message: extra.message } : {}),
  };
}

function classForCacheName(name) {
  return SAFE_CACHE_NAMES.get(name) ?? null;
}

function lastActivityOf(aggregate, stat) {
  const fromAggregate = Number.isFinite(aggregate?.lastWriteTimeMs) ? aggregate.lastWriteTimeMs : 0;
  const fromStat = stat && Number.isFinite(Number(stat.mtimeMs)) ? Number(stat.mtimeMs) : 0;
  return Math.max(fromAggregate, fromStat) || null;
}

/**
 * 深度扫描指定目录：只识别已知缓存/休眠开发目录，其余目录不扫描。
 * 支持盘符简写、取消与实时进度；取消时返回已扫描到的项目而不是丢弃结果。
 */
export async function scanDirectory(args = {}, ctx) {
  const baseOptions = resolveOptions(ctx, args);
  const session = beginScan(baseOptions);
  const options = { ...baseOptions, signal: session.signal };
  const signal = abortSignal(options);
  const items = [];
  let skippedReparsePoints = 0;
  let skippedProtected = 0;
  let listing = null;
  try {
    const targetDirRaw = text(args?.targetDir);
    if (!targetDirRaw) throw new Error('请先选择要扫描的目录。');
    const normalizedRequest = normalizeTargetDir(targetDirRaw);
    if (normalizedRequest.includes('\0')) throw new Error('目录路径含无法识别的字符，请重新选择。');
    const targetDir = canonicalizePath(normalizedRequest);
    if (!targetDir) throw new Error('请选择完整的本地目录路径，例如 D:\\。');
    const dormantDays = normalizeDormantDays(options.dormantDays);
    const now = Date.now();
    const protectionCtx = protectedContext(options);

    updateScanProgress({ phase: '读取目录', candidates: 0, checked: 0, found: 0 });
    const rootProtection = isProtectedPath(targetDir, protectionCtx);
    if (isPrivateRoot(rootProtection)) return protectedPlan(targetDir, rootProtection.reason);

    listing = await listChildren(targetDir, MAX_SCAN_ITEMS, { signal, timeoutMs: options.timeoutMs });
    signal.throwIfAborted();
    if (!listing) throw new Error('无法读取该目录，请检查目录是否存在并有读取权限。');
    const actualProtection = isProtectedPath(listing.path, protectionCtx);
    if (isPrivateRoot(actualProtection)) return protectedPlan(listing.path, actualProtection.reason);

    const candidates = [];
    for (const entry of listing.entries) {
      signal.throwIfAborted();
      if (scanDeadlineExceeded(session, options)) {
        session.controller.abort(new Error('扫描时间过长，已保留已发现的结果。'));
        signal.throwIfAborted();
      }
      if (entry.isReparse) { skippedReparsePoints += 1; continue; }
      const child = canonicalizePath(path.join(listing.path, entry.name));
      if (!child) continue;
      const protection = isProtectedPath(child, protectionCtx);
      if (protection.protected) {
        skippedProtected += 1;
        items.push(protectedItem(child, entry.name, protection.reason, items.length));
        continue;
      }
      const lower = entry.name.toLowerCase();
      const kind = entry.isDirectory
        ? (SAFE_CACHE_NAMES.has(lower) ? 'safe-cache' : (DORMANT_NAMES.has(lower) ? 'dormant' : null))
        : (INSTALLER_PATTERN.test(entry.name) ? 'installer' : null);
      if (!kind) continue;
      if (containsProtectedRoot(child, protectionCtx)) {
        skippedProtected += 1;
        items.push(protectedItem(child, entry.name, 'protected-root', items.length));
        continue;
      }
      candidates.push({ path: child, name: entry.name, kind, lastActivityMs: entry.lastWriteTimeMs });
    }

    updateScanProgress({ phase: '统计候选', candidates: candidates.length, found: items.length });
    if (candidates.length > 0) {
      const scans = scanCandidates(candidates, session, {
        maxEntries: 12_000,
        maxDepth: 20,
        protectedPatterns: PROTECTED_NAME_PATTERNS,
        deadlineMs: options.deadlineMs,
        timeoutMs: options.timeoutMs,
      });
      for await (const [candidate, result, checked] of scans) {
        updateScanProgress({ phase: '核对占用', checked, found: items.length });
        if (!result || result.error) continue;
        if (result.rootIsReparse) {
          skippedReparsePoints += 1;
          continue;
        }
        skippedReparsePoints += Number(result.skippedReparsePoints) || 0;
        skippedProtected += Number(result.skippedProtected) || 0;
        if (!canCleanResult(result, protectionCtx)) {
          items.push(protectedItem(candidate.path, candidate.name, 'unsafe-contents', items.length, result));
          continue;
        }
        const lastActivityMs = lastActivityOf(result, { mtimeMs: candidate.lastActivityMs });
        const ageMs = now - (lastActivityMs ?? now);
        if (candidate.kind === 'safe-cache') {
          items.push(makeItem({
            id: makeItemId(candidate.path, items.length),
            path: candidate.path,
            name: candidate.name,
            rootType: 'directory',
            tier: 'safe-cache',
            reason: classForCacheName(candidate.name.toLowerCase()) || 'cache-dir',
            eligible: true,
            aggregate: result,
            lastActivityMs,
            identity: normalizeIdentity(result.identity),
          }));
          continue;
        }
        if (candidate.kind === 'dormant') {
          const meta = DORMANT_NAMES.get(candidate.name.toLowerCase());
          const dormant = ageMs >= dormantDays * DAY_MS;
          items.push(makeItem({
            id: makeItemId(candidate.path, items.length),
            path: candidate.path,
            name: candidate.name,
            rootType: 'directory',
            tier: 'dormant-dev',
            reason: dormant ? meta.reason : 'not-yet-dormant',
            recoveryCommand: meta.recovery,
            eligible: dormant,
            aggregate: result,
            lastActivityMs,
            identity: normalizeIdentity(result.identity),
          }));
          continue;
        }
        const dormant = ageMs >= dormantDays * DAY_MS;
        if (!dormant) continue;
        items.push(makeItem({
          id: makeItemId(candidate.path, items.length),
          path: candidate.path,
          name: candidate.name,
          rootType: 'file',
          tier: 'dormant-dev',
          reason: 'old-installer',
          eligible: true,
          aggregate: result,
          lastActivityMs,
          identity: normalizeIdentity(result.identity),
        }));
      }
    }

    updateScanProgress({ phase: '整理结果', found: items.length });
    return storePlan('deep', items, {
      skippedReparsePoints,
      skippedProtected,
      truncated: listing.truncated,
    });
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      const reasonText = signal.reason instanceof Error ? signal.reason.message : '';
      const userCancelled = scanProgress.cancelled || reasonText === SCAN_CANCEL_MESSAGE;
      const deadlineReached = reasonText.includes('扫描时间过长');
      if (!userCancelled && !deadlineReached) throw signal.reason ?? error;
      return cancelledPlan('deep', items, {
        skippedReparsePoints,
        skippedProtected,
        truncated: listing?.truncated === true,
        message: deadlineReached ? '扫描时间过长，已保留已发现的结果。' : SCAN_CANCEL_MESSAGE,
      });
    }
    throw error;
  } finally {
    finishScan(session, scanProgress.cancelled);
  }
}

function isPrivateRoot(protection) {
  return protection.protected && !['drive-root', 'user-profile-root'].includes(protection.reason);
}

function containsProtectedRoot(target, options) {
  return [options.baseDataDir, options.storageDir, ...options.protectedRoots ?? []]
    .some((root) => isSameOrInside(root, target));
}

function protectedItem(target, name, reason, index, aggregate) {
  return makeItem({
    id: makeItemId(target, index), path: target, name,
    rootType: aggregate?.isDirectory === false ? 'file' : 'directory',
    tier: 'protected', reason, protectionReason: reason, aggregate,
  });
}

function protectedPlan(target, reason) {
  return storePlan('deep', [protectedItem(target, path.basename(target), reason, 0)], { skippedProtected: 1 });
}

function canCleanResult(result, options) {
  const canonical = result.canonicalPath ?? result.path;
  return typeof result.fingerprint === 'string' && normalizeIdentity(result.identity) !== null
    && !result.rootIsReparse && !result.truncated && !result.skippedReparsePoints && !result.skippedProtected
    && !isProtectedPath(canonical, options).protected && !containsProtectedRoot(canonical, options);
}

function normalizeIdentity(identity) {
  if (!identity || typeof identity !== 'object'
    || ![identity.volumeSerial, identity.fileIndexHigh, identity.fileIndexLow].every(Number.isSafeInteger)) return null;
  return {
    volumeSerial: Number(identity.volumeSerial),
    fileIndexHigh: Number(identity.fileIndexHigh),
    fileIndexLow: Number(identity.fileIndexLow),
    numberOfLinks: Number(identity.numberOfLinks ?? 1),
  };
}

function cacheRootCandidates() {
  const list = [];
  const local = text(process.env.LOCALAPPDATA);
  const roaming = text(process.env.APPDATA);
  const home = os.homedir();
  const add = (candidate, reason) => {
    if (candidate) list.push({ path: candidate, reason });
  };
  if (local) {
    add(path.join(local, 'npm-cache', '_cacache'), 'npm-cache');
    add(path.join(local, 'pnpm', 'store'), 'pnpm-cache');
    add(path.join(local, 'pnpm', 'cache'), 'pnpm-cache');
    add(path.join(local, 'Yarn', 'Cache'), 'yarn-cache');
    add(path.join(local, 'pip', 'Cache'), 'pip-cache');
    add(path.join(local, 'uv', 'cache'), 'uv-cache');
    add(path.join(local, 'electron', 'Cache'), 'electron-cache');
    add(path.join(local, 'electron-builder', 'Cache'), 'electron-builder-cache');
    add(path.join(local, 'conda', 'conda', 'pkgs'), 'conda-cache');
  }
  if (roaming) add(path.join(roaming, 'npm-cache', '_cacache'), 'npm-cache');
  add(path.join(home, 'anaconda3', 'pkgs'), 'conda-cache');
  add(path.join(home, 'miniconda3', 'pkgs'), 'conda-cache');
  const seen = new Set();
  return list.filter((candidate) => {
    const canonical = canonicalizePath(candidate.path);
    if (!canonical) return false;
    const key = canonical.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    candidate.path = canonical;
    return true;
  });
}

async function collectStaleTempCandidates(protectionCtx, now, options) {
  const tempDir = canonicalizePath(os.tmpdir());
  const candidates = [];
  let skippedReparsePoints = 0;
  let skippedProtected = 0;
  if (!tempDir || isProtectedPath(tempDir, protectionCtx).protected) {
    return { candidates, skippedReparsePoints, skippedProtected };
  }
  const listing = await listChildren(tempDir, MAX_SCAN_ITEMS, options);
  if (!listing || isProtectedPath(listing.path, protectionCtx).protected) {
    return { candidates, skippedReparsePoints, skippedProtected };
  }
  for (const entry of listing.entries) {
    if (entry.isReparse) { skippedReparsePoints += 1; continue; }
    const child = canonicalizePath(path.join(listing.path, entry.name));
    if (!child) continue;
    if (isProtectedPath(child, protectionCtx).protected || containsProtectedRoot(child, protectionCtx)) {
      skippedProtected += 1;
      continue;
    }
    if (now - entry.lastWriteTimeMs < STALE_TEMP_MS) continue;
    candidates.push({ path: child, name: entry.name, kind: 'temp', lastActivityMs: entry.lastWriteTimeMs });
    if (candidates.length >= STALE_TEMP_LIMIT) break;
  }
  return { candidates, skippedReparsePoints, skippedProtected };
}

async function quickScan(options) {
  const session = beginScan(options);
  const scanOptions = { ...options, signal: session.signal };
  const signal = abortSignal(scanOptions);
  const now = Date.now();
  const protectionCtx = protectedContext(scanOptions);
  const items = [];
  let skippedReparsePoints = 0;
  let skippedProtected = 0;
  try {
    updateScanProgress({ phase: '收集缓存位置', candidates: 0, checked: 0, found: 0 });
    const temp = await collectStaleTempCandidates(protectionCtx, now, { signal, timeoutMs: scanOptions.timeoutMs });
    signal.throwIfAborted();
    const candidates = [...temp.candidates];
    const rootReasons = new Map(candidates.map((candidate) => [candidate.path, 'stale-temp']));

    for (const root of cacheRootCandidates()) {
      if (isProtectedPath(root.path, protectionCtx).protected || containsProtectedRoot(root.path, protectionCtx)) continue;
      candidates.push({ path: root.path, name: path.basename(root.path), kind: 'cache-root' });
      rootReasons.set(root.path, root.reason);
    }

    skippedReparsePoints = temp.skippedReparsePoints;
    skippedProtected = temp.skippedProtected;
    updateScanProgress({ phase: '统计候选', candidates: candidates.length, checked: 0, found: 0 });
    if (candidates.length > 0) {
      const scans = scanCandidates(candidates, session, {
        maxEntries: 6_000,
        maxDepth: 24,
        protectedPatterns: PROTECTED_NAME_PATTERNS,
        deadlineMs: scanOptions.deadlineMs,
        timeoutMs: scanOptions.timeoutMs,
      });
      for await (const [candidate, result, checked] of scans) {
        updateScanProgress({ phase: '核对占用', checked, found: items.length });
        if (!result || result.error) continue;
        if (result.rootIsReparse) {
          skippedReparsePoints += 1;
          continue;
        }
        skippedReparsePoints += Number(result.skippedReparsePoints) || 0;
        skippedProtected += Number(result.skippedProtected) || 0;
        if (!canCleanResult(result, protectionCtx)) {
          items.push(protectedItem(candidate.path, candidate.name, 'unsafe-contents', items.length, result));
          continue;
        }
        const lastActivityMs = lastActivityOf(result, { mtimeMs: candidate.lastActivityMs });
        items.push(makeItem({
          id: makeItemId(candidate.path, items.length),
          path: candidate.path,
          name: candidate.name,
          rootType: result.isDirectory ? 'directory' : 'file',
          tier: 'safe-cache',
          reason: rootReasons.get(candidate.path) || 'cache-dir',
          eligible: true,
          aggregate: result,
          lastActivityMs,
          identity: normalizeIdentity(result.identity),
        }));
      }
    }

    updateScanProgress({ phase: '整理结果', found: items.length });
    return storePlan('quick', items, { skippedReparsePoints, skippedProtected });
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      const reasonText = signal.reason instanceof Error ? signal.reason.message : '';
      const userCancelled = scanProgress.cancelled || reasonText === SCAN_CANCEL_MESSAGE;
      const deadlineReached = reasonText.includes('扫描时间过长');
      if (!userCancelled && !deadlineReached) throw signal.reason ?? error;
      return cancelledPlan('quick', items, {
        skippedReparsePoints,
        skippedProtected,
        message: deadlineReached ? '扫描时间过长，已保留已发现的结果。' : SCAN_CANCEL_MESSAGE,
      });
    }
    throw error;
  } finally {
    finishScan(session, scanProgress.cancelled);
  }
}

/**
 * Agent 工具 `scan_disk`：quick 默认；deep 需要 targetDir。
 */
export async function scanDisk(args = {}, ctx) {
  const options = resolveOptions(ctx, args);
  if (args?.mode === 'deep') return scanDirectory({ ...args, targetDir: args?.targetDir }, options);
  return quickScan(options);
}

function rejection(id, item, reason, extra = {}) {
  return {
    id,
    path: item?.path ?? null,
    status: 'rejected',
    reason,
    tier: item?.tier ?? null,
    itemBytes: item?.reclaimableBytes ?? 0,
    ...extra,
  };
}

function driveRootOf(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const root = path.parse(targetPath).root;
  return root && root !== targetPath ? root : path.dirname(targetPath);
}

function withTimeout(promise, timeoutMs, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function driveFreeBytes(root) {
  const stats = await withTimeout(statfs(root).catch(() => null), 1500, null);
  if (!stats) return null;
  const blockSize = Number(stats.bsize);
  const available = Number(stats.bavail);
  if (!Number.isFinite(blockSize) || !Number.isFinite(available)) return null;
  return blockSize * available;
}

async function cleanupItem(item, itemId, options) {
  const signal = abortSignal(options);
  const protectionCtx = protectedContext(options);
  const protection = isProtectedPath(item.path, protectionCtx);
  if (protection.protected || containsProtectedRoot(item.path, protectionCtx) || item.tier === 'protected') {
    return rejection(itemId, item, 'protected', {
      protectionReason: protection.reason ?? item.protectionReason ?? 'protected',
    });
  }
  if (!item.eligible) return rejection(itemId, item, 'not-eligible');
  if (!item.identity) return rejection(itemId, item, 'identity-unavailable');
  if (typeof options.trashPath !== 'function') return rejection(itemId, item, 'recycle-bin-unavailable');

  const [fresh] = await scanTargets([item.path], {
    maxEntries: 12_000, maxDepth: 24, signal, timeoutMs: options.timeoutMs,
  });
  if (!fresh || fresh.error) return rejection(itemId, item, 'missing');
  if (fresh.rootIsReparse) return rejection(itemId, item, 'reparse-point');
  if (!sameIdentity(fresh.identity, item.identity)) return rejection(itemId, item, 'identity-mismatch');
  if (!canCleanResult(fresh, protectedContext(options)) || fresh.fingerprint !== item.fingerprint) {
    return rejection(itemId, item, 'item-changed');
  }

  const driveType = Number(fresh.driveType);
  const quotaOverride = options.recycleQuotaBytes;
  const quotaBytes = quotaOverride === null
    ? null
    : (quotaOverride !== undefined && Number.isFinite(Number(quotaOverride))
      ? Number(quotaOverride)
      : (fresh.recycleQuotaBytes === null || fresh.recycleQuotaBytes === undefined
        ? null
        : Number(fresh.recycleQuotaBytes)));
  const itemBytes = fresh.logicalBytes;
  const quotaExceeded = driveType !== 3
    || quotaBytes === 0 || (quotaBytes !== null && itemBytes > quotaBytes);

  if (options.permanentConfirm === true) {
    if (item.tier !== 'safe-cache') {
      return rejection(itemId, item, 'permanent-not-allowed');
    }
    // 永久删除只作为回收站不可用/配额不足时的显式降级路径。
    if (!quotaExceeded) {
      return rejection(itemId, item, 'permanent-not-needed');
    }
    const deleted = await deleteItem({
      path: item.path,
      fingerprint: item.fingerprint,
      maxEntries: 12_000,
      maxDepth: 24,
      signal,
      timeoutMs: options.timeoutMs,
    });
    if (!deleted.ok) {
      const deletedFiles = deleted.deletedFiles ?? 0;
      const deletedDirs = deleted.deletedDirs ?? 0;
      return {
        ...rejection(itemId, item, deleted.reason || 'delete-failed'),
        status: deletedFiles > 0 || deletedDirs > 0 ? 'partial' : 'rejected',
        deletedFiles,
        deletedDirs,
      };
    }
    return {
      id: itemId,
      path: item.path,
      status: 'deleted',
      reason: null,
      tier: item.tier,
      itemBytes: item.reclaimableBytes,
      bytesFreed: item.reclaimableBytes,
      deletedFiles: deleted.deletedFiles ?? 0,
      deletedDirs: deleted.deletedDirs ?? 0,
      skippedReparsePoints: deleted.skippedReparsePoints ?? 0,
      skippedProtected: deleted.skippedProtected ?? 0,
      partial: deleted.partial === true,
      warning: deleted.warning ?? null,
    };
  }

  if (quotaExceeded) {
    const unavailable = driveType !== 3 || quotaBytes === 0;
    const reason = unavailable ? 'recycle-bin-unavailable' : 'recycle-bin-quota-exceeded';
    if (item.tier !== 'safe-cache') return rejection(itemId, item, reason, { itemBytes, quotaBytes });
    return {
      id: itemId,
      path: item.path,
      status: 'requires-direct-confirm',
      reason,
      tier: item.tier,
      itemBytes,
      quotaBytes: unavailable ? null : quotaBytes,
    };
  }

  try {
    signal.throwIfAborted();
    await options.trashPath(item.path);
  } catch (error) {
    return rejection(itemId, item, 'trash-failed', { message: error instanceof Error ? error.message : String(error) });
  }

  try {
    await lstat(item.path);
    return rejection(itemId, item, 'trash-path-remains');
  } catch (error) {
    if (error?.code !== 'ENOENT') return rejection(itemId, item, 'trash-unverified');
  }
  return {
    id: itemId,
    path: item.path,
    status: 'trashed',
    reason: null,
    tier: item.tier,
    itemBytes,
    bytesTrashed: itemBytes,
  };
}

/**
 * 执行已扫描清单。只接受 `scanPlans` 中存在的 planId + itemIds，绝不接受任意路径。
 */
export async function executeCleanup(args = {}, ctx) {
  const options = resolveOptions(ctx, args);
  const planId = text(args?.planId);
  if (!planId) throw new Error('请先完成一次体检，再执行清理。');
  const rawIds = Array.isArray(args?.itemIds) ? args.itemIds : [];
  const itemIds = [...new Set(rawIds.filter((value) => typeof value === 'string' && value.trim()))];
  if (itemIds.length === 0) throw new Error('请先勾选要清理的项目。');

  const plan = scanPlans.get(planId);
  if (!plan) {
    return {
      ok: false,
      status: 'rejected',
      planId,
      reason: 'plan-not-found',
      results: [],
      totals: emptyExecutionTotals(),
    };
  }
  if (Date.now() - plan.createdAt > PLAN_TTL_MS) {
    scanPlans.delete(planId);
    return {
      ok: false,
      status: 'rejected',
      planId,
      reason: 'plan-expired',
      results: [],
      totals: emptyExecutionTotals(),
    };
  }

  const executionOptions = { ...options, signal: abortSignal(options), permanentConfirm: args?.permanentConfirm === true };
  if (cleaning) return { ok: false, status: 'rejected', planId, reason: 'cleanup-in-progress', results: [] };
  const driveRoots = [...new Set(itemIds
    .map((itemId) => plan.itemsById.get(itemId)?.path)
    .filter(Boolean)
    .map(driveRootOf)
    .filter(Boolean))];
  const freeBefore = new Map();
  const results = [];
  const driveSpace = [];
  cleaning = true;
  try {
    for (const root of driveRoots) freeBefore.set(root, await driveFreeBytes(root));
    for (const itemId of itemIds) {
      const item = plan.itemsById.get(itemId);
      if (!item) {
        results.push(rejection(itemId, null, 'item-not-found'));
        continue;
      }
      const pending = plan.directConfirmIds.delete(itemId);
      if (executionOptions.permanentConfirm && !pending) {
        results.push(rejection(itemId, item, 'permanent-not-requested'));
        continue;
      }
      try {
        const result = await cleanupItem(item, itemId, executionOptions);
        if (result.status === 'requires-direct-confirm') plan.directConfirmIds.add(itemId);
        if (result.status === 'trashed' || result.status === 'deleted') plan.itemsById.delete(itemId);
        results.push(result);
      } catch (error) {
        results.push({
          id: itemId,
          path: item.path,
          status: 'error',
          reason: 'execution-error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const root of driveRoots) {
      const afterBytes = await driveFreeBytes(root);
      const beforeBytes = freeBefore.get(root) ?? null;
      driveSpace.push({
        root,
        beforeBytes,
        afterBytes,
        deltaBytes: beforeBytes !== null && afterBytes !== null ? afterBytes - beforeBytes : null,
      });
    }
  } finally {
    cleaning = false;
  }

  const totals = emptyExecutionTotals();
  for (const result of results) {
    totals.requested += 1;
    if (result.status === 'deleted') {
      totals.deleted += 1;
      totals.bytesFreed += result.bytesFreed ?? 0;
    } else if (result.status === 'trashed') {
      totals.trashed += 1;
      totals.bytesTrashed += result.bytesTrashed ?? 0;
    } else if (result.status === 'requires-direct-confirm') {
      totals.requiresDirectConfirm += 1;
    } else if (result.status === 'partial') {
      totals.partial += 1;
    } else {
      totals.rejected += 1;
    }
  }
  return {
    ok: true,
    status: totals.requiresDirectConfirm > 0 ? 'attention' : 'ok',
    planId,
    results,
    totals,
    driveSpace,
    ...(driveSpace.length === 1
      ? {
          freeSpaceBeforeBytes: driveSpace[0].beforeBytes,
          freeSpaceAfterBytes: driveSpace[0].afterBytes,
          freeSpaceDeltaBytes: driveSpace[0].deltaBytes,
        }
      : {}),
  };
}

function emptyExecutionTotals() {
  return {
    requested: 0,
    deleted: 0,
    trashed: 0,
    rejected: 0,
    partial: 0,
    requiresDirectConfirm: 0,
    bytesFreed: 0,
    bytesTrashed: 0,
  };
}

/** 枚举本机可用盘符与剩余空间，供界面快捷选择（只读）。 */
export async function listDrives() {
  if (process.platform !== 'win32') return { ok: true, drives: [] };
  const drives = [];
  const startedAt = Date.now();
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (Date.now() - startedAt > 6000) break;
    const root = `${letter}:\\`;
    // 断开的网络盘可能在系统调用里长时间不返回，这里用短超时避免胶囊区拖垮面板。
    const exists = await withTimeout(lstat(root).then(() => true, () => false), 800, false);
    if (!exists) continue;
    const stats = await withTimeout(statfs(root).catch(() => null), 1200, null);
    let totalBytes = null;
    let freeBytes = null;
    if (stats) {
      const blockSize = Number(stats.bsize);
      const blocks = Number(stats.blocks);
      const available = Number(stats.bavail);
      if (Number.isFinite(blockSize) && Number.isFinite(blocks) && Number.isFinite(available)) {
        totalBytes = blockSize * blocks;
        freeBytes = blockSize * available;
      }
    }
    drives.push({ root, letter, totalBytes, freeBytes });
  }
  return { ok: true, drives };
}

/**
 * 在资源管理器中定位某个已扫描项目。
 * 只接受仍存在于清理计划内的 itemId，绝不接受任意路径。
 */
export function revealPlanItem(args = {}) {
  const planId = text(args?.planId);
  const itemId = text(args?.itemId);
  if (!planId || !itemId) return { ok: false, reason: 'missing-plan-item' };
  const plan = scanPlans.get(planId);
  if (!plan) return { ok: false, reason: 'plan-not-found' };
  const item = plan.itemsById.get(itemId);
  if (!item?.path) return { ok: false, reason: 'item-not-found' };
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported' };
  try {
    if (!existsSync(item.path)) return { ok: false, reason: 'missing' };
    const child = spawn('explorer.exe', [`/select,${item.path}`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {
      // 打开失败由界面给出温和提示，不在插件端抛出。
    });
    child.unref();
    return { ok: true };
  } catch {
    return { ok: false, reason: 'open-failed' };
  }
}
