import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import type { ProviderStreamChunk } from '../../src/core/ports.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import {
  InMemoryCredentialPort,
  createTestNetworkAuthorizer,
} from './sse-fixtures.js';

interface RecordedReq {
  method: string;
  url: string;
  body: string;
}

async function startMockServer(
  handler: (req: RecordedReq, res: http.ServerResponse) => Promise<void> | void,
): Promise<{
  baseUrl: string;
  requests: RecordedReq[];
  close: () => Promise<void>;
}> {
  const requests: RecordedReq[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const record: RecordedReq = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(record);
      Promise.resolve(handler(record, res)).catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function writeSse(res: http.ServerResponse, lines: readonly string[]): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  for (const line of lines) {
    res.write(line);
  }
  res.end();
}

function extractResultOrder(
  protocol: 'openai-compatible' | 'openai-responses' | 'anthropic',
  rawBody: string,
): string[] {
  const parsed = JSON.parse(rawBody) as Record<string, unknown>;
  if (protocol === 'openai-compatible') {
    const messages = (parsed.messages ?? []) as Array<{ role?: string; tool_call_id?: string }>;
    return messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id ?? '');
  }
  if (protocol === 'openai-responses') {
    const input = (parsed.input ?? []) as Array<{ type?: string; call_id?: string }>;
    return input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id ?? '');
  }
  const messages = (parsed.messages ?? []) as Array<{
    role?: string;
    content?: Array<{ type?: string; tool_use_id?: string }>;
  }>;
  const ids: string[] = [];
  for (const m of messages) {
    if (m.role === 'user' && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'tool_result' && part.tool_use_id) {
          ids.push(part.tool_use_id);
        }
      }
    }
  }
  return ids;
}

test('三协议同轮并发 subagent(action=run)：受控并发上限 4，结果按原序回传并当轮汇总', async () => {
  const protocols = ['openai-compatible', 'openai-responses', 'anthropic'] as const;
  const batchCount = 6;

  for (const protocol of protocols) {
    const ctx = createIsolatedTestContext(`jsll-subagent-par-${protocol}-`);
    let step = 0;

    const srv = await startMockServer((req, res) => {
      step += 1;
      const expectedPath =
        protocol === 'openai-compatible'
          ? '/v1/chat/completions'
          : protocol === 'openai-responses'
            ? '/v1/responses'
            : '/v1/messages';
      if (req.url !== expectedPath) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      if (step === 1) {
        if (protocol === 'openai-compatible') {
          writeSse(res, [
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: Array.from({ length: batchCount }, (_, i) => ({
                      index: i,
                      id: `call_${i}`,
                      type: 'function',
                      function: {
                        name: 'subagent',
                        arguments: JSON.stringify(
                          i === 0 ? { task: `task-${i}` } : { action: 'run', task: `task-${i}` },
                        ),
                      },
                    })),
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })}\n\n`,
            'data: [DONE]\n\n',
          ]);
          return;
        }
        if (protocol === 'openai-responses') {
          const events = Array.from({ length: batchCount }, (_, i) =>
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: 'response.output_item.done',
              output_index: i,
              item: {
                type: 'function_call',
                call_id: `call_${i}`,
                name: 'subagent',
                arguments: JSON.stringify(
                  i === 0 ? { task: `task-${i}` } : { action: 'run', task: `task-${i}` },
                ),
              },
            })}\n\n`,
          );
          events.push(
            `event: response.completed\ndata: ${JSON.stringify({
              type: 'response.completed',
              response: { id: 'r1', status: 'completed', output: [] },
            })}\n\n`,
          );
          writeSse(res, events);
          return;
        }
        const events = Array.from({ length: batchCount }, (_, i) =>
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: i,
            content_block: {
              type: 'tool_use',
              id: `call_${i}`,
              name: 'subagent',
              input: i === 0 ? { task: `task-${i}` } : { action: 'run', task: `task-${i}` },
            },
          })}\n\n`,
        );
        events.push(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        );
        writeSse(res, events);
        return;
      }

      if (protocol === 'openai-compatible') {
        writeSse(res, [
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: '6路子代理汇总完成' }, finish_reason: 'stop' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]);
        return;
      }
      if (protocol === 'openai-responses') {
        writeSse(res, [
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: '6路子代理汇总完成',
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { id: 'r2', status: 'completed', output: [] },
          })}\n\n`,
        ]);
        return;
      }
      writeSse(res, [
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '6路子代理汇总完成' },
        })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ]);
    });

    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
      });
      const credentials = new InMemoryCredentialPort();
      await credentials.setKey('p1', 'sk-test-1234');
      storage.saveProviderConfig({
        id: 'p1',
        name: 'Test',
        protocol,
        baseUrl: `${srv.baseUrl}/v1`,
        defaultModelId: 'm1',
        authMode: protocol === 'anthropic' ? 'x-api-key' : 'bearer',
      });
      const session = storage.createSession({
        title: '并发测试',
        workspaceRoot: ctx.workspaceDir,
      });

      let inFlight = 0;
      let maxInFlight = 0;
      const startedTasks: string[] = [];
      const finishedTasks: string[] = [];

      const provider = createGenericMultiProtocolProvider({
        storage,
        credentials,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
        tools: {
          getSchemas: () =>
            getToolSchemas({
              includeUnsupported: true,
              subagentAvailable: true,
            }),
          executeTool: async (_name, input) => {
            const task = String(input.task ?? '');
            startedTasks.push(task);
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            // 故意让 task-0 最慢完成，验证回传结果依然按原调用顺序对齐。
            const delayMs = task === 'task-0' ? 55 : task === 'task-1' ? 35 : 15;
            await new Promise((r) => setTimeout(r, delayMs));
            inFlight -= 1;
            finishedTasks.push(task);
            return { ok: true, task, output: `done:${task}` };
          },
        },
      });

      const chunks: ProviderStreamChunk[] = [];
      for await (const chunk of provider.streamTurn(
        {
          sessionId: session.id,
          turnId: 'turn_1',
          callId: 'call_1',
          providerId: 'p1',
          modelId: 'm1',
          messages: [{ role: 'user', content: '同时跑 6 个子代理' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      )) {
        chunks.push(chunk);
      }

      assert.equal(startedTasks.length, batchCount);
      assert.equal(finishedTasks.length, batchCount);
      assert.equal(maxInFlight, 4, `${protocol} 最大并发度必须受控为 4`);
      assert.notEqual(finishedTasks[0], 'task-0', 'task-0 最慢不应最先完成');

      assert.equal(srv.requests.length, 2, `${protocol} 应仅发起 2 轮模型请求`);
      const orderInStep2 = extractResultOrder(protocol, srv.requests[1]!.body);
      assert.deepEqual(
        orderInStep2,
        ['call_0', 'call_1', 'call_2', 'call_3', 'call_4', 'call_5'],
        `${protocol} 回传给模型的 tool_result 必须严格保持原始顺序`,
      );
      assert.ok(chunks.some((c) => c.type === 'text-delta' && c.delta === '6路子代理汇总完成'));

      storage.close();
    } finally {
      await srv.close();
      ctx.cleanup();
    }
  }
});

