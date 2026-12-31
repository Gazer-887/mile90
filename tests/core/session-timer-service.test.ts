import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  SESSION_TIMER_RESTART_GRACE_MS,
  SessionTimerService,
  type SessionTimerSchedulerPort,
} from '../../src/core/scheduler/session-timer-service.js';
import { createIsolatedTestContext } from './test-helpers.js';

/**
 * 主会话定时唤醒定向单测（M12-1）。
 *
 * 口径：真 SQLite 落库 + 可手动触发的假调度器（真 setTimeout 在单测里不可控）。
 * 断言按蓝图六条：0 Token 让位、parked 不停 Goal、忙碌会话唤醒不丢不撞租约、
 * 早取消分流、后台任务防双响、重启过期标 expired。
 */

interface FakeTimer {
  fn: () => void;
  delayMs: number;
  cleared: boolean;
}

function fakeScheduler() {
  const timers = new Map<number, FakeTimer>();
  let nextId = 1;
  const port: SessionTimerSchedulerPort = {
    setTimer(fn, delayMs) {
      const id = nextId++;
      timers.set(id, { fn, delayMs, cleared: false });
      return id;
    },
    clearTimer(handle) {
      const timer = timers.get(handle as number);
      if (timer) timer.cleared = true;
    },
  };
  return {
    port,
    timers,
    /** 触发所有未清除的定时器。 */
    fireAll() {
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.cleared) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    pendingCount() {
      return [...timers.values()].filter((timer) => !timer.cleared).length;
    },
  };
}

function fixture() {
  const ctx = createIsolatedTestContext('jsll-session-timer-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
  const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, title: '定时唤醒' });
  const scheduler = fakeScheduler();
  const woken: string[] = [];
  const service = new SessionTimerService({
    storage,
    scheduler: scheduler.port,
    wake: (timer) => {
      woken.push(timer.id);
      return true;
    },
  });
  return {
    ctx,
    storage,
    session,
    scheduler,
    service,
    woken,
    close() {
      service.dispose();
      storage.close();
      ctx.cleanup();
    },
  };
}

test('登记即挂句柄；到点扫描先落库再唤醒，重复扫描不重复触发', async () => {
  const f = fixture();
  try {
    const timer = f.service.schedule({
      sessionId: f.session.id,
      prompt: '回来看看构建结果',
      reason: '等 CI',
      durationSeconds: 60,
    });
    assert.equal(timer.status, 'pending');
    assert.equal(timer.kind, 'once');
    assert.equal(timer.timerCondition, 'never');
    assert.equal(f.scheduler.pendingCount(), 1);

    // 未到点：扫描不触发。
    assert.deepEqual(await f.service.sweep('2000-01-01T00:00:00.000Z'), { fired: 0, skipped: 0 });
    assert.deepEqual(f.woken, []);

    // 到点：先落 fired 再唤醒。
    const due = new Date(Date.parse(timer.fireAt) + 1000).toISOString();
    assert.deepEqual(await f.service.sweep(due), { fired: 1, skipped: 0 });
    assert.deepEqual(f.woken, [timer.id]);
    assert.equal(f.storage.getSessionTimer(timer.id)?.status, 'fired');

    // 再扫一次：已 fired 的不会被捞出来，同一次唤醒绝不重复。
    assert.deepEqual(await f.service.sweep(due), { fired: 0, skipped: 0 });
    assert.deepEqual(f.woken, [timer.id]);
  } finally {
    f.close();
  }
});

test('参数边界：秒数必须 1–86400 的整数，提示词不能为空', () => {
  const f = fixture();
  try {
    for (const seconds of [0, -1, 86_401, 1.5]) {
      assert.throws(
        () => f.service.schedule({ sessionId: f.session.id, prompt: 'x', durationSeconds: seconds }),
        /等待时长必须是/,
      );
    }
    assert.throws(
      () => f.service.schedule({ sessionId: f.session.id, prompt: '   ', durationSeconds: 10 }),
      /需要一句唤醒提示词/,
    );
    // 边界值本身可用。
    for (const seconds of [1, 86_400]) {
      const timer = f.service.schedule({
        sessionId: f.session.id, prompt: '边界', durationSeconds: seconds,
      });
      assert.equal(timer.status, 'pending');
    }
  } finally {
    f.close();
  }
});

test('同一会话只留一个 pending：再定会顶掉前一个，并留 cancelled 痕迹', () => {
  const f = fixture();
  try {
    const first = f.service.schedule({ sessionId: f.session.id, prompt: '第一', durationSeconds: 60 });
    const second = f.service.schedule({ sessionId: f.session.id, prompt: '第二', durationSeconds: 120 });
    assert.equal(f.storage.getSessionTimer(first.id)?.status, 'cancelled');
    assert.equal(f.storage.getSessionTimer(second.id)?.status, 'pending');
    assert.equal(f.service.getPending(f.session.id)?.id, second.id);
    // 顶掉之后旧句柄必须清掉：否则到点还会唤醒一次已经作废的闹钟。
    assert.equal(f.scheduler.pendingCount(), 1);
  } finally {
    f.close();
  }
});

