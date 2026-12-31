import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { SNAPSHOT_MAX_BYTES, type SnapshotRef } from '../snapshots.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { rgPath as defaultRgPath } from '@vscode/ripgrep';
import { t } from '../../shared/i18n/index.js';
import type { FileChange, JsonValue, OrchestratorHandoff, OrchestratorPhase, SetWorkModeInput, TodoItem, UserQuestion, WorkMode } from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { CoreError, approvalDenied, approvalMismatch, isCoreError, notFound, unsupported, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import {
  type AuthorizedWriteContext,
  type ExecutionGate,
  type PeerWorkspaceEntry,
  classifyWindowsBashLauncher,
  isProtectedSearchEntry,
  restrictedSearchRoots,
  computeContentSha256,
  evaluatePath,
  formatModelDisplayPath,
  quoteWindowsArgument,
  redactSensitiveText,
  resolveCommandSandbox,
  resolvePeerInputPath,
  safeReadFileWithHandle,
  safeWriteFileWithHandle,
  type PathPolicyConfig,
  type SandboxMode,
  type SandboxSessionContext,
  type SandboxSpawnPlan,
} from '../security/index.js';
import type { RequestApprovalInput, RequestApprovalOutcome } from '../session-service.js';
import type { ApprovedPlanExit, PlanTeamApproval, PlanTeamSnapshot } from '../session/pending-plan-team.js';
import type { BackgroundTaskManager, CommandShell } from './background-tasks.js';
import { commandAborted, quotePowerShell, type CommandRunnerOptions, type PersistentShellPool, type ShellSession } from './persistent-shell.js';
import type { RunCommandArgs } from './schemas.js';
import { computeBoundedLineDiff, isBinaryBuffer } from './diff.js';
import {
  validateDeleteFileArgs,
  validateEditFileArgs,
  validateReadFileArgs,
  validateRunCommandArgs,
  validateSearchCodeArgs,
  validateWriteFileArgs,
} from './schemas.js';

/**
 * 全 0 / 全 f 的 64 位哈希是模型自造的占位值——不是任何内容的真实 SHA-256。
 * 把它当「未提供」处理，避免用假并发保护阻断合法编辑。
 */
function isPlaceholderContentHash(hash: string): boolean {
  return /^([0-9a-f])\1{63}$/.test(hash) && (hash[0] === '0' || hash[0] === 'f');
}

export interface ToolServiceDeps {
  storage: Pick<StoragePort, 'getSession' | 'listFileChanges'> &
    Partial<Pick<StoragePort, 'getSessionGoal' | 'setSessionGoal' | 'listTodos'>>;
  requestAndAuditApproval: (input: RequestApprovalInput) => Promise<RequestApprovalOutcome>;
  /** 自动放行（smart 只读命令）也留审计；宿主未提供时只放行不记。 */
  recordAutoApprovalAudit?: (input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    actionType: 'exec';
    normalizedPath: string | null;
    summary: string;
    reason: string;
  }) => void;
  /** 问答卡片：挂起等待用户点选；宿主未提供时该工具报不可用。 */
  askUserQuestions?: (input: {
    sessionId: string;
    turnId: string;
    callId: string;
    questions: UserQuestion[];
    signal?: AbortSignal;
  }) => Promise<{ answers: Record<string, string>; cancelled: boolean }>;
  orchestration?: {
    phase(sessionId: string): OrchestratorPhase | null;
    handoff(input: {
      sessionId: string; turnId: string; phase: OrchestratorPhase; handoff: OrchestratorHandoff; mode: WorkMode;
      planTeamApproval?: PlanTeamApproval | null;
    }): boolean;
  };
  recordFileChange: (change: FileChange) => FileChange;
  /** 记录内容快照引用（回滚用）；宿主未提供时不存快照。 */
  recordFileSnapshot?: (input: {
    changeId: string;
    relPath: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  }) => void;
  /** 结构化待办读写（todo_write / todo_read 工具）；未提供时这两个工具返回错误结果。 */
  replaceTodos?: (sessionId: string, todos: readonly TodoItem[]) => TodoItem[];
  listTodos?: (sessionId: string) => TodoItem[];
  getPendingPlanTeam?: (sessionId: string) => PlanTeamSnapshot | null;
  /** 切换会话工作模式（最小工具宿主兼容入口）。 */
  setWorkMode?: (input: SetWorkModeInput) => unknown;
  /** 提交人工批准后的模式切换，等待预选团队装配。 */
  applyApprovedPlanMode?: (input: SetWorkModeInput, approval: ApprovedPlanExit) => Promise<boolean>;
  /** 设置或更新会话目标（exit_plan_mode 批准并按目标持续推进时用）。 */
  setSessionGoal?: (input: {
    sessionId: string;
    objective: string | null;
    status?: 'active' | 'paused' | 'done';
    continuation?: boolean;
    maxRounds?: number;
  }) => unknown;
}

export interface ToolExecutionContext {
  sessionId: string;
  turnId: string;
  callId: string;
  signal?: AbortSignal;
  /**
   * 仅宿主内部执行选项可用的一次性绕过标记；绝不进入工具 schema，
   * 模型无法通过 run_command 参数自行关闭沙箱。仍经 direct-job 保持 Job Object 进程树兜底。
   */
  bypassSandboxOnce?: boolean;
  /** 宿主验证过的重试参数，用于约束钩子改参及核对这次人工授权。 */
  directRetryInput?: unknown;
}

export interface ToolRuntimeOptions {
  service: ToolServiceDeps;
  gate: ExecutionGate;
  clock?: ClockPort;
  rgPath?: string;
  maxReadBytes?: number;
  maxModelOutputChars?: number;
  searchTimeoutMs?: number;
  maxSearchFilesFallback?: number;
  /** 宿主注入的系统回收站能力（Electron shell.trashItem）；缺省时永久删除仍可用。 */
  trashPath?: (absPath: string) => Promise<void>;
  /** 命令子进程环境（宿主用 sanitizeChildEnv 脱敏后注入）；缺省用 process.env。 */
  commandEnv?: Record<string, string>;
  commandRunner?: Omit<CommandRunnerOptions, 'readSettings'> & {
    pool: PersistentShellPool;
    readSettings(): ReturnType<CommandRunnerOptions['readSettings']> & { defaultShell?: CommandShell };
  };
  /** 文件内容快照存储（回滚用）；缺省不存快照，回滚能力不可用。 */
  snapshots?: {
    save(buffer: Buffer, hint: string): { relPath: string; sizeBytes: number; sha256: string; createdAt: string } | null;
  };
  /** 活跃队友工作区索引（供 `[peer:<memberName>]/...` 展示与回读解析）。 */
  resolvePeerWorkspaces?: (sessionId: string) => readonly PeerWorkspaceEntry[] | null;
  /** 后台任务管理器（run_command background=true 与 manage_task 共用）。 */
  backgroundTasks?: BackgroundTaskManager;
}

const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_MAX_MODEL_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_SEARCH_FILES = 5_000;
const DEFAULT_MAX_SEARCH_DEPTH = 20;
const MAX_SEARCH_SNIPPET_CHARS = 300;

