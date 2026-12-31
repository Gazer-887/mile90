// Windows 原生沙箱后端：run_command 的写隔离与 Job Object 进程树兜底。
//
// 分工（勿混淆）：
// - WindowsNativeSandboxBackend（--mode sandbox）：受限令牌 + WRITE_RESTRICTED，
//   仅允许写 workspaceRoot 与本次会话专属 scratch 目录；TEMP/APPDATA 等重定向到 scratch。
// - DirectJobSandboxBackend（--mode direct-job）：不做写限制，但仍经 helper 的 Job Object
//   兜住整棵进程树（一次性 bypass 场景仍保留进程清理能力）。
// - 非 Windows / helper 不可用时返回 null，调用方保持原有 spawn 路径（优雅透传）。
//
// 环境变量重定向必须发生在 detectDevelopmentEnvironment 之后：
// readSettings() 先用真实环境探测 Conda/NVM/Pyenv，随后 prepareSpawn 才把
// TEMP/APPDATA/LOCALAPPDATA 换成 scratch 目录，避免探测阶段被沙箱目录遮蔽。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t } from '../../shared/i18n/index.js';

export type SandboxMode = 'workspace' | 'direct';
/** 预留 container 以承接 1.x 容器化后端，不改调用方契约。 */
export type SandboxBackendKind = 'windows-native' | 'direct-job' | 'container';

export interface SandboxSettings {
  /** 缺省启用（Windows 且 helper 可用时）。 */
  enabled?: boolean;
  /** 显式指定 helper 路径（测试/自定义分发用）。 */
  helperPath?: string;
  /** scratch 根目录；缺省 os.tmpdir()。 */
  scratchBaseDir?: string;
}

export interface SandboxSpawnInput {
  executable: string;
  args: readonly string[];
  /**
   * 逐字 Win32 命令行（包含可执行文件本身）。cmd.exe /d /s /c 这类需要原样传递的
   * 调用必须显式提供；其余 shell 由 buildWindowsCommandLine 按 MSVCRT 规则拼装。
   */
  rawCommandLine?: string;
  cwd: string;
  env: Record<string, string>;
  windowsVerbatimArguments?: boolean;
}

export interface SandboxSpawnPlan {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  windowsVerbatimArguments: boolean;
  sandboxed: boolean;
  mode: SandboxMode;
  scratchDir: string | null;
}

export interface SandboxBackend {
  readonly kind: SandboxBackendKind;
  prepareSpawn(input: SandboxSpawnInput): SandboxSpawnPlan;
  detectSandboxBlocked(exitCode: number | null, stderr: string): boolean;
}

export interface SandboxSessionContext {
  backend: SandboxBackend;
  mode: SandboxMode;
  workspaceRoot: string;
  scratchDir: string | null;
}

const SANDBOX_BLOCKED_PATTERN =
  /access is denied|access denied|access to the path|拒绝访问|eacces|eperm|unauthorizedaccessexception|permission denied/i;

const SCRATCH_SUBDIRS = ['temp', 'appdata', 'localappdata', 'npm-cache', 'cmd'] as const;

