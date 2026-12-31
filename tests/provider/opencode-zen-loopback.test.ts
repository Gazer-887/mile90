import { once } from 'node:events';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { expect, test, vi } from 'vitest';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { getProviderPreset } from '../../src/shared/provider-presets.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import { InMemoryCredentialPort } from './sse-fixtures.js';

const geminiPath = '/inference/google/v1beta/models/zen-local:streamGenerateContent?alt=sse';
const geminiFrame = JSON.stringify({
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '收到' }] }, finishReason: 'STOP' }],
});

test('OpenCode Zen 四个协议面仅向回环发送模型列表与流式请求', async () => {
  const preset = getProviderPreset('opencode-zen')!;
  expect(preset.requestIdentity).toBe('opencode-v1');
  expect(preset.faces.map((face) => face.protocol)).toEqual(['openai-compatible', 'openai-responses', 'anthropic', 'gemini']);
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    req.resume();
    if (req.url === '/zen/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'zen-local' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type: string, fields: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    if (req.url === '/zen/v1/messages') {
      send('message_start', { message: { id: 'm', role: 'assistant', usage: { input_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '收到' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
      send('message_stop', {});
    } else if (req.url === geminiPath) {
      res.write('data: ' + geminiFrame + '\n\n');
    } else if (req.url === '/zen/v1/responses') {
      send('response.output_text.delta', { delta: '收到', output_index: 0, content_index: 0, item_id: 'm' });
      send('response.completed', { response: { id: 'r', status: 'completed', output: [] } });
    } else {
      res.write('data: {"choices":[{"index":0,"delta":{"content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    res.end();
  });
  const ctx = createIsolatedTestContext();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('无端口');
    const origin = 'http://127.0.0.1:' + address.port;
    const credentials = new InMemoryCredentialPort();
    const sessionId = storage.createSession({ title: '本地协议', workspaceRoot: ctx.workspaceDir }).id;
    const provider = createGenericMultiProtocolProvider({
      storage, credentials, authorizeNetwork: async ({ endpoint }) => {
        expect(new URL(endpoint).origin).toBe(origin);
      },
    });
    for (const face of preset.faces) {
      const { protocol } = face;
      expect(new URL(face.modelsUrl!).pathname).toBe('/zen/v1/models');
      const providerId = 'zen-' + protocol;
      const anthropic = protocol === 'anthropic';
      const gemini = protocol === 'gemini';
      const baseUrl = origin + new URL(face.baseUrlTemplate).pathname;
      const authMode = anthropic ? 'x-api-key' : gemini ? face.authMode : 'bearer';
      const key = 'test-only-' + protocol;
      await credentials.setKey(providerId, key);
      storage.saveProviderConfig({
        id: providerId, name: providerId, protocol, defaultModelId: 'zen-local',
        baseUrl, requestIdentity: preset.requestIdentity, authMode,
        ...(gemini && { faces: [{ protocol, baseUrl, authMode, modelsUrl: origin + new URL(face.modelsUrl!).pathname }] }),
      });
      requests.length = 0;
      expect((await provider.listModels({ providerId }))[0]?.modelId).toBe('zen-local');
      const chunks = [];
      for await (const chunk of provider.streamTurn({
        sessionId, turnId: 'turn', callId: 'call', providerId, modelId: 'zen-local', workspaceRoot: ctx.workspaceDir,
        messages: [{ role: 'user', content: '你好' }], turnTailStart: 0, maxOutputTokens: 64,
      }, new AbortController().signal)) chunks.push(chunk);
      expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: '收到' }));
      expect(chunks.at(-1)?.type).toBe('finish');
      const path = anthropic ? 'messages' : protocol === 'openai-responses' ? 'responses' : 'chat/completions';
      expect(requests.map((req) => [req.method, req.url])).toEqual([
        ['GET', '/zen/v1/models'], ['POST', gemini ? geminiPath : '/zen/v1/' + path],
      ]);
      for (const { headers } of requests) {
        expect(headers['x-opencode-session']).toMatch(/^jsll_/);
        expect(headers['x-api-key']).toBe(anthropic ? key : undefined);
        expect(headers['x-goog-api-key']).toBe(gemini ? key : undefined);
        expect(headers.authorization).toBe(anthropic || gemini ? undefined : 'Bearer ' + key);
      }
    }
  } finally {
    server.close();
    server.closeAllConnections();
    storage.close();
    ctx.cleanup();
  }
});

