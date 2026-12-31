import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'vitest';
import {
  assertAuditRecordCannotAuthorize,
  createApprovalActionIdentity,
  verifyApprovalBinding,
} from '../../src/core/approval.js';
import { isCoreError } from '../../src/core/errors.js';
import type {
  ApprovalPort,
  CredentialPort,
  ProviderPort,
  ProviderStreamChunk,
  ProviderTurnRequest,
} from '../../src/core/ports.js';
import {
  SessionService,
  createCoreRendererBridge,
} from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalDecision, ApprovalRequest, RunEvent } from '../../src/shared/contracts.js';
import { GENUI_TEACHING_TEXT } from '../../src/shared/genui/teaching.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

class InMemoryCredentialDouble implements CredentialPort {
  private readonly keys = new Map<string, string>();
  async hasKey(providerId: string): Promise<boolean> {
    return this.keys.has(providerId);
  }
  async setKey(providerId: string, apiKey: string): Promise<void> {
    this.keys.set(providerId, apiKey);
  }
  async getKey(providerId: string): Promise<string | null> {
    return this.keys.get(providerId) ?? null;
  }
  async deleteKey(providerId: string): Promise<void> {
    this.keys.delete(providerId);
  }
}

test('未注入适配器时显式返回 UNSUPPORTED，绝不假成功或伪造模型输出', async () => {
  const ctx = createIsolatedTestContext();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const service = new SessionService({ storage });
    const bridge = createCoreRendererBridge(service);

    const session = await bridge.createSession({
      title: '未接线测试',
      workspaceRoot: ctx.workspaceDir,
    });

    await assert.rejects(
      () => bridge.send({ sessionId: session.id, text: '你好' }),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.hasProviderKey('deepseek'),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.setProviderKey({ providerId: 'deepseek', apiKey: 'sk-test' }),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.workbenchReadFile({ sessionId: session.id, path: 'a.txt' }),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.workbenchReadTree({ sessionId: session.id }),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.workbenchGetDiff({ sessionId: session.id }),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.workbenchPtyCreate({ sessionId: session.id }),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    assert.throws(
      () => bridge.workbenchPtySubscribe('pty_1', () => {}),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );
    await assert.rejects(
      () => bridge.deleteProviderKey('deepseek'),
      (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
    );

    // 确认未伪造任何消息或轮次
    assert.equal(storage.listTurns(session.id).length, 0);
    assert.equal(storage.listMessages(session.id).length, 0);
    storage.close();
  } finally {
    ctx.cleanup();
  }
});

test('SessionService 流式对话、停止中断、错误记录、事件序列与 ProviderConfig 不含密钥', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    let mode: 'complete' | 'slow-abort' | 'error' = 'complete';
    const capturedRequests: ProviderTurnRequest[] = [];
    const providerPort: ProviderPort = {
      name: 'test-double',
      async *streamTurn(
        request: ProviderTurnRequest,
        signal: AbortSignal,
      ): AsyncIterable<ProviderStreamChunk> {
        capturedRequests.push(request);
        if (mode === 'complete') {
          yield { type: 'reasoning-delta', delta: '先分析' };
          yield { type: 'text-delta', delta: '你好，' };
          yield { type: 'text-delta', delta: '九十里路。' };
          yield {
            type: 'usage',
            usage: {
              callId: request.callId,
              role: 'main',
              providerId: request.providerId,
              modelId: request.modelId,
              status: 'completed',
              inputTokens: 120,
              cacheReadTokens: 60,
              outputTokens: 30,
              cacheInclusion: 'inclusive',
              outputDurationMs: 1500,
              contextWindowTokens: 64000,
            },
          };
          yield { type: 'finish', finishReason: 'stop' };
          return;
        }
        if (mode === 'slow-abort') {
          yield { type: 'text-delta', delta: '部分输出' };
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return;
        }
        yield { type: 'text-delta', delta: '半截内容' };
        throw new Error('模拟上游超时');
      },
    };

    const credentials = new InMemoryCredentialDouble();
    const service = new SessionService({
      storage,
      providerPort,
      credentialPort: credentials,
      clock,
    });
    const bridge = createCoreRendererBridge(service);

    const savedCfg = await bridge.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModelId: 'deepseek-chat',
    });
    assert.equal(savedCfg.hasApiKey, false);
    assert.equal('apiKey' in savedCfg, false);

    await bridge.setProviderKey({ providerId: 'deepseek', apiKey: 'sk-synthetic-only' });
    const configs = await bridge.listProviderConfigs();
    const firstConfig = configs[0];
    assert.ok(firstConfig);
    assert.equal(firstConfig.hasApiKey, true);
    assert.equal('apiKey' in firstConfig, false);

    const session = await bridge.createSession({
      title: '流式测试',
      workspaceRoot: ctx.workspaceDir,
    });

    const receivedEvents: RunEvent[] = [];
    const unsubscribe = bridge.subscribe(session.id, (evt) => receivedEvents.push(evt));

    // 1. 正常完成轮次（含 thinkingMode / reasoningEffort 透传）
    const res1 = await bridge.send({
      sessionId: session.id,
      text: '打个招呼',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      thinkingMode: 'enabled',
      reasoningEffort: 'high',
    });
    assert.equal(capturedRequests[0]?.thinkingMode, 'enabled');
    assert.equal(capturedRequests[0]?.reasoningEffort, 'high');
    assert.equal(res1.turn.status, 'completed');
    assert.equal(res1.assistantMessage?.content, '你好，九十里路。');
    assert.equal(res1.assistantMessage?.reasoning, '先分析');
    assert.equal(res1.usage.total.outputTokens, 30);
    assert.equal(res1.usage.latestMainTokensPerSecond, 20);
    assert.equal(storage.getSessionLease(session.id), null);

    // 验证持久化事件 seq 严格单调递增（流式 message.delta 为内存实时事件，seq=0 不写库，UX-15）
    const persistedEvents = receivedEvents.filter((e) => e.type !== 'message.delta');
    for (let i = 1; i < persistedEvents.length; i += 1) {
      const curr = persistedEvents[i];
      const prev = persistedEvents[i - 1];
      assert.ok(curr && prev);
      assert.equal(curr.seq, prev.seq + 1);
    }
    assert.ok(receivedEvents.some((e) => e.type === 'message.delta'));

    // 2. 停止中断轮次
    mode = 'slow-abort';
    const sendPromise = bridge.send({
      sessionId: session.id,
      text: '长输出测试',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    // 等待产生第一块 delta 后触发 stop
    await new Promise((r) => setTimeout(r, 20));
    const stopRes = await bridge.stop(session.id);
    assert.equal(stopRes.stopped, true);
    const res2 = await sendPromise;
    assert.equal(res2.turn.status, 'stopped');
    assert.equal(res2.assistantMessage?.content, '部分输出');
    assert.equal(storage.getSessionLease(session.id), null);

    // 3. 模型报错轮次
    mode = 'error';
    await assert.rejects(() =>
      bridge.send({
        sessionId: session.id,
        text: '触发错误',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      }),
    );
    const detail = await bridge.getSession(session.id);
    assert.equal(detail?.session.status, 'failed');
    assert.equal(detail?.turns.at(-1)?.status, 'failed');

    // 4. resume 续聊透传 thinkingMode / reasoningEffort（含 null）
    mode = 'complete';
    const resumed = await bridge.resume({
      sessionId: session.id,
      text: '恢复并继续',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      thinkingMode: 'disabled',
      reasoningEffort: null,
    });
    assert.equal(resumed.continuedTurn?.turn.status, 'completed');
    assert.equal(capturedRequests.at(-1)?.thinkingMode, 'disabled');
    assert.equal(capturedRequests.at(-1)?.reasoningEffort, null);

    unsubscribe();
    storage.close();
  } finally {
    ctx.cleanup();
  }
});

