import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ProviderStreamChunk } from '../../src/core/ports.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { getToolSchemas } from '../../src/core/tools/schemas.js';
import { getProviderPreset } from '../../src/shared/provider-presets.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import {
  InMemoryCredentialPort,
  createTestNetworkAuthorizer,
} from './sse-fixtures.js';

interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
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

test('千帆预设（qianfan-token-plan）诚实标注专属 Key 与权限边界，不臆造 Responses 或 /models', () => {
  const preset = getProviderPreset('qianfan-token-plan');
  assert.ok(preset);
  assert.deepEqual(
    preset.faces.map((f) => f.protocol),
    ['openai-compatible', 'anthropic'],
  );
  for (const face of preset.faces) {
    assert.equal(face.modelsUrl, undefined);
  }
  const joinedNotes = (preset.notes ?? []).join('\n');
  assert.match(joinedNotes, /Token Plan 专属 Key/);
  assert.match(joinedNotes, /客户端|套餐权限/);
  assert.match(joinedNotes, /实报为准/);
});

test('P1 探测尊重草稿修改的地址与认证方式：千帆草稿 A 面 x-api-key 不被 O 面 bearer 覆盖', async () => {
  const ctx = createIsolatedTestContext('jsll-probe-draft-');
  const tempKey = 'tp-secret-draft-key-9911';
  const srv = await startMockServer((req, res) => {
    if (req.url === '/draft-oai/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'cmpl-1', choices: [{ message: { content: 'ok' } }] }));
      return;
    }
    if (req.url === '/draft-ant/v1/messages') {
      if (req.headers['x-api-key'] === tempKey && !req.headers.authorization) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid model __probe__' } }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'wrong auth header' } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
  });

  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials: new InMemoryCredentialPort(),
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    // 传入千帆 Token Plan 预设 + 顶层 authMode='bearer'（来自默认 O 面）+ 草稿改过的两面地址与 A 面 x-api-key
    const result = await provider.probeProtocols({
      presetId: 'qianfan-token-plan',
      baseUrl: `${srv.baseUrl}/draft-oai`,
      authMode: 'bearer',
      apiKey: tempKey,
      faces: [
        {
          protocol: 'openai-compatible',
          baseUrl: `${srv.baseUrl}/draft-oai`,
          authMode: 'bearer',
        },
        {
          protocol: 'anthropic',
          baseUrl: `${srv.baseUrl}/draft-ant`,
          authMode: 'x-api-key',
        },
      ],
    });

    assert.equal(result.ok, true);
    assert.equal(result.faces.length, 2);

    const oFace = result.faces.find((f) => f.protocol === 'openai-compatible');
    const aFace = result.faces.find((f) => f.protocol === 'anthropic');
    assert.ok(oFace && aFace);

    // 1. 采用了草稿改过的地址而非预设模板地址
    assert.equal(oFace.baseUrl, `${srv.baseUrl}/draft-oai`);
    assert.equal(oFace.endpoint, `${srv.baseUrl}/draft-oai/v1/chat/completions`);
    assert.equal(oFace.authModeUsed, 'bearer');
    assert.equal(oFace.state, 'available');
    assert.equal(oFace.confidence, 'verified');

    // 2. A 面严格保留 x-api-key，未被 O 面的 bearer 覆盖
    assert.equal(aFace.baseUrl, `${srv.baseUrl}/draft-ant`);
    assert.equal(aFace.endpoint, `${srv.baseUrl}/draft-ant/v1/messages`);
    assert.equal(aFace.authModeUsed, 'x-api-key');
    assert.equal(aFace.state, 'available');
    assert.equal(aFace.confidence, 'route-hint');

    const antReq = srv.requests.find((r) => r.url === '/draft-ant/v1/messages');
    assert.ok(antReq);
    assert.equal(antReq.headers['x-api-key'], tempKey);
    assert.equal(antReq.headers.authorization, undefined);

    storage.close();
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('P1 探测分类与 confidence：200/400/422/404(正负向)/401/403/429/405 及脱敏', async () => {
  const ctx = createIsolatedTestContext('jsll-probe-classify-');
  const secretKey = 'sk-probe-secret-887766';
  const srv = await startMockServer((req, res) => {
    if (req.url === '/ok/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '1', choices: [] }));
      return;
    }
    if (req.url === '/badreq/v1/chat/completions') {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unprocessable' } }));
      return;
    }
    if (req.url === '/m404-real/v1/messages') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'not_found_error', message: 'model: __probe__ not found' },
        }),
      );
      return;
    }
    if (req.url === '/html404/v1/chat/completions') {
      // 负向用例：HTML 错误页包含裸 "model" 字样，绝不能误判为 route-hint！
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body>404 page: /v1/model/chat not matched</body></html>');
      return;
    }
    if (req.url === '/baremodel404/v1/responses') {
      // 负向用例：普通路由错误里出现裸 "model" 字样，但无明确模型缺失特征
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'no endpoint for model gateway route' }));
      return;
    }
    if (req.url === '/auth403/v1/chat/completions') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `plan quota denied for key ${secretKey}` },
        }),
      );
      return;
    }
    if (req.url === '/rl429/v1/chat/completions') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'too many requests' } }));
      return;
    }
    if (req.url === '/m405/v1/chat/completions') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials: new InMemoryCredentialPort(),
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    // 1. 200 真实模型 -> verified
    const r200 = await provider.probeProtocols({
      apiKey: secretKey,
      modelId: 'real-model-1',
      faces: [{ protocol: 'openai-compatible', baseUrl: `${srv.baseUrl}/ok` }],
    });
    assert.equal(r200.faces[0]?.state, 'available');
    assert.equal(r200.faces[0]?.confidence, 'verified');
    assert.ok(r200.faces[0]?.message.includes('端点可用（HTTP 200）'));

    // 2. 422 -> route-hint
    const r422 = await provider.probeProtocols({
      apiKey: secretKey,
      faces: [{ protocol: 'openai-compatible', baseUrl: `${srv.baseUrl}/badreq` }],
    });
    assert.equal(r422.faces[0]?.state, 'available');
    assert.equal(r422.faces[0]?.confidence, 'route-hint');
    assert.ok(r422.faces[0]?.message.includes('仅取得路由线索'));

    // 3. 404 模型不存在 -> route-hint；404 HTML 含裸 model & 通用 404 含裸 model -> absent
    const r404 = await provider.probeProtocols({
      apiKey: secretKey,
      faces: [
        { protocol: 'anthropic', baseUrl: `${srv.baseUrl}/m404-real`, authMode: 'x-api-key' },
        { protocol: 'openai-compatible', baseUrl: `${srv.baseUrl}/html404` },
        { protocol: 'openai-responses', baseUrl: `${srv.baseUrl}/baremodel404` },
      ],
    });
    const fReal404 = r404.faces.find((f) => f.protocol === 'anthropic');
    const fHtml404 = r404.faces.find((f) => f.protocol === 'openai-compatible');
    const fBare404 = r404.faces.find((f) => f.protocol === 'openai-responses');
    assert.equal(fReal404?.state, 'available');
    assert.equal(fReal404?.confidence, 'route-hint');
    assert.equal(fHtml404?.state, 'absent');
    assert.equal(fHtml404?.confidence, 'absent');
    assert.equal(fBare404?.state, 'absent');
    assert.equal(fBare404?.confidence, 'absent');

    // 4. 403 -> auth-or-permission（诚实文案 + 脱敏服务端摘要 + authModeUsed）
    const r403 = await provider.probeProtocols({
      apiKey: secretKey,
      faces: [{ protocol: 'openai-compatible', baseUrl: `${srv.baseUrl}/auth403` }],
    });
    assert.equal(r403.faces[0]?.state, 'auth-failed');
    assert.equal(r403.faces[0]?.confidence, 'auth-or-permission');
    assert.equal(r403.faces[0]?.authModeUsed, 'bearer');
    assert.ok(r403.faces[0]?.message.includes('服务端拒绝'));
    assert.equal(r403.faces[0]?.message.includes('端点存在但鉴权失败'), false);
    assert.ok(r403.faces[0]?.message.includes('plan quota denied'));
    assert.equal(r403.faces[0]?.message.includes(secretKey), false);

    // 5. 429 -> rate-limited & 405 -> absent
    const r429 = await provider.probeProtocols({
      apiKey: secretKey,
      faces: [{ protocol: 'openai-compatible', baseUrl: `${srv.baseUrl}/rl429` }],
    });
    assert.equal(r429.faces[0]?.state, 'error');
    assert.equal(r429.faces[0]?.confidence, 'rate-limited');
    assert.ok(r429.faces[0]?.message.includes('HTTP 429'));

    const r405 = await provider.probeProtocols({
      apiKey: secretKey,
      faces: [{ protocol: 'openai-compatible', baseUrl: `${srv.baseUrl}/m405` }],
    });
    assert.equal(r405.faces[0]?.state, 'absent');
    assert.equal(r405.faces[0]?.confidence, 'absent');

    storage.close();
  } finally {
    await srv.close();
    ctx.cleanup();
  }
});

