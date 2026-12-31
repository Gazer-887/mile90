import { execFile } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export function readGitStatus(cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--branch'], {
      cwd, env, windowsHide: true, timeout: 3_000,
    }, (error, stdout) => {
      const [head, ...files] = stdout.trimEnd().split(/\r?\n/);
      if (error || !head?.startsWith('## ')) return resolve('');
      const branch = head.slice(3).split('...')[0]!.replace(/^(?:No commits yet on|Initial commit on) /, '');
      resolve(` (${branch}${files.length ? '*' : ''})`);
    });
  });
}

export async function completeWorkspacePath(cwd: string, prefix: string, partial: string): Promise<string[]> {
  try {
    const root = await realpath(cwd);
    const dir = await realpath(path.resolve(root, prefix || '.'));
    const relative = path.relative(root, dir);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return [];
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => (entry.isFile() || entry.isDirectory()) &&
        (partial.startsWith('.') || !entry.name.startsWith('.')) &&
        entry.name.toLowerCase().startsWith(partial.toLowerCase()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 30)
      .map((entry) => prefix + entry.name + (entry.isDirectory() ? '/' : ''));
  } catch {
    return [];
  }
}

function normalizedWinPath(value: string): string {
  return value.replaceAll('/', '\\').replace(/\\+/g, '\\').replace(/\\$/, '').toLowerCase();
}

/** Windows 系统目录与盘符根不是合格工作区；从这些位置启动必须回退。 */
export function isUnsafeTuiWorkspace(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  systemRoot = process.env.SystemRoot ?? 'C:\\Windows',
): boolean {
  if (platform !== 'win32') return false;
  const resolved = path.win32.resolve(cwd);
  const norm = normalizedWinPath(resolved);
  const root = normalizedWinPath(systemRoot);
  if (norm === root) return true;
  if (norm === `${root}\\system32` || norm === `${root}\\syswow64`) return true;
  return /^[a-z]:$/i.test(norm);
}

export interface InitialWorkspaceResolution {
  workspace: string;
  /** 非空表示发生了安全回退，值为触发回退的原始目录。 */
  fallbackFrom?: string;
}

/**
 * 决定 TUI 首次启动的工作区：
 * - 显式 `--cwd` 一律尊重用户；
 * - 默认使用进程当前目录（在项目目录里敲 m90 就是该项目）；
 * - 从 System32 / 系统目录 / 盘符根启动时安全回退到宿主默认工作区，并留下回退来源。
 */
export function resolveInitialWorkspace(input: {
  explicitCwd?: string;
  processCwd: string;
  defaultWorkspaceDir: string;
  platform?: NodeJS.Platform;
  systemRoot?: string;
}): InitialWorkspaceResolution {
  if (input.explicitCwd?.trim()) return { workspace: path.resolve(input.explicitCwd.trim()) };
  const cwd = path.resolve(input.processCwd);
  if (!isUnsafeTuiWorkspace(cwd, input.platform, input.systemRoot)) return { workspace: cwd };
  return { workspace: path.resolve(input.defaultWorkspaceDir), fallbackFrom: cwd };
}

export interface SandboxBlockedCommand {
  command: string;
  cwd: string;
}

/**
 * 从 `run_command` 工具结果消息里识别「被工作区沙箱拦截」的命令。
 * 只有明确携带 `output.sandboxBlocked === true` 的结果才允许直跑重试。
 */
export function parseSandboxBlockedToolMessage(content: string): SandboxBlockedCommand | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as { input?: unknown; output?: unknown };
  const output = record.output;
  if (!output || typeof output !== 'object' || Array.isArray(output)) return undefined;
  if ((output as { sandboxBlocked?: unknown }).sandboxBlocked !== true) return undefined;
  const input = record.input && typeof record.input === 'object' && !Array.isArray(record.input)
    ? record.input as Record<string, unknown>
    : {};
  const rawCommand = typeof input.command === 'string' ? input.command.trim() : '';
  if (!rawCommand) return undefined;
  const args = Array.isArray(input.args) ? input.args.map(String).join(' ') : '';
  const inputCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  const effectiveCwd = (output as { effectiveCwd?: unknown }).effectiveCwd;
  return {
    command: [rawCommand, args].filter(Boolean).join(' '),
    cwd: inputCwd || (typeof effectiveCwd === 'string' ? effectiveCwd.trim() : ''),
  };
}