import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';
import { HookEngine, type HookTriggerResult } from '../../src/core/hooks/hook-engine.js';
import type { ApprovalPort, ProviderPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { registerDesktopIpcHandlers, type RegisterDesktopIpcOptions } from '../../src/host/ipc-router.js';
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
        decidedByProcessId: 'proc_q',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

/** 可控流式 provider：挂起首轮，按需挂起自动出队的下一轮。 */
function controllableProvider(holdSecond = false): {
  port: ProviderPort;
  seen: ProviderTurnRequest[];
  releaseFirst(): void;
  releaseSecond(): void;
} {
  const seen: ProviderTurnRequest[] = [];
  const releases = new Map<number, () => void>();
  const port: ProviderPort = {
    name: 'controllable',
    async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
      const round = seen.push(request);
      if (round === 1 || (round === 2 && holdSecond)) {
        await new Promise<void>((resolve) => releases.set(round, resolve));
      }
      yield { type: 'text-delta', delta: `回复${round}` };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return {
    port,
    seen,
    releaseFirst: () => releases.get(1)?.(),
    releaseSecond: () => releases.get(2)?.(),
  };
}

test('消息队列：运行中入队不打断本轮，本轮结束后自动发出', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen, releaseFirst, releaseSecond } = controllableProvider(true);
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_q',
      providerPort: port,
      approvalPort: approvingPort(clock),
      skillRegistry: new SkillRegistry({ dataDir: ctx.dataDir, homeDir: path.join(ctx.dataDir, 'home') }),
    });
    const session = service.createSession({
      title: '队列测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    // 第一轮：挂起中
    const firstRun = service.send({
      sessionId: session.id,
      text: '第一条',
      providerId: 'p',
      modelId: 'm',
    });

    // 等第一轮真正开始（provider 已收到请求）
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1, '第一轮应已开始');

    // 运行中再发两条 → 入队，不报错、不打断
    const q1 = await service.send({
      sessionId: session.id,
      text: '排队一',
      providerId: 'p',
      modelId: 'm',
      sendMode: 'inject',
      forcedSkillSlugs: ['guide'],
    });
    const q2 = await service.send({
      sessionId: session.id,
      text: '排队二',
      providerId: 'p',
      modelId: 'm',
      sendMode: 'queue',
    });
    assert.ok(q1.queued, '排队模式应返回 queued');
    assert.equal(q1.queued!.seq, 1);
    assert.equal(q2.queued!.seq, 2);
    // 队列里确实是这两条
    const pending = service.listQueuedMessages(session.id);
    assert.equal(pending[0]?.mode, 'queue', '带指定技能的消息必须独立成轮');
    assert.deepEqual(
      pending.map((m) => m.text),
      ['排队一', '排队二'],
    );
    // 本轮还在跑，没有额外请求
    assert.equal(seen.length, 1);

    // 放行第一轮 → 收尾调度应自动发出队列第一条
    releaseFirst();
    await firstRun;
    try {
      await vi.waitFor(() => assert.equal(seen.length, 2, '本轮结束后应自动发出队首'));
      assert.equal(seen[1].messages.at(-1)?.content, '排队一');
      assert.ok(seen[1].messages.some((message) =>
        message.role === 'system' && typeof message.content === 'string' &&
        message.content.includes("inspect_app({ section: 'capabilities' })")));
      // 首条排队消息还在执行时，第二条必须留在队列。
      assert.deepEqual(service.listQueuedMessages(session.id).map((m) => m.text), ['排队二']);
    } finally {
      releaseSecond();
    }
    await vi.waitFor(() => {
      assert.deepEqual(storage?.listTurns(session.id).map((turn) => turn.status), ['completed', 'completed', 'completed']);
    });
    assert.equal(seen[2]?.messages.at(-1)?.content, '排队二');
    assert.deepEqual(service.listQueuedMessages(session.id), []);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('消息队列：可撤销待发消息；空内容拒绝入队', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-remove-');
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
      processId: 'proc_q2',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '撤销测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    const queued = await service.send({
      sessionId: session.id,
      text: '待撤销',
      sendMode: 'queue',
    });
    assert.equal(service.listQueuedMessages(session.id).length, 1);
    assert.equal(service.removeQueuedMessage(session.id, queued.queued!.id), true);
    assert.equal(service.listQueuedMessages(session.id).length, 0);

    // 空内容 + 无附件：拒绝
    await assert.rejects(
      () => service.send({ sessionId: session.id, text: '   ', sendMode: 'queue' }),
      /发送内容不能为空/,
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('消息队列：会话详情必须带出排队项（界面才看得见、撤得掉）', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-detail-');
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
      processId: 'proc_q3',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '详情带队列',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    await service.send({ sessionId: session.id, text: '看得见', sendMode: 'queue' });
    const detail = service.getSessionDetail(session.id);
    assert.ok(detail);
    // 只暴露可展示字段：文本 + 附件数量，不把内部附件结构推给界面。
    assert.deepEqual(
      detail.queuedMessages.map((m) => [m.text, m.attachmentCount]),
      [['看得见', 0]],
    );

    // 撤销后详情立即反映（不留幽灵条目）
    const removed = service.removeQueuedMessage(session.id, detail.queuedMessages[0].id);
    assert.equal(removed, true);
    assert.deepEqual(service.getSessionDetail(session.id)?.queuedMessages, []);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('T-17 排队消息发送失败：置顶恢复队列并广播 queue.failed', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-fail-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen, releaseFirst } = controllableProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_q_fail',
      providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '队列失败',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const events: string[] = [];
    service.subscribe(session.id, (event) => {
      if (event.type === 'queue.failed') events.push(JSON.stringify(event.payload));
    });

    const firstRun = service.send({
      sessionId: session.id,
      text: '第一条',
      providerId: 'p',
      modelId: 'm',
    });
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1);

    // 附件指向不存在的文件：排队消息发出时会在建轮次前失败。
    const queued = await service.send({
      sessionId: session.id,
      text: '排队消息',
      providerId: 'p',
      modelId: 'm',
      sendMode: 'queue',
      attachments: [{ path: 'missing-queued.png', kind: 'image' }],
    });
    assert.ok(queued.queued, '应入队');

    releaseFirst();
    await firstRun;

    // 等后台调度把失败消息放回队列并广播事件。
    for (let i = 0; i < 100 && events.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(events.length, 1, '必须广播一次 queue.failed');
    assert.match(events[0]!, /排队消息/);
    assert.match(events[0]!, /"requeued":true/);

    const remaining = storage.listQueuedMessages(session.id);
    assert.equal(remaining.length, 1, '失败消息必须回到队列，不能凭空消失');
    assert.equal(remaining[0]!.text, '排队消息');
    assert.ok(
      remaining[0]!.attachments !== null,
      '恢复时必须保留原附件声明（用户可修正后重发）',
    );

    // 回到队列还不够：条目在、但界面既没有「继续」也拿不回正文与附件，用户只能删掉重打。
    // 附件已被移走时自动重试必然再失败，必须停在原处等用户处理（成对断言：暂停 + 条目仍在）。
    const detail = service.getSessionDetail(session.id);
    assert.ok(detail, '会话详情必须取得到');
    assert.deepEqual(
      detail.queuePaused,
      { reason: 'error', pendingCount: 1 },
      '发送失败后必须暂停队列并带出暂停态，否则界面没有「继续」入口',
    );
    assert.equal(detail.queuedMessages.length, 1, '暂停不得吞掉条目');

    // 取回：正文与附件原样交还，条目出队，队列空后暂停标记一并清掉。
    const reclaimed = service.reclaimQueuedMessage(session.id, remaining[0]!.id);
    assert.equal(reclaimed.reclaimed, true);
    assert.equal(reclaimed.text, '排队消息');
    assert.deepEqual(
      reclaimed.attachments,
      [{ path: 'missing-queued.png', kind: 'image' }],
      '取回必须交还原附件引用，用户才能重选或修正',
    );
    assert.equal(reclaimed.remaining.length, 0);
    assert.equal(
      service.getSessionDetail(session.id)?.queuePaused,
      null,
      '队列取空后必须清暂停标记，否则拦住下一次正常入队的自动发送',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('T-11 内部输入：模型可见但不进用户可见消息', async () => {
  const ctx = createIsolatedTestContext('jsll-internal-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const seen: ProviderTurnRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_internal',
      approvalPort: approvingPort(clock),
      providerPort: {
        name: 'recording',
        async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
          seen.push(request);
          yield { type: 'text-delta', delta: 'ok' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      },
    });
    const session = service.createSession({
      title: '内部输入',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    await service.send({
      sessionId: session.id,
      text: '[genui-action] t1。组件数据: {"type":"button"}',
      internal: true,
    });

    const messages = service.getSessionDetail(session.id)?.messages ?? [];
    const userMsg = messages.find((m) => m.role === 'user');
    assert.equal(userMsg?.visibility, 'internal', '内部输入必须标记为 internal');
    // 模型侧仍收到这条内容（不能因为界面隐藏就不给模型）。
    const modelText = seen[0]!.messages.map((m) => String(m.content)).join('\n');
    assert.match(modelText, /genui-action/);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

const PNG_BYTES_FOR_QUEUE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
]);

test('运行中带附件硬传 inject：必须降为 queue，模型收到真实图片内容而非文件名', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-attach-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen, releaseFirst } = controllableProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_q_attach',
      providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '运行中带附件',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const imgPath = path.join(ctx.workspaceDir, 'shot.png');
    fs.writeFileSync(imgPath, PNG_BYTES_FOR_QUEUE);
    const inspected = await service.inspectAttachment({
      sessionId: session.id,
      workspaceRoot: ctx.workspaceDir,
      path: imgPath,
    });
    assert.equal(inspected.state, 'ok', '前提校准：夹具附件本身必须校验通过');

    const firstRun = service.send({
      sessionId: session.id,
      text: '第一条',
      providerId: 'p',
      modelId: 'm',
    });
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1, '前提校准：本轮必须真的在跑，否则入队分支根本不会走到');

    // 运行态主按钮与回车都硬传 'inject'。带附件时核心必须把它降为 queue——
    // 插话钩子契约是纯文本 {role,content}，走 inject 附件只会退化成文件名提示。
    const queued = await service.send({
      sessionId: session.id,
      text: '看看这张图',
      providerId: 'p',
      modelId: 'm',
      sendMode: 'inject',
      attachments: [{ path: imgPath, kind: 'image', sha256: inspected.attachment!.sha256 }],
    });
    assert.ok(queued.queued, '应入队');
    const pending = storage.listQueuedMessages(session.id);
    assert.equal(pending.length, 1);
    assert.equal(
      pending[0]!.mode,
      'queue',
      '带附件的 inject 必须降为 queue，否则模型只收到附件名',
    );

    releaseFirst();
    await firstRun;
    for (let i = 0; i < 150 && seen.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 2, '本轮结束后队列必须真的发出（成对断言：不是「没执行」）');

    // 成对断言的另一半：模型请求里必须真有图片 part，而不只是文件名文本。
    const last = seen[1]!.messages.at(-1)!;
    assert.equal(last.role, 'user');
    assert.ok(Array.isArray(last.content), '带附件的消息必须是 content parts，不能是纯文本');
    const parts = last.content as Array<{ type: string }>;
    assert.ok(parts.some((p) => p.type === 'image'), '模型必须收到真实图片内容');
    assert.ok(parts.some((p) => p.type === 'text'));
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('取回排队消息：不存在时如实返回未取回，不得误删其他条目', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-reclaim-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port } = controllableProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_q_reclaim',
      providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '取回',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const a = service.enqueueMessage({ sessionId: session.id, text: '甲' });
    const b = service.enqueueMessage({ sessionId: session.id, text: '乙' });

    const missing = service.reclaimQueuedMessage(session.id, 'mq-not-exist');
    assert.equal(missing.reclaimed, false);
    assert.equal(missing.remaining.length, 2, '取回不存在的条目不得动到队列');

    // 只取回其中一条：另一条必须原样留着（不能顺手清队列）。
    const got = service.reclaimQueuedMessage(session.id, a.id);
    assert.equal(got.reclaimed, true);
    assert.equal(got.text, '甲');
    assert.deepEqual(
      got.remaining.map((m) => m.id),
      [b.id],
      '只取回其中一条：另一条必须原样留着，不得顺手清队列',
    );
    assert.equal(
      storage.listQueuedMessages(session.id).length,
      1,
      '只取回其中一条：另一条必须原样留着，不得顺手清队列',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('取回两阶段：预读不删行，确认接收后才出队（防回执期间丢稿）', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-peek-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port } = controllableProvider();
    const service = new SessionService({
      storage, clock, processId: 'proc_q_peek', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '预读', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
    });
    const queued = service.enqueueMessage({
      sessionId: session.id, text: '待取回正文',
      attachments: [{ path: 'later-moved.png', kind: 'image' }],
    });

    // 阶段一：预读拿到完整内容，但队列行必须还在——此时若用户切会话/打字，内容不会丢。
    const peeked = service.peekQueuedMessage(session.id, queued.id);
    assert.equal(peeked.found, true);
    assert.equal(peeked.text, '待取回正文');
    assert.deepEqual(peeked.attachments, [{ path: 'later-moved.png', kind: 'image' }]);
    assert.equal(
      storage.listQueuedMessages(session.id).length, 1,
      '预读阶段绝不能删行：删了之后接收失败就两头都不落地',
    );

    // 不存在的 id 预读如实返回未命中，且不动队列。
    const miss = service.peekQueuedMessage(session.id, 'mq-nope');
    assert.equal(miss.found, false);
    assert.equal(storage.listQueuedMessages(session.id).length, 1);

    // 阶段二：确认接收后才真正出队。
    const done = service.reclaimQueuedMessage(session.id, queued.id);
    assert.equal(done.reclaimed, true);
    assert.equal(done.text, '待取回正文');
    assert.equal(done.remaining.length, 0);
    assert.equal(storage.getSession(session.id)?.draftText, '待取回正文', '取回出队须同步持久化正文');
    storage.close();
    const reopened = new SqliteStorage({
      dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
    });
    storage = reopened;
    const restarted = new SessionService({
      storage: reopened, clock, processId: 'proc_q_restart', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    assert.deepEqual(
      restarted.getSessionDetail(session.id)?.draftAttachments,
      [{ path: 'later-moved.png', kind: 'image' }],
      '重启后须从已出队的草稿恢复原附件引用',
    );
    restarted.saveDraft({ sessionId: session.id, text: '已改草稿', attachments: [] });
    assert.deepEqual(restarted.getSessionDetail(session.id)?.draftAttachments, []);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('升级前落库的带附件 inject 历史条目：工具步不消费，留给正常队列完整发出', async () => {
  const ctx = createIsolatedTestContext('jsll-legacy-inject-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const imgPath = path.join(ctx.workspaceDir, 'legacy.png');
    fs.writeFileSync(imgPath, PNG_BYTES_FOR_QUEUE);

    // 直接写库模拟「入队守卫上线前」留下的历史行：mode=inject 且带附件。
    const session = storage.createSession({
      title: '历史条目', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
    });
    const legacy = storage.enqueueMessage({
      sessionId: session.id, mode: 'inject', text: '历史带图插话',
      attachments: { providerId: null, modelId: null, reasoningEffort: null, maxOutputTokens: null,
        attachments: [{ path: imgPath, kind: 'image' }] },
    });
    assert.equal(legacy.mode, 'inject', '前提校准：夹具必须真的是历史 inject 形态');

    // 前提校准：provider 必须**真的调注入钩子**，否则注入路径根本没走到，
    // 去掉守卫也照样绿（controllableProvider 不调该钩子，故这里另造一个会调的）。
    const seen: ProviderTurnRequest[] = [];
    let injectHookCalls = 0;
    let releaseFirst: (() => void) | null = null;
    let firstPending = true;
    const port: ProviderPort = {
      name: 'legacy-inject-probe',
      async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
        seen.push(request);
        if (firstPending) {
          firstPending = false;
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          // 工具步边界：真实 provider 就在这里消费插话。
          injectHookCalls += 1;
          for (const item of (await request.takePendingInjections?.()) ?? []) {
            void item;
          }
        }
        yield { type: 'text-delta', delta: `回复${seen.length}` };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const service = new SessionService({
      storage, clock, processId: 'proc_legacy', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const run = service.send({ sessionId: session.id, text: '本轮', providerId: 'p', modelId: 'm' });
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1);
    assert.ok(releaseFirst, '前提校准：首轮必须真的挂起并交出释放句柄');
    releaseFirst!();
    await run;
    for (let i = 0; i < 150 && seen.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // 历史条目必须由正常队列发出（第二轮），且模型收到真实图片 part。
    assert.ok(injectHookCalls > 0, '前提校准：注入钩子必须真的被调用过，否则本用例恒真');
    assert.equal(seen.length, 2, '历史条目不得被工具步吃掉，也不得凭空消失');
    const last = seen[1]!.messages.at(-1)!;
    assert.ok(Array.isArray(last.content), '历史带附件条目必须走完整发送，模型收到 content parts');
    assert.ok(
      (last.content as Array<{ type: string }>).some((p) => p.type === 'image'),
      '模型必须收到真实图片内容，而不是文件名',
    );
    assert.equal(storage.listQueuedMessages(session.id).length, 0);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('供应商失败已落轮次：不重入队（避免重试与继续重复发送），未受理才回队列', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-fail-triage-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    // 第一轮正常跑完；第二轮（队列出队那条）供应商直接报错 → 已落失败轮次。
    let call = 0;
    const seen: ProviderTurnRequest[] = [];
    const port: ProviderPort = {
      name: 'fail-second',
      async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
        call += 1;
        seen.push(request);
        if (call >= 2) throw new Error('供应商暂时不可用');
        yield { type: 'text-delta', delta: '首轮回复' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const service = new SessionService({
      storage, clock, processId: 'proc_triage', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '失败分流', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
    });
    const events: string[] = [];
    service.subscribe(session.id, (e) => {
      if (e.type === 'queue.failed') events.push(JSON.stringify(e.payload));
    });

    await service.send({ sessionId: session.id, text: '首轮', providerId: 'p', modelId: 'm' });
    // 前提校准：首轮真的成功且已落轮次。
    assert.equal(seen.length, 1);
    const turnsAfterFirst = storage.listTurns(session.id);
    assert.equal(turnsAfterFirst.length, 1);

    // 排一条无附件消息，让调度器出队后撞上供应商报错。
    service.enqueueMessage({ sessionId: session.id, text: '队列那条' });
    // 直接驱动调度：首轮已完成，再发一条空跑触发 scheduleNextQueued 不现实，
    // 这里用 resumeQueue 走真实恢复入口（内部即调 scheduleNextQueued）。
    service.resumeQueue(session.id);
    for (let i = 0; i < 200 && events.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(events.length, 1, '必须广播一次 queue.failed');
    assert.match(events[0]!, /"requeued":false/, '已落失败轮次的消息不得重入队');
    assert.equal(
      storage.listQueuedMessages(session.id).length, 0,
      '已落轮次那条留在失败轮里由「重试」处理，队列不再保留副本',
    );
    const failedTurns = storage.listTurns(session.id).filter((t) => t.status === 'failed');
    assert.equal(failedTurns.length, 1, '失败轮次必须真的落库，用户才有「重试」入口');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('并发下另一条先建轮：校验失败的排队消息仍须回队列，不得被误判为已受理而消失', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-race-triage-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen, releaseFirst } = controllableProvider();
    const service = new SessionService({
      storage, clock, processId: 'proc_race', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '并发分流', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
    });
    const events: Array<Record<string, unknown>> = [];
    service.subscribe(session.id, (e) => {
      if (e.type === 'queue.failed') events.push(e.payload as Record<string, unknown>);
    });

    // 首轮挂起，占住租约。
    const firstRun = service.send({ sessionId: session.id, text: '首轮', providerId: 'p', modelId: 'm' });
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1);

    // 排一条附件不存在的消息：出队后会在建轮前校验失败。
    service.enqueueMessage({
      sessionId: session.id, text: '附件失效那条',
      attachments: [{ path: 'gone.png', kind: 'image' }],
    });
    const turnsBefore = storage.listTurns(session.id).length;

    releaseFirst();
    await firstRun;
    // 等调度器出队并失败。
    for (let i = 0; i < 200 && events.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(events.length, 1, '必须广播一次 queue.failed');

    // 关键：这条**没有**建轮（附件校验在建轮前），必须回队列。
    // 旧判据用「会话最新轮次变了没」，首轮刚结束就会被误判成已受理 → 消息消失。
    assert.equal(
      events[0]!.requeued, true,
      '本条未建轮，必须重入队；不得因别的消息建过轮就误判为已受理',
    );
    const remaining = storage.listQueuedMessages(session.id);
    assert.equal(remaining.length, 1, '用户那条消息绝不能凭空消失');
    assert.equal(remaining[0]!.text, '附件失效那条');
    assert.ok(
      storage.listTurns(session.id).length >= turnsBefore,
      '前提校准：期间确有轮次活动，旧判据在此场景下会误判',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test.each([false, true])('取回认领期间自动调度不得抢先发出同一条（是否主动停止：%s）', async (stopWhileClaimed) => {
  const ctx = createIsolatedTestContext('jsll-reclaim-claim-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen, releaseFirst } = controllableProvider();
    const service = new SessionService({
      storage, clock, processId: 'proc_claim', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '认领互斥', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
    });
    const queued = service.enqueueMessage({ sessionId: session.id, text: '被取回那条' });

    // 认领：预读带 claim。
    const peeked = service.peekQueuedMessage(session.id, queued.id, { claim: true, owner: 101 });
    assert.equal(peeked.claimed, true, '前提校准：首次认领必须成功');
    assert.equal(storage.listQueuedMessages(session.id).length, 1, '认领不删行');

    // 双窗同时取回：第二次认领必须失败，调用方据此不填草稿。
    const second = service.peekQueuedMessage(session.id, queued.id, { claim: true, owner: 102 });
    assert.equal(second.claimed, false, '已被认领时不得重复认领');
    assert.equal(service.releaseQueuedReclaim(session.id, queued.id, 102), false);
    assert.equal(service.reclaimQueuedMessage(session.id, queued.id, 102).reclaimed, false);

    // 认领期间驱动真实恢复入口：调度器必须跳过该条，不得发出。
    service.resumeQueue(session.id);
    for (let i = 0; i < 30; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen.length, 0, '认领期间自动调度不得抢先发出同一条');
    assert.equal(storage.listQueuedMessages(session.id).length, 1);

    // 释放后调度可正常接手（成对断言：不是「永远发不出」）。
    const stopped = stopWhileClaimed ? service.stop(session.id) : null;
    service.releaseQueuedReclaimsForOwner(101);
    if (stopWhileClaimed) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(stopped?.stopped, true, '等待认领时停止必须生效');
      assert.equal(service.isQueuePaused(session.id), true, '释放认领后须维持停止状态');
      assert.equal(seen.length, 0, '释放认领不能绕过用户主动停止');
      assert.equal(storage.listQueuedMessages(session.id)[0]?.id, queued.id);
      service.resumeQueue(session.id);
    }
    for (let i = 0; i < 150 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1, '释放认领须自行唤醒已等待的调度');
    assert.equal(storage.listQueuedMessages(session.id).length, 0);
    releaseFirst();
    await vi.waitFor(() => assert.equal(service.getSessionDetail(session.id)?.turns[0]?.status, 'completed'));
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('出队与建轮共用事务：建轮写失败时从另一连接仍能读到待发正文', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-turn-transaction-');
  const clock = new MutableClock();
  const opts = { dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock };
  const storage = new SqliteStorage(opts);
  try {
    const { port, seen } = controllableProvider();
    const service = new SessionService({
      storage, clock, processId: 'proc_queue_transaction', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({ title: '待发恢复', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const queued = service.enqueueMessage({ sessionId: session.id, text: '崩溃前待发正文' });
    const reader = new SqliteStorage(opts);
    try {
      let visibleAtWrite: string | undefined;
      const attemptedWrite = vi.spyOn(storage, 'upsertMessage').mockImplementationOnce(() => {
        visibleAtWrite = reader.listQueuedMessages(session.id)[0]?.text;
        throw new Error('模拟轮次正文写入失败');
      });
      const failures: string[] = [];
      const unsubscribe = service.subscribe(session.id, (event) => {
        if (event.type === 'queue.failed') failures.push(event.payload.reason);
      });
      service.resumeQueue(session.id);
      await vi.waitFor(() => assert.deepEqual(failures, ['模拟轮次正文写入失败']));
      unsubscribe();
      assert.equal(attemptedWrite.mock.calls.length, 1);
      assert.equal(visibleAtWrite, queued.text, '轮次提交前另一连接仍须读到原队列行');
      assert.equal(reader.listTurns(session.id).length, 0);
      assert.equal(reader.listQueuedMessages(session.id)[0]?.text, queued.text);
      assert.equal(service.isQueuePaused(session.id), true);
      assert.equal(seen.length, 0);
    } finally {
      reader.close();
    }
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test.each(['附件预检', '启动钩子'])('队列启动停止：%s期间停止须保留原队首', async (stage) => {
  const ctx = createIsolatedTestContext('jsll-queue-stop-starting-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
  });
  const seen: ProviderTurnRequest[] = [];
  const port: ProviderPort = {
    name: 'queue-stop-test',
    async *streamTurn(request) {
      seen.push(request);
      yield { type: 'text-delta', delta: '已收到' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const hookEngine = new HookEngine({ storage, dataDir: ctx.dataDir });
  const service = new SessionService({
    storage, clock, processId: 'proc_queue_stop_starting', providerPort: port,
    approvalPort: approvingPort(clock), hookEngine,
  });
  const hook = Promise.withResolvers<HookTriggerResult>();
  try {
    const session = service.createSession({ title: '队列启动停止', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const queued = service.enqueueMessage({ sessionId: session.id, text: '停下后保留的原文' });
    const entered = Promise.withResolvers<void>();
    if (stage === '启动钩子') {
      vi.spyOn(hookEngine, 'trigger').mockImplementationOnce(() => {
        entered.resolve();
        return hook.promise;
      });
    }
    service.resumeQueue(session.id);
    if (stage === '启动钩子') await entered.promise;
    assert.equal(storage.listQueuedMessages(session.id)[0]?.id, queued.id);
    assert.equal(storage.listTurns(session.id).length, 0);
    const stopped = service.stop(session.id);
    hook.resolve({
      blocked: false, decision: null, reason: null, updatedInput: null, additionalContext: null,
      executedCount: 1, skippedUntrustedCount: 0,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped.stopped, true, '队列预检已经启动，停止必须生效');
    assert.equal(storage.listTurns(session.id).length, 0, '停止后不得建队首轮次');
    assert.equal(seen.length, 0, '停止后不得请求模型');
    assert.equal(storage.listQueuedMessages(session.id)[0]?.id, queued.id, '停止须保留原队首');
    assert.equal(service.isQueuePaused(session.id), true);
    service.resumeQueue(session.id);
    await vi.waitFor(() => assert.equal(storage.listTurns(session.id)[0]?.status, 'completed'));
    assert.deepEqual(seen.map((request) => request.messages.at(-1)?.content), [queued.text]);
    assert.equal(storage.listQueuedMessages(session.id).length, 0);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('草稿附件随会话归档与软删保留，永久删除擦除引用', () => {
  const ctx = createIsolatedTestContext('jsll-draft-attachment-lifecycle-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
  });
  try {
    const service = new SessionService({
      storage, clock, processId: 'proc_draft_attachment_lifecycle', providerPort: controllableProvider().port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({ title: '附件草稿', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const attachments = [{ path: 'draft.txt', kind: 'text' as const }];
    const key = `session_draft_attachments:${session.id}`;
    service.saveDraft({ sessionId: session.id, text: '草稿', attachments });
    service.setSessionArchived({ sessionId: session.id, archived: true });
    service.setSessionArchived({ sessionId: session.id, archived: false });
    assert.deepEqual(service.getSessionDetail(session.id)?.draftAttachments, attachments);
    service.deleteSession({ sessionId: session.id });
    service.restoreSession(session.id);
    assert.deepEqual(service.getSessionDetail(session.id)?.draftAttachments, attachments);
    assert.deepEqual(storage.getAppState(key), attachments, '永久删除前确实落有附件引用');
    assert.equal(service.deleteSession({ sessionId: session.id, permanent: true }).deleted, true);
    assert.equal(service.getSessionDetail(session.id), null);
    assert.equal(storage.getAppState(key), undefined, '永久删除后精确删除附件引用键');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('受理旧发送只消除仍匹配的附件引用，保留同路径替换稿', async () => {
  const ctx = createIsolatedTestContext('jsll-draft-attachment-acceptance-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
  });
  try {
    const service = new SessionService({
      storage, clock, processId: 'proc_draft_attachment_acceptance', providerPort: controllableProvider().port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({ title: '草稿重新选择', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const sent = { path: 'draft.txt', kind: 'text' as const, sha256: 'a'.repeat(64) };
    const replacement = { ...sent, sha256: 'b'.repeat(64) };
    const shared = { ...sent, path: 'shared.txt' };
    service.saveDraft({ sessionId: session.id, text: '同时编辑的正文' });
    service.saveDraft({ sessionId: session.id, attachments: [replacement, shared] });
    assert.equal(storage.getSession(session.id)?.draftText, '同时编辑的正文', '仅保存附件须保留已持久化的正文');
    const accepted = await service.send({
      sessionId: session.id, text: '原来的正文', attachments: [sent, shared], sendMode: 'queue', clearDraft: true,
    });
    assert.ok(accepted.queued, '原消息须被队列受理');
    assert.equal(storage.listQueuedMessages(session.id)[0]?.text, '原来的正文');
    assert.deepEqual(service.getSessionDetail(session.id)?.draftAttachments, [replacement], '仅移除本次实际受理的附件引用');
    assert.equal(storage.getSession(session.id)?.draftText, '同时编辑的正文');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test.each(['render-process-gone', 'destroyed', 'did-start-navigation'])('取回 IPC：%s 释放自己的认领，第二个窗口随后可提交', async (lifecycleEvent) => {
  const ctx = createIsolatedTestContext('jsll-reclaim-ipc-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
  });
  const { port } = controllableProvider();
  const service = new SessionService({
    storage, clock, processId: 'proc_queue_ipc', providerPort: port, approvalPort: approvingPort(clock),
  });
  const rendererHtmlPath = path.resolve('out/renderer/index.html');
  const makeWindow = (id: number) => {
    const url = pathToFileURL(rendererHtmlPath).href;
    return Object.assign(new EventEmitter(), { id, mainFrame: { url }, getURL: () => url, send: () => undefined });
  };
  const [first, second] = [makeWindow(101), makeWindow(102)];
  const windows = [first!, second!];
  const handlers = new Map<string, Parameters<RegisterDesktopIpcOptions['ipcMain']['handle']>[1]>();
  const router = registerDesktopIpcHandlers({
    ipcMain: { handle: (channel, handler) => void handlers.set(channel, handler) },
    service, getWindowWebContents: () => windows, allowedOriginConfig: { rendererHtmlPath },
    hostActions: {} as RegisterDesktopIpcOptions['hostActions'],
  });
  try {
    const session = service.createSession({ title: '窗口取回', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const queued = service.enqueueMessage({ sessionId: session.id, text: '窗口取回的正文' });
    const input = { sessionId: session.id, messageId: queued.id };
    const invoke = (channel: string, sender: ReturnType<typeof makeWindow>, arg: object) =>
      handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, arg);
    const peek = IPC_CHANNELS.SESSION_PEEK_QUEUED_MESSAGE;
    const commit = IPC_CHANNELS.SESSION_RECLAIM_QUEUED_MESSAGE;
    assert.match(JSON.stringify(await invoke(peek, first!, { ...input, claim: true })), /"claimed":true/);
    service.resumeQueue(session.id);
    assert.equal(service.stop(session.id).stopped, true);
    const listMessages = vi.spyOn(storage, 'listMessages');
    await invoke(IPC_CHANNELS.SESSION_GET, first!, { sessionId: session.id });
    assert.ok(listMessages.mock.calls.length > 0, '完整会话详情确实读取消息历史');
    listMessages.mockClear();
    assert.deepEqual(await invoke(IPC_CHANNELS.SESSION_GET_QUEUE_SNAPSHOT, first!, { sessionId: session.id }), {
      ok: true,
      data: { queuedMessages: [storage.listQueuedMessages(session.id)[0]], queuePaused: { reason: 'stopped', pendingCount: 1 }, draftAttachments: [] },
    });
    assert.equal(listMessages.mock.calls.length, 0, '队列快照 IPC 不得读取消息历史');
    assert.match(JSON.stringify(await invoke(commit, second!, input)), /"reclaimed":false/);
    assert.equal(storage.listQueuedMessages(session.id)[0]?.id, queued.id);
    first!.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    first!.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    assert.match(JSON.stringify(await invoke(peek, second!, { ...input, claim: true })), /"claimed":false/);
    first!.emit(lifecycleEvent, { isMainFrame: true, isSameDocument: false });
    assert.match(JSON.stringify(await invoke(peek, second!, { ...input, claim: true })), /"claimed":true/);
    const replacementWindow = makeWindow(second!.id);
    // 模拟相同数字 ID 的旧窗口回调仍存在时，另一实例持有认领。
    second!.emit('destroyed');
    windows[1] = replacementWindow;
    assert.match(JSON.stringify(await invoke(peek, replacementWindow, { ...input, claim: true })), /"claimed":true/);
    second!.emit('destroyed');
    assert.match(JSON.stringify(await invoke(commit, replacementWindow, input)), /"reclaimed":true/, '旧窗口生命周期不能回收新窗口认领');
    assert.equal(storage.listQueuedMessages(session.id).length, 0);
    assert.equal(storage.getSession(session.id)?.draftText, queued.text);
    const refs = [{ path: 'draft.txt', kind: 'text' }];
    const saveDraft = IPC_CHANNELS.SESSION_SAVE_DRAFT;
    assert.match(JSON.stringify(await invoke(saveDraft, replacementWindow, { sessionId: session.id, attachments: refs })), /"ok":true/);
    assert.match(JSON.stringify(await invoke(saveDraft, replacementWindow, { sessionId: session.id, attachments: Array(9).fill(refs[0]) })), /"ok":false/);
    assert.deepEqual(service.getQueueSnapshot(session.id).draftAttachments, refs);
    assert.equal(storage.getSession(session.id)?.draftText, queued.text);
  } finally {
    router.dispose();
    storage.close();
    ctx.cleanup();
  }
});

test('认领期间插话消费必须跳过该条（否则同一条既进模型又留在用户输入台）', async () => {
  const ctx = createIsolatedTestContext('jsll-claim-inject-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const session = storage.createSession({
      title: '认领与注入', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask',
    });
    // 纯文本 inject 条目（带附件的会被历史守卫跳过，这里要验的是认领守卫）。
    const queued = storage.enqueueMessage({
      sessionId: session.id, mode: 'inject', text: '认领中的插话',
    });

    // 前提校准：provider 必须真的调注入钩子，否则本用例恒真。
    const seen: ProviderTurnRequest[] = [];
    let injectHookCalls = 0;
    let consumed: Array<{ role: 'user'; content: string }> = [];
    let releaseFirst: (() => void) | null = null;
    let firstPending = true;
    const port: ProviderPort = {
      name: 'claim-inject-probe',
      async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
        seen.push(request);
        if (firstPending) {
          firstPending = false;
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          injectHookCalls += 1;
          consumed = (await request.takePendingInjections?.()) ?? [];
        }
        yield { type: 'text-delta', delta: '回复' };
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const service = new SessionService({
      storage, clock, processId: 'proc_claim_inject', providerPort: port,
      approvalPort: approvingPort(clock),
    });
    // 先认领，再开轮：工具步注入必须跳过它。
    const peeked = service.peekQueuedMessage(session.id, queued.id, { claim: true });
    assert.equal(peeked.claimed, true, '前提校准：认领必须成功');

    const run = service.send({ sessionId: session.id, text: '本轮', providerId: 'p', modelId: 'm' });
    for (let i = 0; i < 100 && seen.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.length, 1);
    assert.ok(releaseFirst);
    releaseFirst!();
    await run;

    assert.ok(injectHookCalls > 0, '前提校准：注入钩子必须真的被调用过');
    assert.equal(consumed.length, 0, '认领期间该条不得被注入消费');
    assert.equal(
      storage.listQueuedMessages(session.id).length, 1,
      '认领期间条目必须原样留在队列，等取回接手',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('立即发送只抢占指定条目，保留附件、编辑草稿及其余队列顺序', async () => {
  const ctx = createIsolatedTestContext('jsll-queue-send-now-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
  });
  const { port, seen, releaseFirst, releaseSecond } = controllableProvider(true);
  const service = new SessionService({ storage, clock, processId: 'proc_queue_send_now', providerPort: port, approvalPort: approvingPort(clock) });
  let firstRun: Promise<unknown> | undefined;
  try {
    const session = service.createSession({ title: '插队发送', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' });
    const sessionId = session.id;
    const attachment = { path: 'proof.txt', kind: 'text' as const };
    fs.writeFileSync(path.join(ctx.workspaceDir, attachment.path), 'proof');
    firstRun = service.send({ sessionId, text: '首轮阻塞', providerId: 'p', modelId: 'm' }).catch(() => undefined);
    await vi.waitFor(() => assert.equal(seen.length, 1));
    const first = service.enqueueMessage({ sessionId, text: '前一条' });
    const target = service.enqueueMessage({ sessionId, text: '指定条目', attachments: [attachment], providerId: 'p', modelId: 'm' });
    const last = service.enqueueMessage({ sessionId, text: '后一条' }, 'inject');
    service.saveDraft({ sessionId, text: '正在编辑', attachments: [attachment] });

    assert.equal(service.peekQueuedMessage(sessionId, target.id, { claim: true }).claimed, true);
    assert.deepEqual(service.sendQueuedMessageNow(sessionId, target.id), { accepted: false });
    assert.equal(service.releaseQueuedReclaim(sessionId, target.id), true);
    assert.deepEqual(service.sendQueuedMessageNow(sessionId, target.id), { accepted: true });
    assert.deepEqual(service.sendQueuedMessageNow(sessionId, target.id), { accepted: false });
    assert.equal(service.removeQueuedMessage(sessionId, target.id), false);
    assert.equal(service.peekQueuedMessage(sessionId, target.id, { claim: true }).claimed, false);
    await vi.waitFor(() => assert.equal(seen.length, 2), { timeout: 4000 });
    const detail = service.getSessionDetail(sessionId);
    assert.equal(detail?.turns[0]?.status, 'stopped');
    assert.deepEqual(detail?.messages.filter((message) => message.role === 'user').map((message) => message.content), ['首轮阻塞', target.text]);
    assert.equal(detail?.messages.filter((message) => message.role === 'user').at(-1)?.attachments?.[0]?.name, attachment.path);
    assert.deepEqual(detail?.queuedMessages.map((item) => item.id), [first.id, last.id]);
    assert.equal(detail?.session.draftText, '正在编辑');
    assert.deepEqual(detail?.draftAttachments, [attachment]);
    releaseSecond();
    await vi.waitFor(() => assert.equal(storage.listTurns(sessionId).at(-1)?.status, 'completed'));
    assert.equal(service.isQueuePaused(sessionId), true);
    service.resumeQueue(sessionId);
    await vi.waitFor(() => assert.equal(seen.length, 4));
    await vi.waitFor(() => assert.equal(storage.listTurns(sessionId).at(-1)?.status, 'completed'));
    assert.deepEqual(service.listQueuedMessages(sessionId), []);
  } finally {
    releaseFirst();
    releaseSecond();
    await firstRun;
    storage.close();
    ctx.cleanup();
  }
});