test('审批绑定动作摘要、默认 fail-closed 拒绝、防篡改校验与审计非授权约束', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    // 默认无交互应答器时必须 fail-closed 拒绝并写入 auditOnly=true
    const failClosedService = new SessionService({ storage, clock, processId: 'proc_fc' });
    const session = failClosedService.createSession({
      title: '审批测试',
      workspaceRoot: ctx.workspaceDir,
    });
    const turn = storage.createTurn({
      id: 'turn_appr',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    await assert.rejects(
      () =>
        failClosedService.requestAndAuditApproval({
          sessionId: session.id,
          turnId: turn.id,
          callId: 'call_write_1',
          action: {
            toolName: 'write_file',
            actionType: 'write',
            normalizedPath: path.join(ctx.workspaceDir, 'note.txt'),
            afterContentHash: 'hash_v1',
          },
          summary: '写入 note.txt',
          consequence: '将创建或覆盖 note.txt',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    const auditsAfterDeny = storage.listApprovalAudits(session.id);
    assert.equal(auditsAfterDeny.length, 1);
    const firstAudit = auditsAfterDeny[0];
    assert.ok(firstAudit);
    assert.equal(firstAudit.decision, 'denied');
    assert.equal(firstAudit.auditOnly, true);

    // 审计记录绝对不能被当作执行授权
    assert.throws(
      () => assertAuditRecordCannotAuthorize(firstAudit),
      (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
    );

    // 测试动作摘要绑定防篡改与过期检查
    const actionV1 = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_write_2',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: path.join(ctx.workspaceDir, 'target.txt'),
      afterContentHash: 'hash_orig',
    });
    const req: ApprovalRequest = {
      id: 'appr_fixed',
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_write_2',
      action: actionV1,
      summary: '写入 target.txt',
      consequence: '写入 10 字节',
      isProtectedPath: false,
      isCrossWorkspace: false,
      sendsToModel: false,
      requestedAt: clock.nowIso(),
      expiresAt: new Date(clock.nowMs() + 10_000).toISOString(),
    };
    const approvedDecision: ApprovalDecision = {
      approvalId: req.id,
      sessionId: session.id,
      actionDigest: actionV1.actionDigest,
      decision: 'approved',
      decidedByProcessId: 'proc_ui',
      reason: null,
      decidedAt: clock.nowIso(),
    };

    assert.equal(
      verifyApprovalBinding(req, approvedDecision, actionV1, clock.nowIso()).valid,
      true,
    );

    // 改写内容哈希后校验必须失效
    const tamperedAction = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_write_2',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: path.join(ctx.workspaceDir, 'target.txt'),
      afterContentHash: 'hash_tampered',
    });
    const mismatchRes = verifyApprovalBinding(req, approvedDecision, tamperedAction, clock.nowIso());
    assert.equal(mismatchRes.valid, false);

    // 过期后校验必须失效
    clock.advanceMs(20_000);
    const expiredRes = verifyApprovalBinding(req, approvedDecision, actionV1, clock.nowIso());
    assert.equal(expiredRes.valid, false);

    // 注入批准应答器时正常通过并写审计
    const approvePort: ApprovalPort = {
      async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'proc_ok',
          reason: '测试同意',
          decidedAt: clock.nowIso(),
        };
      },
    };
    const okService = new SessionService({
      storage,
      approvalPort: approvePort,
      clock,
      processId: 'proc_ok',
    });
    const turnOk = storage.createTurn({
      id: 'turn_appr_ok',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const outcome = await okService.requestAndAuditApproval({
      sessionId: session.id,
      turnId: turnOk.id,
      callId: 'call_write_3',
      action: {
        toolName: 'write_file',
        actionType: 'write',
        normalizedPath: path.join(ctx.workspaceDir, 'ok.txt'),
        afterContentHash: 'hash_ok',
      },
      summary: '写入 ok.txt',
      consequence: '创建 ok.txt',
    });
    assert.equal(outcome.decision.decision, 'approved');
    assert.equal(outcome.audit.auditOnly, true);
    assert.equal(outcome.audit.decision, 'approved');
  } finally {
    try {
      storage.close();
    } catch {
      // ignore if already closed
    }
    ctx.cleanup();
  }
});

