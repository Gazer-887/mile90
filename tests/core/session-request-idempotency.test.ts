import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import type { ProviderPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/** 只记录「模型被调了几次」，一轮立刻结束；幂等要断言的正是这个计数。 */
class CountingProvider implements ProviderPort {
  readonly name = 'counting';
  calls = 0;

  async *streamTurn(
    _request: ProviderTurnRequest,
    _signal: AbortSignal,
  ): AsyncIterable<ProviderStreamChunk> {
    this.calls += 1;
    yield { type: 'text-delta', delta: '好的' };
    yield { type: 'finish', finishReason: 'stop' };
  }

  async completeOnce(): Promise<string> {
    return '';
  }
}

/**
 * 首发请求标识（组队 + 首条消息共用）。
 *
 * 要证明的是「重试不会把同一条需求发两遍」，所以断言必须成对：
 * 第一次真的发出去了、库里真的多了一条；第二次既没有再调模型、也没有新行。
 * 只断言「第二次没增加」是不够的——如果实现根本不发送，它也会通过。
 */
test('首发请求标识幂等：同一标识第二次发送认回原消息，不重复落库', async () => {
  const ctx = createIsolatedTestContext('jiushililu-request-id-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const provider = new CountingProvider();
    const service = new SessionService({ storage, providerPort: provider, clock });
    const session = service.createSession({ title: '首发会话', workspaceRoot: ctx.workspaceDir });

    const first = await service.send({
      sessionId: session.id,
      text: '把批 B 做完',
      requestId: 'launch-1',
    });
    assert.equal(provider.calls, 1, '第一次必须真的发到模型');
    assert.equal(
      storage.listMessages(session.id).filter((message) => message.role === 'user').length,
      1,
      '第一次必须真的落一条用户消息',
    );

    const second = await service.send({
      sessionId: session.id,
      text: '把批 B 做完',
      requestId: 'launch-1',
    });
    assert.equal(provider.calls, 1, '同一标识重试不许再调一次模型');
    assert.equal(second.userMessage.id, first.userMessage.id, '必须认回原来那条用户消息');
    // 回执必须可区分：首次是新受理，重试是认回旧账。
    assert.notEqual(first.replayed, true, '首次受理不能带认回标记');
    assert.equal(second.replayed, true, '认回旧账必须显式标记，否则与静默吞掉无法区分');
    assert.equal(
      storage.listMessages(session.id).filter((message) => message.role === 'user').length,
      1,
      '库里仍然只有一条用户消息',
    );
    // 认回的那一轮是真的（有轮次记录），不是一个空壳。
    assert.equal(second.turn.id, first.turn.id);

    // 反对易：换个标识必须真的再发一次。否则「第二次没重复」可能只是因为它压根不发。
    const third = await service.send({
      sessionId: session.id,
      text: '把批 B 再做一遍',
      requestId: 'launch-2',
    });
    assert.notEqual(third.userMessage.id, first.userMessage.id);
    assert.equal(provider.calls, 2, '不同标识是两次独立的发送');
    assert.equal(
      storage.listMessages(session.id).filter((message) => message.role === 'user').length,
      2,
    );
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('不带标识的普通发送行为不变：同文两次仍是两条', async () => {
  const ctx = createIsolatedTestContext('jiushililu-request-id-plain-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const provider = new CountingProvider();
    const service = new SessionService({ storage, providerPort: provider, clock });
    const session = service.createSession({ title: '普通会话', workspaceRoot: ctx.workspaceDir });

    await service.send({ sessionId: session.id, text: '再说一遍' });
    await service.send({ sessionId: session.id, text: '再说一遍' });

    assert.equal(provider.calls, 2, '不传标识就照常发，不能被幂等逻辑兜住');
    assert.equal(
      storage.listMessages(session.id).filter((message) => message.role === 'user').length,
      2,
    );
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
