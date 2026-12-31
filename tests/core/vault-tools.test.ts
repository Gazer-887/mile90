import { expect, test, vi } from 'vitest';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { disabledToolNames } from '../../src/shared/tool-capabilities.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/generic-provider.js';
import type { ProviderStreamChunk, StoragePort } from '../../src/core/ports.js';
import { VaultRequestCoordinator } from '../../src/host/vault-requests.js';
import { InMemoryCredentialPort, createTestNetworkAuthorizer } from '../provider/sse-fixtures.js';

const origin = 'https://test.invalid';
const context = { sessionId: 'session', turnId: 'turn', callId: 'call' };
function setup(mode = 'full', policy = 'ask', available = false, hookEngine?: { trigger: (req: Record<string, unknown>) => Promise<object> }, entryOrigin = origin) {
  const page = { pageId: 'tab', url: origin + '/login', takenOver: false };
  const session = { id: context.sessionId, kind: mode === 'side' ? 'side' : 'main',
    permissionMode: mode === 'readOnly' ? mode : 'full', workMode: mode === 'plan' ? mode : 'chat' };
  const storage = { getSession: () => session, getTurn: () => null };
  const entry = { origin: entryOrigin, id: 'id', policy, alias: 'demo', maskedAccount: 'a***', recentUsage: [], password: 'private' };
  const emitEvent = vi.fn();
  const vault = new VaultRequestCoordinator({
    desktop: {
      isEnabled: () => true, isHardBlockedAppOrigin: () => false,
      resolveVaultTarget: async () => ({ processName: 'Editor.exe', hwnd: '0xAB', pid: 7 }),
    },
    storage, driver: {}, emitEvent, resolveSessionWindowId: () => 'main',
    browser: () => ({ getPage: () => page, getActivePage: () => page, getPageDocumentId: () => 'v1' }),
    vault: {
      getStatus: () => ({ available: mode !== 'offline', promptAvailable: true }),
      listEntries: () => [entry, { ...entry, id: 'manual', policy: 'manual_only' }, { ...entry, origin: 'https://other.invalid' }],
      request: () => 'req', approve: () => 'vault_ref_demo', deny: vi.fn(), onRequestRevoked: vi.fn(),
    },
  } as unknown as ConstructorParameters<typeof VaultRequestCoordinator>[0]);
  const executor = createToolExecutor({
    service: { storage, orchestration: { phase: () => mode === 'orchestrated' ? 'execute' : null } },
    desktopAutomation: { isEnabled: () => true }, browser: { available },
    gate: { getPathPolicy: () => undefined }, vault,
    omitTools: () => mode === 'disabled' ? ['vault_list', 'vault_request_credential'] : [],
    team: { resolveMemberContext: () => mode === 'team' ? { role: 'worker', enableWrite: true } : null },
    subagent: { resolveSubagentContext: () => mode === 'subagent' ? { enableWrite: true } : null },
    ...(hookEngine ? { hookEngine } : {}),
  } as unknown as Parameters<typeof createToolExecutor>[0]);
  const names = executor.getSchemas(context).map(s => s.name);
  const list = (args: object) => executor.executeTool('vault_list', args, context);
  const request = (args: object) => executor.executeTool('vault_request_credential', args, context);
  const fill = (args: object) => executor.executeTool('browser_fill_secret', args, context);
  return { executor, fill, names, list, request, vault, page, emitEvent };
}

test.each(['side', 'team', 'subagent', 'readOnly', 'plan', 'orchestrated', 'disabled', 'offline'])('%s 隐藏并拒绝硬调', async mode => {
  const h = setup(mode, 'autofill');
  expect(h.names.filter(n => n.startsWith('vault_'))).toEqual([]);
  expect(await h.list({ origin })).toMatchObject({ ok: false });
  expect(await h.request({ action: 'fill' })).toMatchObject({ ok: false });
  expect(h.emitEvent).not.toHaveBeenCalled();
});

