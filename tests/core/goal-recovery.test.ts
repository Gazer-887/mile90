import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { test, vi } from 'vitest';
import { CoreError, approvalDenied, validationError } from '../../src/core/errors.js';
import type { ProviderPort } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { GoalCheckpoint } from '../../src/shared/contracts.js';
import { killProcessTree } from '../../src/host/process-tree.js';
import { createIsolatedTestContext } from './test-helpers.js';

const checkpointKey = (id: string) => `session:goalCheckpoint:${id}`;

function makeHarness(providerPort: ProviderPort) {
  const ctx = createIsolatedTestContext('jsll-goal-recovery-');
  const storage = new SqliteStorage({ ...ctx, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const service = new SessionService({ storage, providerPort });
  return {
    service, storage,
    start(workspace = ctx.workspaceDir) {
      const { id } = service.createSession({ workspaceRoot: workspace, workMode: 'goal' });
      service.setSessionGoal({ sessionId: id, objective: '核对交付结果', continuation: true, maxRounds: 1 });
      return id;
    },
    close() {
      service.disposeGoalRecovery();
      storage.close();
      ctx.cleanup();
    },
  };
}

test('持续目标按 5、15、30 秒重试，三次耗尽后暂停且只计一个续跑轮次', async () => {
  vi.useFakeTimers();
  const attempts: string[] = [];
  const failures = [
    new Error('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) }),
    new CoreError('PROVIDER_ERROR', 'rate limited', { detail: 'http_429' }),
    new CoreError('PROVIDER_ERROR', 'bad gateway', { detail: 'http_502' }),
    new CoreError('PROVIDER_ERROR', 'still unavailable', { detail: 'http_503' }),
  ];
  const h = makeHarness({
    name: 'goal-retry',
    async *streamTurn(request) {
      attempts.push(request.turnId);
      const failure = failures[attempts.length - 2];
      if (failure) throw failure;
      yield { type: 'text-delta', delta: '首轮有进度' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  try {
    const id = h.start();
    await h.service.send({ sessionId: id, text: '开始', providerId: 'p', modelId: 'm' });
    await vi.advanceTimersByTimeAsync(3_000);
    assert.equal(attempts.length, 2, '首轮成功后确已发起并失败一次自动续行');
    assert.equal(h.storage.getTurn(attempts[1]!)?.status, 'failed');
    assert.equal((h.storage.getAppState(checkpointKey(id)) as GoalCheckpoint).interrupted, true);
    assert.deepEqual(h.service.listInterruptedGoals(), [], '同一运行时的退避不显示冷恢复');
    for (const [index, delay] of [5_000, 15_000, 30_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      assert.equal(attempts.length, index + 2);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(attempts.length, index + 3, `第 ${index + 1} 次到期应发起`);
    }
    assert.equal(new Set(attempts).size, 5);
    const goal = h.storage.getSessionGoal(id);
    assert.equal(goal?.rounds, 1);
    assert.equal(goal?.status, 'paused');
    assert.match(goal?.blockedReason ?? '', /重试上限/);
    const checkpoint = h.storage.getAppState(checkpointKey(id)) as GoalCheckpoint;
    assert.equal(checkpoint.interrupted, false);
    assert.equal(checkpoint.lastTurnId, attempts.at(-1));
    assert.equal(checkpoint.summary, '首轮有进度');
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(attempts.length, 5);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    h.close();
    vi.useRealTimers();
  }
});

test('续行遇到审批拒绝、无效请求、用户停止或卡死后暂停，零退避', async () => {
  vi.useFakeTimers();
  const failures = [
    approvalDenied('临时连接中断 EOF'),
    validationError('临时连接中断 EOF'),
    new CoreError('ABORTED', '用户停止运行'),
    new CoreError('PROVIDER_ERROR', '临时连接中断 EOF', { detail: 'stuck_loop_detected' }),
  ];
  const attempts = new Map<string, number>();
  const h = makeHarness({
    name: 'goal-blocked',
    async *streamTurn(request) {
      const count = (attempts.get(request.sessionId) ?? 0) + 1;
      attempts.set(request.sessionId, count);
      if (count > 1) throw failures[attempts.size - 1];
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  try {
    for (const failure of failures) {
      const id = h.start();
      await h.service.send({ sessionId: id, text: '开始', providerId: 'p', modelId: 'm' });
      await vi.advanceTimersByTimeAsync(3_000);
      assert.equal(attempts.get(id), 2, `${failure.code} 应实际到达自动续跑`);
      const last = h.storage.listTurns(id).at(-1);
      if (failure.code === 'ABORTED') assert.equal(last?.status, 'stopped');
      else assert.equal(last?.error?.code, failure.code);
      assert.equal(h.storage.getSessionGoal(id)?.status, 'paused');
      assert.equal((h.storage.getAppState(checkpointKey(id)) as GoalCheckpoint).interrupted, false);
      await vi.advanceTimersByTimeAsync(60_000);
      assert.equal(attempts.get(id), 2);
      assert.equal(vi.getTimerCount(), 0);
    }
  } finally {
    h.close();
    vi.useRealTimers();
  }
});

test('流等待超时进入退避，切换、停止、删除和销毁均卸载定时器', async () => {
  vi.useFakeTimers();
  const attempts = new Map<string, number>();
  const h = makeHarness({
    name: 'goal-cancel',
    async *streamTurn(request) {
      const count = (attempts.get(request.sessionId) ?? 0) + 1;
      attempts.set(request.sessionId, count);
      if (count > 1) throw new CoreError('PROVIDER_ERROR', 'idle', { detail: 'stream_idle_timeout' });
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  try {
    const pending = async () => {
      const id = h.start();
      await h.service.send({ sessionId: id, text: '开始', providerId: 'p', modelId: 'm' });
      await vi.advanceTimersByTimeAsync(7_000);
      assert.equal(attempts.get(id), 4, '流内续接耗尽后才进入目标退避');
      assert.equal(vi.getTimerCount(), 1);
      assert.equal((h.storage.getAppState(checkpointKey(id)) as GoalCheckpoint).interrupted, true);
      return id;
    };
    const switched = await pending();
    assert.equal(h.service.cancelGoalRetry(switched), true);
    assert.equal(h.service.cancelGoalRetry(switched), false);
    assert.equal(h.storage.getSessionGoal(switched)?.status, 'paused');
    assert.equal(vi.getTimerCount(), 0);
    const stopped = await pending();
    assert.equal(h.service.stop(stopped).stopped, true);
    assert.equal(h.storage.getSessionGoal(stopped)?.status, 'paused');
    assert.equal(vi.getTimerCount(), 0);
    const deleted = await pending();
    assert.equal(h.service.deleteSession({ sessionId: deleted, permanent: true }).deleted, true);
    assert.equal(h.storage.getSession(deleted), null);
    // 缺键时 getAppState 返回 undefined（v22 起永删会显式清掉 goalCheckpoint 键）。
    assert.equal(h.storage.getAppState(checkpointKey(deleted)), undefined);
    assert.equal(vi.getTimerCount(), 0);
    const disposed = await pending();
    h.service.disposeGoalRecovery();
    assert.equal(vi.getTimerCount(), 0);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.deepEqual([...attempts.values()], [4, 4, 4, 4]);
    const restarted = new SessionService({ storage: h.storage });
    assert.deepEqual(restarted.listInterruptedGoals().map(({ sessionId }) => sessionId), [disposed]);
    restarted.disposeGoalRecovery();
  } finally {
    h.close();
    vi.useRealTimers();
  }
});

test('临时故障恢复后验证进度，失败事件触发停止时取消尚未建立的退避', async () => {
  vi.useFakeTimers();
  const calls = new Map<string, number>();
  const h = makeHarness({
    name: 'goal-retry-success',
    async *streamTurn(request) {
      const count = (calls.get(request.sessionId) ?? 0) + 1;
      calls.set(request.sessionId, count);
      if (count === 2) throw new CoreError('PROVIDER_ERROR', 'unavailable', { detail: 'http_503' });
      yield { type: 'text-delta', delta: `第 ${count} 次请求成功` };
      yield { type: 'finish', finishReason: 'stop' };
    },
    async completeOnce(request) {
      return JSON.stringify({ passed: request.sessionId != null && calls.get(request.sessionId) === 3, reason: '核对进度', nextAction: null });
    },
  });
  try {
    const resumed = h.start();
    h.service.setSessionGoal({ sessionId: resumed, objective: '核对交付结果', maxRounds: 2 });
    await h.service.send({ sessionId: resumed, text: '开始', providerId: 'p', modelId: 'm' });
    await vi.advanceTimersByTimeAsync(8_000);
    assert.equal(calls.get(resumed), 3);
    assert.equal(h.storage.getSessionGoal(resumed)?.status, 'done');
    assert.equal(h.storage.getSessionGoal(resumed)?.rounds, 1);
    assert.equal((h.storage.getAppState(checkpointKey(resumed)) as GoalCheckpoint).summary, '第 3 次请求成功');

    const stopped = h.start();
    const stopResults: boolean[] = [];
    const unsubscribe = h.service.subscribe(stopped, (event) => {
      if (event.type === 'turn.failed') stopResults.push(h.service.stop(stopped).stopped);
    });
    try {
      await h.service.send({ sessionId: stopped, text: '开始', providerId: 'p', modelId: 'm' });
      await vi.advanceTimersByTimeAsync(60_000);
      assert.deepEqual(stopResults, [true]);
      assert.equal(calls.get(stopped), 2);
      assert.equal(h.storage.getSessionGoal(stopped)?.status, 'paused');
      assert.equal((h.storage.getAppState(checkpointKey(stopped)) as GoalCheckpoint).interrupted, false);
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      unsubscribe();
    }
  } finally {
    h.close();
    vi.useRealTimers();
  }
});

test('销毁时中止在途目标验证并清理其截止计时器', async () => {
  vi.useFakeTimers();
  const verification = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<string>();
  const h = makeHarness({
    name: 'goal-verification-dispose',
    async *streamTurn() { yield { type: 'finish', finishReason: 'stop' }; },
    async completeOnce(request) {
      assert.ok(request.signal);
      verification.resolve(request.signal);
      return reply.promise;
    },
  });
  try {
    const id = h.start();
    await h.service.send({ sessionId: id, text: '开始', providerId: 'p', modelId: 'm' });
    const signal = await verification.promise;
    assert.equal(signal.aborted, false);
    assert.equal(vi.getTimerCount(), 1);
    h.service.disposeGoalRecovery();
    assert.equal(signal.aborted, true);
    assert.equal(vi.getTimerCount(), 0);
    reply.resolve('{"passed":true,"reason":"迟到的结论","nextAction":null}');
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(h.storage.getSessionGoal(id)?.status, 'active');
    assert.equal(h.storage.listTurns(id).length, 1);
  } finally {
    reply.resolve('');
    h.close();
    vi.useRealTimers();
  }
});

// 子进程直接运行真实 SessionService，并在 provider 流仍挂起时由父进程终止。
const crashFixture = `
  import { registerHooks } from 'node:module';
  const [storageUrl, serviceUrl, dataDir, workspaceRoot] = process.argv.slice(1);
  registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.startsWith('file:') && context.parentURL.endsWith('.ts') &&
        specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  } });
  const { SqliteStorage } = await import(storageUrl);
  const { SessionService } = await import(serviceUrl);
  const storage = new SqliteStorage({ dataDir, workspaceRoots: [workspaceRoot], requireTestMarker: true });
  const sessions = [];
  const service = new SessionService({ storage, providerPort: {
    name: 'crash-fixture',
    async *streamTurn({ sessionId, turnId }) {
      service.recordFileChange({ id: 'change_' + turnId, sessionId, turnId, callId: null,
        path: 'progress.txt', previousPath: null, operation: 'modify', addedLines: 1, removedLines: 0,
        patch: null, beforeHash: null, afterHash: null, isBinary: false, createdAt: new Date().toISOString() });
      yield { type: 'text-delta', delta: ['已保存进度', 'API_KEY=' + 'fixture-' + '137'].join('\\n') };
      sessions.push({ sessionId, turnId });
      if (sessions.length === 2) process.send(sessions);
      await new Promise(() => {});
    },
  } });
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await Promise.all(['待继续', '待忽略'].map((objective) => {
      const { id } = service.createSession({ workspaceRoot, workMode: 'goal', permissionMode: 'readOnly' });
      service.setSessionGoal({ sessionId: id, objective, continuation: true, maxRounds: 1 });
      return service.send({ sessionId: id, text: '开始', providerId: 'p', modelId: 'm' });
    }));
  } finally {
    clearInterval(keepAlive);
    storage.close();
  }
`;

test('真进程崩溃后从 SQLite 发现持续目标，按原权限继续或忽略', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-process-crash-');
  let child: ChildProcess | undefined;
  let storage: SqliteStorage | undefined;
  let service: SessionService | undefined;
  try {
    child = spawn(process.execPath, [
      '--experimental-transform-types', '--input-type=module', '--eval', crashFixture,
      new URL('../../src/core/sqlite-storage.ts', import.meta.url).href,
      new URL('../../src/core/session-service.ts', import.meta.url).href, ctx.dataDir, ctx.workspaceDir,
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const owner = child;
    const exit = once(owner, 'exit');
    const [active] = await Promise.race([
      once(owner, 'message', { signal: AbortSignal.timeout(8_000) }),
      exit.then(([code]) => { throw new Error(`子进程在崩溃测试就绪前退出 ${code}`); }),
    ]);
    const [resumable, ignorable] = active as Array<{ sessionId: string; turnId: string }>;
    assert.ok(resumable && ignorable);
    killProcessTree(owner.pid!);
    await exit;

    const db = new SqliteStorage({ ...ctx, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
    storage = db;
    assert.deepEqual(db.reconcileOrphanRunsOnStartup(), { sessions: 2, turns: 2 });
    service = new SessionService({ storage: db, providerPort: {
      name: 'cold-resume',
      async *streamTurn(request) {
        assert.equal(request.providerId, 'p');
        assert.equal(request.modelId, 'm');
        assert.ok(request.messages.some(({ content }) => content === '本轮权限模式：readOnly'));
        assert.match(String(request.messages.at(-1)?.content), /先用只读工具核实[\s\S]*progress\.txt/);
        yield { type: 'text-delta', delta: '恢复完成' };
        yield { type: 'finish', finishReason: 'stop' };
      },
      async completeOnce() { return '{"passed":true,"reason":"恢复后的交付已验证","nextAction":null}'; },
    } });
    const found = service.listInterruptedGoals();
    assert.equal(found.length, 2, '真实开轮即应持久化中断检查点');
    const checkpoint = found.find(({ sessionId }) => sessionId === resumable.sessionId);
    assert.equal(checkpoint?.lastTurnId, resumable.turnId);
    assert.equal(checkpoint?.rounds, 0);
    assert.deepEqual(checkpoint?.touchedFiles, ['progress.txt']);
    assert.match(checkpoint?.summary ?? '', /已保存进度/);
    assert.doesNotMatch(checkpoint?.summary ?? '', /fixture-137/);

    service.dismissGoalCheckpoint(ignorable.sessionId);
    assert.deepEqual(service.listInterruptedGoals().map(({ sessionId }) => sessionId), [resumable.sessionId]);
    assert.equal(service.resumeGoalCheckpoint(ignorable.sessionId), null);
    assert.equal(db.listTurns(ignorable.sessionId).length, 1);
    assert.deepEqual(service.resumeGoalCheckpoint(resumable.sessionId), checkpoint);
    assert.equal(service.resumeGoalCheckpoint(resumable.sessionId), null);
    await vi.waitFor(() => assert.equal(db.getSessionGoal(resumable.sessionId)?.status, 'done'));
    const latest = db.listTurns(resumable.sessionId).at(-1);
    assert.equal(latest?.status, 'completed');
    assert.deepEqual(service.listInterruptedGoals(), []);
    const finished = db.getAppState(checkpointKey(resumable.sessionId)) as GoalCheckpoint;
    assert.ok(Date.parse(finished.updatedAt) >= Date.parse(latest?.endedAt ?? ''));
    assert.deepEqual(finished, {
      ...checkpoint, lastTurnId: latest?.id, summary: '恢复完成', interrupted: false,
      updatedAt: finished.updatedAt,
    });
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      killProcessTree(child.pid);
      await exit;
    }
    service?.disposeGoalRecovery();
    storage?.close();
    ctx.cleanup();
  }
}, 12_000);
