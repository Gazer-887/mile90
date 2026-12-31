import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, test, vi } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type {
  CompleteOnceRequest,
  ProviderPort,
  ProviderStreamChunk,
  ProviderTurnRequest,
} from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers,
  type DesktopMemoryActions,
  type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type {
  ClaimHandoffResult,
  DreamRunResult,
  MemoryEntry,
  MemoryEvent,
  MemoryJournalEntry,
  MemoryPromotionCandidate,
  MemoryPromotionResult,
  MemoryStatus,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  RestoreMemoryResult,
  RevokeMemoryResult,
  SessionHandoff,
  UserProfileItem,
} from '../../src/shared/contracts.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function createMemoryIpcHarness(options: {
  memory?: (runtime: ReturnType<typeof createTestHostRuntime>) => DesktopMemoryActions;
  completeOnceDetailed?: ProviderPort['completeOnceDetailed'];
} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-mem-ipc-'));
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
  const createWindow = (id: number, events: typeof sentEvents): IpcTargetWebContents => ({
    id,
    mainFrame,
    getURL: () => rendererFileUrl,
    send(channel, payload) {
      events.push({ channel, payload });
    },
    isDestroyed: () => false,
  });
  const webContents = createWindow(201, sentEvents);
  const authorizedWindows = [webContents];

  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };

  const providerPort: ProviderPort = {
    name: 'mock-ipc-memory-provider',
    completeOnceDetailed: options.completeOnceDetailed,
    async *streamTurn(req: ProviderTurnRequest): AsyncIterable<ProviderStreamChunk> {
      yield {
        type: 'text-delta',
        delta: `ack:${String(req.messages[req.messages.length - 1]?.content ?? '')}`,
      };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    workspaceRoots: [workspaceDir],
    providerPort,
  });

  const router = registerDesktopIpcHandlers({
    ipcMain,
    service: runtime.service,
    team: runtime.teamIpc,
    memory: options.memory?.(runtime),
    getWindowWebContents: () => authorizedWindows.length === 1 ? webContents : authorizedWindows,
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
      testProviderConnection: () => {
        throw new Error('not needed');
      },
      probeProviderProtocols: () => {
        throw new Error('not needed');
      },
      getPendingApprovals: (sessionId) => runtime.getPendingApprovals(sessionId),
      copyText: (text) => runtime.copyText(text),
      copyImage: (input) => runtime.copyImage(input),
      openExternal: async () => {},
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => {
        throw new Error('not needed');
      },
      minimizeWindow: () => {},
      toggleMaximizeWindow: () => false,
      closeWindow: () => {},
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => {},
    },
  });

  async function invoke<T>(channel: string, arg?: unknown, sender = webContents): Promise<IpcEnvelope<T>> {
    const handler = handlers.get(channel);
    if (!handler) {
      throw new Error(`未注册通道：${channel}`);
    }
    const event: IpcInvokeEventLike = {
      sender,
      senderFrame: sender.mainFrame,
    };
    return (await handler(event, arg)) as IpcEnvelope<T>;
  }

  return {
    tmp,
    workspaceDir,
    runtime,
    sentEvents,
    invoke,
    addWindow(id: number) {
      const events: typeof sentEvents = [];
      const window = createWindow(id, events);
      authorizedWindows.push(window);
      return { window, sentEvents: events };
    },
    closeWindow: () => router.cleanupWebContentsSubscriptions(webContents.id),
    disposeRouter: () => router.dispose(),
    cleanup() {
      router.dispose();
      runtime.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('Memory IPC 全通道往返、惰性事件订阅脱敏、交接原子防双认领与 Zod 校验', async () => {
  const h = createMemoryIpcHarness();
  try {
    const proj = h.runtime.service.createProject({ name: 'M5IPC', rootPath: h.workspaceDir });
    const s1 = h.runtime.service.createSession({
      projectId: proj.id,
      title: '会话 1',
      workspaceRoot: h.workspaceDir,
    });
    const s2 = h.runtime.service.createSession({
      projectId: proj.id,
      title: '会话 2',
      workspaceRoot: h.workspaceDir,
    });
    const s3 = h.runtime.service.createSession({
      projectId: proj.id,
      title: '会话 3',
      workspaceRoot: h.workspaceDir,
    });

    // 订阅记忆事件
    const subRes = await h.invoke<{ subscribed: boolean }>(IPC_CHANNELS.MEMORY_SUBSCRIBE);
    assert.equal(subRes.ok, true);

    // 初始状态与配置
    const statusRes = await h.invoke<MemorySystemStatusSnapshot>(
      IPC_CHANNELS.MEMORY_GET_STATUS,
      { projectId: proj.id },
    );
    assert.ok(statusRes.ok);
    assert.equal(statusRes.data.config.dreamEnabled, false);

    const configBefore = await h.invoke<MemorySystemConfig>(IPC_CHANNELS.MEMORY_GET_CONFIG);
    assert.deepEqual(configBefore, { ok: true, data: statusRes.data.config });
    const cfgUpdate = await h.invoke<MemorySystemConfig>(IPC_CHANNELS.MEMORY_UPDATE_CONFIG, {
      dreamIdleMinutes: 25,
    });
    assert.ok(cfgUpdate.ok);
    assert.equal(cfgUpdate.data.dreamIdleMinutes, 25);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_GET_CONFIG), {
      ok: true, data: cfgUpdate.data,
    });

    // 画像 CRUD + toggle + rollback + delete
    const pSave1 = await h.invoke<UserProfileItem>(IPC_CHANNELS.MEMORY_SAVE_PROFILE, {
      category: 'companion',
      scope: 'global',
      label: '搭档称呼',
      value: 'v1 值',
    });
    assert.ok(pSave1.ok);
    assert.equal(pSave1.data.protectedPersona, true);

    const pSave2 = await h.invoke<UserProfileItem>(IPC_CHANNELS.MEMORY_SAVE_PROFILE, {
      id: pSave1.data.id,
      category: 'companion',
      scope: 'global',
      label: '搭档称呼',
      value: 'v2 值',
    });
    assert.ok(pSave2.ok);
    assert.equal(pSave2.data.version, 2);

    const pRoll = await h.invoke<UserProfileItem>(IPC_CHANNELS.MEMORY_ROLLBACK_PROFILE, {
      id: pSave1.data.id,
    });
    assert.ok(pRoll.ok);
    assert.equal(pRoll.data.value, 'v1 值');

    const pTog = await h.invoke<UserProfileItem>(IPC_CHANNELS.MEMORY_TOGGLE_PROFILE, {
      id: pSave1.data.id,
      enabled: false,
    });
    assert.ok(pTog.ok);
    assert.equal(pTog.data.enabled, false);

    const pList = await h.invoke<PagedResult<UserProfileItem>>(IPC_CHANNELS.MEMORY_LIST_PROFILES, {
      category: 'companion',
    });
    assert.ok(pList.ok);
    assert.equal(pList.data.total, 1);

    // 记忆条目 + 梦境 + 撤回 + 恢复
    const e1 = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_SAVE_ENTRY, {
      projectId: proj.id,
      scope: 'project',
      layer: 'playbook',
      title: 'IPC 缓存约定 1',
      summary: 'SECRET_IPC_CONTENT_DO_NOT_LEAK_IN_EVENT',
      tags: ['ipc', 'cache'],
    });
    const e2 = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_SAVE_ENTRY, {
      projectId: proj.id,
      scope: 'project',
      layer: 'playbook',
      title: 'IPC 缓存约定 2',
      summary: 'IPC 缓存需要按窗口订阅并节流刷新',
      tags: ['ipc', 'cache'],
    });
    assert.ok(e1.ok);
    assert.ok(e2.ok);

    const eUpdate = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_UPDATE_ENTRY, {
      id: e1.data.id,
      title: 'IPC 缓存约定 1（更新）',
    });
    assert.ok(eUpdate.ok);

    const dreamRes = await h.invoke<DreamRunResult>(IPC_CHANNELS.MEMORY_RUN_DREAM, {
      projectId: proj.id,
    });
    assert.ok(dreamRes.ok);
    assert.equal(dreamRes.data.status, 'succeeded');
    assert.equal(dreamRes.data.mergedGroups, 1);

    const cancelRes = await h.invoke<{ canceled: boolean }>(IPC_CHANNELS.MEMORY_CANCEL_DREAM);
    assert.ok(cancelRes.ok);
    assert.equal(cancelRes.data.canceled, false);

    // 撤回与恢复
    const revRes = await h.invoke<RevokeMemoryResult>(IPC_CHANNELS.MEMORY_REVOKE_ENTRY, {
      keyword: 'SECRET_IPC_CONTENT',
    });
    assert.ok(revRes.ok);

    const restRes = await h.invoke<RestoreMemoryResult>(IPC_CHANNELS.MEMORY_RESTORE_ENTRY, {
      id: e1.data.id,
    });
    assert.ok(restRes.ok);

    const eList = await h.invoke<PagedResult<MemoryEntry>>(IPC_CHANNELS.MEMORY_LIST_ENTRIES, {
      projectId: proj.id,
      status: 'all',
    });
    assert.ok(eList.ok);
    assert.ok(eList.data.total >= 2);

    // 交接单 Offer-not-Claim + 原子防双认领
    const ho = await h.invoke<SessionHandoff>(IPC_CHANNELS.MEMORY_CREATE_HANDOFF, {
      projectId: proj.id,
      title: '交接 IPC',
      completedSummary: '已完成核心接线',
      nextSteps: ['前端渲染'],
      sourceSessionId: s1.id,
    });
    assert.ok(ho.ok);

    const handoffId = ho.data.id;
    assert.equal(ho.data.state, 'open');
    assert.equal(ho.data.acceptedSessionId, null);
    const peek = () => h.invoke<SessionHandoff | null>(IPC_CHANNELS.MEMORY_PEEK_HANDOFF, { id: handoffId });
    const claim = (targetSessionId: string) => h.invoke<ClaimHandoffResult>(IPC_CHANNELS.MEMORY_CLAIM_HANDOFF, {
      id: handoffId, targetSessionId,
    });
    assert.deepEqual(await peek(), { ok: true, data: ho.data });
    const invalidClaim = await h.invoke(IPC_CHANNELS.MEMORY_CLAIM_HANDOFF, {
      id: handoffId, targetSessionId: s2.id, unexpected: true,
    });
    assert.ok(!invalidClaim.ok);
    assert.equal(invalidClaim.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(await peek(), { ok: true, data: ho.data });

    const [first, second] = await Promise.all([claim(s2.id), claim(s3.id)]);
    assert.ok(first.ok && second.ok);
    assert.equal(Number(first.data.claimed) + Number(second.data.claimed), 1, '同一交接单只允许一次认领成功');
    const winnerSessionId = first.data.claimed ? s2.id : s3.id;
    const [winner, loser] = first.data.claimed ? [first.data, second.data] : [second.data, first.data];
    assert.equal(winner.reason, null);
    assert.ok(winner.handoff);
    assert.equal(winner.handoff.state, 'accepted');
    assert.equal(winner.handoff.acceptedSessionId, winnerSessionId);
    assert.deepEqual(loser.handoff, winner.handoff);
    assert.match(loser.reason ?? '', /已被会话.*认领/);
    assert.deepEqual(await claim(winnerSessionId), { ok: true, data: loser });
    assert.deepEqual(await peek(), { ok: true, data: winner.handoff });

    const ho2 = await h.invoke<SessionHandoff>(IPC_CHANNELS.MEMORY_CREATE_HANDOFF, {
      projectId: proj.id,
      title: '忽略单',
      completedSummary: '待忽略',
    });
    assert.ok(ho2.ok);
    const dis = await h.invoke<SessionHandoff>(IPC_CHANNELS.MEMORY_DISMISS_HANDOFF, {
      id: ho2.data.id,
    });
    assert.ok(dis.ok);
    assert.equal(dis.data.state, 'dismissed');
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_CLAIM_HANDOFF, { id: ho2.data.id, targetSessionId: s3.id }), {
      ok: true, data: { claimed: false, handoff: dis.data, reason: '交接单已被忽略' },
    });

    const hoList = await h.invoke<SessionHandoff[]>(IPC_CHANNELS.MEMORY_LIST_HANDOFFS, {
      projectId: proj.id,
      state: 'all',
    });
    assert.ok(hoList.ok);
    assert.equal(hoList.data.length, 2);
    assert.deepEqual(hoList.data.find(item => item.id === handoffId), winner.handoff);
    assert.deepEqual(hoList.data.find(item => item.id === ho2.data.id), dis.data);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_LIST_HANDOFFS, { projectId: proj.id, state: 'open' }), { ok: true, data: [] });

    const missingSession = await h.invoke(IPC_CHANNELS.MEMORY_DISTILL_TURN, { sessionId: 'isolated-missing-session' });
    assert.ok(!missingSession.ok);
    assert.equal(missingSession.error.code, 'NOT_FOUND');
    const distillRes = await h.invoke(IPC_CHANNELS.MEMORY_DISTILL_TURN, { sessionId: s1.id });
    assert.deepEqual(distillRes, { ok: true, data: { status: 'skipped', createdIds: [], reason: 'NO_ENTRY' } });

    // 日志列表
    const journalRes = await h.invoke<MemoryJournalEntry[]>(IPC_CHANNELS.MEMORY_LIST_JOURNAL, {
      projectId: proj.id,
      limit: 50,
    });
    assert.ok(journalRes.ok);
    assert.ok(journalRes.data.some(item => item.action === 'reflect_run' && item.sessionId === s1.id && item.actor === 'user'));
    const claimLogs = journalRes.data.filter(item => item.action === 'handoff_claim' && item.targetIds.includes(handoffId));
    assert.deepEqual(claimLogs.map(item => item.sessionId), [winnerSessionId]);

    // 删除画像
    const delProf = await h.invoke<{ deleted: boolean }>(IPC_CHANNELS.MEMORY_DELETE_PROFILE, {
      id: pSave1.data.id,
    });
    assert.equal(delProf.ok && delProf.data.deleted, true);

    // 等待 40ms 节流广播完成
    await new Promise((r) => setTimeout(r, 80));
    const memEvents = h.sentEvents
      .filter((e) => e.channel === IPC_CHANNELS.MEMORY_EVENT)
      .flatMap((e) => (e.payload as { events: MemoryEvent[] }).events);
    assert.ok(memEvents.length > 0);
    const serializedEvents = JSON.stringify(memEvents);
    const handoffEvents = memEvents.filter(event => event.type === 'handoff.changed');
    assert.deepEqual(handoffEvents, [
      { type: 'handoff.changed', handoffId, state: 'open' },
      { type: 'handoff.changed', handoffId, state: 'accepted' },
      { type: 'handoff.changed', handoffId: ho2.data.id, state: 'open' },
      { type: 'handoff.changed', handoffId: ho2.data.id, state: 'dismissed' },
    ]);
    const profileEvents = memEvents.filter(event => event.type === 'profile.changed' && event.profileId === pSave1.data.id);
    assert.deepEqual(profileEvents, (['save', 'save', 'rollback', 'toggle', 'delete'] as const).map(action => ({
      type: 'profile.changed', profileId: pSave1.data.id, action,
    })));
    assert.ok(!serializedEvents.includes('SECRET_IPC_CONTENT_DO_NOT_LEAK_IN_EVENT'));
    assert.ok(!serializedEvents.includes(h.tmp));

    // Zod 非法入参拦截
    const invalidRevoke = await h.invoke(IPC_CHANNELS.MEMORY_REVOKE_ENTRY, {});
    assert.equal(invalidRevoke.ok, false);

    // 退订
    const unsubRes = await h.invoke<{ subscribed: boolean }>(IPC_CHANNELS.MEMORY_UNSUBSCRIBE);
    assert.equal(unsubRes.ok, true);
  } finally {
    h.cleanup();
  }
});

