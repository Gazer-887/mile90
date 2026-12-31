import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vitest';
import type { CompleteOnceRequest, ProviderTurnRequest } from '../../src/core/ports.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ToolSchemaDefinition } from '../../src/core/tools/schemas.js';
import {
  createChunkedSseResponse,
  createTestNetworkAuthorizer,
  InMemoryCredentialPort,
  type SseFrameSpec,
} from '../provider/sse-fixtures.js';
import { createIsolatedTestContext } from './test-helpers.js';

const protocols = ['anthropic', 'openai-compatible', 'openai-responses'] as const;
type Protocol = (typeof protocols)[number];
type Messages = ProviderTurnRequest['messages'];
const modelId = 'model-cache';
const outputText = '本轮答复';
const protocolResponses: Record<Protocol, { stream: SseFrameSpec[]; once: unknown }> = {
  anthropic: {
    stream: [
      { data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: outputText } } },
      { data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
      { data: { type: 'message_stop' } },
    ],
    once: { content: [{ type: 'text', text: outputText }], stop_reason: 'end_turn' },
  },
  'openai-compatible': {
    stream: [
      { data: { choices: [{ delta: { content: outputText }, finish_reason: 'stop' }] } },
      { data: '[DONE]' },
    ],
    once: { choices: [{ message: { content: outputText }, finish_reason: 'stop' }] },
  },
  'openai-responses': {
    stream: [
      { data: { type: 'response.output_text.delta', delta: outputText } },
      { data: { type: 'response.completed', response: { status: 'completed' } } },
    ],
    once: { output_text: outputText, status: 'completed' },
  },
};

function makeFixture(protocol: Protocol) {
  const ctx = createIsolatedTestContext('jsll-prefix-cache-');
  let storage: SqliteStorage | undefined;
  const close = () => {
    storage?.close();
    ctx.cleanup();
  };
  const authLogs: Parameters<typeof createTestNetworkAuthorizer>[1] = [];
  const requests: string[] = [];
  const toolDefinitions: readonly ToolSchemaDefinition[] = Object.freeze(
    (['read_file', 'list_dir'] as const).map((name) => ({
      name,
      description: `${name} 工具`,
      parameters: { type: 'object', properties: {} },
      supported: true,
    })),
  );
  let definitions = toolDefinitions;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    storage.saveProviderConfig({
      id: 'p', name: '缓存测试', protocol, baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: modelId,
    });
    const session = storage.createSession({ title: '缓存测试', workspaceRoot: ctx.workspaceDir });
    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials: new InMemoryCredentialPort(),
      authorizeNetwork: createTestNetworkAuthorizer('approve', authLogs),
      tools: {
        getSchemas: () => definitions,
        executeTool: async () => {
          throw new Error('此回归只需要暴露工具定义');
        },
      },
      fetch: async (_url, init) => {
        const raw = init?.body;
        assert.ok(typeof raw === 'string');
        requests.push(raw);
        return JSON.parse(raw).stream === true
          ? createChunkedSseResponse(protocolResponses[protocol].stream)
          : Response.json(protocolResponses[protocol].once);
      },
    });
    const run = async (messages: Messages, turnTailStart: number, requestedModel = modelId) => {
      const index = requests.length;
      let text = '';
      for await (const chunk of provider.streamTurn({
        sessionId: session.id,
        turnId: `turn-${index}`,
        callId: `call-${index}`,
        providerId: 'p',
        modelId: requestedModel,
        messages,
        turnTailStart,
        workspaceRoot: ctx.workspaceDir,
      }, new AbortController().signal)) {
        if (chunk.type === 'text-delta') text += chunk.delta;
      }
      assert.equal(text, outputText);
      assert.equal(requests.length, index + 1);
      return requests[index]!;
    };
    return {
      authLogs, close, provider, requests, run, sessionId: session.id,
      reverseDefinitions: () => { definitions = Object.freeze([...toolDefinitions].reverse()); },
    };
  } catch (error) {
    close();
    throw error;
  }
}

const staticSystem: Messages = [
  { role: 'system', content: '固定系统指令。' },
  { role: 'system', content: '项目规则\n含空白与中文。' },
];
const stableHistory: Messages = [
  { role: 'user', content: '历史输入' },
  { role: 'assistant', content: '历史答复' },
];
const makeTail = (index: number): Messages => [
  { role: 'system', content: `本轮动态规则 ${index}` },
  { role: 'user', content: `本轮动态记忆 ${index}` },
  { role: 'user', content: `本轮输入 ${index}` },
];

interface RequestBody {
  model: string;
  messages: Messages;
  input: Messages;
  instructions?: string;
  system?: unknown;
  tools: Array<{ name?: string; function?: { name: string }; cache_control?: unknown }>;
  prompt_cache_key?: string;
}

function countCacheControls(body: string): number {
  return body.match(/"cache_control":/g)?.length ?? 0;
}