test('精确来源与脱敏清单，拒绝全库、未知字段、伪造来源与旧文档', async () => {
  const h = setup();
  expect(h.names).toEqual(expect.arrayContaining(['vault_list', 'vault_request_credential']));
  expect(h.names).not.toContain('browser_fill_secret');
  const result = await h.list({ pageId: 'tab' });
  expect(result).toMatchObject({ ok: true, count: 2, selectableCount: 1, origin });
  expect(JSON.stringify(result)).not.toMatch(/private|recentUsage|password/);
  for (const args of [{}, { origin, password: 'invalid' }, { origin: origin + '/' }, { origin: 'http://test.invalid' }])
    expect(await h.list(args)).toMatchObject({ ok: false });
  expect(await h.list({ pageId: 'tab', origin: 'https://fake.invalid' })).toMatchObject({ ok: false });
  for (const args of [{ origin: 'https://fake.invalid' }, { documentId: 'old' }, { action: 'submit' }, { pageId: '' }])
    expect(await h.request({ action: 'fill', ...args })).toMatchObject({ ok: false });
  h.page.url = 'http://test.invalid';
  expect(await h.request({ action: 'fill' })).toMatchObject({ ok: false });
  h.page.takenOver = true;
  expect(await h.request({ action: 'fill' })).toMatchObject({ reason: 'taken_over' });
});

test.each([['ask', 'fill'], ['autofill', 'login'], ['manual_only', 'login']])('极速模式 %s %s 仍需请求卡', async (policy, action) => {
  const h = setup('full', policy);
  const result = h.request({ action });
  await vi.waitFor(() => expect(h.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'vault.requested' })));
  const [card] = h.vault.listPendingRequests(context.sessionId);
  expect(card.accounts.map(a => a.id)).toEqual(policy === 'manual_only' ? [] : ['id']);
  h.vault.cancelAll('user_cancelled');
  expect(await result).toMatchObject({ status: 'cancelled' });
});

test('唯一可选自动填入账号免卡', async () => {
  const h = setup('full', 'autofill');
  expect(await h.request({ action: 'fill' })).toMatchObject({ autoApproved: true, ref: 'vault_ref_demo' });
  expect(h.emitEvent).not.toHaveBeenCalled();
});

test('代填要求浏览器和凭证库同时可用，严格拒绝明文和无效目标', async () => {
  const name = 'browser_fill_secret';
  const input = { ref: 'vault_ref_00000000-1111-2222-3333-444444444444', action: 'fill' };
  for (const h of [setup(), setup('offline', 'ask', true), setup('readOnly', 'ask', true)]) {
    expect(h.names).not.toContain(name);
    expect(await h.fill(input)).toMatchObject({ ok: false });
  }
  const h = setup('full', 'ask', true);
  expect(h.names).toContain(name);
  const call = vi.spyOn(h.vault, 'fillSecret').mockResolvedValue({ ok: true });
  for (const extra of [{ ref: 'vault_ref_demo' }, { username: 'x' }, { password: 'x' }, { usernameTarget: {} },
    { passwordTarget: { text: 'x', unknown: true } }, { documentId: ' d' }, { origin }, { action: 'submit' }])
    expect(await h.fill({ ...input, ...extra })).toMatchObject({ ok: false });
  expect(call).not.toHaveBeenCalled();
  await h.fill({ ...input, ref: ' ' + input.ref });
  expect(call).toHaveBeenCalledWith(input, expect.anything());
});

test.each(['side', 'team', 'subagent', 'readOnly', 'plan', 'orchestrated', 'offline'])('代填在 %s 下隐藏并拒绝硬调', async mode => {
  const h = setup(mode, 'ask', true);
  expect(h.names).not.toContain('browser_fill_secret');
  expect(await h.fill({ ref: 'vault_ref_00000000-1111-2222-3333-444444444444', action: 'fill' })).toMatchObject({ ok: false });
});

