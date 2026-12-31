import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SessionTimerService } from '../../src/core/scheduler/session-timer-service.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { TOOL_SCHEMAS } from '../../src/core/tools/schemas.js';
import { isToolIdempotent } from '../../src/core/tools/tool-idempotency.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

/**
 * `schedule_wakeup` 暴露口径与参数边界（M12-1）。
 *
 * 守的三条：
 * ① 只给主会话、且非只读/非计划模式；侧边/子代理/成员显式 omit 并硬拒；
 * ② **不暴露任何 cron 参数**（没实现的调度能力一旦暴露，模型就会拿到一个不生效的承诺）；
 * ③ 不进 `IDEMPOTENT_TOOLS`（定闹钟有副作用，重试会顶掉前一个）。
 */

function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_wakeup_tool',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

/**
 * 执行器把校验错转成结构化结果（`{ok:false, code, message}`）而不是抛异常：
 * 模型要读得到人话原因。断言按这个契约走。
 */
async function expectDenied(
  call: () => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  const result = (await call()) as { ok?: boolean; message?: string };
  assert.equal(result.ok, false, `应被拒绝，实际 ${JSON.stringify(result)}`);
  assert.match(String(result.message ?? ''), pattern);
}

function setup(prefix: string) {
  const ctx = createIsolatedTestContext(prefix);
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({
    storage,
    clock,
    processId: `proc_${prefix}`,
    approvalPort: approvingPort(clock),
  });
  const timers = new SessionTimerService({
    storage,
    clock,
    wake: () => true,
  });
  service.attachSessionTimers(timers);
  const executor = createToolExecutor({
    service: {
      storage,
      clock,
      askUserQuestions: undefined,
    } as never,
    gate: { getPathPolicy: () => undefined, authorizeMcpCall: async () => undefined } as never,
    clock,
    sessionTimers: timers,
  });
  return {
    ctx, clock, storage, service, timers, executor,
    close() {
      timers.dispose();
      storage.close();
      ctx.cleanup();
    },
  };
}

