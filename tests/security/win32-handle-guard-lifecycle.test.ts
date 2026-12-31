import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import {
  createWin32WorkerClientForTest,
  disposeWin32HandleWorker,
  getWin32HandleWorkerDiagnostics,
  resolveHandleGuardExecutable,
  win32LockedCreateNewFile,
  win32LockedHashFile,
  win32LockedReadFile,
  win32LockedWriteExistingFile,
} from '../../src/core/security/index.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { FileChange, WorkbenchFileContent } from '../../src/shared/contracts.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function captureUncaughtErrors(): { errors: Error[]; restore: () => void } {
  const errors: Error[] = [];
  const onUncaught = (err: Error): void => {
    errors.push(err);
  };
  process.on('uncaughtException', onUncaught);
  return {
    errors,
    restore: () => {
      process.off('uncaughtException', onUncaught);
    },
  };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test.skipIf(process.platform !== 'win32')(
  '原生 jsll-handle-guard.exe 冷启动、读写哈希、前缀截断 hashScope 与零 EPIPE 优雅退出',
  async () => {
    const uncaught = captureUncaughtErrors();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-native-life-'));
    try {
      const exePath = resolveHandleGuardExecutable();
      assert.ok(fs.existsSync(exePath), '原生 jsll-handle-guard.exe 必须存在');
      assert.equal(path.basename(exePath).toLowerCase(), 'jsll-handle-guard.exe');

      disposeWin32HandleWorker();
      const wsReal = fs.realpathSync.native(root);
      const target = path.join(wsReal, 'sample.txt');
      const initial = '第一行内容\n第二行内容-0123456789abcdef\n';
      const updated = '更新后的完整正文\n';

      const created = await win32LockedCreateNewFile({
        targetCanonical: target,
        workspaceRootReal: wsReal,
        isCrossWorkspace: false,
        allowCreateDirs: false,
        content: Buffer.from(initial, 'utf8'),
      });
      assert.equal(created.ok, true);
      assert.equal(created.operation, 'create');
      assert.equal(created.afterHash, sha256(initial));

      const diagAfterStart = getWin32HandleWorkerDiagnostics();
      assert.equal(diagAfterStart.hasRunningChild, true);
      assert.ok(diagAfterStart.lastStartupMs !== null && diagAfterStart.lastStartupMs >= 0);

      const fullRead = await win32LockedReadFile({
        targetCanonical: target,
        workspaceRootReal: wsReal,
        isCrossWorkspace: false,
        maxBytes: 1024,
      });
      assert.equal(fullRead.truncated, false);
      assert.equal(fullRead.hashScope, 'whole');
      assert.equal(fullRead.buffer.toString('utf8'), initial);
      assert.equal(fullRead.sha256, sha256(initial));

      const prefixRead = await win32LockedReadFile({
        targetCanonical: target,
        workspaceRootReal: wsReal,
        isCrossWorkspace: false,
        maxBytes: 8,
      });
      assert.equal(prefixRead.truncated, true);
      assert.equal(prefixRead.hashScope, 'prefix');
      assert.equal(prefixRead.buffer.length, 8);
      assert.equal(prefixRead.sha256, sha256(prefixRead.buffer));

      const hashed = await win32LockedHashFile({
        targetCanonical: target,
        workspaceRootReal: wsReal,
        isCrossWorkspace: false,
        maxHashBytes: 1024,
      });
      assert.equal(hashed.sha256, sha256(initial));

      const written = await win32LockedWriteExistingFile({
        targetCanonical: target,
        workspaceRootReal: wsReal,
        isCrossWorkspace: false,
        expectedBeforeHash: sha256(initial),
        content: Buffer.from(updated, 'utf8'),
      });
      assert.equal(written.ok, true);
      assert.equal(written.afterHash, sha256(updated));
      assert.equal(fs.readFileSync(target, 'utf8'), updated);

      // 哈希不匹配必须拒绝且保持磁盘原样（成对断言）
      await assert.rejects(
        () =>
          win32LockedWriteExistingFile({
            targetCanonical: target,
            workspaceRootReal: wsReal,
            isCrossWorkspace: false,
            expectedBeforeHash: sha256(initial),
            content: Buffer.from('不应覆盖磁盘', 'utf8'),
          }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          return e.code === 'APPROVAL_MISMATCH' && String(e.message).includes('BEFORE_HASH_MISMATCH');
        },
      );
      assert.equal(fs.readFileSync(target, 'utf8'), updated);

      // 连续 8 轮快速读写并关闭守护进程，绝不触发未捕获 EPIPE/EOF
      for (let i = 0; i < 8; i += 1) {
        const nextText = `cycle-${i}-${Date.now()}\n`;
        const before = sha256(fs.readFileSync(target));
        const res = await win32LockedWriteExistingFile({
          targetCanonical: target,
          workspaceRootReal: wsReal,
          isCrossWorkspace: false,
          expectedBeforeHash: before,
          content: Buffer.from(nextText, 'utf8'),
        });
        assert.equal(res.afterHash, sha256(nextText));
        assert.equal(fs.readFileSync(target, 'utf8'), nextText);
        disposeWin32HandleWorker();
      }
      await waitMs(120);
      assert.equal(uncaught.errors.length, 0, `不得出现未捕获异常：${uncaught.errors.map((e) => e.message).join('; ')}`);
    } finally {
      disposeWin32HandleWorker();
      uncaught.restore();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  },
);

test('活跃子进程意外崩溃与管道中断（EPIPE）：明确报错不吞异常，后续请求自动拉起新进程恢复', async () => {
  const uncaught = captureUncaughtErrors();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-mock-crash-'));
  const stateFile = path.join(dir, 'spawn-count.txt');
  const scriptPath = path.join(dir, 'mock-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const stateFile = process.argv[2];
const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
fs.writeFileSync(stateFile, String(count), 'utf8');
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
if (count === 1) {
  // 首次请求到达后立刻以非零状态崩溃，模拟活跃子进程中途死亡
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', () => {
    process.stderr.write('simulated worker crash');
    process.exit(42);
  });
} else if (count === 2) {
  // 第二次在发出 ready 后立即自毁，触发主进程写入 stdin 时的 EPIPE/退出竞争
  setTimeout(() => process.exit(7), 20);
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const req = JSON.parse(line);
    if (req.op === 'quit') process.exit(0);
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, operation: 'modify', afterHash: 'recovered-' + count }) + '\\n');
  });
}
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, stateFile] }),
    startupTimeoutMs: 5_000,
    idleTimeoutMs: 10_000,
  });

  try {
    await assert.rejects(
      () => client.send({ op: 'writeExisting', marker: 'crash-1' }, { timeoutMs: 3_000 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && /意外退出|通信管道中断/.test(String(e.message));
      },
    );

    // 第二次拉起后立刻让子进程退场，再写入大容量负载逼出实时 EPIPE 或退出传播
    await assert.rejects(
      async () => {
        const p1 = client.send({ op: 'ping', payload: 'x'.repeat(256 * 1024) }, { timeoutMs: 3_000 });
        await p1;
      },
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && /意外退出|通信管道中断/.test(String(e.message));
      },
    );

    // 第三次必须自动拉起干净新进程并正常返回
    const recovered = await client.send({ op: 'writeExisting', marker: 'ok-3' }, { timeoutMs: 3_000 });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.afterHash, 'recovered-3');
    const diag = client.getDiagnostics();
    assert.equal(diag.spawnCount, 3);
    assert.equal(diag.hasRunningChild, true);

    client.dispose();
    await waitMs(120);
    assert.equal(uncaught.errors.length, 0, `不得出现未捕获异常：${uncaught.errors.map((e) => e.message).join('; ')}`);
  } finally {
    client.dispose({ forceImmediate: true });
    uncaught.restore();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('陈旧子进程延迟退出不得误杀新子进程在途请求', async () => {
  const uncaught = captureUncaughtErrors();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-stale-exit-'));
  const stateFile = path.join(dir, 'spawn-count.txt');
  const scriptPath = path.join(dir, 'mock-stale-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const stateFile = process.argv[2];
const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
fs.writeFileSync(stateFile, String(count), 'utf8');
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'quit') {
    if (count === 1) {
      // 模拟旧子进程在收到 quit 后延迟 120ms 才退出，恰好撞上新子进程正在处理在途写请求
      setTimeout(() => process.exit(0), 120);
      return;
    }
    process.exit(0);
  }
  const delay = count === 2 ? 260 : 5;
  setTimeout(() => {
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, afterHash: 'worker-' + count }) + '\\n');
  }, delay);
});
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, stateFile] }),
    startupTimeoutMs: 5_000,
    forceKillDelayMs: 500,
  });

  try {
    const first = await client.send({ op: 'ping' }, { timeoutMs: 3_000 });
    assert.equal(first.ok, true);
    assert.equal(first.afterHash, 'worker-1');

    // 关闭 worker-1（它会在 120ms 后异步触发 exit），立刻启动 worker-2 执行耗时 260ms 的请求
    client.dispose();
    const second = await client.send({ op: 'writeExisting' }, { timeoutMs: 3_000 });
    assert.equal(second.ok, true);
    assert.equal(second.afterHash, 'worker-2');
    assert.equal(client.getDiagnostics().hasRunningChild, true);
    assert.equal(uncaught.errors.length, 0);
  } finally {
    client.dispose({ forceImmediate: true });
    uncaught.restore();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('启动阶段握手挂死在 startupTimeoutMs 内可靠中止并允许后续健康进程恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-startup-timeout-'));
  const stateFile = path.join(dir, 'spawn-count.txt');
  const scriptPath = path.join(dir, 'mock-hang-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const stateFile = process.argv[2];
const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
fs.writeFileSync(stateFile, String(count), 'utf8');
if (count === 1) {
  // 永不输出 __ready__，模拟冷启动挂死
  setInterval(() => {}, 60_000);
} else {
  process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const req = JSON.parse(line);
    if (req.op === 'quit') process.exit(0);
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, afterHash: 'healthy-' + count }) + '\\n');
  });
}
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, stateFile] }),
    startupTimeoutMs: 250,
  });

  try {
    const startedAt = Date.now();
    await assert.rejects(
      () => client.send({ op: 'read' }, { timeoutMs: 5_000 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && String(e.message).includes('启动超时') && String(e.message).includes('stage=startup');
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 4_000, `启动超时应按 startupTimeoutMs 快速失败，而非拖到上层超时（actual=${elapsed}ms）`);
    assert.equal(client.getDiagnostics().startupTimeoutCount, 1);

    const recovered = await client.send({ op: 'read' }, { timeoutMs: 3_000 });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.afterHash, 'healthy-2');
  } finally {
    client.dispose({ forceImmediate: true });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('写操作结果未知（超时）严禁自动重试重复产生副作用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-no-retry-'));
  const writesFile = path.join(dir, 'writes.log');
  const scriptPath = path.join(dir, 'mock-slow-write.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const writesFile = process.argv[2];
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'quit') process.exit(0);
  fs.appendFileSync(writesFile, req.id + '\\n', 'utf8');
  // 故意慢于 timeoutMs 才返回，验证客户端只报错且绝不重发第二次写请求
  setTimeout(() => {
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true }) + '\\n');
  }, 400);
});
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, writesFile] }),
    startupTimeoutMs: 5_000,
  });

  try {
    await assert.rejects(
      () => client.send({ op: 'writeExisting', marker: 'once-only' }, { timeoutMs: 120 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && String(e.message).includes('操作超时') && String(e.message).includes('op=writeExisting');
      },
    );
    await waitMs(500);
    const lines = fs.readFileSync(writesFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `写操作超时后严禁自动重发（实际收到 ${lines.length} 次）`);
  } finally {
    client.dispose({ forceImmediate: true });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test.skipIf(process.platform !== 'win32')(
  '多 HostAppRuntime 并发引用计数：销毁实例 A 不得中断实例 B 的工作台文件保存，全部释放后自动关闭守护进程',
  async () => {
    const uncaught = captureUncaughtErrors();
    disposeWin32HandleWorker();
    const baseRefCount = getWin32HandleWorkerDiagnostics().runtimeRefCount;
    const h1 = createIpcTestHarness();
    const h2 = createIpcTestHarness();
    try {
      assert.equal(getWin32HandleWorkerDiagnostics().runtimeRefCount, baseRefCount + 2);
      const s1 = h1.runtime.service.createSession({ workspaceRoot: h1.runtime.layout.defaultWorkspaceDir });
      const s2 = h2.runtime.service.createSession({ workspaceRoot: h2.runtime.layout.defaultWorkspaceDir });
      const f1 = path.join(h1.runtime.layout.defaultWorkspaceDir, 'a.txt');
      const f2 = path.join(h2.runtime.layout.defaultWorkspaceDir, 'b.txt');
      fs.writeFileSync(f1, 'A-orig\n', 'utf8');
      fs.writeFileSync(f2, 'B-orig\n', 'utf8');

      const raw1 = await h1.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, { sessionId: s1.id, path: f1 });
      const raw2 = await h2.invoke<WorkbenchFileContent>(IPC_CHANNELS.WORKBENCH_READ_FILE_RAW, { sessionId: s2.id, path: f2 });
      assert.ok(raw1.ok && raw2.ok);
      assert.equal(getWin32HandleWorkerDiagnostics().hasRunningChild, true);

      // 在 h2 发起真实保存的同时销毁 h1：h1 的清理不得强杀共享的 Win32 句柄守护进程
      const writePromise = h2.invoke<FileChange>(IPC_CHANNELS.WORKBENCH_WRITE_FILE, {
        sessionId: s2.id,
        path: f2,
        expectedBeforeHash: raw2.data.sha256,
        content: 'B-saved-while-h1-disposes\n',
      });
      h1.cleanup();
      const saved = await writePromise;
      assert.ok(saved.ok, saved.ok ? 'ok' : `h2 保存被 h1 清理误杀：code=${saved.error.code}, message=${saved.error.message}`);
      assert.equal(fs.readFileSync(f2, 'utf8'), 'B-saved-while-h1-disposes\n');
      assert.equal(getWin32HandleWorkerDiagnostics().runtimeRefCount, baseRefCount + 1);
      assert.equal(getWin32HandleWorkerDiagnostics().hasRunningChild, true);
    } finally {
      h1.cleanup();
      h2.cleanup();
      uncaught.restore();
    }
    assert.equal(getWin32HandleWorkerDiagnostics().runtimeRefCount, baseRefCount);
    if (baseRefCount === 0) {
      assert.equal(getWin32HandleWorkerDiagnostics().hasRunningChild, false);
    }
    assert.equal(uncaught.errors.length, 0);
  },
);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await waitMs(25);
  }
  return !isPidAlive(pid);
}

