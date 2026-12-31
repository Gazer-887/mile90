import assert from 'node:assert/strict';
import { test } from 'vitest';
import { PtyHostService } from '../../src/host/pty-host.js';
import type { ProviderPort, ProviderTurnRequest, ProviderStreamChunk } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalPort } from '../../src/core/ports.js';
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
        decidedByProcessId: 'proc_pty',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

/** 记录收到消息的假供应商：用来断言接管摘要进了上下文。 */
function recordingProvider(): { port: ProviderPort; seen: ProviderTurnRequest[] } {
  const seen: ProviderTurnRequest[] = [];
  const port: ProviderPort = {
    name: 'recording',
    async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
      seen.push(request);
      yield { type: 'text-delta', delta: 'ok' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return { port, seen };
}

test('B8 接管：期间输入与输出尾部进入有界环，交还后返回摘要', async () => {
  const ctx = createIsolatedTestContext('jsll-takeover-');
  try {
    const pty = new PtyHostService({ envSource: {} });
    const shells = pty.listAvailableShellIds();
    assert.ok(shells.length > 0, '本机应至少检测到一个 shell');

    const info = pty.create(
      { sessionId: 'sess_takeover', shell: shells[0] },
      () => ctx.workspaceDir,
    );

    const started = pty.startTakeover(info.ptyId);
    assert.ok(started.startedAt);

    // 期间输入会被记录（命令回显由 shell 输出，这里只验记录本身）
    pty.write(info.ptyId, 'echo takeover-probe\r');

    // 等 shell 产出一些输出
    await new Promise((resolve) => setTimeout(resolve, 800));

    const summary = pty.endTakeover(info.ptyId);
    assert.ok(summary, '接管后交回应返回摘要');
    assert.ok(summary.inputs.some((line) => line.includes('takeover-probe')));
    assert.equal(typeof summary.outputTail, 'string');

    // 未接管时交还返回 null
    assert.equal(pty.endTakeover(info.ptyId), null);

    pty.close(info.ptyId);
  } finally {
    ctx.cleanup();
  }
});

test('B8 摘要注入：作为 system 上下文进模型，用户消息正文保持原话', async () => {
  const ctx = createIsolatedTestContext('jsll-takeover-inject-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = recordingProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_inject',
      providerPort: port,
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '接管注入',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    const result = await service.send({
      sessionId: session.id,
      text: '接着刚才的手工操作继续',
      providerId: 'p',
      modelId: 'm',
      takeoverSummary: {
        startedAt: '2026-11-17T10:00:00.000Z',
        endedAt: '2026-11-17T10:02:00.000Z',
        inputs: ['npm test'],
        outputTail: 'Tests 3 passed',
      },
    });

    assert.equal(seen.length, 1);
    const messages = seen[0].messages;
    // 内容可能是纯文本，也可能是多模态 parts（图片附件）；统一取文本部分再断言。
    const textOf = (content: unknown): string =>
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                typeof part === 'object' && part !== null && 'text' in part
                  ? String((part as { text?: unknown }).text ?? '')
                  : '',
              )
              .join('\n')
          : '';
    const systemTexts = messages
      .filter((m) => m.role === 'system')
      .map((m) => textOf(m.content));
    assert.ok(
      systemTexts.some((t) => t.includes('人工接管记录') && t.includes('npm test')),
      '接管摘要应作为 system 上下文注入',
    );
    // 用户消息正文只保留用户原话，摘要不进正文
    const userMsg = result.userMessage;
    assert.equal(userMsg.content, '接着刚才的手工操作继续');
    assert.equal(userMsg.content.includes('npm test'), false);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