test('经验升格 IPC 仅在四项宿主能力齐全时开放', async () => {
  let actions!: DesktopMemoryActions;
  const h = createMemoryIpcHarness({ memory: runtime => {
    actions = { ...runtime.memoryIpc };
    return actions;
  } });
  const requests = [
    ['listPromotionCandidates', IPC_CHANNELS.MEMORY_LIST_PROMOTIONS, {}],
    ['promote', IPC_CHANNELS.MEMORY_PROMOTE, { memoryId: 'missing', kind: 'skill' }],
    ['dismissPromotion', IPC_CHANNELS.MEMORY_DISMISS_PROMOTION, { memoryId: 'missing' }],
    ['takePromotionNotice', IPC_CHANNELS.MEMORY_TAKE_PROMOTION_NOTICE, {}],
  ] as const;
  try {
    const spies = requests.map(([name]) => vi.spyOn(actions, name));
    const complete = { ...actions };
    for (const [missing] of requests) {
      delete actions[missing];
      for (const [, channel, input] of requests) {
        const rejected = await h.invoke(channel, input);
        assert.ok(!rejected.ok, `缺少 ${missing} 时应拒绝 ${channel}`);
        assert.equal(rejected.error.code, 'UNSUPPORTED');
        assert.match(rejected.error.message, /经验升格（当前桌面应用未接入）/);
      }
      Object.assign(actions, complete);
    }
    assert.ok(spies.every(spy => spy.mock.calls.length === 0));
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_LIST_PROMOTIONS), { ok: true, data: [] });
    assert.equal(spies[0]?.mock.calls.length, 1);
  } finally {
    h.cleanup();
  }
});

