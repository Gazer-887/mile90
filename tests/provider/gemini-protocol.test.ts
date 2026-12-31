import { expect, test, vi } from 'vitest';
import type { ProviderStreamChunk, StoragePort } from '../../src/core/ports.js';
import { redactSecrets, validateCustomHeaders, validateGenericProviderConfig } from '../../src/core/provider/config.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/generic-provider.js';
import { verifyProviderModels } from '../../src/core/provider/model-catalog.js';
import { probeProviderProtocols } from '../../src/core/provider/probe.js';
import { buildProviderRequestHeaders, parseGenericModelsPayload, providerRedirectMode } from '../../src/core/provider/protocol-http.js';
import type { StoredProviderConfig } from '../../src/core/provider/types.js';
import { buildRequestPreview, protocolToModelApiFormat } from '../../src/shared/model-config/index.js';
import { geminiContentPath, getProviderPreset, resolveModelsEndpointUrl, resolvePresetAuth } from '../../src/shared/provider-presets.js';
import { InMemoryCredentialPort, createTestNetworkAuthorizer } from './sse-fixtures.js';

const provider: StoredProviderConfig = {
  id: 'gem', name: 'Gemini', protocol: 'gemini', baseUrl: 'https://gem.example',
  defaultModelId: 'gemini-test', updatedAt: '', customHeaders: { 'X-Gateway': 'private-tag' },
  modelOptions: { 'gemini-test': { smart: false, overrides: {
    reasoningMap: '{"generationConfig":{"temperature":0.3,"thinkingConfig":{"thinkingLevel":reasoningLevel}}}',
  } } },
};
const signal = () => new AbortController().signal;
const usage = { promptTokenCount: 30, candidatesTokenCount: 4, cachedContentTokenCount: 12, thoughtsTokenCount: 7, totalTokenCount: 41 };

async function makeProvider(fetchImpl: typeof globalThis.fetch, options: { bearer?: boolean } = {}) {
  const onResponse = vi.fn();
  const onToolEvent = vi.fn();
  const executeTool = vi.fn(async () => ({ ok: true }));
  const credentials = new InMemoryCredentialPort();
  await credentials.setKey('gem', 'gem-key');
  const storage = {
    getProviderConfig: () => ({ ...provider, ...(options.bearer ? { authMode: 'bearer' as const } : {}) }),
    getSession: () => ({ permissionMode: 'ask' }),
  } as unknown as StoragePort;
  return {
    onResponse, onToolEvent, executeTool,
    client: createGenericMultiProtocolProvider({
      storage, credentials,
      authorizeNetwork: createTestNetworkAuthorizer(), fetch: fetchImpl, onResponse, onToolEvent,
      tools: {
        executeTool,
        getSchemas: () => [{
          name: 'read_file', description: '读取文件', supported: true,
          parameters: { type: 'object', $schema: 'https://example.test', additionalProperties: false, properties: { file: { type: 'string' }, additionalProperties: { type: 'boolean' } } },
        }],
      },
    }),
  };
}

function sse(...frames: unknown[]): Response {
  return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream', 'x-quota': '7' },
  });
}

