import { enableInteractiveLoopPrompts } from '../core/session/turn-execution.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import tty from 'node:tty';
import type { ClockPort } from '../core/clock.js';
import { systemClock } from '../core/clock.js';
import { isCoreError, validationError } from '../core/errors.js';
import { markInteractiveApproval } from '../core/session/approval-and-question.js';
import type {
  ApprovalPort,
  CredentialPort,
  ProviderPort,
} from '../core/ports.js';
import type {
  ApprovalDecision,
  ApprovalRequest,
  PermissionMode,
} from '../shared/contracts.js';
import { PERMISSION_MODES } from '../shared/contracts.js';
import { AppSettingsStore } from '../host/app-settings-schema.js';
import { createCliProxyFetch, syncProxyToTerminal } from '../core/provider/network-proxy.js';
import { withWebToolFetch } from '../core/tools/web-tools.js';
import { computeUsageRowCost } from '../core/analytics/usage-cost.js';
import { createRuntimeUsageCostOptions } from '../host/runtime/usage-host-actions.js';
import { resolveLocale, t } from '../shared/i18n/index.js';
import {
  acquireRuntimeWriterLease,
  assertDataDirWritableForRuntime,
  getDefaultLocalConfigPath,
  resolveHostDataLayout,
  type HostDataLayout,
  type RuntimeWriterLeaseHandle,
} from '../host/data-dir.js';
import {
  HostAppRuntime,
  type HostAppRuntimeOptions,
} from '../host/app-runtime.js';
import {
  SessionRunner,
  retrySandboxCommand,
  type SessionRunnerEvent,
} from './session-runner.js';
import {
  createInteractiveAdapter,
  createPrintTextAdapter,
  emitNdjson,
  formatCacheRate,
  formatMetric,
  formatRate,
} from './output-adapters.js';
import { runAuthCommand } from './auth-command.js';
import { NdjsonEmitter, installStdoutGuard, type StdoutGuard } from './stdout-guard.js';
import { runInteractiveTui, type TuiTerminalOptions } from './tui/app.js';
import type { VoiceCapture } from './tui/voice-bridge.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  promptLine?: (question: string, signal: AbortSignal) => Promise<string>;
}

export interface RunCliOptions {
  io?: Partial<CliIo>;
  tui?: TuiTerminalOptions;
  env?: NodeJS.ProcessEnv;
  testMode?: boolean;
  providerPort?: ProviderPort;
  credentialPort?: CredentialPort;
  fetchImpl?: typeof globalThis.fetch;
  clock?: ClockPort;
  /** 从标准输入读取提示词/密钥；测试可注入，缺省读 fd 0 且失败即视为空。 */
  readStdin?: () => Promise<string>;
  processSignalTarget?: {
    on(event: 'SIGINT' | 'SIGTERM' | 'SIGBREAK', listener: () => void): void;
    off(event: 'SIGINT' | 'SIGTERM' | 'SIGBREAK', listener: () => void): void;
  };
}

const FORBIDDEN_AUTO_APPROVE_FLAGS = new Set([
  '--yes',
  '-y',
  '--auto-approve',
  '--force-approve',
  '--skip-approval',
]);

const SUPPORTED_COMMANDS = new Set([
  'run',
  'print',
  'status',
  'sessions',
  'resume',
  'result',
  'stop',
  'retry-direct',
  'auth',
  'tui',
]);

/** `-p` 下允许显式写盘的两个权限档；其余一律按只读/fail-closed 处理。 */
const PRINT_WRITE_MODES: ReadonlySet<PermissionMode> = new Set(['autoEdit', 'full']);

const OUTPUT_FORMATS = ['text', 'json', 'ndjson'] as const;
type OutputFormat = (typeof OUTPUT_FORMATS)[number];
// 与本 CLI 随附的 SqliteStorage 迁移终点同步。
const SUPPORTED_DB_SCHEMA = 22;

export function assertCliSchemaSupported(dbPath: string): void {
  if (!fs.existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const migrations = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    const recorded = migrations ? Number(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version ?? 0) : 0;
    const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    const found = Math.max(recorded, userVersion);
    if (found > SUPPORTED_DB_SCHEMA) {
      throw validationError(t('errors.cliUpgradeForSchema', { found, supported: SUPPORTED_DB_SCHEMA }));
    }
  } finally {
    db.close();
  }
}

interface ParsedCliArgs {
  command: string;
  positionals: string[];
  cwd?: string;
  dataDir?: string;
  sessionId?: string;
  projectId?: string;
  providerId?: string;
  modelId?: string;
  thinkingMode?: 'enabled' | 'disabled';
  reasoningEffort?: string;
  mode?: PermissionMode;
  title?: string;
  testMode?: boolean;
  print?: boolean;
  json?: boolean;
  outputFormat?: OutputFormat;
  keyStdin?: boolean;
}

function readAllStdin(): Promise<string> {
  try {
    // 同步读 fd 0 是管道输入最可靠的写法：无数据（/dev/null、测试环境）立即返回空，
    // 不会像事件流那样在「永不关闭的 stdin」上挂死。
    return Promise.resolve(fs.readFileSync(0, 'utf8'));
  } catch {
    return Promise.resolve('');
  }
}

