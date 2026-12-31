import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandShell } from '../../shared/contracts.js';
import type {
  SandboxMode,
  SandboxSessionContext,
  SandboxSettings,
} from '../security/sandbox-backend.js';
import { CoreError, validationError } from '../errors.js';

export interface CommandRunnerOptions {
  readSettings(): { persistent: boolean; commandSandboxMode?: SandboxMode; env: Record<string, string> };
  killProcessTree(pid: number): boolean;
  /** 工作区写沙箱配置；缺省时按平台自动探测（非 Windows 透传）。 */
  sandbox?: SandboxSettings;
}

export interface ShellLaunch {
  executable: string;
  args: string[];
}

export interface ShellOutput {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** 本次命令是否经 Windows 写沙箱启动。 */
  sandboxed?: boolean;
  /** 生效的沙箱模式；未启用沙箱时为 null。 */
  sandboxMode?: SandboxMode | null;
  /** 是否命中沙箱写拒绝特征（仅 sandboxed 时有意义）。 */
  sandboxBlocked?: boolean;
}

export function commandAborted(): CoreError {
  return new CoreError('ABORTED', '命令执行已中止', { recoverable: true });
}

const quoteBash = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
export const quotePowerShell = (text: string) => `'${text.replace(/'/g, "''")}'`;

export function sameShellPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') {
    const normalizedLeft = path.win32.resolve(left).replace(/[\\/]+$/, '').toLowerCase();
    const normalizedRight = path.win32.resolve(right).replace(/[\\/]+$/, '').toLowerCase();
    return normalizedLeft === normalizedRight;
  }
  return path.posix.relative(path.posix.resolve(left), path.posix.resolve(right)) === '';
}
const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const psDecode = (base64: string) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64}'))`;
const bufferSize = 64 * 1024;

const POWERSHELL_LOOP = [
  '[Console]::InputEncoding = [Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$OutputEncoding = [Text.Encoding]::UTF8',
  'while ($null -ne ($__jsllLine = [Console]::ReadLine())) {',
  '  . ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__jsllLine))))',
  '}',
].join('\n');

class RunningShell {
  readonly child: ChildProcessWithoutNullStreams;
  cwd: string | null;
  private readonly scratch: string | null;
  private readonly commandFile: string | null;
  private readonly prompt = `JSLL_PROMPT_${randomUUID().replaceAll('-', '')}`;
  private cmdStarted = false;
  private stopped = false;
  private readonly sandboxed: boolean;
  private readonly sandboxMode: SandboxMode | null;
  private readonly sandbox: SandboxSessionContext | undefined;

