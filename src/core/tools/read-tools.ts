import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { FileChange, JsonValue } from '../../shared/contracts.js';
import { validationError } from '../errors.js';
import type { PathPolicyConfig, PeerWorkspaceEntry } from '../security/path-guard.js';
import {
  isProtectedSearchEntry,
  evaluatePath,
  resolvePeerInputPath,
  type PathEvaluation,
} from '../security/path-guard.js';
import {
  getRuntimePeerWorkspaces,
  resolveRipgrepBinaryPath,
  toModelDisplayPath,
  type ToolExecutionContext,
  type ToolRuntimeOptions,
} from './file-tools.js';

/**
 * 模型侧只读检索族：list_dir / find_files / file_history。
 *
 * 三个工具共同的口径（与 search_code 一致，不新开安全模型）：
 * - 授权统一走 `gate.authorizeSearch`（带轮次/调用绑定的审批链）；
 * - 路径一律经 `evaluatePath` 复核，受保护/Vault/跨工作区按既有策略过滤；
 * - 返回给模型的路径经 `toModelDisplayPath` 转成工作区相对路径；
 * - 都有显式条目上限与截断标记，不做无界返回。
 */

const DEFAULT_LIST_DEPTH = 3;
const HARD_MAX_LIST_DEPTH = 10;
const DEFAULT_LIST_ENTRIES = 500;
const HARD_MAX_LIST_ENTRIES = 2_000;
const DEFAULT_FIND_RESULTS = 50;
const HARD_MAX_FIND_RESULTS = 200;
const DEFAULT_HISTORY_RESULTS = 20;
const HARD_MAX_HISTORY_RESULTS = 50;
const FIND_TIMEOUT_MS = 10_000;
const FIND_MAX_DEPTH = 20;

export interface ListDirEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  sizeBytes: number | null;
  modifiedAt: string | null;
  directChildCount?: number;
  children?: ListDirEntry[];
}

/** 目录树转成 JsonValue：JsonObject 需要显式索引签名，逐层转换比强转安全。 */
function toJsonEntry(entry: ListDirEntry): JsonValue {
  const base: Record<string, JsonValue> = {
    name: entry.name,
    path: entry.path,
    kind: entry.kind,
    sizeBytes: entry.sizeBytes,
    modifiedAt: entry.modifiedAt,
  };
  if (typeof entry.directChildCount === 'number') {
    base.directChildCount = entry.directChildCount;
  }
  if (entry.children) base.children = entry.children.map(toJsonEntry);
  return base;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function countVisibleDirectChildren(dir: string, workspace: string | null, policy?: PathPolicyConfig): number {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const fullPath = path.join(dir, dirent.name);
    if (isProtectedSearchEntry(fullPath, workspace, policy)) continue;
    count += 1;
  }
  return count;
}

/** 目录树遍历：跳过符号链接、过滤受保护与 Vault 路径、按条目上限截断。 */
function walkDirectory(options: {
  rootDir: string;
  workspaceRootReal: string | null;
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null;
  policy?: PathPolicyConfig;
  maxDepth: number;
  counter: { count: number; truncated: boolean };
  maxEntries: number;
}): { entries: ListDirEntry[]; directChildCount: number } {
  const { rootDir, workspaceRootReal, peerWorkspaces, policy, maxDepth, counter, maxEntries } = options;

  const walk = (dir: string, depth: number): { entries: ListDirEntry[]; directChildCount: number } => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { entries: [], directChildCount: 0 };
    }

    dirents.sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      return aDir - bDir || a.name.localeCompare(b.name);
    });

    const visibleDirents: fs.Dirent[] = [];
    for (const dirent of dirents) {
      // 符号链接与 Junction 一律跳过，避免越界与环路。
      if (dirent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, dirent.name);
      if (isProtectedSearchEntry(fullPath, workspaceRootReal, policy)) continue;
      visibleDirents.push(dirent);
    }

    const directChildCount = visibleDirents.length;
    if (depth > maxDepth) {
      return { entries: [], directChildCount };
    }

    const entries: ListDirEntry[] = [];
    for (const dirent of visibleDirents) {
      if (counter.count >= maxEntries) {
        counter.truncated = true;
        break;
      }

      const fullPath = path.join(dir, dirent.name);
      const isDirectory = dirent.isDirectory();
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }

      counter.count += 1;
      const entry: ListDirEntry = {
        name: dirent.name,
        path: toModelDisplayPath(fullPath, workspaceRootReal, peerWorkspaces),
        kind: isDirectory ? 'directory' : 'file',
        sizeBytes: isDirectory ? null : stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
      if (isDirectory) {
        if (depth < maxDepth) {
          const childRes = walk(fullPath, depth + 1);
          entry.directChildCount = childRes.directChildCount;
          entry.children = childRes.entries;
        } else {
          entry.directChildCount = countVisibleDirectChildren(fullPath, workspaceRootReal, policy);
        }
      }
      entries.push(entry);
    }
    return { entries, directChildCount };
  };

  return walk(rootDir, 1);
}