test('经验升格 IPC 刷新候选、一次提醒、写入项目技能和忽略', async () => {
  const h = createMemoryIpcHarness();
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const project = h.runtime.service.createProject({ name: '升格隔离项目', rootPath: h.workspaceDir });
    const projectId = project.id;
    const skillsConfig = await h.invoke(IPC_CHANNELS.SKILL_UPDATE_CONFIG, {
      autoDiscoverExternal: { projectAgents: false, projectClaude: false, projectCursorRules: false, globalAgents: false },
    });
    assert.ok(skillsConfig.ok);
    const list = async () => {
      const reply = await h.invoke<MemoryPromotionCandidate[]>(IPC_CHANNELS.MEMORY_LIST_PROMOTIONS, { projectId });
      assert.ok(reply.ok);
      return reply.data;
    };
    const take = () => h.invoke(IPC_CHANNELS.MEMORY_TAKE_PROMOTION_NOTICE, { projectId });
    const save = async (title: string, summary: string, layer: 'playbook' | 'negative') => {
      const reply = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_SAVE_ENTRY, { projectId, scope: 'project', layer, title, summary });
      assert.ok(reply.ok);
      return reply.data;
    };
    assert.deepEqual(await list(), []);
    const summary = '归档两份合成文档前检查各自标题';
    const chosen = await save('合成文档整理', summary, 'playbook');
    const ignored = await save('隔离留档提醒', '保存前核对合成测试目录', 'negative');
    const ids = [chosen.id, ignored.id].sort();
    for (let count = 0; count < 2; count += 1) h.runtime.storage.incrementMemoryHits(ids, new Date().toISOString());
    assert.deepEqual(await list(), []);
    h.runtime.storage.incrementMemoryHits(ids, new Date().toISOString());
    assert.deepEqual(await list(), []);
    for (const entryId of ids) {
      for (let i = 0; i < 2; i++) h.runtime.memoryService.recordMemoryEffectiveness({ entryId, outcome: 'effective' });
    }
    const eligible = await list();
    assert.deepEqual(eligible.map(candidate => candidate.memoryId).sort(), ids);
    assert.ok(eligible.every(candidate => candidate.projectId === projectId && candidate.hitCount === 3));
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_LIST_PROMOTIONS, { projectId: 'other-project' }), { ok: true, data: [] });
    assert.deepEqual(await take(), { ok: true, data: { newCount: 2, totalCount: 2 } });
    assert.deepEqual(await take(), { ok: true, data: { newCount: 0, totalCount: 2 } });

    const skillsDir = path.join(h.workspaceDir, '.jiushililu', 'skills');
    const input = { memoryId: chosen.id, kind: 'skill' };
    assert.equal(fs.existsSync(skillsDir), false);
    const rejected = await h.invoke(IPC_CHANNELS.MEMORY_PROMOTE, { ...input, workspaceRoot: h.workspaceDir });
    assert.ok(!rejected.ok);
    assert.equal(rejected.error.code, 'VALIDATION_ERROR');
    assert.equal(fs.existsSync(skillsDir), false);
    assert.deepEqual(await list(), eligible);

    const promoted = await h.invoke<MemoryPromotionResult>(IPC_CHANNELS.MEMORY_PROMOTE, input);
    assert.ok(promoted.ok);
    assert.equal(promoted.data.kind, 'skill');
    assert.ok(promoted.data.filePath && promoted.data.id.startsWith('project:'));
    const slug = promoted.data.id.slice('project:'.length);
    assert.deepEqual(fs.readdirSync(skillsDir), [slug]);
    assert.equal(fs.realpathSync(promoted.data.filePath), fs.realpathSync(path.join(skillsDir, slug, 'SKILL.md')));
    const content = fs.readFileSync(promoted.data.filePath, 'utf8');
    assert.ok(content.includes(summary));
    assert.deepEqual((await list()).map(candidate => candidate.memoryId), [ignored.id]);

    const repeated = await h.invoke(IPC_CHANNELS.MEMORY_PROMOTE, input);
    assert.ok(!repeated.ok);
    assert.equal(repeated.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(fs.readdirSync(skillsDir), [slug]);
    assert.equal(fs.readFileSync(promoted.data.filePath, 'utf8'), content);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_DISMISS_PROMOTION, { memoryId: ignored.id }), { ok: true, data: { dismissed: true } });
    assert.deepEqual(await list(), []);
    assert.equal(h.runtime.memoryService.getEntry(ignored.id)?.status, 'active');
    assert.deepEqual(await take(), { ok: true, data: { newCount: 0, totalCount: 0 } });
  } finally {
    h.cleanup();
  }
});

