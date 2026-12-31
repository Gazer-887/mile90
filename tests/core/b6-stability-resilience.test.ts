import fs from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once, getEventListeners } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import { PersistentShellPool } from '../../src/core/tools/persistent-shell.js';
import { MemoryService } from '../../src/core/memory/memory-service.js';
import { EFFECTIVENESS_STATE_KEY, MemoryEffectivenessStore } from '../../src/core/memory/ace-effectiveness.js';
import { createIsolatedTestContext, MutableClock } from './test-helpers.js';

function retryCleanup(action: () => void): void {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      action();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '') || attempt >= 10) throw error;
      Atomics.wait(sleeper, 0, 0, 25);
    }
  }
}

function removeFixture(path: string): void {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    retryCleanup(() => fs.unlinkSync(path));
    return;
  }
  for (const name of fs.readdirSync(path)) removeFixture(join(path, name));
  retryCleanup(() => fs.rmdirSync(path));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function fixture() {
  const { rootDir, dataDir, workspaceDir } = createIsolatedTestContext('jsll-b6-sec-db-');
  const dbPath = join(dataDir, 'stress.db');
  const clock = new MutableClock();
  const handles = new Set<SqliteStorage>();
  let disposed = false;
  function open() {
    if (disposed) throw new Error('fixture already disposed');
    const db = new SqliteStorage({ dataDir, dbPath, clock, workspaceRoots: [workspaceDir], requireTestMarker: true });
    handles.add(db);
    return db;
  }
  function close(db: SqliteStorage) {
    if (!handles.delete(db)) return;
    db.close();
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const db of [...handles]) close(db);
    removeFixture(rootDir);
  };
  return { open, close, clock, dbPath, workspaceRoot: workspaceDir, [Symbol.dispose]: dispose };
}

function writeTurn(db: SqliteStorage, sessionId: string, id: string) {
  db.createTurn({ id, sessionId, providerId: 'offline', modelId: 'fixture' });
  db.upsertMessage({ id: 'message-' + id, sessionId, turnId: id, role: 'user', content: id, status: 'completed' });
}

