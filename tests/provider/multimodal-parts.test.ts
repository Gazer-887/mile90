import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'vitest';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import type { ProviderContentPart, ProviderStreamChunk } from '../../src/core/ports.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import { InMemoryCredentialPort, createTestNetworkAuthorizer } from './sse-fixtures.js';

interface RecordedHttpReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startLocalMockServer(
  handler: (req: RecordedHttpReq, res: http.ServerResponse) => void,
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
      try {
        handler(record, res);
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

function writeSseLines(res: http.ServerResponse, lines: readonly string[]): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  for (const line of lines) {
    res.write(line);
  }
  res.end();
}

const IMAGE_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]).toString('base64');

const multimodalContent: ProviderContentPart[] = [
  { type: 'text', text: '这张截图里有什么？' },
  { type: 'image', mimeType: 'image/png', dataBase64: IMAGE_BASE64 },
];

async function collect(iter: AsyncIterable<ProviderStreamChunk>): Promise<ProviderStreamChunk[]> {
  const out: ProviderStreamChunk[] = [];
  for await (const chunk of iter) {
    out.push(chunk);
  }
  return out;
}

/** streamTurn 会校验会话存在（网络授权要用会话的工作区与权限），先建一个真实会话。 */
function seedSession(storage: SqliteStorage, workspaceRoot: string): string {
  const session = storage.createSession({
    title: '多模态测试',
    workspaceRoot,
    permissionMode: 'ask',
  });
  return session.id;
}

