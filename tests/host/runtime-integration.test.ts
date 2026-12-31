import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { runCli } from '../../src/cli/index.js';
import type { CompleteOnceRequest } from '../../src/core/ports.js';
import { pruneToolOutputs, PRUNED_TOOL_OUTPUT } from '../../src/core/session/context-and-compact.js';
import type { SessionRuntimeState } from '../../src/core/session/session-state.js';
import {
  createTestHostRuntime,
  HostAppRuntime,
} from '../../src/host/app-runtime.js';
import { formatBoundedToolEventContent } from '../../src/host/runtime/provider-runtime-wiring.js';
import { startBackgroundCompaction } from '../../src/core/session/background-compaction.js';
import { DEFAULT_AUTO_COMPACT, networkGrantKey } from '../../src/shared/desktop.js';

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-host-int-'));
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  const vaultDir = path.join(root, 'fake-vault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
  fs.writeFileSync(
    path.join(vaultDir, 'api_database.env'),
    'FAKE_VAULT_SECRET=do_not_read\n',
    'utf8',
  );
  return {
    root,
    dataDir,
    workspaceDir,
    vaultDir,
    cleanup: () => {
      try {
        fs.rmSync(root, {
          recursive: true,
          force: true,
          maxRetries: 20,
          retryDelay: 100,
        });
      } catch {
        // Windows 偶发短暂目录句柄释放延迟，测试数据已位于 os.tmpdir()
      }
    },
  };
}

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (t: string) => Buffer.from(`enc:${t}`, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
  };
}

function makeSseResponse(events: Array<Record<string, unknown>>): Response {
  const body =
    events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('') +
    'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('桌面 testMode + JIUSHILILU_TEST_ENV_CREDENTIAL=1 时只读回退环境变量 Key；未开开关行为不变且不落盘', async () => {
  const envCtx = createTempEnv();
  try {
    const fakeEnvKey = ['sk', 'testenv', 'accept', '246810'].join('-');
    let networkPrompts = 0;

    const runtime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      env: {
        ...process.env,
        JIUSHILILU_TEST_ENV_CREDENTIAL: '1',
        DEEPSEEK_API_KEY: fakeEnvKey,
      },
      networkApprover: async () => {
        networkPrompts += 1;
        return { approved: false, reason: '测试拒绝联网' };
      },
    });

    // 1. safeStorage 无凭证文件，但 env 回退使 hasKey 为 true（Composer 不因缺 Key 禁用模型）
    assert.equal(
      (await runtime.service.hasProviderKey('deepseek')).hasKey,
      true,
    );
    const configs = await runtime.service.listProviderConfigs();
    assert.equal(
      configs.find((c) => c.id === 'deepseek')?.hasApiKey,
      true,
    );

    // 2. 凭证目录内绝不落盘任何 key 文件
    const credFiles = fs.existsSync(runtime.layout.credentialsDir)
      ? fs.readdirSync(runtime.layout.credentialsDir)
      : [];
    assert.deepEqual(credFiles, []);

    // 3. testProviderConnection 不再报“尚未配置 Key”，而是进入真实联网确认（此处明确拒绝）
    //    默认自动允许下不会弹框，本用例显式关闭以验证确认/拒绝路径。
    runtime.updateSettings({ networkAutoApprove: false });
    const conn = await runtime.testProviderConnection({ providerId: 'deepseek' });
    assert.equal(conn.status, 'denied');
    assert.equal(networkPrompts, 1);
    assert.equal(conn.message.includes(fakeEnvKey), false);

    // 4. deleteProviderKey 仅处理 safeStorage，env 回退只读不受影响（测试环境）
    const afterDelete = await runtime.service.deleteProviderKey('deepseek');
    assert.equal(afterDelete.hasKey, true);
    assert.deepEqual(
      fs.existsSync(runtime.layout.credentialsDir)
        ? fs.readdirSync(runtime.layout.credentialsDir)
        : [],
      [],
    );

    runtime.dispose();

    // 5. 未设置 JIUSHILILU_TEST_ENV_CREDENTIAL=1 时行为完全不变（仍按缺 Key 处理）
    const runtimeNoFlag = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      env: {
        ...process.env,
        DEEPSEEK_API_KEY: fakeEnvKey,
      },
    });
    assert.equal(
      (await runtimeNoFlag.service.hasProviderKey('deepseek')).hasKey,
      false,
    );
    const noFlagConn = await runtimeNoFlag.testProviderConnection({
      providerId: 'deepseek',
    });
    assert.equal(noFlagConn.status, 'failed');
    assert.ok(noFlagConn.message.includes('尚未配置'));
    runtimeNoFlag.dispose();
  } finally {
    envCtx.cleanup();
  }
});