test('梦境 IPC 在途取消等待真实结果，晚到响应不写入记忆', async () => {
  const calls: CompleteOnceRequest[] = [];
  let releaseModel!: () => void;
  const pendingModel = new Promise<void>(resolve => { releaseModel = resolve; });
  const h = createMemoryIpcHarness({
    completeOnceDetailed: async request => {
      calls.push(request);
      await pendingModel;
      return {
        text: JSON.stringify({ title: '隔离归并结果', summary: '由模拟模型返回的归并摘要' }),
        usage: null,
        truncated: false,
        finishReason: 'stop',
      };
    },
  });
  let pending: Promise<IpcEnvelope<DreamRunResult>> | undefined;
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const project = h.runtime.service.createProject({ name: '梦境隔离项目', rootPath: h.workspaceDir });
    const projectId = project.id;
    h.runtime.storage.saveProviderConfig({
      id: 'memory-loopback', name: '隔离模型', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: 'memory-test',
    });
    h.runtime.updateSettings({ defaultProviderId: 'memory-loopback', defaultModelId: 'memory-test' });
    const saved = [];
    for (const index of [1, 2]) {
      const reply = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_SAVE_ENTRY, {
        projectId, scope: 'project', layer: 'fact', title: `隔离记忆 ${index}`,
        summary: `测试取消时保留第 ${index} 条记忆`, tags: ['归并', '隔离'],
      });
      assert.ok(reply.ok);
      saved.push(reply.data.id);
    }
    const cancel = () => h.invoke(IPC_CHANNELS.MEMORY_CANCEL_DREAM);
    const run = () => h.invoke<DreamRunResult>(IPC_CHANNELS.MEMORY_RUN_DREAM, { projectId });
    assert.deepEqual(await cancel(), { ok: true, data: { canceled: false } });
    assert.ok((await h.invoke(IPC_CHANNELS.MEMORY_SUBSCRIBE)).ok);

    let settled = false;
    pending = run().then(reply => {
      settled = true;
      return reply;
    });
    await vi.waitFor(() => assert.equal(calls.length, 1), { timeout: 1500 });
    const request = calls[0]!;
    assert.equal(request.operation, 'memory_dream');
    assert.equal(request.providerId, 'memory-loopback');
    assert.equal(request.signal.aborted, false);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, '模型返回前启动调用必须继续等待');
    const status = await h.invoke<MemorySystemStatusSnapshot>(IPC_CHANNELS.MEMORY_GET_STATUS, { projectId });
    assert.ok(status.ok);
    assert.equal(status.data.dreamRunning, true);

    assert.deepEqual(await cancel(), { ok: true, data: { canceled: true } });
    assert.equal(request.signal.aborted, true);
    assert.equal(settled, false);
    releaseModel();
    const aborted = await pending;
    assert.ok(aborted.ok);
    assert.equal(aborted.data.status, 'aborted');
    assert.deepEqual(aborted.data.createdIds, []);
    assert.deepEqual(aborted.data.supersededIds, []);
    const active = await h.invoke<PagedResult<MemoryEntry>>(IPC_CHANNELS.MEMORY_LIST_ENTRIES, { projectId, status: 'active' });
    assert.ok(active.ok);
    assert.deepEqual(active.data.items.map(item => item.id).sort(), [...saved].sort());
    const journal = await h.invoke<MemoryJournalEntry[]>(IPC_CHANNELS.MEMORY_LIST_JOURNAL, { projectId });
    assert.ok(journal.ok);
    assert.deepEqual(journal.data.map(item => item.action), ['save', 'save']);
    await vi.waitFor(() => {
      const notifications = h.sentEvents.filter(event => event.channel === IPC_CHANNELS.MEMORY_EVENT)
        .flatMap(event => (event.payload as { events: MemoryEvent[] }).events);
      assert.ok(notifications.some(event => event.type === 'dream.progress' && event.runId === aborted.data.runId && event.status === 'aborted'));
    });
    assert.deepEqual(await cancel(), { ok: true, data: { canceled: false } });

    const next = await run();
    assert.ok(next.ok);
    assert.equal(next.data.status, 'succeeded');
    assert.notEqual(next.data.runId, aborted.data.runId);
    assert.equal(next.data.mergedGroups, 1);
    assert.deepEqual([...next.data.supersededIds].sort(), [...saved].sort());
    assert.equal(calls.length, 2);
  } finally {
    releaseModel();
    await pending?.catch(() => undefined);
    h.cleanup();
  }
});

