import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ExternalCliAgentProfile,
  ExternalCliDiffSnapshot,
  ExternalCliDispatchInput,
  ExternalCliRolePreset,
  ExternalCliScanItem,
  ExternalCliSettings,
  ExternalCliStreamEntry,
  ExternalCliTaskSummary,
} from '../shared/desktop.js';
import { te } from '../shared/i18n/external-cli.js';
import { approvalDenied, notFound, unsupported, validationError } from '../core/errors.js';
import { redactSecrets } from '../core/provider/config.js';
import { redactCredentialUrls, redactSensitiveText } from '../core/security/redactor.js';
import { isSensitiveEnvKey, isSensitiveEnvValue, sanitizeChildEnv } from '../host/env-sanitizer.js';
import { spawnPtyWithFallback, type NodePtyModule } from '../host/pty-host.js';

const execFileAsync = promisify(execFile);

/**
 * 外援（外部官方 CLI）协同服务。
 *
 * 三条硬约束写死在实现里，不靠提示词：
 * ① **零额度/账单抓取**：本模块不引入任何 HTTP 客户端，也不读第三方 OAuth 凭据。
 *    单次 `tokens` / `duration` 只从官方 CLI 自己打印的公开 JSON 流尾部解析；
 *    账号额度查询交还用户自己的原生命令（`/status`、`/usage`，见 PTY 模式）。
 * ② **子进程环境净化**：默认只带操作系统基础变量（`sanitizeChildEnv`），
 *    宿主的 API Key / `JIUSHILILU_*` / `APIVAULT` 一律不外传；只有用户在档案里
 *    明确 allowlist 的变量名才会补回。
 * ③ **不碰 SQLite `messages`**：任务状态只活在内存里，进度事件经回调上抛，
 *    没有任何消息落库入口——外援的输出永远不会伪装成用户气泡。
 */

export const EXTERNAL_CLI_STREAM_ENTRY_LIMIT = 800;
export const EXTERNAL_CLI_PROGRESS_THROTTLE_MS = 500;
const DIFF_TEXT_LIMIT = 200_000;
const MAX_JSON_TAIL_LINES = 400;
const STREAM_HASH_CHUNK_BYTES = 1024 * 1024;

export type ExternalCliTaskStatus = ExternalCliTaskSummary['status'];

export interface ExternalCliDiffFile {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface ExternalCliEvent {
  type: 'task' | 'output' | 'completed';
  task: ExternalCliTaskSummary;
  entry?: ExternalCliStreamEntry;
  ptyData?: string;
  internalSummary?: string;
  /** 完成事件只在主会话内部仲裁，绝不渲染成用户消息。 */
  visibility?: 'internal';
  /** 完成事件附带的 worktree Diff 清单（只列文件与增删行数，不带文件内容）。 */
  diffManifest?: ExternalCliDiffFile[];
}

export interface ExternalCliDispatchApprovalRequest {
  profileId: string;
  profileName: string;
  mode: 'read_only' | 'worktree';
  delivery: 'worker' | 'handoff';
  sessionId: string | null;
  workspaceRoot: string | null;
  promptPreview: string;
  readOnlyEnforcement: 'cli_flag' | 'prompt_only' | 'unconstrained_pty';
}

export type ExternalCliDispatchApprovalDecision = 'deny' | 'once' | 'session';

export interface ExternalCliOfficialPreset {
  id: string;
  name: string;
  binaryNames: readonly string[];
  rolePreset?: ExternalCliRolePreset;
  supportsResume: boolean;
  /** 是否默认带 JSON 流输出（单次 tokens 只能从这里来）。 */
  json: boolean;
}

type SpawnFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    windowsHide?: boolean;
    windowsVerbatimArguments?: boolean;
  },
) => ChildProcess;

export interface ExternalCliGitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExternalCliGitRunner {
  run(args: string[], cwd: string): Promise<ExternalCliGitResult>;
}

const systemGitRunner: ExternalCliGitRunner = {
  async run(args, cwd) {
    try {
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      });
      return { ok: true, code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        code: typeof e.code === 'number' ? e.code : -1,
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' && e.stderr.trim() ? e.stderr : e.message ?? '',
      };
    }
  },
};

interface PresetInvocation {
  readOnlyFlagSupported: boolean;
  /** 非交互一次性执行参数（prompt 已包含在返回的数组里）。 */
  buildArgs(prompt: string, json: boolean, mode: 'read_only' | 'worktree'): string[];
  /** 续聊参数（`resume <sessionId>`），返回值不再追加原 prompt。 */
  buildResumeArgs(sessionId: string, prompt: string, mode: 'read_only' | 'worktree'): string[];
  /** 交互式 PTY 参数（不带 prompt，用户在终端里自己打）。 */
  buildInteractiveArgs(sessionId: string | null, mode: 'read_only' | 'worktree'): string[];
}

const PRESET_INVOCATIONS: Record<string, PresetInvocation> = {
  codex: {
    readOnlyFlagSupported: true,
    buildArgs: (prompt, json, mode) => [
      'exec',
      ...(mode === 'read_only' ? ['-s', 'read-only'] : []),
      ...(json ? ['--json'] : []),
      prompt,
    ],
    buildResumeArgs: (sessionId, prompt, mode) => [
      ...(mode === 'read_only' ? ['-s', 'read-only'] : []),
      'exec',
      'resume',
      '--json',
      sessionId,
      prompt,
    ],
    buildInteractiveArgs: (sessionId, mode) => [
      ...(mode === 'read_only' ? ['-s', 'read-only'] : []),
      ...(sessionId ? ['resume', sessionId] : []),
    ],
  },
  claude: {
    readOnlyFlagSupported: true,
    buildArgs: (prompt, json, mode) => [
      '-p',
      ...(mode === 'read_only' ? ['--permission-mode', 'plan'] : []),
      ...(json ? ['--output-format', 'stream-json', '--verbose'] : []),
      prompt,
    ],
    buildResumeArgs: (sessionId, prompt, mode) => [
      '-p',
      ...(mode === 'read_only' ? ['--permission-mode', 'plan'] : []),
      '--resume',
      sessionId,
      '--output-format',
      'stream-json',
      '--verbose',
      prompt,
    ],
    buildInteractiveArgs: (sessionId, mode) => [
      ...(mode === 'read_only' ? ['--permission-mode', 'plan'] : []),
      ...(sessionId ? ['--resume', sessionId] : []),
    ],
  },
  gemini: {
    readOnlyFlagSupported: false,
    buildArgs: (prompt, json) => (json ? ['-p', prompt, '--output-format', 'json'] : ['-p', prompt]),
    buildResumeArgs: (sessionId, prompt) => ['--resume', sessionId, '-p', prompt],
    buildInteractiveArgs: (sessionId) => (sessionId ? ['--resume', sessionId] : []),
  },
  kimi: {
    readOnlyFlagSupported: false,
    buildArgs: (prompt) => ['-p', prompt],
    buildResumeArgs: (sessionId, prompt) => ['-p', '--resume', sessionId, prompt],
    buildInteractiveArgs: (sessionId) => (sessionId ? ['--resume', sessionId] : []),
  },
  minimax: {
    readOnlyFlagSupported: false,
    buildArgs: (prompt) => ['-p', prompt],
    buildResumeArgs: (sessionId, prompt) => ['-p', '--resume', sessionId, prompt],
    buildInteractiveArgs: () => [],
  },
  zcode: {
    readOnlyFlagSupported: false,
    buildArgs: (prompt) => ['-p', prompt],
    buildResumeArgs: (sessionId, prompt) => ['-p', '--resume', sessionId, prompt],
    buildInteractiveArgs: () => [],
  },
  opencode: {
    readOnlyFlagSupported: false,
    buildArgs: (prompt, json) => (json ? ['run', '--format', 'json', prompt] : ['run', prompt]),
    buildResumeArgs: (sessionId, prompt) => ['run', '--session', sessionId, prompt],
    buildInteractiveArgs: (sessionId) => (sessionId ? ['--session', sessionId] : []),
  },
};

/**
 * 七个官方预设：只做「检测 + 默认参数」的登记，不代装、不代登录、不读它们的凭据。
 * 参数是保守默认值；各家 CLI 改参数时用户可在档案 extraArgs 里覆盖。
 */
export const EXTERNAL_CLI_OFFICIAL_PRESETS: readonly ExternalCliOfficialPreset[] = [
  { id: 'codex', name: 'Codex CLI', binaryNames: ['codex'], rolePreset: 'builder', supportsResume: true, json: true },
  { id: 'claude', name: 'Claude Code', binaryNames: ['claude'], rolePreset: 'reviewer', supportsResume: true, json: true },
  { id: 'gemini', name: 'Gemini CLI', binaryNames: ['gemini'], rolePreset: 'researcher', supportsResume: true, json: true },
  { id: 'kimi', name: 'Kimi CLI', binaryNames: ['kimi'], rolePreset: 'researcher', supportsResume: true, json: false },
  { id: 'minimax', name: 'MiniMax CLI', binaryNames: ['minimax'], rolePreset: 'builder', supportsResume: false, json: false },
  { id: 'zcode', name: 'ZCode', binaryNames: ['zcode'], rolePreset: 'builder', supportsResume: false, json: false },
  { id: 'opencode', name: 'OpenCode', binaryNames: ['opencode'], rolePreset: 'builder', supportsResume: true, json: true },
];