function base64Utf8(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

/** MSVCRT/CreateProcess 参数引号规则：仅反斜杠紧邻引号时倍增，结尾反斜杠也倍增。 */
export function quoteWindowsArgument(value: string): string {
  if (value.length === 0) return '""';
  if (!/[ \t"]/.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      result += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
      continue;
    }
    if (backslashes > 0) {
      result += '\\'.repeat(backslashes);
      backslashes = 0;
    }
    result += ch;
  }
  if (backslashes > 0) result += '\\'.repeat(backslashes * 2);
  return `${result}"`;
}

export function buildWindowsCommandLine(executable: string, args: readonly string[]): string {
  return [executable, ...args].map(quoteWindowsArgument).join(' ');
}

export function classifyWindowsBashLauncher(executable: string): 'wsl' | 'msys' | null {
  const name = path.win32.basename(executable).toLowerCase();
  if (name === 'wsl.exe') return 'wsl';
  if (name !== 'bash.exe') return null;
  const parent = path.win32.basename(path.win32.dirname(executable));
  return /^(system32|syswow64|sysnative)$/i.test(parent) ? 'wsl' : 'msys';
}

/** workspace 专属确定性 scratch 目录：同一工作区复用，切换工作区自然隔离。 */
export function sandboxScratchDirForWorkspace(
  workspaceRoot: string,
  settings?: SandboxSettings,
): string {
  const base = settings?.scratchBaseDir ?? os.tmpdir();
  const normalized = path.resolve(workspaceRoot).toLowerCase();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return path.join(base, `jsll-sandbox-${hash}`);
}

function ensureScratchDirs(workspaceRoot: string, settings?: SandboxSettings): string {
  const scratchDir = sandboxScratchDirForWorkspace(workspaceRoot, settings);
  fs.mkdirSync(scratchDir, { recursive: true });
  for (const name of SCRATCH_SUBDIRS) {
    fs.mkdirSync(path.join(scratchDir, name), { recursive: true });
  }
  return scratchDir;
}

function findRepoRoot(): string | null {
  const seeds: string[] = [];
  try {
    seeds.push(process.cwd());
  } catch {
    // cwd 不可读时继续用模块路径探测。
  }
  try {
    seeds.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // 某些打包上下文没有可用的 import.meta.url。
  }
  for (const seed of seeds) {
    let dir = seed;
    for (let depth = 0; depth < 10; depth += 1) {
      if (
        fs.existsSync(path.join(dir, 'package.json')) &&
        fs.existsSync(path.join(dir, 'scripts', 'build', 'build-sandbox-helper.mjs'))
      ) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

let lazyBuildAttempted = false;

function tryBuildSandboxHelper(repoRoot: string): void {
  if (lazyBuildAttempted) return;
  lazyBuildAttempted = true;
  const script = path.join(repoRoot, 'scripts', 'build', 'build-sandbox-helper.mjs');
  try {
    spawnSync(process.execPath, [script, '--quiet'], {
      cwd: repoRoot,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 120_000,
    });
  } catch {
    // 编译失败按「helper 不可用」处理，由调用方透传；不阻断整个命令链路。
  }
}

/** 打包产物优先，其次仓库构建目录；开发/测试环境允许懒编译一次。 */
export function resolveSandboxHelperPath(settings?: SandboxSettings): string | null {
  if (process.platform !== 'win32') return null;
  const explicit = settings?.helperPath;
  if (explicit && fs.existsSync(explicit)) return explicit;

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packaged = path.join(resourcesPath, 'sandbox', 'jsll-sandbox-exec.exe');
    if (fs.existsSync(packaged)) return packaged;
  }

  const repoRoot = findRepoRoot();
  if (!repoRoot) return null;
  const built = path.join(repoRoot, 'build', 'sandbox', 'jsll-sandbox-exec.exe');
  if (fs.existsSync(built)) return built;
  tryBuildSandboxHelper(repoRoot);
  return fs.existsSync(built) ? built : null;
}

class WindowsNativeSandboxBackend implements SandboxBackend {
  readonly kind = 'windows-native' as const;
  private readonly scratchDir: string;
  private readonly workspaceRoot: string;
  private readonly tempDir: string;
  private readonly appDataDir: string;
  private readonly localAppDataDir: string;
  private readonly npmCacheDir: string;
  private readonly allowWriteDirs: string[];

  constructor(
    private readonly helperPath: string,
    workspaceRoot: string,
    scratchDir: string,
  ) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.scratchDir = path.resolve(scratchDir);
    this.tempDir = path.join(this.scratchDir, 'temp');
    this.appDataDir = path.join(this.scratchDir, 'appdata');
    this.localAppDataDir = path.join(this.scratchDir, 'localappdata');
    this.npmCacheDir = path.join(this.scratchDir, 'npm-cache');
    this.allowWriteDirs = [
      this.workspaceRoot,
      this.scratchDir,
      this.tempDir,
      this.appDataDir,
      this.localAppDataDir,
      this.npmCacheDir,
      path.join(this.scratchDir, 'cmd'),
    ];
  }

  prepareSpawn(input: SandboxSpawnInput): SandboxSpawnPlan {
    const bash = classifyWindowsBashLauncher(input.executable);
    if (bash === 'wsl') throw new Error(t('chat.sandbox.wslUnavailable'));
    const commandLine = input.rawCommandLine ?? buildWindowsCommandLine(input.executable, input.args);
    // MSYS2 信号管道的 DACL 与 WRITE_RESTRICTED 不兼容，保留 Job Object 和临时目录重定向。
    const isMsysBash = bash === 'msys';
    const args = isMsysBash ? ['--mode', 'direct-job'] : ['--mode', 'sandbox'];
    if (!isMsysBash) {
      for (const dir of this.allowWriteDirs) {
        args.push('--allow-write-b64', base64Utf8(dir));
      }
    }
    args.push('--cwd-b64', base64Utf8(input.cwd));
    args.push('--exe-b64', base64Utf8(input.executable));
    args.push('--cmdline-b64', base64Utf8(commandLine));
    // detectDevelopmentEnvironment 已在 readSettings() 阶段用真实环境完成探测；
    // 这里才重定向临时目录与用户数据目录，保证探测结果不被 scratch 遮蔽。
    const env: Record<string, string> = {
      ...input.env,
      TEMP: this.tempDir,
      TMP: this.tempDir,
      TMPDIR: this.tempDir,
      APPDATA: this.appDataDir,
      LOCALAPPDATA: this.localAppDataDir,
      npm_config_cache: this.npmCacheDir,
    };
    return {
      command: this.helperPath,
      args,
      env,
      cwd: input.cwd,
      windowsVerbatimArguments: true,
      sandboxed: !isMsysBash,
      mode: isMsysBash ? 'direct' : 'workspace',
      scratchDir: this.scratchDir,
    };
  }

  detectSandboxBlocked(exitCode: number | null, stderr: string): boolean {
    if (exitCode === null) return false;
    if (exitCode === 0) {
      return /(?:^|\r?\n)\s*(?:Access is denied\.?|拒绝访问。?)/im.test(stderr);
    }
    return exitCode === 5 || SANDBOX_BLOCKED_PATTERN.test(stderr);
  }
}

class DirectJobSandboxBackend implements SandboxBackend {
  readonly kind = 'direct-job' as const;

  constructor(private readonly helperPath: string) {}

  prepareSpawn(input: SandboxSpawnInput): SandboxSpawnPlan {
    const commandLine = input.rawCommandLine ?? buildWindowsCommandLine(input.executable, input.args);
    const args = [
      '--mode', 'direct-job',
      '--cwd-b64', base64Utf8(input.cwd),
      '--exe-b64', base64Utf8(input.executable),
      '--cmdline-b64', base64Utf8(commandLine),
    ];
    return {
      command: this.helperPath,
      args,
      env: input.env,
      cwd: input.cwd,
      windowsVerbatimArguments: true,
      sandboxed: false,
      mode: 'direct',
      scratchDir: null,
    };
  }

  detectSandboxBlocked(): boolean {
    return false;
  }
}

/**
 * 解析本次命令使用的沙箱上下文。
 * 返回 null 表示保持原有非沙箱 spawn 路径（非 Windows、helper 缺失或显式关闭）。
 */
export function resolveCommandSandbox(options: {
  settings?: SandboxSettings;
  workspaceRoot: string | null;
  bypassSandboxOnce?: boolean;
}): SandboxSessionContext | null {
  if (!options.workspaceRoot) return null;
  if (options.settings?.enabled === false || process.platform !== 'win32') return null;
  const helperPath = resolveSandboxHelperPath(options.settings);
  if (!helperPath) return null;
  const mode: SandboxMode = options.bypassSandboxOnce === true ? 'direct' : 'workspace';
  if (mode === 'direct') {
    return {
      backend: new DirectJobSandboxBackend(helperPath),
      mode,
      workspaceRoot: path.resolve(options.workspaceRoot),
      scratchDir: null,
    };
  }
  const scratchDir = ensureScratchDirs(options.workspaceRoot, options.settings);
  return {
    backend: new WindowsNativeSandboxBackend(helperPath, options.workspaceRoot, scratchDir),
    mode,
    workspaceRoot: path.resolve(options.workspaceRoot),
    scratchDir,
  };
}

export const __testing = {
  WindowsNativeSandboxBackend,
  DirectJobSandboxBackend,
  SANDBOX_BLOCKED_PATTERN,
  ensureScratchDirs,
};