function newChangeId(): string {
  return `chg_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function resolveRipgrepBinaryPath(overridePath?: string): string {
  const candidate = overridePath ?? defaultRgPath;
  if (candidate.includes('app.asar') && !candidate.includes('app.asar.unpacked')) {
    const unpacked = candidate.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) {
      return unpacked;
    }
  }
  return candidate;
}

export function toModelDisplayPath(
  targetPath: string,
  workspaceRootReal: string | null,
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null,
): string {
  return formatModelDisplayPath(targetPath, workspaceRootReal, peerWorkspaces);
}

export function getRuntimePeerWorkspaces(
  runtime: ToolRuntimeOptions,
  sessionId: string,
): readonly PeerWorkspaceEntry[] | null {
  if (typeof runtime.resolvePeerWorkspaces === 'function') {
    try {
      return runtime.resolvePeerWorkspaces(sessionId);
    } catch {
      return null;
    }
  }
  return runtime.gate.getTeamPeerWorkspaces?.(sessionId) ?? null;
}

export function scrubPrivatePathsFromMessage(
  message: string,
  workspaceRootReal: string | null,
  policy?: PathPolicyConfig,
): string {
  let out = message;
  const sensitiveRoots: Array<{ prefix: string; tag: string }> = [];

  const home = os.homedir();
  if (home) {
    sensitiveRoots.push({ prefix: home, tag: '~' });
  }
  if (policy?.vaultPaths) {
    for (const v of policy.vaultPaths) {
      if (v) sensitiveRoots.push({ prefix: v, tag: '[vault]' });
    }
  }
  if (policy?.storageDir) sensitiveRoots.push({ prefix: policy.storageDir, tag: '[storage]' });
  if (policy?.dbPath) sensitiveRoots.push({ prefix: policy.dbPath, tag: '[db]' });
  if (policy?.logsDir) sensitiveRoots.push({ prefix: policy.logsDir, tag: '[logs]' });
  if (policy?.credentialsDir) {
    sensitiveRoots.push({ prefix: policy.credentialsDir, tag: '[credentials]' });
  }
  if (policy?.configPath) sensitiveRoots.push({ prefix: policy.configPath, tag: '[config]' });
  if (policy?.extraProtectedPaths) {
    for (const p of policy.extraProtectedPaths) {
      if (p) sensitiveRoots.push({ prefix: p, tag: '[protected]' });
    }
  }

  sensitiveRoots.sort((a, b) => b.prefix.length - a.prefix.length);
  for (const item of sensitiveRoots) {
    const variants = [item.prefix, item.prefix.replace(/\\/g, '/'), path.resolve(item.prefix)];
    for (const v of variants) {
      if (!v) continue;
      const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped, 'gi'), item.tag);
    }
  }

  if (workspaceRootReal) {
    const variants = [workspaceRootReal, workspaceRootReal.replace(/\\/g, '/')];
    for (const v of variants) {
      const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`${escaped}[\\\\/]?`, 'gi'), '');
    }
  }

  out = out.replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/gi, '~');

  return redactSensitiveText(out, { redactEnvAssignments: true }).text.slice(0, 500);
}

export function formatToolErrorResult(
  err: unknown,
  workspaceRootReal: string | null,
  policy?: PathPolicyConfig,
): JsonValue {
  if (isCoreError(err)) {
    const cleanMessage = scrubPrivatePathsFromMessage(err.message, workspaceRootReal, policy);
    const cleanDetail = err.detail
      ? scrubPrivatePathsFromMessage(err.detail, workspaceRootReal, policy)
      : null;
    return {
      ok: false,
      code: err.code,
      recoverable: err.recoverable,
      message: cleanMessage,
      detail: cleanDetail,
    };
  }
  const raw = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    recoverable: false,
    message: scrubPrivatePathsFromMessage(raw, workspaceRootReal, policy),
    detail: null,
  };
}

function getWorkspaceRootReal(
  service: ToolServiceDeps,
  sessionId: string,
): string | null {
  const session = service.storage.getSession(sessionId);
  if (!session) return null;
  try {
    return fs.realpathSync.native(path.resolve(session.workspaceRoot));
  } catch {
    return session.workspaceRoot;
  }
}

export async function runReadFileTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = validateReadFileArgs(rawArgs);
  const maxReadBytes = runtime.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxOutputChars = runtime.maxModelOutputChars ?? DEFAULT_MAX_MODEL_OUTPUT_CHARS;
  const peerWorkspaces = getRuntimePeerWorkspaces(runtime, context.sessionId);
  const resolvedInputPath = resolvePeerInputPath(args.path, peerWorkspaces);

  const auth = await runtime.gate.authorizeRead({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    rawPath: resolvedInputPath,
    toolName: 'read_file',
    maxBytesToSend: maxOutputChars,
    signal: context.signal,
  });

  const modelPath = toModelDisplayPath(
    auth.evaluation.canonicalRealPath!,
    auth.evaluation.workspaceRootReal,
    peerWorkspaces,
  );
  const readRes = await safeReadFileWithHandle(auth.evaluation, maxReadBytes);

  if (isBinaryBuffer(readRes.buffer)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      recoverable: false,
      message: '目标文件为二进制文件，拒绝作为文本返回给模型',
      detail: modelPath,
      path: modelPath,
      isBinary: true,
      sizeBytes: readRes.sizeBytes,
    };
  }

  let text = readRes.buffer.toString('utf8');
  const redaction = redactSensitiveText(text, {
    redactEnvAssignments: auth.redactSensitiveOutput,
  });
  text = redaction.text;

  const allLines = text.replace(/\r\n/g, '\n').split('\n');
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') {
    allLines.pop();
  }
  const offsetLine = args.offsetLine ?? 1;
  const limitLines = Math.min(args.limitLines ?? 400, 2000);
  const startIdx = Math.max(0, offsetLine - 1);
  const sliced = allLines.slice(startIdx, startIdx + limitLines);
  let content = sliced.join('\n');
  let charTruncated = false;

  if (content.length > maxOutputChars) {
    content = `${content.slice(0, maxOutputChars)}\n...[output truncated]`;
    charTruncated = true;
  }

  const eof = startIdx + sliced.length >= allLines.length;
  const nextOffsetLine = eof ? null : startIdx + sliced.length + 1;

  return {
    ok: true,
    path: modelPath,
    content,
    offsetLine,
    returnedLines: sliced.length,
    totalLines: allLines.length,
    /** 是否已读到文件末尾（越界读取返回 totalLines 行之后的空内容时 eof 为 true）。 */
    eof,
    /** 未到末尾时的下一段起始行号；已到末尾为 null。 */
    nextOffsetLine,
    truncated:
      readRes.truncated ||
      charTruncated ||
      startIdx + sliced.length < allLines.length,
    redacted: redaction.redactedCount > 0,
    sizeBytes: readRes.sizeBytes,
    sha256: readRes.sha256,
  };
}

async function authorizeProtectedWrite(
  gate: ExecutionGate,
  input: Parameters<ExecutionGate['authorizeWrite']>[0],
  modelPath: string,
): Promise<AuthorizedWriteContext> {
  try {
    return await gate.authorizeWrite(input);
  } catch (err) {
    if (isCoreError(err) && err.code === 'APPROVAL_DENIED') {
      throw approvalDenied(
        `受保护文件 ${modelPath} 的本次操作审批被拒绝，未读取任何内容：${err.message}`,
      );
    }
    throw err;
  }
}

/**
 * UX-22：构建 write_file 审批卡片的内联内容预览（最多前 30 行 / 1200 字符），
 * 附在 consequence 的 `---FILE_PREVIEW---` 标记后供 ApprovalBanner 渲染。
 */
function buildWriteFileApprovalPreview(content: string, full: boolean): string {
  if (!content) return '（空文件）';
  const normalized = redactSensitiveText(content.replace(/\r\n/g, '\n'), {
    redactEnvAssignments: true,
  }).text;
  if (full) return normalized.split('\n').map((line) => `+ ${line}`).join('\n');
  const allLines = normalized.split('\n');
  const slicedLines = allLines.slice(0, 30);
  let preview = slicedLines.join('\n');
  let truncated = allLines.length > 30;
  if (preview.length > 1200) {
    preview = preview.slice(0, 1200);
    truncated = true;
  }
  return truncated ? `${preview}\n…` : preview;
}

/**
 * UX-22：构建 edit_file 审批卡片的统一差异预览（以 `- 旧行` / `+ 新行` 展示，最多 30 行 / 1200 字符）。
 */
function buildEditFileApprovalPreview(
  segments: ReadonlyArray<{ oldText: string; newText: string }>,
  full: boolean,
): string {
  const diffLines: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (segments.length > 1) {
      diffLines.push(`@@ 片段 ${i + 1} @@`);
    }
    const oldClean = redactSensitiveText(seg.oldText.replace(/\r\n/g, '\n'), {
      redactEnvAssignments: true,
    }).text;
    const newClean = redactSensitiveText(seg.newText.replace(/\r\n/g, '\n'), {
      redactEnvAssignments: true,
    }).text;
    for (const line of oldClean.split('\n')) {
      diffLines.push(`- ${line}`);
    }
    for (const line of newClean.split('\n')) {
      diffLines.push(`+ ${line}`);
    }
  }
  if (full) return diffLines.join('\n');
  const sliced = diffLines.slice(0, 30);
  let preview = sliced.join('\n');
  let truncated = diffLines.length > 30;
  if (preview.length > 1200) {
    preview = preview.slice(0, 1200);
    truncated = true;
  }
  return truncated ? `${preview}\n…` : preview;
}

function backupOriginal(runtime: ToolRuntimeOptions, modelPath: string, bytes: Buffer, hash: string) {
  if (!runtime.snapshots) return null;
  if (!runtime.service.recordFileSnapshot || computeContentSha256(bytes) !== hash) {
    throw validationError(t('errors.coreTools.snapshotFailed'));
  }
  const saved = runtime.snapshots.save(bytes, path.basename(modelPath));
  if (!saved || saved.sizeBytes !== bytes.length || saved.sha256 !== hash) {
    throw validationError(t('errors.coreTools.snapshotFailed'));
  }
  return saved;
}

function errorDetailText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBackupLimit(limit: number): string {
  return limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} MiB` : `${limit} 字节`;
}

/** 文件已写盘之后只登记数据库：失败时必须把「磁盘已变」如实告知模型与用户，不能伪装成可安全重试的普通失败。 */
function recordAppliedToolChange(runtime: ToolRuntimeOptions, change: FileChange, saved: SnapshotRef | null): void {
  try {
    runtime.service.recordFileChange(change);
  } catch (error) {
    throw new CoreError(
      'VALIDATION_ERROR',
      t('errors.coreTools.writeAppliedRecordFailed', { path: path.basename(change.path) }),
      { recoverable: false, detail: errorDetailText(error) + (saved ? `; snapshot=${saved.relPath}` : ''), cause: error },
    );
  }
  if (!saved) return;
  try {
    runtime.service.recordFileSnapshot?.({ changeId: change.id, ...saved });
  } catch {
    // file_snapshots 按 change_id 冲突更新，同参重登索引幂等且不碰用户文件；仅补登一次。
    try {
      runtime.service.recordFileSnapshot?.({ changeId: change.id, ...saved });
    } catch (error) {
      throw new CoreError(
        'VALIDATION_ERROR',
        t('errors.coreTools.writeAppliedSnapshotIndexFailed', { path: path.basename(change.path) }),
        { recoverable: false, detail: errorDetailText(error) + `; snapshot=${saved.relPath}`, cause: error },
      );
    }
  }
}