test('流式 partial 持久化与崩溃重开事件重放重建（不伪 complete）', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage1 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const readerStorage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let deltasDeliveredResolve!: () => void;
    const deltasDelivered = new Promise<void>((resolve) => {
      deltasDeliveredResolve = resolve;
    });

    const provider1: ProviderPort = {
      name: 'crash-sim-provider',
      async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
        yield { type: 'reasoning-delta', delta: '思考A' };
        yield { type: 'text-delta', delta: '半截正文1-' };
        // 在节流窗口内再发第二个 delta，测试重放重建是否能补齐尾部节流未落盘增量
        yield { type: 'text-delta', delta: '半截正文2' };
        deltasDeliveredResolve();
        await streamGate;
      },
    };

    const service1 = new SessionService({
      storage: storage1,
      providerPort: provider1,
      clock,
      processId: 'proc_crashed',
      leaseTtlMs: 5_000,
      leaseHeartbeatIntervalMs: 10_000,
      partialFlushIntervalMs: 10_000,
    });

    const session = service1.createSession({
      title: '崩溃恢复 partial 测试',
      workspaceRoot: ctx.workspaceDir,
    });

    const send1Promise = service1.send({
      sessionId: session.id,
      text: '开始生成',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    await deltasDelivered;

    // 1. 尚在流式中，首片 delta 已即时 upsert 到 messages，且状态为 running（绝不伪装 completed）
    const midStreamMessages = readerStorage.listMessages(session.id);
    const midAssistant = midStreamMessages.find((m) => m.role === 'assistant');
    assert.ok(midAssistant);
    assert.equal(midAssistant.status, 'running');
    assert.equal(midAssistant.reasoning, '思考A');

    // 2. 推进时钟模拟 proc_crashed 突然掉线且租约过期，由新进程打开数据库并调用 resume()
    clock.advanceMs(6_000);
    const service2 = new SessionService({
      storage: readerStorage,
      clock,
      processId: 'proc_recovered',
    });

    const resumed = await service2.resume({ sessionId: session.id });
    assert.equal(resumed.recoveredStaleRun, true);
    assert.equal(resumed.detail.session.status, 'failed');
    assert.equal(resumed.detail.turns[0]?.status, 'failed');

    // 流式首片正文及推理已随节流快照落盘，崩溃恢复后状态收敛为 failed（不伪装 completed），
    // 且逐词 message.delta 不再膨胀 run_events 表（UX-15）。
    const recoveredAssistant = resumed.detail.messages.find((m) => m.role === 'assistant');
    assert.ok(recoveredAssistant);
    assert.equal(recoveredAssistant.status, 'failed');
    assert.equal(recoveredAssistant.reasoning, '思考A');
    assert.equal(recoveredAssistant.content, '半截正文1-');

    // 清理挂起的 generator，旧 writer 因失去租约必须报错而不得覆写恢复后的状态
    releaseStream();
    await assert.rejects(
      () => send1Promise,
      (err) => isCoreError(err) && err.code === 'LEASE_CONFLICT',
    );
    assert.equal(readerStorage.getSession(session.id)?.status, 'failed');
    assert.equal(
      readerStorage.listMessages(session.id).find((m) => m.role === 'assistant')?.status,
      'failed',
    );

    readerStorage.close();
    storage1.close();
  } finally {
    ctx.cleanup();
  }
});

