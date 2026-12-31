import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { resolveApiUrl } from '../../src/shared/provider-presets.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import {
  InMemoryCredentialPort,
  createTestNetworkAuthorizer,
} from './sse-fixtures.js';

interface RecordedHttpReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startLocalMockServer(
  handler: (
    req: RecordedHttpReq,
    res: http.ServerResponse,
  ) => Promise<void> | void,
): Promise<{
  baseUrl: string;
  requests: RecordedHttpReq[];
  close: () => Promise<void>;
}> {
  const requests: RecordedHttpReq[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const record: RecordedHttpReq = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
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

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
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

async function collectChunks(stream: AsyncIterable<ProviderStreamChunk>): Promise<ProviderStreamChunk[]> {
  const chunks: ProviderStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

test('Responses 路由：版本段不重复补；完整端点沿用 resolveApiUrl 既有拼接行为', () => {
  assert.equal(
    resolveApiUrl('https://api.openai.com/v1', '/responses'),
    'https://api.openai.com/v1/responses',
  );
  assert.equal(
    resolveApiUrl('https://api.openai.com', '/responses'),
    'https://api.openai.com/v1/responses',
  );
  // resolveApiUrl 只做版本段去重，不做完整端点去重（与 chat/completions 一致）；
  // 用户应填 base 而非完整端点，此处固化既有行为防止误改。
  assert.equal(
    resolveApiUrl('https://example.com/v1/responses', '/responses'),
    'https://example.com/v1/responses/responses',
  );
});

test('Responses 适配器：流式文本 + 推理摘要 + usage + 请求体结构（input/instructions/扁平 tools/reasoning）', async () => {
  const ctx = createIsolatedTestContext('jsll-resp-');
  const fakeKey = 'sk-resp-secret-11223344';
  let storage: SqliteStorage | null = null;

  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-test', object: 'model' }],
        }),
      );
      return;
    }
    if (req.url === '/v1/responses' && req.method === 'POST') {
      writeSse(res, [
        sseEvent('response.created', {
          type: 'response.created',
          response: { id: 'resp_1', status: 'in_progress' },
        }),
        sseEvent('response.reasoning_summary_text.delta', {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'rs_1',
          output_index: 0,
          summary_index: 0,
          delta: '先分析请求。',
        }),
        sseEvent('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: 1,
          item: { id: 'msg_1', type: 'message', role: 'assistant' },
        }),
        sseEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 1,
          content_index: 0,
          delta: '你好，',
        }),
        sseEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 1,
          content_index: 0,
          delta: '世界。',
        }),
        sseEvent('response.completed', {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            usage: {
              input_tokens: 120,
              output_tokens: 18,
              total_tokens: 138,
              input_tokens_details: { cached_tokens: 40 },
              output_tokens_details: { reasoning_tokens: 6 },
            },
            output: [
              {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: '你好，世界。' }],
              },
            ],
          },
        }),
      ]);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('openai-local', fakeKey);

    storage.saveProviderConfig({
      id: 'openai-local',
      name: 'OpenAI 模拟',
      protocol: 'openai-responses',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'gpt-test',
      authMode: 'bearer',
      requestIdentity: 'default',
      presetId: 'openai',
      models: ['gpt-test'],
    });
    const session = storage.createSession({
      title: 'Responses 测试',
      workspaceRoot: ctx.workspaceDir,
    });

    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
      tools: async () => ({ ok: true }),
    });

    const models = await provider.listModels({ providerId: 'openai-local' });
    assert.equal(models.length, 1);
    assert.equal(models[0]?.modelId, 'gpt-test');
    assert.equal(srv.requests[0]?.headers.authorization, `Bearer ${fakeKey}`);
    assert.equal(srv.requests[0]?.headers['x-api-key'], undefined);

    const chunks: ProviderStreamChunk[] = [];
    for await (const chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 'turn_resp_1',
        callId: 'call_resp_1',
        providerId: 'openai-local',
        modelId: 'gpt-test',
        messages: [
          { role: 'system', content: '你是测试助手。' },
          { role: 'user', content: '打个招呼' },
        ],
        workspaceRoot: ctx.workspaceDir,
        reasoningEffort: 'high',
      },
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }

    assert.ok(
      chunks.some((c) => c.type === 'reasoning-delta' && c.delta.includes('先分析')),
    );
    const text = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => (c as { delta: string }).delta)
      .join('');
    assert.equal(text, '你好，世界。');
    const usage = chunks.find((c) => c.type === 'usage');
    assert.ok(usage && usage.type === 'usage');
    assert.equal(usage.usage.inputTokens, 120);
    assert.equal(usage.usage.outputTokens, 18);
    assert.equal(usage.usage.cacheReadTokens, 40);
    assert.equal(usage.usage.reasoningTokens, 6);
    assert.equal(usage.usage.totalTokens, 138);
    assert.equal(usage.usage.status, 'completed');
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal((chunks.at(-1) as { finishReason: string }).finishReason, 'stop');

    const body = JSON.parse(srv.requests[1]!.body) as {
      model: string;
      stream: boolean;
      instructions: string;
      input: Array<{ role?: string; content?: string }>;
      tools: Array<{ type: string; name?: string; function?: unknown }>;
      reasoning: { effort: string };
    };
    assert.equal(body.model, 'gpt-test');
    assert.equal(body.stream, true);
    assert.equal(body.instructions, '你是测试助手。');
    assert.deepEqual(body.input, [{ role: 'user', content: '打个招呼' }]);
    assert.equal(body.reasoning.effort, 'high');
    // Responses 工具为扁平结构，无 function 包裹
    assert.ok(body.tools.length > 0);
    assert.ok(body.tools.every((t) => t.type === 'function' && typeof t.name === 'string'));
    assert.ok(body.tools.every((t) => t.function === undefined));
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Responses 适配器：旧网关回退后保留分片 function_call、回灌与 usage', async () => {
  const ctx = createIsolatedTestContext('jsll-resp-tool-');
  let step = 0;
  let storage: SqliteStorage | null = null;

  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/responses' && req.method === 'POST') {
      const body = JSON.parse(req.body) as Record<string, unknown>;
      if ('prompt_cache_key' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unrecognized request argument', param: 'prompt_cache_key' } }));
        return;
      }
      step += 1;
      if (step === 1) {
        writeSse(res, [
          sseEvent('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_read_1',
              name: 'read_file',
              arguments: '',
            },
          }),
          sseEvent('response.function_call_arguments.delta', {
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_1',
            output_index: 0,
            delta: '{"path":',
          }),
          sseEvent('response.function_call_arguments.delta', {
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_1',
            output_index: 0,
            delta: '"README.md"}',
          }),
          sseEvent('response.output_item.done', {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'fc_1',
              type: 'function_call',
              call_id: 'call_read_1',
              name: 'read_file',
              arguments: '{"path":"README.md"}',
            },
          }),
          sseEvent('response.completed', {
            type: 'response.completed',
            response: {
              id: 'resp_t1',
              status: 'completed',
              usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
              output: [
                {
                  id: 'fc_1',
                  type: 'function_call',
                  call_id: 'call_read_1',
                  name: 'read_file',
                  arguments: '{"path":"README.md"}',
                },
              ],
            },
          }),
        ]);
        return;
      }
      writeSse(res, [
        sseEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: 'msg_2',
          output_index: 0,
          content_index: 0,
          delta: '读取完成。',
        }),
        sseEvent('response.completed', {
          type: 'response.completed',
          response: {
            id: 'resp_t2',
            status: 'completed',
            usage: { input_tokens: 90, output_tokens: 8, total_tokens: 98 },
            output: [],
          },
        }),
      ]);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('openai-local', 'sk-resp-tool-key');
    storage.saveProviderConfig({
      id: 'openai-local',
      name: 'OpenAI 模拟',
      protocol: 'openai-responses',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'gpt-test',
      modelOptions: {
        'gpt-test': {
          smart: true,
          overrides: {
            maxOutputTokensMap: '{"max_output_tokens":maxOutputTokens,"prompt_cache_key":"options-key","cache_control":{"type":"ephemeral"}}',
          },
        },
      },
    });
    const session = storage.createSession({
      title: '工具往返',
      workspaceRoot: ctx.workspaceDir,
    });

    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
      tools: async (name, args) => {
        assert.equal(name, 'read_file');
        assert.deepEqual(args, { path: 'README.md' });
        return { ok: true, content: 'hello readme' };
      },
    });

    const request: ProviderTurnRequest = {
      sessionId: session.id,
      turnId: 'turn_resp_t',
      callId: 'call_resp_t',
      providerId: 'openai-local',
      modelId: 'gpt-test',
      messages: [{ role: 'user', content: '读 README' }],
      maxOutputTokens: 128,
      workspaceRoot: ctx.workspaceDir,
    };
    const chunks = await collectChunks(provider.streamTurn(request, new AbortController().signal));

    const usage = chunks.filter((c) => c.type === 'usage');
    assert.deepEqual(usage.map((c) => c.usage.totalTokens), [60, 98]);
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.ok(
      chunks.some((c) => c.type === 'text-delta' && c.delta.includes('读取完成')),
    );

    const posts = srv.requests.filter((r) => r.url === '/v1/responses');
    assert.equal(posts.length, 3);
    const firstBody = JSON.parse(posts[0]!.body) as { prompt_cache_key?: string };
    assert.match(firstBody.prompt_cache_key ?? '', /^jsll:[0-9a-f]{24}$/);
    for (const req of posts.slice(1)) {
      assert.doesNotMatch(req.body, /"(?:cache_control|prompt_cache_key)":/);
      const body = JSON.parse(req.body) as { store: boolean; max_output_tokens: number };
      assert.equal(body.max_output_tokens, 128);
      assert.equal(body.store, false);
    }
    const secondBody = JSON.parse(posts[2]!.body) as {
      input: Array<{ type?: string; role?: string; call_id?: string; name?: string; output?: string }>;
    };
    const callItem = secondBody.input.find((i) => i.type === 'function_call');
    assert.ok(callItem);
    assert.equal(callItem!.call_id, 'call_read_1');
    assert.equal(callItem!.name, 'read_file');
    const outputItem = secondBody.input.find((i) => i.type === 'function_call_output');
    assert.ok(outputItem);
    assert.equal(outputItem!.call_id, 'call_read_1');
    assert.ok(outputItem!.output!.includes('hello readme'));

    const nextChunks = await collectChunks(provider.streamTurn({
      ...request, turnId: 'turn_resp_t2', callId: 'call_resp_t2',
    }, new AbortController().signal));
    assert.equal(nextChunks.at(-1)?.type, 'finish');
    const nextPosts = srv.requests.slice(posts.length);
    assert.equal(nextPosts.length, 2);
    assert.equal(JSON.parse(nextPosts[0]!.body).prompt_cache_key, firstBody.prompt_cache_key);
    assert.doesNotMatch(nextPosts[1]!.body, /"prompt_cache_key":/);
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Responses 适配器：流式事件缺失时从 response.completed.output 兜底收集工具调用', async () => {
  const ctx = createIsolatedTestContext('jsll-resp-fallback-');
  let step = 0;
  let storage: SqliteStorage | null = null;
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/responses' && req.method === 'POST') {
      step += 1;
      if (step === 1) {
        // 只有 completed，无 added/delta/done 事件
        writeSse(res, [
          sseEvent('response.completed', {
            type: 'response.completed',
            response: {
              id: 'resp_f1',
              status: 'completed',
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              output: [
                {
                  id: 'fc_f',
                  type: 'function_call',
                  call_id: 'call_fallback',
                  name: 'read_file',
                  arguments: '{"path":"a.txt"}',
                },
              ],
            },
          }),
        ]);
        return;
      }
      writeSse(res, [
        sseEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          output_index: 0,
          delta: '完成。',
        }),
        sseEvent('response.completed', {
          type: 'response.completed',
          response: { id: 'resp_f2', status: 'completed', output: [] },
        }),
      ]);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('p', 'sk-fallback-key');
    storage.saveProviderConfig({
      id: 'p',
      name: 'P',
      protocol: 'openai-responses',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'm',
    });
    const session = storage.createSession({ title: 't', workspaceRoot: ctx.workspaceDir });
    let executed = 0;
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
      tools: async (name, args) => {
        executed += 1;
        assert.equal(name, 'read_file');
        assert.deepEqual(args, { path: 'a.txt' });
        return { ok: true };
      },
    });
    const chunks: ProviderStreamChunk[] = [];
    for await (const chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 't',
        callId: 'c',
        providerId: 'p',
        modelId: 'm',
        messages: [{ role: 'user', content: 'x' }],
        workspaceRoot: ctx.workspaceDir,
      },
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }
    assert.equal(executed, 1);
    assert.equal(chunks.at(-1)?.type, 'finish');
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Responses 适配器：incomplete（max_output_tokens/content_filter）与 failed/error 事件', async () => {
  const ctx = createIsolatedTestContext('jsll-resp-err-');
  let mode: 'length' | 'filter' | 'failed' | 'error' = 'length';
  let storage: SqliteStorage | null = null;
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/responses' && req.method === 'POST') {
      if (mode === 'length' || mode === 'filter') {
        writeSse(res, [
          sseEvent('response.output_text.delta', {
            type: 'response.output_text.delta',
            output_index: 0,
            delta: '部分输出',
          }),
          sseEvent('response.incomplete', {
            type: 'response.incomplete',
            response: {
              id: 'resp_i',
              status: 'incomplete',
              incomplete_details: {
                reason: mode === 'length' ? 'max_output_tokens' : 'content_filter',
              },
              usage: { input_tokens: 5, output_tokens: 100, total_tokens: 105 },
            },
          }),
        ]);
        return;
      }
      if (mode === 'failed') {
        writeSse(res, [
          sseEvent('response.failed', {
            type: 'response.failed',
            response: {
              id: 'resp_x',
              status: 'failed',
              error: { code: 'server_error', message: '上游内部错误 sk-resp-err-key' },
            },
          }),
        ]);
        return;
      }
      writeSse(res, [
        sseEvent('error', {
          type: 'error',
          code: 'rate_limit',
          message: '限流 sk-resp-err-key',
        }),
      ]);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('p', 'sk-resp-err-key');
    storage.saveProviderConfig({
      id: 'p',
      name: 'P',
      protocol: 'openai-responses',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'm',
    });
    const session = storage.createSession({ title: 't', workspaceRoot: ctx.workspaceDir });
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    const run = async (): Promise<ProviderStreamChunk[]> => {
      const chunks: ProviderStreamChunk[] = [];
      for await (const chunk of provider.streamTurn(
        {
          sessionId: session.id,
          turnId: 't',
          callId: 'c',
          providerId: 'p',
          modelId: 'm',
          messages: [{ role: 'user', content: 'x' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      )) {
        chunks.push(chunk);
      }
      return chunks;
    };

    mode = 'length';
    await assert.rejects(run(), (err) => isCoreError(err) && err.detail === 'length');

    mode = 'filter';
    await assert.rejects(run(), (err) => isCoreError(err) && err.detail === 'content_filter');

    mode = 'failed';
    await assert.rejects(run(), (err) => {
      assert.ok(isCoreError(err));
      assert.equal(err.message.includes('sk-resp-err-key'), false);
      assert.ok(err.message.includes('上游内部错误'));
      return true;
    });

    mode = 'error';
    await assert.rejects(run(), (err) => {
      assert.ok(isCoreError(err));
      assert.equal(err.message.includes('sk-resp-err-key'), false);
      return true;
    });
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Responses 适配器：流式中途取消 → usage stopped 且无 finish', async () => {
  const ctx = createIsolatedTestContext('jsll-resp-abort-');
  let storage: SqliteStorage | null = null;
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/responses' && req.method === 'POST') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        sseEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          output_index: 0,
          delta: '部分输出',
        }),
      );
      // 保持连接打开，等待客户端取消
      const timer = setTimeout(() => res.end(), 10000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('p', 'sk-abort-key');
    storage.saveProviderConfig({
      id: 'p',
      name: 'P',
      protocol: 'openai-responses',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'm',
    });
    const session = storage.createSession({ title: 't', workspaceRoot: ctx.workspaceDir });
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    const controller = new AbortController();
    const chunks: ProviderStreamChunk[] = [];
    for await (const chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 't',
        callId: 'c',
        providerId: 'p',
        modelId: 'm',
        messages: [{ role: 'user', content: 'x' }],
        workspaceRoot: ctx.workspaceDir,
      },
      controller.signal,
    )) {
      chunks.push(chunk);
      if (chunk.type === 'text-delta') {
        controller.abort();
      }
    }
    const usage = chunks.find((c) => c.type === 'usage');
    assert.ok(usage && usage.type === 'usage');
    assert.equal(usage.usage.status, 'stopped');
    assert.equal(chunks.some((c) => c.type === 'finish'), false);
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Responses 适配器：端点忽略 stream 返回完整 JSON 时正确解析文本/usage/终态', async () => {
  const ctx = createIsolatedTestContext('jsll-resp-json-');
  let storage: SqliteStorage | null = null;
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/responses' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_json',
          status: 'completed',
          usage: {
            input_tokens: 30,
            output_tokens: 9,
            total_tokens: 39,
            input_tokens_details: { cached_tokens: 10 },
            output_tokens_details: { reasoning_tokens: 3 },
          },
          output: [
            {
              id: 'rs_1',
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: '推理摘要。' }],
            },
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: '完整回答。' }],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('p', 'sk-json-key');
    storage.saveProviderConfig({
      id: 'p',
      name: 'P',
      protocol: 'openai-responses',
      baseUrl: `${srv.baseUrl}/v1`,
      defaultModelId: 'm',
    });
    const session = storage.createSession({ title: 't', workspaceRoot: ctx.workspaceDir });
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    const chunks: ProviderStreamChunk[] = [];
    for await (const chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 't',
        callId: 'c',
        providerId: 'p',
        modelId: 'm',
        messages: [{ role: 'user', content: 'x' }],
        workspaceRoot: ctx.workspaceDir,
      },
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }
    const text = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => (c as { delta: string }).delta)
      .join('');
    assert.equal(text, '完整回答。');
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.delta.includes('推理摘要')));
    const usage = chunks.find((c) => c.type === 'usage');
    assert.ok(usage && usage.type === 'usage');
    assert.equal(usage.usage.inputTokens, 30);
    assert.equal(usage.usage.cacheReadTokens, 10);
    assert.equal(usage.usage.reasoningTokens, 3);
    assert.equal(usage.usage.status, 'completed');
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal((chunks.at(-1) as { finishReason: string }).finishReason, 'stop');
    // 请求仍声明 stream:true（端点自行忽略）
    const body = JSON.parse(srv.requests[0]!.body) as { stream: boolean };
    assert.equal(body.stream, true);
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Responses 认证约束：x-api-key 在配置校验与 IPC 边界均被拒绝', async () => {
  const { validateGenericProviderConfig } = await import('../../src/core/provider/config.js');
  assert.throws(
    () =>
      validateGenericProviderConfig(null, 'p', {
        protocol: 'openai-responses',
        baseUrl: 'https://api.example.com/v1',
        authMode: 'x-api-key',
      }),
    /仅支持 Bearer/,
  );
  const validated = validateGenericProviderConfig(null, 'p', {
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com/v1',
    authMode: null,
  });
  assert.equal(validated.authMode, 'bearer');

  const { saveProviderConfigInputSchema, testProviderConnectionInputSchema } = await import(
    '../../src/host/ipc-schemas.js'
  );
  const bad = saveProviderConfigInputSchema.safeParse({
    id: 'p',
    name: 'P',
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com/v1',
    defaultModelId: 'm',
    authMode: 'x-api-key',
  });
  assert.equal(bad.success, false);
  const good = saveProviderConfigInputSchema.safeParse({
    id: 'p',
    name: 'P',
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com/v1',
    defaultModelId: 'm',
    authMode: 'bearer',
  });
  assert.equal(good.success, true);
  const badTest = testProviderConnectionInputSchema.safeParse({
    providerId: 'p',
    protocol: 'openai-responses',
    authMode: 'x-api-key',
  });
  assert.equal(badTest.success, false);
});