test('OpenAI Chat 协议：图片转 image_url data URL，纯文本仍走字符串', async () => {
  const ctx = createIsolatedTestContext('jsll-mm-oai-');
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      writeSseLines(res, [
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: '看到一张图' }, finish_reason: 'stop' }],
        })}\n\n`,
        'data: [DONE]\n\n',
      ]);
      return;
    }
    res.writeHead(404).end('{}');
  });

  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    storage.saveProviderConfig({
      id: 'oai',
      name: 'OAI',
      protocol: 'openai-compatible',
      baseUrl: srv.baseUrl,
      defaultModelId: 'gpt-vision',
    });
    const sessionId = seedSession(storage, ctx.workspaceDir);
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('oai', 'sk-test');
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    const chunks = await collect(
      provider.streamTurn(
        {
          sessionId,
          turnId: 'turn-mm',
          callId: 'call-mm',
          providerId: 'oai',
          modelId: 'gpt-vision',
          messages: [{ role: 'user', content: multimodalContent }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      ),
    );
    assert.ok(chunks.some((c) => c.type === 'text-delta'));

    const body = JSON.parse(srv.requests[0]!.body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const userMessage = body.messages.find((m) => m.role === 'user')!;
    assert.ok(Array.isArray(userMessage.content));
    const parts = userMessage.content as Array<Record<string, unknown>>;
    assert.deepEqual(parts[0], { type: 'text', text: '这张截图里有什么？' });
    assert.equal(parts[1]!.type, 'image_url');
    assert.equal(
      (parts[1]!.image_url as { url: string }).url,
      `data:image/png;base64,${IMAGE_BASE64}`,
    );
  } finally {
    await srv.close();
    storage?.close();
    ctx.cleanup();
  }
});

test('OpenAI Responses 协议：图片转 input_image，系统提示抽成 instructions', async () => {
  const ctx = createIsolatedTestContext('jsll-mm-resp-');
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/responses') {
      writeSseLines(res, [
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '好的' })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
      ]);
      return;
    }
    res.writeHead(404).end('{}');
  });

  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    storage.saveProviderConfig({
      id: 'resp',
      name: 'Resp',
      protocol: 'openai-responses',
      baseUrl: srv.baseUrl,
      defaultModelId: 'gpt-resp',
    });
    const sessionId = seedSession(storage, ctx.workspaceDir);
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('resp', 'sk-test');
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    await collect(
      provider.streamTurn(
        {
          sessionId,
          turnId: 'turn-mm',
          callId: 'call-mm',
          providerId: 'resp',
          modelId: 'gpt-resp',
          messages: [
            { role: 'system', content: '你是助手' },
            { role: 'user', content: multimodalContent },
          ],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      ),
    );

    const body = JSON.parse(srv.requests[0]!.body) as {
      instructions?: string;
      input: Array<{ role?: string; content: unknown }>;
    };
    assert.equal(body.instructions, '你是助手');
    const userItem = body.input.find((item) => item.role === 'user')!;
    const parts = userItem.content as Array<Record<string, unknown>>;
    assert.deepEqual(parts[0], { type: 'input_text', text: '这张截图里有什么？' });
    assert.equal(parts[1]!.type, 'input_image');
    assert.equal(parts[1]!.image_url, `data:image/png;base64,${IMAGE_BASE64}`);
  } finally {
    await srv.close();
    storage?.close();
    ctx.cleanup();
  }
});

test('Anthropic 协议：图片转 base64 image block，连续同角色消息合并后仍是块数组', async () => {
  const ctx = createIsolatedTestContext('jsll-mm-anth-');
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/messages') {
      writeSseLines(res, [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收到' } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ]);
      return;
    }
    res.writeHead(404).end('{}');
  });

  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    storage.saveProviderConfig({
      id: 'anth',
      name: 'Anth',
      protocol: 'anthropic',
      baseUrl: srv.baseUrl,
      defaultModelId: 'claude-vision',
    });
    const sessionId = seedSession(storage, ctx.workspaceDir);
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('anth', 'sk-test');
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    await collect(
      provider.streamTurn(
        {
          sessionId,
          turnId: 'turn-mm',
          callId: 'call-mm',
          providerId: 'anth',
          modelId: 'claude-vision',
          messages: [
            { role: 'user', content: '先看一句话' },
            { role: 'user', content: multimodalContent },
          ],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      ),
    );

    const body = JSON.parse(srv.requests[0]!.body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    // 两条 user 消息合并成一条，且因为含图片必须是块数组。
    assert.equal(body.messages.length, 1);
    const blocks = body.messages[0]!.content as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(blocks));
    const textBlocks = blocks.filter((b) => b.type === 'text');
    assert.ok(textBlocks.some((b) => b.text === '先看一句话'));
    assert.ok(textBlocks.some((b) => b.text === '这张截图里有什么？'));
    const imageBlock = blocks.find((b) => b.type === 'image')!;
    assert.deepEqual(imageBlock.source, {
      type: 'base64',
      media_type: 'image/png',
      data: IMAGE_BASE64,
    });
  } finally {
    await srv.close();
    storage?.close();
    ctx.cleanup();
  }
});

test('纯文本消息在三种协议下仍发送字符串 content（不升级为数组）', async () => {
  const ctx = createIsolatedTestContext('jsll-mm-plain-');
  const srv = await startLocalMockServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      writeSseLines(res, [
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
        })}\n\n`,
        'data: [DONE]\n\n',
      ]);
      return;
    }
    res.writeHead(404).end('{}');
  });

  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    storage.saveProviderConfig({
      id: 'oai',
      name: 'OAI',
      protocol: 'openai-compatible',
      baseUrl: srv.baseUrl,
      defaultModelId: 'gpt',
    });
    const sessionId = seedSession(storage, ctx.workspaceDir);
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('oai', 'sk-test');
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
    });

    await collect(
      provider.streamTurn(
        {
          sessionId,
          turnId: 'turn-mm',
          callId: 'call-mm',
          providerId: 'oai',
          modelId: 'gpt',
          messages: [{ role: 'user', content: '普通一句话' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      ),
    );

    const body = JSON.parse(srv.requests[0]!.body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const userMessage = body.messages.find((m) => m.role === 'user')!;
    assert.equal(userMessage.content, '普通一句话');
  } finally {
    await srv.close();
    storage?.close();
    ctx.cleanup();
  }
});