export function formatCliHelp(): string {
  return [
    '九十里路 CLI（m90 / mile90）',
    '',
    '用法：',
    '  m90 <command> [options]',
    '  mile90 <command> [options]',
    '  m90 [tui]          在交互终端打开常驻会话',
    '',
    '当前支持的命令：',
    '  run "<目标>"        在指定或默认工作目录发起对话任务并流式输出',
    '  -p, --print ["目标"] 无头打印模式：内联提示词或从标准输入读取，默认只读权限',
    '  status              查看当前会话与写入租约状态（跨进程实时读取数据库）',
    '  sessions            列出本地数据库中的会话列表',
    '  resume <sessionId>  恢复异常中断的轮次并可选附加后续输入继续对话',
    '  result <sessionId>  查看指定会话的最终回复、真实用量与文件改动摘要',
    '  stop <sessionId>    停止本进程中的运行（跨进程停止暂不支持）',
    '  retry-direct <sessionId> <messageId>  在交互终端确认后，直跑重试一条被工作区沙箱拦截的命令',
    '  auth <status|set|delete> [provider]  查看凭证配置状态；写入/删除需桌面凭证库，纯终端请改用环境变量',
    '  help                显示本帮助信息',
    '',
    '可用选项：',
    '  --cwd <path>        指定工作目录（需存在且为目录）',
    '  --data-dir <path>   显式覆盖运行数据目录',
    '  --session <id>      指定会话 ID（用于 run / print / status）',
    '                      无头模式要求已有会话的权限档位与本次请求一致',
    '  --project <id>      按项目 ID 过滤会话列表（用于 sessions）',
    '  --provider <id>     指定模型供应商 ID',
    '  --model <id>        指定模型 ID',
    '  --thinking <mode>   思考模式：enabled | disabled',
    '  --effort <level>    推理强度档位（例如 low | high | max）',
    `  --mode <mode>       会话权限模式：${PERMISSION_MODES.join(' | ')}`,
    `  --permission-mode <mode>  与 --mode 等价：${PERMISSION_MODES.join(' | ')}`,
    '  --json              以 NDJSON 输出结构化事件（等价 --output-format ndjson）',
    `  --output-format <fmt> 输出格式：${OUTPUT_FORMATS.join(' | ')}（用于 print）`,
    '  --key-stdin         从标准输入读取 API Key（推荐管道输入，避免回显）',
    '  --title <text>      新建会话标题',
    '  --test-mode         启用隔离测试目录校验（要求 os.tmpdir 下带标记目录且拒绝真实目录）',
    '  --help, -h          显示本帮助信息',
    '',
    '安全与凭证说明：',
    '  - 命令行从环境变量读取供应商凭证，例如 DEEPSEEK_API_KEY。',
    '  - 桌面端保存的凭证经系统安全存储加密，纯终端进程读不到；在终端里请用环境变量，或在桌面端完成配置。',
    '  - m90 auth status 只显示「已配置 / 未配置」，任何情况下都不回显密钥。',
    '  - 交互终端（TTY）下敏感操作将当场询问；非 TTY 环境默认拒绝，且不提供任何自动批准开关。',
  ].join('\n');
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Partial<Omit<ParsedCliArgs, 'command' | 'positionals'>> = {};
  let help = false;

  const readFlagValue = (index: number, flagName: string): { value: string; nextIndex: number } => {
    const raw = argv[index] ?? '';
    const eqIdx = raw.indexOf('=');
    if (eqIdx !== -1) {
      const val = raw.slice(eqIdx + 1);
      if (!val.trim()) {
        throw validationError(`参数 ${flagName} 不能为空`);
      }
      return { value: val, nextIndex: index };
    }
    const nextVal = argv[index + 1];
    if (nextVal === undefined || nextVal.startsWith('-')) {
      throw validationError(`参数 ${flagName} 缺少取值`);
    }
    return { value: nextVal, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;

    if (FORBIDDEN_AUTO_APPROVE_FLAGS.has(flagName)) {
      throw validationError(
        `禁止使用 ${flagName}：CLI 不提供自动批准开关，非交互环境按默认拒绝原则执行`,
      );
    }

    if (flagName === '--help' || flagName === '-h') {
      help = true;
      continue;
    }

    if (flagName === '-p' || flagName === '--print') {
      flags.print = true;
    } else if (flagName === '--json') {
      flags.json = true;
    } else if (flagName === '--output-format') {
      const res = readFlagValue(i, '--output-format');
      if (!(OUTPUT_FORMATS as readonly string[]).includes(res.value)) {
        throw validationError(
          `--output-format 仅支持 ${OUTPUT_FORMATS.join(' | ')}，收到：${res.value}`,
        );
      }
      flags.outputFormat = res.value as OutputFormat;
      i = res.nextIndex;
    } else if (flagName === '--key-stdin') {
      flags.keyStdin = true;
    } else if (flagName === '--cwd') {
      const res = readFlagValue(i, '--cwd');
      flags.cwd = res.value;
      i = res.nextIndex;
    } else if (flagName === '--data-dir') {
      const res = readFlagValue(i, '--data-dir');
      flags.dataDir = res.value;
      i = res.nextIndex;
    } else if (flagName === '--session') {
      const res = readFlagValue(i, '--session');
      flags.sessionId = res.value;
      i = res.nextIndex;
    } else if (flagName === '--project') {
      const res = readFlagValue(i, '--project');
      flags.projectId = res.value;
      i = res.nextIndex;
    } else if (flagName === '--provider') {
      const res = readFlagValue(i, '--provider');
      flags.providerId = res.value;
      i = res.nextIndex;
    } else if (flagName === '--model') {
      const res = readFlagValue(i, '--model');
      flags.modelId = res.value;
      i = res.nextIndex;
    } else if (flagName === '--thinking' || flagName === '--thinking-mode') {
      const res = readFlagValue(i, flagName);
      if (res.value !== 'enabled' && res.value !== 'disabled') {
        throw validationError(
          `${flagName} 仅支持 enabled | disabled，收到：${res.value}`,
        );
      }
      flags.thinkingMode = res.value;
      i = res.nextIndex;
    } else if (flagName === '--effort') {
      const res = readFlagValue(i, '--effort');
      if (!res.value.trim() || res.value.trim().length > 64) {
        throw validationError('--effort 必须为 1..64 字符非空字符串');
      }
      flags.reasoningEffort = res.value.trim();
      i = res.nextIndex;
    } else if (flagName === '--test-mode') {
      flags.testMode = true;
    } else if (flagName === '--mode' || flagName === '--permission-mode') {
      const res = readFlagValue(i, flagName);
      if (!(PERMISSION_MODES as readonly string[]).includes(res.value)) {
        throw validationError(
          `${flagName} 仅支持 ${PERMISSION_MODES.join(' | ')}，收到：${res.value}`,
        );
      }
      flags.mode = res.value as PermissionMode;
      i = res.nextIndex;
    } else if (flagName === '--title') {
      const res = readFlagValue(i, '--title');
      flags.title = res.value;
      i = res.nextIndex;
    } else if (token.startsWith('-')) {
      throw validationError(`未知参数：${token}（请运行 --help 查看可用选项）`);
    } else {
      positionals.push(token);
    }
  }

  if (help) return { command: 'help', positionals: [], ...flags };
  const command = positionals[0] ?? 'tui';
  const rest = positionals.slice(1);

  if (flags.print) {
    // 保留既有 run/print 别名。其他位置参数是提示词，即使恰好与子命令同名。
    const promptTokens = rest.length && (command === 'run' || command === 'print')
      ? rest : positionals;
    return { command: 'print', positionals: promptTokens, ...flags };
  }

  return {
    command,
    positionals: rest,
    ...flags,
  };
}

export class CliApprovalPort implements ApprovalPort {
  private readonly processId: string;
  private readonly io: CliIo;
  private readonly clock: ClockPort;

  constructor(options: {
    processId: string;
    io: CliIo;
    clock?: ClockPort;
  }) {
    this.processId = options.processId;
    this.io = options.io;
    this.clock = options.clock ?? systemClock;
  }

  async requestApproval(
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalDecision> {
    if (!this.io.isTTY) {
      return {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: 'denied',
        decidedByProcessId: this.processId,
        reason: '非交互终端环境（非 TTY），按 fail-closed 原则默认拒绝执行',
        decidedAt: this.clock.nowIso(),
      };
    }

    if (signal.aborted) {
      return {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: 'aborted',
        decidedByProcessId: this.processId,
        reason: '运行已中断，取消审批',
        decidedAt: this.clock.nowIso(),
      };
    }

    const lines = [
      '',
      `[需要审批] 工具=${request.action.toolName} 类型=${request.action.actionType}`,
      `摘要：${request.summary}`,
      `后果：${request.consequence}`,
      request.action.normalizedPath ? `目标路径：${request.action.normalizedPath}` : null,
      request.action.command ? `命令：${request.action.command}` : null,
      request.isProtectedPath ? '警告：涉及受保护敏感路径' : null,
      request.isCrossWorkspace ? '警告：涉及跨工作区访问' : null,
      request.sendsToModel ? '警告：读取内容将发送给模型' : null,
    ].filter((l): l is string => l !== null);
    this.io.stderr(`${lines.join('\n')}\n`);

    const promptFn =
      this.io.promptLine ??
      (async (question: string, sig: AbortSignal): Promise<string> => {
        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stderr,
        });
        try {
          return await rl.question(question, { signal: sig });
        } finally {
          rl.close();
        }
      });

    try {
      const answer = (
        await promptFn('是否批准此次操作？输入 y/yes 批准，其他输入拒绝 [y/N]: ', signal)
      )
        .trim()
        .toLowerCase();
      signal.throwIfAborted();
      const approved = answer === 'y' || answer === 'yes';
      const decision: ApprovalDecision = {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: approved ? 'approved' : 'denied',
        decidedByProcessId: this.processId,
        reason: approved ? 'TTY 用户明确批准' : 'TTY 用户拒绝批准',
        decidedAt: this.clock.nowIso(),
      };
      return approved ? markInteractiveApproval(decision) : decision;
    } catch {
      return {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: signal.aborted ? 'aborted' : 'denied',
        decidedByProcessId: this.processId,
        reason: signal.aborted ? '运行被中止' : '审批输入中断，按默认拒绝处理',
        decidedAt: this.clock.nowIso(),
      };
    }
  }
}