export async function runListDirTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = (rawArgs ?? {}) as { path?: unknown; maxDepth?: unknown; maxEntries?: unknown };
  const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
  const peerWorkspaces = getRuntimePeerWorkspaces(runtime, context.sessionId);
  const resolvedInputPath = rawPath ? resolvePeerInputPath(rawPath, peerWorkspaces) : undefined;
  const maxDepth = clampInt(args.maxDepth, 1, HARD_MAX_LIST_DEPTH, DEFAULT_LIST_DEPTH);
  const maxEntries = clampInt(
    args.maxEntries,
    1,
    HARD_MAX_LIST_ENTRIES,
    DEFAULT_LIST_ENTRIES,
  );

  const auth = await runtime.gate.authorizeSearch({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    ...(resolvedInputPath ? { rawPath: resolvedInputPath } : {}),
    signal: context.signal,
    toolName: 'list_dir',
  });

  const target = auth.evaluation.canonicalRealPath;
  if (!target) {
    throw validationError('list_dir 目标路径无法解析');
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    throw validationError(
      `目标目录不存在：${toModelDisplayPath(target, auth.evaluation.workspaceRootReal, peerWorkspaces)}`,
    );
  }
  if (!stat.isDirectory()) {
    throw validationError(
      `目标不是目录：${toModelDisplayPath(target, auth.evaluation.workspaceRootReal, peerWorkspaces)}`,
    );
  }

  const counter = { count: 0, truncated: false };
  const walked = walkDirectory({
    rootDir: target,
    workspaceRootReal: auth.evaluation.workspaceRootReal,
    peerWorkspaces,
    policy: runtime.gate.getPathPolicy(),
    maxDepth,
    counter,
    maxEntries,
  });

  return {
    ok: true,
    path: toModelDisplayPath(target, auth.evaluation.workspaceRootReal, peerWorkspaces),
    entries: walked.entries.map(toJsonEntry),
    directChildCount: walked.directChildCount,
    maxDepth,
    truncated: counter.truncated,
    totalReturned: counter.count,
  };
}

/** 通配符转正则：只支持 ** / * / ?，其余字符按字面量转义。 */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // ** 跨目录；吃掉紧随其后的斜杠，避免要求双斜杠。
        i += 1;
        if (normalized[i + 1] === '/') i += 1;
        out += '.*';
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

