import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { TOOL_LOOP_PAUSED } from '../../src/core/provider/types.js';
import type { ProviderStreamChunk } from '../../src/core/ports.js';
import {
  createGenericMultiProtocolProvider,
  type DeepSeekToolSchemaDefinition,
} from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { readSpilledToolOutput } from '../../src/core/tools/tool-output-spill.js';
import { isToolIdempotent } from '../../src/core/tools/tool-idempotency.js';
import { computeContentSha256 } from '../../src/core/security/path-guard.js';
import type { JsonValue, ProviderProtocol } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import { InMemoryCredentialPort, createTestNetworkAuthorizer } from './sse-fixtures.js';

test('幂等仅对白名单工具成立，写入、外部工具和未知名称均默认有副作用', () => {
  for (const tool of ['read_file', 'list_dir', 'find_files', 'search_code', 'file_history', 'inspect_app', 'activate_skill', 'web_search', 'fetch_url', 'read_tool_output']) {
    assert.equal(isToolIdempotent(tool), true, tool);
  }
  for (const tool of ['write_file', 'edit_file', 'delete_file', 'run_command', 'team', 'memory', 'mcp_fixture', 'unknown']) {
    assert.equal(isToolIdempotent(tool), false, tool);
  }
});

interface RecordedReq {
  url: string;
  body: Record<string, unknown>;
}

async function startMockServer(
  handler: (req: RecordedReq, attemptIndex: number, res: http.ServerResponse) => Promise<void> | void,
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
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const record: RecordedReq = { url: req.url ?? '/', body: parsed };
      const idx = requests.length;
      requests.push(record);
      Promise.resolve(handler(record, idx, res)).catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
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
  for (const line of lines) res.write(line);
  res.end();
}