for (const protocol of protocols) {
  test(`${protocol}：连续两轮动态尾部变化时，稳定前缀逐字节一致`, async () => {
    const fixture = makeFixture(protocol);
    try {
      const firstTurn = await fixture.run([...staticSystem, ...makeTail(0)], staticSystem.length);
      const firstTurnBody = JSON.parse(firstTurn) as RequestBody;
      const systemText = staticSystem.map((message) => message.content).join('\n\n');
      const cacheControl = { type: 'ephemeral' };
      if (protocol === 'anthropic') {
        assert.deepEqual(firstTurnBody.system, [{ type: 'text', text: systemText, cache_control: cacheControl }]);
        assert.deepEqual(firstTurnBody.messages, [{ role: 'user', content: '本轮动态规则 0\n\n本轮动态记忆 0\n\n本轮输入 0' }]);
        assert.equal(countCacheControls(firstTurn), 2);
      } else if (protocol === 'openai-responses') {
        assert.equal(firstTurnBody.instructions, systemText);
        assert.deepEqual(firstTurnBody.input, makeTail(0));
      }

      const stable = [...staticSystem, ...stableHistory];
      const first = await fixture.run([...stable, ...makeTail(1)], stable.length, 'default');
      fixture.reverseDefinitions();
      const second = await fixture.run([...stable, ...makeTail(2)], stable.length);
      const firstBody = JSON.parse(first) as RequestBody;
      const secondBody = JSON.parse(second) as RequestBody;
      assert.equal(firstBody.model, modelId);
      assert.equal(secondBody.model, modelId);
      assert.deepEqual(firstBody.tools.map((tool) => tool.function?.name ?? tool.name), ['list_dir', 'read_file']);
      assert.match(first, /本轮动态规则 1/);
      assert.match(second, /本轮动态规则 2/);
      assert.match(first, /本轮输入 1/);
      assert.match(second, /本轮输入 2/);

      const messageField = protocol === 'openai-responses' ? 'input' : 'messages';
      const stableMessageCount = protocol === 'openai-compatible' ? stable.length : stableHistory.length;
      const wireMessages = firstBody[messageField];
      assert.ok(wireMessages.length > stableMessageCount);
      if (protocol === 'anthropic') {
        assert.deepEqual(firstBody.system, firstTurnBody.system);
        assert.deepEqual(firstBody.tools.slice(0, -1).map((tool) => tool.cache_control), [undefined]);
        assert.deepEqual(firstBody.tools.at(-1)?.cache_control, cacheControl);
        assert.deepEqual(wireMessages[1], {
          role: 'assistant',
          content: [{ type: 'text', text: '历史答复', cache_control: cacheControl }],
        });
        assert.equal(countCacheControls(first), 3);
        assert.equal(countCacheControls(second), 3);
      } else {
        const digest = createHash('sha256').update(`${fixture.sessionId}:${modelId}`).digest('hex').slice(0, 24);
        assert.equal(firstBody.prompt_cache_key, `jsll:${digest}`);
        assert.equal(secondBody.prompt_cache_key, firstBody.prompt_cache_key);
      }

      const historyJson = JSON.stringify(wireMessages.slice(0, stableMessageCount)).slice(0, -1);
      const historyPrefix = `,"${messageField}":${historyJson},`;
      const offset = first.indexOf(historyPrefix);
      assert.ok(offset > 0, 'HTTP 请求包含静态字段、已排序工具及完整历史前缀');
      const expectedBytes = Buffer.from(first.slice(0, offset + historyPrefix.length));
      assert.deepEqual(Buffer.from(second).subarray(0, expectedBytes.length), expectedBytes);
    } finally {
      fixture.close();
    }
  });

  test(`${protocol}：全部单次辅助调用经过相应用途授权且没有缓存字段`, async () => {
    const fixture = makeFixture(protocol);
    try {
      const operations: Array<CompleteOnceRequest['operation']> = [
        undefined, 'judge', 'polish', 'verify', 'memory_reflect', 'memory_dream', 'memory_handoff', 'compact_summary',
      ];
      for (const operation of operations) {
        const result = await fixture.provider.completeOnceDetailed({
          providerId: 'p',
          modelId,
          system: '辅助系统指令',
          prompt: '辅助输入',
          maxOutputTokens: 16,
          timeoutMs: 1000,
          signal: new AbortController().signal,
          operation,
          sessionId: fixture.sessionId,
        });
        assert.equal(result.text, outputText);
        assert.equal(fixture.authLogs.at(-1)?.operation, operation ?? 'judge');
        assert.doesNotMatch(fixture.requests.at(-1)!, /"(?:cache_control|prompt_cache_key)":/);
      }
      assert.equal(fixture.requests.length, operations.length);
      assert.equal(fixture.authLogs.length, operations.length);
      assert.match(fixture.authLogs.at(-1)!.summary, /压缩模型/);
      assert.match(fixture.authLogs.at(-1)!.consequence, /上下文.*摘要/);
    } finally {
      fixture.close();
    }
  });
}