test('非纯 subagent(run) 批次（含 promote 或写工具）保持严格串行执行', async () => {
  const ctx = createIsolatedTestContext('jsll-subagent-seq-');
  let step = 0;

  const srv = await startMockServer((req, res) => {
    step += 1;
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    if (step === 1) {
      writeSse(res, [
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'c0',
                    type: 'function',
                    function: { name: 'subagent', arguments: '{"action":"run","task":"t0"}' },
                  },
                  {
                    index: 1,
                    id: 'c1',
                    type: 'function',
                    function: { name: 'subagent', arguments: '{"action":"promote","runId":"r1"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\n`,
        'data: [DONE]\n\n',
      ]);
      return;
    }
    writeSse(res, [
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: '串行完成' }, finish_reason: 'stop' }],
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });

  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('p1', 'sk-test-1234');
    storage.saveProviderConfig({
      id: 'p1',
      name: 'Test',
      protocol: 'openai-compatible',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'm1',
      authMode: 'bearer',
    });
    const session = storage.createSession({
      title: '串行校验',
      workspaceRoot: ctx.workspaceDir,
    });

    let inFlight = 0;
    let maxInFlight = 0;

    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
      tools: {
        getSchemas: () => getToolSchemas({ includeUnsupported: true, subagentAvailable: true }),
        executeTool: async (_name, input) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 20));
          inFlight -= 1;
          return { ok: true, action: String(input.action ?? '') };
        },
      },
    });

    for await (const _chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 'turn_1',
        callId: 'call_1',
        providerId: 'p1',
        modelId: 'm1',
        messages: [{ role: 'user', content: '先跑后升格' }],
        workspaceRoot: ctx.workspaceDir,
      },
      new AbortController().signal,
    )) {
      // drain
    }

    assert.equal(maxInFlight, 1, '包含 promote 的批次必须串行执行');
    storage.close();
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});
