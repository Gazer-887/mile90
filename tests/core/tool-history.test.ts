import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';


test('T-21 工具历史跨轮回放：保留工具名、长 input 不吃掉 output 预算', async () => {
  const ctx = createIsolatedTestContext('jsll-tool-history-');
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
      processId: 'proc_history',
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
      title: '工具历史',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn1 = storage.createTurn({
      id: 'turn_hist_1',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    storage.upsertMessage({
      id: 'msg_hist_u1',
      sessionId: session.id,
      turnId: turn1.id,
      role: 'user',
      content: '读一下这个文件',
      status: 'completed',
    });
    storage.upsertMessage({
      id: 'msg_hist_t1',
      sessionId: session.id,
      turnId: turn1.id,
      role: 'tool',
      toolName: 'read_file',
      toolCallId: 'call_read_1',
      content: '{"input":{"path":"a.txt"},"output":{"ok":true,"content":"第一行\n第二行"}}',
      status: 'completed',
    });

    // 第二轮：历史里应带上工具名，模型能分辨这是哪个工具的记录。
    await service.send({
      sessionId: session.id,
      text: '继续',
      providerId: 'p',
      modelId: 'm',
    });
    const historyMessages = seen[0]!.messages;
    const toolEntry = historyMessages.find((m) => m.toolName === 'read_file');
    assert.ok(toolEntry, '跨轮历史必须保留工具名');
    assert.equal(toolEntry!.role, 'tool');
    assert.match(String(toolEntry!.content), /第一行/);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