/** 写/删抛错后回读目标核实：能证明磁盘仍是操作前原值则原样抛原错误；否则明确告知状态未明及备份位置。 */
async function mutationFailureAfterCheck(
  error: unknown,
  rawPath: string,
  workspaceRoot: string,
  policy: PathPolicyConfig | undefined,
  original: Buffer | null,
  saved: SnapshotRef | null,
): Promise<unknown> {
  // CAS 版本冲突、审批拒绝与中止保持原 CoreError 码与重抛语义（写助手在改盘前拒绝，磁盘未由本调用写入）。
  if (isCoreError(error) && (error.code === 'APPROVAL_MISMATCH' || error.code === 'APPROVAL_DENIED' || error.code === 'ABORTED')) return error;
  let unchanged = false;
  try {
    const ev = evaluatePath(rawPath, workspaceRoot, policy);
    if (original === null) {
      // 只有路径复核成功且明确确认目标不存在，才能证明新建未落盘；
      // ev.ok === false（父目录不可达/路径校验失败）属于无法复核，必须保守报状态未明。
      unchanged = ev.ok && !ev.exists;
    } else if (ev.ok && ev.exists) {
      const read = await safeReadFileWithHandle(ev, Math.min(SNAPSHOT_MAX_BYTES, Math.max(1, original.length)));
      unchanged = !read.truncated && read.buffer.length === original.length && read.buffer.equals(original);
    }
  } catch {
    unchanged = false;
  }
  if (unchanged) return error;
  const detail = errorDetailText(error);
  const message = saved
    ? t('errors.coreTools.mutationFailedDiskUncertain', { detail, snap: saved.relPath })
    : t('errors.coreTools.mutationFailedDiskUncertainNoBackup', { detail });
  return new CoreError('VALIDATION_ERROR', message, { recoverable: false, detail, cause: error });
}

export async function runWriteFileTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = validateWriteFileArgs(rawArgs);
  const clock = runtime.clock ?? systemClock;
  const session = runtime.service.storage.getSession(context.sessionId);
  if (!session) {
    throw notFound('Session', context.sessionId);
  }

  const policy = runtime.gate.getPathPolicy();
  const preEval = evaluatePath(args.path, session.workspaceRoot, policy);
  if (!preEval.ok || !preEval.canonicalRealPath) {
    throw validationError(`拒绝不安全写入路径（${preEval.reason ?? 'invalid_path'}）`);
  }

  runtime.gate.assertNotDeadZone(preEval);
  if (session.permissionMode === 'readOnly') {
    throw approvalDenied('当前会话处于只读规划模式（readOnly），禁止所有文件写入与修改');
  }

  const modelPath = toModelDisplayPath(
    preEval.canonicalRealPath,
    preEval.workspaceRootReal,
  );

  const appendMode = args.mode === 'append';
  const contentBuf = Buffer.from(args.content, 'utf8');
  let newBuf: Buffer = contentBuf;
  let afterHash = computeContentSha256(newBuf);
  let newIsBinary = isBinaryBuffer(newBuf);
  let original: Buffer | null = null;
  let beforeHash: string | null = null;
  let beforeText = '';
  let wasBinary = false;
  let auth: AuthorizedWriteContext;

  const readExistingForWrite = async (evaluation: typeof preEval) => {
    const existing = await safeReadFileWithHandle(
      evaluation,
      runtime.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    );
    if (existing.truncated || existing.buffer.length !== existing.sizeBytes) {
      throw validationError('现有文件超出单次安全写入校验大小上限，拒绝整体覆写');
    }
    const buffer = appendMode ? Buffer.concat([existing.buffer, contentBuf]) : contentBuf;
    const binary = isBinaryBuffer(existing.buffer);
    return {
      original: existing.buffer, beforeHash: existing.sha256, wasBinary: binary,
      beforeText: binary ? '' : existing.buffer.toString('utf8'),
      newBuf: buffer, newIsBinary: isBinaryBuffer(buffer),
    };
  };

  const writePreviewSuffix = `\n\n---FILE_PREVIEW---\n${buildWriteFileApprovalPreview(args.content, preEval.pathTier === 'L1')}`;

  if (preEval.isProtectedPath) {
    auth = await authorizeProtectedWrite(
      runtime.gate,
      {
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        toolName: 'write_file',
        rawPath: args.path,
        beforeContentHash: null,
        afterContentHash: afterHash,
        newSizeBytes: newBuf.length,
        summary: `${preEval.exists ? '覆写' : '创建'}受保护文件：${modelPath}`,
        consequence:
          (preEval.exists
            ? `将读取受保护文件 ${modelPath} 的内容并发送给外部模型，随后${appendMode ? '追加' : '覆写'}所示内容（${newBuf.length} 字节）；风险原因：${preEval.protectedReason ?? '敏感路径'}`
            : `将创建受保护文件 ${modelPath}，写入所示内容（${newBuf.length} 字节）；风险原因：${preEval.protectedReason ?? '敏感路径'}`) +
          writePreviewSuffix,
        sendsToModel: preEval.exists,
        signal: context.signal,
      },
      modelPath,
    );
    if (preEval.exists) {
      ({ original, beforeHash, wasBinary, beforeText, newBuf, newIsBinary } = await readExistingForWrite(auth.evaluation));
    }
  } else {
    if (preEval.exists) {
      // 拼接、审批和备份共用同一次读取，避免追加时丢失期间写入的内容。
      ({ original, beforeHash, wasBinary, beforeText, newBuf, newIsBinary } = await readExistingForWrite(preEval));
      afterHash = computeContentSha256(newBuf);
    }
    auth = await runtime.gate.authorizeWrite({
      sessionId: context.sessionId,
      turnId: context.turnId,
      callId: context.callId,
      toolName: 'write_file',
      rawPath: args.path,
      beforeContentHash: beforeHash,
      afterContentHash: afterHash,
      newSizeBytes: newBuf.length,
      // 破坏性缩水判定需要旧大小：清空或砍掉大半必须回到人工确认。
      currentSizeBytes: original?.length ?? null,
      summary: appendMode
        ? `追加到文件：${modelPath}`
        : `${preEval.exists ? '覆写' : '新建'}文件：${modelPath}`,
      consequence:
        (appendMode
          ? `将向 ${modelPath} 末尾追加 ${contentBuf.length} 字节（原 ${original?.length ?? 0} 字节）`
          : preEval.exists
            ? `将覆写 ${modelPath}（原大小 ${original?.length ?? 0} 字节 -> 新大小 ${newBuf.length} 字节）`
            : `将创建新文件 ${modelPath}（${newBuf.length} 字节）`) + writePreviewSuffix,
      signal: context.signal,
    });
  }

  context.signal?.throwIfAborted();
  const saved = original && beforeHash ? backupOriginal(runtime, modelPath, original, beforeHash) : null;
  let writeRes: Awaited<ReturnType<typeof safeWriteFileWithHandle>>;
  try {
    writeRes = await safeWriteFileWithHandle(auth.evaluation, newBuf, {
      expectedBeforeHash: beforeHash,
      allowCreateDirsInsideWorkspace: args.createParentDirs ?? true,
    });
  } catch (error) {
    throw await mutationFailureAfterCheck(error, args.path, session.workspaceRoot, policy, original, saved);
  }

  if (auth.autoApproved) {
    runtime.gate.recordAutoEditUsed(context.sessionId, context.turnId);
  }

  const diff =
    wasBinary || newIsBinary
      ? {
          addedLines: 0,
          removedLines: 0,
          patch: '[binary file changed]',
          truncated: false,
        }
      : computeBoundedLineDiff(modelPath, beforeText, newBuf.toString('utf8'), {
          isProtectedPath: auth.evaluation.isProtectedPath,
        });

  const change: FileChange = {
    id: newChangeId(),
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    path: writeRes.canonicalRealPath,
    previousPath: null,
    operation: writeRes.operation,
    addedLines: wasBinary || newIsBinary ? null : diff.addedLines,
    removedLines: wasBinary || newIsBinary ? null : diff.removedLines,
    patch: diff.patch,
    beforeHash: writeRes.beforeHash,
    afterHash: writeRes.afterHash,
    isBinary: wasBinary || newIsBinary,
    createdAt: clock.nowIso(),
  };
  recordAppliedToolChange(runtime, change, saved);

  return {
    ok: true,
    path: modelPath,
    operation: writeRes.operation,
    addedLines: change.addedLines,
    removedLines: change.removedLines,
    // 让模型看见自己改了什么：patch 在 computeBoundedLineDiff 内已脱敏，直接回传不新增泄露面。
    patch: change.patch,
    patchTruncated: diff.truncated,
    isBinary: change.isBinary,
    beforeHash: change.beforeHash,
    afterHash: change.afterHash,
    bytesWritten: writeRes.bytesWritten,
    autoApproved: auth.autoApproved,
  };
}

