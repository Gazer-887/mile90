import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { ApprovalPort, ProviderPort, ProviderStreamChunk } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_inj',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

/**
 * 可在流中途调用插话钩子的 provider：模拟「模型正在连续调工具」。
 * 第一次 streamTurn 会挂起，等测试排好队列后由 `release()` 放行，
 * 放行后立刻调用钩子——与 generic-provider 在工具步之间的调用时机一致。
 */
function injectAwareProvider(): {
  port: ProviderPort;
  /** 每次 streamTurn 里钩子返回的内容（按调用顺序）。 */
  injections: Array<Array<{ role: 'user'; content: string }>>;
  /** 第一次进入 streamTurn 时 resolve。 */
  started: Promise<void>;
  release(): void;
} {
  const injections: Array<Array<{ role: 'user'; content: string }>> = [];
  let releaseFn: (() => void) | null = null;
  let markStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let first = true;
  const port: ProviderPort = {
    name: 'inject-aware',
    async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
      if (first) {
        first = false;
        markStarted?.();
        await new Promise<void>((resolve) => {
          releaseFn = resolve;
        });
      }
      // 工具步之间：真实调用服务层注入的钩子（钩子可能异步落库，必须 await）
      injections.push((await request.takePendingInjections?.()) ?? []);
      yield { type: 'text-delta', delta: 'ok' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return {
    port,
    injections,
    started,
    release: () => releaseFn?.(),
  };
}

test('插话钩子：只有 inject 消息被插进当前轮，queue 消息留给下一轮', async () => {
  const ctx = createIsolatedTestContext('jsll-inject-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, injections, started, release } = injectAwareProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_inj',
      approvalPort: approvingPort(clock),
      providerPort: port,
    });
    const session = service.createSession({
      title: '插话测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    // 第一轮开始并挂起（模拟模型正在跑）
    const running = service.send({
      sessionId: session.id,
      text: '开始干活',
      providerId: 'p',
      modelId: 'm',
    });
    await started;

    // 运行中排两条：一条插话、一条排队
    await service.send({ sessionId: session.id, text: '补充说明', sendMode: 'inject' });
    await service.send({ sessionId: session.id, text: '下一轮再说', sendMode: 'queue' });
    assert.equal(service.listQueuedMessages(session.id).length, 2);

    release();
    await running;

    // 第一轮钩子只拿到 inject 那条
    assert.deepEqual(
      injections[0]?.map((m) => m.content),
      ['补充说明'],
      '只有 inject 消息进当前轮，queue 不能被吃掉',
    );
    // queue 那条在本轮结束后作为独立一轮发出：它变成自己的 user 消息，
    // 第二轮钩子拿到空数组（证明它没被当插话重复注入）。
    await vi.waitFor(() => {
      assert.equal(storage?.listTurns(session.id).at(1)?.status, 'completed', '排队消息应独立成轮并完成');
    });
    assert.equal(injections.length, 2, 'queue 消息应作为下一轮发出，而非插进本轮');
    assert.deepEqual(injections[1], []);
    const turns = service.getSessionDetail(session.id)?.turns ?? [];
    assert.equal(turns.length, 2, '应有两轮：原始一轮 + 排队消息一轮');
    const userMessages = (service.getSessionDetail(session.id)?.messages ?? []).filter(
      (m) => m.role === 'user',
    );
    const userTexts = userMessages.map((m) => m.content);
    // 插话也是用户输入：必须落成真实消息（T-18），不能只活在内存里。
    assert.deepEqual(userTexts, ['开始干活', '补充说明', '下一轮再说']);
    const injected = userMessages.find((m) => m.content === '补充说明');
    assert.equal(injected?.turnId, turns[0]?.id, '插话消息应归属当前轮，便于历史回查');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('插话钩子：不传钩子时 provider 行为不变（零分支）', async () => {
  const ctx = createIsolatedTestContext('jsll-inject-none-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const seen: Array<{ hasHook: boolean; taken: unknown }> = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_inj_none',
      approvalPort: approvingPort(clock),
      providerPort: {
        name: 'recording',
        async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
          // 钩子存在且为空队列时返回空数组；异步钩子必须 await。
          seen.push({
            hasHook: typeof request.takePendingInjections === 'function',
            taken: await request.takePendingInjections?.(),
          });
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      },
    });
    const session = service.createSession({
      title: '无插话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    await service.send({ sessionId: session.id, text: '普通消息', providerId: 'p', modelId: 'm' });

    assert.equal(seen.length, 1);
    // 钩子存在（服务层总会提供），但没有任何队列消息时返回空数组
    assert.equal(seen[0].hasHook, true);
    assert.deepEqual(seen[0].taken, []);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
