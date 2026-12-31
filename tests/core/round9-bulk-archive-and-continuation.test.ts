import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { ProviderPort, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { flushStoppedTurnsOnShutdown } from '../../src/core/session/turn-execution.js';
import {
  turnContinuationKey,
} from '../../src/core/session/turn-continuation.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import type { BatchSetSessionArchivedResult, TurnContinuationCheckpoint } from '../../src/shared/contracts.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';
import { createIsolatedTestContext, MutableClock } from './test-helpers.js';

function makeControllableProvider(handlers?: {
  onTurn?: (prompt: string, turnIndex: number) => Promise<string> | string;
}) {
  const prompts: string[] = [];
  const requests: ProviderTurnRequest[] = [];
  let turnIndex = 0;
  const provider: ProviderPort = {
    name: 'round9-mock',
    async *streamTurn(request) {
      requests.push(request);
      const idx = ++turnIndex;
      const lastUser = request.messages.filter((m) => m.role === 'user').at(-1);
      const text = typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
          : '';
      prompts.push(text);
      const reply = handlers?.onTurn ? await handlers.onTurn(text, idx) : `reply-${idx}`;
      yield { type: 'text-delta', delta: reply };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return { provider, prompts, requests };
}

test('批量归档 IPC 与宿主守卫：跳过运行中/审批中/租约中/非主会话，精确记录 updatedIds 支持撤销并通知列表', async () => {
  const listChanged = vi.fn();
  const h = createIpcTestHarness({ onSessionListChanged: listChanged });
  const { storage, service, hookEngine } = h.runtime;
  const workspaceDir = h.runtime.layout.defaultWorkspaceDir;
  const triggerHook = vi.spyOn(hookEngine, 'trigger');
  try {
    const idleA = service.createSession({ title: '空闲会话 A', workspaceRoot: workspaceDir });
    const idleB = service.createSession({ title: '空闲会话 B', workspaceRoot: workspaceDir });
    const alreadyArchived = service.createSession({ title: '早已归档', workspaceRoot: workspaceDir });
    service.setSessionArchived({ sessionId: alreadyArchived.id, archived: true });
    const running = service.createSession({ title: '运行中会话', workspaceRoot: workspaceDir });
    storage.updateSessionStatus(running.id, 'running', null);
    const waiting = service.createSession({ title: '等待审批会话', workspaceRoot: workspaceDir });
    storage.updateSessionStatus(waiting.id, 'waitingApproval', null);
    const leased = service.createSession({ title: '跨窗持租约会话', workspaceRoot: workspaceDir });
    storage.acquireSessionLease({
      sessionId: leased.id,
      holderProcessId: 'other-window',
      leaseToken: 'lease-other',
      ttlMs: 60_000,
    });
    const side = service.createSideSession({
      parentSessionId: idleA.id,
      title: '侧边支线',
      question: '补充核对一项细节',
    });
    const deleted = service.createSession({ title: '已软删会话', workspaceRoot: workspaceDir });
    service.deleteSession({ sessionId: deleted.id });

    listChanged.mockClear();
    triggerHook.mockClear();
    const peer = h.addWindow(31);

    const invalidEmpty = await h.invoke(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, {
      sessionIds: [],
      archived: true,
    });
    assert.equal(invalidEmpty.ok, false, '空列表须被 schema 拒绝');

    const invalidTooMany = await h.invoke(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, {
      sessionIds: Array.from({ length: 201 }, (_, i) => `sess-overflow-${i}`),
      archived: true,
    });
    assert.equal(invalidTooMany.ok, false, '超过 200 条须被 schema 拒绝');

    // 故障注入：单会话 setSessionArchived 写撤销标记失败时，整个事务须回滚，archivedAt 不得提前落盘
    const atomicTarget = service.createSession({ title: '事务回滚校验', workspaceRoot: workspaceDir });
    const origSetAppState = storage.setAppState.bind(storage);
    const setAppStateSpy = vi.spyOn(storage, 'setAppState').mockImplementation((key, value) => {
      if (key === `session:archiveUndo:${atomicTarget.id}`) {
        throw new Error('SQLITE_BUSY');
      }
      return origSetAppState(key, value);
    });
    assert.throws(
      () => service.setSessionArchived({ sessionId: atomicTarget.id, archived: true }),
      /SQLITE_BUSY/,
    );
    setAppStateSpy.mockRestore();
    assert.equal(storage.getSession(atomicTarget.id)?.archivedAt, null, '事务回滚后 archivedAt 必须保持 null');
    service.deleteSession({ sessionId: atomicTarget.id, permanent: true });
    listChanged.mockClear();
    triggerHook.mockClear();

    const res = await h.invoke<BatchSetSessionArchivedResult>(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, {
      sessionIds: [
        idleA.id,
        idleA.id,
        idleB.id,
        alreadyArchived.id,
        running.id,
        waiting.id,
        leased.id,
        side.id,
        deleted.id,
        'missing-id',
      ],
      archived: true,
    });
    assert.equal(res.ok, true);
    assert.ok(res.data.undoToken);
    assert.deepEqual(res.data, {
      archived: true,
      undoToken: res.data.undoToken,
      updatedIds: [idleA.id, idleB.id],
      skippedRunningIds: [running.id, waiting.id, leased.id],
      skippedMissingIds: [side.id, deleted.id, 'missing-id'],
      failedIds: [],
    });
    assert.equal(listChanged.mock.calls.length, 1, '批量归档须触发一次跨窗列表通知');
    assert.deepEqual(peer.sentEvents.filter((event) => event.channel === IPC_CHANNELS.SESSION_LIST_CHANGED_EVENT), [
      { channel: IPC_CHANNELS.SESSION_LIST_CHANGED_EVENT, payload: null },
    ]);

    // 成对断言：磁盘状态与返回值完全一致
    assert.notEqual(storage.getSession(idleA.id)?.archivedAt, null);
    assert.notEqual(storage.getSession(idleB.id)?.archivedAt, null);
    assert.equal(storage.getSession(running.id)?.archivedAt, null);
    assert.equal(storage.getSession(waiting.id)?.archivedAt, null);
    assert.equal(storage.getSession(leased.id)?.archivedAt, null);
    assert.notEqual(storage.getSession(alreadyArchived.id)?.archivedAt, null);
    assert.equal(
      triggerHook.mock.calls.filter(([input]) => input.event === 'SessionEnd').length,
      2,
      '仅对状态实际发生归档的会话触发 SessionEnd 钩子',
    );

    // 另一窗口重新归档 A，旧撤销只恢复仍属于原操作的 B。
    for (const archived of [false, true]) {
      const changed = await h.invoke<BatchSetSessionArchivedResult>(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, {
        sessionIds: [idleA.id], archived,
      }, { sender: peer.webContents });
      assert.equal(changed.ok, true);
      assert.deepEqual(changed.data.updatedIds, [idleA.id]);
    }
    const undo = await h.invoke<BatchSetSessionArchivedResult>(IPC_CHANNELS.SESSION_BATCH_SET_ARCHIVED, {
      sessionIds: res.data.updatedIds,
      archived: false,
      undoToken: res.data.undoToken,
    });
    assert.equal(undo.ok, true);
    assert.deepEqual(undo.data.updatedIds, [idleB.id]);
    assert.notEqual(storage.getSession(idleA.id)?.archivedAt, null);
    assert.equal(storage.getSession(idleB.id)?.archivedAt, null);
    assert.notEqual(storage.getSession(alreadyArchived.id)?.archivedAt, null, '早已归档的会话不得被撤销误恢复');
  } finally {
    triggerHook.mockRestore();
    h.cleanup();
  }
});

test('统一接续断点：正常完成/主动停止/失败均清除，崩溃/普通退出为手动恢复，显式重启为 autoResume 并脱敏', async () => {
  const ctx = createIsolatedTestContext('jsll-round9-cont-');
  const clock = new MutableClock(Date.parse('2026-12-08T06:00:00.000Z'));
  const storage = new SqliteStorage({
    ...ctx,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });

  const releaseRef: { fn: (() => void) | null } = { fn: null };
  let turnStarted: (() => void) | null = null;
  const hangingStarted = new Promise<void>((resolve) => {
    turnStarted = resolve;
  });
  const hangingProvider: ProviderPort = {
    name: 'hanging-provider',
    async *streamTurn(request, signal) {
      if (request.messages.some((m) => typeof m.content === 'string' && m.content.includes('挂起任务'))) {
        yield { type: 'text-delta', delta: '已完成第一步，准备修改文件\nSERVICE_TOKEN=assistant_dummy_value' };
        turnStarted?.();
        await new Promise<void>((resolve) => {
          releaseRef.fn = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return;
      }
      yield { type: 'text-delta', delta: '完成回复' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  const service = new SessionService({
    storage,
    providerPort: hangingProvider,
    clock,
    processId: 'proc-1',
    leaseTtlMs: 5_000,
  });

  try {
    // 1. 正常完成不留断点
    const normal = service.createSession({ title: '正常对话', workspaceRoot: ctx.workspaceDir });
    await service.send({ sessionId: normal.id, text: '你好', providerId: 'p', modelId: 'm' });
    assert.equal(storage.getAppState(turnContinuationKey(normal.id)), null);
    assert.deepEqual(service.listTurnContinuations(), []);

    // 2. 运行中遭遇崩溃（租约过期 + 仍为 running）-> reason='crash', autoResume=false 且敏感信息脱敏
    const crashed = service.createSession({ title: '崩溃恢复', workspaceRoot: ctx.workspaceDir, workMode: 'chat' });
    const secretPrompt = '挂起任务，不要泄露 OPENAI_API_KEY=sk-1234567890abcdefghijklmnop';
    const pendingSend = service.send({
      planForTurn: true,
      sessionId: crashed.id,
      text: secretPrompt,
      providerId: 'p',
      modelId: 'm',
    });
    await hangingStarted;
    storage.replaceTodos(crashed.id, [{ id: 't1', content: 'SERVICE_TOKEN=todo_dummy_value\n核对边界条件', status: 'in_progress' }]);

    // 模拟另一个进程在租约过期后冷启动恢复（原进程硬崩溃，未执行正常收尾）
    clock.advanceMs(10_000);
    const { provider: rebootProvider, prompts, requests } = makeControllableProvider();
    const rebootService = new SessionService({
      storage,
      providerPort: rebootProvider,
      clock,
      processId: 'proc-2',
    });

    const list = rebootService.listTurnContinuations();
    assert.equal(list.length, 1);
    const cp = list[0]!;
    assert.equal(cp.sessionId, crashed.id);
    assert.equal(cp.workMode, 'plan');
    assert.equal(cp.reason, 'crash');
    assert.equal(cp.autoResume, false, '崩溃场景绝不能标记 autoResume');
    assert.equal(cp.interrupted, true);
    assert.ok(!cp.userPrompt.includes('sk-1234567890'), '断点中的密钥必须脱敏');
    assert.match(cp.assistantPartial, /已完成第一步/);
    assert.equal(cp.todosSummary.length, 1);
    assert.match(cp.todosSummary[0]!, /核对边界条件/);
    assert.doesNotMatch(cp.assistantPartial, /assistant_dummy_value/);
    assert.doesNotMatch(cp.todosSummary[0]!, /todo_dummy_value/);

    // 建轮事务失败必须保留原断点，下一次仍可在真实入口重试。
    const createTurn = vi.spyOn(storage, 'createTurn').mockImplementationOnce(() => {
      throw new Error('round9 createTurn regression');
    });
    await assert.rejects(rebootService.resumeTurnContinuation(crashed.id), /round9 createTurn regression/);
    createTurn.mockRestore();
    assert.equal((storage.getAppState(turnContinuationKey(crashed.id)) as TurnContinuationCheckpoint).interrupted, true);
    assert.deepEqual(rebootService.listTurnContinuations().map(({ turnId }) => turnId), [cp.turnId]);
    assert.equal(prompts.length, 0);

    // 原子双击防重：连续调用两次 resumeTurnContinuation 仅启动一次续跑
    const first = rebootService.resumeTurnContinuation(crashed.id);
    const second = rebootService.resumeTurnContinuation(crashed.id);
    assert.equal((await first)?.turnId, cp.turnId, '首次认领须成功');
    assert.equal(await second, null, '二次并发点击须被原子防重拒绝');

    // 等待续跑轮次完成
    for (let i = 0; i < 40 && prompts.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /计划模式/);
    assert.match(prompts[0]!, /已完成第一步/);
    assert.ok(requests[0]?.messages.some((message) => message.role === 'system' &&
      typeof message.content === 'string' && message.content.includes('当前会话处于「计划模式」')));
    assert.equal(storage.getSession(crashed.id)?.workMode, 'chat');

    // 清理挂起的前一个模拟发送
    service.stop(crashed.id);
    releaseRef.fn?.();
    await pendingSend.catch(() => undefined);

    // 等待续跑完全结束，断点须清空
    for (let i = 0; i < 40 && rebootService.getSessionDetail(crashed.id)?.session.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(rebootService.listTurnContinuations(), []);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('普通退出 vs 显式「重启并接续」：shutdown 恒 autoResume=false，explicitRestart 设 autoResume=true 且续跑重激活 Goal', async () => {
  const ctx = createIsolatedTestContext('jsll-round9-shutdown-');
  const clock = new MutableClock(Date.parse('2026-12-08T07:00:00.000Z'));
  const storage = new SqliteStorage({
    ...ctx,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });

  try {
    const shutdownSession = storage.createSession({
      title: '普通退出任务',
      workspaceRoot: ctx.workspaceDir,
      workMode: 'chat',
    });
    storage.acquireSessionLease({
      sessionId: shutdownSession.id,
      holderProcessId: 'proc-normal',
      leaseToken: 'lease-normal',
      ttlMs: 30_000,
    });
    const turnA = storage.createTurn({
      id: 'turn-shutdown',
      sessionId: shutdownSession.id,
      providerId: 'p',
      modelId: 'm',
    });
    storage.upsertMessage({
      id: 'msg-u-a',
      sessionId: shutdownSession.id,
      turnId: turnA.id,
      role: 'user',
      content: '重构侧栏归档逻辑',
      status: 'completed',
    });
    storage.upsertMessage({
      id: 'msg-a-a',
      sessionId: shutdownSession.id,
      turnId: turnA.id,
      role: 'assistant',
      content: '已分析三个入口',
      status: 'running',
    });
    storage.updateSessionStatus(shutdownSession.id, 'running', turnA.id);

    clock.advanceMs(5_000);
    flushStoppedTurnsOnShutdown(storage, 'proc-normal', clock.nowIso(), {
      explicitRestart: false,
    });

    const cpShutdown = storage.getAppState(turnContinuationKey(shutdownSession.id)) as TurnContinuationCheckpoint;
    assert.equal(cpShutdown.reason, 'shutdown');
    assert.equal(cpShutdown.autoResume, false);
    assert.equal(cpShutdown.interrupted, true);
    assert.equal(cpShutdown.userPrompt, '重构侧栏归档逻辑');
    assert.equal(cpShutdown.assistantPartial, '已分析三个入口');

    // 显式重启 + Goal 模式
    const restartSession = storage.createSession({
      title: '显式重启目标',
      workspaceRoot: ctx.workspaceDir,
      workMode: 'goal',
    });
    storage.setSessionGoal(restartSession.id, {
      objective: '补齐全部单测并跑绿',
      status: 'active',
      continuation: true,
    });
    storage.acquireSessionLease({
      sessionId: restartSession.id,
      holderProcessId: 'proc-restart',
      leaseToken: 'lease-restart',
      ttlMs: 30_000,
    });
    const turnB = storage.createTurn({
      id: 'turn-restart',
      sessionId: restartSession.id,
      providerId: 'p',
      modelId: 'm',
    });
    storage.upsertMessage({
      id: 'msg-u-b',
      sessionId: restartSession.id,
      turnId: turnB.id,
      role: 'user',
      content: '开始持续推进单测',
      status: 'completed',
    });
    storage.upsertMessage({
      id: 'msg-a-b',
      sessionId: restartSession.id,
      turnId: turnB.id,
      role: 'assistant',
      content: '已跑完前两批单测',
      status: 'running',
    });
    storage.updateSessionStatus(restartSession.id, 'running', turnB.id);

    clock.advanceMs(5_000);
    flushStoppedTurnsOnShutdown(storage, 'proc-restart', clock.nowIso(), {
      explicitRestart: true,
    });

    assert.equal(storage.getSessionGoal(restartSession.id)?.status, 'paused', '关闭时原 Goal 先暂停');
    const cpRestart = storage.getAppState(turnContinuationKey(restartSession.id)) as TurnContinuationCheckpoint;
    assert.equal(cpRestart.reason, 'explicit_restart');
    assert.equal(cpRestart.autoResume, true);
    assert.equal(cpRestart.interrupted, true);
    assert.equal(cpRestart.goalObjective, '补齐全部单测并跑绿');

    // 重启后新实例读出列表并接续：Goal 重新激活为 active + continuation=true
    const { provider } = makeControllableProvider();
    const freshStorage = new SqliteStorage({
      ...ctx,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    try {
      const freshService = new SessionService({ storage: freshStorage, providerPort: provider, clock });
      const items = freshService.listTurnContinuations();
      assert.equal(items.length, 2);
      assert.equal(items[0]!.sessionId, restartSession.id);
      assert.equal(items[0]!.autoResume, true);
      assert.equal(items[1]!.sessionId, shutdownSession.id);
      assert.equal(items[1]!.autoResume, false);

      // 忽略普通退出项后不再列出
      freshService.dismissTurnContinuation(shutdownSession.id);
      assert.deepEqual(
        freshService.listTurnContinuations().map((i) => i.sessionId),
        [restartSession.id],
      );

      // 接续显式重启项：Goal 重激活
      const resumed = await freshService.resumeTurnContinuation(restartSession.id);
      assert.ok(resumed !== null);
      assert.equal(freshStorage.getSessionGoal(restartSession.id)?.status, 'active');
      assert.equal(freshStorage.getSessionGoal(restartSession.id)?.continuation, true);
      freshService.disposeGoalRecovery();
    } finally {
      freshStorage.close();
    }
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test.each(['cancelled', 'failed', 'scheduled'] as const)('只有成功安排重启才保存自动接续断点（%s）', (outcome) => {
  const h = createIpcTestHarness();
  const workspaceDir = h.runtime.layout.defaultWorkspaceDir;
  try {
    const session = h.runtime.service.createSession({ title: '重启测试', workspaceRoot: workspaceDir });
    h.runtime.storage.acquireSessionLease({
      sessionId: session.id,
      holderProcessId: h.runtime.service.processId,
      leaseToken: 'lease-live',
      ttlMs: 30_000,
    });
    const turn = h.runtime.storage.createTurn({
      id: 'turn-live',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    h.runtime.storage.upsertMessage({
      id: 'msg-live',
      sessionId: session.id,
      turnId: turn.id,
      role: 'user',
      content: '持续跑任务',
      status: 'completed',
    });
    h.runtime.storage.updateSessionStatus(session.id, 'running', turn.id);

    const flush = vi.spyOn(h.runtime.storage, 'setAppState');
    const relaunch = vi.fn(() => {
      if (outcome === 'failed') throw new Error('round9 relaunch regression');
    });
    const quit = () => {
      if (outcome !== 'cancelled') h.runtime.dispose();
    };
    assert.equal(h.runtime.relaunchAfterQuit(quit, relaunch, true), outcome === 'scheduled');
    if (outcome === 'cancelled') {
      assert.equal(h.runtime.storage.getAppState(turnContinuationKey(session.id)), undefined);
      h.runtime.dispose();
    }
    assert.equal(relaunch.mock.calls.length, outcome === 'cancelled' ? 0 : 1);
    const write = flush.mock.calls.find(([key]) => key === turnContinuationKey(session.id));
    const cp = write?.[1] as TurnContinuationCheckpoint;
    assert.equal(cp.reason, outcome === 'scheduled' ? 'explicit_restart' : 'shutdown');
    assert.equal(cp.autoResume, outcome === 'scheduled');
    assert.equal(cp.interrupted, true);
  } finally {
    h.cleanup();
  }
});