test('Gemini 流式入口读取推理、正文和用量，重放签名并按顺序回应同名工具', async () => {
  const firstCall = { functionCall: { name: 'read_file', args: { file: 'a.txt' } }, thoughtSignature: 'sig+A=' };
  const secondCall = { functionCall: { name: 'read_file', args: { file: 'b.txt' } } };
  const thinkingPart = { text: '先读文件', thought: true, thoughtSignature: 'thought-sig' };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '0' } }))
    .mockResolvedValueOnce(sse(
      { candidates: [{ content: { parts: [thinkingPart, { text: '我来读取。' }] } }] },
      { candidates: [{ content: { parts: [firstCall] } }] },
      { candidates: [{ content: { parts: [secondCall] }, finishReason: 'STOP' }], usageMetadata: usage },
    ))
    .mockResolvedValueOnce(sse(
      { candidates: [{ content: { parts: [{ text: '读完了。' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 30 } },
      { usageMetadata: { candidatesTokenCount: 4, cachedContentTokenCount: 12, thoughtsTokenCount: 7, totalTokenCount: 41 } },
    ));
  const { client, onResponse, executeTool, onToolEvent } = await makeProvider(fetchImpl);
  const chunks: ProviderStreamChunk[] = [];
  for await (const chunk of client.streamTurn({
    providerId: 'gem', modelId: 'gemini-test', sessionId: 's', turnId: 't', callId: 'c', workspaceRoot: '',
    maxOutputTokens: 128, thinkingMode: 'enabled', reasoningEffort: 'LOW', messages: [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: [{ type: 'text', text: '看图读文件' }, { type: 'image', mimeType: 'image/png', dataBase64: 'YQ==' }] },
    ],
  }, signal())) chunks.push(chunk);

  expect(fetchImpl).toHaveBeenCalledTimes(3);
  const [endpoint, init] = fetchImpl.mock.calls[1];
  expect(endpoint).toBe('https://gem.example/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
  const headers = new Headers(init?.headers);
  expect(headers.get('x-goog-api-key')).toBe('gem-key');
  expect(headers.get('authorization')).toBeNull();
  expect(headers.get('x-gateway')).toBe('private-tag');
  expect(init?.redirect).toBe('error');
  const body = JSON.parse(String(init?.body));
  expect(body.systemInstruction).toEqual({ parts: [{ text: '系统提示' }] });
  expect(body.contents).toEqual([{ role: 'user', parts: [{ text: '看图读文件' }, { inlineData: { mimeType: 'image/png', data: 'YQ==' } }] }]);
  expect(body.generationConfig).toEqual({ maxOutputTokens: 128, temperature: 0.3, thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' } });
  expect(body.tools[0].functionDeclarations[0].parameters).toEqual({
    type: 'OBJECT', properties: { file: { type: 'STRING' }, additionalProperties: { type: 'BOOLEAN' } },
  });
  expect(executeTool).toHaveBeenCalledTimes(2);
  const callIds = onToolEvent.mock.calls.filter(([event]) => event.type === 'tool-call').map(([event]) => event.toolCallId);
  expect(new Set(callIds).size).toBe(2);
  const continuation = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body));
  expect(continuation.contents.slice(1)).toEqual([
    { role: 'model', parts: [thinkingPart, { text: '我来读取。' }, firstCall, secondCall] },
    { role: 'user', parts: [0, 1].map(() => ({ functionResponse: { name: 'read_file', response: { output: expect.stringContaining('"ok":true') } } })) },
  ]);
  expect(chunks.filter((chunk) => chunk.type === 'reasoning-delta')).toEqual([{ type: 'reasoning-delta', delta: '先读文件' }]);
  expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.delta)).toEqual(['我来读取。', '读完了。']);
  expect(chunks.filter((chunk) => chunk.type === 'usage').map((chunk) => chunk.usage)).toEqual(
    [0, 1].map(() => expect.objectContaining({ inputTokens: 30, outputTokens: 4, cacheReadTokens: 12, reasoningTokens: 7, totalTokens: 41, cacheInclusion: 'inclusive' })),
  );
  expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'stop' });
  expect(onResponse.mock.calls.map(([info]) => info.status)).toEqual([429, 200, 200]);
  expect(onResponse.mock.lastCall?.[0]).toMatchObject({ providerId: 'gem', modelId: 'gemini-test', nowMs: expect.any(Number) });
  expect(onResponse.mock.lastCall?.[0].headers.get('x-quota')).toBe('7');
});

