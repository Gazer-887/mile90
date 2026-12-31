import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ProviderProtocol } from '../../src/shared/contracts.js';
import type { ModelOptionConfig } from '../../src/shared/model-config/types.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';
import {
  InMemoryCredentialPort,
  createTestNetworkAuthorizer,
} from './sse-fixtures.js';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function sseResponse(raw: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(raw));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
  );
}

const CHAT_SSE =
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n' +
  'data: [DONE]\n\n';

const RESPONSES_SSE =
  'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n';

const ANTHROPIC_SSE = [
  `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
  `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`,
  `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}\n\n`,
  `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
].join('');

async function setup(params: {
  protocol: ProviderProtocol;
  baseUrl: string;
  modelId: string;
  modelOptions?: Record<string, ModelOptionConfig>;
}) {
  const ctx = createIsolatedTestContext('jsll-inject-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
  const credentials = new InMemoryCredentialPort();
  await credentials.setKey('p', 'sk-injection-test-key');
  storage.saveProviderConfig({
    id: 'p',
    name: 'P',
    protocol: params.protocol,
    baseUrl: params.baseUrl,
    defaultModelId: params.modelId,
    models: [params.modelId],
    ...(params.modelOptions ? { modelOptions: params.modelOptions } : {}),
  });
  const session = storage.createSession({
    title: '注入测试',
    workspaceRoot: ctx.workspaceDir,
  });

  const captured: CapturedRequest[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    captured.push({
      url,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    if (url.includes('/responses')) {
      return sseResponse(RESPONSES_SSE);
    }
    if (url.includes('/messages')) {
      return sseResponse(ANTHROPIC_SSE);
    }
    return sseResponse(CHAT_SSE);
  };

  const provider = createGenericMultiProtocolProvider({
    storage,
    credentials,
    authorizeNetwork: createTestNetworkAuthorizer('approve'),
    fetch: fetchImpl,
  });

  const run = async (extra: {
    reasoningEffort?: string | null;
    maxOutputTokens?: number | null;
  } = {}): Promise<CapturedRequest> => {
    for await (const _chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 't',
        callId: 'c',
        providerId: 'p',
        modelId: params.modelId,
        messages: [{ role: 'user', content: 'x' }],
        workspaceRoot: ctx.workspaceDir,
        ...extra,
      },
      new AbortController().signal,
    )) {
      // 消费完整流
    }
    return captured.at(-1)!;
  };

  const cleanup = () => {
    storage.close();
    ctx.cleanup();
  };

  return { run, captured, cleanup };
}

test('回归：未知模型选择档位 → 仅临时 reasoning_effort，无映射字段', async () => {
  const { run, cleanup } = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'made-up-model-xyz',
  });
  try {
    const req = await run({ reasoningEffort: 'high' });
    assert.equal(req.body.reasoning_effort, 'high');
    assert.equal(req.body.thinking, undefined);
    assert.equal(req.body.enable_thinking, undefined);
    assert.equal(req.body.reasoning, undefined);
  } finally {
    cleanup();
  }
});

test('回归：未知模型未选择档位 → 请求体无任何推理字段', async () => {
  const { run, cleanup } = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'made-up-model-xyz',
  });
  try {
    const req = await run();
    assert.equal(req.body.reasoning_effort, undefined);
    assert.equal(req.body.thinking, undefined);
    assert.equal(req.body.reasoning, undefined);
  } finally {
    cleanup();
  }
});

test('已知 Chat 模型选择档位 → 真实映射注入且不叠加临时字段', async () => {
  const { run, cleanup } = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    modelId: 'deepseek-flash',
  });
  try {
    const req = await run({ reasoningEffort: 'high' });
    // DeepSeek chat 真实规则：thinking + reasoning_effort（已验证参考数据）。
    assert.deepEqual(req.body.thinking, { type: 'enabled' });
    assert.equal(req.body.reasoning_effort, 'high');
    assert.equal(req.body.enable_thinking, undefined);

    // 未选择档位 → 不注入（能力上限不自动当默认值）
    const noSelection = await run();
    assert.equal(noSelection.body.thinking, undefined);
    assert.equal(noSelection.body.reasoning_effort, undefined);
  } finally {
    cleanup();
  }
});

test('手动覆盖映射生效；显式 null 清空后回退临时字段', async () => {
  const { run, cleanup } = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    modelId: 'deepseek-flash',
    modelOptions: {
      'deepseek-flash': {
        smart: true,
        overrides: { reasoningMap: '{"custom_effort":reasoningLevel}' },
      },
    },
  });
  try {
    const req = await run({ reasoningEffort: 'high' });
    assert.equal(req.body.custom_effort, 'high');
    assert.equal(req.body.reasoning_effort, undefined);
    assert.equal(req.body.thinking, undefined);
  } finally {
    cleanup();
  }

  const cleared = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    modelId: 'deepseek-flash',
    modelOptions: {
      'deepseek-flash': { smart: true, overrides: { reasoningMap: null } },
    },
  });
  try {
    const req = await cleared.run({ reasoningEffort: 'high' });
    assert.equal(req.body.reasoning_effort, 'high');
    assert.equal(req.body.custom_effort, undefined);
    assert.equal(req.body.thinking, undefined);
  } finally {
    cleared.cleanup();
  }
});

