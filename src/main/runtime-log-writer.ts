import { spawn } from 'node:child_process';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  acquireRuntimeWriterLease,
  hasMigrationQuarantinePathSegment,
  type HostDataLayout,
} from '../host/data-dir.js';
import { killProcessTree } from '../host/process-tree.js';

export interface GuardedLogCommand {
  executable: string;
  args: string[];
  input: string;
  timeoutMs: number;
}

export interface RuntimeLogWork {
  kind: 'runtime-log-write';
  layout: HostDataLayout;
  command: GuardedLogCommand;
}

export function readGuardedLogPath(stdout: string): string | null {
  try {
    const result = JSON.parse(stdout.trim()) as { ok?: boolean; logPath?: unknown };
    if (result?.ok !== true || typeof result.logPath !== 'string' || !result.logPath ||
        hasMigrationQuarantinePathSegment(result.logPath)) {
      return null;
    }
    return result.logPath;
  } catch {
    return null;
  }
}

function runGuardedLogCommand(command: GuardedLogCommand): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(command.executable, command.args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let failed = false;
    const markFailed = () => { failed = true; };
    const timer = setTimeout(() => {
      failed = true;
      // 先回收编译辅助进程，再等 close。此时写租约仍有效。
      if (child.exitCode === null && child.signalCode === null && child.pid) killProcessTree(child.pid);
    }, command.timeoutMs).unref();
    child.once('error', markFailed);
    child.stdin.on('error', markFailed);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (failed) return;
      if (stdout.length + chunk.length > 64 * 1024) markFailed();
      else stdout += chunk;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(failed || code !== 0 ? null : readGuardedLogPath(stdout));
    });
    child.stdin.end(command.input);
  });
}

export async function runRuntimeLogWrite({ layout, command }: RuntimeLogWork): Promise<string | null> {
  if (layout.isTestMode) return null;
  try {
    // 发布与释放租约由同一线程负责，覆盖写入子进程的完整生命周期。
    const lease = acquireRuntimeWriterLease(layout.baseDataDir, '写入运行诊断', layout.source === 'local-config' ? {
      localConfigCheck: {
        localConfigPath: layout.localConfigPath,
        expectedLocalConfigIdentity: layout.localConfigIdentity ?? layout.observedDataDirIdentity,
        requireLocalConfigMatch: true,
      },
    } : undefined);
    try {
      return await runGuardedLogCommand(command);
    } finally {
      lease.release();
    }
  } catch {
    return null;
  }
}

if (!isMainThread && parentPort && workerData?.kind === 'runtime-log-write') {
  const port = parentPort;
  void runRuntimeLogWrite(workerData as RuntimeLogWork).then((result) => port.postMessage(result));
}