test('M4 步内刷新工具表：三套协议第 0 步调 team 建队后，第 1 步立刻拿到全部 6 个团队工具', async () => {
  const protocols = ['openai-compatible', 'openai-responses', 'anthropic'] as const;
  const teamToolNames = ['team', 'post_message', 'read_board', 'team_wait', 'send_message', 'schedule'] as const;

  for (const protocol of protocols) {
    const ctx = createIsolatedTestContext(`jsll-refresh-tools-${protocol}-`);
    let step = 0;
    let teamFormed = false;

    const srv = await startMockServer((req, res) => {
      step += 1;
      if (protocol === 'openai-compatible' && req.url === '/v1/chat/completions') {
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
                        id: 'tc_create',
                        type: 'function',
                        function: { name: 'team', arguments: '{"action":"create"}' },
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
        if (step === 2) {
          writeSse(res, [
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc_post',
                        type: 'function',
                        function: { name: 'post_message', arguments: '{"text":"hi"}' },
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
            choices: [{ index: 0, delta: { content: '建队并发帖完成' }, finish_reason: 'stop' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]);
        return;
      }

      if (protocol === 'openai-responses' && req.url === '/v1/responses') {
        if (step === 1) {
          writeSse(res, [
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: 'response.output_item.done',
              output_index: 0,
              item: { type: 'function_call', call_id: 'fc_create', name: 'team', arguments: '{"action":"create"}' },
            })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({
              type: 'response.completed',
              response: { id: 'r1', status: 'completed', output: [] },
            })}\n\n`,
          ]);
          return;
        }
        if (step === 2) {
          writeSse(res, [
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: 'response.output_item.done',
              output_index: 0,
              item: { type: 'function_call', call_id: 'fc_post', name: 'post_message', arguments: '{"text":"hi"}' },
            })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({
              type: 'response.completed',
              response: { id: 'r2', status: 'completed', output: [] },
            })}\n\n`,
          ]);
          return;
        }
        writeSse(res, [
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: '建队并发帖完成',
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { id: 'r3', status: 'completed', output: [] },
          })}\n\n`,
        ]);
        return;
      }

      if (protocol === 'anthropic' && req.url === '/v1/messages') {
        if (step === 1) {
          writeSse(res, [
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'tu_create', name: 'team', input: { action: 'create' } },
            })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'tool_use' },
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ]);
          return;
        }
        if (step === 2) {
          writeSse(res, [
            `event: content_block_start\ndata: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'tu_post', name: 'post_message', input: { text: 'hi' } },
            })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'tool_use' },
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ]);
          return;
        }
        writeSse(res, [
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '建队并发帖完成' },
          })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        ]);
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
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
        title: '步内刷新',
        workspaceRoot: ctx.workspaceDir,
      });

      const executed: string[] = [];
      const provider = createGenericMultiProtocolProvider({
        storage,
        credentials,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
        tools: {
          getSchemas: () =>
            getToolSchemas({
              includeUnsupported: true,
              teamTools: teamFormed ? teamToolNames : ['team'],
            }),
          executeTool: async (name) => {
            executed.push(name);
            if (name === 'team') {
              teamFormed = true;
            }
            return { ok: true };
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
          messages: [{ role: 'user', content: '建队并发帖' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      )) {
        chunks.push(chunk);
      }

      assert.deepEqual(executed, ['team', 'post_message']);
      assert.equal(srv.requests.length, 3);

      const extractToolNames = (rawBody: string): string[] => {
        const parsed = JSON.parse(rawBody) as {
          tools?: Array<{ name?: string; function?: { name?: string } }>;
        };
        return (parsed.tools ?? []).map((t) => t.name ?? t.function?.name ?? '');
      };

      const step0Tools = extractToolNames(srv.requests[0]!.body);
      const step1Tools = extractToolNames(srv.requests[1]!.body);
      assert.equal(step0Tools.includes('post_message'), false, `${protocol} 第0步不应含 post_message`);
      for (const tName of teamToolNames) {
        assert.equal(step1Tools.includes(tName), true, `${protocol} 第1步应立即暴露 ${tName}`);
      }
      assert.ok(chunks.some((c) => c.type === 'text-delta' && c.delta === '建队并发帖完成'));

      storage.close();
    } finally {
      await srv.close();
      ctx.cleanup();
    }
  }
});

