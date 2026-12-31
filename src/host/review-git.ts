import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validationError } from '../core/errors.js';
import type { ReviewGitCommitSummary, ReviewGitContext, ReviewGitDiffBundle, ReviewTarget } from '../shared/contracts.js';
import { t } from '../shared/i18n/index.js';
import { redactSensitiveText } from './ipc-schemas.js';

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const STATUS_ARGS = ['-c', 'status.relativePaths=false', 'status', '--porcelain=v2', '-z', '-uall', '--no-renames', '--', '.'];
const MAX_GIT_BUFFER = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 120 * 1024;
const MAX_UNTRACKED_BYTES = 64 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const BINARY_EXTENSIONS = new Set([
  '.7z', '.a', '.avi', '.bin', '.bmp', '.class', '.db', '.dll', '.dmg', '.doc',
  '.docx', '.eot', '.exe', '.gif', '.gz', '.ico', '.jar', '.jpeg', '.jpg',
  '.lib', '.mov', '.mp3', '.mp4', '.o', '.obj', '.otf', '.pdf', '.png', '.ppt',
  '.pptx', '.pyc', '.so', '.sqlite', '.sqlite3', '.tar', '.tif', '.tiff', '.ttf',
  '.wav', '.webm', '.webp', '.woff', '.woff2', '.xls', '.xlsx', '.zip',
]);
const PROTECTED_DIRECTORIES = new Set([
  '.git', 'node_modules', '.ssh', '.aws', '.azure', 'dist', 'build',
]);
const PROTECTED_NAMES = new Set([
  '.npmrc', '.pypirc', '.netrc', '.git-credentials', 'credentials.json',
  'secrets.json', 'secrets.yaml', 'secrets.yml', 'api_database.env',
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
]);

interface GitResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

interface StatusEntry {
  status: string;
  repoPath: string;
}

interface NumstatEntry {
  additions: number;
  deletions: number;
  repoPath: string;
  binary: boolean;
}

function abortError(): DOMException {
  return new DOMException('Review cancelled', 'AbortError');
}

/** 所有 Git 调用统一走无 shell 的 execFile，并显式约束路径与输出缓冲。 */
function runGit(workspaceRoot: string, args: string[], signal: AbortSignal, skipOversizedPatch = false): Promise<GitResult> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', '-c', 'core.longpaths=true', ...args],
      { cwd: workspaceRoot, windowsHide: true, signal, maxBuffer: MAX_GIT_BUFFER, encoding: 'buffer' },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        if (error?.code === 'ENOENT') {
          reject(validationError(t('errors.hostStage.reviewGitUnavailable')));
          return;
        }
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && skipOversizedPatch) {
          resolve({ code: null, stdout: '', stderr: '' });
          return;
        }
        if (error) {
          const code = typeof error.code === 'number' ? error.code : null;
          if (code === null) {
            reject(validationError(t('errors.hostStage.reviewGitFailed')));
            return;
          }
          resolve({
            stdout: Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? ''),
            stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
            code,
          });
          return;
        }
        resolve({
          stdout: Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? ''),
          stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
          code: 0,
        });
      },
    );
  });
}

async function requireGit(workspaceRoot: string, args: string[], signal: AbortSignal): Promise<string> {
  const result = await runGit(workspaceRoot, args, signal);
  if (result.code !== 0) throw validationError(t('errors.hostStage.reviewGitFailed'));
  return result.stdout;
}