test('记忆条目 IPC 撤回与恢复后状态、通知和日志一致', async () => {
  const h = createMemoryIpcHarness();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const project = h.runtime.service.createProject({ name: '记忆条目隔离项目', rootPath: h.workspaceDir });
    const list = async (status: MemoryStatus) => {
      const reply = await h.invoke<PagedResult<MemoryEntry>>(IPC_CHANNELS.MEMORY_LIST_ENTRIES, {
        projectId: project.id, scope: 'project', status,
      });
      assert.ok(reply.ok);
      return reply.data.items;
    };
    const listJournal = async () => {
      const reply = await h.invoke<MemoryJournalEntry[]>(IPC_CHANNELS.MEMORY_LIST_JOURNAL, {
        projectId: project.id, limit: 20,
      });
      assert.ok(reply.ok);
      return reply.data;
    };
    assert.deepEqual(await list('active'), []);
    assert.deepEqual(await listJournal(), []);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_SUBSCRIBE), { ok: true, data: { subscribed: true } });

    const summary = '仅供回归读回的记忆正文';
    const saved = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_SAVE_ENTRY, {
      projectId: project.id, scope: 'project', layer: 'fact', title: '隔离记忆', summary,
    });
    assert.ok(saved.ok);
    const id = saved.data.id;
    assert.deepEqual((await list('active')).map(entry => entry.id), [id]);

    const rejected = await h.invoke(IPC_CHANNELS.MEMORY_UPDATE_ENTRY, { id, title: '不应写入', extra: true });
    assert.ok(!rejected.ok);
    assert.equal(rejected.error.code, 'VALIDATION_ERROR');
    assert.equal((await list('active')).find(entry => entry.id === id)?.title, saved.data.title);
    assert.deepEqual((await listJournal()).map(item => item.action), ['save']);

    const updated = await h.invoke<MemoryEntry>(IPC_CHANNELS.MEMORY_UPDATE_ENTRY, { id, title: '更新后的隔离记忆' });
    assert.ok(updated.ok);
    assert.equal(updated.data.id, id);
    assert.equal(updated.data.title, '更新后的隔离记忆');
    const revoked = await h.invoke<RevokeMemoryResult>(IPC_CHANNELS.MEMORY_REVOKE_ENTRY, { id });
    assert.ok(revoked.ok);
    assert.deepEqual(revoked.data.revokedIds, [id]);
    assert.deepEqual(await list('active'), []);
    assert.deepEqual((await list('revoked')).map(entry => entry.id), [id]);

    const restored = await h.invoke<RestoreMemoryResult>(IPC_CHANNELS.MEMORY_RESTORE_ENTRY, { id });
    assert.ok(restored.ok);
    assert.deepEqual(restored.data.restoredIds, [id]);
    assert.deepEqual(restored.data.blockedByUpstreamIds, []);
    const active = (await list('active')).find(entry => entry.id === id);
    assert.ok(active);
    assert.equal(active.title, updated.data.title);
    assert.equal(active.summary, summary);
    assert.equal(active.revokedAt, null);
    assert.deepEqual(await list('revoked'), []);

    const actions = ['save', 'update', 'revoke', 'restore'] as const;
    const journal = await listJournal();
    assert.ok(journal.every(item => item.actor === 'user' && item.targetIds.length === 1 && item.targetIds[0] === id));
    assert.deepEqual(journal.map(item => item.action).sort(), [...actions].sort());
    assert.ok(!JSON.stringify(journal).includes(summary));
    await vi.advanceTimersByTimeAsync(80);
    const events = h.sentEvents
      .filter(event => event.channel === IPC_CHANNELS.MEMORY_EVENT)
      .flatMap(event => (event.payload as { events: MemoryEvent[] }).events);
    assert.deepEqual(events, actions.map(action => ({ type: 'entry.changed', entryIds: [id], action })));
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});