test('HostAppRuntime 默认预置 DeepSeek 公开配置（无密钥）、受控模型缓存同步与重启恢复', async () => {
  const envCtx = createTempEnv();
  try {
    let fetchCalls = 0;
    const mockFetch: typeof globalThis.fetch = async (input) => {
      fetchCalls += 1;
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'deepseek-flash',
                object: 'model',
                owned_by: 'deepseek',
                name: 'DeepSeek Flash',
                context_window: 1048576,
                max_output_tokens: 393216,
                effort: {
                  supported_levels: ['low', 'high', 'max'],
                  default_level: 'high',
                },
                api_capabilities: { reasoning: true, tool_calling: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    let approveNetwork = false;
    const runtime1 = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: mockFetch,
      networkApprover: async () => ({
        approved: approveNetwork,
        reason: approveNetwork ? undefined : '用户拒绝对外联网',
      }),
    });

    // 1. 全新库预置了 deepseek 公开配置且不含 API Key
    const configs = await runtime1.service.listProviderConfigs();
    const dsCfg = configs.find((c) => c.id === 'deepseek');
    assert.ok(dsCfg);
    assert.equal(dsCfg.baseUrl, 'https://api.deepseek.com/anthropic');
    assert.equal(dsCfg.hasApiKey, false);

    // 2. 启动时 listModelMetadata 绝不私自联网，未同步时返回 []
    assert.deepEqual(await runtime1.listModelMetadata('deepseek'), []);
    assert.equal(fetchCalls, 0);

    // 3. 保存测试 Key 后，若网络审批拒绝，不触发 fetch 且返回 denied
    //    （默认自动允许下不会询问，此处显式关闭以验证拒绝路径）
    runtime1.updateSettings({ networkAutoApprove: false });
    await runtime1.service.setProviderKey({
      providerId: 'deepseek',
      apiKey: ['sk', 'mock', 'host', '123456'].join('-'),
    });
    const deniedRes = await runtime1.testProviderConnection({
      providerId: 'deepseek',
    });
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.status, 'denied');
    assert.equal(fetchCalls, 0);

    // 4. 批准联网后，testProviderConnection 同步真实元数据并持久化 model-cache.json
    approveNetwork = true;
    const okRes = await runtime1.testProviderConnection({
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'connected');
    assert.equal(fetchCalls, 1);
    assert.equal(okRes.models?.length, 1);
    assert.equal(okRes.models?.[0]?.contextWindowTokens, 1048576);
    assert.deepEqual(okRes.models?.[0]?.reasoningEfforts, ['low', 'high', 'max']);

    const cached = await runtime1.listModelMetadata('deepseek');
    assert.equal(cached.length, 1);
    assert.equal(fetchCalls, 1);

    const cacheFile = path.join(runtime1.layout.storageDir, 'model-cache.json');
    assert.ok(fs.existsSync(cacheFile));
    runtime1.dispose();

    // 5. 重启后从 model-cache.json 加载缓存，listModelMetadata 不触发联网；删 Key 后返回 []
    const runtime2 = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: mockFetch,
    });
    const reloadedModels = await runtime2.listModelMetadata('deepseek');
    assert.equal(reloadedModels.length, 1);
    assert.equal(reloadedModels[0]?.modelId, 'deepseek-flash');
    assert.equal(fetchCalls, 1);

    await runtime2.service.deleteProviderKey('deepseek');
    assert.deepEqual(await runtime2.listModelMetadata('deepseek'), []);
    runtime2.dispose();
  } finally {
    envCtx.cleanup();
  }
});

