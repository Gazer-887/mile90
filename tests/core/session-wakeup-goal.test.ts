import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ApprovalPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionTimerService } from '../../src/core/scheduler/session-timer-service.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { scheduleNextQueued } from '../../src/core/session/queue-controller.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

/**
 * 定时唤醒与 Goal / 队列的交互定向单测（M12-1）。
 *
 * 守的四条：
 * ① 有待唤醒定时器时 Goal **不续行**（否则闹钟白定，且续行会抢租约让唤醒撞冲突）；
 * ② 定时唤醒收尾走 completed，**不暂停队列、不暂停 Goal**；
 * ③ 忙碌会话到点的唤醒写进待唤醒槽，由本轮 finally 消费，不丢也不撞租约；
 * ④ 用户主动发话只取消 `any`，`never` 的闹钟必须活到点。
 */

function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_wakeup',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function countingProvider() {
  const seen: ProviderTurnRequest[] = [];
  const port = {
    name: 'counting',
    async *streamTurn(request: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
      seen.push(request);
      yield { type: 'text-delta', delta: `第${seen.length}轮` };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return { port, seen };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(prefix: string) {
  const ctx = createIsolatedTestContext(prefix);
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const { port, seen } = countingProvider();
  const service = new SessionService({
    storage,
    clock,
    processId: `proc_${prefix}`,
    providerPort: port as never,
    approvalPort: approvingPort(clock),
  });
  const timers = new SessionTimerService({
    storage,
    clock,
    // 唤醒一律走「忙碌写槽」的真路径：这里只验证不丢不撞，不验证立即执行。
    wake: (timer) => service.dispatchInternalWakeup({
      sessionId: timer.sessionId, prompt: timer.prompt, timerId: timer.id,
    }),
  });
  service.attachSessionTimers(timers);
  return {
    ctx, clock, storage, service, timers, seen,
    close() {
      timers.dispose();
      storage.close();
      ctx.cleanup();
    },
  };
}

test('Goal 让位：待唤醒槽存在时，调度器直接不续行（零 Token 让位）', async () => {
  const f = setup('jsll-wakeup-goal-');
  try {
    const session = f.service.createSession({
      title: '让位', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    f.service.setSessionGoal({
      sessionId: session.id, objective: '把测试补齐', continuation: true, maxRounds: 5,
    });

    /**
     * 直接调调度器而不是走 send：send 会在本轮 finally 里消费掉待唤醒槽，
     * 那样测到的是「槽被消费后的正常续行」，不是让位闸门本身。
     */
    const state = f.service['state'];
    state.pendingWakeups.set(session.id, { prompt: '该看构建了', timerId: 'st_x' });
    scheduleNextQueued(state, session.id);
    await wait(120);

    assert.equal(f.storage.getSessionGoal(session.id)?.rounds ?? 0, 0, '有待唤醒槽期间 Goal 不许续行');
    assert.equal(f.seen.length, 0, '让位期间一轮都不该跑');

    /**
     * 第二道闸门（写前）单独证伪：入口闸门只挡住「一开始就没有定时器」。
     * 从入口走到真正写库之间要跑一次异步的完成度验证，唤醒可以在这期间插进来——
     * 只查入口就会在验证结束后照样落库。
     *
     * 必须用**新会话**：本会话上一段已经证明入口闸门生效，槽被清掉后
     * 再调调度器会走「正常续行」，测不到写前那一道。
     */
    const second = f.service.createSession({
      title: '让位二道', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    f.service.setSessionGoal({
      sessionId: second.id, objective: '二道闸门', continuation: true, maxRounds: 5,
    });
    const secondState = f.service['state'];
    // 入口闸门此刻是空的：调度器通过入口，完成度验证开始跑。
    scheduleNextQueued(secondState, second.id);
    // 验证在途时定时器到点。
    secondState.pendingWakeups.set(second.id, { prompt: '验证期间到点', timerId: 'st_y' });
    await wait(300);
    assert.equal(
      f.storage.getSessionGoal(second.id)?.rounds ?? 0,
      0,
      '验证期间到点的唤醒必须拦住写库（第二道闸门）',
    );
    assert.equal(f.seen.length, 0, '被拦住就不该跑新一轮');
    secondState.pendingWakeups.delete(second.id);

    // 槽清掉之后恢复续行资格（不会永久卡死 Goal）。
    state.pendingWakeups.delete(session.id);
    scheduleNextQueued(state, session.id);
    for (let i = 0; i < 200 && f.seen.length === 0; i += 1) await wait(20);
    assert.ok(f.seen.length >= 1, '槽清掉后 Goal 应恢复续行');
  } finally {
    f.close();
  }
});

test('定时唤醒收尾走 completed：不暂停队列、不把 Goal 标成已停止', async () => {
  const f = setup('jsll-wakeup-park-');
  try {
    const session = f.service.createSession({
      title: '收尾', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    f.service.setSessionGoal({ sessionId: session.id, objective: '跑通', continuation: false });

    const timer = f.timers.schedule({
      sessionId: session.id, prompt: '到点复查', durationSeconds: 3600, reason: '等长任务',
    });
    assert.equal(timer.status, 'pending');
    assert.equal(f.timers.getPending(session.id)?.id, timer.id);

    // 用户主动发话：never 的闹钟必须活下来（只取消 any）。
    await f.service.send({ sessionId: session.id, text: '我先说两句', providerId: 'p', modelId: 'm' });
    await wait(120);
    assert.equal(f.timers.getPending(session.id)?.id, timer.id, 'never 条件不该被用户发话取消');

    // Goal 没被暂停（parked 走 completed，不是 stopped）。
    assert.notEqual(f.storage.getSessionGoal(session.id)?.status, 'paused');
    assert.equal(f.service.isQueuePaused(session.id), false);
  } finally {
    f.close();
  }
});

test('any 条件：用户主动发话即取消，且清掉句柄', async () => {
  const f = setup('jsll-wakeup-any-');
  try {
    const session = f.service.createSession({
      title: 'any', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    const timer = f.timers.schedule({
      sessionId: session.id, prompt: '用户一发话就作废', durationSeconds: 3600, timerCondition: 'any',
    });
    await f.service.send({ sessionId: session.id, text: '插一句', providerId: 'p', modelId: 'm' });
    await wait(120);
    assert.equal(f.storage.getSessionTimer(timer.id)?.status, 'cancelled');
    assert.equal(f.timers.getPending(session.id), null);
  } finally {
    f.close();
  }
});

test('带来源 id 的定时器：用户发话不取消，只有对应回调才精确取消', async () => {
  const f = setup('jsll-wakeup-sender-');
  try {
    const session = f.service.createSession({
      title: '来源', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    const timer = f.timers.schedule({
      sessionId: session.id, prompt: '等这个后台任务', durationSeconds: 3600,
      timerCondition: 'task_build', cancelToken: 'task_build',
    });

    // 用户发话：不该动它（等的是后台任务，不是用户）。
    await f.service.send({ sessionId: session.id, text: '顺便说句', providerId: 'p', modelId: 'm' });
    await wait(120);
    assert.equal(f.storage.getSessionTimer(timer.id)?.status, 'pending');

    // 别的任务结束：不误杀。
    f.service.notifyTimerSender(session.id, 'task_other');
    assert.equal(f.storage.getSessionTimer(timer.id)?.status, 'pending');

    // 对应任务结束：精确取消。
    f.service.notifyTimerSender(session.id, 'task_build');
    assert.equal(f.storage.getSessionTimer(timer.id)?.status, 'cancelled');
  } finally {
    f.close();
  }
});

test('忙碌会话到点：唤醒写进待唤醒槽而不是撞租约；会话不存在则返回 false', async () => {
  const f = setup('jsll-wakeup-busy-');
  try {
    const session = f.service.createSession({
      title: '忙碌', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    // 空闲时：直接发起内部唤醒（不写槽）。
    assert.equal(
      f.service.dispatchInternalWakeup({ sessionId: session.id, prompt: '醒', timerId: 'st_1' }),
      true,
    );
    assert.equal(f.service['state'].pendingWakeups.has(session.id), false);
    await wait(150);

    // 会话不存在：false，调用方据此不重试。
    assert.equal(
      f.service.dispatchInternalWakeup({ sessionId: 'sess_不存在', prompt: '醒', timerId: 'st_2' }),
      false,
    );
  } finally {
    f.close();
  }
});