function findWithFsWalk(options: {
  rootDir: string;
  workspaceRootReal: string | null;
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null;
  policy?: PathPolicyConfig;
  matcher: RegExp;
  maxResults: number;
  /** pattern 是否含目录分隔符：含则按相对路径锚定，不含才允许按文件名匹配（对齐 rg -g）。 */
  patternHasDir: boolean;
}): { files: string[]; truncated: boolean } {
  const { rootDir, workspaceRootReal, peerWorkspaces, policy, matcher, maxResults, patternHasDir } = options;
  const files: string[] = [];
  let truncated = false;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 1 }];

  while (stack.length > 0) {
    if (files.length >= maxResults) {
      truncated = true;
      break;
    }
    const current = stack.pop()!;
    if (current.depth > FIND_MAX_DEPTH) continue;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const fullPath = path.join(current.dir, dirent.name);
      if (isProtectedSearchEntry(fullPath, workspaceRootReal, policy)) continue;

      if (dirent.isDirectory()) {
        stack.push({ dir: fullPath, depth: current.depth + 1 });
        continue;
      }
      // 匹配基准是「相对**搜索根**」的路径，不是相对工作区根：
      // 搜队友副本时相对工作区根会算出 `../…` 前缀，`**/*.ts` 永不命中，
      // 于是 fs-walk 回退路对副本一律返回空（与 ripgrep 路行为不一致）。
      // 展示仍用工作区相对路径（toModelDisplayPath），两者职责不同不要混用。
      //
      // 与 `rg -g` 的锚定语义对齐（verifier P2③）：
      // - pattern **不含 `/`**（如 `*.ts`）→ rg 按文件名匹配任意层级，这里也用 basename；
      // - pattern **含 `/`**（如 `src/*.ts`）→ rg 按相对路径锚定，这里**只**比相对路径。
      // 早先无条件加 basename 兜底会让 `src/*.ts` 命中深层同名文件，两条引擎结果不一致。
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const matched = matcher.test(rel) || (!patternHasDir && matcher.test(path.basename(fullPath)));
      if (!matched) continue;
      files.push(toModelDisplayPath(fullPath, workspaceRootReal, peerWorkspaces));
      if (files.length >= maxResults) {
        truncated = true;
        break;
      }
    }
  }

  files.sort((a, b) => a.localeCompare(b));
  return { files, truncated };
}

function runRipgrepFiles(options: {
  rgBin: string;
  rootDir: string;
  pattern: string;
  maxResults: number;
  signal?: AbortSignal;
}): Promise<{ files: string[]; truncated: boolean } | null> {
  const { rgBin, rootDir, pattern, maxResults, signal } = options;
  return new Promise((resolve) => {
    const args = [
      '--files',
      '--no-ignore',
      '--hidden',
      '--no-follow',
      `--max-depth=${FIND_MAX_DEPTH}`,
      '-g',
      pattern,
      '--',
      rootDir,
    ];
    const child = spawn(rgBin, args, {
      shell: false,
      windowsHide: true,
      env: { ...process.env, RIPGREP_CONFIG_PATH: '' },
    });

    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve(null);
      }
    }, FIND_TIMEOUT_MS);

    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        resolve(null);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const all = stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const truncated = all.length > maxResults;
      resolve({ files: all.slice(0, maxResults), truncated });
    });
  });
}

export async function runFindFilesTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = (rawArgs ?? {}) as { pattern?: unknown; path?: unknown; maxResults?: unknown };
  const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
  if (!pattern) {
    throw validationError('find_files 需要非空的 pattern');
  }
  const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
  const peerWorkspaces = getRuntimePeerWorkspaces(runtime, context.sessionId);
  const resolvedInputPath = rawPath ? resolvePeerInputPath(rawPath, peerWorkspaces) : undefined;
  const maxResults = clampInt(args.maxResults, 1, HARD_MAX_FIND_RESULTS, DEFAULT_FIND_RESULTS);

  const auth = await runtime.gate.authorizeSearch({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    ...(resolvedInputPath ? { rawPath: resolvedInputPath } : {}),
    signal: context.signal,
    toolName: 'find_files',
  });

  const rootDir = auth.evaluation.canonicalRealPath;
  if (!rootDir) {
    throw validationError('find_files 目标路径无法解析');
  }
  const workspaceRootReal = auth.evaluation.workspaceRootReal;
  const policy = runtime.gate.getPathPolicy();

  const rgResult = await runRipgrepFiles({
    rgBin: resolveRipgrepBinaryPath(runtime.rgPath),
    rootDir,
    pattern,
    maxResults,
    ...(context.signal ? { signal: context.signal } : {}),
  });

  const rawFiles = rgResult?.files ?? [];
  const matcher = globToRegExp(pattern);

  // 无论 ripgrep 还是回退，都逐条复核路径：越界、受保护、Vault 一律剔除。
  const filterAllowed = (absoluteOrRelative: string): string | null => {
    const evaluation: PathEvaluation = evaluatePath(
      path.isAbsolute(absoluteOrRelative)
        ? absoluteOrRelative
        : path.join(rootDir, absoluteOrRelative),
      auth.session.workspaceRoot,
      policy,
    );
    if (!evaluation.ok || !evaluation.canonicalRealPath) return null;
    if (evaluation.isProtectedPath || evaluation.isVaultPath) return null;
    if (evaluation.isCrossWorkspace && !auth.evaluation.isCrossWorkspace) return null;
    return toModelDisplayPath(evaluation.canonicalRealPath, workspaceRootReal, peerWorkspaces);
  };

  let files: string[];
  let truncated: boolean;
  let engine: 'ripgrep' | 'fs-walk';

  if (rgResult) {
    engine = 'ripgrep';
    files = rawFiles
      .map(filterAllowed)
      .filter((p): p is string => Boolean(p))
      .slice(0, maxResults);
    truncated = rgResult.truncated || files.length < rawFiles.length;
  } else {
    engine = 'fs-walk';
    const walked = findWithFsWalk({
      rootDir,
      workspaceRootReal,
      peerWorkspaces,
      policy,
      matcher,
      maxResults,
      patternHasDir: pattern.replace(/\\/g, '/').includes('/'),
    });
    files = walked.files;
    truncated = walked.truncated;
  }

  return {
    ok: true,
    pattern,
    engine,
    files: files.map((p) => ({ path: p })),
    truncated,
    totalReturned: files.length,
  };
}