function countAndReplaceExact(
  source: string,
  search: string,
  replacement: string,
  replaceAll: boolean,
  occurrence: number | null = null,
): { nextText: string; count: number; replacedOccurrence: number | null } {
  const positions: number[] = [];
  let cursor = source.indexOf(search);
  while (cursor !== -1) {
    positions.push(cursor);
    cursor = source.indexOf(search, cursor + search.length);
  }
  if (positions.length === 0) {
    return { nextText: source, count: 0, replacedOccurrence: null };
  }
  if (occurrence !== null) {
    if (occurrence > positions.length) {
      return { nextText: source, count: positions.length, replacedOccurrence: null };
    }
    const target = positions[occurrence - 1];
    const nextText =
      source.slice(0, target) + replacement + source.slice(target + search.length);
    return { nextText, count: positions.length, replacedOccurrence: occurrence };
  }
  if (!replaceAll) {
    if (positions.length > 1) {
      return { nextText: source, count: positions.length, replacedOccurrence: null };
    }
    const target = positions[0];
    const nextText =
      source.slice(0, target) + replacement + source.slice(target + search.length);
    return { nextText, count: 1, replacedOccurrence: 1 };
  }

  const parts: string[] = [];
  let lastEnd = 0;
  for (const position of positions) {
    parts.push(source.slice(lastEnd, position), replacement);
    lastEnd = position + search.length;
  }
  parts.push(source.slice(lastEnd));
  return { nextText: parts.join(''), count: positions.length, replacedOccurrence: null };
}

export async function runEditFileTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = validateEditFileArgs(rawArgs);
  const clock = runtime.clock ?? systemClock;
  const session = runtime.service.storage.getSession(context.sessionId);
  if (!session) {
    throw notFound('Session', context.sessionId);
  }

  const policy = runtime.gate.getPathPolicy();
  const preEval = evaluatePath(args.path, session.workspaceRoot, policy);
  if (!preEval.ok || !preEval.canonicalRealPath) {
    throw validationError(`拒绝不安全编辑路径（${preEval.reason ?? 'invalid_path'}）`);
  }
  runtime.gate.assertNotDeadZone(preEval);
  if (session.permissionMode === 'readOnly') {
    throw approvalDenied('当前会话处于只读规划模式（readOnly），禁止所有文件编辑');
  }
  if (!preEval.exists) {
    throw notFound('File', toModelDisplayPath(preEval.canonicalRealPath, preEval.workspaceRootReal));
  }

  const modelPath = toModelDisplayPath(
    preEval.canonicalRealPath,
    preEval.workspaceRootReal,
  );

  const previewSegments =
    args.patches ??
    [
      {
        oldText: args.oldText ?? '',
        newText: args.newText ?? '',
      },
    ];
  const editPreviewSuffix = `\n\n---FILE_PREVIEW---\n${buildEditFileApprovalPreview(previewSegments, preEval.pathTier === 'L1')}`;

  const isProtected = preEval.isProtectedPath;
  let preAuth: AuthorizedWriteContext | null = null;
  if (isProtected) {
    preAuth = await authorizeProtectedWrite(
      runtime.gate,
      {
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        toolName: 'edit_file',
        rawPath: args.path,
        beforeContentHash: null,
        afterContentHash: null,
        newSizeBytes: 0,
        summary: `编辑受保护文件：${modelPath}`,
        consequence:
          `将读取受保护文件 ${modelPath} 的内容并发送给外部模型，随后应用所示差异${args.replaceAll || (args.patches?.length ?? 0) > 1 ? '（全部匹配/批量补丁）' : ''}；风险原因：${preEval.protectedReason ?? '敏感路径'}` +
          editPreviewSuffix,
        sendsToModel: true,
        signal: context.signal,
      },
      modelPath,
    );
  }

  const existing = await safeReadFileWithHandle(
    preAuth ? preAuth.evaluation : preEval,
    runtime.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
  );
  if (existing.truncated || existing.buffer.length !== existing.sizeBytes) {
    throw validationError('文件超出单次安全编辑大小上限');
  }
  if (isBinaryBuffer(existing.buffer)) {
    throw validationError('目标文件为二进制文件，禁止作为文本编辑');
  }

  const expectedHash = args.expectedHash?.toLowerCase() ?? null;
  // 全 0 / 全 f 是模型自造的占位哈希，不是任何内容的真实 SHA-256：按「未提供」处理，
  // 但仍把占位这一事实回给模型，避免它以为自己做了并发保护。真正的并发保护只在
  // expectedHash 来自 read_file 返回的 sha256 时才成立。
  const placeholderExpectedHash =
    expectedHash !== null ? isPlaceholderContentHash(expectedHash) : false;
  if (expectedHash && !placeholderExpectedHash && expectedHash !== existing.sha256.toLowerCase()) {
    throw new CoreError(
      'APPROVAL_MISMATCH',
      `edit_file 的 expectedHash 与磁盘当前内容不一致（期望 ${expectedHash.slice(0, 12)}…，实际 ${existing.sha256.slice(0, 12)}…）；文件可能已被并发修改，请重新读取后再编辑`,
      { recoverable: false },
    );
  }

  if (!isUtf8(existing.buffer)) throw validationError(t('errors.coreTools.editInvalidUtf8'));
  const beforeText = existing.buffer.toString('utf8');
  // 批量补丁按顺序在内存应用，任一段不命中即整批失败、不写盘（原子）。
  const segments =
    args.patches ??
    [
      {
        oldText: args.oldText as string,
        newText: args.newText as string,
        replaceAll: args.replaceAll,
        occurrence: args.occurrence,
      },
    ];

  let workingText = beforeText;
  let totalReplacements = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const result = countAndReplaceExact(
      workingText,
      segment.oldText,
      segment.newText,
      segment.replaceAll ?? false,
      segment.occurrence ?? null,
    );
    const label = segments.length > 1 ? `第 ${index + 1} 段` : '';
    if (result.count === 0) {
      throw validationError(`edit_file ${label}未找到精确匹配的 oldText，整批未改动磁盘`);
    }
    if (segment.occurrence != null && result.replacedOccurrence === null) {
      throw validationError(
        `edit_file ${label}只找到 ${result.count} 处匹配，无法定位第 ${segment.occurrence} 处，整批未改动磁盘`,
      );
    }
    if (segment.occurrence == null && result.count > 1 && !(segment.replaceAll ?? false)) {
      throw validationError(
        `edit_file ${label}找到 ${result.count} 处匹配，请提供更多上下文、用 occurrence 指定第几处，或显式 replaceAll=true`,
      );
    }
    workingText = result.nextText;
    totalReplacements += result.replacedOccurrence !== null ? 1 : result.count;
  }
  const nextText = workingText;

  const newBuf = Buffer.from(nextText, 'utf8');
  const afterHash = computeContentSha256(newBuf);

  const auth =
    preAuth ??
    (await runtime.gate.authorizeWrite({
      sessionId: context.sessionId,
      turnId: context.turnId,
      callId: context.callId,
      toolName: 'edit_file',
      rawPath: args.path,
      beforeContentHash: existing.sha256,
      afterContentHash: afterHash,
      newSizeBytes: newBuf.length,
      currentSizeBytes: existing.sizeBytes,
      summary: `编辑文件：${modelPath}（${totalReplacements} 处替换）`,
      consequence: `将修改 ${modelPath} 中的 ${totalReplacements} 处片段${editPreviewSuffix}`,
      signal: context.signal,
    }));

  context.signal?.throwIfAborted();
  const saved = backupOriginal(runtime, modelPath, existing.buffer, existing.sha256);
  let writeRes: Awaited<ReturnType<typeof safeWriteFileWithHandle>>;
  try {
    writeRes = await safeWriteFileWithHandle(auth.evaluation, newBuf, {
      expectedBeforeHash: existing.sha256,
      allowCreateDirsInsideWorkspace: false,
    });
  } catch (error) {
    throw await mutationFailureAfterCheck(error, args.path, session.workspaceRoot, policy, existing.buffer, saved);
  }

  if (auth.autoApproved) {
    runtime.gate.recordAutoEditUsed(context.sessionId, context.turnId);
  }

  const diff = computeBoundedLineDiff(modelPath, beforeText, nextText, {
    isProtectedPath: auth.evaluation.isProtectedPath,
  });

  const change: FileChange = {
    id: newChangeId(),
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    path: writeRes.canonicalRealPath,
    previousPath: null,
    operation: 'modify',
    addedLines: diff.addedLines,
    removedLines: diff.removedLines,
    patch: diff.patch,
    beforeHash: writeRes.beforeHash,
    afterHash: writeRes.afterHash,
    isBinary: false,
    createdAt: clock.nowIso(),
  };
  recordAppliedToolChange(runtime, change, saved);

  return {
    ok: true,
    path: modelPath,
    operation: 'modify',
    replacements: totalReplacements,
    addedLines: change.addedLines,
    removedLines: change.removedLines,
    patch: change.patch,
    patchTruncated: diff.truncated,
    isBinary: change.isBinary,
    beforeHash: change.beforeHash,
    afterHash: change.afterHash,
    autoApproved: auth.autoApproved,
    ...(placeholderExpectedHash
      ? {
          warnings: [
            'expectedHash 是占位值（全 0 / 全 f），已按「未提供」忽略；只有 read_file 返回的 sha256 才能用于并发保护，请不要自造哈希。',
          ],
        }
      : {}),
  };
}

/**
 * 删除文件：默认移入系统回收站（宿主注入 trashPath，Electron 用 shell.trashItem），
 * 只有 permanent=true 才真正删除。删除永不自动放行，一律经 ExecutionGate 人工审批。
 */