test('Gemini 单次补全保留 Bearer 面认证、图片、截断状态与用量', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    candidates: [{ content: { parts: [{ text: '内部摘要', thought: true }, { text: '正文' }] }, finishReason: 'MAX_TOKENS' }],
    usageMetadata: usage,
  }));
  const { client, onResponse } = await makeProvider(fetchImpl, { bearer: true });
  const result = await client.completeOnceDetailed({
    providerId: 'gem', modelId: 'gemini-test', system: '系统', prompt: '输入', maxOutputTokens: 16,
    images: [{ mimeType: 'image/png', dataBase64: 'YQ==' }], timeoutMs: 1000, signal: signal(),
  });
  const [endpoint, init] = fetchImpl.mock.calls[0];
  expect(endpoint).toBe('https://gem.example/v1beta/models/gemini-test:generateContent');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gem-key');
  expect(JSON.parse(String(init?.body))).toEqual({
    systemInstruction: { parts: [{ text: '系统' }] },
    contents: [{ role: 'user', parts: [{ text: '输入' }, { inlineData: { mimeType: 'image/png', data: 'YQ==' } }] }],
    generationConfig: { maxOutputTokens: 16 },
  });
  expect(result).toMatchObject({ text: '正文', truncated: true, finishReason: 'MAX_TOKENS', usage: { cacheReadTokens: 12, reasoningTokens: 7 } });
  expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ status: 200, modelId: 'gemini-test' }));
});

