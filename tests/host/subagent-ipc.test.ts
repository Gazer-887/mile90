import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type {
  ProviderPort,
  ProviderStreamChunk,
  ProviderTurnRequest,
} from '../../src/core/ports.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers,
  type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import { WorkbenchLayoutStore } from '../../src/main/workbench-layout-store.js';
import type {
  SubagentEvent,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  SubagentUsageItem,
  Team,
  UsageTotals,
} from '../../src/shared/contracts.js';
import type { AppSettings } from '../../src/shared/desktop.js';

interface SubagentIpcHarness {
  tmp: string;
  workspaceDir: string;
  runtime: ReturnType<typeof createTestHostRuntime>;
  sentEvents: Array<{ channel: string; payload: unknown }>;
  invoke<T>(channel: string, arg?: unknown): Promise<IpcEnvelope<T>>;
  cleanup(): void;
}

function createSubagentIpcHarness(options?: {
  onTurn?: (req: ProviderTurnRequest, signal: AbortSignal) => Promise<string> | string;
}): SubagentIpcHarness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-subagent-ipc-'));
  const dataDir = path.join(tmp, 'data');
  const workspaceDir = path.join(tmp, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');

  const rendererHtmlPath = path.join(tmp, 'renderer', 'index.html');
  const rendererFileUrl = pathToFileURL(rendererHtmlPath).href;

  const handlers = new Map<
    string,
    (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
  >();
  const sentEvents: Array<{ channel: string; payload: unknown }> = [];

  const mainFrame = { url: rendererFileUrl };
  const webContents: IpcTargetWebContents = {
    id: 101,
    mainFrame,
    getURL: () => rendererFileUrl,
    send(channel: string, payload: unknown) {
      sentEvents.push({ channel, payload });
    },
    isDestroyed: () => false,
  };

  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };

  const providerPort: ProviderPort = {
    name: 'mock-ipc-subagent-provider',
    async *streamTurn(req, signal): AsyncIterable<ProviderStreamChunk> {
      const text = options?.onTurn
        ? await options.onTurn(req, signal)
        : `完成: ${String(req.messages[req.messages.length - 1]?.content ?? '')}`;
      if (signal.aborted) {
        return;
      }
      if (text) {
        yield { type: 'text-delta', delta: text };
      }
      yield {
        type: 'usage',
        usage: {
          callId: req.callId,
          role: 'main',
          providerId: req.providerId,
          modelId: req.modelId,
          status: 'completed',
          inputTokens: 120,
          outputTokens: 40,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 160,
          cacheInclusion: 'inclusive',
        },
      };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  const credMap = new Map<string, string>([['deepseek', 'sk-test-subagent']]);
  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    workspaceRoots: [workspaceDir],
    providerPort,
    credentialPort: {
      async getKey(providerId) {
        return credMap.get(providerId) ?? null;
      },
      async setKey(providerId, key) {
        credMap.set(providerId, key);
      },
      async deleteKey(providerId) {
        credMap.delete(providerId);
      },
      async hasKey(providerId) {
        return credMap.has(providerId);
      },
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(`enc:${t}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    },
  });

  runtime.updateSettings({
    defaultProviderId: 'deepseek',
    defaultModelId: 'deepseek-chat',
  });

  // 不显式传 subagent，顺带验证 attachSubagentIpcToService 桥接有效
  const router = registerDesktopIpcHandlers({
    ipcMain,
    service: runtime.service,
    team: runtime.teamIpc,
    getWindowWebContents: () => webContents,
    allowedOriginConfig: { rendererHtmlPath },
    hostActions: {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
      listAvailableShells: () => runtime.listAvailableShells(),
      listModelMetadata: (providerId) => runtime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) => runtime.refreshProviderModels(providerId),
      testProviderConnection: (input) => runtime.testProviderConnection(input),
      probeProviderProtocols: (input) => runtime.probeProviderProtocols(input),
      getPendingApprovals: (sessionId) => runtime.getPendingApprovals(sessionId),
      copyText: (text) => runtime.copyText(text),
      copyImage: async () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: '测试环境不落盘' }),
      minimizeWindow: () => undefined,
      toggleMaximizeWindow: () => false,
      closeWindow: () => undefined,
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => undefined,
    },
  });

  const mainEvent: IpcInvokeEventLike = {
    sender: webContents,
    senderFrame: mainFrame,
  };

  return {
    tmp,
    workspaceDir,
    runtime,
    sentEvents,
    async invoke<T>(channel: string, arg?: unknown): Promise<IpcEnvelope<T>> {
      const fn = handlers.get(channel);
      assert.ok(fn, `未注册 IPC 通道：${channel}`);
      return (await fn(mainEvent, arg)) as IpcEnvelope<T>;
    },
    cleanup() {
      router.dispose();
      runtime.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('AppSettings.subagentDefaultRelation 读写校验与全 11 条 subagent* IPC / 事件订阅闭环', async () => {
  const h = createSubagentIpcHarness();
  try {
    // 1. AppSettings.subagentDefaultRelation
    const s0 = await h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_GET);
    assert.equal(s0.ok, true);
    if (!s0.ok) return;
    assert.equal(s0.data.subagentDefaultRelation, 'independent');

    const s1 = await h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_UPDATE, {
      subagentDefaultRelation: 'team',
    });
    assert.equal(s1.ok, true);
    if (s1.ok) {
      assert.equal(s1.data.subagentDefaultRelation, 'team');
    }

    // 重置回 independent，避免后续新建的 Tier 2 代理走团队形态
    const s2 = await h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_UPDATE, {
      subagentDefaultRelation: 'independent',
    });
    assert.equal(s2.ok, true);

    const sBad = await h.invoke<AppSettings>(IPC_CHANNELS.SETTINGS_UPDATE, {
      subagentDefaultRelation: 'invalid-mode',
    });
    assert.equal(sBad.ok, false);

    // 2. 订阅 SUBAGENT_EVENT
    const subRes = await h.invoke<{ subscribed: boolean }>(IPC_CHANNELS.SUBAGENT_SUBSCRIBE);
    assert.equal(subRes.ok, true);

    // 3. Profile CRUD（global + project 覆盖）
    const saveGlobal = await h.invoke<SubagentProfile>(IPC_CHANNELS.SUBAGENT_SAVE_PROFILE, {
      slug: 'code-reviewer',
      name: '代码审查员',
      description: '全局代码审查',
      systemPrompt: '审查代码质量',
      scope: 'global',
      enableWrite: false,
    });
    assert.equal(saveGlobal.ok, true);

    const project = h.runtime.storage.createProject({ name: '协作项目', rootPath: h.workspaceDir });
    const saveProj = await h.invoke<SubagentProfile>(IPC_CHANNELS.SUBAGENT_SAVE_PROFILE, {
      slug: 'code-reviewer',
      name: '项目审查员',
      description: '项目级覆盖审查',
      systemPrompt: '项目级审查规范',
      scope: 'project',
      workspaceRoot: h.workspaceDir,
      enableWrite: false,
      autoMatch: true,
    });
    assert.equal(saveProj.ok, true);

    const listProfiles = await h.invoke<SubagentProfile[]>(IPC_CHANNELS.SUBAGENT_LIST_PROFILES, {
      workspaceRoot: h.workspaceDir,
    });
    assert.equal(listProfiles.ok, true);
    if (listProfiles.ok) {
      const reviewer = listProfiles.data.find((p) => p.slug === 'code-reviewer' && p.scope === 'project');
      assert.ok(reviewer);
      assert.equal(reviewer.scope, 'project');
      assert.equal(reviewer.name, '项目审查员');
      assert.deepEqual(reviewer.assetScope, { kind: 'projects', projectIds: [project.id] });
    }

    // 4. 运行 Tier 1 临时子代理，检查 SUBAGENT_EVENT 推送、runs 与真实 usage
    const mainSession = h.runtime.storage.createSession({
      title: 'IPC 主会话',
      workspaceRoot: h.workspaceDir,
      permissionMode: 'ask',
    });

    const runResult = await h.runtime.subagentService.runSubagent({
      parentSessionId: mainSession.id,
      agentName: '构建排障员',
      task: '排查某单测报错',
      enableWrite: false,
    });
    assert.equal(runResult.ok, true, `runSubagent failed: ${JSON.stringify(runResult)}`);
    assert.equal(runResult.tier, 'ephemeral');

    // 等待 40ms 批量 flush
    await new Promise((r) => setTimeout(r, 80));
    const pushedSubagentEvents = h.sentEvents
      .filter((e) => e.channel === IPC_CHANNELS.SUBAGENT_EVENT)
      .flatMap((e) => (e.payload as { events: SubagentEvent[] }).events);
    assert.ok(pushedSubagentEvents.some((ev) => ev.type === 'run.created'));
    assert.ok(pushedSubagentEvents.some((ev) => ev.type === 'run.updated'));

    const runsRes = await h.invoke<SubagentRunRecord[]>(IPC_CHANNELS.SUBAGENT_LIST_RUNS, {
      parentSessionId: mainSession.id,
    });
    assert.equal(runsRes.ok, true);
    if (runsRes.ok) {
      assert.equal(runsRes.data.length, 1);
      assert.equal(runsRes.data[0]!.id, runResult.runId);
    }

    const usageRes = await h.invoke<{ items: SubagentUsageItem[]; total: UsageTotals }>(
      IPC_CHANNELS.SUBAGENT_LIST_USAGE,
      { parentSessionId: mainSession.id },
    );
    assert.equal(usageRes.ok, true);
    if (usageRes.ok) {
      assert.equal(usageRes.data.items.length, 1);
      assert.equal(usageRes.data.items[0]!.totalTokens, 160);
      assert.equal(usageRes.data.total.totalTokens, 160);
    }

    // 5. buildPromoteDraft + promoteRun
    const draftRes = await h.invoke<SubagentPromoteDraft>(
      IPC_CHANNELS.SUBAGENT_BUILD_PROMOTE_DRAFT,
      { runId: runResult.runId },
    );
    assert.equal(draftRes.ok, true);
    if (!draftRes.ok) return;

    const promoteRes = await h.invoke<{ profile: SubagentProfile; run: SubagentRunRecord }>(
      IPC_CHANNELS.SUBAGENT_PROMOTE_RUN,
      {
        ...draftRes.data,
        slug: 'build-debugger',
      },
    );
    assert.equal(promoteRes.ok, true);
    if (promoteRes.ok) {
      assert.equal(promoteRes.data.run.tier, 'persistent');
      assert.equal(promoteRes.data.profile.slug, 'build-debugger');
    }

    // 6. mergeToTeam
    const mergeRes = await h.invoke<Team>(IPC_CHANNELS.SUBAGENT_MERGE_TO_TEAM, {
      parentSessionId: mainSession.id,
      title: 'IPC 合并团队',
    });
    assert.equal(mergeRes.ok, true);
    if (mergeRes.ok) {
      assert.equal(mergeRes.data.title, 'IPC 合并团队');
    }

    // 7. 删除画像与退订
    const delRes = await h.invoke<{ deleted: boolean }>(IPC_CHANNELS.SUBAGENT_DELETE_PROFILE, {
      slug: 'code-reviewer',
      scope: 'project',
      workspaceRoot: h.workspaceDir,
    });
    assert.equal(delRes.ok, true);
    if (delRes.ok) {
      assert.equal(delRes.data.deleted, true);
    }

    const unsubRes = await h.invoke<{ subscribed: boolean }>(IPC_CHANNELS.SUBAGENT_UNSUBSCRIBE);
    assert.equal(unsubRes.ok, true);
  } finally {
    h.cleanup();
  }
});

test('SUBAGENT_STOP_RUN 与子会话待决审批上浮到 SUBAGENT_LIST_PENDING_APPROVALS', async () => {
  const h = createSubagentIpcHarness({
    onTurn: async (_req, signal) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return '';
    },
  });
  try {
    const mainSession = h.runtime.storage.createSession({
      title: '主会话',
      workspaceRoot: h.workspaceDir,
      permissionMode: 'ask',
    });

    const runPromise = h.runtime.subagentService.runSubagent({
      parentSessionId: mainSession.id,
      agentName: '阻塞型子代理',
      task: '等待终止',
    });
    await new Promise((r) => setTimeout(r, 25));

    const runs = h.runtime.subagentService.listRuns(mainSession.id);
    assert.equal(runs.length, 1);

    const stopRes = await h.invoke<{ stopped: boolean }>(IPC_CHANNELS.SUBAGENT_STOP_RUN, {
      runId: runs[0]!.id,
    });
    assert.equal(stopRes.ok, true);
    if (stopRes.ok) {
      assert.equal(stopRes.data.stopped, true);
    }

    const outcome = await runPromise;
    assert.equal(outcome.status, 'stopped');

    // 待决审批上浮校验
    const turn = h.runtime.storage.createTurn({
      id: 'turn_ipc_appr',
      sessionId: outcome.childSessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    h.runtime.storage.recordApprovalAudit({
      id: 'aud_ipc_1',
      approvalId: 'appr_ipc_1',
      sessionId: outcome.childSessionId,
      turnId: turn.id,
      callId: 'call_ipc_1',
      actionDigest: 'dig_ipc',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: path.join(h.workspaceDir, 'out.txt'),
      summary: '写入 out.txt',
      decision: 'pending',
      decidedByProcessId: null,
      reason: null,
      auditOnly: true,
      requestedAt: new Date().toISOString(),
      decidedAt: null,
    });

    const apprRes = await h.invoke<SubagentPendingApproval[]>(
      IPC_CHANNELS.SUBAGENT_LIST_PENDING_APPROVALS,
      { parentSessionId: mainSession.id },
    );
    assert.equal(apprRes.ok, true);
    if (apprRes.ok) {
      assert.equal(apprRes.data.length, 1);
      assert.equal(apprRes.data[0]!.approvalId, 'appr_ipc_1');
      assert.equal(apprRes.data[0]!.sessionId, outcome.childSessionId);
      assert.equal(apprRes.data[0]!.runId, outcome.runId);
    }
  } finally {
    h.cleanup();
  }
});

test('WorkbenchLayoutStore：subagent-session 页签与 selectedSubagentRunId/SessionId 持久化', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-subagent-layout-'));
  try {
    const filePath = path.join(tmp, 'workbench-layout.json');
    const store1 = new WorkbenchLayoutStore({ filePath });
    store1.load();
    store1.apply({
      type: 'add-tab',
      input: {
        kind: 'subagent-session',
        pane: 'primary',
        title: '代码审查员',
        selectedSubagentRunId: 'run_sub_1',
        selectedSubagentSessionId: 'sess_sub_1',
        reuse: 'kind',
      },
    });
    store1.flush();

    const store2 = new WorkbenchLayoutStore({ filePath });
    const loaded = store2.load();
    const tab = loaded.main.tabs.find((t) => t.kind === 'subagent-session');
    assert.ok(tab);
    assert.equal(tab.selectedSubagentRunId, 'run_sub_1');
    assert.equal(tab.selectedSubagentSessionId, 'sess_sub_1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