  constructor(
    launch: ShellLaunch,
    private readonly shell: CommandShell,
    cwd: string,
    env: Record<string, string>,
    private readonly killTree: (pid: number) => boolean,
    sandbox?: SandboxSessionContext,
  ) {
    this.cwd = cwd;
    const scratchDir = sandbox?.scratchDir ?? null;
    this.scratch = shell === 'cmd' && !scratchDir ? fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-shell-')) : null;
    this.commandFile = shell === 'cmd'
      ? scratchDir
        ? path.join(scratchDir, 'cmd', `step-${randomUUID().replaceAll('-', '')}.cmd`)
        : path.join(this.scratch!, 'step.cmd')
      : null;
    if (shell === 'cmd' && scratchDir) {
      fs.mkdirSync(path.join(scratchDir, 'cmd'), { recursive: true });
    }
    const argv = shell === 'powershell'
      ? ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(POWERSHELL_LOOP, 'utf16le').toString('base64')]
      : launch.args;
    const baseEnv = this.commandFile ? { ...env, JSLL_COMMAND_FILE: this.commandFile } : env;
    const plan = sandbox
      ? sandbox.backend.prepareSpawn({ executable: launch.executable, args: argv, cwd, env: baseEnv })
      : null;
    this.sandbox = sandbox;
    this.sandboxed = plan?.sandboxed ?? false;
    this.sandboxMode = plan?.mode ?? null;
    this.child = spawn(plan?.command ?? launch.executable, plan?.args ?? argv, {
      cwd: plan?.cwd ?? cwd, env: plan?.env ?? baseEnv,
      detached: process.platform !== 'win32', windowsHide: true,
      windowsVerbatimArguments: plan?.windowsVerbatimArguments ?? false,
      stdio: 'pipe',
    });
    this.child.stdout.setEncoding('utf8').resume();
    this.child.stderr.setEncoding('utf8').resume();
    this.child.stdin.on('error', () => {}); // 进程退出和断管由命令的 close/error 统一结算。
    this.child.once('close', () => {
      this.stopped = true;
      try {
        if (this.scratch) {
          fs.rmSync(this.scratch, { recursive: true, force: true });
        } else if (this.commandFile) {
          fs.rmSync(this.commandFile, { force: true });
        }
      } catch { /* 临时批处理文件已关闭，交由系统临时目录清理。 */ }
    });
  }

  get alive() { return !this.stopped && this.child.exitCode === null && this.child.signalCode === null; }

  stop(): void {
    if (!this.alive) return;
    this.stopped = true;
    if (!this.child.pid || !this.killTree(this.child.pid)) this.child.kill('SIGKILL');
  }

  private frame(command: string, token: string, scriptFile: boolean): string {
    if (this.shell === 'cmd') {
      let body = command;
      // cmd 的管道输入会破坏多字节字符。脚本由同一个 cmd 调用，仍保留 cd/set 状态。
      if (scriptFile || /\P{ASCII}/u.test(command)) {
        fs.writeFileSync(this.commandFile!, `@${command.replace(/\r?\n/g, '\r\n')}\r\n`, 'utf8');
        body = '@call "%JSLL_COMMAND_FILE%" <nul';
      }
      const init = this.cmdStarted ? [] : ['@chcp 65001>nul', `@prompt ${this.prompt}`];
      return [...init, body, `@echo ${token}%errorlevel%`, '@cd', `@echo ${token}`, `@echo ${token}>&2`, ''].join('\r\n');
    }
    if (this.shell === 'powershell') {
      return encode([
        '$global:LASTEXITCODE = $null',
        '$Error.Clear()',
        '$__jsllCode = 0',
        `try { . ([ScriptBlock]::Create(${psDecode(encode(command))})); $__jsllOk = $?; if ($null -ne $LASTEXITCODE) { $__jsllCode = $LASTEXITCODE } elseif (!$__jsllOk -or $Error.Count -gt 0) { $__jsllCode = 1; if ($Error.Count -gt 0) { [Console]::Error.WriteLine($Error[0].Exception.Message) } } }`,
        'catch { [Console]::Error.WriteLine($_.Exception.Message); $__jsllCode = 1 }',
        `$__jsllCwd = if ($PWD.Provider.Name -eq 'FileSystem') { $PWD.ProviderPath } else { '' }`,
        `[Console]::WriteLine("\`n${token}$__jsllCode\`n$__jsllCwd\`n${token}")`,
        `[Console]::Error.WriteLine("\`n${token}")`,
      ].join('\n')) + '\n';
    }
    const pwd = process.platform === 'win32' ? 'pwd -W' : 'pwd -P';
    return `builtin eval ${quoteBash(command)} </dev/null\nbuiltin printf '\\n${token}%s\\n%s\\n${token}\\n' "$?" "$(builtin ${pwd})"\nbuiltin printf '\\n${token}\\n' >&2\n`;
  }

  async run(command: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<ShellOutput> {
    if (!this.cwd || !sameShellPath(cwd, this.cwd)) {
      const change = this.shell === 'cmd' ? `cd /d "${cwd.replaceAll('%', '%%')}"`
        : this.shell === 'powershell' ? `Set-Location -LiteralPath ${quotePowerShell(cwd)} -ErrorAction Stop`
          : `builtin cd -- ${quoteBash(cwd)}`;
      const location = await this.execute(change, timeoutMs, signal, true);
      if (location.exitCode !== 0 || !this.cwd || !sameShellPath(this.cwd, cwd)) {
        throw validationError('无法进入已批准的命令工作目录');
      }
    }
    return this.execute(command, timeoutMs, signal);
  }

  private execute(command: string, timeoutMs: number, signal: AbortSignal, scriptFile = false): Promise<ShellOutput> {
    if (signal.aborted) return Promise.reject(commandAborted());
    const token = `JSLL_DONE_${randomUUID().replaceAll('-', '')}_`;
    const body = this.frame(command, token, scriptFile);
    const child = this.child;
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let done = false;
      const cap = (str: string) => {
        if (str.length > bufferSize) truncated = true;
        return str.slice(-bufferSize);
      };
      const finish = (exitCode: number | null, timedOut = false, error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        child.stdout.off('data', readOut);
        child.stderr.off('data', readErr);
        child.off('error', failed);
        child.off('close', closed);
        if (error) reject(error);
        else resolve({
          exitCode,
          timedOut,
          stdout,
          stderr,
          truncated,
          sandboxed: this.sandboxed,
          sandboxMode: this.sandboxMode,
          sandboxBlocked: this.sandboxed && this.sandbox
            ? this.sandbox.backend.detectSandboxBlocked(exitCode, stderr)
            : false,
        });
      };
      const abort = () => { this.stop(); finish(null, false, commandAborted()); };
      const failed = (error: Error) => { this.stop(); finish(null, false, error); };
      const closed = (code: number | null) => finish(code);
      const timer = setTimeout(() => { this.stop(); finish(null, true); }, timeoutMs);
      const check = () => {
        const start = stdout.indexOf(token);
        if (start < 0) return;
        const end = stdout.indexOf(token, start + token.length);
        const errEnd = stderr.indexOf(token);
        if (end < 0 || errEnd < 0) return;
        const payload = stdout.slice(start + token.length, end);
        const newline = payload.indexOf('\n');
        const code = payload.slice(0, newline).trimEnd();
        const cwd = payload.slice(newline + 1).replace(/\r?\n$/, '');
        this.cwd = newline >= 0 && path.isAbsolute(cwd) ? path.normalize(cwd) : null;
        stdout = stdout.slice(0, start).replace(/\r?\n$/, '');
        stderr = stderr.slice(0, errEnd).replace(/\r?\n$/, '');
        finish(/^-?\d+$/.test(code) ? Number(code) : null);
      };
      const readOut = (value: string) => {
        stdout = cap(stdout + value);
        if (this.shell === 'cmd') {
          if (!this.cmdStarted) {
            const ready = stdout.indexOf(this.prompt);
            if (ready < 0) return;
            this.cmdStarted = true;
            stdout = stdout.slice(ready + this.prompt.length);
          }
          stdout = stdout.replaceAll(`\r\n${this.prompt}`, '').replaceAll(this.prompt, '');
        }
        check();
      };
      const readErr = (value: string) => { stderr = cap(stderr + value); check(); };
      child.on('error', failed);
      child.on('close', closed);
      child.stdout.on('data', readOut);
      child.stderr.on('data', readErr);
      signal.addEventListener('abort', abort, { once: true });
      child.stdin.write(body);
    });
  }
}