export async function runDeleteFileTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = validateDeleteFileArgs(rawArgs);
  const clock = runtime.clock ?? systemClock;
  const session = runtime.service.storage.getSession(context.sessionId);
  if (!session) {
    throw notFound('Session', context.sessionId);
  }

  const policy = runtime.gate.getPathPolicy();
  const preEval = evaluatePath(args.path, session.workspaceRoot, policy);
  if (!preEval.ok || !preEval.canonicalRealPath) {
    throw validationError(`拒绝不安全删除路径（${preEval.reason ?? 'invalid_path'}）`);
  }
  runtime.gate.assertNotDeadZone(preEval);
  if (session.permissionMode === 'readOnly') {
    throw approvalDenied('当前会话处于只读规划模式（readOnly），禁止删除');
  }
  if (!preEval.exists) {
    throw notFound(
      'File',
      toModelDisplayPath(preEval.canonicalRealPath, preEval.workspaceRootReal),
    );
  }

  const modelPath = toModelDisplayPath(
    preEval.canonicalRealPath,
    preEval.workspaceRootReal,
  );
  const permanent = args.permanent === true;

  // 预览允许返回片段，删除审批和恢复必须绑定整份原件。
  const readOriginal = async (evaluation: typeof preEval) => {
    const limit = Math.min(runtime.maxReadBytes ?? SNAPSHOT_MAX_BYTES, SNAPSHOT_MAX_BYTES);
    const result = await safeReadFileWithHandle(evaluation, limit);
    if (result.truncated || result.buffer.length !== result.sizeBytes) {
      throw validationError(t('errors.coreTools.deleteIncomplete', { limit: formatBackupLimit(limit) }));
    }
    return result;
  };
  const existing = preEval.isProtectedPath ? null : await readOriginal(preEval);

  const authorization = await runtime.gate.authorizeDelete({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    rawPath: args.path,
    beforeContentHash: existing?.sha256 ?? null,
    permanent,
    summary: permanent
      ? `永久删除文件：${modelPath}`
      : `删除文件到系统回收站：${modelPath}`,
    consequence: permanent
      ? `将永久删除 ${modelPath}（${preEval.targetStat?.size ?? 0n} 字节），不可从回收站还原`
      : `将把 ${modelPath}（${preEval.targetStat?.size ?? 0n} 字节）移入系统回收站，可在文件管理器还原`,
    signal: context.signal,
  });
  const approvedPath = authorization.evaluation.canonicalRealPath!;
  const snapshot = await readOriginal(authorization.evaluation);
  if (existing && (existing.sha256 !== snapshot.sha256 || existing.canonicalRealPath !== snapshot.canonicalRealPath)) {
    throw approvalMismatch('文件在删除审批后已更改');
  }
  const beforeHash = snapshot.sha256;
  context.signal?.throwIfAborted();
  const saved = backupOriginal(runtime, modelPath, snapshot.buffer, beforeHash);
  // 快照刷盘期间文件也可能被外部改写，删除前再次核对授权对象。
  if (saved) {
    const latest = await readOriginal(authorization.evaluation);
    if (latest.canonicalRealPath !== snapshot.canonicalRealPath || !latest.buffer.equals(snapshot.buffer)) {
      throw approvalMismatch('文件在备份期间已更改，已停止删除');
    }
  }
  context.signal?.throwIfAborted();

  try {
    if (permanent) {
      fs.rmSync(approvedPath, { force: false });
    } else {
      if (!runtime.trashPath) {
        throw unsupported(
          '当前环境未提供系统回收站能力，请改用永久删除（permanent=true）或手动删除',
        );
      }
      await runtime.trashPath(approvedPath);
    }
  } catch (error) {
    throw await mutationFailureAfterCheck(error, args.path, session.workspaceRoot, policy, snapshot.buffer, saved);
  }

  const change: FileChange = {
    id: newChangeId(),
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    path: approvedPath,
    previousPath: null,
    operation: 'delete',
    addedLines: 0,
    removedLines: null,
    patch: `[deleted ${permanent ? 'permanently' : 'to system trash'}]`,
    beforeHash,
    afterHash: null,
    isBinary: isBinaryBuffer(snapshot.buffer),
    createdAt: clock.nowIso(),
  };
  recordAppliedToolChange(runtime, change, saved);

  return {
    ok: true,
    path: modelPath,
    operation: 'delete',
    permanent,
    sizeBytes: snapshot.sizeBytes,
  };
}

interface SearchMatchItem {
  path: string;
  line: number;
  column: number;
  snippet: string;
}

const RG_PROTECTED_EXCLUDE_GLOBS = [
  '!**/.git/**',
  '!**/.git',
  '!**/.ssh/**',
  '!**/.env',
  '!**/.env*',
  '!**/api_database.env',
  '!**/credentials.json',
  '!**/secrets.json',
  '!**/secrets.yaml',
  '!**/secrets.yml',
  '!**/.npmrc',
  '!**/.pypirc',
  '!**/.netrc',
  '!**/.git-credentials',
  '!**/id_rsa',
  '!**/id_ed25519',
  '!**/id_ecdsa',
  '!**/id_dsa',
  '!**/authorized_keys',
  '!**/known_hosts',
  '!**/*.pem',
  '!**/*.key',
  '!**/*.p12',
  '!**/*.pfx',
  '!**/*.jks',
  '!**/*.keystore',
  '!**/*.crt',
  '!**/*.cer',
  '!**/*.der',
  '!**/*.csr',
  '!**/*.kdbx',
  '!**/*.db',
  '!**/*.sqlite*',
  '!**/User Data',
  '!**/WeChat Files',
  '!**/Tencent Files',
  '!**/Telegram',
  '!**/Discord',
  '!**/*.sqlite3',
  '!**/*.db-wal',
  '!**/*.db-shm',
  '!**/*.db-journal',
  '!**/*.sqlite-wal',
  '!**/*.sqlite-shm',
  '!**/*.sqlite3-wal',
  '!**/*.sqlite3-shm',
];

function buildMinimalSearchEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP']) {
    if (typeof process.env[key] === 'string') {
      env[key] = process.env[key];
    }
  }
  return env;
}

async function searchWithRipgrep(options: {
  rgBin: string;
  targetPath: string;
  workspaceRoot: string;
  workspaceRootReal: string | null;
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null;
  allowCrossWorkspaceMatch: boolean;
  query: string;
  isRegex: boolean;
  caseSensitive: boolean;
  maxResults: number;
  timeoutMs: number;
  policy?: PathPolicyConfig;
  signal?: AbortSignal;
}): Promise<{ matches: SearchMatchItem[]; truncated: boolean }> {
  const args: string[] = [
    '--json',
    '--no-ignore',
    '--hidden',
    '--no-follow',
    '--max-depth',
    String(DEFAULT_MAX_SEARCH_DEPTH),
    '--max-filesize',
    '1M',
    options.isRegex ? '--regexp' : '--fixed-strings',
  ];

  args.pop();
  if (!options.isRegex) {
    args.push('--fixed-strings');
  }
  args.push(options.caseSensitive ? '--case-sensitive' : '--ignore-case');
  for (const g of RG_PROTECTED_EXCLUDE_GLOBS) {
    args.push('--iglob', g);
  }
  for (const root of restrictedSearchRoots(options.workspaceRoot, options.policy)) {
    const relative = path.relative(options.targetPath, root);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    const escaped = relative.split(path.sep).map((part) => part.replace(/[[\]{}*?!\\]/g, '\\$&')).join('/');
    args.push('--iglob', `!/${escaped}`, '--iglob', `!/${escaped}/**`);
  }
  args.push('--', options.query, options.targetPath);

  return await new Promise<{ matches: SearchMatchItem[]; truncated: boolean }>((resolve, reject) => {
    const child = spawn(options.rgBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: buildMinimalSearchEnv(),
    });

    const matches: SearchMatchItem[] = [];
    let truncated = false;
    let settled = false;
    let stdoutBuffer = '';
    let stderrTail = '';

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finishOk = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ matches, truncated });
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finishErr(new CoreError('ABORTED', '搜索操作已取消', { recoverable: true }));
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      truncated = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      finishOk();
    }, options.timeoutMs);
    timer.unref?.();

    const processLine = (line: string): void => {
      if (!line.trim() || matches.length >= options.maxResults) {
        return;
      }
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (obj.type !== 'match') {
        return;
      }
      const data = obj.data as Record<string, unknown> | undefined;
      const pathObj = data?.path as { text?: string } | undefined;
      const linesObj = data?.lines as { text?: string } | undefined;
      const lineNum = typeof data?.line_number === 'number' ? data.line_number : 1;
      const submatches = Array.isArray(data?.submatches)
        ? (data.submatches as Array<{ start?: number }>)
        : [];
      const col = typeof submatches[0]?.start === 'number' ? submatches[0].start + 1 : 1;
      const rawFile = pathObj?.text;
      if (typeof rawFile !== 'string') {
        return;
      }

      const ev = evaluatePath(rawFile, options.workspaceRoot, options.policy);
      if (
        !ev.ok ||
        !ev.canonicalRealPath ||
        ev.isProtectedPath ||
        ev.isVaultPath ||
        (!options.allowCrossWorkspaceMatch && ev.isCrossWorkspace)
      ) {
        return;
      }

      const rawLineText = typeof linesObj?.text === 'string' ? linesObj.text : '';
      const trimmedLine = rawLineText.replace(/[\r\n]+$/, '');
      const clipped =
        trimmedLine.length > MAX_SEARCH_SNIPPET_CHARS
          ? `${trimmedLine.slice(0, MAX_SEARCH_SNIPPET_CHARS)}...`
          : trimmedLine;
      const safeSnippet = redactSensitiveText(clipped, { redactEnvAssignments: true }).text;

      matches.push({
        path: toModelDisplayPath(
          ev.canonicalRealPath,
          options.workspaceRootReal,
          options.peerWorkspaces,
        ),
        line: lineNum,
        column: col,
        snippet: safeSnippet,
      });

      if (matches.length >= options.maxResults) {
        truncated = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let nlIdx = stdoutBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = stdoutBuffer.slice(0, nlIdx);
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
        processLine(line);
        nlIdx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-500);
    });

    child.once('error', (err) => {
      finishErr(err);
    });

    child.once('close', (code) => {
      if (stdoutBuffer.trim()) {
        processLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      if (settled) return;
      if (code === 0 || code === 1 || truncated) {
        finishOk();
        return;
      }
      finishErr(
        validationError(
          `代码搜索执行失败（exit=${String(code)}）`,
          stderrTail ? redactSensitiveText(stderrTail).text : undefined,
        ),
      );
    });
  });
}