test('输出上限映射注入 max_completion_tokens', async () => {
  const { run, cleanup } = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'local-model',
    modelOptions: {
      'local-model': {
        smart: true,
        overrides: { maxOutputTokensMap: '{"max_completion_tokens":maxOutputTokens}' },
      },
    },
  });
  try {
    const req = await run({ maxOutputTokens: 256 });
    assert.equal(req.body.max_completion_tokens, 256);
    const noSelection = await run();
    assert.equal(noSelection.body.max_completion_tokens, undefined);
  } finally {
    cleanup();
  }
});

test('非法映射 → PROVIDER_ERROR 明确报错，不静默发请求', async () => {
  const { run, captured, cleanup } = await setup({
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'local-model',
    modelOptions: {
      'local-model': { smart: true, overrides: { reasoningMap: 'bad cel' } },
    },
  });
  try {
    await assert.rejects(
      run({ reasoningEffort: 'high' }),
      (err) => isCoreError(err) && err.code === 'PROVIDER_ERROR' && /映射无效/.test(err.message),
    );
    assert.equal(captured.length, 0);
  } finally {
    cleanup();
  }
});

test('Anthropic 已知模型选择档位 → thinking adaptive + output_config', async () => {
  const { run, cleanup } = await setup({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-fable-5-1',
  });
  try {
    const req = await run({ reasoningEffort: 'high' });
    assert.deepEqual(req.body.thinking, { type: 'adaptive' });
    assert.deepEqual(req.body.output_config, { effort: 'high' });
    assert.equal(req.body.max_tokens, 8192);
  } finally {
    cleanup();
  }
});

test('Responses 已知模型选择档位 → reasoning.effort 经映射注入', async () => {
  const { run, cleanup } = await setup({
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-6-astra',
  });
  try {
    const req = await run({ reasoningEffort: 'max' });
    assert.deepEqual(req.body.reasoning, { effort: 'max' });
    const noSelection = await run();
    assert.equal(noSelection.body.reasoning, undefined);
  } finally {
    cleanup();
  }
});

test('Anthropic/Responses 输出上限映射注入', async () => {
  const anthropic = await setup({
    protocol: 'anthropic',
    baseUrl: 'https://api.example.com',
    modelId: 'local-model',
    modelOptions: {
      'local-model': {
        smart: true,
        overrides: { maxOutputTokensMap: '{"max_tokens":maxOutputTokens}' },
      },
    },
  });
  try {
    const req = await anthropic.run({ maxOutputTokens: 4096 });
    assert.equal(req.body.max_tokens, 4096);
    const noSelection = await anthropic.run();
    assert.equal(noSelection.body.max_tokens, 8192);
  } finally {
    anthropic.cleanup();
  }

  const responses = await setup({
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'local-model',
    modelOptions: {
      'local-model': {
        smart: true,
        overrides: { maxOutputTokensMap: '{"max_output_tokens":maxOutputTokens}' },
      },
    },
  });
  try {
    const req = await responses.run({ maxOutputTokens: 512 });
    assert.equal(req.body.max_output_tokens, 512);
  } finally {
    responses.cleanup();
  }
});

test('多步工具循环：补丁每步合入一次，不重复叠加', async () => {
  const ctx = createIsolatedTestContext('jsll-inject-multistep-');
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
  });
  try {
    const credentials = new InMemoryCredentialPort();
    await credentials.setKey('p', 'sk-multistep-key');
    storage.saveProviderConfig({
      id: 'p',
      name: 'P',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      defaultModelId: 'local-model',
      modelOptions: {
        'local-model': {
          smart: true,
          overrides: { reasoningMap: '{"custom_effort":reasoningLevel}' },
        },
      },
    });
    const session = storage.createSession({
      title: '多步',
      workspaceRoot: ctx.workspaceDir,
    });

    const captured: Array<Record<string, unknown>> = [];
    let postCount = 0;
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      captured.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      postCount += 1;
      if (postCount === 1) {
        return sseResponse(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
            'data: [DONE]\n\n',
        );
      }
      return sseResponse(CHAT_SSE);
    };

    const provider = createGenericMultiProtocolProvider({
      storage,
      credentials,
      authorizeNetwork: createTestNetworkAuthorizer('approve'),
      tools: async () => ({ ok: true, content: 'file content' }),
      fetch: fetchImpl,
    });

    for await (const _chunk of provider.streamTurn(
      {
        sessionId: session.id,
        turnId: 't',
        callId: 'c',
        providerId: 'p',
        modelId: 'local-model',
        messages: [{ role: 'user', content: '读文件' }],
        workspaceRoot: ctx.workspaceDir,
        reasoningEffort: 'high',
      },
      new AbortController().signal,
    )) {
      // 消费完整流
    }

    assert.equal(captured.length, 2);
    // 每步 body 均含补丁字段，且值为标量（非重复叠加成数组/对象）
    for (const body of captured) {
      assert.equal(body.custom_effort, 'high');
    }
    // 第二步含工具回灌
    const secondMessages = captured[1]!.messages as Array<{ role: string }>;
    assert.ok(secondMessages.some((m) => m.role === 'tool'));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});