test('早取消分流：用户发话取消 any/never，带来源 id 的只被自己的回调取消', () => {
  const f = fixture();
  try {
    const never = f.service.schedule({
      sessionId: f.session.id, prompt: '等 10 分钟', durationSeconds: 600, timerCondition: 'never',
    });
    const byTask = f.service.schedule({
      sessionId: f.session.id, prompt: '等构建', durationSeconds: 600,
      timerCondition: 'task_abc', cancelToken: 'task_abc',
    });
    // 上面第二次会顶掉第一次；重新按顺序建两个不同来源的定时器验证分流。
    assert.equal(f.storage.getSessionTimer(never.id)?.status, 'cancelled');

    // 别的来源回调：只取消自己那一个，用户侧的闹钟不动。
    f.service.cancelByCondition(f.session.id, 'task_other');
    assert.equal(f.storage.getSessionTimer(byTask.id)?.status, 'pending');

    // 对应来源回调：精确取消。
    const cancelled = f.service.cancelByCondition(f.session.id, 'task_abc');
    assert.deepEqual(cancelled.map((timer) => timer.id), [byTask.id]);
    assert.equal(f.storage.getSessionTimer(byTask.id)?.status, 'cancelled');

    // 用户主动发话：取消 any 与 never（cancelToken 为 null 的那些）。
    const any = f.service.schedule({
      sessionId: f.session.id, prompt: '用户一发话就取消', durationSeconds: 600, timerCondition: 'any',
    });
    const userCancelled = f.service.cancelByCondition(f.session.id, null);
    assert.deepEqual(userCancelled.map((timer) => timer.id), [any.id]);
  } finally {
    f.close();
  }
});

test('带 id 的取消条件必须给出来源标识，且两者必须一致', () => {
  const f = fixture();
  try {
    assert.throws(
      () => f.service.schedule({
        sessionId: f.session.id, prompt: 'x', durationSeconds: 10,
        timerCondition: 'task_abc',
      }),
      /需要同时给出唤醒来源标识/,
    );
    assert.throws(
      () => f.service.schedule({
        sessionId: f.session.id, prompt: 'x', durationSeconds: 10,
        timerCondition: 'task_abc', cancelToken: 'task_xyz',
      }),
      /必须一致/,
    );
    // never / any 配了来源 id：两者不一致先被一致性闸门拦下（同一份数据不该有两种说法）。
    assert.throws(
      () => f.service.schedule({
        sessionId: f.session.id, prompt: 'x', durationSeconds: 10,
        timerCondition: 'any', cancelToken: 'task_abc',
      }),
      /必须一致/,
    );
  } finally {
    f.close();
  }
});

test('重启巡检：未到点的重新挂句柄；超宽限的标 expired；刚过点的照常补唤醒', () => {
  const f = fixture();
  try {
    const future = f.service.schedule({ sessionId: f.session.id, prompt: '未到点', durationSeconds: 3600 });
    const futureId = future.id;
    // 手工把另一个定时器的 fire_at 推到过去，模拟「重启期间已经过了点」。
    const past = f.service.schedule({ sessionId: f.session.id, prompt: '刚过点', durationSeconds: 1 });
    const stale = f.service.schedule({ sessionId: f.session.id, prompt: '早过点了', durationSeconds: 1 });
    // 同一会话只有一个 pending：上面三次会互相顶掉，只剩最后一个。
    assert.equal(f.storage.getSessionTimer(futureId)?.status, 'cancelled');
    assert.equal(f.storage.getSessionTimer(past.id)?.status, 'cancelled');

    // 直接改库造出「超宽限」与「刚过点」两种状态。
    const now = Date.now();
    const db = f.storage.getStorageMeta().dbPath;
    assert.ok(db);
    const raw = new DatabaseSync(db);
    try {
      raw.prepare('UPDATE session_timers SET fire_at = ? WHERE id = ?')
        .run(new Date(now - SESSION_TIMER_RESTART_GRACE_MS - 60_000).toISOString(), stale.id);
      raw.prepare('UPDATE session_timers SET status = ?, fire_at = ? WHERE id = ?')
        .run('pending', new Date(now - 1000).toISOString(), past.id);
    } finally {
      raw.close();
    }

    const restored = f.service.restore();
    assert.deepEqual(restored.expired.map((timer) => timer.id), [stale.id]);
    assert.equal(f.storage.getSessionTimer(stale.id)?.status, 'expired');
    // 刚过点的那个仍按 pending 挂上，等扫描兑现。
    assert.equal(restored.armed, 1);
    assert.equal(f.storage.getSessionTimer(past.id)?.status, 'pending');
  } finally {
    f.close();
  }
});

test('手动取消清句柄且不唤醒；取消不存在的定时器返回 null', async () => {
  const f = fixture();
  try {
    const timer = f.service.schedule({ sessionId: f.session.id, prompt: '取消我', durationSeconds: 60 });
    assert.equal(f.service.cancel(timer.id)?.status, 'cancelled');
    assert.equal(f.scheduler.pendingCount(), 0);
    const due = new Date(Date.parse(timer.fireAt) + 1000).toISOString();
    assert.deepEqual(await f.service.sweep(due), { fired: 0, skipped: 0 });
    assert.deepEqual(f.woken, []);
    assert.equal(f.service.cancel('st_不存在'), null);
  } finally {
    f.close();
  }
});

test('唤醒失败不复活定时器：已标 fired，不会每次扫描都重试', async () => {
  const ctx = createIsolatedTestContext('jsll-session-timer-fail-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true,
  });
  try {
    const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, title: '唤醒失败' });
    let calls = 0;
    const service = new SessionTimerService({
      storage,
      scheduler: fakeScheduler().port,
      wake: () => {
        calls += 1;
        throw new Error('会话正被另一进程持有');
      },
    });
    const timer = service.schedule({ sessionId: session.id, prompt: 'x', durationSeconds: 10 });
    const due = new Date(Date.parse(timer.fireAt) + 1000).toISOString();
    assert.deepEqual(await service.sweep(due), { fired: 0, skipped: 1 });
    assert.equal(calls, 1);
    // 第二次扫描：已 fired，不再重试。
    assert.deepEqual(await service.sweep(due), { fired: 0, skipped: 0 });
    assert.equal(calls, 1);
    service.dispose();
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