async function searchWithBoundedFsWalk(options: {
  targetPath: string;
  workspaceRoot: string;
  workspaceRootReal: string | null;
  peerWorkspaces?: readonly PeerWorkspaceEntry[] | null;
  allowCrossWorkspaceMatch: boolean;
  query: string;
  isRegex: boolean;
  caseSensitive: boolean;
  maxResults: number;
  maxFiles: number;
  timeoutMs: number;
  policy?: PathPolicyConfig;
  signal?: AbortSignal;
}): Promise<{ matches: SearchMatchItem[]; truncated: boolean }> {
  const startedAt = Date.now();
  const matches: SearchMatchItem[] = [];
  let truncated = false;
  let filesVisited = 0;

  let regex: RegExp | null = null;
  if (options.isRegex) {
    try {
      regex = new RegExp(options.query, options.caseSensitive ? '' : 'i');
    } catch (err) {
      throw validationError(
        `无效的正则表达式：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const needle = options.caseSensitive ? options.query : options.query.toLowerCase();

  const stack: Array<{ dir: string; depth: number }> = [];
  const rootStat = fs.lstatSync(options.targetPath);
  if (rootStat.isSymbolicLink()) {
    return { matches, truncated: false };
  }
  if (rootStat.isFile()) {
    stack.push({ dir: path.dirname(options.targetPath), depth: 0 });
  } else if (rootStat.isDirectory()) {
    stack.push({ dir: options.targetPath, depth: 0 });
  }

  const singleFileTarget = rootStat.isFile() ? options.targetPath : null;

  while (stack.length > 0) {
    if (options.signal?.aborted) {
      throw new CoreError('ABORTED', '搜索操作已取消', { recoverable: true });
    }
    if (Date.now() - startedAt > options.timeoutMs) {
      truncated = true;
      break;
    }
    const current = stack.pop()!;
    if (current.depth > DEFAULT_MAX_SEARCH_DEPTH) {
      truncated = true;
      continue;
    }

    let entries: fs.Dirent[];
    if (singleFileTarget) {
      entries = [];
    } else {
      try {
        entries = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
    }

    const candidates = singleFileTarget
      ? [singleFileTarget]
      : entries.map((e) => path.join(current.dir, e.name));

    for (const fullPath of candidates) {
      if (matches.length >= options.maxResults || filesVisited >= options.maxFiles) {
        truncated = true;
        break;
      }
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        continue;
      }
      if (isProtectedSearchEntry(fullPath, options.workspaceRootReal, options.policy)) {
        continue;
      }
      if (lst.isDirectory()) {
        if (!singleFileTarget) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!lst.isFile() || lst.size > DEFAULT_MAX_READ_BYTES) {
        continue;
      }

      const ev = evaluatePath(fullPath, options.workspaceRoot, options.policy);
      if (
        !ev.ok ||
        !ev.canonicalRealPath ||
        ev.isProtectedPath ||
        ev.isVaultPath ||
        (!options.allowCrossWorkspaceMatch && ev.isCrossWorkspace)
      ) {
        continue;
      }

      filesVisited += 1;
      let readRes;
      try {
        readRes = await safeReadFileWithHandle(ev, DEFAULT_MAX_READ_BYTES);
      } catch {
        continue;
      }
      if (isBinaryBuffer(readRes.buffer)) {
        continue;
      }
      const lines = readRes.buffer.toString('utf8').replace(/\r\n/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        let col = -1;
        if (regex) {
          const m = regex.exec(line);
          if (m) col = m.index + 1;
        } else {
          const hay = options.caseSensitive ? line : line.toLowerCase();
          const pos = hay.indexOf(needle);
          if (pos !== -1) col = pos + 1;
        }
        if (col !== -1) {
          const clipped =
            line.length > MAX_SEARCH_SNIPPET_CHARS
              ? `${line.slice(0, MAX_SEARCH_SNIPPET_CHARS)}...`
              : line;
          const safeSnippet = redactSensitiveText(clipped, {
            redactEnvAssignments: true,
          }).text;
          matches.push({
            path: toModelDisplayPath(
              ev.canonicalRealPath,
              options.workspaceRootReal,
              options.peerWorkspaces,
            ),
            line: i + 1,
            column: col,
            snippet: safeSnippet,
          });
          if (matches.length >= options.maxResults) {
            truncated = true;
            break;
          }
        }
      }
    }
    if (singleFileTarget || matches.length >= options.maxResults) {
      break;
    }
  }

  return { matches, truncated };
}

export async function runSearchCodeTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = validateSearchCodeArgs(rawArgs);
  const peerWorkspaces = getRuntimePeerWorkspaces(runtime, context.sessionId);
  const resolvedInputPath =
    args.path && args.path.trim().length > 0
      ? resolvePeerInputPath(args.path.trim(), peerWorkspaces)
      : args.path;
  const auth = await runtime.gate.authorizeSearch({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    rawPath: resolvedInputPath,
    signal: context.signal,
  });

  const targetCanonical = auth.evaluation.canonicalRealPath!;
  if (!auth.evaluation.exists) {
    throw notFound(
      'Path',
      toModelDisplayPath(targetCanonical, auth.evaluation.workspaceRootReal, peerWorkspaces),
    );
  }

  const maxResults = Math.min(args.maxResults ?? 50, 200);
  const offset = args.offset ?? 0;
  // countOnly/分页需要越过 maxResults 继续找：按需放大抓取上限，返回前再切片。
  const fetchLimit = args.countOnly
    ? Math.max(maxResults, 200)
    : Math.min(offset + maxResults, 1000);
  const timeoutMs = runtime.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const policy = runtime.gate.getPathPolicy();
  const rgBin = resolveRipgrepBinaryPath(runtime.rgPath);

  if (!auth.evaluation.isProtectedPath && fs.existsSync(rgBin)) {
    try {
      const rgRes = await searchWithRipgrep({
        rgBin,
        targetPath: targetCanonical,
        workspaceRoot: auth.session.workspaceRoot,
        workspaceRootReal: auth.evaluation.workspaceRootReal,
        peerWorkspaces,
        allowCrossWorkspaceMatch: auth.evaluation.isCrossWorkspace,
        query: args.query,
        isRegex: args.isRegex ?? false,
        caseSensitive: args.caseSensitive ?? false,
        maxResults: fetchLimit,
        timeoutMs,
        policy,
        signal: context.signal,
      });
      return buildSearchResult(args, 'ripgrep', rgRes.matches, rgRes.truncated, maxResults, offset);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const walkRes = await searchWithBoundedFsWalk({
    targetPath: targetCanonical,
    workspaceRoot: auth.session.workspaceRoot,
    workspaceRootReal: auth.evaluation.workspaceRootReal,
    peerWorkspaces,
    allowCrossWorkspaceMatch: auth.evaluation.isCrossWorkspace,
    query: args.query,
    isRegex: args.isRegex ?? false,
    caseSensitive: args.caseSensitive ?? false,
    maxResults: fetchLimit,
    maxFiles: runtime.maxSearchFilesFallback ?? DEFAULT_MAX_SEARCH_FILES,
    timeoutMs,
    policy,
    signal: context.signal,
  });

  return buildSearchResult(
    args,
    'fs-walk',
    walkRes.matches,
    walkRes.truncated,
    maxResults,
    offset,
  );
}

/** 统一组装检索结果：分页切片 + hasMore/nextOffset + countOnly。 */
function buildSearchResult(
  args: { query: string; countOnly?: boolean },
  engine: 'ripgrep' | 'fs-walk',
  allMatches: readonly SearchMatchItem[],
  scanTruncated: boolean,
  maxResults: number,
  offset: number,
): JsonValue {
  if (args.countOnly) {
    return {
      ok: true,
      query: args.query,
      engine,
      countOnly: true,
      totalMatches: allMatches.length,
      atLeast: scanTruncated,
    };
  }
  const page = allMatches.slice(offset, offset + maxResults);
  const hasMore = allMatches.length > offset + page.length;
  return {
    ok: true,
    query: args.query,
    engine,
    matches: page.map((m) => ({
      path: m.path,
      line: m.line,
      column: m.column,
      snippet: m.snippet,
    })),
    offset,
    totalReturned: page.length,
    hasMore,
    nextOffset: hasMore ? offset + page.length : null,
    truncated: scanTruncated || hasMore,
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析可用的 bash 可执行文件路径。
 * Windows 优先级：
 * 1. 环境变量 JIUSHILILU_BASH_PATH / GIT_BASH_PATH
 * 2. PATH 上 git.exe 相邻 ../bin/bash.exe / ../usr/bin/bash.exe
 * 3. 标准 Git 安装目录
 * 4. PATH 上非 System32 的 bash.exe
 * 5. 兜底 wsl.exe / System32\bash.exe
 */
export function resolveBashExecutable(
  env: Record<string, string | undefined> = process.env,
  existsFn: (p: string) => boolean = isExecutableFile,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') {
    const custom = env.JIUSHILILU_BASH_PATH?.trim();
    if (custom && existsFn(custom)) return custom;
    for (const candidate of ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']) {
      if (existsFn(candidate)) return candidate;
    }
    const pathDirs = (env.PATH ?? '')
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter(Boolean);
    for (const dir of pathDirs) {
      const candidate = path.join(dir, 'bash');
      if (existsFn(candidate)) return candidate;
    }
    throw validationError('未找到可用的 bash 可执行文件，请安装 bash 或配置 JIUSHILILU_BASH_PATH');
  }

  for (const key of ['JIUSHILILU_BASH_PATH', 'GIT_BASH_PATH'] as const) {
    const custom = env[key]?.trim();
    if (custom && existsFn(custom)) {
      return custom;
    }
  }

  const pathEntries = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);

  // 2. PATH 上 git.exe 相邻 ../bin/bash.exe / ../usr/bin/bash.exe
  for (const dir of pathEntries) {
    const gitExe = path.win32.join(dir, 'git.exe');
    if (!existsFn(gitExe)) continue;
    const candidates = [
      path.win32.resolve(dir, '..', 'bin', 'bash.exe'),
      path.win32.resolve(dir, '..', 'usr', 'bin', 'bash.exe'),
      path.win32.join(dir, 'bash.exe'),
    ];
    for (const candidate of candidates) {
      if (existsFn(candidate)) return candidate;
    }
  }

  // 3. 标准 Git 安装目录
  const gitBases = [
    env.ProgramFiles ? path.win32.join(env.ProgramFiles, 'Git') : 'C:\\Program Files\\Git',
    env['ProgramFiles(x86)']
      ? path.win32.join(env['ProgramFiles(x86)'], 'Git')
      : 'C:\\Program Files (x86)\\Git',
    ...(env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git')] : []),
  ];
  for (const base of gitBases) {
    for (const rel of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
      const candidate = path.win32.join(base, rel);
      if (existsFn(candidate)) return candidate;
    }
  }

  // 4. PATH 上非 System32 的 bash.exe
  const systemRoot = (env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows').toLowerCase();
  const system32Prefix = path.win32.join(systemRoot, 'system32');
  for (const dir of pathEntries) {
    const norm = dir.toLowerCase();
    if (norm === system32Prefix || norm.startsWith(`${system32Prefix}\\`)) {
      continue;
    }
    const candidate = path.win32.join(dir, 'bash.exe');
    if (existsFn(candidate)) return candidate;
  }

  // 5. 兜底 wsl.exe / System32\bash.exe
  const system32Dir = path.win32.join(env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows', 'System32');
  const wslSystem32 = path.win32.join(system32Dir, 'wsl.exe');
  if (existsFn(wslSystem32)) return wslSystem32;
  for (const dir of pathEntries) {
    const wslCandidate = path.win32.join(dir, 'wsl.exe');
    if (existsFn(wslCandidate)) return wslCandidate;
  }
  const bashSystem32 = path.win32.join(system32Dir, 'bash.exe');
  if (existsFn(bashSystem32)) return bashSystem32;

  throw validationError(
    '未找到可用的 bash 可执行文件（已检查 JIUSHILILU_BASH_PATH、GIT_BASH_PATH、Git Bash 与 WSL）。请安装 Git for Windows 或启用 WSL，或配置 JIUSHILILU_BASH_PATH。',
  );
}

function powerShellInvocation(command: string, args?: readonly string[]): string {
  return args?.length ? `& ${quotePowerShell(command)} ${args.map(quotePowerShell).join(' ')}` : command;
}

function buildPowerShellEncodedCommand(command: string, args?: readonly string[]): string {
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    powerShellInvocation(command, args),
    'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
  ].join('; ');
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * 执行命令：经 Windows 原生写沙箱（helper 可用时）在会话工作区运行，回传退出码与截断后的输出。
 * 任意档位都要经 authorizeExec 审批（full 自动放行并记审计），readOnly 直接拒绝。
 */
export async function runCommandTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  if (context.directRetryInput !== undefined && !isDeepStrictEqual(rawArgs, context.directRetryInput)) {
    throw validationError(t('chat.sandbox.retryInputChanged'));
  }
  const args = validateRunCommandArgs(rawArgs);
  const runner = runtime.commandRunner;
  const settings = runner?.readSettings();
  const shell = args.shell ?? settings?.defaultShell ?? 'cmd';
  const env = settings?.env ?? runtime.commandEnv ?? (process.env as Record<string, string>);
  const bypassSandbox = context.bypassSandboxOnce === true;
  const sandbox = runner
    ? resolveCommandSandbox({
      settings: runner.sandbox,
      workspaceRoot: getSessionWorkspaceRootForError(runtime.service, context.sessionId),
      bypassSandboxOnce: bypassSandbox || settings?.commandSandboxMode === 'direct',
    })
    : null;
  if (bypassSandbox && !sandbox) throw unsupported('Windows Job Object');
  if (
    process.platform === 'win32'
    && runner
    && runner.sandbox?.enabled !== false
    && settings?.commandSandboxMode !== 'direct'
    && !sandbox
  ) {
    const fallbackCwd = args.cwd?.trim() || getSessionWorkspaceRootForError(runtime.service, context.sessionId) || undefined;
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: 'Windows 工作区沙箱 helper 缺失，已拒绝无隔离执行。',
      error: 'Windows workspace sandbox helper missing',
      command: args.command,
      shell,
      sandboxed: false,
      sandboxMode: 'workspace',
      sandboxBlocked: true,
      ...(fallbackCwd ? { effectiveCwd: fallbackCwd } : {}),
    };
  }
  if (runner && settings?.persistent && !args.background && !bypassSandbox && (shell !== 'cmd' || process.platform === 'win32')) {
    return runner.pool.use(context.sessionId, shell, env, context.signal, (terminal, signal) =>
      runAuthorizedCommand(runtime, args, { ...context, signal }, shell, env, terminal, sandbox), sandbox);
  }
  return runAuthorizedCommand(runtime, args, context, shell, env, undefined, sandbox);
}

async function runAuthorizedCommand(
  runtime: ToolRuntimeOptions,
  args: RunCommandArgs,
  context: ToolExecutionContext,
  shell: CommandShell,
  env: Record<string, string>,
  terminal?: ShellSession,
  sandbox?: SandboxSessionContext | null,
): Promise<JsonValue> {
  const session = runtime.service.storage.getSession(context.sessionId);
  if (!session) {
    throw notFound('Session', context.sessionId);
  }
  if (session.permissionMode === 'readOnly') {
    throw approvalDenied('当前会话处于只读规划模式（readOnly），禁止执行命令');
  }

  const policy = runtime.gate.getPathPolicy();
  const cwdRaw = args.cwd?.trim() || terminal?.cwd || session.workspaceRoot;
  const cwdEval = evaluatePath(cwdRaw, session.workspaceRoot, policy);
  if (!cwdEval.ok || !cwdEval.canonicalRealPath) {
    throw validationError(`拒绝不安全工作目录（${cwdEval.reason ?? 'invalid_path'}）`);
  }
  if (cwdEval.isVaultPath && (policy?.blockVaultPaths ?? true)) {
    throw approvalDenied('命中受保护 Vault 路径，禁止在其中执行命令');
  }

  const commandLine =
    args.args && args.args.length > 0
      ? [args.command, ...args.args]
          .map((part) => (/\s/.test(part) ? `"${part}"` : part))
          .join(' ')
      : args.command.trim();
  const bashExecutable = shell === 'bash' ? resolveBashExecutable(env) : null;
  const bashKind = process.platform === 'win32' && bashExecutable !== null
    ? classifyWindowsBashLauncher(bashExecutable)
    : null;
  if (bashKind === 'wsl' && sandbox?.mode === 'workspace') {
    const error = t('chat.sandbox.wslUnavailable');
    return {
      ok: false, exitCode: null, stdout: '', stderr: error, error,
      command: redactSensitiveText(commandLine).text, shell, sandboxed: false,
      sandboxMode: 'workspace', sandboxBlocked: true, effectiveCwd: cwdEval.canonicalRealPath,
    };
  }
  const executionBoundary = sandbox && (sandbox.mode === 'direct' || bashKind === 'msys')
    ? '按当前账户权限访问文件和网络，由 Job Object 管理进程树'
    : sandbox
      ? 'Windows 写沙箱只允许写入工作区和临时目录，网络无额外限制'
      : '按当前账户权限访问文件和网络';
  await runtime.gate.authorizeExec({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    command: commandLine,
    cwd: cwdEval.canonicalRealPath,
    isCrossWorkspace: cwdEval.isCrossWorkspace,
    summary: `执行命令${args.background ? '（后台）' : ''}：${redactSensitiveText(commandLine).text}`,
    userApprovedDirectRetry: context.bypassSandboxOnce === true && context.directRetryInput !== undefined,
    consequence: `将在 ${cwdEval.canonicalRealPath} 执行该命令（shell=${shell}${args.background ? '，后台持续运行' : ''}；${executionBoundary}），请确认命令安全`,
    signal: context.signal,
  });

  if (context.signal?.aborted) throw commandAborted();

  const psBin = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const comSpec = env.ComSpec ?? env.COMSPEC ?? process.env.ComSpec ?? 'cmd.exe';
  const timeoutMs = args.timeoutMs ?? 60_000;
  const startedAt = Date.now();
  if (terminal && bashKind !== 'wsl') {
    const launch = shell === 'powershell' ? { executable: psBin, args: [] }
      : shell === 'bash' ? { executable: bashExecutable!, args: ['--noprofile', '--norc'] }
        : { executable: comSpec, args: ['/d', '/q', '/v:off'] };
    const line = shell === 'powershell' ? powerShellInvocation(args.command, args.args) : commandLine;
    try {
      const output = await terminal.run(launch, line, cwdEval.canonicalRealPath, timeoutMs);
      return {
        ...output, ok: !output.timedOut && output.exitCode === 0 && !output.sandboxBlocked, shell,
        command: redactSensitiveText(commandLine).text,
        stdout: redactSensitiveText(output.stdout).text, stderr: redactSensitiveText(output.stderr).text,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(output.sandboxBlocked ? { effectiveCwd: cwdEval.canonicalRealPath } : {}),
      };
    } catch (error) {
      if (isCoreError(error)) throw error;
      return { ok: false, error: redactSensitiveText(error instanceof Error ? error.message : String(error)).text,
        command: redactSensitiveText(commandLine).text, shell, durationMs: Math.max(0, Date.now() - startedAt) };
    }
  }

  const detached = Boolean(runtime.commandRunner) && !args.background && process.platform !== 'win32';
  const sandboxInfo: { sandboxed: boolean; mode: SandboxMode | null } = { sandboxed: false, mode: null };
  const sandboxPlan = (executable: string, argv: string[], rawCommandLine?: string): SandboxSpawnPlan | null => {
    if (!sandbox) return null;
    const plan = sandbox.backend.prepareSpawn({
      executable,
      args: argv,
      rawCommandLine,
      cwd: cwdEval.canonicalRealPath as string,
      env,
    });
    sandboxInfo.sandboxed = plan.sandboxed;
    sandboxInfo.mode = plan.mode;
    return plan;
  };
  const spawnChild = (background: boolean): ChildProcess => {
    const stdio = background ? (['pipe', 'pipe', 'pipe'] as const) : (['ignore', 'pipe', 'pipe'] as const);
    if (shell === 'powershell') {
      const argv = ['-NoProfile', '-NonInteractive', '-EncodedCommand', buildPowerShellEncodedCommand(args.command, args.args)];
      const plan = sandboxPlan(psBin, argv);
      return spawn(plan?.command ?? psBin, plan?.args ?? argv, {
        cwd: plan?.cwd ?? cwdEval.canonicalRealPath as string,
        windowsHide: true,
        detached,
        env: plan?.env ?? env,
        stdio: [...stdio],
        ...(plan ? { windowsVerbatimArguments: plan.windowsVerbatimArguments } : {}),
      });
    }
    if (shell === 'bash') {
      const bin = bashExecutable!;
      const isWslExe = path.basename(bin).toLowerCase() === 'wsl.exe';
      const argv = isWslExe ? ['bash', '-c', commandLine] : ['-c', commandLine];
      const plan = sandboxPlan(bin, argv);
      return spawn(plan?.command ?? bin, plan?.args ?? argv, {
        cwd: plan?.cwd ?? cwdEval.canonicalRealPath as string,
        windowsHide: true,
        detached,
        env: plan?.env ?? env,
        stdio: [...stdio],
        ...(plan ? { windowsVerbatimArguments: plan.windowsVerbatimArguments } : {}),
      });
    }

    const cmdArg = commandLine.startsWith('"') ? `"${commandLine}"` : commandLine;
    if (process.platform === 'win32') {
      const argv = ['/d', '/s', '/c', cmdArg];
      // Windows 下把参数**原样**交给 cmd，不让 Node 再做一层转义。
      //
      // 真因（实证，非推断）：Node 默认会对 spawn 参数做 Windows 命令行转义，
      // 我们拼好的 `git commit -m "中文 提交 信息"` 里那对引号被它转义成字面量，
      // cmd 收到后 argv 变成 `["\"中文","提交","信息\""]` —— git 只把第一段当信息，
      // 其余变成 pathspec，报 `pathspec '提交' did not match`。
      // 中文提交信息必带空格，于是按 U4-B 指引（成员改完要 git commit）做的成员
      // **必然失败**、反复重试烧光工具步上限，⑫ 合并的默认路径被卡死。
      //
      // 为什么不是「外包一层引号抵消 /s」：那条草案已实证否证——
      // `/d /s /c "<line>"`、去 /s、双层引号四种写法**全部**让 cmd 报
      // `'"git init -q"' is not recognized`（整条命令被当成一个程序名）。
      // 加 windowsVerbatimArguments 后，现有 flags 与 commandLine 一字不改即可，
      // 且 cmd 内建（echo/dir）、`&&` 串联、重定向全部保持可用（修法 B 的能力要求）。
      //
      // 沙箱路径把同一份原样命令行经 b64 交给 helper，引号逐字保留。
      const rawCommandLine = `${quoteWindowsArgument(comSpec)} /d /s /c ${cmdArg}`;
      const plan = sandboxPlan(comSpec, argv, rawCommandLine);
      return spawn(plan?.command ?? comSpec, plan?.args ?? argv, {
        cwd: plan?.cwd ?? cwdEval.canonicalRealPath as string,
        windowsHide: true,
        detached,
        env: plan?.env ?? env,
        stdio: [...stdio],
        windowsVerbatimArguments: plan?.windowsVerbatimArguments ?? true,
      });
    }
    return spawn(args.command, args.args ?? [], {
      cwd: cwdEval.canonicalRealPath as string,
      windowsHide: true,
      detached,
      env,
      stdio: [...stdio],
    });
  };
  if (args.background === true) {
    if (!runtime.backgroundTasks) {
      throw unsupported('当前运行环境未启用后台任务管理器');
    }
    const child = spawnChild(true);
    const peerWorkspaces = getRuntimePeerWorkspaces(runtime, context.sessionId);
    const task = runtime.backgroundTasks.register({
      sessionId: context.sessionId,
      command: commandLine,
      shell,
      cwd: toModelDisplayPath(cwdEval.canonicalRealPath, cwdEval.workspaceRootReal, peerWorkspaces),
      child,
    });
    return {
      ok: true,
      background: true,
      taskId: task.taskId,
      pid: task.pid,
      shell: task.shell,
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      sandboxed: sandboxInfo.sandboxed,
      sandboxMode: sandboxInfo.mode,
      // 后台进程尚未结算，写沙箱拦截需要退出码与 stderr 才能判定。
      sandboxBlocked: sandboxInfo.sandboxed ? null : false,
    };
  }

  return await new Promise<JsonValue>((resolve, reject) => {
    const child = spawnChild(false);

    const MAX_CHARS = 64 * 1024;
    let stdout = '';
    let stderr = '';
    let truncated = false;
    const cap = (current: string, text: string): string => {
      const next = current + text;
      if (next.length > MAX_CHARS) {
        truncated = true;
        return next.slice(next.length - MAX_CHARS);
      }
      return next;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = cap(stdout, chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = cap(stderr, chunk.toString('utf8'));
    });

    const terminate = () => {
      if (!child.pid || !runtime.commandRunner?.killProcessTree(child.pid)) child.kill('SIGKILL');
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', terminate);
    };
    context.signal?.addEventListener('abort', terminate, { once: true });
    if (context.signal?.aborted) terminate();

    child.on('error', (err) => {
      cleanup();
      if (context.signal?.aborted) return reject(commandAborted());
      resolve({
        ok: false,
        error: redactSensitiveText(err.message).text,
        command: redactSensitiveText(commandLine).text,
        shell,
        durationMs: Math.max(0, Date.now() - startedAt),
        sandboxed: sandboxInfo.sandboxed,
        sandboxMode: sandboxInfo.mode,
        sandboxBlocked: false,
      });
    });

    child.on('close', (code) => {
      cleanup();
      if (context.signal?.aborted) return reject(commandAborted());
      const sandboxBlocked = sandboxInfo.sandboxed && sandbox
        ? sandbox.backend.detectSandboxBlocked(code, stderr)
        : false;
      resolve({
        ok: !timedOut && code === 0 && !sandboxBlocked,
        exitCode: code,
        timedOut,
        command: redactSensitiveText(commandLine).text,
        shell,
        stdout: redactSensitiveText(stdout).text,
        stderr: redactSensitiveText(stderr).text,
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
        sandboxed: sandboxInfo.sandboxed,
        sandboxMode: sandboxInfo.mode,
        // 只有真经过写沙箱的命令才可能命中「写拒绝」；direct-job / 透传一律 false。
        sandboxBlocked,
        ...(sandboxBlocked ? { effectiveCwd: cwdEval.canonicalRealPath } : {}),
      });
    });
  });
}

export function getSessionWorkspaceRootForError(
  service: ToolServiceDeps,
  sessionId: string,
): string | null {
  return getWorkspaceRootReal(service, sessionId);
}