test('OpenCode Zen 精确绑定 x-opencode-session 且 fetch 层硬拦截一切非回环请求', async () => {
  const preset = getProviderPreset('opencode-zen')!;
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    req.resume();
    if (req.url === '/zen/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'zen-local' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type: string, fields: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    if (req.url === '/zen/v1/messages') {
      send('message_start', { message: { id: 'm', role: 'assistant', usage: { input_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '收到' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
      send('message_stop', {});
    } else if (req.url === geminiPath) {
      res.write('data: ' + geminiFrame + '\n\n');
    } else if (req.url === '/zen/v1/responses') {
      send('response.output_text.delta', { delta: '收到', output_index: 0, content_index: 0, item_id: 'm' });
      send('response.completed', { response: { id: 'r', status: 'completed', output: [] } });
    } else {
      res.write('data: {"choices":[{"index":0,"delta":{"content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    res.end();
  });
  const ctx = createIsolatedTestContext();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const realFetch = globalThis.fetch;
  const allFetchUrls: string[] = [];
  const leakedUrls: string[] = [];
  let expectedOrigin = '';
  const enforceLoopback = (input: Parameters<typeof fetch>[0]): void => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    allFetchUrls.push(url.href);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.origin !== expectedOrigin) {
      leakedUrls.push(url.href);
      throw new Error('NON_LOOPBACK_FETCH_BLOCKED:' + url.href);
    }
  };
  vi.stubGlobal('fetch', (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    enforceLoopback(input);
    return realFetch(input, init);
  }) as typeof fetch);
  const guardedFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    enforceLoopback(input);
    return realFetch(input, init);
  }) as NonNullable<Parameters<typeof createGenericMultiProtocolProvider>[0]['fetch']>;

  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('无端口');
    const origin = 'http://127.0.0.1:' + address.port;
    expectedOrigin = origin;
    const credentials = new InMemoryCredentialPort();
    const sessionId = storage.createSession({ title: '回环硬闸', workspaceRoot: ctx.workspaceDir }).id;
    const expectedSessionHeader = 'jsll_' + createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
    expect(expectedSessionHeader).toMatch(/^jsll_[0-9a-f]{16}$/);
    const authorizedUrls: string[] = [];
    const provider = createGenericMultiProtocolProvider({
      storage, credentials, fetch: guardedFetch,
      authorizeNetwork: async ({ endpoint }) => {
        authorizedUrls.push(endpoint);
        expect(new URL(endpoint).origin).toBe(origin);
      },
    });
    for (const face of preset.faces) {
      const { protocol } = face;
      const providerId = 'zen-guard-' + protocol;
      const anthropic = protocol === 'anthropic';
      const gemini = protocol === 'gemini';
      const baseUrl = origin + new URL(face.baseUrlTemplate).pathname;
      const authMode = anthropic ? 'x-api-key' : gemini ? face.authMode : 'bearer';
      const key = 'loopback-key-' + protocol;
      await credentials.setKey(providerId, key);
      storage.saveProviderConfig({
        id: providerId, name: providerId, protocol, defaultModelId: 'zen-local',
        baseUrl, requestIdentity: preset.requestIdentity, authMode,
        ...(gemini && { faces: [{ protocol, baseUrl, authMode, modelsUrl: origin + new URL(face.modelsUrl!).pathname }] }),
      });
      allFetchUrls.length = 0;
      requests.length = 0;
      expect((await provider.listModels({ providerId }))[0]?.modelId).toBe('zen-local');
      const chunks = [];
      for await (const chunk of provider.streamTurn({
        sessionId, turnId: 'turn-guard', callId: 'call-guard', providerId, modelId: 'zen-local', workspaceRoot: ctx.workspaceDir,
        messages: [{ role: 'user', content: '你好' }], turnTailStart: 0, maxOutputTokens: 32,
      }, new AbortController().signal)) chunks.push(chunk);
      expect(chunks.at(-1)?.type).toBe('finish');
      expect(allFetchUrls).toHaveLength(2);
      if (gemini) expect(allFetchUrls).toEqual([origin + '/zen/v1/models', origin + geminiPath]);
      expect(requests).toHaveLength(2);
      expect(requests[0]!.headers['x-opencode-session']).toBe('jsll_' + createHash('sha256').update('probe').digest('hex').slice(0, 16));
      expect(requests[1]!.headers['x-opencode-session']).toBe(expectedSessionHeader);
      for (const { headers } of requests) {
        expect(headers['x-opencode-session']).toMatch(/^jsll_[0-9a-f]{16}$/);
        expect(headers['x-api-key']).toBe(anthropic ? key : undefined);
        expect(headers['x-goog-api-key']).toBe(gemini ? key : undefined);
        expect(headers.authorization).toBe(anthropic || gemini ? undefined : 'Bearer ' + key);
        if (anthropic) expect(headers['anthropic-version']).toBeTruthy();
      }
    }
    expect(authorizedUrls.length).toBeGreaterThanOrEqual(8);
    expect(authorizedUrls.every((u) => new URL(u).origin === origin)).toBe(true);

    expect(leakedUrls).toEqual([]);
    const leakedBefore = leakedUrls.length;
    await expect(guardedFetch('https://example.com/zen/v1/models')).rejects.toThrow('NON_LOOPBACK_FETCH_BLOCKED');
    await expect(guardedFetch('http://localhost:1/other')).rejects.toThrow('NON_LOOPBACK_FETCH_BLOCKED');
    expect(leakedUrls.length).toBe(leakedBefore + 2);
  } finally {
    vi.unstubAllGlobals();
    server.close();
    server.closeAllConnections();
    storage.close();
    ctx.cleanup();
  }
});
