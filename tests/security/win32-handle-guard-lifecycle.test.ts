import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import {
  configureWin32HandleGuardExecutableForTest,
  createWin32WorkerClientForTest,
  disposeWin32HandleWorker,
  getWin32HandleWorkerDiagnostics,
  resolveHandleGuardExecutable,
  resolveHandleGuardExecutableWithContextForTest,
  win32LockedCreateNewFile,
  win32LockedHashFile,
  win32LockedReadFile,
  win32LockedWriteExistingFile,
} from '../../src/core/security/index.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { FileChange, WorkbenchFileContent } from '../../src/shared/contracts.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';

afterAll(() => {
  configureWin32HandleGuardExecutableForTest(null);
  disposeWin32HandleWorker();
});

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function makePeWithMachine(machine: number): Buffer {
  const buf = Buffer.alloc(512);
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(0x80, 0x3c);
  buf.writeUInt32LE(0x00004550, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  return buf;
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

async function readPidWhenReady(pidFile: string, timeoutMs = 10_000): Promise<number> {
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

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await waitMs(20);
  }
  throw new Error(`等待信号文件超时（>${timeoutMs}ms）：${path.basename(filePath)}`);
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
  const scriptPath = path.join(dir, 'mock-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const mode = process.argv[2];
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
if (mode === 'crash-on-req') {
  // 首次请求到达后立刻以非零状态崩溃，模拟活跃子进程中途死亡
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', () => {
    process.stderr.write('simulated worker crash');
    process.exit(42);
  });
} else if (mode === 'break-stdin') {
  // 收到首个写入字节时立刻销毁 stdin 并退出，确定性触发主进程管道中断或意外退出传播
  process.stdin.once('data', () => {
    process.stdin.destroy();
    process.exit(7);
  });
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const req = JSON.parse(line);
    if (req.op === 'quit') process.exit(0);
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, operation: 'modify', afterHash: 'recovered-' + mode }) + '\\n');
  });
}
`,
    'utf8',
  );

  const modes = ['crash-on-req', 'break-stdin', 'healthy-3'];
  let spawnIdx = 0;
  const client = createWin32WorkerClientForTest({
    spawnSpec: () => {
      const mode = modes[Math.min(spawnIdx, modes.length - 1)]!;
      spawnIdx += 1;
      return { command: process.execPath, args: [scriptPath, mode] };
    },
    startupTimeoutMs: 10_000,
    idleTimeoutMs: 10_000,
  });

  try {
    await assert.rejects(
      () => client.send({ op: 'writeExisting', marker: 'crash-1' }, { timeoutMs: 10_000 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && /意外退出|通信管道中断/.test(String(e.message));
      },
    );

    // 第二次写入大容量负载并由子进程在收到首包时破坏 stdin 管道，逼出实时 EPIPE 或退出传播
    await assert.rejects(
      () => client.send({ op: 'ping', payload: 'x'.repeat(256 * 1024) }, { timeoutMs: 10_000 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && /意外退出|通信管道中断/.test(String(e.message));
      },
    );

    // 第三次必须自动拉起干净新进程并正常返回
    const recovered = await client.send({ op: 'writeExisting', marker: 'ok-3' }, { timeoutMs: 10_000 });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.afterHash, 'recovered-healthy-3');
    const diag = client.getDiagnostics();
    assert.equal(diag.spawnCount, 3);
    assert.equal(diag.hasRunningChild, true);

    client.dispose();
    await waitMs(100);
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
  const worker2InFlightFile = path.join(dir, 'worker2-inflight.flag');
  const worker1ExitedFile = path.join(dir, 'worker1-exited.flag');
  const worker1PidFile = path.join(dir, 'worker1.pid');
  const scriptPath = path.join(dir, 'mock-stale-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const role = process.argv[2];
const inFlightFile = process.argv[3];
const exitedFile = process.argv[4];
const pidFile = process.argv[5];
if (role === 'worker1') {
  fs.writeFileSync(pidFile, String(process.pid), 'utf8');
}
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'quit') {
    if (role === 'worker1') {
      // 确定性握手：等 worker2 真正进入在途请求后再退出，保证旧进程 exit 精确落在 worker2 写请求期间
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (fs.existsSync(inFlightFile)) {
          fs.writeFileSync(exitedFile, 'observed-inflight', 'utf8');
          process.exit(0);
        }
        if (Date.now() >= deadline) {
          fs.writeFileSync(exitedFile, 'deadline-fallback', 'utf8');
          process.exit(0);
        }
        setTimeout(poll, 15);
      };
      poll();
      return;
    }
    process.exit(0);
  }
  if (role === 'worker2') {
    fs.writeFileSync(inFlightFile, '1', 'utf8');
    const deadline = Date.now() + 8000;
    const poll = () => {
      if (fs.existsSync(exitedFile) || Date.now() >= deadline) {
        setTimeout(() => {
          process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, afterHash: 'worker-2' }) + '\\n');
        }, 50);
        return;
      }
      setTimeout(poll, 15);
    };
    poll();
    return;
  }
  process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, afterHash: 'worker-1' }) + '\\n');
});
`,
    'utf8',
  );

  let spawnIdx = 0;
  const client = createWin32WorkerClientForTest({
    spawnSpec: () => {
      spawnIdx += 1;
      const role = spawnIdx === 1 ? 'worker1' : 'worker2';
      return {
        command: process.execPath,
        args: [scriptPath, role, worker2InFlightFile, worker1ExitedFile, worker1PidFile],
      };
    },
    startupTimeoutMs: 10_000,
    forceKillDelayMs: 9_000,
  });

  try {
    const first = await client.send({ op: 'ping' }, { timeoutMs: 10_000 });
    assert.equal(first.ok, true);
    assert.equal(first.afterHash, 'worker-1');
    const worker1Pid = await readPidWhenReady(worker1PidFile, 10_000);

    // 关闭 worker-1（它将等待 worker-2 进入在途后再退出），立刻启动 worker-2 执行写请求
    client.dispose();
    const second = await client.send({ op: 'writeExisting' }, { timeoutMs: 10_000 });
    assert.equal(second.ok, true);
    assert.equal(second.afterHash, 'worker-2');
    assert.equal(fs.existsSync(worker2InFlightFile), true, '前提校准：worker-2 必须真正进入在途阶段');
    assert.equal(fs.existsSync(worker1ExitedFile), true, '前提校准：worker-1 必须在 worker-2 在途期间完成退出');
    assert.equal(
      fs.readFileSync(worker1ExitedFile, 'utf8'),
      'observed-inflight',
      '前提校准：worker-1 退出必须由观测到 worker-2 在途信号触发，而非 8s 兜底 deadline',
    );
    assert.equal(await waitForPidExit(worker1Pid, 5_000), true, '旧子进程必须已真实退出');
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
  const hangPidFile = path.join(dir, 'hang.pid');
  const scriptPath = path.join(dir, 'mock-hang-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const mode = process.argv[2];
const pidFile = process.argv[3];
if (mode === 'hang') {
  fs.writeFileSync(pidFile, String(process.pid), 'utf8');
  // 永不输出 __ready__，模拟冷启动挂死
  setInterval(() => {}, 60_000);
} else {
  process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const req = JSON.parse(line);
    if (req.op === 'quit') process.exit(0);
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true, afterHash: 'healthy-2' }) + '\\n');
  });
}
`,
    'utf8',
  );

  // 故障模拟（第 1 次拉起）使用短启动期限 600ms 证明挂死检测；健康恢复（第 2 次拉起）给予充裕 10s 预算，
  // 且由父进程按拉起次数显式传参（不依赖子进程是否来得及落盘计数文件），消除低配 Runner 冷启动抖动。
  let spawnIdx = 0;
  const client = createWin32WorkerClientForTest({
    spawnSpec: () => {
      spawnIdx += 1;
      return {
        command: process.execPath,
        args: [scriptPath, spawnIdx === 1 ? 'hang' : 'healthy', hangPidFile],
      };
    },
    startupTimeoutMs: (attempt) => (attempt === 1 ? 600 : 10_000),
  });

  try {
    const startedAt = Date.now();
    await assert.rejects(
      () => client.send({ op: 'read' }, { timeoutMs: 10_000 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && String(e.message).includes('启动超时') && String(e.message).includes('stage=startup');
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 4_000, `启动超时应按 startupTimeoutMs 快速失败，而非拖到上层超时（actual=${elapsed}ms）`);
    assert.equal(client.getDiagnostics().startupTimeoutCount, 1);
    assert.equal(client.getDiagnostics().hasRunningChild, false);
    if (fs.existsSync(hangPidFile)) {
      const hangPid = Number(fs.readFileSync(hangPidFile, 'utf8').trim());
      if (Number.isInteger(hangPid) && hangPid > 0) {
        assert.equal(await waitForPidExit(hangPid, 5_000), true, '挂死子进程在启动超时后必须可靠退出');
      }
    }

    const recovered = await client.send({ op: 'read' }, { timeoutMs: 10_000 });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.afterHash, 'healthy-2');
    assert.equal(client.getDiagnostics().spawnCount, 2);
    assert.equal(client.getDiagnostics().hasRunningChild, true);
  } finally {
    client.dispose({ forceImmediate: true });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('写操作结果未知（超时）严禁自动重试重复产生副作用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-no-retry-'));
  const writesFile = path.join(dir, 'writes.log');
  const doneFile = path.join(dir, 'reply-sent.flag');
  const scriptPath = path.join(dir, 'mock-slow-write.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const writesFile = process.argv[2];
const doneFile = process.argv[3];
process.stdout.write('__JSLL_W32__{"id":"__ready__","ok":true}\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.op === 'quit') process.exit(0);
  fs.appendFileSync(writesFile, req.id + '\\n', 'utf8');
  // 故意慢于 timeoutMs 才返回，验证客户端只报错且绝不重发第二次写请求
  setTimeout(() => {
    process.stdout.write('__JSLL_W32__' + JSON.stringify({ id: req.id, ok: true }) + '\\n');
    fs.writeFileSync(doneFile, '1', 'utf8');
  }, 350);
});
`,
    'utf8',
  );

  const client = createWin32WorkerClientForTest({
    spawnSpec: () => ({ command: process.execPath, args: [scriptPath, writesFile, doneFile] }),
    startupTimeoutMs: 10_000,
  });

  try {
    await assert.rejects(
      () => client.send({ op: 'writeExisting', marker: 'once-only' }, { timeoutMs: 120 }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'INTERNAL_ERROR' && String(e.message).includes('操作超时') && String(e.message).includes('op=writeExisting');
      },
    );
    await waitForFile(doneFile, 8_000);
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
      const spawnsBeforeDispose = getWin32HandleWorkerDiagnostics().spawnCount;

      // 在 h2 发起真实保存的同时销毁 h1：h1 的清理不得强杀或触发重建共享的 Win32 句柄守护进程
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
      assert.equal(
        getWin32HandleWorkerDiagnostics().spawnCount,
        spawnsBeforeDispose,
        '销毁实例 A 不得关闭或迫使实例 B 重建共享句柄守护进程',
      );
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
    startupTimeoutMs: 10_000,
    idleTimeoutMs: 30_000,
    forceKillDelayMs: 150,
  });

  try {
    const first = await client.send({ op: 'ping' }, { timeoutMs: 10_000 });
    assert.equal(first.ok, true);
    const pid1 = await readPidWhenReady(pidFile, 10_000);
    assert.ok(isPidAlive(pid1), '前提校准：优雅退出前子进程必须存活');

    client.dispose();
    assert.equal(await waitForPidExit(pid1, 5_000), true, `忽略 quit 的残留子进程 ${pid1} 必须在 forceKillTimer 兜底后被终止`);
    assert.equal(client.getDiagnostics().hasRunningChild, false);

    // 第二次拉起新子进程，直接验证 forceImmediate 路径
    fs.rmSync(pidFile, { force: true });
    const second = await client.send({ op: 'ping' }, { timeoutMs: 10_000 });
    assert.equal(second.ok, true);
    const pid2 = await readPidWhenReady(pidFile, 10_000);
    assert.notEqual(pid2, pid1);
    assert.ok(isPidAlive(pid2), '前提校准：forceImmediate 前子进程必须存活');
    client.dispose({ forceImmediate: true });
    assert.equal(await waitForPidExit(pid2, 5_000), true, `forceImmediate 后子进程 ${pid2} 必须立即终止`);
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
    const pid = await readPidWhenReady(pidFile, 10_000);
    const diagBefore = client.getDiagnostics();
    assert.equal(diagBefore.readyCount, 0, '前提校准：子进程必须仍处于未 ready 状态');
    assert.equal(diagBefore.hasRunningChild, true, '前提校准：子进程必须正在运行');
    assert.ok(isPidAlive(pid));

    const disposeAt = Date.now();
    client.dispose();
    const outcome = await Promise.race([
      outcomePromise,
      waitMs(5_000).then(() => null),
    ]);
    assert.notEqual(outcome, null, '未 ready 阶段 dispose 必须在 5s 内拒绝在途 send，而不是拖到 15s startupTimeoutMs');
    assert.equal(outcome!.ok, false);
    if (outcome && !outcome.ok) {
      assert.match((outcome.error as Error).message, /已关闭|不可用/);
    }
    assert.equal(client.getDiagnostics().startupTimeoutCount, 0, '必须由 dispose 主动拒绝，而非伪装成启动超时');
    assert.equal(await waitForPidExit(pid, 5_000), true, '未 ready 子进程必须被终止');
    assert.ok(Date.now() - disposeAt < 6_000);
    await waitMs(80);
    assert.equal(uncaught.errors.length, 0, `不得出现未捕获异常：${uncaught.errors.map((e) => e.message).join('; ')}`);
  } finally {
    client.dispose({ forceImmediate: true });
    uncaught.restore();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test.skipIf(process.platform !== 'win32')(
  '原生句柄守护程序可信来源分层边界：正式安装、缺失拒绝、cwd/符号链接隔离、源码与产物不一致及合法开发环境成对校验',
  () => {
    const realGuardExe = resolveHandleGuardExecutable();
    const realRepoRoot = path.resolve(import.meta.dirname, '..', '..');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-w32-trust-boundary-'));
    const origCwd = process.cwd();
    try {
      // 准备一个伪装完整的攻击工作目录（内含伪造 package.json、handle-guard.cs、build 脚本与现成 exe）
      const poisonedCwd = path.join(tmpRoot, 'poisoned-workspace');
      const sentinelExecuted = path.join(poisonedCwd, 'build-script-ran.flag');
      fs.mkdirSync(path.join(poisonedCwd, 'resources', 'handle-guard'), { recursive: true });
      fs.mkdirSync(path.join(poisonedCwd, 'scripts', 'build'), { recursive: true });
      fs.mkdirSync(path.join(poisonedCwd, 'build', 'handle-guard'), { recursive: true });
      fs.writeFileSync(path.join(poisonedCwd, 'package.json'), JSON.stringify({ name: 'jiushililu' }), 'utf8');
      const poisonedCs = path.join(poisonedCwd, 'resources', 'handle-guard', 'handle-guard.cs');
      const poisonedExe = path.join(poisonedCwd, 'build', 'handle-guard', 'jsll-handle-guard.exe');
      fs.writeFileSync(poisonedCs, '// poisoned\n', 'utf8');
      fs.copyFileSync(realGuardExe, poisonedExe);
      fs.writeFileSync(
        path.join(poisonedCwd, 'build', 'handle-guard', 'jsll-handle-guard.meta.json'),
        JSON.stringify({ sourceSha256: sha256(fs.readFileSync(poisonedCs)), exeSha256: sha256(fs.readFileSync(poisonedExe)) }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(poisonedCwd, 'scripts', 'build', 'build-handle-guard.mjs'),
        `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinelExecuted)}, 'ran');\n`,
        'utf8',
      );

      // 1. 合法正式安装态：resources/app.asar + 有效 x64 PE 守护程序 -> 精确命中安装目录
      const installDir = path.join(tmpRoot, 'installed-app');
      const installResources = path.join(installDir, 'resources');
      const installGuardDir = path.join(installResources, 'handle-guard');
      fs.mkdirSync(installGuardDir, { recursive: true });
      const installMainExe = path.join(installDir, '九十里路.exe');
      const installAsar = path.join(installResources, 'app.asar');
      const installGuardExe = path.join(installGuardDir, 'jsll-handle-guard.exe');
      fs.writeFileSync(installMainExe, Buffer.from('MZ-main-stub'));
      fs.writeFileSync(installAsar, Buffer.from('asar-stub'));
      fs.copyFileSync(realGuardExe, installGuardExe);

      process.chdir(poisonedCwd);
      const resolvedPackaged = resolveHandleGuardExecutableWithContextForTest({
        platform: 'win32',
        resourcesPath: installResources,
        execPath: installMainExe,
        modulePath: path.join(installAsar, 'out', 'main', 'index.js'),
        defaultApp: false,
      });
      assert.equal(
        fs.realpathSync.native(resolvedPackaged).toLowerCase(),
        fs.realpathSync.native(installGuardExe).toLowerCase(),
      );
      // 路径形态成对校验：正斜杠与末尾斜杠不得触发误拒或误报归属冲突
      const resolvedSlashResources = resolveHandleGuardExecutableWithContextForTest({
        platform: 'win32',
        resourcesPath: `${installResources.replace(/\\/g, '/')}/`,
        execPath: installMainExe,
        modulePath: path.join(installAsar, 'out', 'main', 'index.js'),
        defaultApp: false,
      });
      assert.equal(
        fs.realpathSync.native(resolvedSlashResources).toLowerCase(),
        fs.realpathSync.native(installGuardExe).toLowerCase(),
      );

      // 2. 正式安装缺少守护程序时，即便 cwd 存在完整伪装开发仓也必须拒绝，且绝不执行 cwd 构建脚本
      fs.rmSync(installGuardExe, { force: true });
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: installResources,
            execPath: installMainExe,
            modulePath: path.join(installAsar, 'out', 'main', 'index.js'),
            defaultApp: false,
          }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          return e.code === 'UNSUPPORTED' && String(e.message).includes('正式安装目录缺少可信');
        },
      );
      assert.equal(fs.existsSync(sentinelExecuted), false, '正式安装缺失时绝不得执行 cwd 中的构建脚本');

      // 3. 正式安装中守护程序为非 PE、32 位 (i386) PE、ARM64 PE 或通过目录联接逃逸安装目录，均必须拒绝
      const resolveInstallGuard = () =>
        resolveHandleGuardExecutableWithContextForTest({
          platform: 'win32',
          resourcesPath: installResources,
          execPath: installMainExe,
          modulePath: path.join(installAsar, 'out', 'main', 'index.js'),
          defaultApp: false,
        });
      fs.writeFileSync(installGuardExe, 'not-a-pe-executable', 'utf8');
      assert.throws(resolveInstallGuard, { code: 'UNSUPPORTED' });
      fs.writeFileSync(installGuardExe, makePeWithMachine(0x014c));
      assert.throws(resolveInstallGuard, { code: 'UNSUPPORTED' }, '32 位 x86 PE 必须拒绝');
      fs.writeFileSync(installGuardExe, makePeWithMachine(0xaa64));
      assert.throws(resolveInstallGuard, { code: 'UNSUPPORTED' }, 'ARM64 PE 必须拒绝');
      // 成对正对照：同样合成 PE 头但 Machine=0x8664（AMD64）时必须放行，证明裁决变量确为机器架构字段
      fs.writeFileSync(installGuardExe, makePeWithMachine(0x8664));
      assert.equal(
        fs.realpathSync.native(resolveInstallGuard()).toLowerCase(),
        fs.realpathSync.native(installGuardExe).toLowerCase(),
      );
      fs.rmSync(installGuardDir, { recursive: true, force: true });
      fs.symlinkSync(path.join(poisonedCwd, 'build', 'handle-guard'), installGuardDir, 'junction');
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: installResources,
            execPath: installMainExe,
            modulePath: path.join(installAsar, 'out', 'main', 'index.js'),
            defaultApp: false,
          }),
        { code: 'UNSUPPORTED' },
      );
      fs.unlinkSync(installGuardDir);

      // 4. 正式安装资源目录与 app.asar 归属冲突时拒绝
      const otherResources = path.join(tmpRoot, 'other-resources');
      fs.mkdirSync(path.join(otherResources, 'handle-guard'), { recursive: true });
      fs.writeFileSync(path.join(otherResources, 'app.asar'), 'asar-stub');
      fs.copyFileSync(realGuardExe, path.join(otherResources, 'handle-guard', 'jsll-handle-guard.exe'));
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: otherResources,
            execPath: installMainExe,
            modulePath: path.join(installAsar, 'out', 'main', 'index.js'),
            defaultApp: false,
          }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          return e.code === 'UNSUPPORTED' && String(e.message).includes('归属冲突');
        },
      );

      // 5. 无对应源码的独立目录（仅有现成 build/handle-guard/jsll-handle-guard.exe）或错误 package 名必须拒绝
      const orphanDir = path.join(tmpRoot, 'orphan-dir');
      fs.mkdirSync(path.join(orphanDir, 'out', 'core', 'security'), { recursive: true });
      fs.mkdirSync(path.join(orphanDir, 'build', 'handle-guard'), { recursive: true });
      const orphanMod = path.join(orphanDir, 'out', 'core', 'security', 'win32-handle-guard.js');
      fs.writeFileSync(orphanMod, '// stub\n', 'utf8');
      fs.copyFileSync(realGuardExe, path.join(orphanDir, 'build', 'handle-guard', 'jsll-handle-guard.exe'));
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: null,
            execPath: process.execPath,
            modulePath: orphanMod,
          }),
        { code: 'UNSUPPORTED' },
      );

      // 完整结构但 package.json name 不为 jiushililu -> 必须拒绝
      const wrongPkgDir = path.join(tmpRoot, 'wrong-pkg-dir');
      fs.mkdirSync(path.join(wrongPkgDir, 'src', 'core', 'security'), { recursive: true });
      fs.mkdirSync(path.join(wrongPkgDir, 'resources', 'handle-guard'), { recursive: true });
      fs.mkdirSync(path.join(wrongPkgDir, 'scripts', 'build'), { recursive: true });
      fs.mkdirSync(path.join(wrongPkgDir, 'build', 'handle-guard'), { recursive: true });
      const wrongPkgMod = path.join(wrongPkgDir, 'src', 'core', 'security', 'win32-handle-guard.ts');
      const wrongPkgCs = path.join(wrongPkgDir, 'resources', 'handle-guard', 'handle-guard.cs');
      const wrongPkgExe = path.join(wrongPkgDir, 'build', 'handle-guard', 'jsll-handle-guard.exe');
      fs.writeFileSync(wrongPkgMod, '// stub\n', 'utf8');
      fs.writeFileSync(path.join(wrongPkgDir, 'package.json'), JSON.stringify({ name: 'other-third-party-pkg' }), 'utf8');
      fs.writeFileSync(path.join(wrongPkgDir, 'scripts', 'build', 'build-handle-guard.mjs'), '// stub\n', 'utf8');
      fs.writeFileSync(wrongPkgCs, '// stub\n', 'utf8');
      fs.copyFileSync(realGuardExe, wrongPkgExe);
      fs.writeFileSync(
        path.join(wrongPkgDir, 'build', 'handle-guard', 'jsll-handle-guard.meta.json'),
        JSON.stringify({ sourceSha256: sha256(fs.readFileSync(wrongPkgCs)), exeSha256: sha256(fs.readFileSync(wrongPkgExe)) }),
        'utf8',
      );
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: null,
            execPath: process.execPath,
            modulePath: wrongPkgMod,
            allowBuild: false,
          }),
        { code: 'UNSUPPORTED' },
      );

      // 6. 隔离测试注入入口边界：相对路径、非 PE、32 位 PE 与正式打包态均必须拒绝；注入不污染正式解析且可干净复位
      assert.throws(() => configureWin32HandleGuardExecutableForTest('relative/jsll-handle-guard.exe'), {
        code: 'VALIDATION_ERROR',
      });
      const fakeTextFile = path.join(tmpRoot, 'not-pe.exe');
      fs.writeFileSync(fakeTextFile, 'plain-text-not-pe', 'utf8');
      assert.throws(() => configureWin32HandleGuardExecutableForTest(fakeTextFile), {
        code: 'UNSUPPORTED',
      });
      const fakeX86PeFile = path.join(tmpRoot, 'x86-pe.exe');
      fs.writeFileSync(fakeX86PeFile, makePeWithMachine(0x014c));
      assert.throws(() => configureWin32HandleGuardExecutableForTest(fakeX86PeFile), {
        code: 'UNSUPPORTED',
      });
      const prevResourcesDesc = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', {
        value: installResources,
        configurable: true,
        writable: true,
      });
      try {
        assert.throws(
          () => configureWin32HandleGuardExecutableForTest(realGuardExe),
          (err: unknown) => {
            const e = err as { code?: string; message?: string };
            return e.code === 'UNSUPPORTED' && String(e.message).includes('正式安装环境禁止');
          },
        );
      } finally {
        if (prevResourcesDesc) {
          Object.defineProperty(process, 'resourcesPath', prevResourcesDesc);
        } else {
          delete (process as unknown as { resourcesPath?: string }).resourcesPath;
        }
      }
      // 上述失败的注入尝试后，正式解析仍不受污染；显式合法注入也绝不能改变 resolveHandleGuardExecutable() 结果。
      // 注入目标使用与正式产物不同路径的有效 PE 副本，保证「注入确实被 worker 消费」与「正式解析未被污染」可区分（前提校准）。
      const afterFailedInject = resolveHandleGuardExecutable();
      const distinctInjectExe = path.join(tmpRoot, 'distinct-injected-guard.exe');
      fs.copyFileSync(realGuardExe, distinctInjectExe);
      const distinctInjectReal = fs.realpathSync.native(distinctInjectExe);
      const defaultWorkerProbe = createWin32WorkerClientForTest();
      const resolveWorkerCommand = () =>
        (defaultWorkerProbe as unknown as { resolveSpawnSpec(): { command: string } }).resolveSpawnSpec().command;
      try {
        configureWin32HandleGuardExecutableForTest(distinctInjectReal);
        assert.equal(
          fs.realpathSync.native(resolveWorkerCommand()).toLowerCase(),
          distinctInjectReal.toLowerCase(),
          '前提校准：测试注入必须真实改变 Win32WorkerClient 的拉起目标',
        );
        const duringOverride = resolveHandleGuardExecutable();
        assert.notEqual(fs.realpathSync.native(duringOverride).toLowerCase(), distinctInjectReal.toLowerCase());
        assert.equal(
          fs.realpathSync.native(duringOverride).toLowerCase(),
          fs.realpathSync.native(afterFailedInject).toLowerCase(),
          '测试覆盖注入不得污染正式 resolveHandleGuardExecutable() 解析',
        );
      } finally {
        configureWin32HandleGuardExecutableForTest(null);
      }
      assert.equal(
        fs.realpathSync.native(resolveWorkerCommand()).toLowerCase(),
        fs.realpathSync.native(afterFailedInject).toLowerCase(),
        '测试注入复位后 worker 拉起目标必须恢复正式解析结果',
      );
      assert.equal(
        fs.realpathSync.native(resolveHandleGuardExecutable()).toLowerCase(),
        fs.realpathSync.native(afterFailedInject).toLowerCase(),
      );

      // 7. 开发目录中源码或产物哈希与 meta.json 不一致（禁止自动编译时）必须拒绝，一致时放行
      const devCopy = path.join(tmpRoot, 'dev-copy');
      fs.mkdirSync(path.join(devCopy, 'src', 'core', 'security'), { recursive: true });
      fs.mkdirSync(path.join(devCopy, 'resources', 'handle-guard'), { recursive: true });
      fs.mkdirSync(path.join(devCopy, 'scripts', 'build'), { recursive: true });
      fs.mkdirSync(path.join(devCopy, 'build', 'handle-guard'), { recursive: true });
      const devMod = path.join(devCopy, 'src', 'core', 'security', 'win32-handle-guard.ts');
      const devCs = path.join(devCopy, 'resources', 'handle-guard', 'handle-guard.cs');
      const devExe = path.join(devCopy, 'build', 'handle-guard', 'jsll-handle-guard.exe');
      const devMeta = path.join(devCopy, 'build', 'handle-guard', 'jsll-handle-guard.meta.json');
      fs.writeFileSync(devMod, '// dev module\n', 'utf8');
      fs.writeFileSync(path.join(devCopy, 'package.json'), JSON.stringify({ name: 'jiushililu' }), 'utf8');
      fs.writeFileSync(path.join(devCopy, 'scripts', 'build', 'build-handle-guard.mjs'), '// stub\n', 'utf8');
      fs.writeFileSync(devCs, '// valid cs v1\n', 'utf8');
      fs.copyFileSync(realGuardExe, devExe);
      fs.writeFileSync(
        devMeta,
        JSON.stringify({ sourceSha256: sha256(fs.readFileSync(devCs)), exeSha256: sha256(fs.readFileSync(devExe)) }),
        'utf8',
      );
      const devResolved = resolveHandleGuardExecutableWithContextForTest({
        platform: 'win32',
        resourcesPath: null,
        execPath: process.execPath,
        modulePath: devMod,
        allowBuild: false,
      });
      assert.equal(fs.realpathSync.native(devResolved).toLowerCase(), fs.realpathSync.native(devExe).toLowerCase());

      // 篡改源码使其与 meta.sourceSha256 失配 -> 必须拒绝
      fs.writeFileSync(devCs, '// modified cs v2\n', 'utf8');
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: null,
            execPath: process.execPath,
            modulePath: devMod,
            allowBuild: false,
          }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          return e.code === 'UNSUPPORTED' && String(e.message).includes('哈希不一致');
        },
      );

      // 恢复源码但篡改 meta.exeSha256 -> 必须拒绝
      fs.writeFileSync(devCs, '// valid cs v1\n', 'utf8');
      fs.writeFileSync(
        devMeta,
        JSON.stringify({ sourceSha256: sha256(fs.readFileSync(devCs)), exeSha256: '0'.repeat(64) }),
        'utf8',
      );
      assert.throws(
        () =>
          resolveHandleGuardExecutableWithContextForTest({
            platform: 'win32',
            resourcesPath: null,
            execPath: process.execPath,
            modulePath: devMod,
            allowBuild: false,
          }),
        { code: 'UNSUPPORTED' },
      );

      // 8. 即使当前工作目录切换到攻击者伪装目录，正式入口 resolveHandleGuardExecutable() 仍只认受信任模块锚定的真实开发仓
      const realResolvedUnderPoisonedCwd = resolveHandleGuardExecutable();
      assert.equal(
        fs.realpathSync.native(realResolvedUnderPoisonedCwd).toLowerCase(),
        fs.realpathSync.native(path.join(realRepoRoot, 'build', 'handle-guard', 'jsll-handle-guard.exe')).toLowerCase(),
      );
      assert.equal(fs.existsSync(sentinelExecuted), false);

      // 9. Electron 开发态（default_app.asar 且无 app.asar）无论 defaultApp=true 还是 ELECTRON_RUN_AS_NODE 下 defaultApp=false，
      // 均不得误判为正式安装去加载 Electron 发行目录 resources/handle-guard 下的 exe，而应回落受信任开发仓产物；
      // 普通 Node（resourcesPath=null, defaultApp=false）同样走开发仓产物。
      fs.writeFileSync(
        devMeta,
        JSON.stringify({ sourceSha256: sha256(fs.readFileSync(devCs)), exeSha256: sha256(fs.readFileSync(devExe)) }),
        'utf8',
      );
      const electronDevRoot = path.join(tmpRoot, 'electron-dist');
      const electronDevResources = path.join(electronDevRoot, 'resources');
      fs.mkdirSync(path.join(electronDevResources, 'handle-guard'), { recursive: true });
      fs.writeFileSync(path.join(electronDevResources, 'default_app.asar'), 'default-app-asar-stub');
      const decoyElectronGuard = path.join(electronDevResources, 'handle-guard', 'jsll-handle-guard.exe');
      fs.copyFileSync(realGuardExe, decoyElectronGuard);
      const electronExeStub = path.join(electronDevRoot, 'electron.exe');
      fs.writeFileSync(electronExeStub, 'MZ-electron-stub');

      for (const isDefaultApp of [true, false]) {
        const resolvedElectronDev = resolveHandleGuardExecutableWithContextForTest({
          platform: 'win32',
          resourcesPath: electronDevResources,
          execPath: electronExeStub,
          modulePath: devMod,
          defaultApp: isDefaultApp,
          allowBuild: false,
        });
        assert.equal(
          fs.realpathSync.native(resolvedElectronDev).toLowerCase(),
          fs.realpathSync.native(devExe).toLowerCase(),
          `Electron 开发态（defaultApp=${String(isDefaultApp)}）必须命中开发仓产物而非 Electron resources 诱饵`,
        );
        assert.notEqual(fs.realpathSync.native(resolvedElectronDev).toLowerCase(), fs.realpathSync.native(decoyElectronGuard).toLowerCase());
      }

      const resolvedPlainNode = resolveHandleGuardExecutableWithContextForTest({
        platform: 'win32',
        resourcesPath: null,
        execPath: process.execPath,
        modulePath: devMod,
        defaultApp: false,
        allowBuild: false,
      });
      assert.equal(
        fs.realpathSync.native(resolvedPlainNode).toLowerCase(),
        fs.realpathSync.native(devExe).toLowerCase(),
      );
    } finally {
      process.chdir(origCwd);
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      } catch {
        // 忽略 Windows 临时目录清理抖动
      }
    }
  },
);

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