async function resolveRepo(workspaceRoot: string, signal: AbortSignal): Promise<string | null> {
  const result = await runGit(workspaceRoot, ['rev-parse', '--show-toplevel'], signal);
  if (result.code !== 0) return null;
  const topLevel = result.stdout.replace(/\r?\n$/, '');
  return topLevel ? path.resolve(topLevel) : null;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** 仓库路径统一转为相对会话工作区的 POSIX 路径；工作区外文件直接忽略。 */
function normalizeRepoPath(repoRoot: string, workspaceRoot: string, repoPath: string): string | null {
  if (!repoPath || path.isAbsolute(repoPath) || (process.platform === 'win32' && /[\\:]/.test(repoPath))) return null;
  const absolute = path.resolve(repoRoot, repoPath);
  if (!isInside(workspaceRoot, absolute)) return null;
  return path.relative(workspaceRoot, absolute).split(path.sep).join('/');
}

function isProtectedOrGenerated(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  const segments = lower.split('/').filter(Boolean);
  const base = segments.at(-1) ?? '';
  return segments.some((segment) => PROTECTED_DIRECTORIES.has(segment)) ||
    PROTECTED_NAMES.has(base) ||
    base.startsWith('.env') ||
    ['.pem', '.key', '.p12', '.pfx', '.min.js', '.map', '.db', '.db-wal', '.db-shm',
      '.sqlite', '.sqlite3', '.sqlite-wal', '.sqlite-shm', '.sqlite3-wal', '.sqlite3-shm'].some((suffix) => base.endsWith(suffix));
}

function isLikelyBinaryPath(relativePath: string): boolean {
  const base = relativePath.toLowerCase().split('/').at(-1) ?? '';
  return BINARY_EXTENSIONS.has(path.posix.extname(base));
}

function parseStatus(raw: string, repoRoot: string, workspaceRoot: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  for (const record of raw.split('\0')) {
    const kind = record[0];
    if (kind !== '?' && kind !== '1' && kind !== 'u') continue;
    const status = kind === '?' ? '??' : record.slice(2, 4);
    const repoPath = kind === '?' ? record.slice(2) : record.split(' ').slice(kind === '1' ? 8 : 10).join(' ');
    const normalized = normalizeRepoPath(repoRoot, workspaceRoot, repoPath);
    if (normalized !== null) entries.push({ status, repoPath: normalized });
  }
  return entries;
}

function parseNumstat(raw: string, repoRoot: string, workspaceRoot: string): NumstatEntry[] {
  const parts = raw.split('\0');
  const entries: NumstatEntry[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index]!;
    if (!record) continue;
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab <= 0 || secondTab <= firstTab) continue;
    const additions = record.slice(0, firstTab);
    const deletions = record.slice(firstTab + 1, secondTab);
    let repoPath = record.slice(secondTab + 1);
    if (!repoPath) {
      const oldPath = parts[index + 1];
      const newPath = parts[index + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        repoPath = newPath;
        index += 2;
      }
    }
    const normalized = normalizeRepoPath(repoRoot, workspaceRoot, repoPath);
    if (normalized === null) continue;
    entries.push({
      additions: additions === '-' ? 0 : Number(additions) || 0,
      deletions: deletions === '-' ? 0 : Number(deletions) || 0,
      repoPath: normalized,
      binary: additions === '-' && deletions === '-',
    });
  }
  return entries;
}

function validateRef(ref: string): void {
  const invalid = ref.startsWith('-') || /\s/.test(ref) || ref.includes('..') || ref.includes('@{') ||
    [...ref].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  if (invalid || !ref) {
    throw validationError(t('errors.hostStage.reviewGitRefInvalid'));
  }
}