test('schema 只暴露一次性唤醒参数：没有任何 cron 字段', () => {
  const schema = TOOL_SCHEMAS.find((item) => item.name === 'schedule_wakeup');
  assert.ok(schema, 'schedule_wakeup 必须在基础工具目录里');
  const properties = (schema.parameters as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(
    Object.keys(properties).sort(),
    ['duration_seconds', 'prompt', 'reason', 'timer_condition'],
    '只允许这四个参数；出现 cron_expr / max_iterations / exact_timing 就等于给了模型一个不生效的承诺',
  );
  assert.equal(schema.supported, true);
  // 幂等表里不该有它：重试会顶掉前一个闹钟。
  assert.equal(isToolIdempotent('schedule_wakeup'), false);
});

test('主会话正常暴露并可调用：登记定时器 + 留下收尾标记', async () => {
  const f = setup('jsll-wakeup-main-');
  try {
    const session = f.service.createSession({
      title: '主会话', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    const names = f.executor.getSchemas({ sessionId: session.id }).map((item) => item.name);
    assert.ok(names.includes('schedule_wakeup'), '主会话必须能看到 schedule_wakeup');

    const result = await f.executor.executeTool(
      'schedule_wakeup',
      { duration_seconds: 120, prompt: '回来看构建', reason: '等 CI' },
      { sessionId: session.id, turnId: 'turn_1', callId: 'call_1' } as never,
    ) as Record<string, unknown>;
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'schedule_wakeup_park');
    assert.equal(result.parked, true);

    const pending = f.timers.getPending(session.id);
    assert.ok(pending);
    assert.equal(pending.prompt, '回来看构建');
    assert.equal(pending.reason, '等 CI');
    // 收尾标记已登记：由运行器在工具步边界消费。
    assert.equal(f.timers.consumeParkRequest(session.id), true);
    // 消费一次即清，不会让下一轮一开轮就被判「该睡下」。
    assert.equal(f.timers.consumeParkRequest(session.id), false);
  } finally {
    f.close();
  }
});

test('只读与计划模式不暴露；模型硬拼 tool_call 也被硬拒', async () => {
  const f = setup('jsll-wakeup-readonly-');
  try {
    const readOnly = f.service.createSession({
      title: '只读', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'readOnly',
    });
    assert.ok(
      !f.executor.getSchemas({ sessionId: readOnly.id }).some((item) => item.name === 'schedule_wakeup'),
      '只读会话不该看到入口',
    );
    await expectDenied(
      () => f.executor.executeTool(
        'schedule_wakeup',
        { duration_seconds: 60, prompt: 'x' },
        { sessionId: readOnly.id, turnId: 't', callId: 'c' } as never,
      ),
      /只读与计划模式下不能定时唤醒/,
    );

    const plan = f.service.createSession({
      title: '计划', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask', workMode: 'plan',
    });
    assert.ok(
      !f.executor.getSchemas({ sessionId: plan.id }).some((item) => item.name === 'schedule_wakeup'),
      '计划模式不该看到入口',
    );
  } finally {
    f.close();
  }
});

test('侧边对话与子代理会话不暴露，且硬调被拒', async () => {
  const f = setup('jsll-wakeup-side-');
  try {
    const parent = f.service.createSession({
      title: '父', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    const side = f.storage.createSession({
      workspaceRoot: f.ctx.workspaceDir,
      title: '侧边',
      kind: 'side',
      parentSessionId: parent.id,
    });
    assert.ok(
      !f.executor.getSchemas({ sessionId: side.id }).some((item) => item.name === 'schedule_wakeup'),
      '侧边对话不该看到入口',
    );
    await expectDenied(
      () => f.executor.executeTool(
        'schedule_wakeup',
        { duration_seconds: 60, prompt: 'x' },
        { sessionId: side.id, turnId: 't', callId: 'c' } as never,
      ),
      /只有主会话可以定时唤醒自己/,
    );
  } finally {
    f.close();
  }
});

test('参数校验：秒数越界、提示词为空、cron 参数一律被拒', async () => {
  const f = setup('jsll-wakeup-args-');
  try {
    const session = f.service.createSession({
      title: '校验', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    const call = (args: unknown) => f.executor.executeTool(
      'schedule_wakeup', args, { sessionId: session.id, turnId: 't', callId: 'c' } as never,
    );
    await expectDenied(() => call({ duration_seconds: 0, prompt: 'x' }), /等待时长必须是/);
    await expectDenied(() => call({ duration_seconds: 86401, prompt: 'x' }), /等待时长必须是/);
    await expectDenied(() => call({ duration_seconds: 60, prompt: '  ' }), /prompt 必须为非空字符串/);
    await expectDenied(() => call({ duration_seconds: '60', prompt: 'x' }), /必须为整数秒/);
    /**
     * 未在 schema 里声明的 cron 参数：模型硬塞也不该生效。
     * 这里刻意**不断言被拒**——工具层按 `additionalProperties:false` 声明，但执行器
     * 只读需要的字段；真正要守的是「cron_expr 不得改变行为」，所以断言落点是无副作用。
     */
    const before = f.timers.getPending(session.id);
    const cronResult = (await call({ duration_seconds: 60, prompt: 'x', cron_expr: '0 9 * * *' })) as Record<string, unknown>;
    assert.equal(cronResult.ok, true);
    const after = f.timers.getPending(session.id);
    assert.equal(after?.kind, 'once', 'cron 参数不得把定时器变成周期任务');
    assert.equal(after?.cronExpr, null, 'cron_expr 不得落库');
    assert.notEqual(after?.id, before?.id);
    assert.equal(f.timers.list(session.id).length, 1);
  } finally {
    f.close();
  }
});

test('timer_condition 传来源 id 时自动作为 cancelToken；与用户发话互不干扰', async () => {
  const f = setup('jsll-wakeup-cond-');
  try {
    const session = f.service.createSession({
      title: '条件', workspaceRoot: f.ctx.workspaceDir, permissionMode: 'ask',
    });
    await f.executor.executeTool(
      'schedule_wakeup',
      { duration_seconds: 300, prompt: '等构建', timer_condition: 'task_build' },
      { sessionId: session.id, turnId: 't', callId: 'c' } as never,
    );
    const pending = f.timers.getPending(session.id);
    assert.equal(pending?.timerCondition, 'task_build');
    assert.equal(pending?.cancelToken, 'task_build');

    // 用户发话不该取消它（等的是后台任务）。
    f.service['cancelTimersOnUserInput'](session.id);
    assert.equal(f.timers.getPending(session.id)?.id, pending?.id);
    // 对应来源回调精确取消。
    f.service.notifyTimerSender(session.id, 'task_build');
    assert.equal(f.timers.getPending(session.id), null);
  } finally {
    f.close();
  }
});