export async function runFileHistoryTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = (rawArgs ?? {}) as { path?: unknown; maxResults?: unknown };
  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  if (!rawPath) {
    throw validationError('file_history 需要非空的 path');
  }
  const peerWorkspaces = getRuntimePeerWorkspaces(runtime, context.sessionId);
  const resolvedInputPath = resolvePeerInputPath(rawPath, peerWorkspaces);
  const maxResults = clampInt(
    args.maxResults,
    1,
    HARD_MAX_HISTORY_RESULTS,
    DEFAULT_HISTORY_RESULTS,
  );

  const auth = await runtime.gate.authorizeSearch({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    rawPath: resolvedInputPath,
    signal: context.signal,
    toolName: 'file_history',
  });

  const canonical = auth.evaluation.canonicalRealPath;
  if (!canonical) {
    throw validationError('file_history 目标路径无法解析');
  }
  const workspaceRootReal = auth.evaluation.workspaceRootReal;
  const targetLower = canonical.toLowerCase();

  // 历史记录可能指向已改名/已删除的文件，按 path 与 previousPath 双匹配。
  const all = runtime.service.storage.listFileChanges(context.sessionId);
  const matched = all.filter((change: FileChange) => {
    const candidates = [change.path, change.previousPath].filter(
      (p): p is string => typeof p === 'string' && p.length > 0,
    );
    return candidates.some((p) => p.toLowerCase() === targetLower);
  });

  const truncated = matched.length > maxResults;
  const recent = matched.slice(-maxResults);

  return {
    ok: true,
    path: toModelDisplayPath(canonical, workspaceRootReal, peerWorkspaces),
    // 历史是「记录」不是「当前内容」：文件已删除或改名时仍应能查到，所以不因不存在而报错。
    exists: auth.evaluation.exists,
    note:
      recent.length === 0
        ? '该路径在当前会话没有改动记录。'
        : null,
    changes: recent.map((change) => ({
      id: change.id,
      turnId: change.turnId,
      callId: change.callId,
      path: toModelDisplayPath(change.path, workspaceRootReal, peerWorkspaces),
      previousPath: change.previousPath
        ? toModelDisplayPath(change.previousPath, workspaceRootReal, peerWorkspaces)
        : null,
      operation: change.operation,
      addedLines: change.addedLines,
      removedLines: change.removedLines,
      beforeHash: change.beforeHash,
      afterHash: change.afterHash,
      isBinary: change.isBinary,
      createdAt: change.createdAt,
    })),
    truncated,
    totalReturned: recent.length,
  };
}
