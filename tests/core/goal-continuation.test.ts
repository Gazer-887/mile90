import assert from 'node:assert/strict';
import { setImmediate as flushAsyncWork } from 'node:timers/promises';
import { test } from 'vitest';
import type { ApprovalPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { setSessionGoalInputSchema } from '../../src/host/ipc-schemas.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_goal',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function countingProvider(): { port: { name: string; streamTurn: unknown }; seen: ProviderTurnRequest[] } {
  const seen: ProviderTurnRequest[] = [];
  const port = {
    name: 'counting',
    async completeOnce() {
      return JSON.stringify({ state: 'continue', nextAction: '继续核对' });
    },
    async *streamTurn(request: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
      seen.push(request);
      yield { type: 'text-delta', delta: `第${seen.length}轮` };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return { port, seen };
}

test('Goal 续行：默认关闭，不自动续跑', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-off-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = countingProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_off',
      providerPort: port as never,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '目标关闭',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setSessionGoal({ sessionId: session.id, objective: '把测试补齐' });

    await service.send({ sessionId: session.id, text: '开始', providerId: 'p', modelId: 'm' });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(seen.length, 1, '续行默认关闭时不该自动再跑一轮');
    const goal = storage.getSessionGoal(session.id);
    assert.equal(goal?.continuation, false);
    assert.equal(goal?.rounds, 0);
    assert.equal(goal?.maxRounds, 20);
    storage.setSessionGoal(session.id, { objective: '把测试补齐', maxRounds: 10 });
    service.setSessionGoal({ sessionId: session.id, objective: '把测试补齐', status: 'paused' });
    assert.equal(storage.getSessionGoal(session.id)?.maxRounds, 10);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('Goal 续行：开启后自动续跑并计数，达上限自动暂停', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-on-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = countingProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_on',
      providerPort: port as never,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '目标续行',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    // 只允许续 2 轮，方便验证上限
    service.setSessionGoal({
      sessionId: session.id,
      objective: '把测试补齐',
      continuation: true,
      maxRounds: 2,
    });

    await service.send({ sessionId: session.id, text: '开始', providerId: 'p', modelId: 'm' });
    // 等自动续跑跑完（每轮都是同步返回）
    for (let i = 0; i < 450 && seen.length < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.ok(seen.length >= 3, `应至少跑 3 轮（首发 + 2 次续跑），实际 ${seen.length}`);
    // 续跑指令明确标了 goal-continuation，避免模型重复已完成的工作
    const continuationTexts = seen
      .slice(1)
      .map((r) => String(r.messages.at(-1)?.content ?? ''));
    assert.ok(
      continuationTexts.every((t) => t.includes('goal-continuation')),
      '续跑消息应带 goal-continuation 标记',
    );

    const goal = storage.getSessionGoal(session.id);
    assert.equal(goal?.status, 'paused', '达到上限应自动暂停');
    assert.match(goal?.blockedReason ?? '', /达到上限/);
    assert.ok((goal?.rounds ?? 0) >= 2);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('Goal 续行：IPC 层必须能开启续行（schema 不接受该字段就永远开不了）', () => {
  // 这条断言守的是「界面到核心」这一段：字段被 schema 拒掉时，
  // 界面上的续行开关会静默无效——正是本轮修掉的缺口。
  const parsed = setSessionGoalInputSchema.safeParse({
    sessionId: 's1',
    objective: '把目标推进完',
    continuation: true,
    maxRounds: 5,
  });
  assert.equal(parsed.success, true, '续行开关与上限必须被 schema 接受');
  if (parsed.success) {
    assert.equal(parsed.data.continuation, true);
    assert.equal(parsed.data.maxRounds, 5);
  }
  // 越界上限要拒（避免一次配成天文数字持续烧调用）
  assert.equal(
    setSessionGoalInputSchema.safeParse({ sessionId: 's1', objective: 'x', maxRounds: 0 }).success,
    false,
  );
});

test('T-10 目标完成度验证：验证通过才标 done，验证器不可用不误标完成', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-verify-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    // 场景一：验证器说「已完成」→ 目标收口为 done。
    let verifyCalls = 0;
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_verify',
      providerPort: {
        name: 'verify-aware',
        async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
        async completeOnce() {
          verifyCalls += 1;
          return '{"passed":true,"reason":"目标里的两项都有证据","nextAction":null}';
        },
      },
    });
    const session = service.createSession({
      title: '目标验证',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setSessionGoal({
      sessionId: session.id,
      objective: '把两件事都做完',
      continuation: true,
      maxRounds: 3,
    });
    await service.send({ sessionId: session.id, text: '开始', providerId: 'p', modelId: 'm' });
    for (let i = 0; i < 200; i += 1) {
      const goal = storage.getSessionGoal(session.id);
      if (goal?.status === 'done') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const done = storage.getSessionGoal(session.id);
    assert.equal(done?.status, 'done', '验证通过后目标应收口');
    assert.equal(done?.verification?.passed, true);
    assert.ok(verifyCalls >= 1, '必须真的调用过验证器');
    assert.equal(
      (done?.rounds ?? 0) <= 1,
      true,
      '验证通过时不应再续跑更多轮',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('Goal 验证等待期间切计划、修改目标或另起轮次，迟到结论不再写入和续跑', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-stale-verification-');
  const clock = new MutableClock();
  const replies: Array<ReturnType<typeof Promise.withResolvers<string>>> = [];
  const passed = '{"passed":true,"reason":"已有完成证据","nextAction":null}';
  const incomplete = '{"passed":false,"reason":"尚未完成","nextAction":"继续核对"}';
  let storage: SqliteStorage | undefined;
  try {
    const db = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
    storage = db;
    const { port, seen } = countingProvider();
    const service = new SessionService({
      storage: db, clock,
      providerPort: {
        ...port,
        streamTurn: port.streamTurn as (request: ProviderTurnRequest) => AsyncIterable<ProviderStreamChunk>,
        completeOnce() {
          const reply = Promise.withResolvers<string>();
          replies.push(reply);
          return reply.promise;
        },
      },
    });
    const objective = '核对目标';
    const send = (sessionId: string) => service.send({ sessionId, text: '执行本轮', providerId: 'p', modelId: 'm' });
    const changes = [
      ['进入计划模式', (id: string) => service.setWorkMode({ sessionId: id, mode: 'plan' }), incomplete],
      ['暂停目标', (id: string) => service.setSessionGoal({ sessionId: id, objective, status: 'paused' }), passed],
      ['关闭续行', (id: string) => service.setSessionGoal({ sessionId: id, objective, continuation: false }), incomplete],
      ['清除目标', (id: string) => service.setSessionGoal({ sessionId: id, objective: null }), passed],
      ['重立目标', (id: string) => service.setSessionGoal({ sessionId: id, objective: '改为核对新目标' }), passed],
      ['续行轮次变化', (id: string) => db.setSessionGoal(id, { objective, rounds: 1 }), incomplete],
      ['新轮已经完成', send, incomplete],
    ] as const;
    for (const [label, change, verdict] of changes) {
      const { id } = service.createSession({ workspaceRoot: ctx.workspaceDir, workMode: 'goal' });
      service.setSessionGoal({ sessionId: id, objective, continuation: true });
      const start = replies.length;
      await send(id);
      assert.equal(replies.length, start + 1, `${label}前验证器已开始等待`);
      await change(id);
      const expectedGoal = db.getSessionGoal(id);
      const expectedTurns = db.listTurns(id).map(({ id: turnId }) => turnId);
      const sent = seen.length;
      replies[start]!.resolve(verdict);
      await flushAsyncWork();
      assert.deepEqual(db.getSessionGoal(id), expectedGoal, `${label}后应保留最新目标`);
      assert.deepEqual(db.listTurns(id).map(({ id: turnId }) => turnId), expectedTurns);
      assert.equal(seen.length, sent, `${label}后迟到结论不得发起续行`);
      if (label === '新轮已经完成') {
        assert.equal(replies.length, start + 2);
        replies[start + 1]!.resolve(passed);
        await flushAsyncWork();
        assert.equal(db.getSessionGoal(id)?.status, 'done', '新一轮的验证回执仍可正常提交');
      }
    }
  } finally {
    for (const reply of replies) reply.resolve(passed);
    await flushAsyncWork();
    storage?.close();
    ctx.cleanup();
  }
});

test('T-10 目标完成度验证：验证器不可用时不把目标标成完成', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-noverify-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_noverify',
      providerPort: {
        name: 'no-verify',
        async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
        // 没有 completeOnce：验证器不可用
      },
    });
    const session = service.createSession({
      title: '无验证器',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setSessionGoal({
      sessionId: session.id,
      objective: '做到位',
      continuation: true,
      maxRounds: 2,
    });
    await service.send({ sessionId: session.id, text: '开始', providerId: 'p', modelId: 'm' });
    for (let i = 0; i < 200; i += 1) {
      const goal = storage.getSessionGoal(session.id);
      if (goal && goal.status !== 'active') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const goal = storage.getSessionGoal(session.id);
    assert.notEqual(goal?.status, 'done', '没有验证器时绝不标完成');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('D4 续行轮沿用会话模型：内部发起不传 provider 时不回落 default', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-model-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = countingProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_model',
      providerPort: port as never,
      approvalPort: approvingPort(clock),
    });
    // 会话行上记住真实模型（等价于 UI 选过 DeepSeek）
    const session = service.createSession({
      title: '续行沿用模型',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });
    service.setSessionGoal({
      sessionId: session.id,
      objective: '把文档补齐',
      continuation: true,
      maxRounds: 2,
    });

    // 首发与内部续行都不显式传 provider/model（续行路径本来就不传）
    await service.send({ sessionId: session.id, text: '开始' });
    // 等续行跑到上限自动暂停再收尾：避免测试结束时后台续行还在跑、库已关闭。
    for (let i = 0; i < 300; i += 1) {
      const goal = storage.getSessionGoal(session.id);
      if (goal?.status === 'paused') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.ok(seen.length >= 2, `至少应有首发 + 1 次续跑，实际 ${seen.length}`);
    assert.equal(seen[0]!.providerId, 'deepseek', '首发不传参数时应沿用会话 provider');
    assert.equal(seen[0]!.modelId, 'deepseek-flash');
    for (const request of seen.slice(1)) {
      assert.equal(
        request.providerId,
        'deepseek',
        '续行轮必须沿用会话 provider，不能回落到 default',
      );
      assert.equal(request.modelId, 'deepseek-flash', '续行轮必须沿用会话 model');
    }
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('D4 续行轮：会话行没有模型时沿用上一轮实际模型（真机复现的根源）', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-model-null-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = countingProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_model_null',
      providerPort: port as never,
      approvalPort: approvingPort(clock),
    });
    // 新建会话不落模型（真机上 createSession 的 provider/model 就是 null）
    const session = service.createSession({
      title: '会话行无模型',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    assert.equal(storage.getSession(session.id)?.providerId, null);
    service.setSessionGoal({
      sessionId: session.id,
      objective: '把文档补齐',
      continuation: true,
      maxRounds: 2,
    });

    // 首发显式带模型（界面选择），续行由内核自己发起、不传参数
    await service.send({
      sessionId: session.id,
      text: '开始',
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });
    for (let i = 0; i < 300; i += 1) {
      const goal = storage.getSessionGoal(session.id);
      if (goal?.status === 'paused') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.ok(seen.length >= 2, `至少应有首发 + 1 次续跑，实际 ${seen.length}`);
    for (const request of seen.slice(1)) {
      assert.equal(
        request.providerId,
        'deepseek',
        '会话行没有模型时，续行必须沿用上一轮实际用过的 provider，不能回落 default',
      );
      assert.equal(request.modelId, 'deepseek-flash');
    }
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('T-10 目标完成度验证：验证器返回空文本按「不可用」继续，不误暂停', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-empty-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    // 思考型模型把预算花在 reasoning、正文为空：真机 r1i 首次复验的原样形态。
    const seen: ProviderTurnRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_empty',
      providerPort: {
        name: 'empty-verdict',
        async *streamTurn(request: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
          seen.push(request);
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
        async completeOnce() {
          return '   ';
        },
      },
      approvalPort: approvingPort(clock),
    } as never);

    const session = service.createSession({
      title: '验证器空响应',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setSessionGoal({
      sessionId: session.id,
      objective: '把三件事都做完',
      continuation: true,
      maxRounds: 2,
    });

    await service.send({
      sessionId: session.id,
      text: '开始',
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });
    for (let i = 0; i < 300; i += 1) {
      if (seen.length >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.ok(seen.length >= 2, `空响应不能让续行停住，实际只跑了 ${seen.length} 轮`);
    const goal = storage.getSessionGoal(session.id);
    assert.equal(
      goal?.blockedReason?.includes('验证器') ?? false,
      false,
      `空响应不应被写成验证器结论缺失：${goal?.blockedReason}`,
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('T-10 目标完成度验证：验证器答非结构化时暂停收口，不空转到上限（O-9）', async () => {
  const ctx = createIsolatedTestContext('jsll-goal-unparsable-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    // 验证器只回自然语言（真机 O-9 的原样复现）：运行时拿不到 passed 结论。
    const verifyCalls: Array<{ providerId: string; modelId: string }> = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_goal_unparsable',
      providerPort: {
        name: 'unparsable',
        async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
        async completeOnce(request: { providerId: string; modelId: string }) {
          verifyCalls.push({
            providerId: request.providerId,
            modelId: request.modelId,
          });
          return '我觉得已经差不多做完了，应该没问题';
        },
      },
      approvalPort: approvingPort(clock),
    } as never);

    const session = service.createSession({
      title: '验证器答非结构化',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setSessionGoal({
      sessionId: session.id,
      objective: '把三件事都做完',
      continuation: true,
      maxRounds: 4,
    });

    await service.send({
      sessionId: session.id,
      text: '开始',
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });
    for (let i = 0; i < 300; i += 1) {
      const goal = storage.getSessionGoal(session.id);
      if (goal?.status === 'paused') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const paused = storage.getSessionGoal(session.id);
    assert.equal(paused?.status, 'paused', '拿不到可解析结论时应暂停，而不是继续空转');
    assert.match(paused?.blockedReason ?? '', /验证器/, '暂停原因必须写明验证器没结论');
    assert.equal(
      (paused?.rounds ?? 0) <= 1,
      true,
      `不应为无结论的验证空转到上限，实际 rounds=${paused?.rounds}`,
    );
    assert.ok(verifyCalls.length >= 1, '必须真的调用过验证器');
    assert.equal(verifyCalls[0]?.providerId, 'deepseek', '验证器必须拿到真实模型，不能空传');
    assert.equal(verifyCalls[0]?.modelId, 'deepseek-flash');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