test('自定义请求头拒绝控制字符与认证覆盖，短值和 Gemini Key 同样脱敏', () => {
  expect(validateCustomHeaders({ ' X-Tag ': 'a value', 'X-Empty': '' })).toEqual({ 'X-Tag': 'a value', 'X-Empty': '' });
  for (const value of ['a\r\nb', 'a\nb', 'a\0b']) expect(() => validateCustomHeaders({ 'X-Tag': value })).toThrow();
  for (const name of ['Host', 'Content-Length', 'Transfer-Encoding', 'Connection', 'Keep-Alive', 'Upgrade', 'Proxy-Authorization', 'TE', 'Trailer', 'AUTHORIZATION', 'x-api-key', 'X-Goog-API-Key']) {
    expect(() => validateCustomHeaders({ [name]: 'hidden' })).toThrow();
  }
  expect(() => validateCustomHeaders({ ['a'.repeat(129)]: 'a' })).toThrow();
  expect(() => validateCustomHeaders({ 'X-Tag': 'a'.repeat(4097) })).toThrow();
  expect(() => validateCustomHeaders(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-${i}`, 'a'])))).toThrow();
  expect(() => buildProviderRequestHeaders({
    protocol: 'gemini', authMode: 'x-goog-api-key', requestIdentity: 'default', apiKey: 'key',
    sessionId: null, accept: 'application/json', customHeaders: { 'X-GOOG-API-KEY': 'override' },
  })).toThrow();
  expect(redactSecrets('x-goog-api-key: google-secret / "X-Goog-Api-Key":"other" / private-tag / xy', ['private-tag', 'xy']))
    .toBe('x-goog-api-key: [REDACTED] / "X-Goog-Api-Key":"[REDACTED]" / [REDACTED] / [REDACTED]');
});

test('重定向只在 Bearer 且无自定义头时放行，其余凭证头一律拒绝跟随', () => {
  // fetch 不会在跨源重定向时清理 x-api-key / x-goog-api-key，必须由调用方拒绝跟随。
  expect(providerRedirectMode('bearer')).toBeUndefined();
  expect(providerRedirectMode('bearer', { 'X-Tag': 'workspace' })).toBe('error');
  expect(providerRedirectMode('x-api-key')).toBe('error');
  expect(providerRedirectMode('x-goog-api-key')).toBe('error');
});

test('Gemini 预设、配置与请求预览使用原生面并隐去请求头值', async () => {
  const preset = getProviderPreset('google-gemini');
  expect(preset?.faces.map((face) => face.protocol)).toEqual(['gemini', 'openai-compatible']);
  expect(resolvePresetAuth(preset, 'gemini', 'auto')).toEqual({ ok: true, auth: 'x-goog-api-key' });
  expect(validateGenericProviderConfig(provider, 'gem').authMode).toBe('x-goog-api-key');
  expect(() => validateGenericProviderConfig({ ...provider, authMode: 'x-api-key' }, 'gem')).toThrow();
  expect(resolveModelsEndpointUrl(provider.baseUrl, 'gemini')).toBe('https://gem.example/v1beta/models');
  // 资源名前缀不重复拼进端点路径。
  expect(geminiContentPath('models/gemini-2.5-flash', false)).toBe('/models/gemini-2.5-flash:generateContent');
  expect(geminiContentPath('models/', true)).toBe('/models/models%2F:streamGenerateContent?alt=sse');
  expect(geminiContentPath('model/a', true)).toBe('/models/model%2Fa:streamGenerateContent?alt=sse');
  expect(protocolToModelApiFormat('gemini')).toBe('gemini-generate-content');
  const preview = await buildRequestPreview({
    apiFormat: 'gemini-generate-content', baseUrl: `${provider.baseUrl}/v1beta/`, modelId: 'model/a',
    customHeaders: provider.customHeaders,
  });
  expect(preview.url).toBe('https://gem.example/v1beta/models/model%2Fa:streamGenerateContent?alt=sse');
  expect(preview.headers).toMatchObject({ 'x-goog-api-key': '<API_KEY_REDACTED>', 'X-Gateway': '[REDACTED]' });
  expect(preview.body).toMatchObject({ contents: [{ role: 'user', parts: [{ text: expect.any(String) }] }] });
  expect(JSON.stringify(preview)).not.toContain('private-tag');
});

test('Gemini 目录清理模型资源前缀，过滤 embedding，并读取原生 token 上限', () => {
  const models = parseGenericModelsPayload('gem', { models: [
    { name: 'models/gemini-flash', displayName: 'Gemini Flash', inputTokenLimit: 65536, outputTokenLimit: 8192, supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    { id: 'models/gemini-pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { id: 'other', name: 'models/ignored' },
  ] });
  expect(models.map((model) => model.modelId)).toEqual(['gemini-flash', 'gemini-pro', 'other']);
  expect(models[0]).toMatchObject({ displayName: 'Gemini Flash', contextWindowTokens: 65536, notes: expect.stringContaining('8192') });
});

test('目录、连接测试和自定义供应商探测在各自入口传送有效的请求头', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'GET'
    ? Response.json({ models: [{ name: 'models/gemini-test', supportedGenerationMethods: ['generateContent'] }] })
    : Response.json({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }] }));
  const { client } = await makeProvider(fetchImpl);
  expect(await client.listModels({ providerId: 'gem', persistCache: false })).toMatchObject([{ modelId: 'gemini-test' }]);
  expect(await client.testConnection({ providerId: 'gem', persistCache: false, customHeaders: { 'X-Gateway': 'draft-value' } }))
    .toMatchObject({ ok: true });
  const probe = await client.probeProtocols({ providerId: 'gem', trialModelId: 'gemini-trial' });
  expect(probe.faces.find((face) => face.protocol === 'gemini')).toMatchObject({
    endpoint: 'https://gem.example/v1beta/models/gemini-trial:generateContent', state: 'available',
  });
  const [list, testConnection, ...faces] = fetchImpl.mock.calls;
  expect(list[0]).toBe('https://gem.example/v1beta/models');
  expect(testConnection[0]).toBe(list[0]);
  expect(new Headers(list[1]?.headers).get('x-gateway')).toBe('private-tag');
  expect(new Headers(testConnection[1]?.headers).get('x-gateway')).toBe('draft-value');
  expect(faces).toHaveLength(4);
  expect(faces.every(([, init]) => new Headers(init?.headers).get('x-gateway') === 'private-tag')).toBe(true);
});

test('探测优先使用试用模型，Gemini 请求只发送一 token 上限并脱敏错误', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { message: 'rejected private-tag' } }, { status: 401 }));
  const results = await probeProviderProtocols({
    candidates: [{ protocol: 'gemini', baseUrl: 'https://gem.example/v1beta' }],
    modelId: 'old', trialModelId: ' trial/model ', apiKey: 'gem-key', customHeaders: provider.customHeaders,
    requestIdentity: 'default', fetchImpl, signal: signal(),
  });
  expect(fetchImpl.mock.calls[0][0]).toBe('https://gem.example/v1beta/models/trial%2Fmodel:generateContent');
  const init = fetchImpl.mock.calls[0][1];
  expect(new Headers(init?.headers).get('x-gateway')).toBe('private-tag');
  expect(JSON.parse(String(init?.body))).toEqual({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } });
  expect(results[0]).toMatchObject({ state: 'auth-failed', httpStatus: 401, authModeUsed: 'x-goog-api-key' });
  expect(results[0].message).toContain('[REDACTED]');
  expect(results[0].message).not.toContain('private-tag');
});

test('批量验活按模型协议面分发，逐项返回 200、401、404 及脱敏错误', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }] }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'denied private-tag' } }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'missing' } }, { status: 404 }));
  const { results } = await verifyProviderModels({
    provider: {
      ...provider,
      faces: [{ protocol: 'gemini', baseUrl: provider.baseUrl }, { protocol: 'openai-compatible', baseUrl: 'https://chat.example/v1' }],
      modelProtocols: { denied: { defaultProtocol: 'openai-compatible' } },
    },
    modelIds: ['good', 'denied', 'missing'], apiKey: 'gem-key', fetchImpl,
  });
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    'https://gem.example/v1beta/models/good:generateContent', 'https://chat.example/v1/chat/completions', 'https://gem.example/v1beta/models/missing:generateContent',
  ]);
  expect(results.map(({ modelId, protocol, status, ok }) => ({ modelId, protocol, status, ok }))).toEqual([
    { modelId: 'good', protocol: 'gemini', status: 200, ok: true },
    { modelId: 'denied', protocol: 'openai-compatible', status: 401, ok: false },
    { modelId: 'missing', protocol: 'gemini', status: 404, ok: false },
  ]);
  expect(results[1].errorMessage).toContain('[REDACTED]');
  expect(results[1].errorMessage).not.toContain('private-tag');
});

test('批量验活最多启动三个请求，取消时也返回尚未开始的模型结果', async () => {
  const controller = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
    const activeSignal = init!.signal!;
    activeSignal.addEventListener('abort', () => reject(activeSignal.reason), { once: true });
  }));
  const modelIds = ['a', 'b', 'c', 'd', 'e'];
  const pending = verifyProviderModels({ provider, modelIds, fetchImpl, signal: controller.signal });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  controller.abort();
  const { results } = await pending;
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(results.map((result) => result.modelId)).toEqual(modelIds);
  expect(results.every((result) => !result.ok && result.status === null && result.errorMessage)).toBe(true);
});

test('批量验活记录单模型超时，拒绝把 HTTP 200 的非补全内容当成通过', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockImplementationOnce(async (_url, init) => new Promise((_resolve, reject) => {
      const activeSignal = init!.signal!;
      activeSignal.addEventListener('abort', () => reject(activeSignal.reason), { once: true });
    }))
    .mockResolvedValueOnce(new Response('<html>gateway</html>'))
    .mockResolvedValueOnce(Response.json({ candidates: [{ finishReason: 'MAX_TOKENS' }] }));
  const { results } = await verifyProviderModels({
    provider, modelIds: ['slow', 'wrong-envelope', 'thinking-only'], fetchImpl, timeoutMs: 40,
  });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(results).toMatchObject([
    { modelId: 'slow', ok: false, status: null, errorMessage: '模型验活超时' },
    { modelId: 'wrong-envelope', ok: false, status: 200, errorMessage: expect.any(String) },
    { modelId: 'thinking-only', ok: true, status: 200 },
  ]);
});