test('网页代填的钩子载荷不含明文与临时引用，PostToolUse 不携带工具结果', async () => {
  const trigger = vi.fn(async (_req: Record<string, unknown>) => ({}));
  const h = setup('full', 'ask', true, { trigger });
  const call = vi.spyOn(h.vault, 'fillSecret').mockResolvedValue({ ok: true, status: 'filled', pageId: 'tab' });
  const input = { ref: 'vault_ref_00000000-1111-2222-3333-444444444444', action: 'fill' };
  expect(await h.fill(input)).toMatchObject({ ok: true });
  expect(call).toHaveBeenCalledWith(input, expect.anything());
  // 模型夹带明文同样在预检拒绝，且不能经 PreToolUse 载荷泄进外部钩子。
  expect(await h.fill({ ...input, password: 'plain-text-secret' })).toMatchObject({ ok: false });
  const events = trigger.mock.calls.map(([req]) => req) as Array<{ event: string; payload: unknown }>;
  expect(events.map(e => e.event)).toEqual(['PreToolUse', 'PostToolUse', 'PreToolUse']);
  for (const event of events) {
    const text = JSON.stringify(event.payload);
    expect(text).not.toContain('vault_ref_');
    expect(text).not.toContain('plain-text-secret');
    expect(text).not.toContain('toolResult');
  }
  expect(JSON.parse(JSON.stringify(events[1]!.payload))).toEqual({
    toolName: 'browser_fill_secret', toolArgs: { action: 'fill' },
  });
});

test('本会话核销的秘密在同轮工具执行后原地追加进 knownSecrets，下一步工具回传被脱敏', async () => {
  const secretValue = 'session-secret-abc123';
  const sessionSecrets: string[] = [];
  const sse = (...frames: unknown[]) => new Response(
    frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const usage = { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(sse({
      candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { file: 'a.txt' } } }] }, finishReason: 'STOP' }],
      usageMetadata: usage,
    }))
    .mockResolvedValueOnce(sse({
      candidates: [{ content: { parts: [{ text: '继续处理' }] }, finishReason: 'STOP' }],
      usageMetadata: usage,
    }));
  const credentials = new InMemoryCredentialPort();
  await credentials.setKey('gem', 'gem-key');
  const storage = {
    getProviderConfig: () => ({ id: 'gem', name: 'Gemini', protocol: 'gemini', baseUrl: 'https://gem.example',
      defaultModelId: 'gemini-test', updatedAt: '', customHeaders: {}, modelOptions: {} }),
    getSession: () => ({ permissionMode: 'ask' }),
  } as unknown as StoragePort;
  const executeTool = vi.fn(async () => {
    sessionSecrets.push(secretValue);
    return { ok: true, content: `账号 ${secretValue}` };
  });
  const provider = createGenericMultiProtocolProvider({
    storage, credentials, authorizeNetwork: createTestNetworkAuthorizer(), fetch: fetchImpl,
    tools: {
      executeTool,
      getSchemas: () => [{
        name: 'read_file', description: '读取文件', supported: true,
        parameters: { type: 'object', $schema: 'https://example.test', additionalProperties: false,
          properties: { file: { type: 'string' }, additionalProperties: { type: 'boolean' } } },
      }],
    },
  });
  provider.setSessionSecretsProvider(id => id === 's' ? sessionSecrets : []);
  const chunks: ProviderStreamChunk[] = [];
  for await (const chunk of provider.streamTurn({
    providerId: 'gem', modelId: 'gemini-test', sessionId: 's', turnId: 't', callId: 'c', workspaceRoot: '',
    maxOutputTokens: 64, messages: [{ role: 'user', content: '请读取' }],
  }, new AbortController().signal)) chunks.push(chunk);
  expect(chunks.at(-1)?.type).toBe('finish');
  expect(executeTool).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const body = String(fetchImpl.mock.calls[1]?.[1]?.body);
  expect(body).toContain('[REDACTED]');
  expect(body).not.toContain(secretValue);
});

test('设置页关闭 browser 能力时同时隐藏并拒绝 browser_fill_secret', async () => {
  const session = { id: context.sessionId, kind: 'main', permissionMode: 'full', workMode: 'chat' };
  const storage = { getSession: () => session, getTurn: () => null };
  const fillSecret = vi.fn(async () => ({ ok: true }));
  const executor = createToolExecutor({
    service: { storage },
    browser: { available: true },
    gate: { getPathPolicy: () => undefined },
    vault: {
      isAvailable: () => true,
      listForOrigin: async () => ({ ok: true }),
      requestCredential: async () => ({ ok: true }),
      fillSecret,
    },
    omitTools: () => disabledToolNames({ browser: false }),
  } as unknown as Parameters<typeof createToolExecutor>[0]);
  const names = executor.getSchemas(context).map((s) => s.name);
  expect(names).toContain('vault_list');
  expect(names).toContain('vault_request_credential');
  expect(names).not.toContain('browser_fill_secret');
  const blocked = await executor.executeTool('browser_fill_secret', {
    ref: 'vault_ref_00000000-1111-2222-3333-444444444444', action: 'fill',
  }, context);
  expect(blocked).toMatchObject({ ok: false });
  expect(fillSecret).not.toHaveBeenCalled();
});