test('HostAppRuntime 整合通用多协议适配器 + ToolExecutor + ExecutionGate + WorkbenchFsPort + Vault 分层保护', async () => {
  const envCtx = createTempEnv();
  let activeRuntime: HostAppRuntime | undefined;
  try {
    let chatCallCount = 0;
    let capturedReasoningEffort: unknown = undefined;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'deepseek-flash',
                object: 'model',
                owned_by: 'deepseek',
                context_window: 1048576,
                max_output_tokens: 393216,
                effort: {
                  supported_levels: ['low', 'high', 'max'],
                  default_level: 'high',
                },
                api_capabilities: { reasoning: true, tool_calling: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/chat/completions')) {
        chatCallCount += 1;
        const bodyObj = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedReasoningEffort = bodyObj.reasoning_effort;

        if (chatCallCount === 1) {
          return makeSseResponse([
            {
              id: 'c1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'deepseek-flash',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc_write_1',
                        type: 'function',
                        function: {
                          name: 'write_file',
                          arguments: JSON.stringify({
                            path: 'note.txt',
                            content: 'hello from integrated host\n',
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: 'c1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'deepseek-flash',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 15,
                total_tokens: 115,
                prompt_cache_hit_tokens: 40,
              },
            },
          ]);
        }

        return makeSseResponse([
          {
            id: 'c2',
            object: 'chat.completion.chunk',
            created: 1700000001,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: '已写入 note.txt。' },
                finish_reason: null,
              },
            ],
          },
          {
            id: 'c2',
            object: 'chat.completion.chunk',
            created: 1700000001,
            model: 'deepseek-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 140,
              completion_tokens: 10,
              total_tokens: 150,
              prompt_cache_hit_tokens: 100,
            },
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const approvalActions: string[] = [];
    const runtime = activeRuntime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: mockFetch,
      approvalPort: {
        async requestApproval(req) {
          approvalActions.push(`${req.action.toolName}:${req.action.actionType}`);
          if (req.pathTier === 'L1') assert.equal(req.allowPermanentGrant, false);
          return {
            approvalId: req.id,
            sessionId: req.sessionId,
            actionDigest: req.action.actionDigest,
            decision: req.pathTier === 'L1' ? 'denied' : 'approved',
            decidedByProcessId: 'test_approver',
            reason: '测试显式批准',
            decidedAt: new Date().toISOString(),
          };
        },
      },
    });

    // 本用例验证工具闭环：显式把 DeepSeek 配成 OpenAI 兼容面，配合下方 chat 格式 mock。
    runtime.storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com',
      defaultModelId: 'deepseek-flash',
      authMode: 'bearer',
      presetId: 'deepseek',
      faces: [
        {
          protocol: 'openai-compatible',
          baseUrl: 'https://api.deepseek.com',
          modelsUrl: 'https://api.deepseek.com/models',
          authMode: 'bearer',
        },
      ],
    });
    await runtime.service.setProviderKey({
      providerId: 'deepseek',
      apiKey: ['sk', 'mock', 'tool', '999999'].join('-'),
    });

    const session = runtime.service.createSession({
      title: '整合工具闭环',
      workspaceRoot: envCtx.workspaceDir,
      permissionMode: 'ask',
    });

    // 1. 发送带 reasoningEffort='low' 的消息（自动触发授权同步 /models + chat + write_file 工具）
    //    默认自动允许下网络不再走审批，本用例显式关闭以验证授权闭环含 network。
    runtime.updateSettings({ networkAutoApprove: false });
    const result = await runtime.service.send({
      sessionId: session.id,
      text: '请写入 note.txt',
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
      reasoningEffort: 'low',
    });

    assert.equal(result.turn.status, 'completed');
    assert.equal(capturedReasoningEffort, 'low');
    assert.ok(result.assistantMessage?.content.includes('已写入 note.txt'));
    assert.ok(approvalActions.includes('network:network'));
    assert.ok(approvalActions.includes('write_file:write'));

    // 2. 验证真实磁盘写入、tool 消息持久化（经 recordToolMessage）及 WorkbenchFsPort 读取
    const diskContent = fs.readFileSync(
      path.join(envCtx.workspaceDir, 'note.txt'),
      'utf8',
    );
    assert.equal(diskContent, 'hello from integrated host\n');

    const detail = runtime.service.getSessionDetail(session.id)!;
    assert.ok(detail.messages.some((m) => m.role === 'tool' && m.status === 'completed'));
    assert.equal(detail.fileChanges.length, 1);
    assert.ok(
      detail.fileChanges[0]?.path.toLowerCase().endsWith(`${path.sep}note.txt`) ||
        detail.fileChanges[0]?.path === 'note.txt',
    );

    const wbContent = await runtime.service.getWorkbenchPort().readFile({
      sessionId: session.id,
      path: 'note.txt',
    });
    assert.equal(wbContent.content, 'hello from integrated host\n');

    // 3. Vault 文件通过工具必须发出 L1 审批，工作台文件入口直接拒绝。
    const vaultFile = path.join(envCtx.vaultDir, 'api_database.env');
    const vaultTurn = runtime.storage.createTurn({
      id: 'vault-check-turn', sessionId: session.id, providerId: 'deepseek', modelId: 'deepseek-flash',
    });
    await assert.rejects(
      () =>
        runtime.toolExecutor.executeTool(
          'read_file',
          { path: vaultFile },
          {
            sessionId: session.id,
            turnId: vaultTurn.id,
            callId: 'call_vault_probe',
          },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(approvalActions.at(-1), 'read_file:sensitiveRead');
    await assert.rejects(
      () =>
        runtime.service.getWorkbenchPort().readFile({
          sessionId: session.id,
          path: vaultFile,
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );

    runtime.dispose();
    activeRuntime = undefined;

    // 4. 非 TTY CLI 跑真实 DeepSeekProvider 时因无批准器默认拒绝外部联网
    let cliStderr = '';
    const cliDeniedCode = await runCli(
      [
        'run',
        '请尝试非TTY联网',
        '--data-dir',
        envCtx.dataDir,
        '--cwd',
        envCtx.workspaceDir,
      ],
      {
        testMode: true,
        env: { DEEPSEEK_API_KEY: ['sk', 'cli', 'mock', '111111'].join('-') },
        fetchImpl: mockFetch,
        io: {
          stdout: () => {},
          stderr: (t) => {
            cliStderr += t;
          },
          isTTY: false,
        },
      },
    );
    assert.equal(cliDeniedCode, 1);
    assert.ok(cliStderr.includes('审批未通过') && cliStderr.includes('非 TTY'), cliStderr);
    assert.equal(cliStderr.includes('APPROVAL_DENIED'), false);
  } finally {
    activeRuntime?.dispose();
    envCtx.cleanup();
  }
});

test('产品裁决：生产首次启动不预置任何供应商（DeepSeek 不强加为所有用户默认）', async () => {
  const envCtx = createTempEnv();
  try {
    // 直接用生产入口 HostAppRuntime.create（而非会预置 deepseek 的测试工厂）。
    const runtime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      env: {},
    });
    try {
      // 全新库不应存在任何供应商配置——不再自动创建 deepseek 默认。
      const configs = await runtime.service.listProviderConfigs();
      assert.deepEqual(configs, []);

      // 「DeepSeek」是可选入口：用户显式保存后才落配置。
      runtime.storage.saveProviderConfig({
        id: 'deepseek',
        name: 'DeepSeek',
        protocol: 'anthropic',
        baseUrl: 'https://api.deepseek.com/anthropic',
        defaultModelId: 'deepseek-flash',
      });
      const after = await runtime.service.listProviderConfigs();
      assert.equal(after.length, 1);
      assert.equal(after[0].id, 'deepseek');
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('HostAppRuntime 多协议分发（openai-compatible / anthropic）、testConnection 缓存与 deleteProviderConfig 同步清理 model-cache.json', async () => {
  const envCtx = createTempEnv();
  try {
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://open.bigmodel.cn/api/paas/v4/models') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'glm-4.5', object: 'model', context_window: 131072 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://open.bigmodel.cn/api/paas/v4/chat/completions') {
        return makeSseResponse([
          {
            id: 'z1',
            choices: [
              { index: 0, delta: { content: '来自智谱兼容协议的回答' }, finish_reason: null },
            ],
          },
          {
            id: 'z1',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          },
        ]);
      }
      if (url === 'https://api.anthropic.com/v1/models') {
        return new Response(JSON.stringify({ error: { message: 'Not Found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const runtime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: mockFetch,
      networkApprover: async () => ({ approved: true }),
      approvalPort: {
        async requestApproval(req) {
          return {
            approvalId: req.id,
            sessionId: req.sessionId,
            actionDigest: req.action.actionDigest,
            decision: 'approved',
            decidedByProcessId: 'test_approver',
            reason: '允许测试联网',
            decidedAt: new Date().toISOString(),
          };
        },
      },
    });

    try {
      await runtime.service.saveProviderConfig({
        id: 'zhipu',
        name: '智谱 GLM',
        protocol: 'openai-compatible',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        defaultModelId: 'glm-4.5',
        authMode: 'bearer',
        requestIdentity: 'default',
        presetId: 'zhipu-glm',
      });
      await runtime.service.setProviderKey({
        providerId: 'zhipu',
        apiKey: ['sk', 'zhipu', 'rt', '123456'].join('-'),
      });

      // 1. 测试连接并写入 model-cache.json
      const conn = await runtime.testProviderConnection({ providerId: 'zhipu' });
      assert.equal(conn.ok, true);
      assert.equal(conn.status, 'connected');
      assert.equal(conn.models?.[0]?.modelId, 'glm-4.5');

      const cachedBefore = await runtime.listModelMetadata('zhipu');
      assert.equal(cachedBefore.length, 1);

      // 2. 通过 HostAppRuntime.service.send 路由到 openai-compatible
      const session = runtime.service.createSession({
        title: '多协议会话',
        workspaceRoot: envCtx.workspaceDir,
      });
      const sendRes = await runtime.service.send({
        sessionId: session.id,
        text: '测试多协议转发',
        providerId: 'zhipu',
        modelId: 'glm-4.5',
      });
      assert.equal(sendRes.turn.status, 'completed');
      assert.equal(sendRes.assistantMessage?.content, '来自智谱兼容协议的回答');

      // 3. 测试草稿直测（未提前保存 config）Anthropic 404 /models -> unsupported
      await runtime.service.setProviderKey({
        providerId: 'draft-ant',
        apiKey: ['sk', 'ant', 'draft', '654321'].join('-'),
      });
      const draftConn = await runtime.testProviderConnection({
        providerId: 'draft-ant',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        authMode: 'x-api-key',
      });
      assert.equal(draftConn.ok, false);
      assert.equal(draftConn.status, 'unsupported');

      // 4. 删除 zhipu 配置，确认配置、Key 与 model-cache.json 同步清理
      const delRes = await runtime.service.deleteProviderConfig('zhipu');
      assert.equal(delRes.deleted, true);
      assert.deepEqual(await runtime.service.listProviderConfigs(), []);
      assert.equal((await runtime.service.hasProviderKey('zhipu')).hasKey, false);

      const cacheFile = path.join(runtime.layout.storageDir, 'model-cache.json');
      const cacheJson = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as {
        providers: Record<string, unknown>;
      };
      assert.equal(cacheJson.providers.zhipu, undefined);
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('本地回环端点测试连接免 Key；持久允许按「供应商+端点」绑定并失效', async () => {
  const envCtx = createTempEnv();
  try {
    let approverCalls = 0;
    let rememberNext = false;
    const runtime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
      networkApprover: async () => {
        approverCalls += 1;
        return rememberNext ? { approved: true, remember: true } : { approved: true };
      },
    });
    try {
      // 关闭「默认自动允许」以验证逐次询问 + 记住 + 撤销路径（默认 true 的行为另有测试）。
      runtime.updateSettings({ networkAutoApprove: false });
      await runtime.service.saveProviderConfig({
        id: 'magpie',
        name: 'Magpie 网关',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:3425/v1',
        defaultModelId: 'local-model',
        models: ['local-model'],
      });
      // 未设置任何 Key，但回环端点应免 Key 通过
      assert.equal((await runtime.service.hasProviderKey('magpie')).hasKey, false);
      const conn = await runtime.testProviderConnection({ providerId: 'magpie' });
      assert.equal(conn.ok, true);
      assert.equal(approverCalls, 1, '首次联网应走一次审批');
      assert.deepEqual(
        runtime.getSettings().networkAllowedProviders,
        [],
        '未选择记住时不应写入允许清单',
      );

      // 选择「始终允许」→ 写入「供应商+端点」授权键
      rememberNext = true;
      await runtime.testProviderConnection({ providerId: 'magpie' });
      assert.equal(approverCalls, 2);
      assert.deepEqual(runtime.getSettings().networkAllowedProviders, [
        'magpie@http://127.0.0.1:3425/v1',
      ]);

      // 命中授权键后不再询问
      rememberNext = false;
      const conn3 = await runtime.testProviderConnection({ providerId: 'magpie' });
      assert.equal(conn3.ok, true);
      assert.equal(approverCalls, 2, '已持久允许的供应商不应再次走审批');

      // 端点变更 → 旧授权失效，需重新授权
      await runtime.service.saveProviderConfig({
        id: 'magpie',
        name: 'Magpie 网关',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:3999/v1',
        defaultModelId: 'local-model',
        models: ['local-model'],
      });
      const conn4 = await runtime.testProviderConnection({ providerId: 'magpie' });
      assert.equal(conn4.ok, true);
      assert.equal(approverCalls, 3, '端点变更后旧授权应失效并重新询问');

      // 撤销可行：清空后再次联网会重新询问
      runtime.updateSettings({ networkAllowedProviders: [] });
      await runtime.testProviderConnection({ providerId: 'magpie' });
      assert.equal(approverCalls, 4);
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('真实大工具输出落库后仍保留 spillId，历史剪枝不丢回查键', async () => {
  const envCtx = createTempEnv();
  try {
    const sample = path.join(envCtx.workspaceDir, 'large-read.txt');
    fs.writeFileSync(sample, 'SPILL-PRODUCER-MARKER\n' + 'x'.repeat(70_000), 'utf8');
    let chatCalls = 0;
    const runtime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/models')) {
          return new Response(JSON.stringify({ object: 'list', data: [{ id: 'spill-model', object: 'model' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (!url.endsWith('/chat/completions')) throw new Error(`Unexpected fetch URL: ${url}`);
        chatCalls += 1;
        if (chatCalls === 1) {
          return makeSseResponse([
            { id: 'spill-c1', object: 'chat.completion.chunk', created: 1700000000, model: 'spill-model',
              choices: [{ index: 0, delta: { role: 'assistant', tool_calls: Array.from({ length: 20 }, (_, index) => ({
                index, id: `spill-tool-${index + 1}`, type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ path: sample }) },
              })) }, finish_reason: null }] },
            { id: 'spill-c1', object: 'chat.completion.chunk', created: 1700000000, model: 'spill-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } },
          ]);
        }
        return makeSseResponse([
          { id: 'spill-c2', object: 'chat.completion.chunk', created: 1700000001, model: 'spill-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: '大文件读取完成' }, finish_reason: null }] },
          { id: 'spill-c2', object: 'chat.completion.chunk', created: 1700000001, model: 'spill-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 } },
        ]);
      },
    });
    try {
      runtime.updateSettings({ defaultPermissionMode: 'full', networkAutoApprove: true });
      await runtime.service.saveProviderConfig({ id: 'spill', name: 'Spill 回环供应商', protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:3427/v1', defaultModelId: 'spill-model', models: ['spill-model'],
        modelOptions: { 'spill-model': { smart: false, overrides: { contextWindow: 500_000 } } } });
      const session = runtime.service.createSession({ workspaceRoot: envCtx.workspaceDir, permissionMode: 'full' });
      await runtime.service.send({ sessionId: session.id, providerId: 'spill', modelId: 'spill-model', text: '读取大文件后继续' });
      const tools = runtime.storage.listMessages(session.id).filter(message => message.role === 'tool' && message.toolName === 'read_file');
      assert.equal(tools.length, 20, '20 次真实 read_file 必须各自产生工具结果');
      const event = JSON.parse(tools[0]!.content) as { output: unknown; spillId?: string };
      assert.equal(typeof event.output, 'string', '真实大输出必须经过宿主字段预算转成首尾字符串');
      assert.equal(typeof event.spillId, 'string', '宿主必须在 output 字符串化后保留回查键');
      assert.ok(fs.existsSync(path.join(runtime.layout.storageDir, 'tool-outputs', session.id, `${event.spillId}.txt`)),
        '保留的 spillId 必须指向真实外置文件');
      const history = runtime.storage.listMessages(session.id).filter(message => message.seq > 0)
        .map(message => ({ ...message, seq: message.seq, turnId: message.turnId ?? '', role: message.role }));
      const pruned = pruneToolOutputs(history, 'next-turn', -1, 40_000);
      assert.ok(pruned.prunedCount >= 1, '真实落库的大工具历史必须可剪枝');
      const prunedEvent = JSON.parse(String(pruned.history.find(message => message.role === 'tool')!.content)) as { output: unknown; spillId?: string };
      assert.equal(prunedEvent.output, PRUNED_TOOL_OUTPUT);
      assert.equal(prunedEvent.spillId, event.spillId, '剪枝后必须继续保留真实 spillId');
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('大 input 与大 output 同时超预算时 spillId 仍保留且事件可解析', async () => {
  const envCtx = createTempEnv();
  try {
    const sample = path.join(envCtx.workspaceDir, 'large-input-output.txt');
    fs.writeFileSync(sample, 'SPILL-BOTH-MARKER\n' + 'x'.repeat(70_000), 'utf8');
    const command = `# ${'i'.repeat(70_000)}\nGet-Content -Raw -LiteralPath '${sample.replaceAll("'", "''")}'`;
    let chatCalls = 0;
    const runtime = createTestHostRuntime({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/models')) {
          return new Response(JSON.stringify({ object: 'list', data: [{ id: 'spill-both-model', object: 'model' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (!url.endsWith('/chat/completions')) throw new Error(`Unexpected fetch URL: ${url}`);
        chatCalls += 1;
        if (chatCalls === 1) {
          return makeSseResponse([
            { id: 'both-c1', object: 'chat.completion.chunk', created: 1700000000, model: 'spill-both-model',
              choices: [{ index: 0, delta: { role: 'assistant', tool_calls: Array.from({ length: 32 }, (_, index) => ({
                index, id: `both-tool-${index + 1}`, type: 'function',
                function: { name: 'run_command', arguments: JSON.stringify({ command, shell: 'powershell', timeoutMs: 10_000 }) },
              })) }, finish_reason: null }] },
            { id: 'both-c1', object: 'chat.completion.chunk', created: 1700000000, model: 'spill-both-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } },
          ]);
        }
        return makeSseResponse([
          { id: 'both-c2', object: 'chat.completion.chunk', created: 1700000001, model: 'spill-both-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: '组合边界读取完成' }, finish_reason: null }] },
          { id: 'both-c2', object: 'chat.completion.chunk', created: 1700000001, model: 'spill-both-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 } },
        ]);
      },
    });
    try {
      runtime.updateSettings({ defaultPermissionMode: 'full', networkAutoApprove: true });
      await runtime.service.saveProviderConfig({ id: 'spill-both', name: '组合边界供应商', protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:3428/v1', defaultModelId: 'spill-both-model', models: ['spill-both-model'],
        modelOptions: { 'spill-both-model': { smart: false, overrides: { contextWindow: 500_000 } } } });
      const session = runtime.service.createSession({ workspaceRoot: envCtx.workspaceDir, permissionMode: 'full' });
      await runtime.service.send({ sessionId: session.id, providerId: 'spill-both', modelId: 'spill-both-model', text: '读取大文件后继续' });
      const tool = runtime.storage.listMessages(session.id).find(message => message.role === 'tool' && message.toolName === 'run_command');
      assert.ok(tool, '真实 run_command 必须产生工具结果');
      const event = JSON.parse(tool.content) as { output: unknown; spillId?: string; input?: unknown };
      assert.equal(typeof event.spillId, 'string', 'input 与 output 同时超预算时仍须保留回查键');
      assert.ok(tool.content.length <= 12_000, '工具事件必须保持既有 12k 落库上限');
      assert.equal(typeof event.output, 'string');
      assert.equal(typeof event.input, 'string', '大 input 应单独截断而不是挤掉回查键');
      assert.ok(fs.existsSync(path.join(runtime.layout.storageDir, 'tool-outputs', session.id, `${event.spillId}.txt`)));
      const history = runtime.storage.listMessages(session.id).map(message => ({ ...message, turnId: message.turnId ?? '', role: message.role }));
      const pruned = pruneToolOutputs(history, 'next-turn');
      assert.ok(pruned.prunedCount >= 1, `大 input 与大 output 的真实事件必须仍可解析并进入剪枝：${JSON.stringify({
        count: pruned.prunedCount,
        reclaimedTokens: pruned.reclaimedTokens,
        messages: history.map(message => ({ role: message.role, turnId: message.turnId, chars: String(message.content).length, phase: (() => { try { return JSON.parse(String(message.content)).phase; } catch { return null; } })() })),
      })}`);
      const prunedEvent = JSON.parse(String(pruned.history.find(message => message.role === 'tool')!.content)) as { output: unknown; spillId?: string };
      assert.equal(prunedEvent.output, PRUNED_TOOL_OUTPUT);
      assert.equal(prunedEvent.spillId, event.spillId);
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('极端固定元数据超限时工具事件仍为可解析 JSON，并优先保留 spillId', () => {
  const payload = {
    phase: 'result',
    stepIndex: 2,
    toolName: 'mcp_' + 'n'.repeat(20_000),
    input: { path: 'x'.repeat(20_000) },
    isError: false,
    output: { spillId: 'spill-extreme', content: 'o'.repeat(20_000) },
  };
  const content = formatBoundedToolEventContent(payload);
  assert(content.length <= 12_000, '工具事件不得超过既有 12k 上限');
  const event = JSON.parse(content) as { phase?: string; toolName?: string; input?: unknown; output?: unknown; spillId?: string };
  assert.equal(event.phase, 'result');
  assert(event.toolName?.startsWith('mcp_') && event.toolName.length <= 256, '极端工具名必须保留可识别前缀');
  assert(event.toolName?.endsWith('nnnn'), '极端工具名必须保留可识别尾缀');
  assert.equal(event.spillId, 'spill-extreme', '极端元数据下仍须优先保留回查键');
  assert.equal(typeof event.input, 'string');
  assert.equal(typeof event.output, 'string');
  assert.notEqual(event.output, '', '结果字段必须保留非空占位');
});

test('后台预授权压缩在授权撤销后拒绝联网，且绝不弹原生确认', async () => {
  const envCtx = createTempEnv();
  try {
    let approverCalls = 0;
    let sessionApprovalCalls = 0;
    let fetchCalls = 0;
    const runtime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      approvalPort: {
        async requestApproval(request) {
          sessionApprovalCalls += 1;
          return {
            approvalId: request.id,
            sessionId: request.sessionId,
            actionDigest: request.action.actionDigest,
            decision: 'denied',
            decidedByProcessId: 'test_approver',
            reason: '会话审批分支不得被调用',
            decidedAt: new Date().toISOString(),
          };
        },
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('预授权边界拒绝后不应发请求');
      },
      networkApprover: async () => {
        approverCalls += 1;
        return { approved: false, reason: '不应被调用' };
      },
    });
    try {
      runtime.updateSettings({ networkAutoApprove: false, networkAllowedProviders: [] });
      runtime.storage.saveProviderConfig({
        id: 'compact',
        name: '压缩供应商',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:3431/v1',
        defaultModelId: 'local-model',
      });
      const { state } = runtime.service as unknown as { state: SessionRuntimeState };
      const session = runtime.service.createSession({ workspaceRoot: envCtx.workspaceDir });
      const sessionTurn = runtime.storage.createTurn({
        id: 'compact-network-approval-turn', sessionId: session.id, providerId: 'compact', modelId: 'local-model',
      });
      runtime.storage.updateSessionStatus(session.id, 'running', sessionTurn.id);
      const request: CompleteOnceRequest = {
        providerId: 'compact', modelId: 'local-model', operation: 'compact_summary', networkPreauthorized: true,
        sessionId: session.id,
        system: '摘要', prompt: '摘要', maxOutputTokens: 32, timeoutMs: 1_000, signal: new AbortController().signal,
      };
      assert.equal(runtime.storage.getSession(session.id)?.activeTurnId, sessionTurn.id, '会话审批分支必须存在有效活动轮次');
      await assert.rejects(
        state.providerPort.completeOnceDetailed!(request),
        (error: unknown) => isCoreError(error) && error.code === 'APPROVAL_DENIED',
      );
      assert.equal(sessionApprovalCalls, 0, '后台压缩不得进入会话审批分支');
      assert.equal(approverCalls, 0, '后台压缩不得进入桌面联网确认');
      assert.equal(fetchCalls, 0, '拒绝后不得发请求');
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('后台压缩固定发起协议面的授权；切换端点并撤销旧授权会中止在途请求且不发布 Shadow', async () => {
  const envCtx = createTempEnv();
  try {
    const oldUrl = 'http://127.0.0.1:3432/v1';
    const newUrl = 'http://127.0.0.1:3433/v1';
    let started = false;
    let completed = false;
    let capturedSignal: AbortSignal | null = null;
    let release: (() => void) | null = null;
    const runtime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: async (_input, init) => {
        started = true;
        capturedSignal = init?.signal ?? null;
        await new Promise<void>(resolve => { release = resolve; });
        completed = true;
        throw new Error('旧端点请求应在配置切换后中止');
      },
    });
    try {
      runtime.updateSettings({
        networkAutoApprove: false,
        networkAllowedProviders: [networkGrantKey('compact-drift', oldUrl)],
        autoCompact: { ...DEFAULT_AUTO_COMPACT, enabled: true, background: true },
      });
      await runtime.service.saveProviderConfig({ id: 'compact-drift', name: '授权漂移供应商', protocol: 'openai-compatible',
        baseUrl: oldUrl, defaultModelId: 'local-model', models: ['local-model'],
        modelOptions: { 'local-model': { smart: false, overrides: { contextWindow: 100_000 } } } });
      const { state } = runtime.service as unknown as { state: SessionRuntimeState };
      const session = runtime.service.createSession({ workspaceRoot: envCtx.workspaceDir });
      runtime.storage.setSessionModel(session.id, { providerId: 'compact-drift', modelId: 'local-model' });
      const turn1 = runtime.storage.createTurn({ id: 'compact-drift-turn-1', sessionId: session.id, providerId: 'compact-drift', modelId: 'local-model' });
      runtime.storage.upsertMessage({ id: 'compact-drift-u1', sessionId: session.id, turnId: turn1.id, role: 'user', status: 'completed', content: 'u'.repeat(10_000) });
      runtime.storage.upsertMessage({ id: 'compact-drift-a1', sessionId: session.id, turnId: turn1.id, role: 'assistant', status: 'completed', content: 'a'.repeat(10_000) });
      runtime.storage.updateTurn(turn1.id, { status: 'completed' });
      const turn2 = runtime.storage.createTurn({ id: 'compact-drift-turn-2', sessionId: session.id, providerId: 'compact-drift', modelId: 'local-model' });
      runtime.storage.upsertMessage({ id: 'compact-drift-u2', sessionId: session.id, turnId: turn2.id, role: 'user', status: 'completed', content: 'u'.repeat(5_000) });
      runtime.storage.upsertMessage({ id: 'compact-drift-a2', sessionId: session.id, turnId: turn2.id, role: 'assistant', status: 'completed', content: 'a'.repeat(5_000) });
      runtime.storage.updateTurn(turn2.id, { status: 'completed' });
      startBackgroundCompaction(state, session, { providerId: 'compact-drift', modelId: 'local-model' }, { estimatedTokens: 70_000, window: 100_000 });
      const deadline = Date.now() + 3_000;
      while (!started && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(started, true, '旧端点后台请求必须真实发起');
      assert(capturedSignal, '必须捕获旧端点请求 signal');

      runtime.storage.saveProviderConfig({ id: 'compact-drift', name: '授权漂移供应商', protocol: 'openai-compatible',
        baseUrl: newUrl, defaultModelId: 'local-model', models: ['local-model'],
        modelOptions: { 'local-model': { smart: false, overrides: { contextWindow: 100_000 } } } });
      runtime.updateSettings({ networkAllowedProviders: [networkGrantKey('compact-drift', newUrl)] });
      const signal = capturedSignal as AbortSignal;
      const abortDeadline = Date.now() + 3_000;
      while (!signal.aborted && Date.now() < abortDeadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(signal.aborted, true, '撤销旧端点授权必须中止旧请求');
      assert.equal(completed, false, '被中止的旧端点请求不得继续完成');
      release!();
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(runtime.service.getCompactionStatus(session.id).shadowReady, false, '旧端点请求不得发布 Shadow');
      assert.equal(runtime.service.getCompactionStatus(session.id).shadowPending, false);
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});

test('模型联网默认自动允许（真实环境口径）：不写清单也不走审批', async () => {
  const envCtx = createTempEnv();
  try {
    let approverCalls = 0;
    const runtime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
      networkApprover: async () => {
        approverCalls += 1;
        return { approved: true };
      },
    });
    try {
      assert.equal(runtime.getSettings().networkAutoApprove, true, '新装默认自动允许');
      await runtime.service.saveProviderConfig({
        id: 'magpie',
        name: 'Magpie 网关',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:3425/v1',
        defaultModelId: 'local-model',
        models: ['local-model'],
      });
      const conn = await runtime.testProviderConnection({ providerId: 'magpie' });
      assert.equal(conn.ok, true);
      assert.equal(approverCalls, 0, '默认自动允许不应走审批');
      assert.deepEqual(runtime.getSettings().networkAllowedProviders, []);
    } finally {
      runtime.dispose();
    }
  } finally {
    envCtx.cleanup();
  }
});