test('租约被接管后心跳中止旧运行，旧 writer 后续写入被全面阻断且不破坏新 writer 状态', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storageA = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const storageB = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    let firstChunkSent!: () => void;
    const firstChunkDone = new Promise<void>((resolve) => {
      firstChunkSent = resolve;
    });
    let allowSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      allowSecondChunk = resolve;
    });
    let observedAbortInOldStream = false;

    const providerA: ProviderPort = {
      name: 'old-writer-provider',
      async *streamTurn(
        _req: ProviderTurnRequest,
        signal: AbortSignal,
      ): AsyncIterable<ProviderStreamChunk> {
        signal.addEventListener(
          'abort',
          () => {
            observedAbortInOldStream = true;
          },
          { once: true },
        );
        yield { type: 'text-delta', delta: '旧进程第一段' };
        firstChunkSent();
        await secondChunkGate;
        // 若未被心跳提前 abort，继续尝试输出第二段时也必须被 assertStillHoldsLease 拦截
        yield { type: 'text-delta', delta: '越权旧增量不得落盘' };
      },
    };

    const providerB: ProviderPort = {
      name: 'new-writer-provider',
      async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
        yield { type: 'text-delta', delta: '新进程合法输出' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };

    const serviceA = new SessionService({
      storage: storageA,
      providerPort: providerA,
      clock,
      processId: 'proc_A',
      leaseTtlMs: 2_000,
      leaseHeartbeatIntervalMs: 50,
      partialFlushIntervalMs: 0,
    });
    const serviceB = new SessionService({
      storage: storageB,
      providerPort: providerB,
      clock,
      processId: 'proc_B',
      leaseTtlMs: 5_000,
      leaseHeartbeatIntervalMs: 1_000,
      partialFlushIntervalMs: 0,
    });

    const session = serviceA.createSession({
      title: '租约接管测试',
      workspaceRoot: ctx.workspaceDir,
    });

    const runA = serviceA.send({
      sessionId: session.id,
      text: '旧请求',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    await firstChunkDone;

    // 模拟时钟越过 A 的 TTL，B 接管该会话租约并完成新轮次
    clock.advanceMs(3_000);
    const resB = await serviceB.send({
      sessionId: session.id,
      text: '新进程接管请求',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    assert.equal(resB.turn.status, 'completed');
    assert.equal(resB.assistantMessage?.content, '新进程合法输出');

    // 等待 A 的心跳检测到租约丢失并触发 abort
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(observedAbortInOldStream, true);

    allowSecondChunk();
    await assert.rejects(
      () => runA,
      (err) => isCoreError(err) && err.code === 'LEASE_CONFLICT',
    );

    // 验证 B 写入的最终会话状态、消息和事件流未被 A 覆写或污染
    const finalDetail = serviceB.getSessionDetail(session.id)!;
    assert.equal(finalDetail.session.status, 'completed');
    assert.equal(
      finalDetail.messages.some((m) => m.content.includes('越权旧增量不得落盘')),
      false,
    );
    assert.equal(finalDetail.turns.at(-1)?.id, resB.turn.id);
    assert.equal(finalDetail.turns.at(-1)?.status, 'completed');

    storageB.close();
    storageA.close();
  } finally {
    ctx.cleanup();
  }
});

test('registerInteractiveApproval 支持 timeout 与 AbortSignal 清理，不无尽挂起', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({ storage, clock, processId: 'proc_appr' });
    const session = service.createSession({
      title: '审批清理测试',
      workspaceRoot: ctx.workspaceDir,
    });
    const turn = storage.createTurn({
      id: 'turn_appr_cleanup',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const mkReq = (id: string, ttlMs = 120_000): ApprovalRequest => {
      const action = createApprovalActionIdentity({
        sessionId: session.id,
        turnId: turn.id,
        callId: `call_${id}`,
        toolName: 'write_file',
        actionType: 'write',
        normalizedPath: path.join(ctx.workspaceDir, `${id}.txt`),
        afterContentHash: 'h1',
      });
      return {
        id,
        sessionId: session.id,
        turnId: turn.id,
        callId: `call_${id}`,
        action,
        summary: id,
        consequence: 'test',
        isProtectedPath: false,
        isCrossWorkspace: false,
        sendsToModel: false,
        requestedAt: clock.nowIso(),
        expiresAt: new Date(clock.nowMs() + ttlMs).toISOString(),
      };
    };

    // 1. timeoutMs 自动超时返回 timedOut 并清理
    const reqTimeout = mkReq('appr_timeout');
    const timedOutDecision = await service.registerInteractiveApproval(reqTimeout, {
      timeoutMs: 25,
    });
    assert.equal(timedOutDecision.decision, 'timedOut');
    assert.throws(
      () =>
        service.submitInteractiveApproval({
          sessionId: session.id,
          approvalId: reqTimeout.id,
          decision: 'approved',
        }),
      (err) => isCoreError(err) && err.code === 'NOT_FOUND',
    );

    // 2. AbortSignal 取消返回 aborted 并清理
    const reqAbort = mkReq('appr_abort');
    const ac = new AbortController();
    const waitPromise = service.registerInteractiveApproval(reqAbort, {
      signal: ac.signal,
      timeoutMs: 5_000,
    });
    ac.abort();
    const abortedDecision = await waitPromise;
    assert.equal(abortedDecision.decision, 'aborted');
    assert.throws(
      () =>
        service.submitInteractiveApproval({
          sessionId: session.id,
          approvalId: reqAbort.id,
          decision: 'approved',
        }),
      (err) => isCoreError(err) && err.code === 'NOT_FOUND',
    );

    storage.close();
  } finally {
    ctx.cleanup();
  }
});

test('P1-1 审批校验先于审计落盘：过期/篡改不记 approved、aborted 抛 ABORTED 并统一收口 stopped、迟到审批不覆盖新 run、移除 signal 监听', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage1 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const storage2 = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    const s1 = storage1.createSession({ title: 'S1', workspaceRoot: ctx.workspaceDir });
    const s2 = storage1.createSession({ title: 'S2', workspaceRoot: ctx.workspaceDir });
    const t2 = storage1.createTurn({ id: 'turn_other_s2', sessionId: s2.id, providerId: 'p', modelId: 'm' });
    const t1 = storage1.createTurn({ id: 'turn_s1_appr', sessionId: s1.id, providerId: 'p', modelId: 'm' });

    // 1. 跨会话 turn 归属校验拒绝
    const svcCheck = new SessionService({ storage: storage1, clock, processId: 'p_check' });
    await assert.rejects(
      () =>
        svcCheck.requestAndAuditApproval({
          sessionId: s1.id,
          turnId: t2.id,
          callId: 'call_x',
          action: { toolName: 'write_file', actionType: 'write', normalizedPath: path.join(ctx.workspaceDir, 'x') },
          summary: 'x',
          consequence: 'x',
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.equal(storage1.listApprovalAudits(s1.id).length, 0);

    // 2. 过期或摘要被篡改时，即使 approvalPort 返回 approved，也必须在 verify 之后落盘 timedOut/denied（绝不记 approved）
    const fakeExpiredApprovePort: ApprovalPort = {
      async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
        clock.advanceMs(5_000); // 越过 ttlMs=1000
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved',
          decidedByProcessId: 'p_ui',
          reason: null,
          decidedAt: clock.nowIso(),
        };
      },
    };
    const svcExpired = new SessionService({
      storage: storage1,
      approvalPort: fakeExpiredApprovePort,
      clock,
      processId: 'p_exp',
    });
    await assert.rejects(
      () =>
        svcExpired.requestAndAuditApproval({
          sessionId: s1.id,
          turnId: t1.id,
          callId: 'call_exp',
          action: { toolName: 'write_file', actionType: 'write', normalizedPath: path.join(ctx.workspaceDir, 'exp.txt') },
          summary: '写入 exp.txt',
          consequence: '写入',
          ttlMs: 1_000,
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
    );
    const auditsExp = storage1.listApprovalAudits(s1.id);
    assert.equal(auditsExp.at(-1)?.decision, 'timedOut');
    assert.notEqual(auditsExp.at(-1)?.decision, 'approved');

    // 3. 篡改 digest 时落盘 denied（绝不记 approved）
    const t1Tamper = storage1.createTurn({ id: 'turn_s1_tamper', sessionId: s1.id, providerId: 'p', modelId: 'm' });
    const tamperApprovePort: ApprovalPort = {
      async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: 'tampered_digest',
          decision: 'approved',
          decidedByProcessId: 'p_ui',
          reason: null,
          decidedAt: clock.nowIso(),
        };
      },
    };
    const svcTamper = new SessionService({
      storage: storage1,
      approvalPort: tamperApprovePort,
      clock,
      processId: 'p_tamper',
    });
    await assert.rejects(
      () =>
        svcTamper.requestAndAuditApproval({
          sessionId: s1.id,
          turnId: t1Tamper.id,
          callId: 'call_tamper',
          action: { toolName: 'write_file', actionType: 'write', normalizedPath: path.join(ctx.workspaceDir, 't.txt') },
          summary: '写入 t.txt',
          consequence: '写入',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
    );
    assert.equal(storage1.listApprovalAudits(s1.id).at(-1)?.decision, 'denied');

    // 4. 在 send() 内审批被取消/aborted：抛出 ABORTED，由 send() 统一收口为 stopped 且移除 signal 监听
    const abortState: { service?: SessionService } = {};
    let removedListenersCount = 0;
    const abortableApprovalPort: ApprovalPort = {
      async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'aborted',
          decidedByProcessId: 'p_ui',
          reason: '用户停止',
          decidedAt: clock.nowIso(),
        };
      },
    };
    const providerCallingApproval: ProviderPort = {
      name: 'approval-in-send',
      async *streamTurn(req: ProviderTurnRequest, signal: AbortSignal): AsyncIterable<ProviderStreamChunk> {
        const trackedSignal = {
          aborted: signal.aborted,
          addEventListener: signal.addEventListener.bind(signal),
          removeEventListener: (
            type: Parameters<AbortSignal['removeEventListener']>[0],
            listener: Parameters<AbortSignal['removeEventListener']>[1],
          ) => {
            removedListenersCount += 1;
            signal.removeEventListener(type, listener);
          },
        } as unknown as AbortSignal;
        await abortState.service!.requestAndAuditApproval({
          sessionId: req.sessionId,
          turnId: req.turnId,
          callId: req.callId,
          action: { toolName: 'write_file', actionType: 'write', normalizedPath: path.join(ctx.workspaceDir, 'ab.txt') },
          summary: '写入 ab.txt',
          consequence: '写入',
          signal: trackedSignal,
        });
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    abortState.service = new SessionService({
      storage: storage1,
      providerPort: providerCallingApproval,
      approvalPort: abortableApprovalPort,
      clock,
      processId: 'p_abort_send',
    });
    const resAborted = await abortState.service.send({
      sessionId: s1.id,
      text: '触发审批取消',
      providerId: 'p',
      modelId: 'm',
    });
    assert.equal(resAborted.turn.status, 'stopped');
    assert.equal(storage1.getSession(s1.id)?.status, 'stopped');
    assert.equal(removedListenersCount, 1);

    // 5. 审批窗口期内租约过期并被新 run 接管后，迟到审批不得写入审计或覆盖新 run 状态
    let resolveParkedApproval!: (d: ApprovalDecision) => void;
    let parkedRequest!: ApprovalRequest;
    let approvalParkedResolve!: () => void;
    const approvalParked = new Promise<void>((r) => {
      approvalParkedResolve = r;
    });

    const oldHolder: { service?: SessionService } = {};
    const parkedApprovalPort: ApprovalPort = {
      requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
        parkedRequest = request;
        approvalParkedResolve();
        return new Promise((resolve) => {
          resolveParkedApproval = resolve;
        });
      },
    };
    const providerParked: ProviderPort = {
      name: 'parked-in-approval',
      async *streamTurn(req: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
        await oldHolder.service!.requestAndAuditApproval({
          sessionId: req.sessionId,
          turnId: req.turnId,
          callId: req.callId,
          action: { toolName: 'write_file', actionType: 'write', normalizedPath: path.join(ctx.workspaceDir, 'late.txt') },
          summary: '迟到审批',
          consequence: '写入',
          ttlMs: 120_000,
        });
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const providerNew: ProviderPort = {
      name: 'new-takeover',
      async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
        yield { type: 'text-delta', delta: '新运行完成' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    oldHolder.service = new SessionService({
      storage: storage1,
      providerPort: providerParked,
      approvalPort: parkedApprovalPort,
      clock,
      processId: 'p_old_appr',
      leaseTtlMs: 2_000,
      leaseHeartbeatIntervalMs: 10_000,
    });
    const svcNew = new SessionService({
      storage: storage2,
      providerPort: providerNew,
      clock,
      processId: 'p_new_appr',
      leaseTtlMs: 5_000,
    });

    const oldRunPromise = oldHolder.service.send({
      sessionId: s1.id,
      text: '发起将过期的审批',
      providerId: 'p',
      modelId: 'm',
    });
    await approvalParked;

    clock.advanceMs(3_000);
    const newRes = await svcNew.send({
      sessionId: s1.id,
      text: '新进程接管并完成',
      providerId: 'p',
      modelId: 'm',
    });
    assert.equal(newRes.turn.status, 'completed');

    // 此时迟到审批返回 approved，必须被 LEASE_CONFLICT 拦下且不得把审计改为 approved 或覆盖 completed 状态
    resolveParkedApproval({
      approvalId: parkedRequest.id,
      sessionId: parkedRequest.sessionId,
      actionDigest: parkedRequest.action.actionDigest,
      decision: 'approved',
      decidedByProcessId: 'p_ui',
      reason: null,
      decidedAt: clock.nowIso(),
    });
    await assert.rejects(
      () => oldRunPromise,
      (err) => isCoreError(err) && err.code === 'LEASE_CONFLICT',
    );

    const lateAudit = storage2.listApprovalAudits(s1.id).find((a) => a.approvalId === parkedRequest.id);
    assert.ok(lateAudit);
    assert.notEqual(lateAudit.decision, 'approved');
    assert.equal(storage2.getSession(s1.id)?.status, 'completed');

    storage2.close();
    storage1.close();
  } finally {
    ctx.cleanup();
  }
});

test('P1-2 同实例新run不因旧run finally删除activeRuns、迟到公开写接口被拒、recordToolMessage原子fenced、stop保留stopped usage', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    let callNum = 0;
    let releaseOldRun!: () => void;
    const oldRunGate = new Promise<void>((r) => {
      releaseOldRun = r;
    });
    let oldRunStartedResolve!: () => void;
    const oldRunStarted = new Promise<void>((r) => {
      oldRunStartedResolve = r;
    });
    let releaseNewRun!: () => void;
    const newRunGate = new Promise<void>((r) => {
      releaseNewRun = r;
    });
    let newRunStartedResolve!: () => void;
    const newRunStarted = new Promise<void>((r) => {
      newRunStartedResolve = r;
    });

    const svcHolder: { svc?: SessionService } = {};
    const dualProvider: ProviderPort = {
      name: 'dual-run',
      async *streamTurn(req: ProviderTurnRequest, signal: AbortSignal): AsyncIterable<ProviderStreamChunk> {
        callNum += 1;
        if (callNum === 1) {
          yield { type: 'text-delta', delta: '旧运行' };
          oldRunStartedResolve();
          await oldRunGate;
          return;
        }
        if (callNum === 2) {
          // 合法活跃轮次内通过 recordToolMessage 写入工具结果与文件变更
          svcHolder.svc!.recordToolMessage({
            sessionId: req.sessionId,
            turnId: req.turnId,
            toolCallId: 'tc_1',
            toolName: 'write_file',
            content: '{"ok":true}',
            status: 'completed',
            fileChange: {
              path: path.join(ctx.workspaceDir, 'tool.txt'),
              previousPath: null,
              operation: 'create',
              addedLines: 1,
              removedLines: 0,
              patch: '+hi',
              beforeHash: null,
              afterHash: 'h1',
              isBinary: false,
            },
          });
          yield { type: 'text-delta', delta: '新运行中' };
          newRunStartedResolve();
          await newRunGate;
          if (signal.aborted) {
            // 验证 stop() 后 provider 收尾 yield 的 stopped/unknown usage 不被丢弃
            yield {
              type: 'usage',
              usage: {
                callId: req.callId,
                role: 'main',
                providerId: req.providerId,
                modelId: req.modelId,
                status: 'stopped',
                inputTokens: 250,
                outputTokens: null,
                cacheReadTokens: null,
                cacheInclusion: null,
              },
            };
          }
          return;
        }
      },
    };

    const svc = new SessionService({
      storage,
      providerPort: dualProvider,
      clock,
      processId: 'proc_same_inst',
      leaseTtlMs: 2_000,
      leaseHeartbeatIntervalMs: 10_000,
    });
    svcHolder.svc = svc;
    const session = svc.createSession({ title: '同实例并发边界', workspaceRoot: ctx.workspaceDir });

    const pOld = svc.send({ sessionId: session.id, text: '旧任务', providerId: 'p', modelId: 'm' });
    await oldRunStarted;

    // 越过旧 run 的租约 TTL，同一 SessionService 实例启动新 run 并接管 activeRuns
    clock.advanceMs(3_000);
    const pNew = svc.send({ sessionId: session.id, text: '新任务', providerId: 'p', modelId: 'm' });
    await newRunStarted;

    // 释放旧 run，使其触发 LEASE_CONFLICT 并执行 finally；绝不能误删新 run 在 activeRuns 的条目
    releaseOldRun();
    await assert.rejects(
      () => pOld,
      (err) => isCoreError(err) && err.code === 'LEASE_CONFLICT',
    );

    // 验证新 run 仍在 activeRuns 中，可通过 stop() 正常中止，且保留了 stop 后 yield 的 stopped usage
    const stopRes = svc.stop(session.id);
    assert.equal(stopRes.stopped, true);
    releaseNewRun();
    const resNew = await pNew;
    assert.equal(resNew.turn.status, 'stopped');
    assert.equal(resNew.usage.total.inputTokens, 250);
    assert.equal(resNew.usage.total.outputTokens, null);

    // 验证工具消息与文件变更已成功落盘
    assert.equal(
      storage.listMessages(session.id).some((m) => m.role === 'tool' && m.toolCallId === 'tc_1'),
      true,
    );
    assert.equal(storage.listFileChanges(session.id).length, 1);

    // 迟到写入已终结轮次（resNew.turn.id 为 stopped）必须被公开写接口全部阻断
    assert.throws(
      () =>
        svc.recordUsage({
          callId: 'late_usage_call',
          sessionId: session.id,
          turnId: resNew.turn.id,
          role: 'main',
          providerId: 'p',
          modelId: 'm',
          status: 'completed',
          inputTokens: 999,
          createdAt: clock.nowIso(),
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        svc.recordFileChange({
          id: 'fc_late',
          sessionId: session.id,
          turnId: resNew.turn.id,
          callId: null,
          path: path.join(ctx.workspaceDir, 'late.txt'),
          previousPath: null,
          operation: 'create',
          addedLines: 1,
          removedLines: 0,
          patch: '+late',
          beforeHash: null,
          afterHash: 'h',
          isBinary: false,
          createdAt: clock.nowIso(),
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        svc.recordToolMessage({
          sessionId: session.id,
          turnId: resNew.turn.id,
          toolCallId: 'tc_late',
          toolName: 'write_file',
          content: 'late',
          status: 'completed',
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        svc.emitEvent({
          sessionId: session.id,
          turnId: resNew.turn.id,
          callId: null,
          owner: { kind: 'main', id: null, label: null },
          type: 'session.status',
          payload: { status: 'completed', reason: null },
        }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );

    storage.close();
  } finally {
    ctx.cleanup();
  }
});

test('P2-5 另进程有效租约期间只读 resume 零写副作用；直接 send 接管崩溃 run 先重放尾 delta 再排新轮次消息', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  let storageA: SqliteStorage | null = null;
  let storageB: SqliteStorage | null = null;
  try {
    storageA = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    storageB = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });

    let deltasSent!: () => void;
    const deltasSentDone = new Promise<void>((r) => {
      deltasSent = r;
    });
    let allowFinishA!: () => void;
    const finishAGate = new Promise<void>((r) => {
      allowFinishA = r;
    });

    const providerA: ProviderPort = {
      name: 'throttled-stream',
      async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
        yield { type: 'text-delta', delta: '首段-' };
        yield { type: 'text-delta', delta: '尾段节流未刷盘' };
        deltasSent();
        await finishAGate;
      },
    };

    const capturedB: ProviderTurnRequest[] = [];
    const providerB: ProviderPort = {
      name: 'takeover-sender',
      async *streamTurn(req: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
        capturedB.push(req);
        yield { type: 'text-delta', delta: '第二轮回答' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };

    const serviceA = new SessionService({
      storage: storageA,
      providerPort: providerA,
      clock,
      processId: 'proc_A',
      leaseTtlMs: 5_000,
      leaseHeartbeatIntervalMs: 10_000,
      partialFlushIntervalMs: 10_000,
    });
    const serviceB = new SessionService({
      storage: storageB,
      providerPort: providerB,
      clock,
      processId: 'proc_B',
      leaseTtlMs: 5_000,
      leaseHeartbeatIntervalMs: 10_000,
    });

    const session = serviceA.createSession({ title: 'P2-5 测试', workspaceRoot: ctx.workspaceDir });
    const runA = serviceA.send({ sessionId: session.id, text: '第一轮问题', providerId: 'p', modelId: 'm' });
    await deltasSentDone;

    // 1. A 仍持有有效未过期租约时，B 调用只读 resume 不得重放写库或改变运行状态
    const beforeEventsCount = storageB.listRunEvents(session.id).length;
    const beforeMsgContent = storageB.listMessages(session.id).find((m) => m.role === 'assistant')?.content;
    assert.equal(beforeMsgContent, '首段-');

    const roResume = await serviceB.resume({ sessionId: session.id });
    assert.equal(roResume.recoveredStaleRun, false);
    assert.equal(storageB.listRunEvents(session.id).length, beforeEventsCount);
    assert.equal(
      storageB.listMessages(session.id).find((m) => m.role === 'assistant')?.content,
      '首段-',
    );

    // 2. 时钟越过 A 租约 TTL，B 不调 resume 直接调 send() 接管
    clock.advanceMs(6_000);
    const resB = await serviceB.send({
      sessionId: session.id,
      text: '第二轮新问题',
      providerId: 'p',
      modelId: 'm',
    });
    assert.equal(resB.turn.status, 'completed');

    // 验证 B 的 provider 在 priorMessages 中已经看到第一轮已落盘的失败部分正文（'首段-'）；
    // 序列首位为 GenUI 围栏教学系统提示，紧接运行环境摘要（session-service 注入）。
    const reqBMessages = capturedB[0]?.messages ?? [];
    assert.equal(reqBMessages[0]?.role, 'system');
    assert.equal(reqBMessages[0]?.content, GENUI_TEACHING_TEXT);
    assert.equal(reqBMessages[1]?.role, 'system');
    assert.ok(
      typeof reqBMessages[1]?.content === 'string' &&
        reqBMessages[1].content.includes('运行环境摘要'),
    );
    assert.deepEqual(reqBMessages.slice(2), [
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '首段-' },
      { role: 'system', content: '本轮权限模式：ask' },
      { role: 'user', content: '第二轮新问题' },
    ]);

    // 验证数据库中消息顺序严格按轮次排列：T1 user -> T1 assistant(failed) -> T2 user -> T2 assistant(completed)
    const allMessages = storageB.listMessages(session.id);
    assert.equal(allMessages.length, 4);
    assert.equal(allMessages[0]?.content, '第一轮问题');
    assert.equal(allMessages[1]?.content, '首段-');
    assert.equal(allMessages[1]?.status, 'failed');
    assert.equal(allMessages[2]?.content, '第二轮新问题');
    assert.equal(allMessages[3]?.content, '第二轮回答');
    assert.equal(allMessages[3]?.status, 'completed');

    allowFinishA();
    await assert.rejects(
      () => runA,
      (err) => isCoreError(err) && err.code === 'LEASE_CONFLICT',
    );
  } finally {
    storageB?.close();
    storageA?.close();
    ctx.cleanup();
  }
});

test('G3.3 非交互团队成员会话不注入 GENUI_TEACHING_TEXT；主会话注入环境摘要与逐级 AGENTS.md/CLAUDE.md', async () => {
  const ctx = createIsolatedTestContext();
  const fs = await import('node:fs');
  const os = await import('node:os');
  let storage: SqliteStorage | null = null;
  const subWorkspace = path.join(ctx.workspaceDir, 'packages', 'app');
  fs.mkdirSync(subWorkspace, { recursive: true });
  fs.writeFileSync(path.join(ctx.workspaceDir, 'AGENTS.md'), '根级工程规范：禁止跳过单测。', 'utf8');
  fs.writeFileSync(path.join(subWorkspace, 'CLAUDE.md'), '子包规范：保持类型纯净。', 'utf8');

  const capturedMain: ProviderTurnRequest[] = [];
  const capturedMember: ProviderTurnRequest[] = [];
  const makeProvider = (bucket: ProviderTurnRequest[]): ProviderPort => ({
    name: 'capture',
    async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
      bucket.push(request);
      yield { type: 'text-delta', delta: 'ok' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const creds = new InMemoryCredentialDouble();
    await creds.setKey('p', 'sk-test');

    const mainService = new SessionService({
      storage,
      providerPort: makeProvider(capturedMain),
      credentialPort: creds,
    });
    const mainSession = mainService.createSession({
      title: '主会话',
      workspaceRoot: subWorkspace,
      permissionMode: 'full',
    });
    await mainService.send({
      sessionId: mainSession.id,
      text: '检查环境注入',
      providerId: 'p',
      modelId: 'm',
    });

    const mainSystemTexts = (capturedMain[0]?.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content));
    assert.ok(mainSystemTexts.includes(GENUI_TEACHING_TEXT), '主会话应注入 GENUI_TEACHING_TEXT');
    const envMsg = mainSystemTexts.find((t) => t.includes('运行环境摘要')) ?? '';
    assert.ok(envMsg.includes(process.platform));
    assert.ok(envMsg.includes(os.release()));
    assert.ok(envMsg.includes(subWorkspace));
    assert.ok(!envMsg.includes('权限模式：full'));
    assert.ok(mainSystemTexts.includes('本轮权限模式：full'));
    assert.ok(envMsg.includes('根级工程规范：禁止跳过单测。'));
    assert.ok(envMsg.includes('子包规范：保持类型纯净。'));

    const memberSession = storage.createSession({
      title: '成员会话',
      kind: 'member',
      parentSessionId: mainSession.id,
      workspaceRoot: subWorkspace,
    });
    const memberService = new SessionService({
      storage,
      providerPort: makeProvider(capturedMember),
      credentialPort: creds,
    });
    await memberService.send({
      sessionId: memberSession.id,
      text: '成员执行任务',
      providerId: 'p',
      modelId: 'm',
    });

    const memberSystemTexts = (capturedMember[0]?.messages ?? [])
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content));
    assert.equal(
      memberSystemTexts.includes(GENUI_TEACHING_TEXT),
      false,
      '非交互团队成员会话不得注入 GENUI_TEACHING_TEXT',
    );
    assert.ok(memberSystemTexts.some((t) => t.includes('运行环境摘要')));
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('G3.3 上下文接近窗口 80% 触发 Auto-Compact：保留系统提示与最近轮次，早期历史压缩为接力摘要', async () => {
  const ctx = createIsolatedTestContext();
  let storage: SqliteStorage | null = null;
  const captured: ProviderTurnRequest[] = [];
  const provider: ProviderPort = {
    name: 'compact-probe',
    async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
      captured.push(request);
      yield { type: 'text-delta', delta: '收到接力继续' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const creds = new InMemoryCredentialDouble();
    await creds.setKey('p', 'sk-test');
    storage.saveProviderConfig({
      id: 'p',
      name: 'Test Provider',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      defaultModelId: 'm-small',
      authMode: 'bearer',
      modelOptions: {
        'm-small': {
          smart: false,
          overrides: { contextWindow: 1000 },
        },
      },
    });

    const service = new SessionService({
      storage,
      providerPort: provider,
      credentialPort: creds,
    });
    const session = service.createSession({
      title: 'Auto-Compact 测试',
      workspaceRoot: ctx.workspaceDir,
    });

    // 写入 6 轮早期历史消息（合计远超 800 tokens = 1000 * 80%）
    for (let i = 1; i <= 6; i += 1) {
      const turn = storage.createTurn({
        id: `t_hist_${i}`,
        sessionId: session.id,
        providerId: 'p',
        modelId: 'm-small',
      });
      storage.upsertMessage({
        id: `m_u_${i}`,
        sessionId: session.id,
        turnId: turn.id,
        role: 'user',
        content: `历史诉求_${i} ` + 'A'.repeat(400),
        status: 'completed',
      });
      storage.upsertMessage({
        id: `m_a_${i}`,
        sessionId: session.id,
        turnId: turn.id,
        role: 'assistant',
        content: `历史答复_${i} ` + 'B'.repeat(400),
        status: 'completed',
      });
      storage.updateTurn(turn.id, { status: 'completed', endedAt: new Date().toISOString() });
    }

    await service.send({
      sessionId: session.id,
      text: '第 7 轮最新提问',
      providerId: 'p',
      modelId: 'm-small',
    });

    const sent = captured[0]?.messages ?? [];
    const compactSys = sent.find(
      (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('[auto-compact]'),
    );
    assert.ok(compactSys, '达到 ~80% 窗口阈值时必须注入 [auto-compact] 结构化接力摘要');
    assert.ok(String(compactSys!.content).includes('历史诉求_1'));
    // 早期历史已被压缩，不再原文携带全部 12 条历史；最近数条 + 最新提问保留完整
    const nonSystem = sent.filter((m) => m.role !== 'system');
    assert.ok(nonSystem.length < 13, `压缩后非系统消息应少于 13 条，实际为 ${nonSystem.length}`);
    assert.equal(nonSystem[nonSystem.length - 1]?.content, '第 7 轮最新提问');
    assert.ok(
      nonSystem.some((m) => typeof m.content === 'string' && m.content.includes('历史答复_6')),
      '最近轮次消息应保留',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('同会话并发触发多条审批时按队列依次激活，后续条目不因排队等待而误超时', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock(Date.parse('2026-11-22T06:00:00.000Z'));
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const issued: ApprovalRequest[] = [];
    const resolvers: Array<(d: ApprovalDecision) => void> = [];
    const queuedApprovalPort: ApprovalPort = {
      requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
        issued.push(request);
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    };
    const service = new SessionService({
      storage,
      approvalPort: queuedApprovalPort,
      clock,
      processId: 'proc_queue',
    });
    const session = service.createSession({
      title: '多条审批排队测试',
      workspaceRoot: ctx.workspaceDir,
    });
    const turn = storage.createTurn({
      id: 'turn_appr_queue',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const p1 = service.requestAndAuditApproval({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'c_q1',
      action: { toolName: 'memory', actionType: 'memory_mutation' },
      summary: '第 1 条审批',
      consequence: '写画像 1',
      ttlMs: 1_000,
    });
    const p2 = service.requestAndAuditApproval({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'c_q2',
      action: { toolName: 'memory', actionType: 'memory_mutation' },
      summary: '第 2 条审批',
      consequence: '写画像 2',
      ttlMs: 1_000,
    });

    // 等第 1 条进入队列
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(issued.length, 1, '第 1 条审批未裁决前，第 2 条不得提前发请求/开始计时');

    // 先流逝 700ms（第 1 条仍在 1000ms 内），然后批准第 1 条
    clock.advanceMs(700);
    const req1 = issued[0]!;
    resolvers[0]!({
      approvalId: req1.id,
      sessionId: req1.sessionId,
      actionDigest: req1.action.actionDigest,
      decision: 'approved',
      decidedByProcessId: 'ui',
      reason: null,
      decidedAt: clock.nowIso(),
    });
    const out1 = await p1;
    assert.equal(out1.audit.decision, 'approved');

    // 第 1 条完成后第 2 条才激活并获得全新 1000ms 有效期
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(issued.length, 2);
    const req2 = issued[1]!;

    // 再流逝 500ms（距 T=0 已过 1200ms > 1000ms，但距 req2 激活只过 500ms）
    clock.advanceMs(500);
    resolvers[1]!({
      approvalId: req2.id,
      sessionId: req2.sessionId,
      actionDigest: req2.action.actionDigest,
      decision: 'approved',
      decidedByProcessId: 'ui',
      reason: null,
      decidedAt: clock.nowIso(),
    });
    const out2 = await p2;
    assert.equal(out2.audit.decision, 'approved');

    storage.close();
  } finally {
    ctx.cleanup();
  }
});
