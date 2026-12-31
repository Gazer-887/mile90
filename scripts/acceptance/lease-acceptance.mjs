// 跨进程写入租约互斥验收：用真实操作系统进程访问同一 SQLite 库，
// 覆盖「持有中互斥 / 围栏写入（合法令牌可写、伪造令牌被拒且不篡夺）/ 持有者崩溃后按 TTL 回收 / 同刻竞争唯一胜出」。
// 不依赖模型与网络，可重复、零费用；与桌面/CLI 共用同一 storage 与租约实现（out/core/sqlite-storage.js）。
// 前置：需先构建 out/（npm run build:cli 或 build）。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentFile = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);
const rootDir = path.resolve(currentDir, '..', '..');
const storageModuleUrl = pathToFileURL(
  path.join(rootDir, 'out', 'core', 'sqlite-storage.js'),
).href;
const TEST_MARKER = '.jiushililu-test-dir';

function parseArgs(argv) {
  const out = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq === -1) out[raw.slice(2)] = true;
    else out[raw.slice(2, eq)] = raw.slice(eq + 1);
  }
  return out;
}

function emit(prefix, payload) {
  process.stdout.write(`${prefix} ${JSON.stringify(payload)}\n`);
}

async function runWorker(role, args) {
  const { SqliteStorage } = await import(storageModuleUrl);
  const storage = new SqliteStorage({ dataDir: args['data-dir'], requireTestMarker: true });
  const sessionId = args.session;
  const processId = `worker_${role}_${process.pid}`;
  const leaseToken = `token_${processId}`;
  const ttlMs = Number(args.ttl ?? 6000);

  if (role === 'hold') {
    const res = storage.acquireSessionLease({ sessionId, holderProcessId: processId, leaseToken, ttlMs });
    emit('RESULT', {
      role, processId, leaseToken, acquired: res.acquired,
      conflictHolder: res.acquired ? null : res.conflict.holderProcessId,
    });
    if (!res.acquired) { storage.close(); return 3; }
    if (args['exit-now']) { storage.close(); return 0; } // 模拟崩溃：不释放、不心跳
    const timer = setInterval(() => {
      storage.heartbeatSessionLease({ sessionId, leaseToken, ttlMs });
    }, 300);
    timer.unref?.();
    await new Promise((r) => setTimeout(r, Number(args.hold ?? 3000)));
    clearInterval(timer);
    emit('RELEASED', { role, processId, released: storage.releaseSessionLease({ sessionId, leaseToken }) });
    storage.close();
    return 0;
  }

  if (role === 'try') {
    const res = storage.acquireSessionLease({ sessionId, holderProcessId: processId, leaseToken, ttlMs });
    emit('RESULT', {
      role, processId, leaseToken, acquired: res.acquired,
      conflictHolder: res.acquired ? null : res.conflict.holderProcessId,
    });
    if (res.acquired) storage.releaseSessionLease({ sessionId, leaseToken });
    storage.close();
    return 0;
  }

  throw new Error(`未知角色：${role}`);
}

function spawnWorker(role, args) {
  const child = spawn(
    process.execPath,
    [currentFile, `--role=${role}`, `--data-dir=${args.dataDir}`, `--session=${args.sessionId}`,
      `--ttl=${args.ttl ?? 6000}`, `--hold=${args.hold ?? 3000}`, ...(args.exitNow ? ['--exit-now'] : [])],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const rl = readline.createInterface({ input: child.stdout });
  const resultPromise = new Promise((resolve, reject) => {
    let settled = false;
    rl.on('line', (line) => {
      if (line.startsWith('RESULT ')) { settled = true; resolve(JSON.parse(line.slice('RESULT '.length))); }
    });
    child.on('exit', () => { if (!settled) reject(new Error(`worker ${role} 退出前未输出 RESULT`)); });
    child.on('error', reject);
  });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, result: resultPromise, exited };
}