test('记忆事件按 40 毫秒或 16 条投递，窗口可以独立退订', async () => {
  const h = createMemoryIpcHarness();
  const peer = h.addWindow(202);
  const batches = (events: typeof h.sentEvents) => events
    .filter(event => event.channel === IPC_CHANNELS.MEMORY_EVENT)
    .map(event => (event.payload as { events: MemoryEvent[] }).events);
  const save = async (number: number): Promise<MemoryEvent> => {
    const reply = await h.invoke<UserProfileItem>(IPC_CHANNELS.MEMORY_SAVE_PROFILE, {
      category: 'workflow', scope: 'global', label: `隔离画像 ${number}`, value: `事件验证 ${number}`,
    });
    assert.ok(reply.ok);
    return { type: 'profile.changed', profileId: reply.data.id, action: 'save' };
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const state = await h.invoke<MemorySystemStatusSnapshot>(IPC_CHANNELS.MEMORY_GET_STATUS);
    assert.ok(state.ok);
    assert.equal(state.data.config.dreamEnabled, false);
    const invalid = await h.invoke(IPC_CHANNELS.MEMORY_GET_STATUS, { projectId: false });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');

    await save(0);
    assert.equal(vi.getTimerCount(), 0);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_SUBSCRIBE), { ok: true, data: { subscribed: true } });
    const first = await save(1);
    await vi.advanceTimersByTimeAsync(39);
    assert.deepEqual(batches(h.sentEvents), []);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(batches(h.sentEvents), [[first]]);
    assert.deepEqual(batches(peer.sentEvents), []);

    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_SUBSCRIBE, undefined, peer.window), { ok: true, data: { subscribed: true } });
    const batch: MemoryEvent[] = [];
    for (let number = 2; number <= 16; number += 1) batch.push(await save(number));
    assert.deepEqual(batches(h.sentEvents), [[first]]);
    assert.equal(vi.getTimerCount(), 1);
    batch.push(await save(17));
    assert.deepEqual(batches(h.sentEvents), [[first], batch]);
    assert.deepEqual(batches(peer.sentEvents), [batch]);
    assert.equal(vi.getTimerCount(), 0);
    await vi.advanceTimersByTimeAsync(40);
    assert.equal(batches(h.sentEvents).length, 2);
    assert.equal(batches(peer.sentEvents).length, 1);

    const pending = await save(18);
    assert.equal(vi.getTimerCount(), 1);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.MEMORY_UNSUBSCRIBE), { ok: true, data: { subscribed: false } });
    await vi.advanceTimersByTimeAsync(40);
    assert.deepEqual(batches(h.sentEvents), [[first], batch]);
    assert.deepEqual(batches(peer.sentEvents), [batch, [pending]]);
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});