test('completeOnceDetailed 按 sessionId 或全局脱敏活跃凭证秘密且不误伤短自定义头值', async () => {
  const sessionSecret = '  SessVault!Pass#99  ';
  const otherSecret = '  OtherVault!Pass#88  ';
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
    new Response(JSON.stringify({
      choices: [{ message: { content: 'NO_ENTRY' }, finish_reason: 'stop' }],
    }), { headers: { 'content-type': 'application/json' } }),
  );
  const credentials = new InMemoryCredentialPort();
  await credentials.setKey('oa', 'oa-test-key');
  const storage = {
    getProviderConfig: () => ({
      id: 'oa', name: 'OpenAI', protocol: 'openai-compatible', baseUrl: 'https://oa.example/v1',
      defaultModelId: 'gpt-test', updatedAt: '', customHeaders: { 'x-tag': 'v1' }, modelOptions: {},
    }),
    getSession: () => ({ permissionMode: 'full' }),
  } as unknown as StoragePort;
  const provider = createGenericMultiProtocolProvider({
    storage, credentials, authorizeNetwork: createTestNetworkAuthorizer(), fetch: fetchImpl,
  });
  provider.setSessionSecretsProvider((id?: string) =>
    id === 'sess_a' ? [sessionSecret] : id === undefined ? [sessionSecret, otherSecret] : [],
  );

  await provider.completeOnceDetailed({
    providerId: 'oa', modelId: 'gpt-test', sessionId: 'sess_a', operation: 'memory_reflect',
    system: `系统提示含 v1 与 ${sessionSecret}`,
    prompt: `正文含 v1 与 ${sessionSecret.trim()}`,
    maxOutputTokens: 64, timeoutMs: 5000, signal: new AbortController().signal,
  });
  const scopedBody = String(fetchImpl.mock.calls[0]?.[1]?.body);
  expect(scopedBody).not.toContain(sessionSecret.trim());
  expect(scopedBody).toContain('v1');
  expect(scopedBody).toContain('[REDACTED]');

  await provider.completeOnceDetailed({
    providerId: 'oa', modelId: 'gpt-test', sessionId: null, operation: 'memory_dream',
    system: `全局梦境 v1 ${otherSecret}`,
    prompt: `汇总 ${sessionSecret.trim()} ${otherSecret.trim()}`,
    maxOutputTokens: 64, timeoutMs: 5000, signal: new AbortController().signal,
  });
  const globalBody = String(fetchImpl.mock.calls[1]?.[1]?.body);
  expect(globalBody).not.toContain(sessionSecret.trim());
  expect(globalBody).not.toContain(otherSecret.trim());
  expect(globalBody).toContain('v1');

  await provider.completeOnceDetailed({
    providerId: 'oa', modelId: 'gpt-test', sessionId: 'sess_empty', operation: 'polish',
    system: undefined as unknown as string,
    prompt: '没有 system 字段',
    maxOutputTokens: 32, timeoutMs: 5000, signal: new AbortController().signal,
  });
  const emptySysBody = JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body)) as { messages: Array<{ role: string; content?: string }> };
  expect(emptySysBody.messages[0]?.content).toBeUndefined();
});

