import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { disposeWin32HandleWorker, resolveHandleGuardExecutable } from '../../src/core/security/index.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * 模拟 CLI `await runCli(...)` 的最坏情形：进程内只剩一次 Win32 句柄读，
 * 没有别的 ref'd 定时器、socket 或 readline。若 win32-handle-guard 在等待
 * PowerShell 响应期间不 ref 住事件循环，Node 会以 exit code 13
 * （Detected unsettled top-level await）提前排空退出。
 */
const BARE_TOP_LEVEL_AWAIT_SCRIPT = `
import { win32LockedReadFile, disposeWin32HandleWorker } from './core/security/win32-handle-guard.js';

const args = process.argv.slice(1).filter((a) => !a.startsWith('--'));
const target = args[0];
const workspaceRoot = args[1];
try {
  const res = await win32LockedReadFile({
    targetCanonical: target,
    workspaceRootReal: workspaceRoot,
    isCrossWorkspace: false,
    maxBytes: 1024,
  });
  process.stdout.write('STATUS=' + (res.ok ? 'ok' : 'not-ok') + '\\n');
  process.stdout.write('CONTENT=' + res.buffer.toString('utf8') + '\\n');
} finally {
  disposeWin32HandleWorker();
}
`;

function compileSecurityModules(outDir: string): void {
  const entry = path.join(WORKSPACE_ROOT, 'src', 'core', 'security', 'win32-handle-guard.ts');
  const tscEntry = path.join(WORKSPACE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(
    process.execPath,
    [
      tscEntry,
      entry,
      '--outDir',
      outDir,
      '--module',
      'NodeNext',
      '--target',
      'ES2022',
      '--types',
      'node',
      '--noCheck',
    ],
    { cwd: WORKSPACE_ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 },
  );
}

test.skipIf(process.platform !== 'win32')('CLI 顶层 await 场景：仅剩 win32LockedReadFile 等待时事件循环保持存活，不触发 exit code 13', () => {
  const ctx = createIsolatedTestContext('jsll-w32-keepalive-');
  try {
    const ws = ctx.workspaceDir;
    const subDir = path.join(ws, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const targetFile = path.join(subDir, 'keepalive.txt');
    const payload = 'keepalive-payload-7781';
    fs.writeFileSync(targetFile, payload, 'utf8');

    const outDir = path.join(ctx.rootDir, 'compiled-security');
    compileSecurityModules(outDir);
    const guardExe = resolveHandleGuardExecutable();
    const stagedGuardDir = path.join(outDir, 'build', 'handle-guard');
    fs.mkdirSync(stagedGuardDir, { recursive: true });
    fs.copyFileSync(guardExe, path.join(stagedGuardDir, 'jsll-handle-guard.exe'));

    const spawnRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', BARE_TOP_LEVEL_AWAIT_SCRIPT, targetFile, fs.realpathSync.native(ws)],
      {
        cwd: outDir,
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
        env: {
          PATH: process.env.PATH ?? '',
          Path: process.env.Path ?? process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
          TEMP: process.env.TEMP ?? '',
          TMP: process.env.TMP ?? '',
          PATHEXT: process.env.PATHEXT ?? '',
          WINDIR: process.env.WINDIR ?? '',
          ProgramFiles: process.env.ProgramFiles ?? '',
          'ProgramFiles(x86)': process.env['ProgramFiles(x86)'] ?? '',
          SystemDrive: process.env.SystemDrive ?? (ctx.rootDir.slice(0, 2)),
          USERPROFILE: process.env.USERPROFILE ?? '',
        },
      },
    );

    assert.equal(
      spawnRes.status,
      0,
      `裸 CLI 顶层 await 子进程必须正常退出（status=${String(spawnRes.status)}，signal=${String(spawnRes.signal)}）：${String(spawnRes.stderr ?? '')}`,
    );
    const stdout = String(spawnRes.stdout ?? '');
    assert.equal(stdout.includes('STATUS=ok'), true, `预期 STATUS=ok，实际输出：${stdout}`);
    assert.equal(stdout.includes(`CONTENT=${payload}`), true, `预期读到真实内容，实际输出：${stdout}`);
  } finally {
    /**
     * 清理抖动（budget-workspace #156 实测：全量并发跑偶发 EPERM，单跑 1/1 通过）。
     *
     * 原因不是功能缺陷：子进程退出后 Windows 句柄释放略晚于 rmSync，
     * 临时目录被占着就删不掉。重试 + 吃掉异常（临时目录在 os.tmpdir 下，系统会回收）
     * ——与 `test-helpers.cleanup()` 同款处理，别让清理抖动冒充安全缺陷。
     */
    try {
      fs.rmSync(ctx.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // 忽略清理抖动：本用例断言的是 CLI 退出码与内容，不是目录能否即时删除。
    }
  }
}, 100_000);