const RECORD_MICROPHONE = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CliMicrophone {
  [DllImport("winmm.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint mciSendStringW(string command, IntPtr output, uint length, IntPtr callback);
  public static void Run(string command) {
    uint code = mciSendStringW(command, IntPtr.Zero, 0, IntPtr.Zero);
    if (code != 0) throw new InvalidOperationException("MCI " + code);
  }
}
'@
[CliMicrophone]::Run('open new type waveaudio alias mic')
try {
  [CliMicrophone]::Run('set mic format tag pcm channels 1 samplespersec 16000 bitspersample 16 alignment 2 bytespersec 32000')
  [CliMicrophone]::Run('record mic')
  $finish = [Console]::ReadLine() -eq 'finish'
  [CliMicrophone]::Run('stop mic')
  if ($finish) { [CliMicrophone]::Run('save mic "' + $env:JSLL_VOICE_WAV + '"') }
} finally {
  [CliMicrophone]::Run('close mic')
}
`;

function readMicrophoneSamples(wav: Buffer): Float32Array | null {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pcm = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const chunk = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > wav.length) return null;
    if (chunk === 'fmt ' && size >= 16) {
      pcm = wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1
        && wav.readUInt32LE(start + 4) === 16_000 && wav.readUInt16LE(start + 14) === 16;
    }
    if (chunk === 'data') {
      if (!pcm || size === 0 || size % 2 !== 0) return null;
      const samples = new Float32Array(size / 2);
      for (let i = 0; i < samples.length; i += 1) samples[i] = wav.readInt16LE(start + i * 2) / 32_768;
      return samples;
    }
    offset = start + size + size % 2;
  }
  return null;
}

function createWindowsVoiceCapture(english: boolean): VoiceCapture {
  return {
    async capture(finish, cancel) {
      cancel.throwIfAborted();
      let directory: string | undefined;
      try {
        directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'm90-voice-'));
        cancel.throwIfAborted();
        const wavPath = path.join(directory, 'input.wav');
        const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows',
          'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const script = Buffer.from(RECORD_MICROPHONE, 'utf16le').toString('base64');
        const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], {
          windowsHide: true,
          env: { ...process.env, TEMP: directory, TMP: directory, JSLL_VOICE_WAV: wavPath },
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        const stop = (save: boolean): void => {
          if (!child.stdin.writableEnded) child.stdin.end(save ? 'finish\n' : undefined);
          stopTimer ??= setTimeout(() => child.kill(), 10_000);
        };
        const onFinish = () => stop(true);
        const onCancel = () => stop(false);
        let stopTimer: ReturnType<typeof setTimeout> | undefined;
        const recordingTimer = setTimeout(onFinish, 5 * 60_000);
        try {
          const exited = new Promise<number | null>((resolve, reject) => {
            child.once('close', resolve);
            child.once('error', reject);
            child.stdin.on('error', () => {});
          });
          finish.addEventListener('abort', onFinish, { once: true });
          cancel.addEventListener('abort', onCancel, { once: true });
          if (cancel.aborted) onCancel();
          else if (finish.aborted) onFinish();
          const code = await exited;
          cancel.throwIfAborted();
          if (code !== 0) throw new Error(`PowerShell exit code: ${code}`);
        } finally {
          clearTimeout(recordingTimer);
          clearTimeout(stopTimer);
          finish.removeEventListener('abort', onFinish);
          cancel.removeEventListener('abort', onCancel);
        }
        const samples = readMicrophoneSamples(await fs.promises.readFile(wavPath));
        cancel.throwIfAborted();
        if (!samples) throw new Error('Invalid or empty microphone WAV');
        return samples;
      } catch (cause) {
        cancel.throwIfAborted();
        throw new Error(english
          ? 'Microphone recording failed. Check the Windows input device and microphone permissions.'
          : '麦克风录音失败。请检查 Windows 的输入设备和麦克风权限。', { cause });
      } finally {
        if (directory) await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    },
  };
}

function resolveValidatedCwd(rawCwd?: string): string | undefined {
  if (!rawCwd) {
    return undefined;
  }
  const resolved = path.resolve(rawCwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw validationError(`--cwd 指定的目录不存在：${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw validationError(`--cwd 指定的路径不是目录：${resolved}`);
  }
  return resolved;
}

const APPROVAL_BYPASS_MODES: ReadonlySet<PermissionMode> = new Set([
  'autoEdit',
  'smart',
  'full',
]);

function nonTtyAutoEditRejection(
  isTTY: boolean,
  mode: PermissionMode | null | undefined,
  sessionId: string,
): string | null {
  if (isTTY || !mode || !APPROVAL_BYPASS_MODES.has(mode)) {
    return null;
  }
  return (
    `会话 ${sessionId} 处于 ${mode} 模式：非交互终端（非 TTY）下会绕过审批直接写盘，` +
    '按 fail-closed 原则拒绝执行。请在交互终端中操作，或改用 --mode ask / readOnly。'
  );
}

function openConinTtyStream(): tty.ReadStream | null {
  if (process.platform !== 'win32' || !process.stdout.isTTY) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync('\\\\.\\CONIN$', 'r+');
    return new tty.ReadStream(fd);
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    return null;
  }
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io: CliIo = {
    stdout: options.io?.stdout ?? ((t) => process.stdout.write(t)),
    stderr: options.io?.stderr ?? ((t) => process.stderr.write(t)),
    isTTY: options.io?.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    promptLine: options.io?.promptLine,
  };

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  let coninStream: tty.ReadStream | null = null;
  if (
    parsed.command === 'tui' &&
    options.io?.isTTY === undefined &&
    options.tui?.stdin === undefined &&
    !io.isTTY &&
    process.stdout.isTTY
  ) {
    // Electron GUI 二进制在 ELECTRON_RUN_AS_NODE=1 下默认未绑定 fd 0 为 TTY；
    // 通过 \\.\CONIN$ 打开真实控制台输入流以支持 raw mode 与中文输入。
    coninStream = openConinTtyStream();
    if (coninStream) {
      io.isTTY = true;
    }
  }

  const outputFormat: OutputFormat = parsed.outputFormat ?? (parsed.json ? 'ndjson' : 'text');
  if (parsed.json && outputFormat !== 'ndjson') {
    io.stderr('--json 仅可与 --output-format ndjson 一起使用。\n');
    return 2;
  }
  const guard = parsed.command === 'print' && outputFormat !== 'text'
    ? installStdoutGuard(
        options.io?.stdout ? { write: (text: string) => io.stdout(text) } : process.stdout,
        { write: (text: string) => io.stderr(text) },
      )
    : null;
  try {
    return await runParsedCli(parsed, options, io, outputFormat, guard, coninStream);
  } finally {
    coninStream?.destroy();
    guard?.restore();
  }
}