async function readPidWhenReady(pidFile: string, timeoutMs = 4_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await waitMs(20);
  }
  throw new Error(`子进程未在 ${timeoutMs}ms 内写出 pid 文件`);
}

test('优雅退出超时兜底（forceKillTimer）与 forceImmediate 强制终止忽略 quit 的残留子进程', async () => {
  const uncaught = captureUncaughtErrors();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-forcekill-'));
  const pidFile = path.join(dir, 'worker.pid');
  const scriptPath = path.join(dir, 'mock-stubborn-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync(process.argv[2], String(process.pid), 'utf8');
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
process.stdin.resume();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'quit') return; // 故意忽略 quit，测试 forceKillTimer 兜底强杀
  process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, afterHash: 'stubborn' }) + '\\n');
});
setInterval(() => {}, 60_000); // 忽略 stdin EOF，保持事件循环存活
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, pidFile] }),
    startupTimeoutMs: 5_000,
    idleTimeoutMs: 30_000,
    forceKillDelayMs: 100,
  });

  try {
    const first = await client.send({ op: 'ping' }, { timeoutMs: 3_000 });
    assert.equal(first.ok, true);
    const pid1 = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(isPidAlive(pid1), '前提校准：优雅退出前子进程必须存活');

    client.dispose();
    assert.equal(await waitForPidExit(pid1, 3_000), true, `忽略 quit 的残留子进程 ${pid1} 必须在 forceKillTimer 兜底后被终止`);
    assert.equal(client.getDiagnostics().hasRunningChild, false);

    // 第二次拉起新子进程，直接验证 forceImmediate 路径
    fs.rmSync(pidFile, { force: true });
    const second = await client.send({ op: 'ping' }, { timeoutMs: 3_000 });
    assert.equal(second.ok, true);
    const pid2 = await readPidWhenReady(pidFile);
    assert.notEqual(pid2, pid1);
    assert.ok(isPidAlive(pid2), '前提校准：forceImmediate 前子进程必须存活');
    client.dispose({ forceImmediate: true });
    assert.equal(await waitForPidExit(pid2, 3_000), true, `forceImmediate 后子进程 ${pid2} 必须立即终止`);
    await waitMs(100);
    assert.equal(uncaught.errors.length, 0, `不得出现未捕获异常：${uncaught.errors.map((e) => e.message).join('; ')}`);
  } finally {
    client.dispose({ forceImmediate: true });
    uncaught.restore();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('未 ready 握手阶段 dispose 立即拒绝在途启动且不拖满 startupTimeoutMs', async () => {
  const uncaught = captureUncaughtErrors();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-not-ready-'));
  const pidFile = path.join(dir, 'worker.pid');
  const scriptPath = path.join(dir, 'mock-never-ready.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
fs.writeFileSync(process.argv[2], String(process.pid), 'utf8');
process.stdin.resume();
setInterval(() => {}, 60_000); // 永不输出 __ready__，忽略 stdin
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, pidFile] }),
    startupTimeoutMs: 15_000,
    idleTimeoutMs: 30_000,
  });

  try {
    const outcomePromise = client.send({ op: 'read' }, { timeoutMs: 20_000 }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const pid = await readPidWhenReady(pidFile);
    await waitMs(80);
    const diagBefore = client.getDiagnostics();
    assert.equal(diagBefore.readyCount, 0, '前提校准：子进程必须仍处于未 ready 状态');
    assert.equal(diagBefore.hasRunningChild, true, '前提校准：子进程必须正在运行');
    assert.ok(isPidAlive(pid));

    const disposeAt = Date.now();
    client.dispose();
    const outcome = await Promise.race([
      outcomePromise,
      waitMs(2_500).then(() => null),
    ]);
    assert.notEqual(outcome, null, '未 ready 阶段 dispose 必须在 2.5s 内拒绝在途 send，而不是拖到 startupTimeoutMs');
    assert.equal(outcome!.ok, false);
    if (outcome && !outcome.ok) {
      assert.match((outcome.error as Error).message, /已关闭|不可用/);
    }
    assert.equal(client.getDiagnostics().startupTimeoutCount, 0, '必须由 dispose 主动拒绝，而非伪装成启动超时');
    assert.equal(await waitForPidExit(pid, 3_000), true, '未 ready 子进程必须被终止');
    assert.ok(Date.now() - disposeAt < 3_000);
    await waitMs(80);
    assert.equal(uncaught.errors.length, 0, `不得出现未捕获异常：${uncaught.errors.map((e) => e.message).join('; ')}`);
  } finally {
    client.dispose({ forceImmediate: true });
    uncaught.restore();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test.skipIf(process.platform !== 'win32')('拒绝环境变量重定向句柄守护 exe，且多进程并发强制编译收敛一致并可立即真实读写', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const prevEnv: Record<string, string | undefined> = {};
  for (const key of ['JSLL_HANDLE_GUARD_EXE', 'HANDLE_GUARD_EXE', 'JSL_HANDLE_GUARD_PATH']) {
    prevEnv[key] = process.env[key];
    process.env[key] = path.join(os.tmpdir(), 'attacker-controlled-fake-guard.exe');
  }
  const isolatedOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-concurrent-build-'));
  try {
    const resolved = resolveHandleGuardExecutable();
    assert.equal(path.basename(resolved), 'jsll-handle-guard.exe');
    assert.notEqual(path.resolve(resolved), path.resolve(path.join(os.tmpdir(), 'attacker-controlled-fake-guard.exe')));

    // 在隔离输出目录中拉起 4 个并发子进程同时 --force 编译并发布，避免在并行 CI 中覆盖共享运行中的 exe，
    // 同时完整验证并发发布下的退出码、meta/exe 哈希收敛一致性及产出 exe 的真实读写能力。
    const script = path.join(repoRoot, 'scripts', 'build', 'build-handle-guard.mjs');
    const results = await Promise.all(
      Array.from({ length: 4 }, () => new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [script, '--force', '--quiet', '--output-dir', isolatedOutDir], {
          cwd: repoRoot,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', (err) => resolve({ code: -1, stderr: stderr + String(err) }));
        child.once('exit', (code) => resolve({ code, stderr }));
      })),
    );
    for (const r of results) {
      assert.equal(r.code, 0, `并发编译子进程必须全部退出 0，实际 stderr=${r.stderr}`);
    }

    const sourcePath = path.join(repoRoot, 'resources', 'handle-guard', 'handle-guard.cs');
    const exePath = path.join(isolatedOutDir, 'jsll-handle-guard.exe');
    const metaPath = path.join(isolatedOutDir, 'jsll-handle-guard.meta.json');
    const sourceSha = crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
    const exeSha = crypto.createHash('sha256').update(fs.readFileSync(exePath)).digest('hex');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { sourceSha256?: string; exeSha256?: string };
    assert.equal(meta.sourceSha256, sourceSha, 'meta.sourceSha256 必须与 handle-guard.cs 一致');
    assert.equal(meta.exeSha256, exeSha, '并发发布后 meta.exeSha256 必须与盘上 exe 实际哈希一致（防交错覆盖）');

    const wsReal = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-after-build-')));
    const isolatedClient = createWin32WorkerClientForTest({
      spawnSpec: () => ({ command: exePath, args: [] }),
    });
    try {
      const targetName = 'concurrent-check.txt';
      const payload = Buffer.from('并发构建后真实写入校验\n', 'utf8');
      const created = await isolatedClient.send({
        op: 'createNew',
        rootCanonical: wsReal,
        relSegments: [targetName],
        allowCreateDirs: false,
        contentBase64: payload.toString('base64'),
      });
      assert.equal(created.ok, true);
      const readBack = await isolatedClient.send({
        op: 'read',
        rootCanonical: wsReal,
        relSegments: [targetName],
        maxBytes: 4096,
      });
      assert.equal(readBack.ok, true);
      assert.equal(Buffer.from(readBack.contentBase64 ?? '', 'base64').toString('utf8'), payload.toString('utf8'));
      assert.equal(readBack.sha256, crypto.createHash('sha256').update(payload).digest('hex'));
    } finally {
      isolatedClient.dispose();
      await waitMs(150);
      fs.rmSync(wsReal, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    try {
      fs.rmSync(isolatedOutDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    } catch {
      // Windows 上刚编译并运行过的临时 exe 可能被系统镜像回收或安全扫描短暂占用，不让临时目录清理抖动冒充功能失败。
    }
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});