test.each([
  {
    protocol: 'openai-compatible',
    payload: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
  },
  {
    protocol: 'openai-responses',
    payload: { status: 'completed', output_text: 'ok' },
  },
  {
    protocol: 'anthropic',
    payload: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
  },
  {
    protocol: 'gemini',
    payload: { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
  },
] as const)('$protocol 单次请求脱敏正文与图片文本段并保留无系统字段语义', async ({ protocol, payload }) => {
  const secret = '  FourProtocol!Pass#42  ';
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(payload));
  const credentials = new InMemoryCredentialPort();
  await credentials.setKey('p', 'test-key');
  const storage = {
    getProviderConfig: () => ({
      id: 'p', name: protocol, protocol, baseUrl: 'https://api.example.test/v1',
      defaultModelId: 'model-test', updatedAt: '', customHeaders: { 'x-tag': 'v1' }, modelOptions: {},
    }),
    getSession: () => ({ permissionMode: 'full' }),
  } as unknown as StoragePort;
  const provider = createGenericMultiProtocolProvider({
    storage, credentials, authorizeNetwork: createTestNetworkAuthorizer(), fetch: fetchImpl,
  });
  provider.setSessionSecretsProvider(() => [secret]);

  const result = await provider.completeOnceDetailed({
    providerId: 'p', modelId: 'model-test', sessionId: 'sess_a', operation: 'memory_reflect',
    system: `系统 v1 ${secret}`, prompt: `正文 v1 ${secret.trim()}`,
    images: [{ mimeType: 'image/png', dataBase64: 'YQ==' }],
    maxOutputTokens: 32, timeoutMs: 5000, signal: new AbortController().signal,
  });
  expect(result.text).toBe('ok');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const firstBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
  const firstText = JSON.stringify(firstBody);
  expect(firstText).not.toContain(secret);
  expect(firstText).not.toContain(secret.trim());
  expect(firstText).toContain('[REDACTED]');
  expect(firstText).toContain('v1');
  expect(firstText).toContain('YQ==');

  await provider.completeOnceDetailed({
    providerId: 'p', modelId: 'model-test', sessionId: 'sess_a', operation: 'polish',
    system: undefined as unknown as string, prompt: '无系统字段',
    maxOutputTokens: 32, timeoutMs: 5000, signal: new AbortController().signal,
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const secondBody = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)) as Record<string, unknown>;
  if (protocol === 'openai-compatible') {
    const systemMessage = (secondBody.messages as Array<Record<string, unknown>>)[0];
    expect(systemMessage).not.toHaveProperty('content');
  } else if (protocol === 'openai-responses') {
    expect(secondBody).not.toHaveProperty('instructions');
  } else if (protocol === 'anthropic') {
    expect(secondBody).not.toHaveProperty('system');
  } else {
    expect(secondBody).not.toHaveProperty('systemInstruction');
  }
});

test('窗口列表脱敏、桌面只填不提交且钩子仅见句柄', async () => {
  const trigger = vi.fn(async (_req: Record<string, unknown>) => ({}));
  const h = setup('full', 'ask', false, { trigger });
  const hwnd = '0xab';
  expect(await h.list({ hwnd })).toMatchObject({ origin: 'app://editor', accounts: [] });
  expect(await h.list({ hwnd, pageId: 'tab' })).toMatchObject({ ok: false });
  const autofillDesk = setup('full', 'autofill', false, undefined, 'app://editor');
  expect(await autofillDesk.request({ hwnd, action: 'fill' })).toMatchObject({ ok: true });
  expect(await autofillDesk.request({ hwnd, action: 'login' })).toMatchObject({ ok: false });
  expect(await h.request({ hwnd, action: 'login' })).toMatchObject({ ok: false });
  expect(await h.request({ origin: 'app://editor', action: 'fill' })).toMatchObject({ ok: false });
  const send = (args: object) => h.executor.executeTool('desktop_fill_secret', args, context);
  const call = vi.spyOn(h.vault, 'fillDesktopSecret').mockResolvedValue({ ok: true });
  const base = { hwnd, ref: 'vault_ref_00000000-1111-2222-3333-444444444444' };
  trigger.mockClear();
  for (const extra of [{}, { passwordNodeId: 'p', usernameNodeId: 'p' }, { passwordNodeId: 'p', action: 'login' },
    { passwordNodeId: 'p', submitNodeId: 's' }, { passwordNodeId: 'p', password: 'plain-secret' }])
    expect(await send({ ...base, ...extra })).toMatchObject({ ok: false });
  expect(call).not.toHaveBeenCalled();
  expect(await send({ ...base, passwordNodeId: 'p' })).toMatchObject({ ok: true });
  expect(call).toHaveBeenCalledOnce();
  const hooks = JSON.stringify(trigger.mock.calls);
  expect(hooks).toContain(hwnd);
  expect(hooks).not.toContain(base.ref);
  expect(hooks).not.toContain('plain-secret');
});