async function runParsedCli(
  parsed: ParsedCliArgs,
  options: RunCliOptions,
  io: CliIo,
  outputFormat: OutputFormat,
  guard: StdoutGuard | null,
  coninStream: tty.ReadStream | null,
): Promise<number> {
  const clock = options.clock ?? systemClock;
  const env = options.env ?? process.env;
  const signalTarget = options.processSignalTarget ?? process;
  const interactiveTui = parsed.command === 'tui' && io.isTTY;
  const headless = parsed.command === 'print';
  if (parsed.command === 'help' || (parsed.command === 'tui' && !interactiveTui)) {
    const writeHelp = parsed.print && outputFormat !== 'text' ? io.stderr : io.stdout;
    writeHelp(`${formatCliHelp()}\n`);
    return 0;
  }

  // `-p` 是显式无头入口：默认 readOnly，只有显式 autoEdit/full 才允许非交互写盘，
  // 因此不走 run 的「非 TTY 一律拒绝绕过模式」守卫；其它命令的严格口径保持不变。
  if (!io.isTTY && !headless && parsed.mode && APPROVAL_BYPASS_MODES.has(parsed.mode)) {
    io.stderr(
      `非交互终端（非 TTY）不支持 --mode ${parsed.mode}：该模式会绕过审批直接写盘，按 fail-closed 原则拒绝。` +
        '请在交互终端中使用，或改用 --mode ask / readOnly。\n',
    );
    return 2;
  }

  if (!SUPPORTED_COMMANDS.has(parsed.command)) {
    io.stderr(
      `当前版本不支持命令：${parsed.command}（请运行 --help 查看当前可用命令）\n`,
    );
    return 2;
  }

  if (parsed.command === 'retry-direct' && (!io.isTTY || parsed.positionals.length !== 2)) {
    io.stderr(`${t('errors.cliDirectRetryUsage')}\n`);
    return 2;
  }

  if (outputFormat !== 'text' && !headless) {
    io.stderr('--json / --output-format 仅用于 -p / --print 无头打印模式。\n');
    return 2;
  }

  let validatedCwd: string | undefined;
  try {
    validatedCwd = resolveValidatedCwd(parsed.cwd);
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const cliProcessId = `cli_${process.pid}`;
  let runtime: HostAppRuntime;
  const approvalPort: ApprovalPort = interactiveTui ? {
    requestApproval: (request, signal) => runtime.service.registerInteractiveApproval(request, { signal }),
  } : new CliApprovalPort({
    processId: cliProcessId,
    io: headless ? { ...io, isTTY: false } : io,
    clock,
  });

  const resolvedTestMode =
    options.testMode === true ||
    parsed.testMode === true ||
    env.JIUSHILILU_TEST_MODE === '1';

  let resolvedLayout: HostDataLayout;
  let writerLease: RuntimeWriterLeaseHandle;
  try {
    // S04：单次解析数据目录布局，写租约与 HostAppRuntime.create 严格绑定同一份布局
    resolvedLayout = resolveHostDataLayout({
      explicitDataDir: parsed.dataDir,
      env,
      testMode: resolvedTestMode,
    });
    assertCliSchemaSupported(resolvedLayout.dbPath);
    // S04：在初始化宿主运行时与 SQLite 之前即获取跨进程写租约，并覆盖至 runtime.dispose() 完成后释放
    writerLease = acquireRuntimeWriterLease(
      resolvedLayout.baseDataDir,
      `CLI ${parsed.command}`,
      resolvedLayout.source === 'local-config'
        ? {
            localConfigCheck: {
              localConfigPath:
                resolvedLayout.localConfigPath ?? getDefaultLocalConfigPath({ env }),
              expectedLocalConfigIdentity: resolvedLayout.localConfigIdentity,
              requireLocalConfigMatch: true,
            },
          }
        : undefined,
    );
  } catch (err) {
    io.stderr(
      `数据目录迁移锁检查未通过：${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  const allowAutoEdit = headless
    ? parsed.mode !== undefined && PRINT_WRITE_MODES.has(parsed.mode)
    : io.isTTY;
  let transport: ReturnType<typeof createCliProxyFetch> | undefined;
  try {
    const { proxy } = new AppSettingsStore(resolvedLayout.configPath).load();
    transport = createCliProxyFetch(proxy, { ...env }, options.fetchImpl);
    assertCliSchemaSupported(resolvedLayout.dbPath);
    syncProxyToTerminal(proxy, env);
  } catch (err) {
    writerLease.release();
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const runtimeOptions: HostAppRuntimeOptions = {
    kind: 'cli',
    explicitDataDir: parsed.dataDir,
    preResolvedLayout: resolvedLayout,
    env,
    testMode: resolvedTestMode,
    workspaceRoots: validatedCwd ? [validatedCwd] : [],
    approvalPort,
    allowAutoEdit,
    providerPort: options.providerPort,
    credentialPort: options.credentialPort,
    fetchImpl: transport.fetch,
    clock,
  };

  try {
    runtime = withWebToolFetch(transport.fetch, () => HostAppRuntime.create(runtimeOptions));
  } catch (err) {
    writerLease.release();
    await transport.close();
    io.stderr(
      `初始化应用核心失败：${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  let interruptedBySignal = false;
  let activeSessionIdForSignal: string | null = null;
  let signalStopPromise: Promise<void> | null = null;
  const commandSignal = new AbortController();

  const onSignal = (): void => {
    if (interruptedBySignal) {
      return;
    }
    interruptedBySignal = true;
    commandSignal.abort();
    io.stderr('\n收到中断信号，正在停止当前运行并安全关闭数据库…\n');
    if (activeSessionIdForSignal) {
      try {
        runtime.service.stop(activeSessionIdForSignal);
      } catch {
        // ignore stop errors on signal
      }
    }
    if (!signalStopPromise) {
      signalStopPromise = Promise.resolve();
    }
  };

  if (!interactiveTui) {
    signalTarget.on('SIGINT', onSignal);
    signalTarget.on('SIGTERM', onSignal);
    signalTarget.on('SIGBREAK', onSignal);
  }

  try {
    const { service, storage, layout } = runtime;

    if (interactiveTui) {
      enableInteractiveLoopPrompts(service);
      const systemLocale = env.LC_ALL ?? env.LC_MESSAGES ?? env.LANG ?? Intl.DateTimeFormat().resolvedOptions().locale;
      const locale = resolveLocale(runtime.getSettings().locale, systemLocale.split('.')[0]?.replaceAll('_', '-'));
      return await runInteractiveTui({
        ...options.tui,
        capture: options.tui?.capture ?? (process.platform === 'win32' ? createWindowsVoiceCapture(locale === 'en-US') : undefined),
        stdin: options.tui?.stdin ?? coninStream ?? undefined,
        runtime, env, cwd: validatedCwd,
        write: options.tui?.stdout ? undefined : io.stdout,
        title: parsed.title, sessionId: parsed.sessionId, projectId: parsed.projectId,
        permissionMode: parsed.mode, providerId: parsed.providerId, modelId: parsed.modelId,
        thinkingMode: parsed.thinkingMode, reasoningEffort: parsed.reasoningEffort,
        signals: options.tui?.signals ?? (options.processSignalTarget ? {
          on: (event, listener) => event === 'uncaughtExceptionMonitor' || event === 'exit'
            ? process.on(event, listener) : signalTarget.on(event, listener),
          off: (event, listener) => event === 'uncaughtExceptionMonitor' || event === 'exit'
            ? process.off(event, listener) : signalTarget.off(event, listener),
        } : undefined),
      });
    }

    if (parsed.command === 'auth') {
      return await runAuthCommand(parsed.positionals, {
        io,
        env,
        service,
        readStdin: options.readStdin ?? readAllStdin,
        keyStdin: parsed.keyStdin === true,
      });
    }

    if (parsed.command === 'retry-direct') {
      assertDataDirWritableForRuntime(layout.baseDataDir, 'CLI retry-direct');
      const [sessionId, messageId] = parsed.positionals as [string, string];
      const result = await retrySandboxCommand(runtime, sessionId, messageId, async (command, cwd) => {
        const question = t('errors.cliDirectRetryConfirm', { command, cwd });
        const signal = commandSignal.signal;
        const tty = io.promptLine ? null : readline.createInterface({ input: process.stdin, output: process.stderr });
        try {
          const answer = io.promptLine ? await io.promptLine(question, signal) : await tty!.question(question, { signal });
          return !signal.aborted && ['y', 'yes'].includes(answer.trim().toLowerCase());
        } finally {
          tty?.close();
        }
      }, commandSignal.signal);
      if (result.output) io.stdout(`${result.output}\n`);
      return interruptedBySignal ? 130 : result.ok ? 0 : 1;
    }

    if (parsed.command === 'print') {
      assertDataDirWritableForRuntime(layout.baseDataDir, 'CLI print');
      let promptText = parsed.positionals.join(' ').trim();
      if (!promptText && !io.isTTY) {
        promptText = (await (options.readStdin ?? readAllStdin)()).trim();
      }
      if (!promptText) {
        io.stderr('print 模式需要提供提示词，或通过标准输入管道传入。\n');
        return 2;
      }

      const effectiveMode: PermissionMode = parsed.mode ?? 'readOnly';
      const emitter = guard
        ? new NdjsonEmitter({ writeJsonLine: guard.writeJsonLine, clock })
        : null;
      const textAdapter = createPrintTextAdapter(io);
      const onEvent = (event: SessionRunnerEvent): void => {
        if (outputFormat === 'ndjson' && emitter) {
          emitNdjson(emitter, event);
        } else if (outputFormat === 'text') {
          textAdapter.onEvent(event);
        }
      };
      const runner = new SessionRunner({
        runtime,
        env,
        interactive: false,
        questionPolicy: 'auto-cancel',
        onEvent,
        isInterrupted: () => interruptedBySignal,
      });

      try {
        const result = await runner.run({
          action: 'send',
          prompt: promptText,
          sessionId: parsed.sessionId,
          title: parsed.title ?? promptText.slice(0, 40),
          workspaceRoot: validatedCwd,
          permissionMode: parsed.sessionId ? undefined : effectiveMode,
          validateSession: (session) => {
            if (session.permissionMode !== effectiveMode) {
              // 权限档位写进共享会话。在取得运行租约前临时改档会影响桌面正在跑的轮次。
              throw validationError(
                `会话 ${session.id} 的权限为 ${session.permissionMode}，无头运行要求 ${effectiveMode}。请先在交互界面切换该会话的权限，或新建无头会话。`,
              );
            }
          },
          providerId: parsed.providerId,
          modelId: parsed.modelId,
          thinkingMode: parsed.thinkingMode,
          reasoningEffort: parsed.reasoningEffort,
          onSessionReady: (sessionId) => {
            activeSessionIdForSignal = sessionId;
          },
          collectAssistantText: outputFormat === 'json',
        });
        if (outputFormat === 'text') {
          textAdapter.complete(result);
        } else if (outputFormat === 'json' && guard) {
          guard.writeJsonLine({
            schemaVersion: 1,
            timestamp: clock.nowIso(),
            type: 'result',
            sessionId: result.sessionId,
            status: result.status,
            usage: result.usage,
            text: result.assistantText,
            interrupted: result.interrupted,
          });
        }
        return result.interrupted ? 130 : result.status === 'failed' ? 1 : 0;
      } finally {
        activeSessionIdForSignal = null;
      }
    }

    if (parsed.command === 'sessions') {
      const sessions = service.listSessions(parsed.projectId);
      if (sessions.length === 0) {
        io.stdout('暂无会话记录。\n');
        return 0;
      }
      const nowIso = clock.nowIso();
      for (const s of sessions) {
        const lease = storage.getSessionLease(s.id);
        const leaseNote =
          lease && lease.expiresAt > nowIso
            ? ` [写入租约: ${lease.holderProcessId}]`
            : '';
        io.stdout(
          `${s.id}\t${s.status}\t${s.permissionMode}\t${s.title}\t${s.workspaceRoot}${leaseNote}\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'status') {
      const nowIso = clock.nowIso();
      if (parsed.sessionId || parsed.positionals[0]) {
        const sid = parsed.sessionId ?? parsed.positionals[0]!;
        const detail = service.getSessionDetail(sid);
        if (!detail) {
          io.stderr(`未找到会话：${sid}\n`);
          return 1;
        }
        const lease = storage.getSessionLease(sid);
        const leaseActive = lease && lease.expiresAt > nowIso;
        io.stdout(
          [
            `会话 ID：${detail.session.id}`,
            `标题：${detail.session.title}`,
            `状态：${detail.session.status}`,
            `权限模式：${detail.session.permissionMode}`,
            `工作目录：${detail.session.workspaceRoot}`,
            `当前写入租约：${
              leaseActive
                ? `由 ${lease.holderProcessId} 持有（到期 ${lease.expiresAt}）`
                : '空闲'
            }`,
            `轮次数：${detail.turns.length}，消息数：${detail.messages.length}`,
            `累计用量：总=${formatMetric(detail.usage.total.totalTokens)} 输入=${formatMetric(detail.usage.total.inputTokens)} 输出=${formatMetric(detail.usage.total.outputTokens)} 缓存命中=${formatCacheRate(detail.usage.total.cacheHitRate)} 速率=${formatRate(detail.usage.latestMainTokensPerSecond)}`,
          ].join('\n') + '\n',
        );
        return 0;
      }

      const sessions = service.listSessions(parsed.projectId);
      io.stdout(`数据目录：${layout.baseDataDir}（来源：${layout.source}）\n`);
      io.stdout(`数据库：${layout.dbPath}\n`);
      io.stdout(`总会话数：${sessions.length}\n`);
      for (const s of sessions.slice(0, 10)) {
        const lease = storage.getSessionLease(s.id);
        const leaseActive = lease && lease.expiresAt > nowIso;
        io.stdout(
          `  - ${s.id} [${s.status}] ${s.title}${leaseActive ? ` (正被 ${lease.holderProcessId} 写入)` : ''}\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'result') {
      const sid = parsed.sessionId ?? parsed.positionals[0];
      if (!sid) {
        io.stderr('result 命令需要提供 <sessionId>\n');
        return 2;
      }
      const detail = service.getSessionDetail(sid);
      if (!detail) {
        io.stderr(`未找到会话：${sid}\n`);
        return 1;
      }
      const lastAssistant = [...detail.messages]
        .reverse()
        .find((m) => m.role === 'assistant');

      io.stdout(`会话：${detail.session.id} (${detail.session.status})\n`);
      if (lastAssistant?.reasoning) {
        io.stdout(`[思考]\n${lastAssistant.reasoning}\n`);
      }
      io.stdout(
        `[最终输出]\n${lastAssistant ? lastAssistant.content : '（尚无助手输出）'}\n`,
      );
      io.stdout(
        `[用量] 总=${formatMetric(detail.usage.total.totalTokens)} 输入=${formatMetric(detail.usage.total.inputTokens)} 输出=${formatMetric(detail.usage.total.outputTokens)} 缓存读=${formatMetric(detail.usage.total.cacheReadTokens)} 命中率=${formatCacheRate(detail.usage.total.cacheHitRate)} 速率=${formatRate(detail.usage.latestMainTokensPerSecond)}\n`,
      );
      const costOptions = createRuntimeUsageCostOptions(runtime);
      let totalUsd: number | null = null;
      for (const row of storage.listUsageRecords(sid)) {
        const { costUsd } = computeUsageRowCost(row, costOptions);
        if (costUsd !== null) totalUsd = (totalUsd ?? 0) + costUsd;
      }
      io.stdout(`${totalUsd === null ? t('errors.cliUsageUnpriced') : t('errors.cliUsageEstimated', { amount: totalUsd.toFixed(2) })}\n`);
      if (detail.fileChanges.length > 0) {
        io.stdout('[文件改动]\n');
        for (const fc of detail.fileChanges) {
          io.stdout(
            `  ${fc.operation} ${fc.path} (+${fc.addedLines ?? 0} -${fc.removedLines ?? 0})\n`,
          );
        }
      }
      return 0;
    }

    if (parsed.command === 'stop') {
      assertDataDirWritableForRuntime(layout.baseDataDir, 'CLI stop');
      const sid = parsed.sessionId ?? parsed.positionals[0];
      if (!sid) {
        io.stderr('stop 命令需要提供 <sessionId>\n');
        return 2;
      }
      const res = service.stop(sid);
      io.stdout(
        res.stopped
          ? `已停止会话 ${sid}（turnId=${res.activeTurnId}）\n`
          : `会话 ${sid} 当前在本进程内没有活跃运行。\n`,
      );
      return 0;
    }

    if (parsed.command === 'resume') {
      assertDataDirWritableForRuntime(layout.baseDataDir, 'CLI resume');
      const sid = parsed.sessionId ?? parsed.positionals[0];
      if (!sid) {
        io.stderr('resume 命令需要提供 <sessionId>\n');
        return 2;
      }
      const promptText = parsed.sessionId
        ? parsed.positionals.join(' ').trim()
        : parsed.positionals.slice(1).join(' ').trim();

      const existing = service.getSession(sid);
      if (!existing) {
        io.stderr(`未找到会话：${sid}\n`);
        return 1;
      }
      const resumeModeRejection = nonTtyAutoEditRejection(
        io.isTTY,
        existing.permissionMode,
        sid,
      );
      if (resumeModeRejection) {
        io.stderr(`${resumeModeRejection}\n`);
        return 2;
      }

      const adapter = createInteractiveAdapter(io, 'resume');
      const runner = new SessionRunner({
        runtime,
        env,
        interactive: io.isTTY,
        questionPolicy: 'auto-cancel',
        onEvent: adapter.onEvent,
        isInterrupted: () => interruptedBySignal,
      });
      try {
        const result = await runner.run({
          action: 'resume',
          sessionId: sid,
          prompt: promptText,
          providerId: parsed.providerId,
          modelId: parsed.modelId,
          thinkingMode: parsed.thinkingMode,
          reasoningEffort: parsed.reasoningEffort,
          onSessionReady: (sessionId) => {
            activeSessionIdForSignal = sessionId;
          },
        });
        adapter.complete(result);
        return result.interrupted ? 130 : 0;
      } finally {
        activeSessionIdForSignal = null;
      }
    }

    if (parsed.command === 'run') {
      assertDataDirWritableForRuntime(layout.baseDataDir, 'CLI run');
      const promptText = parsed.positionals.join(' ').trim();
      if (!promptText) {
        io.stderr('请提供任务输入文本，例如 m90 run "你好"\n');
        return 2;
      }

      const existing = parsed.sessionId ? service.getSession(parsed.sessionId) : null;
      if (parsed.sessionId && !existing) {
        io.stderr(`未找到会话：${parsed.sessionId}\n`);
        return 1;
      }
      if (existing) {
        const runModeRejection = nonTtyAutoEditRejection(
          io.isTTY,
          existing.permissionMode,
          existing.id,
        );
        if (runModeRejection) {
          io.stderr(`${runModeRejection}\n`);
          return 2;
        }
      }

      const adapter = createInteractiveAdapter(io, 'run');
      const runner = new SessionRunner({
        runtime,
        env,
        interactive: io.isTTY,
        questionPolicy: 'auto-cancel',
        onEvent: adapter.onEvent,
        isInterrupted: () => interruptedBySignal,
      });
      try {
        const result = await runner.run({
          action: 'send',
          prompt: promptText,
          sessionId: parsed.sessionId,
          title: parsed.title ?? promptText.slice(0, 40),
          workspaceRoot: validatedCwd,
          permissionMode: parsed.sessionId ? parsed.mode : (parsed.mode ?? 'ask'),
          providerId: parsed.providerId,
          modelId: parsed.modelId,
          thinkingMode: parsed.thinkingMode,
          reasoningEffort: parsed.reasoningEffort,
          onSessionReady: (sessionId) => {
            activeSessionIdForSignal = sessionId;
          },
        });
        adapter.complete(result);
        return result.interrupted ? 130 : 0;
      } finally {
        activeSessionIdForSignal = null;
      }
    }

    return 2;
  } catch (err) {
    if (interruptedBySignal) {
      return 130;
    }
    if (isCoreError(err)) {
      io.stderr(`${err.message}\n`);
    } else {
      io.stderr(`执行失败：${err instanceof Error ? err.message : String(err)}\n`);
    }
    return 1;
  } finally {
    if (!interactiveTui) {
      signalTarget.off('SIGINT', onSignal);
      signalTarget.off('SIGTERM', onSignal);
      signalTarget.off('SIGBREAK', onSignal);
    }
    try {
      try { await runtime.flushBeforeDispose(1500); } finally { runtime.dispose(); }
    } finally {
      try { await transport.close(); } finally { writerLease.release(); }
    }
  }
}