const OFFICIAL_PRESET_MAP = new Map(EXTERNAL_CLI_OFFICIAL_PRESETS.map((preset) => [preset.id, preset]));

export interface ExternalCliServiceOptions {
  settingsProvider: () => ExternalCliSettings;
  /** 默认工作区（会话根）；dispatch 也可显式传 workspaceRoot。 */
  workspaceRootProvider?: () => string | null;
  /** 隔离工作树的落点（由调用方决定在数据目录内还是临时目录）。 */
  worktreeRoot?: string;
  envSource?: NodeJS.ProcessEnv;
  knownSecretsProvider?: () => readonly string[];
  clock?: { now(): number };
  spawnChild?: SpawnFn;
  git?: ExternalCliGitRunner;
  nodePtyLoader?: () => NodePtyModule;
  /** 杀掉整棵子进程树；测试注入 spy，生产默认 Windows 用 taskkill /T。 */
  killProcessTree?: (pid: number, child: ChildProcess) => Promise<void>;
  /** 进度/输出/完成事件；主进程据此推 IPC，渲染层只读不落库。 */
  onEvent?: (event: ExternalCliEvent) => void;
  progressThrottleMs?: number;
  /** 派单前审批钩子：未接线或返回 deny 时宿主拒绝启动。 */
  confirmDispatch?: (req: ExternalCliDispatchApprovalRequest) => Promise<ExternalCliDispatchApprovalDecision>;
}

interface PtyProcLike {
  write(data: string): void;
  resize?(columns: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): { dispose(): void };
}

interface ReviewedDiffEntry {
  status: string;
  oldPath?: string;
  sourceHash: string | null;
  targetHash: string | null;
  oldTargetHash: string | null;
}

interface InternalTask {
  summary: ExternalCliTaskSummary;
  profile: ExternalCliAgentProfile;
  prompt: string;
  redactedPrompt: string;
  workspaceRoot: string | null;
  worktreePath: string | null;
  child: ChildProcess | null;
  ptyProc: PtyProcLike | null;
  ptyDisposables: Array<{ dispose(): void }>;
  ptyBuffer: string;
  /** 防止两次 pumpQueue 同时把同一个排队任务拉起来。 */
  starting: boolean;
  /** 切换到真实 PTY 的异步过渡锁（覆盖审批弹窗与旧进程树清理等待期）。 */
  ptyTransitioning: boolean;
  /** 每次用户 stop() 自增，阻止并发中的 togglePty 重新把已停任务拉起。 */
  stopGeneration: number;
  entries: ExternalCliStreamEntry[];
  stdoutTail: string;
  stderrTail: string;
  jsonTail: string[];
  killedByUser: boolean;
  /** getDiff 时记下的完整预览快照（源与目标）；apply 前重算，挡住「源漂移/新增未审/目标手改」。 */
  reviewedDiff: { snapshotId: string; files: Map<string, ReviewedDiffEntry> } | null;
  jsonRequested: boolean;
}

interface EnqueueOverrides {
  externalSessionId?: string | null;
  skipApproval?: boolean;
}

export class ExternalCliService {
  private readonly settingsProvider: () => ExternalCliSettings;
  private readonly workspaceRootProvider?: () => string | null;
  private readonly worktreeRoot: string;
  private readonly envSource: NodeJS.ProcessEnv;
  private readonly knownSecretsProvider?: () => readonly string[];
  private readonly clock: { now(): number };
  private readonly spawnChild: SpawnFn;
  private readonly git: ExternalCliGitRunner;
  private readonly nodePtyLoader: () => NodePtyModule;
  private readonly killProcessTree: (pid: number, child: ChildProcess) => Promise<void>;
  private readonly onEvent?: (event: ExternalCliEvent) => void;
  private readonly progressThrottleMs: number;
  private readonly confirmDispatch?: (
    req: ExternalCliDispatchApprovalRequest,
  ) => Promise<ExternalCliDispatchApprovalDecision>;
  private readonly tasks = new Map<string, InternalTask>();
  private readonly readOnlyApprovedSessions = new Set<string>();
  private readonly listeners = new Set<(event: ExternalCliEvent) => void>();
  private readonly progressTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastProgressAt = new Map<string, number>();
  private disposed = false;

  constructor(options: ExternalCliServiceOptions) {
    this.settingsProvider = options.settingsProvider;
    this.workspaceRootProvider = options.workspaceRootProvider;
    this.worktreeRoot = path.resolve(
      options.worktreeRoot ?? path.join(os.tmpdir(), 'jiushililu-external-cli'),
    );
    this.envSource = options.envSource ?? process.env;
    this.knownSecretsProvider = options.knownSecretsProvider;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.spawnChild = options.spawnChild ?? ((file, args, spawnOptions) => spawn(file, [...args], spawnOptions));
    this.git = options.git ?? systemGitRunner;
    this.nodePtyLoader = options.nodePtyLoader ?? defaultNodePtyLoader;
    this.killProcessTree = options.killProcessTree ?? defaultKillProcessTree;
    this.onEvent = options.onEvent;
    this.progressThrottleMs = options.progressThrottleMs ?? EXTERNAL_CLI_PROGRESS_THROTTLE_MS;
    this.confirmDispatch = options.confirmDispatch;
  }

  // ------------------------------------------------------------------ 订阅