async function readHead(workspaceRoot: string, signal: AbortSignal): Promise<string | null> {
  const result = await runGit(workspaceRoot, ['rev-parse', '--verify', 'HEAD'], signal);
  return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function resolveDiffRange(
  workspaceRoot: string,
  target: ReviewTarget,
  headSha: string | null,
  signal: AbortSignal,
): Promise<string> {
  const emptyTree = async () => (await requireGit(workspaceRoot, ['rev-parse', '--show-object-format'], signal)).trim() === 'sha256'
    ? createHash('sha256').update('tree 0\0').digest('hex') : EMPTY_TREE_SHA;
  if (target.kind === 'uncommitted') return headSha ?? await emptyTree();
  if (target.kind === 'baseBranch') {
    validateRef(target.baseBranch);
    const base = await requireGit(workspaceRoot, ['rev-parse', '--verify', '--end-of-options', target.baseBranch], signal);
    if (!headSha) throw validationError(t('errors.hostStage.reviewGitFailed'));
    const mergeBase = await runGit(workspaceRoot, ['merge-base', base.trim(), headSha], signal);
    const start = mergeBase.code === 0 && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : base.trim();
    return `${start}..${headSha}`;
  }
  if (target.kind === 'commit') {
    validateRef(target.sha);
    const commit = (await requireGit(
      workspaceRoot,
      ['rev-parse', '--verify', '--end-of-options', `${target.sha}^{commit}`],
      signal,
    )).trim();
    const parents = (await requireGit(workspaceRoot, ['rev-list', '--parents', '-n', '1', commit], signal)).trim().split(/\s+/);
    return `${parents[1] ?? await emptyTree()}..${commit}`;
  }
  return headSha ?? await emptyTree();
}

async function dirtyDigest(
  workspaceRoot: string,
  repoRoot: string,
  headSha: string | null,
  rawStatus: string,
  signal: AbortSignal,
): Promise<string> {
  const hash = createHash('sha256');
  hash.update(headSha ?? '');
  hash.update('\0');
  hash.update(rawStatus);
  const entries = parseStatus(rawStatus, repoRoot, workspaceRoot);
  const stats: string[] = [];
  for (const entry of entries) {
    if (signal.aborted) throw abortError();
    try {
      const stat = await fs.lstat(path.join(workspaceRoot, entry.repoPath));
      stats.push(`${entry.repoPath}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`);
    } catch {
      stats.push(`${entry.repoPath}\0missing\0`);
    }
  }
  stats.sort();
  hash.update('\0');
  hash.update(stats.join('\0'));
  if (signal.aborted) throw abortError();
  return `v2:${hash.digest('hex')}`;
}

function emptyBundle(): ReviewGitDiffBundle {
  return {
    isGitRepo: false,
    repoTopLevel: null,
    headSha: null,
    dirtyDigest: '',
    branch: null,
    summary: '',
    statSummary: '',
    diffText: '',
    changedFiles: [],
    truncatedFiles: [],
    omittedBinaryFiles: [],
    untrackedFiles: [],
  };
}

function synthesizeUntrackedDiff(relativePath: string, content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const header = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ].join('\n');
  return `${header}\n${lines.map((line) => `+${line}`).join('\n')}\n`;
}

interface UntrackedReadResult {
  content: string | null;
  reason: 'binary' | 'large' | 'symlink' | 'unreadable' | null;
}

