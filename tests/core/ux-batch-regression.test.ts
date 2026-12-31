import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import {
  createGenericMultiProtocolProvider,
  extractCompletionDetails,
} from '../../src/core/provider/generic-provider.js';
import type {
  ApprovalPort,
  CompleteOnceRequest,
  CompleteOnceResult,
  CredentialPort,
  ProviderPort,
  ProviderStreamChunk,
  ProviderTurnRequest,
} from '../../src/core/ports.js';
import { PluginHost } from '../../src/host/plugin-host.js';
import { translate } from '../../src/shared/i18n/index.js';
import { encodeLongTextChip } from '../../src/shared/long-text-chip.js';
import type { RunEvent } from '../../src/shared/contracts.js';
import {
  MutableClock,
  createIsolatedTestContext,
} from './test-helpers.js';

function createStaticApprovalPort(decision: 'approved' | 'denied'): ApprovalPort {
  return {
    async requestApproval(req) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision,
        decidedByProcessId: 'test',
        decidedAt: new Date().toISOString(),
        reason: null,
      };
    },
  };
}

function createMemoryCredentialPort(keys: Record<string, string> = {}): CredentialPort {
  const map = new Map(Object.entries(keys));
  return {
    async getKey(providerId) {
      return map.get(providerId) ?? null;
    },
    async setKey(providerId, apiKey) {
      map.set(providerId, apiKey);
    },
    async deleteKey(providerId) {
      map.delete(providerId);
    },
    async hasKey(providerId) {
      return map.has(providerId);
    },
  };
}