test('P2 未知工具重复调用 2 次提前停止 + 未注入执行器报 HOST_MISCONFIG（三套协议）', async () => {
  const protocols = ['openai-compatible', 'openai-responses', 'anthropic'] as const;

  for (const protocol of protocols) {
    const ctx = createIsolatedTestContext(`jsll-unknown-tool-${protocol}-`);
    const srv = await startMockServer((req, res) => {
      if (protocol === 'openai-compatible' && req.url === '/v1/chat/completions') {
        writeSse(res, [
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `tc_${Date.now()}`,
                      type: 'function',
                      function: { name: 'dsh-ui', arguments: '{}' },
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
      if (protocol === 'openai-responses' && req.url === '/v1/responses') {
        writeSse(res, [
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: 'response.output_item.done',
            output_index: 0,
            item: { type: 'function_call', call_id: 'fc_u', name: 'dsh-ui', arguments: '{}' },
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { id: 'r1', status: 'completed', output: [] },
          })}\n\n`,
        ]);
        return;
      }
      if (protocol === 'anthropic' && req.url === '/v1/messages') {
        writeSse(res, [
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'tu_u', name: 'dsh-ui', input: {} },
          })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
        ]);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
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
        title: '未知工具防空转',
        workspaceRoot: ctx.workspaceDir,
      });

      // 1. 重复调用未知工具 dsh-ui：第 2 次提前停，绝不烧完 10 步
      const providerWithTools = createGenericMultiProtocolProvider({
        storage,
        credentials,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
        maxToolSteps: 10,
        tools: async () => ({ ok: true }),
      });

      await assert.rejects(
        async () => {
          for await (const _chunk of providerWithTools.streamTurn(
            {
              sessionId: session.id,
              turnId: 'turn_unk',
              callId: 'call_unk',
              providerId: 'p1',
              modelId: 'm1',
              messages: [{ role: 'user', content: '渲染页面' }],
              workspaceRoot: ctx.workspaceDir,
            },
            new AbortController().signal,
          )) {
            // consume
          }
        },
        (err) =>
          isCoreError(err) &&
          err.code === 'PROVIDER_ERROR' &&
          err.detail === 'repeated_unknown_tool' &&
          err.message.includes('dsh-ui'),
      );
      assert.equal(srv.requests.length, 2, `${protocol} 应在触发 2 次后提前停止，不该跑满 10 步`);

      // 2. 未注入工具执行器 -> HOST_MISCONFIG（不再是 UNSUPPORTED）
      const providerNoTools = createGenericMultiProtocolProvider({
        storage,
        credentials,
        authorizeNetwork: createTestNetworkAuthorizer('approve'),
      });
      await assert.rejects(
        async () => {
          for await (const _chunk of providerNoTools.streamTurn(
            {
              sessionId: session.id,
              turnId: 'turn_no_tools',
              callId: 'call_no_tools',
              providerId: 'p1',
              modelId: 'm1',
              messages: [{ role: 'user', content: '调工具' }],
              workspaceRoot: ctx.workspaceDir,
            },
            new AbortController().signal,
          )) {
            // consume
          }
        },
        (err) => isCoreError(err) && err.code === 'HOST_MISCONFIG',
      );

      storage.close();
    } finally {
      await srv.close();
      ctx.cleanup();
    }
  }
});