  subscribe(listener: (event: ExternalCliEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ------------------------------------------------------------------ 注册表

  /**
   * 列官方预设 + 自定义档案，并诚实标注「本机是否装了」。
   *
   * 检测只做文件存在性检查（PATH × PATHEXT），绝不执行被扫描的二进制。
   */
  scanInstalled(): ExternalCliScanItem[] {
    const settings = this.settingsProvider();
    const items: ExternalCliScanItem[] = [];
    for (const preset of EXTERNAL_CLI_OFFICIAL_PRESETS) {
      let resolvedPath: string | null = null;
      for (const binary of preset.binaryNames) {
        resolvedPath = this.resolveInPath(binary);
        if (resolvedPath) break;
      }
      items.push({
        id: preset.id,
        name: preset.name,
        executable: preset.binaryNames[0] ?? preset.id,
        resolvedPath,
        detected: resolvedPath !== null,
        official: true,
      });
    }
    for (const profile of settings.profiles) {
      if (profile.presetId) continue;
      const resolvedPath = this.resolveInPath(profile.executable);
      items.push({
        id: profile.id,
        name: profile.name,
        executable: profile.executable,
        resolvedPath,
        detected: resolvedPath !== null,
        official: false,
      });
    }
    return items;
  }

  resolveInPath(executable: string): string | null {
    const raw = executable.trim();
    if (!raw) return null;
    if (
      path.isAbsolute(raw) ||
      /^[a-zA-Z]:[\\/]/.test(raw) ||
      raw.includes('/') ||
      raw.includes('\\')
    ) {
      return null;
    }
    const env = this.envSource;
    const pathValue = env.PATH ?? env.Path ?? '';
    const dirs = pathValue.split(path.delimiter).filter(Boolean);
    const names = resolvePathExtensions(env, raw);
    for (const dir of dirs) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isRegularFile(candidate)) return path.resolve(candidate);
      }
    }
    return null;
  }

  resolveExecutable(executable: string): string | null {
    const raw = executable.trim();
    if (!raw) return null;
    if (
      path.isAbsolute(raw) ||
      /^[a-zA-Z]:[\\/]/.test(raw) ||
      raw.includes('/') ||
      raw.includes('\\')
    ) {
      return isRegularFile(raw) ? path.resolve(raw) : null;
    }
    return this.resolveInPath(raw);
  }

  // ------------------------------------------------------------------ 任务

  listTasks(): ExternalCliTaskSummary[] {
    return [...this.tasks.values()]
      .map((task) => this.snapshot(task))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getTask(taskId: string): ExternalCliTaskSummary | null {
    const task = this.tasks.get(taskId);
    return task ? this.snapshot(task) : null;
  }

  getTaskOutput(taskId: string): ExternalCliStreamEntry[] {
    const task = this.requireTask(taskId);
    return task.entries.map((entry) => ({ ...entry }));
  }

  /**
   * 非阻塞派发：登记任务后立刻返回，进程在下一个宏任务才启动。
   * 这样 `external_cli_dispatch` 永远在 100ms 内交出 `{ taskId, worktreePath, status }`。
   */
  async dispatch(input: ExternalCliDispatchInput): Promise<ExternalCliTaskSummary> {
    return this.enqueue(input, {});
  }

  async stop(taskId: string): Promise<{ stopped: boolean }> {
    const task = this.requireTask(taskId);
    task.stopGeneration += 1;
    if (isTerminalStatus(task.summary.status) && !task.ptyTransitioning) {
      return { stopped: false };
    }
    task.killedByUser = true;
    await this.terminateProcesses(task);
    await this.finalize(task, 'stopped', null);
    return { stopped: true };
  }

  /**
   * 追加一轮：优先写进存活的 PTY 标准输入（用户自己敲 `/status` 之类），
   * 否则用官方 CLI 的 `resume <sessionId>` 起新一轮（新任务、新单次 tokens）。
   */
  async followUp(input: { taskId: string; prompt: string }): Promise<{ accepted: boolean; task: ExternalCliTaskSummary }> {
    const task = this.requireTask(input.taskId);
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
      throw validationError(te('followUpPromptRequired'));
    }
    if (task.ptyProc) {
      // PTY 追问同样发往外援，外发脱敏照样生效。
      const safePrompt = this.redactPrompt(prompt, this.settingsProvider());
      const line = safePrompt.endsWith('\r') || safePrompt.endsWith('\n') ? safePrompt : `${safePrompt}\r`;
      task.ptyProc.write(line);
      this.pushSystemEntry(task, te('followUpToPty', { prompt: safePrompt }));
      this.emitTask(task, true);
      return { accepted: true, task: this.snapshot(task) };
    }
    if (!isTerminalStatus(task.summary.status)) {
      // 还在跑的任务没有可续的会话；追问会变成第二个进程抢同一棵工作树。
      return { accepted: false, task: this.snapshot(task) };
    }
    const sessionId = task.summary.externalSessionId;
    const supportsResume = task.profile.supportsResume
      && Boolean(task.profile.presetId && PRESET_INVOCATIONS[task.profile.presetId]);
    if (!supportsResume || !sessionId) {
      return { accepted: false, task: this.snapshot(task) };
    }
    const resumed = await this.enqueue(
      {
        profileId: task.profile.id,
        prompt,
        mode: task.summary.mode,
        delivery: task.summary.delivery,
        workspaceRoot: task.workspaceRoot,
        sessionId: task.summary.sessionId ?? null,
      },
      { externalSessionId: sessionId, skipApproval: task.summary.mode === 'read_only' },
    );
    const resumedRecord = this.tasks.get(resumed.taskId);
    if (resumedRecord) {
      this.pushSystemEntry(resumedRecord, te('followUpResume', { sessionId }));
    }
    return { accepted: true, task: resumed };
  }

  async togglePty(input: {
    taskId: string;
    enablePty: boolean;
    cols?: number;
    rows?: number;
  }): Promise<{ ptyId: string | null }> {
    const task = this.requireTask(input.taskId);
    if (!input.enablePty) {
      task.stopGeneration += 1;
      const proc = task.ptyProc;
      this.disposePty(task);
      task.summary.ptyId = null;
      if (proc) {
        try {
          proc.kill();
        } catch {
          // 进程可能已退出，关闭失败不影响结果
        }
        if (!isTerminalStatus(task.summary.status)) {
          await this.finalize(task, 'stopped', null);
          return { ptyId: null };
        }
      }
      this.emitTask(task, true);
      return { ptyId: null };
    }
    if (task.ptyProc && task.summary.ptyId) {
      return { ptyId: task.summary.ptyId };
    }
    const settings = this.settingsProvider();
    if (task.starting || task.ptyTransitioning) {
      throw validationError(te('ptyTaskQueued'));
    }
    if (task.summary.mode === 'worktree') {
      if (!task.worktreePath || !fs.existsSync(task.worktreePath)) {
        throw validationError(te('ptyWorktreeNotReady'));
      }
    }
    if (
      task.summary.status === 'queued' &&
      this.countActiveSlots(task.summary.taskId) >= settings.maxConcurrentTasks
    ) {
      throw validationError(te('ptyTaskQueued'));
    }
    if (
      isTerminalStatus(task.summary.status) &&
      this.countActiveSlots(task.summary.taskId) >= settings.maxConcurrentTasks
    ) {
      throw validationError(te('ptyConcurrencyLimit'));
    }

    const wasTerminal = isTerminalStatus(task.summary.status);
    const startStopGen = task.stopGeneration;
    const invocation = task.profile.presetId ? PRESET_INVOCATIONS[task.profile.presetId] : undefined;
    const unconstrainedReadOnlyPty =
      task.summary.mode === 'read_only' && !invocation?.readOnlyFlagSupported;
    const resumeSessionId = task.profile.supportsResume ? task.summary.externalSessionId ?? null : null;

    task.ptyTransitioning = true;
    let detachedChild = false;
    try {
      if (unconstrainedReadOnlyPty) {
        if (!this.confirmDispatch) {
          throw approvalDenied(te('dispatchApprovalUnavailable'));
        }
        const decision = await this.confirmDispatch({
          profileId: task.profile.id,
          profileName: task.profile.name,
          mode: 'read_only',
          delivery: task.summary.delivery,
          sessionId: task.summary.sessionId ?? null,
          workspaceRoot: task.workspaceRoot,
          promptPreview: task.redactedPrompt.replace(/\s+/g, ' ').slice(0, 200),
          readOnlyEnforcement: 'unconstrained_pty',
        });
        if (decision === 'deny') {
          throw approvalDenied(te('dispatchDenied'));
        }
        if (
          this.disposed ||
          task.stopGeneration !== startStopGen ||
          (!wasTerminal && isTerminalStatus(task.summary.status))
        ) {
          return { ptyId: null };
        }
      }

      if (task.summary.mode === 'worktree' && (!task.worktreePath || !fs.existsSync(task.worktreePath))) {
        throw validationError(te('ptyWorktreeNotReady'));
      }

      // 结构化流切换到真实 PTY：先清掉管道子进程，避免同一任务两份输出互相盖。
      // 必须先摘掉它的 close/error 监听，否则它的退出会把已经搬进 PTY 的任务误判成失败。
      if (task.child) {
        const child = task.child;
        task.child = null;
        detachedChild = true;
        child.removeAllListeners('close');
        child.removeAllListeners('error');
        child.stdout?.removeAllListeners('data');
        child.stderr?.removeAllListeners('data');
        await this.killProcessTree(child.pid ?? -1, child);
      }

      if (
        this.disposed ||
        task.stopGeneration !== startStopGen ||
        (!wasTerminal && isTerminalStatus(task.summary.status))
      ) {
        if (detachedChild && !this.disposed) await this.finalize(task, 'stopped', null);
        return { ptyId: null };
      }
      if (this.countActiveSlots(task.summary.taskId) >= settings.maxConcurrentTasks) {
        throw validationError(te('ptyConcurrencyLimit'));
      }

      const env = this.buildChildEnv(task.profile, settings);
      const interactiveArgs = invocation?.buildInteractiveArgs(resumeSessionId, task.summary.mode) ?? [];
      const safeExtraArgs = this.redactOutboundArgs(task.profile.extraArgs, settings);
      const args = [...interactiveArgs, ...safeExtraArgs];
      const executable = this.resolveExecutable(task.profile.executable);
      if (!executable) {
        throw validationError(te('executableNotFound', { name: task.profile.executable }));
      }
      const nodePty = this.nodePtyLoader();
      const cwd =
        task.summary.mode === 'worktree'
          ? task.worktreePath!
          : task.workspaceRoot ?? process.cwd();
      const { proc } = spawnPtyWithFallback(nodePty, executable, args, {
        name: 'xterm-256color',
        cols: clampInt(input.cols, 20, 400, 100),
        rows: clampInt(input.rows, 5, 200, 30),
        cwd,
        env,
      });
      const ptyId = `extpty_${task.summary.taskId}`;
      // 交互式 PTY 启动即清除上一轮结构化 JSON 流遗留，防止结束时重拾旧 usage。
      task.jsonTail = [];
      task.jsonRequested = false;
      task.summary.usage = null;
      if (wasTerminal) {
        // 在已完成的任务上重开终端 = 新一轮：耗时从零开始算；保留可接续会话 id。
        task.summary.startedAt = new Date(this.clock.now()).toISOString();
        task.summary.finishedAt = null;
        task.summary.durationMs = 0;
        task.summary.error = null;
        task.summary.externalSessionId = resumeSessionId;
        task.killedByUser = false;
      }
      if (unconstrainedReadOnlyPty) {
        task.summary.readOnlyEnforcement = 'unconstrained_pty';
      }
      task.ptyProc = proc;
      task.ptyBuffer = '';
      task.summary.ptyId = ptyId;
      task.summary.status = 'running';
      task.ptyDisposables.push(proc.onData((data) => {
        task.ptyBuffer = `${task.ptyBuffer}${data}`.slice(-65_536);
        this.emit({ type: 'output', task: this.snapshot(task), ptyData: data });
        this.pushStreamData(task, 'stdout', data);
      }));
      task.ptyDisposables.push(proc.onExit(({ exitCode }) => {
        task.ptyProc = null;
        if (!isTerminalStatus(task.summary.status)) {
          void this.finalize(
            task,
            exitCode === 0 ? 'completed' : 'failed',
            exitCode === 0 ? null : te('ptyExitNonZero', { code: exitCode }),
          );
        }
      }));
      if (unconstrainedReadOnlyPty) {
        this.pushSystemEntry(task, te('dispatchReadOnlyUnconstrainedPty'));
      }
      if (resumeSessionId && interactiveArgs.length > 0) {
        this.pushSystemEntry(task, te('ptyResumedSession', { sessionId: resumeSessionId }));
      }
      this.pushSystemEntry(task, te('ptyStarted'));
      this.emitTask(task, true);
      return { ptyId };
    } catch (err) {
      if (detachedChild && !this.disposed) await this.finalize(task, 'failed', errorText(err));
      throw err;
    } finally {
      task.ptyTransitioning = false;
      this.pumpQueue();
    }
  }

  writePty(input: { taskId: string; data: string }): { written: boolean } {
    const task = this.requireTask(input.taskId);
    if (!task.ptyProc) {
      throw validationError(te('ptyNotActive'));
    }
    if (typeof input.data !== 'string' || Buffer.byteLength(input.data, 'utf8') > 64 * 1024) {
      throw validationError(te('ptyNotActive'));
    }
    const settings = this.settingsProvider();
    const isEscapeOrControl =
      input.data.startsWith(String.fromCharCode(27)) ||
      [...input.data].every((ch) => {
        const code = ch.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      });
    const payload =
      settings.outboundRedaction && !isEscapeOrControl && input.data.length >= 8
        ? this.redactPrompt(input.data, settings)
        : input.data;
    task.ptyProc.write(payload);
    return { written: true };
  }

  resizePty(input: { taskId: string; cols: number; rows: number }): { resized: boolean } {
    const task = this.requireTask(input.taskId);
    if (!task.ptyProc || typeof task.ptyProc.resize !== 'function') {
      return { resized: false };
    }
    task.ptyProc.resize(
      clampInt(input.cols, 20, 400, 100),
      clampInt(input.rows, 5, 200, 30),
    );
    return { resized: true };
  }

  // ------------------------------------------------------------------ Worktree

  async inspectDiff(taskId: string): Promise<ExternalCliDiffSnapshot> {
    return this.readSnapshot(taskId, false);
  }

  async getDiff(taskId: string): Promise<ExternalCliDiffSnapshot> {
    return this.readSnapshot(taskId, true);
  }

  /**
   * 读一次工作树快照。
   *
   * `recordBaseline=true` 只在用户主动看 diff（getDiff）时调用：它记下「用户看到的
   * 源变更清单/哈希 + 目标工作区文件哈希」。Agent 工具只能调 `inspectDiff`，
   * 绝不能刷新人工确认绑定的预览基线。
   */
  private async readSnapshot(taskId: string, recordBaseline: boolean): Promise<ExternalCliDiffSnapshot> {
    const task = this.requireTask(taskId);
    const worktreePath = task.worktreePath;
    if (!worktreePath) {
      return { taskId, worktreePath: null, files: [], diffText: '', truncated: false };
    }
    if (!recordBaseline) {
      const files = await this.collectWorktreeFiles(worktreePath);
      const diff = await this.git.run(['diff', 'HEAD'], worktreePath);
      const rawDiff = diff.ok ? diff.stdout : '';
      const truncated = rawDiff.length > DIFF_TEXT_LIMIT;
      task.summary.changedFilesCount = files.length;
      return {
        taskId,
        worktreePath,
        files,
        diffText: truncated ? rawDiff.slice(0, DIFF_TEXT_LIMIT) : rawDiff,
        truncated,
      };
    }

    const hashList = (list: ExternalCliDiffFile[]): Map<string, string | null> => {
      const hashes = new Map<string, string | null>();
      for (const file of list) {
        hashes.set(file.path, isDeletedStatus(file.status) ? null : hashFileNoFollow(worktreePath, file.path));
      }
      return hashes;
    };

    const findDrifted = (
      preFiles: ExternalCliDiffFile[],
      preHashes: Map<string, string | null>,
      postFiles: ExternalCliDiffFile[],
      postHashes: Map<string, string | null>,
    ): string[] => {
      const drifted = new Set<string>();
      const postMap = new Map(postFiles.map((f) => [f.path, f]));
      for (const f of preFiles) {
        const after = postMap.get(f.path);
        if (!after || after.status !== f.status || (after.oldPath ?? undefined) !== f.oldPath) {
          drifted.add(f.path);
          continue;
        }
        if (preHashes.get(f.path) !== postHashes.get(f.path)) {
          drifted.add(f.path);
        }
      }
      for (const f of postFiles) {
        if (!preHashes.has(f.path)) drifted.add(f.path);
      }
      return [...drifted];
    };

    let files = await this.collectWorktreeFiles(worktreePath);
    let sourceHashes = hashList(files);
    let diff = await this.git.run(['diff', 'HEAD'], worktreePath);
    let postFiles = await this.collectWorktreeFiles(worktreePath);
    let postHashes = hashList(postFiles);
    let drifted = findDrifted(files, sourceHashes, postFiles, postHashes);
    if (drifted.length > 0) {
      files = postFiles;
      sourceHashes = postHashes;
      diff = await this.git.run(['diff', 'HEAD'], worktreePath);
      postFiles = await this.collectWorktreeFiles(worktreePath);
      postHashes = hashList(postFiles);
      drifted = findDrifted(files, sourceHashes, postFiles, postHashes);
      if (drifted.length > 0) {
        task.reviewedDiff = null;
        throw validationError(te('applySourceChanged', { files: drifted.join(', ') }));
      }
    }

    const rawDiff = diff.ok ? diff.stdout : '';
    const truncated = rawDiff.length > DIFF_TEXT_LIMIT;
    const reviewedFiles = new Map<string, ReviewedDiffEntry>();
    for (const file of files) {
      reviewedFiles.set(file.path, {
        status: file.status,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
        sourceHash: sourceHashes.get(file.path) ?? null,
        targetHash: task.workspaceRoot ? hashFileNoFollow(task.workspaceRoot, file.path) : null,
        oldTargetHash:
          file.oldPath && task.workspaceRoot ? hashFileNoFollow(task.workspaceRoot, file.oldPath) : null,
      });
    }
    const snapshotId = `diff_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    task.reviewedDiff = { snapshotId, files: reviewedFiles };
    task.summary.changedFilesCount = files.length;
    return {
      taskId,
      snapshotId,
      worktreePath,
      files,
      diffText: truncated ? rawDiff.slice(0, DIFF_TEXT_LIMIT) : rawDiff,
      truncated,
    };
  }

  /**
   * 手工「应用变更」：显式、逐文件、带快照绑定与源/目标双向锁定与路径防逃逸。
   *
   * 五道闸：① 路径必须是合法相对路径且源与目标的全部祖先目录与叶节点都不含符号链接/联接，
   * 实路径严格留在对应根内；② 必须先经用户 getDiff 预览且确认携带的 snapshotId 与最后一次预览一致；
   * ③ 源内容相对预览无变化、目标文件及重命名旧路径相对预览基线无变化（冲突或漂移整批拒绝）；
   * ④ 已删文件及 Git 重命名旧路径真实 unlink，其余复制到目标并回执旧路径移除；
   * ⑤ 完成后清空本次预览绑定。
   */
  async applyDiff(input: {
    taskId: string;
    snapshotId?: string;
    paths?: string[];
  }): Promise<{ applied: boolean; message: string; appliedFiles: string[] }> {
    const task = this.requireTask(input.taskId);
    const worktreePath = task.worktreePath;
    const workspaceRoot = task.workspaceRoot;
    if (!worktreePath || !workspaceRoot) {
      throw validationError(te('applyNeedsWorktree'));
    }

    const explicitPaths = new Set<string>();
    if (Array.isArray(input.paths) && input.paths.length > 0) {
      for (const rawPath of input.paths) {
        const relative = normalizeRelativePath(rawPath);
        if (!relative) {
          throw validationError(te('applyPathOutside', { path: String(rawPath) }));
        }
        explicitPaths.add(relative);
      }
    }

    const reviewed = task.reviewedDiff;
    if (!reviewed) {
      throw validationError(te('applyNeedsPreview'));
    }
    if (!input.snapshotId || reviewed.snapshotId !== input.snapshotId) {
      const message = te('applySnapshotMismatch');
      this.pushSystemEntry(task, message);
      return { applied: false, message, appliedFiles: [] };
    }

    const liveSnapshot = await this.readSnapshot(input.taskId, false);
    if (this.disposed || task.reviewedDiff !== reviewed) {
      const message = te('applySnapshotMismatch');
      this.pushSystemEntry(task, message);
      return { applied: false, message, appliedFiles: [] };
    }
    const liveFileMap = new Map(liveSnapshot.files.map((file) => [file.path, file]));

    const targetPaths = explicitPaths.size > 0 ? [...explicitPaths] : [...reviewed.files.keys()];
    if (targetPaths.length === 0) {
      return { applied: false, message: te('applyNothing'), appliedFiles: [] };
    }

    // 整批应用时校验工作树变更清单集合与用户预览完全一致（阻止新写入/漏检文件偷渡）
    if (explicitPaths.size === 0) {
      const driftedSet = new Set<string>();
      for (const file of liveSnapshot.files) {
        if (!reviewed.files.has(file.path)) driftedSet.add(file.path);
      }
      for (const reviewedPath of reviewed.files.keys()) {
        if (!liveFileMap.has(reviewedPath)) driftedSet.add(reviewedPath);
      }
      if (driftedSet.size > 0) {
        const message = te('applySourceChanged', { files: [...driftedSet].join(', ') });
        this.pushSystemEntry(task, message);
        return { applied: false, message, appliedFiles: [] };
      }
    } else {
      const unreviewed = targetPaths.filter((p) => !reviewed.files.has(p));
      if (unreviewed.length > 0) {
        const message = te('applySourceChanged', { files: unreviewed.join(', ') });
        this.pushSystemEntry(task, message);
        return { applied: false, message, appliedFiles: [] };
      }
    }

    const resolved: Array<{
      relative: string;
      source: string;
      target: string;
      status: string;
      reviewedEntry: ReviewedDiffEntry;
    }> = [];
    for (const relative of targetPaths) {
      const reviewedEntry = reviewed.files.get(relative)!;
      const liveStatus = liveFileMap.get(relative)?.status ?? reviewedEntry.status;
      const deleted = isDeletedStatus(liveStatus) || isDeletedStatus(reviewedEntry.status);
      const source = assertSafeRealPathWithin(
        worktreePath,
        relative,
        'source',
        deleted ? 'delete' : 'read',
      );
      const target = assertSafeRealPathWithin(
        workspaceRoot,
        relative,
        'target',
        deleted ? 'delete' : 'write',
      );
      if (reviewedEntry.oldPath) {
        const normalizedOld = normalizeRelativePath(reviewedEntry.oldPath);
        if (!normalizedOld || normalizedOld !== reviewedEntry.oldPath) {
          throw validationError(te('applyPathOutside', { path: reviewedEntry.oldPath }));
        }
        assertSafeRealPathWithin(workspaceRoot, normalizedOld, 'target', 'delete');
      }
      resolved.push({ relative, source, target, status: liveStatus, reviewedEntry });
    }

    const sourceDrifted: string[] = [];
    const targetConflicts: string[] = [];
    const renameConflicts: string[] = [];
    for (const item of resolved) {
      const liveInfo = liveFileMap.get(item.relative);
      const deleted = isDeletedStatus(item.status);
      const currentSourceHash = deleted ? null : hashFileNoFollow(worktreePath, item.relative);
      if (
        !liveInfo ||
        liveInfo.status !== item.reviewedEntry.status ||
        (liveInfo.oldPath ?? undefined) !== item.reviewedEntry.oldPath ||
        currentSourceHash !== item.reviewedEntry.sourceHash
      ) {
        sourceDrifted.push(item.relative);
      }
      const currentTargetHash = hashFileNoFollow(workspaceRoot, item.relative);
      if (currentTargetHash !== item.reviewedEntry.targetHash) {
        targetConflicts.push(item.relative);
      }
      if (item.reviewedEntry.oldPath && item.reviewedEntry.oldPath !== item.relative) {
        const currentOldTargetHash = hashFileNoFollow(workspaceRoot, item.reviewedEntry.oldPath);
        if (currentOldTargetHash !== item.reviewedEntry.oldTargetHash) {
          renameConflicts.push(item.reviewedEntry.oldPath);
        }
      }
    }
    if (sourceDrifted.length > 0) {
      const message = te('applySourceChanged', { files: sourceDrifted.join(', ') });
      this.pushSystemEntry(task, message);
      return { applied: false, message, appliedFiles: [] };
    }
    if (renameConflicts.length > 0) {
      const message = te('applyRenameConflict', { path: renameConflicts.join(', ') });
      this.pushSystemEntry(task, message);
      return { applied: false, message, appliedFiles: [] };
    }
    if (targetConflicts.length > 0) {
      const message = te('applyConflict', { files: targetConflicts.join(', ') });
      this.pushSystemEntry(task, message);
      return { applied: false, message, appliedFiles: [] };
    }

    task.reviewedDiff = null;
    const appliedFiles: string[] = [];
    for (const item of resolved) {
      if (isDeletedStatus(item.status)) {
        const safeTarget = assertSafeRealPathWithin(workspaceRoot, item.relative, 'target', 'delete');
        if (fs.existsSync(safeTarget)) {
          fs.unlinkSync(safeTarget);
          appliedFiles.push(item.relative);
        }
        continue;
      }
      const safeSource = assertSafeRealPathWithin(worktreePath, item.relative, 'source', 'read');
      const safeTarget = assertSafeRealPathWithin(workspaceRoot, item.relative, 'target', 'write');
      if (!fs.existsSync(safeSource)) continue;
      const stat = fs.lstatSync(safeSource);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
      const oldPath = item.reviewedEntry.oldPath;
      const safeOldTarget = oldPath && oldPath !== item.relative
        ? assertSafeRealPathWithin(workspaceRoot, oldPath, 'target', 'delete')
        : null;
      if (
        process.platform === 'win32' && oldPath && safeOldTarget &&
        normalizeComparePath(safeOldTarget) === normalizeComparePath(safeTarget) &&
        fs.existsSync(safeOldTarget) && fs.existsSync(safeTarget) &&
        fs.realpathSync.native(safeOldTarget) === fs.realpathSync.native(safeTarget)
      ) {
        // Windows 下仅大小写变化时，旧名和新名可能指向同一个现存文件。
        const renamedTarget = path.join(path.dirname(safeTarget), path.basename(item.relative));
        fs.renameSync(safeTarget, renamedTarget);
        fs.copyFileSync(safeSource, renamedTarget);
        appliedFiles.push(item.relative, oldPath);
        continue;
      }
      fs.copyFileSync(safeSource, safeTarget);
      appliedFiles.push(item.relative);
      if (oldPath && safeOldTarget && fs.existsSync(safeOldTarget)) {
        fs.unlinkSync(safeOldTarget);
        appliedFiles.push(oldPath);
      }
    }
    const message = te('applyDone', { count: appliedFiles.length });
    this.pushSystemEntry(task, message);
    this.emitTask(task, true);
    return { applied: appliedFiles.length > 0, message, appliedFiles };
  }

  // ------------------------------------------------------------------ 生命周期

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.progressTimers.values()) clearTimeout(timer);
    this.progressTimers.clear();
    this.readOnlyApprovedSessions.clear();
    const worktrees: Array<{ dir: string; root: string }> = [];
    for (const task of this.tasks.values()) {
      await this.terminateProcesses(task);
      if (task.worktreePath && task.workspaceRoot) {
        worktrees.push({ dir: task.worktreePath, root: task.workspaceRoot });
      }
    }
    for (const item of worktrees) {
      await this.git.run(['worktree', 'remove', '--force', item.dir], item.root);
      await this.git.run(['worktree', 'prune'], item.root);
    }
    this.listeners.clear();
  }

  // ------------------------------------------------------------------ 内部：派发

  private async enqueue(
    input: ExternalCliDispatchInput,
    overrides: EnqueueOverrides,
  ): Promise<ExternalCliTaskSummary> {
    const settings = this.settingsProvider();
    if (!settings.enabled) {
      throw unsupported(te('cliDisabled'));
    }
    const profile = this.findProfile(settings, input.profileId);
    if (!profile) {
      throw notFound(te('entityProfile'), input.profileId);
    }
    if (!profile.enabled) {
      throw validationError(te('profileDisabled', { name: profile.name }));
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
      throw validationError(te('promptRequired'));
    }
    const mode = input.mode === 'worktree' || input.mode === 'read_only'
      ? input.mode
      : settings.defaultMode;
    const delivery = input.delivery === 'handoff' ? 'handoff' : 'worker';
    const workspaceRoot =
      typeof input.workspaceRoot === 'string' && input.workspaceRoot.trim()
        ? path.resolve(input.workspaceRoot.trim())
        : this.workspaceRootProvider?.() ?? null;

    if (mode === 'worktree' && !workspaceRoot) {
      throw validationError(te('worktreeNeedsWorkspace'));
    }

    const sessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null;
    const invocation = profile.presetId ? PRESET_INVOCATIONS[profile.presetId] : undefined;
    const readOnlyEnforcement: 'cli_flag' | 'prompt_only' | null =
      mode === 'read_only'
        ? invocation?.readOnlyFlagSupported
          ? 'cli_flag'
          : 'prompt_only'
        : null;

    if (!overrides.skipApproval) {
      const scopeKey = sessionId ?? '__global__';
      const needsConfirm =
        mode === 'worktree' || !this.readOnlyApprovedSessions.has(scopeKey);
      if (needsConfirm) {
        if (!this.confirmDispatch) {
          throw approvalDenied(te('dispatchApprovalUnavailable'));
        }
        const decision = await this.confirmDispatch({
          profileId: profile.id,
          profileName: profile.name,
          mode,
          delivery,
          sessionId,
          workspaceRoot,
          promptPreview: this.redactPrompt(prompt, settings).replace(/\s+/g, ' ').slice(0, 200),
          readOnlyEnforcement: readOnlyEnforcement ?? 'cli_flag',
        });
        if (decision === 'deny') {
          throw approvalDenied(te('dispatchDenied'));
        }
        if (mode === 'read_only' && decision === 'session') {
          this.readOnlyApprovedSessions.add(scopeKey);
        }
      }
    }

    const taskId = `ext_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const startedAt = new Date(this.clock.now()).toISOString();
    const summary: ExternalCliTaskSummary = {
      taskId,
      profileId: profile.id,
      name: profile.name,
      ...(profile.rolePreset ? { rolePreset: profile.rolePreset } : {}),
      mode,
      delivery,
      status: 'queued',
      startedAt,
      finishedAt: null,
      durationMs: 0,
      worktreePath: null,
      branchName: null,
      sessionId,
      readOnlyEnforcement,
      externalSessionId: overrides.externalSessionId ?? null,
      supportsResume: profile.supportsResume,
      ptyId: null,
      usage: null,
      lastLine: null,
      error: null,
      changedFilesCount: 0,
    };
    const record: InternalTask = {
      summary,
      profile,
      prompt,
      redactedPrompt: this.redactPrompt(prompt, settings),
      workspaceRoot,
      worktreePath: null,
      child: null,
      ptyProc: null,
      ptyDisposables: [],
      ptyBuffer: '',
      starting: false,
      ptyTransitioning: false,
      stopGeneration: 0,
      entries: [],
      stdoutTail: '',
      stderrTail: '',
      jsonTail: [],
      killedByUser: false,
      reviewedDiff: null,
      jsonRequested: this.jsonRequested(profile),
    };
    this.tasks.set(taskId, record);
    this.pushSystemEntry(record, te('taskQueued', { name: profile.name }));
    this.emitTask(record, true);

    setImmediate(() => {
      void this.startTask(record, settings).catch((err) => {
        record.starting = false;
        void this.finalize(record, 'failed', errorText(err));
      });
    });

    return this.snapshot(record);
  }

  private countActiveSlots(excludeTaskId?: string): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (excludeTaskId && task.summary.taskId === excludeTaskId) continue;
      if (task.summary.status === 'running' || task.starting || task.ptyTransitioning) {
        count += 1;
      }
    }
    return count;
  }

  private async cleanupWorktree(dir: string, workspaceRoot: string | null): Promise<void> {
    if (workspaceRoot) {
      await this.git.run(['worktree', 'remove', '--force', dir], workspaceRoot);
      await this.git.run(['worktree', 'prune'], workspaceRoot);
    }
    if (isWithin(this.worktreeRoot, dir) && fs.existsSync(dir)) {
      try {
        if (!fs.lstatSync(dir).isSymbolicLink()) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // 清理失败不阻塞队列回收
      }
    }
  }

  private async startTask(record: InternalTask, settings: ExternalCliSettings): Promise<void> {
    if (this.disposed || record.killedByUser) return;
    if (record.starting || record.summary.status !== 'queued') return;
    if (this.countActiveSlots() >= settings.maxConcurrentTasks) {
      // 队列模式：等前面有任务收尾时再起（finalize → pumpQueue 负责唤醒）。
      return;
    }
    record.starting = true;
    try {
      if (record.summary.mode === 'worktree') {
        let dir: string;
        try {
          dir = await this.createWorktree(record);
        } catch (err) {
          record.starting = false;
          await this.finalize(record, 'failed', errorText(err));
          this.pumpQueue();
          return;
        }
        if (this.disposed || record.killedByUser || isTerminalStatus(record.summary.status)) {
          await this.cleanupWorktree(dir, record.workspaceRoot);
          record.starting = false;
          this.pumpQueue();
          return;
        }
        record.worktreePath = dir;
        record.summary.worktreePath = dir;
      }

      if (this.disposed || record.killedByUser || isTerminalStatus(record.summary.status)) {
        if (record.worktreePath) {
          const orphanDir = record.worktreePath;
          record.worktreePath = null;
          record.summary.worktreePath = null;
          await this.cleanupWorktree(orphanDir, record.workspaceRoot);
        }
        record.starting = false;
        this.pumpQueue();
        return;
      }

      const executable = this.resolveExecutable(record.profile.executable);
      if (!executable) {
        record.starting = false;
        await this.finalize(record, 'failed', te('executableNotFound', { name: record.profile.executable }));
        this.pumpQueue();
        return;
      }
      const invocation = record.profile.presetId ? PRESET_INVOCATIONS[record.profile.presetId] : undefined;
      const plan = this.buildInvocation(record, invocation, executable, settings);
      if ('error' in plan) {
        record.starting = false;
        await this.finalize(record, 'failed', plan.error);
        this.pumpQueue();
        return;
      }
      const env = this.buildChildEnv(record.profile, settings);
      const cwd =
        record.summary.mode === 'worktree'
          ? record.worktreePath!
          : record.workspaceRoot ?? process.cwd();

      if (this.disposed || record.killedByUser || isTerminalStatus(record.summary.status)) {
        if (record.worktreePath) {
          const orphanDir = record.worktreePath;
          record.worktreePath = null;
          record.summary.worktreePath = null;
          await this.cleanupWorktree(orphanDir, record.workspaceRoot);
        }
        record.starting = false;
        this.pumpQueue();
        return;
      }

      let child: ChildProcess;
      try {
        child = this.spawnChild(plan.file, plan.args, {
          cwd,
          env,
          windowsHide: true,
          ...(plan.verbatim ? { windowsVerbatimArguments: true } : {}),
        });
      } catch (err) {
        record.starting = false;
        await this.finalize(record, 'failed', errorText(err));
        this.pumpQueue();
        return;
      }
      record.child = child;
      record.summary.status = 'running';
      record.summary.startedAt = new Date(this.clock.now()).toISOString();
      record.starting = false;
      if (record.summary.mode === 'read_only') {
        this.pushSystemEntry(
          record,
          te(
            record.summary.readOnlyEnforcement === 'cli_flag'
              ? 'readOnlyEnforcedByCli'
              : 'readOnlyEnforcedByPrompt',
            { name: record.profile.name },
          ),
        );
      }
      this.pushSystemEntry(record, te('taskStarted', { name: record.profile.name }));
      this.emitTask(record, true);

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => this.pushStreamData(record, 'stdout', chunk));
      child.stderr?.on('data', (chunk: string) => this.pushStreamData(record, 'stderr', chunk));
      child.on('error', (err) => {
        void this.finalize(record, 'failed', errorText(err));
      });
      child.on('close', (code) => {
        record.child = null;
        if (record.killedByUser) {
          void this.finalize(record, 'stopped', null);
          return;
        }
        if (code === 0) {
          void this.finalize(record, 'completed', null);
        } else {
          void this.finalize(record, 'failed', te('exitCode', { code: code === null ? 'unknown' : String(code) }));
        }
      });
    } finally {
      record.starting = false;
    }
  }

  private buildInvocation(
    record: InternalTask,
    invocation: PresetInvocation | undefined,
    executable: string,
    settings: ExternalCliSettings,
  ): { file: string; args: string[]; verbatim: boolean } | { error: string } {
    const mode = record.summary.mode;
    const prompt =
      mode === 'read_only' && !invocation?.readOnlyFlagSupported
        ? `[READ-ONLY MODE] Inspect only. Do not modify, create, or delete files or run mutating commands. Task: ${record.redactedPrompt}`
        : record.redactedPrompt;
    const resumeSessionId = record.summary.externalSessionId;
    const baseArgs = invocation
      ? resumeSessionId
        ? invocation.buildResumeArgs(resumeSessionId, prompt, mode)
        : invocation.buildArgs(prompt, record.jsonRequested, mode)
      : [prompt];
    const safeExtraArgs = this.redactOutboundArgs(record.profile.extraArgs, settings);
    // 自定义档案：附加参数是「启动开关」，必须排在提示词前面；预设档案的参数模板已含提示词。
    const args = invocation
      ? [...baseArgs, ...safeExtraArgs]
      : [...safeExtraArgs, prompt];
    if (/\.(cmd|bat)$/i.test(executable)) {
      // `.cmd`/`.bat` 只能经 cmd.exe 启动。参数里的 cmd 元字符会在引号外被解释，
      // 这里宁可明确拒绝，也不把未净化的提示词塞进命令行。
      if (!isCmdSafeArgs(args)) {
        return { error: te('cmdShimUnsafePrompt') };
      }
      const comspec = this.envSource.ComSpec ?? this.envSource.COMSPEC ?? 'cmd.exe';
      const commandLine = [executable, ...args].map(quoteCmdToken).join(' ');
      return {
        file: comspec,
        args: ['/d', '/s', '/c', commandLine],
        verbatim: true,
      };
    }
    return { file: executable, args, verbatim: false };
  }

  private async createWorktree(record: InternalTask): Promise<string> {
    const workspaceRoot = record.workspaceRoot;
    if (!workspaceRoot) {
      throw validationError(te('worktreeNeedsWorkspace'));
    }
    const topLevel = await this.git.run(['rev-parse', '--show-toplevel'], workspaceRoot);
    if (!topLevel.ok) {
      throw validationError(te('workspaceNotGit', { path: workspaceRoot }));
    }
    const repoRoot = topLevel.stdout.trim() || workspaceRoot;
    fs.mkdirSync(this.worktreeRoot, { recursive: true });
    const dir = path.join(this.worktreeRoot, record.summary.taskId);
    const added = await this.git.run(['worktree', 'add', '--detach', dir, 'HEAD'], repoRoot);
    if (!added.ok) {
      throw validationError(
        te('worktreeCreateFailed', { detail: (added.stderr || added.stdout).trim().slice(0, 400) }),
      );
    }
    return dir;
  }

  private async collectWorktreeFiles(
    worktreePath: string,
  ): Promise<ExternalCliDiffFile[]> {
    const status = await this.git.run(['status', '--porcelain=v1', '-z', '-uall'], worktreePath);
    const numstat = await this.git.run(['diff', '--numstat', 'HEAD'], worktreePath);
    const stats = new Map<string, { additions: number; deletions: number }>();
    if (numstat.ok) {
      for (const line of numstat.stdout.split('\n')) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        const additions = Number(parts[0]);
        const deletions = Number(parts[1]);
        stats.set(parts[2]!.trim(), {
          additions: Number.isFinite(additions) ? additions : 0,
          deletions: Number.isFinite(deletions) ? deletions : 0,
        });
      }
    }
    const files: ExternalCliDiffFile[] = [];
    if (!status.ok) return files;
    const tokens = status.stdout.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token || token.length < 4) continue;
      const code = token.slice(0, 2);
      const filePath = token.slice(3);
      let oldPath: string | undefined;
      if (code.includes('R') || code.includes('C')) {
        // git status --porcelain=v1 -z 下重命名/复制格式为 `R  NEW\0OLD`
        const rawOld = tokens[i + 1];
        i += 1;
        if (code.includes('R') && rawOld) {
          oldPath = rawOld.replace(/\\/g, '/');
        }
      }
      const stat = stats.get(filePath);
      files.push({
        path: filePath.replace(/\\/g, '/'),
        ...(oldPath ? { oldPath } : {}),
        status: statusLabel(code),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
      });
    }
    return files;
  }

  private async finalize(record: InternalTask, status: ExternalCliTaskStatus, error: string | null): Promise<void> {
    if (isTerminalStatus(record.summary.status)) return;
    const now = this.clock.now();
    record.summary.status = status;
    record.summary.finishedAt = new Date(now).toISOString();
    record.summary.durationMs = Math.max(0, now - Date.parse(record.summary.startedAt));
    record.summary.error = error;
    let diffManifest: ExternalCliDiffFile[] | undefined;
    if (record.worktreePath) {
      diffManifest = await this.collectWorktreeFiles(record.worktreePath);
      record.summary.changedFilesCount = diffManifest.length;
    }
    const usage = this.parseUsageTail(record);
    record.summary.usage = usage?.usage ?? null;
    if (usage?.durationMs && usage.durationMs > 0) {
      record.summary.durationMs = usage.durationMs;
    }
    const summary = te('completionSummary', {
      name: record.profile.name,
      status: te(status === 'completed' ? 'statusCompleted' : status === 'failed' ? 'statusFailed' : 'statusStopped'),
      duration: formatDuration(record.summary.durationMs),
      tokens: usage?.usage?.totalTokens ? String(usage.usage.totalTokens) : '-',
    });
    this.pushSystemEntry(record, summary);
    this.emitTask(record, true);
    this.emit({
      type: 'completed',
      task: this.snapshot(record),
      internalSummary: summary,
      visibility: 'internal',
      ...(diffManifest ? { diffManifest } : {}),
    });
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.disposed) return;
    const settings = this.settingsProvider();
    if (this.countActiveSlots() >= settings.maxConcurrentTasks) return;
    const next = [...this.tasks.values()]
      .filter((task) => task.summary.status === 'queued' && !task.killedByUser && !task.starting)
      .sort((a, b) => a.summary.startedAt.localeCompare(b.summary.startedAt))[0];
    if (!next) return;
    setImmediate(() => {
      void this.startTask(next, settings).catch((err) => {
        next.starting = false;
        void this.finalize(next, 'failed', errorText(err));
      });
    });
  }

  private disposePty(task: InternalTask): void {
    for (const disposable of task.ptyDisposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // PTY 已退出时 dispose 可能抛错
      }
    }
    task.ptyProc = null;
  }

  private async terminateProcesses(task: InternalTask): Promise<void> {
    const pty = task.ptyProc;
    this.disposePty(task);
    if (pty) {
      try {
        pty.kill();
      } catch {
        // 进程可能已退出
      }
    }
    const child = task.child;
    if (!child) return;
    task.child = null;
    await this.killProcessTree(child.pid ?? -1, child);
  }

  // ------------------------------------------------------------------ 内部：输出与事件

  private pushStreamData(record: InternalTask, stream: 'stdout' | 'stderr', chunk: string): void {
    if (!chunk) return;
    const key = stream === 'stdout' ? 'stdoutTail' : 'stderrTail';
    const combined = `${record[key]}${chunk}`;
    const lines = combined.split(/\r?\n/);
    record[key] = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r/g, '');
      if (!line.trim()) continue;
      this.pushEntry(record, stream, line);
      if (stream === 'stdout' && record.jsonRequested) {
        this.captureJsonLine(record, line);
      }
    }
    const tail = record[key].trim();
    if (tail) {
      record.summary.lastLine = stripAnsi(tail).slice(-200);
    }
    this.emitTask(record, false);
  }

  private pushEntry(record: InternalTask, stream: ExternalCliStreamEntry['stream'], text: string): void {
    const entry: ExternalCliStreamEntry = {
      id: `e_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      ts: new Date(this.clock.now()).toISOString(),
      stream,
      text: stripAnsi(text),
    };
    record.entries.push(entry);
    if (record.entries.length > EXTERNAL_CLI_STREAM_ENTRY_LIMIT) {
      record.entries.splice(0, record.entries.length - EXTERNAL_CLI_STREAM_ENTRY_LIMIT);
    }
    if (record.summary.status === 'running') {
      record.summary.lastLine = entry.text.slice(-200);
    }
    this.emit({ type: 'output', task: this.snapshot(record), entry: { ...entry } });
  }

  private pushSystemEntry(record: InternalTask, text: string): void {
    this.pushEntry(record, 'system', text);
  }

  private emitTask(record: InternalTask, force: boolean): void {
    const now = this.clock.now();
    const last = this.lastProgressAt.get(record.summary.taskId) ?? 0;
    const elapsed = now - last;
    if (force || elapsed >= this.progressThrottleMs) {
      this.lastProgressAt.set(record.summary.taskId, now);
      const existing = this.progressTimers.get(record.summary.taskId);
      if (existing) {
        clearTimeout(existing);
        this.progressTimers.delete(record.summary.taskId);
      }
      this.emit({ type: 'task', task: this.snapshot(record) });
      return;
    }
    if (this.progressTimers.has(record.summary.taskId)) return;
    const timer = setTimeout(() => {
      this.progressTimers.delete(record.summary.taskId);
      this.lastProgressAt.set(record.summary.taskId, this.clock.now());
      this.emit({ type: 'task', task: this.snapshot(record) });
    }, Math.max(0, this.progressThrottleMs - elapsed));
    if (typeof timer.unref === 'function') timer.unref();
    this.progressTimers.set(record.summary.taskId, timer);
  }

  private emit(event: ExternalCliEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // 宿主回调异常不能拖垮任务
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不影响其它订阅者
      }
    }
  }

  private snapshot(record: InternalTask): ExternalCliTaskSummary {
    return {
      ...record.summary,
      usage: record.summary.usage ? { ...record.summary.usage } : null,
    };
  }

  // ------------------------------------------------------------------ 内部：安全边界

  private findProfile(settings: ExternalCliSettings, profileId: string): ExternalCliAgentProfile | null {
    const direct = settings.profiles.find((profile) => profile.id === profileId);
    if (direct) return direct;
    const preset = OFFICIAL_PRESET_MAP.get(profileId);
    if (!preset) return null;
    return {
      id: preset.id,
      name: preset.name,
      executable: preset.binaryNames[0] ?? preset.id,
      presetId: preset.id,
      ...(preset.rolePreset ? { rolePreset: preset.rolePreset } : {}),
      extraArgs: [],
      supportsResume: preset.supportsResume,
      envAllowlist: [],
      enabled: true,
      detected: this.resolveInPath(preset.binaryNames[0] ?? preset.id) !== null,
    };
  }

  private redactPrompt(prompt: string, settings: ExternalCliSettings): string {
    if (!settings.outboundRedaction) return prompt;
    const knownSecrets = this.knownSecretsProvider?.() ?? [];
    const base = redactCredentialUrls(redactSensitiveText(prompt).text);
    return knownSecrets.length > 0 ? redactSecrets(base, knownSecrets) : base;
  }

  private redactOutboundArgs(args: readonly string[], settings: ExternalCliSettings): string[] {
    const SECRET_FLAG_RE = /^-{1,2}[a-z0-9._-]*(?:api[-_]?key|token|secret|password|passwd|auth|credential|cookie|bearer|private[-_]?key|access[-_]?key|arg[-_]?key|key)$/i;
    const SECRET_HEADER_RE = /^(\s*(?:authorization|x-api-key|x-goog-api-key|proxy-authorization|cookie|x-auth-token)\s*:\s*)(.+)$/i;
    const argRedactionSettings = settings.outboundRedaction ? settings : { ...settings, outboundRedaction: true };
    const redactOpaqueValue = (raw: string): string => {
      if (raw.length === 0) return raw;
      const redacted = this.redactPrompt(raw, argRedactionSettings);
      return /^\[REDACTED:[A-Z_]+\]$/.test(redacted) ? redacted : '[REDACTED]';
    };
    const out: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const value = arg.slice(eqIdx + 1);
        if (SECRET_FLAG_RE.test(flag)) {
          out.push(`${flag}=${redactOpaqueValue(value)}`);
          continue;
        }
        const header = flag === '-H' || flag === '--header' ? SECRET_HEADER_RE.exec(value) : null;
        out.push(header ? `${flag}=${header[1]}[REDACTED]` : this.redactPrompt(arg, argRedactionSettings));
        continue;
      }
      if ((arg === '-H' || arg === '--header') && i + 1 < args.length) {
        const next = args[i + 1]!;
        const headerMatch = SECRET_HEADER_RE.exec(next);
        if (headerMatch) {
          out.push(arg, `${headerMatch[1]}${redactOpaqueValue(headerMatch[2]!.trim())}`);
          i += 1;
          continue;
        }
      }
      if (SECRET_FLAG_RE.test(arg) && i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        out.push(arg, redactOpaqueValue(args[i + 1]!));
        i += 1;
        continue;
      }
      out.push(this.redactPrompt(arg, argRedactionSettings));
    }
    return out;
  }

  /**
   * 子进程环境：默认只留操作系统基础变量（`sanitizeChildEnv`）。
   * 即便关闭 `stripHostCredentials`，仍逐键过滤敏感凭据名/已知密钥值与值内敏感特征；
   * 凭据类变量必须且只能通过该档案的 `envAllowlist` 显式点名才补回。
   */
  private buildChildEnv(profile: ExternalCliAgentProfile, settings: ExternalCliSettings): Record<string, string> {
    const source = this.envSource;
    const knownSecrets = this.knownSecretsProvider?.() ?? [];
    const env: Record<string, string> = settings.stripHostCredentials
      ? sanitizeChildEnv({ sourceEnv: source, knownSecrets })
      : (() => {
          const filtered: Record<string, string> = {};
          for (const [key, value] of Object.entries(source)) {
            if (typeof value !== 'string') continue;
            if (
              isSensitiveEnvKey(key) ||
              isSensitiveEnvValue(value, knownSecrets) ||
              redactSensitiveText(value).redactedCount > 0 ||
              redactCredentialUrls(value) !== value ||
              (knownSecrets.length > 0 && redactSecrets(value, knownSecrets) !== value)
            ) {
              continue;
            }
            filtered[key] = value;
          }
          return filtered;
        })();
    for (const key of profile.envAllowlist) {
      const trimmed = key.trim();
      if (!trimmed) continue;
      const value = source[trimmed];
      if (typeof value === 'string' && value.length > 0) {
        env[trimmed] = value;
      }
    }
    return env;
  }

  private jsonRequested(profile: ExternalCliAgentProfile): boolean {
    if (!profile.presetId) return false;
    return OFFICIAL_PRESET_MAP.get(profile.presetId)?.json ?? false;
  }

  private captureJsonLine(record: InternalTask, line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      // 非完整 JSON 行（分片/普通日志）不参与解析
      return;
    }
    record.jsonTail.push(trimmed);
    if (record.jsonTail.length > MAX_JSON_TAIL_LINES) record.jsonTail.shift();
    const sessionId = extractSessionId(parsed);
    if (sessionId && !record.summary.externalSessionId) {
      record.summary.externalSessionId = sessionId;
      this.emitTask(record, true);
    }
  }

  /**
   * 单次 tokens / duration **只**来自官方 CLI 自己打印的 stdout JSON 流尾部。
   * 这里没有网络、没有第三方凭据、没有任何额度或余额字段——抓不到就不显示。
   */
  private parseUsageTail(
    record: InternalTask,
  ): { usage: NonNullable<ExternalCliTaskSummary['usage']>; durationMs?: number } | null {
    if (!record.jsonRequested) return null;
    for (let i = record.jsonTail.length - 1; i >= 0; i -= 1) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(record.jsonTail[i]!);
      } catch {
        continue;
      }
      if (!isTerminalUsageEvent(record.profile.presetId, parsed)) continue;
      const found = extractUsage(parsed);
      if (!found) return null;
      return {
        usage: {
          ...(found.inputTokens !== undefined ? { inputTokens: found.inputTokens } : {}),
          ...(found.outputTokens !== undefined ? { outputTokens: found.outputTokens } : {}),
          ...(found.totalTokens !== undefined ? { totalTokens: found.totalTokens } : {}),
        },
        ...(found.durationMs !== undefined ? { durationMs: found.durationMs } : {}),
      };
    }
    return null;
  }

  private requireTask(taskId: string): InternalTask {
    const task = this.tasks.get(taskId);
    if (!task) throw notFound(te('entityTask'), taskId);
    return task;
  }
}

// -------------------------------------------------------------------- 纯函数工具

const nodePtyRequire = createRequire(import.meta.url);

function defaultNodePtyLoader(): NodePtyModule {
  // node-pty 是原生模块，只在真正开 PTY 时才加载（结构化流不需要它）。
  return nodePtyRequire('node-pty') as NodePtyModule;
}

async function defaultKillProcessTree(pid: number, child: ChildProcess): Promise<void> {
  if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // 已退出
  }
}

function isRegularFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function resolvePathExtensions(env: NodeJS.ProcessEnv, name: string): string[] {
  const hasExtension = path.extname(name) !== '';
  if (hasExtension) return [name];
  if (process.platform !== 'win32') return [name];
  const rawExt = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const exts = rawExt.split(';').map((ext) => ext.trim()).filter(Boolean);
  const candidates: string[] = [];
  for (const ext of exts) candidates.push(`${name}${ext.toLowerCase()}`);
  for (const ext of exts) candidates.push(`${name}${ext.toUpperCase()}`);
  candidates.push(name);
  return candidates;
}

function quoteCmdToken(value: string): string {
  const escaped = value.replace(/"/g, '""');
  return `"${escaped}"`;
}

function isCmdSafeArgs(args: readonly string[]): boolean {
  return args.every((arg) => !/[\r\n%"^&|<>]/.test(arg));
}

export function normalizeRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('\\\\')) return null;
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..' || segment.includes(':'))) return null;
  const normalized = segments.filter((segment) => segment !== '' && segment !== '.').join('/');
  return normalized || null;
}

function isDeletedStatus(status: string): boolean {
  return status === 'deleted' || status.toUpperCase().startsWith('D');
}

function normalizeComparePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(root: string, target: string): boolean {
  const rootNorm = normalizeComparePath(root);
  const targetNorm = normalizeComparePath(target);
  return targetNorm === rootNorm || targetNorm.startsWith(`${rootNorm}${path.sep}`);
}

function assertSafeRealPathWithin(
  root: string,
  relative: string,
  kind: 'source' | 'target',
  mode: 'read' | 'write' | 'delete',
): string {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    throw validationError(te('applyPathOutside', { path: relative }));
  }
  const segments = relative.split('/').filter(Boolean);
  let current = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        const resolvedCandidate = path.resolve(rootReal, relative);
        if (!isWithin(rootReal, resolvedCandidate)) {
          throw validationError(te('applyPathOutside', { path: relative }));
        }
        return resolvedCandidate;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw validationError(te(kind === 'source' ? 'applySymlinkSource' : 'applySymlinkTarget', { path: relative }));
    }
    const realCur = fs.realpathSync(current);
    if (
      !isWithin(rootReal, realCur) ||
      normalizeComparePath(realCur) !== normalizeComparePath(current)
    ) {
      throw validationError(te(kind === 'source' ? 'applySymlinkSource' : 'applySymlinkTarget', { path: relative }));
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw validationError(te('applyPathOutside', { path: relative }));
    }
    if (isLast) {
      if (st.isDirectory()) {
        throw validationError(te('applyPathOutside', { path: relative }));
      }
      if (kind === 'source' && mode === 'read' && !st.isFile()) {
        throw validationError(te('applyPathOutside', { path: relative }));
      }
    }
  }
  return fs.realpathSync(path.join(rootReal, relative));
}

function hashFileNoFollow(root: string, relative: string): string | null {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return null;
  }
  const segments = relative.split('/').filter(Boolean);
  let current = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) {
      return '__UNSAFE_SYMLINK__';
    }
    const realCur = fs.realpathSync(current);
    if (
      !isWithin(rootReal, realCur) ||
      normalizeComparePath(realCur) !== normalizeComparePath(current)
    ) {
      return '__UNSAFE_SYMLINK__';
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return null;
    }
    if (isLast) {
      if (!st.isFile()) return null;
      try {
        const fd = fs.openSync(realCur, 'r');
        try {
          const hasher = crypto.createHash('sha256');
          const chunk = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
          let bytesRead = 0;
          while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
            hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
          }
          return hasher.digest('hex');
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function statusLabel(code: string): string {
  if (code === '??') return 'untracked';
  if (code.includes('D')) return 'deleted';
  if (code.includes('R')) return 'renamed';
  if (code.includes('A')) return 'added';
  if (code.includes('M')) return 'modified';
  return code.trim().toLowerCase() || 'modified';
}

function stripAnsi(text: string): string {
  const esc = String.fromCharCode(27);
  return text.replace(new RegExp(`${esc}\\[[0-9;?]*[ -/]*[@-~]`, 'g'), '');
}

function extractSessionId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ['session_id', 'sessionId', 'thread_id', 'threadId', 'conversation_id', 'conversationId']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

const NON_TERMINAL_STREAM_EVENT_TYPES = new Set([
  'assistant',
  'user',
  'system',
  'thinking',
  'tool_use',
  'tool_result',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_start',
  'message_delta',
  'thread.started',
  'turn.started',
  'item.started',
  'item.updated',
  'item.completed',
]);

function isTerminalUsageEvent(presetId: string | null | undefined, value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const rawType = typeof record.type === 'string' ? record.type.trim() : '';
  if (rawType) {
    if (NON_TERMINAL_STREAM_EVENT_TYPES.has(rawType)) return false;
    switch (presetId) {
      case 'claude':
        return rawType === 'result';
      case 'codex':
        return rawType === 'turn.completed';
      case 'gemini':
        return rawType === 'result';
      case 'opencode':
        return rawType === 'result' || rawType === 'step_finish' || rawType === 'session.completed';
      default:
        return rawType === 'result' || rawType.endsWith('.completed');
    }
  }
  return presetId === 'gemini' || presetId === 'opencode';
}

function extractUsage(value: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  durationMs?: number;
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rawUsage = record.usage;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let totalTokens: number | undefined;
  if (rawUsage && typeof rawUsage === 'object' && !Array.isArray(rawUsage)) {
    const usage = rawUsage as Record<string, unknown>;
    inputTokens = numberOrUndefined(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens);
    outputTokens = numberOrUndefined(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens);
    totalTokens = numberOrUndefined(usage.total_tokens ?? usage.totalTokens);
  }
  inputTokens ??= numberOrUndefined(record.input_tokens ?? record.inputTokens);
  outputTokens ??= numberOrUndefined(record.output_tokens ?? record.outputTokens);
  totalTokens ??= numberOrUndefined(record.total_tokens ?? record.totalTokens);
  if (totalTokens === undefined && (inputTokens !== undefined || outputTokens !== undefined)) {
    totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  }
  const durationMs = numberOrUndefined(record.duration_ms ?? record.durationMs);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    durationMs === undefined
  ) {
    return null;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function isTerminalStatus(status: ExternalCliTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'stopped';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}