test('画像 IPC 和事件使用同一显式宿主，关窗和退出分别清理', async () => {
  const profileEvents: MemoryEvent[] = [];
  const subscribeToHost = vi.fn();
  const unsubscribe = vi.fn();
  const getConfig = vi.fn();
  const h = createMemoryIpcHarness({
    memory: runtime => ({
      ...runtime.memoryIpc,
      getConfig() {
        getConfig();
        return runtime.memoryIpc.getConfig();
      },
      subscribe(listener) {
        subscribeToHost();
        const detach = runtime.memoryIpc.subscribe(event => {
          if (event.type === 'profile.changed') profileEvents.push(event);
          listener(event);
        });
        return () => {
          unsubscribe();
          detach();
        };
      },
    }),
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const channel = IPC_CHANNELS.MEMORY_GET_CONFIG;
    assert.equal(subscribeToHost.mock.calls.length, 1);
    assert.deepEqual(await h.invoke(channel), { ok: true, data: h.runtime.memoryIpc.getConfig() });
    assert.equal(getConfig.mock.calls.length, 1);
    const subscribe = () => h.invoke(IPC_CHANNELS.MEMORY_SUBSCRIBE);
    const save = (value: string, id?: string) => h.invoke<UserProfileItem>(IPC_CHANNELS.MEMORY_SAVE_PROFILE, {
      id, category: 'workflow', scope: 'global', label: '隔离画像', value,
    });
    const delivered = () => h.sentEvents.filter(event => event.channel === IPC_CHANNELS.MEMORY_EVENT);

    assert.deepEqual(await subscribe(), { ok: true, data: { subscribed: true } });
    const first = await save('初始内容');
    assert.ok(first.ok);
    const id = first.data.id;
    const expectedEvent = { type: 'profile.changed', profileId: id, action: 'save' };
    await vi.advanceTimersByTimeAsync(80);
    assert.deepEqual(profileEvents, [expectedEvent]);
    assert.deepEqual(delivered(), [{ channel: IPC_CHANNELS.MEMORY_EVENT, payload: { events: [expectedEvent] } }]);

    h.closeWindow();
    const afterClose = await save('关闭后内容', id);
    assert.ok(afterClose.ok);
    assert.equal(afterClose.data.value, '关闭后内容');
    await vi.advanceTimersByTimeAsync(80);
    assert.equal(profileEvents.length, 2);
    assert.equal(delivered().length, 1);
    assert.equal(unsubscribe.mock.calls.length, 0);

    assert.deepEqual(await subscribe(), { ok: true, data: { subscribed: true } });
    assert.ok((await save('退出前内容', id)).ok);
    assert.equal(profileEvents.length, 3);
    assert.equal(delivered().length, 1);
    assert.equal(vi.getTimerCount(), 1);
    h.disposeRouter();
    assert.equal(unsubscribe.mock.calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
    await assert.rejects(h.invoke(channel), /未注册通道：jiushililu:memory:getConfig/);
    await assert.rejects(h.invoke(IPC_CHANNELS.MEMORY_SUBSCRIBE), /未注册通道：jiushililu:memory:subscribe/);
    h.disposeRouter();
    assert.equal(unsubscribe.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(80);
    assert.equal(delivered().length, 1);
  } finally {
    vi.useRealTimers();
    h.cleanup();
  }
});