function openAiCompatToolStep(calls: Array<{ id: string; name: string; args: string }>): string[] {
  const lines: string[] = [];
  calls.forEach((c, index) => {
    lines.push(
      `data: ${JSON.stringify({
        id: 'c1',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: c.args },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
  });
  lines.push(
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    'data: [DONE]\n\n',
  );
  return lines;
}

function openAiResponsesToolStep(calls: Array<{ id: string; name: string; args: string }>): string[] {
  const lines: string[] = [];
  calls.forEach((c, index) => {
    lines.push(
      `event: response.output_item.added\ndata: ${JSON.stringify({
        type: 'response.output_item.added',
        output_index: index,
        item: { type: 'function_call', call_id: c.id, name: c.name, arguments: '' },
      })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
        type: 'response.function_call_arguments.delta',
        output_index: index,
        call_id: c.id,
        delta: c.args,
      })}\n\n`,
    );
  });
  lines.push(
    `event: response.completed\ndata: ${JSON.stringify({
      type: 'response.completed',
      response: { id: 'resp_1', status: 'completed' },
    })}\n\n`,
  );
  return lines;
}

function anthropicToolStep(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  usage: Record<string, number> = { input_tokens: 10 },
): string[] {
  const lines: string[] = [
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { id: 'msg_1', usage },
    })}\n\n`,
  ];
  calls.forEach((c, index) => {
    lines.push(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: c.id, name: c.name, input: c.args },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index })}\n\n`,
    );
  });
  lines.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 10 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  );
  return lines;
}

function finalTextSse(protocol: ProviderProtocol, text: string): string[] {
  if (protocol === 'openai-compatible') {
    return [
      `data: ${JSON.stringify({ id: 'c_done', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
  }
  if (protocol === 'openai-responses') {
    return [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'r_done', status: 'completed' } })}\n\n`,
    ];
  }
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm_done', usage: { input_tokens: 10 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ];
}

for (const protocol of ['openai-compatible', 'openai-responses', 'anthropic', 'gemini'] as const) {
  test(`G3.1 [${protocol}] 默认连续执行 55 个工具步骤`, async () => {

    const ctx = createIsolatedTestContext();
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const server = await startMockServer((req, idx, res) => {
      if (protocol === 'gemini' && idx > 0) {
        const payload = req.body as { contents: Array<{ parts: Array<{
          functionResponse?: { id?: string; name: string; response: { output: string } };
        }> }> };
        const result = payload.contents.flatMap(({ parts }) => parts)
          .find((part) => part.functionResponse?.id === `call_${idx - 1}`)?.functionResponse;
        assert.equal(result?.name, 'read_file', `第${idx - 1}步须按调用 ID 回传工具结果`);
        assert.deepEqual(JSON.parse(result!.response.output), { ok: true, step: idx - 1 });
      }
      if (idx < 55) {
        const call = { id: `call_${idx}`, name: 'read_file', args: { step: idx } };
        if (protocol === 'gemini') {
          writeSse(res, [`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: call }] }, finishReason: 'STOP' }] })}\n\n`]);
        } else {
          const args = [{ ...call, args: JSON.stringify(call.args) }];
          writeSse(res, protocol === 'anthropic' ? anthropicToolStep([call])
            : protocol === 'openai-responses' ? openAiResponsesToolStep(args) : openAiCompatToolStep(args));
        }
        return;
      }
      if (protocol === 'gemini') {
        writeSse(res, [`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '55步完成' }] }, finishReason: 'STOP' }] })}\n\n`]);
      } else writeSse(res, finalTextSse(protocol, '55步完成'));
    });

    try {
      storage.saveProviderConfig({
        id: 'p',
        name: 'P',
        protocol,
        baseUrl: `${server.baseUrl}/v1`,
        defaultModelId: 'm1',
        authMode: protocol === 'gemini' ? 'x-goog-api-key' : 'bearer',
      });
      const creds = new InMemoryCredentialPort();
      await creds.setKey('p', 'sk-test');
      const definitions: DeepSeekToolSchemaDefinition[] = [
        {
          name: 'read_file',
          description: 'read',
          parameters: { type: 'object', properties: { step: { type: 'number' } } },
          supported: true,
        },
      ];
      const provider = createGenericMultiProtocolProvider({
        storage,
        credentials: creds,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
        tools: {
          getSchemas: () => definitions,
          executeTool: async (_name, input) => ({ ok: true, step: Number((input as { step: number }).step) }),
        },
      });

      const session = storage.createSession({
        title: '55步会话',
        workspaceRoot: ctx.workspaceDir,
      });
      const chunks: ProviderStreamChunk[] = [];
      for await (const chunk of provider.streamTurn(
        {
          sessionId: session.id,
          turnId: 't1',
          callId: 'c1',
          providerId: 'p',
          modelId: 'm1',
          messages: [{ role: 'user', content: 'run 55 steps' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      )) {
        chunks.push(chunk);
      }
      const text = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      assert.equal(text, '55步完成');
      assert.equal(server.requests.length, 56);
    } finally {
      await server.close();
      storage.close();
      ctx.cleanup();
    }
  });
}

for (const protocol of ['openai-compatible', 'openai-responses', 'anthropic'] as const) {
  test(`G3.2 [${protocol}] 只读工具受控并发（<=4）按原序回传；含写工具串行；卡死先纠偏再熔断；429/503重试`, async () => {
    const ctx = createIsolatedTestContext();
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const creds = new InMemoryCredentialPort();
    await creds.setKey('p', 'sk-test');

    let inFlight = 0;
    let peakReadOnlyInFlight = 0;
    let peakMixedInFlight = 0;
    let phase: 'readonly' | 'mixed' | 'retry' | 'loop' | 'oscillate' | 'idle' = 'readonly';
    let writes = 0;

    const executeTool = async (name: string, input: Record<string, unknown>): Promise<JsonValue> => {
      inFlight += 1;
      if (phase === 'readonly') peakReadOnlyInFlight = Math.max(peakReadOnlyInFlight, inFlight);
      if (phase === 'mixed') peakMixedInFlight = Math.max(peakMixedInFlight, inFlight);
      try {
        if (name === 'read_file') {
          const idx = Number((input as { idx?: number }).idx ?? 0);
          // 刻意让 idx 越小延迟越长，验证结果按原序组装而非按完成先后组装
          if (phase === 'readonly') {
            await new Promise((r) => setTimeout(r, Math.max(5, (6 - idx) * 8)));
            return { ok: true, idx };
          }
          if (phase === 'loop') {
            return { ok: false, code: 'NOT_FOUND', message: 'file missing' };
          }
          return { ok: true, idx };
        }
        if (phase === 'oscillate') {
          const even = writes++ % 2 === 0;
          return { ok: true, beforeHash: computeContentSha256(even ? 'A' : 'B'), afterHash: computeContentSha256(even ? 'B' : 'A') };
        }
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, wrote: true };
      } finally {
        inFlight -= 1;
      }
    };

    const definitions: DeepSeekToolSchemaDefinition[] = [
      {
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: { idx: { type: 'number' }, a: { type: 'number' }, b: { type: 'number' } } },
        supported: true,
      },
      {
        name: 'write_file',
        description: 'write',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
        supported: true,
      },
    ];

    const stepEmitter = (calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) => {
      if (protocol === 'openai-compatible') {
        return openAiCompatToolStep(calls.map((c) => ({ id: c.id, name: c.name, args: JSON.stringify(c.args) })));
      }
      if (protocol === 'openai-responses') {
        return openAiResponsesToolStep(calls.map((c) => ({ id: c.id, name: c.name, args: JSON.stringify(c.args) })));
      }
      return anthropicToolStep(calls);
    };

    let reqCounter = 0;
    const server = await startMockServer((_req, _idx, res) => {
      const n = reqCounter;
      reqCounter += 1;
      if (phase === 'readonly') {
        if (n === 0) {
          writeSse(
            res,
            stepEmitter(
              [0, 1, 2, 3, 4, 5].map((i) => ({ id: `ro_${i}`, name: 'read_file', args: { idx: i } })),
            ),
          );
          return;
        }
        writeSse(res, finalTextSse(protocol, '并发验证通过'));
        return;
      }

      if (phase === 'mixed') {
        if (n === 0) {
          writeSse(
            res,
            stepEmitter([
              { id: 'mx_1', name: 'read_file', args: { idx: 1 } },
              { id: 'mx_2', name: 'write_file', args: { path: 'a.txt' } },
              { id: 'mx_3', name: 'read_file', args: { idx: 2 } },
            ]),
          );
          return;
        }
        writeSse(res, finalTextSse(protocol, '串行验证通过'));
        return;
      }

      if (phase === 'retry') {
        if (n === 0) {
          res.writeHead(429, { 'Retry-After': '0.01' });
          res.end('rate limited');
          return;
        }
        if (n === 1) {
          res.writeHead(503, { 'Retry-After': '0.01' });
          res.end('service unavailable');
          return;
        }
        writeSse(res, finalTextSse(protocol, '限流退避恢复'));
        return;
      }

      if (phase === 'oscillate') {
        writeSse(res, stepEmitter([{ id: `osc_${n}`, name: 'write_file', args: { path: 'same.txt' } }]));
        return;
      }
      if (phase === 'idle') {
        writeSse(res, stepEmitter([{ id: `idle_${n}`, name: 'read_file', args: { idx: 0, a: n } }]));
        return;
      }
      // 连续同错：调整键序仍是同一个错误。
      const args = n % 2 === 0 ? { a: 1, b: 2 } : { b: 2, a: 1 };
      writeSse(res, stepEmitter([{ id: `lp_${n}`, name: 'read_file', args }]));
    });

    try {
      storage.saveProviderConfig({
        id: 'p',
        name: 'P',
        protocol,
        baseUrl: protocol === 'anthropic' ? server.baseUrl : `${server.baseUrl}/v1`,
        defaultModelId: 'm1',
        authMode: 'bearer',
      });

      const provider = createGenericMultiProtocolProvider({
        storage,
        credentials: creds,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
        tools: {
          getSchemas: () => definitions,
          executeTool: (name, args) => executeTool(name, args),
        },
      });

      const session = storage.createSession({
        title: `g3-${protocol}`,
        workspaceRoot: ctx.workspaceDir,
      });

      let finishReason: string | null = null;
      const runTurn = async () => {
        let text = '';
        for await (const chunk of provider.streamTurn(
          {
            sessionId: session.id,
            turnId: 't',
            callId: `c_${phase}`,
            providerId: 'p',
            modelId: 'm1',
            messages: [{ role: 'user', content: phase }],
            workspaceRoot: ctx.workspaceDir,
          },
          new AbortController().signal,
        )) {
          if (chunk.type === 'text-delta') text += chunk.delta;
          if (chunk.type === 'finish') finishReason = chunk.finishReason;
        }
        return text;
      };

      // 1. 只读工具受控并发 (<= 4, > 1) 且返回按原序组装
      phase = 'readonly';
      reqCounter = 0;
      assert.equal(await runTurn(), '并发验证通过');
      assert.ok(peakReadOnlyInFlight >= 2 && peakReadOnlyInFlight <= 4, `peak=${peakReadOnlyInFlight}`);
      const secondReqBody = server.requests[1]!.body;
      const serialized = JSON.stringify(secondReqBody);
      const pos0 = serialized.indexOf('ro_0');
      const pos1 = serialized.indexOf('ro_1');
      const pos5 = serialized.indexOf('ro_5');
      assert.ok(pos0 !== -1 && pos0 < pos1 && pos1 < pos5, '并发结果必须严格按原调用顺序回传');

      // 2. 含写工具混合批次必须串行 (peak === 1)
      phase = 'mixed';
      reqCounter = 0;
      assert.equal(await runTurn(), '串行验证通过');
      assert.equal(peakMixedInFlight, 1);

      // 3. 429 / 503 限流退避重试
      phase = 'retry';
      reqCounter = 0;
      const beforeRetryReqs = server.requests.length;
      assert.equal(await runTurn(), '限流退避恢复');
      assert.equal(server.requests.length - beforeRetryReqs, 3);

      // 三个协议都需把首次纠偏送回模型，然后在相同问题再次发生时熔断。
      for (const [kind, steps, firstWarningAt, reason] of [
        ['loop', 6, 3, '连续出现同一错误'],
        ['oscillate', 8, 4, '反复改动'],
        ['idle', 14, 7, '没有新增结果'],
      ] as const) {
        phase = kind;
        reqCounter = 0;
        const before = server.requests.length;
        finishReason = null;
        assert.equal(await runTurn(), '');
        assert.equal(finishReason, TOOL_LOOP_PAUSED, kind);
        const requests = server.requests.slice(before);
        assert.equal(requests.length, steps);
        if (kind === 'oscillate') assert.equal(writes, steps);
        assert.doesNotMatch(JSON.stringify(requests[firstWarningAt - 1]!.body), /工具循环纠偏/);
        assert.ok(JSON.stringify(requests[firstWarningAt]!.body).includes(reason));
      }
    } finally {
      await server.close();
      storage.close();
      ctx.cleanup();
    }
  });
}


for (const cacheWrite of [679, 680]) {
  test(`Anthropic 缓存写入 ${cacheWrite} token 时按 78% 阈值剪枝并保留最近十步`, async () => {
    const ctx = createIsolatedTestContext();
    const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
    const requests: Array<Record<string, unknown>> = [];
    const raw = (i: number) => `第${i}步概要 ${'正文'.repeat(350)} 末尾${i}`;
    const prunedToolOutputs = new Map<string, string>();
    const session = storage.createSession({ workspaceRoot: ctx.workspaceDir });
    try {
      storage.saveProviderConfig({
        id: 'p', name: 'P', protocol: 'anthropic', baseUrl: 'http://127.0.0.1:9980/v1',
        defaultModelId: 'm', modelOptions: { m: { smart: false, overrides: { contextWindow: 1000 } } },
      });
      const provider = createGenericMultiProtocolProvider({
        storage, credentials: new InMemoryCredentialPort(), spillDir: ctx.dataDir,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
        tools: {
          getSchemas: () => [
            { name: 'read_file', description: '读取', parameters: { type: 'object', properties: { i: { type: 'number' } } }, supported: true },
            { name: 'activate_skill', description: '技能', parameters: { type: 'object', properties: { i: { type: 'number' } } }, supported: true },
          ],
          executeTool: async (_name, args) => raw(Number(args.i)),
        },
        fetch: async (_url, init) => {
          requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          const i = requests.length - 1;
          const frames = i < 12
            ? anthropicToolStep([{ id: `call_${i}`, name: i === 1 ? 'activate_skill' : 'read_file', args: { i } }],
              { input_tokens: 100, cache_creation_input_tokens: cacheWrite })
            : finalTextSse('anthropic', '完成');
          return new Response(frames.join(''), { headers: { 'Content-Type': 'text/event-stream' } });
        },
      });
      for await (const _chunk of provider.streamTurn({
        sessionId: session.id, turnId: 'turn', callId: 'call', providerId: 'p', modelId: 'm',
        messages: [{ role: 'user', content: '继续' }], workspaceRoot: ctx.workspaceDir, prunedToolOutputs,
      }, new AbortController().signal)) { /* 收集最终协议请求。 */ }
      assert.equal(requests.length, 13);
      const wire = JSON.stringify(requests.at(-1));
      assert.ok(wire.includes(raw(1)), 'activate_skill 必须保留全文');
      for (let i = 2; i < 12; i++) assert.ok(wire.includes(raw(i)), `最近第${i}步须保留全文`);
      assert.equal(wire.includes(raw(0)), cacheWrite < 680, '只在达到阈值后剪枝');
      assert.equal(prunedToolOutputs.size, cacheWrite < 680 ? 0 : 1);
      if (cacheWrite >= 680) {
        const summary = prunedToolOutputs.get('call_0')!;
        assert.ok(wire.includes('read_tool_output'));
        const { spillId } = JSON.parse(summary) as { spillId: string };
        const original = readSpilledToolOutput(ctx.dataDir, session.id, { spillId, startLine: 1, lineCount: 50, caseSensitive: false });
        assert.ok(JSON.stringify(original).includes(raw(0)));
      }
    } finally { storage.close(); ctx.cleanup(); }
  });
}