export interface ShellSession {
  readonly cwd: string | null;
  run(launch: ShellLaunch, command: string, cwd: string, timeoutMs: number): Promise<ShellOutput>;
}

interface SessionSlot {
  queue: Promise<unknown>;
  controller: AbortController;
  pending: number;
  idle?: NodeJS.Timeout;
  fingerprint?: string;
  shell?: RunningShell;
}

/** 排队范围包括工作目录校验和审批，不能在上条命令 cd 前预先批准下条命令。 */
export class PersistentShellPool {
  private readonly sessions = new Map<string, SessionSlot>();
  constructor(private readonly killTree: (pid: number) => boolean, private readonly idleMs = 15 * 60_000) {}

  async use<T>(
    id: string, shell: CommandShell, env: Record<string, string>, parent: AbortSignal | undefined,
    run: (session: ShellSession, signal: AbortSignal) => Promise<T>,
    sandbox?: SandboxSessionContext | null,
  ): Promise<T> {
    const slot: SessionSlot = this.sessions.get(id) ?? { queue: Promise.resolve(), controller: new AbortController(), pending: 0 };
    this.sessions.set(id, slot);
    clearTimeout(slot.idle);
    slot.pending += 1;
    const signal = parent ? AbortSignal.any([parent, slot.controller.signal]) : slot.controller.signal;
    const result = slot.queue.then(async () => {
      if (signal.aborted) throw commandAborted();
      // 模式、工作区或 scratch 目录变化都必须换壳；否则旧 shell 会以错误的写权限继续服务。
      const fingerprint = JSON.stringify([
        shell, env,
        sandbox?.mode ?? null, sandbox?.workspaceRoot ?? null, sandbox?.scratchDir ?? null,
      ]);
      if (slot.fingerprint !== fingerprint || !slot.shell?.alive || !slot.shell.cwd) {
        slot.shell?.stop();
        slot.shell = undefined;
        slot.fingerprint = fingerprint;
      }
      return run({
        cwd: slot.shell?.cwd ?? null,
        run: async (launch, command, cwd, timeout) => {
          if (signal.aborted) throw commandAborted();
          slot.shell ??= new RunningShell(launch, shell, cwd, env, this.killTree, sandbox ?? undefined);
          return slot.shell.run(command, cwd, timeout, signal);
        },
      }, signal);
    });
    slot.queue = result.catch(() => undefined);
    try {
      return await result;
    } finally {
      if (--slot.pending === 0 && this.sessions.get(id) === slot) {
        slot.idle = setTimeout(() => this.stop(id), this.idleMs);
        slot.idle.unref();
      }
    }
  }

  stop(id: string): void {
    const slot = this.sessions.get(id);
    if (!slot) return;
    this.sessions.delete(id);
    clearTimeout(slot.idle);
    slot.controller.abort();
    slot.shell?.stop();
  }

  dispose(): void { for (const id of this.sessions.keys()) this.stop(id); }
}