async function readUntrackedBounded(workspaceRoot: string, relativePath: string, signal: AbortSignal): Promise<UntrackedReadResult> {
  const absolute = path.join(workspaceRoot, relativePath);
  if (isLikelyBinaryPath(relativePath)) return { content: null, reason: 'binary' };
  const segments = relativePath.split('/');
  let current = workspaceRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const component = await fs.lstat(current);
      if (component.isSymbolicLink()) return { content: null, reason: 'symlink' };
    } catch {
      return { content: null, reason: 'unreadable' };
    }
  }
  let stat;
  try {
    stat = await fs.lstat(absolute);
  } catch {
    return { content: null, reason: 'unreadable' };
  }
  if (stat.isSymbolicLink()) return { content: null, reason: 'symlink' };
  if (!stat.isFile()) return { content: null, reason: 'unreadable' };
  if (stat.size > MAX_UNTRACKED_BYTES) return { content: null, reason: 'large' };
  let handle;
  try {
    handle = await fs.open(absolute, 'r');
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > MAX_UNTRACKED_BYTES) {
      return { content: null, reason: 'unreadable' };
    }
    const buffer = Buffer.alloc(MAX_UNTRACKED_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_UNTRACKED_BYTES) return { content: null, reason: 'large' };
    const contentBuffer = buffer.subarray(0, bytesRead);
    if (contentBuffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { content: null, reason: 'binary' };
    if (signal.aborted) throw abortError();
    return { content: contentBuffer.toString('utf8'), reason: null };
  } catch (error) {
    if (signal.aborted) throw error;
    return { content: null, reason: 'unreadable' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** 两段式采集：先过滤与统计，再按文件获取并受总字节预算约束的 unified diff。 */
export async function collectReviewGitDiff(input: {
  workspaceRoot: string;
  target: ReviewTarget;
  signal: AbortSignal;
}): Promise<ReviewGitDiffBundle> {
  const workspaceRoot = path.resolve(input.workspaceRoot);
  const repoRoot = await resolveRepo(workspaceRoot, input.signal);
  if (!repoRoot) return emptyBundle();
  const headSha = await readHead(workspaceRoot, input.signal);
  const rawStatus = await requireGit(workspaceRoot, STATUS_ARGS, input.signal);
  const statusEntries = parseStatus(rawStatus, repoRoot, workspaceRoot);
  const includeUntracked = input.target.kind === 'uncommitted' ||
    (input.target.kind === 'custom' && input.target.includeUncommittedDiff !== false);
  const branchResult = await runGit(workspaceRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], input.signal);
  const branch = branchResult.code === 0 && branchResult.stdout.trim() ? branchResult.stdout.trim() : null;
  const bundle: ReviewGitDiffBundle = {
    isGitRepo: true,
    repoTopLevel: repoRoot,
    headSha,
    dirtyDigest: input.target.kind === 'uncommitted' || input.target.kind === 'custom'
      ? await dirtyDigest(workspaceRoot, repoRoot, headSha, rawStatus, input.signal)
      : null,
    branch,
    summary: '',
    statSummary: '',
    diffText: '',
    changedFiles: [],
    truncatedFiles: [],
    omittedBinaryFiles: [],
    untrackedFiles: [],
  };
  if (!includeUntracked && input.target.kind === 'custom') return bundle;

  const range = await resolveDiffRange(workspaceRoot, input.target, headSha, input.signal);
  const diffArgs = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', range, '--'];
  const numstatRaw = await requireGit(workspaceRoot, diffArgs, input.signal);
  // --relative 已把 numstat 路径变为相对当前工作区；不能再按仓库根拼接，否则子目录会话会丢失全部改动。
  const numstat = parseNumstat(numstatRaw, workspaceRoot, workspaceRoot);
  const candidates = new Map<string, { binary: boolean; untracked: boolean }>();
  for (const entry of numstat) candidates.set(entry.repoPath, { binary: entry.binary, untracked: false });
  if (includeUntracked) {
    for (const entry of statusEntries) {
      if (entry.status === '??') candidates.set(entry.repoPath, { binary: false, untracked: true });
    }
  }

  const skipped = new Set<string>();
  const omittedBinary = new Set<string>();
  const untrackedFiles = new Set<string>();
  let additions = 0;
  let deletions = 0;
  const statLines: string[] = [];
  for (const entry of numstat) {
    additions += entry.additions;
    deletions += entry.deletions;
    statLines.push(`${entry.additions}\t${entry.deletions}\t${entry.repoPath}`);
    if (entry.binary) omittedBinary.add(entry.repoPath);
  }
  for (const [relativePath, candidate] of [...candidates.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (isProtectedOrGenerated(relativePath)) {
      skipped.add(relativePath);
      continue;
    }
    if (candidate.binary) {
      skipped.add(relativePath);
      continue;
    }
    if (candidate.untracked) untrackedFiles.add(relativePath);
  }

  const diffParts: string[] = [];
  const changedFiles: string[] = [];
  let usedBytes = 0;
  const appendDiff = (relativePath: string, diff: string): void => {
    const redacted = redactSensitiveText(diff);
    const bytes = Buffer.byteLength(redacted, 'utf8');
    if (usedBytes + bytes > MAX_DIFF_BYTES) {
      skipped.add(relativePath);
      return;
    }
    usedBytes += bytes;
    diffParts.push(redacted);
    changedFiles.push(relativePath);
  };

  for (const [relativePath, candidate] of [...candidates.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (skipped.has(relativePath)) continue;
    if (candidate.untracked) {
      if (candidate.binary) {
        skipped.add(relativePath);
        continue;
      }
      const read = await readUntrackedBounded(workspaceRoot, relativePath, input.signal);
      if (read.reason === 'binary') omittedBinary.add(relativePath);
      if (read.reason !== null || read.content === null) {
        skipped.add(relativePath);
        continue;
      }
      appendDiff(relativePath, synthesizeUntrackedDiff(relativePath, read.content));
      continue;
    }
    const actualDiff = await runGit(workspaceRoot, [
      'diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3',
      range, '--', `:(literal)${relativePath}`,
    ], input.signal, true);
    if (actualDiff.code !== 0) {
      skipped.add(relativePath);
      continue;
    }
    const diffBuffer = Buffer.from(actualDiff.stdout, 'utf8');
    if (diffBuffer.length > MAX_GIT_BUFFER || diffBuffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      skipped.add(relativePath);
      continue;
    }
    appendDiff(relativePath, actualDiff.stdout);
  }

  bundle.diffText = diffParts.join('');
  bundle.changedFiles = changedFiles;
  bundle.truncatedFiles = [...skipped].sort((left, right) => left.localeCompare(right));
  bundle.omittedBinaryFiles = [...omittedBinary].sort((left, right) => left.localeCompare(right));
  bundle.untrackedFiles = [...untrackedFiles].sort((left, right) => left.localeCompare(right));
  bundle.statSummary = statLines.join('\n');
  const fileCount = changedFiles.length;
  bundle.summary = `${fileCount} file${fileCount === 1 ? '' : 's'} changed, ${additions} insertion${additions === 1 ? '' : 's'}(+), ${deletions} deletion${deletions === 1 ? '' : 's'}(-)`;
  return bundle;
}

export async function getReviewGitContext(workspaceRoot: string): Promise<ReviewGitContext> {
  const signal = new AbortController().signal;
  const root = path.resolve(workspaceRoot);
  const repoRoot = await resolveRepo(root, signal);
  if (!repoRoot) {
    return {
      isGitRepo: false,
      branch: null,
      defaultBaseBranch: null,
      branches: [],
      recentCommits: [],
      hasUncommitted: false,
    };
  }
  const branchResult = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], signal);
  const branch = branchResult.code === 0 && branchResult.stdout.trim() ? branchResult.stdout.trim() : null;
  const branchesRaw = await requireGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], signal);
  const branches = branchesRaw.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).sort((left, right) => left.localeCompare(right));
  const hasBranch = async (name: string): Promise<boolean> => {
    const result = await runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], signal);
    return result.code === 0;
  };
  let defaultBaseBranch: string | null = null;
  if (await hasBranch('main')) defaultBaseBranch = 'main';
  else if (await hasBranch('master')) defaultBaseBranch = 'master';
  else {
    const remoteHead = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], signal);
    if (remoteHead.code === 0 && remoteHead.stdout.trim()) {
      defaultBaseBranch = remoteHead.stdout.trim();
    }
  }

  const logResult = await runGit(root, ['log', '-n', '10', '--format=%H%x09%h%x09%aI%x09%s'], signal);
  const recentCommits: ReviewGitCommitSummary[] = [];
  if (logResult.code === 0) {
    for (const line of logResult.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [sha, shortSha, authoredAt, ...subjectParts] = line.split('\t');
      if (!sha || !shortSha || !authoredAt) continue;
      recentCommits.push({ sha, shortSha, authoredAt, subject: redactSensitiveText(subjectParts.join('\t')) });
    }
  }
  const status = await requireGit(root, STATUS_ARGS, signal);
  const headSha = recentCommits[0]?.sha ?? null;
  return {
    isGitRepo: true,
    branch,
    defaultBaseBranch,
    branches,
    recentCommits,
    hasUncommitted: status.length > 0,
    dirtyDigest: await dirtyDigest(root, repoRoot, headSha, status, signal),
  };
}
