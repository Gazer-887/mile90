import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'vitest';
import type { ProviderPort, ProviderStreamChunk } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { editFileArgsSchema } from '../../src/core/provider/tools.js';
import { validateEditFileArgs } from '../../src/core/tools/schemas.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

type PolishCompletionInput = Parameters<NonNullable<ProviderPort['completeOnce']>>[0];

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (t: string) => Buffer.from(`enc:${t}`, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
  };
}

describe('Stage 3 缺陷回归验证（D-01 ~ D-08 及 UI 修复）', () => {
  it('D-02：polishText 在会话尚未绑定模型时回退到已配置供应商与显式指定模型，而非字面 default', async () => {
    const ctx = createIsolatedTestContext('stage3-d02-polish-');
    let storage: SqliteStorage | null = null;
    try {
      const clock = new MutableClock();
      storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      storage.saveProviderConfig({
        id: 'local_mock',
        name: '本地模拟',
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19999/v1',
        defaultModelId: 'mock-polish-model',
      });
      const calls: PolishCompletionInput[] = [];
      const provider: ProviderPort = {
        name: 'recording',
        async *streamTurn(): AsyncIterable<ProviderStreamChunk> {
          yield { type: 'finish', finishReason: 'stop' };
        },
        async completeOnce(input: PolishCompletionInput) {
          calls.push(input);
          return '润色输出';
        },
      };
      const service = new SessionService({ storage, providerPort: provider, clock });
      const session = service.createSession({
        title: '空白模型会话',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });

      const autoFallback = await service.polishText({
        sessionId: session.id,
        text: '测试错别字句子',
        action: 'proofread',
      });
      assert.equal(autoFallback.ok, true);
      assert.equal(calls[0]?.providerId, 'local_mock');
      assert.equal(calls[0]?.modelId, 'mock-polish-model');

      const explicit = await service.polishText({
        sessionId: session.id,
        text: '测试显式指定模型',
        action: 'rewrite',
        providerId: 'custom_prov',
        modelId: 'custom_model',
      });
      assert.equal(explicit.ok, true);
      assert.equal(calls[1]?.providerId, 'custom_prov');
      assert.equal(calls[1]?.modelId, 'custom_model');
    } finally {
      storage?.close();
      ctx.cleanup();
    }
  });

  it('D-06：edit_file 工具 Schema 支持 { path, patches } 批量补丁且校验层保持互斥约束', () => {
    const patchRes = editFileArgsSchema.safeParse({
      path: 'demo.ts',
      patches: [
        { oldText: 'const a = 1;', newText: 'const a = 2;' },
        { oldText: 'const b = 1;', newText: 'const b = 3;' },
      ],
    });
    assert.equal(patchRes.success, true);

    const singleRes = editFileArgsSchema.safeParse({
      path: 'demo.ts',
      oldText: 'a',
      newText: 'b',
    });
    assert.equal(singleRes.success, true);

    const validatedPatches = validateEditFileArgs({
      path: 'demo.ts',
      patches: [{ oldText: 'a', newText: 'b' }],
    });
    assert.equal(validatedPatches.patches?.length, 1);

    assert.throws(() => validateEditFileArgs({ path: 'demo.ts' }), /oldText/);
    assert.throws(
      () =>
        validateEditFileArgs({
          path: 'demo.ts',
          oldText: 'a',
          newText: 'b',
          patches: [{ oldText: 'c', newText: 'd' }],
        }),
      /互斥/,
    );
  });

  it('D-07：未到期但持有进程已死亡的本地租约应在启动恢复时立即清理，存活/合成租约仍受保护', () => {
    const ctx = createIsolatedTestContext('stage3-d07-orphan-');
    let storage: SqliteStorage | null = null;
    try {
      const clock = new MutableClock();
      storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });

      const crashedSession = storage.createSession({
        title: '崩溃会话',
        workspaceRoot: ctx.workspaceDir,
      });
      // 用高 PID（操作系统不存在）模拟上一进程被强杀后留下的未到期租约
      const deadAcq = storage.acquireSessionLease({
        sessionId: crashedSession.id,
        holderProcessId: 'proc_99999999_deadbeef',
        leaseToken: 'tok_dead',
        ttlMs: 60_000,
      });
      assert.equal(deadAcq.acquired, true);
      const crashedTurn = storage.createTurn({
        id: 'turn_dead_1',
        sessionId: crashedSession.id,
        providerId: 'mock',
        modelId: 'mock',
      });
      storage.updateSessionStatus(crashedSession.id, 'running', crashedTurn.id);

      const liveSession = storage.createSession({
        title: '存活会话',
        workspaceRoot: ctx.workspaceDir,
      });
      const liveAcq = storage.acquireSessionLease({
        sessionId: liveSession.id,
        holderProcessId: `proc_${process.pid}_alive123`,
        leaseToken: 'tok_live',
        ttlMs: 60_000,
      });
      assert.equal(liveAcq.acquired, true);
      const liveTurn = storage.createTurn({
        id: 'turn_live_1',
        sessionId: liveSession.id,
        providerId: 'mock',
        modelId: 'mock',
      });
      storage.updateSessionStatus(liveSession.id, 'running', liveTurn.id);

      // TTL 未到期，但在同一时刻启动对账：死进程租约应被立即恢复，同 PID 存活租约应保持受保护
      const swept = storage.reconcileOrphanRunsOnStartup();
      assert.equal(swept.sessions, 1);
      assert.equal(swept.turns, 1);

      const recoveredSession = storage.getSession(crashedSession.id);
      assert.equal(recoveredSession?.status, 'failed');
      assert.equal(recoveredSession?.activeTurnId, null);
      assert.equal(storage.listTurns(crashedSession.id)[0]?.error?.detail, 'CRASH_RECOVERY');
      assert.equal(storage.getSessionLease(crashedSession.id), null);

      const untouchedSession = storage.getSession(liveSession.id);
      assert.equal(untouchedSession?.status, 'running');
      assert.equal(untouchedSession?.activeTurnId, 'turn_live_1');
      assert.ok(storage.getSessionLease(liveSession.id));
    } finally {
      storage?.close();
      ctx.cleanup();
    }
  });

  it('D-08：不同轮次与不同会话复用同一上游 toolCallId 时不触发跨会话/跨轮次主键冲突', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage3-d08-toolid-'));
    const dataDir = path.join(root, 'data');
    const workspaceDir = path.join(root, 'workspace');
    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'sample.txt'), 'hello world\n', 'utf8');

    let roundCounter = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      const reqBody = init?.body ? (JSON.parse(String(init.body)) as { stream?: boolean }) : {};
      // 后台非流式复盘辅助调用（completeOnceDetailed）不走流式对话计数
      if (reqBody.stream !== true) {
        return new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: 'assistant', content: 'NO_ENTRY' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      roundCounter += 1;
      const isToolStep = roundCounter % 2 === 1;
      const events = isToolStep
        ? [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'toolu_static_reuse_1',
                        type: 'function',
                        function: {
                          name: 'read_file',
                          arguments: JSON.stringify({ path: 'sample.txt' }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]
        : [
            {
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: `TOOL-REUSE-DONE-${roundCounter}` },
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ];
      const sse = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    let runtime: ReturnType<typeof createTestHostRuntime> | null = null;
    try {
      runtime = createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: dataDir,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [vaultDir],
        workspaceRoots: [workspaceDir],
        fetchImpl: mockFetch,
      });
      await runtime.service.saveProviderConfig({
        id: 'compat_reuse',
        name: 'Reuse Mock',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:19888/v1',
        defaultModelId: 'mock-chat',
      });
      await runtime.service.setProviderKey({
        providerId: 'compat_reuse',
        apiKey: ['sk', 'mock', 'd08'].join('-'),
      });

      const s1 = runtime.service.createSession({ title: '会话一', workspaceRoot: workspaceDir });
      const s2 = runtime.service.createSession({ title: '会话二', workspaceRoot: workspaceDir });

      const r1 = await runtime.service.send({
        sessionId: s1.id,
        text: '第一次调 read_file',
        providerId: 'compat_reuse',
        modelId: 'mock-chat',
      });
      const r2 = await runtime.service.send({
        sessionId: s2.id,
        text: '跨会话复用同一 toolCallId',
        providerId: 'compat_reuse',
        modelId: 'mock-chat',
      });

      assert.equal(r1.turn.status, 'completed');
      assert.equal(r2.turn.status, 'completed');
      const m1 = runtime.storage.listMessages(s1.id).filter((m) => m.role === 'tool');
      const m2 = runtime.storage.listMessages(s2.id).filter((m) => m.role === 'tool');
      assert.equal(m1.length, 1);
      assert.equal(m2.length, 1);
      assert.equal(m1[0]?.toolCallId, 'toolu_static_reuse_1');
      assert.equal(m2[0]?.toolCallId, 'toolu_static_reuse_1');
      assert.notEqual(m1[0]?.id, m2[0]?.id);
    } finally {
      await runtime?.dispose();
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
      } catch {
        // ignore temp cleanup jitter
      }
    }
  });
});