async function main() {
  assert.ok(fs.existsSync(path.join(rootDir, 'out', 'core', 'sqlite-storage.js')), '需先构建 out/（npm run build:cli）');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-lease-accept-'));
  const dataDir = path.join(tmpRoot, 'data');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'lease-accept\n', 'utf8');

  const { SqliteStorage } = await import(storageModuleUrl);
  const parent = new SqliteStorage({ dataDir, requireTestMarker: true });
  const children = [];
  const start = (role, opts) => {
    const h = spawnWorker(role, opts);
    children.push(h.child);
    return h;
  };

  try {
    const sessionId = parent.createSession({
      title: 'lease-acceptance', workspaceRoot: workspaceDir, permissionMode: 'readOnly',
    }).id;

    // S1：持有中互斥 + 围栏写入（合法令牌可写、伪造令牌被拒且不篡夺）+ 释放后接管
    const a = start('hold', { dataDir, sessionId, ttl: 6000, hold: 3500 });
    const aResult = await a.result;
    assert.equal(aResult.acquired, true, 'S1: 首进程应成功获取租约');

    const b = start('try', { dataDir, sessionId });
    const bResult = await b.result;
    assert.equal(bResult.acquired, false, 'S1: 持有期间第二进程必须被拒绝');
    assert.equal(bResult.conflictHolder, aResult.processId, 'S1: 冲突应指向真实持有进程');

    assert.equal(
      parent.withSessionLease(sessionId, aResult.leaseToken, () => 'ok'),
      'ok',
      'S1: 持有者令牌的围栏写入应放行',
    );
    assert.throws(
      () => parent.withSessionLease(sessionId, 'forged-token', () => 0),
      (err) => err?.code === 'LEASE_CONFLICT',
      'S1: 伪造令牌的围栏写入必须抛出 LEASE_CONFLICT',
    );
    assert.equal(
      parent.getSessionLease(sessionId).holderProcessId,
      aResult.processId,
      'S1: 伪造写入不得篡夺租约',
    );

    await a.exited;
    const cResult = await start('try', { dataDir, sessionId }).result;
    assert.equal(cResult.acquired, true, 'S1: 持有者释放后，另一进程应可接管');

    // S2：持有者崩溃（不释放、不心跳）后，租约按 TTL 到期被回收
    const d = start('hold', { dataDir, sessionId, ttl: 2000, exitNow: true });
    const dResult = await d.result;
    assert.equal(dResult.acquired, true, 'S2: 崩溃模拟前应先获取租约');
    await d.exited;

    const eResult = await start('try', { dataDir, sessionId }).result;
    assert.equal(eResult.acquired, false, 'S2: TTL 未到期前，崩溃残留租约仍应互斥');

    await new Promise((r) => setTimeout(r, 2400));
    const fResult = await start('try', { dataDir, sessionId }).result;
    assert.equal(fResult.acquired, true, 'S2: TTL 到期后，残留租约应可被接管');

    // S3：同刻竞争，恰好一方胜出，且败者冲突指向胜者
    const g = start('hold', { dataDir, sessionId, ttl: 3000, hold: 1500 });
    const h = start('hold', { dataDir, sessionId, ttl: 3000, hold: 1500 });
    const [gRes, hRes] = await Promise.all([g.result, h.result]);
    const winner = [gRes, hRes].find((r) => r.acquired);
    const loser = [gRes, hRes].find((r) => !r.acquired);
    assert.ok(winner && loser, 'S3: 同刻竞争必须恰好一方获得租约');
    assert.equal(loser.conflictHolder, winner.processId, 'S3: 败者冲突应指向胜者');
    await Promise.all([g.exited, h.exited]);

    console.log('[lease-acceptance] 跨进程写入租约互斥验收全部通过：S1 互斥+围栏(合法放行/伪造拒绝)+接管 / S2 崩溃回收 / S3 竞争唯一胜出。');
  } finally {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    parent.close();
    await new Promise((r) => setTimeout(r, 200));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); break; } catch { /* retry */ }
    }
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.role) {
  process.exit(await runWorker(args.role, args));
} else {
  await main();
}
