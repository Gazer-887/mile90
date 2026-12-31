import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
import {
  configureWin32HandleGuardExecutableForTest,
  win32LockedReadFile,
  disposeWin32HandleWorker,
} from './core/security/win32-handle-guard.js';

const args = process.argv.slice(1).filter((a) => !a.startsWith('--'));
const target = args[0];
const workspaceRoot = args[1];
const guardExe = args[2];
configureWin32HandleGuardExecutableForTest(guardExe);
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
  configureWin32HandleGuardExecutableForTest(null);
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

    // 额外防回退核验（成对断言 + 前提校准）：
    // 构造 modulePath 匹配受信任布局（out/core/security）、package.json 归属正确、meta 与 exe 自洽的目录，
    // 仅差 handle-guard.cs 源码时必须拒绝；补齐同哈希源码后必须放行同一 exe；再次移除源码须再次拒绝。
    // 同时保证 cwd 设为该目录，证明 cwd 下的现成 exe 不会单独构成信任来源。
    const decoyRoot = path.join(ctx.rootDir, 'decoy-dev-root');
    const decoyCsPath = path.join(decoyRoot, 'resources', 'handle-guard', 'handle-guard.cs');
    const decoyExeDir = path.join(decoyRoot, 'build', 'handle-guard');
    const decoyExePath = path.join(decoyExeDir, 'jsll-handle-guard.exe');
    const decoyMetaPath = path.join(decoyExeDir, 'jsll-handle-guard.meta.json');
    const decoySentinel = path.join(decoyRoot, 'build-script-ran.flag');
    const decoyModulePath = path.join(decoyRoot, 'out', 'core', 'security', 'win32-handle-guard.js');
    fs.mkdirSync(path.dirname(decoyCsPath), { recursive: true });
    fs.mkdirSync(decoyExeDir, { recursive: true });
    fs.mkdirSync(path.dirname(decoyModulePath), { recursive: true });
    fs.mkdirSync(path.join(decoyRoot, 'scripts', 'build'), { recursive: true });
    fs.writeFileSync(decoyModulePath, '// module anchor stub\n', 'utf8');
    fs.writeFileSync(path.join(decoyRoot, 'package.json'), JSON.stringify({ name: 'jiushililu' }), 'utf8');
    fs.writeFileSync(
      path.join(decoyRoot, 'scripts', 'build', 'build-handle-guard.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(decoySentinel)}, 'ran');\n`,
      'utf8',
    );
    fs.copyFileSync(guardExe, decoyExePath);
    const exeSha = crypto.createHash('sha256').update(fs.readFileSync(decoyExePath)).digest('hex');
    fs.writeFileSync(
      decoyMetaPath,
      JSON.stringify({ sourceSha256: '0'.repeat(64), exeSha256: exeSha }),
      'utf8',
    );

    const moduleUrl = pathToFileURL(path.join(outDir, 'core', 'security', 'win32-handle-guard.js')).href;
    const probeScript = `
import { resolveHandleGuardExecutableWithContextForTest } from ${JSON.stringify(moduleUrl)};
try {
  const resolved = resolveHandleGuardExecutableWithContextForTest({
    platform: 'win32',
    resourcesPath: null,
    execPath: process.execPath,
    modulePath: process.argv[1],
    allowBuild: false,
  });
  process.stdout.write('RESOLVED=' + resolved + '\\n');
} catch (err) {
  process.stdout.write('ERR_CODE=' + (err && err.code) + '\\n');
  process.exit(2);
}
`;
    const runProbe = () =>
      spawnSync(process.execPath, ['--input-type=module', '-e', probeScript, decoyModulePath], {
        cwd: decoyRoot,
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
      });

    const rejectedWithoutSource = runProbe();
    assert.equal(
      rejectedWithoutSource.status,
      2,
      `缺源码时须以拒绝退出，实际 status=${String(rejectedWithoutSource.status)} stdout=${String(rejectedWithoutSource.stdout)} stderr=${String(rejectedWithoutSource.stderr)}`,
    );
    assert.ok(
      String(rejectedWithoutSource.stdout).includes('ERR_CODE=UNSUPPORTED'),
      `缺源码拒绝原因必须为 UNSUPPORTED 而非环境/导入故障：${String(rejectedWithoutSource.stdout)}`,
    );
    assert.equal(fs.existsSync(decoySentinel), false, '缺源码拒绝时不得执行该目录的构建脚本');

    // 正反对照：写入真实源码并刷新 meta 后，同一目录同一 exe 必须放行
    const csContent = '// paired source for handle-guard.cs\n';
    fs.writeFileSync(decoyCsPath, csContent, 'utf8');
    const csSha = crypto.createHash('sha256').update(Buffer.from(csContent, 'utf8')).digest('hex');
    fs.writeFileSync(
      decoyMetaPath,
      JSON.stringify({ sourceSha256: csSha, exeSha256: exeSha }),
      'utf8',
    );
    const acceptedWithSource = runProbe();
    assert.equal(
      acceptedWithSource.status,
      0,
      `补齐源码与一致哈希后必须放行，实际 stdout=${String(acceptedWithSource.stdout)} stderr=${String(acceptedWithSource.stderr)}`,
    );
    assert.ok(
      String(acceptedWithSource.stdout).includes(decoyExePath),
      `放行路径必须指向该工程 build 产物：${String(acceptedWithSource.stdout)}`,
    );

    // 有源码但 meta.exeSha256 失配 -> 拒绝（单独隔离 isBuiltHandleGuardFresh 哈希闸，供反对易变异证伪）
    fs.writeFileSync(
      decoyMetaPath,
      JSON.stringify({ sourceSha256: csSha, exeSha256: 'f'.repeat(64) }),
      'utf8',
    );
    const rejectedHashMismatch = runProbe();
    assert.equal(
      rejectedHashMismatch.status,
      2,
      `meta.exeSha256 失配时须拒绝现成 exe，实际 status=${String(rejectedHashMismatch.status)}`,
    );
    assert.ok(String(rejectedHashMismatch.stdout).includes('ERR_CODE=UNSUPPORTED'));

    // 再次移除源码（同时恢复匹配 meta） -> 拒绝复现，证明源码与哈希两道闸各自独立生效
    fs.writeFileSync(
      decoyMetaPath,
      JSON.stringify({ sourceSha256: csSha, exeSha256: exeSha }),
      'utf8',
    );
    fs.rmSync(decoyCsPath, { force: true });
    const rejectedAgain = runProbe();
    assert.equal(rejectedAgain.status, 2);
    assert.ok(String(rejectedAgain.stdout).includes('ERR_CODE=UNSUPPORTED'));
    assert.equal(fs.existsSync(decoySentinel), false);

    const spawnRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', BARE_TOP_LEVEL_AWAIT_SCRIPT, targetFile, fs.realpathSync.native(ws), guardExe],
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