describe('UX Polish Batch 核心与数据层回归（UX-08 / UX-11 / UX-14 / UX-15 / UX-16 / UX-17 / T-25）', () => {
  it('UX-15：v14→v15 迁移自动预备份、清历史 message.delta、删重复索引并 VACUUM，且业务表 0 丢失', () => {
    const ctx = createIsolatedTestContext('jsll-v15-migrate-');
    const clock = new MutableClock(Date.parse('2026-11-20T05:00:00.000Z'));
    try {
      const s1 = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      const session = s1.createSession({
        title: '历史瘦身会话',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });
      const turn = s1.createTurn({
        id: 'turn_hist_1',
        sessionId: session.id,
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
      });
      s1.upsertMessage({
        id: 'msg_u1',
        sessionId: session.id,
        turnId: turn.id,
        role: 'user',
        content: '你好',
        status: 'completed',
      });
      s1.upsertMessage({
        id: 'msg_a1',
        sessionId: session.id,
        turnId: turn.id,
        role: 'assistant',
        content: '你好！这是一条完整的历史回复。',
        status: 'completed',
      });
      s1.upsertUsageRecord({
        id: 'usage_hist_1',
        callId: 'call_hist_1',
        sessionId: session.id,
        turnId: turn.id,
        role: 'main',
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
        status: 'completed',
        inputTokens: 100,
        uncachedInputTokens: 60,
        outputTokens: 40,
        cacheReadTokens: 40,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 140,
        cacheInclusion: 'inclusive',
        outputDurationMs: 500,
        totalDurationMs: 800,
        contextInputTokens: 100,
        contextWindowTokens: 1048576,
        createdAt: clock.nowIso(),
      });
      const dbPath = s1.getStorageMeta().dbPath;
      s1.close();

      // 模拟历史 v14 库：退回 schema_migrations 到 v14，补回重复索引，并写入 400 条重型 message.delta 行
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec('DELETE FROM schema_migrations WHERE version >= 15;');
      rawDb.exec('CREATE INDEX IF NOT EXISTS idx_run_events_session_seq ON run_events(session_id, seq);');
      const insertEvt = rawDb.prepare(
        `INSERT INTO run_events (id, session_id, seq, turn_id, call_id, owner_kind, owner_id, owner_label, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, 'main', 'call_hist_1', NULL, ?, ?, ?)`,
      );
      const bigPad = '逐词流式载荷'.repeat(120);
      for (let i = 1; i <= 400; i += 1) {
        insertEvt.run(
          `evt_delta_${i}`,
          session.id,
          100 + i,
          turn.id,
          'call_hist_1',
          'message.delta',
          JSON.stringify({
            messageId: 'msg_a1',
            role: 'assistant',
            contentDelta: bigPad,
            reasoningDelta: null,
          }),
          clock.nowIso(),
        );
      }
      insertEvt.run(
        'evt_done_1',
        session.id,
        999,
        turn.id,
        'call_hist_1',
        'turn.completed',
        JSON.stringify({ turn }),
        clock.nowIso(),
      );
      rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      rawDb.close();
      const sizeBefore = fs.statSync(dbPath).size;

      // 重新打开触发 v15 迁移
      const s2 = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      try {
        expect(s2.getStorageMeta().schemaVersion).toBe(22);
        expect(s2.listMessages(session.id)).toHaveLength(2);
        expect(s2.listUsageRecords(session.id)).toHaveLength(1);
        const remainingEvents = s2.listRunEvents(session.id);
        expect(remainingEvents.some((e) => e.type === 'message.delta')).toBe(false);
        expect(remainingEvents.some((e) => e.type === 'turn.completed')).toBe(true);
      } finally {
        s2.close();
      }

      const sizeAfter = fs.statSync(dbPath).size;
      expect(sizeAfter).toBeLessThan(sizeBefore);

      // 验证自动生成了 pre-v22 备份文件
      const dirEntries = fs.readdirSync(path.dirname(dbPath));
      const backups = dirEntries.filter((name) => name.includes('.bak-pre-v22-'));
      expect(backups.length).toBeGreaterThanOrEqual(1);

      // 验证重复索引已清除、完整性与外键均通过
      const checkDb = new DatabaseSync(dbPath);
      try {
        const dupIdx = checkDb
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_run_events_session_seq'")
          .get();
        expect(dupIdx).toBeUndefined();
        const integrity = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
        expect(integrity.integrity_check).toBe('ok');
        const fkViolations = checkDb.prepare('PRAGMA foreign_key_check').all();
        expect(fkViolations).toEqual([]);
      } finally {
        checkDb.close();
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('UX-15：流式响应实时推送 message.delta 到订阅者但零写入 run_events，且节流快照保障崩溃恢复', async () => {
    const ctx = createIsolatedTestContext('jsll-stream-ephemeral-');
    const clock = new MutableClock(Date.parse('2026-11-20T05:10:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      const provider: ProviderPort = {
        name: 'mock-stream',
        async *streamTurn(_req, _signal): AsyncIterable<ProviderStreamChunk> {
          yield { type: 'reasoning-delta', delta: '思考A' };
          yield { type: 'text-delta', delta: '第一段' };
          clock.advanceMs(1500);
          yield { type: 'text-delta', delta: '第二段' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      };
      const service = new SessionService({
        storage,
        providerPort: provider,
        approvalPort: createStaticApprovalPort('approved'),
        clock,
      });
      const session = service.createSession({
        title: '流式瘦身',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });
      const received: RunEvent[] = [];
      const unsub = service.subscribe(session.id, (evt) => received.push(evt));
      try {
        const res = await service.send({
          sessionId: session.id,
          text: '测流式',
          providerId: 'mock',
          modelId: 'm1',
        });
        expect(res.assistantMessage?.content).toBe('第一段第二段');
        expect(res.assistantMessage?.reasoning).toBe('思考A');
      } finally {
        unsub();
      }

      // 订阅者实时收到了全部 delta
      const liveDeltas = received.filter((e) => e.type === 'message.delta');
      expect(liveDeltas).toHaveLength(3);
      // 但 SQLite run_events 表中 0 条 message.delta！
      const persistedEvents = storage.listRunEvents(session.id);
      expect(persistedEvents.filter((e) => e.type === 'message.delta')).toHaveLength(0);
      expect(persistedEvents.some((e) => e.type === 'message.completed')).toBe(true);

      // 验证无持久化 delta 时崩溃恢复仍能把 running 消息保留半截内容并收敛为 failed
      const staleTurn = storage.createTurn({
        id: 'turn_stale_crash',
        sessionId: session.id,
        providerId: 'mock',
        modelId: 'm1',
      });
      storage.upsertMessage({
        id: 'msg_stale_partial',
        sessionId: session.id,
        turnId: staleTurn.id,
        role: 'assistant',
        content: '崩溃前已节流落盘的半截正文',
        status: 'running',
      });
      storage.updateSessionStatus(session.id, 'running', staleTurn.id);
      const recovered = storage.recoverStaleSessionRuns(session.id);
      expect(recovered).toBe(true);
      const recoveredMsg = storage
        .listMessages(session.id, staleTurn.id)
        .find((m) => m.id === 'msg_stale_partial');
      expect(recoveredMsg?.status).toBe('failed');
      expect(recoveredMsg?.content).toBe('崩溃前已节流落盘的半截正文');

      storage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('UX-08 / UX-16 / UX-17：新建页无会话润色、辅助用量入账、真中断取消与截断标记', async () => {
    const ctx = createIsolatedTestContext('jsll-polish-full-');
    const clock = new MutableClock(Date.parse('2026-11-20T05:20:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      storage.saveProviderConfig({
        id: 'deepseek',
        name: 'DeepSeek',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com',
        defaultModelId: 'deepseek-flash',
        models: ['deepseek-flash'],
      });

      const receivedRequests: CompleteOnceRequest[] = [];
      let pendingAbortReject: ((err: Error) => void) | null = null;
      let observedSignalAborted = false;

      const provider: ProviderPort = {
        name: 'mock-polish',
        // eslint-disable-next-line require-yield
        async *streamTurn() {
          throw new Error('not used');
        },
        async completeOnceDetailed(req: CompleteOnceRequest): Promise<CompleteOnceResult> {
          receivedRequests.push(req);
          if (req.prompt.includes('TRIGGER_CANCEL')) {
            return await new Promise<CompleteOnceResult>((_resolve, reject) => {
              pendingAbortReject = reject;
              req.signal.addEventListener('abort', () => {
                observedSignalAborted = true;
                reject(new Error('aborted'));
              });
            });
          }
          return {
            text: req.prompt.includes('TRIGGER_TRUNC') ? '被截断的结果' : '润色后的干净正文',
            truncated: req.prompt.includes('TRIGGER_TRUNC'),
            finishReason: req.prompt.includes('TRIGGER_TRUNC') ? 'length' : 'stop',
            usage: {
              inputTokens: 120,
              outputTokens: 60,
              cacheReadTokens: 20,
              cacheWriteTokens: 0,
              reasoningTokens: null,
              totalTokens: 180,
              cacheInclusion: 'inclusive',
              totalDurationMs: 320,
            },
          };
        },
      };

      const service = new SessionService({
        storage,
        providerPort: provider,
        approvalPort: createStaticApprovalPort('approved'),
        clock,
      });

      // 1. 新建会话页（sessionId = null）可直接润色，并记入全局辅助用量（UX-08 + UX-16）
      const standalone = await service.polishText({
        sessionId: null,
        text: '测试新建页润色',
        action: 'proofread',
        requestId: 'req_new_1',
      });
      expect(standalone.ok).toBe(true);
      expect(standalone.text).toBe('润色后的干净正文');
      expect(standalone.providerId).toBe('deepseek');
      expect(standalone.modelId).toBe('deepseek-flash');
      expect(receivedRequests[0]?.operation).toBe('polish');
      const globalUsage = storage.listGlobalUsageRecords();
      expect(globalUsage).toHaveLength(1);
      expect(globalUsage[0]?.role).toBe('auxiliary');
      expect(globalUsage[0]?.sessionId).toBeNull();
      expect(globalUsage[0]?.turnId).toBeNull();
      expect(globalUsage[0]?.totalTokens).toBe(180);

      // 2. 会话内润色写入本会话 auxiliary 用量，并透传 truncated=true（UX-16 + UX-17）
      const session = service.createSession({
        title: '润色计费会话',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });
      const events: RunEvent[] = [];
      const unsub = service.subscribe(session.id, (e) => events.push(e));
      const inSession = await service.polishText({
        sessionId: session.id,
        text: 'TRIGGER_TRUNC 超长内容',
        action: 'rewrite',
        requestId: 'req_sess_1',
      });
      unsub();
      expect(inSession.ok).toBe(true);
      expect(inSession.truncated).toBe(true);
      const summary = service.getSessionUsage(session.id);
      expect(summary.auxiliary.callCount).toBe(1);
      expect(summary.auxiliary.totalTokens).toBe(180);
      expect(events.some((e) => e.type === 'usage.recorded')).toBe(true);

      // 3. cancelPolish 真中断底层 AbortController（UX-17）
      const cancelPromise = service.polishText({
        sessionId: session.id,
        text: 'TRIGGER_CANCEL',
        action: 'prompt',
        requestId: 'req_cancel_1',
      });
      await Promise.resolve();
      const cancelRes = service.cancelPolish('req_cancel_1');
      expect(cancelRes.canceled).toBe(true);
      const cancelledOutcome = await cancelPromise;
      expect(observedSignalAborted).toBe(true);
      expect(cancelledOutcome.ok).toBe(false);
      expect(cancelledOutcome.canceled).toBe(true);
      expect(pendingAbortReject).not.toBeNull();

      storage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('UX-11：发送含长文本胶囊的用户消息时，库内保留胶囊以便气泡展示，发给模型透明解包为纯原文', async () => {
    const ctx = createIsolatedTestContext('jsll-chip-unwrap-');
    const clock = new MutableClock(Date.parse('2026-11-20T05:30:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      const seenMessages: ProviderTurnRequest['messages'][] = [];
      const provider: ProviderPort = {
        name: 'mock-unwrap',
        async *streamTurn(req): AsyncIterable<ProviderStreamChunk> {
          seenMessages.push(req.messages);
          yield { type: 'text-delta', delta: '收到全文' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      };
      const service = new SessionService({
        storage,
        providerPort: provider,
        approvalPort: createStaticApprovalPort('approved'),
        clock,
      });
      const session = service.createSession({
        title: '胶囊解包',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });

      const longBody = '这是超长原始正文片段。'.repeat(350);
      const chipText = `${encodeLongTextChip({ fullText: longBody, label: '这是超长原始正文片段' })}\n请帮我总结`;
      const res = await service.send({
        sessionId: session.id,
        text: chipText,
        providerId: 'mock',
        modelId: 'm1',
      });

      // 落库的用户消息保留胶囊标记供气泡渲染
      expect(res.userMessage.content).toContain('JSL_LONG_TEXT_V1:');
      // 发给模型的消息透明解包成纯原文，不含任何内部标记
      const sentUserMsg = seenMessages[0]?.at(-1);
      assert.ok(sentUserMsg && typeof sentUserMsg.content === 'string');
      expect(sentUserMsg.content).not.toContain('JSL_LONG_TEXT_V1:');
      expect(sentUserMsg.content).toContain(longBody);
      expect(sentUserMsg.content).toContain('请帮我总结');

      storage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('UX-14：/models 元数据持久化到 app_state，冷启动重建 Provider 后仍恢复 contextWindowTokens，且遵守显式覆盖与未知不伪造', async () => {
    const ctx = createIsolatedTestContext('jsll-ctx-window-');
    const clock = new MutableClock(Date.parse('2026-11-20T05:40:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      storage.saveProviderConfig({
        id: 'custom-ds',
        name: 'Custom DS',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.test/v1',
        defaultModelId: 'model-1m',
        models: ['model-1m', 'model-unknown'],
      });
      const creds = createMemoryCredentialPort({ 'custom-ds': 'sk-test-123' });

      const modelsFetch: typeof globalThis.fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/models')) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'model-1m', context_window: 1_048_576 },
                { id: 'model-unknown' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const sse = [
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":500,"completion_tokens":20,"total_tokens":520}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      };

      // 第一次运行：拉一次 /models 写入 app_state
      const p1 = createGenericMultiProtocolProvider({
        storage,
        credentials: creds,
        authorizeNetwork: async () => undefined,
        clock,
        fetch: modelsFetch,
      });
      const listed = await p1.listModels({ providerId: 'custom-ds' });
      expect(listed.find((m) => m.modelId === 'model-1m')?.contextWindowTokens).toBe(1_048_576);

      // 模拟重启：全新 Provider 实例不调 listModels，直接 streamTurn
      const p2 = createGenericMultiProtocolProvider({
        storage,
        credentials: creds,
        authorizeNetwork: async () => undefined,
        clock,
        fetch: modelsFetch,
      });
      const session = storage.createSession({
        title: '上下文测试',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });
      const turn1 = storage.createTurn({
        id: 'turn_cw_1',
        sessionId: session.id,
        providerId: 'custom-ds',
        modelId: 'model-1m',
      });
      let recordedWindow: number | null | undefined;
      for await (const chunk of p2.streamTurn(
        {
          sessionId: session.id,
          turnId: turn1.id,
          callId: 'call_cw_1',
          providerId: 'custom-ds',
          modelId: 'model-1m',
          messages: [{ role: 'user', content: 'hi' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      )) {
        if (chunk.type === 'usage') {
          recordedWindow = chunk.usage.contextWindowTokens;
        }
      }
      expect(recordedWindow).toBe(1_048_576);

      // 未知模型绝不伪造上下文窗口（保持 null）
      const turn2 = storage.createTurn({
        id: 'turn_cw_2',
        sessionId: session.id,
        providerId: 'custom-ds',
        modelId: 'model-unknown',
      });
      let unknownWindow: number | null | undefined = 999;
      for await (const chunk of p2.streamTurn(
        {
          sessionId: session.id,
          turnId: turn2.id,
          callId: 'call_cw_2',
          providerId: 'custom-ds',
          modelId: 'model-unknown',
          messages: [{ role: 'user', content: 'hi' }],
          workspaceRoot: ctx.workspaceDir,
        },
        new AbortController().signal,
      )) {
        if (chunk.type === 'usage') {
          unknownWindow = chunk.usage.contextWindowTokens;
        }
      }
      expect(unknownWindow).toBeNull();

      // 也验证 extractCompletionDetails 对三种协议的 usage 与 truncated 解析
      const oaRes = extractCompletionDetails(
        'openai-compatible',
        JSON.stringify({
          choices: [{ message: { content: 'hi' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        250,
      );
      expect(oaRes.truncated).toBe(true);
      expect(oaRes.usage?.totalTokens).toBe(30);

      const anthroRes = extractCompletionDetails(
        'anthropic',
        JSON.stringify({
          content: [{ type: 'text', text: 'hello' }],
          stop_reason: 'max_tokens',
          usage: { input_tokens: 15, output_tokens: 25, cache_read_input_tokens: 5 },
        }),
        180,
      );
      expect(anthroRes.truncated).toBe(true);
      expect(anthroRes.usage?.cacheInclusion).toBe('exclusive');
      expect(anthroRes.usage?.cacheReadTokens).toBe(5);

      storage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('T-25：PluginHost 将 dataDir 落在独立 pluginDataRoot（与安装目录解耦），voice-input 自动无痛迁移旧目录资产', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-t25-plugin-'));
    try {
      const builtinPluginsDir = path.join(tmpRoot, 'app-install', 'plugins');
      const userPluginsDir = path.join(tmpRoot, 'user-data', 'plugins');
      const pluginDataRoot = path.join(tmpRoot, 'user-data', 'plugin-data');
      const samplePluginDir = path.join(builtinPluginsDir, 'probe-data-dir');
      fs.mkdirSync(samplePluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(samplePluginDir, 'manifest.json'),
        JSON.stringify({
          id: 'probe-data-dir',
          name: 'Probe',
          version: '1.0.0',
          kind: 'capability',
          slots: ['settings.page'],
          description: 'Probe plugin dataDir',
          entry: 'index.mjs',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(samplePluginDir, 'index.mjs'),
        'let saved = null; export function activate(ctx) { saved = ctx.dataDir; } export function getDir() { return saved; }\n',
        'utf8',
      );

      const host = new PluginHost({
        pluginsDirs: [builtinPluginsDir, userPluginsDir],
        pluginDataRoot,
        appVersion: '0.1.0',
        readEnabled: () => true,
        writeEnabled: () => undefined,
      });
      host.scanAndLoadSync();
      await host.activateEnabled();
      const receivedDir = await host.invoke('probe-data-dir', 'getDir');
      expect(receivedDir).toBe(path.join(pluginDataRoot, 'probe-data-dir'));
      await host.disposeAll();

      // 验证 voice-input 插件迁移旧 <pluginDir>/data/voice 中的资产文件（测 tokens.txt 315,894 B）
      const voicePluginsRoot = path.join(tmpRoot, 'voice-plugins-root');
      const voiceCloneDir = path.join(voicePluginsRoot, 'voice-input');
      fs.mkdirSync(voiceCloneDir, { recursive: true });
      for (const file of ['index.mjs', 'assets.mjs', 'installer.mjs', 'transcriber.mjs', 'manifest.json']) {
        fs.copyFileSync(
          path.join(process.cwd(), 'plugins', 'voice-input', file),
          path.join(voiceCloneDir, file),
        );
      }
      const legacyTokens = path.join(
        voiceCloneDir,
        'data',
        'voice',
        'models',
        'sensevoice-2024-07-17',
        'tokens.txt',
      );
      fs.mkdirSync(path.dirname(legacyTokens), { recursive: true });
      const exactPayload = Buffer.alloc(315_894, 0x41);
      fs.writeFileSync(legacyTokens, exactPayload);

      const voiceHost = new PluginHost({
        pluginsDirs: [voicePluginsRoot, userPluginsDir],
        pluginDataRoot,
        appVersion: '0.1.0',
        readEnabled: () => true,
        writeEnabled: () => undefined,
      });
      voiceHost.scanAndLoadSync();
      await voiceHost.activateEnabled();

      const migratedTokens = path.join(
        pluginDataRoot,
        'voice-input',
        'voice',
        'models',
        'sensevoice-2024-07-17',
        'tokens.txt',
      );
      expect(fs.existsSync(migratedTokens)).toBe(true);
      expect(fs.statSync(migratedTokens).size).toBe(315_894);
      const st = (await voiceHost.invoke('voice-input', 'status')) as { message: string };
      expect(st.message).not.toContain('不随安装包分发');
      expect(st.message).not.toContain('sherpa-onnx');
      await voiceHost.disposeAll();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('UX-16：辅助用量 turn_id 为空时按 call_id 全局幂等；永久删会话级联清掉本会话辅助用量，不碰全局记录', () => {
    const ctx = createIsolatedTestContext('jsll-aux-cascade-');
    const clock = new MutableClock(Date.parse('2026-11-20T06:00:00.000Z'));
    try {
      const storage = new SqliteStorage({
        dataDir: ctx.dataDir,
        workspaceRoots: [ctx.workspaceDir],
        requireTestMarker: true,
        clock,
      });
      const session = storage.createSession({
        title: '辅助用量级联',
        workspaceRoot: ctx.workspaceDir,
        permissionMode: 'ask',
      });
      const base = {
        role: 'auxiliary' as const,
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
        status: 'completed' as const,
        inputTokens: 10,
        uncachedInputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 15,
        cacheInclusion: 'inclusive' as const,
        outputDurationMs: 10,
        totalDurationMs: 20,
        contextInputTokens: null,
        contextWindowTokens: null,
        createdAt: clock.nowIso(),
      };
      // 全局（无会话）辅助用量：同一 call_id 重复写入只保留一条
      storage.upsertUsageRecord({ ...base, id: 'u_g1', callId: 'call_global', sessionId: null, turnId: null });
      storage.upsertUsageRecord({ ...base, id: 'u_g2', callId: 'call_global', sessionId: null, turnId: null });
      // 会话内辅助用量：turn_id 为空
      storage.upsertUsageRecord({ ...base, id: 'u_s1', callId: 'call_sess', sessionId: session.id, turnId: null });
      expect(storage.listGlobalUsageRecords()).toHaveLength(1);

      const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
      const countBySession = () => {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare('SELECT COUNT(*) AS c FROM usage_records WHERE session_id = ?')
            .get(session.id) as { c: number };
          return Number(row.c);
        } finally {
          db.close();
        }
      };
      expect(countBySession()).toBe(1);

      const result = storage.deleteSession(session.id, true);
      expect(result.deleted).toBe(true);
      expect(countBySession()).toBe(0);
      expect(storage.listGlobalUsageRecords()).toHaveLength(1);
      storage.close();
    } finally {
      ctx.cleanup();
    }
  });

  it('UX-01 / T-25：冷启动后台激活与用户早点麦克风并发触发时，同一插件只激活一次（单飞锁）', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-plugin-singleflight-'));
    try {
      const builtin = path.join(tmpRoot, 'builtin');
      const user = path.join(tmpRoot, 'user');
      const pluginDir = path.join(builtin, 'slow-activate');
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(pluginDir, 'manifest.json'),
        JSON.stringify({
          id: 'slow-activate',
          name: 'Slow',
          version: '1.0.0',
          kind: 'capability',
          slots: ['settings.page'],
          description: 'slow activate probe',
          entry: 'index.mjs',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(pluginDir, 'index.mjs'),
        [
          'let count = 0;',
          'export async function activate() {',
          '  count += 1;',
          '  await new Promise((r) => setTimeout(r, 30));',
          '}',
          'export function getCount() { return count; }',
          '',
        ].join('\n'),
        'utf8',
      );
      const host = new PluginHost({
        pluginsDirs: [builtin, user],
        pluginDataRoot: path.join(tmpRoot, 'plugin-data'),
        appVersion: '0.1.0',
        readEnabled: () => true,
        writeEnabled: () => undefined,
      });
      host.scanAndLoadSync();
      await Promise.all([host.activateEnabled(), host.activateEnabled(), host.activateEnabled()]);
      expect(host.isActivated('slow-activate')).toBe(true);
      expect(await host.invoke('slow-activate', 'getCount')).toBe(1);
      await host.disposeAll();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('UX-02 / UX-18 复核补漏：内部工具名与引擎包名不外露、壁纸上限口径一致、长文本弹窗复制有失败反馈', () => {
    const readRel = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const composer = stripComments(readRel('src/renderer/src/components/chat/Composer.tsx'));
    expect(composer).not.toContain('todo_write');
    expect(composer).toMatch(/longTextCopyState === 'failed'\s*\? t\('chat\.composerCopyFailed'\)/);
    expect(translate('zh-CN', 'chat.composerCopyFailed')).toBe('复制失败，请重试');
    expect(composer).toContain('unwrapLongTextChips(target)');
    const timeline = readRel('src/renderer/src/components/chat/TimelineList.tsx');
    expect(timeline).toMatch(/previewLongTextCopyState === 'failed'\s*\? t\('team\.retryCopy'\)/);
    expect(translate('zh-CN', 'team.retryCopy')).toBe('复制失败，请重试');
    const transcriber = stripComments(readRel('plugins/voice-input/transcriber.mjs'));
    expect(transcriber).not.toMatch(/Error\(\s*'[^']*sherpa-onnx-node/);
    const settings = readRel('src/renderer/src/components/settings/sections/AppearanceSettingsPane.tsx');
    expect(settings).toContain("t('settings.a.appearance.wallpaperRequirementsHint')");
    const wallpaperHint = translate('zh-CN', 'settings.a.appearance.wallpaperRequirementsHint');
    expect(wallpaperHint).toContain('文件不超过 16 MiB');
    expect(wallpaperHint).not.toContain('文件不超过 2 MiB');
  });

  it('UX-02 / UX-05 / UX-06 / UX-07 / UX-09 / UX-10 / UX-12 / UX-18：字体、排版、去注释与复制反馈门禁', () => {
    const readRel = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    const tokens = readRel('src/renderer/src/styles/tokens.css');
    expect(tokens).toContain('--font-sans: var(--font-sans-default);');
    expect(tokens).toMatch(/--font-sans-default:\s*"Inter",\s*"Microsoft YaHei UI"/);
    expect(tokens).not.toMatch(/misans\.css/i);

    const css = readRel('src/renderer/src/styles/app.css');
    const editorBlock = css.match(/\.inline-markdown-editor\s*\{[^}]*\}/)?.[0] ?? '';
    expect(editorBlock).not.toContain('max-height');
    expect(editorBlock).not.toContain('overflow-y');
    expect(css).toMatch(/\.inline-markdown-editor\s+ul\s*\{[^}]*list-style-type:\s*disc/);
    expect(css).toMatch(/\.inline-markdown-editor\s+ol\s*\{[^}]*list-style-type:\s*decimal/);
    const topbarBlock = css.match(/\.window-topbar,\s*\.window-topbar-left\s*\{[^}]*\}/)?.[0] ?? '';
    expect(topbarBlock).not.toContain('padding-top: 0');
    expect(topbarBlock).not.toContain('padding-bottom: 0');
    expect(topbarBlock).toContain('height: var(--topbar-h)');
    expect(readRel('src/renderer/src/components/chat/ChatHeader.tsx')).not.toContain('py-1.5');

    const composer = stripComments(readRel('src/renderer/src/components/chat/Composer.tsx'));
    expect(composer).not.toContain('润色（结果先预览，确认后替换）');
    expect(composer).not.toContain('当前构建未做 OS 隔离');
    expect(composer).not.toContain('请先发送一条消息建立会话，再使用润色');
    expect(composer).not.toContain('粘贴内容较长：当前版本不会自动折叠');

    const voicePanel = stripComments(readRel('src/renderer/src/components/chat/VoicePanel.tsx'));
    expect(voicePanel).not.toContain('不随安装包分发');
    expect(voicePanel).not.toContain('录音不会上传');

    const pluginsPane = stripComments(readRel('src/renderer/src/components/settings/PluginsPane.tsx'));
    expect(pluginsPane).not.toContain('本批只支持');
    expect(pluginsPane).not.toContain('不随安装包分发');

    const toolModels = stripComments(readRel('src/renderer/src/components/settings/ToolModelSettingsPane.tsx'));
    expect(toolModels).not.toContain('不随产品分发');
    expect(toolModels).not.toContain('不会伪装成可用');

    const voiceManifest = readRel('plugins/voice-input/manifest.json');
    expect(voiceManifest).not.toContain('不随安装包分发');

    const builderYml = readRel('electron-builder.yml');
    expect(builderYml).toContain('extraResources:');
    expect(builderYml).toContain('plugins/voice-input');

    const newSession = readRel('src/renderer/src/components/chat/NewSessionView.tsx');
    expect(newSession).not.toContain('resolveGreeting');
    expect(newSession).toContain('huaxin-hero-canvas');
    expect(newSession).toContain('huaxin-emblem-light');
    expect(newSession).toContain('huaxin-emblem-dark');
    expect(css).toMatch(/@media \(max-height: 560px\)\s*\{\s*\.huaxin-hero-stage\s*\{\s*display: none/);
    expect(newSession).toContain('huaxin-hero-stage');
    // 工作目录行随 B3-2 加了换行与间距（独立 Worktree 入口同排），左对齐契约不变。
    expect(newSession).toContain('flex justify-start flex-wrap items-center gap-2');

    const msgActions = readRel('src/renderer/src/components/chat/MessageActions.tsx');
    const userMsgActions = readRel('src/renderer/src/components/chat/UserMessageActions.tsx');
    for (const actions of [msgActions, userMsgActions]) {
      expect(actions).toMatch(/copyState === 'failed'\s*\?\s*\(\s*<span role="status"[^>]*>\s*\{t\('team\.messageCopyFailed'\)\}/);
    }
    expect(translate('zh-CN', 'team.messageCopyFailed')).toBe('复制失败');
    expect(userMsgActions).toContain('unwrapLongTextChips');
  });

  it('Waves 1–3 真机止血、页签自由拖拽多窗与活资源管理器全量契约门禁（UX-19 ~ UX-27 / Wave 2 / Wave 3）', () => {
    const readRel = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    // 1. UX-19：Electron 44 V8 外部缓冲区防护 vad.front(false) + 识别器单例缓存 + 底栏原位极简录制条
    const transcriber = stripComments(readRel('plugins/voice-input/transcriber.mjs'));
    expect(transcriber).toContain('vad.front(false)');
    expect(transcriber).not.toMatch(/vad\.front\(\s*\)/);
    expect(transcriber).toContain('resetTranscriberCache');

    const voiceButton = readRel('src/renderer/src/components/chat/ComposerVoiceButton.tsx');
    const composerVoice = readRel('src/renderer/src/components/chat/Composer.tsx');
    expect(composerVoice).toContain('<ComposerVoiceButton');
    expect(composerVoice).toContain('<VoicePanel');
    expect(composerVoice).not.toContain('<VoiceInlineRecorder');
    expect(voiceButton).toContain('aria-label={label}');
    expect(voiceButton).toContain("t('workbench.voiceStopRecording')");
    expect(voiceButton).toContain("event.key !== 'Escape'");

    // 2. UX-20：长文本浮窗内部滚动不触发自动关闭
    const inlineEditor = readRel('src/renderer/src/components/chat/inline-markdown-editor.ts');
    expect(inlineEditor).toContain('this.popoverEl?.contains');

    // 3. UX-21 & UX-22：专属《实施计划待确认》审阅卡片 + 写/改文件 30 行内联 Diff 预览
    const planTools = readRel('src/core/tools/plan-tools.ts');
    expect(planTools).toContain('---PLAN_MARKDOWN---');
    expect(planTools).toContain("approved: false");

    const fileTools = readRel('src/core/tools/file-tools.ts');
    expect(fileTools).toContain('---FILE_PREVIEW---');

    const approvalBanner = readRel('src/renderer/src/components/chat/ApprovalBanner.tsx');
    expect(approvalBanner).toContain("{t('chat.approvalPlanTitle')}");
    expect(translate('zh-CN', 'chat.approvalPlanTitle')).toBe('实施计划待确认');
    expect(approvalBanner).toContain("{t('chat.approvalApprovePlan')}");
    expect(translate('zh-CN', 'chat.approvalApprovePlan')).toBe('批准并开始执行');
    expect(approvalBanner).toContain("{t('chat.approvalApprovePlanWithGoal')}");
    expect(translate('zh-CN', 'chat.approvalApprovePlanWithGoal')).toBe('批准并按目标持续推进');
    expect(approvalBanner).toContain('approve_with_goal');
    expect(approvalBanner).toContain("{t('chat.approvalRequestChanges')}");
    expect(translate('zh-CN', 'chat.approvalRequestChanges')).toBe('提修改意见');
    expect(approvalBanner).toContain("{t('chat.approvalDeferPlan')}");
    expect(translate('zh-CN', 'chat.approvalDeferPlan')).toBe('暂不执行');
    expect(approvalBanner).toContain('---FILE_PREVIEW---');

    // 4. UX-23 & UX-26：打开设置隐藏内置浏览器原生视图 + 拒绝审批不弹顶部红条 + 6s 自动消散
    const appTsx = readRel('src/renderer/src/hooks/useThemeAndWindowSync.ts');
    expect(appTsx).toContain('setVisible(page.pageId, false)');
    expect(readRel('src/renderer/src/services/app-session-helpers.ts')).toContain('APPROVAL_DENIED');
    expect(appTsx).toContain('6_000');

    // 5. UX-24：网页元素评论插入干净 Markdown 引用块
    const browserPane = readRel('src/renderer/src/components/workbench/BrowserPane.tsx');
    expect(browserPane).toContain('> 网页引用');

    // 6. UX-25：GenUI 表格 col.label 兜底 + 表单输入 onChange 实时解锁提交
    const renderNode = readRel('src/renderer/src/components/genui/RenderNode.tsx');
    expect(renderNode).toContain('col.label');
    const forms = readRel('src/renderer/src/components/genui/Forms.tsx');
    expect(forms).toContain('if (!secret && id) ctx.setField(id, next);');

    // 7. 时间线文件变更按 path 去重，计划与目标由输入区命令控制，数据页保护内部信息。
    const timeline = readRel('src/renderer/src/components/chat/TimelineList.tsx');
    expect(timeline).toContain('uniquePaths');
    const composer = readRel('src/renderer/src/components/chat/Composer.tsx');
    expect(composer).not.toContain("label={t('chat.composerExitPlan')}");
    expect(composer).not.toContain('title="清空待办"');
    expect(composer).not.toContain("label={t('chat.composerDisableGoal')}");
    expect(composer).not.toContain('jsll:attach-file-to-chat');
    expect(composer).toContain('registerAttachmentTarget(sessionId,');
    const settings = stripComments(readRel('src/renderer/src/components/settings/sections/DataSettingsPane.tsx'));
    expect(settings).toContain("t('settings.a.data.credentialEncryption')");
    expect(translate('zh-CN', 'settings.a.data.credentialEncryption')).toContain('桌面端凭证使用系统级加密存储');
    expect(settings).toContain("t('settings.a.data.commandPermissions')");
    expect(translate('zh-CN', 'settings.a.data.commandPermissions')).toContain('命令以当前登录用户的权限运行');

    // 8. Wave 2：Chrome/WPS 式页签拖拽排序、拖出独立、主窗口不留残影与占位卡、独立窗 × 直接关闭页签
    const rightWorkbench = readRel('src/renderer/src/components/workbench/RightWorkbench.tsx');
    expect(rightWorkbench).toContain('WORKBENCH_TAB_DRAG_MIME');
    expect(rightWorkbench).not.toContain('<DetachedPlaceholder');
    const layoutStore = readRel('src/main/workbench-layout-store.ts');
    expect(layoutStore).toContain('reorder-tab');
    const windowRegistry = readRel('src/main/window-registry.ts');
    expect(windowRegistry).toContain("type: 'close-tab'");
    expect(windowRegistry).toContain("command.type === 'add-tab'");
    const detachedWindow = readRel('src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx');
    expect(detachedWindow).toContain('onDismiss={() => setError(null)}');
    expect(detachedWindow).toContain('workbenchRestoreChange');

    // 9. Wave 3：活资源管理器 4 顶栏按钮 + 右键菜单 + 7 个文件管理 IPC + Markdown 富文本预览 + 媒体/二进制预览
    const explorerPane = readRel('src/renderer/src/components/workbench/ExplorerPane.tsx');
    expect(explorerPane).toContain("t('workbench.explorerNewFile')");
    expect(translate('zh-CN', 'workbench.explorerNewFile')).toBe('新建文件');
    expect(explorerPane).toContain("t('workbench.explorerNewFolder')");
    expect(translate('zh-CN', 'workbench.explorerNewFolder')).toBe('新建文件夹');
    expect(explorerPane).toContain("t('workbench.explorerRefresh')");
    expect(translate('zh-CN', 'workbench.explorerRefresh')).toBe('刷新文件树');
    expect(explorerPane).toContain("t('workbench.explorerCollapseAll')");
    expect(translate('zh-CN', 'workbench.explorerCollapseAll')).toBe('全部折叠');
    expect(explorerPane).toContain("t('workbench.explorerAttachFile')");
    expect(translate('zh-CN', 'workbench.explorerAttachFile')).toBe('添加到当前对话');
    expect(explorerPane).toContain("t('workbench.openInSystemApp')");
    expect(translate('zh-CN', 'workbench.openInSystemApp')).toBe('用系统默认程序打开');
    expect(explorerPane).toContain("t('workbench.revealInExplorer')");
    expect(translate('zh-CN', 'workbench.revealInExplorer')).toBe('在文件资源管理器中显示');

    const editorPane = readRel('src/renderer/src/components/workbench/EditorPane.tsx');
    expect(editorPane).toContain('WorkbenchMediaPreviewView');
    expect(editorPane).toContain('MilkdownMarkdownEditor');
    expect(readRel('src/renderer/src/components/workbench/MilkdownMarkdownEditor.tsx')).toContain('SafeTextRenderer');

    const ipcChannels = readRel('src/host/ipc-channels.ts');
    expect(ipcChannels).toContain('workbench:createFile');
    expect(ipcChannels).toContain('workbench:createDir');
    expect(ipcChannels).toContain('workbench:renamePath');
    expect(ipcChannels).toContain('workbench:trashPath');
    expect(ipcChannels).toContain('workbench:revealInFolder');
    expect(ipcChannels).toContain('workbench:openExternalPath');
    expect(ipcChannels).toContain('workbench:readMediaPreview');
  });

  it('Plan+Goal 正交协同与体验收口：横向滚轮、窄窗避让、运行时停止和引导按钮、终端纯净顶栏与双批准审阅卡门禁', () => {
    const readRel = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    // 1. 全站 5 处横向页签/导航条接入 horizontal-wheel 并隐藏水平滑块
    const wheelUtilPath = path.join(
      process.cwd(),
      'src/renderer/src/utils/horizontal-wheel.ts',
    );
    expect(fs.existsSync(wheelUtilPath)).toBe(true);
    expect(readRel('src/renderer/src/styles/app.css')).toContain('.no-scrollbar-x');

    expect(readRel('src/renderer/src/components/workbench/RightWorkbench.tsx')).toContain('<Tabs');
    for (const rel of [
      'src/renderer/src/components/settings/sections/SettingsNavigation.tsx',
      'src/renderer/src/components/ui/Tabs.tsx',
      'src/renderer/src/components/workbench/EditorPane.tsx',
      'src/renderer/src/components/workbench/BrowserPane.tsx',
      'src/renderer/src/components/genui/RenderNode.tsx',
    ]) {
      const content = readRel(rel);
      expect(content, `${rel} 应接入 handleHorizontalWheel`).toContain('handleHorizontalWheel');
      expect(content, `${rel} 应使用 no-scrollbar-x`).toContain('no-scrollbar-x');
    }

    // 2. 设置页顶栏与原生按钮同层，界面只占一层高度
    const settings = readRel('src/renderer/src/components/settings/SettingsOverlay.tsx');
    expect(settings).toContain('<SettingsNavigation');
    expect(settings).toContain('data-window-controls');
    expect(readRel('src/renderer/src/styles/app.css')).toContain('.window-topbar[data-window-controls]');
    expect(readRel('src/renderer/src/main.tsx')).toContain('fallbackHeader={<WindowFrame');

    // 3. 输入台运行态保留停止与引导按钮，计划和目标在发送时解析。
    const composer = stripComments(readRel('src/renderer/src/components/chat/Composer.tsx'));
    expect(composer).not.toContain('queueNotice');
    expect(composer).not.toContain('aria-label="插话"');
    expect(composer).not.toMatch(/>\s*插话\s*</);
    expect(composer).toMatch(/isRunning\s*\?\s*\(\s*<IconButton\s+label=\{t\('chat\.composerStop'\)\}/);
    expect(translate('zh-CN', 'chat.composerStop')).toBe('停止生成');
    expect(composer).toMatch(/isRunning\s*&&\s*canQueue\s*\?\s*\(\s*<IconButton\s+label=\{t\('chat\.composerSendSteer'\)\}/);
    expect(translate('zh-CN', 'chat.composerSendSteer')).toMatch(/^发送引导/);
    expect(composer).toContain('<ArrowUp');
    expect(composer).toContain('<Square');
    expect(composer).toContain('goalContinuationEnabled');
    expect(composer).toContain('onGoalContinuationEnabledChange');
    expect(composer).not.toContain("label={t('chat.composerExitPlan')}");
    expect(composer).not.toContain('title="清空待办"');
    expect(composer).not.toContain("label={t('chat.composerDisableGoal')}");
    const sendPipeline = readRel('src/renderer/src/hooks/useComposerPipeline.ts');
    expect(sendPipeline).toContain('goalAfterPlan = intent.planForTurn && intent.goal');

    // 4. 终端顶栏移除研发期免责警示语
    const terminal = stripComments(
      readRel('src/renderer/src/components/workbench/TerminalPane.tsx'),
    );
    expect(terminal).not.toContain('仅手动输入');
    expect(terminal).not.toContain('无系统隔离');

    // 5. 计划审阅卡支持双批准按钮（普通执行 + 按目标持续推进）
    const approvalBanner = readRel('src/renderer/src/components/chat/ApprovalBanner.tsx');
    expect(approvalBanner).toContain("{t('chat.approvalApprovePlan')}");
    expect(translate('zh-CN', 'chat.approvalApprovePlan')).toBe('批准并开始执行');
    expect(approvalBanner).toContain("{t('chat.approvalApprovePlanWithGoal')}");
    expect(translate('zh-CN', 'chat.approvalApprovePlanWithGoal')).toBe('批准并按目标持续推进');
    expect(approvalBanner).toContain('approve_with_goal');
  });

  it('主副窗单层顶栏、实化细线、1.5px 输入台描边与胶囊分态光圈契约', () => {
    const readRel = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

    const mainTsx = readRel('src/renderer/src/main.tsx');
    expect(mainTsx).toContain('fallbackHeader={<WindowFrame');
    expect(mainTsx).toContain('<ErrorBoundary');
    expect(mainTsx).toContain('app-shell-viewport');

    const settingsOverlay = readRel('src/renderer/src/components/settings/SettingsOverlay.tsx');
    expect(settingsOverlay).toContain('data-window-controls');
    expect(settingsOverlay).not.toContain('pr-[var(--window-controls-inset)]');

    for (const paneRel of [
      'src/renderer/src/components/settings/CommandsSettingsPane.tsx',
      'src/renderer/src/components/settings/HooksSettingsPane.tsx',
      'src/renderer/src/components/settings/McpSettingsPane.tsx',
      'src/renderer/src/components/settings/ModelSettingsPane.tsx',
      'src/renderer/src/components/settings/SkillsSettingsPane.tsx',
      'src/renderer/src/components/settings/SubagentSettingsPane.tsx',
    ]) {
      expect(readRel(paneRel), `${paneRel} 不再重复留出三键右侧内边距`).not.toContain(
        'pr-[var(--window-controls-inset)]',
      );
    }

    expect(readRel('src/renderer/src/components/ui/Dialog.tsx')).toContain(
      'top-[var(--topbar-h)]',
    );
    expect(readRel('src/renderer/src/components/chat/AttachmentPreview.tsx')).toContain(
      'top-[var(--topbar-h)]',
    );
    expect(readRel('src/renderer/src/App.tsx')).toContain('top-[var(--topbar-h)]');
    const detached = readRel('src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx');
    expect(detached).toContain('h-full w-full');
    expect(detached).not.toContain('h-screen w-screen');

    const sidePanelSource = readRel('src/renderer/src/components/chat/SideConversationPanel.tsx');
    const sidePanelSf = ts.createSourceFile(
      'SideConversationPanel.tsx',
      sidePanelSource,
      ts.ScriptTarget.ESNext,
      true,
    );
    const collectSetOffsetCalls = (rootNode: ts.Node): ts.CallExpression[] => {
      const calls: ts.CallExpression[] = [];
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'setOffset'
        ) {
          calls.push(node);
        }
        ts.forEachChild(node, visit);
      };
      visit(rootNode);
      return calls;
    };
    const isFrameHeightProp = (prop: ts.ObjectLiteralElementLike): boolean =>
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === 'frameHeight' &&
      ts.isCallExpression(prop.initializer) &&
      ts.isIdentifier(prop.initializer.expression) &&
      prop.initializer.expression.text === 'readWindowFrameHeight';
    const assertAllSetOffsetClamped = (handlerNode: ts.Node | undefined, label: string) => {
      expect(handlerNode, `${label} 必须存在于 AST`).toBeDefined();
      const calls = collectSetOffsetCalls(handlerNode!);
      expect(calls.length, `${label} 必须通过 setOffset 更新偏移`).toBeGreaterThanOrEqual(1);
      for (const call of calls) {
        const arg = call.arguments[0];
        expect(
          Boolean(
            arg &&
              ts.isCallExpression(arg) &&
              arg.expression.getText(sidePanelSf) === 'clampFloatingPanelOffset' &&
              arg.arguments[0] &&
              ts.isObjectLiteralExpression(arg.arguments[0]) &&
              arg.arguments[0].properties.some(isFrameHeightProp),
          ),
          `${label} 中每次 setOffset 都必须经 clampFloatingPanelOffset 且传入 frameHeight: readWindowFrameHeight()`,
        ).toBe(true);
      }
    };

    let dragMoveInit: ts.Node | undefined;
    let dragKeyDownInit: ts.Node | undefined;
    const visitSidePanelAst = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'onMove' &&
        node.initializer &&
        node.initializer.getText(sidePanelSf).includes('dragStateRef.current')
      ) {
        dragMoveInit = node.initializer;
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties;
        const ariaAttr = attrs.find(
          (attr) =>
            ts.isJsxAttribute(attr) &&
            attr.name.getText(sidePanelSf) === 'aria-label' &&
            attr.initializer &&
            attr.initializer.getText(sidePanelSf) === "{t('chat.sideMove')}",
        );
        if (ariaAttr) {
          const onKeyDownAttr = attrs.find(
            (attr): attr is ts.JsxAttribute =>
              ts.isJsxAttribute(attr) && attr.name.getText(sidePanelSf) === 'onKeyDown',
          );
          if (onKeyDownAttr?.initializer && ts.isJsxExpression(onKeyDownAttr.initializer)) {
            dragKeyDownInit = onKeyDownAttr.initializer.expression;
          }
        }
      }
      ts.forEachChild(node, visitSidePanelAst);
    };
    visitSidePanelAst(sidePanelSf);
    assertAllSetOffsetClamped(dragMoveInit, 'SideConversationPanel 鼠标拖拽 onMove');
    assertAllSetOffsetClamped(dragKeyDownInit, 'SideConversationPanel 键盘方向键 onKeyDown');
    expect(translate('zh-CN', 'chat.sideMove')).toBe('拖动侧边对话位置，可用方向键移动');
    expect(sidePanelSource).not.toContain('-start.baseTop + PANEL_MARGIN');
    expect(sidePanelSource).not.toContain('-baseTop + PANEL_MARGIN');

    const explorerSource = readRel('src/renderer/src/components/workbench/ExplorerPane.tsx');
    const explorerSf = ts.createSourceFile(
      'ExplorerPane.tsx',
      explorerSource,
      ts.ScriptTarget.ESNext,
      true,
    );
    let contextMenuHandler: ts.Node | undefined;
    let menuHasMaxHeightAndScroll = false;
    let menuHasContextRef = false;
    let scrollDismissGuardsInside = false;
    let mouseDownGuardsInside = false;
    let menuUsesPortalOutOfWorkbench = false;
    let resizeReclampsMenu = false;
    let hasLayoutRemeasureMenu = false;
    let hasMeasureMenuHelper = false;
    const visitExplorerAst = (node: ts.Node) => {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name?.text === 'measureExplorerContextMenuSize' &&
        node.getText(explorerSf).includes('scrollHeight') &&
        node.getText(explorerSf).includes('offsetHeight')
      ) {
        hasMeasureMenuHelper = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(explorerSf) === 'useLayoutEffect' &&
        node.getText(explorerSf).includes('contextMenuRef.current') &&
        node.getText(explorerSf).includes('computeExplorerContextMenuPosition') &&
        node.getText(explorerSf).includes('menuHeight:')
      ) {
        hasLayoutRemeasureMenu = true;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'handleContextMenuNode'
      ) {
        contextMenuHandler = node.initializer;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'onScroll' &&
        node.initializer &&
        node.initializer.getText(explorerSf).includes('isEventInsideContextMenu') &&
        node.initializer.getText(explorerSf).includes('return')
      ) {
        scrollDismissGuardsInside = true;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'onMouseDown' &&
        node.initializer &&
        node.initializer.getText(explorerSf).includes('isEventInsideContextMenu') &&
        node.initializer.getText(explorerSf).includes('return')
      ) {
        mouseDownGuardsInside = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(explorerSf) === 'createPortal' &&
        node.arguments.length >= 2 &&
        node.arguments[0]!.getText(explorerSf).includes('contextMenuNode') &&
        node.arguments[1]!.getText(explorerSf).includes('portalContainer') &&
        node.arguments[1]!.getText(explorerSf).includes('document.body')
      ) {
        menuUsesPortalOutOfWorkbench = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(explorerSf) === 'window.addEventListener' &&
        node.arguments[0]?.getText(explorerSf).includes('resize') &&
        node.parent &&
        node.parent.parent?.getText(explorerSf).includes('computeExplorerContextMenuPosition')
      ) {
        resizeReclampsMenu = true;
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties;
        const isExplorerMenu = attrs.some(
          (attr) =>
            ts.isJsxAttribute(attr) &&
            attr.name.getText(explorerSf) === 'aria-label' &&
            attr.initializer?.getText(explorerSf).includes('workbench.explorerContextMenu'),
        );
        if (isExplorerMenu) {
          const text = node.getText(explorerSf);
          if (text.includes('contextMenu.maxHeight') && text.includes('overflow-y-auto')) {
            menuHasMaxHeightAndScroll = true;
          }
          if (text.includes('ref={contextMenuRef}')) {
            menuHasContextRef = true;
          }
        }
      }
      ts.forEachChild(node, visitExplorerAst);
    };
    visitExplorerAst(explorerSf);
    expect(contextMenuHandler, 'ExplorerPane 必须存在 handleContextMenuNode').toBeDefined();
    let foundComputeCallWithFrameHeight = false;
    const visitMenuHandler = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(explorerSf) === 'computeExplorerContextMenuPosition' &&
        node.arguments[0] &&
        ts.isObjectLiteralExpression(node.arguments[0]) &&
        node.arguments[0].properties.some(isFrameHeightProp)
      ) {
        foundComputeCallWithFrameHeight = true;
      }
      ts.forEachChild(node, visitMenuHandler);
    };
    visitMenuHandler(contextMenuHandler!);
    expect(
      foundComputeCallWithFrameHeight,
      'handleContextMenuNode 必须调用 computeExplorerContextMenuPosition 并传入 frameHeight: readWindowFrameHeight()',
    ).toBe(true);
    expect(menuHasMaxHeightAndScroll, '资源管理器右键菜单必须限制 maxHeight 并启用 overflow-y-auto').toBe(
      true,
    );
    expect(menuHasContextRef, '资源管理器右键菜单必须挂载 contextMenuRef').toBe(true);
    expect(scrollDismissGuardsInside, 'ExplorerPane capture scroll 监听必须放行菜单内部滚动').toBe(true);
    expect(mouseDownGuardsInside, 'ExplorerPane window mousedown 监听必须放行传送门菜单内部点击').toBe(true);
    expect(explorerSource).toContain("from 'react-dom'");
    expect(explorerSource).toContain('PortalContainerContext');
    expect(
      menuUsesPortalOutOfWorkbench,
      'ExplorerPane 右键菜单必须通过 createPortal 逃逸 backdrop-filter 容器',
    ).toBe(true);
    expect(
      resizeReclampsMenu,
      'ExplorerPane 必须在打开右键菜单时监听 window resize 并重限菜单位置与高度',
    ).toBe(true);
    expect(
      hasMeasureMenuHelper && hasLayoutRemeasureMenu,
      'ExplorerPane 必须通过 useLayoutEffect 读取 contextMenuRef.current 实际 scrollHeight/offsetHeight 并以 menuHeight 重算坐标与剩余 maxHeight',
    ).toBe(true);

    const selectionSource = readRel('src/renderer/src/components/chat/MessageSelectionPopover.tsx');
    const selectionSf = ts.createSourceFile(
      'MessageSelectionPopover.tsx',
      selectionSource,
      ts.ScriptTarget.ESNext,
      true,
    );
    let selectionPassesFrameHeight = false;
    let selectionDismissesOnResize = false;
    let selectionCancelsTimerOnResize = false;
    let selectionRemovesResizeListener = false;
    const visitSelectionAst = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(selectionSf) === 'computeSelectionPopoverPosition' &&
        node.arguments.length >= 4 &&
        ts.isCallExpression(node.arguments[3]) &&
        node.arguments[3].expression.getText(selectionSf) === 'readWindowFrameHeight'
      ) {
        selectionPassesFrameHeight = true;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'handleResize' &&
        node.initializer &&
        node.initializer.getText(selectionSf).includes('cancelScheduledEvaluation()') &&
        node.initializer.getText(selectionSf).includes('dismissedSelectionRef.current') &&
        node.initializer.getText(selectionSf).includes('setPopover(null)')
      ) {
        selectionCancelsTimerOnResize = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(selectionSf) === 'window.addEventListener' &&
        node.arguments[0]?.getText(selectionSf).includes('resize') &&
        node.parent &&
        node.parent.parent?.getText(selectionSf).includes('setPopover(null)')
      ) {
        selectionDismissesOnResize = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(selectionSf) === 'window.removeEventListener' &&
        node.arguments[0]?.getText(selectionSf).includes('resize')
      ) {
        selectionRemovesResizeListener = true;
      }
      ts.forEachChild(node, visitSelectionAst);
    };
    visitSelectionAst(selectionSf);
    expect(
      selectionPassesFrameHeight,
      'MessageSelectionPopover 实时定位必须向 computeSelectionPopoverPosition 传入 readWindowFrameHeight()',
    ).toBe(true);
    expect(
      selectionDismissesOnResize && selectionCancelsTimerOnResize && selectionRemovesResizeListener,
      'MessageSelectionPopover 打开后必须在 window resize 时调用 cancelScheduledEvaluation() 与 setPopover(null) 收起并在清理阶段卸载监听',
    ).toBe(true);

    const hostBridgeSource = readRel('src/renderer/src/services/host-bridge.ts');
    const hostBridgeSf = ts.createSourceFile(
      'host-bridge.ts',
      hostBridgeSource,
      ts.ScriptTarget.ESNext,
      true,
    );
    let hydrateFnText = '';
    const visitHostBridgeAst = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'hydrateNewSessionDraftFromHost') {
        hydrateFnText = node.getText(hostBridgeSf);
      }
      ts.forEachChild(node, visitHostBridgeAst);
    };
    visitHostBridgeAst(hostBridgeSf);
    expect(hydrateFnText.length).toBeGreaterThan(0);
    expect(
      hydrateFnText.includes('localStorage.setItem'),
      'host-bridge.ts hydrateNewSessionDraftFromHost 只做纯净宿主读取，禁止在回调返回前偷写 localStorage.setItem',
    ).toBe(false);

    const appSource = [
      'App.tsx', 'hooks/useSessionController.ts', 'hooks/useComposerDrafts.ts', 'hooks/useComposerPipeline.ts',
    ].map((file) => readRel('src/renderer/src/' + file)).join('\n');
    expect(appSource).toContain('loadInitialActiveSessionId()');
    expect(appSource).toContain('persistActiveSessionId(activeSessionId)');
    expect(appSource).toContain('loadInitialActiveProjectId()');
    expect(appSource).toContain('resolveInitActiveProjectId(');
    expect(appSource).toContain('loadInitialNewSessionDraft()');
    expect(appSource).toContain('setLiveFullNewSessionDraftSnapshot(');
    expect(readRel('src/renderer/src/services/initial-send-recovery.ts')).toContain('getLiveNewSessionDraftSnapshot()');
    expect(appSource).toContain('newSessionDraftPendingFlushRef.current');
    expect(appSource).toContain('saveNewSessionDraft(newSessionDraftRef.current)');
    expect(appSource).toContain('setLiveSessionDraftSnapshot(');
    expect(appSource).toContain('sessionDraftCoordinatorRef.current');
    expect(appSource).toContain('createSessionDraftFlushCoordinator');
    expect(appSource).toContain('loadInitialSessionDrafts');
    expect(appSource).toContain('resolveRootPendingDraftProvider');
    expect(appSource).toContain('setLivePendingInitialDraftSeed');
    expect(appSource).toContain('reconcilePendingInitialDraft');
    const appSf = ts.createSourceFile('App.tsx', appSource, ts.ScriptTarget.ESNext, true);
    let hasSyncPersistActiveSessionWrapper = false;
    let hasSyncNewSessionDraftRef = false;
    let hasHydrateClearedSnapshotGuard = false;
    let hasHydrateExplicitCacheCall = false;
    let hasEmptyColdStartNewDraftInit = false;
    let hasPerSessionFlushCoordinatorSchedule = false;
    let hasUnmountCoordinatorFlush = false;
    const visitAppAst = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'setActiveSessionId' &&
        node.initializer &&
        node.initializer.getText(appSf).includes('persistActiveSessionId(next)') &&
        node.initializer.getText(appSf).includes('setActiveSessionIdState(next)')
      ) {
        hasSyncPersistActiveSessionWrapper = true;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'handleNewSessionDraftChange' &&
        node.initializer &&
        node.initializer.getText(appSf).includes('newSessionDraftRef.current = next;')
      ) {
        hasSyncNewSessionDraftRef = true;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'handleActiveDraftChange' &&
        node.initializer &&
        node.initializer.getText(appSf).includes('sessionDraftCoordinatorRef.current.scheduleSave')
      ) {
        hasPerSessionFlushCoordinatorSchedule = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(appSf) === 'sessionDraftCoordinatorRef.current.flushPendingOnUnmount'
      ) {
        hasUnmountCoordinatorFlush = true;
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isArrayBindingPattern(node.name) &&
        node.name.elements[0]?.getText(appSf) === 'newSessionDraft' &&
        node.initializer &&
        node.initializer.getText(appSf).includes('if (initial.length > 0)')
      ) {
        hasEmptyColdStartNewDraftInit = true;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(appSf).includes('hydrateNewSessionDraftFromHost') &&
        node.parent &&
        node.parent.getText(appSf).includes('hasLiveFullNewSessionDraftSnapshot()')
      ) {
        hasHydrateClearedSnapshotGuard = true;
        if (node.parent.getText(appSf).includes('cacheHydratedNewSessionDraft(hydrated)')) {
          hasHydrateExplicitCacheCall = true;
        }
      }
      ts.forEachChild(node, visitAppAst);
    };
    visitAppAst(appSf);
    expect(
      hasSyncPersistActiveSessionWrapper,
      'App.tsx setActiveSessionId 必须同步调用 persistActiveSessionId(next)，避免切会话未提交前崩溃恢复旧会话',
    ).toBe(true);
    expect(
      hasSyncNewSessionDraftRef,
      'App.tsx handleNewSessionDraftChange 必须同步写入 newSessionDraftRef.current = next',
    ).toBe(true);
    expect(
      hasPerSessionFlushCoordinatorSchedule && hasUnmountCoordinatorFlush,
      'App.tsx 多会话草稿防抖与卸载刷新必须走 sessionDraftCoordinatorRef 独立调度与卸载刷盘',
    ).toBe(true);
    expect(
      hasHydrateClearedSnapshotGuard,
      'App.tsx hydrateNewSessionDraftFromHost 必须受 hasLiveFullNewSessionDraftSnapshot() 保护，避免复活已清空草稿',
    ).toBe(true);
    expect(
      hasHydrateExplicitCacheCall,
      'App.tsx hydrateNewSessionDraftFromHost 确认结果仍有效后必须显式调用 cacheHydratedNewSessionDraft(hydrated)',
    ).toBe(true);
    expect(
      hasEmptyColdStartNewDraftInit,
      'App.tsx newSessionDraft 初始化仅在 initial.length > 0 时写入全量快照，保持冷启动空态可正常回填',
    ).toBe(true);

    const railSource = readRel('src/renderer/src/components/chat/ComposerTwinRail.tsx');
    expect(railSource).toContain('resolveCapsuleVisualState({');
    expect(railSource).toContain('data-twin-rail-status={statusTone}');
    expect(railSource).toContain('data-twin-rail-pending="true"');

    const mainSource = readRel('src/renderer/src/main.tsx');
    expect(mainSource).toContain('getPendingDraft={resolveRootPendingDraftProvider(detached)}');

    const mainWindow = readRel('src/main/desktop-lifecycle.ts');
    const winReg = readRel('src/main/window-registry.ts');
    const chrome = readRel('src/main/window-chrome.ts');
    expect(chrome).toContain('main: 39, detached: 37');
    expect(mainWindow).toContain("getWindowChromeOptions('main'");
    expect(winReg).toContain("getWindowChromeOptions('detached'");
    expect(chrome).toContain('nativeTheme.shouldUseDarkColors');

    const tokens = readRel('src/renderer/src/styles/tokens.css');
    expect(tokens).toContain('--topbar-h: 40px;');
    expect(tokens).toContain('--topbar-h: 38px;');
    expect(tokens).toContain('--bg-window-frame: var(--pack-island);');
    // 边框强度不锁死 RGB 通道与旧数值，只要求「细线有下限、强边框明显强于细线」，避免以后又把轮廓调没。
    const hairline = tokens.match(/--border-hairline: rgba\(\d+, \d+, \d+, ([\d.]+)\);/)?.[1];
    const strong = tokens.match(/--border-strong: rgba\(\d+, \d+, \d+, ([\d.]+)\);/)?.[1];
    expect(hairline, '--border-hairline 浅色定义').toBeDefined();
    expect(strong, '--border-strong 浅色定义').toBeDefined();
    expect(Number(hairline)).toBeGreaterThanOrEqual(0.14);
    expect(Number(strong)).toBeGreaterThan(Number(hairline));
    expect(Number(strong)).toBeGreaterThanOrEqual(0.24);
    expect(tokens).toContain('--composer-border:');
    expect(tokens).toContain('--composer-border-focus:');

    const css = readRel('src/renderer/src/styles/app.css');
    expect(css).toContain('border: 1.5px solid var(--composer-border);');
    expect(css).toContain('border-color: var(--composer-border-focus);');
    expect(css).not.toMatch(/\.window-frame\s*\{/);
    expect(css).toContain('.window-topbar[data-window-controls]');
    expect(css).toContain('.composer-twin-rail-main[data-twin-rail-status="running"]');
    expect(css).toContain('.composer-twin-rail-main[data-twin-rail-status="attention"]');
    expect(css).toContain('.composer-twin-rail-main[data-twin-rail-status="danger"]');
    expect(css).toContain('[data-reduced-motion="true"] .twin-rail-popover');
    const railPopover = readRel('src/renderer/src/components/chat/TwinRailPopover.tsx');
    const modalDialog = readRel('src/renderer/src/components/ui/Dialog.tsx');
    const popover = readRel('src/renderer/src/components/ui/Popover.tsx');
    expect(railPopover).toContain('<ModalAbovePopoverContext.Provider value>');
    const railLayer = Number(popover.match(/z-\[(\d+)\]/)?.[1]);
    const [scrimLayer, dialogLayer] = [...modalDialog.matchAll(/abovePopover \? 'z-\[(\d+)\]'/g)].map((match) => Number(match[1]));
    expect(scrimLayer).toBeGreaterThan(railLayer);
    expect(dialogLayer).toBeGreaterThan(scrimLayer);
    expect(css).toContain('container: composer-assembly / inline-size');
    expect(css).toMatch(/@container composer-assembly \(width <= 520px\) \{\s*\.composer-twin-rail-right \.composer-twin-rail-lbl/);
    expect(css).toMatch(/\.composer-twin-rail-right > \.composer-twin-rail-item \+ \.composer-twin-rail-item \{\s*border-left: 1px solid var\(--border-hairline\)/);
    expect(css).toMatch(/\.composer-metrics-seg \{[^}]*flex: 1 1 0;[^}]*justify-content: center;/);
    expect(css).toMatch(/\.twin-rail-popover \{\s*background: var\(--bg-elevated\);\s*border: 1px solid var\(--border-strong\);/);
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');

    // 提取全部 CSS 规则自身声明（剥离注释、跳过字符串字面量，穿透嵌套父规则与 @layer/@media），确保只有顶栏承担窗口拖拽
    const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const allRules: Array<{ selector: string; ownDeclarations: string }> = [];
    const stack: Array<{ selector: string; ownDecls: string[] }> = [];
    let lastEnd = 0;
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < strippedCss.length; i += 1) {
      const ch = strippedCss[i];
      if (quote) {
        if (ch === '\\') {
          i += 1;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '{') {
        const segment = strippedCss.slice(lastEnd, i);
        let headerPart = segment;
        if (stack.length > 0) {
          const lastSemi = segment.lastIndexOf(';');
          if (lastSemi >= 0) {
            stack[stack.length - 1]!.ownDecls.push(segment.slice(0, lastSemi + 1));
            headerPart = segment.slice(lastSemi + 1);
          }
        }
        stack.push({
          selector: headerPart.replace(/\s+/g, ' ').trim(),
          ownDecls: [],
        });
        lastEnd = i + 1;
      } else if (ch === '}') {
        const top = stack.pop();
        if (top) {
          top.ownDecls.push(strippedCss.slice(lastEnd, i));
          allRules.push({
            selector: top.selector,
            ownDeclarations: top.ownDecls.join(''),
          });
        }
        lastEnd = i + 1;
      }
    }
    expect(allRules.length).toBeGreaterThan(20);
    const dragRules = allRules.filter((r) => /-webkit-app-region\s*:\s*drag\b/.test(r.ownDeclarations));
    expect(dragRules.map((rule) => rule.selector)).toEqual(['.window-topbar, .window-topbar-left']);

    // 多会话页签条复用 `.window-topbar` 的同一套 138px 三键避让，不自己另立一条新拖拽规则
    // （3.0-SWM-4）：新开一个 drag 规则就会把拖拽区从「唯一顶栏」扩散到页面中部。
    const tabsSource = readRel('src/renderer/src/App.tsx');
    expect(tabsSource).toContain("aria-label={t('workbench.sessionTabs')}");
    expect(tabsSource).toContain("data-window-controls={!workbenchVisible ? '' : undefined}");
    expect(tabsSource).toContain("!workbenchVisible ? 'window-topbar' : ''");
    expect(tokens).toContain('--window-controls-inset: 138px;');
  });

  it('verify-formal-data 递归流式覆盖 storage、plugins、hooks 与 electron-userdata 任意文件并精确捕获篡改', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-formal-full-walk-'));
    try {
      const files = [
        ['storage', 'jiushililu.db', 'sqlite-header'],
        ['plugins', 'demo', 'index.js', 'module.exports = 1;\n'],
        ['hooks', 'guard.json', '{"enabled":true}\n'],
        ['electron-userdata', 'Preferences', '{"theme":"light"}\n'],
      ] as const;
      for (const [dirName, ...rest] of files) {
        const content = rest[rest.length - 1]!;
        const target = path.join(tmp, dirName, ...rest.slice(0, -1));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf8');
      }

      const baselineFile = path.join(os.tmpdir(), `jsll-formal-baseline-${Date.now()}.json`);
      try {
        const scriptPath = path.resolve(process.cwd(), 'scripts', 'verify-formal-data.mjs');
        const saveOut = execFileSync(
          process.execPath,
          [scriptPath, '--data-dir', tmp, '--baseline', baselineFile],
          { encoding: 'utf8' },
        );
        expect(saveOut).toContain('count=4');
        const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')) as {
          count: number;
          rows: Array<{ name: string }>;
        };
        expect(baseline.count, 'verify-formal-data 必须包含 storage/plugins/hooks/userData 全目录文件').toBe(4);
        expect(baseline.rows.map((r) => r.name)).toEqual([
          'electron-userdata/Preferences',
          'hooks/guard.json',
          'plugins/demo/index.js',
          'storage/jiushililu.db',
        ]);

        const okOut = JSON.parse(
          execFileSync(
            process.execPath,
            [scriptPath, '--data-dir', tmp, '--compare', baselineFile],
            { encoding: 'utf8' },
          ),
        ) as { ok: boolean; diffs: string[] };
        expect(okOut).toEqual({ ok: true, beforeCount: 4, afterCount: 4, diffs: [] });

        fs.writeFileSync(path.join(tmp, 'plugins', 'demo', 'index.js'), 'module.exports = 2;\n', 'utf8');
        let failStdout = '';
        let exitCode = 0;
        try {
          execFileSync(
            process.execPath,
            [scriptPath, '--data-dir', tmp, '--compare', baselineFile],
            { encoding: 'utf8' },
          );
        } catch (err) {
          const e = err as { status?: number; stdout?: string | Buffer };
          exitCode = e.status ?? 1;
          failStdout = String(e.stdout ?? '');
        }
        expect(exitCode).toBe(1);
        const failJson = JSON.parse(failStdout) as { ok: boolean; diffs: string[] };
        expect(failJson.ok).toBe(false);
        expect(failJson.diffs).toContain('changed:plugins/demo/index.js');

        const expectVerifyFailure = (args: string[], messageRe: RegExp) => {
          let errStatus = 0;
          let failureText = '';
          try {
            execFileSync(process.execPath, [scriptPath, ...args], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          } catch (err) {
            const e = err as { status?: number; stderr?: string | Buffer; stdout?: string | Buffer };
            errStatus = e.status ?? 1;
            failureText = `${String(e.stderr ?? '')}\n${String(e.stdout ?? '')}`;
          }
          expect(errStatus, `Expected non-zero exit for args ${args.join(' ')}`).toBe(1);
          expect(failureText).toMatch(messageRe);
        };

        const missingDir = path.join(tmp, 'nonexistent-formal-dir');
        const packageJsonPath = path.resolve(process.cwd(), 'package.json');
        expectVerifyFailure(
          ['--data-dir', missingDir, '--compare', packageJsonPath],
          /does not exist|not a directory/i,
        );
        expectVerifyFailure(
          ['--data-dir', tmp, '--compare', packageJsonPath],
          /missing dataDir/i,
        );

        const emptyDir = path.join(tmp, 'empty-dir');
        fs.mkdirSync(emptyDir, { recursive: true });
        expectVerifyFailure(
          ['--data-dir', emptyDir, '--baseline', path.join(tmp, 'empty-baseline.json')],
          /0 regular files/i,
        );

        const emptyRowsBaseline = path.join(os.tmpdir(), `jsll-formal-empty-rows-${Date.now()}.json`);
        const wrongRootBaseline = path.join(os.tmpdir(), `jsll-formal-wrong-root-${Date.now()}.json`);
        const missingCountBaseline = path.join(os.tmpdir(), `jsll-formal-missing-count-${Date.now()}.json`);
        const stringCountBaseline = path.join(os.tmpdir(), `jsll-formal-string-count-${Date.now()}.json`);
        const duplicateRowsBaseline = path.join(os.tmpdir(), `jsll-formal-dup-rows-${Date.now()}.json`);
        try {
          fs.writeFileSync(
            emptyRowsBaseline,
            JSON.stringify({ label: 'empty', dataDir: tmp, count: 0, rows: [] }),
            'utf8',
          );
          expectVerifyFailure(['--data-dir', tmp, '--compare', emptyRowsBaseline], /no file rows/i);

          fs.writeFileSync(
            wrongRootBaseline,
            JSON.stringify({
              label: 'wrong-root',
              dataDir: path.join(tmp, 'other-root'),
              count: 1,
              rows: [{ name: 'a.txt', size: 1, sha256: '0'.repeat(64) }],
            }),
            'utf8',
          );
          expectVerifyFailure(['--data-dir', tmp, '--compare', wrongRootBaseline], /dataDir mismatch/i);

          fs.writeFileSync(
            missingCountBaseline,
            JSON.stringify({
              label: 'missing-count',
              dataDir: tmp,
              rows: [{ name: 'hooks/guard.json', size: 17, sha256: '0'.repeat(64) }],
            }),
            'utf8',
          );
          expectVerifyFailure(['--data-dir', tmp, '--compare', missingCountBaseline], /count mismatch/i);

          fs.writeFileSync(
            stringCountBaseline,
            JSON.stringify({
              label: 'string-count',
              dataDir: tmp,
              count: '1',
              rows: [{ name: 'hooks/guard.json', size: 17, sha256: '0'.repeat(64) }],
            }),
            'utf8',
          );
          expectVerifyFailure(['--data-dir', tmp, '--compare', stringCountBaseline], /count mismatch/i);

          fs.writeFileSync(
            duplicateRowsBaseline,
            JSON.stringify({
              label: 'dup-rows',
              dataDir: tmp,
              count: 2,
              rows: [
                { name: 'hooks/guard.json', size: 17, sha256: '0'.repeat(64) },
                { name: 'hooks/guard.json', size: 17, sha256: '0'.repeat(64) },
              ],
            }),
            'utf8',
          );
          expectVerifyFailure(['--data-dir', tmp, '--compare', duplicateRowsBaseline], /duplicate file entry/i);
        } finally {
          fs.rmSync(emptyRowsBaseline, { force: true });
          fs.rmSync(wrongRootBaseline, { force: true });
          fs.rmSync(missingCountBaseline, { force: true });
          fs.rmSync(stringCountBaseline, { force: true });
          fs.rmSync(duplicateRowsBaseline, { force: true });
        }
      } finally {
        fs.rmSync(baselineFile, { force: true });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('SessionService 受理前新写草稿在 clearDraft 事务提交时保留，匹配发送原文的旧稿照常清空', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-ux-clear-draft-'));
    const dataDir = path.join(tmp, 'data');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const markerFile = path.join(tmp, 'hook-entered.flag');
    const hookScript = path.join(tmp, 'slow-turn-start.cjs');
    fs.writeFileSync(
      hookScript,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(markerFile)}, '1', 'utf8');`,
        'setTimeout(() => process.exit(0), 220);',
      ].join('\n'),
      'utf8',
    );

    const storage = new SqliteStorage({ dataDir });
    try {
      const hookEngine = new HookEngine({ storage, dataDir });
      const providerPort: ProviderPort = {
        name: 'mock-provider',
        async *streamTurn() {
          yield { type: 'text-delta', delta: 'ok' };
        },
      };
      const service = new SessionService({
        storage,
        providerPort,
        approvalPort: createStaticApprovalPort('approved'),
        hookEngine,
      });

      const s1 = storage.createSession({ title: 'pre-accept-keep', workspaceRoot: ws });
      hookEngine.saveHook({
        id: 'h_slow_draft',
        name: 'Slow TurnStart Hook',
        event: 'TurnStart',
        kind: 'command',
        command: `node "${hookScript}"`,
        enabled: true,
        scope: 'global',
      });

      const sendPromise = service.send({
        sessionId: s1.id,
        text: '首条消息正文',
        clearDraft: true,
      });

      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(markerFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(fs.existsSync(markerFile)).toBe(true);
      expect(storage.listMessages(s1.id)).toHaveLength(0);

      storage.saveDraft(s1.id, '用户受理前已落盘的新草稿');
      await sendPromise;
      expect(storage.getSession(s1.id)?.draftText).toBe('用户受理前已落盘的新草稿');

      hookEngine.deleteHook({ id: 'h_slow_draft', scope: 'global' });
      const s2 = storage.createSession({ title: 'matching-old-draft', workspaceRoot: ws });
      storage.saveDraft(s2.id, '待发送旧草稿');
      await service.send({
        sessionId: s2.id,
        text: '待发送旧草稿',
        clearDraft: true,
      });
      expect(storage.getSession(s2.id)?.draftText).toBe('');

      // P1-4：等待受理期间仅增删首尾空白（如 '首条消息正文\n'）也算用户新改草稿，不得被 clearDraft 误清空
      hookEngine.saveHook({
        id: 'h_slow_ws_draft',
        name: 'Slow TurnStart Whitespace Draft Hook',
        event: 'TurnStart',
        kind: 'command',
        command: `node "${hookScript}"`,
        enabled: true,
        scope: 'global',
      });
      if (fs.existsSync(markerFile)) fs.rmSync(markerFile, { force: true });
      const sWs = storage.createSession({ title: 'pre-accept-ws-draft', workspaceRoot: ws });
      const subscribedEvents: Array<{ type: string; payload: { requestId?: string } }> = [];
      const unsubWs = service.subscribe(sWs.id, (ev) => {
        subscribedEvents.push(ev as { type: string; payload: { requestId?: string } });
      });
      const wsSendPromise = service.send({
        sessionId: sWs.id,
        text: '首条消息正文',
        requestId: 'req-init-corr-1',
        clearDraft: true,
      });
      const wsDeadline = Date.now() + 5_000;
      while (!fs.existsSync(markerFile) && Date.now() < wsDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(fs.existsSync(markerFile)).toBe(true);
      storage.saveDraft(sWs.id, '首条消息正文\n');
      await wsSendPromise;
      unsubWs();
      expect(storage.getSession(sWs.id)?.draftText).toBe('首条消息正文\n');
      expect(
        subscribedEvents.some(
          (ev) => ev.type === 'turn.started' && ev.payload.requestId === 'req-init-corr-1',
        ),
      ).toBe(true);
      expect(
        storage
          .listRunEvents(sWs.id)
          .some((ev) => ev.type === 'turn.started' && ev.payload.requestId === 'req-init-corr-1'),
      ).toBe(true);
      hookEngine.deleteHook({ id: 'h_slow_ws_draft', scope: 'global' });

      const composerSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src', 'renderer', 'src', 'components', 'chat', 'Composer.tsx'),
        'utf8',
      );
      expect(composerSource).toContain('if (mountedRef.current && !turnAccepted)');
      // 受理判定优先取宿主按本次 requestId 核对后的明确结论，缺省才回退到组件内省标记；
      // 两条路径都必须存在，否则「未受理即恢复快照」会被他轮的运行态误判为已受理。
      expect(composerSource).toContain('getComposerSendErrorAcceptance(err)');
      expect(composerSource).toContain(
        'explicitAccepted !== undefined ? explicitAccepted : turnStartedDuringSendRef.current',
      );
      expect(composerSource).toContain('restoreDraft(draftSnapshot, attachmentSnapshot)');
      const appSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/renderer/src/hooks/useComposerPipeline.ts'),
        'utf8',
      );
      const sendNewStart = appSource.indexOf('const handleCreateAndSend = async');
      const sendNewEnd = appSource.indexOf('const handleSendInActiveSession = async', sendNewStart);
      expect(sendNewStart).toBeGreaterThan(-1);
      expect(sendNewEnd).toBeGreaterThan(sendNewStart);
      const sendNewSlice = appSource.slice(sendNewStart, sendNewEnd);
      expect(sendNewSlice).toContain('queuePendingNewSessionSendFailureRecovery(');
      expect(sendNewSlice).toContain('queuePendingInitialSendFailureRecovery(');
      expect(sendNewSlice).toContain('createdSession.id,');
      expect(sendNewSlice).toContain('initialRequestId,');
      expect(sendNewSlice).toContain('text: initialDraftText,');
      expect(sendNewSlice).toContain('matchesSeededDraft: matchesSeededDraftAtFail,');
      expect(sendNewSlice).toContain('isLivePendingInitialDraftSeedOwned(');
      expect(sendNewSlice).toContain('seedDraftRevision: activeDraftRevisionAtFail,');
      expect(sendNewSlice).not.toMatch(/queuePendingInitialSendFailureRecovery\([\s\S]{0,240}?\);\s*\}\s*throw\s+err;/);
      const takeoverAnchor = sendNewSlice.indexOf('setActiveSessionId(createdSession.id);');
      const sendTryAnchor = sendNewSlice.indexOf('try {', takeoverAnchor);
      expect(takeoverAnchor).toBeGreaterThan(-1);
      expect(sendTryAnchor).toBeGreaterThan(takeoverAnchor);
      expect(sendNewSlice.slice(takeoverAnchor, sendTryAnchor)).not.toContain('ensureSessionEvents');
      expect(sendNewSlice.slice(sendTryAnchor)).toContain('await bridge.ensureSessionEvents?.(createdSession.id);');
      const draftSource = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/src/hooks/useComposerDrafts.ts'), 'utf8');
      const subStart = draftSource.indexOf('const unsubscribeInitialDraftReconcile = subscribePendingInitialDraftReconcile(');
      const subEnd = draftSource.indexOf('flushPendingInitialRecoveryFor(sid);', subStart);
      expect(subStart).toBeGreaterThan(-1);
      expect(subEnd).toBeGreaterThan(subStart);
      const subSlice = draftSource.slice(subStart, subEnd);
      expect(subSlice).toContain('reconcilePendingInitialDraft(sid, currentDraft, false)');
      expect(subSlice).not.toContain('reconcilePendingInitialDraft(sid, currentDraft, true)');
    } finally {
      storage.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });


describe('侧边会话队列与恢复接线（回审补守：审修端移除源码字串断言后缺等价覆盖）', () => {
  it('侧边 Composer 必须真接队列条目、暂停态与三个恢复入口（AST 验 JSX 属性，非文本匹配）', () => {
    const rel = 'src/renderer/src/components/chat/SideConversationPanel.tsx';
    const source = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);

    // 找到 <Composer ...> 这个 JSX 元素，逐个核对属性真实存在（不是文件里出现过该字符串）。
    let composerAttrs: Map<string, string> | null = null;
    const visit = (node: ts.Node): void => {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(sf) === 'Composer') {
        const map = new Map<string, string>();
        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && prop.name) {
            map.set(prop.name.getText(sf), prop.initializer?.getText(sf) ?? '');
          }
        }
        composerAttrs = map;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    assert.ok(composerAttrs, '侧边必须渲染 Composer');
    const attrs = composerAttrs as unknown as Map<string, string>;
    // 条目与暂停态必须绑到宿主详情，而不是本地另造一份。
    // 支线面板在尚未创建会话时 detail 为空，仍须绑宿主详情而非本地另造。
    assert.equal(attrs.get('queuedMessages'), '{detail?.queuedMessages}');
    assert.equal(attrs.get('queuePaused'), '{detail?.queuePaused}');
    // 三个恢复入口都要接：撤销、取回、继续。缺任一条侧边排队失败就没有出路。
    for (const name of ['onRemoveQueuedMessage', 'onReclaimQueuedMessage', 'onResumeQueue']) {
      assert.ok(attrs.get(name)?.startsWith('{'), `侧边必须接 ${name}`);
    }
    // 取回必须落进本面板自己的输入台句柄，不能借主窗 ref。
    assert.ok(
      source.includes('sideComposerRef'),
      '侧边取回必须用本面板输入台句柄',
    );
  });

  it('队列事件判定为两端共用真源，且两端都据此重读宿主快照', () => {
    // 判定函数属渲染层（用 @shared/@renderer 别名），node 侧 tsconfig 解析不到其类型，
    // 直接 import 会连带把该文件排除在 include 外的问题暴露成编译错。
    // 这里用 TS AST 取出函数体里的事件名集合来验，行为断言另见渲染层测试。
    const rel = 'src/renderer/src/utils/events.ts';
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.ESNext, true);
    const names: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'isQueueSnapshotEvent') {
        node.body?.statements.forEach((st) => {
          st.forEachChild(function collect(n) {
            if (ts.isStringLiteral(n)) names.push(n.text);
            ts.forEachChild(n, collect);
          });
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    // 四类事件都要触发重读：失败重入队会换新 id，只更新报错会让「取回」点空。
    for (const t of ['queue.changed', 'queue.failed', 'queue.paused', 'queue.resumed']) {
      assert.ok(names.includes(t), `${t} 必须触发队列快照重读`);
    }
    // 成对断言：无关事件不得混进判定（否则每条消息都多打一次宿主）。
    for (const t of ['message.delta', 'turn.completed', 'approval.requested']) {
      assert.ok(!names.includes(t), `${t} 不应触发队列重读`);
    }
    // 两端都必须用这个共享判定，而不是各写一份字面量。
    for (const rel of [
      'src/renderer/src/hooks/useSessionController.ts',
      'src/renderer/src/components/chat/SideConversationPanel.tsx',
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.ok(src.includes('isQueueSnapshotEvent(event)'), `${rel} 必须用共享判定`);
    }
    const side = fs.readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/chat/SideConversationPanel.tsx'), 'utf8',
    );
    assert.ok(
      side.includes('if (isQueueSnapshotEvent(event)) void refreshDetail(targetId, true)'),
      '侧边命中队列事件必须重读详情',
    );
  });
});
});

describe('批注语义标注令牌的浅深双态定义', () => {
  const rgb = (hex: string) => {
    assert.match(hex, /^#[\da-f]{6}$/i);
    return hex.slice(1).match(/../g)!.map((channel) => Number.parseInt(channel, 16));
  };

  const luminance = (color: number[]) => {
    const linear = color.map((channel) => {
      const srgb = channel / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
  };

  const contrast = (a: number[], b: number[]) => {
    const first = luminance(a);
    const second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };

  it('实际主题规则各自定义标注令牌，编号文字和输入台胶囊轮廓有足够对比', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/renderer/src/styles/tokens.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const light = css.match(/^:root\s*\{([^{}]*)\}/m)?.[1];
    const dark = css.match(/^\[data-theme="dark"\],\s*\[data-theme="custom"\]\[data-base-theme="dark"\]\s*\{([^{}]*)\}/m)?.[1];
    assert.ok(light, '浅色基底规则');
    assert.ok(dark, '深色及自定义深色基底规则');
    const badgeColors = [];
    for (const [theme, rule] of [['浅色', light], ['深色', dark]] as const) {
      const tokens = new Map(
        Array.from(rule.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm), ([, name, value]) => [name!, value!.trim()]),
      );
      const token = (name: string) => {
        const value = tokens.get(name);
        assert.ok(value, `${theme}缺少 ${name}`);
        return value;
      };
      const badge = token('--annotation');
      badgeColors.push(badge);
      const foreground = rgb(token('--annotation-fg'));
      expect(contrast(rgb(badge), foreground), `${theme}编号文字`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb(token('--annotation-hover')), foreground), `${theme}悬停编号文字`).toBeGreaterThanOrEqual(4.5);

      const surface = rgb(token('--pack-elevated'));
      const composite = (under: number[], name: string) => {
        const rgba = token(name).match(/^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d*\.?\d+)\s*\)$/);
        assert.ok(rgba, `${theme} ${name} 应为可合成的半透明色`);
        const alpha = Number(rgba[4]);
        return under.map((channel, index) => channel * (1 - alpha) + Number(rgba[index + 1]) * alpha);
      };
      for (const background of ['--pack-island', '--pack-subtle', '--pack-elevated']) {
        const highlight = composite(rgb(token(background)), '--annotation-soft');
        expect(contrast(rgb(badge), highlight), `${theme}范围划线 ${background}`).toBeGreaterThanOrEqual(3);
        expect(contrast(rgb(token('--pack-fg-secondary')), highlight), `${theme}原文 ${background}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const fill of ['--annotation-soft', '--annotation-soft-hover']) {
        const pill = composite(surface, fill);
        const border = composite(pill, '--annotation-border');
        expect(contrast(rgb(token('--pack-fg')), pill), `${theme}胶囊文字 ${fill}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(surface, border), `${theme}胶囊外缘 ${fill}`).toBeGreaterThanOrEqual(3);
      }
    }
    expect(badgeColors[0]).not.toBe(badgeColors[1]);
  });

  it('三处批注渲染组件不含硬编码蓝色或脱离应用主题的颜色变体', () => {
    for (const file of ['src/renderer/src/components/chat/Composer.tsx',
      'src/renderer/src/components/chat/TimelineList.tsx',
      'src/renderer/src/components/common/SafeTextRenderer.tsx']) {
      const src = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
      expect(src, `${file} 仍含硬编码蓝色`).not.toMatch(/\b(?:sky|blue)-\d+/);
      expect(src, `${file} 仍含脱离应用主题的颜色变体`).not.toMatch(/\bdark:(?:bg|text|border|ring|fill|stroke)-/);
    }
  });
});

describe('用量统计六色折线与热力图阶梯令牌', () => {
  function readThemeTokens() {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/renderer/src/styles/tokens.css'), 'utf8');
    const darkStart = css.indexOf('[data-theme="dark"]');
    expect(darkStart).toBeGreaterThan(0);
    return [css.slice(0, darkStart), css.slice(darkStart)].map((block) => (
      Object.fromEntries(Array.from(block.matchAll(/--([\w-]+):\s*([^;]+);/g), ([, name, value]) => [name, value]))
    ));
  }

  function rgb(hex: string): number[] {
    expect(hex).toMatch(/^#[\da-f]{6}$/i);
    return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
  }

  function luminance(rgb: number[]): number {
    return rgb.reduce((sum, channel, index) => {
      const value = channel / 255;
      const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
    }, 0);
  }

  function contrast(a: number[], b: number[]): number {
    const [x, y] = [luminance(a), luminance(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  it('浅深六色的最小环形色相间距为 40°，且曲线相对卡片底色至少 3:1', () => {
    for (const tokens of readThemeTokens()) {
      const background = rgb(tokens['pack-island']!);
      const hues = Array.from({ length: 6 }, (_, index) => {
        const color = rgb(tokens[`chart-series-${index + 1}`]!);
        expect(contrast(color, background), `序列 ${index + 1} 对比度`).toBeGreaterThanOrEqual(3);
        const [r, g, b] = color as [number, number, number];
        const max = Math.max(r, g, b);
        const span = max - Math.min(r, g, b);
        expect(span).toBeGreaterThan(0);
        const sector = max === r ? (g - b) / span : max === g ? 2 + (b - r) / span : 4 + (r - g) / span;
        return (sector * 60 + 360) % 360;
      }).sort((a, b) => a - b);
      hues.forEach((hue, index) => {
        const next = hues[index + 1] ?? hues[0]! + 360;
        expect(next - hue, '相邻色相间距').toBeGreaterThanOrEqual(40);
      });
    }
  });

  it('热力图浅深都以实际底色合成，1 档与 0 档拉开且每档单调递进', () => {
    readThemeTokens().forEach((tokens, themeIndex) => {
      const background = rgb(tokens['pack-island']!);
      const zero = rgb(tokens['pack-subtle']!);
      const levels = [1, 2, 3, 4].map((n) => {
        const match = tokens[`heatmap-level-${n}`]?.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/);
        expect(match).not.toBeNull();
        const [r, g, b, alpha] = match!.slice(1).map(Number) as [number, number, number, number];
        expect(alpha).toBeGreaterThan(0);
        expect(alpha).toBeLessThanOrEqual(1);
        return { alpha, color: [r, g, b].map((channel, index) => channel * alpha + background[index]! * (1 - alpha)) };
      });
      expect(levels[0]!.alpha).toBeGreaterThanOrEqual(0.28);
      expect(contrast(zero, levels[0]!.color)).toBeGreaterThanOrEqual(themeIndex === 0 ? 1.35 : 1.6);
      let previous = { alpha: 0, color: zero };
      for (const level of levels) {
        expect(level.alpha).toBeGreaterThan(previous.alpha);
        const step = luminance(level.color) - luminance(previous.color);
        expect(themeIndex === 0 ? -step : step).toBeGreaterThan(0);
        previous = level;
      }
    });
  });
});

describe('引用胶囊单一浮卡（ACC-04）', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/renderer/src/components/chat/inline-markdown-editor.ts'), 'utf8');
  const block = src.slice(src.indexOf('class QuoteChipNodeView'), src.indexOf('export interface CreateInlineEditorOptions'));

  it('QuoteChipNodeView 不再设原生 title，避免与自定义浮卡重叠双浮层', () => {
    expect(block).toContain('class QuoteChipNodeView');
    expect(block).not.toContain("setAttribute('title'");
    // 仍保留可访问名称与数据属性，去掉的只是原生提示。
    expect(block).toContain("setAttribute('aria-label'");
    expect(block).toContain("setAttribute('data-excerpt'");
  });

  it('引用浮卡与长文胶囊同模式：指针续命 + 外部 scroll/resize 收起且排除自身滚动', () => {
    expect(block).toContain("card.addEventListener('mouseenter'");
    expect(block).toContain("card.addEventListener('mouseleave'");
    expect(block).toContain("window.addEventListener('scroll', this.onScrollOrResize, true)");
    expect(block).toContain("window.addEventListener('resize', this.onScrollOrResize)");
    expect(block).toContain('this.popoverEl?.contains(event.target)');
    expect(block).toContain("window.removeEventListener('scroll', this.onScrollOrResize, true)");
    // 成对断言：收起时必须摘掉监听，否则多次悬停会累积监听器。
    expect(block).toContain("window.removeEventListener('resize', this.onScrollOrResize)");
  });

  it('切换引用、重置会话时关闭旧浮卡，摘录更新时同步已打开浮卡', () => {
    expect(block).toContain('QuoteChipNodeView.active?.hidePopover()');
    expect(block).toContain('QuoteChipNodeView.active = this');
    // 正文按「仅结论 / 含提问」算出后再同步，摘录或选择变化都要刷新已打开的浮卡。
    expect(block).toContain('const rendered = quoteChipDisplayExcerpt(');
    expect(block).toContain('this.popoverBody.textContent !== rendered');
    expect(block).toContain('this.popoverBody.textContent = rendered');
    expect(src).toMatch(/if \(setOpts\?\.resetHistory\) \{\s*QuoteChipNodeView\.dismissFor\(view\)/);
  });

  it('键盘可聚焦并读取引用，关闭后清理描述与 Escape 监听', () => {
    expect(block).toContain('chip.tabIndex = 0');
    expect(block).toMatch(/chip\.addEventListener\('focus', \(\) => \{\s*if \(chip\.matches\(':focus-visible'\)\) this\.showPopover\(\)/);
    expect(block).toContain("this.dom.setAttribute('aria-describedby', card.id)");
    expect(block).toContain("this.dom.removeAttribute('aria-describedby')");
    expect(block).toContain("window.addEventListener('keydown', this.onEscape, true)");
    expect(block).toContain("window.removeEventListener('keydown', this.onEscape, true)");
    const capture = src.slice(src.indexOf('const onKeyDownCapture'), src.indexOf('const hostElement'));
    expect(capture.indexOf("closest('[data-quote-chip], [data-long-text-chip]')")).toBeGreaterThanOrEqual(0);
    expect(capture.indexOf("closest('[data-quote-chip], [data-long-text-chip]')")).toBeLessThan(
      capture.indexOf('options.onKeyDown(event)'),
    );
  });
});
