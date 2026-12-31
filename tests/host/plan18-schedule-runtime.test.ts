import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import {
  KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256,
  OfficialPluginCatalogService,
} from '../../src/core/plugins/official-catalog.js';
import { withPluginLifecycleLock } from '../../src/core/plugins/plugin-lifecycle-lock.js';
import { PluginManager } from '../../src/core/plugins/plugin-manager.js';
import { computePluginContentSha256 } from '../../src/core/plugins/plugin-trust.js';
import type { PersonalScheduleExecutor } from '../../src/core/scheduler/personal-schedule-service.js';
import type { SafeStorageLike } from '../../src/host/credential-desktop.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers,
  type DesktopHostActions,
  type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type { PersonalScheduleTask } from '../../src/shared/contracts.js';

interface RuntimeScheduleInternals {
  resolveEffectiveScheduleTarget(task: {
    providerId: string | null;
    modelId: string | null;
  }): { providerId: string; modelId: string };
  buildScheduleExecutor(): PersonalScheduleExecutor;
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OFFICIAL_PLUGINS_DIR = path.join(REPO_ROOT, 'plugins');

const TINY_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

interface IsolatedEnv {
  root: string;
  dataDir: string;
  vaultDir: string;
}

interface RecordedChatRequest {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

interface EphemeralOpenAIMockServer {
  baseUrl: string;
  requests: RecordedChatRequest[];
  close: () => Promise<void>;
}

const tempRoots: string[] = [];
const activeRuntimes: HostAppRuntime[] = [];
const activeServers: EphemeralOpenAIMockServer[] = [];

function createIsolatedEnv(prefix = 'jsll-p18-sched-'): IsolatedEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  const dataDir = path.join(root, 'data');
  const vaultDir = path.join(root, 'fake-vault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'test\n', 'utf8');
  fs.writeFileSync(
    path.join(vaultDir, 'api_database.env'),
    'FAKE_VAULT_SECRET=isolated_test_only\n',
    'utf8',
  );
  return { root, dataDir, vaultDir };
}

function makeFakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (cipher: Buffer) => cipher.toString('utf8').replace(/^enc:/, ''),
  };
}

function trackRuntime(runtime: HostAppRuntime): HostAppRuntime {
  activeRuntimes.push(runtime);
  return runtime;
}

