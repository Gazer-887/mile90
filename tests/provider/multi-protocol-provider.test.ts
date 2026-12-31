import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import {
  createGenericMultiProtocolProvider,
  type DeepSeekToolEvent,
  type NetworkAuthorizationRequest,
} from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import {
  resolveApiUrl,
  resolveModelsEndpointUrl,
} from '../../src/shared/provider-presets.js';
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

function writeSseLines(
  res: http.ServerResponse,
  lines: readonly string[],
): void {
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

test('resolveApiUrl 与 resolveModelsEndpointUrl 正确处理 /v4、/v3、/v1beta/openai、/anthropic 与显式 modelsUrl', () => {
  // 智谱 /v4 不重复拼 /v1
  assert.equal(
    resolveApiUrl('https://open.bigmodel.cn/api/paas/v4', '/chat/completions'),
    'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  );
  assert.equal(
    resolveModelsEndpointUrl(
      'https://open.bigmodel.cn/api/paas/v4',
      'openai-compatible',
    ),
    'https://open.bigmodel.cn/api/paas/v4/models',
  );

  // 火山方舟 /v3 不重复拼 /v1
  assert.equal(
    resolveApiUrl('https://ark.cn-beijing.volces.com/api/v3', '/chat/completions'),
    'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
  );

  // Google Gemini /v1beta/openai 不重复拼 /v1
  assert.equal(
    resolveApiUrl(
      'https://generativelanguage.googleapis.com/v1beta/openai',
      '/chat/completions',
    ),
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  );

  // Anthropic 端点（含无版本段自动补 /v1）
  assert.equal(
    resolveApiUrl('https://api.deepseek.com/anthropic', '/messages'),
    'https://api.deepseek.com/anthropic/v1/messages',
  );
  assert.equal(
    resolveApiUrl('https://api.anthropic.com/', '/messages'),
    'https://api.anthropic.com/v1/messages',
  );

  // 显式 modelsUrl 覆盖默认推导
  assert.equal(
    resolveModelsEndpointUrl(
      'https://opencode.ai/inference/go/anthropic',
      'anthropic',
      'https://opencode.ai/inference/go/v1/models',
    ),
    'https://opencode.ai/inference/go/v1/models',
  );
});

test('OpenAI 兼容适配器：真实 HTTP SSE（思考 + 分片工具调用 + 回灌 + usage）与 401/404 脱敏处理', async () => {
  const ctx = createIsolatedTestContext('jsll-mp-oai-');
  const fakeKey = 'sk-oai-secret-99887766';
  let chatStep = 0;
  let rejectPromptCacheKey = true;
  let rejectStreamOptions = false;
  let storage: SqliteStorage | null = null;

  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v4/models' && req.method === 'GET') {
      if (req.headers.authorization === 'Bearer sk-wrong-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: `invalid key ${fakeKey}` },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'glm-4.5',
              object: 'model',
              context_window: 131072,
              max_input_tokens: 131072,
              reasoning: true,
              reasoning_levels: ['low', 'high'],
              tool_call: true,
              supported_parameters: ['tools', 'tool_choice'],
            },
          ],
        }),
      );
      return;
    }

    if (req.url === '/no-models/models' && req.method === 'GET') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not Found' } }));
      return;
    }

    if (req.url === '/v4/chat/completions' && req.method === 'POST') {
      const body = JSON.parse(req.body) as Record<string, unknown>;
      const rejectedField = rejectPromptCacheKey && 'prompt_cache_key' in body
        ? 'prompt_cache_key'
        : rejectStreamOptions && 'stream_options' in body ? 'stream_options' : null;
      if (rejectedField) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unknown field: ${rejectedField}` } }));
        return;
      }
      chatStep += 1;
      if (chatStep === 1) {
        writeSseLines(res, [
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: { reasoning_content: '思考中：先读文件' },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_read_1',
                      type: 'function',
                      function: { name: 'read_file', arguments: '{"path":' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: '"README.md"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 30 },
            },
          })}\n\n`,
          'data: [DONE]\n\n',
        ]);
        return;
      }

      writeSseLines(res, [
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: '读取完成，文件内容已确认。' },
              finish_reason: null,
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 160,
            completion_tokens: 12,
            total_tokens: 172,
          },
        })}\n\n`,
        'data: [DONE]\n\n',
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
    await credentials.setKey('zhipu-local', fakeKey);

    storage.saveProviderConfig({
      id: 'zhipu-local',
      name: '智谱模拟',
      protocol: 'openai-compatible',
      baseUrl: `${srv.baseUrl}/v4`,
      defaultModelId: 'glm-4.5',
      authMode: 'bearer',
      requestIdentity: 'default',
      presetId: 'zhipu-glm',
      models: ['glm-4.5'],
      modelOptions: {
        'glm-4.5': {
          smart: true,
          overrides: {
            maxOutputTokensMap: '{"max_tokens":maxOutputTokens,"prompt_cache_key":"options-key","stream_options":{"include_usage":true}}',
          },
        },
      },
    });

    const session = storage.createSession({
      title: 'OAI 测试',
      workspaceRoot: ctx.workspaceDir,
    });

    const authLogs: NetworkAuthorizationRequest[] = [];
    const toolEvents: DeepSeekToolEvent[] = [];
    const definitions = getToolSchemas({ includeUnsupported: true });
    let toolRan = false;

    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve', authLogs),
      tools: {
        getSchemas: (options) => options?.sessionId === session.id
          ? definitions.filter((d) => d.name === (toolRan ? 'list_dir' : 'read_file'))
          : [],
        executeTool: async (name, args) => {
          assert.equal(name, 'read_file');
          assert.deepEqual(args, { path: 'README.md' });
          toolRan = true;
          return { ok: true, content: 'hello readme' };
        },
      },
      onToolEvent: (ev) => {
        toolEvents.push(ev);
      },
    });

    // 1. 拉取模型列表与测试连接
    const models = await provider.listModels({ providerId: 'zhipu-local' });
    assert.equal(models.length, 1);
    assert.equal(models[0]?.modelId, 'glm-4.5');
    assert.equal(models[0]?.contextWindowTokens, 131072);
    // 网关式端点上报的扩展字段（magpie 同形）：思考档位、推理能力、工具能力。
    assert.equal(models[0]?.supportsReasoning, true);
    assert.equal(models[0]?.supportsToolCalling, true);
    assert.deepEqual(models[0]?.reasoningEfforts, ['low', 'high']);
    assert.equal(srv.requests[0]?.headers.authorization, `Bearer ${fakeKey}`);
    assert.equal(srv.requests[0]?.headers['x-api-key'], undefined);

    // 2. 流式对话 + 思考 + 工具调用二步闭环
    const request: ProviderTurnRequest = {
      sessionId: session.id,
      turnId: 'turn_oai_1',
      callId: 'call_oai_1',
      providerId: 'zhipu-local',
      modelId: 'glm-4.5',
      maxOutputTokens: 128,
      messages: [{ role: 'user', content: '读一下 README.md' }],
      workspaceRoot: ctx.workspaceDir,
    };
    const chunks: ProviderStreamChunk[] = [];
    for await (const chunk of provider.streamTurn(request, new AbortController().signal)) {
      chunks.push(chunk);
    }

    assert.ok(
      chunks.some(
        (c) => c.type === 'reasoning-delta' && c.delta.includes('思考中'),
      ),
    );
    assert.ok(
      chunks.some(
        (c) => c.type === 'text-delta' && c.delta.includes('读取完成'),
      ),
    );
    const usage = chunks.filter((c) => c.type === 'usage');
    assert.equal(usage.length, 2);
    assert.ok(usage[0]?.type === 'usage');
    assert.equal(usage[0].usage.cacheReadTokens, 30);
    assert.equal(usage[0].usage.inputTokens, 100);
    assert.equal(chunks.at(-1)?.type, 'finish');
    assert.equal(toolEvents.length, 2);
    assert.equal(toolEvents[0]?.type, 'tool-call');
    assert.equal(toolEvents[1]?.type, 'tool-result');
    assert.equal(authLogs.filter((intent) => intent.operation === 'streamTurn').length, 1);

    const chatBodies = () => srv.requests
      .filter((r) => r.url === '/v4/chat/completions')
      .map((r) => JSON.parse(r.body) as {
        prompt_cache_key?: string;
        stream_options?: object;
        max_tokens?: number;
        tools: Array<{ function: { name: string } }>;
        messages: Array<{ role: string }>;
      });
    const posts = chatBodies();
    assert.equal(posts.length, 3);
    assert.match(posts[0]!.prompt_cache_key ?? '', /^jsll:[0-9a-f]{24}$/);
    assert.deepEqual(posts.slice(1).map((body) => body.prompt_cache_key), [undefined, undefined]);
    for (const body of posts) {
      assert.deepEqual(body.stream_options, { include_usage: true });
      assert.equal(body.max_tokens, 128);
    }
    assert.deepEqual(posts.map((body) => body.tools[0]?.function.name), ['read_file', 'read_file', 'list_dir']);
    assert.ok(posts[2]!.messages.some((m) => m.role === 'tool'));

    // 下一轮重新使用缓存键。独立的 stream_options 回退仍保留这个键。
    rejectPromptCacheKey = false;
    rejectStreamOptions = true;
    const nextChunks = await collectChunks(provider.streamTurn({
      ...request, turnId: 'turn_oai_2', callId: 'call_oai_2',
    }, new AbortController().signal));
    assert.equal(nextChunks.at(-1)?.type, 'finish');
    const nextPosts = chatBodies().slice(posts.length);
    assert.equal(nextPosts.length, 2);
    assert.equal(nextPosts[0]!.prompt_cache_key, posts[0]!.prompt_cache_key);
    assert.equal(nextPosts[1]!.prompt_cache_key, posts[0]!.prompt_cache_key);
    assert.deepEqual(nextPosts[0]!.stream_options, { include_usage: true });
    assert.equal(nextPosts[1]!.stream_options, undefined);

    // 3. 404 /models -> testConnection 返回 unsupported 清晰提示
    const unsupRes = await provider.testConnection({
      providerId: 'zhipu-local',
      protocol: 'openai-compatible',
      baseUrl: `${srv.baseUrl}/no-models`,
    });
    assert.equal(unsupRes.ok, false);
    assert.equal(unsupRes.status, 'unsupported');
    assert.ok(unsupRes.message.includes('不提供模型列表'));

    // 4. 401 鉴权失败 -> 错误中密钥脱敏
    await credentials.setKey('zhipu-local', 'sk-wrong-key');
    const errRes = await provider.testConnection({ providerId: 'zhipu-local' });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 'failed');
    assert.ok(errRes.message.includes('401'));
    assert.equal(errRes.message.includes(fakeKey), false);
    assert.equal(errRes.message.includes('sk-wrong-key'), false);

    // 5. 强制网络门禁拒绝 -> 零网络请求
    const reqCountBeforeDeny = srv.requests.length;
    const deniedAuthLogs: NetworkAuthorizationRequest[] = [];
    const deniedProvider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('deny', deniedAuthLogs),
    });
    await assert.rejects(
      () => deniedProvider.listModels({ providerId: 'zhipu-local' }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(deniedAuthLogs.length, 1);
    assert.equal(srv.requests.length, reqCountBeforeDeny);

    // 6. 拒绝远程明文 http:// 端点 -> 零网络请求
    storage.saveProviderConfig({
      id: 'insecure-remote',
      name: 'Insecure',
      protocol: 'openai-compatible',
      baseUrl: 'http://remote.example.com/v1',
      defaultModelId: 'gpt-4o',
    });
    await credentials.setKey('insecure-remote', fakeKey);
    await assert.rejects(
      () => provider.listModels({ providerId: 'insecure-remote' }),
      (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
    );
    assert.equal(srv.requests.length, reqCountBeforeDeny);
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});

test('Anthropic 适配器：真实 HTTP SSE（Bearer vs x-api-key 互斥头 + opencode-v1 + thinking + tool_use 回灌）', async () => {
  const ctx = createIsolatedTestContext('jsll-mp-ant-');
  const fakeKey = 'sk-ant-secret-11223344';
  let msgStep = 0;
  let rejectCacheControl = true;
  let storage: SqliteStorage | null = null;

  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/anthropic/v1/models' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'claude-sonnet-4-5',
              display_name: 'Claude Sonnet 4.5',
              type: 'model',
            },
          ],
        }),
      );
      return;
    }

    if (req.url === '/anthropic/v1/messages' && req.method === 'POST') {
      if (rejectCacheControl && /"cache_control":/.test(req.body)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'system.0.cache_control: Extra inputs are not permitted' } }));
        return;
      }
      msgStep += 1;
      if (msgStep === 1) {
        writeSseLines(res, [
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_1',
              role: 'assistant',
              usage: {
                input_tokens: 50,
                cache_read_input_tokens: 20,
                cache_creation_input_tokens: 10,
                output_tokens: 1,
              },
            },
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '' },
          })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: '先分析需求' },
          })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({
            type: 'content_block_stop',
            index: 0,
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'search_code',
              input: {},
            },
          })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 1,
            delta: {
              type: 'input_json_delta',
              partial_json: '{"query":"hello"}',
            },
          })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({
            type: 'content_block_stop',
            index: 1,
          })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 25 },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        ]);
        return;
      }

      writeSseLines(res, [
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_2',
            role: 'assistant',
            usage: { input_tokens: 90, output_tokens: 1 },
          },
        })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '已通过 Anthropic 找到匹配项。' },
        })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({
          type: 'content_block_stop',
          index: 0,
        })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 18 },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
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
    await credentials.setKey('ant-xkey', fakeKey);
    await credentials.setKey('ant-bearer', fakeKey);

    storage.saveProviderConfig({
      id: 'ant-xkey',
      name: 'Anthropic x-api-key',
      protocol: 'anthropic',
      baseUrl: `${srv.baseUrl}/anthropic`,
      defaultModelId: 'claude-sonnet-4-5',
      authMode: 'x-api-key',
      requestIdentity: 'default',
    });

    storage.saveProviderConfig({
      id: 'ant-bearer',
      name: 'Anthropic Bearer',
      protocol: 'anthropic',
      baseUrl: `${srv.baseUrl}/anthropic`,
      defaultModelId: 'claude-sonnet-4-5',
      authMode: 'bearer',
      requestIdentity: 'opencode-v1',
      modelOptions: {
        'claude-sonnet-4-5': {
          smart: true,
          overrides: { maxOutputTokensMap: '{"max_tokens":maxOutputTokens,"cache_control":{"type":"ephemeral"}}' },
        },
      },
    });

    const session = storage.createSession({
      title: 'Anthropic 测试',
      workspaceRoot: ctx.workspaceDir,
    });

    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
      tools: async (name, args) => {
        assert.equal(name, 'search_code');
        assert.deepEqual(args, { query: 'hello' });
        return { ok: true, matches: ['a.ts:1'] };
      },
    });

    // 1. x-api-key 模式认证头互斥检查
    await provider.listModels({ providerId: 'ant-xkey' });
    const xkeyReq = srv.requests[0]!;
    assert.equal(xkeyReq.headers['x-api-key'], fakeKey);
    assert.equal(xkeyReq.headers.authorization, undefined);
    assert.equal(xkeyReq.headers['anthropic-version'], '2023-06-01');
    assert.equal(xkeyReq.headers['x-opencode-session'], undefined);

    // 2. Bearer 模式 + opencode-v1 认证头互斥检查
    await provider.listModels({ providerId: 'ant-bearer' });
    const bearerReq = srv.requests[1]!;
    assert.equal(bearerReq.headers.authorization, `Bearer ${fakeKey}`);
    assert.equal(bearerReq.headers['x-api-key'], undefined);
    assert.equal(bearerReq.headers['anthropic-version'], '2023-06-01');
    assert.ok(
      typeof bearerReq.headers['x-opencode-session'] === 'string' &&
        bearerReq.headers['x-opencode-session'].startsWith('jsll_'),
    );

    // 3. Anthropic SSE 流式对话（thinking + tool_use 回灌 + exclusive cache usage）
    const request: ProviderTurnRequest = {
      sessionId: session.id,
      turnId: 'turn_ant_1',
      callId: 'call_ant_1',
      providerId: 'ant-bearer',
      modelId: 'claude-sonnet-4-5',
      maxOutputTokens: 256,
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '历史查询' },
        { role: 'assistant', content: '历史结果' },
        { role: 'user', content: '搜索 hello' },
      ],
      turnTailStart: 3,
      workspaceRoot: ctx.workspaceDir,
    };
    const chunks = await collectChunks(provider.streamTurn(request, new AbortController().signal));

    assert.ok(
      chunks.some(
        (c) => c.type === 'reasoning-delta' && c.delta === '先分析需求',
      ),
    );
    assert.ok(
      chunks.some(
        (c) =>
          c.type === 'text-delta' &&
          c.delta === '已通过 Anthropic 找到匹配项。',
      ),
    );

    const usageChunks = chunks.filter((c) => c.type === 'usage');
    assert.equal(usageChunks.length, 2);
    if (usageChunks[0]?.type === 'usage') {
      assert.equal(usageChunks[0].usage.cacheInclusion, 'exclusive');
      assert.equal(usageChunks[0].usage.inputTokens, 50);
      assert.equal(usageChunks[0].usage.cacheReadTokens, 20);
      assert.equal(usageChunks[0].usage.cacheWriteTokens, 10);
      assert.equal(usageChunks[0].usage.outputTokens, 25);
    }

    const antMsgsReqs = srv.requests.filter((r) => r.url === '/anthropic/v1/messages');
    assert.equal(antMsgsReqs.length, 3);
    const step1Body = JSON.parse(antMsgsReqs[0]!.body) as {
      system?: unknown;
      tools?: Array<{ name: string; input_schema: unknown }>;
      max_tokens?: number;
    };
    assert.deepEqual(step1Body.system, [
      { type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } },
    ]);
    assert.ok(step1Body.tools?.some((t) => t.name === 'search_code'));
    assert.equal(antMsgsReqs[0]!.body.match(/"cache_control":/g)?.length, 3);
    assert.equal(step1Body.max_tokens, 256);
    for (const req of antMsgsReqs.slice(1)) {
      assert.doesNotMatch(req.body, /"cache_control":/);
      const body = JSON.parse(req.body) as { system: string; max_tokens: number };
      assert.equal(body.system, '你是助手');
      assert.equal(body.max_tokens, 256);
    }

    const step2Body = JSON.parse(antMsgsReqs[2]!.body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const lastUserMsg = step2Body.messages.at(-1);
    assert.equal(lastUserMsg?.role, 'user');
    assert.ok(Array.isArray(lastUserMsg?.content));
    assert.equal(lastUserMsg.content[0]?.type, 'tool_result');

    rejectCacheControl = false;
    const nextChunks = await collectChunks(provider.streamTurn({
      ...request, turnId: 'turn_ant_2', callId: 'call_ant_2',
    }, new AbortController().signal));
    assert.equal(nextChunks.at(-1)?.type, 'finish');
    assert.equal(srv.requests.at(-1)!.body.match(/"cache_control":/g)?.length, 3);
  } finally {
    storage?.close();
    await srv.close();
    ctx.cleanup();
  }
});