test('两个连接交错写入并交叉读取，关闭重开后逐条对账及检查外键', () => {
  using ctx = fixture();
  const writers = [ctx.open(), ctx.open()];
  const sessions = Array.from({ length: 12 }, (_, i) =>
    writers[i % 2].createSession({ workspaceRoot: ctx.workspaceRoot, title: '会话' + i }));
  const memories: string[] = [];
  for (let i = 0; i < 240; i++) {
    ctx.clock.advanceMs(5);
    const writer = (i + Math.floor(i / sessions.length)) % 2;
    const db = writers[writer];
    const sessionId = sessions[i % sessions.length].id;
    writeTurn(db, sessionId, 'turn-' + i);
    const entry = db.saveMemoryEntryRecord({
      title: '记录' + i, layer: 'playbook', summary: 'SQLite migration ' + i, scope: 'global',
    });
    memories.push(entry.id);
    db.setAppState('stress-' + i, { sessionId, entryId: entry.id });
    expect(writers[1 - writer].getAppState('stress-' + i)).toEqual({ sessionId, entryId: entry.id });
  }
  writers.forEach(ctx.close);
  const db = ctx.open();
  expect(db.listSessions()).toHaveLength(12);
  for (const [index, session] of sessions.entries()) {
    const ids = Array.from({ length: 20 }, (_, k) => 'turn-' + (index + sessions.length * k));
    expect(db.listTurns(session.id).map(t => t.id).sort()).toEqual([...ids].sort());
    expect(db.listMessages(session.id).map(m => [m.turnId, m.content])).toEqual(ids.map(id => [id, id]));
  }
  expect(new Set(memories).size).toBe(240);
  for (const [i, entryId] of memories.entries()) {
    expect(db.getMemoryEntry(entryId)?.title).toBe('记录' + i);
    expect(db.getAppState('stress-' + i)).toEqual({ sessionId: sessions[i % sessions.length].id, entryId });
  }
  ctx.close(db);
  const probe = new DatabaseSync(ctx.dbPath, { readOnly: true });
  try {
    expect(probe.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(probe.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    probe.close();
  }
});

test('运行中关闭连接，活租约阻止抢占，到期接管只回收中断轮次', () => {
  using ctx = fixture();
  const db = ctx.open();
  const { id: sessionId } = db.createSession({ title: '中断', workspaceRoot: ctx.workspaceRoot });
  const lease = { sessionId, holderProcessId: 'first', leaseToken: 'old', ttlMs: 5000 };
  expect(db.acquireSessionLease(lease).acquired).toBe(true);
  writeTurn(db, sessionId, 'pending');
  db.updateSessionStatus(sessionId, 'running', 'pending');
  db.saveDraft(sessionId, '下一轮未发送');
  ctx.close(db);
  const next = ctx.open();
  const replacement = { ...lease, holderProcessId: 'second', leaseToken: 'new' };
  expect(next.acquireSessionLease(replacement).acquired).toBe(false);
  expect(next.getSession(sessionId)?.activeTurnId).toBe('pending');
  ctx.clock.advanceMs(5001);
  expect(next.acquireSessionLease(replacement)).toMatchObject({ acquired: true, recoveredStaleRun: true });
  expect(next.releaseSessionLease(lease)).toBe(false);
  expect(next.getSessionLease(sessionId)?.holderProcessId).toBe('second');
  expect(next.listTurns(sessionId)).toMatchObject([{ status: 'failed', error: { detail: 'CRASH_RECOVERY' } }]);
  const service = new SessionService({ storage: next, processId: 'second', clock: ctx.clock });
  expect(service.getSession(sessionId)).toMatchObject({ draftText: '下一轮未发送', activeTurnId: null });
  expect(next.listMessages(sessionId)).toMatchObject([{ content: 'pending', status: 'completed' }]);
  expect(next.releaseSessionLease(replacement)).toBe(true);
  expect(next.getSessionLease(sessionId)).toBeNull();
});

test('常驻命令池释放时中止在途调用，子进程退出并移除流监听', async () => {
  using ctx = fixture();
  // 只启动读到 EOF 即退出的 Node 夹具，不执行传入的命令文本。
  const stop = vi.fn((pid: number) => {
    if (pid !== child?.pid) return false;
    child.stdin.end();
    return true;
  });
  const pool = new PersistentShellPool(stop);
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    await pool.use('fixture', 'bash', {}, undefined, async (session, signal) => {
      const run = session.run({ executable: process.execPath, args: ['-e', 'process.stdin.resume()'] },
        'pwd', ctx.workspaceRoot, 10000);
      const worker = pool['sessions'].get('fixture')!.shell!.child;
      child = worker;
      const closed = once(worker, 'close');
      const aborted = expect(run).rejects.toMatchObject({ code: 'ABORTED' });
      try {
        await once(worker, 'spawn');
        expect(worker.exitCode).toBeNull();
        expect(getEventListeners(signal, 'abort')).toHaveLength(1);
        expect(worker.stdout.listenerCount('data')).toBeGreaterThan(0);
        pool.dispose();
        expect(signal.aborted).toBe(true);
        expect(stop).toHaveBeenCalledWith(worker.pid);
        expect(pool['sessions'].size).toBe(0);
        await aborted;
        expect(getEventListeners(signal, 'abort')).toHaveLength(0);
        expect(worker.stdout.listenerCount('data')).toBe(0);
        expect(worker.stderr.listenerCount('data')).toBe(0);
      } finally {
        pool.dispose();
        await closed;
      }
      expect(worker.exitCode).toBe(0);
    });
  } finally {
    pool.dispose();
  }
});

test('效果账本分别触发数量、UTF-8 字节和单条超限淘汰，保留早期有害与确认记录', () => {
  using ctx = fixture();
  const db = ctx.open();
  const store = new MemoryEffectivenessStore(db, () => ctx.clock.nowIso());
  store.recordMany([{ entryId: 'risk', outcome: 'harmful' },
    { entryId: 'confirmed', outcome: 'adopted', userConfirmed: true }]);
  ctx.clock.advanceMs(100);
  function check() {
    const raw = db.getAppState(EFFECTIVENESS_STATE_KEY);
    const records = store.read();
    expect(raw).toHaveLength(records.size);
    expect(records.size).toBeLessThanOrEqual(2000);
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThanOrEqual(900000);
    expect(records.get('risk')?.harmful).toBe(1);
    expect(records.get('confirmed')?.userConfirmed).toBe(true);
    return records;
  }
  store.recordMany(Array.from({ length: 2500 }, (_, i) => ({ entryId: 'r' + i, outcome: 'recalled' as const })));
  expect(check().size).toBe(2000);
  ctx.clock.advanceMs(100);
  store.recordMany(Array.from({ length: 80 }, (_, i) => ({
    entryId: 'big' + i, outcome: 'recalled' as const, environmentFingerprint: '字'.repeat(6000),
  })));
  const large = check();
  expect(large.size).toBeLessThan(80);
  expect(large.get('big79')?.environmentFingerprint).toHaveLength(6000);
  store.record({ entryId: 'oversized', outcome: 'recalled', environmentFingerprint: '字'.repeat(360000) });
  expect(check().has('oversized')).toBe(false);
});

test('260 轮真实召回淘汰最旧项，释放清空缓存、监听和空闲计时器并中止后台工作', async () => {
  using ctx = fixture();
  const storage = ctx.open();
  const session = storage.createSession({ workspaceRoot: ctx.workspaceRoot, title: '长任务' });
  const entry = storage.saveMemoryEntryRecord({
    title: '迁移步骤', summary: 'migration SQLite', tags: ['migration', 'SQLite'], scope: 'global', layer: 'playbook',
  });
  storage.updateMemoryConfig({ dreamEnabled: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const baseline = vi.getTimerCount();
    const memory = new MemoryService({ storage });
    try {
      const signal = memory['shutdownAbortController'].signal;
      const calls = vi.fn();
      const unsubscribe = memory.subscribe(calls);
      expect(memory['listeners'].size).toBe(1);
      expect(signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBeGreaterThan(baseline);
      const cache = memory['recalledByTurn'];
      for (let i = 0; i < 260; i++) {
        const turnId = 'long-' + i;
        expect(memory.buildDynamicTail({ session, turnId, userText: 'migration SQLite', isFirstTurn: false }))
          .toContain(entry.title);
        expect(cache.size).toBe(Math.min(i + 1, 200));
        expect(cache.get(JSON.stringify([session.id, turnId]))).toContain(entry.id);
      }
      expect(cache.has(JSON.stringify([session.id, 'long-59']))).toBe(false);
      expect(cache.has(JSON.stringify([session.id, 'long-60']))).toBe(true);
      memory.dispose();
      expect(signal.aborted).toBe(true);
      expect(cache.size).toBe(0);
      expect(memory['listeners'].size).toBe(0);
      expect(memory['pendingRecallBySession'].size).toBe(0);
      expect(memory['staticPrefixCache'].size).toBe(0);
      expect(vi.getTimerCount()).toBe(baseline);
      calls.mockClear();
      vi.advanceTimersByTime(86400000);
      await memory.flushBackgroundTasks();
      expect(calls).not.toHaveBeenCalled();
      unsubscribe();
    } finally {
      memory.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
});

test('子进程持写锁未提交即被强杀后 WAL 回滚无死锁，已提交数据完整且可继续写', async () => {
  using ctx = fixture();
  const seed = ctx.open();
  const session = seed.createSession({ workspaceRoot: ctx.workspaceRoot, title: '崩溃前会话' });
  seed.setAppState('before-crash', { ok: true });
  ctx.close(seed);

  const script = [
    "const { DatabaseSync } = require('node:sqlite');",
    'const db = new DatabaseSync(process.argv[1]);',
    'db.exec("CREATE TABLE IF NOT EXISTS b6_crash_probe (v TEXT)")',
    'db.exec("BEGIN IMMEDIATE")',
    'db.prepare("INSERT INTO b6_crash_probe (v) VALUES (?)").run("uncommitted-dirty")',
    'process.stdout.write("LOCKED\\n")',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script, ctx.dbPath], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  try {
    await withTimeout(new Promise<void>((resolve, reject) => {
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        if (buf.includes('LOCKED')) resolve();
      });
      child.once('exit', code => reject(new Error('child exited before lock: ' + code + ' ' + stderr)));
    }), 8000, 'child did not acquire write lock');
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');
    const [code, signal] = await withTimeout(closed, 8000, 'child did not close after SIGKILL');
    expect(code === 0 && signal === null).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  }

  const reopened = ctx.open();
  const raw = new DatabaseSync(ctx.dbPath);
  try {
    const dirty = raw.prepare('SELECT count(*) AS n FROM b6_crash_probe').get() as { n: number };
    expect(Number(dirty.n)).toBe(0);
    raw.exec('DROP TABLE b6_crash_probe');
    expect(raw.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    raw.close();
  }
  expect(reopened.getSession(session.id)?.title).toBe('崩溃前会话');
  expect(reopened.getAppState('before-crash')).toEqual({ ok: true });
  const after = reopened.createSession({ workspaceRoot: ctx.workspaceRoot, title: '恢复后可写' });
  expect(reopened.getSession(after.id)?.title).toBe('恢复后可写');
});

test('命令池在进程树终止返回失败时以 SIGKILL 兜底杀掉不响应 stdin 关闭的常驻子进程', async () => {
  using ctx = fixture();
  const killTree = vi.fn((_pid: number) => false);
  const pool = new PersistentShellPool(killTree);
  let worker: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<unknown> | undefined;
  try {
    await pool.use('stubborn', 'bash', {}, undefined, async (session, signal) => {
      const run = session.run(
        { executable: process.execPath, args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'] },
        'pwd', ctx.workspaceRoot, 15000,
      );
      const aborted = expect(run).rejects.toMatchObject({ code: 'ABORTED' });
      worker = pool['sessions'].get('stubborn')!.shell!.child;
      closed = once(worker, 'close');
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(worker!.exitCode).toBeNull();
      expect(worker!.signalCode).toBeNull();
      expect(getEventListeners(signal, 'abort')).toHaveLength(1);
      pool.dispose();
      expect(signal.aborted).toBe(true);
      expect(killTree).toHaveBeenCalledWith(worker!.pid);
      expect(killTree.mock.results.some(r => r.value === false)).toBe(true);
      expect(pool['sessions'].size).toBe(0);
      await aborted;
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      expect(worker.stdout.listenerCount('data')).toBe(0);
      expect(worker.stderr.listenerCount('data')).toBe(0);
      await withTimeout(closed!, 4000, 'stubborn child survived pool.dispose');
      expect(worker.killed).toBe(true);
      expect(worker.exitCode !== null || worker.signalCode !== null).toBe(true);
    });
  } finally {
    pool.dispose();
    if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    if (closed) await Promise.race([closed.catch(() => undefined), new Promise(r => setTimeout(r, 1000))]);
  }
});

test('效果账本超条数上限时保住最旧保护记录，且同优先级精确先删最旧普通记录', () => {
  using ctx = fixture();
  const db = ctx.open();
  const store = new MemoryEffectivenessStore(db, () => ctx.clock.nowIso());
  store.recordMany([
    { entryId: 'protected-earliest', outcome: 'adopted', userConfirmed: true },
    ...Array.from({ length: 600 }, (_, i) => ({ entryId: 'early-' + i, outcome: 'recalled' as const })),
  ]);
  ctx.clock.advanceMs(1000);
  store.recordMany(Array.from({ length: 1500 }, (_, i) => ({ entryId: 'late-' + i, outcome: 'recalled' as const })));
  const records = store.read();
  expect(records.size).toBe(2000);
  expect(records.get('protected-earliest')?.userConfirmed).toBe(true);
  expect(records.has('early-0')).toBe(false);
  expect(records.has('early-100')).toBe(false);
  expect(records.has('early-101')).toBe(true);
  expect(records.has('early-599')).toBe(true);
  expect(records.has('late-0')).toBe(true);
  expect(records.has('late-1499')).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(db.getAppState(EFFECTIVENESS_STATE_KEY)), 'utf8')).toBeLessThanOrEqual(900000);
});

test('效果账本字节软上限在 1 MiB 存储硬顶前主动淘汰旧项为新记录腾空间', () => {
  using ctx = fixture();
  const db = ctx.open();
  const store = new MemoryEffectivenessStore(db, () => ctx.clock.nowIso());
  store.recordMany(Array.from({ length: 2000 }, (_, i) => ({ entryId: 'base-' + i, outcome: 'recalled' as const })));
  expect(store.read().size).toBe(2000);
  ctx.clock.advanceMs(1000);
  store.recordMany(Array.from({ length: 40 }, (_, i) => ({
    entryId: 'mid-' + i, outcome: 'recalled' as const, environmentFingerprint: '字'.repeat(2150),
  })));
  const records = store.read();
  const bytes = Buffer.byteLength(JSON.stringify(db.getAppState(EFFECTIVENESS_STATE_KEY)), 'utf8');
  expect(bytes).toBeLessThanOrEqual(900000);
  expect(records.size).toBeLessThan(2000);
  expect(records.size).toBeGreaterThan(1000);
  expect(records.get('mid-39')?.environmentFingerprint).toHaveLength(2150);
});