async function startOpenAIMockServer(
  replyText: string,
  modelId = 'mock-schedule-model',
): Promise<EphemeralOpenAIMockServer> {
  const requests: RecordedChatRequest[] = [];

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (req.method === 'GET' && reqUrl === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: modelId, object: 'model', owned_by: 'local-mock' }],
        }),
      );
      return;
    }

    if (req.method === 'POST' && reqUrl === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = {};
        }
        requests.push({ method: req.method ?? 'POST', url: reqUrl, body });

        const reqModel = typeof body.model === 'string' && body.model ? body.model : modelId;
        if (body.stream === true) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-mock-stream',
              object: 'chat.completion.chunk',
              model: reqModel,
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: replyText },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-mock-stream',
              object: 'chat.completion.chunk',
              model: reqModel,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 14, completion_tokens: 9, total_tokens: 23 },
            })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mock-json',
            object: 'chat.completion',
            model: reqModel,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: replyText },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 14, completion_tokens: 9, total_tokens: 23 },
          }),
        );
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${reqUrl}` } }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral HTTP mock server');
  }

  const handle: EphemeralOpenAIMockServer = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
  activeServers.push(handle);
  return handle;
}

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    try {
      await rt.pluginHost?.disposeAll();
    } catch {
      // ignore plugin dispose error in cleanup
    }
    try {
      rt.dispose();
    } catch {
      // ignore runtime dispose error in cleanup
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    try {
      await srv.close();
    } catch {
      // ignore server close error in cleanup
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // ignore temp dir cleanup error
    }
  }
});

describe('Plan 18 U06/U07/U09-U10: 定时任务默认模型解析、项目严格归属与表情包分页检索', () => {
  test('U06-A: 定时任务 providerId/modelId 为 null 时自动解析默认供应商与模型并完成真实本地请求', async () => {
    const envCtx = createIsolatedEnv('jsll-u06-a-');
    const mockReply = '【本地模拟回复】定时巡检已完成，一切正常。';
    const mockServer = await startOpenAIMockServer(mockReply, 'mock-gpt-4o');

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
        testMode: true,
      }),
    );

    await runtime.service.saveProviderConfig({
      id: 'local-openai',
      name: '本地 OpenAI 兼容端点',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'mock-gpt-4o',
      models: ['mock-gpt-4o'],
      authMode: 'bearer',
    });
    await runtime.service.setProviderKey({
      providerId: 'local-openai',
      apiKey: ['sk', 'local', 'schedule', '9999'].join('-'),
    });
    runtime.updateSettings({
      defaultProviderId: 'local-openai',
      defaultModelId: 'mock-gpt-4o',
    });

    const task = runtime.savePersonalSchedule({
      name: '跟随默认模型巡检',
      prompt: '请汇总当前状态',
      permissionMode: 'ask',
      enabled: true,
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 30 },
    });

    const run = await runtime.runPersonalScheduleNow(task.id);
    expect(run.status).toBe('completed');
    expect(run.error).toBeNull();
    expect(run.sessionId).toBeTruthy();

    const session = runtime.storage.getSession(run.sessionId!);
    expect(session).not.toBeNull();
    expect(session!.providerId).toBe('local-openai');
    expect(session!.modelId).toBe('mock-gpt-4o');
    expect(session!.providerId).not.toBe('default');
    expect(session!.modelId).not.toBe('default');

    const messages = runtime.storage.listMessages(run.sessionId!);
    const assistantMsg = messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.content).toBe(mockReply);
    expect(run.summary).toContain(mockReply);

    expect(mockServer.requests).toHaveLength(1);
    expect(mockServer.requests[0]!.url).toBe('/v1/chat/completions');
    expect(mockServer.requests[0]!.body.model).toBe('mock-gpt-4o');
    expect(mockServer.requests[0]!.body.stream).toBe(true);

    // 验证同一本地 mock 端点也支持 stream: false 的标准 JSON 响应格式
    const nonStreamRes = await fetch(`${mockServer.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-gpt-4o',
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    expect(nonStreamRes.status).toBe(200);
    const nonStreamJson = (await nonStreamRes.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    expect(nonStreamJson.choices?.[0]?.message?.content).toBe(mockReply);
  });

  test('U06-B: 未配置任何供应商与默认模型时 fail-fast 失败且不创建空会话', async () => {
    const envCtx = createIsolatedEnv('jsll-u06-b-');
    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        testMode: true,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
      }),
    );

    expect(await runtime.service.listProviderConfigs()).toEqual([]);
    expect(runtime.getSettings().defaultProviderId).toBeNull();
    expect(runtime.getSettings().defaultModelId).toBeNull();

    const task = runtime.savePersonalSchedule({
      name: '缺省模型失败测试',
      prompt: '应因缺少默认模型而快速失败',
      permissionMode: 'ask',
      enabled: true,
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 15 },
    });

    const run = await runtime.runPersonalScheduleNow(task.id);
    expect(run.status).toBe('failed');
    expect(run.sessionId).toBeNull();
    expect(run.error).toContain('尚未配置默认供应商或模型');

    expect(runtime.service.listSessions()).toEqual([]);
    expect(runtime.storage.listAllSessions()).toEqual([]);
  });

  test('U07-C: 定时任务绑定项目时严格保留 projectId 与工作区目录', async () => {
    const envCtx = createIsolatedEnv('jsll-u07-c-');
    const projAlphaDir = path.join(envCtx.root, 'proj-alpha-workspace');
    fs.mkdirSync(projAlphaDir, { recursive: true });

    const mockReply = 'Alpha 项目巡检完成。';
    const mockServer = await startOpenAIMockServer(mockReply, 'mock-alpha-model');

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
        testMode: true,
      }),
    );

    await runtime.service.saveProviderConfig({
      id: 'alpha-openai',
      name: 'Alpha OpenAI',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'mock-alpha-model',
      models: ['mock-alpha-model'],
    });
    await runtime.service.setProviderKey({
      providerId: 'alpha-openai',
      apiKey: ['sk', 'alpha', 'test', '1111'].join('-'),
    });
    runtime.updateSettings({
      defaultProviderId: 'alpha-openai',
      defaultModelId: 'mock-alpha-model',
    });

    const projAlpha = runtime.service.createProject({
      name: 'Alpha 工程项目',
      rootPath: projAlphaDir,
    });

    const task = runtime.savePersonalSchedule({
      name: 'Alpha 项目定时构建检查',
      prompt: '检查 Alpha 项目目录',
      permissionMode: 'ask',
      enabled: true,
      projectId: projAlpha.id,
      workspaceRoot: null,
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 20 },
    });

    const run = await runtime.runPersonalScheduleNow(task.id);
    expect(run.status).toBe('completed');
    expect(run.sessionId).toBeTruthy();

    const session = runtime.storage.getSession(run.sessionId!);
    expect(session).not.toBeNull();
    expect(session!.projectId).toBe(projAlpha.id);
    expect(path.resolve(session!.workspaceRoot)).toBe(path.resolve(projAlpha.rootPath));
    expect(runtime.service.listSessions(projAlpha.id).map((s) => s.id)).toContain(run.sessionId);
  });

  test('U07-D: 绑定不存在或目录已删除的项目时 fail-fast 拒绝执行且不在默认工作区建会话', async () => {
    const envCtx = createIsolatedEnv('jsll-u07-d-');
    const mockServer = await startOpenAIMockServer('不应被调用', 'mock-model');

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
        testMode: true,
      }),
    );

    await runtime.service.saveProviderConfig({
      id: 'local-openai',
      name: '本地 OpenAI',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'mock-model',
      models: ['mock-model'],
    });
    await runtime.service.setProviderKey({
      providerId: 'local-openai',
      apiKey: ['sk', 'invalid', 'proj', '2222'].join('-'),
    });
    runtime.updateSettings({
      defaultProviderId: 'local-openai',
      defaultModelId: 'mock-model',
    });

    // 分支 1：projectId 完全不存在
    const missingTask = runtime.savePersonalSchedule({
      name: '无效项目 ID 任务',
      prompt: '不应创建默认工作区会话',
      permissionMode: 'ask',
      enabled: true,
      projectId: 'proj_missing_123',
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 60 },
    });

    const missingRun = await runtime.runPersonalScheduleNow(missingTask.id);
    expect(missingRun.status).toBe('failed');
    expect(missingRun.sessionId).toBeNull();
    expect(missingRun.error).toContain('绑定的项目不存在');
    expect(missingRun.error).toContain('不可访问');
    expect(runtime.service.listSessions()).toEqual([]);
    expect(runtime.storage.listAllSessions()).toEqual([]);
    expect(mockServer.requests).toHaveLength(0);

    // 分支 2：项目存在但磁盘目录已被删除
    const tempProjDir = path.join(envCtx.root, 'disappearing-proj');
    fs.mkdirSync(tempProjDir, { recursive: true });
    const projDeletedDir = runtime.service.createProject({
      name: '将被删目录的项目',
      rootPath: tempProjDir,
    });
    const dirTask = runtime.savePersonalSchedule({
      name: '目录已删项目任务',
      prompt: '目录缺失时应中止',
      permissionMode: 'ask',
      enabled: true,
      projectId: projDeletedDir.id,
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 60 },
    });
    fs.rmSync(tempProjDir, { recursive: true, force: true });

    const dirRun = await runtime.runPersonalScheduleNow(dirTask.id);
    expect(dirRun.status).toBe('failed');
    expect(dirRun.sessionId).toBeNull();
    expect(dirRun.error).toContain('绑定的项目不存在');
    expect(dirRun.error).toContain('不可访问');
    expect(runtime.service.listSessions()).toEqual([]);
    expect(runtime.storage.listAllSessions()).toEqual([]);
    expect(mockServer.requests).toHaveLength(0);

    // 分支 3：项目记录被移除
    const removedProjDir = path.join(envCtx.root, 'removed-proj');
    fs.mkdirSync(removedProjDir, { recursive: true });
    const projRemoved = runtime.service.createProject({
      name: '将被移除的项目',
      rootPath: removedProjDir,
    });
    const removedTask = runtime.savePersonalSchedule({
      name: '已移除项目任务',
      prompt: '项目移除后应中止',
      permissionMode: 'ask',
      enabled: true,
      projectId: projRemoved.id,
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 60 },
    });
    expect(runtime.service.removeProject({ projectId: projRemoved.id })).toEqual({ removed: true });

    const removedRun = await runtime.runPersonalScheduleNow(removedTask.id);
    expect(removedRun.status).toBe('failed');
    expect(removedRun.sessionId).toBeNull();
    expect(removedRun.error).toContain('绑定的项目不存在');
    expect(removedRun.error).toContain('不可访问');
    expect(runtime.service.listSessions()).toEqual([]);
    expect(runtime.storage.listAllSessions()).toEqual([]);
    expect(mockServer.requests).toHaveLength(0);
  });

  test('U09/U10: sticker-pack listStickers 支持 28 张分页游标续翻、标签/AI标签检索与互斥 insertPayload 契约', async () => {
    const envCtx = createIsolatedEnv('jsll-u09-u10-');
    const stickerDir = path.join(envCtx.root, 'stickers');
    fs.mkdirSync(stickerDir, { recursive: true });

    const expectedNames: string[] = [];
    for (let i = 1; i <= 28; i += 1) {
      const fileName = `smile_${String(i).padStart(2, '0')}.png`;
      expectedNames.push(fileName);
      fs.writeFileSync(path.join(stickerDir, fileName), TINY_PNG_BYTES);
    }

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
      }),
    );

    expect(runtime.officialCatalog).not.toBeNull();
    expect(runtime.pluginHost).not.toBeNull();

    await runtime.officialCatalog!.installOfficialPlugin('sticker-pack');
    const enabledSummary = await runtime.pluginHost!.setEnabled('sticker-pack', true);
    expect(enabledSummary.enabled).toBe(true);
    expect(enabledSummary.loadError).toBeNull();

    runtime.pluginHost!.savePluginConfig('sticker-pack', {
      stickerDir,
      insertMode: 'attach',
    });

    // 在隔离 plugin-data/sticker-pack/index.json 上落盘标签与 aiTags
    const indexed = (await runtime.pluginHost!.invoke('sticker-pack', 'listIndexedStickers', {})) as {
      configured: boolean;
      directoryKey: string;
      entries: Array<{ id: string }>;
    };
    expect(indexed.configured).toBe(true);
    expect(indexed.entries).toHaveLength(28);

    await runtime.pluginHost!.invoke('sticker-pack', 'updateStickerTags', {
      id: 'smile_27.png',
      tags: ['常用第27张'],
      expectedDirectoryKey: indexed.directoryKey,
    });
    await runtime.pluginHost!.invoke('sticker-pack', 'setAiTags', {
      expectedDirectoryKey: indexed.directoryKey,
      items: [{ id: 'smile_27.png', aiTags: ['独特视觉标签'] }],
    });

    const isolatedIndexPath = path.join(envCtx.dataDir, 'plugin-data', 'sticker-pack', 'index.json');
    expect(fs.existsSync(isolatedIndexPath)).toBe(true);

    interface StickerItemPayload {
      id: string;
      pack: string;
      label: string;
      fileName: string;
      mimeType: string;
      tags: string[];
      aiTags: string[];
      insertMode: 'attach' | 'markdown';
      filePath?: string;
      insertText?: string;
      insertPayload:
        | { type: 'markdown'; text: string }
        | {
            type: 'attach';
            filePath: string;
            fileName: string;
            mimeType: string;
            label: string;
            tags: string[];
            aiTags: string[];
          };
    }

    interface ListStickersResponse {
      configured: boolean;
      insertMode: 'attach' | 'markdown';
      items: StickerItemPayload[];
      totalCount: number;
      cursor: number;
      nextCursor: number | null;
      hasMore: boolean;
    }

    // 第 1 页：cursor: 0, limit: 12
    const page1 = (await runtime.pluginHost!.invoke('sticker-pack', 'listStickers', {
      cursor: 0,
      limit: 12,
    })) as ListStickersResponse;
    expect(page1.configured).toBe(true);
    expect(page1.insertMode).toBe('attach');
    expect(page1.items).toHaveLength(12);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(12);
    expect(page1.totalCount).toBe(28);

    // 第 2 页：cursor: 12, pageSize: 12
    const page2 = (await runtime.pluginHost!.invoke('sticker-pack', 'listStickers', {
      cursor: 12,
      pageSize: 12,
    })) as ListStickersResponse;
    expect(page2.items).toHaveLength(12);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor).toBe(24);
    expect(page2.totalCount).toBe(28);

    // 第 3 页：cursor: 24, pageSize: 12
    const page3 = (await runtime.pluginHost!.invoke('sticker-pack', 'listStickers', {
      cursor: 24,
      pageSize: 12,
    })) as ListStickersResponse;
    expect(page3.items).toHaveLength(4);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();
    expect(page3.totalCount).toBe(28);

    // 连续不重叠全覆盖 28 张
    const pagedIds = [...page1.items, ...page2.items, ...page3.items].map((item) => item.id);
    expect(new Set(pagedIds).size).toBe(28);
    expect(pagedIds).toEqual(expectedNames);

    // 标签 / AI 视觉标签检索命中第 27 张（超过默认第一页范围）
    const aiTagSearch = (await runtime.pluginHost!.invoke('sticker-pack', 'listStickers', {
      query: '独特视觉标签',
    })) as ListStickersResponse;
    expect(aiTagSearch.totalCount).toBe(1);
    expect(aiTagSearch.items).toHaveLength(1);
    const sticker27Attach = aiTagSearch.items[0]!;
    expect(sticker27Attach.id).toBe('smile_27.png');

    // attach 模式互斥负载校验：无 insertText，含完整 attach insertPayload
    const expectedReal27 = fs.realpathSync.native(path.join(stickerDir, 'smile_27.png'));
    expect(sticker27Attach.insertMode).toBe('attach');
    expect('insertText' in sticker27Attach).toBe(false);
    expect(sticker27Attach.filePath).toBe(expectedReal27);
    expect(sticker27Attach.insertPayload).toEqual({
      type: 'attach',
      filePath: expectedReal27,
      fileName: 'smile_27.png',
      mimeType: 'image/png',
      label: 'smile_27',
      tags: ['常用第27张'],
      aiTags: ['独特视觉标签'],
    });

    const userTagSearch = (await runtime.pluginHost!.invoke('sticker-pack', 'listStickers', {
      query: '常用第27张',
    })) as ListStickersResponse;
    expect(userTagSearch.items.map((item) => item.id)).toEqual(['smile_27.png']);

    // 切换 insertMode: 'markdown' 校验互斥负载：无 filePath，含 markdown insertPayload
    runtime.pluginHost!.savePluginConfig('sticker-pack', {
      stickerDir,
      insertMode: 'markdown',
    });
    const mdSearch = (await runtime.pluginHost!.invoke('sticker-pack', 'listStickers', {
      query: '独特视觉标签',
    })) as ListStickersResponse;
    expect(mdSearch.insertMode).toBe('markdown');
    expect(mdSearch.items).toHaveLength(1);
    const sticker27Markdown = mdSearch.items[0]!;
    expect(sticker27Markdown.insertMode).toBe('markdown');
    expect('filePath' in sticker27Markdown).toBe(false);
    expect(sticker27Markdown.insertText).toBe('[表情:smile_27]');
    expect(sticker27Markdown.insertPayload).toEqual({
      type: 'markdown',
      text: '[表情:smile_27]',
    });
  });

  test('U07: resolveEffectiveScheduleTarget 遵循 task -> settingsStore -> listProviderConfigs 优先级、严格拒绝 default 并向 createSession 与 send 透传解析目标', async () => {
    const envCtx = createIsolatedEnv('jsll-u07-priority-');
    const projDir = path.join(envCtx.root, 'proj-priority');
    fs.mkdirSync(projDir, { recursive: true });

    const mockReply = '优先级调度回复完成。';
    const mockServer = await startOpenAIMockServer(mockReply, 'model-from-task');

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        testMode: true,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
      }),
    );

    await runtime.service.saveProviderConfig({
      id: 'prov-fallback',
      name: 'Fallback Provider',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'model-fallback',
      models: ['model-fallback'],
    });
    await runtime.service.saveProviderConfig({
      id: 'prov-settings',
      name: 'Settings Provider',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'model-settings-default',
      models: ['model-settings-default', 'model-from-settings'],
    });
    await runtime.service.saveProviderConfig({
      id: 'prov-task',
      name: 'Task Provider',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'model-task-default',
      models: ['model-task-default', 'model-from-task'],
    });
    await runtime.service.setProviderKey({
      providerId: 'prov-task',
      apiKey: ['sk', 'task', 'priority', '0001'].join('-'),
    });

    runtime.updateSettings({
      defaultProviderId: 'prov-settings',
      defaultModelId: 'model-from-settings',
    });

    const internals = runtime as unknown as RuntimeScheduleInternals;

    // 1. task 优先级高于 settingsStore 与 listProviderConfigs
    expect(
      internals.resolveEffectiveScheduleTarget({
        providerId: 'prov-task',
        modelId: 'model-from-task',
      }),
    ).toEqual({ providerId: 'prov-task', modelId: 'model-from-task' });

    // task 仅指定 providerId 时，不串用 settings.defaultModelId，而是回落到该 provider 自身默认模型
    expect(
      internals.resolveEffectiveScheduleTarget({
        providerId: 'prov-task',
        modelId: null,
      }),
    ).toEqual({ providerId: 'prov-task', modelId: 'model-task-default' });

    // 2. task 未指定时由 settingsStore 覆盖 storage.listProviderConfigs()
    expect(
      internals.resolveEffectiveScheduleTarget({
        providerId: null,
        modelId: null,
      }),
    ).toEqual({ providerId: 'prov-settings', modelId: 'model-from-settings' });

    // 3. task 传入字面量 'default' / 'DEFAULT' 时被严格拒识并剥离
    expect(
      internals.resolveEffectiveScheduleTarget({
        providerId: 'default',
        modelId: 'DEFAULT',
      }),
    ).toEqual({ providerId: 'prov-settings', modelId: 'model-from-settings' });

    // 4. buildScheduleExecutor 将解析后的 { providerId, modelId } 同时传给 createSession 与 send
    const proj = runtime.service.createProject({
      name: 'Priority Project',
      rootPath: projDir,
    });
    const task = runtime.savePersonalSchedule({
      name: '任务级模型透传校验',
      prompt: '请按任务指定模型执行',
      permissionMode: 'ask',
      enabled: true,
      projectId: proj.id,
      providerId: 'prov-task',
      modelId: 'model-from-task',
      schedule: { kind: 'interval', intervalMinutes: 30 },
    });

    const createSessionSpy = vi.spyOn(runtime.service, 'createSession');
    const sendSpy = vi.spyOn(runtime.service, 'send');
    try {
      const run = await runtime.runPersonalScheduleNow(task.id);
      expect(run.status).toBe('completed');
      expect(run.sessionId).toBeTruthy();

      expect(createSessionSpy).toHaveBeenCalledTimes(1);
      expect(createSessionSpy.mock.calls[0]![0]).toMatchObject({
        projectId: proj.id,
        providerId: 'prov-task',
        modelId: 'model-from-task',
      });

      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]![0]).toMatchObject({
        sessionId: run.sessionId,
        text: '请按任务指定模型执行',
        providerId: 'prov-task',
        modelId: 'model-from-task',
      });

      const turns = runtime.storage.listTurns(run.sessionId!);
      expect(turns).toHaveLength(1);
      expect(turns[0]!.providerId).toBe('prov-task');
      expect(turns[0]!.modelId).toBe('model-from-task');
    } finally {
      createSessionSpy.mockRestore();
      sendSpy.mockRestore();
    }

    // 5. settingsStore 与 task 均含字面量 'default' 时回落至 storage.listProviderConfigs()
    runtime.updateSettings({
      defaultProviderId: ' default ',
      defaultModelId: 'default',
    });
    runtime.storage.deleteProviderConfig('prov-settings');
    runtime.storage.deleteProviderConfig('prov-task');

    expect(
      internals.resolveEffectiveScheduleTarget({
        providerId: 'default',
        modelId: 'default',
      }),
    ).toEqual({ providerId: 'prov-fallback', modelId: 'model-fallback' });

    // 6. 仅存在 defaultModelId === 'default' 的供应商时抛出 VALIDATION_ERROR
    runtime.storage.deleteProviderConfig('prov-fallback');
    runtime.storage.saveProviderConfig({
      id: 'prov-bad-model',
      name: 'Bad Model Provider',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'default',
      models: ['default'],
    });

    let missingModelErr: unknown = null;
    try {
      internals.resolveEffectiveScheduleTarget({
        providerId: 'prov-bad-model',
        modelId: 'default',
      });
    } catch (err) {
      missingModelErr = err;
    }
    expect(isCoreError(missingModelErr)).toBe(true);
    if (isCoreError(missingModelErr)) {
      expect(missingModelErr.code).toBe('VALIDATION_ERROR');
      expect(missingModelErr.message).toContain('尚未设置有效默认模型');
    }

    // 7. 彻底无可用供应商时对 'default' 抛出 VALIDATION_ERROR
    runtime.storage.deleteProviderConfig('prov-bad-model');
    let missingProviderErr: unknown = null;
    try {
      internals.resolveEffectiveScheduleTarget({
        providerId: 'default',
        modelId: 'default',
      });
    } catch (err) {
      missingProviderErr = err;
    }
    expect(isCoreError(missingProviderErr)).toBe(true);
    if (isCoreError(missingProviderErr)) {
      expect(missingProviderErr.code).toBe('VALIDATION_ERROR');
      expect(missingProviderErr.message).toContain('尚未配置默认供应商或模型');
    }
  });

  test('U06: buildScheduleExecutor 直接对缺失或磁盘不可访问的 projectId 抛出 VALIDATION_ERROR 且不回落默认工作区', async () => {
    const envCtx = createIsolatedEnv('jsll-u06-direct-');
    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
        testMode: true,
      }),
    );

    const executor = (runtime as unknown as RuntimeScheduleInternals).buildScheduleExecutor();
    const createSessionSpy = vi.spyOn(runtime.service, 'createSession');

    const makeTask = (projectId: string | null): PersonalScheduleTask => ({
      id: 'sched_direct_probe',
      name: '直接校验项目归属',
      enabled: true,
      projectId,
      workspaceRoot: runtime.getDefaultWorkspaceDir(),
      prompt: '检查项目归属',
      providerId: null,
      modelId: null,
      permissionMode: 'ask',
      schedule: { kind: 'interval', intervalMinutes: 30 },
      lastRunAt: null,
      nextRunAt: null,
      lastStatus: 'idle',
      lastSessionId: null,
      lastError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    try {
      // 1. 数据库无此 projectId
      let missingProjErr: unknown = null;
      try {
        await executor(makeTask('proj_does_not_exist'), {
          trigger: 'manual',
          runId: 'srun_probe_missing',
        });
      } catch (err) {
        missingProjErr = err;
      }
      expect(isCoreError(missingProjErr)).toBe(true);
      if (isCoreError(missingProjErr)) {
        expect(missingProjErr.code).toBe('VALIDATION_ERROR');
        expect(missingProjErr.message).toContain('proj_does_not_exist');
      }

      // 2. 项目记录存在但磁盘 rootPath 不存在
      const ghostDir = path.join(envCtx.root, 'ghost-project-dir');
      fs.mkdirSync(ghostDir, { recursive: true });
      const ghostProject = runtime.service.createProject({
        name: 'Ghost Dir Project',
        rootPath: ghostDir,
      });
      fs.rmSync(ghostDir, { recursive: true, force: true });

      let missingDiskErr: unknown = null;
      try {
        await executor(makeTask(ghostProject.id), {
          trigger: 'manual',
          runId: 'srun_probe_disk',
        });
      } catch (err) {
        missingDiskErr = err;
      }
      expect(isCoreError(missingDiskErr)).toBe(true);
      if (isCoreError(missingDiskErr)) {
        expect(missingDiskErr.code).toBe('VALIDATION_ERROR');
        expect(missingDiskErr.message).toContain(ghostProject.id);
      }

      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(runtime.storage.listAllSessions()).toEqual([]);
    } finally {
      createSessionSpy.mockRestore();
    }
  });

  test('U09/U10: searchStickers 匹配标签与视觉标签、updateStickerTags 清洗校验及 PLUGIN_INVOKE 动作信封保留 insertMode', async () => {
    const envCtx = createIsolatedEnv('jsll-u09-u10-ipc-');
    const stickerDir = path.join(envCtx.root, 'stickers-ipc');
    const packDir = path.join(stickerDir, 'mood');
    fs.mkdirSync(packDir, { recursive: true });

    for (let i = 1; i <= 14; i += 1) {
      fs.writeFileSync(path.join(packDir, `item_${String(i).padStart(2, '0')}.png`), TINY_PNG_BYTES);
    }
    fs.writeFileSync(path.join(packDir, 'target_item.png'), TINY_PNG_BYTES);

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
      }),
    );

    await runtime.officialCatalog!.installOfficialPlugin('sticker-pack');
    await runtime.pluginHost!.setEnabled('sticker-pack', true);
    runtime.pluginHost!.savePluginConfig('sticker-pack', {
      stickerDir,
      insertMode: 'attach',
    });

    // 初始化索引并验证 updateStickerTags 清洗与参数校验
    const indexed2 = (await runtime.pluginHost!.invoke('sticker-pack', 'listIndexedStickers', {})) as {
      directoryKey: string;
    };
    const tagUpdateRes = (await runtime.pluginHost!.invoke('sticker-pack', 'updateStickerTags', {
      id: 'mood/target_item.png',
      tags: ['  标签甲 ', '标签甲', '', '标签乙'],
      expectedDirectoryKey: indexed2.directoryKey,
    })) as { updated: boolean; entry: { id: string; tags: string[] } };
    expect(tagUpdateRes.updated).toBe(true);
    expect(tagUpdateRes.entry.tags).toEqual(['标签甲', '标签乙']);

    await expect(
      runtime.pluginHost!.invoke('sticker-pack', 'updateStickerTags', { id: '', tags: ['a'] }),
    ).rejects.toThrow(/缺少表情 id/);
    await expect(
      runtime.pluginHost!.invoke('sticker-pack', 'updateStickerTags', {
        id: 'mood/nonexistent.png',
        tags: ['a'],
        expectedDirectoryKey: indexed2.directoryKey,
      }),
    ).rejects.toThrow(/未找到表情索引项/);

    await runtime.pluginHost!.invoke('sticker-pack', 'setAiTags', {
      expectedDirectoryKey: indexed2.directoryKey,
      items: [{ id: 'mood/target_item.png', aiTags: ['隐藏视觉语义'] }],
    });

    // 通过桌面 IPC 路由验证 PLUGIN_INVOKE 动作信封（IpcEnvelope）完整保留分页、标签与 insertMode
    const handlers = new Map<
      string,
      (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
    >();
    const ipcMain: IpcMainLike = {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
      removeHandler(channel) {
        handlers.delete(channel);
      },
    };
    const allowedUrl = 'http://127.0.0.1:5173/';
    const mainFrame = { url: allowedUrl };
    const wc: IpcTargetWebContents = {
      id: 1,
      mainFrame,
      getURL: () => allowedUrl,
      send: () => undefined,
    };
    const hostActions: DesktopHostActions = {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
      listAvailableShells: () => ['powershell'],
      listModelMetadata: async () => [],
      refreshProviderModels: async () => ({ ok: false, models: [], message: 'stub' }),
      testProviderConnection: async () => ({
        ok: false,
        status: 'unsupported',
        providerId: 'deepseek',
        modelId: null,
        message: 'stub',
        latencyMs: null,
        checkedAt: new Date().toISOString(),
      }),
      probeProviderProtocols: async () => ({ ok: false, message: 'stub', faces: [] }),
      getPendingApprovals: () => [],
      copyText: () => undefined,
      copyImage: () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: 'stub' }),
      minimizeWindow: () => undefined,
      toggleMaximizeWindow: () => false,
      closeWindow: () => undefined,
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => undefined,
      invokePlugin: (input) => runtime.pluginHost!.invoke(input.pluginId, input.method, input.args),
    };

    const router = registerDesktopIpcHandlers({
      ipcMain,
      service: runtime.service,
      hostActions,
      getWindowWebContents: () => wc,
      allowedOriginConfig: { devServerUrl: allowedUrl },
    });

    const invokeEnvelope = async <T,>(
      method: string,
      args?: unknown,
    ): Promise<IpcEnvelope<T>> => {
      const fn = handlers.get(IPC_CHANNELS.PLUGIN_INVOKE);
      if (!fn) throw new Error('Missing PLUGIN_INVOKE handler');
      return (await fn(
        { sender: wc, senderFrame: mainFrame },
        { pluginId: 'sticker-pack', method, args },
      )) as IpcEnvelope<T>;
    };

    try {
      // 1. searchStickers 通过不含在 label/fileName 内的 tags 与 aiTags 命中并尊重 limit
      const aiSearchEnv = await invokeEnvelope<{
        configured: boolean;
        results: Array<{
          id: string;
          pack: string;
          label: string;
          tags: string[];
          aiTags: string[];
          markdown: string;
        }>;
      }>('searchStickers', { query: '隐藏视觉语义', limit: 5 });
      expect(aiSearchEnv.ok).toBe(true);
      if (aiSearchEnv.ok) {
        expect(aiSearchEnv.data.configured).toBe(true);
        expect(aiSearchEnv.data.results).toEqual([
          {
            id: 'mood/target_item.png',
            pack: 'mood',
            label: 'target_item',
            tags: ['标签甲', '标签乙'],
            aiTags: ['隐藏视觉语义'],
            markdown: '![target_item](jsll-sticker://mood/target_item.png)',
          },
        ]);
      }

      const tagSearchEnv = await invokeEnvelope<{
        configured: boolean;
        results: Array<{ id: string }>;
      }>('searchStickers', { query: '标签乙', limit: 5 });
      expect(tagSearchEnv.ok).toBe(true);
      if (tagSearchEnv.ok) {
        expect(tagSearchEnv.data.results.map((r) => r.id)).toEqual(['mood/target_item.png']);
      }

      const limitedSearchEnv = await invokeEnvelope<{
        configured: boolean;
        results: Array<{ id: string }>;
      }>('searchStickers', { query: 'item', limit: 3 });
      expect(limitedSearchEnv.ok).toBe(true);
      if (limitedSearchEnv.ok) {
        expect(limitedSearchEnv.data.results).toHaveLength(3);
      }

      // 2. listStickers IPC 动作信封在 attach 模式下保留顶层与逐项 insertMode 及 attach insertPayload
      const listAttachEnv = await invokeEnvelope<{
        configured: boolean;
        insertMode: 'attach' | 'markdown';
        hasMore: boolean;
        nextCursor: number | null;
        totalCount: number;
        items: Array<{
          id: string;
          insertMode: 'attach' | 'markdown';
          filePath?: string;
          insertText?: string;
          insertPayload: Record<string, unknown>;
        }>;
      }>('listStickers', { cursor: 0, limit: 5 });
      expect(listAttachEnv.ok).toBe(true);
      if (listAttachEnv.ok) {
        expect(listAttachEnv.data.insertMode).toBe('attach');
        expect(listAttachEnv.data.hasMore).toBe(true);
        expect(listAttachEnv.data.nextCursor).toBe(5);
        expect(listAttachEnv.data.totalCount).toBe(15);
        expect(listAttachEnv.data.items).toHaveLength(5);
        expect(listAttachEnv.data.items[0]!.insertMode).toBe('attach');
      }

      const tagAttachEnv = await invokeEnvelope<{
        insertMode: 'attach' | 'markdown';
        items: Array<{
          id: string;
          insertMode: 'attach' | 'markdown';
          insertText?: string;
          insertPayload: {
            type: string;
            filePath: string;
            tags: string[];
            aiTags: string[];
          };
        }>;
      }>('listStickers', { query: '隐藏视觉语义', pageSize: 5 });
      expect(tagAttachEnv.ok).toBe(true);
      if (tagAttachEnv.ok) {
        expect(tagAttachEnv.data.insertMode).toBe('attach');
        expect(tagAttachEnv.data.items).toHaveLength(1);
        const item = tagAttachEnv.data.items[0]!;
        expect(item.id).toBe('mood/target_item.png');
        expect(item.insertMode).toBe('attach');
        expect('insertText' in item).toBe(false);
        expect(item.insertPayload.type).toBe('attach');
        expect(item.insertPayload.tags).toEqual(['标签甲', '标签乙']);
        expect(item.insertPayload.aiTags).toEqual(['隐藏视觉语义']);
      }

      // 3. 切换为 markdown 后通过同一 IPC 信封验证顶层与逐项 insertMode 切换即时生效
      runtime.pluginHost!.savePluginConfig('sticker-pack', {
        stickerDir,
        insertMode: 'markdown',
      });
      const tagMdEnv = await invokeEnvelope<{
        insertMode: 'attach' | 'markdown';
        items: Array<{
          id: string;
          insertMode: 'attach' | 'markdown';
          filePath?: string;
          insertText?: string;
          insertPayload: { type: string; text: string };
        }>;
      }>('listStickers', { query: '隐藏视觉语义', pageSize: 5 });
      expect(tagMdEnv.ok).toBe(true);
      if (tagMdEnv.ok) {
        expect(tagMdEnv.data.insertMode).toBe('markdown');
        expect(tagMdEnv.data.items).toHaveLength(1);
        const item = tagMdEnv.data.items[0]!;
        expect(item.insertMode).toBe('markdown');
        expect('filePath' in item).toBe(false);
        expect(item.insertText).toBe('[表情:target_item]');
        expect(item.insertPayload).toEqual({
          type: 'markdown',
          text: '[表情:target_item]',
        });
      }
    } finally {
      router.dispose();
    }
  });

  test('U06 P1-3: 显式指定已删除供应商直接拒绝，settings.defaultProviderId 失效时配对同供应商模型不串台', async () => {
    const envCtx = createIsolatedEnv('jsll-u06-stale-');
    const mockServer = await startOpenAIMockServer('同供应商闭环完成', 'real-fallback-model');

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
        testMode: true,
      }),
    );

    await runtime.service.saveProviderConfig({
      id: 'existing-provider',
      name: '现存可用供应商',
      protocol: 'openai-compatible',
      baseUrl: mockServer.baseUrl,
      defaultModelId: 'real-fallback-model',
      models: ['real-fallback-model'],
      authMode: 'bearer',
    });
    await runtime.service.setProviderKey({
      providerId: 'existing-provider',
      apiKey: ['sk', 'existing', '1234'].join('-'),
    });

    // 1. 显式指定的供应商已不存在：必须直接报错，不能静默回落其他供应商
    const brokenTask = runtime.savePersonalSchedule({
      name: '已删供应商任务',
      prompt: '巡检',
      permissionMode: 'ask',
      enabled: true,
      providerId: 'deleted-provider',
      modelId: 'some-model',
      schedule: { kind: 'interval', intervalMinutes: 30 },
    });
    const failedRun = await runtime.runPersonalScheduleNow(brokenTask.id);
    expect(failedRun.status).toBe('failed');
    expect(failedRun.sessionId).toBeNull();
    expect(failedRun.error).toContain('deleted-provider');
    expect(mockServer.requests).toHaveLength(0);

    // 2. settings.defaultProviderId 指向失效 ID 时，必须从同一 chosenCfg 取 id 与 modelId，不把旧 settings.defaultModelId 串给现存供应商
    runtime.updateSettings({
      defaultProviderId: 'removed-settings-provider',
      defaultModelId: 'ghost-model-from-removed-provider',
    });
    const internals = runtime as unknown as RuntimeScheduleInternals;
    const resolved = internals.resolveEffectiveScheduleTarget({
      providerId: null,
      modelId: null,
    });
    expect(resolved).toEqual({
      providerId: 'existing-provider',
      modelId: 'real-fallback-model',
    });

    const fallbackTask = runtime.savePersonalSchedule({
      name: '默认失效自动配对任务',
      prompt: '检查真实配对',
      permissionMode: 'ask',
      enabled: true,
      providerId: null,
      modelId: null,
      schedule: { kind: 'interval', intervalMinutes: 30 },
    });
    const okRun = await runtime.runPersonalScheduleNow(fallbackTask.id);
    expect(okRun.status).toBe('completed');
    expect(okRun.sessionId).toBeTruthy();
    const sess = runtime.storage.getSession(okRun.sessionId!);
    expect(sess?.providerId).toBe('existing-provider');
    expect(sess?.modelId).toBe('real-fallback-model');
    expect(mockServer.requests).toHaveLength(1);
    expect(mockServer.requests[0]!.body.model).toBe('real-fallback-model');
  });

  test('P2-4: runStickerAiTagging 在模型返回期间文件被就地替换后拒写旧标签，未替换重跑可正常落盘', async () => {
    const envCtx = createIsolatedEnv('jsll-sticker-ai-race-');
    const stickerDir = path.join(envCtx.root, 'stickers');
    fs.mkdirSync(stickerDir, { recursive: true });
    const targetPng = path.join(stickerDir, 'swap_target.png');
    const pngA = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    const pngB = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
      'base64',
    );
    fs.writeFileSync(targetPng, pngA);

    let aiReqCount = 0;
    let sawImageDataUrl = false;
    const raceRequests: RecordedChatRequest[] = [];
    const raceServer = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'GET' && reqUrl === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'mock-vision-model', object: 'model', owned_by: 'local-mock' }],
          }),
        );
        return;
      }
      if (req.method === 'POST' && reqUrl === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const body = JSON.parse(raw) as Record<string, unknown>;
          raceRequests.push({ method: req.method ?? 'POST', url: reqUrl, body });
          aiReqCount += 1;
          if (raw.includes('data:image/png;base64,')) {
            sawImageDataUrl = true;
          }
          if (aiReqCount === 1) {
            fs.writeFileSync(targetPng, pngB);
          }
          const reply = aiReqCount === 1 ? '["旧图误打标签"]' : '["新图正确标签"]';
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-race-${aiReqCount}`,
              object: 'chat.completion',
              model: 'mock-vision-model',
              choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => raceServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = raceServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('raceServer address unavailable');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    activeServers.push({
      baseUrl,
      requests: raceRequests,
      close: () => new Promise<void>((resolve) => raceServer.close(() => resolve())),
    });

    const runtime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
      }),
    );

    await runtime.service.saveProviderConfig({
      id: 'vision-provider',
      name: '识图测试供应商',
      protocol: 'openai-compatible',
      baseUrl,
      defaultModelId: 'mock-vision-model',
      models: ['mock-vision-model'],
      authMode: 'bearer',
    });
    await runtime.service.setProviderKey({
      providerId: 'vision-provider',
      apiKey: ['sk', 'vision', 'test'].join('-'),
    });
    runtime.updateSettings({
      defaultProviderId: 'vision-provider',
      defaultModelId: 'mock-vision-model',
    });

    await runtime.officialCatalog!.installOfficialPlugin('sticker-pack');
    await runtime.pluginHost!.setEnabled('sticker-pack', true);
    runtime.pluginHost!.savePluginConfig('sticker-pack', {
      stickerDir,
      insertMode: 'attach',
    });

    const firstTagRun = await runtime.runStickerAiTagging({ onlyUntagged: true, limit: 5 });
    expect(sawImageDataUrl).toBe(true);
    expect(firstTagRun.tagged).toBe(0);
    expect(firstTagRun.failed).toBe(1);
    expect(firstTagRun.message).toContain('已变更');

    const afterRaceIndexed = (await runtime.pluginHost!.invoke('sticker-pack', 'listIndexedStickers', {})) as {
      entries: Array<{ id: string; aiTags?: string[] }>;
    };
    expect(afterRaceIndexed.entries.find((e) => e.id === 'swap_target.png')?.aiTags).toEqual([]);

    const recoveryRun = await runtime.runStickerAiTagging({ onlyUntagged: true, limit: 5 });
    expect(recoveryRun.tagged).toBe(1);
    expect(recoveryRun.failed).toBe(0);
    const afterRecoveryIndexed = (await runtime.pluginHost!.invoke('sticker-pack', 'listIndexedStickers', {})) as {
      entries: Array<{ id: string; aiTags?: string[] }>;
    };
    expect(afterRecoveryIndexed.entries.find((e) => e.id === 'swap_target.png')?.aiTags).toEqual(['新图正确标签']);
  });

  test('Spec P1: 已装旧版 0.1.0 官方表情包在新宿主启动时自动无缝升级至 0.2.0，保留手写标签并恢复识图与禁用偏好', async () => {
    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    const seedLegacyVersionedStickerPack = (dataDir: string) => {
      const baseDir = path.join(dataDir, 'plugins', 'sticker-pack');
      const verDir = path.join(baseDir, '.versions', '0.1.0-legacy');
      fs.mkdirSync(verDir, { recursive: true });
      const origManifest = JSON.parse(
        fs.readFileSync(path.join(OFFICIAL_PLUGINS_DIR, 'sticker-pack', 'manifest.json'), 'utf8'),
      ) as Record<string, unknown>;
      fs.writeFileSync(
        path.join(verDir, 'manifest.json'),
        JSON.stringify({ ...origManifest, version: '0.1.0' }, null, 2),
        'utf8',
      );
      fs.writeFileSync(
        path.join(verDir, 'index.mjs'),
        `
export function activate() {}
export function deactivate() {}
export function listIndexedStickers() {
  return {
    configured: true,
    entries: [{ id: 'legacy_sticker.png', pack: 'default', label: 'legacy_sticker', fileName: 'legacy_sticker.png', relPath: 'legacy_sticker.png', mimeType: 'image/png', tags: ['老用户手写标签'], aiTags: [] }],
  };
}
export function resolveStickerFile() {
  return { id: 'legacy_sticker.png', pack: 'default', mimeType: 'image/png', bytes: 67 };
}
export function updateStickerTags() {
  throw new Error('legacy missing directoryKey');
}
export default { activate, deactivate, listIndexedStickers, resolveStickerFile, updateStickerTags };
`,
        'utf8',
      );
      const legacyVerSha256 = computePluginContentSha256(verDir);
      fs.writeFileSync(
        path.join(baseDir, '.active.json'),
        JSON.stringify({
          schemaVersion: 1,
          pluginId: 'sticker-pack',
          version: '0.1.0',
          contentSha256: legacyVerSha256,
          dirName: '0.1.0-legacy',
          source: 'official-catalog',
          updatedAt: '2026-11-20T00:00:00.000Z',
        }),
        'utf8',
      );
    };

    // 场景 A：已启用旧版 0.1.0 插件 + 已有手写标签 index.json + 默认识图供应商 -> 升级至 0.2.0 后全部恢复
    const envCtx = createIsolatedEnv('jsll-sticker-legacy-up-');
    const stickerDir = path.join(envCtx.root, 'stickers');
    fs.mkdirSync(stickerDir, { recursive: true });
    fs.writeFileSync(path.join(stickerDir, 'legacy_sticker.png'), validPng);
    seedLegacyVersionedStickerPack(envCtx.dataDir);
    const pluginDataDir = path.join(envCtx.dataDir, 'plugin-data', 'sticker-pack');
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDataDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        stickerDir: fs.realpathSync.native(stickerDir),
        updatedAt: '2026-11-20T00:00:00.000Z',
        entries: {
          'legacy_sticker.png': {
            id: 'legacy_sticker.png',
            pack: 'default',
            label: 'legacy_sticker',
            fileName: 'legacy_sticker.png',
            relPath: 'legacy_sticker.png',
            mimeType: 'image/png',
            tags: ['老用户手写标签'],
            aiTags: [],
          },
        },
      }),
      'utf8',
    );

    const mockServer = await startOpenAIMockServer('["升级后AI标签"]', 'mock-vision-up');

    const initRuntime = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: envCtx.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [envCtx.vaultDir],
      env: {},
    });
    try {
      await initRuntime.waitForPluginsReady();
      const legacySummary = initRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack')!;
      expect(legacySummary.manifest.version).toBe('0.1.0');
      await initRuntime.pluginHost!.setTrust('sticker-pack', legacySummary.contentSha256!, true);
      await initRuntime.pluginHost!.setEnabled('sticker-pack', true);
      initRuntime.pluginHost!.savePluginConfig('sticker-pack', {
        stickerDir,
        insertMode: 'attach',
      });
      await initRuntime.service.saveProviderConfig({
        id: 'vision-up',
        name: '升级识图供应商',
        protocol: 'openai-compatible',
        baseUrl: mockServer.baseUrl,
        defaultModelId: 'mock-vision-up',
        models: ['mock-vision-up'],
        authMode: 'bearer',
      });
      await initRuntime.service.setProviderKey({
        providerId: 'vision-up',
        apiKey: ['sk', 'vision', 'up'].join('-'),
      });
      initRuntime.updateSettings({
        defaultProviderId: 'vision-up',
        defaultModelId: 'mock-vision-up',
      });
    } finally {
      initRuntime.dispose();
    }

    const upgradedRuntime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: envCtx.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [envCtx.vaultDir],
        env: {},
      }),
    );
    await upgradedRuntime.waitForPluginsReady();

    const upgradedSummary = upgradedRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack');
    expect(upgradedSummary?.manifest.version).toBe('1.0.0');
    expect(upgradedSummary?.enabled).toBe(true);
    const catalogItem = upgradedRuntime.officialCatalog!.listCatalog().find((p) => p.id === 'sticker-pack');
    expect(catalogItem?.installedVersion).toBe('1.0.0');
    expect(catalogItem?.updateAvailable).toBe(false);

    const indexed = (await upgradedRuntime.pluginHost!.invoke('sticker-pack', 'listIndexedStickers', {})) as {
      directoryKey?: string;
      entries: Array<{ id: string; tags?: string[] }>;
    };
    expect(indexed.directoryKey).toMatch(/^[a-f0-9]{64}$/);
    expect(indexed.entries.find((e) => e.id === 'legacy_sticker.png')?.tags).toEqual(['老用户手写标签']);

    const updatedTag = (await upgradedRuntime.pluginHost!.invoke('sticker-pack', 'updateStickerTags', {
      id: 'legacy_sticker.png',
      tags: ['老用户手写标签', '升级后新标签'],
      expectedDirectoryKey: indexed.directoryKey,
    })) as { updated: boolean; entry: { tags: string[] } };
    expect(updatedTag.updated).toBe(true);
    expect(updatedTag.entry.tags).toEqual(['老用户手写标签', '升级后新标签']);

    const aiRes = await upgradedRuntime.runStickerAiTagging({ onlyUntagged: true, limit: 5 });
    expect(aiRes.tagged).toBe(1);
    expect(aiRes.failed).toBe(0);

    // 场景 B：原本明确禁用的旧版 0.1.0 官方插件，自动升级至 1.0.0 后必须保持 enabled=false 不被越权开启
    const disabledEnv = createIsolatedEnv('jsll-sticker-legacy-dis-');
    seedLegacyVersionedStickerPack(disabledEnv.dataDir);
    const disInit = HostAppRuntime.create({
      kind: 'desktop',
      explicitDataDir: disabledEnv.dataDir,
      testMode: true,
      safeStorage: makeFakeSafeStorage(),
      vaultPaths: [disabledEnv.vaultDir],
      env: {},
    });
    try {
      await disInit.waitForPluginsReady();
      const s = disInit.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack')!;
      await disInit.pluginHost!.setTrust('sticker-pack', s.contentSha256!, true);
      await disInit.pluginHost!.setEnabled('sticker-pack', false);
    } finally {
      disInit.dispose();
    }

    const disUpgraded = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: disabledEnv.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [disabledEnv.vaultDir],
        env: {},
      }),
    );
    await disUpgraded.waitForPluginsReady();
    const disSummary = disUpgraded.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack');
    expect(disSummary?.manifest.version).toBe('1.0.0');
    expect(disSummary?.enabled).toBe(false);

    // R9-P1-3：无标记/非官方来源的同名低版本全局插件绝不能被启动同步误接管，仅匹配官方来源标记或历史官方 SHA-256 指纹者升级
    expect(KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256['sticker-pack']?.size).toBe(5);
    expect(
      KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256['sticker-pack']?.has(disSummary?.contentSha256 ?? ''),
    ).toBe(false);

    const baseStickerManifest = JSON.parse(
      fs.readFileSync(path.join(OFFICIAL_PLUGINS_DIR, 'sticker-pack', 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>;

    const customUnmarkeredEnv = createIsolatedEnv('jsll-sticker-custom-unmarkered-');
    const customDirectDir = path.join(customUnmarkeredEnv.dataDir, 'plugins', 'sticker-pack');
    fs.mkdirSync(customDirectDir, { recursive: true });
    fs.writeFileSync(
      path.join(customDirectDir, 'manifest.json'),
      JSON.stringify({
        ...baseStickerManifest,
        name: '用户自制表情包',
        version: '0.1.0',
        description: 'custom local plugin',
      }),
      'utf8',
    );
    const customCode = '// CUSTOM_USER_PLUGIN_MARKER\nexport function activate() {}\nexport function deactivate() {}\nexport default { activate, deactivate };\n';
    fs.writeFileSync(path.join(customDirectDir, 'index.mjs'), customCode, 'utf8');

    const customRuntime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: customUnmarkeredEnv.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [customUnmarkeredEnv.vaultDir],
        env: {},
      }),
    );
    await customRuntime.waitForPluginsReady();
    const customSummary = customRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack');
    expect(customSummary?.loadError).toBeNull();
    expect(customSummary?.manifest.version).toBe('0.1.0');
    expect(customSummary?.manifest.name).toBe('用户自制表情包');
    expect(fs.readFileSync(path.join(customDirectDir, 'index.mjs'), 'utf8')).toBe(customCode);
    expect(fs.existsSync(path.join(customDirectDir, '.active.json'))).toBe(false);

    // 带 source: 'local-pack' 或无 source 的非官方 .active.json 同理不得接管
    const thirdPartyEnv = createIsolatedEnv('jsll-sticker-third-party-');
    seedLegacyVersionedStickerPack(thirdPartyEnv.dataDir);
    fs.writeFileSync(
      path.join(thirdPartyEnv.dataDir, 'plugins', 'sticker-pack', '.active.json'),
      JSON.stringify({
        schemaVersion: 1,
        pluginId: 'sticker-pack',
        version: '0.1.0',
        dirName: '0.1.0-legacy',
        source: 'local-pack',
        updatedAt: '2026-11-20T00:00:00.000Z',
      }),
      'utf8',
    );
    const thirdPartyRuntime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: thirdPartyEnv.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [thirdPartyEnv.vaultDir],
        env: {},
      }),
    );
    await thirdPartyRuntime.waitForPluginsReady();
    const thirdPartySummary = thirdPartyRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack');
    expect(thirdPartySummary?.manifest.version).toBe('0.1.0');

    // 无 .active.json 但内容哈希匹配官方历史发布指纹时应安全升级并写入 official-catalog 来源标记
    const authenticLegacyEnv = createIsolatedEnv('jsll-sticker-auth-legacy-');
    const authPluginsDir = path.join(authenticLegacyEnv.dataDir, 'plugins');
    const authBaseDir = path.join(authPluginsDir, 'sticker-pack');
    fs.mkdirSync(authBaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(authBaseDir, 'manifest.json'),
      JSON.stringify({ ...baseStickerManifest, version: '0.1.0' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(authBaseDir, 'index.mjs'),
      'export function activate() {}\nexport function deactivate() {}\nexport default { activate, deactivate };\n',
      'utf8',
    );
    const authEnabledMap = new Map<string, boolean>();
    const authManager = new PluginManager({
      pluginsDirs: [authPluginsDir],
      pluginDataRoot: path.join(authenticLegacyEnv.dataDir, 'plugin-data'),
      appVersion: '0.1.0-test',
      readEnabled: (id) => authEnabledMap.get(id),
      writeEnabled: (id, v) => {
        authEnabledMap.set(id, v);
      },
    });
    authManager.scanAndLoadSync();
    const preAuthLegacy = authManager.list().find((p) => p.manifest.id === 'sticker-pack')!;
    expect(preAuthLegacy.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    const authCatalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: authManager,
      pluginDataRoot: path.join(authenticLegacyEnv.dataDir, 'plugin-data'),
      legacyOfficialHashes: { 'sticker-pack': [preAuthLegacy.contentSha256!] },
    });
    const authSyncRes = await authCatalog.syncInstalledOfficialPlugins();
    expect(authSyncRes.upgraded).toEqual(['sticker-pack']);
    expect(authSyncRes.failed).toEqual([]);
    const postAuthUpgraded = authManager.list().find((p) => p.manifest.id === 'sticker-pack')!;
    expect(postAuthUpgraded.manifest.version).toBe('1.0.0');
    const writtenMarker = JSON.parse(
      fs.readFileSync(path.join(authBaseDir, '.active.json'), 'utf8'),
    ) as { source?: string };
    expect(writtenMarker.source).toBe('official-catalog');
    await authManager.disposeAll();

    // 生命周期锁内复检：锁被占用期间若其他操作把官方版替换为 local-pack，持锁恢复后同步必须放弃接管
    const raceEnv = createIsolatedEnv('jsll-sticker-lock-race-');
    const racePluginsDir = path.join(raceEnv.dataDir, 'plugins');
    seedLegacyVersionedStickerPack(raceEnv.dataDir);
    const raceEnabledMap = new Map<string, boolean>();
    const raceManager = new PluginManager({
      pluginsDirs: [racePluginsDir],
      pluginDataRoot: path.join(raceEnv.dataDir, 'plugin-data'),
      appVersion: '0.1.0-test',
      readEnabled: (id) => raceEnabledMap.get(id),
      writeEnabled: (id, v) => {
        raceEnabledMap.set(id, v);
      },
    });
    raceManager.scanAndLoadSync();
    const raceCatalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: raceManager,
      pluginDataRoot: path.join(raceEnv.dataDir, 'plugin-data'),
    });
    let releaseLockGate!: () => void;
    const lockGatePromise = new Promise<void>((resolve) => {
      releaseLockGate = resolve;
    });
    let lockEnteredResolve!: () => void;
    const lockEnteredPromise = new Promise<void>((resolve) => {
      lockEnteredResolve = resolve;
    });
    const heldLockTask = withPluginLifecycleLock(racePluginsDir, 'sticker-pack', async () => {
      lockEnteredResolve();
      await lockGatePromise;
      fs.writeFileSync(
        path.join(racePluginsDir, 'sticker-pack', '.active.json'),
        JSON.stringify({
          schemaVersion: 1,
          pluginId: 'sticker-pack',
          version: '0.1.0',
          dirName: '0.1.0-legacy',
          source: 'local-pack',
          updatedAt: '2026-11-20T00:00:00.000Z',
        }),
        'utf8',
      );
    });
    await lockEnteredPromise;
    const concurrentSync = raceCatalog.syncInstalledOfficialPlugins();
    releaseLockGate();
    await heldLockTask;
    const raceSyncRes = await concurrentSync;
    expect(raceSyncRes.upgraded).toEqual([]);
    expect(raceManager.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version).toBe('0.1.0');
    await raceManager.disposeAll();

    // R10-P1-3(a)：.active.json 虽标 source: 'official-catalog'，但 contentSha256 / version / dirName 与当前插件目录脱节时绝不授权接管
    const mismatchHashEnv = createIsolatedEnv('jsll-sticker-marker-hash-mismatch-');
    seedLegacyVersionedStickerPack(mismatchHashEnv.dataDir);
    const mismatchMarkerPath = path.join(mismatchHashEnv.dataDir, 'plugins', 'sticker-pack', '.active.json');
    const mismatchMarker = JSON.parse(fs.readFileSync(mismatchMarkerPath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(
      mismatchMarkerPath,
      JSON.stringify({ ...mismatchMarker, contentSha256: 'f'.repeat(64) }, null, 2),
      'utf8',
    );
    const mismatchHashRuntime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: mismatchHashEnv.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [mismatchHashEnv.vaultDir],
        env: {},
      }),
    );
    await mismatchHashRuntime.waitForPluginsReady();
    expect(
      mismatchHashRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
    ).toBe('0.1.0');

    // R10-P1-3(a-1)：真 dirName 失配（磁盘存在内容完全相同的两个版本目录且 sha256/version 均合法，唯独 existing.dir 与 .active.json dirName 脱节）绝不接管
    const mismatchDirEnv = createIsolatedEnv('jsll-sticker-marker-dir-mismatch-');
    const mismatchDirPlugins = path.join(mismatchDirEnv.dataDir, 'plugins');
    seedLegacyVersionedStickerPack(mismatchDirEnv.dataDir);
    const legacyVerDir = path.join(mismatchDirPlugins, 'sticker-pack', '.versions', '0.1.0-legacy');
    const otherVerDir = path.join(mismatchDirPlugins, 'sticker-pack', '.versions', '0.1.0-other');
    fs.cpSync(legacyVerDir, otherVerDir, { recursive: true });
    const dirEnabledMap = new Map<string, boolean>();
    const mismatchDirManager = new PluginManager({
      pluginsDirs: [mismatchDirPlugins],
      pluginDataRoot: path.join(mismatchDirEnv.dataDir, 'plugin-data'),
      appVersion: '0.1.0-test',
      readEnabled: (id) => dirEnabledMap.get(id),
      writeEnabled: (id, v) => {
        dirEnabledMap.set(id, v);
      },
    });
    mismatchDirManager.scanAndLoadSync();
    const dirMismatchHost = new Proxy(mismatchDirManager, {
      get(target, prop, receiver) {
        if (prop === 'list') {
          return () =>
            target.list().map((p) =>
              p.manifest.id === 'sticker-pack' ? { ...p, dir: otherVerDir } : p,
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const mismatchDirCatalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: dirMismatchHost,
      pluginDataRoot: path.join(mismatchDirEnv.dataDir, 'plugin-data'),
    });
    const mismatchDirSyncRes = await mismatchDirCatalog.syncInstalledOfficialPlugins();
    expect(mismatchDirSyncRes.upgraded).toEqual([]);
    expect(mismatchDirSyncRes.failed).toEqual([]);
    expect(
      mismatchDirManager.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
    ).toBe('0.1.0');
    await mismatchDirManager.disposeAll();

    // R10-P1-3(a-2)：真 version 失配（dirName 与 contentSha256 吻合，仅 version='0.0.9'）绝不接管
    const mismatchVerEnv = createIsolatedEnv('jsll-sticker-marker-ver-mismatch-');
    seedLegacyVersionedStickerPack(mismatchVerEnv.dataDir);
    const mismatchVerLoadedSha = computePluginContentSha256(
      path.join(mismatchVerEnv.dataDir, 'plugins', 'sticker-pack', '.versions', '0.1.0-legacy'),
    );
    fs.writeFileSync(
      path.join(mismatchVerEnv.dataDir, 'plugins', 'sticker-pack', '.active.json'),
      JSON.stringify({
        schemaVersion: 1,
        pluginId: 'sticker-pack',
        version: '0.0.9',
        contentSha256: mismatchVerLoadedSha,
        dirName: '0.1.0-legacy',
        source: 'official-catalog',
        updatedAt: '2026-11-20T00:00:00.000Z',
      }),
      'utf8',
    );
    const mismatchVerRuntime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: mismatchVerEnv.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [mismatchVerEnv.vaultDir],
        env: {},
      }),
    );
    await mismatchVerRuntime.waitForPluginsReady();
    expect(
      mismatchVerRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
    ).toBe('0.1.0');

    // R10-P1-3(a-3)：带前后空白填充的 source / version（不做 .trim() 宽松放行）均绝不接管
    for (const [label, extraFields] of [
      ['padded-source', { source: ' official-catalog ' }],
      ['padded-version', { version: ' 0.1.0 ' }],
    ] as const) {
      const paddedEnv = createIsolatedEnv(`jsll-sticker-marker-${label}-`);
      seedLegacyVersionedStickerPack(paddedEnv.dataDir);
      const paddedMarkerPath = path.join(paddedEnv.dataDir, 'plugins', 'sticker-pack', '.active.json');
      const paddedMarker = JSON.parse(fs.readFileSync(paddedMarkerPath, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(
        paddedMarkerPath,
        JSON.stringify({ ...paddedMarker, ...extraFields }, null, 2),
        'utf8',
      );
      const paddedRuntime = trackRuntime(
        HostAppRuntime.create({
          kind: 'desktop',
          explicitDataDir: paddedEnv.dataDir,
          testMode: true,
          officialPluginsDir: OFFICIAL_PLUGINS_DIR,
          safeStorage: makeFakeSafeStorage(),
          vaultPaths: [paddedEnv.vaultDir],
          env: {},
        }),
      );
      await paddedRuntime.waitForPluginsReady();
      expect(
        paddedRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
      ).toBe('0.1.0');
    }

    // R10-P1-3(a-4)：existing.contentSha256 缺失时，即使磁盘 .active.json 四字段吻合也绝不放行接管
    const nullShaEnv = createIsolatedEnv('jsll-sticker-marker-null-sha-');
    const nullShaPluginsDir = path.join(nullShaEnv.dataDir, 'plugins');
    seedLegacyVersionedStickerPack(nullShaEnv.dataDir);
    const nullShaEnabledMap = new Map<string, boolean>();
    const nullShaManager = new PluginManager({
      pluginsDirs: [nullShaPluginsDir],
      pluginDataRoot: path.join(nullShaEnv.dataDir, 'plugin-data'),
      appVersion: '0.1.0-test',
      readEnabled: (id) => nullShaEnabledMap.get(id),
      writeEnabled: (id, v) => {
        nullShaEnabledMap.set(id, v);
      },
    });
    nullShaManager.scanAndLoadSync();
    const maskedHost = new Proxy(nullShaManager, {
      get(target, prop, receiver) {
        if (prop === 'list') {
          return () =>
            target.list().map((p) =>
              p.manifest.id === 'sticker-pack' ? { ...p, contentSha256: null } : p,
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const nullShaCatalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: maskedHost,
      pluginDataRoot: path.join(nullShaEnv.dataDir, 'plugin-data'),
    });
    const nullShaSyncRes = await nullShaCatalog.syncInstalledOfficialPlugins();
    expect(nullShaSyncRes.upgraded).toEqual([]);
    expect(nullShaSyncRes.failed).toEqual([]);
    expect(
      nullShaManager.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
    ).toBe('0.1.0');
    await nullShaManager.disposeAll();

    // R10-P1-3(a-5)：.active.json contentSha256 含大写十六进制字符时绝不放行（必须严格全小写 64-hex 且逐字相等）
    const upperMarkerEnv = createIsolatedEnv('jsll-sticker-marker-upper-sha-');
    seedLegacyVersionedStickerPack(upperMarkerEnv.dataDir);
    const upperMarkerPath = path.join(upperMarkerEnv.dataDir, 'plugins', 'sticker-pack', '.active.json');
    const upperMarkerDoc = JSON.parse(fs.readFileSync(upperMarkerPath, 'utf8')) as {
      contentSha256: string;
      [key: string]: unknown;
    };
    fs.writeFileSync(
      upperMarkerPath,
      JSON.stringify({ ...upperMarkerDoc, contentSha256: upperMarkerDoc.contentSha256.toUpperCase() }, null, 2),
      'utf8',
    );
    const upperMarkerRuntime = trackRuntime(
      HostAppRuntime.create({
        kind: 'desktop',
        explicitDataDir: upperMarkerEnv.dataDir,
        testMode: true,
        officialPluginsDir: OFFICIAL_PLUGINS_DIR,
        safeStorage: makeFakeSafeStorage(),
        vaultPaths: [upperMarkerEnv.vaultDir],
        env: {},
      }),
    );
    await upperMarkerRuntime.waitForPluginsReady();
    expect(
      upperMarkerRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
    ).toBe('0.1.0');

    // R10-P1-3(a-6)：existing.contentSha256 含大写十六进制字符时同样绝不放行
    const upperExistingEnv = createIsolatedEnv('jsll-sticker-existing-upper-sha-');
    const upperExistingPluginsDir = path.join(upperExistingEnv.dataDir, 'plugins');
    seedLegacyVersionedStickerPack(upperExistingEnv.dataDir);
    const upperEnabledMap = new Map<string, boolean>();
    const upperExistingManager = new PluginManager({
      pluginsDirs: [upperExistingPluginsDir],
      pluginDataRoot: path.join(upperExistingEnv.dataDir, 'plugin-data'),
      appVersion: '0.1.0-test',
      readEnabled: (id) => upperEnabledMap.get(id),
      writeEnabled: (id, v) => {
        upperEnabledMap.set(id, v);
      },
    });
    upperExistingManager.scanAndLoadSync();
    const upperExistingHost = new Proxy(upperExistingManager, {
      get(target, prop, receiver) {
        if (prop === 'list') {
          return () =>
            target.list().map((p) =>
              p.manifest.id === 'sticker-pack' && typeof p.contentSha256 === 'string'
                ? { ...p, contentSha256: p.contentSha256.toUpperCase() }
                : p,
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const upperExistingCatalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: upperExistingHost,
      pluginDataRoot: path.join(upperExistingEnv.dataDir, 'plugin-data'),
    });
    const upperExistingSyncRes = await upperExistingCatalog.syncInstalledOfficialPlugins();
    expect(upperExistingSyncRes.upgraded).toEqual([]);
    expect(upperExistingSyncRes.failed).toEqual([]);
    expect(
      upperExistingManager.list().find((p) => p.manifest.id === 'sticker-pack')?.manifest.version,
    ).toBe('0.1.0');
    await upperExistingManager.disposeAll();

    // R10-P1-3(b)：从历史正式发布提交 95d3e8a 提取无 .active.json 的真实 0.1.0 官方表情包目录，直接走默认生产 HostAppRuntime 内置 KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256 完成无缝升级
    if (fs.existsSync(path.join(REPO_ROOT, '.git'))) {
      const realLegacyEnv = createIsolatedEnv('jsll-sticker-real-95d3e8a-');
      const realLegacyDir = path.join(realLegacyEnv.dataDir, 'plugins', 'sticker-pack');
      fs.mkdirSync(realLegacyDir, { recursive: true });
      for (const rel of ['manifest.json', 'index.mjs']) {
        const blob = execFileSync('git', ['show', `95d3e8a:plugins/sticker-pack/${rel}`], {
          cwd: REPO_ROOT,
        });
        fs.writeFileSync(path.join(realLegacyDir, rel), blob);
      }
      const extractedSha = computePluginContentSha256(realLegacyDir);
      expect(extractedSha).toBe('89a89b717445d7f63a666fe5f72d1f1a99f63191e23e1fe7da623b7948edaff9');
      expect(KNOWN_LEGACY_OFFICIAL_PLUGIN_SHA256['sticker-pack']?.has(extractedSha)).toBe(true);

      const prodUpgradedRuntime = trackRuntime(
        HostAppRuntime.create({
          kind: 'desktop',
          explicitDataDir: realLegacyEnv.dataDir,
          testMode: true,
          officialPluginsDir: OFFICIAL_PLUGINS_DIR,
          safeStorage: makeFakeSafeStorage(),
          vaultPaths: [realLegacyEnv.vaultDir],
          env: {},
        }),
      );
      await prodUpgradedRuntime.waitForPluginsReady();
      const prodSummary = prodUpgradedRuntime.pluginHost!.list().find((p) => p.manifest.id === 'sticker-pack');
      expect(prodSummary?.manifest.version).toBe('1.0.0');
      const activeAfter = JSON.parse(
        fs.readFileSync(path.join(realLegacyDir, '.active.json'), 'utf8'),
      ) as { source?: string; version?: string; contentSha256?: string };
      expect(activeAfter.source).toBe('official-catalog');
      expect(activeAfter.version).toBe('1.0.0');
      expect(activeAfter.contentSha256).toBe(prodSummary?.contentSha256);
    }
  });
});
